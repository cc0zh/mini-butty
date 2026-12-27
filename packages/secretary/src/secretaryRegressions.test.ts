import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  withTimeout,
} from '@mini-butty/engine/testing';
import { createSessionRuntime, RuntimeError } from '@mini-butty/runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSecretaryApp,
  openSecretaryApp,
  type SecretaryApp,
  SecretaryError,
  type WorkerProfileRegistry,
} from './index.js';
import { SerializedSecretaryStore, writeJsonAtomically } from './storage.js';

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

function makeSimpleProfiles(): WorkerProfileRegistry {
  return {
    'simple-worker': {
      description: 'Minimal worker profile',
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
      }),
    },
  };
}

describe('[M4.2 Regressions] B (DELIVERY_CONFLICT), D1 (queued fresh index), and continueWork crash/write-failure guards', () => {
  const cleanups: Array<() => void> = [];
  const apps: SecretaryApp[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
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

  it('Regression B: preserves queued Turn B trusted originalUserRequest after DELIVERY_CONFLICT, supports idempotent retry, and isolates mixed deliveryIds', async () => {
    const env = createIsolatedEnv('mb-sec-reg-b-');
    cleanups.push(() => env.cleanup());

    const turnAArrived = createDeferred<void>();
    const turnARelease = createDeferred<void>();
    const delegatedById = new Map<string, string>();
    let bExecCount = 0;

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-b') {
        if (userText === 'TURN_A_HOLD') {
          turnAArrived.resolve();
          await turnARelease.promise;
          await sendWireText(ctx, api, ['A_DONE']);
          return;
        }

        if (userText.startsWith('TURN_LEGIT:')) {
          if (toolOutputs.length === 0) {
            if (userText.includes('B_LEGIT')) {
              bExecCount += 1;
            }
            const tag = userText.slice('TURN_LEGIT:'.length);
            await sendWireToolCall(ctx, api, {
              id: `call_${tag}`,
              name: 'session_create',
              args: { title: `Work_${tag}`, taskBrief: `TASK_${tag}` },
            });
            return;
          }
          const outText = toolOutputs[0] ?? '';
          let parsed: { sessionId?: string } = {};
          try {
            parsed = JSON.parse(outText) as { sessionId?: string };
          } catch {
            // Tool returned error text instead of JSON
          }
          if (parsed.sessionId) {
            delegatedById.set(userText, parsed.sessionId);
          }
          await sendWireText(ctx, api, [`DELEGATED:${outText}`]);
          return;
        }

        await sendWireText(ctx, api, [`UNEXPECTED:${userText}`]);
        return;
      }

      await sendWireText(ctx, api, [`WRK_OK:${userText}`]);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-reg-b', workspace: env.workspace },
      magpie: { baseUrl: server.baseUrl, api: 'openai-completions', modelId: 'sec-b', apiKey: 'k' },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-b',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
      autoReview: false,
    });
    apps.push(app);

    const rA = await app.deliver('TURN_A_HOLD', { deliveryId: 'del-a' });
    expect(rA.initialStatus).toBe('running');
    await withTimeout(turnAArrived.promise, 5000, 'Turn A arrived');

    const legitBText = 'TURN_LEGIT:B_LEGIT_中文🚀';
    const rB = await app.deliver(legitBText, { deliveryId: 'del-b' });
    expect(rB.initialStatus).toBe('queued');

    // Concurrent idempotent retry with same deliveryId + same payload reuses queued delivery
    const rBRetry = await app.deliver(legitBText, { deliveryId: 'del-b' });
    expect(rBRetry.deduplicated).toBe(true);

    // Conflicting payload on same deliveryId is rejected with DELIVERY_CONFLICT and MUST NOT corrupt Turn B
    await expect(
      app.deliver('TURN_CONFLICT:SHOULD_NOT_WIN', { deliveryId: 'del-b' })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof RuntimeError && err.code === 'DELIVERY_CONFLICT'
    );

    // Mixed distinct queued deliveries del-c and del-d
    const rC = await app.deliver('TURN_LEGIT:C_MIXED', { deliveryId: 'del-c' });
    const rD = await app.deliver('TURN_LEGIT:D_MIXED', { deliveryId: 'del-d' });

    turnARelease.resolve();
    const [resA, resB, resBRetry, resC, resD] = await Promise.all([
      rA.result,
      rB.result,
      rBRetry.result,
      rC.result,
      rD.result,
    ]);

    expect(resA.outcome).toBe('completed');
    expect(resB.outcome).toBe('completed');
    expect(resBRetry.outcome).toBe('completed');
    expect(bExecCount).toBe(1);
    expect(resB.text).not.toContain('Trusted active user turn context is missing');
    expect(resC.outcome).toBe('completed');
    expect(resD.outcome).toBe('completed');

    const widB = delegatedById.get(legitBText);
    const widC = delegatedById.get('TURN_LEGIT:C_MIXED');
    const widD = delegatedById.get('TURN_LEGIT:D_MIXED');
    expect(widB).toBeTruthy();
    expect(widC).toBeTruthy();
    expect(widD).toBeTruthy();

    expect((await app.getWorkDetail(widB ?? '')).summary.originalUserRequest).toBe(legitBText);
    expect((await app.getWorkDetail(widC ?? '')).summary.originalUserRequest).toBe(
      'TURN_LEGIT:C_MIXED'
    );
    expect((await app.getWorkDetail(widD ?? '')).summary.originalUserRequest).toBe(
      'TURN_LEGIT:D_MIXED'
    );

    // Conflicting text never entered work state or persisted main transcript
    const overview = await app.getWorkOverview();
    expect(overview.workers).toHaveLength(3);
    expect(JSON.stringify(overview)).not.toContain('SHOULD_NOT_WIN');

    await app.close();
    const rt = await createSessionRuntime({ dataDir: join(env.dataDir, 'runtime') });
    const mainPage = await rt.readSessionMessages({
      projectId: 'proj-reg-b',
      sessionId: app.secretarySessionId,
      workspace: env.workspace,
      limit: 20,
    });
    expect(JSON.stringify(mainPage.items)).not.toContain('SHOULD_NOT_WIN');
    await rt.close();
  });

  it('Regression D1: queued Turn B receives fresh [secretary-work-index] assembled right before execution without waiting for Worker or causing DELIVERY_CONFLICT', async () => {
    const env = createIsolatedEnv('mb-sec-reg-d1-');
    cleanups.push(() => env.cleanup());

    const turnAArrived = createDeferred<void>();
    const turnARelease = createDeferred<void>();
    const workerHold = createDeferred<void>();
    const workerArrived = createDeferred<void>();
    let turnBFirstWirePayload = '';
    let delegatedWorkerId = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-d1') {
        if (userText === 'A_DELEGATE_HOLD') {
          if (toolOutputs.length === 0) {
            turnAArrived.resolve();
            await turnARelease.promise;
            await sendWireToolCall(ctx, api, {
              id: 'call_d1_a',
              name: 'session_create',
              args: { title: '动态索引测试任务🚀', taskBrief: 'HOLD_WORKER_D1' },
            });
            return;
          }
          delegatedWorkerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string })
            .sessionId;
          // Turn A returns immediately WITHOUT waiting for Worker completion!
          await sendWireText(ctx, api, ['A_DELEGATED_AND_RETURNED']);
          return;
        }

        if (userText === 'B_CHECK_FRESH_INDEX') {
          if (turnBFirstWirePayload === '') {
            turnBFirstWirePayload = JSON.stringify(ctx.request.body.messages ?? []);
          }
          await sendWireText(ctx, api, ['B_SAW_INDEX']);
          return;
        }

        await sendWireText(ctx, api, ['OK']);
        return;
      }

      // Worker holds on barrier so A finishes before Worker finishes!
      workerArrived.resolve();
      await workerHold.promise;
      await sendWireText(ctx, api, ['WORKER_D1_DONE']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-reg-d1', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-d1',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-d1',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
      autoReview: false,
    });
    apps.push(app);

    // 1. Start Turn A (total=0 at enqueue time)
    const rA = await app.deliver('A_DELEGATE_HOLD', { deliveryId: 'd1-a' });
    await withTimeout(turnAArrived.promise, 5000, 'Turn A arrived');

    // 2. While Turn A has NOT delegated yet (total=0), queue Turn B!
    const rB = await app.deliver('B_CHECK_FRESH_INDEX', { deliveryId: 'd1-b' });
    expect(rB.initialStatus).toBe('queued');

    // 3. Release Turn A -> A creates Worker #1 (held on workerHold) and finishes BEFORE Worker #1 completes!
    turnARelease.resolve();
    const resA = await rA.result;
    expect(resA.outcome).toBe('completed');
    expect(resA.text).toBe('A_DELEGATED_AND_RETURNED');
    await withTimeout(workerArrived.promise, 5000, 'Worker D1 arrived');

    // 4. Turn B executes while Worker #1 is STILL pending/running -> Turn B's FIRST request MUST show total=1!
    const resB = await rB.result;
    expect(resB.outcome).toBe('completed');
    expect(turnBFirstWirePayload).toContain('Managed works (total=1');
    expect(turnBFirstWirePayload).toContain(delegatedWorkerId);
    expect(turnBFirstWirePayload).toContain('动态索引测试任务🚀');

    // 5. Retrying Turn B with same deliveryId after dynamic index changed MUST remain idempotent (no DELIVERY_CONFLICT)!
    const rBDedup = await app.deliver('B_CHECK_FRESH_INDEX', { deliveryId: 'd1-b' });
    expect(rBDedup.deduplicated).toBe(true);
    expect((await rBDedup.result).text).toBe('B_SAW_INDEX');

    workerHold.resolve();
    const dl = Date.now() + 5000;
    while (Date.now() < dl) {
      const d = await app.getWorkDetail(delegatedWorkerId);
      if (d.summary.settlement === 'settled') break;
      await new Promise((r) => setTimeout(r, 15));
    }
  });

  it('Issue 3: guards against continueWork store-write failure, runtime interrupted on settled stage, and untracked post-stage crash without impersonating old results', async () => {
    const env = createIsolatedEnv('mb-sec-issue3-');
    cleanups.push(() => env.cleanup());

    let workerSessionId = '';
    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-3') {
        if (userText === 'DELEGATE_1') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'i3_del',
              name: 'session_create',
              args: { title: 'Stage1Valid', taskBrief: 'STAGE_1_JOB' },
            });
            return;
          }
          workerSessionId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['delegated']);
          return;
        }
        if (userText === 'CONTINUE_2') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'i3_cont',
              name: 'session_send',
              args: { sessionId: workerSessionId, instruction: 'STAGE_2_JOB' },
            });
            return;
          }
          await sendWireText(ctx, api, [toolOutputs[0] ?? '']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText === 'STAGE_1_JOB') {
        await sendWireText(ctx, api, ['STAGE_1_VERIFIED_OUTPUT']);
        return;
      }
      await sendWireText(ctx, api, ['STAGE_2_UNTRACKED_OUTPUT']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-i3', workspace: env.workspace },
      magpie: { baseUrl: server.baseUrl, api: 'openai-completions', modelId: 'sec-3', apiKey: 'k' },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-3',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
      autoReview: false,
    });
    apps.push(app);

    await app.send('DELEGATE_1');
    const dl1 = Date.now() + 5000;
    while (Date.now() < dl1) {
      const d = await app.getWorkDetail(workerSessionId);
      if (d.summary.settlement === 'settled') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const d1 = await app.getWorkDetail(workerSessionId);
    expect(d1.result.available).toBe(true);
    expect(d1.result.messages[0]?.text).toBe('STAGE_1_VERIFIED_OUTPUT');

    // Case A: Reproducible in-process store.mutate failure AFTER workerSession.deliver accepted!
    const origMutate = SerializedSecretaryStore.prototype.mutate;
    let failedOnce = false;
    vi.spyOn(SerializedSecretaryStore.prototype, 'mutate').mockImplementation(function (
      this: SerializedSecretaryStore,
      mutator
    ) {
      if (!failedOnce) {
        failedOnce = true;
        return Promise.reject(
          new SecretaryError('WRITE_FAILED', 'Simulated secretary.json write failure')
        );
      }
      return origMutate.call(this, mutator);
    });

    await app.send('CONTINUE_2');
    // Immediately after in-process write failure, old Stage 1 result MUST NOT impersonate current availability!
    const afterWriteFail = await app.getWorkDetail(workerSessionId);
    expect(afterWriteFail.result.available).toBe(false);
    expect(afterWriteFail.result.verificationStatus).toBe('unsettled_unknown');

    await app.close();

    // Wait a moment? No — close drained runtime, so traces.json now has Stage 2 prompt trace while secretary.json still shows Stage 1 settled!
    // Reopen MUST detect the untracked newer prompt execution in traces.json and refuse to impersonate Stage 1!
    const reopenedDesync = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-i3', workspace: env.workspace },
      magpie: { baseUrl: server.baseUrl, api: 'openai-completions', modelId: 'sec-3', apiKey: 'k' },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-3',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
      autoReview: false,
    });
    apps.push(reopenedDesync);

    const detailAfterReopen = await reopenedDesync.getWorkDetail(workerSessionId);
    expect(detailAfterReopen.result.available).toBe(false);
    expect(detailAfterReopen.result.verificationStatus).toBe('unsettled_unknown');
    await reopenedDesync.close();

    // Case B: Settled stage in secretary.json, while runtime index.json has status='in_flight' (crashed mid-stage2 before secretary.json committed)
    const rtIdxPath = join(env.dataDir, 'runtime', 'index.json');
    const rtIdx = JSON.parse(readFileSync(rtIdxPath, 'utf8')) as {
      sessions: Record<string, Record<string, unknown>>;
    };
    const rtRec = rtIdx.sessions[workerSessionId];
    if (rtRec) {
      rtRec.status = 'in_flight';
      rtRec.activeRun = {
        executionId: 'crashed-before-sec-commit-exec',
        runId: 'crashed-before-sec-commit-run',
        kind: 'prompt',
        startedAt: new Date().toISOString(),
      };
      writeJsonAtomically(rtIdxPath, rtIdx);
    }
    // Reset secretary.json stage[0] back to settled to isolate Case B directly
    const secPath = join(env.dataDir, 'secretary.json');
    const secRaw = JSON.parse(readFileSync(secPath, 'utf8')) as {
      workers: Record<
        string,
        { currentStageVersion: number; stages: Array<Record<string, unknown>> }
      >;
    };
    const wRaw = secRaw.workers[workerSessionId];
    if (wRaw?.stages[0]) {
      wRaw.currentStageVersion = 1;
      wRaw.stages[0].settlement = 'settled';
      wRaw.stages = [wRaw.stages[0]];
      writeJsonAtomically(secPath, secRaw);
    }

    const reopenedInterrupted = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-i3', workspace: env.workspace },
      magpie: { baseUrl: server.baseUrl, api: 'openai-completions', modelId: 'sec-3', apiKey: 'k' },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-3',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
      autoReview: false,
    });
    apps.push(reopenedInterrupted);

    const detailInterrupted = await reopenedInterrupted.getWorkDetail(workerSessionId);
    expect(detailInterrupted.result.available).toBe(false);
    expect(detailInterrupted.result.verificationStatus).toBe('interrupted');
  });

  for (const api of ['openai-completions', 'openai-responses'] as const) {
    it(`(${api}) handles whitespace-trimmed deliveryId conflict, single-char/Unicode queued turns, and fresh index on both wire protocols`, async () => {
      const env = createIsolatedEnv(`mb-sec-reg-var-${api}-`);
      cleanups.push(() => env.cleanup());

      const turnAArrived = createDeferred<void>();
      const turnARelease = createDeferred<void>();
      let bWirePayload = '';
      let bWorkerId = '';

      const server = await startMockMagpieServer(async (ctx) => {
        const model = ctx.request.body.model;
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        if (model === 'sec-var-reg') {
          if (userText === 'A') {
            if (toolOutputs.length === 0) {
              turnAArrived.resolve();
              await turnARelease.promise;
              await sendWireToolCall(ctx, api, {
                id: 'vr_del_a',
                name: 'session_create',
                args: { title: '甲', taskBrief: 'W_A' },
              });
              return;
            }
            await sendWireText(ctx, api, ['A_OK']);
            return;
          }

          if (userText === '算') {
            if (toolOutputs.length === 0) {
              bWirePayload = JSON.stringify(
                api === 'openai-responses' ? ctx.request.body.input : ctx.request.body.messages
              );
              await sendWireToolCall(ctx, api, {
                id: 'vr_del_b',
                name: 'session_create',
                args: { title: '乙🚀', taskBrief: 'W_B' },
              });
              return;
            }
            bWorkerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
            await sendWireText(ctx, api, ['B_OK']);
            return;
          }

          await sendWireText(ctx, api, ['ECHO']);
          return;
        }

        await sendWireText(ctx, api, ['WRK_DONE']);
      });
      servers.push(server);

      const app = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-var-reg', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-var-reg', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'wrk-var-reg', apiKey: 'k' },
        workerProfiles: makeSimpleProfiles(),
      });
      apps.push(app);

      const rA = await app.deliver('A', { deliveryId: 'del-a' });
      await withTimeout(turnAArrived.promise, 5000, 'turn A arrived');

      // Trimmed vs untrimmed deliveryId variant with single-char Unicode input
      const rB = await app.deliver('算', { deliveryId: '  del-u-🚀  ' });
      expect(rB.initialStatus).toBe('queued');

      await expect(app.deliver('冲突', { deliveryId: 'del-u-🚀' })).rejects.toSatisfy(
        (err: unknown) => err instanceof RuntimeError && err.code === 'DELIVERY_CONFLICT'
      );

      // Empty/whitespace input queued safely as empty string or rejected only on NUL
      const rEmpty = await app.deliver('', { deliveryId: 'del-empty' });

      turnARelease.resolve();
      const [resA, resB, resEmpty] = await Promise.all([rA.result, rB.result, rEmpty.result]);
      expect(resA.outcome).toBe('completed');
      expect(resB.outcome).toBe('completed');
      expect(resEmpty.outcome).toBe('completed');
      expect(bWirePayload).toContain('Managed works (total=1');
      expect((await app.getWorkDetail(bWorkerId)).summary.originalUserRequest).toBe('算');
    });
  }

  it('goalAutoContinuation: links internal_continuation E2 GoalResult & text cleanly live and on reopen without misclassifying E2 as untracked or impersonating E1', async () => {
    const env = createIsolatedEnv('mb-sec-autocont-');
    cleanups.push(() => env.cleanup());

    let workerSessionId = '';
    let workerHttpCount = 0;

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-ac') {
        if (userText === 'DELEGATE_AUTO_GOAL') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'ac_del',
              name: 'session_create',
              args: {
                title: '自动续跑统计🚀',
                taskBrief: 'AUTO_GOAL_TASK',
                useGoal: true,
              },
            });
            return;
          }
          workerSessionId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['delegated']);
          return;
        }
        if (userText === 'READ_AUTO_GOAL') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'ac_read',
              name: 'session_read',
              args: { sessionId: workerSessionId, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, [toolOutputs[0] ?? '']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      // Worker requests
      workerHttpCount += 1;
      if (userText === 'AUTO_GOAL_TASK') {
        // E1: intermediate turn without calling goal_complete -> Runtime triggers internal_continuation E2
        await sendWireText(ctx, api, ['E1_INTERMEDIATE_TEXT_DO_NOT_RETURN']);
        return;
      }

      // E2: internal_continuation turn calls goal_complete and produces final answer
      if (toolOutputs.length === 0) {
        await sendWireToolCall(ctx, api, {
          id: 'ac_wk_gc',
          name: 'goal_complete',
          args: {
            summary: 'E2_FINAL_GOAL_SUMMARY',
            checks: [{ name: 'auto_cont', outcome: 'passed' }],
          },
        });
        return;
      }
      await sendWireText(ctx, api, ['E2_FINAL_ASSISTANT_TEXT']);
    });
    servers.push(server);

    const profiles: WorkerProfileRegistry = {
      'auto-goal-worker': {
        description: 'Worker with goalAutoContinuation enabled',
        goalDeclarationTools: ['goal_complete'],
        goalAutoContinuation: true,
        buildSessionCapabilities: () => ({
          tools: [],
          policy: { allowedTools: [] },
        }),
      },
    };

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-ac', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-ac',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-ac',
        apiKey: 'k',
      },
      workerProfiles: profiles,
    });
    apps.push(app);

    await app.send('DELEGATE_AUTO_GOAL');
    const dl = Date.now() + 5000;
    while (Date.now() < dl) {
      const d = await app.getWorkDetail(workerSessionId);
      if (d.goal?.status === 'completed' && d.summary.settlement === 'settled') {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }

    const liveDetail = await app.getWorkDetail(workerSessionId);
    expect(liveDetail.goal?.status).toBe('completed');
    expect(liveDetail.summary.settlement).toBe('settled');
    expect(liveDetail.result.available).toBe(true);
    expect(liveDetail.result.verificationStatus).toBe('available_goal_result');
    expect(liveDetail.result.goalResult?.claim.summary).toBe('E2_FINAL_GOAL_SUMMARY');
    expect(liveDetail.result.messages.map((m) => m.text)).toContain('E2_FINAL_ASSISTANT_TEXT');
    expect(liveDetail.result.messages.map((m) => m.text)).not.toContain(
      'E1_INTERMEDIATE_TEXT_DO_NOT_RETURN'
    );

    await app.close();
    const callsBeforeReopen = workerHttpCount;

    const reopened = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-ac', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-ac',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-ac',
        apiKey: 'k',
      },
      workerProfiles: profiles,
    });
    apps.push(reopened);

    expect(workerHttpCount).toBe(callsBeforeReopen);

    const reopenedDetail = await reopened.getWorkDetail(workerSessionId);
    expect(reopenedDetail.summary.settlement).toBe('settled');
    expect(reopenedDetail.result.available).toBe(true);
    expect(reopenedDetail.result.verificationStatus).toBe('available_goal_result');
    expect(reopenedDetail.result.goalResult?.claim.summary).toBe('E2_FINAL_GOAL_SUMMARY');
    expect(reopenedDetail.result.messages.map((m) => m.text)).toContain('E2_FINAL_ASSISTANT_TEXT');
    expect(reopenedDetail.result.messages.map((m) => m.text)).not.toContain(
      'E1_INTERMEDIATE_TEXT_DO_NOT_RETURN'
    );

    const readToolRes = (
      JSON.parse((await reopened.send('READ_AUTO_GOAL')).text) as {
        result: {
          available: boolean;
          verificationStatus: string;
          goalResult?: { claim: { summary: string } };
          messages: Array<{ text: string }>;
        };
      }
    ).result;
    expect(readToolRes.available).toBe(true);
    expect(readToolRes.verificationStatus).toBe('available_goal_result');
    expect(readToolRes.goalResult?.claim.summary).toBe('E2_FINAL_GOAL_SUMMARY');
    expect(readToolRes.messages.map((m) => m.text)).toContain('E2_FINAL_ASSISTANT_TEXT');
    expect(readToolRes.messages.map((m) => m.text)).not.toContain(
      'E1_INTERMEDIATE_TEXT_DO_NOT_RETURN'
    );
    expect(workerHttpCount).toBe(callsBeforeReopen);
  });

  for (const api of ['openai-completions', 'openai-responses'] as const) {
    it(`(${api}) handles multi-hop E1->E2->E3 goalAutoContinuation with Unicode/boundary summary and refuses E1/E2 text when E2 fails`, async () => {
      const env = createIsolatedEnv(`mb-sec-ac-multi-${api}-`);
      cleanups.push(() => env.cleanup());

      let wIdSuccess = '';
      let wIdFail = '';
      let successWorkerCalls = 0;

      const server = await startMockMagpieServer(async (ctx) => {
        const model = ctx.request.body.model;
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        if (model === 'sec-ac-multi') {
          if (userText === 'START_3HOP') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'm3_del1',
                name: 'session_create',
                args: { title: '多轮续跑📊', taskBrief: 'HOP_JOB_1', useGoal: true },
              });
              return;
            }
            wIdSuccess = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
            await sendWireText(ctx, api, ['ok1']);
            return;
          }
          if (userText === 'START_FAIL_E2') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'm3_del2',
                name: 'session_create',
                args: { title: '续跑失败❌', taskBrief: 'FAIL_E2_JOB', useGoal: true },
              });
              return;
            }
            wIdFail = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
            await sendWireText(ctx, api, ['ok2']);
            return;
          }
          await sendWireText(ctx, api, ['ok']);
          return;
        }

        // Worker
        if (userText === 'HOP_JOB_1') {
          successWorkerCalls += 1;
          await sendWireText(ctx, api, ['HOP_E1_INTERMEDIATE']);
          return;
        }
        if (userText === 'FAIL_E2_JOB') {
          await sendWireText(ctx, api, ['E1_BEFORE_FAIL_DO_NOT_LEAK']);
          return;
        }

        // Distinguish internal_continuation hops by inspecting wire history
        const wireStr = JSON.stringify(
          api === 'openai-responses' ? ctx.request.body.input : ctx.request.body.messages
        );
        if (wireStr.includes('FAIL_E2_JOB')) {
          ctx.sendJsonError(400, 'Simulated E2 continuation failure');
          return;
        }

        successWorkerCalls += 1;
        if (!wireStr.includes('HOP_E2_INTERMEDIATE')) {
          await sendWireText(ctx, api, ['HOP_E2_INTERMEDIATE']);
          return;
        }
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'm3_wk_gc',
            name: 'goal_complete',
            args: { summary: '三阶段最终成果🚀_café' },
          });
          return;
        }
        await sendWireText(ctx, api, ['HOP_E3_FINAL_TEXT']);
      });
      servers.push(server);

      const profiles: WorkerProfileRegistry = {
        'ac-multi': {
          goalDeclarationTools: ['goal_complete'],
          goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 5 },
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      };

      const app = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-ac-m', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-ac-multi', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'wrk-ac-multi', apiKey: 'k' },
        workerProfiles: profiles,
      });
      apps.push(app);

      await app.send('START_3HOP');
      await app.send('START_FAIL_E2');

      const dl = Date.now() + 6000;
      while (Date.now() < dl) {
        const d1 = await app.getWorkDetail(wIdSuccess);
        const d2 = await app.getWorkDetail(wIdFail);
        if (
          d1.goal?.status === 'completed' &&
          d1.summary.settlement === 'settled' &&
          d2.summary.settlement === 'settled' &&
          d2.summary.outcome === 'failed'
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      const dFailLive = await app.getWorkDetail(wIdFail);
      expect(dFailLive.result.available).toBe(false);
      expect(dFailLive.result.verificationStatus).toBe('failed');
      expect(dFailLive.result.messages).toHaveLength(0);

      await app.close();
      const callsBefore = successWorkerCalls;

      const reopened = await openSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-ac-m', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-ac-multi', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'wrk-ac-multi', apiKey: 'k' },
        workerProfiles: profiles,
      });
      apps.push(reopened);

      expect(successWorkerCalls).toBe(callsBefore);

      const dSuccessReopen = await reopened.getWorkDetail(wIdSuccess);
      expect(dSuccessReopen.result.available).toBe(true);
      expect(dSuccessReopen.result.verificationStatus).toBe('available_goal_result');
      expect(dSuccessReopen.result.goalResult?.claim.summary).toBe('三阶段最终成果🚀_café');
      expect(dSuccessReopen.result.messages.map((m) => m.text)).toEqual(['HOP_E3_FINAL_TEXT']);

      const dFailReopen = await reopened.getWorkDetail(wIdFail);
      expect(dFailReopen.result.available).toBe(false);
      expect(dFailReopen.result.verificationStatus).toBe('failed');
      expect(dFailReopen.result.messages).toHaveLength(0);
    });
  }

  it('keeps conservative protection for untracked user prompt followed by continuation, cross-Goal mismatch, and runtime interrupted during continuation', async () => {
    const env = createIsolatedEnv('mb-sec-ac-neg-');
    cleanups.push(() => env.cleanup());

    let wid = '';
    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-ac-neg') {
        if (userText === 'DEL') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'neg_del',
              name: 'session_create',
              args: { title: 'ConservativeCheck', taskBrief: 'STEP1', useGoal: true },
            });
            return;
          }
          wid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['ok']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText === 'STEP1') {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'neg_gc',
            name: 'goal_complete',
            args: { summary: 'STAGE_1_GOAL_OK' },
          });
          return;
        }
        await sendWireText(ctx, api, ['STAGE_1_DONE']);
        return;
      }
      await sendWireText(ctx, api, ['UNTRACKED_OR_CONT']);
    });
    servers.push(server);

    const profiles: WorkerProfileRegistry = {
      'ac-neg': {
        goalDeclarationTools: ['goal_complete'],
        goalAutoContinuation: true,
        buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
      },
    };

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-ac-neg', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-ac-neg',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-ac-neg',
        apiKey: 'k',
      },
      workerProfiles: profiles,
    });
    apps.push(app);

    await app.send('DEL');
    const dl = Date.now() + 5000;
    while (Date.now() < dl) {
      const d = await app.getWorkDetail(wid);
      if (d.summary.settlement === 'settled') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const baseDetail = await app.getWorkDetail(wid);
    const goalId = baseDetail.summary.goalId ?? 'g-unknown';
    await app.close();

    // Backup clean traces.json and secretary.json
    const tracesPath = join(env.dataDir, 'runtime', 'traces.json');
    const secPath = join(env.dataDir, 'secretary.json');
    const rtIdxPath = join(env.dataDir, 'runtime', 'index.json');
    const cleanTraces = readFileSync(tracesPath, 'utf8');
    const cleanSec = readFileSync(secPath, 'utf8');

    // Negative 1: Untracked user prompt U_new followed by internal_continuation E_after_U
    const t1 = JSON.parse(cleanTraces) as {
      sessions: Record<string, Array<Record<string, unknown>>>;
    };
    const arr1 = t1.sessions[wid] ?? [];
    arr1.push(
      {
        executionId: 'untracked-user-exec',
        sessionId: wid,
        projectId: 'proj-ac-neg',
        workspace: env.workspace,
        kind: 'prompt',
        origin: 'user',
        runId: 'untracked-user-run',
        deliveryId: 'untracked-user-del',
        executed: true,
        outcome: 'completed',
        settled: true,
        interrupted: false,
        stage: 'in_host',
        reasonCode: 'COMPLETED',
        startedAt: new Date().toISOString(),
        settledAt: new Date().toISOString(),
        assistantEntryIds: [],
        entryAssociation: 'none',
      },
      {
        executionId: 'cont-after-untracked-exec',
        sessionId: wid,
        projectId: 'proj-ac-neg',
        workspace: env.workspace,
        kind: 'prompt',
        origin: 'internal_continuation',
        runId: 'cont-after-untracked-run',
        deliveryId: 'cont-after-untracked-del',
        executed: true,
        outcome: 'completed',
        settled: true,
        interrupted: false,
        stage: 'in_host',
        reasonCode: 'COMPLETED',
        startedAt: new Date().toISOString(),
        settledAt: new Date().toISOString(),
        assistantEntryIds: [],
        entryAssociation: 'none',
        goalId,
        goalRevision: 1,
      }
    );
    writeJsonAtomically(tracesPath, t1);

    const appNeg1 = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-ac-neg', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-ac-neg',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-ac-neg',
        apiKey: 'k',
      },
      workerProfiles: profiles,
    });
    apps.push(appNeg1);
    const dNeg1 = await appNeg1.getWorkDetail(wid);
    expect(dNeg1.result.available).toBe(false);
    expect(dNeg1.result.verificationStatus).toBe('unsettled_unknown');
    await appNeg1.close();

    // Negative 2: Cross-Goal internal_continuation (different goalId after Stage 1)
    writeJsonAtomically(secPath, JSON.parse(cleanSec));
    const t2 = JSON.parse(cleanTraces) as {
      sessions: Record<string, Array<Record<string, unknown>>>;
    };
    const arr2 = t2.sessions[wid] ?? [];
    if (arr2[0]) {
      arr2[0].autoContinuation = {
        origin: 'user',
        status: 'scheduled',
        goalId,
        goalRevision: 1,
        consecutiveRuns: 0,
      };
    }
    arr2.push({
      executionId: 'cross-goal-cont-exec',
      sessionId: wid,
      projectId: 'proj-ac-neg',
      workspace: env.workspace,
      kind: 'prompt',
      origin: 'internal_continuation',
      runId: 'cross-goal-cont-run',
      deliveryId: 'cross-goal-cont-del',
      executed: true,
      outcome: 'completed',
      settled: true,
      interrupted: false,
      stage: 'in_host',
      reasonCode: 'COMPLETED',
      startedAt: new Date().toISOString(),
      settledAt: new Date().toISOString(),
      assistantEntryIds: [],
      entryAssociation: 'none',
      goalId: 'foreign-goal-id',
      goalRevision: 1,
    });
    writeJsonAtomically(tracesPath, t2);

    const appNeg2 = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-ac-neg', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-ac-neg',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-ac-neg',
        apiKey: 'k',
      },
      workerProfiles: profiles,
    });
    apps.push(appNeg2);
    const dNeg2 = await appNeg2.getWorkDetail(wid);
    expect(dNeg2.result.available).toBe(false);
    expect(dNeg2.result.verificationStatus).toBe('unsettled_unknown');
    await appNeg2.close();

    // Negative 3: Runtime interrupted during continuation
    writeJsonAtomically(secPath, JSON.parse(cleanSec));
    writeJsonAtomically(tracesPath, JSON.parse(cleanTraces));
    const idx3 = JSON.parse(readFileSync(rtIdxPath, 'utf8')) as {
      sessions: Record<string, Record<string, unknown>>;
    };
    const s3 = idx3.sessions[wid];
    if (s3) {
      s3.status = 'interrupted';
      s3.interruption = {
        status: 'interrupted',
        reason: 'unsettled_run',
        detectedAt: new Date().toISOString(),
        executionId: 'crashed-e2-exec',
        runId: 'crashed-e2-run',
        unpairedToolCalls: [],
        warning: 'Crashed during continuation E2',
        requiresExplicitHandling: true,
      };
      writeJsonAtomically(rtIdxPath, idx3);
    }

    const appNeg3 = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-ac-neg', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-ac-neg',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-ac-neg',
        apiKey: 'k',
      },
      workerProfiles: profiles,
    });
    apps.push(appNeg3);
    const dNeg3 = await appNeg3.getWorkDetail(wid);
    expect(dNeg3.result.available).toBe(false);
    expect(dNeg3.result.verificationStatus).toBe('interrupted');
  });
});
