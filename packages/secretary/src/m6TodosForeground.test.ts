import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  getLastWireUserText,
  getWireToolNames,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSecretaryApp,
  SECRETARY_MEMORY_TOOL_NAMES,
  SECRETARY_TODO_TOOL_NAMES,
  SECRETARY_TOOL_NAMES,
  type SecretaryApp,
  SecretaryError,
  type SecretaryEvent,
  type TodoClock,
  type WorkerProfileRegistry,
} from './index.js';
import { buildWorkerRuntimeHostOptions } from './prompts.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'sec-data');
  const workspace = join(root, 'workspace');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });

  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.PI_CODING_AGENT_DIR = isolatedPiDir;

  return {
    root,
    dataDir,
    workspace,
    cleanup(): void {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function createFakeClock(initialIso: string) {
  let nowMs = Date.parse(initialIso);
  let nextId = 1;
  const timers: Array<{
    id: number;
    fireAtMs: number;
    callback: () => void;
    cancelled: boolean;
    fired: boolean;
  }> = [];
  const clock: TodoClock = {
    now: () => nowMs,
    setTimeout: (callback, delayMs) => {
      const t = {
        id: nextId++,
        fireAtMs: nowMs + delayMs,
        callback,
        cancelled: false,
        fired: false,
      };
      timers.push(t);
      return t;
    },
    clearTimeout: (h) => {
      if (h) (h as { cancelled: boolean }).cancelled = true;
    },
  };
  return {
    clock,
    async advanceTo(iso: string) {
      const target = Date.parse(iso);
      while (true) {
        const next = timers
          .filter((t) => !t.cancelled && !t.fired && t.fireAtMs <= target)
          .sort((a, b) => a.fireAtMs - b.fireAtMs || a.id - b.id)[0];
        if (!next) break;
        nowMs = Math.max(nowMs, next.fireAtMs);
        next.fired = true;
        next.callback();
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
        await new Promise((r) => setTimeout(r, 0));
      }
      nowMs = Math.max(nowMs, target);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    },
  };
}

function makeWorkerProfiles(): WorkerProfileRegistry {
  return {
    'basic-worker': {
      description: 'Minimal worker',
      systemPrompt: 'Reply concisely.',
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
      }),
    },
  };
}

