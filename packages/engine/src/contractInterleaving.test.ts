import { Type } from 'typebox';
import { afterEach, describe, expect, it } from 'vitest';
import * as enginePublic from './index.js';
import {
  CATALOG_LOOKUP_TOOL_NAME,
  createCatalogLookupTool,
  createEngineSession,
  createExecutionHostSession,
  createGlossaryLookupTool,
  type EngineEvent,
  type EngineRunResult,
  GLOSSARY_LOOKUP_TOOL_NAME,
  type HostToolDefinition,
  type MagpieApi,
  REDACTED_VALUE,
} from './index.js';
import { type MockMagpieServer, startMockMagpieServer } from './testing/mockMagpieServer.js';
import {
  getLastWireUserText as getLastUserTextForApi,
  getWireToolOutputsSinceLastUser as getToolOutputsFromRequest,
  getWireToolNames,
  isPiSummarizationRequest as isSummarizationRequest,
  sendWireOverflowError as sendOverflowErrorForApi,
  sendWireText as sendTextForApi,
  sendWireToolCall as sendToolCallForApi,
} from './testing/piGatewayAdapter.js';
import {
  createActionRecorder,
  createBarrier,
  createDeferred,
  type Deferred,
  flushAsyncQueues,
  withTimeout,
} from './testing/syncHelpers.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

const FORBIDDEN_ESCAPE_KEYS = [
  'session',
  'agentSession',
  'engineSession',
  'sessionManager',
  'modelRuntime',
  'settingsManager',
  'credentials',
  'apiKey',
  'setActiveToolsByName',
  'rawSession',
  '_session',
] as const;

/**
 * Behavioral encapsulation checker that is invariant to own-property vs prototype-method
 * refactoring while strictly rejecting any escape hatch to raw Pi session, runtime,
 * credentials, or authorization bypass on own properties, symbols, or prototypes.
 */
function assertNoForbiddenEscapeHatches(handle: object, forbiddenSecrets: readonly string[]): void {
  const forbiddenSet = new Set<string>(FORBIDDEN_ESCAPE_KEYS);

  for (const key of FORBIDDEN_ESCAPE_KEYS) {
    expect(key in handle).toBe(false);
    expect(Reflect.get(handle, key)).toBeUndefined();
  }

  let cursor: object | null = handle;
  while (cursor !== null && cursor !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(cursor)) {
      expect(forbiddenSet.has(key)).toBe(false);
    }
    for (const sym of Object.getOwnPropertySymbols(cursor)) {
      const symDesc = sym.description ?? '';
      for (const forbidden of FORBIDDEN_ESCAPE_KEYS) {
        expect(symDesc.toLowerCase()).not.toContain(forbidden.toLowerCase());
      }
      const symVal = Reflect.get(handle, sym);
      for (const secret of forbiddenSecrets) {
        expect(String(symVal)).not.toContain(secret);
      }
    }
    cursor = Object.getPrototypeOf(cursor) as object | null;
  }

  for (const key of Object.keys(handle)) {
    const val = Reflect.get(handle, key);
    if (typeof val !== 'function') {
      const serialized = typeof val === 'string' ? val : JSON.stringify(val);
      for (const secret of forbiddenSecrets) {
        expect(serialized).not.toContain(secret);
      }
    }
  }
}

function assertSinglePromptTerminalState(
  result: EngineRunResult,
  expectedOutcome: 'completed' | 'aborted' | 'failed'
): void {
  expect(result.outcome).toBe(expectedOutcome);
  expect(result.settled).toBe(true);
  const settledEvents = result.events.filter((e) => e.type === 'session_settled');
  const runEndEvents = result.events.filter((e) => e.type === 'run_end');
  expect(settledEvents).toHaveLength(1);
  expect(runEndEvents).toHaveLength(1);
  if (settledEvents[0]?.type === 'session_settled') {
    expect(settledEvents[0].aborted).toBe(expectedOutcome === 'aborted');
  }
  if (runEndEvents[0]?.type === 'run_end') {
    expect(runEndEvents[0].outcome).toBe(expectedOutcome);
    expect(runEndEvents[0].settled).toBe(true);
  }
}

describe('[Contract / HTTP Behavior] Bounded action interleaving: prompt & compact re-entrancy', () => {
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close();
      }
    }
  });

  it('rejects prompt/compact cross-reentrancy and compact/compact reentrancy cleanly without corrupting in-flight work or leaking locks', async () => {
    const recorder = createActionRecorder();
    let holdPromptGate:
      | { readonly arrived: Deferred<void>; readonly release: Deferred<void> }
      | undefined;
    let holdCompactGate:
      | { readonly arrived: Deferred<void>; readonly release: Deferred<void> }
      | undefined;

    const server = await startMockMagpieServer(async (ctx) => {
      if (isSummarizationRequest(ctx.request)) {
        recorder.record('server', 'summary_req_arrived', `req#${ctx.request.id}`);
        if (holdCompactGate) {
          const gate = holdCompactGate;
          await ctx.sendTextChunks(['## Goal\nInterleaving summary ', 'complete.'], {
            onAfterChunk: async (index) => {
              if (index === 0) {
                gate.arrived.resolve();
                await gate.release.promise;
              }
            },
          });
          return;
        }
        await ctx.sendTextChunks(['## Goal\nQuick summary.']);
        return;
      }

      const raw = JSON.stringify(ctx.request.body);
      recorder.record('server', 'main_req_arrived', `req#${ctx.request.id}`);
      if (raw.includes('HOLD_PROMPT') && holdPromptGate) {
        const gate = holdPromptGate;
        await ctx.sendTextChunks(['held-1-', 'held-2'], {
          onAfterChunk: async (index) => {
            if (index === 0) {
              gate.arrived.resolve();
              await gate.release.promise;
            }
          },
        });
        return;
      }
      await ctx.sendTextChunks([`ack-${'P'.repeat(450)}`]);
    });
    servers.push(server);

    const host = await createExecutionHostSession({
      sessionId: 'contract-reentry-host',
      magpie: {
        baseUrl: server.baseUrl,
        modelId: 'm-reentry',
        apiKey: 'k-reentry',
        contextWindow: 4096,
      },
      compaction: { enabled: false, keepRecentTokens: 80 },
    });

    try {
      // Seed enough history for manual compaction
      await host.prompt(`seed-1 ${'A'.repeat(450)}`);
      await host.prompt(`seed-2 ${'B'.repeat(450)}`);

      // 1. Pre-aborted compact() while idle short-circuits with 0 wire requests and keeps session reusable
      const reqCountBeforePreAbort = server.requests.length;
      const preAborted = new AbortController();
      preAborted.abort();
      recorder.record('host', 'pre_aborted_compact');
      const preCompactRes = await host.compact({ signal: preAborted.signal });
      recorder.assertWithTrace(() => {
        expect(preCompactRes.outcome).toBe('aborted');
        expect(preCompactRes.settled).toBe(true);
        expect(preCompactRes.compacted).toBe(false);
        expect(server.requests.length).toBe(reqCountBeforePreAbort);
        expect(host.isIdle).toBe(true);
      });

      // 2. While prompt() is in-flight, compact() and pre-aborted prompt() MUST reject without disturbing active prompt()
      holdPromptGate = { arrived: createDeferred(), release: createDeferred() };
      recorder.record('host', 'start_held_prompt');
      const activePrompt = host.prompt('HOLD_PROMPT');
      await withTimeout(holdPromptGate.arrived.promise, 5_000, 'held prompt chunk 0', recorder);

      recorder.record('host', 'reenter_compact_during_prompt');
      await expect(host.compact()).rejects.toThrow(/active run or compaction/i);
      recorder.record('host', 'reenter_preaborted_prompt_during_prompt');
      await expect(host.prompt('nope', { signal: preAborted.signal })).rejects.toThrow(
        /active run or compaction/i
      );

      holdPromptGate.release.resolve();
      const finishedPrompt = await withTimeout(activePrompt, 5_000, 'held prompt finish', recorder);
      holdPromptGate = undefined;
      recorder.assertWithTrace(() => {
        assertSinglePromptTerminalState(finishedPrompt, 'completed');
        expect(finishedPrompt.text).toBe('held-1-held-2');
        expect(host.isIdle).toBe(true);
      });

      // 3. While compact() is in-flight, BOTH prompt() and a second compact() MUST reject without corrupting the active compact()
      holdCompactGate = { arrived: createDeferred(), release: createDeferred() };
      recorder.record('host', 'start_held_compact');
      const activeCompact = host.compact();
      await withTimeout(holdCompactGate.arrived.promise, 5_000, 'held compact chunk 0', recorder);

      recorder.record('host', 'reenter_prompt_during_compact');
      await expect(host.prompt('blocked-by-compact')).rejects.toThrow(/active run or compaction/i);
      recorder.record('host', 'reenter_compact_during_compact');
      await expect(host.compact()).rejects.toThrow(/active run or compaction/i);

      holdCompactGate.release.resolve();
      const finishedCompact = await withTimeout(
        activeCompact,
        5_000,
        'held compact finish',
        recorder
      );
      holdCompactGate = undefined;

      recorder.assertWithTrace(() => {
        expect(finishedCompact.outcome).toBe('completed');
        expect(finishedCompact.settled).toBe(true);
        expect(finishedCompact.compacted).toBe(true);
        expect(host.isIdle).toBe(true);
        expect(host.getMessages().filter((m) => m.role === 'compactionSummary')).toHaveLength(1);
      });

      // 4. Session remains reusable after rejected re-entrancy attempts
      const reuse = await host.prompt('post-reentry-ok');
      recorder.assertWithTrace(() => {
        assertSinglePromptTerminalState(reuse, 'completed');
      });

      // 5. Dispose while prompt is active + concurrent compact() attempt -> compact rejects disposed, prompt settles aborted once
      holdPromptGate = { arrived: createDeferred(), release: createDeferred() };
      const disposedRun = host.prompt('HOLD_PROMPT');
      await withTimeout(holdPromptGate.arrived.promise, 5_000, 'dispose held prompt', recorder);
      recorder.record('host', 'dispose_during_prompt');
      const disposePromise = host.dispose();
      await expect(host.compact()).rejects.toThrow(/disposed/i);
      holdPromptGate.release.resolve();

      const [disposeRes, settledDisposedRun] = await withTimeout(
        Promise.all([disposePromise, disposedRun]),
        5_000,
        'dispose + active prompt settle',
        recorder
      );
      recorder.assertWithTrace(() => {
        expect(disposeRes.cleanupErrors).toEqual([]);
        assertSinglePromptTerminalState(settledDisposedRun, 'aborted');
        expect(host.isDisposed).toBe(true);
      });
    } finally {
      await host.dispose();
    }

    // Also verify raw EngineSession enforces symmetric prompt <-> compact re-entrancy locking
    const engine = await createEngineSession({
      sessionId: 'contract-reentry-engine',
      magpie: {
        baseUrl: server.baseUrl,
        modelId: 'm-reentry-eng',
        apiKey: 'k-reentry-eng',
        contextWindow: 4096,
      },
      compaction: { enabled: false, keepRecentTokens: 80 },
    });
    try {
      await engine.prompt(`eng-seed-1 ${'C'.repeat(450)}`);
      await engine.prompt(`eng-seed-2 ${'D'.repeat(450)}`);
      holdCompactGate = { arrived: createDeferred(), release: createDeferred() };
      const engCompact = engine.compact();
      await withTimeout(holdCompactGate.arrived.promise, 5_000, 'engine compact chunk 0', recorder);
      await expect(engine.prompt('blocked-engine-prompt')).rejects.toThrow(/active run/i);
      await expect(engine.compact()).rejects.toThrow(/active run or compaction/i);
      holdCompactGate.release.resolve();
      const engCompactRes = await engCompact;
      expect(engCompactRes.outcome).toBe('completed');
      expect(engCompactRes.compacted).toBe(true);
    } finally {
      engine.dispose();
    }
  });
});

