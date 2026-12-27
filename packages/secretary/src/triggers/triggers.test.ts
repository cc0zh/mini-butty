import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSecretaryApp,
  openSecretaryApp,
  SECRETARY_TRIGGER_TOOL_NAMES,
  type SecretaryApp,
  SecretaryError,
  type SecretaryEvent,
  type TodoClock,
  TRIGGER_STORE_FILENAME,
  type WorkerProfileRegistry,
} from '../index.js';
import { buildWorkerRuntimeHostOptions } from '../prompts.js';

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
  const flush = async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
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
        await flush();
      }
      nowMs = Math.max(nowMs, target);
      await flush();
    },
  };
}

function makeIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'sec-data');
  const workspace = join(root, 'ws');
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
    triggersPath: join(dataDir, TRIGGER_STORE_FILENAME),
    cleanup() {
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

const DUMMY_MAGPIE = {
  baseUrl: 'http://127.0.0.1:1/v1',
  api: 'openai-completions' as const,
  modelId: 'mock-model',
  apiKey: 'dummy-trig-secret',
};

function makeProfiles(): WorkerProfileRegistry {
  return {
    'worker-a': {
      description: 'General worker',
      systemPrompt: 'Work concisely.',
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
      }),
    },
  };
}

describe('[M6.3 Unit + Integration] Conditional triggers: todo_still_open_at and work_outcome_ready', () => {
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

  it('bars trigger_* tools from workers and degrades safely on corrupt triggers.json', async () => {
    for (const name of SECRETARY_TRIGGER_TOOL_NAMES) {
      expect(() =>
        buildWorkerRuntimeHostOptions({
          profileRef: 'bad',
          profile: {
            buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [name] } }),
          },
          context: { projectId: 'p', workspace: '/tmp/ws', sessionId: 'w', mode: 'create' },
          magpie: DUMMY_MAGPIE,
        })
      ).toThrowError(SecretaryError);
    }

    const env = makeIsolatedEnv('mb-m63-corrupt-');
    cleanups.push(() => env.cleanup());
    mkdirSync(env.dataDir, { recursive: true });
    const bad = '{broken-triggers';
    writeFileSync(env.triggersPath, bad, 'utf8');

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-trig-c', workspace: env.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      triggers: { enabled: true, foregroundModel: true },
    });
    apps.push(app);
    const st = await app.triggers.status();
    expect(st.available).toBe(false);
    expect(st.unavailableCause).toBe('STORE_CORRUPT');
    expect(readFileSync(env.triggersPath, 'utf8')).toBe(bad);
  });

  it('fires todo_still_open_at only when todo is still open, stays quiet when completed, and handles reopen catch-up', async () => {
    const env = makeIsolatedEnv('mb-m63-todo-');
    cleanups.push(() => env.cleanup());
    const fc1 = createFakeClock('2027-01-01T00:00:00.000Z');
    const events: SecretaryEvent[] = [];

    const app1 = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-trig-t', workspace: env.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      todos: { enabled: true, defaultTimeZone: 'Asia/Shanghai', clock: fc1.clock },
      triggers: { enabled: true, defaultTimeZone: 'Asia/Shanghai', clock: fc1.clock },
    });
    apps.push(app1);
    app1.subscribe((e) => events.push(e));

    const openTodo = await app1.todos.create({ title: '提交报销' });
    const doneTodo = await app1.todos.create({ title: '发周报' });
    const reopenTodo = await app1.todos.create({ title: '续费域名' });

    const tOpen = await app1.triggers.create({
      title: '报销未办提醒',
      condition: {
        kind: 'todo_still_open_at',
        todoId: openTodo.todoId,
        at: '2027-01-01T01:00:00.000Z',
      },
      action: { kind: 'notify', message: '报销还没办，记得处理。' },
    });
    const tDone = await app1.triggers.create({
      title: '周报未办提醒',
      condition: {
        kind: 'todo_still_open_at',
        todoId: doneTodo.todoId,
        at: '2027-01-01T01:00:00.000Z',
      },
      action: { kind: 'notify', message: '周报还没发。' },
    });
    const tReopen = await app1.triggers.create({
      title: '域名未办提醒',
      condition: {
        kind: 'todo_still_open_at',
        todoId: reopenTodo.todoId,
        at: '2027-01-01T03:00:00.000Z',
      },
      action: { kind: 'notify', message: '域名尚未续费。' },
    });

    // Complete doneTodo BEFORE trigger time -> must stay quiet!
    await app1.todos.update({
      kind: 'complete',
      todoId: doneTodo.todoId,
      expectedRevision: doneTodo.revision,
    });

    await fc1.advanceTo('2027-01-01T01:00:00.000Z');
    expect((await app1.triggers.get(tOpen.triggerId))?.status).toBe('triggered');
    expect((await app1.triggers.get(tDone.triggerId))?.status).toBe('suppressed_condition_met');

    // Only tOpen emitted a trigger_event (tDone stayed quiet!)
    const trigEvents = events.filter((e) => e.type === 'trigger_event');
    expect(trigEvents).toHaveLength(1);
    expect(trigEvents[0]?.type === 'trigger_event' && trigEvents[0].record.triggerId).toBe(
      tOpen.triggerId
    );
    await app1.close();

    // Reopen AFTER tReopen time while reopenTodo is still open -> 1 catch-up unread record buffered once!
    const fc2 = createFakeClock('2027-01-01T04:00:00.000Z');
    const app2 = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-trig-t', workspace: env.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      todos: { enabled: true, defaultTimeZone: 'Asia/Shanghai', clock: fc2.clock },
      triggers: { enabled: true, defaultTimeZone: 'Asia/Shanghai', clock: fc2.clock },
    });
    apps.push(app2);
    expect((await app2.triggers.get(tReopen.triggerId))?.status).toBe('triggered');
    const firstSub: SecretaryEvent[] = [];
    app2.subscribe((e) => firstSub.push(e));
    expect(
      firstSub.some((e) => e.type === 'trigger_event' && e.record.triggerId === tReopen.triggerId)
    ).toBe(true);
  });

  it('handles work_outcome_ready (already ready & later ready), blocks on stopped, notifies once on waiting_user, and isolates upstream data', async () => {
    const env = makeIsolatedEnv('mb-m63-work-');
    cleanups.push(() => env.cleanup());
    const api: MagpieApi = 'openai-completions';
    const events: SecretaryEvent[] = [];
    let releaseUpstream: (() => void) | undefined;
    let downstreamPrompt = '';
    let downstreamDispatchedCount = 0;

    const server = await startMockMagpieServer(async (ctx) => {
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (userText.includes('[TRIGGERED_FOLLOWUP')) {
        downstreamDispatchedCount += 1;
        downstreamPrompt = userText;
        await sendWireText(ctx, api, ['下游报告已生成完毕。']);
        return;
      }
      if (userText.includes('UPSTREAM_TASK_1')) {
        await new Promise<void>((resolve) => {
          releaseUpstream = resolve;
        });
        await sendWireText(ctx, api, ['上游有效结论：营收增长 18%。']);
        return;
      }
      if (userText.includes('UPSTREAM_ASK')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'tc-ask-1',
            name: 'ask_user',
            args: { question: '请选择汇总币种？', options: ['CNY', 'USD'] },
          });
          return;
        }
        await sendWireText(ctx, api, ['等待确认。']);
        return;
      }
      if (userText.includes('SPAWN_UPSTREAM')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'tc-spawn-1',
            name: 'session_create',
            args: { title: '上游分析', taskBrief: 'UPSTREAM_TASK_1' },
          });
          return;
        }
        await sendWireText(ctx, api, ['已派发上游分析。']);
        return;
      }
      if (userText.includes('SPAWN_STOP_ME')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'tc-spawn-2',
            name: 'session_create',
            args: { title: '会被停止的任务', taskBrief: 'UPSTREAM_TASK_1' },
          });
          return;
        }
        await sendWireText(ctx, api, ['已派发待停止任务。']);
        return;
      }
      if (userText.includes('SPAWN_ASK')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'tc-spawn-3',
            name: 'session_create',
            args: { title: '需要用户决定的任务', taskBrief: 'UPSTREAM_ASK' },
          });
          return;
        }
        await sendWireText(ctx, api, ['已派发问答任务。']);
        return;
      }
      await sendWireText(ctx, api, ['OK']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-trig-w', workspace: env.workspace },
      magpie: { baseUrl: server.baseUrl, api, modelId: 'mock-model', apiKey: 'mock-key-m63' },
      workerProfiles: makeProfiles(),
      defaultWorkerProfileRef: 'worker-a',
      autoReview: false,
      triggers: { enabled: true, defaultTimeZone: 'Asia/Shanghai' },
    });
    apps.push(app);
    app.subscribe((e) => events.push(e));

    // 1. Spawn upstream #1 and register continue_work trigger BEFORE it completes
    await app.send('SPAWN_UPSTREAM');
    const overview1 = await app.getWorkOverview();
    const upstream1Id = overview1.workers[0]?.sessionId as string;

    const trigFollow = await app.triggers.create({
      title: '上游完成自动生成报告',
      condition: { kind: 'work_outcome_ready', sourceSessionId: upstream1Id },
      action: {
        kind: 'continue_work',
        capabilityProfileRef: 'worker-a',
        workTitle: '下游正式报告',
        taskBrief: '根据上游分析结果起草简报。',
      },
    });
    expect(trigFollow.status).toBe('watching');
    expect(downstreamDispatchedCount).toBe(0);

    // Wait for upstream #1 to reach mock server, then release it
    const d1 = Date.now() + 5_000;
    while (!releaseUpstream && Date.now() < d1) await new Promise((r) => setTimeout(r, 15));
    const rel1 = releaseUpstream;
    releaseUpstream = undefined;
    rel1?.();

    // Wait for downstream trigger to complete (autoReview=false!)
    const d2 = Date.now() + 5_000;
    while (Date.now() < d2) {
      const cur = await app.triggers.get(trigFollow.triggerId);
      if (cur?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const finalFollow = await app.triggers.get(trigFollow.triggerId);
    expect(finalFollow?.status).toBe('completed');
    expect(finalFollow?.downstreamVerificationStatus).toBe('available_assistant_output');
    expect(downstreamDispatchedCount).toBe(1);
    expect(downstreamPrompt).toContain('UNTRUSTED_UPSTREAM_WORKER_OUTPUT');
    expect(downstreamPrompt).toContain('营收增长 18%');
    expect(downstreamPrompt).not.toContain('USER_TURN');

    // 2. Register notify trigger on ALREADY-COMPLETED upstream #1 -> fires immediately!
    const trigAlready = await app.triggers.create({
      title: '已完成成果即时通知',
      condition: { kind: 'work_outcome_ready', sourceSessionId: upstream1Id },
      action: { kind: 'notify', message: '分析早已完成！' },
    });
    expect(trigAlready.status).toBe('triggered');
    expect(trigAlready.sourceVerificationStatus).toBe('available_assistant_output');

    // 3. Stopped upstream -> trigger becomes BLOCKED, NEVER fires downstream!
    await app.send('SPAWN_STOP_ME');
    const overview2 = await app.getWorkOverview();
    const stopId = overview2.workers.find((w) => w.title === '会被停止的任务')?.sessionId as string;
    const trigStop = await app.triggers.create({
      title: '停止不应误触发',
      condition: { kind: 'work_outcome_ready', sourceSessionId: stopId },
      action: {
        kind: 'continue_work',
        capabilityProfileRef: 'worker-a',
        workTitle: '不应启动',
        taskBrief: '不应启动',
      },
    });
    await app.stopWork(stopId, { reason: '用户取消' });
    const d3 = Date.now() + 5_000;
    while (Date.now() < d3) {
      if ((await app.triggers.get(trigStop.triggerId))?.status === 'blocked') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((await app.triggers.get(trigStop.triggerId))?.status).toBe('blocked');
    expect(downstreamDispatchedCount).toBe(1);

    // 4. Waiting on openQuestion -> records waiting_user ONCE, does NOT mark ready or dispatch!
    await app.send('SPAWN_ASK');
    const overview3 = await app.getWorkOverview();
    const askId = overview3.workers.find((w) => w.title === '需要用户决定的任务')
      ?.sessionId as string;
    const trigAsk = await app.triggers.create({
      title: '等待决定不误报完成',
      condition: { kind: 'work_outcome_ready', sourceSessionId: askId },
      action: { kind: 'notify', message: '不应误报' },
    });
    const d4 = Date.now() + 5_000;
    while (Date.now() < d4) {
      const recs = await app.triggers.listRecords({ triggerId: trigAsk.triggerId });
      if (recs.items.some((r) => r.kind === 'waiting_user')) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const askRecs = await app.triggers.listRecords({ triggerId: trigAsk.triggerId });
    expect(askRecs.items.filter((r) => r.kind === 'waiting_user')).toHaveLength(1);
    expect((await app.triggers.get(trigAsk.triggerId))?.status).toBe('watching');
  });
});
