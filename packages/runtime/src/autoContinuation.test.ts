import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type HostToolDefinition,
  INTERNAL_CONTINUATION_SIGNAL,
  type MagpieApi,
} from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireCleanEofIncompleteStream,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  Type,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionRuntime, type RuntimeEvent, type SessionRuntime } from './index.js';
import { SerializedIndexStore } from './storage.js';

const DUAL_PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

describe('[Contract / Runtime] 3.3.3-B Controlled Goal Auto-Continuation', () => {
  const tempRoots: string[] = [];
  const servers: MockMagpieServer[] = [];
  const runtimes: SessionRuntime[] = [];

  function createIsolatedEnv(prefix: string): {
    readonly root: string;
    readonly dataDir: string;
    readonly restoreEnv: () => void;
  } {
    const root = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(root);
    const dataDir = join(root, 'data');
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = join(root, 'isolated-home');
    process.env.USERPROFILE = join(root, 'isolated-userprofile');
    process.env.PI_CODING_AGENT_DIR = join(root, 'isolated-pi-agent');

    return {
      root,
      dataDir,
      restoreEnv: () => {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevUserProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = prevUserProfile;
        if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      },
    };
  }

  afterEach(async () => {
    for (const rt of runtimes.splice(0)) {
      if (!rt.isClosed) {
        await rt.close();
      }
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('defaults to off, rejects opt-in without goal_complete without expanding rights, and keeps lifecycle/query APIs zero-request', async () => {
    const env = createIsolatedEnv('mini-butty-333b-optin-');
    try {
      const project = { projectId: 'proj-333b-optin', workspace: '/virtual/proj-333b-optin' };
      const capturedBodies: string[] = [];

      const server = await startMockMagpieServer(async (ctx) => {
        capturedBodies.push(JSON.stringify(ctx.request.body));
        await sendWireText(ctx, 'openai-completions', ['step-progress']);
      });
      servers.push(server);

      const magpie = {
        baseUrl: server.baseUrl,
        api: 'openai-completions' as const,
        modelId: 'mock-model',
        apiKey: 'mock-key',
      };

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      // Missing goal_complete -> rejected on createSession and never auto-grants
      await expect(
        rt.createSession({
          sessionId: 'bad-no-decl',
          project,
          magpie,
          goalAutoContinuation: true,
        })
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

      await expect(
        rt.createSession({
          sessionId: 'bad-blocked-only',
          project,
          magpie,
          goalDeclarationTools: ['goal_blocked', 'goal_wait'],
          goalAutoContinuation: { enabled: true },
        })
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

      // Default disabled (even with active goal + goalDeclarationTools: true)
      const sDefault = await rt.createSession({
        sessionId: 'sess-default-off',
        project,
        magpie,
        goalDeclarationTools: true,
      });
      const gDefault = await rt.createGoal({
        projectId: project.projectId,
        sessionId: sDefault.sessionId,
        text: 'Default off goal',
      });
      expect(capturedBodies).toHaveLength(0);

      const resDefault = await sDefault.send('Work once');
      expect(resDefault.executed).toBe(true);
      await new Promise((r) => setTimeout(r, 40));
      expect(capturedBodies).toHaveLength(1);
      await sDefault.unload();

      // Opt-in enabled: lifecycle APIs (createGoal, updateGoal, pauseGoal, resumeGoal, openSession, subscribe, getSession, listGoals) make 0 HTTP requests
      const sOptIn = await rt.createSession({
        sessionId: 'sess-optin-zero-req',
        project,
        magpie,
        goalDeclarationTools: ['goal_complete'],
        goalAutoContinuation: true,
      });
      expect(sOptIn.getGrantedTools()).toEqual(['goal_complete']);
      // openSession validation check too
      await sOptIn.unload();
      await expect(
        rt.openSession({
          sessionId: 'sess-optin-zero-req',
          project,
          magpie,
          goalAutoContinuation: true,
        })
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

      const reopened = await rt.openSession({
        sessionId: 'sess-optin-zero-req',
        project,
        magpie,
        goalDeclarationTools: ['goal_complete'],
        goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 5 },
      });
      const events: RuntimeEvent[] = [];
      const unsub = rt.subscribe({ sessionId: reopened.sessionId }, (ev) => events.push(ev));

      const g1 = await rt.createGoal({
        projectId: project.projectId,
        sessionId: reopened.sessionId,
        text: 'Idle goal',
      });
      const g2 = await rt.updateGoal({
        projectId: project.projectId,
        sessionId: reopened.sessionId,
        goalId: g1.goalId,
        expectedRevision: g1.revision,
        text: 'Updated idle goal',
      });
      const g3 = await rt.pauseGoal({
        projectId: project.projectId,
        sessionId: reopened.sessionId,
        goalId: g2.goalId,
        expectedRevision: g2.revision,
      });
      const g4 = await rt.resumeGoal({
        projectId: project.projectId,
        sessionId: reopened.sessionId,
        goalId: g3.goalId,
        expectedRevision: g3.revision,
      });
      expect(g4.status).toBe('active');
      await rt.getSession({ projectId: project.projectId, sessionId: reopened.sessionId });
      await rt.listGoals({ projectId: project.projectId, sessionId: reopened.sessionId });
      await new Promise((r) => setTimeout(r, 40));
      expect(capturedBodies).toHaveLength(1); // still only from sDefault earlier

      // Deduplicated send does not trigger extra run even when active
      expect(gDefault.status).toBe('active');
      unsub();
      await reopened.unload();
    } finally {
      env.restoreEnv();
    }
  });

  for (const api of DUAL_PROTOCOLS) {
    it(`completes user -> internal continuation -> goal_complete loop cleanly on ${api} with 1 GoalResult and zero fake user history`, async () => {
      const env = createIsolatedEnv(`mini-butty-333b-loop-${api}-`);
      try {
        const project = {
          projectId: `proj-333b-${api}`,
          workspace: `/virtual/proj-333b-${api}`,
        };
        const requests: Array<{ lastUser: string; toolOutputs: string[] }> = [];
        const internalSecondTurnArrived = createDeferred<void>();
        let workCount = 0;

        const server = await startMockMagpieServer(async (ctx) => {
          const lastUser = getLastWireUserText(ctx, api);
          const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
          requests.push({ lastUser, toolOutputs });

          if (lastUser === INTERNAL_CONTINUATION_SIGNAL && toolOutputs.length === 0) {
            internalSecondTurnArrived.resolve();
            await sendWireToolCall(ctx, api, {
              id: `call_complete_${api}`,
              name: 'goal_complete',
              args: {
                summary: `Finished via ${api}`,
                artifacts: [{ kind: 'note', ref: 'loop-ok', label: 'done' }],
                checks: [{ name: 'loop', outcome: 'passed' }],
              },
            });
            return;
          }

          if (toolOutputs.length > 0) {
            await sendWireText(ctx, api, [`GOAL_FINISHED_${api}`]);
            return;
          }

          await sendWireText(ctx, api, [`STEP_1_DONE_${api}`]);
        });
        servers.push(server);

        const rt = await createSessionRuntime({ dataDir: env.dataDir });
        runtimes.push(rt);

        const events: RuntimeEvent[] = [];
        const goalCompletedEvent = createDeferred<RuntimeEvent>();
        rt.subscribe({ projectId: project.projectId }, (ev) => {
          events.push(ev);
          if (
            ev.type === 'run_settled' &&
            ev.kind === 'prompt' &&
            ev.goalSettlement?.status === 'committed'
          ) {
            goalCompletedEvent.resolve(ev);
          }
        });

        const workTool: HostToolDefinition = {
          name: 'work_step',
          label: 'Work Step',
          description: 'Synthetic tool',
          parameters: Type.Object({ n: Type.Number() }),
          async execute() {
            workCount += 1;
            return { content: [{ type: 'text', text: 'ok' }], details: {} };
          },
        };

        const session = await rt.createSession({
          sessionId: `sess-loop-${api}`,
          project,
          magpie: {
            baseUrl: server.baseUrl,
            api,
            modelId: 'mock-model',
            apiKey: 'mock-key',
          },
          tools: [workTool],
          policy: { allowedTools: ['work_step'] },
          goalDeclarationTools: true,
          goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 5, maxToolCallsPerRun: 5 },
        });

        const goal = await rt.createGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
          text: 'Complete via auto-continuation',
        });

        // Ordinary send waits ONLY for its own turn (Turn 0), not the whole chain!
        const userResult = await session.send('Start task', { deliveryId: 'd-user-start' });
        expect(userResult.executed).toBe(true);
        if (userResult.executed) {
          expect(userResult.text).toBe(`STEP_1_DONE_${api}`);
          expect(userResult.goalSettlement).toEqual({ status: 'no_proposal' });
        }

        // Wait for the auto-continuation run to complete the goal
        const settledEv = await withTimeout(
          goalCompletedEvent.promise,
          5_000,
          'goalCompletedEvent'
        );
        expect(settledEv.type).toBe('run_settled');
        if (settledEv.type === 'run_settled' && settledEv.kind === 'prompt') {
          expect(settledEv.autoContinuation).toMatchObject({
            origin: 'internal_continuation',
            status: 'stopped',
            reason: 'goal_completed',
            goalId: goal.goalId,
            goalRevision: 1,
            consecutiveRuns: 1,
          });
        }

        await new Promise((r) => setTimeout(r, 30));
        expect(requests).toHaveLength(3);
        expect(workCount).toBe(0);

        const finalGoal = await rt.getGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
          goalId: goal.goalId,
        });
        expect(finalGoal?.status).toBe('completed');
        expect(finalGoal?.revision).toBe(2);
        expect(finalGoal?.resultId).toBeDefined();

        const goalResult = await rt.getGoalResult({
          projectId: project.projectId,
          sessionId: session.sessionId,
          goalId: goal.goalId,
        });
        expect(goalResult?.resultId).toBe(finalGoal?.resultId);
        expect(goalResult?.claim.summary).toBe(`Finished via ${api}`);
        expect(goalResult?.provenance.deliveryId).not.toBe('d-user-start');

        // Zero fake user messages in readSessionMessages
        const page = await rt.readSessionMessages({
          projectId: project.projectId,
          sessionId: session.sessionId,
          limit: 10,
        });
        expect(page.items.map((m) => ({ role: m.role, text: m.text }))).toEqual([
          { role: 'user', text: 'Start task' },
          { role: 'assistant', text: `STEP_1_DONE_${api}` },
          { role: 'assistant', text: `GOAL_FINISHED_${api}` },
        ]);

        // Deduplicated user deliveryId retry never triggers another continuation
        const dup = await session.send('Start task', { deliveryId: 'd-user-start' });
        expect(dup.runId).toBe(userResult.runId);
        await new Promise((r) => setTimeout(r, 30));
        expect(requests).toHaveLength(3);

        // User-run vs internal-run distinction on run_settled
        const settledRuns = events.filter(
          (e): e is Extract<RuntimeEvent, { type: 'run_settled' }> => e.type === 'run_settled'
        );
        expect(settledRuns).toHaveLength(2);
        expect(settledRuns[0]?.kind === 'prompt' && settledRuns[0].autoContinuation).toMatchObject({
          origin: 'user',
          status: 'scheduled',
          consecutiveRuns: 0,
        });
        expect(settledRuns[1]?.kind === 'prompt' && settledRuns[1].autoContinuation).toMatchObject({
          origin: 'internal_continuation',
          status: 'stopped',
          reason: 'goal_completed',
          consecutiveRuns: 1,
        });
      } finally {
        env.restoreEnv();
      }
    });
  }

  it('enforces strict user priority across await send(), run_settled sync/microtask, run_finished, pre_host, and run_started with reject and queue=1', async () => {
    const env = createIsolatedEnv('mini-butty-333b-priority-');
    try {
      const project = { projectId: 'proj-333b-prio', workspace: '/virtual/proj-333b-prio' };
      const observedOrder: string[] = [];
      const inHostAutoGate = createDeferred<void>();
      const releaseInHostAuto = createDeferred<void>();

      const server = await startMockMagpieServer(async (ctx) => {
        const lastUser = getLastWireUserText(ctx, 'openai-completions');
        observedOrder.push(lastUser);
        if (lastUser === INTERNAL_CONTINUATION_SIGNAL) {
          inHostAutoGate.resolve();
          await releaseInHostAuto.promise;
          await sendWireText(ctx, 'openai-completions', ['auto-step']);
          return;
        }
        await sendWireText(ctx, 'openai-completions', [`reply:${lastUser}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({
        dataDir: env.dataDir,
        defaultQueue: { maxQueueSize: 1 },
      });
      runtimes.push(rt);

      const session = await rt.createSession({
        sessionId: 'sess-prio',
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api: 'openai-completions',
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        goalDeclarationTools: ['goal_complete'],
        goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 5 },
      });

      await rt.createGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        text: 'Priority goal',
      });

      // 1. await send() immediately followed by send(..., { busyPolicy: 'reject' })
      const r0 = await session.send('u0');
      expect(r0.executed).toBe(true);
      const r1 = await session.send('u1-immediate-reject', { busyPolicy: 'reject' });
      expect(r1.executed && r1.text).toBe('reply:u1-immediate-reject');

      // 2. run_settled synchronous + microtask re-entrancy with busyPolicy: 'reject'
      let syncDone: Promise<unknown> | undefined;
      let microDone: Promise<unknown> | undefined;
      let hookStep = 0;
      const events: RuntimeEvent[] = [];
      const unsub = rt.subscribe({ sessionId: session.sessionId }, (ev) => {
        events.push(ev);
        if (ev.type === 'run_settled' && ev.runId === 'run-sync-base' && hookStep === 0) {
          hookStep = 1;
          syncDone = session.send('u2-sync-settled', { busyPolicy: 'reject' });
        } else if (ev.type === 'run_settled' && ev.runId === 'run-micro-base' && hookStep === 1) {
          hookStep = 2;
          microDone = new Promise((resolve, reject) => {
            queueMicrotask(() => {
              session.send('u3-micro-settled', { busyPolicy: 'reject' }).then(resolve, reject);
            });
          });
        }
      });

      await session.send('u-sync-base', { runId: 'run-sync-base' });
      expect(await syncDone).toMatchObject({ executed: true, text: 'reply:u2-sync-settled' });

      await session.send('u-micro-base', { runId: 'run-micro-base' });
      expect(await microDone).toMatchObject({ executed: true, text: 'reply:u3-micro-settled' });
      unsub();

      // 3. run_finished re-entrancy with busyPolicy: 'queue' preempts auto-continuation
      let queuedInFinished: Promise<unknown> | undefined;
      const unsubFin = rt.subscribe({ sessionId: session.sessionId }, (ev) => {
        if (ev.type === 'run_finished' && ev.runId === 'run-fin-base') {
          queuedInFinished = session.send('u4-in-finished', { busyPolicy: 'queue' });
        }
      });
      await session.send('u-fin-base', { runId: 'run-fin-base' });
      expect(await queuedInFinished).toMatchObject({
        executed: true,
        text: 'reply:u4-in-finished',
      });
      unsubFin();

      // 3b. Preemption specifically during pre_host (awaiting index.json write, before run_started):
      // Pause the auto-continuation's in_flight index.json write, then fire user inputs with
      // busyPolicy: 'reject' and 'queue' (maxQueueSize=1) while active.executionStage === 'pre_host'.
      const preHostWriteEntered = createDeferred<void>();
      const releasePreHostWrite = createDeferred<void>();
      const origMutate = SerializedIndexStore.prototype.mutate;
      let holdNextInFlightWrite = false;
      const mutateSpy = vi
        .spyOn(SerializedIndexStore.prototype, 'mutate')
        .mockImplementation(async function (this: SerializedIndexStore, mutator) {
          if (holdNextInFlightWrite) {
            holdNextInFlightWrite = false;
            preHostWriteEntered.resolve();
            await releasePreHostWrite.promise;
          }
          return origMutate.call(this, mutator);
        });

      const unsubPreHostArm = rt.subscribe({ sessionId: session.sessionId }, (ev) => {
        if (ev.type === 'run_settled' && ev.runId === 'run-prehost-seed') {
          holdNextInFlightWrite = true;
        }
      });

      let preHostRejectRes: Promise<unknown> | undefined;
      let preHostSecondRejectRes: Promise<unknown> | undefined;
      let preHostQueuedRes: Promise<unknown> | undefined;
      let preHostOverflowRes: Promise<unknown> | undefined;
      try {
        await session.send('u-prehost-seed', { runId: 'run-prehost-seed' });
        await withTimeout(preHostWriteEntered.promise, 5_000, 'preHostWriteEntered');

        // Auto-continuation is now deterministically suspended inside pre_host (0 run_started emitted)
        preHostRejectRes = session.send('u-during-prehost', { busyPolicy: 'reject' });
        preHostSecondRejectRes = session
          .send('u-during-prehost-2nd-reject', { busyPolicy: 'reject' })
          .catch((err) => ({ rejected: err }));
        preHostQueuedRes = session.send('u-during-prehost-queued', { busyPolicy: 'queue' });
        preHostOverflowRes = session
          .send('u-during-prehost-overflow', { busyPolicy: 'queue' })
          .catch((err) => ({ rejected: err }));

        releasePreHostWrite.resolve();

        expect(await preHostRejectRes).toMatchObject({
          executed: true,
          text: 'reply:u-during-prehost',
        });
        expect(await preHostSecondRejectRes).toMatchObject({
          rejected: expect.objectContaining({ code: 'SESSION_BUSY' }),
        });
        expect(await preHostQueuedRes).toMatchObject({
          executed: true,
          text: 'reply:u-during-prehost-queued',
        });
        expect(await preHostOverflowRes).toMatchObject({
          rejected: expect.objectContaining({ code: 'QUEUE_FULL' }),
        });
      } finally {
        releasePreHostWrite.resolve();
        mutateSpy.mockRestore();
        unsubPreHostArm();
      }

      // 4. Preemption during run_started of an internal continuation:
      // First user input under busyPolicy: 'reject' MUST succeed; second user input under 'reject' MUST fail SESSION_BUSY;
      // and under queue with maxQueueSize: 1, first + second fit while third fails QUEUE_FULL!
      let preemptFirst: Promise<unknown> | undefined;
      let preemptSecondReject: Promise<unknown> | undefined;
      let preemptNextQueued: Promise<unknown> | undefined;
      let preemptOverflow: Promise<unknown> | undefined;
      let preemptedRunStarted = false;

      const unsubStart = rt.subscribe({ sessionId: session.sessionId }, (ev) => {
        if (ev.type === 'run_started' && !preemptedRunStarted && ev.runId !== 'run-preempt-seed') {
          preemptedRunStarted = true;
          preemptFirst = session.send('u5-preempt-reject', { busyPolicy: 'reject' });
          preemptSecondReject = session
            .send('u5-second-reject', { busyPolicy: 'reject' })
            .catch((err) => ({ rejected: err }));
          preemptNextQueued = session.send('u6-queued-slot1', { busyPolicy: 'queue' });
          preemptOverflow = session
            .send('u7-overflow', { busyPolicy: 'queue' })
            .catch((err) => ({ rejected: err }));
        }
      });

      await session.send('u-preempt-seed', { runId: 'run-preempt-seed' });
      // Wait for run_started preemption to settle
      await withTimeout(
        (async () => {
          while (!preemptFirst) {
            await new Promise((r) => setTimeout(r, 5));
          }
          expect(await preemptFirst).toMatchObject({
            executed: true,
            text: 'reply:u5-preempt-reject',
          });
          expect(await preemptSecondReject).toMatchObject({
            rejected: expect.objectContaining({ code: 'SESSION_BUSY' }),
          });
          expect(await preemptNextQueued).toMatchObject({
            executed: true,
            text: 'reply:u6-queued-slot1',
          });
          expect(await preemptOverflow).toMatchObject({
            rejected: expect.objectContaining({ code: 'QUEUE_FULL' }),
          });
        })(),
        5_000,
        'run_started preemption'
      );
      unsubStart();

      // Now let the subsequent auto-continuation actually enter Host (in_host) and verify normal reject/queue!
      await withTimeout(inHostAutoGate.promise, 5_000, 'inHostAutoGate');
      await expect(
        session.send('u8-while-inhost-reject', { busyPolicy: 'reject' })
      ).rejects.toMatchObject({ code: 'SESSION_BUSY' });
      const queuedBehindInHost = session.send('u8-while-inhost-queue', { busyPolicy: 'queue' });
      releaseInHostAuto.resolve();
      expect(await queuedBehindInHost).toMatchObject({
        executed: true,
        text: 'reply:u8-while-inhost-queue',
      });

      // Verify exact HTTP execution order: ONLY one internal continuation actually entered Host (at the end, when user queue was finally idle)!
      expect(observedOrder).toEqual([
        'u0',
        'u1-immediate-reject',
        'u-sync-base',
        'u2-sync-settled',
        'u-micro-base',
        'u3-micro-settled',
        'u-fin-base',
        'u4-in-finished',
        'u-prehost-seed',
        'u-during-prehost',
        'u-during-prehost-queued',
        'u-preempt-seed',
        'u5-preempt-reject',
        'u6-queued-slot1',
        INTERNAL_CONTINUATION_SIGNAL,
        'u8-while-inhost-queue',
      ]);

      // Abort and close cleanly before finishing
      await session.abort();
      await session.unload();
    } finally {
      env.restoreEnv();
    }
  });

  it('handles session.abort(), goal edits/pause/cancel, tool revocation/denial, compact, reopen, and failure cases conservatively', async () => {
    const env = createIsolatedEnv('mini-butty-333b-stop-');
    try {
      const project = { projectId: 'proj-333b-stop', workspace: '/virtual/proj-333b-stop' };
      let mode:
        | 'ok'
        | 'http_err'
        | 'eof_err'
        | 'deny_goal'
        | 'hang_host'
        | 'goal_wait_decl'
        | 'rejected_decl' = 'ok';
      let denyGoalAttempts = 0;
      let httpCount = 0;
      const hangEntered = createDeferred<void>();
      const releaseHang = createDeferred<void>();

      const server = await startMockMagpieServer(async (ctx) => {
        httpCount += 1;
        if (mode === 'http_err') {
          ctx.sendJsonError(500, 'upstream boom');
          return;
        }
        if (mode === 'eof_err') {
          await sendWireCleanEofIncompleteStream(ctx, 'openai-completions', 'partial...');
          return;
        }
        if (mode === 'deny_goal') {
          const outs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');
          if (outs.length === 0) {
            denyGoalAttempts += 1;
            await sendWireToolCall(ctx, 'openai-completions', {
              id: `call_deny_${denyGoalAttempts}`,
              name: 'goal_complete',
              args: { summary: 'Try complete' },
            });
            return;
          }
          await sendWireText(ctx, 'openai-completions', ['denied-acknowledged']);
          return;
        }
        if (mode === 'hang_host') {
          hangEntered.resolve();
          await releaseHang.promise;
          await sendWireText(ctx, 'openai-completions', ['after-hang']);
          return;
        }
        if (mode === 'goal_wait_decl') {
          const outs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');
          if (outs.length === 0) {
            await sendWireToolCall(ctx, 'openai-completions', {
              id: `call_wait_${httpCount}`,
              name: 'goal_wait',
              args: { reason: 'Waiting for external approval' },
            });
            return;
          }
          await sendWireText(ctx, 'openai-completions', ['waiting-declared']);
          return;
        }
        if (mode === 'rejected_decl') {
          const outs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');
          if (outs.length === 0) {
            await sendWireToolCall(ctx, 'openai-completions', {
              id: `call_c1_${httpCount}`,
              name: 'goal_complete',
              args: { summary: 'First claim' },
            });
            return;
          }
          if (outs.length === 1) {
            await sendWireToolCall(ctx, 'openai-completions', {
              id: `call_fail_after_${httpCount}`,
              name: 'nonexistent_tool',
              args: {},
            });
            return;
          }
          await sendWireText(ctx, 'openai-completions', ['rejected-ended']);
          return;
        }
        await sendWireText(ctx, 'openai-completions', ['step-ok']);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      let allowGoalComplete = true;
      const session = await rt.createSession({
        sessionId: 'sess-stop',
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api: 'openai-completions',
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        policy: {
          authorize: (ctx) => {
            if (ctx.toolName === 'goal_complete' && !allowGoalComplete) {
              return { allowed: false, code: 'POLICY_DENIED' };
            }
            return { allowed: true };
          },
        },
        goalDeclarationTools: true,
        goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 5 },
      });

      const events: RuntimeEvent[] = [];
      rt.subscribe({ sessionId: session.sessionId }, (ev) => events.push(ev));

      const goal = await rt.createGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        text: 'Stop test goal',
      });

      // 1. abort() in yield window right after await send(): stops chain, keeps goal active, and pause/resume/compact/reopen do NOT resurrect
      await session.send('s1');
      const abortRes = await session.abort();
      expect(abortRes).toEqual({ clearedQueueCount: 0, abortedActiveRun: false });
      await new Promise((r) => setTimeout(r, 40));
      expect(httpCount).toBe(1);
      expect(
        events.some(
          (e) => e.type === 'goal_auto_continuation_stopped' && e.reason === 'run_aborted'
        )
      ).toBe(true);

      const paused = await rt.pauseGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: goal.goalId,
        expectedRevision: goal.revision,
      });
      const resumed = await rt.resumeGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: goal.goalId,
        expectedRevision: paused.revision,
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(httpCount).toBe(1);

      // 2. Manual compact() does not trigger continuation
      await session.compact();
      await new Promise((r) => setTimeout(r, 40));
      expect(httpCount).toBe(1);

      // 3. policy.authorize denying goal_complete -> stops conservatively with declaration_denied
      mode = 'deny_goal';
      allowGoalComplete = false;
      await session.send('s2-deny');
      await new Promise((r) => setTimeout(r, 50));
      expect(httpCount).toBe(3); // 1 (s1) + 2 (s2 tool call + final text) -> 0 auto runs!
      const denySettled = events.filter(
        (e): e is Extract<RuntimeEvent, { type: 'run_settled' }> => e.type === 'run_settled'
      );
      const lastDeny = denySettled[denySettled.length - 1];
      expect(lastDeny?.kind === 'prompt' && lastDeny.autoContinuation).toMatchObject({
        origin: 'user',
        status: 'stopped',
        reason: 'declaration_denied',
      });

      // 4. updateGoal during yield window invalidates without aborting user queue
      mode = 'ok';
      allowGoalComplete = true;
      await session.send('s3-update-race');
      await rt.updateGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: resumed.goalId,
        expectedRevision: resumed.revision,
        text: 'Revised goal text',
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(httpCount).toBe(4);
      expect(
        events.some(
          (e) => e.type === 'goal_auto_continuation_stopped' && e.reason === 'goal_changed'
        )
      ).toBe(true);

      // 5. revokeTool('goal_complete') during yield window stops with declaration_channel_unavailable
      await session.send('s4-revoke');
      expect(session.revokeTool('goal_complete')).toBe(true);
      await new Promise((r) => setTimeout(r, 50));
      expect(httpCount).toBe(5);
      expect(
        events.some(
          (e) =>
            e.type === 'goal_auto_continuation_stopped' &&
            e.reason === 'declaration_channel_unavailable'
        )
      ).toBe(true);

      // Reopen restores granted tools per fresh options, and does NOT auto-start on open
      await session.unload();
      const sReopened = await rt.openSession({
        sessionId: session.sessionId,
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api: 'openai-completions',
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        goalDeclarationTools: true,
        goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 5 },
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(httpCount).toBe(5);

      // 6. abort() during in_host and during post-host settlement ("收尾期间" / run_finished) prevent next auto run
      mode = 'hang_host';
      const pHang = sReopened.send('s5-hang');
      await withTimeout(hangEntered.promise, 5_000, 'hangEntered');
      const abortInFlight = sReopened.abort();
      releaseHang.resolve();
      await abortInFlight;
      const hangRes = await pHang;
      expect(hangRes.outcome).toBe('aborted');
      await new Promise((r) => setTimeout(r, 40));
      expect(httpCount).toBe(6);

      // Post-host settlement abort ("收尾期间" right at run_finished)
      mode = 'ok';
      let postHostAbortPromise: Promise<unknown> | undefined;
      const unsubPostHost = rt.subscribe({ sessionId: sReopened.sessionId }, (ev) => {
        if (ev.type === 'run_finished' && ev.runId === 'run-post-host-abort') {
          postHostAbortPromise = sReopened.abort();
        }
      });
      const postHostRes = await sReopened.send('s5b-post-host-abort', {
        runId: 'run-post-host-abort',
      });
      expect(postHostRes.executed).toBe(true);
      await postHostAbortPromise;
      unsubPostHost();
      await new Promise((r) => setTimeout(r, 40));
      expect(httpCount).toBe(7);

      // 7. Incomplete EOF SSE stream & HTTP 500 error -> outcome: 'failed', stops conservatively, zero retries
      mode = 'eof_err';
      const eofRes = await sReopened.send('s6-eof');
      expect(eofRes.outcome).toBe('failed');
      await new Promise((r) => setTimeout(r, 40));
      expect(httpCount).toBe(8);

      mode = 'http_err';
      const httpErrRes = await sReopened.send('s7-http-500');
      expect(httpErrRes.outcome).toBe('failed');
      await new Promise((r) => setTimeout(r, 40));
      expect(httpCount).toBe(9);

      // 8. goal_wait declaration stops conservatively (goal_waiting), and rejected declaration stops conservatively
      mode = 'goal_wait_decl';
      const waitRes = await sReopened.send('s8-wait');
      expect(waitRes.executed && waitRes.goalSettlement?.targetStatus).toBe('waiting');
      await new Promise((r) => setTimeout(r, 40));
      expect(httpCount).toBe(11);

      const waitingGoal = await rt.getGoal({
        projectId: project.projectId,
        sessionId: sReopened.sessionId,
      });
      expect(waitingGoal?.status).toBe('waiting');
      if (waitingGoal) {
        await rt.resumeGoal({
          projectId: project.projectId,
          sessionId: sReopened.sessionId,
          goalId: waitingGoal.goalId,
          expectedRevision: waitingGoal.revision,
        });
      }
      mode = 'rejected_decl';
      const rejectedRes = await sReopened.send('s9-rejected');
      expect(rejectedRes.executed && rejectedRes.goalSettlement?.status).toBe('rejected');
      await new Promise((r) => setTimeout(r, 40));
      expect(httpCount).toBe(14);

      await sReopened.unload();
    } finally {
      env.restoreEnv();
    }
  });

  it('enforces maxConsecutiveRuns and single-run maxToolCallsPerRun tool loop bounds across both protocols', async () => {
    for (const api of DUAL_PROTOCOLS) {
      const env = createIsolatedEnv(`mini-butty-333b-bounds-${api}-`);
      try {
        const project = {
          projectId: `proj-333b-bnd-${api}`,
          workspace: `/virtual/proj-333b-bnd-${api}`,
        };
        let behavior: 'text_only' | 'tool_loop' = 'text_only';
        let httpCalls = 0;
        let toolExecCount = 0;

        const server = await startMockMagpieServer(async (ctx) => {
          httpCalls += 1;
          const lastUser = getLastWireUserText(ctx, api);
          if (behavior === 'tool_loop' && lastUser === INTERNAL_CONTINUATION_SIGNAL) {
            await sendWireToolCall(ctx, api, {
              id: `call_loop_${httpCalls}`,
              name: 'loop_tool',
              args: { seq: httpCalls },
            });
            return;
          }
          await sendWireText(ctx, api, [`ok_${httpCalls}`]);
        });
        servers.push(server);

        const rt = await createSessionRuntime({ dataDir: env.dataDir });
        runtimes.push(rt);

        const loopTool: HostToolDefinition = {
          name: 'loop_tool',
          label: 'Loop Tool',
          description: 'Loops infinitely if unbounded',
          parameters: Type.Object({ seq: Type.Number() }),
          async execute() {
            toolExecCount += 1;
            return { content: [{ type: 'text', text: `ran-${toolExecCount}` }], details: {} };
          },
        };

        const events: RuntimeEvent[] = [];
        const maxRunsReached = createDeferred<RuntimeEvent>();
        const toolLimitReached = createDeferred<RuntimeEvent>();

        rt.subscribe({ sessionId: `sess-bnd-${api}` }, (ev) => {
          events.push(ev);
          if (ev.type === 'run_settled' && ev.kind === 'prompt') {
            if (ev.autoContinuation?.reason === 'max_consecutive_runs') {
              maxRunsReached.resolve(ev);
            }
            if (ev.autoContinuation?.reason === 'max_tool_calls_per_run') {
              toolLimitReached.resolve(ev);
            }
          }
        });

        const session = await rt.createSession({
          sessionId: `sess-bnd-${api}`,
          project,
          magpie: {
            baseUrl: server.baseUrl,
            api,
            modelId: 'mock-model',
            apiKey: 'mock-key',
          },
          tools: [loopTool],
          policy: { allowedTools: ['loop_tool'] },
          goalDeclarationTools: true,
          goalAutoContinuation: {
            enabled: true,
            maxConsecutiveRuns: 3,
            maxToolCallsPerRun: 2,
          },
        });

        const goal = await rt.createGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
          text: 'Bounded execution test',
        });

        // Part A: consecutive auto-continuation limit (1 user + 3 auto = 4 HTTP calls)
        await session.send('start-consecutive-bound', { deliveryId: 'd-bnd-1' });
        const maxRunEv = await withTimeout(maxRunsReached.promise, 5_000, 'maxRunsReached');
        expect(maxRunEv.type).toBe('run_settled');
        if (maxRunEv.type === 'run_settled' && maxRunEv.kind === 'prompt') {
          expect(maxRunEv.autoContinuation).toEqual({
            origin: 'internal_continuation',
            status: 'stopped',
            reason: 'max_consecutive_runs',
            goalId: goal.goalId,
            goalRevision: 1,
            consecutiveRuns: 3,
          });
        }
        await new Promise((r) => setTimeout(r, 40));
        expect(httpCalls).toBe(4);

        // Pausing/resuming or deduplicating d-bnd-1 does NOT restart
        const paused = await rt.pauseGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
          goalId: goal.goalId,
          expectedRevision: goal.revision,
        });
        await rt.resumeGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
          goalId: goal.goalId,
          expectedRevision: paused.revision,
        });
        await session.send('start-consecutive-bound', { deliveryId: 'd-bnd-1' });
        await new Promise((r) => setTimeout(r, 40));
        expect(httpCalls).toBe(4);

        // Part B: single-run tool loop bound (user run starts fresh chain -> auto run #1 loops tool -> aborted at 3rd tool_call_start after 2 executions!)
        behavior = 'tool_loop';
        const httpBeforeLoop = httpCalls;
        await session.send('start-tool-loop');
        const toolLimitEv = await withTimeout(toolLimitReached.promise, 5_000, 'toolLimitReached');
        expect(toolLimitEv.type).toBe('run_settled');
        if (toolLimitEv.type === 'run_settled' && toolLimitEv.kind === 'prompt') {
          expect(toolLimitEv.executed).toBe(true);
          expect(toolLimitEv.outcome).toBe('aborted');
          expect(toolLimitEv.settled).toBe(true);
          expect(toolLimitEv.sessionStatus).toBe('idle');
          expect(toolLimitEv.interrupted).toBe(false);
          expect(toolLimitEv.autoContinuation).toEqual({
            origin: 'internal_continuation',
            status: 'stopped',
            reason: 'max_tool_calls_per_run',
            goalId: goal.goalId,
            goalRevision: 3,
            consecutiveRuns: 1,
          });
        }
        await new Promise((r) => setTimeout(r, 40));
        expect(toolExecCount).toBe(2);
        // 1 user HTTP + 3 auto HTTP turns (turn 1 -> tool1, turn 2 -> tool2, turn 3 -> tool3 aborted pre-exec, 0 turn 4 HTTP)
        expect(httpCalls - httpBeforeLoop).toBe(4);
        expect(session.status).toBe('idle');

        await session.unload();
      } finally {
        env.restoreEnv();
      }
    }
  });
});