describe('[Contract / HTTP Behavior] Mid-compaction & mid-overflow abort/dispose with late server responses', () => {
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close();
      }
    }
  });

  for (const api of PROTOCOLS) {
    it(`(${api}): abort and dispose mid-overflow-recovery suppress retry, never re-execute completed tool, ignore late responses, and preserve reusable vs disposed state`, async () => {
      const recorder = createActionRecorder();
      let toolExecCount = 0;
      let overflowTriggered = 0;
      let summaryArrived = createDeferred<void>();
      let releaseLateSummary = createDeferred<void>();

      const server = await startMockMagpieServer(async (ctx) => {
        if (isSummarizationRequest(ctx.request)) {
          recorder.record('server', 'overflow_summary_arrived', `req#${ctx.request.id}`);
          await sendTextForApi(ctx, api, ['## Goal\nFirst chunk ', 'LATE_RESPONSE_AFTER_ABORT'], {
            onAfterChunk: async (index) => {
              if (index === 0) {
                summaryArrived.resolve();
                // Park until the test has triggered abort/dispose AND explicitly releases a late chunk attempt!
                await releaseLateSummary.promise;
                recorder.record(
                  'server',
                  'late_summary_chunk_attempted',
                  `aborted=${String(ctx.isAborted())}`
                );
              }
            },
          });
          return;
        }

        const lastUser = getLastUserTextForApi(ctx, api);
        const toolOutputs = getToolOutputsFromRequest(ctx, api);
        recorder.record(
          'server',
          'main_req_arrived',
          `req#${ctx.request.id},toolOutputs=${toolOutputs.length}`
        );

        if (lastUser.includes('TRIGGER_OVERFLOW')) {
          if (toolOutputs.length === 0) {
            await sendToolCallForApi(ctx, api, {
              id: `call_ovf_${api}_${ctx.request.id}`,
              name: 'counted_probe',
              args: { step: 'once' },
            });
            return;
          }
          overflowTriggered += 1;
          await sendOverflowErrorForApi(ctx, api);
          return;
        }

        await sendTextForApi(ctx, api, [`ok-${'W'.repeat(500)}`]);
      });
      servers.push(server);

      const probeTool: HostToolDefinition = {
        name: 'counted_probe',
        label: 'Counted Probe',
        description: 'Tracks exact underlying executions',
        parameters: Type.Object({ step: Type.String() }),
        async execute() {
          toolExecCount += 1;
          recorder.record('tool', 'execute', `count=${toolExecCount}`);
          return {
            content: [{ type: 'text', text: `probe-out-${'T'.repeat(700)}` }],
            details: {},
          };
        },
      };

      // Case A: Mid-overflow abort via AbortSignal -> no retry, no committed summary, reusable session!
      const hostAbort = await createExecutionHostSession({
        sessionId: `ovf-abort-${api}`,
        magpie: {
          api,
          baseUrl: server.baseUrl,
          modelId: 'm-ovf',
          apiKey: 'k-ovf',
          contextWindow: 4096,
        },
        tools: [probeTool],
        policy: { allowedTools: ['counted_probe'] },
        compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 120 },
      });

      try {
        await hostAbort.prompt(`warmup ${'A'.repeat(700)}`);
        const reqsBeforeOverflow = server.requests.length;
        const ac = new AbortController();
        const observedEvents: EngineEvent[] = [];
        recorder.record('hostAbort', 'prompt_start');
        const runPromise = hostAbort.prompt(`TRIGGER_OVERFLOW ${'B'.repeat(500)}`, {
          signal: ac.signal,
          onEvent: (ev) => {
            observedEvents.push(ev);
            if (ev.type === 'compaction_start') {
              recorder.record('hostAbort', 'compaction_start', ev.reason);
            }
          },
        });

        await withTimeout(
          summaryArrived.promise,
          5_000,
          'overflow summary request arrival',
          recorder
        );
        recorder.record('hostAbort', 'signal_abort');
        ac.abort();
        // Attempt late server response right after abort!
        releaseLateSummary.resolve();

        const resAbort = await withTimeout(runPromise, 5_000, 'aborted overflow settle', recorder);
        const runReqs = server.requests.slice(reqsBeforeOverflow);
        const mainReqs = runReqs.filter((r) => !isSummarizationRequest(r));
        const sumReqs = runReqs.filter(isSummarizationRequest);

        recorder.assertWithTrace(() => {
          // Verify target branch was genuinely exercised
          expect(overflowTriggered).toBe(1);
          expect(sumReqs.length).toBeGreaterThanOrEqual(1);
          expect(
            observedEvents.some((e) => e.type === 'compaction_start' && e.reason === 'overflow')
          ).toBe(true);
          // Exactly one terminal state, aborted, never completed
          assertSinglePromptTerminalState(resAbort, 'aborted');
          // Main requests: exactly 2 (initial tool call + overflowed tool backfill); ZERO post-abort retry request!
          expect(mainReqs).toHaveLength(2);
          // Completed tool ran EXACTLY ONCE (never re-executed)
          expect(toolExecCount).toBe(1);
          // No partial/late compactionSummary committed
          expect(hostAbort.getMessages().some((m) => m.role === 'compactionSummary')).toBe(false);
          expect(hostAbort.isIdle).toBe(true);
          expect(hostAbort.isDisposed).toBe(false);
        });

        // Reusable after abort!
        const reuseRes = await hostAbort.prompt('reusable-after-overflow-abort');
        recorder.assertWithTrace(() => {
          assertSinglePromptTerminalState(reuseRes, 'completed');
          expect(reuseRes.text).toContain('ok-');
        });
      } finally {
        await hostAbort.dispose();
      }

      // Case B: Mid-overflow dispose() -> no retry, no committed summary, cleanup once, permanently disposed!
      summaryArrived = createDeferred<void>();
      releaseLateSummary = createDeferred<void>();
      const cleanupCalls: string[] = [];
      const hostDispose = await createExecutionHostSession({
        sessionId: `ovf-dispose-${api}`,
        magpie: {
          api,
          baseUrl: server.baseUrl,
          modelId: 'm-ovf-d',
          apiKey: 'k-ovf',
          contextWindow: 4096,
        },
        tools: [
          {
            tool: probeTool,
            dispose: () => {
              cleanupCalls.push('counted_probe');
            },
          },
        ],
        policy: { allowedTools: ['counted_probe'] },
        compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 120 },
      });

      await hostDispose.prompt(`warmup ${'C'.repeat(700)}`);
      const reqsBeforeDisposeRun = server.requests.length;
      const disposeRunPromise = hostDispose.prompt(`TRIGGER_OVERFLOW ${'D'.repeat(500)}`);
      await withTimeout(
        summaryArrived.promise,
        5_000,
        'dispose overflow summary arrival',
        recorder
      );

      recorder.record('hostDispose', 'dispose_called');
      const disposePromise = hostDispose.dispose();
      releaseLateSummary.resolve();

      const [disposeRes, resDisposed] = await withTimeout(
        Promise.all([disposePromise, disposeRunPromise]),
        5_000,
        'dispose during overflow settle',
        recorder
      );
      const disposeRunReqs = server.requests.slice(reqsBeforeDisposeRun);
      const disposeMainReqs = disposeRunReqs.filter((r) => !isSummarizationRequest(r));

      recorder.assertWithTrace(() => {
        expect(disposeRes.cleanupErrors).toEqual([]);
        expect(cleanupCalls).toEqual(['counted_probe']);
        assertSinglePromptTerminalState(resDisposed, 'aborted');
        // Exactly 2 main requests (tool call + overflowed backfill); ZERO retry after dispose!
        expect(disposeMainReqs).toHaveLength(2);
        expect(toolExecCount).toBe(2); // 1 from Case A + 1 from Case B
        expect(hostDispose.isDisposed).toBe(true);
        expect(hostDispose.getMessages().some((m) => m.role === 'compactionSummary')).toBe(false);
      });
      await expect(hostDispose.prompt('no-resurrection')).rejects.toThrow(/disposed/i);
      await expect(hostDispose.compact()).rejects.toThrow(/disposed/i);
    });
  }

  it('aborts and disposes midway through threshold auto-compaction and post-overflow retry without false completion or extra retries', async () => {
    const recorder = createActionRecorder();
    let mode: 'threshold_abort' | 'threshold_dispose' | 'retry_abort' = 'threshold_abort';
    let gateArrived = createDeferred<void>();
    let releaseLate = createDeferred<void>();
    let mainTurnIndex = 0;
    let overflowSent = false;
    let toolExecs = 0;

    const server = await startMockMagpieServer(async (ctx) => {
      if (isSummarizationRequest(ctx.request)) {
        recorder.record('server', 'summary_req', mode);
        if (mode === 'threshold_abort' || mode === 'threshold_dispose') {
          await ctx.sendTextChunks(['## Goal\nThreshold partial ', 'LATE_THRESHOLD_CHUNK'], {
            onAfterChunk: async (index) => {
              if (index === 0) {
                gateArrived.resolve();
                await releaseLate.promise;
              }
            },
          });
          return;
        }
        await ctx.sendTextChunks(['## Goal\nOverflow summary completed.']);
        return;
      }

      const raw = JSON.stringify(ctx.request.body);
      const toolOutputs = getToolOutputsFromRequest(ctx, 'openai-completions');
      mainTurnIndex += 1;
      recorder.record('server', 'main_req', `mode=${mode},turn=${mainTurnIndex}`);

      if (
        mode === 'retry_abort' &&
        (raw.includes('RETRY_ABORT_RUN') || raw.includes('Overflow summary completed.'))
      ) {
        if (toolOutputs.length === 0) {
          await ctx.sendToolCall({
            id: 'call_retry_abort_1',
            name: 'retry_probe',
            argumentsJson: '{"k":"v"}',
          });
          return;
        }
        if (!overflowSent) {
          overflowSent = true;
          await sendOverflowErrorForApi(ctx, 'openai-completions');
          return;
        }
        // Post-overflow retry main turn: park on chunk 0 so test aborts right inside the retry turn!
        await ctx.sendTextChunks(['retry-partial-', 'LATE_RETRY_CHUNK'], {
          onAfterChunk: async (index) => {
            if (index === 0) {
              gateArrived.resolve();
              await releaseLate.promise;
            }
          },
        });
        return;
      }

      if (raw.includes('CROSS_THRESHOLD')) {
        await ctx.sendTextChunks([`main-done-${'M'.repeat(400)}`], {
          usage: { prompt_tokens: 3100, completion_tokens: 100, total_tokens: 3200 },
        });
        return;
      }

      await ctx.sendTextChunks([`warmup-${'W'.repeat(400)}`], {
        usage: { prompt_tokens: 200, completion_tokens: 80, total_tokens: 280 },
      });
    });
    servers.push(server);

    const retryTool: HostToolDefinition = {
      name: 'retry_probe',
      label: 'Retry Probe',
      description: 'Counts executions during overflow retry abort',
      parameters: Type.Object({ k: Type.String() }),
      async execute() {
        toolExecs += 1;
        return { content: [{ type: 'text', text: `retry-tool-${'R'.repeat(700)}` }], details: {} };
      },
    };

    // 1. Threshold auto-compaction aborted via host.abort() -> NOT falsely completed, no committed summary, reusable!
    const hostThresh = await createExecutionHostSession({
      sessionId: 'thresh-abort-sess',
      magpie: { baseUrl: server.baseUrl, modelId: 'm-th', apiKey: 'k-th', contextWindow: 4096 },
      compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 120 },
    });
    try {
      await hostThresh.prompt(`w1 ${'A'.repeat(600)}`);
      const runP = hostThresh.prompt(`CROSS_THRESHOLD ${'B'.repeat(600)}`);
      await withTimeout(gateArrived.promise, 5_000, 'threshold summary arrival', recorder);
      const abortP = hostThresh.abort();
      releaseLate.resolve();
      const [, res] = await withTimeout(
        Promise.all([abortP, runP]),
        5_000,
        'threshold abort settle',
        recorder
      );
      recorder.assertWithTrace(() => {
        assertSinglePromptTerminalState(res, 'aborted');
        expect(res.compactions).toHaveLength(1);
        expect(res.compactions?.[0]?.reason).toBe('threshold');
        expect(res.compactions?.[0]?.outcome).toBe('aborted');
        expect(hostThresh.getMessages().some((m) => m.role === 'compactionSummary')).toBe(false);
        expect(hostThresh.isIdle).toBe(true);
      });
      const afterReuse = await hostThresh.prompt('normal-after-threshold-abort');
      assertSinglePromptTerminalState(afterReuse, 'completed');
    } finally {
      await hostThresh.dispose();
    }

    // 2. Threshold auto-compaction disposed mid-flight -> aborted, permanently disposed!
    mode = 'threshold_dispose';
    gateArrived = createDeferred<void>();
    releaseLate = createDeferred<void>();
    const hostThreshDisp = await createExecutionHostSession({
      sessionId: 'thresh-dispose-sess',
      magpie: { baseUrl: server.baseUrl, modelId: 'm-th-d', apiKey: 'k-th', contextWindow: 4096 },
      compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 120 },
    });
    await hostThreshDisp.prompt(`w1 ${'A'.repeat(600)}`);
    const dispRunP = hostThreshDisp.prompt(`CROSS_THRESHOLD ${'B'.repeat(600)}`);
    await withTimeout(gateArrived.promise, 5_000, 'threshold dispose summary arrival', recorder);
    const dispP = hostThreshDisp.dispose();
    releaseLate.resolve();
    const [, resDisp] = await withTimeout(
      Promise.all([dispP, dispRunP]),
      5_000,
      'threshold dispose settle',
      recorder
    );
    recorder.assertWithTrace(() => {
      assertSinglePromptTerminalState(resDisp, 'aborted');
      expect(hostThreshDisp.isDisposed).toBe(true);
      expect(hostThreshDisp.getMessages().some((m) => m.role === 'compactionSummary')).toBe(false);
    });
    await expect(hostThreshDisp.prompt('never')).rejects.toThrow(/disposed/i);

    // 3. Abort midway through post-overflow retry turn -> tool ran once, NO second retry, reusable!
    mode = 'retry_abort';
    gateArrived = createDeferred<void>();
    releaseLate = createDeferred<void>();
    const hostRetryAbort = await createExecutionHostSession({
      sessionId: 'retry-abort-sess',
      magpie: { baseUrl: server.baseUrl, modelId: 'm-ra', apiKey: 'k-ra', contextWindow: 4096 },
      tools: [retryTool],
      policy: { allowedTools: ['retry_probe'] },
      compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 120 },
    });
    try {
      await hostRetryAbort.prompt(`w1 ${'X'.repeat(700)}`);
      const reqsBefore = server.requests.length;
      const ac = new AbortController();
      const retryRunP = hostRetryAbort.prompt(`RETRY_ABORT_RUN ${'Y'.repeat(500)}`, {
        signal: ac.signal,
      });
      await withTimeout(gateArrived.promise, 5_000, 'post-overflow retry chunk 0', recorder);
      ac.abort();
      releaseLate.resolve();
      const retryRes = await withTimeout(retryRunP, 5_000, 'post-overflow retry abort', recorder);
      const retryMainReqs = server.requests
        .slice(reqsBefore)
        .filter((r) => !isSummarizationRequest(r));
      recorder.assertWithTrace(() => {
        assertSinglePromptTerminalState(retryRes, 'aborted');
        expect(toolExecs).toBe(1);
        // 3 main requests total: initial tool call + overflowed backfill + 1 aborted retry (NO 2nd retry!)
        expect(retryMainReqs).toHaveLength(3);
        expect(hostRetryAbort.isIdle).toBe(true);
      });
      const postReuse = await hostRetryAbort.prompt('ok-after-retry-abort');
      assertSinglePromptTerminalState(postReuse, 'completed');
    } finally {
      await hostRetryAbort.dispose();
    }
  });
});

