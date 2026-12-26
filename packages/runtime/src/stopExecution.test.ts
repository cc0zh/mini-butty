import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostToolDefinition, MagpieApi } from '@mini-butty/engine';
import {
  createDeferred,
  flushAsyncQueues,
  getLastWireUserText,
  isPiSummarizationRequest,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  Type,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSessionRuntime,
  RuntimeError,
  type RuntimeEvent,
  type RuntimeStopExecutionResult,
  type SessionRuntime,
} from './index.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

function requireExecutionId(value: string | undefined, label: string): string {
  if (!value) {
    throw new Error(`Expected executionId for ${label}`);
  }
  return value;
}

function createIsolatedTestEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'runtime-data');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.PI_CODING_AGENT_DIR = isolatedPiDir;
  return {
    root,
    dataDir,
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

describe('[Runtime Contract] M4.1 RuntimeSession.stopExecution(expectedExecutionId)', () => {
  const cleanups: Array<() => void> = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    for (const rt of runtimes.splice(0)) {
      if (!rt.isClosed) {
        await rt.close();
      }
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  });

  for (const api of PROTOCOLS) {
    it(`(${api}) rejects invalid executionId, refuses weak-ID/cross-session/stale-E1 matches without side effects, and preserves FIFO queue + withdraw + dedup`, async () => {
      const env = createIsolatedTestEnv(`mini-butty-m41-queue-${api}-`);
      cleanups.push(() => env.cleanup());

      const e1Arrived = createDeferred<void>();
      const e1Release = createDeferred<void>();
      const e2Arrived = createDeferred<void>();
      const e2Release = createDeferred<void>();

      const server = await startMockMagpieServer(async (ctx) => {
        const txt = getLastWireUserText(ctx, api);
        if (txt === 'E1-HOLD') {
          e1Arrived.resolve();
          await e1Release.promise;
        } else if (txt === 'E2-SHARED-RUN') {
          e2Arrived.resolve();
          await e2Release.promise;
        }
        await sendWireText(ctx, api, [`reply:${txt}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      const project = { projectId: 'proj-m41-q', workspace: '/virtual/proj-m41-q' };
      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: 'mock-key-m41-q',
      };

      const sA = await rt.createSession({ sessionId: 'sess-A', project, magpie });
      const sB = await rt.createSession({ sessionId: 'sess-B', project, magpie });

      // 1. Invalid inputs reject with INVALID_CONFIG
      const invalidIds: unknown[] = ['', '   ', '\0', 'exec\0id', undefined, null, 123, {}];
      for (const bad of invalidIds) {
        await expect(sA.stopExecution(bad as string)).rejects.toBeInstanceOf(RuntimeError);
        await expect(sA.stopExecution(bad as string)).rejects.toMatchObject({
          code: 'INVALID_CONFIG',
        });
      }

      // 2. Idle session returns not_active
      await expect(sA.stopExecution('non-existent-exec-id')).resolves.toEqual({
        executionId: 'non-existent-exec-id',
        stopRequested: false,
        alreadyStopping: false,
        reason: 'not_active',
      });

      // 3. Start E1 on sA, queue M2/M3/M4, verify weak IDs & cross-session cannot stop E1
      const r1 = await sA.deliver('E1-HOLD', { deliveryId: 'deliv-1', runId: 'shared-run' });
      expect(r1.initialStatus).toBe('running');
      const e1 = r1.executionId;
      expect(e1).toBeTypeOf('string');
      if (!e1) throw new Error('Expected executionId for running delivery');

      await withTimeout(e1Arrived.promise, 5000, 'e1 arrived');

      const r2 = await sA.deliver('M2', { deliveryId: 'deliv-2', runId: 'run-2' });
      const r3 = await sA.deliver('M3', { deliveryId: 'deliv-3', runId: 'run-3' });
      const r4 = await sA.deliver('M4', { deliveryId: 'deliv-4', runId: 'run-4' });

      // Weak-ID guesses (runId, deliveryId, sessionId) must NOT match E1
      await expect(sA.stopExecution('shared-run')).resolves.toEqual({
        executionId: 'shared-run',
        stopRequested: false,
        alreadyStopping: false,
        reason: 'execution_mismatch',
      });
      await expect(sA.stopExecution('deliv-1')).resolves.toEqual({
        executionId: 'deliv-1',
        stopRequested: false,
        alreadyStopping: false,
        reason: 'execution_mismatch',
      });
      await expect(sA.stopExecution('sess-A')).resolves.toEqual({
        executionId: 'sess-A',
        stopRequested: false,
        alreadyStopping: false,
        reason: 'execution_mismatch',
      });

      // Cross-session must NOT stop E1 on sA
      await expect(sB.stopExecution(e1)).resolves.toEqual({
        executionId: e1,
        stopRequested: false,
        alreadyStopping: false,
        reason: 'not_active',
      });

      // 4. Stop E1 accurately -> returns immediately; queue M2/M3/M4 preserved!
      const stop1 = await sA.stopExecution(e1);
      expect(stop1).toEqual({
        executionId: e1,
        stopRequested: true,
        alreadyStopping: false,
        reason: 'stop_requested',
        kind: 'prompt',
        stage: 'in_host',
      });

      // Duplicate stop while still aborting -> already_stopping without side effects
      const stop1Dup = await sA.stopExecution(e1);
      expect(stop1Dup).toEqual({
        executionId: e1,
        stopRequested: false,
        alreadyStopping: true,
        reason: 'already_stopping',
        kind: 'prompt',
        stage: 'in_host',
      });

      // Queue remains intact while E1 is aborting; withdraw M3 & dedup M2 still work
      expect(sA.getQueueSnapshot().map((q) => q.deliveryId)).toEqual([
        'deliv-2',
        'deliv-3',
        'deliv-4',
      ]);
      expect(sA.withdrawDelivery('deliv-3')).toMatchObject({
        withdrawn: true,
        status: 'withdrawn',
      });
      const r2Dedup = await sA.deliver('M2', { deliveryId: 'deliv-2', runId: 'run-2' });
      expect(r2Dedup.deduplicated).toBe(true);
      expect(sA.getQueueSnapshot().map((q) => q.deliveryId)).toEqual(['deliv-2', 'deliv-4']);

      e1Release.resolve();
      const [res1, res2, res2Dup, res3, res4] = await Promise.all([
        r1.result,
        r2.result,
        r2Dedup.result,
        r3.result,
        r4.result,
      ]);

      expect(res1.executed).toBe(true);
      expect(res1.outcome).toBe('aborted');
      expect(res1.executionId).toBe(e1);

      expect(res3.executed).toBe(false);
      expect(res3.outcome).toBe('aborted');
      if (!res3.executed) {
        expect(res3.cancellationReason).toBe('delivery_withdrawn');
      }

      expect(res2.executed && res2.outcome === 'completed').toBe(true);
      expect(res2.text).toBe('reply:M2');
      expect(res2Dup.text).toBe('reply:M2');
      expect(res4.executed && res4.outcome === 'completed').toBe(true);
      expect(res4.text).toBe('reply:M4');

      const trace1 = await rt.getExecutionTrace({
        projectId: project.projectId,
        sessionId: 'sess-A',
        executionId: e1,
      });
      expect(trace1.status).toBe('found');
      if (trace1.status === 'found') {
        expect(trace1.trace.outcome).toBe('aborted');
        expect(trace1.trace.reasonCode).toBe('EXECUTION_STOPPED');
        expect(trace1.trace.executed).toBe(true);
      }

      // 5. Stale E1 after E2 starts reusing the exact same runId (and after reopen reusing deliveryId)
      const rE2 = await sA.deliver('E2-SHARED-RUN', {
        deliveryId: 'deliv-e2',
        runId: 'shared-run',
      });
      expect(rE2.executionId).not.toBe(e1);
      await withTimeout(e2Arrived.promise, 5000, 'e2 arrived');

      const staleStop = await sA.stopExecution(e1);
      expect(staleStop).toEqual({
        executionId: e1,
        stopRequested: false,
        alreadyStopping: false,
        reason: 'execution_mismatch',
      });

      e2Release.resolve();
      const resE2 = await rE2.result;
      expect(resE2.executed && resE2.outcome === 'completed').toBe(true);
      expect(resE2.text).toBe('reply:E2-SHARED-RUN');

      // Reopen reusing deliv-1 produces a fresh executionId; stale E1 does not match
      await sA.unload();
      await expect(sA.stopExecution(e1)).resolves.toEqual({
        executionId: e1,
        stopRequested: false,
        alreadyStopping: false,
        reason: 'session_unloaded',
      });
      const reopenedA = await rt.openSession({ sessionId: 'sess-A', project, magpie });
      const rReopened = await reopenedA.deliver('after-reopen', {
        deliveryId: 'deliv-1',
        runId: 'shared-run',
      });
      expect(rReopened.executionId).not.toBe(e1);
      const resReopened = await rReopened.result;
      expect(resReopened.executed && resReopened.outcome === 'completed').toBe(true);
    });
  }

  it('distinguishes stopRequested from true settlement for unresponsive tools, pre_host, run_started re-entry, and host_finished Goal settlement', async () => {
    const env = createIsolatedTestEnv('mini-butty-m41-stages-');
    cleanups.push(() => env.cleanup());

    const hungToolEntered = createDeferred<void>();
    const releaseHungTool = createDeferred<void>();
    let httpCalls = 0;

    const hungTool: HostToolDefinition = {
      name: 'unresponsive_tool',
      label: 'Unresponsive Tool',
      description: 'Ignores AbortSignal until released',
      parameters: Type.Object({ op: Type.String() }),
      async execute() {
        hungToolEntered.resolve();
        await releaseHungTool.promise;
        return { content: [{ type: 'text', text: 'hung-released' }], details: {} };
      },
    };

    const server = await startMockMagpieServer(async (ctx) => {
      httpCalls += 1;
      const body = ctx.request.body as { messages?: Array<{ role?: string }> };
      const lastRole = body.messages?.at(-1)?.role;
      const userText = getLastWireUserText(ctx, 'openai-completions');

      if (userText === 'HUNG_TOOL' && lastRole === 'user') {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: `call_hung_${httpCalls}`,
          name: 'unresponsive_tool',
          args: { op: 'wait' },
        });
        return;
      }
      if (userText === 'FINISH_GOAL' && lastRole === 'user') {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: `call_goal_${httpCalls}`,
          name: 'goal_complete',
          args: { summary: 'All work verified before host_finished.' },
        });
        return;
      }
      await sendWireText(ctx, 'openai-completions', [`done:${userText}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-m41-stages', workspace: '/virtual/proj-m41-stages' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key-stages',
    };

    const sA = await rt.createSession({
      sessionId: 'sess-stages',
      project,
      magpie,
      tools: [hungTool],
      policy: { allowedTools: ['unresponsive_tool'] },
      goalDeclarationTools: true,
    });
    const sB = await rt.createSession({ sessionId: 'sess-index-holder', project, magpie });

    const events: RuntimeEvent[] = [];
    let stopOnRunStartedTarget: string | undefined;
    let runStartedStopResult: RuntimeStopExecutionResult | undefined;
    let runStartedDupResult: RuntimeStopExecutionResult | undefined;
    let stopOnRunFinishedTarget: string | undefined;
    let runFinishedStopResult: RuntimeStopExecutionResult | undefined;
    let runSettledStopResult: RuntimeStopExecutionResult | undefined;

    rt.subscribe({ projectId: project.projectId }, (ev) => {
      events.push(ev);
      if (ev.type === 'run_started' && ev.runId === stopOnRunStartedTarget) {
        stopOnRunStartedTarget = undefined;
        if (ev.executionId) {
          void sA.stopExecution(ev.executionId).then((res) => {
            runStartedStopResult = res;
          });
          void sA.stopExecution(ev.executionId).then((res) => {
            runStartedDupResult = res;
          });
        }
      }
      if (ev.type === 'run_finished' && ev.runId === stopOnRunFinishedTarget) {
        stopOnRunFinishedTarget = undefined;
        if (ev.executionId) {
          void sA.stopExecution(ev.executionId).then((res) => {
            runFinishedStopResult = res;
          });
        }
      }
      if (ev.type === 'run_settled' && ev.runId === 'run-host-finished-goal' && ev.executionId) {
        void sA.stopExecution(ev.executionId).then((res) => {
          runSettledStopResult = res;
        });
      }
    });

    // 1. Unresponsive tool: stopExecution returns immediately (stopRequested: true), but run_settled does NOT fire until tool releases
    const rHung = await sA.deliver('HUNG_TOOL', { deliveryId: 'deliv-hung', runId: 'run-hung' });
    const hungExecId = requireExecutionId(rHung.executionId, 'rHung');
    await withTimeout(hungToolEntered.promise, 5000, 'hung tool entered');
    const rAfterHung = await sA.deliver('AFTER_HUNG', {
      deliveryId: 'deliv-after-hung',
      runId: 'run-after-hung',
    });

    const hungStop = await withTimeout(
      sA.stopExecution(hungExecId),
      1000,
      'stopExecution immediate'
    );
    expect(hungStop).toEqual({
      executionId: hungExecId,
      stopRequested: true,
      alreadyStopping: false,
      reason: 'stop_requested',
      kind: 'prompt',
      stage: 'in_host',
    });
    expect(events.some((e) => e.type === 'run_settled' && e.executionId === hungExecId)).toBe(
      false
    );
    expect(
      await rt.getSession({ projectId: project.projectId, sessionId: 'sess-stages' })
    ).toMatchObject({
      phase: 'aborting',
      isBusy: true,
      queueLength: 1,
      activeRun: { executionId: hungExecId, runId: 'run-hung' },
    });

    // Duplicate call while tool is still hung -> already_stopping
    expect(await sA.stopExecution(hungExecId)).toEqual({
      executionId: hungExecId,
      stopRequested: false,
      alreadyStopping: true,
      reason: 'already_stopping',
      kind: 'prompt',
      stage: 'in_host',
    });

    // Now release the hung tool -> settles truthfully as aborted, then queued AFTER_HUNG runs
    releaseHungTool.resolve();
    const [hungRes, afterHungRes] = await Promise.all([rHung.result, rAfterHung.result]);
    expect(hungRes.executed).toBe(true);
    expect(hungRes.outcome).toBe('aborted');
    expect(afterHungRes.executed && afterHungRes.outcome === 'completed').toBe(true);
    expect(afterHungRes.text).toBe('done:AFTER_HUNG');

    // 2. pre_host stop (occupy shared index write with sB, stop sA while pre_host before run_started)
    const httpCallsBeforePreHost = httpCalls;
    const pB = sB.send('B-hold-index', { deliveryId: 'd-b-hold', runId: 'r-b-hold' });
    const rPre = await sA.deliver('PRE_HOST_NEVER_SENDS', {
      deliveryId: 'deliv-pre-host',
      runId: 'run-pre-host',
    });
    const preExecId = requireExecutionId(rPre.executionId, 'rPre');
    const rAfterPre = await sA.deliver('AFTER_PRE_HOST', {
      deliveryId: 'deliv-after-pre',
      runId: 'run-after-pre',
    });
    const preStop = await sA.stopExecution(preExecId);
    expect(preStop).toEqual({
      executionId: preExecId,
      stopRequested: true,
      alreadyStopping: false,
      reason: 'stop_requested',
      kind: 'prompt',
      stage: 'pre_host',
    });

    const [resB, resPre, resAfterPre] = await Promise.all([pB, rPre.result, rAfterPre.result]);
    expect(resB.executed && resB.outcome === 'completed').toBe(true);
    expect(resPre).toMatchObject({
      executionId: preExecId,
      executed: false,
      outcome: 'aborted',
      settled: true,
      cancellationReason: 'execution_stopped',
    });
    expect(resAfterPre.executed && resAfterPre.outcome === 'completed').toBe(true);
    expect(resAfterPre.text).toBe('done:AFTER_PRE_HOST');
    // Only B + AFTER_PRE_HOST hit HTTP; PRE_HOST_NEVER_SENDS did not!
    expect(httpCalls - httpCallsBeforePreHost).toBe(2);
    expect(
      events.find((e) => e.type === 'delivery_cancelled' && e.deliveryId === 'deliv-pre-host')
    ).toMatchObject({
      type: 'delivery_cancelled',
      reason: 'execution_stopped',
      executed: false,
      outcome: 'aborted',
    });
    const preTrace = await rt.getExecutionTrace({
      projectId: project.projectId,
      sessionId: 'sess-stages',
      executionId: preExecId,
    });
    expect(preTrace.status === 'found' && preTrace.trace).toMatchObject({
      executionId: preExecId,
      executed: false,
      outcome: 'aborted',
      settled: true,
      stage: 'pre_host',
      reasonCode: 'EXECUTION_STOPPED',
    });

    // 3. run_started re-entry stop + duplicate stop -> zero HTTP, executed: false, queued item still runs
    const httpCallsBeforeRunStarted = httpCalls;
    stopOnRunStartedTarget = 'run-in-started';
    const rStarted = await sA.deliver('RUN_STARTED_ABORT', {
      deliveryId: 'deliv-run-started',
      runId: 'run-in-started',
    });
    const rAfterStarted = await sA.deliver('AFTER_RUN_STARTED', {
      deliveryId: 'deliv-after-started',
      runId: 'run-after-started',
    });
    const [resStarted, resAfterStarted] = await Promise.all([
      rStarted.result,
      rAfterStarted.result,
    ]);
    await flushAsyncQueues();

    expect(runStartedStopResult).toMatchObject({
      stopRequested: true,
      alreadyStopping: false,
      reason: 'stop_requested',
      stage: 'run_started',
    });
    expect(runStartedDupResult).toMatchObject({
      stopRequested: false,
      alreadyStopping: true,
      reason: 'already_stopping',
      stage: 'run_started',
    });
    expect(resStarted).toMatchObject({
      executed: false,
      outcome: 'aborted',
      settled: true,
      cancellationReason: 'execution_stopped',
    });
    expect(resAfterStarted.executed && resAfterStarted.outcome === 'completed').toBe(true);
    expect(httpCalls - httpCallsBeforeRunStarted).toBe(1);
    expect(
      events.find((e) => e.type === 'run_settled' && e.runId === 'run-in-started')
    ).toMatchObject({
      type: 'run_settled',
      executed: false,
      outcome: 'aborted',
      settled: true,
      stage: 'run_started',
      reasonCode: 'EXECUTION_STOPPED',
    });

    // 4. host_finished settling MUST NOT reject completed Goal declaration or alter outcome
    const goal = await rt.createGoal({
      projectId: project.projectId,
      sessionId: 'sess-stages',
      text: 'Complete via goal_complete before stop arrives in host_finished',
    });
    stopOnRunFinishedTarget = 'run-host-finished-goal';
    const rGoal = await sA.deliver('FINISH_GOAL', {
      deliveryId: 'deliv-host-finished-goal',
      runId: 'run-host-finished-goal',
    });
    const resGoal = await rGoal.result;
    await flushAsyncQueues();

    expect(runFinishedStopResult).toEqual({
      executionId: rGoal.executionId,
      stopRequested: false,
      alreadyStopping: false,
      reason: 'already_finished',
      kind: 'prompt',
      stage: 'host_finished',
    });
    expect(runSettledStopResult).toEqual({
      executionId: rGoal.executionId,
      stopRequested: false,
      alreadyStopping: false,
      reason: 'not_active',
    });
    expect(resGoal.executed).toBe(true);
    expect(resGoal.outcome).toBe('completed');
    if (resGoal.executed) {
      expect(resGoal.goalSettlement).toMatchObject({
        status: 'committed',
        goalId: goal.goalId,
        targetStatus: 'completed',
        toolName: 'goal_complete',
      });
    }
    const completedGoal = await rt.getGoal({
      projectId: project.projectId,
      sessionId: 'sess-stages',
      goalId: goal.goalId,
      includeTerminal: true,
    });
    expect(completedGoal?.status).toBe('completed');
    const goalTrace = await rt.getExecutionTrace({
      projectId: project.projectId,
      sessionId: 'sess-stages',
      executionId: requireExecutionId(rGoal.executionId, 'rGoal'),
    });
    expect(goalTrace.status === 'found' && goalTrace.trace).toMatchObject({
      outcome: 'completed',
      reasonCode: 'COMPLETED',
    });
  });

  it('handles auto-continuation boundaries, between-turn non-suppression, and preserves legacy abort() contract', async () => {
    const env = createIsolatedTestEnv('mini-butty-m41-auto-');
    cleanups.push(() => env.cleanup());

    const autoTurn2Arrived = createDeferred<void>();
    const autoTurn2Release = createDeferred<void>();
    const autoTurn3Arrived = createDeferred<void>();
    const autoTurn3Release = createDeferred<void>();
    const concurrentArrived = createDeferred<void>();
    const concurrentRelease = createDeferred<void>();

    let mode: 'auto_chain' | 'abort_check' = 'auto_chain';
    let autoSeq = 0;

    const server = await startMockMagpieServer(async (ctx) => {
      const txt = getLastWireUserText(ctx, 'openai-completions');
      if (mode === 'auto_chain') {
        autoSeq += 1;
        if (autoSeq === 2) {
          autoTurn2Arrived.resolve();
          await autoTurn2Release.promise;
        } else if (autoSeq === 3) {
          autoTurn3Arrived.resolve();
          await autoTurn3Release.promise;
        }
        await sendWireText(ctx, 'openai-completions', [`auto-step-${autoSeq}`]);
        return;
      }

      if (mode === 'abort_check' && txt === 'CONCURRENT_HOLD') {
        concurrentArrived.resolve();
        await concurrentRelease.promise;
        await sendWireText(ctx, 'openai-completions', ['concurrent-ok']);
        return;
      }

      await sendWireText(ctx, 'openai-completions', [`ok:${txt}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-m41-auto', workspace: '/virtual/proj-m41-auto' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key-auto',
    };

    const sAuto = await rt.createSession({
      sessionId: 'sess-auto',
      project,
      magpie,
      goalDeclarationTools: true,
      goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 5 },
    });
    const goal = await rt.createGoal({
      projectId: project.projectId,
      sessionId: 'sess-auto',
      text: 'Keep goal intact across targeted stops',
    });

    let staleStopBetweenTurns: RuntimeStopExecutionResult | undefined;
    let firstExecId: string | undefined;
    rt.subscribe({ sessionId: 'sess-auto' }, (ev) => {
      if (
        ev.type === 'run_settled' &&
        firstExecId !== undefined &&
        ev.executionId === firstExecId
      ) {
        // Between turn 1 and turn 2 (phase === 'idle', setImmediate pending): stale stop must be not_active and MUST NOT suppress turn 2
        void sAuto.stopExecution(firstExecId).then((res) => {
          staleStopBetweenTurns = res;
        });
      }
    });

    const rInit = await sAuto.deliver('start-auto', { deliveryId: 'd-auto-1' });
    firstExecId = requireExecutionId(rInit.executionId, 'rInit');
    const resInit = await rInit.result;
    expect(resInit.executed && resInit.outcome === 'completed').toBe(true);

    // Deterministic barrier: turn 2 MUST still arrive at gateway!
    await withTimeout(autoTurn2Arrived.promise, 5000, 'auto turn 2 arrived');
    expect(staleStopBetweenTurns).toEqual({
      executionId: firstExecId,
      stopRequested: false,
      alreadyStopping: false,
      reason: 'not_active',
    });

    const activeTurn2 = await rt.getSession({
      projectId: project.projectId,
      sessionId: 'sess-auto',
    });
    expect(activeTurn2?.activeRun?.origin).toBe('internal_continuation');
    const execTurn2 = requireExecutionId(activeTurn2?.activeRun?.executionId, 'activeTurn2');
    expect(execTurn2).not.toBe(firstExecId);

    // Queue a user delivery while internal_continuation turn 2 is running, then stop ONLY turn 2
    const rQueuedUser = await sAuto.deliver('user-after-stop', { deliveryId: 'd-user-after' });
    const stopTurn2 = await sAuto.stopExecution(execTurn2);
    expect(stopTurn2).toMatchObject({
      executionId: execTurn2,
      stopRequested: true,
      alreadyStopping: false,
      reason: 'stop_requested',
      kind: 'prompt',
      stage: 'in_host',
    });
    autoTurn2Release.resolve();

    await withTimeout(autoTurn3Arrived.promise, 5000, 'user turn 3 arrived');
    autoTurn3Release.resolve();
    const resUserAfter = await rQueuedUser.result;
    expect(resUserAfter.executed && resUserAfter.outcome === 'completed').toBe(true);
    expect(resUserAfter.text).toBe('auto-step-3');

    // Goal text & active status were NEVER altered by stopExecution
    const goalAfter = await rt.getGoal({
      projectId: project.projectId,
      sessionId: 'sess-auto',
      goalId: goal.goalId,
    });
    expect(goalAfter?.status).toBe('active');
    expect(goalAfter?.text).toBe('Keep goal intact across targeted stops');
    expect(goalAfter?.revision).toBe(1);

    // Legacy abort() still clears queue & stops subsequent auto-continuation
    await sAuto.abort();
    mode = 'abort_check';
    const rAbortBase = await sAuto.deliver('CONCURRENT_HOLD', { deliveryId: 'd-abort-base' });
    await withTimeout(concurrentArrived.promise, 5000, 'concurrent arrived');
    const rAbortQueued = await sAuto.deliver('NEVER_RUNS', { deliveryId: 'd-abort-queued' });
    const abortPromise = sAuto.abort();
    concurrentRelease.resolve();
    const abortResult = await abortPromise;
    expect(abortResult).toEqual({ clearedQueueCount: 1, abortedActiveRun: true });
    const resAbortQueued = await rAbortQueued.result;
    expect(resAbortQueued.executed).toBe(false);
    if (!resAbortQueued.executed) {
      expect(resAbortQueued.cancellationReason).toBe('session_aborted');
    }
    await rAbortBase.result;
  });

  it('cancels pending approvals, stops manual compact, handles concurrent abort, and preserves hung-tool unload timeout', async () => {
    const env = createIsolatedTestEnv('mini-butty-m41-edges-');
    cleanups.push(() => env.cleanup());

    const compactArrived = createDeferred<void>();
    const compactRelease = createDeferred<void>();
    const hungTimeoutEntered = createDeferred<void>();
    const releaseTimeoutHung = createDeferred<void>();

    let mode: 'approval' | 'compact' | 'hung_unload' | 'concurrent_abort' = 'approval';

    const approvalTool: HostToolDefinition = {
      name: 'gated_probe',
      label: 'Gated Probe',
      description: 'Requires human approval',
      parameters: Type.Object({ q: Type.String() }),
      async execute() {
        return { content: [{ type: 'text', text: 'approved-ok' }], details: {} };
      },
    };
    const timeoutHungTool: HostToolDefinition = {
      name: 'timeout_hung',
      label: 'Timeout Hung',
      description: 'Stays hung past unload grace period',
      parameters: Type.Object({ q: Type.String() }),
      async execute() {
        hungTimeoutEntered.resolve();
        await releaseTimeoutHung.promise;
        return { content: [{ type: 'text', text: 'late' }], details: {} };
      },
    };

    const server = await startMockMagpieServer(async (ctx) => {
      if (isPiSummarizationRequest(ctx.request)) {
        if (mode === 'compact') {
          compactArrived.resolve();
          await compactRelease.promise;
        }
        await sendWireText(ctx, 'openai-completions', ['compact-summary']);
        return;
      }

      const txt = getLastWireUserText(ctx, 'openai-completions');
      const msgs = (ctx.request.body as { messages?: Array<{ role?: string }> }).messages ?? [];
      const lastRole = msgs.at(-1)?.role;

      if (mode === 'approval' && txt === 'TRIGGER_APPROVAL' && lastRole === 'user') {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_approval_stop',
          name: 'gated_probe',
          args: { q: 'need-approval' },
        });
        return;
      }

      if (mode === 'hung_unload' && txt === 'TRIGGER_HUNG_UNLOAD' && lastRole === 'user') {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_hung_unload',
          name: 'timeout_hung',
          args: { q: 'hang' },
        });
        return;
      }

      await sendWireText(ctx, 'openai-completions', [`ok:${txt}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-m41-edges', workspace: '/virtual/proj-m41-edges' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key-edges',
    };

    // B. Pending approval cancelled by stopExecution without clearing queued FIFO item
    const sApproval = await rt.createSession({
      sessionId: 'sess-approval',
      project,
      magpie,
      tools: [approvalTool],
      policy: { allowedTools: ['gated_probe'] },
      approval: {
        tools: { gated_probe: { mode: 'prompt', allowAlways: false } },
      },
      compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
    });
    const approvalReqArrived = createDeferred<string>();
    const approvalEvents: RuntimeEvent[] = [];
    rt.subscribe({ sessionId: 'sess-approval' }, (ev) => {
      approvalEvents.push(ev);
      if (ev.type === 'approval_requested' && ev.executionId) {
        approvalReqArrived.resolve(ev.executionId);
      }
    });

    const rApp1 = await sApproval.deliver('TRIGGER_APPROVAL', { deliveryId: 'd-app-1' });
    const appExecId = await withTimeout(approvalReqArrived.promise, 5000, 'approval requested');
    const rApp2 = await sApproval.deliver('AFTER_APPROVAL_STOP', { deliveryId: 'd-app-2' });

    expect(await sApproval.stopExecution(appExecId)).toMatchObject({
      executionId: appExecId,
      stopRequested: true,
      reason: 'stop_requested',
      stage: 'in_host',
    });

    const [resApp1, resApp2] = await Promise.all([rApp1.result, rApp2.result]);
    expect(resApp1.executed).toBe(true);
    expect(resApp1.outcome).toBe('aborted');
    expect(resApp2.executed && resApp2.outcome === 'completed').toBe(true);
    expect(resApp2.text).toBe('ok:AFTER_APPROVAL_STOP');
    expect(
      approvalEvents.find((e) => e.type === 'approval_resolved' && e.executionId === appExecId)
    ).toMatchObject({
      type: 'approval_resolved',
      outcome: 'aborted',
      reason: 'execution_stopped',
    });

    // C. Manual compact() stopped via stopExecution while preserving queued send
    mode = 'compact';
    await sApproval.send('seed-for-compact-1');
    await sApproval.send('seed-for-compact-2');
    let compactExecId: string | undefined;
    rt.subscribe({ sessionId: 'sess-approval' }, (ev) => {
      if (ev.type === 'run_started' && ev.kind === 'compact' && ev.executionId) {
        compactExecId = ev.executionId;
      }
    });
    const pCompact = sApproval.compact({ runId: 'run-compact-stop' });
    await withTimeout(compactArrived.promise, 5000, 'compact arrived');
    const targetCompactExecId = requireExecutionId(compactExecId, 'compactExecId');
    const rAfterCompact = await sApproval.deliver('AFTER_COMPACT_STOP', {
      deliveryId: 'd-after-compact',
    });
    expect(await sApproval.stopExecution(targetCompactExecId)).toMatchObject({
      executionId: targetCompactExecId,
      stopRequested: true,
      reason: 'stop_requested',
      kind: 'compact',
      stage: 'in_host',
    });
    compactRelease.resolve();
    const [compactRes, afterCompactRes] = await Promise.all([pCompact, rAfterCompact.result]);
    expect(compactRes).toMatchObject({ outcome: 'aborted', settled: true, compacted: false });
    expect(afterCompactRes.executed && afterCompactRes.outcome === 'completed').toBe(true);
    expect(afterCompactRes.text).toBe('ok:AFTER_COMPACT_STOP');

    // D. Concurrent stopExecution + abort() (both orders) and hung-tool unload timeout contract
    mode = 'concurrent_abort';
    const conc1Arrived = createDeferred<void>();
    const conc1Release = createDeferred<void>();
    const conc2Arrived = createDeferred<void>();
    const conc2Release = createDeferred<void>();
    const server2 = await startMockMagpieServer(async (ctx) => {
      const txt = getLastWireUserText(ctx, 'openai-completions');
      if (txt === 'CONC1') {
        conc1Arrived.resolve();
        await conc1Release.promise;
      } else if (txt === 'CONC2') {
        conc2Arrived.resolve();
        await conc2Release.promise;
      }
      await sendWireText(ctx, 'openai-completions', [`s2:${txt}`]);
    });
    servers.push(server2);
    const sConc = await rt.createSession({
      sessionId: 'sess-conc',
      project,
      magpie: { ...magpie, baseUrl: server2.baseUrl },
    });
    const rConc1 = await sConc.deliver('CONC1', { deliveryId: 'd-conc-1' });
    const conc1ExecId = requireExecutionId(rConc1.executionId, 'rConc1');
    await withTimeout(conc1Arrived.promise, 5000, 'conc1 arrived');
    const rConcQ = await sConc.deliver('CONC_Q', { deliveryId: 'd-conc-q' });
    const stopFirstP = sConc.stopExecution(conc1ExecId);
    const abortSecondP = sConc.abort();
    conc1Release.resolve();
    const [stopFirst, abortSecond] = await Promise.all([stopFirstP, abortSecondP]);
    expect(stopFirst.stopRequested).toBe(true);
    expect(abortSecond).toEqual({ clearedQueueCount: 1, abortedActiveRun: true });
    expect((await rConc1.result).outcome).toBe('aborted');
    expect((await rConcQ.result).executed).toBe(false);

    // Reverse order: abort() first, then stopExecution() while aborting -> already_stopping
    const rConc2 = await sConc.deliver('CONC2', { deliveryId: 'd-conc-2' });
    const conc2ExecId = requireExecutionId(rConc2.executionId, 'rConc2');
    await withTimeout(conc2Arrived.promise, 5000, 'conc2 arrived');
    const abortFirstP = sConc.abort();
    const stopSecondRes = await sConc.stopExecution(conc2ExecId);
    expect(stopSecondRes).toMatchObject({
      executionId: conc2ExecId,
      stopRequested: false,
      alreadyStopping: true,
      reason: 'already_stopping',
    });
    conc2Release.resolve();
    expect(await abortFirstP).toEqual({ clearedQueueCount: 0, abortedActiveRun: true });
    expect((await rConc2.result).outcome).toBe('aborted');

    // Format variants: trimmed whitespace matches exact executionId, wrong-case UUID mismatches, minimal & CJK/emoji payloads work
    const rFmt = await sConc.deliver('x', { deliveryId: 'd-fmt-1' });
    await rFmt.result;
    const concHold3Arrived = createDeferred<void>();
    const concHold3Release = createDeferred<void>();
    const server3 = await startMockMagpieServer(async (ctx) => {
      const txt = getLastWireUserText(ctx, 'openai-completions');
      if (txt === '边界🚀') {
        concHold3Arrived.resolve();
        await concHold3Release.promise;
      }
      await sendWireText(ctx, 'openai-completions', [`s3:${txt}`]);
    });
    servers.push(server3);
    const sFmt = await rt.createSession({
      sessionId: 'sess-fmt',
      project,
      magpie: { ...magpie, baseUrl: server3.baseUrl },
    });
    const rFmtCjk = await sFmt.deliver('边界🚀', { deliveryId: 'd-fmt-cjk' });
    const fmtCjkExecId = requireExecutionId(rFmtCjk.executionId, 'rFmtCjk');
    await withTimeout(concHold3Arrived.promise, 5000, 'cjk arrived');
    expect(await sFmt.stopExecution(fmtCjkExecId.toUpperCase())).toEqual({
      executionId: fmtCjkExecId.toUpperCase(),
      stopRequested: false,
      alreadyStopping: false,
      reason: 'execution_mismatch',
    });
    expect(await sFmt.stopExecution(`  ${fmtCjkExecId}  `)).toMatchObject({
      executionId: fmtCjkExecId,
      stopRequested: true,
      reason: 'stop_requested',
    });
    concHold3Release.resolve();
    expect((await rFmtCjk.result).outcome).toBe('aborted');

    // Hung tool + stopExecution + unload() timeout preserves interrupted & unload_timeout truth
    mode = 'hung_unload';
    const sHungUnload = await rt.createSession({
      sessionId: 'sess-hung-unload',
      project,
      magpie,
      tools: [timeoutHungTool],
      policy: { allowedTools: ['timeout_hung'] },
      disposeGracePeriodMs: 30,
    });
    const hungEvents: RuntimeEvent[] = [];
    rt.subscribe({ sessionId: 'sess-hung-unload' }, (ev) => hungEvents.push(ev));
    const rHU = await sHungUnload.deliver('TRIGGER_HUNG_UNLOAD', { deliveryId: 'd-hu-1' });
    const huExecId = requireExecutionId(rHU.executionId, 'rHU');
    await withTimeout(hungTimeoutEntered.promise, 5000, 'hung timeout entered');
    const rHUQ = await sHungUnload.deliver('HU_Q', { deliveryId: 'd-hu-q' });
    expect((await sHungUnload.stopExecution(huExecId)).stopRequested).toBe(true);
    await sHungUnload.unload();
    releaseTimeoutHung.resolve();
    await rHU.result.catch(() => undefined);
    expect((await rHUQ.result).executed).toBe(false);
    expect(
      hungEvents.find((e) => e.type === 'run_settled' && e.executionId === huExecId)
    ).toMatchObject({
      executed: true,
      outcome: 'unknown',
      settled: false,
      interrupted: true,
      stage: 'unload_timeout',
      reasonCode: 'UNLOAD_TIMEOUT',
    });
    expect(
      (await rt.getSession({ projectId: project.projectId, sessionId: 'sess-hung-unload' }))?.status
    ).toBe('interrupted');

    // Calling stopExecution on a reopened interrupted session returns not_active cleanly
    const reopenedInterrupted = await rt.openSession({
      sessionId: 'sess-hung-unload',
      project,
      magpie,
    });
    expect(reopenedInterrupted.status).toBe('interrupted');
    expect(await reopenedInterrupted.stopExecution(huExecId)).toEqual({
      executionId: huExecId,
      stopRequested: false,
      alreadyStopping: false,
      reason: 'not_active',
    });
  });

  it('handles pre_host index write failure without false interruption after stopExecution', async () => {
    const env = createIsolatedTestEnv('mini-butty-m41-writefail-');
    cleanups.push(() => env.cleanup());
    const indexPath = join(env.dataDir, 'index.json');
    const backupPath = join(env.root, 'index.json.bak');

    const server = await startMockMagpieServer(async (ctx) => {
      await sendWireText(ctx, 'openai-completions', ['ok']);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-wf', workspace: '/virtual/proj-wf' };
    const session = await rt.createSession({
      sessionId: 'sess-wf',
      project,
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key-wf',
      },
    });

    renameSync(indexPath, backupPath);
    mkdirSync(indexPath);
    await expect(session.send('will-fail-pre-host')).rejects.toMatchObject({
      code: 'WRITE_FAILED',
    });
    rmSync(indexPath, { recursive: true, force: true });
    renameSync(backupPath, indexPath);
    expect(existsSync(indexPath)).toBe(true);
    expect(session.status).toBe('idle');
  });

  for (const api of PROTOCOLS) {
    it(`(${api}) stopExecutionAndWithdraw atomically withdraws targeted queued deliveries, stops matching active/pre_host or goal continuation, and preserves unrelated deliveries`, async () => {
      const env = createIsolatedTestEnv(`mini-butty-m43-stopwithdraw-${api}-`);
      cleanups.push(() => env.cleanup());

      const e1Arrived = createDeferred<void>();
      const e1Release = createDeferred<void>();
      const seenPrompts: string[] = [];

      const server = await startMockMagpieServer(async (ctx) => {
        const txt = getLastWireUserText(ctx, api);
        seenPrompts.push(txt);
        if (txt === 'E1_HOLD') {
          e1Arrived.resolve();
          await e1Release.promise;
        }
        await sendWireText(ctx, api, [`ok:${txt}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      const project = { projectId: 'proj-sw', workspace: '/virtual/proj-sw' };
      const magpie = { baseUrl: server.baseUrl, api, modelId: 'mock-model', apiKey: 'mock-key-sw' };

      const s = await rt.createSession({
        sessionId: 'sess-sw',
        project,
        magpie,
        goalDeclarationTools: true,
        goalAutoContinuation: { enabled: true },
      });

      // Invalid inputs fail loudly
      await expect(s.stopExecutionAndWithdraw(null as never)).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
      });
      await expect(
        s.stopExecutionAndWithdraw({ expectedExecutionId: '   ' })
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
      await expect(s.stopExecutionAndWithdraw({ withdrawDeliveryIds: [''] })).rejects.toMatchObject(
        { code: 'INVALID_CONFIG' }
      );

      // 1. E1 active + [D_OLD_1, D_UNRELATED, D_OLD_2] queued
      const r1 = await s.deliver('E1_HOLD', { deliveryId: 'd-e1' });
      const e1ExecId = requireExecutionId(r1.executionId, 'r1');
      await withTimeout(e1Arrived.promise, 5000, 'e1 arrived');

      const rOld1 = await s.deliver('OLD_1', { deliveryId: 'd-old-1' });
      const rUnrel = await s.deliver('UNRELATED', { deliveryId: 'd-unrel' });
      const rOld2 = await s.deliver('OLD_2', { deliveryId: 'd-old-2' });

      // Atomically withdraw d-old-1 and d-old-2 and stop E1 (while preserving d-unrel!)
      const swRes = await s.stopExecutionAndWithdraw({
        expectedExecutionId: e1ExecId,
        withdrawDeliveryIds: ['d-old-1', 'd-old-2', 'd-old-1'],
        stopMatchingActiveDeliveries: true,
        cancelPendingAutoContinuation: true,
      });

      expect(swRes.stopResult).toMatchObject({
        executionId: e1ExecId,
        stopRequested: true,
        reason: 'stop_requested',
      });
      expect(swRes.withdrawnResults).toHaveLength(2);
      expect(swRes.withdrawnResults[0]).toMatchObject({
        deliveryId: 'd-old-1',
        withdrawn: true,
        status: 'withdrawn',
      });
      expect(swRes.withdrawnResults[1]).toMatchObject({
        deliveryId: 'd-old-2',
        withdrawn: true,
        status: 'withdrawn',
      });
      expect(s.getQueueSnapshot().map((q) => q.deliveryId)).toEqual(['d-unrel']);

      e1Release.resolve();
      const [res1, resOld1, resOld2, resUnrel] = await Promise.all([
        r1.result,
        rOld1.result,
        rOld2.result,
        rUnrel.result,
      ]);
      expect(res1.outcome).toBe('aborted');
      expect(resOld1.executed).toBe(false);
      expect(resOld2.executed).toBe(false);
      expect(resUnrel.executed).toBe(true);
      expect(resUnrel.text).toBe('ok:UNRELATED');
      // OLD_1 and OLD_2 NEVER hit the model/wire!
      expect(seenPrompts).not.toContain('OLD_1');
      expect(seenPrompts).not.toContain('OLD_2');

      // 2. Race guard: if E_unrel is active (already running) and caller withdraws d-old-X with stale E1 id, E_unrel is NOT stopped!
      const holdUnrelArrived = createDeferred<void>();
      const holdUnrelRelease = createDeferred<void>();
      const s2 = await rt.createSession({
        sessionId: 'sess-sw-2',
        project,
        magpie: {
          ...magpie,
          baseUrl: (
            await (async () => {
              const srv = await startMockMagpieServer(async (ctx) => {
                const txt = getLastWireUserText(ctx, api);
                if (txt === 'UNREL_ACTIVE') {
                  holdUnrelArrived.resolve();
                  await holdUnrelRelease.promise;
                }
                await sendWireText(ctx, api, [`s2:${txt}`]);
              });
              servers.push(srv);
              return srv;
            })()
          ).baseUrl,
        },
      });
      const rUnrelActive = await s2.deliver('UNREL_ACTIVE', { deliveryId: 'd-unrel-active' });
      await withTimeout(holdUnrelArrived.promise, 5000, 'unrel active arrived');

      const mismatchRes = await s2.stopExecutionAndWithdraw({
        expectedExecutionId: e1ExecId,
        withdrawDeliveryIds: ['d-old-1'],
        stopMatchingActiveDeliveries: true,
      });
      expect(mismatchRes.stopResult).toMatchObject({
        executionId: e1ExecId,
        stopRequested: false,
        reason: 'execution_mismatch',
      });
      holdUnrelRelease.resolve();
      const unrelActiveRes = await rUnrelActive.result;
      expect(unrelActiveRes.executed && unrelActiveRes.outcome === 'completed').toBe(true);
      expect(unrelActiveRes.text).toBe('s2:UNREL_ACTIVE');

      // 3. Unloaded session returns session_unloaded cleanly
      await s2.unload();
      const unloadedRes = await s2.stopExecutionAndWithdraw({
        expectedExecutionId: e1ExecId,
        withdrawDeliveryIds: ['d-x'],
      });
      expect(unloadedRes.stopResult).toMatchObject({
        executionId: e1ExecId,
        stopRequested: false,
        reason: 'session_unloaded',
      });
      expect(unloadedRes.withdrawnResults[0]).toMatchObject({
        deliveryId: 'd-x',
        withdrawn: false,
        reason: 'session_unloaded',
      });
    });
  }

  it('stopExecutionAndWithdraw cancels armed Goal auto-continuation, stops active internal_continuation for that goal, and stops matching delivery in pre_host window', async () => {
    const env = createIsolatedTestEnv('mini-butty-m43-sw-goal-');
    cleanups.push(() => env.cleanup());

    let turn = 0;
    const contEntered = createDeferred<void>();
    const contRelease = createDeferred<void>();
    const server = await startMockMagpieServer(async (ctx) => {
      turn += 1;
      const txt = getLastWireUserText(ctx, 'openai-completions');
      if (txt === 'start-goal-work' || txt === 'trigger-cont-2') {
        await sendWireText(ctx, 'openai-completions', [`step:${txt}`]);
        return;
      }
      if (txt === 'UNREL_AFTER_CONT') {
        await sendWireText(ctx, 'openai-completions', ['step2-cont']);
        return;
      }
      contEntered.resolve();
      await contRelease.promise;
      await sendWireText(ctx, 'openai-completions', ['cont-aborted']);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-sw-goal', workspace: '/virtual/proj-sw-goal' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key-swg',
    };

    const s = await rt.createSession({
      sessionId: 'sess-swg',
      project,
      magpie,
      goalDeclarationTools: true,
      goalAutoContinuation: { enabled: true },
    });
    const goal = await rt.createGoal({
      ...project,
      sessionId: 'sess-swg',
      text: 'finish work',
    });

    // 1. Cancel armed auto-continuation synchronously inside run_settled listener before setImmediate fires
    let cancelledArmed = false;
    const unsubArmed = rt.subscribe({ sessionId: 'sess-swg' }, (ev) => {
      if (ev.type === 'run_settled' && ev.autoContinuation?.status === 'scheduled') {
        void s
          .stopExecutionAndWithdraw({
            cancelPendingAutoContinuation: true,
          })
          .then((res) => {
            cancelledArmed = res.cancelledPendingAutoContinuation;
          });
      }
    });
    const r1 = await s.send('start-goal-work');
    expect(r1.outcome).toBe('completed');
    await flushAsyncQueues();
    unsubArmed();
    expect(cancelledArmed).toBe(true);
    expect(turn).toBe(1);

    // 2. Stop active internal_continuation by goalId while preserving unrelated queued delivery
    const contStarted = createDeferred<void>();
    const unsubCont = rt.subscribe({ sessionId: 'sess-swg' }, (ev) => {
      if (ev.type === 'run_started' && ev.origin === 'internal_continuation') {
        contStarted.resolve();
      }
    });
    const r2 = await s.send('trigger-cont-2');
    expect(r2.outcome).toBe('completed');
    await withTimeout(contStarted.promise, 5000, 'internal_continuation started');
    await withTimeout(contEntered.promise, 5000, 'internal_continuation entered host');

    const rUnrel = await s.deliver('UNREL_AFTER_CONT', { deliveryId: 'd-unrel-cont' });
    const stopContRes = await s.stopExecutionAndWithdraw({
      stopActiveInternalContinuationForGoalId: goal.goalId,
      cancelPendingAutoContinuation: true,
    });
    expect(stopContRes.stopResult).toMatchObject({
      stopRequested: true,
      reason: 'stop_requested',
    });
    contRelease.resolve();
    const unrelRes = await rUnrel.result;
    expect(unrelRes.executed).toBe(true);
    expect(unrelRes.text).toBe('step2-cont');
    unsubCont();

    // 3. Pre-host window: stopMatchingActiveDeliveries catches a delivery that just popped into pre_host
    let preHostStopped = false;
    const preHostHold = createDeferred<void>();
    const s3 = await rt.createSession({
      sessionId: 'sess-swg-prehost',
      project,
      magpie,
      resolveTransientContext: async () => {
        await preHostHold.promise;
        return undefined;
      },
    });
    const rPre = await s3.deliver('NEVER_ENTERS_HOST', { deliveryId: 'd-prehost-target' });
    expect(rPre.initialStatus).toBe('running');
    const preRes = await s3.stopExecutionAndWithdraw({
      expectedExecutionId: 'stale-exec-id',
      withdrawDeliveryIds: ['d-prehost-target'],
      stopMatchingActiveDeliveries: true,
    });
    preHostHold.resolve();
    if (preRes.stopResult?.stopRequested) {
      preHostStopped = true;
    }
    const rPreSettled = await rPre.result;
    expect(preHostStopped).toBe(true);
    expect(rPreSettled.executed).toBe(false);
    expect(rPreSettled.outcome).toBe('aborted');
  });
});
