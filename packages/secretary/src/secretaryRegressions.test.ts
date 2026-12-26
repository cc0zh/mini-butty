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
              name: 'delegate_work',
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
              name: 'delegate_work',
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
              name: 'delegate_work',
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
              name: 'continue_work',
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
                name: 'delegate_work',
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
                name: 'delegate_work',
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
});
