import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { Type } from 'typebox';
import {
  createExecutionHostSession,
  type HostToolDefinition,
  type MagpieApi,
  REDACTED_VALUE,
} from '../index.js';
import { startMockMagpieServer } from '../testing/mockMagpieServer.js';
import {
  getLastWireUserText as getLastUserText,
  getWireToolOutputsSinceLastUser as getToolOutputsSinceLastUser,
  isPiSummarizationRequest as isSummarizationRequest,
} from '../testing/piGatewayAdapter.js';
import {
  createBarrier,
  createDeferred,
  flushAsyncQueues,
  withTimeout,
} from '../testing/syncHelpers.js';

interface MemorySnapshot {
  readonly heapUsedMB: number;
  readonly heapTotalMB: number;
  readonly rssMB: number;
  readonly externalMB: number;
  readonly arrayBuffersMB: number;
}

interface ActiveCheckpoint {
  readonly turn: number;
  readonly compactionsSoFar: number;
  readonly activeMessages: number;
  readonly activeViewBytes: number;
  readonly contextUsageSource: string;
  readonly memory: MemorySnapshot;
}

interface ResidualCheckpoint {
  readonly batch: number;
  readonly disposedSessionsTotal: number;
  readonly memory: MemorySnapshot;
}

function toMB(bytes: number): number {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function captureMemory(runGc: boolean): MemorySnapshot {
  if (runGc && typeof globalThis.gc === 'function') {
    globalThis.gc();
    globalThis.gc();
  }
  const usage = process.memoryUsage();
  return {
    heapUsedMB: toMB(usage.heapUsed),
    heapTotalMB: toMB(usage.heapTotal),
    rssMB: toMB(usage.rss),
    externalMB: toMB(usage.external),
    arrayBuffersMB: toMB(usage.arrayBuffers),
  };
}

const DEFAULT_SOAK_CONFIG = {
  longTurns: 240,
  concurrentSessions: 4,
  concurrentTurnsPerSession: 20,
  lifecycleBatches: 8,
  lifecycleBatchSize: 5,
} as const;

function parsePositiveIntEnv(name: string, fallback: number): number {
  const rawEnv = process.env[name];
  if (rawEnv === undefined) {
    return fallback;
  }
  const raw = rawEnv.trim();
  if (!/^[1-9]\d*$/u.test(raw)) {
    throw new Error(`Invalid ${name}="${rawEnv}": expected a positive integer >= 1.`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name}="${rawEnv}": expected a safe positive integer.`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const startedAt = performance.now();
  const gcExposed = typeof globalThis.gc === 'function';

  const longTurns = parsePositiveIntEnv('SOAK_LONG_TURNS', DEFAULT_SOAK_CONFIG.longTurns);
  const concurrentSessions = parsePositiveIntEnv(
    'SOAK_CONCURRENT_SESSIONS',
    DEFAULT_SOAK_CONFIG.concurrentSessions
  );
  const concurrentTurnsPerSession = parsePositiveIntEnv(
    'SOAK_CONCURRENT_TURNS',
    DEFAULT_SOAK_CONFIG.concurrentTurnsPerSession
  );
  const lifecycleBatches = parsePositiveIntEnv(
    'SOAK_LIFECYCLE_BATCHES',
    DEFAULT_SOAK_CONFIG.lifecycleBatches
  );
  const lifecycleBatchSize = parsePositiveIntEnv(
    'SOAK_LIFECYCLE_BATCH_SIZE',
    DEFAULT_SOAK_CONFIG.lifecycleBatchSize
  );
  const totalLifecycleCycles = lifecycleBatches * lifecycleBatchSize;
  const isDefaultOrLargerScale =
    longTurns >= DEFAULT_SOAK_CONFIG.longTurns &&
    concurrentSessions >= DEFAULT_SOAK_CONFIG.concurrentSessions &&
    concurrentTurnsPerSession >= DEFAULT_SOAK_CONFIG.concurrentTurnsPerSession &&
    totalLifecycleCycles >=
      DEFAULT_SOAK_CONFIG.lifecycleBatches * DEFAULT_SOAK_CONFIG.lifecycleBatchSize;

  // Scope environment isolation strictly to this process (restored in finally).
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevPiDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = '/virtual/soak-isolated-home';
  process.env.USERPROFILE = 'Z:\\virtual\\soak-isolated-user';
  process.env.PI_CODING_AGENT_DIR = '/virtual/soak-isolated-pi';

  const SOAK_PRIMARY_SECRET = 'SOAK_SYNTH_SECRET_APIKEY_901';
  const SOAK_TRANSIENT_PREFIX = 'SOAK_TRANSIENT_ONLY_';

  let totalTurns = 0;
  let completedTurns = 0;
  let abortedTurns = 0;
  let totalToolCalls = 0;
  let thresholdCompactions = 0;
  let overflowCompactions = 0;
  let manualCompactions = 0;
  let sessionsCreated = 0;
  let sessionsDisposed = 0;
  let cleanupErrorsTotal = 0;
  let secretLeaksDetected = 0;
  let transientLeaksDetected = 0;

  let phase1CompactionCount = 0;
  let phase1TurnsSinceCompaction = 0;
  let phase1OverflowPending = false;
  const concurrentTurnsSinceCompact = new Map<string, number>();
  let concurrentBarrier = createBarrier(concurrentSessions);
  const concurrentEntered = new Set<string>();
  let lifecycleCompactArrived: ReturnType<typeof createDeferred<void>> | undefined;

  const server = await startMockMagpieServer(async (ctx) => {
    const api: MagpieApi =
      ctx.request.url === '/v1/responses' ? 'openai-responses' : 'openai-completions';
    const sid = ctx.request.sessionHeader ?? '';
    const rawBody = JSON.stringify(ctx.request.body);

    if (isSummarizationRequest(ctx.request)) {
      if (rawBody.includes(SOAK_PRIMARY_SECRET)) {
        secretLeaksDetected += 1;
      }
      if (rawBody.includes(SOAK_TRANSIENT_PREFIX)) {
        transientLeaksDetected += 1;
      }
      if (rawBody.includes('life-seed-a-')) {
        await ctx.sendTextChunks(['## Goal\nAborted lifecycle summary ', 'NEVER_FINISH'], {
          onAfterChunk: async (index) => {
            if (index === 0) {
              lifecycleCompactArrived?.resolve();
              await ctx.waitUntilAborted();
            }
          },
        });
        return;
      }

      const concMatch = rawBody.match(/soak-conc-\d+/u);
      const effectiveSid = sid || concMatch?.[0] || 'session';
      const echoedSecret = effectiveSid.startsWith('soak-conc-')
        ? `${SOAK_PRIMARY_SECRET}_${effectiveSid}`
        : SOAK_PRIMARY_SECRET;
      const summaryText = `## Goal\nSoak summary checkpoint (${effectiveSid}).\n## Progress\n### Done\n- [x] compacted cleanly (echo=${echoedSecret})`;
      const usage = {
        prompt_tokens: 140,
        completion_tokens: 25,
        total_tokens: 165,
        cached_tokens: 0,
      };
      if (api === 'openai-responses') {
        await ctx.sendResponsesTextChunks([summaryText], { usage });
      } else {
        await ctx.sendTextChunks([summaryText], { usage });
      }
      return;
    }

    const lastUser = getLastUserText(ctx, api);
    const toolOutputs = getToolOutputsSinceLastUser(ctx, api);

    if (lastUser.startsWith('LIFE_ABORT_STREAM')) {
      await ctx.sendTextChunks(['life-chunk-1-', 'life-chunk-2'], {
        onAfterChunk: async (index) => {
          if (index === 0) {
            await ctx.waitUntilAborted();
          }
        },
      });
      return;
    }

    if (sid.startsWith('soak-conc-')) {
      if (!concurrentEntered.has(sid)) {
        concurrentEntered.add(sid);
        await concurrentBarrier.arrive();
      }
      const turnCount = (concurrentTurnsSinceCompact.get(sid) ?? 0) + 1;
      concurrentTurnsSinceCompact.set(sid, turnCount);
      if (lastUser.includes('CONC_TOOL') && toolOutputs.length === 0) {
        const args = JSON.stringify({
          label: `obs-${sid}-${turnCount}`,
          apiKey: `${SOAK_PRIMARY_SECRET}_${sid}`,
          oversize: false,
        });
        if (api === 'openai-responses') {
          await ctx.sendResponsesToolCall({
            callId: `call_${sid}_${ctx.request.id}`,
            name: 'soak_probe',
            argumentsJson: args,
            usage: {
              prompt_tokens: 400,
              completion_tokens: 25,
              total_tokens: 425,
              cached_tokens: 300,
            },
          });
        } else {
          await ctx.sendToolCall({
            id: `call_${sid}_${ctx.request.id}`,
            name: 'soak_probe',
            argumentsJson: args,
            usage: {
              prompt_tokens: 400,
              completion_tokens: 25,
              total_tokens: 425,
              cached_tokens: 300,
            },
          });
        }
        return;
      }

      const crossed = turnCount >= 6;
      if (crossed) {
        concurrentTurnsSinceCompact.set(sid, 0);
      }
      const promptTokens = crossed ? 3200 : 500 + turnCount * 350;
      const cachedTokens = Math.floor(promptTokens * 0.75);
      const reply = [`conc-ack[${sid}]#${turnCount}-${'C'.repeat(280)}`];
      const usage = {
        prompt_tokens: promptTokens,
        completion_tokens: 60,
        total_tokens: promptTokens + 60,
        cached_tokens: cachedTokens,
      };
      if (api === 'openai-responses') {
        await ctx.sendResponsesTextChunks(reply, { usage });
      } else {
        await ctx.sendTextChunks(reply, { usage });
      }
      return;
    }

    if (sid === 'soak-phase1-long') {
      if (lastUser.includes('SOAK_OVERFLOW_TURN')) {
        if (toolOutputs.length === 0) {
          await ctx.sendToolCall({
            id: `call_ovf_${ctx.request.id}`,
            name: 'soak_probe',
            argumentsJson: JSON.stringify({
              label: 'overflow-probe',
              apiKey: SOAK_PRIMARY_SECRET,
              oversize: false,
            }),
            usage: {
              prompt_tokens: 800,
              completion_tokens: 30,
              total_tokens: 830,
              cached_tokens: 600,
            },
          });
          return;
        }
        if (phase1OverflowPending) {
          phase1OverflowPending = false;
          ctx.sendJsonError(
            400,
            "This model's maximum context length is 4096 tokens. However, your messages resulted in 5120 tokens."
          );
          return;
        }
        await ctx.sendTextChunks([`overflow-recovered-${'R'.repeat(240)}`], {
          usage: {
            prompt_tokens: 640,
            completion_tokens: 40,
            total_tokens: 680,
            cached_tokens: 480,
          },
        });
        return;
      }

      if (lastUser.includes('SOAK_TOOL_TURN') && toolOutputs.length === 0) {
        await ctx.sendToolCall({
          id: `call_p1_${ctx.request.id}`,
          name: 'soak_probe',
          argumentsJson: JSON.stringify({
            label: `turn-obs-${ctx.request.id}`,
            apiKey: SOAK_PRIMARY_SECRET,
            oversize: lastUser.includes('OVERSIZE'),
          }),
          usage: {
            prompt_tokens: 600,
            completion_tokens: 30,
            total_tokens: 630,
            cached_tokens: 450,
          },
        });
        return;
      }

      const crossedThreshold = phase1TurnsSinceCompaction >= 5;
      const promptTokens = crossedThreshold ? 3200 : 500 + phase1TurnsSinceCompaction * 420;
      const cachedTokens = Math.floor(promptTokens * 0.8);
      await ctx.sendTextChunks([`p1-ack-${'M'.repeat(260)}`], {
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: 60,
          total_tokens: promptTokens + 60,
          cached_tokens: cachedTokens,
        },
      });
      return;
    }

    // Lifecycle Phase 3 default responses
    await ctx.sendTextChunks([`life-ack-${'L'.repeat(320)}`], {
      usage: { prompt_tokens: 300, completion_tokens: 40, total_tokens: 340, cached_tokens: 150 },
    });
  });

  const makeProbeTool = (counter: { execs: number }): HostToolDefinition => ({
    name: 'soak_probe',
    label: 'Soak Probe',
    description: 'Synthetic deterministic tool for offline soak testing',
    parameters: Type.Object({
      label: Type.String(),
      apiKey: Type.String(),
      oversize: Type.Boolean(),
    }),
    async execute(_id, params) {
      counter.execs += 1;
      const p = params as { label: string; oversize: boolean };
      const body = p.oversize
        ? `HEAD_中文🚀_${'汉'.repeat(4_000)}_TAIL_🎉`
        : `ok(${p.label})-${'K'.repeat(240)}`;
      return { content: [{ type: 'text', text: body }], details: { label: p.label } };
    },
  });

  const revokedToolExecs = { execs: 0 };
  const secondaryRevocableTool: HostToolDefinition = {
    name: 'soak_revocable_aux',
    label: 'Soak Revocable Aux',
    description: 'Revoked early in Phase 1 to verify persistence across dozens of compactions',
    parameters: Type.Object({ note: Type.String() }),
    async execute() {
      revokedToolExecs.execs += 1;
      return { content: [{ type: 'text', text: 'aux-ok' }], details: {} };
    },
  };

  const activeCheckpoints: ActiveCheckpoint[] = [];
  const residualCheckpoints: ResidualCheckpoint[] = [];
  let maxActiveMessages = 0;
  let postCompactMinActiveMessages = Number.POSITIVE_INFINITY;
  let finalActiveMessages = 0;

  try {
    // =========================================================================
    // Phase 1: Long-horizon synthetic conversation with repeated real compactions
    // =========================================================================
    const phase1ToolCounter = { execs: 0 };
    const phase1Host = await createExecutionHostSession({
      sessionId: 'soak-phase1-long',
      magpie: {
        baseUrl: server.baseUrl,
        modelId: 'magpie-soak-long',
        apiKey: 'soak-key-long',
        contextWindow: 4096,
      },
      tools: [
        {
          tool: makeProbeTool(phase1ToolCounter),
          observableArgs: ['label'],
          sensitiveParams: ['apiKey'],
        },
        secondaryRevocableTool,
      ],
      policy: { allowedTools: ['soak_probe', 'soak_revocable_aux'] },
      compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 240 },
    });
    sessionsCreated += 1;

    try {
      const checkpointStep = Math.max(1, Math.floor(longTurns / 6));
      const revokeAtTurn =
        longTurns >= 2 ? Math.min(10, Math.max(2, Math.floor(longTurns / 2))) : null;
      let expectedOverflowTurns = 0;

      for (let turn = 1; turn <= longTurns; turn += 1) {
        if (revokeAtTurn !== null && turn === revokeAtTurn) {
          assert.equal(phase1Host.revokeTool('soak_revocable_aux'), true);
        }

        const isOverflowTurn = turn > 12 && turn % 24 === 0;
        if (isOverflowTurn) {
          expectedOverflowTurns += 1;
        }
        const isToolTurn = !isOverflowTurn && (turn === 1 || turn % 6 === 0);
        const isOversizeTool = isToolTurn && turn % 12 === 0;
        const transientMarker = turn % 5 === 0 ? `${SOAK_TRANSIENT_PREFIX}P1_${turn}` : undefined;

        phase1TurnsSinceCompaction += 1;
        if (isOverflowTurn) {
          phase1OverflowPending = true;
        }

        const promptText = isOverflowTurn
          ? `SOAK_OVERFLOW_TURN #${turn} ${'O'.repeat(300)}`
          : isToolTurn
            ? `SOAK_TOOL_TURN ${isOversizeTool ? 'OVERSIZE ' : ''}#${turn} ${'T'.repeat(240)}`
            : `SOAK_CHAT_TURN #${turn} ${'U'.repeat(260)}`;

        const execsBeforeOverflow = phase1ToolCounter.execs;
        const res = await phase1Host.prompt(promptText, {
          runId: `soak-p1-${turn}`,
          ...(transientMarker ? { transientContext: transientMarker } : {}),
        });

        totalTurns += 1;
        assert.equal(res.outcome, 'completed', `Phase 1 turn ${turn} must complete`);
        assert.equal(res.settled, true, `Phase 1 turn ${turn} must settle`);
        completedTurns += 1;
        totalToolCalls += res.toolCalls.length;

        if (isOverflowTurn) {
          // Completed tool ran strictly once across overflow recovery!
          assert.equal(phase1ToolCounter.execs, execsBeforeOverflow + 1);
          assert.ok(
            (res.compactions ?? []).some(
              (c) => c.reason === 'overflow' && c.outcome === 'completed'
            ),
            `Phase 1 turn ${turn} expected overflow compaction`
          );
        }

        if (isOversizeTool) {
          const outText = res.toolCalls[0]?.resultText ?? '';
          assert.ok(Buffer.byteLength(outText, 'utf8') <= 4096);
          assert.ok(!outText.includes('\uFFFD'));
        }

        for (const comp of res.compactions ?? []) {
          if (comp.outcome === 'completed') {
            phase1CompactionCount += 1;
            phase1TurnsSinceCompaction = 0;
            if (comp.reason === 'threshold') {
              thresholdCompactions += 1;
            } else if (comp.reason === 'overflow') {
              overflowCompactions += 1;
            }
          }
        }

        // Verify inputCache was never polluted by summarizer cached_tokens=0
        if (!isOverflowTurn && res.inputCache?.status === 'measured') {
          assert.ok(
            (res.inputCache.hitRate ?? 0) >= 0.74,
            `Phase 1 turn ${turn} inputCache unexpectedly polluted: ${JSON.stringify(res.inputCache)}`
          );
        }

        // Periodically run explicit manual compact() when enough turns accumulated since last compaction
        if (turn % 30 === 0 && phase1TurnsSinceCompaction >= 2) {
          const manualRes = await phase1Host.compact({ runId: `soak-p1-manual-${turn}` });
          if (manualRes.compacted) {
            manualCompactions += 1;
            phase1CompactionCount += 1;
            phase1TurnsSinceCompaction = 0;
          }
        }

        // Verify revocation persistence and zero secret/transient leakage in active view
        if (revokeAtTurn !== null && turn >= revokeAtTurn) {
          assert.equal(phase1Host.isToolGranted('soak_revocable_aux'), false);
          assert.equal(revokedToolExecs.execs, 0);
        }

        const view = phase1Host.getMessages();
        const activeCount = view.length;
        if (activeCount > maxActiveMessages) {
          maxActiveMessages = activeCount;
        }
        if (phase1TurnsSinceCompaction === 0 && activeCount < postCompactMinActiveMessages) {
          postCompactMinActiveMessages = activeCount;
        }
        if (turn === longTurns) {
          finalActiveMessages = activeCount;
        }

        if (turn % checkpointStep === 0 || turn === longTurns) {
          const serializedView = JSON.stringify(view);
          if (serializedView.includes(SOAK_PRIMARY_SECRET)) {
            secretLeaksDetected += 1;
          }
          if (serializedView.includes(SOAK_TRANSIENT_PREFIX)) {
            transientLeaksDetected += 1;
          }
          assert.ok(!serializedView.includes(SOAK_PRIMARY_SECRET));
          if (phase1CompactionCount > 0) {
            assert.ok(serializedView.includes(REDACTED_VALUE));
          }
          activeCheckpoints.push({
            turn,
            compactionsSoFar: phase1CompactionCount,
            activeMessages: activeCount,
            activeViewBytes: Buffer.byteLength(serializedView, 'utf8'),
            contextUsageSource: phase1Host.getContextUsage().source,
            memory: captureMemory(false),
          });
        }
      }

      assert.equal(
        overflowCompactions,
        expectedOverflowTurns,
        `Expected ${expectedOverflowTurns} overflow compactions in Phase 1, got ${overflowCompactions}`
      );
    } finally {
      const disp = await phase1Host.dispose();
      sessionsDisposed += 1;
      cleanupErrorsTotal += disp.cleanupErrors.length;
    }

    // Clear recorded wire request payloads between phases so the mock server log itself
    // does not dominate memory readings during Phase 2 & Phase 3!
    const phase1WireRequests = server.requests.length;
    server.clearRequests();

    // =========================================================================
    // Phase 2: Concurrent multi-session workload (both protocols + compaction)
    // =========================================================================
    concurrentBarrier = createBarrier(concurrentSessions);
    concurrentEntered.clear();
    const concCounters = Array.from({ length: concurrentSessions }, () => ({ execs: 0 }));
    const concHosts = await Promise.all(
      Array.from({ length: concurrentSessions }, (_, idx) => {
        const api: MagpieApi = idx % 2 === 0 ? 'openai-completions' : 'openai-responses';
        const counter = concCounters[idx] ?? { execs: 0 };
        sessionsCreated += 1;
        return createExecutionHostSession({
          sessionId: `soak-conc-${idx + 1}`,
          magpie: {
            api,
            baseUrl: server.baseUrl,
            modelId: `magpie-soak-conc-${api}`,
            apiKey: `soak-conc-key-${idx + 1}`,
            contextWindow: 4096,
          },
          tools: [
            {
              tool: makeProbeTool(counter),
              observableArgs: ['label'],
              sensitiveParams: ['apiKey'],
            },
          ],
          policy: { allowedTools: ['soak_probe'] },
          compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 200 },
        });
      })
    );

    try {
      await Promise.all(
        concHosts.map(async (host, idx) => {
          const sid = `soak-conc-${idx + 1}`;
          for (let t = 1; t <= concurrentTurnsPerSession; t += 1) {
            const promptText =
              t === 1 || t % 4 === 0
                ? `CONC_TOOL [${sid}] #${t} ${'Q'.repeat(240)}`
                : `CONC_CHAT [${sid}] #${t} ${'W'.repeat(240)}`;
            const res = await host.prompt(promptText, {
              runId: `${sid}-t${t}`,
              transientContext: `${SOAK_TRANSIENT_PREFIX}${sid}_${t}`,
            });
            totalTurns += 1;
            assert.equal(res.outcome, 'completed');
            assert.equal(res.settled, true);
            completedTurns += 1;
            totalToolCalls += res.toolCalls.length;
            for (const comp of res.compactions ?? []) {
              if (comp.outcome === 'completed') {
                thresholdCompactions += 1;
              }
            }
          }
          const viewJson = JSON.stringify(host.getMessages());
          assert.ok(!viewJson.includes(SOAK_PRIMARY_SECRET));
          assert.ok(!viewJson.includes(SOAK_TRANSIENT_PREFIX));
          // Verify no cross-session bleed from sibling sessions
          for (let other = 1; other <= concurrentSessions; other += 1) {
            if (other !== idx + 1) {
              assert.ok(!viewJson.includes(`soak-conc-${other}`));
            }
          }
        })
      );
    } finally {
      const disposeResults = await Promise.all(concHosts.map((h) => h.dispose()));
      sessionsDisposed += concHosts.length;
      for (const r of disposeResults) {
        cleanupErrorsTotal += r.cleanupErrors.length;
      }
    }

    const phase2WireRequests = server.requests.length;
    server.clearRequests();

    // =========================================================================
    // Phase 3: Repeated create / prompt / cancel / dispose cycles (residual trend)
    // =========================================================================
    let disposedInPhase3 = 0;
    for (let batch = 1; batch <= lifecycleBatches; batch += 1) {
      for (let i = 0; i < lifecycleBatchSize; i += 1) {
        const cycleIdx = (batch - 1) * lifecycleBatchSize + i;
        const mode = cycleIdx % 4;
        let cleanupRuns = 0;

        const sessionId =
          mode === 3 ? `soak-life-compact-abort-${cycleIdx}` : `soak-life-${cycleIdx}`;

        const host = await createExecutionHostSession({
          sessionId,
          magpie: {
            baseUrl: server.baseUrl,
            modelId: 'magpie-soak-life',
            apiKey: 'soak-key-life',
            contextWindow: 4096,
          },
          tools: [
            {
              tool: makeProbeTool({ execs: 0 }),
              dispose: () => {
                cleanupRuns += 1;
              },
            },
          ],
          policy: { allowedTools: ['soak_probe'] },
          compaction: { enabled: false, keepRecentTokens: 80 },
        });
        sessionsCreated += 1;

        if (mode === 0) {
          // Normal prompt -> dispose
          const res = await host.prompt(`life-normal-${cycleIdx}`);
          totalTurns += 1;
          assert.equal(res.outcome, 'completed');
          completedTurns += 1;
          const disp = await host.dispose();
          cleanupErrorsTotal += disp.cleanupErrors.length;
        } else if (mode === 1) {
          // Deterministic mid-stream abort -> reuse -> dispose
          const ac = new AbortController();
          const abortedRes = await host.prompt(`LIFE_ABORT_STREAM-${cycleIdx}`, {
            signal: ac.signal,
            onEvent: (ev) => {
              if (ev.type === 'text_delta' && !ac.signal.aborted) {
                ac.abort();
              }
            },
          });
          totalTurns += 1;
          assert.equal(abortedRes.outcome, 'aborted');
          abortedTurns += 1;

          const reused = await host.prompt(`life-reused-${cycleIdx}`);
          totalTurns += 1;
          assert.equal(reused.outcome, 'completed');
          completedTurns += 1;

          const disp = await host.dispose();
          cleanupErrorsTotal += disp.cleanupErrors.length;
        } else if (mode === 2) {
          // Mid-stream dispose
          let triggeredDispose = false;
          let disposePromise: Promise<{ readonly cleanupErrors: readonly unknown[] }> | undefined;
          const res = await host.prompt(`LIFE_ABORT_STREAM-${cycleIdx}`, {
            onEvent: (ev) => {
              if (ev.type === 'text_delta' && !triggeredDispose) {
                triggeredDispose = true;
                disposePromise = host.dispose();
              }
            },
          });
          totalTurns += 1;
          assert.equal(res.outcome, 'aborted');
          abortedTurns += 1;
          const disp = await (disposePromise ?? host.dispose());
          cleanupErrorsTotal += disp.cleanupErrors.length;
        } else {
          // Seed 2 turns -> start manual compact() -> deterministic abort -> dispose
          await host.prompt(`life-seed-a-${cycleIdx} ${'A'.repeat(420)}`);
          await host.prompt(`life-seed-b-${cycleIdx} ${'B'.repeat(420)}`);
          totalTurns += 2;
          completedTurns += 2;

          lifecycleCompactArrived = createDeferred<void>();
          const ac = new AbortController();
          const compactPromise = host.compact({ signal: ac.signal });
          await withTimeout(lifecycleCompactArrived.promise, 5_000, 'lifecycle compact arrival');
          ac.abort();
          const compactRes = await withTimeout(compactPromise, 5_000, 'lifecycle compact abort');
          assert.equal(compactRes.outcome, 'aborted');
          assert.equal(compactRes.compacted, false);
          const disp = await host.dispose();
          cleanupErrorsTotal += disp.cleanupErrors.length;
        }

        assert.equal(host.isDisposed, true);
        assert.equal(cleanupRuns, 1, `Cycle ${cycleIdx} cleanup hook must run exactly once`);
        sessionsDisposed += 1;
        disposedInPhase3 += 1;
      }

      server.clearRequests();
      await flushAsyncQueues();
      residualCheckpoints.push({
        batch,
        disposedSessionsTotal: disposedInPhase3,
        memory: captureMemory(true),
      });
    }

    const totalCompactions = thresholdCompactions + overflowCompactions + manualCompactions;
    const durationMs = Number((performance.now() - startedAt).toFixed(2));

    // Compute exact expected workload from configured dimensions so small valid configs
    // verify real work (never no-op green) while default/larger configs enforce full soak strength.
    let expectedPhase3Turns = 0;
    let expectedPhase3Completed = 0;
    let expectedPhase3Aborted = 0;
    for (let c = 0; c < totalLifecycleCycles; c += 1) {
      const mode = c % 4;
      if (mode === 0) {
        expectedPhase3Turns += 1;
        expectedPhase3Completed += 1;
      } else if (mode === 1) {
        expectedPhase3Turns += 2;
        expectedPhase3Completed += 1;
        expectedPhase3Aborted += 1;
      } else if (mode === 2) {
        expectedPhase3Turns += 1;
        expectedPhase3Aborted += 1;
      } else {
        expectedPhase3Turns += 2;
        expectedPhase3Completed += 2;
      }
    }
    const expectedPhase2Turns = concurrentSessions * concurrentTurnsPerSession;
    const expectedTotalTurns = longTurns + expectedPhase2Turns + expectedPhase3Turns;
    const expectedCompletedTurns = longTurns + expectedPhase2Turns + expectedPhase3Completed;
    const expectedAbortedTurns = expectedPhase3Aborted;
    const expectedSessions = 1 + concurrentSessions + totalLifecycleCycles;
    const expectedMinPhase1Compactions =
      longTurns >= 5 ? Math.max(1, Math.floor(longTurns / 6)) : 0;
    const expectedMinPhase2Compactions =
      concurrentTurnsPerSession >= 6
        ? concurrentSessions * Math.floor(concurrentTurnsPerSession / 6)
        : 0;
    const expectedMinCompactions = expectedMinPhase1Compactions + expectedMinPhase2Compactions;

    // Exact workload & invariant assertions
    assert.equal(
      totalTurns,
      expectedTotalTurns,
      `Expected exact configured turn count ${expectedTotalTurns}, got ${totalTurns}`
    );
    assert.equal(completedTurns, expectedCompletedTurns);
    assert.equal(abortedTurns, expectedAbortedTurns);
    assert.equal(sessionsCreated, expectedSessions);
    assert.equal(sessionsDisposed, expectedSessions, 'All created sessions must be disposed');
    assert.ok(
      totalCompactions >= expectedMinCompactions,
      `Expected >= ${expectedMinCompactions} real SDK compactions for configured scale, got ${totalCompactions}`
    );
    if (isDefaultOrLargerScale) {
      assert.ok(totalTurns >= 300, `Default scale expected >= 300 turns, got ${totalTurns}`);
      assert.ok(
        totalCompactions >= 10,
        `Default scale expected >= 10 compactions, got ${totalCompactions}`
      );
      assert.ok(thresholdCompactions >= 1, 'Default scale expected threshold compactions');
      assert.ok(overflowCompactions >= 1, 'Default scale expected overflow compactions');
      assert.ok(manualCompactions >= 1, 'Default scale expected manual compactions');
    }
    assert.equal(secretLeaksDetected, 0, 'Detected secret leak during soak');
    assert.equal(transientLeaksDetected, 0, 'Detected transientContext leak during soak');
    assert.equal(cleanupErrorsTotal, 0, 'Detected cleanup errors during soak');

    // Scale-aware convergence assertion:
    // - Whenever Phase 1 triggers compaction(s), active view must remain bounded by window size (<= 24),
    //   genuinely shrink after compaction, and remain strictly sub-linear on long runs (>= 40 turns).
    // - Below the compaction threshold (longTurns < 5), report boundedActiveView as null honestly.
    let boundedActiveView: boolean | null = null;
    if (phase1CompactionCount > 0) {
      const shrankAfterCompaction = postCompactMinActiveMessages < maxActiveMessages;
      const withinConstantWindowCap = maxActiveMessages <= 24 && finalActiveMessages <= 24;
      const subLinearForLongRun = longTurns < 40 || maxActiveMessages < longTurns;
      boundedActiveView = shrankAfterCompaction && withinConstantWindowCap && subLinearForLongRun;
      assert.ok(
        boundedActiveView,
        `Active view did not converge: maxActiveMessages=${maxActiveMessages}, postCompactMinActiveMessages=${postCompactMinActiveMessages}, finalActiveMessages=${finalActiveMessages}, longTurns=${longTurns}`
      );
    }

    const trendAvailable = residualCheckpoints.length >= 2;
    const warmupBaseline =
      residualCheckpoints.length >= 3
        ? residualCheckpoints[1]
        : residualCheckpoints.length === 2
          ? residualCheckpoints[0]
          : undefined;
    const finalResidual = trendAvailable
      ? residualCheckpoints[residualCheckpoints.length - 1]
      : undefined;
    const postWarmupSessions =
      warmupBaseline && finalResidual
        ? Math.max(1, finalResidual.disposedSessionsTotal - warmupBaseline.disposedSessionsTotal)
        : 0;
    const residualHeapDeltaMB =
      warmupBaseline && finalResidual
        ? Number((finalResidual.memory.heapUsedMB - warmupBaseline.memory.heapUsedMB).toFixed(2))
        : null;
    const residualRssDeltaMB =
      warmupBaseline && finalResidual
        ? Number((finalResidual.memory.rssMB - warmupBaseline.memory.rssMB).toFixed(2))
        : null;

    const report = {
      status: 'PASS',
      mode: 'OFFLINE_MOCK_GATEWAY',
      liveGatewayVerified: false,
      config: {
        longTurns,
        concurrentSessions,
        concurrentTurnsPerSession,
        lifecycleBatches,
        lifecycleBatchSize,
        isDefaultOrLargerScale,
      },
      expectations: {
        expectedTotalTurns,
        expectedMinCompactions,
      },
      totals: {
        totalTurns,
        completedTurns,
        abortedTurns,
        totalCompactions,
        compactionsByReason: {
          threshold: thresholdCompactions,
          overflow: overflowCompactions,
          manual: manualCompactions,
        },
        totalToolCalls,
        sessionsCreated,
        sessionsDisposed,
        phase1And2WireRequests: phase1WireRequests + phase2WireRequests,
        durationMs,
      },
      convergence: {
        longHorizonTurns: longTurns,
        phase1Compactions: phase1CompactionCount,
        maxActiveMessages,
        postCompactMinActiveMessages: Number.isFinite(postCompactMinActiveMessages)
          ? postCompactMinActiveMessages
          : null,
        finalActiveMessages,
        boundedActiveView,
        zeroSecretLeaks: secretLeaksDetected === 0,
        zeroTransientLeaks: transientLeaksDetected === 0,
        zeroCleanupErrors: cleanupErrorsTotal === 0,
      },
      resourceTrends: {
        gcExposed,
        singlePointNotLeakProof: true,
        activeHistoryGrowth: {
          note: 'Measured while Phase 1 live session retains in-memory SessionManager history tree; active view stays bounded via compaction while session-lifetime history grows until dispose().',
          checkpoints: activeCheckpoints,
        },
        postDisposeResidual: {
          note: 'Measured after disposing batches of sessions and clearing mock request logs; requires >= 2 batches for a multi-batch delta (single-point RSS/heap values are NOT leak proof).',
          trendAvailable,
          warmupBaselineBatch: warmupBaseline?.batch ?? null,
          finalBatch: finalResidual?.batch ?? null,
          postWarmupDisposedSessions: postWarmupSessions,
          heapUsedDeltaFromWarmupMB: residualHeapDeltaMB,
          rssDeltaFromWarmupMB: residualRssDeltaMB,
          heapDeltaPerDisposedSessionKB:
            residualHeapDeltaMB !== null && postWarmupSessions > 0
              ? Number(((residualHeapDeltaMB * 1024) / postWarmupSessions).toFixed(2))
              : null,
          checkpoints: residualCheckpoints,
        },
      },
    };

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await server.close();
    if (prevHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = prevHome;
    }
    if (prevUserProfile === undefined) {
      delete process.env.USERPROFILE;
    } else {
      process.env.USERPROFILE = prevUserProfile;
    }
    if (prevPiDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = prevPiDir;
    }
  }
}

await main();
