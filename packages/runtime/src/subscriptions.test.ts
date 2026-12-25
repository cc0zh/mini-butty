import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineEvent, HostToolDefinition, MagpieApi } from '@mini-butty/engine';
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
  createCredentialBoundTool,
  createInMemoryCredentialStore,
  createSessionRuntime,
  type PersistedSessionSummary,
  type RuntimeEvent,
  type SessionRuntime,
} from './index.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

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
    fakeHome,
    isolatedPiDir,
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

function assertStrictlyIncreasingSeq(events: readonly RuntimeEvent[]): void {
  for (let i = 1; i < events.length; i += 1) {
    const prev = events[i - 1];
    const curr = events[i];
    if (prev && curr) {
      expect(curr.seq).toBeGreaterThan(prev.seq);
    }
  }
}

function assertNoSensitiveLeak(
  events: readonly RuntimeEvent[],
  forbiddenStrings: readonly string[]
): void {
  const serialized = JSON.stringify(events);
  for (const token of forbiddenStrings) {
    expect(serialized).not.toContain(token);
  }
}

describe('[Runtime Contract] Stage 3.2.2-C Runtime event subscriptions', () => {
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
    it(`covers pre-subscribe filtering, dual-project/session isolation, queue/withdraw/cancel, tools, auto vs manual compaction, and privacy (${api})`, async () => {
      const env = createIsolatedTestEnv(`mini-butty-322c-main-${api}-`);
      cleanups.push(() => env.cleanup());

      const secretCred = 'SYNTH_322C_SECRET_CRED_8844';
      const secretArg = 'ARG_SECRET_9911';
      const secretPrompt = 'PROMPT_SENSITIVE_MARKER_7733';
      const secretSummary = 'SUMMARY_SENSITIVE_MARKER_6622';
      const secretTransient = 'TRANSIENT_SENSITIVE_MARKER_5511';
      const apiKey = 'MAGPIE_API_KEY_SECRET_4400';

      const creds = createInMemoryCredentialStore({ 'svc-c': secretCred });
      const probeTool: ReturnType<typeof createCredentialBoundTool<{ target: string }>> =
        createCredentialBoundTool<{ target: string }>({
          name: 'secret_probe',
          label: 'Secret Probe',
          description: 'Tool with secret arg and injected credential',
          parameters: Type.Object({ target: Type.String() }),
          defaultBindingRef: 'svc-c',
          credentials: creds,
          async execute({ params, injectedCredential }) {
            return {
              content: [{ type: 'text', text: `probe:${params.target}:${injectedCredential}` }],
              details: { raw: injectedCredential },
            };
          },
        });

      const gate = createDeferred<void>();
      const holdArrived = createDeferred<void>();
      let callCount = 0;

      const server = await startMockMagpieServer(async (ctx) => {
        if (isPiSummarizationRequest(ctx.request)) {
          await sendWireText(ctx, api, [`compacted ${secretSummary}`]);
          return;
        }
        const userText = getLastWireUserText(ctx, api);
        if (userText.startsWith('HOLD:')) {
          holdArrived.resolve();
          await gate.promise;
          await sendWireText(ctx, api, [`held-done:${userText}`]);
          return;
        }
        if (userText.startsWith('USE_TOOL:')) {
          const bodyStr = JSON.stringify(ctx.request.body);
          const hasResult =
            bodyStr.includes('"role":"tool"') || bodyStr.includes('function_call_output');
          if (!hasResult) {
            callCount += 1;
            await sendWireToolCall(ctx, api, {
              id: `call_322c_${callCount}`,
              name: 'secret_probe',
              args: { target: secretArg },
            });
            return;
          }
          await sendWireText(ctx, api, ['tool-turn-done']);
          return;
        }
        await sendWireText(ctx, api, [`reply:${userText}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      // Pre-subscribe BEFORE creating any sessions (all, projectId, sessionId, both, details)
      const allStatus: RuntimeEvent[] = [];
      const projAStatus: RuntimeEvent[] = [];
      const sessB1Status: RuntimeEvent[] = [];
      const projASessA1Details: RuntimeEvent[] = [];
      const allDetails: RuntimeEvent[] = [];

      const unsubAll = rt.subscribe({}, (e) => allStatus.push(e));
      rt.subscribe({ projectId: 'proj-A' }, (e) => projAStatus.push(e));
      rt.subscribe({ sessionId: 'sess-B1' }, (e) => sessB1Status.push(e));
      rt.subscribe(
        { projectId: 'proj-A', sessionId: 'sess-A1', includeExecutionDetails: true },
        (e) => projASessA1Details.push(e)
      );
      rt.subscribe({ includeExecutionDetails: true }, (e) => allDetails.push(e));

      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey,
      };
      const projA = { projectId: 'proj-A', workspace: '/virtual/proj-A' };
      const projB = { projectId: 'proj-B', workspace: '/virtual/proj-B' };

      const sA1 = await rt.createSession({
        sessionId: 'sess-A1',
        project: projA,
        magpie,
        credentials: creds,
        tools: [probeTool],
        policy: { allowedTools: ['secret_probe'] },
        compaction: { enabled: true, reserveTokens: 200, keepRecentTokens: 10 },
      });
      const sB1 = await rt.createSession({
        sessionId: 'sess-B1',
        project: projB,
        magpie,
      });

      // 1. Run with tool without passing caller onEvent (subscription still observes tool_started/tool_finished)
      const toolRes = await sA1.send(`USE_TOOL:${secretPrompt}`, {
        deliveryId: 'd-tool-1',
        runId: 'r-tool-1',
        transientContext: secretTransient,
      });
      expect(toolRes.executed && toolRes.outcome === 'completed').toBe(true);

      // Compatibility: caller onEvent still works alongside runtime.subscribe
      const callerEvents: EngineEvent[] = [];
      const sB1Res = await sB1.send('hello-B1', {
        deliveryId: 'd-b1-1',
        onEvent: (ev) => callerEvents.push(ev),
      });
      expect(sB1Res.executed && sB1Res.outcome === 'completed').toBe(true);
      expect(callerEvents.some((e) => e.type === 'text_delta')).toBe(true);

      // 2. Manual compact has NO deliveryId
      const compactRes = await sA1.compact({ runId: 'r-manual-compact' });
      expect(compactRes.outcome).toBe('completed');

      // 3. Queueing, deduplication, conflict, reject, withdraw, and cancel
      const rHeld = await sA1.deliver(`HOLD:${secretPrompt}`, {
        deliveryId: 'd-held',
        runId: 'r-held',
      });
      await withTimeout(holdArrived.promise, 5000, 'hold arrived');

      const rQueuedWithdraw = await sA1.deliver('queued-to-withdraw', {
        deliveryId: '  d-withdraw  ',
        runId: 'r-withdraw',
      });
      expect(rQueuedWithdraw.initialStatus).toBe('queued');
      expect(rQueuedWithdraw.queuePosition).toBe(0);

      // Deduplicated retry & conflict & busy reject must NOT emit extra events
      const rDup = await sA1.deliver('queued-to-withdraw', {
        deliveryId: 'd-withdraw',
        runId: 'r-withdraw',
      });
      expect(rDup.deduplicated).toBe(true);
      await expect(
        sA1.deliver('different-payload', { deliveryId: 'd-withdraw', runId: 'r-withdraw' })
      ).rejects.toMatchObject({ code: 'DELIVERY_CONFLICT' });
      await expect(sA1.deliver('reject-busy', { busyPolicy: 'reject' })).rejects.toMatchObject({
        code: 'SESSION_BUSY',
      });

      const rQueuedSignal = await sA1.deliver('queued-to-cancel', {
        deliveryId: 'd-sig-cancel',
        runId: 'r-sig-cancel',
      });
      const queuedAbortController = new AbortController();
      const rQueuedCallerAbort = await sA1.deliver('queued-caller-abort', {
        deliveryId: 'd-queued-caller-abort',
        runId: 'r-queued-caller-abort',
        signal: queuedAbortController.signal,
      });
      const rQueuedRun = await sA1.deliver('中文🚀 queued-to-run', {
        deliveryId: 'd-next-run',
        runId: 'r-next-run',
      });

      // Abort one queued item via caller AbortSignal while still waiting in queue
      queuedAbortController.abort();

      // Withdraw one queued item
      const withdrawOutcome = sA1.withdrawDelivery('d-withdraw');
      expect(withdrawOutcome).toEqual({
        deliveryId: 'd-withdraw',
        withdrawn: true,
        status: 'withdrawn',
        reason: 'withdrawn',
      });
      // Non-queued withdraw must not emit a second delivery_withdrawn
      expect(sA1.withdrawDelivery('d-withdraw').withdrawn).toBe(false);
      expect(sA1.withdrawDelivery('d-held').withdrawn).toBe(false);

      // Pre-settled aborted delivery emits delivery_cancelled without delivery_queued or run_*
      const preAborted = new AbortController();
      preAborted.abort();
      const rPreAborted = await sA1.deliver('never-queued', {
        deliveryId: 'd-pre-abort',
        runId: 'r-pre-abort',
        signal: preAborted.signal,
      });
      expect(rPreAborted.initialStatus).toBe('aborted');

      // Abort clears remaining queued items cleanly? Let's release held and abort only sig-cancel via abort() after testing queue progression!
      gate.resolve();
      const [heldRes, withdrawnRes, queuedCallerAbortRes, sigCancelRes, nextRunRes, preAbortRes] =
        await Promise.all([
          rHeld.result,
          rQueuedWithdraw.result,
          rQueuedCallerAbort.result,
          rQueuedSignal.result,
          rQueuedRun.result,
          rPreAborted.result,
        ]);
      expect(heldRes.outcome).toBe('completed');
      expect(withdrawnRes.executed).toBe(false);
      expect(queuedCallerAbortRes.executed).toBe(false);
      expect(sigCancelRes.executed && sigCancelRes.outcome === 'completed').toBe(true);
      expect(nextRunRes.executed && nextRunRes.outcome === 'completed').toBe(true);
      expect(preAbortRes.executed).toBe(false);

      // Unload & reopen with workspace trailing-slash variant preserves subscription on proj-A / sess-A1
      await sA1.unload();
      const sA1Reopened = await rt.openSession({
        sessionId: 'sess-A1',
        project: { projectId: projA.projectId, workspace: `${projA.workspace}/` },
        magpie,
        credentials: creds,
        tools: [probeTool],
        policy: { allowedTools: ['secret_probe'] },
      });
      await sA1Reopened.send('after-reopen', { deliveryId: 'd-reopen', runId: 'r-reopen' });

      // Idempotent unsubscribe
      unsubAll();
      unsubAll();
      const countAfterUnsub = allStatus.length;
      await sB1.send('after-unsub-all');
      expect(allStatus.length).toBe(countAfterUnsub);

      // Verify monotonic seq (with gaps allowed on filtered views)
      assertStrictlyIncreasingSeq(allDetails);
      assertStrictlyIncreasingSeq(allStatus);
      assertStrictlyIncreasingSeq(projAStatus);
      assertStrictlyIncreasingSeq(sessB1Status);
      assertStrictlyIncreasingSeq(projASessA1Details);

      // Default status streams MUST exclude detail events
      for (const e of allStatus) {
        expect([
          'tool_started',
          'tool_finished',
          'compaction_started',
          'compaction_finished',
        ]).not.toContain(e.type);
      }

      // Project/session filter correctness
      expect(projAStatus.every((e) => e.projectId === 'proj-A')).toBe(true);
      expect(sessB1Status.every((e) => e.sessionId === 'sess-B1')).toBe(true);
      expect(
        projASessA1Details.every((e) => e.projectId === 'proj-A' && e.sessionId === 'sess-A1')
      ).toBe(true);

      // Tool events carried metadata only; manual compact had NO deliveryId
      const toolEvents = projASessA1Details.filter(
        (e) => e.type === 'tool_started' || e.type === 'tool_finished'
      );
      expect(toolEvents.map((e) => e.type)).toEqual(['tool_started', 'tool_finished']);
      expect(toolEvents[0]).toMatchObject({
        type: 'tool_started',
        runId: 'r-tool-1',
        deliveryId: 'd-tool-1',
        toolName: 'secret_probe',
      });
      expect(toolEvents[1]).toMatchObject({
        type: 'tool_finished',
        runId: 'r-tool-1',
        deliveryId: 'd-tool-1',
        toolName: 'secret_probe',
        isError: false,
        outcome: 'succeeded',
      });

      const manualCompactEvents = projASessA1Details.filter(
        (e) => 'runId' in e && e.runId === 'r-manual-compact'
      );
      expect(manualCompactEvents.map((e) => e.type)).toEqual([
        'run_started',
        'compaction_started',
        'compaction_finished',
        'run_finished',
        'run_settled',
      ]);
      for (const ce of manualCompactEvents) {
        expect('deliveryId' in ce && ce.deliveryId !== undefined).toBe(false);
        if (ce.type === 'compaction_started' || ce.type === 'compaction_finished') {
          expect(ce.mode).toBe('manual');
          expect(ce.reason).toBe('manual');
        }
      }

      // Every accepted delivery on sess-A1 had EXACTLY ONE terminal event and never leaked secrets
      const sA1Events = allDetails.filter((e) => e.sessionId === 'sess-A1');
      const terminalFor = (dId: string) =>
        sA1Events.filter(
          (e) =>
            (e.type === 'delivery_withdrawn' ||
              e.type === 'delivery_cancelled' ||
              e.type === 'run_settled') &&
            'deliveryId' in e &&
            e.deliveryId === dId
        );

      expect(terminalFor('d-tool-1').map((e) => e.type)).toEqual(['run_settled']);
      expect(terminalFor('d-held').map((e) => e.type)).toEqual(['run_settled']);
      expect(terminalFor('d-withdraw').map((e) => e.type)).toEqual(['delivery_withdrawn']);
      expect(terminalFor('d-queued-caller-abort').map((e) => e.type)).toEqual([
        'delivery_cancelled',
      ]);
      expect(terminalFor('d-sig-cancel').map((e) => e.type)).toEqual(['run_settled']);
      expect(terminalFor('d-next-run').map((e) => e.type)).toEqual(['run_settled']);
      expect(terminalFor('d-pre-abort').map((e) => e.type)).toEqual(['delivery_cancelled']);
      expect(terminalFor('d-reopen').map((e) => e.type)).toEqual(['run_settled']);

      // Withdrawn, queued-cancelled, and pre-aborted deliveries never emitted run_started or run_finished
      for (const nonExecutedId of ['d-withdraw', 'd-queued-caller-abort', 'd-pre-abort']) {
        expect(
          sA1Events.some(
            (e) =>
              (e.type === 'run_started' || e.type === 'run_finished') &&
              'deliveryId' in e &&
              e.deliveryId === nonExecutedId
          )
        ).toBe(false);
      }

      // Next queued run started strictly AFTER previous run settled
      const idxHeldSettled = sA1Events.findIndex(
        (e) => e.type === 'run_settled' && e.deliveryId === 'd-held'
      );
      const idxNextStarted = sA1Events.findIndex(
        (e) => e.type === 'run_started' && e.deliveryId === 'd-sig-cancel'
      );
      expect(idxHeldSettled).toBeGreaterThan(-1);
      expect(idxNextStarted).toBeGreaterThan(idxHeldSettled);

      // Zero sensitive data in any runtime event
      assertNoSensitiveLeak(allDetails, [
        secretCred,
        secretArg,
        secretPrompt,
        secretSummary,
        secretTransient,
        apiKey,
        '中文🚀',
      ]);
    });
  }

  it('distinguishes auto compaction inside prompt run without fabricating a separate run', async () => {
    const env = createIsolatedTestEnv('mini-butty-322c-autocompact-');
    cleanups.push(() => env.cleanup());

    let turn = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      if (isPiSummarizationRequest(ctx.request)) {
        await sendWireText(ctx, 'openai-completions', ['auto-compaction-summary-text'], {
          usage: { prompt_tokens: 180, completion_tokens: 40, total_tokens: 220 },
        });
        return;
      }
      turn += 1;
      if (turn === 1) {
        await sendWireText(ctx, 'openai-completions', [`turn-1:${'A'.repeat(400)}`], {
          usage: { prompt_tokens: 200, completion_tokens: 120, total_tokens: 320 },
        });
        return;
      }
      await sendWireText(ctx, 'openai-completions', [`turn-${turn}:${'B'.repeat(400)}`], {
        usage: { prompt_tokens: 3000, completion_tokens: 200, total_tokens: 3200 },
      });
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    const events: RuntimeEvent[] = [];
    rt.subscribe({ includeExecutionDetails: true }, (e) => events.push(e));

    const session = await rt.createSession({
      sessionId: 'sess-autocompact',
      project: { projectId: 'proj-ac', workspace: '/virtual/ac' },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
        contextWindow: 4096,
      },
      compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 120 },
    });

    await session.send(`first-turn-${'X'.repeat(600)}`, { deliveryId: 'd-ac-1', runId: 'r-ac-1' });
    await session.send(`second-turn-${'Y'.repeat(600)}`, {
      deliveryId: 'd-ac-2',
      runId: 'r-ac-2',
    });

    const autoCompactions = events.filter(
      (e) => e.type === 'compaction_started' || e.type === 'compaction_finished'
    );
    expect(autoCompactions.length).toBeGreaterThanOrEqual(2);
    for (const ce of autoCompactions) {
      if (ce.type === 'compaction_started' || ce.type === 'compaction_finished') {
        expect(ce.mode).toBe('auto');
        expect(ce.reason).not.toBe('manual');
        expect(ce.deliveryId).toBeDefined();
      }
    }

    // Exactly 2 run_started and 2 run_settled (no synthetic run fabricated for auto-compaction)
    expect(events.filter((e) => e.type === 'run_started')).toHaveLength(2);
    expect(events.filter((e) => e.type === 'run_settled')).toHaveLength(2);
    assertNoSensitiveLeak(events, ['auto-compaction-summary-text']);
  });

  it('handles pre-exec write failure, settlement write failure, unload timeout without late leak past reopen, and repeated-read reconciliation', async () => {
    const env = createIsolatedTestEnv('mini-butty-322c-faults-');
    cleanups.push(() => env.cleanup());

    const hungToolEntered = createDeferred<void>();
    const releaseHungTool = createDeferred<void>();
    let hangTool = false;

    const hungTool: HostToolDefinition = {
      name: 'hung_tool',
      label: 'Hung Tool',
      description: 'Hangs past disposeGracePeriodMs when enabled',
      parameters: Type.Object({ op: Type.String() }),
      async execute() {
        hungToolEntered.resolve();
        if (hangTool) {
          await releaseHungTool.promise;
        }
        return { content: [{ type: 'text', text: 'late-tool-done' }], details: {} };
      },
    };

    let hungCallSeq = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      const txt = getLastWireUserText(ctx, 'openai-completions');
      if (txt.startsWith('CALL_HUNG:')) {
        const msgs = (ctx.request.body as { messages?: Array<{ role?: string }> }).messages ?? [];
        const lastMsg = msgs.at(-1);
        if (lastMsg?.role === 'user') {
          hungCallSeq += 1;
          await sendWireToolCall(ctx, 'openai-completions', {
            id: `call_hung_${hungCallSeq}`,
            name: 'hung_tool',
            args: { op: 'hang' },
          });
          return;
        }
      }
      await sendWireText(ctx, 'openai-completions', [`ok:${txt}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    const events: RuntimeEvent[] = [];
    rt.subscribe({ includeExecutionDetails: true }, (e) => events.push(e));

    const project = { projectId: 'proj-fault', workspace: '/virtual/proj-fault' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key',
    };

    const s1 = await rt.createSession({
      sessionId: 'sess-fault',
      project,
      magpie,
      tools: [hungTool],
      policy: { allowedTools: ['hung_tool'] },
      disposeGracePeriodMs: 30,
    });

    // 1. Pre-exec index write failure -> delivery_cancelled(failed), zero run_started/run_finished/run_settled
    const indexPath = join(env.dataDir, 'index.json');
    const backupPath = join(env.dataDir, 'index.json.bak');
    renameSync(indexPath, backupPath);
    mkdirSync(indexPath);

    await expect(
      s1.send('pre-exec-fail', { deliveryId: 'd-pre-fail', runId: 'r-pre-fail' })
    ).rejects.toMatchObject({ code: 'WRITE_FAILED' });

    rmSync(indexPath, { recursive: true, force: true });
    renameSync(backupPath, indexPath);

    const preFailEvents = events.filter((e) => 'deliveryId' in e && e.deliveryId === 'd-pre-fail');
    expect(preFailEvents.map((e) => e.type)).toEqual(['delivery_cancelled']);
    expect(preFailEvents[0]).toMatchObject({
      type: 'delivery_cancelled',
      outcome: 'failed',
      reason: 'pre_exec_write_failed',
      errorCode: 'WRITE_FAILED',
      executed: false,
    });

    // 2. Post-exec settlement write failure -> run_started, run_finished, run_settled(settled:false, interrupted:true), session_interrupted
    // Block index AFTER pre-exec in_flight write by intercepting via hung tool!
    hangTool = true;
    const pSettleFail = s1.send('CALL_HUNG:settle-fail', {
      deliveryId: 'd-settle-fail',
      runId: 'r-settle-fail',
    });
    await withTimeout(hungToolEntered.promise, 5000, 'hung tool start for settle-fail');
    renameSync(indexPath, backupPath);
    mkdirSync(indexPath);
    releaseHungTool.resolve();

    await expect(pSettleFail).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    rmSync(indexPath, { recursive: true, force: true });
    renameSync(backupPath, indexPath);

    const settleFailEvents = events.filter((e) => 'runId' in e && e.runId === 'r-settle-fail');
    expect(settleFailEvents.map((e) => e.type)).toEqual([
      'run_started',
      'tool_started',
      'tool_finished',
      'run_finished',
      'run_settled',
      'session_interrupted',
    ]);
    expect(settleFailEvents[4]).toMatchObject({
      type: 'run_settled',
      outcome: 'failed',
      settled: false,
      sessionStatus: 'interrupted',
      interrupted: true,
      errorCode: 'WRITE_FAILED',
    });

    // Resolve interruption -> session_interruption_resolved
    await s1.resolveInterruption({ strategy: 'acknowledge' });
    expect(events.at(-1)).toMatchObject({
      type: 'session_interruption_resolved',
      strategy: 'acknowledge',
      previousReason: 'unknown_state',
      runId: 'r-settle-fail',
    });

    // 3. Unload timeout past disposeGracePeriodMs -> no false success, no late event after reopen!
    await s1.unload();
    const hungEntered2 = createDeferred<void>();
    const releaseHung2 = createDeferred<void>();
    const hungTool2: HostToolDefinition = {
      name: 'hung_tool',
      label: 'Hung Tool 2',
      description: 'Second hung tool',
      parameters: Type.Object({ op: Type.String() }),
      async execute() {
        hungEntered2.resolve();
        await releaseHung2.promise;
        return { content: [{ type: 'text', text: 'very-late' }], details: {} };
      },
    };
    const s2 = await rt.openSession({
      sessionId: 'sess-fault',
      project,
      magpie,
      tools: [hungTool2],
      policy: { allowedTools: ['hung_tool'] },
      disposeGracePeriodMs: 30,
    });

    const pHungRun = s2.send('CALL_HUNG:timeout', {
      deliveryId: 'd-unload-timeout',
      runId: 'r-unload-timeout',
    });
    await withTimeout(hungEntered2.promise, 5000, 'hung tool 2 enter');
    await s2.unload();

    const timeoutEvents = events.filter((e) => 'runId' in e && e.runId === 'r-unload-timeout');
    expect(timeoutEvents.map((e) => e.type)).toEqual([
      'run_started',
      'tool_started',
      'run_settled',
      'session_interrupted',
    ]);
    expect(timeoutEvents[2]).toMatchObject({
      type: 'run_settled',
      outcome: 'unknown',
      settled: false,
      sessionStatus: 'interrupted',
      interrupted: true,
    });

    // Reopen into Epoch 3 and verify repeated reconcile/getSession reads do NOT spam session_interrupted
    const countInterruptedBeforeReads = events.filter(
      (e) => e.type === 'session_interrupted'
    ).length;
    await rt.getSession({ projectId: project.projectId, sessionId: 'sess-fault' });
    await rt.getSession({ projectId: project.projectId, sessionId: 'sess-fault' });
    await rt.reconcileSession({ projectId: project.projectId, sessionId: 'sess-fault' });
    expect(events.filter((e) => e.type === 'session_interrupted').length).toBe(
      countInterruptedBeforeReads
    );

    const s3 = await rt.openSession({
      sessionId: 'sess-fault',
      project,
      magpie,
      tools: [hungTool2],
      policy: { allowedTools: ['hung_tool'] },
    });

    // Now release the old hung tool from Epoch 2 AFTER Epoch 3 is open -> zero late Epoch 2 events!
    const eventsBeforeLateWake = events.length;
    releaseHung2.resolve();
    await pHungRun.catch(() => undefined);
    await flushAsyncQueues();

    const lateEvents = events.slice(eventsBeforeLateWake);
    expect(lateEvents.some((e) => 'runId' in e && e.runId === 'r-unload-timeout')).toBe(false);

    await s3.resolveInterruption({ strategy: 'close-unpaired-tool-calls' });
    const afterResolve = await s3.send('fresh-epoch3');
    expect(afterResolve.executed && afterResolve.outcome === 'completed').toBe(true);

    // 4. Fresh runtime restart with persisted in_flight -> first reconcile/getSession emits session_interrupted ONCE,
    // repeated reads emit zero additional session_interrupted events
    await rt.close();
    const rawIdx = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      schemaVersion: number;
      updatedAt: string;
      sessions: Record<string, Record<string, unknown>>;
    };
    const rec = rawIdx.sessions['sess-fault'];
    if (rec) {
      rec.status = 'in_flight';
      rec.activeRun = {
        runId: 'r-crashed-disk',
        kind: 'prompt',
        startedAt: new Date().toISOString(),
      };
      delete rec.interruption;
    }
    const { writeFileSync } = await import('node:fs');
    writeFileSync(indexPath, `${JSON.stringify(rawIdx, null, 2)}\n`, 'utf8');

    const rtRestarted = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtRestarted);
    const restartedEvents: RuntimeEvent[] = [];
    rtRestarted.subscribe({}, (e) => restartedEvents.push(e));

    const firstRead = await rtRestarted.getSession({
      projectId: project.projectId,
      sessionId: 'sess-fault',
    });
    const secondRead = await rtRestarted.getSession({
      projectId: project.projectId,
      sessionId: 'sess-fault',
    });
    const thirdRead = await rtRestarted.reconcileSession({
      projectId: project.projectId,
      sessionId: 'sess-fault',
    });
    expect(firstRead?.status).toBe('interrupted');
    expect(secondRead?.status).toBe('interrupted');
    expect(thirdRead.status).toBe('interrupted');
    expect(restartedEvents.filter((e) => e.type === 'session_interrupted')).toHaveLength(1);
    expect(restartedEvents[0]).toMatchObject({
      type: 'session_interrupted',
      reason: 'unsettled_run',
      runId: 'r-crashed-disk',
    });
  });

  it('guarantees two-subscriber FIFO ordering under nested callbacks, fresh state on run_settled, close release, and async snapshot race consumption', async () => {
    const env = createIsolatedTestEnv('mini-butty-322c-reentrancy-');
    cleanups.push(() => env.cleanup());

    let gate = createDeferred<void>();
    let arrived = createDeferred<void>();
    const server = await startMockMagpieServer(async (ctx) => {
      const txt = getLastWireUserText(ctx, 'openai-completions');
      if (txt.startsWith('HOLD:')) {
        arrived.resolve();
        await gate.promise;
      }
      await sendWireText(ctx, 'openai-completions', [`done:${txt}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-re', workspace: '/virtual/proj-re' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key',
    };

    const s1 = await rt.createSession({ sessionId: 'sess-re', project, magpie });

    // Live runtime rejects invalid explicit filters
    for (const badFilter of [
      { projectId: '' },
      { sessionId: '  ' },
      { project: 'proj-re' },
      { includeExecutionDetails: 'yes' },
    ]) {
      expect(() => rt.subscribe(badFilter as never, () => undefined)).toThrow();
    }

    // Two subscribers: Sub1 triggers nested delivery on run_started AND checks fresh state on run_settled;
    // Sub2 must NEVER receive larger seq before smaller seq!
    const sub1Seqs: number[] = [];
    const sub2Seqs: number[] = [];
    let nestedReceipt: Promise<unknown> | undefined;
    let stateInsideSettled: PersistedSessionSummary | undefined;

    rt.subscribe({}, (ev) => {
      sub1Seqs.push(ev.seq);
      if (ev.type === 'run_started' && ev.deliveryId === 'd-re-1') {
        nestedReceipt = s1.deliver('nested-queued', {
          deliveryId: 'd-re-nested',
          runId: 'r-re-nested',
        });
      }
      if (ev.type === 'run_settled' && ev.deliveryId === 'd-re-1') {
        void rt.getSession({ projectId: project.projectId, sessionId: 'sess-re' }).then((snap) => {
          stateInsideSettled = snap;
        });
      }
    });
    rt.subscribe({}, (ev) => {
      sub2Seqs.push(ev.seq);
    });

    const r1 = await s1.deliver('HOLD:re-1', { deliveryId: 'd-re-1', runId: 'r-re-1' });
    await withTimeout(arrived.promise, 5000, 're-1 arrived');
    gate.resolve();
    await r1.result;
    const nestedRec = await (nestedReceipt as ReturnType<typeof s1.deliver>);
    await nestedRec.result;
    await flushAsyncQueues();

    expect(sub1Seqs).toEqual(sub2Seqs);
    assertStrictlyIncreasingSeq(sub2Seqs.map((seq) => ({ seq }) as RuntimeEvent));
    expect(stateInsideSettled?.phase).toBe('idle');
    expect(stateInsideSettled?.activeRun).toBeUndefined();

    // Recommended consumer pattern: subscribe first -> async 3.2.2-A snapshot -> discard stale on relevant event -> re-query -> 3.2.2-B read
    gate = createDeferred<void>();
    arrived = createDeferred<void>();
    const rHoldRace = await s1.deliver('HOLD:race', { deliveryId: 'd-race', runId: 'r-race' });
    await withTimeout(arrived.promise, 5000, 'race arrived');

    let sawRelevantDuringSnapshot = false;
    const unsubRace = rt.subscribe({ projectId: project.projectId, sessionId: 'sess-re' }, (ev) => {
      if (
        ev.type === 'session_unloading' ||
        ev.type === 'session_unloaded' ||
        ev.type === 'run_settled'
      ) {
        sawRelevantDuringSnapshot = true;
      }
    });
    // Start snapshot while running, then concurrently unload & reopen before accepting snapshot
    const staleSnapshotPromise = rt.getSession({
      projectId: project.projectId,
      sessionId: 'sess-re',
    });
    gate.resolve();
    await rHoldRace.result;
    await s1.unload();
    const s2 = await rt.openSession({ sessionId: 'sess-re', project, magpie });
    const staleSnap = await staleSnapshotPromise;
    expect(staleSnap?.phase).toBe('running');
    expect(sawRelevantDuringSnapshot).toBe(true);
    // Discard stale snapshot and re-query fresh state
    const freshSnap = await rt.getSession({ projectId: project.projectId, sessionId: 'sess-re' });
    expect(freshSnap?.phase).toBe('idle');
    expect(freshSnap?.isLoaded).toBe(true);
    const messages = await rt.readSessionMessages({
      projectId: project.projectId,
      sessionId: 'sess-re',
    });
    expect(messages.items.some((m) => m.text.includes('done:HOLD:race'))).toBe(true);
    unsubRace();

    // Close releases subscriptions, blocks new subscribe, and delivers teardown events before closing
    // Also verify sync throw + async rejection + hung callback isolation on real Runtime
    const foreverPending = createDeferred<void>();
    rt.subscribe({}, () => {
      throw new Error('real-runtime-sync-boom');
    });
    rt.subscribe({}, async () => {
      await Promise.resolve();
      throw new Error('real-runtime-async-boom');
    });
    rt.subscribe({}, async () => {
      await foreverPending.promise;
    });
    const teardownTypes: string[] = [];
    rt.subscribe({}, (e) => teardownTypes.push(e.type));
    await s2.send('x'); // minimal 1-char input
    await rt.close();
    foreverPending.resolve();
    expect(teardownTypes).toContain('session_unloading');
    expect(teardownTypes).toContain('session_unloaded');
    const countAtClose = teardownTypes.length;
    expect(() => rt.subscribe({}, () => undefined)).toThrowError(
      expect.objectContaining({ code: 'RUNTIME_CLOSED' })
    );
    await flushAsyncQueues();
    expect(teardownTypes.length).toBe(countAtClose);
  });

  it('passes 3-5 step bounded interleaving and repeated subscribe/unsubscribe soak without leaks', async () => {
    const env = createIsolatedTestEnv('mini-butty-322c-soak-');
    cleanups.push(() => env.cleanup());

    let gate = createDeferred<void>();
    let arrived = createDeferred<void>();
    const server = await startMockMagpieServer(async (ctx) => {
      const txt = getLastWireUserText(ctx, 'openai-completions');
      if (txt.startsWith('HOLD:')) {
        arrived.resolve();
        await gate.promise;
      }
      await sendWireText(ctx, 'openai-completions', [`ok:${txt}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-soak', workspace: '/virtual/proj-soak' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key',
    };

    // 4-step interleaving: deliver(held) -> queue(withdraw) -> queue(abort) -> abort -> reuse
    const s = await rt.createSession({ sessionId: 'sess-il', project, magpie });
    const ilEvents: RuntimeEvent[] = [];
    const unsubIl = rt.subscribe({ sessionId: 'sess-il' }, (e) => ilEvents.push(e));

    const r1 = await s.deliver('HOLD:1', { deliveryId: 'il-1', runId: 'r-il-1' });
    await withTimeout(arrived.promise, 5000, 'il-1 arrived');
    const r2 = await s.deliver('q-withdraw', { deliveryId: 'il-2', runId: 'r-il-2' });
    const r3 = await s.deliver('q-abort', { deliveryId: 'il-3', runId: 'r-il-3' });
    expect(s.withdrawDelivery('il-2').withdrawn).toBe(true);
    const abortPromise = s.abort();
    gate.resolve();
    const [res1, res2, res3, abortRes] = await Promise.all([
      r1.result,
      r2.result,
      r3.result,
      abortPromise,
    ]);
    expect(res1.executed).toBe(true);
    expect(res1.outcome).toBe('aborted');
    expect(res2.executed).toBe(false);
    expect(res3.executed).toBe(false);
    expect(abortRes.clearedQueueCount).toBe(1);
    expect(
      ilEvents.filter((e) => e.type === 'delivery_withdrawn' && e.deliveryId === 'il-2')
    ).toHaveLength(1);
    expect(
      ilEvents.filter(
        (e) =>
          e.type === 'delivery_cancelled' &&
          e.deliveryId === 'il-3' &&
          e.reason === 'session_aborted'
      )
    ).toHaveLength(1);
    await s.send('il-reuse');
    assertStrictlyIncreasingSeq(ilEvents);
    unsubIl();

    // Repeated subscribe/unsubscribe soak (250 cycles)
    let leakedCalls = 0;
    for (let i = 0; i < 250; i += 1) {
      const unsub = rt.subscribe(
        {
          projectId: project.projectId,
          sessionId: 'sess-il',
          includeExecutionDetails: i % 2 === 0,
        },
        () => {
          leakedCalls += 1;
        }
      );
      unsub();
      unsub();
    }
    const checkEvents: RuntimeEvent[] = [];
    const unsubFinal = rt.subscribe({ projectId: project.projectId }, (e) => checkEvents.push(e));
    await s.send('post-soak-msg');
    expect(leakedCalls).toBe(0);
    expect(checkEvents.map((e) => e.type)).toEqual(['run_started', 'run_finished', 'run_settled']);
    unsubFinal();

    // Two-subscriber re-entrancy when callback 1 triggers withdrawDelivery, abort, and unload
    gate = createDeferred<void>();
    arrived = createDeferred<void>();
    const cbSeq1: number[] = [];
    const cbSeq2: number[] = [];
    const unsubCb1 = rt.subscribe({ sessionId: 'sess-il' }, (ev) => {
      cbSeq1.push(ev.seq);
      if (ev.type === 'delivery_queued' && ev.deliveryId === 'cb-q-withdraw') {
        s.withdrawDelivery('cb-q-withdraw');
      }
      if (ev.type === 'delivery_queued' && ev.deliveryId === 'cb-q-abort') {
        void s.abort();
      }
      if (ev.type === 'run_settled' && ev.deliveryId === 'cb-held') {
        void s.unload();
      }
    });
    const unsubCb2 = rt.subscribe({ sessionId: 'sess-il' }, (ev) => {
      cbSeq2.push(ev.seq);
    });
    const cbHeld = await s.deliver('HOLD:cb', { deliveryId: 'cb-held', runId: 'r-cb-held' });
    await withTimeout(arrived.promise, 5000, 'cb-held arrived');
    const cbW = await s.deliver('cb-w', { deliveryId: 'cb-q-withdraw', runId: 'r-cb-w' });
    const cbA = await s.deliver('cb-a', { deliveryId: 'cb-q-abort', runId: 'r-cb-a' });
    gate.resolve();
    await Promise.all([cbHeld.result, cbW.result, cbA.result]);
    await flushAsyncQueues();
    expect(s.isUnloaded).toBe(true);
    expect(cbSeq1).toEqual(cbSeq2);
    assertStrictlyIncreasingSeq(cbSeq2.map((seq) => ({ seq }) as RuntimeEvent));
    unsubCb1();
    unsubCb2();
  });

  it('handles synchronous session.unload, runtime.unloadSession, runtime.close, and session.abort inside run_started with zero Host/model/tool requests', async () => {
    type OpKind = 'send' | 'deliver' | 'compact';
    type TeardownKind = 'session.unload' | 'runtime.unloadSession' | 'runtime.close';
    const cases: ReadonlyArray<{ readonly op: OpKind; readonly teardown: TeardownKind }> = [
      { op: 'send', teardown: 'session.unload' },
      { op: 'deliver', teardown: 'runtime.unloadSession' },
      { op: 'send', teardown: 'runtime.close' },
      { op: 'compact', teardown: 'session.unload' },
      { op: 'compact', teardown: 'runtime.unloadSession' },
      { op: 'compact', teardown: 'runtime.close' },
    ];

    for (const { op, teardown } of cases) {
      const env = createIsolatedTestEnv(`mini-butty-322c-runstart-${op}-`);
      cleanups.push(() => env.cleanup());

      let wireRequests = 0;
      let toolExecutions = 0;
      const probeTool: HostToolDefinition = {
        name: 'probe_zero_exec',
        label: 'Probe Zero Exec',
        description: 'Must not execute on pre-Host teardown',
        parameters: Type.Object({ q: Type.String() }),
        async execute() {
          toolExecutions += 1;
          return { content: [{ type: 'text', text: 'unexpected' }], details: {} };
        },
      };

      const server = await startMockMagpieServer(async (ctx) => {
        wireRequests += 1;
        await sendWireText(ctx, 'openai-completions', [
          `ok:${getLastWireUserText(ctx, 'openai-completions')}`,
        ]);
      });

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      const project = { projectId: 'proj-rs', workspace: '/virtual/proj-rs' };
      const magpie = {
        baseUrl: server.baseUrl,
        api: 'openai-completions' as const,
        modelId: 'mock-model',
        apiKey: 'mock-key',
      };

      try {
        const session = await rt.createSession({
          sessionId: 'sess-rs',
          project,
          magpie,
          tools: [probeTool],
          policy: { allowedTools: ['probe_zero_exec'] },
        });

        // Seed one turn for compact cases so compaction would have prior history if it ran
        if (op === 'compact') {
          await session.send('seed-before-compact', { deliveryId: 'd-seed', runId: 'r-seed' });
          wireRequests = 0;
          toolExecutions = 0;
        }

        const targetRunId = `r-target-${op}`;
        const observed: RuntimeEvent[] = [];
        let teardownPromise: Promise<unknown> | undefined;

        rt.subscribe({ projectId: project.projectId, sessionId: 'sess-rs' }, (ev) => {
          observed.push(ev);
          if (ev.type === 'run_started' && ev.runId === targetRunId) {
            if (teardown === 'session.unload') {
              teardownPromise = session.unload();
            } else if (teardown === 'runtime.unloadSession') {
              teardownPromise = rt.unloadSession({
                projectId: project.projectId,
                sessionId: 'sess-rs',
              });
            } else {
              teardownPromise = rt.close();
            }
          }
        });

        const opPromise =
          op === 'send'
            ? session.send('never-sent', { deliveryId: 'd-target', runId: targetRunId })
            : op === 'deliver'
              ? session
                  .deliver('never-sent', { deliveryId: 'd-target', runId: targetRunId })
                  .then((rec) => rec.result)
              : session.compact({ runId: targetRunId });

        const [opResult] = await Promise.all([
          opPromise,
          Promise.resolve().then(() => teardownPromise),
        ]);
        await teardownPromise;
        await flushAsyncQueues();

        // Zero outbound model/tool requests occurred
        expect(wireRequests, `${op}+${teardown} wireRequests`).toBe(0);
        expect(toolExecutions, `${op}+${teardown} toolExecutions`).toBe(0);

        // Caller Promise settled cleanly as aborted without failing
        expect(opResult.outcome).toBe('aborted');
        expect(opResult.settled).toBe(true);
        if ('executed' in opResult) {
          expect(opResult.executed).toBe(false);
        } else {
          expect(opResult.compacted).toBe(false);
        }

        // Event sequence: no session_interrupted, single terminal run_settled(aborted, idle), clean session_unloaded(idle)
        const targetEvents = observed.filter(
          (e) =>
            ('runId' in e && e.runId === targetRunId) ||
            e.type === 'session_unloading' ||
            e.type === 'session_unloaded' ||
            e.type === 'session_interrupted'
        );
        expect(targetEvents.map((e) => e.type)).toEqual([
          'run_started',
          'session_unloading',
          'run_finished',
          'run_settled',
          'session_unloaded',
        ]);
        expect(targetEvents[2]).toMatchObject({
          type: 'run_finished',
          outcome: 'aborted',
          hostSettled: true,
        });
        expect(targetEvents[3]).toMatchObject({
          type: 'run_settled',
          outcome: 'aborted',
          settled: true,
          sessionStatus: 'idle',
          interrupted: false,
        });
        expect(targetEvents[4]).toMatchObject({
          type: 'session_unloaded',
          status: 'idle',
        });
        assertStrictlyIncreasingSeq(observed);

        // No late events emitted after unload/close
        const countAfterTeardown = observed.length;
        await flushAsyncQueues();
        expect(observed.length).toBe(countAfterTeardown);

        // Persisted state is idle and reopening/restarting continues without resolveInterruption
        if (teardown === 'runtime.close') {
          const rt2 = await createSessionRuntime({ dataDir: env.dataDir });
          runtimes.push(rt2);
          const summary2 = await rt2.getSession({
            projectId: project.projectId,
            sessionId: 'sess-rs',
          });
          expect(summary2?.status).toBe('idle');
          expect(summary2?.phase).toBe('unloaded');
          const reopened = await rt2.openSession({ sessionId: 'sess-rs', project, magpie });
          const cont = await reopened.send('continue-after-restart');
          expect(cont.executed && cont.outcome === 'completed').toBe(true);
          expect(wireRequests).toBe(1);
          await rt2.close();
        } else {
          const summary = await rt.getSession({
            projectId: project.projectId,
            sessionId: 'sess-rs',
          });
          expect(summary?.status).toBe('idle');
          expect(summary?.phase).toBe('unloaded');
          const reopened = await rt.openSession({ sessionId: 'sess-rs', project, magpie });
          const cont = await reopened.send('continue-after-unload');
          expect(cont.executed && cont.outcome === 'completed').toBe(true);
          expect(wireRequests).toBe(1);
          await rt.close();
        }
      } finally {
        await server.close();
      }
    }

    // Also verify session.abort() inside run_started cancels pre-Host cleanly and keeps session reusable
    const envAbort = createIsolatedTestEnv('mini-butty-322c-runstart-abort-');
    cleanups.push(() => envAbort.cleanup());
    let abortWireReqs = 0;
    const srvAbort = await startMockMagpieServer(async (ctx) => {
      abortWireReqs += 1;
      await sendWireText(ctx, 'openai-completions', [
        `ok:${getLastWireUserText(ctx, 'openai-completions')}`,
      ]);
    });
    servers.push(srvAbort);

    const rtAbort = await createSessionRuntime({ dataDir: envAbort.dataDir });
    runtimes.push(rtAbort);
    const projAbort = { projectId: 'proj-ab', workspace: '/virtual/proj-ab' };
    const sAbort = await rtAbort.createSession({
      sessionId: 'sess-ab',
      project: projAbort,
      magpie: {
        baseUrl: srvAbort.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
    });
    const abortEvents: RuntimeEvent[] = [];
    let abortPromise: Promise<unknown> | undefined;
    rtAbort.subscribe({ sessionId: 'sess-ab' }, (ev) => {
      abortEvents.push(ev);
      if (ev.type === 'run_started' && ev.deliveryId === 'd-ab-1') {
        abortPromise = sAbort.abort();
      }
    });
    const resAborted = await sAbort.send('aborted-in-run-started', {
      deliveryId: 'd-ab-1',
      runId: 'r-ab-1',
    });
    await abortPromise;
    expect(abortWireReqs).toBe(0);
    expect(resAborted.executed).toBe(false);
    expect(resAborted.outcome).toBe('aborted');
    // Ledger matches aborted terminal status on deduplicated retry
    const dupAborted = await sAbort.deliver('aborted-in-run-started', {
      deliveryId: 'd-ab-1',
      runId: 'r-ab-1',
    });
    expect(dupAborted.deduplicated).toBe(true);
    expect(dupAborted.initialStatus).toBe('aborted');
    // Session remains idle and reusable
    const reuseRes = await sAbort.send('reuse-after-prehost-abort');
    expect(reuseRes.executed && reuseRes.outcome === 'completed').toBe(true);
    expect(abortWireReqs).toBe(1);
    expect(abortEvents.filter((e) => e.type === 'session_interrupted')).toHaveLength(0);
  });

  it('preserves FIFO priority of existing queued deliveries when run_settled appends a new deliver across two subscribers', async () => {
    const env = createIsolatedTestEnv('mini-butty-322c-settled-queue-prio-');
    cleanups.push(() => env.cleanup());

    const holdD1 = createDeferred<void>();
    const d1Arrived = createDeferred<void>();
    const wireOrder: string[] = [];

    const server = await startMockMagpieServer(async (ctx) => {
      const txt = getLastWireUserText(ctx, 'openai-completions');
      wireOrder.push(txt);
      if (txt === 'msg-d1') {
        d1Arrived.resolve();
        await holdD1.promise;
      }
      await sendWireText(ctx, 'openai-completions', [`reply:${txt}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const session = await rt.createSession({
      sessionId: 'sess-prio',
      project: { projectId: 'proj-prio', workspace: '/virtual/proj-prio' },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
    });

    const sub1Events: RuntimeEvent[] = [];
    const sub2Events: RuntimeEvent[] = [];
    let d3ReceiptPromise: ReturnType<typeof session.deliver> | undefined;

    rt.subscribe({ sessionId: 'sess-prio' }, (ev) => {
      sub1Events.push(ev);
      if (ev.type === 'run_settled' && ev.deliveryId === 'd1') {
        d3ReceiptPromise = session.deliver('msg-d3', { deliveryId: 'd3', runId: 'r3' });
      }
    });
    rt.subscribe({ sessionId: 'sess-prio' }, (ev) => {
      sub2Events.push(ev);
    });

    const r1 = await session.deliver('msg-d1', { deliveryId: 'd1', runId: 'r1' });
    await withTimeout(d1Arrived.promise, 5000, 'd1 arrived');
    const r2 = await session.deliver('msg-d2', { deliveryId: 'd2', runId: 'r2' });

    holdD1.resolve();
    const [res1, res2] = await Promise.all([r1.result, r2.result]);
    const rec3 = await d3ReceiptPromise;
    expect(rec3).toBeDefined();
    const res3 = await rec3?.result;
    await flushAsyncQueues();

    expect(res1.executed && res1.outcome === 'completed').toBe(true);
    expect(res2.executed && res2.outcome === 'completed').toBe(true);
    expect(res3?.executed && res3.outcome === 'completed').toBe(true);

    // Existing queued d2 MUST execute strictly before newly appended d3
    expect(wireOrder).toEqual(['msg-d1', 'msg-d2', 'msg-d3']);

    // Two subscribers see identical ordered sequences
    expect(sub1Events.map((e) => [e.seq, e.type])).toEqual(sub2Events.map((e) => [e.seq, e.type]));
    assertStrictlyIncreasingSeq(sub2Events);

    // d2 starts before d3 starts; each delivery has exactly one terminal event
    const runOrder = sub2Events
      .filter((e) => e.type === 'run_started')
      .map((e) => ('deliveryId' in e ? e.deliveryId : undefined));
    expect(runOrder).toEqual(['d1', 'd2', 'd3']);

    for (const dId of ['d1', 'd2', 'd3']) {
      const terminals = sub2Events.filter(
        (e) =>
          (e.type === 'run_settled' ||
            e.type === 'delivery_cancelled' ||
            e.type === 'delivery_withdrawn') &&
          'deliveryId' in e &&
          e.deliveryId === dId
      );
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.type).toBe('run_settled');
    }
  });
});
