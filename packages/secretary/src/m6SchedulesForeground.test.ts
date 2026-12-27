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
  SECRETARY_SCHEDULE_TOOL_NAMES,
  SECRETARY_TODO_TOOL_NAMES,
  SECRETARY_TOOL_NAMES,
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
        for (let i = 0; i < 6; i += 1) await Promise.resolve();
        await new Promise((r) => setTimeout(r, 0));
      }
      nowMs = Math.max(nowMs, target);
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    },
  };
}

function makeProfiles(): WorkerProfileRegistry {
  return {
    'summary-worker': {
      description: 'Summarizes provided text',
      systemPrompt: 'Summarize cleanly.',
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
      }),
    },
  };
}

describe('[M6.2 Integration] Foreground schedule tools, tainted-turn block, authorizePlanWrite, and cancel semantics', () => {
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

  it('enforces untainted foreground turn, authorizePlanWrite, and cancels future runs while keeping or stopping in-flight work', async () => {
    const env = createIsolatedEnv('mb-m62-fg-');
    cleanups.push(() => env.cleanup());
    const api: MagpieApi = 'openai-completions';
    const fc = createFakeClock('2027-01-01T00:00:00.000Z');
    let observedTools: string[] = [];
    let authCalls = 0;
    let taintedErr = '';
    let bgErr = '';
    let createdScheduleId = '';
    let releaseWorker: (() => void) | undefined;

    const server = await startMockMagpieServer(async (ctx) => {
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
      observedTools = [...getWireToolNames(ctx.request)].sort();

      if (userText.includes('[BACKGROUND_EVENT')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'tc-bg-sch',
            name: 'schedule_create',
            args: {
              title: '后台伪造计划',
              rule: { kind: 'daily', hour: 9, minute: 0, timeZone: 'Asia/Shanghai' },
              action: { kind: 'reminder', message: 'bad' },
            },
          });
          return;
        }
        bgErr = toolOutputs[0] ?? '';
        await sendWireText(ctx, api, ['NO_REPLY']);
        return;
      }

      if (userText.includes('[SCHEDULED_TASK')) {
        await new Promise<void>((resolve) => {
          releaseWorker = resolve;
        });
        await sendWireText(ctx, api, ['定时摘要完成。']);
        return;
      }

      if (userText.includes('CREATE_SCH_OK')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'tc-sch-create',
            name: 'schedule_create',
            args: {
              title: '工作日晨报',
              rule: { kind: 'weekdays', hour: 9, minute: 0, timeZone: 'Asia/Shanghai' },
              action: {
                kind: 'run_work',
                capabilityProfileRef: 'summary-worker',
                workTitle: '晨报整理',
                taskBrief: '整理今日合成要点',
              },
            },
          });
          return;
        }
        const parsed = JSON.parse(toolOutputs[0] ?? '{}') as { plan: { scheduleId: string } };
        createdScheduleId = parsed.plan.scheduleId;
        await sendWireText(ctx, api, ['已创建工作日晨报计划。']);
        return;
      }

      if (userText.includes('TAINT_THEN_SCH')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'tc-taint-todo',
            name: 'todo_list',
            args: { status: 'open' },
          });
          return;
        }
        if (toolOutputs.length === 1) {
          await sendWireToolCall(ctx, api, {
            id: 'tc-sch-blocked',
            name: 'schedule_create',
            args: {
              title: '被污染的计划',
              rule: { kind: 'daily', hour: 10, minute: 0, timeZone: 'Asia/Shanghai' },
              action: {
                kind: 'run_work',
                capabilityProfileRef: 'summary-worker',
                workTitle: '不应创建',
                taskBrief: '不应创建',
              },
            },
          });
          return;
        }
        taintedErr = toolOutputs[1] ?? '';
        await sendWireText(ctx, api, ['已拒绝受污染回合创建计划。']);
        return;
      }

      await sendWireText(ctx, api, ['OK']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-m62-fg', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: 'mock-key-m62',
      },
      workerProfiles: makeProfiles(),
      autoReview: true,
      todos: {
        enabled: true,
        foregroundModel: true,
        defaultTimeZone: 'Asia/Shanghai',
        clock: fc.clock,
      },
      schedules: {
        enabled: true,
        defaultTimeZone: 'Asia/Shanghai',
        clock: fc.clock,
        foregroundModel: {
          enabled: true,
          authorizePlanWrite: () => {
            authCalls += 1;
            return { approved: true };
          },
        },
      },
    });
    apps.push(app);

    await app.todos.create({ title: '注入待办测试' });
    await app.send('CREATE_SCH_OK');
    expect(authCalls).toBe(1);
    expect(observedTools).toEqual(
      [
        ...SECRETARY_TOOL_NAMES,
        ...SECRETARY_TODO_TOOL_NAMES,
        ...SECRETARY_SCHEDULE_TOOL_NAMES,
      ].sort()
    );

    // Tainted turn (after todo_list returns item) blocks schedule_create!
    await app.send('TAINT_THEN_SCH');
    expect(taintedErr).toContain('SCHEDULE_AUTHORITY_FORBIDDEN');
    expect(authCalls).toBe(1);

    // Trigger occurrence #1 (stays in-flight)
    await fc.advanceTo('2027-01-01T01:00:00.000Z');
    const deadline = Date.now() + 5_000;
    while (!releaseWorker && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const planNow = await app.schedules.get(createdScheduleId);
    expect(planNow?.activeWorkerSessionId).toBeDefined();
    const activeWorkerId = planNow?.activeWorkerSessionId as string;

    // Cancel plan WITHOUT stopActiveWork -> stops future occurrences, leaves in-flight worker controllable!
    const cancelled = await app.schedules.update({
      kind: 'cancel',
      scheduleId: createdScheduleId,
      expectedRevision: planNow?.revision as number,
    });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.nextRunAt).toBeUndefined();
    const workerBefore = await app.getWorkDetail(activeWorkerId);
    expect(workerBefore.summary.workStatus).toBe('active');

    // Release worker -> triggers BACKGROUND_REVIEW which is HARD-DENIED from schedule_create!
    releaseWorker?.();
    const bgDeadline = Date.now() + 5_000;
    while (!bgErr && Date.now() < bgDeadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(bgErr).toContain('FORBIDDEN_IN_BACKGROUND_TURN');
  });
});