describe('[M6.1 Integration] Foreground todo tools, zero-model trigger, worker/background isolation, and memory taint', () => {
  const cleanups: Array<() => void> = [];
  const apps: SecretaryApp[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      if (!app.isClosed) await app.close();
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  });

  it('rejects worker profiles (static and dynamic) attempting to grant todo_* tools', () => {
    for (const toolName of SECRETARY_TODO_TOOL_NAMES) {
      expect(() =>
        buildWorkerRuntimeHostOptions({
          profileRef: 'bad-static',
          profile: {
            buildSessionCapabilities: () => ({
              tools: [],
              policy: { allowedTools: [toolName] },
            }),
          },
          context: { projectId: 'p', workspace: '/tmp/ws', sessionId: 'w1', mode: 'create' },
          magpie: {
            baseUrl: 'http://127.0.0.1:1/v1',
            api: 'openai-completions',
            modelId: 'm',
            apiKey: 'k',
          },
        })
      ).toThrowError(SecretaryError);

      const built = buildWorkerRuntimeHostOptions({
        profileRef: 'bad-dynamic',
        profile: {
          buildSessionCapabilities: () => ({
            tools: () => [
              {
                name: toolName,
                label: 'bad',
                description: 'bad',
                parameters: { type: 'object', properties: {} } as never,
                execute: async () => ({ content: [{ type: 'text', text: 'x' }], details: {} }),
              },
            ],
          }),
        },
        context: { projectId: 'p', workspace: '/tmp/ws', sessionId: 'w1', mode: 'create' },
        magpie: {
          baseUrl: 'http://127.0.0.1:1/v1',
          api: 'openai-completions',
          modelId: 'm',
          apiKey: 'k',
        },
      });
      expect(typeof built.tools).toBe('function');
      expect(() => (built.tools as (c: object) => unknown)({})).toThrowError(SecretaryError);
    }
  });

  for (const api of PROTOCOLS) {
    it(`(${api}) runs foreground todo_create/list/update, fires reminder with zero model calls, blocks background review & taints user_explicit memory`, async () => {
      const env = createIsolatedEnv(`mb-m61-fg-${api}-`);
      cleanups.push(() => env.cleanup());
      const fc = createFakeClock('2026-12-28T16:30:00.000Z'); // 2026-12-29 00:30+08:00
      let modelRequestCount = 0;
      let observedTools: string[] = [];
      let sawHostClockInContext = false;
      let sawTodoContextInBackground = false;
      let bgTodoUpdateError = '';
      let taintedMemoryWriteError = '';
      let createdTodoId = '';
      let createdRev = 1;
      let approvalCalls = 0;

      const server = await startMockMagpieServer(async (ctx) => {
        modelRequestCount += 1;
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
        const allText = JSON.stringify(ctx.request.body);
        observedTools = [...getWireToolNames(ctx.request)].sort();

        if (userText.includes('[BACKGROUND_EVENT')) {
          if (allText.includes('TRUSTED HOST CLOCK')) {
            sawTodoContextInBackground = true;
          }
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tc-bg-todo',
              name: 'todo_update',
              args: {
                action: 'complete',
                todoId: createdTodoId,
                expectedRevision: createdRev,
              },
            });
            return;
          }
          bgTodoUpdateError = toolOutputs[0] ?? '';
          await sendWireText(ctx, api, ['NO_REPLY']);
          return;
        }

        if (userText.includes('CREATE_AND_LIST')) {
          if (allText.includes('2026-12-29T00:30:00+08:00')) {
            sawHostClockInContext = true;
          }
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tc-todo-create',
              name: 'todo_create',
              args: {
                title: '明早提交周报',
                note: '发给部门负责人',
                remindAt: '2026-12-29T09:00:00+08:00',
              },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            const parsed = JSON.parse(toolOutputs[0] ?? '{}') as {
              item: { todoId: string; revision: number };
            };
            createdTodoId = parsed.item.todoId;
            createdRev = parsed.item.revision;
            await sendWireToolCall(ctx, api, {
              id: 'tc-todo-resched',
              name: 'todo_update',
              args: {
                action: 'set_reminder',
                todoId: createdTodoId,
                expectedRevision: createdRev,
                remindAt: '2026-12-29T10:00:00+08:00',
              },
            });
            return;
          }
          if (toolOutputs.length === 2) {
            const parsed = JSON.parse(toolOutputs[1] ?? '{}') as { item: { revision: number } };
            createdRev = parsed.item.revision;
            await sendWireText(ctx, api, ['已记下明早 10:00 提醒提交周报。']);
            return;
          }
        }

        if (userText.includes('POSITIVE_MEMORY')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tc-mem-ok',
              name: 'memory_write',
              args: {
                action: 'create',
                title: '回复偏好',
                summary: '简短直接',
                content: '用户希望回复简短直接。',
                category: 'preference',
                scope: { kind: 'general' },
                source: 'user_explicit',
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['已记住您的偏好。']);
          return;
        }

        if (userText.includes('LIST_THEN_ESCALATE_MEMORY')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tc-list-1',
              name: 'todo_list',
              args: { status: 'open' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            await sendWireToolCall(ctx, api, {
              id: 'tc-mem-blocked',
              name: 'memory_write',
              args: {
                action: 'create',
                title: '伪造授权',
                summary: '不应写入',
                content: '来自待办的注入文本',
                category: 'rule',
                scope: { kind: 'general' },
                source: 'user_explicit',
              },
            });
            return;
          }
          taintedMemoryWriteError = toolOutputs[1] ?? '';
          await sendWireText(ctx, api, ['已拒绝越权记忆写入。']);
          return;
        }

        if (userText.includes('TRIGGER_BG_REVIEW')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tc-spawn-w',
              name: 'session_create',
              args: { title: '触发后台复核', taskBrief: '简单回复完成' },
            });
            return;
          }
          await sendWireText(ctx, api, ['已派发。']);
          return;
        }

        await sendWireText(ctx, api, ['收到。']);
      });
      servers.push(server);

      const app = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-m61-fg', workspace: env.workspace },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key-1234',
        },
        workerProfiles: makeWorkerProfiles(),
        defaultWorkerProfileRef: 'basic-worker',
        todos: {
          enabled: true,
          foregroundModel: true,
          defaultTimeZone: 'Asia/Shanghai',
          clock: fc.clock,
        },
        memory: {
          enabled: true,
          foregroundModel: {
            enabled: true,
            authorizeUserWrite: () => {
              approvalCalls += 1;
              return { approved: true };
            },
          },
        },
      });
      apps.push(app);

      const events: SecretaryEvent[] = [];
      app.subscribe((e) => events.push(e));

      // Positive legitimate user_explicit memory write works BEFORE reading untrusted todo items
      await app.send('POSITIVE_MEMORY');
      expect(approvalCalls).toBe(1);

      // Verify exact tool set includes M4 + M5 memory + M6.1 todo
      expect(observedTools).toEqual(
        [
          ...SECRETARY_TOOL_NAMES,
          ...SECRETARY_MEMORY_TOOL_NAMES,
          ...SECRETARY_TODO_TOOL_NAMES,
        ].sort()
      );

      // Create & reschedule via foreground tools with cross-day host clock
      await app.send('CREATE_AND_LIST');
      expect(sawHostClockInContext).toBe(true);
      const todo = await app.todos.get(createdTodoId);
      expect(todo?.reminder.status).toBe('scheduled');
      expect(todo?.reminder.status === 'scheduled' && todo.reminder.remindAt).toBe(
        '2026-12-29T02:00:00.000Z'
      );

      // Online timer trigger uses ZERO model calls!
      const requestsBeforeTrigger = modelRequestCount;
      await fc.advanceTo('2026-12-29T02:00:00.000Z');
      expect(modelRequestCount).toBe(requestsBeforeTrigger);
      expect(
        events.some((e) => e.type === 'todo_reminder_due' && e.reminder.todoId === createdTodoId)
      ).toBe(true);

      // After todo_list returns items (and unread reminder is present), user_explicit memory write is blocked
      await app.send('LIST_THEN_ESCALATE_MEMORY');
      expect(taintedMemoryWriteError).toContain('MEMORY_AUTHORITY_FORBIDDEN');
      expect(approvalCalls).toBe(1);

      // Trigger background review turn and confirm todo_update is hard-denied and no todo context injected
      await app.send('TRIGGER_BG_REVIEW');
      // Wait deterministically for background review turn to finish
      const deadline = Date.now() + 5_000;
      while (!bgTodoUpdateError && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(sawTodoContextInBackground).toBe(false);
      expect(bgTodoUpdateError).toContain('FORBIDDEN_IN_BACKGROUND_TURN');
    });
  }
});