describe('[Contract / HTTP Behavior] Concurrent multi-session isolation with async auth faults, revocation persistence, compaction, cache stats, and transientContext', () => {
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close();
      }
    }
  });

  it('isolates 3 concurrent hosts sharing frozen tools across async policy throw/malformed-decision, mid-auth revoke & dispose, compaction, transientContext, and inputCache', async () => {
    const recorder = createActionRecorder();
    const allThreeInFlight = createBarrier(3);
    const bAuthEntered = createDeferred<void>();
    const releaseBAuth = createDeferred<void>();
    const execLog: string[] = [];

    const baseCatalog = createCatalogLookupTool();
    const sharedFrozenTool: HostToolDefinition = Object.freeze({
      ...baseCatalog,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        execLog.push(`${toolCallId}:${String((params as { id?: string }).id ?? '')}`);
        return baseCatalog.execute(toolCallId, params, signal, onUpdate, ctx);
      },
    });

    const server = await startMockMagpieServer(async (ctx) => {
      if (isSummarizationRequest(ctx.request)) {
        // Summarizer emits cached_tokens: 0 to prove it never pollutes C's main inputCache!
        await ctx.sendTextChunks(['## Goal\nSession C summary checkpoint.'], {
          usage: { prompt_tokens: 140, completion_tokens: 25, total_tokens: 165, cached_tokens: 0 },
        });
        return;
      }

      const sid = ctx.request.sessionHeader ?? '';
      const lastUser = getLastUserTextForApi(ctx, 'openai-completions');
      const toolOutputs = getToolOutputsFromRequest(ctx, 'openai-completions');

      if (lastUser.includes('CONC_START') && toolOutputs.length === 0) {
        recorder.record('server', 'conc_barrier_arrive', sid);
        await allThreeInFlight.arrive();
        await ctx.sendToolCall({
          id: `call_${sid}_1`,
          name: CATALOG_LOOKUP_TOOL_NAME,
          argumentsJson: JSON.stringify({
            id: sid === 'conc-C' ? 'MB-001' : `SECRET_ARG_${sid}_999`,
          }),
          usage:
            sid === 'conc-C'
              ? {
                  prompt_tokens: 1000,
                  completion_tokens: 40,
                  total_tokens: 1040,
                  cached_tokens: 800,
                }
              : { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220, cached_tokens: 0 },
        });
        return;
      }

      if (lastUser.includes('A_MALFORMED_POLICY') && toolOutputs.length === 0) {
        await ctx.sendToolCall({
          id: 'call_A_malformed',
          name: CATALOG_LOOKUP_TOOL_NAME,
          argumentsJson: JSON.stringify({ id: 'SECRET_A_MALFORMED_888' }),
        });
        return;
      }

      if (lastUser.includes('A_UNSAFE_CODE') && toolOutputs.length === 0) {
        await ctx.sendToolCall({
          id: 'call_A_unsafe',
          name: CATALOG_LOOKUP_TOOL_NAME,
          argumentsJson: JSON.stringify({ id: 'SECRET_A_UNSAFE_777' }),
        });
        return;
      }

      if (sid === 'conc-C' && toolOutputs.length >= 1) {
        await ctx.sendTextChunks([`C-DONE-${'C'.repeat(400)}`], {
          usage: {
            prompt_tokens: 3000,
            completion_tokens: 120,
            total_tokens: 3120,
            cached_tokens: 2400,
          },
        });
        return;
      }

      await ctx.sendTextChunks(
        [`done-${sid}:${toolOutputs[toolOutputs.length - 1]?.slice(0, 60) ?? 'plain'}`],
        {
          usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 },
        }
      );
    });
    servers.push(server);

    let modeA: 'async_throw' | 'malformed' | 'unsafe_code' = 'async_throw';
    const [hostA, hostB, hostC] = await Promise.all([
      createExecutionHostSession({
        sessionId: 'conc-A',
        magpie: { baseUrl: server.baseUrl, modelId: 'm-conc', apiKey: 'k-A', contextWindow: 4096 },
        tools: [sharedFrozenTool],
        policy: {
          allowedTools: [CATALOG_LOOKUP_TOOL_NAME],
          authorize: async () => {
            if (modeA === 'async_throw') {
              throw new Error('async auth crash SECRET_ARG_conc-A_999');
            }
            if (modeA === 'malformed') {
              return { allowed: 'yes' } as unknown as { allowed: boolean };
            }
            return { allowed: false, code: 'unsafe code SECRET_A_UNSAFE_777' };
          },
        },
      }),
      createExecutionHostSession({
        sessionId: 'conc-B',
        magpie: { baseUrl: server.baseUrl, modelId: 'm-conc', apiKey: 'k-B', contextWindow: 4096 },
        tools: [sharedFrozenTool],
        policy: {
          allowedTools: [CATALOG_LOOKUP_TOOL_NAME],
          authorize: async () => {
            bAuthEntered.resolve();
            await releaseBAuth.promise;
            return { allowed: true };
          },
        },
      }),
      createExecutionHostSession({
        sessionId: 'conc-C',
        magpie: { baseUrl: server.baseUrl, modelId: 'm-conc', apiKey: 'k-C', contextWindow: 4096 },
        tools: [sharedFrozenTool],
        policy: {
          allowedTools: [CATALOG_LOOKUP_TOOL_NAME],
          authorize: () => ({ allowed: true }),
        },
        compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 120 },
      }),
    ]);

    try {
      // Seed C so its concurrent turn triggers real threshold auto-compaction
      await hostC.prompt(`C-warmup ${'Q'.repeat(600)}`);

      const pA = hostA.prompt('CONC_START A', { transientContext: 'TRANSIENT_ONLY_A_111' });
      const pB = hostB.prompt('CONC_START B', { transientContext: 'TRANSIENT_ONLY_B_222' });
      const pC = hostC.prompt(`CONC_START C ${'R'.repeat(500)}`, {
        transientContext: 'TRANSIENT_ONLY_C_333',
      });

      await withTimeout(bAuthEntered.promise, 5_000, 'session B async authorize entry', recorder);
      // Revoke B's tool while B is awaiting async authorize -> A and C MUST remain unaffected!
      expect(hostB.revokeTool(CATALOG_LOOKUP_TOOL_NAME)).toBe(true);
      releaseBAuth.resolve();

      const [resA, resB, resC] = await withTimeout(
        Promise.all([pA, pB, pC]),
        10_000,
        '3 concurrent hosts settle',
        recorder
      );

      recorder.assertWithTrace(() => {
        // Only C actually executed the shared frozen tool!
        expect(execLog).toEqual(['call_conc-C_1:MB-001']);

        // A: async authorize rejection -> fail-closed POLICY_ERROR, zero secret leakage
        assertSinglePromptTerminalState(resA, 'completed');
        expect(resA.toolCalls[0]?.isError).toBe(true);
        expect(resA.toolCalls[0]?.resultText).toContain('POLICY_ERROR');
        expect(resA.toolCalls[0]?.resultText).not.toContain('SECRET_ARG_conc-A_999');
        expect(hostA.isToolGranted(CATALOG_LOOKUP_TOOL_NAME)).toBe(true);

        // B: revoked mid-async-auth -> TOOL_REVOKED, zero secret leakage, tool removed from grants
        assertSinglePromptTerminalState(resB, 'completed');
        expect(resB.toolCalls[0]?.isError).toBe(true);
        expect(resB.toolCalls[0]?.resultText).toContain('TOOL_REVOKED');
        expect(resB.toolCalls[0]?.resultText).not.toContain('SECRET_ARG_conc-B_999');
        expect(hostB.getGrantedTools()).toEqual([]);

        // C: completed + threshold auto-compacted + unpolluted inputCache = (800+2400)/(1000+3000) = 0.8!
        const sumReqsC = server.requests.filter(isSummarizationRequest);
        expect(sumReqsC.length).toBeGreaterThanOrEqual(1);
        assertSinglePromptTerminalState(resC, 'completed');
        expect(resC.compactions).toHaveLength(1);
        expect(resC.compactions?.[0]?.reason).toBe('threshold');
        expect(resC.compactions?.[0]?.outcome).toBe('completed');
        expect(resC.compactionUsage?.totalTokens).toBe(sumReqsC.length * 165);
        expect(resC.inputCache).toMatchObject({
          status: 'measured',
          complete: true,
          cacheReadTokens: 3200,
          totalInputTokens: 4000,
          hitRate: 0.8,
        });
        expect(hostC.isToolGranted(CATALOG_LOOKUP_TOOL_NAME)).toBe(true);
        expect(JSON.stringify(hostC.getMessages())).not.toContain('TRANSIENT_ONLY_C_333');
        expect(JSON.stringify(hostC.getMessages())).not.toContain('TRANSIENT_ONLY_A_111');
        expect(JSON.stringify(hostC.getMessages())).not.toContain('TRANSIENT_ONLY_B_222');
      });

      // Verify wire transientContext isolation & B's subsequent request drops top-level tool declarations
      const bNextIdx = server.requests.length;
      await hostB.prompt('after-revoke-b');
      expect(server.requests[bNextIdx]?.body.tools).toBeUndefined();

      for (const req of server.requests) {
        const text = JSON.stringify(req.body);
        if (req.sessionHeader === 'conc-A') {
          expect(text).not.toContain('TRANSIENT_ONLY_B_222');
          expect(text).not.toContain('TRANSIENT_ONLY_C_333');
        }
        if (req.sessionHeader === 'conc-B') {
          expect(text).not.toContain('TRANSIENT_ONLY_A_111');
          expect(text).not.toContain('TRANSIENT_ONLY_C_333');
        }
        if (req.sessionHeader === 'conc-C') {
          expect(text).not.toContain('TRANSIENT_ONLY_A_111');
          expect(text).not.toContain('TRANSIENT_ONLY_B_222');
        }
        if (isSummarizationRequest(req)) {
          expect(text).not.toContain('TRANSIENT_ONLY_C_333');
        }
      }

      // Verify A handles malformed policy decision and unsafe deny code fail-closed with 0 executions
      modeA = 'malformed';
      const rMalformed = await hostA.prompt('A_MALFORMED_POLICY');
      expect(rMalformed.toolCalls[0]?.isError).toBe(true);
      expect(rMalformed.toolCalls[0]?.resultText).toContain('POLICY_DENIED');
      expect(rMalformed.toolCalls[0]?.resultText).not.toContain('SECRET_A_MALFORMED_888');

      modeA = 'unsafe_code';
      const rUnsafe = await hostA.prompt('A_UNSAFE_CODE');
      expect(rUnsafe.toolCalls[0]?.isError).toBe(true);
      expect(rUnsafe.toolCalls[0]?.resultText).toContain('POLICY_DENIED');
      expect(rUnsafe.toolCalls[0]?.resultText).not.toContain('SECRET_A_UNSAFE_777');
      expect(execLog).toEqual(['call_conc-C_1:MB-001']);
    } finally {
      await Promise.all([hostA.dispose(), hostB.dispose(), hostC.dispose()]);
    }

    // Dedicated check: dispose() while async authorize is pending -> aborts immediately, 0 tool executions, cleanup runs once
    const hangAuthEntered = createDeferred<void>();
    const hangExecSpy: string[] = [];
    const hangCleanup: string[] = [];
    const hangHost = await createExecutionHostSession({
      sessionId: 'dispose-during-async-auth',
      magpie: { baseUrl: server.baseUrl, modelId: 'm-hang', apiKey: 'k-hang' },
      tools: [
        {
          tool: {
            ...baseCatalog,
            async execute(id, params, signal, onUpdate, ctx) {
              hangExecSpy.push(id);
              return baseCatalog.execute(id, params, signal, onUpdate, ctx);
            },
          },
          dispose: () => {
            hangCleanup.push('catalog');
          },
        },
      ],
      policy: {
        allowedTools: [CATALOG_LOOKUP_TOOL_NAME],
        authorize: async () => {
          hangAuthEntered.resolve();
          return await new Promise(() => {
            // Never resolves; dispose must abort immediately
          });
        },
      },
    });

    const hangRun = hangHost.prompt('A_MALFORMED_POLICY');
    await withTimeout(hangAuthEntered.promise, 5_000, 'hang auth entry');
    const [hangDisposeRes, hangRunRes] = await withTimeout(
      Promise.all([hangHost.dispose(), hangRun]),
      5_000,
      'dispose during hanging async auth'
    );
    expect(hangDisposeRes.cleanupErrors).toEqual([]);
    expect(hangCleanup).toEqual(['catalog']);
    expect(hangExecSpy).toEqual([]);
    assertSinglePromptTerminalState(hangRunRes, 'aborted');
    expect(hangHost.isDisposed).toBe(true);
  });

  for (const api of PROTOCOLS) {
    it(`(${api}): enforces summary redaction positive/negative controls, revocation persistence across threshold+manual compactions, and compact() observer fault/snapshot isolation`, async () => {
      const SECRET_BUILTIN = 'NEG_BUILTIN_APIKEY_771';
      const SECRET_TOOL_PARAM = 'NEG_TOOL_SENSITIVE_772';
      const SECRET_SESSION_PARAM = 'NEG_SESSION_SENSITIVE_773';
      const SECRET_NESTED = 'NEG_NESTED_CLIENT_SECRET_774';
      const OPAQUE_REDACT_ALL = 'NEG_OPAQUE_UNLISTED_775';
      const TRANSIENT_SECRET = 'NEG_TRANSIENT_MARKER_776';
      const POS_OBSERVABLE_TOP = 'POS_OBS_TOP_101';
      const POS_OBSERVABLE_NESTED = 'POS_OBS_NESTED_102';
      const POS_PROSE = 'POS_ORDINARY_DOMAIN_NOTE_103';
      // Unique positive marker emitted ONLY by compaction #1 (never in user/tool/assistant text)
      // to verify compaction #2 carries prior summary forward without coupling to Pi XML tags.
      const SUMMARY_ONE_CARRYOVER_MARKER = `POS_SUMMARY_ONE_UNIQUE_CARRYOVER_${api}_701`;

      const rawReceivedArgs: unknown[] = [];
      let toolCallsExecuted = 0;
      let compactionRound = 1;

      const server = await startMockMagpieServer(async (ctx) => {
        if (isSummarizationRequest(ctx.request)) {
          const carryoverTag = compactionRound === 1 ? ` ${SUMMARY_ONE_CARRYOVER_MARKER}` : '';
          // Deliberately echo known secrets in summarizer output to test post-summary scrubbing
          await sendTextForApi(
            ctx,
            api,
            [
              `## Goal\nKept ${POS_OBSERVABLE_TOP} ${POS_OBSERVABLE_NESTED} ${POS_PROSE}${carryoverTag} leaked=${SECRET_BUILTIN},${SECRET_TOOL_PARAM},${SECRET_SESSION_PARAM},${SECRET_NESTED}`,
            ],
            {
              usage: {
                prompt_tokens: 110,
                completion_tokens: 20,
                total_tokens: 130,
                cached_tokens: 0,
              },
            }
          );
          return;
        }

        const lastUser = getLastUserTextForApi(ctx, api);
        const toolOutputs = getToolOutputsFromRequest(ctx, api);

        if (lastUser.includes('RUN_POS_NEG_TOOL') && toolOutputs.length === 0) {
          await sendToolCallForApi(ctx, api, {
            id: `call_pn_${api}_1`,
            name: 'audit_record',
            args: {
              publicId: POS_OBSERVABLE_TOP,
              meta: {
                region: POS_OBSERVABLE_NESTED,
                client_secret: SECRET_NESTED,
              },
              opaqueField: OPAQUE_REDACT_ALL,
              apiKey: SECRET_BUILTIN,
              customHidden: SECRET_TOOL_PARAM,
              globalHidden: SECRET_SESSION_PARAM,
            },
            usage: {
              prompt_tokens: 500,
              completion_tokens: 30,
              total_tokens: 530,
              cached_tokens: 250,
            },
          });
          return;
        }

        if (lastUser.includes('RECALL_REVOKED_AFTER_COMPACTIONS') && toolOutputs.length === 0) {
          await sendToolCallForApi(ctx, api, {
            id: `call_revoked_${api}_2`,
            name: 'audit_record',
            args: {
              publicId: 'SHOULD_NOT_RUN',
              meta: { region: 'x', client_secret: 'y' },
              opaqueField: 'z',
              apiKey: 'k',
              customHidden: 'c',
              globalHidden: 'g',
            },
          });
          return;
        }

        if (lastUser.includes('TRIGGER_THRESHOLD_AFTER_REVOKE')) {
          await sendTextForApi(ctx, api, [`thresh-done-${'T'.repeat(400)}`], {
            usage: {
              prompt_tokens: 3150,
              completion_tokens: 100,
              total_tokens: 3250,
              cached_tokens: 2520,
            },
          });
          return;
        }

        await sendTextForApi(ctx, api, [`ok ${POS_PROSE} ${'M'.repeat(400)}`], {
          usage: {
            prompt_tokens: 400,
            completion_tokens: 30,
            total_tokens: 430,
            cached_tokens: 200,
          },
        });
      });
      servers.push(server);

      const auditTool: HostToolDefinition = {
        name: 'audit_record',
        label: 'Audit Record',
        description: 'Tests positive/negative redaction controls',
        parameters: Type.Object({
          publicId: Type.String(),
          meta: Type.Object({
            region: Type.String(),
            client_secret: Type.String(),
          }),
          opaqueField: Type.String(),
          apiKey: Type.String(),
          customHidden: Type.String(),
          globalHidden: Type.String(),
        }),
        async execute(_id, params) {
          toolCallsExecuted += 1;
          rawReceivedArgs.push(params);
          return {
            content: [{ type: 'text', text: `record-ok ${POS_PROSE} ${'Z'.repeat(450)}` }],
            details: {},
          };
        },
      };

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);

      const host = await createExecutionHostSession({
        sessionId: `pos-neg-${api}`,
        magpie: {
          api,
          baseUrl: server.baseUrl,
          modelId: 'm-pn',
          apiKey: 'k-pn',
          contextWindow: 4096,
        },
        tools: [
          {
            tool: auditTool,
            observableArgs: ['publicId', 'meta'],
            sensitiveParams: ['customHidden'],
          },
        ],
        policy: { allowedTools: ['audit_record'] },
        redaction: { mode: 'redact-all', sensitiveParams: ['globalHidden'] },
        compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 120 },
      });

      try {
        await host.prompt(`RUN_POS_NEG_TOOL ${POS_PROSE} ${'U'.repeat(500)}`, {
          transientContext: TRANSIENT_SECRET,
        });

        // Positive control: real execute received untouched raw args!
        expect(toolCallsExecuted).toBe(1);
        expect(rawReceivedArgs[0]).toMatchObject({
          publicId: POS_OBSERVABLE_TOP,
          meta: { region: POS_OBSERVABLE_NESTED, client_secret: SECRET_NESTED },
          opaqueField: OPAQUE_REDACT_ALL,
          apiKey: SECRET_BUILTIN,
          customHidden: SECRET_TOOL_PARAM,
          globalHidden: SECRET_SESSION_PARAM,
        });

        // Revoke BEFORE threshold auto-compaction!
        expect(host.revokeTool('audit_record')).toBe(true);
        const beforeThresholdIdx = server.requests.length;
        const rThresh = await host.prompt(`TRIGGER_THRESHOLD_AFTER_REVOKE ${'V'.repeat(500)}`);
        assertSinglePromptTerminalState(rThresh, 'completed');
        expect(rThresh.compactions).toHaveLength(1);
        expect(rThresh.compactions?.[0]?.reason).toBe('threshold');
        expect(rThresh.compactions?.[0]?.outcome).toBe('completed');
        // Threshold compaction did NOT pollute main inputCache (2520/3150 = 0.8)
        expect(rThresh.inputCache).toMatchObject({
          status: 'measured',
          cacheReadTokens: 2520,
          totalInputTokens: 3150,
          hitRate: 0.8,
        });

        // Inspect outbound threshold summarization request: negative controls absent, positive controls intact!
        const sumReqs1 = server.requests.slice(beforeThresholdIdx).filter(isSummarizationRequest);
        expect(sumReqs1.length).toBeGreaterThanOrEqual(1);
        for (const req of sumReqs1) {
          const text = JSON.stringify(req.body);
          // Negative controls
          expect(text).not.toContain(SECRET_BUILTIN);
          expect(text).not.toContain(SECRET_TOOL_PARAM);
          expect(text).not.toContain(SECRET_SESSION_PARAM);
          expect(text).not.toContain(SECRET_NESTED);
          expect(text).not.toContain(OPAQUE_REDACT_ALL);
          expect(text).not.toContain(TRANSIENT_SECRET);
          // Positive controls
          expect(text).toContain(POS_OBSERVABLE_TOP);
          expect(text).toContain(POS_OBSERVABLE_NESTED);
          expect(text).toContain(POS_PROSE);
        }

        // Committed messages scrubbed of all known secrets while keeping positive controls
        const viewJson = JSON.stringify(host.getMessages());
        expect(viewJson).not.toContain(SECRET_BUILTIN);
        expect(viewJson).not.toContain(SECRET_TOOL_PARAM);
        expect(viewJson).not.toContain(SECRET_SESSION_PARAM);
        expect(viewJson).not.toContain(SECRET_NESTED);
        expect(viewJson).not.toContain(TRANSIENT_SECRET);
        expect(viewJson).toContain(POS_OBSERVABLE_TOP);
        expect(viewJson).toContain(POS_OBSERVABLE_NESTED);
        expect(viewJson).toContain(POS_PROSE);

        // Now run another turn + manual compact() with throwing/mutating observer!
        compactionRound = 2;
        await host.prompt(`post-thresh-1 ${'W'.repeat(500)}`);
        await host.prompt(`post-thresh-2 ${'X'.repeat(500)}`);
        const beforeManualIdx = server.requests.length;
        const cManual = await host.compact({
          onEvent: (ev) => {
            if (ev.type === 'compaction_start') {
              throw new Error('sync observer failure during compact');
            }
            if (ev.type === 'compaction_end') {
              if (ev.usage) {
                ev.usage.totalTokens = 999_999;
              }
              return Promise.reject(
                new Error('async observer rejection during compact')
              ) as unknown as undefined;
            }
          },
        });
        expect(cManual.outcome).toBe('completed');
        expect(cManual.compacted).toBe(true);
        // Snapshot isolation on compact() usage!
        expect(cManual.usage?.totalTokens).toBe(130);
        expect(cManual.summary).not.toContain(SECRET_BUILTIN);
        expect(cManual.summary).not.toContain(SECRET_TOOL_PARAM);
        expect(cManual.summary).not.toContain(SECRET_SESSION_PARAM);
        expect(cManual.summary).not.toContain(SECRET_NESTED);
        expect(cManual.summary).toContain(REDACTED_VALUE);
        expect(cManual.summary).toContain(POS_OBSERVABLE_TOP);

        const sumReqs2 = server.requests.slice(beforeManualIdx).filter(isSummarizationRequest);
        expect(sumReqs2.length).toBeGreaterThanOrEqual(1);
        const joinedSumReqs2 = sumReqs2.map((req) => JSON.stringify(req.body)).join('\n');
        // Behavioral carry-over proof: compaction #2 received summary #1's unique positive marker
        // while keeping all negative-control secrets scrubbed (no coupling to Pi XML tags).
        expect(joinedSumReqs2).toContain(SUMMARY_ONE_CARRYOVER_MARKER);
        for (const req of sumReqs2) {
          const text = JSON.stringify(req.body);
          expect(text).not.toContain(SECRET_BUILTIN);
          expect(text).not.toContain(SECRET_TOOL_PARAM);
          expect(text).not.toContain(SECRET_SESSION_PARAM);
          expect(text).not.toContain(SECRET_NESTED);
        }

        // After BOTH threshold and manual compactions, revoked tool MUST stay absent from wire tools and blocked!
        const beforeRecallIdx = server.requests.length;
        const rRecall = await host.prompt('RECALL_REVOKED_AFTER_COMPACTIONS');
        assertSinglePromptTerminalState(rRecall, 'completed');
        const recallReq = server.requests[beforeRecallIdx];
        expect(recallReq).toBeDefined();
        if (recallReq) {
          expect(getWireToolNames(recallReq)).toEqual([]);
        }
        expect(toolCallsExecuted).toBe(1);
        expect(rRecall.toolCalls[0]?.isError).toBe(true);
        expect(rRecall.toolCalls[0]?.resultText).toContain('[TOOL_REVOKED]');

        await flushAsyncQueues();
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', onUnhandled);
        await host.dispose();
      }
    });
  }
});

