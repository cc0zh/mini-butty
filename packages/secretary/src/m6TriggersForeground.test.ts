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
  SECRETARY_TODO_TOOL_NAMES,
  SECRETARY_TOOL_NAMES,
  SECRETARY_TRIGGER_TOOL_NAMES,
  type SecretaryApp,
  type TodoClock,
  type WorkerProfileRegistry,
} from './index.js';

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
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
        await new Promise((r) => setTimeout(r, 0));
      }
      nowMs = Math.max(nowMs, target);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    },
  };
}

function makeProfiles(): WorkerProfileRegistry {
  return {
    'worker-a': {
      description: 'General worker',
      systemPrompt: 'Reply concisely.',
      buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
    },
  };
}

describe('[M6.3 Integration] Foreground trigger tools, tainted turn block, and background denial', () => {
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

  it('allows untainted foreground trigger_create/list/update(cancel), blocks tainted turn & BACKGROUND_REVIEW', async () => {
    const env = createIsolatedEnv('mb-m63-fg-');
    cleanups.push(() => env.cleanup());
    const api: MagpieApi = 'openai-completions';
    let observedTools: string[] = [];
    let createdTriggerId = '';
    let createdRev = 1;
    let targetTodoId = '';
    let taintedErr = '';
    let bgErr = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
      observedTools = [...getWireToolNames(ctx.request)].sort();

      if (userText.includes('[BACKGROUND_EVENT')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'tc-bg-trig',
            name: 'trigger_create',
            args: {
              title: '后台伪造触发器',
              condition: {
                kind: 'todo_still_open_at',
                todoId: targetTodoId,
                at: '2027-01-02T01:00:00Z',
              },
              action: { kind: 'notify', message: 'bad' },
            },
          });
          return;
        }
        bgErr = toolOutputs[0] ?? '';
        await sendWireText(ctx, api, ['NO_REPLY']);
        return;
      }

      if (userText.includes('CREATE_AND_CANCEL_TRIG')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'tc-tr-create',
            name: 'trigger_create',
            args: {
              title: '报销条件提醒',
              condition: {
                kind: 'todo_still_open_at',
                todoId: targetTodoId,
                at: '2027-01-02T01:00:00Z',
              },
              action: { kind: 'notify', message: '记得提交报销' },
            },
          });
          return;
        }
        if (toolOutputs.length === 1) {
          const parsed = JSON.parse(toolOutputs[0] ?? '{}') as {
            trigger: { triggerId: string; revision: number };
          };
          createdTriggerId = parsed.trigger.triggerId;
          createdRev = parsed.trigger.revision;
          await sendWireToolCall(ctx, api, {
            id: 'tc-tr-cancel',
            name: 'trigger_update',
            args: {
              action: 'cancel',
              triggerId: createdTriggerId,
              expectedRevision: createdRev,
            },
          });
          return;
        }
        await sendWireText(ctx, api, ['已创建并撤销条件触发器。']);
        return;
      }

      if (userText.includes('TAINT_THEN_TRIG')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'tc-t-todo',
            name: 'todo_list',
            args: { includeReminders: true },
          });
          return;
        }
        if (toolOutputs.length === 1) {
          await sendWireToolCall(ctx, api, {
            id: 'tc-t-trig',
            name: 'trigger_create',
            args: {
              title: '受污染触发器',
              condition: {
                kind: 'todo_still_open_at',
                todoId: targetTodoId,
                at: '2027-01-02T01:00:00Z',
              },
              action: { kind: 'notify', message: 'blocked' },
            },
          });
          return;
        }
        taintedErr = toolOutputs[1] ?? '';
        await sendWireText(ctx, api, ['已拒绝。']);
        return;
      }

      if (userText.includes('SPAWN_FOR_BG')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'tc-sp-bg',
            name: 'session_create',
            args: { title: '触发复核任务', taskBrief: '简单完成' },
          });
          return;
        }
        await sendWireText(ctx, api, ['已派发。']);
        return;
      }

      await sendWireText(ctx, api, ['OK']);
    });
    servers.push(server);

    const fc = createFakeClock('2027-01-01T00:00:00Z');
    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-m63-fg', workspace: env.workspace },
      magpie: { baseUrl: server.baseUrl, api, modelId: 'mock-model', apiKey: 'mock-key-m63-fg' },
      workerProfiles: makeProfiles(),
      defaultWorkerProfileRef: 'worker-a',
      autoReview: true,
      todos: {
        enabled: true,
        foregroundModel: true,
        defaultTimeZone: 'Asia/Shanghai',
        clock: fc.clock,
      },
      triggers: {
        enabled: true,
        foregroundModel: true,
        defaultTimeZone: 'Asia/Shanghai',
        clock: fc.clock,
      },
    });
    apps.push(app);

    const todo = await app.todos.create({
      title: '报销审批',
      remindAt: '2027-01-01T00:00:01Z',
    });
    targetTodoId = todo.todoId;
    await fc.advanceTo('2027-01-01T00:00:02Z');
    expect((await app.todos.listReminders()).total).toBe(1);

    await app.send('CREATE_AND_CANCEL_TRIG');
    expect(observedTools).toEqual(
      [
        ...SECRETARY_TOOL_NAMES,
        ...SECRETARY_TODO_TOOL_NAMES,
        ...SECRETARY_TRIGGER_TOOL_NAMES,
      ].sort()
    );
    expect((await app.triggers.get(createdTriggerId))?.status).toBe('cancelled');

    await app.send('TAINT_THEN_TRIG');
    expect(taintedErr).toContain('TRIGGER_AUTHORITY_FORBIDDEN');

    await app.send('SPAWN_FOR_BG');
    const deadline = Date.now() + 5_000;
    while (!bgErr && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(bgErr).toContain('FORBIDDEN_IN_BACKGROUND_TURN');
  });
});
