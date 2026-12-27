import { mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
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
import {
  NO_PROGRESS_CORRECTION_CONTENT,
  NO_PROGRESS_CORRECTION_LABEL,
} from './goalAutoContinuation.js';
import { SerializedGoalStore } from './goals.js';
import { createSessionRuntime, type RuntimeEvent, type SessionRuntime } from './index.js';
import { SerializedIndexStore } from './storage.js';

function countSubstringOccurrences(haystack: string, needle: string): number {
  if (!needle) {
    return 0;
  }
  let count = 0;
  let idx = 0;
  while (true) {
    const found = haystack.indexOf(needle, idx);
    if (found < 0) {
      return count;
    }
    count += 1;
    idx = found + needle.length;
  }
}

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

  for (const api of DUAL_PROTOCOLS) {
    it(`(${api}) defaults to off, rejects opt-in without goal_complete without expanding rights, and keeps lifecycle/query APIs zero-request`, async () => {
      const env = createIsolatedEnv('mini-butty-333b-optin-');
      try {
        const project = { projectId: 'proj-333b-optin', workspace: '/virtual/proj-333b-optin' };
        const capturedBodies: string[] = [];

        const server = await startMockMagpieServer(async (ctx) => {
          capturedBodies.push(JSON.stringify(ctx.request.body));
          await sendWireText(ctx, api, ['step-progress']);
        });
        servers.push(server);

        const magpie = {
          baseUrl: server.baseUrl,
          api,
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
  }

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

  for (const api of DUAL_PROTOCOLS) {
    it(`(${api}) enforces strict user priority across await send(), run_settled sync/microtask, run_finished, pre_host, and run_started with reject and queue=1`, async () => {
      const env = createIsolatedEnv('mini-butty-333b-priority-');
      try {
        const project = { projectId: 'proj-333b-prio', workspace: '/virtual/proj-333b-prio' };
        const observedOrder: string[] = [];
        const inHostAutoGate = createDeferred<void>();
        const releaseInHostAuto = createDeferred<void>();

        const server = await startMockMagpieServer(async (ctx) => {
          const lastUser = getLastWireUserText(ctx, api);
          observedOrder.push(lastUser);
          if (lastUser === INTERNAL_CONTINUATION_SIGNAL) {
            inHostAutoGate.resolve();
            await releaseInHostAuto.promise;
            await sendWireText(ctx, api, ['auto-step']);
            return;
          }
          await sendWireText(ctx, api, [`reply:${lastUser}`]);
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
            api,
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
          if (
            ev.type === 'run_started' &&
            !preemptedRunStarted &&
            ev.runId !== 'run-preempt-seed'
          ) {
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

    it(`(${api}) handles session.abort(), goal edits/pause/cancel, tool revocation/denial, compact, reopen, and failure cases conservatively`, async () => {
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
            await sendWireCleanEofIncompleteStream(ctx, api, 'partial...');
            return;
          }
          if (mode === 'deny_goal') {
            const outs = getWireToolOutputsSinceLastUser(ctx, api);
            if (outs.length === 0) {
              denyGoalAttempts += 1;
              await sendWireToolCall(ctx, api, {
                id: `call_deny_${denyGoalAttempts}`,
                name: 'goal_complete',
                args: { summary: 'Try complete' },
              });
              return;
            }
            await sendWireText(ctx, api, ['denied-acknowledged']);
            return;
          }
          if (mode === 'hang_host') {
            hangEntered.resolve();
            await releaseHang.promise;
            await sendWireText(ctx, api, ['after-hang']);
            return;
          }
          if (mode === 'goal_wait_decl') {
            const outs = getWireToolOutputsSinceLastUser(ctx, api);
            if (outs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: `call_wait_${httpCount}`,
                name: 'goal_wait',
                args: { reason: 'Waiting for external approval' },
              });
              return;
            }
            await sendWireText(ctx, api, ['waiting-declared']);
            return;
          }
          if (mode === 'rejected_decl') {
            const outs = getWireToolOutputsSinceLastUser(ctx, api);
            if (outs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: `call_c1_${httpCount}`,
                name: 'goal_complete',
                args: { summary: 'First claim' },
              });
              return;
            }
            if (outs.length === 1) {
              await sendWireToolCall(ctx, api, {
                id: `call_fail_after_${httpCount}`,
                name: 'nonexistent_tool',
                args: {},
              });
              return;
            }
            await sendWireText(ctx, api, ['rejected-ended']);
            return;
          }
          await sendWireText(ctx, api, ['step-ok']);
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
            api,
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
            api,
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
  }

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

describe('[Contract / Runtime] 3.3.3-C Basic No-Progress Detection & Safe Pause', () => {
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

  for (const api of DUAL_PROTOCOLS) {
    it(`(${api}) detects empty/repeated runs, injects once-per-request transient correction at 2, stops+pauses at 3, and recovers cleanly`, async () => {
      const env = createIsolatedEnv(`mini-butty-333c-core-${api}-`);
      try {
        const project = {
          projectId: `proj-333c-core-${api}`,
          workspace: `/virtual/proj-333c-core-${api}`,
        };

        type ScriptStep =
          | { readonly kind: 'text'; readonly chunks: readonly string[] }
          | { readonly kind: 'tool_then_text'; readonly tail: readonly string[] };
        const script: ScriptStep[] = [
          // Phase A: empty user run -> 3 empty/whitespace auto runs -> pause at 3
          { kind: 'text', chunks: [] }, // User 0 (empty, baseline = undefined, not counted)
          { kind: 'text', chunks: ['   \r\n\t '] }, // Auto 1 (no-progress #1)
          { kind: 'text', chunks: [''] }, // Auto 2 (no-progress #2 -> correction on Auto 3)
          { kind: 'text', chunks: ['  '] }, // Auto 3 (no-progress #3 -> stop + pause)
          // Phase B: after zero-request resume + new user send -> repeated text -> correction + tool backfill -> reset -> maxConsecutiveRuns
          { kind: 'text', chunks: ['Waiting for build\r\n'] }, // User 0 (baseline = 'Waiting for build')
          { kind: 'text', chunks: ['  Waiting for build  '] }, // Auto 1 (no-progress #1)
          { kind: 'text', chunks: ['Waiting for build'] }, // Auto 2 (no-progress #2 -> correction on Auto 3)
          { kind: 'tool_then_text', tail: [''] }, // Auto 3 (tool ok + empty tail -> resets no-progress!)
          { kind: 'text', chunks: ['Progress 1/2'] }, // Auto 4 (new text)
          { kind: 'text', chunks: ['Progress 2/2'] }, // Auto 5 -> hits maxConsecutiveRuns=5
        ];

        let httpCount = 0;
        let stepCursor = 0;
        let workCount = 0;
        const capturedWireBodies: string[] = [];

        const server = await startMockMagpieServer(async (ctx) => {
          httpCount += 1;
          capturedWireBodies.push(JSON.stringify(ctx.request.body));
          const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
          if (toolOutputs.length > 0) {
            const current = script[stepCursor - 1];
            const tail = current?.kind === 'tool_then_text' ? current.tail : ['done'];
            await sendWireText(ctx, api, tail);
            return;
          }
          const step = script[stepCursor++];
          if (!step) {
            throw new Error(`Unexpected extra HTTP call #${httpCount}`);
          }
          if (step.kind === 'tool_then_text') {
            await sendWireToolCall(ctx, api, {
              id: `call_work_${httpCount}`,
              name: 'work_step',
              args: { n: httpCount },
            });
            return;
          }
          await sendWireText(ctx, api, step.chunks);
        });
        servers.push(server);

        const rt = await createSessionRuntime({ dataDir: env.dataDir });
        runtimes.push(rt);

        const phaseAPaused = createDeferred<RuntimeEvent>();
        const phaseBMaxRuns = createDeferred<RuntimeEvent>();
        const events: RuntimeEvent[] = [];
        rt.subscribe({ sessionId: `sess-333c-${api}` }, (ev) => {
          events.push(ev);
          if (ev.type === 'run_settled' && ev.kind === 'prompt') {
            if (ev.autoContinuation?.reason === 'no_progress') {
              phaseAPaused.resolve(ev);
            }
            if (ev.autoContinuation?.reason === 'max_consecutive_runs') {
              phaseBMaxRuns.resolve(ev);
            }
          }
        });

        const workTool: HostToolDefinition = {
          name: 'work_step',
          label: 'Work Step',
          description: 'Performs real work step',
          parameters: Type.Object({ n: Type.Number() }),
          async execute() {
            workCount += 1;
            return { content: [{ type: 'text', text: `worked-${workCount}` }], details: {} };
          },
        };

        const session = await rt.createSession({
          sessionId: `sess-333c-${api}`,
          project,
          magpie: { baseUrl: server.baseUrl, api, modelId: 'mock-model', apiKey: 'mock-key' },
          tools: [workTool],
          policy: { allowedTools: ['work_step'] },
          goalDeclarationTools: true,
          goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 5 },
        });

        const goal = await rt.createGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
          text: 'Finish build task',
        });

        // Phase A: start chain
        await session.send('Start empty check', { deliveryId: 'd-phase-a' });
        const pausedEv = await withTimeout(phaseAPaused.promise, 5_000, 'phaseAPaused');
        expect(pausedEv.type).toBe('run_settled');
        if (pausedEv.type === 'run_settled' && pausedEv.kind === 'prompt') {
          expect(pausedEv.autoContinuation).toEqual({
            origin: 'internal_continuation',
            status: 'stopped',
            reason: 'no_progress',
            goalId: goal.goalId,
            goalRevision: 1,
            consecutiveRuns: 3,
            goalPaused: true,
          });
        }
        expect(httpCount).toBe(4);
        // Transient correction injected ONLY in Auto 3 (request index 3), never in User 0, Auto 1, Auto 2
        expect(
          countSubstringOccurrences(capturedWireBodies[0] ?? '', NO_PROGRESS_CORRECTION_LABEL)
        ).toBe(0);
        expect(
          countSubstringOccurrences(capturedWireBodies[1] ?? '', NO_PROGRESS_CORRECTION_LABEL)
        ).toBe(0);
        expect(
          countSubstringOccurrences(capturedWireBodies[2] ?? '', NO_PROGRESS_CORRECTION_LABEL)
        ).toBe(0);
        expect(
          countSubstringOccurrences(capturedWireBodies[3] ?? '', NO_PROGRESS_CORRECTION_LABEL)
        ).toBe(1);
        expect(capturedWireBodies[3]).toContain(NO_PROGRESS_CORRECTION_CONTENT);

        // Goal atomically paused (no GoalResult fabricated), goal tools hidden, no fake user history
        const pausedGoal = await rt.getGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
        });
        expect(pausedGoal?.status).toBe('paused');
        expect(pausedGoal?.revision).toBe(2);
        expect(pausedGoal?.pausedAt).toBeDefined();
        expect(
          await rt.getGoalResult({
            projectId: project.projectId,
            sessionId: session.sessionId,
            goalId: goal.goalId,
          })
        ).toBeUndefined();
        expect(session.getVisibleTools()).not.toContain('goal_complete');

        const pageA = await rt.readSessionMessages({
          projectId: project.projectId,
          sessionId: session.sessionId,
          limit: 10,
        });
        expect(pageA.items.map((m) => ({ role: m.role, text: m.text }))).toEqual([
          { role: 'user', text: 'Start empty check' },
        ]);

        // Unload + reopen + resumeGoal all keep 0 HTTP requests
        await session.unload();
        const reopened = await rt.openSession({
          sessionId: session.sessionId,
          project,
          magpie: { baseUrl: server.baseUrl, api, modelId: 'mock-model', apiKey: 'mock-key' },
          tools: [workTool],
          policy: { allowedTools: ['work_step'] },
          goalDeclarationTools: true,
          goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 5 },
        });
        const resumed = await rt.resumeGoal({
          projectId: project.projectId,
          sessionId: reopened.sessionId,
          goalId: goal.goalId,
          expectedRevision: 2,
        });
        expect(resumed.status).toBe('active');
        expect(httpCount).toBe(4);

        // Phase B: new user input starts fresh chain, recovers via tool call at Auto 3 (backfill carries hint once),
        // and preserves maxConsecutiveRuns=5 hard cap (never reset by progress).
        await reopened.send('Resume with new instruction', { deliveryId: 'd-phase-b' });
        const maxEv = await withTimeout(phaseBMaxRuns.promise, 5_000, 'phaseBMaxRuns');
        expect(maxEv.type).toBe('run_settled');
        if (maxEv.type === 'run_settled' && maxEv.kind === 'prompt') {
          expect(maxEv.autoContinuation).toEqual({
            origin: 'internal_continuation',
            status: 'stopped',
            reason: 'max_consecutive_runs',
            goalId: goal.goalId,
            goalRevision: 3,
            consecutiveRuns: 5,
          });
        }
        expect(workCount).toBe(1);
        // 4 (Phase A) + 1 (User) + 1 (Auto 1) + 1 (Auto 2) + 2 (Auto 3 tool + backfill) + 1 (Auto 4) + 1 (Auto 5) = 11
        expect(httpCount).toBe(11);
        // Auto 3 initial (idx 7) and Auto 3 tool backfill (idx 8) each contain correction ONCE; Auto 4 (idx 9) has 0
        expect(
          countSubstringOccurrences(capturedWireBodies[7] ?? '', NO_PROGRESS_CORRECTION_LABEL)
        ).toBe(1);
        expect(
          countSubstringOccurrences(capturedWireBodies[8] ?? '', NO_PROGRESS_CORRECTION_LABEL)
        ).toBe(1);
        expect(
          countSubstringOccurrences(capturedWireBodies[9] ?? '', NO_PROGRESS_CORRECTION_LABEL)
        ).toBe(0);

        await reopened.unload();
      } finally {
        env.restoreEnv();
      }
    });
  }

  for (const api of DUAL_PROTOCOLS) {
    it(`(${api}) respects format differences, tool+same-text progress, maxConsecutiveRuns=2 bound, first new auto reply, and completion on correction`, async () => {
      const env = createIsolatedEnv('mini-butty-333c-variants-');
      try {
        const project = { projectId: 'proj-333c-var', workspace: '/virtual/proj-333c-var' };
        let mode: 'variants_to_complete' | 'cap2' = 'variants_to_complete';
        let step = 0;
        let workCount = 0;

        const script = [
          { kind: 'text' as const, chunks: [''] }, // User 0: empty
          { kind: 'text' as const, chunks: ['步骤 1/3：初始化'] }, // Auto 1: first non-empty -> NOT duplicate (count=0)
          { kind: 'text' as const, chunks: ['步骤 2/3：初始化'] }, // Auto 2: digit changed -> count=0
          { kind: 'text' as const, chunks: ['步骤 2/3：初始化'] }, // Auto 3: repeat #1 -> count=1
          { kind: 'tool' as const, tail: ['步骤 2/3：初始化'] }, // Auto 4: successful tool + same text -> reset count=0!
          { kind: 'text' as const, chunks: ['步骤 2/3：初始化'] }, // Auto 5: repeat #1 -> count=1
          { kind: 'text' as const, chunks: ['步骤 2/3：初始化'] }, // Auto 6: repeat #2 -> schedules correction
          { kind: 'complete' as const }, // Auto 7: completes goal before threshold 3!
        ];

        let httpCalls = 0;
        const server = await startMockMagpieServer(async (ctx) => {
          httpCalls += 1;
          const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
          if (toolOutputs.length > 0) {
            const prev = script[step - 1];
            await sendWireText(ctx, api, prev?.kind === 'tool' ? prev.tail : ['done-complete']);
            return;
          }
          if (mode === 'cap2') {
            await sendWireText(ctx, api, ['']);
            return;
          }
          const entry = script[step++];
          if (!entry) {
            throw new Error(`Unexpected HTTP call #${httpCalls}`);
          }
          if (entry.kind === 'tool') {
            await sendWireToolCall(ctx, api, {
              id: `call_v_${httpCalls}`,
              name: 'work_step',
              args: { seq: httpCalls },
            });
            return;
          }
          if (entry.kind === 'complete') {
            await sendWireToolCall(ctx, api, {
              id: `call_done_${httpCalls}`,
              name: 'goal_complete',
              args: { summary: 'Completed cleanly after correction' },
            });
            return;
          }
          await sendWireText(ctx, api, entry.chunks);
        });
        servers.push(server);

        const rt = await createSessionRuntime({ dataDir: env.dataDir });
        runtimes.push(rt);

        const workTool: HostToolDefinition = {
          name: 'work_step',
          label: 'Work Step',
          description: 'Work step',
          parameters: Type.Object({ seq: Type.Number() }),
          async execute() {
            workCount += 1;
            return { content: [{ type: 'text', text: 'ok' }], details: {} };
          },
        };

        const completedDefer = createDeferred<RuntimeEvent>();
        rt.subscribe({ sessionId: 'sess-var-1' }, (ev) => {
          if (
            ev.type === 'run_settled' &&
            ev.kind === 'prompt' &&
            ev.autoContinuation?.reason === 'goal_completed'
          ) {
            completedDefer.resolve(ev);
          }
        });

        const s1 = await rt.createSession({
          sessionId: 'sess-var-1',
          project,
          magpie: { baseUrl: server.baseUrl, api, modelId: 'mock-model', apiKey: 'mock-key' },
          tools: [workTool],
          policy: { allowedTools: ['work_step'] },
          goalDeclarationTools: true,
          goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 10 },
        });
        await rt.createGoal({
          projectId: project.projectId,
          sessionId: s1.sessionId,
          text: 'Variant goal',
        });

        await s1.send('go');
        const doneEv = await withTimeout(completedDefer.promise, 5_000, 'completedDefer');
        expect(
          doneEv.type === 'run_settled' && doneEv.kind === 'prompt' && doneEv.autoContinuation
        ).toMatchObject({
          origin: 'internal_continuation',
          status: 'stopped',
          reason: 'goal_completed',
          consecutiveRuns: 7,
        });
        expect(workCount).toBe(1);
        expect(httpCalls).toBe(10); // 6 text + 2 (tool) + 2 (complete)
        expect(
          (await rt.getGoal({ projectId: project.projectId, sessionId: s1.sessionId }))?.status
        ).toBe('completed');
        await s1.unload();

        // Boundary maxConsecutiveRuns=2: stops at max_consecutive_runs without sending 3rd run
        mode = 'cap2';
        const httpBeforeCap2 = httpCalls;
        const cap2Defer = createDeferred<RuntimeEvent>();
        rt.subscribe({ sessionId: 'sess-cap2' }, (ev) => {
          if (
            ev.type === 'run_settled' &&
            ev.kind === 'prompt' &&
            ev.autoContinuation?.reason === 'max_consecutive_runs'
          ) {
            cap2Defer.resolve(ev);
          }
        });
        const s2 = await rt.createSession({
          sessionId: 'sess-cap2',
          project,
          magpie: { baseUrl: server.baseUrl, api, modelId: 'mock-model', apiKey: 'mock-key' },
          goalDeclarationTools: true,
          goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 2 },
        });
        await rt.createGoal({
          projectId: project.projectId,
          sessionId: s2.sessionId,
          text: 'Cap2 goal',
        });
        await s2.send('start cap2');
        const cap2Ev = await withTimeout(cap2Defer.promise, 5_000, 'cap2Defer');
        expect(
          cap2Ev.type === 'run_settled' && cap2Ev.kind === 'prompt' && cap2Ev.autoContinuation
        ).toMatchObject({
          origin: 'internal_continuation',
          status: 'stopped',
          reason: 'max_consecutive_runs',
          consecutiveRuns: 2,
        });
        expect(httpCalls - httpBeforeCap2).toBe(3); // 1 user + 2 auto
        expect(
          (await rt.getGoal({ projectId: project.projectId, sessionId: s2.sessionId }))?.status
        ).toBe('active');
        await s2.unload();
      } finally {
        env.restoreEnv();
      }
    });

    it(`(${api}) prioritizes user preemption, handles concurrent goal revision changes and goals.json WRITE_FAILED safely without resurrecting old chains`, async () => {
      const env = createIsolatedEnv('mini-butty-333c-concurrency-');
      try {
        const project = { projectId: 'proj-333c-conc', workspace: '/virtual/proj-333c-conc' };
        let autoInHostGate: ReturnType<typeof createDeferred<void>> | undefined;
        let autoInHostRelease: ReturnType<typeof createDeferred<void>> | undefined;
        const wireBodies: Array<{ lastUser: string; raw: string }> = [];

        const server = await startMockMagpieServer(async (ctx) => {
          const lastUser = getLastWireUserText(ctx, api);
          wireBodies.push({ lastUser, raw: JSON.stringify(ctx.request.body) });
          if (lastUser === INTERNAL_CONTINUATION_SIGNAL && autoInHostGate && autoInHostRelease) {
            const gate = autoInHostGate;
            autoInHostGate = undefined;
            gate.resolve();
            await autoInHostRelease.promise;
          }
          await sendWireText(ctx, api, ['']);
        });
        servers.push(server);

        const rt = await createSessionRuntime({ dataDir: env.dataDir });
        runtimes.push(rt);

        const session = await rt.createSession({
          sessionId: 'sess-conc',
          project,
          magpie: { baseUrl: server.baseUrl, api, modelId: 'mock-model', apiKey: 'mock-key' },
          goalDeclarationTools: true,
          goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 10 },
        });

        const goal = await rt.createGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
          text: 'Concurrency test goal',
        });

        // 1. User takeover while Auto 3 (no-progress #3 candidate) is in_host:
        // Auto 3 must stop with user_input_pending (NOT pause goal), and User's queued message runs WITHOUT correction!
        const auto2Settled = createDeferred<void>();
        const auto3Preempted = createDeferred<RuntimeEvent>();
        const userNewPaused = createDeferred<RuntimeEvent>();
        let sawAuto3Preempt = false;
        let auto2Count = 0;

        const unsub1 = rt.subscribe({ sessionId: session.sessionId }, (ev) => {
          if (ev.type === 'run_settled' && ev.kind === 'prompt') {
            if (ev.autoContinuation?.noProgressCorrectionScheduled === true) {
              auto2Count += 1;
              if (auto2Count === 1) {
                auto2Settled.resolve();
              }
            }
            if (ev.autoContinuation?.reason === 'user_input_pending') {
              sawAuto3Preempt = true;
              auto3Preempted.resolve(ev);
            }
            if (sawAuto3Preempt && ev.autoContinuation?.reason === 'no_progress') {
              userNewPaused.resolve(ev);
            }
          }
        });

        await session.send('chain-1-start', { deliveryId: 'd-c1' });
        await withTimeout(auto2Settled.promise, 5_000, 'auto2Settled');
        autoInHostGate = createDeferred<void>();
        autoInHostRelease = createDeferred<void>();
        await withTimeout(autoInHostGate.promise, 5_000, 'auto3InHost');

        // Queue user input while Auto 3 is inside Host
        const pUserTakeover = session.send('user-takeover', { deliveryId: 'd-takeover' });
        autoInHostRelease.resolve();
        autoInHostRelease = undefined;

        const preemptEv = await withTimeout(auto3Preempted.promise, 5_000, 'auto3Preempted');
        expect(
          preemptEv.type === 'run_settled' &&
            preemptEv.kind === 'prompt' &&
            preemptEv.autoContinuation
        ).toMatchObject({
          reason: 'user_input_pending',
          consecutiveRuns: 3,
        });
        // Goal stayed active for user takeover, and user takeover request did NOT receive old correction!
        const userRes = await pUserTakeover;
        expect(userRes.executed).toBe(true);
        const userWire = wireBodies.find((b) => b.lastUser === 'user-takeover');
        expect(userWire?.raw).not.toContain(NO_PROGRESS_CORRECTION_LABEL);

        // Fresh chain started by user takeover runs 3 empty auto runs before pausing!
        const pausedAfterTakeover = await withTimeout(
          userNewPaused.promise,
          5_000,
          'userNewPaused'
        );
        expect(
          pausedAfterTakeover.type === 'run_settled' &&
            pausedAfterTakeover.kind === 'prompt' &&
            pausedAfterTakeover.autoContinuation
        ).toMatchObject({
          reason: 'no_progress',
          consecutiveRuns: 3,
          goalPaused: true,
        });
        unsub1();

        // Deduplicated delivery & withdrawn/conflict deliveries never trigger or pollute chains
        const dupRes = await session.send('user-takeover', { deliveryId: 'd-takeover' });
        expect(dupRes.runId).toBe(userRes.runId);
        await expect(
          session.send('different-body', { deliveryId: 'd-takeover' })
        ).rejects.toMatchObject({ code: 'DELIVERY_CONFLICT' });

        // 2. Concurrent goal revision change while pauseGoalIfMatch is queued on SerializedGoalStore:
        // Goal updated to new revision -> pauseGoalIfMatch sees conflict -> new revision stays active!
        const pausedGoal1 = await rt.getGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
        });
        expect(pausedGoal1?.status).toBe('paused');
        if (!pausedGoal1) {
          throw new Error('Expected pausedGoal1 to exist');
        }
        const resumedGoal = await rt.resumeGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
          goalId: goal.goalId,
          expectedRevision: pausedGoal1.revision,
        });

        const pauseMutationEntered = createDeferred<void>();
        const releasePauseMutation = createDeferred<void>();
        const origTryMutate = SerializedGoalStore.prototype.tryMutate;
        let interceptNextPauseMutate = false;
        const tryMutateSpy = vi
          .spyOn(SerializedGoalStore.prototype, 'tryMutate')
          .mockImplementation(async function (this: SerializedGoalStore, mutator, hooks) {
            if (interceptNextPauseMutate) {
              interceptNextPauseMutate = false;
              pauseMutationEntered.resolve();
              await releasePauseMutation.promise;
            }
            return origTryMutate.call(this, mutator, hooks);
          });

        const goalChangedStop = createDeferred<RuntimeEvent>();
        const unsub2 = rt.subscribe({ sessionId: session.sessionId }, (ev) => {
          if (ev.type === 'run_settled' && ev.kind === 'prompt') {
            if (ev.autoContinuation?.noProgressCorrectionScheduled === true) {
              interceptNextPauseMutate = true;
            }
            if (ev.autoContinuation?.reason === 'goal_changed') {
              goalChangedStop.resolve(ev);
            }
          }
        });

        try {
          await session.send('chain-2-race');
          await withTimeout(pauseMutationEntered.promise, 5_000, 'pauseMutationEntered');
          const updatedGoal = await rt.updateGoal({
            projectId: project.projectId,
            sessionId: session.sessionId,
            goalId: resumedGoal.goalId,
            expectedRevision: resumedGoal.revision,
            text: 'Updated concurrently during pause',
          });
          releasePauseMutation.resolve();

          const raceEv = await withTimeout(goalChangedStop.promise, 5_000, 'goalChangedStop');
          expect(
            raceEv.type === 'run_settled' && raceEv.kind === 'prompt' && raceEv.autoContinuation
          ).toMatchObject({
            reason: 'goal_changed',
            consecutiveRuns: 3,
          });
          // Updated revision stayed active (NOT mis-paused)!
          const latestAfterRace = await rt.getGoal({
            projectId: project.projectId,
            sessionId: session.sessionId,
          });
          expect(latestAfterRace?.status).toBe('active');
          expect(latestAfterRace?.revision).toBe(updatedGoal.revision);
        } finally {
          releasePauseMutation.resolve();
          tryMutateSpy.mockRestore();
          unsub2();
        }

        // 3. goals.json WRITE_FAILED during no_progress pause:
        // Stops auto-continuation, keeps session idle (not interrupted), keeps goal active, no GoalResult, goalPaused: false + WRITE_FAILED
        const goalsPath = join(env.dataDir, 'goals.json');
        const goalsBackup = join(env.root, 'goals.json.bak');
        let swapAtCorrection = false;
        const writeFailedStop = createDeferred<RuntimeEvent>();
        const unsub3 = rt.subscribe({ sessionId: session.sessionId }, (ev) => {
          if (ev.type === 'run_settled' && ev.kind === 'prompt') {
            if (ev.autoContinuation?.noProgressCorrectionScheduled === true && !swapAtCorrection) {
              swapAtCorrection = true;
              renameSync(goalsPath, goalsBackup);
              mkdirSync(goalsPath);
            }
            if (ev.autoContinuation?.reason === 'no_progress') {
              writeFailedStop.resolve(ev);
            }
          }
        });

        await session.send('chain-3-write-fail');
        const wfEv = await withTimeout(writeFailedStop.promise, 5_000, 'writeFailedStop');
        unsub3();

        const latestBeforeWfCheck = await rt.getGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
        });
        expect(wfEv.type === 'run_settled' && wfEv.kind === 'prompt').toBe(true);
        if (wfEv.type === 'run_settled' && wfEv.kind === 'prompt') {
          expect(wfEv.sessionStatus).toBe('idle');
          expect(wfEv.interrupted).toBe(false);
          expect(wfEv.autoContinuation).toEqual({
            origin: 'internal_continuation',
            status: 'stopped',
            reason: 'no_progress',
            goalId: goal.goalId,
            goalRevision: latestBeforeWfCheck?.revision,
            consecutiveRuns: 3,
            goalPaused: false,
            errorCode: 'WRITE_FAILED',
          });
        }
        expect(session.status).toBe('idle');
        expect(
          (await rt.getGoal({ projectId: project.projectId, sessionId: session.sessionId }))?.status
        ).toBe('active');
        expect(
          await rt.getGoalResult({
            projectId: project.projectId,
            sessionId: session.sessionId,
            goalId: goal.goalId,
          })
        ).toBeUndefined();

        // Restore directory -> file, unload + openSession does NOT resurrect old chain (0 extra requests)
        rmSync(goalsPath, { recursive: true, force: true });
        renameSync(goalsBackup, goalsPath);
        const httpBeforeReopen = wireBodies.length;
        await session.unload();
        const reopened = await rt.openSession({
          sessionId: session.sessionId,
          project,
          magpie: { baseUrl: server.baseUrl, api, modelId: 'mock-model', apiKey: 'mock-key' },
          goalDeclarationTools: true,
          goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 10 },
        });
        expect(wireBodies.length).toBe(httpBeforeReopen);
        await reopened.unload();
      } finally {
        env.restoreEnv();
      }
    });
  }
});