describe('[Contract] Public module encapsulation of raw Pi session and runtime internals', () => {
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close();
      }
    }
  });

  it('does not export internal session/guard/redaction plumbing from the public entrypoint and isolates session handles and snapshots', async () => {
    // 1. Public entrypoint must NOT leak internal-only factories or hooks
    const exportedKeys = new Set(Object.keys(enginePublic));
    for (const forbidden of [
      'createEngineSessionInternal',
      'sanitizeCompactionPreparation',
      'sanitizeCompactionResult',
      'buildRedactorConfig',
      'sanitizeEngineMessages',
      'sliceHeadUtf8',
      'sliceTailUtf8',
      'truncateToolOutputText',
      'limitToolResultOutput',
      'resolveToolOutputLimits',
      'formatTransientContext',
      'TRANSIENT_CONTEXT_HEADER',
      'inspectProviderStreamUsage',
      'isDefaultSensitiveArgKey',
      'REDACTED_ERROR_FALLBACK',
      'HOST_TOOL_NAME_PATTERN',
      'isValidHostToolName',
      'validateHostToolName',
    ]) {
      expect(exportedKeys.has(forbidden)).toBe(false);
    }

    const server = await startMockMagpieServer(async (ctx) => {
      await ctx.sendTextChunks(['encap-ok'], {
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, cached_tokens: 50 },
      });
    });
    servers.push(server);

    const engine = await createEngineSession({
      sessionId: 'encap-engine-01',
      customTools: [createCatalogLookupTool()],
      magpie: { baseUrl: server.baseUrl, modelId: 'm-encap', apiKey: 'SECRET_ENCAP_KEY_1' },
    });
    const host = await createExecutionHostSession({
      sessionId: 'encap-host-01',
      tools: [createCatalogLookupTool(), createGlossaryLookupTool()],
      policy: { allowedTools: [CATALOG_LOOKUP_TOOL_NAME] },
      magpie: { baseUrl: server.baseUrl, modelId: 'm-encap', apiKey: 'SECRET_ENCAP_KEY_2' },
    });

    try {
      // 2. Public capabilities are usable regardless of whether methods/getters live on instance or prototype
      expect(engine.sessionId).toBe('encap-engine-01');
      expect(engine.isIdle).toBe(true);
      expect(typeof engine.prompt).toBe('function');
      expect(typeof engine.compact).toBe('function');
      expect(typeof engine.abort).toBe('function');
      expect(typeof engine.deactivateTool).toBe('function');
      expect(typeof engine.deactivateAllTools).toBe('function');
      expect(typeof engine.getContextUsage).toBe('function');
      expect(typeof engine.getMessages).toBe('function');
      expect(typeof engine.dispose).toBe('function');

      expect(host.sessionId).toBe('encap-host-01');
      expect(host.isIdle).toBe(true);
      expect(host.isDisposed).toBe(false);
      expect(typeof host.prompt).toBe('function');
      expect(typeof host.compact).toBe('function');
      expect(typeof host.abort).toBe('function');
      expect(typeof host.getGrantedTools).toBe('function');
      expect(typeof host.isToolGranted).toBe('function');
      expect(typeof host.revokeTool).toBe('function');
      expect(typeof host.revokeAllTools).toBe('function');
      expect(typeof host.getContextUsage).toBe('function');
      expect(typeof host.getMessages).toBe('function');
      expect(typeof host.dispose).toBe('function');

      // 3. No raw Pi objects, API keys, or tool-reactivation handles leaked via own properties, symbols, or prototypes
      assertNoForbiddenEscapeHatches(engine, ['SECRET_ENCAP_KEY_1']);
      assertNoForbiddenEscapeHatches(host, ['SECRET_ENCAP_KEY_2']);

      // 4. Snapshot immutability: mutating returned arrays/metrics/usage/messages never mutates internal state
      (engine.activeTools as string[]).push('bash');
      expect(engine.activeTools).toEqual([CATALOG_LOOKUP_TOOL_NAME]);

      (engine.startupMetrics as { totalCreateMs: number }).totalCreateMs = -999;
      expect(engine.startupMetrics.totalCreateMs).toBeGreaterThanOrEqual(0);

      expect(Object.isFrozen(host.assembledTools)).toBe(true);
      const grantedCopy = host.getGrantedTools() as string[];
      grantedCopy.push(GLOSSARY_LOOKUP_TOOL_NAME);
      expect(host.getGrantedTools()).toEqual([CATALOG_LOOKUP_TOOL_NAME]);

      await host.prompt('hi');
      const usageSnap = host.getContextUsage();
      (usageSnap.cumulativeUsage as { totalTokens: number }).totalTokens = 999_999;
      expect(host.getContextUsage().cumulativeUsage.totalTokens).toBe(120);

      const messagesSnap = host.getMessages();
      for (const msg of messagesSnap) {
        if ('content' in msg && Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (typeof block === 'object' && block !== null && 'text' in block) {
              (block as { text: string }).text = 'MUTATED_ENCAP_MSG';
            }
          }
        }
      }
      expect(JSON.stringify(host.getMessages())).not.toContain('MUTATED_ENCAP_MSG');

      // 5. Monotonic shrink: deactivateTool can never activate built-in, unknown, or revoked tools
      expect(engine.deactivateTool('bash')).toBe(false);
      expect(engine.deactivateTool(GLOSSARY_LOOKUP_TOOL_NAME)).toBe(false);
      expect(engine.deactivateTool(CATALOG_LOOKUP_TOOL_NAME)).toBe(true);
      expect(engine.activeTools).toEqual([]);
      expect(engine.deactivateTool(CATALOG_LOOKUP_TOOL_NAME)).toBe(false);
    } finally {
      engine.dispose();
      await host.dispose();
    }
  });
});

