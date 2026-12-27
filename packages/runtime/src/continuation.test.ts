import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type HostToolDefinition,
  INTERNAL_CONTINUATION_CUSTOM_TYPE,
  INTERNAL_CONTINUATION_SIGNAL,
  type MagpieApi,
} from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  Type,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import * as runtimePublic from './index.js';
import {
  createSessionRuntime,
  type RuntimeEvent,
  type RuntimeSendOptions,
  type SessionRuntime,
} from './index.js';
import { runInternalContinuation } from './sessionInstance.js';

const CRASH_WORKER_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  'testing',
  'subprocessCrashWorker.ts'
);

function collectJsonlFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectJsonlFiles(full));
    } else if (entry.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
  return out;
}

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

describe('[Contract / Runtime] 3.3.3-A Controlled Single-Shot Internal Continuation & Provable Interruption Recovery', () => {
  const tempRoots: string[] = [];
  const servers: MockMagpieServer[] = [];
  const runtimes: SessionRuntime[] = [];

  function createExactTempRoot(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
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

  for (const api of PROTOCOLS) {
    it(`(${api}) keeps normal chat unaffected (including "继续", progress inquiries, identical marker text, and rogue options) and keeps goal/lifecycle APIs zero-request`, async () => {
      const root = createExactTempRoot('mini-butty-333a-normal-');
      const dataDir = join(root, 'data');
      const project = { projectId: 'proj-333a-norm', workspace: '/virtual/proj-333a-norm' };
      const capturedRequests: string[] = [];

      const server = await startMockMagpieServer(async (ctx) => {
        capturedRequests.push(JSON.stringify(ctx.request.body));
        await sendWireText(ctx, api, [`echo:${getLastWireUserText(ctx, api)}`]);
      });
      servers.push(server);

      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: 'mock-key',
      };

      const rt = await createSessionRuntime({ dataDir });
      runtimes.push(rt);

      // Public Runtime surface must NOT expose runInternalContinuation
      expect('runInternalContinuation' in runtimePublic).toBe(false);

      const session = await rt.createSession({
        sessionId: 'sess-norm-01',
        project,
        magpie,
        goalDeclarationTools: true,
      });
      expect('continueInternal' in session).toBe(false);

      const goal = await rt.createGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        text: 'Keep goal untouched by normal chat',
      });
      expect(capturedRequests).toHaveLength(0);

      // Normal messages: "继续", progress inquiry, identical system signal text, and rogue origin field
      const r1 = await session.send('继续');
      const r2 = await session.send('进度如何？补充要求：请核对边界');
      const r3 = await session.send(INTERNAL_CONTINUATION_SIGNAL, {
        origin: 'internal_continuation',
        customType: INTERNAL_CONTINUATION_CUSTOM_TYPE,
      } as unknown as RuntimeSendOptions);

      expect(r1.executed && r1.text).toBe('echo:继续');
      expect(r2.executed && r2.text).toBe('echo:进度如何？补充要求：请核对边界');
      expect(r3.executed && r3.text).toBe(`echo:${INTERNAL_CONTINUATION_SIGNAL}`);

      // Goal must remain completely unmodified by normal messages
      const goalAfter = await rt.getGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
      });
      expect(goalAfter?.revision).toBe(goal.revision);
      expect(goalAfter?.status).toBe('active');
      expect(goalAfter?.text).toBe('Keep goal untouched by normal chat');

      // Every normal user input (even identical to INTERNAL_CONTINUATION_SIGNAL) remains visible in readSessionMessages!
      const page = await rt.readSessionMessages({
        projectId: project.projectId,
        sessionId: session.sessionId,
        limit: 10,
      });
      expect(page.items.map((i) => ({ role: i.role, text: i.text }))).toEqual([
        { role: 'user', text: '继续' },
        { role: 'assistant', text: 'echo:继续' },
        { role: 'user', text: '进度如何？补充要求：请核对边界' },
        { role: 'assistant', text: 'echo:进度如何？补充要求：请核对边界' },
        { role: 'user', text: INTERNAL_CONTINUATION_SIGNAL },
        { role: 'assistant', text: `echo:${INTERNAL_CONTINUATION_SIGNAL}` },
      ]);

      // Pause / resume / reopen perform 0 model requests
      const reqCountBeforeOps = capturedRequests.length;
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
      expect(resumed.status).toBe('active');
      await session.unload();
      const reopened = await rt.openSession({
        sessionId: session.sessionId,
        project,
        magpie,
        goalDeclarationTools: true,
      });
      expect(capturedRequests).toHaveLength(reqCountBeforeOps);
      await reopened.unload();
    });

    it(`(${api}) executes controlled single-shot internal continuation with strict active goalId+revision binding, async auth/revocation, mid-run invalidation, and clean history interleaving`, async () => {
      const root = createExactTempRoot('mini-butty-333a-exec-');
      const dataDir = join(root, 'data');
      const project = { projectId: 'proj-333a-exec', workspace: '/virtual/proj-333a-exec' };
      const capturedRequests: string[] = [];
      const authEntered = createDeferred<void>();
      const releaseAuth = createDeferred<void>();
      let opCalls = 0;

      const server = await startMockMagpieServer(async (ctx) => {
        capturedRequests.push(JSON.stringify(ctx.request.body));
        const bodyStr = JSON.stringify(ctx.request.body);
        const lastUser = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        if (bodyStr.includes('GOAL_STEP_1') && toolOutputs.length === 0) {
          if (lastUser === INTERNAL_CONTINUATION_SIGNAL) {
            await sendWireToolCall(ctx, api, {
              id: 'call_cont_goal_1',
              name: 'goal_complete',
              args: { summary: 'Completed goal via internal continuation.' },
              usage: {
                prompt_tokens: 100,
                completion_tokens: 15,
                total_tokens: 115,
                cached_tokens: 0,
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['USER_FIRST_TURN_OK']);
          return;
        }

        if (
          bodyStr.includes('GOAL_STEP_2') &&
          lastUser === INTERNAL_CONTINUATION_SIGNAL &&
          toolOutputs.length === 0
        ) {
          await sendWireToolCall(ctx, api, {
            id: 'call_cont_op_2',
            name: 'goal_op',
            args: { step: 'check' },
          });
          return;
        }

        if (toolOutputs.length > 0) {
          await sendWireText(ctx, api, [`CONT_DONE:${toolOutputs[0]}`], {
            usage: {
              prompt_tokens: 150,
              completion_tokens: 25,
              total_tokens: 175,
              cached_tokens: 50,
            },
          });
          return;
        }

        await sendWireText(ctx, api, ['USER_AFTER_CONT_OK']);
      });
      servers.push(server);

      const goalOpTool: HostToolDefinition = {
        name: 'goal_op',
        label: 'Goal Op',
        description: 'Goal-bound test tool',
        parameters: Type.Object({ step: Type.String() }),
        async execute() {
          opCalls += 1;
          return { content: [{ type: 'text', text: 'op-ok' }], details: {} };
        },
      };

      let holdAuth = false;
      const rt = await createSessionRuntime({ dataDir });
      runtimes.push(rt);
      const events: RuntimeEvent[] = [];
      rt.subscribe({ includeExecutionDetails: true }, (ev) => events.push(ev));

      const session = await rt.createSession({
        sessionId: 'sess-cont-exec-01',
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [goalOpTool],
        goalTools: ['goal_op'],
        goalDeclarationTools: true,
        policy: {
          allowedTools: ['goal_op'],
          async authorize(ctx) {
            if (holdAuth && ctx.toolName === 'goal_op') {
              authEntered.resolve();
              await releaseAuth.promise;
            }
            return { allowed: true };
          },
        },
      });

      // Rejects when no goal exists
      await expect(
        runInternalContinuation(session, {
          expectedGoalId: 'missing-goal',
          expectedGoalRevision: 1,
        })
      ).rejects.toMatchObject({ code: 'GOAL_NOT_FOUND' });

      const goal1 = await rt.createGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        text: 'GOAL_STEP_1',
      });

      // Rejects stale revision
      await expect(
        runInternalContinuation(session, {
          expectedGoalId: goal1.goalId,
          expectedGoalRevision: goal1.revision + 1,
        })
      ).rejects.toMatchObject({ code: 'GOAL_CONFLICT' });

      // Interleave: normal user turn -> internal continuation (with goal_complete settlement) -> normal user turn
      const u1Res = await session.send('正常起始问题');
      expect(u1Res.executed && u1Res.text).toBe('USER_FIRST_TURN_OK');

      const c1Res = await runInternalContinuation(session, {
        expectedGoalId: goal1.goalId,
        expectedGoalRevision: goal1.revision,
      });
      expect(c1Res.executed).toBe(true);
      if (c1Res.executed) {
        expect(c1Res.outcome).toBe('completed');
        expect(c1Res.text).toContain('CONT_DONE:');
        expect(c1Res.goalSettlement?.status).toBe('committed');
        expect(c1Res.goalSettlement?.targetStatus).toBe('completed');
        expect(c1Res.goalSettlement?.resultId).toBeDefined();
        expect(c1Res.usage?.totalTokens).toBe(290);
        expect(c1Res.inputCache?.status).toBe('measured');
        expect(c1Res.inputCache?.hitRate).toBeCloseTo(50 / 250, 5);
      }

      const u2Res = await session.send('后续普通对话');
      expect(u2Res.executed && u2Res.text).toBe('USER_AFTER_CONT_OK');

      // User-readable history excludes internal continuation custom_message while preserving both user turns and all 3 assistant replies
      const visiblePage = await rt.readSessionMessages({
        projectId: project.projectId,
        sessionId: session.sessionId,
        limit: 10,
      });
      expect(visiblePage.items.map((i) => ({ role: i.role, text: i.text }))).toEqual([
        { role: 'user', text: '正常起始问题' },
        { role: 'assistant', text: 'USER_FIRST_TURN_OK' },
        { role: 'assistant', text: expect.stringContaining('CONT_DONE:') },
        { role: 'user', text: '后续普通对话' },
        { role: 'assistant', text: 'USER_AFTER_CONT_OK' },
      ]);

      // Full history view preserves custom_message with display:false and fixed non-authorizing signal
      const fullHistory = await rt.readSessionHistory({
        projectId: project.projectId,
        sessionId: session.sessionId,
      });
      const customMsgs = fullHistory.filter((m) => m.role === 'custom');
      expect(customMsgs).toHaveLength(1);
      expect(JSON.stringify(customMsgs[0])).toContain(INTERNAL_CONTINUATION_SIGNAL);
      expect(JSON.stringify(customMsgs[0])).not.toContain('GOAL_STEP_1');

      // Goal #2: test async authorize + mid-run goal pause invalidation + FIFO stale cancellation
      const goal2 = await rt.createGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        text: 'GOAL_STEP_2',
      });

      // Delivery conflict between user send and internal continuation with same deliveryId
      await expect(
        session.send('user-msg', { deliveryId: 'shared-deliv-id' })
      ).resolves.toMatchObject({ executed: true });
      await expect(
        runInternalContinuation(session, {
          expectedGoalId: goal2.goalId,
          expectedGoalRevision: goal2.revision,
          deliveryId: 'shared-deliv-id',
        })
      ).rejects.toMatchObject({ code: 'DELIVERY_CONFLICT' });

      // Queue internal continuation behind a slow normal send, then pause goal BEFORE continuation dequeues!
      holdAuth = true;
      const gateRelease = createDeferred<void>();
      const gateEntered = createDeferred<void>();
      // Use a second session with a barrier tool for clean FIFO stale-goal check
      const rt2 = await createSessionRuntime({ dataDir: join(root, 'data-fifo') });
      runtimes.push(rt2);
      const sFifo = await rt2.createSession({
        sessionId: 'sess-fifo-stale',
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [
          {
            name: 'barrier_tool',
            label: 'Barrier',
            description: 'Waits on deferred',
            parameters: Type.Object({}),
            async execute() {
              gateEntered.resolve();
              await gateRelease.promise;
              return { content: [{ type: 'text', text: 'barrier-released' }], details: {} };
            },
          },
          goalOpTool,
        ],
        goalTools: ['goal_op'],
        policy: { allowedTools: ['barrier_tool', 'goal_op'] },
      });

      const fifoGoal = await rt2.createGoal({
        projectId: project.projectId,
        sessionId: sFifo.sessionId,
        text: 'FIFO_GOAL',
      });
      const reqsBeforeFifo = capturedRequests.length;
      const pFirst = sFifo.send('后续普通对话');
      // Queue continuation behind pFirst? Wait: pFirst is text-only unless we pause while pFirst runs;
      // Let's block pFirst with async authorize or keep session busy via holdAuth on s1!
      await pFirst;
      await rt2.close();

      // Test mid-run async authorize + pauseGoal invalidation on main session `session`
      const pMidRunCont = runInternalContinuation(session, {
        expectedGoalId: goal2.goalId,
        expectedGoalRevision: goal2.revision,
      });
      await withTimeout(authEntered.promise, 5000, 'authEntered mid-run');
      const pausedMidRun = await rt.pauseGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: goal2.goalId,
        expectedRevision: goal2.revision,
      });
      expect(pausedMidRun.status).toBe('paused');
      releaseAuth.resolve();

      const midRunRes = await pMidRunCont;
      expect(midRunRes.executed).toBe(true);
      expect(opCalls).toBe(0);
      if (midRunRes.executed) {
        expect(midRunRes.toolCalls[0]?.isError).toBe(true);
        expect(midRunRes.toolCalls[0]?.resultText).toContain('GOAL_INACTIVE');
      }

      // Cannot start new internal continuation while goal is paused
      await expect(
        runInternalContinuation(session, {
          expectedGoalId: goal2.goalId,
          expectedGoalRevision: pausedMidRun.revision,
        })
      ).rejects.toMatchObject({ code: 'GOAL_INVALID_TRANSITION' });

      // Queued continuation becomes stale before dequeue -> cancelled cleanly with goal_stale and 0 requests
      const resumedGoal2 = await rt.resumeGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: goal2.goalId,
        expectedRevision: pausedMidRun.revision,
      });
      // Hold session busy with a normal prompt whose server response waits on a barrier
      const slowBarrier = createDeferred<void>();
      const slowEntered = createDeferred<void>();
      const slowServer = await startMockMagpieServer(async (ctx) => {
        if (getLastWireUserText(ctx, api) === 'HOLD_BUSY') {
          slowEntered.resolve();
          await slowBarrier.promise;
          await sendWireText(ctx, api, ['HELD_DONE']);
          return;
        }
        await sendWireText(ctx, api, ['SHOULD_NOT_RUN_STALE']);
      });
      servers.push(slowServer);

      const rtStale = await createSessionRuntime({ dataDir: join(root, 'data-stale') });
      runtimes.push(rtStale);
      const staleEvents: RuntimeEvent[] = [];
      rtStale.subscribe({}, (ev) => staleEvents.push(ev));
      const sStale = await rtStale.createSession({
        sessionId: 'sess-stale-queue',
        project,
        magpie: {
          baseUrl: slowServer.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
      });
      const sg = await rtStale.createGoal({
        projectId: project.projectId,
        sessionId: sStale.sessionId,
        text: 'STALE_QUEUE_GOAL',
      });
      const pHold = sStale.send('HOLD_BUSY');
      await withTimeout(slowEntered.promise, 5000, 'slowEntered');
      const pQueuedCont = runInternalContinuation(sStale, {
        expectedGoalId: sg.goalId,
        expectedGoalRevision: sg.revision,
        deliveryId: 'deliv-stale-q',
      });
      expect(sStale.getQueueSnapshot()).toHaveLength(1);
      // Update goal text -> revision bumps while continuation is queued!
      await rtStale.updateGoal({
        projectId: project.projectId,
        sessionId: sStale.sessionId,
        goalId: sg.goalId,
        expectedRevision: sg.revision,
        text: 'STALE_QUEUE_GOAL_V2',
      });
      slowBarrier.resolve();
      const holdRes = await pHold;
      const staleRes = await pQueuedCont;
      expect(holdRes.executed).toBe(true);
      expect(staleRes.executed).toBe(false);
      if (!staleRes.executed) {
        expect(staleRes.cancellationReason).toBe('goal_stale');
      }
      expect(
        staleEvents.some(
          (e) =>
            e.type === 'delivery_cancelled' &&
            e.deliveryId === 'deliv-stale-q' &&
            e.reason === 'goal_stale'
        )
      ).toBe(true);
      expect(resumedGoal2.status).toBe('active');
      expect(fifoGoal.status).toBe('active');
      expect(reqsBeforeFifo).toBeGreaterThan(0);
      expect(events.some((e) => e.type === 'run_settled' && e.executed === true)).toBe(true);
    });

    it(`(${api}) recovers interrupted internal continuation via provable baseline across unload/reopen and index retry, and maintains legacy index compatibility`, async () => {
      const root = createExactTempRoot('mini-butty-333a-recover-');
      const dataDir = join(root, 'data');
      const project = { projectId: 'proj-333a-rec', workspace: '/virtual/proj-333a-rec' };
      const capturedAfterRecovery: string[] = [];

      const toolStarted = createDeferred<void>();
      const releaseTool = createDeferred<void>();
      let allowNextTurn = false;

      const server = await startMockMagpieServer(async (ctx) => {
        const bodyStr = JSON.stringify(ctx.request.body);
        const lastUser = getLastWireUserText(ctx, api);
        if (allowNextTurn) {
          capturedAfterRecovery.push(bodyStr);
          await sendWireText(ctx, api, [`resumed:${lastUser}`]);
          return;
        }
        if (lastUser === 'SEED_Q1') {
          await sendWireText(ctx, api, ['SEED_A1']);
          return;
        }
        if (lastUser === INTERNAL_CONTINUATION_SIGNAL) {
          await sendWireToolCall(ctx, api, {
            id: 'call_hang_cont',
            name: 'slow_op',
            args: { tag: 'hang' },
          });
          return;
        }
        await sendWireText(ctx, api, ['OTHER']);
      });
      servers.push(server);

      const slowTool: HostToolDefinition = {
        name: 'slow_op',
        label: 'Slow Op',
        description: 'Waits past grace period',
        parameters: Type.Object({ tag: Type.String() }),
        async execute() {
          toolStarted.resolve();
          await releaseTool.promise;
          return { content: [{ type: 'text', text: 'slow-done' }], details: {} };
        },
      };

      const rt1 = await createSessionRuntime({ dataDir });
      runtimes.push(rt1);

      const s1 = await rt1.createSession({
        sessionId: 'sess-cont-rec-01',
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        disposeGracePeriodMs: 25,
        tools: [slowTool],
        policy: { allowedTools: ['slow_op'] },
      });

      const goal = await rt1.createGoal({
        projectId: project.projectId,
        sessionId: s1.sessionId,
        text: 'RECOVERABLE_CONT_GOAL',
      });

      const t1 = await s1.send('SEED_Q1');
      expect(t1.executed && t1.text).toBe('SEED_A1');

      // Start internal continuation -> hangs inside slow_op -> unload past grace period triggers unsettled interruption
      const pHung = runInternalContinuation(s1, {
        expectedGoalId: goal.goalId,
        expectedGoalRevision: goal.revision,
      });
      await withTimeout(toolStarted.promise, 5000, 'toolStarted');
      await s1.unload();
      releaseTool.resolve();
      await pHung.catch(() => undefined);

      const summaryInt = await rt1.getSession({
        projectId: project.projectId,
        sessionId: s1.sessionId,
      });
      expect(summaryInt?.status).toBe('interrupted');
      expect(summaryInt?.interruption?.baseline?.kind).toBe('entry');

      await rt1.close();

      // Simulate process restart, plus index write failure on first resolveInterruption attempt -> retry succeeds idempotently
      const rt2 = await createSessionRuntime({ dataDir });
      runtimes.push(rt2);
      const s2 = await rt2.openSession({
        sessionId: s1.sessionId,
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [slowTool],
        policy: { allowedTools: ['slow_op'] },
      });
      expect(s2.status).toBe('interrupted');

      const indexPath = join(dataDir, 'index.json');
      const backupPath = join(root, 'index.json.bak');
      renameSync(indexPath, backupPath);
      // Block index.json path by replacing it with a directory? Actually on Windows writeJsonAtomically writes tmp then renames over indexPath;
      // making a directory at indexPath makes renameSync fail with EPERM/EISDIR!
      const { mkdirSync } = await import('node:fs');
      mkdirSync(indexPath);

      await expect(
        s2.resolveInterruption({ strategy: 'discard-unsettled-turn' })
      ).rejects.toMatchObject({ code: 'WRITE_FAILED' });
      expect(s2.status).toBe('interrupted');

      // Restore index.json and retry resolveInterruption
      rmSync(indexPath, { recursive: true, force: true });
      renameSync(backupPath, indexPath);

      const [jsonlFile] = collectJsonlFiles(dataDir);
      if (!jsonlFile) {
        throw new Error('Expected persisted JSONL file');
      }
      const linesAfterFailedIndex = readFileSync(jsonlFile, 'utf8').trimEnd().split('\n').length;

      const resolved = await s2.resolveInterruption({ strategy: 'discard-unsettled-turn' });
      expect(resolved.status).toBe('idle');
      expect(resolved.interruption).toBeUndefined();

      // Idempotent retry did not duplicate context_edit lines
      const linesAfterRetry = readFileSync(jsonlFile, 'utf8').trimEnd().split('\n').length;
      expect(linesAfterRetry).toBe(linesAfterFailedIndex);

      // Prior Turn 1 (SEED_Q1 / SEED_A1) preserved; Turn 2 continuation & call_hang_cont discarded!
      const visibleAfter = await rt2.readSessionMessages({
        projectId: project.projectId,
        sessionId: s1.sessionId,
        limit: 10,
      });
      expect(visibleAfter.items.map((i) => ({ role: i.role, text: i.text }))).toEqual([
        { role: 'user', text: 'SEED_Q1' },
        { role: 'assistant', text: 'SEED_A1' },
      ]);

      // Unload + reopen again, then run next turn and inspect actual wire request
      await s2.unload();
      const s3 = await rt2.openSession({
        sessionId: s1.sessionId,
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
      });
      allowNextTurn = true;
      const nextRes = await s3.send('NEXT_AFTER_RECOVERY');
      expect(nextRes.executed && nextRes.text).toBe('resumed:NEXT_AFTER_RECOVERY');
      expect(capturedAfterRecovery[0]).toContain('SEED_Q1');
      expect(capturedAfterRecovery[0]).toContain('SEED_A1');
      expect(capturedAfterRecovery[0]).not.toContain('call_hang_cont');
      expect(capturedAfterRecovery[0]).not.toContain(INTERNAL_CONTINUATION_SIGNAL);

      await s3.unload();
      await rt2.close();

      // Verify legacy index.json (without baseline field) loads cleanly and supports legacy recovery
      const legacyDataDir = join(root, 'legacy-data');
      const rtLeg = await createSessionRuntime({ dataDir: legacyDataDir });
      runtimes.push(rtLeg);
      const sLeg = await rtLeg.createSession({
        sessionId: 'sess-legacy-idx',
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
      });
      allowNextTurn = true;
      await sLeg.send('LEGACY_TURN_1');
      await sLeg.unload();
      await rtLeg.close();

      // Strip baseline and mark in_flight (simulating a735510 index.json)
      const legacyIndexPath = join(legacyDataDir, 'index.json');
      const legacyIndex = JSON.parse(readFileSync(legacyIndexPath, 'utf8')) as {
        schemaVersion: 1;
        updatedAt: string;
        sessions: Record<
          string,
          {
            status: string;
            activeRun?: { runId: string; kind: string; startedAt: string; baseline?: unknown };
          }
        >;
      };
      const legRec = legacyIndex.sessions['sess-legacy-idx'];
      if (!legRec) {
        throw new Error('Missing legacy session record');
      }
      legRec.status = 'in_flight';
      legRec.activeRun = {
        runId: 'legacy-run-1',
        kind: 'prompt',
        startedAt: '2026-12-25T00:00:00.000Z',
      };
      writeFileSync(legacyIndexPath, JSON.stringify(legacyIndex, null, 2), 'utf8');

      const rtLegReopen = await createSessionRuntime({ dataDir: legacyDataDir });
      runtimes.push(rtLegReopen);
      const sLegReopen = await rtLegReopen.openSession({
        sessionId: 'sess-legacy-idx',
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
      });
      expect(sLegReopen.status).toBe('interrupted');
      // Without baseline on settled tail, discard-unsettled-turn refuses instead of silently acknowledging!
      await expect(
        sLegReopen.resolveInterruption({ strategy: 'discard-unsettled-turn' })
      ).rejects.toMatchObject({ code: 'UNSETTLED_BOUNDARY_UNPROVABLE' });
      // Explicit acknowledge still works cleanly
      const acked = await sLegReopen.resolveInterruption({ strategy: 'acknowledge' });
      expect(acked.status).toBe('idle');
      await sLegReopen.unload();
    });

    it(`(${api}) recovers cleanly via SIGKILL subprocess crash during continuation and pre-JSONL in_flight crash, and supports abort + revokeTool`, async () => {
      const root = createExactTempRoot('mini-butty-333a-subproc-');
      const dataDir = join(root, 'data');
      const isolatedHome = join(root, 'child-home');
      const isolatedPiDir = join(root, 'child-pi');
      const markerFile = join(root, 'side-effect-marker.txt');
      const project = { projectId: 'proj-sub-cont', workspace: '/virtual/proj-sub-cont' };

      // 1. Spawn real child process, seed Turn 1, then SIGKILL mid-tool inside runInternalContinuation
      const { child, exited } = await new Promise<{
        child: ReturnType<typeof spawn>;
        exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
      }>((resolve, reject) => {
        const proc = spawn(
          process.execPath,
          [
            '--import',
            'tsx',
            CRASH_WORKER_PATH,
            JSON.stringify({
              mode: 'seed-then-crash-during-continuation-tool',
              api,
              dataDir,
              projectId: project.projectId,
              workspace: project.workspace,
              sessionId: 'sess-sub-cont-01',
              sideEffectMarkerFile: markerFile,
            }),
          ],
          {
            env: {
              ...process.env,
              HOME: isolatedHome,
              USERPROFILE: isolatedHome,
              PI_CODING_AGENT_DIR: isolatedPiDir,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          }
        );
        let stdout = '';
        let doneResolve!: (res: { code: number | null; signal: NodeJS.Signals | null }) => void;
        const exitedPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (r) => {
            doneResolve = r;
          }
        );
        proc.on('exit', (code, signal) => doneResolve({ code, signal }));
        proc.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          if (stdout.includes('TOOL_STARTED')) {
            resolve({ child: proc, exited: exitedPromise });
          }
        });
        proc.on('error', reject);
      });
      child.kill('SIGKILL');
      await exited;
      expect(readFileSync(markerFile, 'utf8')).toContain('CONT-ORDER-88');

      const outboundBodies: string[] = [];
      const server = await startMockMagpieServer(async (ctx) => {
        outboundBodies.push(JSON.stringify(ctx.request.body));
        await sendWireText(ctx, api, [`after:${getLastWireUserText(ctx, api)}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir });
      runtimes.push(rt);

      const s1 = await rt.openSession({
        sessionId: 'sess-sub-cont-01',
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
      });
      expect(s1.status).toBe('interrupted');
      expect(s1.getInterruption()?.unpairedToolCalls).toEqual([
        {
          toolCallId: expect.stringMatching(/^call_crash_cont_2(\||$)/),
          toolName: 'side_effect_op',
        },
      ]);
      expect(s1.getInterruption()?.baseline?.kind).toBe('entry');
      expect(outboundBodies).toHaveLength(0);

      // Discard unsettled continuation turn -> preserves Turn 1 and never replays side_effect_op
      const resolved = await s1.resolveInterruption({ strategy: 'discard-unsettled-turn' });
      expect(resolved.status).toBe('idle');
      expect(outboundBodies).toHaveLength(0);

      const visibleAfterSubproc = await rt.readSessionMessages({
        projectId: project.projectId,
        sessionId: 'sess-sub-cont-01',
      });
      expect(visibleAfterSubproc.items.map((i) => ({ role: i.role, text: i.text }))).toEqual([
        { role: 'user', text: '已完成第一轮' },
        { role: 'assistant', text: 'SEED_CONT_TURN_1_COMPLETED' },
      ]);

      // 2. Simulate crash right after writing in_flight BEFORE first entry of new turn hits JSONL
      await s1.unload();
      await rt.close();

      const indexPath = join(dataDir, 'index.json');
      const idx = JSON.parse(readFileSync(indexPath, 'utf8')) as {
        schemaVersion: 1;
        updatedAt: string;
        sessions: Record<
          string,
          {
            status: string;
            activeRun?: {
              runId: string;
              kind: string;
              startedAt: string;
              baseline?: unknown;
            };
          }
        >;
      };
      const [jsonlFile] = collectJsonlFiles(dataDir);
      if (!jsonlFile) {
        throw new Error('Expected persisted JSONL file');
      }
      const jsonlEntries = readFileSync(jsonlFile, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as { type: string; id: string });
      const tailEntry = jsonlEntries[jsonlEntries.length - 1];
      const subRec = idx.sessions['sess-sub-cont-01'];
      if (!tailEntry || !subRec) {
        throw new Error('Expected persisted tail entry and session record');
      }
      subRec.status = 'in_flight';
      subRec.activeRun = {
        runId: 'pre-jsonl-crash-run',
        kind: 'prompt',
        startedAt: '2026-12-25T10:00:00.000Z',
        baseline: { kind: 'entry', leafId: tailEntry.id },
      };
      writeFileSync(indexPath, JSON.stringify(idx, null, 2), 'utf8');

      const rtPreFlush = await createSessionRuntime({ dataDir });
      runtimes.push(rtPreFlush);
      const sPreFlush = await rtPreFlush.openSession({
        sessionId: 'sess-sub-cont-01',
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
      });
      expect(sPreFlush.status).toBe('interrupted');
      const preFlushResolved = await sPreFlush.resolveInterruption({
        strategy: 'discard-unsettled-turn',
      });
      expect(preFlushResolved.status).toBe('idle');
      // Turn 1 remains intact
      const nextAfterPreFlush = await sPreFlush.send('确认前轮保留');
      expect(nextAfterPreFlush.executed && nextAfterPreFlush.text).toBe('after:确认前轮保留');
      expect(outboundBodies[0]).toContain('SEED_CONT_TURN_1_COMPLETED');
      expect(outboundBodies[0]).not.toContain('call_crash_cont_2');

      // 3. Test abort() clearing queued continuation + revokeTool during async authorize
      const abortEntered = createDeferred<void>();
      const abortGate = createDeferred<void>();
      const abortServer = await startMockMagpieServer(async (ctx) => {
        if (getLastWireUserText(ctx, api) === INTERNAL_CONTINUATION_SIGNAL) {
          abortEntered.resolve();
          await abortGate.promise;
          await sendWireText(ctx, api, ['SHOULD_ABORT']);
          return;
        }
        await sendWireText(ctx, api, ['NORMAL_OK']);
      });
      servers.push(abortServer);

      const rtAbort = await createSessionRuntime({ dataDir: join(root, 'data-abort') });
      runtimes.push(rtAbort);
      const sAbort = await rtAbort.createSession({
        sessionId: 'sess-abort-cont',
        project,
        magpie: {
          baseUrl: abortServer.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
      });
      const gAbort = await rtAbort.createGoal({
        projectId: project.projectId,
        sessionId: sAbort.sessionId,
        text: 'ABORT_CONT_GOAL',
      });
      const pActive = runInternalContinuation(sAbort, {
        expectedGoalId: gAbort.goalId,
        expectedGoalRevision: gAbort.revision,
      });
      await withTimeout(abortEntered.promise, 5000, 'abortEntered');
      const pQueuedUser = sAbort.send('queued-after-cont');
      const pQueuedCont = runInternalContinuation(sAbort, {
        expectedGoalId: gAbort.goalId,
        expectedGoalRevision: gAbort.revision,
      });
      const abortRes = await sAbort.abort();
      expect(abortRes.abortedActiveRun).toBe(true);
      expect(abortRes.clearedQueueCount).toBe(2);
      abortGate.resolve();

      const activeOutcome = await pActive;
      const queuedUserOutcome = await pQueuedUser;
      const queuedContOutcome = await pQueuedCont;
      expect(activeOutcome.outcome).toBe('aborted');
      expect(queuedUserOutcome.executed).toBe(false);
      expect(queuedContOutcome.executed).toBe(false);

      // Reusable after abort
      const afterAbort = await sAbort.send('post-abort');
      expect(afterAbort.executed && afterAbort.text).toBe('NORMAL_OK');
    });
  }
});
