import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  type MockGatewayContext,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSecretaryApp,
  SECRETARY_SILENT_REPLY_TOKEN,
  type SecretaryApp,
  type SecretaryDeliveryRecord,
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

function makeProfiles(): WorkerProfileRegistry {
  return {
    'inc2-fix': {
      description: 'Increment 2 fix regression worker',
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
      }),
    },
  };
}

async function sendTwoCompletionsToolCalls(
  ctx: MockGatewayContext,
  calls: readonly [
    { id: string; name: string; args: Record<string, unknown> },
    { id: string; name: string; args: Record<string, unknown> },
  ]
): Promise<void> {
  ctx.sendSseHeaders();
  await ctx.sendSseJson({
    id: 'chatcmpl-par-1',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'sec-fix',
    choices: [
      {
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: calls.map((c, idx) => ({
            index: idx,
            id: c.id,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.args) },
          })),
        },
        finish_reason: null,
      },
    ],
  });
  await ctx.sendSseJson({
    id: 'chatcmpl-par-1',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'sec-fix',
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
  });
  await ctx.sendDone();
}

describe('[Increment 2 Review Fixes Red-Before-Fix] dispatch order, pause/resume loss, paused revise+supplement, combined wait delivery, withdraw stage seq & trace cursor', () => {
  const cleanups: Array<() => void> = [];
  const apps: SecretaryApp[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      if (!app.isClosed) {
        await app.close();
      }
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  });

  it('Fix 1: parallel session_create preserves #1/#2 assignmentSeq when #1 has useGoal=true and #2 has no Goal', async () => {
    const env = createIsolatedEnv('mb-sec-fix1-order-');
    cleanups.push(() => env.cleanup());

    let goalSeq = 0;
    let noGoalSeq = 0;
    let listItems: Array<{ title: string; assignmentSeq: number }> = [];

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-fix') {
        if (userText === 'CREATE_BOTH_PAR') {
          if (toolOutputs.length === 0) {
            await sendTwoCompletionsToolCalls(ctx, [
              {
                id: 'tc_goal_first',
                name: 'session_create',
                args: {
                  title: 'First-WithGoal',
                  taskBrief: 'TASK_GOAL',
                  useGoal: true,
                  goalText: 'Goal 1',
                },
              },
              {
                id: 'tc_nogoal_second',
                name: 'session_create',
                args: {
                  title: 'Second-NoGoal',
                  taskBrief: 'TASK_NOGOAL',
                  useGoal: false,
                },
              },
            ]);
            return;
          }
          for (const raw of toolOutputs) {
            const parsed = JSON.parse(raw) as { title: string; assignmentSeq: number };
            if (parsed.title === 'First-WithGoal') goalSeq = parsed.assignmentSeq;
            if (parsed.title === 'Second-NoGoal') noGoalSeq = parsed.assignmentSeq;
          }
          await sendWireText(ctx, api, ['dispatched_both']);
          return;
        }
        if (userText === 'LIST_ASSIGN') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tc_list',
              name: 'session_list',
              args: { orderBy: 'assignment' },
            });
            return;
          }
          const parsed = JSON.parse(toolOutputs[0] ?? '{}') as {
            items: Array<{ title: string; assignmentSeq: number }>;
          };
          listItems = parsed.items;
          await sendWireText(ctx, api, ['listed']);
          return;
        }
        await sendWireText(ctx, api, [SECRETARY_SILENT_REPLY_TOKEN]);
        return;
      }

      if (userText.includes('TASK_NOGOAL')) {
        await sendWireText(ctx, api, ['NO_GOAL_DONE']);
        return;
      }
      await sendWireText(ctx, api, ['GOAL_DONE']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-fix1', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-fix',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-fix',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
      autoReview: false,
    });
    apps.push(app);

    await app.send('CREATE_BOTH_PAR');
    await app.send('LIST_ASSIGN');

    expect(goalSeq).toBe(1);
    expect(noGoalSeq).toBe(2);
    expect(listItems.map((i) => `${i.assignmentSeq}:${i.title}`)).toEqual([
      '1:First-WithGoal',
      '2:Second-NoGoal',
    ]);
  });

  it('Fix 2: in-flight pause preserves unfinished work across abort settlement, resume accepts optional reason and auto-redispatches once', async () => {
    const env = createIsolatedEnv('mb-sec-fix2-pause-resume-');
    cleanups.push(() => env.cleanup());

    const wStarted = createDeferred<void>();
    const wRelease = createDeferred<void>();
    let workerCalls = 0;
    let workerId = '';
    let resumeToolError = false;
    let resumeDispatchedPending: boolean | undefined;
    const deliveries: SecretaryDeliveryRecord[] = [];
    const delivered = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-fix') {
        if (userText === 'START_WORK') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tc_c',
              name: 'session_create',
              args: { title: 'PauseResumeWork', taskBrief: 'DO_REPORT' },
            });
            return;
          }
          workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'PAUSE_NOW') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tc_p',
              name: 'session_control',
              args: { sessionId: workerId, action: 'pause', reason: '先暂停一下' },
            });
            return;
          }
          await sendWireText(ctx, api, ['paused']);
          return;
        }
        if (userText === 'RESUME_NOW' || userText === 'RESUME_AGAIN') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: `tc_r_${userText}`,
              name: 'session_control',
              args: { sessionId: workerId, action: 'resume', reason: '用户要求继续' },
            });
            return;
          }
          const raw = toolOutputs[0] ?? '';
          if (raw.includes('Invalid session_control arguments')) {
            resumeToolError = true;
          } else {
            const parsed = JSON.parse(raw) as { result?: { dispatchedPending?: boolean } };
            resumeDispatchedPending = parsed.result?.dispatchedPending;
          }
          await sendWireText(ctx, api, ['resumed']);
          return;
        }
        // Background review turn
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tc_read',
              name: 'session_read',
              args: { sessionId: workerId, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['REPORT_DELIVERED: FINAL_OK']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      workerCalls += 1;
      if (workerCalls === 1) {
        wStarted.resolve();
        await wRelease.promise;
        if (ctx.rawResponse.writableEnded || ctx.rawResponse.destroyed) return;
      }
      await sendWireText(ctx, api, ['FINAL_OK']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-fix2', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-fix',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-fix',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') {
        deliveries.push(ev.delivery);
        delivered.resolve();
      }
    });

    await app.send('START_WORK');
    await withTimeout(wStarted.promise, 10_000, 'worker did not start');
    await app.send('PAUSE_NOW');

    const ovPaused = await app.getWorkOverview();
    const pausedWorker = ovPaused.workers.find((w) => w.sessionId === workerId);
    expect(pausedWorker?.workStatus).toBe('paused');
    expect(pausedWorker?.hasPendingDispatch).toBe(true);
    expect(deliveries.length).toBe(0);

    const resResume = await app.send('RESUME_NOW');
    expect(resResume.executed).toBe(true);
    if (resResume.executed) {
      expect(resResume.toolCalls[0]?.isError).toBe(false);
    }
    expect(resumeToolError).toBe(false);
    expect(resumeDispatchedPending).toBe(true);

    wRelease.resolve();
    await withTimeout(delivered.promise, 10_000, 'resumed worker did not deliver proactively');
    expect(deliveries.length).toBe(1);
    expect(deliveries[0]?.kind).toBe('completed');
    expect(deliveries[0]?.inspected).toBe(true);
    expect(workerCalls).toBe(2);

    // Second resume must be a no-op (must NOT re-run completed work).
    resumeDispatchedPending = undefined;
    await app.send('RESUME_AGAIN');
    expect(resumeDispatchedPending).toBe(false);
    expect(workerCalls).toBe(2);
  });

  it('Fix 3: paused revise followed by supplement delivers ALL effective revised content, instruction and supplement on first resume (without superseded R1)', async () => {
    const env = createIsolatedEnv('mb-sec-fix3-revise-supp-');
    cleanups.push(() => env.cleanup());

    const wStarted = createDeferred<void>();
    const wRelease = createDeferred<void>();
    const workerPrompts: string[] = [];
    let workerId = '';
    const delivered = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-fix') {
        if (userText === 'REQ_R1_OBSOLETE_ALPHA') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tc_c',
              name: 'session_create',
              args: { title: 'RevSuppWork', taskBrief: 'REQ_R1_OBSOLETE_ALPHA' },
            });
            return;
          }
          workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['created']);
          return;
        }
        if (userText === 'PAUSE_IT') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tc_p',
              name: 'session_control',
              args: { sessionId: workerId, action: 'pause' },
            });
            return;
          }
          await sendWireText(ctx, api, ['paused']);
          return;
        }
        if (userText === 'REVISE_IT') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tc_rev',
              name: 'session_send',
              args: {
                sessionId: workerId,
                mode: 'revise',
                requirement: 'R2_ACTIVE_ONLY_BETA',
                instruction: 'I2_EXEC_FORMAT_TABLE',
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['revised_held']);
          return;
        }
        if (userText === 'SUPP_IT') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tc_sup',
              name: 'session_send',
              args: {
                sessionId: workerId,
                mode: 'supplement',
                instruction: 'S1_EXCLUDE_ZERO_GAMMA',
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['supp_held']);
          return;
        }
        if (userText === 'RESUME_IT') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tc_res',
              name: 'session_control',
              args: { sessionId: workerId, action: 'resume' },
            });
            return;
          }
          await sendWireText(ctx, api, ['resumed']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tc_rd',
              name: 'session_read',
              args: { sessionId: workerId, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['DELIVERED_R2_S1']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      workerPrompts.push(userText);
      if (workerPrompts.length === 1) {
        wStarted.resolve();
        await wRelease.promise;
        if (ctx.rawResponse.writableEnded || ctx.rawResponse.destroyed) return;
      }
      await sendWireText(ctx, api, ['DONE_R2_S1']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-fix3', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-fix',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-fix',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') delivered.resolve();
    });

    await app.send('REQ_R1_OBSOLETE_ALPHA');
    await withTimeout(wStarted.promise, 10_000, 'worker did not start');
    await app.send('PAUSE_IT');
    await app.send('REVISE_IT');
    await app.send('SUPP_IT');
    await app.send('RESUME_IT');
    wRelease.resolve();
    await withTimeout(delivered.promise, 10_000, 'worker did not deliver');

    const firstResumedPrompt = workerPrompts[1] ?? '';
    expect(firstResumedPrompt).toContain('R2_ACTIVE_ONLY_BETA');
    expect(firstResumedPrompt).toContain('I2_EXEC_FORMAT_TABLE');
    expect(firstResumedPrompt).toContain('S1_EXCLUDE_ZERO_GAMMA');
    expect(firstResumedPrompt).not.toContain('REQ_R1_OBSOLETE_ALPHA');
  });

  it('Fix 4a: wait_for holds first finished work silently and delivers ONCE with provenance when both finish', async () => {
    const env = createIsolatedEnv('mb-sec-fix4a-bundle-');
    cleanups.push(() => env.cleanup());

    const w1Gate = createDeferred<void>();
    const w2Gate = createDeferred<void>();
    const w1Started = createDeferred<void>();
    const w2Started = createDeferred<void>();
    const deliveries: SecretaryDeliveryRecord[] = [];
    const combinedDelivered = createDeferred<void>();
    let w1Id = '';
    let w2Id = '';
    let w1Calls = 0;
    let w2Calls = 0;
    let waitForError = false;

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-fix') {
        if (userText === 'START_PAIR') {
          if (toolOutputs.length === 0) {
            await sendTwoCompletionsToolCalls(ctx, [
              { id: 'b_c1', name: 'session_create', args: { title: 'Part-A', taskBrief: 'RUN_A' } },
              { id: 'b_c2', name: 'session_create', args: { title: 'Part-B', taskBrief: 'RUN_B' } },
            ]);
            return;
          }
          for (const raw of toolOutputs) {
            const p = JSON.parse(raw) as { title: string; sessionId: string };
            if (p.title === 'Part-A') w1Id = p.sessionId;
            if (p.title === 'Part-B') w2Id = p.sessionId;
          }
          await sendWireText(ctx, api, ['both_started']);
          return;
        }
        if (userText === 'HOLD_TOGETHER') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'b_wait',
              name: 'session_control',
              args: {
                sessionId: w1Id,
                action: 'wait_for',
                waitForSessionIds: [w2Id],
                reason: '等两份齐了只给一次综合答复',
              },
            });
            return;
          }
          if ((toolOutputs[0] ?? '').includes('Invalid session_control arguments')) {
            waitForError = true;
          }
          await sendWireText(ctx, api, ['will_combine']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendTwoCompletionsToolCalls(ctx, [
              { id: 'b_r1', name: 'session_read', args: { sessionId: w1Id, view: 'result' } },
              { id: 'b_r2', name: 'session_read', args: { sessionId: w2Id, view: 'result' } },
            ]);
            return;
          }
          await sendWireText(ctx, api, ['COMBINED_REPLY: A=100, B=200']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('RUN_A')) {
        w1Calls += 1;
        w1Started.resolve();
        await w1Gate.promise;
        await sendWireText(ctx, api, ['RESULT_A=100']);
        return;
      }
      w2Calls += 1;
      w2Started.resolve();
      await w2Gate.promise;
      await sendWireText(ctx, api, ['RESULT_B=200']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-fix4a', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-fix',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-fix',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') {
        deliveries.push(ev.delivery);
        combinedDelivered.resolve();
      }
    });

    await app.send('START_PAIR');
    await withTimeout(Promise.all([w1Started.promise, w2Started.promise]), 10_000, 'pair start');
    await app.send('HOLD_TOGETHER');
    expect(waitForError).toBe(false);

    // Finish A first — must NOT emit any premature delivery!
    w1Gate.resolve();
    await new Promise((r) => setTimeout(r, 400));
    expect(deliveries.length).toBe(0);

    // Finish B — must emit ONE combined delivery with both sources, zero re-runs!
    w2Gate.resolve();
    await withTimeout(combinedDelivered.promise, 10_000, 'combined delivery');
    await new Promise((r) => setTimeout(r, 200));

    expect(deliveries.length).toBe(1);
    expect(deliveries[0]?.kind).toBe('completed');
    expect(deliveries[0]?.inspected).toBe(true);
    expect(deliveries[0]?.sources?.map((s) => s.sessionId).sort()).toEqual([w1Id, w2Id].sort());
    expect(w1Calls).toBe(1);
    expect(w2Calls).toBe(1);
  });

  it('Fix 4b: standalone silent NO_REPLY after inspection emits honest fallback without leaking internal tool name or claiming unread', async () => {
    const env = createIsolatedEnv('mb-sec-fix4b-fallback-');
    cleanups.push(() => env.cleanup());

    let workerId = '';
    const delivered = createDeferred<SecretaryDeliveryRecord>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-fix') {
        if (userText === 'GO_SOLO') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 's_c',
              name: 'session_create',
              args: { title: 'SoloWork', taskBrief: 'DO_SOLO' },
            });
            return;
          }
          workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 's_rd',
              name: 'session_read',
              args: { sessionId: workerId, view: 'result' },
            });
            return;
          }
          // Reads output (inspected=true) then mistakenly replies NO_REPLY with no follow-up!
          await sendWireText(ctx, api, [SECRETARY_SILENT_REPLY_TOKEN]);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      await sendWireText(ctx, api, ['SOLO_OUTPUT_OK']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-fix4b', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-fix',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-fix',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') delivered.resolve(ev.delivery);
    });

    await app.send('GO_SOLO');
    const rec = await withTimeout(delivered.promise, 10_000, 'fallback delivery');
    expect(rec.kind).toBe('partial');
    expect(rec.inspected).toBe(true);
    expect(rec.summary).not.toContain('session_read');
    expect(rec.summary).not.toContain('尚未完成对当前有效要求的核验');
  });

  it('Fix 5 (low-cost): withdraw_delivery does not cause next session_send to reuse withdrawn stageVersion', async () => {
    const env = createIsolatedEnv('mb-sec-fix5-stageseq-');
    cleanups.push(() => env.cleanup());

    const w1Started = createDeferred<void>();
    const w1Gate = createDeferred<void>();
    let workerId = '';
    let v2DeliveryId = '';
    let v3StageVersion = 0;

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-fix') {
        if (userText === 'CREATE') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'w_c',
              name: 'session_create',
              args: { title: 'WithdrawSeq', taskBrief: 'STEP_1' },
            });
            return;
          }
          workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['c']);
          return;
        }
        if (userText === 'QUEUE_V2') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'w_q2',
              name: 'session_send',
              args: { sessionId: workerId, instruction: 'STEP_2_WITHDRAWN', mode: 'followup' },
            });
            return;
          }
          v2DeliveryId = (JSON.parse(toolOutputs[0] ?? '{}') as { deliveryId: string }).deliveryId;
          await sendWireText(ctx, api, ['q2']);
          return;
        }
        if (userText === 'WITHDRAW_V2') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'w_wd',
              name: 'session_control',
              args: { sessionId: workerId, action: 'withdraw_delivery', deliveryId: v2DeliveryId },
            });
            return;
          }
          await sendWireText(ctx, api, ['wd']);
          return;
        }
        if (userText === 'SEND_V3') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'w_s3',
              name: 'session_send',
              args: { sessionId: workerId, instruction: 'STEP_3', mode: 'followup' },
            });
            return;
          }
          v3StageVersion = (JSON.parse(toolOutputs[0] ?? '{}') as { stageVersion: number })
            .stageVersion;
          await sendWireText(ctx, api, ['s3']);
          return;
        }
        await sendWireText(ctx, api, [SECRETARY_SILENT_REPLY_TOKEN]);
        return;
      }

      if (userText.includes('STEP_1')) {
        w1Started.resolve();
        await w1Gate.promise;
      }
      await sendWireText(ctx, api, [`OK:${userText}`]);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-fix5', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-fix',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-fix',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
      autoReview: false,
    });
    apps.push(app);

    await app.send('CREATE');
    await withTimeout(w1Started.promise, 10_000, 'step 1 started');
    await app.send('QUEUE_V2');
    await app.send('WITHDRAW_V2');
    w1Gate.resolve();
    await app.send('SEND_V3');

    const detail = await app.getWorkDetail(workerId);
    expect(v3StageVersion).toBe(3);
    expect(
      detail.stages.some((s) => s.stageVersion === 2 && s.settlement === 'cancelled_pre_exec')
    ).toBe(true);
  });

  it('Fix 6 (low-cost): session_read view="traces" provides nextBeforeExecutionId cursor immune to cross-turn insertion', async () => {
    const env = createIsolatedEnv('mb-sec-fix6-tracecursor-');
    cleanups.push(() => env.cleanup());

    let secId = '';
    let page1: { traces: Array<{ executionId: string }>; nextBeforeExecutionId?: string } = {
      traces: [],
    };
    let page2: { traces: Array<{ executionId: string }> } = { traces: [] };

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (userText === 'READ_P1') {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'tr_p1',
            name: 'session_read',
            args: { sessionId: secId, view: 'traces', traceLimit: 1 },
          });
          return;
        }
        page1 = JSON.parse(toolOutputs[0] ?? '{}') as typeof page1;
        await sendWireText(ctx, api, ['p1']);
        return;
      }
      if (userText === 'READ_P2') {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'tr_p2',
            name: 'session_read',
            args: {
              sessionId: secId,
              view: 'traces',
              traceLimit: 1,
              beforeExecutionId: page1.nextBeforeExecutionId,
            },
          });
          return;
        }
        page2 = JSON.parse(toolOutputs[0] ?? '{}') as typeof page2;
        await sendWireText(ctx, api, ['p2']);
        return;
      }
      await sendWireText(ctx, api, ['ack']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-fix6', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-fix',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-fix',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
      autoReview: false,
    });
    apps.push(app);
    secId = app.secretarySessionId;

    await app.send('WARM_1');
    await app.send('WARM_2');
    await app.send('READ_P1');
    expect(page1.nextBeforeExecutionId).toBeTruthy();

    await app.send('READ_P2');
    expect(page2.traces.length).toBe(1);
    expect(page2.traces[0]?.executionId).not.toBe(page1.traces[0]?.executionId);
  });
});