describe('[Pi Adapter Regression] Segmented split-turn summarization cancellation race (Pi SDK 1.10.0)', () => {
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close();
      }
    }
  });

  it('aborts and disposes midway through the second segment of a split-turn summarization without committing segment 1 or late segment 2', async () => {
    const recorder = createActionRecorder();
    let summarySeq = 0;
    let holdSecondSegment = true;
    let secondSegmentArrived = createDeferred<void>();
    let releaseLateSecondSegment = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      if (isSummarizationRequest(ctx.request)) {
        summarySeq += 1;
        const seq = summarySeq;
        recorder.record('server', 'split_summary_req', `seg#${seq}`);
        if (holdSecondSegment && seq === 2) {
          // Segment #2 (turn-prefix summary): send first chunk, wait for abort/dispose, then attempt late chunk.
          await ctx.sendTextChunks(['## Turn Prefix\nPartial ', 'LATE_SEG2_CHUNK'], {
            onAfterChunk: async (index) => {
              if (index === 0) {
                secondSegmentArrived.resolve();
                await releaseLateSecondSegment.promise;
              }
            },
          });
          return;
        }
        await ctx.sendTextChunks([`## Goal\nSegment ${seq} complete.`]);
        return;
      }

      const lastUser = getLastUserTextForApi(ctx, 'openai-completions');
      const toolOutputs = getToolOutputsFromRequest(ctx, 'openai-completions');
      if (lastUser.includes('BUILD_SPLIT_TURN')) {
        if (toolOutputs.length === 0) {
          await ctx.sendToolCall({
            id: `call_seg_a_${ctx.request.id}`,
            name: 'split_tool',
            argumentsJson: '{"part":"a"}',
          });
          return;
        }
        if (toolOutputs.length === 1) {
          await ctx.sendToolCall({
            id: `call_seg_b_${ctx.request.id}`,
            name: 'split_tool',
            argumentsJson: '{"part":"b"}',
          });
          return;
        }
      }
      await ctx.sendTextChunks([`reply-${'S'.repeat(450)}`]);
    });
    servers.push(server);

    const splitTool: HostToolDefinition = {
      name: 'split_tool',
      label: 'Split Tool',
      description: 'Generates enough tokens to trigger split-turn multi-segment summarization',
      parameters: Type.Object({ part: Type.String() }),
      async execute(_id, params) {
        return {
          content: [
            { type: 'text', text: `part=${(params as { part: string }).part}-${'K'.repeat(600)}` },
          ],
          details: {},
        };
      },
    };

    // Sub-case 1: Abort during segment #2 of split-turn manual compact() -> no commit, reusable, retry succeeds.
    const hostAbort = await createExecutionHostSession({
      sessionId: 'split-seg2-abort',
      magpie: { baseUrl: server.baseUrl, modelId: 'm-seg', apiKey: 'k-seg', contextWindow: 4096 },
      tools: [splitTool],
      policy: { allowedTools: ['split_tool'] },
      compaction: { enabled: false, keepRecentTokens: 150 },
    });

    try {
      await hostAbort.prompt(`prior-1 ${'A'.repeat(450)}`);
      await hostAbort.prompt(`prior-2 ${'B'.repeat(450)}`);
      await hostAbort.prompt(`BUILD_SPLIT_TURN ${'C'.repeat(450)}`);

      const ac = new AbortController();
      const compactPromise = hostAbort.compact({ signal: ac.signal });
      await withTimeout(
        secondSegmentArrived.promise,
        5_000,
        'split-turn segment 2 arrival',
        recorder
      );

      recorder.record('hostAbort', 'abort_during_segment_2');
      ac.abort();
      releaseLateSecondSegment.resolve();

      const abortRes = await withTimeout(compactPromise, 5_000, 'aborted split compact', recorder);
      recorder.assertWithTrace(() => {
        // Proves segment 1 completed AND segment 2 genuinely arrived before abort (no empty pass).
        expect(summarySeq).toBeGreaterThanOrEqual(2);
        expect(abortRes.outcome).toBe('aborted');
        expect(abortRes.settled).toBe(true);
        expect(abortRes.compacted).toBe(false);
        expect(hostAbort.getMessages().some((m) => m.role === 'compactionSummary')).toBe(false);
        expect(hostAbort.isIdle).toBe(true);
        expect(hostAbort.isDisposed).toBe(false);
      });

      holdSecondSegment = false;
      const recoveryCompact = await hostAbort.compact();
      recorder.assertWithTrace(() => {
        expect(recoveryCompact.outcome).toBe('completed');
        expect(recoveryCompact.compacted).toBe(true);
        expect(hostAbort.getMessages().filter((m) => m.role === 'compactionSummary')).toHaveLength(
          1
        );
      });
    } finally {
      await hostAbort.dispose();
    }

    // Sub-case 2: Dispose during segment #2 of split-turn manual compact() -> no commit, permanently disposed.
    summarySeq = 0;
    holdSecondSegment = true;
    secondSegmentArrived = createDeferred<void>();
    releaseLateSecondSegment = createDeferred<void>();
    const cleanupHooks: string[] = [];

    const hostDispose = await createExecutionHostSession({
      sessionId: 'split-seg2-dispose',
      magpie: { baseUrl: server.baseUrl, modelId: 'm-seg-d', apiKey: 'k-seg', contextWindow: 4096 },
      tools: [
        {
          tool: splitTool,
          dispose: () => {
            cleanupHooks.push('split_tool');
          },
        },
      ],
      policy: { allowedTools: ['split_tool'] },
      compaction: { enabled: false, keepRecentTokens: 150 },
    });

    await hostDispose.prompt(`prior-1 ${'A'.repeat(450)}`);
    await hostDispose.prompt(`prior-2 ${'B'.repeat(450)}`);
    await hostDispose.prompt(`BUILD_SPLIT_TURN ${'C'.repeat(450)}`);

    const disposeCompactPromise = hostDispose.compact();
    await withTimeout(secondSegmentArrived.promise, 5_000, 'dispose segment 2 arrival', recorder);

    const disposePromise = hostDispose.dispose();
    releaseLateSecondSegment.resolve();

    const [disposeRes, compactAfterDispose] = await withTimeout(
      Promise.all([disposePromise, disposeCompactPromise]),
      5_000,
      'dispose during split segment 2',
      recorder
    );
    recorder.assertWithTrace(() => {
      expect(summarySeq).toBeGreaterThanOrEqual(2);
      expect(disposeRes.cleanupErrors).toEqual([]);
      expect(cleanupHooks).toEqual(['split_tool']);
      expect(compactAfterDispose.outcome).toBe('aborted');
      expect(compactAfterDispose.settled).toBe(true);
      expect(compactAfterDispose.compacted).toBe(false);
      expect(hostDispose.isDisposed).toBe(true);
      expect(hostDispose.getMessages().some((m) => m.role === 'compactionSummary')).toBe(false);
    });
    await expect(hostDispose.prompt('after-seg2-dispose')).rejects.toThrow(/disposed/i);
  });
});
