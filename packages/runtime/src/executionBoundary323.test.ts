import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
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
import { createSessionRuntime, type RuntimeEvent, type SessionRuntime } from './index.js';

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

describe('[Runtime Contract] Stage 3.2.3 execution boundary regressions', () => {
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
    it(`Regression 1 (${api}): B.send + A.send + A.unload without await settles A cleanly without false interruption when B holds shared index write`, async () => {
      const env = createIsolatedTestEnv(`mini-butty-323-r1-${api}-`);
      cleanups.push(() => env.cleanup());

      const requestsBySession: string[] = [];
      let aToolExecutions = 0;
      let bToolExecutions = 0;

      const aTool: HostToolDefinition = {
        name: 'probe_a',
        label: 'Probe A',
        description: 'Probe tool for session A',
        parameters: Type.Object({ q: Type.String() }),
        async execute() {
          aToolExecutions += 1;
          return { content: [{ type: 'text', text: 'a-tool-result' }], details: {} };
        },
      };
      const bTool: HostToolDefinition = {
        name: 'probe_b',
        label: 'Probe B',
        description: 'Probe tool for session B',
        parameters: Type.Object({ q: Type.String() }),
        async execute() {
          bToolExecutions += 1;
          return { content: [{ type: 'text', text: 'b-tool-result' }], details: {} };
        },
      };

      const server = await startMockMagpieServer(async (ctx) => {
        const text = getLastWireUserText(ctx, api);
        requestsBySession.push(text);
        await sendWireText(ctx, api, [`reply:${text}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const project = { projectId: 'proj-323-r1', workspace: '/virtual/proj-323-r1' };
      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: 'mock-key-r1',
      };

      const sB = await rt.createSession({
        sessionId: 'sess-B',
        project,
        magpie,
        tools: [bTool],
        policy: { allowedTools: ['probe_b'] },
      });
      const sA = await rt.createSession({
        sessionId: 'sess-A',
        project,
        magpie,
        tools: [aTool],
        policy: { allowedTools: ['probe_a'] },
      });

      const events: RuntimeEvent[] = [];
      rt.subscribe({ projectId: project.projectId }, (ev) => events.push(ev));

      // Empirical reproduction: fire B.send, A.send, A.unload back-to-back without await.
      const pB = sB.send('from-B-1', { deliveryId: 'deliv-B-1', runId: 'run-B-1' });
      const pA = sA.send('from-A-1', { deliveryId: 'deliv-A-1', runId: 'run-A-1' });
      const pUnloadA = sA.unload();

      const [resB, resA] = await Promise.all([pB, pA, pUnloadA]);
      await flushAsyncQueues();

      expect(resB.executed).toBe(true);
      expect(resB.outcome).toBe('completed');
      expect(resA).toMatchObject({
        sessionId: 'sess-A',
        deliveryId: 'deliv-A-1',
        runId: 'run-A-1',
        executed: false,
        outcome: 'aborted',
        settled: true,
        cancellationReason: 'session_unloaded',
        events: [],
      });

      expect(aToolExecutions).toBe(0);
      expect(bToolExecutions).toBe(0);
      expect(requestsBySession.filter((t) => t.includes('from-A-1'))).toHaveLength(0);
      expect(requestsBySession.filter((t) => t.includes('from-B-1'))).toHaveLength(1);

      const aEvents = events.filter((e) => e.sessionId === 'sess-A');
      expect(aEvents.filter((e) => e.type === 'session_interrupted')).toHaveLength(0);
      expect(aEvents.map((e) => e.type)).toEqual([
        'session_unloading',
        'delivery_cancelled',
        'session_unloaded',
      ]);
      expect(aEvents[1]).toMatchObject({
        type: 'delivery_cancelled',
        deliveryId: 'deliv-A-1',
        runId: 'run-A-1',
        outcome: 'aborted',
        reason: 'session_unloaded',
        executed: false,
      });
      expect(aEvents[2]).toMatchObject({
        type: 'session_unloaded',
        reason: 'unload',
        status: 'idle',
      });

      const summaryA = await rt.getSession({ projectId: project.projectId, sessionId: 'sess-A' });
      expect(summaryA?.status).toBe('idle');
      expect(summaryA?.phase).toBe('unloaded');
      expect(summaryA?.isLoaded).toBe(false);
      expect(summaryA?.interruption).toBeUndefined();

      const indexJson = JSON.parse(readFileSync(join(env.dataDir, 'index.json'), 'utf8')) as {
        sessions: Record<string, { status: string; interruption?: unknown; activeRun?: unknown }>;
      };
      expect(indexJson.sessions['sess-A']?.status).toBe('idle');
      expect(indexJson.sessions['sess-A']?.interruption).toBeUndefined();
      expect(indexJson.sessions['sess-A']?.activeRun).toBeUndefined();

      // Reopening A must succeed directly in idle state without requiring resolveInterruption()
      const reopenedA = await rt.openSession({
        sessionId: 'sess-A',
        project,
        magpie,
        tools: [aTool],
        policy: { allowedTools: ['probe_a'] },
      });
      expect(reopenedA.status).toBe('idle');
      const followUpA = await reopenedA.send('from-A-reopened');
      expect(followUpA.executed && followUpA.outcome === 'completed').toBe(true);
      expect(followUpA.text).toBe('reply:from-A-reopened');
    });

    it(`Regression 2 (${api}): default runtime.subscribe() distinguishes executed:false (abort in run_started) from executed:true (abort after SSE) on run_settled`, async () => {
      const env = createIsolatedTestEnv(`mini-butty-323-r2-${api}-`);
      cleanups.push(() => env.cleanup());

      let httpRequests = 0;
      const sseFirstChunkSent = createDeferred<void>();
      const releaseSlowStream = createDeferred<void>();

      const server = await startMockMagpieServer(async (ctx) => {
        if (isPiSummarizationRequest(ctx.request)) {
          await sendWireText(ctx, api, ['compact-summary-r2']);
          return;
        }
        httpRequests += 1;
        const userText = getLastWireUserText(ctx, api);
        if (userText === 'ABORT_AFTER_SSE') {
          await sendWireText(ctx, api, ['partial-', 'tail'], {
            onAfterChunk: async (index) => {
              if (index === 0) {
                sseFirstChunkSent.resolve();
                await releaseSlowStream.promise;
              }
            },
          });
          return;
        }
        await sendWireText(ctx, api, [`ok:${userText}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const project = { projectId: 'proj-323-r2', workspace: '/virtual/proj-323-r2' };
      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: 'mock-key-r2',
      };

      const session = await rt.createSession({
        sessionId: 'sess-wb',
        project,
        magpie,
        compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
      });

      await session.send('seed-turn-1');
      await session.send('seed-turn-2');
      httpRequests = 0;

      // Workbench ONLY subscribes via default runtime.subscribe({ projectId }) without holding sender receipts.
      const workbenchEvents: RuntimeEvent[] = [];
      let abortPromiseFromRunStarted: Promise<unknown> | undefined;
      rt.subscribe({ projectId: project.projectId }, (ev) => {
        workbenchEvents.push(ev);
        if (ev.type === 'run_started' && ev.runId === 'run-prehost-abort') {
          abortPromiseFromRunStarted = session.abort();
        }
      });

      // Case 1: synchronous abort inside run_started -> 0 HTTP requests, executed: false
      const resPreHost = await session.send('ABORT_IN_RUN_STARTED', {
        deliveryId: 'deliv-prehost-abort',
        runId: 'run-prehost-abort',
      });
      await abortPromiseFromRunStarted;
      expect(httpRequests).toBe(0);
      expect(resPreHost.executed).toBe(false);
      expect(resPreHost.outcome).toBe('aborted');

      // Case 2: SSE already arrived -> abort() -> HTTP request occurred, executed: true
      const textDeltaArrived = createDeferred<void>();
      let sawTextDelta = false;
      const pAfterSse = session.send('ABORT_AFTER_SSE', {
        deliveryId: 'deliv-after-sse-abort',
        runId: 'run-after-sse-abort',
        onEvent: (ev) => {
          if (ev.type === 'text_delta') {
            sawTextDelta = true;
            textDeltaArrived.resolve();
          }
        },
      });
      await withTimeout(sseFirstChunkSent.promise, 5000, 'SSE first chunk sent');
      await withTimeout(textDeltaArrived.promise, 5000, 'SSE text_delta arrived on client');
      const abortAfterSsePromise = session.abort();
      releaseSlowStream.resolve();
      const [resAfterSse] = await Promise.all([pAfterSse, abortAfterSsePromise]);
      expect(httpRequests).toBe(1);
      expect(sawTextDelta || resAfterSse.streamedText.length > 0).toBe(true);
      expect(resAfterSse.executed).toBe(true);
      expect(resAfterSse.outcome).toBe('aborted');

      // Case 3: Manual compact does not masquerade as a message delivery (must not carry executed)
      const resCompact = await session.compact({ runId: 'run-manual-compact-r2' });
      expect(resCompact.outcome).toBe('completed');

      const settledPreHost = workbenchEvents.find(
        (e) => e.type === 'run_settled' && e.runId === 'run-prehost-abort'
      );
      const settledAfterSse = workbenchEvents.find(
        (e) => e.type === 'run_settled' && e.runId === 'run-after-sse-abort'
      );
      const settledCompact = workbenchEvents.find(
        (e) => e.type === 'run_settled' && e.runId === 'run-manual-compact-r2'
      );

      expect(settledPreHost).toMatchObject({
        type: 'run_settled',
        kind: 'prompt',
        runId: 'run-prehost-abort',
        deliveryId: 'deliv-prehost-abort',
        executed: false,
        outcome: 'aborted',
        settled: true,
        sessionStatus: 'idle',
        interrupted: false,
      });

      expect(settledAfterSse).toMatchObject({
        type: 'run_settled',
        kind: 'prompt',
        runId: 'run-after-sse-abort',
        deliveryId: 'deliv-after-sse-abort',
        executed: true,
        outcome: 'aborted',
        settled: true,
        sessionStatus: 'idle',
        interrupted: false,
      });

      expect(settledCompact).toMatchObject({
        type: 'run_settled',
        kind: 'compact',
        runId: 'run-manual-compact-r2',
        outcome: 'completed',
        settled: true,
        sessionStatus: 'idle',
        interrupted: false,
      });
      expect(settledCompact && 'executed' in settledCompact).toBe(false);
      expect(settledCompact && 'deliveryId' in settledCompact).toBe(false);
    });
  }

  it('verifies controlled async boundaries for unloadSession, runtime.close, manual compact, dispose ordering, and real hung-tool interruption control', async () => {
    // 1. Controlled async boundary across B/C/D index contention + A.unload / unloadSession / runtime.close / compact
    const teardownModes = ['session.unload', 'runtime.unloadSession', 'runtime.close'] as const;
    for (const mode of teardownModes) {
      for (const opKind of ['send', 'compact'] as const) {
        const env = createIsolatedTestEnv(`mini-butty-323-ctrl-${mode}-${opKind}-`);
        cleanups.push(() => env.cleanup());

        let wireA = 0;
        let wireB = 0;
        let aToolCalls = 0;
        const disposeStarted = createDeferred<void>();
        const releaseDispose = createDeferred<void>();
        const holdDispose = mode === 'session.unload' && opKind === 'send';

        const server = await startMockMagpieServer(async (ctx) => {
          if (isPiSummarizationRequest(ctx.request)) {
            wireA += 1;
            await sendWireText(ctx, 'openai-completions', ['compact-summary']);
            return;
          }
          const txt = getLastWireUserText(ctx, 'openai-completions');
          if (txt.startsWith('A:')) {
            wireA += 1;
          } else {
            wireB += 1;
          }
          await sendWireText(ctx, 'openai-completions', [`ok:${txt}`]);
        });

        const rt = await createSessionRuntime({ dataDir: env.dataDir });
        runtimes.push(rt);
        const project = { projectId: 'proj-ctrl', workspace: '/virtual/proj-ctrl' };
        const magpie = {
          baseUrl: server.baseUrl,
          api: 'openai-completions' as const,
          modelId: 'mock-model',
          apiKey: 'mock-key-ctrl',
        };

        try {
          const sB = await rt.createSession({ sessionId: 'sess-B', project, magpie });
          const sC = await rt.createSession({ sessionId: 'sess-C', project, magpie });
          const sA = await rt.createSession({
            sessionId: 'sess-A',
            project,
            magpie,
            tools: [
              {
                tool: {
                  name: 'ctrl_tool',
                  label: 'Ctrl Tool',
                  description: 'Controlled dispose hook tool',
                  parameters: Type.Object({ q: Type.String() }),
                  async execute() {
                    aToolCalls += 1;
                    return { content: [{ type: 'text', text: 'never' }], details: {} };
                  },
                },
                async dispose() {
                  if (holdDispose) {
                    disposeStarted.resolve();
                    await releaseDispose.promise;
                  }
                },
              },
            ],
            policy: { allowedTools: ['ctrl_tool'] },
            compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
          });

          if (opKind === 'compact') {
            await sA.send('seed-1');
            await sA.send('seed-2');
            wireA = 0;
            wireB = 0;
          }

          const events: RuntimeEvent[] = [];
          rt.subscribe({ projectId: project.projectId }, (ev) => events.push(ev));

          // Occupy shared index serialization ahead of A with B and C writes
          const pB = sB.send('B:occupy-index', { deliveryId: 'd-b-ctrl', runId: 'r-b-ctrl' });
          const pC = sC.send('C:occupy-index', { deliveryId: 'd-c-ctrl', runId: 'r-c-ctrl' });
          const pA =
            opKind === 'send'
              ? sA.send('A:never-runs', { deliveryId: 'd-a-ctrl', runId: 'r-a-ctrl' })
              : sA.compact({ runId: 'r-a-compact-ctrl' });

          const pTeardown =
            mode === 'session.unload'
              ? sA.unload()
              : mode === 'runtime.unloadSession'
                ? rt.unloadSession({
                    projectId: project.projectId,
                    sessionId: 'sess-A',
                    workspace: `${project.workspace}/`,
                  })
                : rt.close();

          if (mode !== 'runtime.close') {
            // While A's unload is still in flight, openSession(A) must NOT open a second instance early
            await expect(
              rt.openSession({ sessionId: 'sess-A', project, magpie })
            ).rejects.toMatchObject({
              code: expect.stringMatching(/^(SESSION_BUSY|SESSION_ALREADY_LOADED)$/),
            });
          }

          if (holdDispose) {
            await withTimeout(disposeStarted.promise, 5000, 'dispose started');
            releaseDispose.resolve();
          }

          const [resB, resC, resA] = await Promise.all([pB, pC, pA, pTeardown]);
          await flushAsyncQueues();

          expect(wireA, `${mode}/${opKind} wireA`).toBe(0);
          expect(aToolCalls, `${mode}/${opKind} aToolCalls`).toBe(0);
          if (mode === 'runtime.close') {
            expect(wireB, `${mode}/${opKind} wireB`).toBe(0);
            expect(resB).toMatchObject({
              executed: false,
              outcome: 'aborted',
              settled: true,
              cancellationReason: 'runtime_closed',
            });
            expect(resC).toMatchObject({
              executed: false,
              outcome: 'aborted',
              settled: true,
              cancellationReason: 'runtime_closed',
            });
          } else {
            expect(wireB, `${mode}/${opKind} wireB`).toBe(2);
            expect(resB.executed && resB.outcome === 'completed').toBe(true);
            expect(resC.executed && resC.outcome === 'completed').toBe(true);
          }
          expect(resA.outcome).toBe('aborted');
          expect(resA.settled).toBe(true);
          if ('executed' in resA) {
            expect(resA.executed).toBe(false);
            if (!resA.executed) {
              expect(resA.cancellationReason).toBe(
                mode === 'runtime.close' ? 'runtime_closed' : 'session_unloaded'
              );
            }
          } else {
            expect(resA.compacted).toBe(false);
          }

          const aInterrupted = events.filter(
            (e) => e.sessionId === 'sess-A' && e.type === 'session_interrupted'
          );
          expect(aInterrupted).toHaveLength(0);

          const diskIndex = JSON.parse(readFileSync(join(env.dataDir, 'index.json'), 'utf8')) as {
            sessions: Record<
              string,
              { status: string; interruption?: unknown; activeRun?: unknown }
            >;
          };
          expect(diskIndex.sessions['sess-A']?.status).toBe('idle');
          expect(diskIndex.sessions['sess-A']?.interruption).toBeUndefined();
          expect(diskIndex.sessions['sess-A']?.activeRun).toBeUndefined();

          if (mode === 'runtime.close') {
            const rt2 = await createSessionRuntime({ dataDir: env.dataDir });
            runtimes.push(rt2);
            const reopened = await rt2.openSession({ sessionId: 'sess-A', project, magpie });
            expect(reopened.status).toBe('idle');
            const cont = await reopened.send('A:after-close');
            expect(cont.executed && cont.outcome === 'completed').toBe(true);
            await rt2.close();
          } else {
            const reopened = await rt.openSession({ sessionId: 'sess-A', project, magpie });
            expect(reopened.status).toBe('idle');
            const cont = await reopened.send('A:after-unload');
            expect(cont.executed && cont.outcome === 'completed').toBe(true);
            await rt.close();
          }
        } finally {
          await server.close();
        }
      }
    }

    // 2. Positive control: real hung tool inside Host past disposeGracePeriodMs MUST STILL mark interrupted
    const envHung = createIsolatedTestEnv('mini-butty-323-hung-control-');
    cleanups.push(() => envHung.cleanup());
    const hungEntered = createDeferred<void>();
    const releaseHung = createDeferred<void>();
    const hungTool: HostToolDefinition = {
      name: 'hung_control',
      label: 'Hung Control',
      description: 'Hangs past grace period',
      parameters: Type.Object({ op: Type.String() }),
      async execute() {
        hungEntered.resolve();
        await releaseHung.promise;
        return { content: [{ type: 'text', text: 'late' }], details: {} };
      },
    };
    let hungSeq = 0;
    const srvHung = await startMockMagpieServer(async (ctx) => {
      const msgs = (ctx.request.body as { messages?: Array<{ role?: string }> }).messages ?? [];
      if (msgs.at(-1)?.role === 'user') {
        hungSeq += 1;
        await sendWireToolCall(ctx, 'openai-completions', {
          id: `call_hung_${hungSeq}`,
          name: 'hung_control',
          args: { op: 'hang' },
        });
        return;
      }
      await sendWireText(ctx, 'openai-completions', ['never']);
    });
    servers.push(srvHung);

    const rtHung = await createSessionRuntime({ dataDir: envHung.dataDir });
    runtimes.push(rtHung);
    const hungEvents: RuntimeEvent[] = [];
    rtHung.subscribe({}, (ev) => hungEvents.push(ev));

    const sHung = await rtHung.createSession({
      sessionId: 'sess-hung-ctrl',
      project: { projectId: 'proj-hung', workspace: '/virtual/proj-hung' },
      magpie: {
        baseUrl: srvHung.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key-hung',
      },
      tools: [hungTool],
      policy: { allowedTools: ['hung_control'] },
      disposeGracePeriodMs: 30,
    });

    const pHung = sHung.send('trigger-hung', { deliveryId: 'd-hung', runId: 'r-hung' });
    await withTimeout(hungEntered.promise, 5000, 'hung tool entered');
    await sHung.unload();
    releaseHung.resolve();
    await pHung.catch(() => undefined);
    await flushAsyncQueues();

    expect(hungEvents.find((e) => e.type === 'run_settled' && e.runId === 'r-hung')).toMatchObject({
      type: 'run_settled',
      kind: 'prompt',
      deliveryId: 'd-hung',
      executed: true,
      outcome: 'unknown',
      settled: false,
      sessionStatus: 'interrupted',
      interrupted: true,
    });
    expect(
      hungEvents.filter((e) => e.type === 'session_interrupted' && e.runId === 'r-hung')
    ).toHaveLength(1);
    const hungSummary = await rtHung.getSession({
      projectId: 'proj-hung',
      sessionId: 'sess-hung-ctrl',
    });
    expect(hungSummary?.status).toBe('interrupted');
  });

  it('covers executed/settled boundaries across HTTP error, pre-exec write failure, run_started revert write failure, post-host settlement write failure, and single-terminal invariant under withdraw/reject/dedup', async () => {
    const env = createIsolatedTestEnv('mini-butty-323-boundaries-');
    cleanups.push(() => env.cleanup());

    const indexPath = join(env.dataDir, 'index.json');
    const backupPath = join(env.root, 'index.json.bak');
    const slowGate = createDeferred<void>();
    const slowArrived = createDeferred<void>();
    const settleFailGate = createDeferred<void>();
    const settleFailArrived = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const txt = getLastWireUserText(ctx, 'openai-completions');
      if (txt === 'HOST_HTTP_ERROR') {
        ctx.sendJsonError(500, 'synthetic upstream 500');
        return;
      }
      if (txt === 'HOLD_FOR_QUEUE_OPS') {
        slowArrived.resolve();
        await slowGate.promise;
        await sendWireText(ctx, 'openai-completions', ['held-ok']);
        return;
      }
      if (txt === 'POST_HOST_SETTLE_FAIL') {
        settleFailArrived.resolve();
        await settleFailGate.promise;
        await sendWireText(ctx, 'openai-completions', ['post-host-ok']);
        return;
      }
      await sendWireText(ctx, 'openai-completions', [`ok:${txt}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-bound', workspace: '/virtual/proj-bound' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key-bound',
    };

    const session = await rt.createSession({ sessionId: 'sess-bound', project, magpie });
    const events: RuntimeEvent[] = [];
    let abortOnRunStarted = false;
    let blockIndexOnRunStarted = false;

    rt.subscribe({ projectId: project.projectId }, (ev) => {
      events.push(ev);
      if (ev.type === 'run_started' && abortOnRunStarted) {
        abortOnRunStarted = false;
        if (blockIndexOnRunStarted) {
          blockIndexOnRunStarted = false;
          renameSync(indexPath, backupPath);
          mkdirSync(indexPath);
        }
        void session.abort();
      }
    });

    // 1. Format variants (1-char minimal input + CJK/emoji) complete with executed: true
    const rMin = await session.send('x', { deliveryId: 'd-min', runId: 'r-min' });
    const rCjk = await session.send('边界🚀', { deliveryId: 'd-cjk', runId: 'r-cjk' });
    expect(rMin.executed && rMin.outcome === 'completed').toBe(true);
    expect(rCjk.executed && rCjk.outcome === 'completed').toBe(true);

    // 2. Host-entered upstream failure (HTTP 500) -> executed: true, outcome: 'failed', settled: true
    const rHttpErr = await session.send('HOST_HTTP_ERROR', {
      deliveryId: 'd-http-err',
      runId: 'r-http-err',
    });
    expect(rHttpErr.executed).toBe(true);
    expect(rHttpErr.outcome).toBe('failed');
    expect(rHttpErr.settled).toBe(true);
    expect(events.find((e) => e.type === 'run_settled' && e.runId === 'r-http-err')).toMatchObject({
      type: 'run_settled',
      kind: 'prompt',
      deliveryId: 'd-http-err',
      executed: true,
      outcome: 'failed',
      settled: true,
      sessionStatus: 'idle',
      interrupted: false,
    });

    // 3. Pre-exec write failure -> delivery_cancelled(executed: false, outcome: 'failed'), zero run_settled
    renameSync(indexPath, backupPath);
    mkdirSync(indexPath);
    await expect(
      session.send('pre-exec-fail', { deliveryId: 'd-pre-fail', runId: 'r-pre-fail' })
    ).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    rmSync(indexPath, { recursive: true, force: true });
    renameSync(backupPath, indexPath);
    expect(
      events.filter((e) => 'deliveryId' in e && e.deliveryId === 'd-pre-fail').map((e) => e.type)
    ).toEqual(['delivery_cancelled']);

    // 4. Queue withdraw, reject, and deduplicated retry semantics + single-terminal invariant
    const rHeld = await session.deliver('HOLD_FOR_QUEUE_OPS', {
      deliveryId: 'd-held-q',
      runId: 'r-held-q',
    });
    await withTimeout(slowArrived.promise, 5000, 'slow arrived');
    const rWithdraw = await session.deliver('to-withdraw', {
      deliveryId: 'd-w-q',
      runId: 'r-w-q',
    });
    // Dedup retry & busy reject must NOT emit extra events
    const rDup = await session.deliver('to-withdraw', {
      deliveryId: 'd-w-q',
      runId: 'r-w-q',
    });
    expect(rDup.deduplicated).toBe(true);
    await expect(session.deliver('reject-me', { busyPolicy: 'reject' })).rejects.toMatchObject({
      code: 'SESSION_BUSY',
    });
    expect(session.withdrawDelivery('d-w-q')).toMatchObject({
      withdrawn: true,
      status: 'withdrawn',
      reason: 'withdrawn',
    });
    slowGate.resolve();
    await Promise.all([rHeld.result, rWithdraw.result]);

    // 5. run_started abort + revert write failure -> run_settled(executed: false, outcome: 'failed', settled: false, interrupted: true)
    abortOnRunStarted = true;
    blockIndexOnRunStarted = true;
    await expect(
      session.send('revert-write-fail', {
        deliveryId: 'd-revert-fail',
        runId: 'r-revert-fail',
      })
    ).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    rmSync(indexPath, { recursive: true, force: true });
    renameSync(backupPath, indexPath);

    expect(
      events.find((e) => e.type === 'run_settled' && e.runId === 'r-revert-fail')
    ).toMatchObject({
      type: 'run_settled',
      kind: 'prompt',
      deliveryId: 'd-revert-fail',
      executed: false,
      outcome: 'failed',
      settled: false,
      sessionStatus: 'interrupted',
      interrupted: true,
      errorCode: 'WRITE_FAILED',
    });

    // Verify EVERY accepted delivery emitted EXACTLY ONE terminal event
    const acceptedDeliveries = [
      'd-min',
      'd-cjk',
      'd-http-err',
      'd-pre-fail',
      'd-held-q',
      'd-w-q',
      'd-revert-fail',
    ];
    for (const dId of acceptedDeliveries) {
      const terminals = events.filter(
        (e) =>
          (e.type === 'delivery_withdrawn' ||
            e.type === 'delivery_cancelled' ||
            e.type === 'run_settled') &&
          'deliveryId' in e &&
          e.deliveryId === dId
      );
      expect(terminals, `terminal count for ${dId}`).toHaveLength(1);
    }

    // Cleanup interruption cleanly
    await session.resolveInterruption({ strategy: 'acknowledge' });
    expect(session.status).toBe('idle');

    // 6. Post-host settlement write failure -> run_settled(executed: true, outcome: 'failed', settled: false, interrupted: true)
    const pPostHostSettleFail = session.send('POST_HOST_SETTLE_FAIL', {
      deliveryId: 'd-post-settle-fail',
      runId: 'r-post-settle-fail',
    });
    await withTimeout(settleFailArrived.promise, 5000, 'post-host settle fail arrived');
    renameSync(indexPath, backupPath);
    mkdirSync(indexPath);
    settleFailGate.resolve();
    await expect(pPostHostSettleFail).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    rmSync(indexPath, { recursive: true, force: true });
    renameSync(backupPath, indexPath);

    expect(
      events.find((e) => e.type === 'run_settled' && e.runId === 'r-post-settle-fail')
    ).toMatchObject({
      type: 'run_settled',
      kind: 'prompt',
      deliveryId: 'd-post-settle-fail',
      executed: true,
      outcome: 'failed',
      settled: false,
      sessionStatus: 'interrupted',
      interrupted: true,
      errorCode: 'WRITE_FAILED',
    });
    expect(
      events.filter(
        (e) =>
          (e.type === 'delivery_withdrawn' ||
            e.type === 'delivery_cancelled' ||
            e.type === 'run_settled') &&
          'deliveryId' in e &&
          e.deliveryId === 'd-post-settle-fail'
      )
    ).toHaveLength(1);

    await session.resolveInterruption({ strategy: 'acknowledge' });
    expect(session.status).toBe('idle');
    expect(existsSync(indexPath)).toBe(true);
  });
});
