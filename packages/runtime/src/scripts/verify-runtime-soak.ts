import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  CATALOG_LOOKUP_TOOL_NAME,
  createCatalogLookupTool,
  createReadResourceScope,
  createReadTextFileTool,
  INTERNAL_CONTINUATION_SIGNAL,
  type MagpieApi,
  READ_TEXT_FILE_TOOL_NAME,
  REDACTED_VALUE,
} from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  isPiSummarizationRequest,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  Type,
  withTimeout,
} from '@mini-butty/engine/testing';
import { DEFAULT_SETTLED_DELIVERY_CACHE_SIZE } from '../delivery.js';
import { MAX_TERMINAL_GOALS_PER_SESSION } from '../goals.js';
import {
  createCredentialBoundTool,
  createInMemoryCredentialStore,
  createSessionRuntime,
  RuntimeError,
} from '../index.js';
import { MAX_TRACE_RECORDS_PER_SESSION, TRACES_FILENAME } from '../trace.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

const CRASH_WORKER_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'testing',
  'subprocessCrashWorker.ts'
);

interface MemorySnapshot {
  readonly heapUsedMB: number;
  readonly heapTotalMB: number;
  readonly rssMB: number;
}

interface SoakCheckpoint {
  readonly phase: string;
  readonly index: number;
  readonly settledPromptsSoFar: number;
  readonly settledCompactionsSoFar: number;
  readonly memory: MemorySnapshot;
}

interface HeapTrendReport {
  readonly warmupBaselineMB: number;
  readonly checkpointCount: number;
  readonly minHeapUsedMB: number;
  readonly maxHeapUsedMB: number;
  readonly finalDeltaFromBaselineMB: number;
  readonly maxDeltaFromBaselineMB: number;
  readonly slopeMBPerCheckpoint: number;
  readonly maxAllowedGrowthMB: number;
  readonly maxAllowedSlopeMB: number;
  readonly passed: boolean;
}

function toMB(bytes: number): number {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function captureMemory(): MemorySnapshot {
  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
    globalThis.gc();
  }
  const usage = process.memoryUsage();
  return {
    heapUsedMB: toMB(usage.heapUsed),
    heapTotalMB: toMB(usage.heapTotal),
    rssMB: toMB(usage.rss),
  };
}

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
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Invalid ${name}="${rawEnv}": out of safe positive integer range.`);
  }
  return parsed;
}

function collectFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

function computeHeapTrend(
  warmupBaselineMB: number,
  checkpoints: readonly SoakCheckpoint[],
  maxAllowedGrowthMB: number,
  maxAllowedSlopeMB: number
): HeapTrendReport {
  assert(checkpoints.length >= 2, 'Expected at least 2 post-warmup checkpoints for heap trend.');
  const values = checkpoints.map((c) => c.memory.heapUsedMB);
  const minHeapUsedMB = Math.min(...values);
  const maxHeapUsedMB = Math.max(...values);
  const finalHeapUsedMB = values[values.length - 1] ?? warmupBaselineMB;
  const finalDeltaFromBaselineMB = Number((finalHeapUsedMB - warmupBaselineMB).toFixed(2));
  const maxDeltaFromBaselineMB = Number((maxHeapUsedMB - warmupBaselineMB).toFixed(2));

  // Ordinary least squares slope (MB per checkpoint) across post-warmup points
  const n = values.length;
  const meanX = (n - 1) / 2;
  const meanY = values.reduce((acc, v) => acc + v, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = i - meanX;
    num += dx * ((values[i] ?? meanY) - meanY);
    den += dx * dx;
  }
  const slopeMBPerCheckpoint = Number((den > 0 ? num / den : 0).toFixed(3));
  const passed =
    finalDeltaFromBaselineMB <= maxAllowedGrowthMB && slopeMBPerCheckpoint <= maxAllowedSlopeMB;

  return {
    warmupBaselineMB,
    checkpointCount: n,
    minHeapUsedMB,
    maxHeapUsedMB,
    finalDeltaFromBaselineMB,
    maxDeltaFromBaselineMB,
    slopeMBPerCheckpoint,
    maxAllowedGrowthMB,
    maxAllowedSlopeMB,
    passed,
  };
}

function spawnCrashWorker(params: {
  readonly payload: Record<string, unknown>;
  readonly isolatedHome: string;
  readonly isolatedPiDir: string;
  readonly waitForMarker: string;
}): Promise<{
  readonly child: ReturnType<typeof spawn>;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', CRASH_WORKER_PATH, JSON.stringify(params.payload)],
      {
        env: {
          ...process.env,
          HOME: params.isolatedHome,
          USERPROFILE: params.isolatedHome,
          PI_CODING_AGENT_DIR: params.isolatedPiDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    let stdout = '';
    let stderr = '';
    let resolved = false;

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveExit) => {
        child.on('exit', (code, signal) => {
          resolveExit({ code, signal });
          if (!resolved) {
            reject(
              new Error(
                `Crash worker exited before "${params.waitForMarker}" (code=${String(code)}, signal=${String(signal)}). stderr=${stderr}`
              )
            );
          }
        });
      }
    );

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (!resolved && stdout.includes(params.waitForMarker)) {
        resolved = true;
        resolve({ child, exited });
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (!resolved) {
        resolved = true;
        reject(err);
      }
    });
  });
}

async function main(): Promise<void> {
  const startedAt = performance.now();
  const projectsCount = parsePositiveIntEnv('RUNTIME_SOAK_PROJECTS', 3);
  const cyclesCount = parsePositiveIntEnv('RUNTIME_SOAK_UNLOAD_CYCLES', 6);
  const turnsPerCycle = parsePositiveIntEnv('RUNTIME_SOAK_TURNS_PER_CYCLE', 4);
  const queueRounds = parsePositiveIntEnv('RUNTIME_SOAK_QUEUE_ROUNDS', 6);
  const crashCycles = parsePositiveIntEnv('RUNTIME_SOAK_CRASH_CYCLES', 2);
  const maxHeapGrowthMB = parsePositiveIntEnv('RUNTIME_SOAK_MAX_HEAP_GROWTH_MB', 80);
  const maxHeapSlopeMB = parsePositiveIntEnv('RUNTIME_SOAK_MAX_HEAP_SLOPE_MB', 12);

  const soakRoot = mkdtempSync(join(tmpdir(), 'mini-butty-rt-soak-'));
  const dataDir = join(soakRoot, 'runtime-data');
  const isolatedHome = join(soakRoot, 'isolated-home');
  const isolatedPiDir = join(soakRoot, 'isolated-pi');
  const approvalFixtureFile = join(soakRoot, 'approval-fixture.txt');
  writeFileSync(approvalFixtureFile, 'SOAK_APPROVAL_FIXTURE_CONTENT', 'utf8');

  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = isolatedHome;
  process.env.USERPROFILE = isolatedHome;
  process.env.PI_CODING_AGENT_DIR = isolatedPiDir;

  const syntheticSecret = 'SOAK_SYNTH_SECRET_VALUE_994411';
  const credentials = createInMemoryCredentialStore({ 'soak-svc': syntheticSecret });

  // Dispatch-time expected counters vs settlement-time actual counters
  const dispatched = {
    completedPrompts: 0,
    abortedActivePrompts: 0,
    cancelledQueueItems: 0,
    rejectedBusyPrompts: 0,
    compactions: 0,
    toolCalls: 0,
    unloadReopens: 0,
    goalsCreated: 0,
    goalResultsCommitted: 0,
    goalsArchived: 0,
    autoContinuationRuns: 0,
    approvalRulesPersisted: 0,
    approvalRuleHits: 0,
    approvalRulesRevoked: 0,
    traceRecordsWritten: 0,
    traceRecordsEvicted: 0,
    deliveryLedgerEntries: 0,
    deliveryLedgerEvictions: 0,
    crashRecoveries: 0,
  };
  const settled = {
    completedPrompts: 0,
    abortedActivePrompts: 0,
    cancelledQueueItems: 0,
    rejectedBusyPrompts: 0,
    compactions: 0,
    toolCalls: 0,
    unloadReopens: 0,
    goalsCreated: 0,
    goalResultsCommitted: 0,
    goalsArchived: 0,
    autoContinuationRuns: 0,
    approvalRulesPersisted: 0,
    approvalRuleHits: 0,
    approvalRulesRevoked: 0,
    traceRecordsWritten: 0,
    traceRecordsEvicted: 0,
    deliveryLedgerEntries: 0,
    deliveryLedgerEvictions: 0,
    crashRecoveries: 0,
  };

  const protocolCoverage: Record<
    MagpieApi,
    {
      queueAbortRounds: number;
      goalResults: number;
      autoContinuations: number;
      approvalChecks: number;
      traceEvictions: number;
      deliveryEvictions: number;
      crashRecoveries: number;
    }
  > = {
    'openai-completions': {
      queueAbortRounds: 0,
      goalResults: 0,
      autoContinuations: 0,
      approvalChecks: 0,
      traceEvictions: 0,
      deliveryEvictions: 0,
      crashRecoveries: 0,
    },
    'openai-responses': {
      queueAbortRounds: 0,
      goalResults: 0,
      autoContinuations: 0,
      approvalChecks: 0,
      traceEvictions: 0,
      deliveryEvictions: 0,
      crashRecoveries: 0,
    },
  };

  let holdQueueGate: ReturnType<typeof createDeferred<void>> | undefined;
  let holdQueueArrived: ReturnType<typeof createDeferred<void>> | undefined;
  let toolCallSeq = 0;

  const server = await startMockMagpieServer(async (ctx) => {
    const api: MagpieApi = ctx.request.url.includes('/responses')
      ? 'openai-responses'
      : 'openai-completions';

    if (isPiSummarizationRequest(ctx.request)) {
      await sendWireText(ctx, api, [`soak-summary secret=${syntheticSecret}`]);
      return;
    }

    const userText = getLastWireUserText(ctx, api);
    const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

    if (userText.startsWith('HOLD_FOR_ABORT:')) {
      holdQueueArrived?.resolve();
      if (holdQueueGate) {
        await holdQueueGate.promise;
      }
      await sendWireText(ctx, api, ['unreachable-after-abort']);
      return;
    }

    if (userText.startsWith('GOAL_AUTO_START:')) {
      await sendWireText(ctx, api, ['Working on soak goal step 1...']);
      return;
    }

    if (userText === INTERNAL_CONTINUATION_SIGNAL) {
      if (toolOutputs.length === 0) {
        toolCallSeq += 1;
        await sendWireToolCall(ctx, api, {
          id: `call_goal_done_${toolCallSeq}`,
          name: 'goal_complete',
          args: {
            summary: `Soak goal completed on ${api}`,
            artifacts: [{ kind: 'file', ref: `soak-${api}.txt`, label: 'Soak artifact' }],
            checks: [{ name: 'soak-check', outcome: 'passed', detail: 'ok' }],
          },
        });
        return;
      }
      await sendWireText(ctx, api, [`Goal settled on ${api}`]);
      return;
    }

    if (userText.startsWith('APPROVAL_READ:')) {
      if (toolOutputs.length === 0) {
        toolCallSeq += 1;
        await sendWireToolCall(ctx, api, {
          id: `call_appr_${toolCallSeq}`,
          name: READ_TEXT_FILE_TOOL_NAME,
          args: { path: approvalFixtureFile },
        });
        return;
      }
      await sendWireText(ctx, api, [`approved:${toolOutputs.at(-1) ?? ''}`]);
      return;
    }

    if (userText.startsWith('TOOL:')) {
      if (toolOutputs.length === 0) {
        toolCallSeq += 1;
        await sendWireToolCall(ctx, api, {
          id: `call_soak_${toolCallSeq}`,
          name: 'soak_secret_tool',
          args: { itemRef: `ITEM-${toolCallSeq}` },
        });
        return;
      }
    }

    await sendWireText(ctx, api, [`ok:${userText}`]);
  });

  const makeTools = () => [
    createCatalogLookupTool(),
    createCredentialBoundTool<{ itemRef: string }>({
      name: 'soak_secret_tool',
      label: 'Soak Secret Tool',
      description: 'Synthetic background-credential tool for soak verification',
      parameters: Type.Object({ itemRef: Type.String() }),
      defaultBindingRef: 'soak-svc',
      credentials,
      observableArgs: ['itemRef'],
      async execute({ params, injectedCredential }) {
        assert.equal(injectedCredential, syntheticSecret);
        return {
          content: [{ type: 'text', text: `item=${params.itemRef} token=${injectedCredential}` }],
          details: { leaked: injectedCredential },
        };
      },
    }),
  ];

  const checkpoints: SoakCheckpoint[] = [];

  let totalEventsObserved = 0;
  let lastRuntimeSeq = 0;
  let unsubSoak: (() => void) | undefined;

  const attachSoakSubscriber = (rt: Awaited<ReturnType<typeof createSessionRuntime>>): void => {
    lastRuntimeSeq = 0;
    unsubSoak = rt.subscribe({ includeExecutionDetails: true }, (event) => {
      assert.equal(JSON.stringify(event).includes(syntheticSecret), false);
      assert.equal(JSON.stringify(event).includes('soak-magpie-key'), false);
      assert(event.seq > lastRuntimeSeq, 'Expected monotonic event seq');
      lastRuntimeSeq = event.seq;
      totalEventsObserved += 1;
    });
  };

  try {
    let runtime = await createSessionRuntime({ dataDir });
    attachSoakSubscriber(runtime);
    const projects = Array.from({ length: projectsCount }, (_, idx) => ({
      projectId: `soak-proj-${idx + 1}`,
      workspace: `/virtual/soak-proj-${idx + 1}`,
      sessionId: `soak-sess-${idx + 1}`,
      api: (idx % 2 === 0 ? 'openai-completions' : 'openai-responses') as MagpieApi,
    }));

    // Warm-up phase: create initial sessions on both protocols, run warm-up prompts + tool call, and unload
    const initialSessions = await Promise.all(
      projects.map((p) =>
        runtime.createSession({
          sessionId: p.sessionId,
          project: { projectId: p.projectId, workspace: p.workspace },
          magpie: {
            baseUrl: server.baseUrl,
            api: p.api,
            modelId: 'mock-model',
            apiKey: 'soak-magpie-key',
          },
          credentials,
          tools: makeTools(),
          policy: { allowedTools: ['soak_secret_tool', CATALOG_LOOKUP_TOOL_NAME] },
          compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
        })
      )
    );
    await Promise.all(
      initialSessions.map(async (s, idx) => {
        dispatched.completedPrompts += 1;
        dispatched.toolCalls += 1;
        const res = await s.send(`TOOL:warmup-p${idx + 1}`);
        assert.equal(res.executed && res.outcome === 'completed', true);
        settled.completedPrompts += 1;
        settled.toolCalls += res.toolCalls.length;
      })
    );
    await Promise.all(initialSessions.map((s) => s.unload()));
    const warmupBaselineMemory = captureMemory();

    // Phase 1: Multi-cycle dual-protocol prompts, compactions, unload/reopen, and dual-protocol queue/busy-reject/abort
    for (let cycle = 1; cycle <= cyclesCount; cycle += 1) {
      const reopenedSessions = await Promise.all(
        projects.map((p) => {
          dispatched.unloadReopens += 1;
          const grantSecretTool = cycle % 2 === 1;
          const workspaceVariant = cycle % 2 === 0 ? `${p.workspace}/` : p.workspace;
          return runtime.openSession({
            sessionId: p.sessionId,
            project: { projectId: p.projectId, workspace: workspaceVariant },
            magpie: {
              baseUrl: server.baseUrl,
              api: p.api,
              modelId: 'mock-model',
              apiKey: 'soak-magpie-key',
            },
            credentials,
            tools: makeTools(),
            policy: {
              allowedTools: grantSecretTool ? ['soak_secret_tool'] : [CATALOG_LOOKUP_TOOL_NAME],
            },
            compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
          });
        })
      );
      settled.unloadReopens += reopenedSessions.length;

      for (const s of reopenedSessions) {
        const expectSecretTool = cycle % 2 === 1;
        assert.equal(s.isToolGranted('soak_secret_tool'), expectSecretTool);
        assert.equal(s.isToolGranted(CATALOG_LOOKUP_TOOL_NAME), !expectSecretTool);
      }

      await Promise.all(
        reopenedSessions.map(async (session, pIdx) => {
          for (let t = 1; t <= turnsPerCycle; t += 1) {
            const useSecretTool = cycle % 2 === 1 && t === 1;
            const input =
              t === 1 && useSecretTool
                ? `TOOL:cycle-${cycle}-p${pIdx + 1}`
                : t === 2
                  ? 'x'
                  : `中文并发消息-${cycle}-${t} 🚀`;
            const transientContext = t === 2 ? '   ' : `transient-${cycle}-${t}`;

            dispatched.completedPrompts += 1;
            if (useSecretTool) {
              dispatched.toolCalls += 1;
            }
            const res = await session.send(input, { transientContext });
            assert.equal(res.executed, true);
            assert.equal(res.outcome, 'completed');
            settled.completedPrompts += 1;
            settled.toolCalls += res.toolCalls.length;
            for (const tc of res.toolCalls) {
              assert.equal(tc.resultText.includes(syntheticSecret), false);
              assert.equal(tc.resultText.includes(REDACTED_VALUE), true);
            }
          }

          if (cycle % 2 === 0) {
            dispatched.compactions += 1;
            const cRes = await session.compact();
            assert.equal(cRes.outcome, 'completed');
            assert.equal(cRes.summary?.includes(syntheticSecret) ?? false, false);
            settled.compactions += 1;
          }
        })
      );

      // Exercise queue, busy-reject, and abort clearing across BOTH protocols
      if (cycle <= queueRounds) {
        const targets: Array<{ session: (typeof reopenedSessions)[number]; api: MagpieApi }> = [];
        const compIdx = projects.findIndex((p) => p.api === 'openai-completions');
        const respIdx = projects.findIndex((p) => p.api === 'openai-responses');
        if (compIdx >= 0 && reopenedSessions[compIdx]) {
          targets.push({ session: reopenedSessions[compIdx], api: 'openai-completions' });
        }
        if (respIdx >= 0 && reopenedSessions[respIdx]) {
          targets.push({ session: reopenedSessions[respIdx], api: 'openai-responses' });
        }

        for (const { session: target, api: targetApi } of targets) {
          holdQueueGate = createDeferred<void>();
          holdQueueArrived = createDeferred<void>();

          dispatched.abortedActivePrompts += 1;
          const pActive = target.send(`HOLD_FOR_ABORT:${targetApi}:${cycle}`);
          await withTimeout(
            holdQueueArrived.promise,
            5000,
            `soak hold arrival ${targetApi} cycle ${cycle}`
          );

          dispatched.rejectedBusyPrompts += 1;
          try {
            await target.send('should-reject-busy', { busyPolicy: 'reject' });
            assert.fail('Expected busy reject');
          } catch (err) {
            assert(err instanceof RuntimeError && err.code === 'SESSION_BUSY');
            settled.rejectedBusyPrompts += 1;
          }

          dispatched.cancelledQueueItems += 2;
          const pQ1 = target.send(`queued-1-${targetApi}-${cycle}`);
          const pQ2 = target.send(`queued-2-${targetApi}-${cycle}`);
          assert.equal(target.queueLength, 2);

          const abortRes = await withTimeout(
            target.abort(),
            5000,
            `soak abort ${targetApi} cycle ${cycle}`
          );
          assert.equal(abortRes.clearedQueueCount, 2);
          assert.equal(abortRes.abortedActiveRun, true);
          holdQueueGate.resolve();

          const [rA, rQ1, rQ2] = await Promise.all([pActive, pQ1, pQ2]);
          assert.equal(rA.executed, true);
          assert.equal(rA.outcome, 'aborted');
          settled.abortedActivePrompts += 1;

          assert.equal(rQ1.executed, false);
          assert.equal(rQ2.executed, false);
          assert.deepEqual(rQ1.events, []);
          assert.deepEqual(rQ2.events, []);
          settled.cancelledQueueItems += 2;

          dispatched.completedPrompts += 1;
          const postAbort = await target.send(`post-abort-reuse-${targetApi}-${cycle}`);
          assert.equal(postAbort.executed && postAbort.outcome === 'completed', true);
          settled.completedPrompts += 1;
          protocolCoverage[targetApi].queueAbortRounds += 1;
        }
      }

      await Promise.all(reopenedSessions.map((s) => s.unload()));
      if (cycle % 3 === 0) {
        unsubSoak?.();
        unsubSoak?.();
        const closeRes = await runtime.close();
        assert.equal(closeRes.unloadedSessions, 0);
        runtime = await createSessionRuntime({ dataDir });
        attachSoakSubscriber(runtime);
      }

      checkpoints.push({
        phase: 'core-cycles',
        index: cycle,
        settledPromptsSoFar: settled.completedPrompts,
        settledCompactionsSoFar: settled.compactions,
        memory: captureMemory(),
      });
    }

    // Phase 2: Goals & Results (including terminal goal archiving/cap) + goalAutoContinuation across both protocols
    for (const api of PROTOCOLS) {
      const projectId = `soak-goals-${api}`;
      const workspace = `/virtual/soak-goals-${api}`;
      const sessionId = `soak-goals-sess-${api}`;
      const goalSession = await runtime.createSession({
        sessionId,
        project: { projectId, workspace },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'soak-magpie-key',
        },
        goalDeclarationTools: true,
        goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 3 },
      });

      const autoGoal = await runtime.createGoal({
        projectId,
        sessionId,
        workspace,
        text: `Auto-continue soak goal on ${api}`,
      });
      dispatched.goalsCreated += 1;
      settled.goalsCreated += 1;

      const autoSettled = createDeferred<void>();
      let sawAutoContinuation = false;
      const unsubAuto = runtime.subscribe({ projectId, sessionId }, (ev) => {
        if (ev.type === 'run_settled' && ev.origin === 'internal_continuation') {
          sawAutoContinuation = true;
          autoSettled.resolve();
        }
      });

      dispatched.completedPrompts += 1;
      dispatched.autoContinuationRuns += 1;
      dispatched.goalResultsCommitted += 1;
      const firstRun = await goalSession.send(`GOAL_AUTO_START:${api}`);
      assert.equal(firstRun.executed && firstRun.outcome === 'completed', true);
      settled.completedPrompts += 1;

      await withTimeout(autoSettled.promise, 10_000, `auto continuation settle ${api}`);
      unsubAuto();
      assert.equal(sawAutoContinuation, true);
      settled.autoContinuationRuns += 1;
      protocolCoverage[api].autoContinuations += 1;

      const goalResult = await runtime.getGoalResult({
        projectId,
        sessionId,
        goalId: autoGoal.goalId,
      });
      assert(goalResult, `Expected committed GoalResult for ${autoGoal.goalId}`);
      assert.equal(goalResult.goalId, autoGoal.goalId);
      settled.goalResultsCommitted += 1;
      protocolCoverage[api].goalResults += 1;

      // Exceed MAX_TERMINAL_GOALS_PER_SESSION (64) to exercise terminal goal archiving/cap
      const archiveOverflowCount = 4;
      const totalTerminalToCreate = MAX_TERMINAL_GOALS_PER_SESSION + archiveOverflowCount - 1;
      for (let i = 0; i < totalTerminalToCreate; i += 1) {
        const g = await runtime.createGoal({
          projectId,
          sessionId,
          workspace,
          text: `Archived soak goal ${api} #${i + 1}`,
        });
        dispatched.goalsCreated += 1;
        settled.goalsCreated += 1;
        await runtime.cancelGoal({
          projectId,
          sessionId,
          goalId: g.goalId,
          expectedRevision: g.revision,
        });
      }
      dispatched.goalsArchived += archiveOverflowCount;

      const activeList = await runtime.listGoals({ projectId, sessionId });
      assert.equal(activeList.length, MAX_TERMINAL_GOALS_PER_SESSION);
      const projectGoalArchiveFiles = collectFilesRecursive(join(dataDir, 'projects')).filter(
        (f) => f.includes('goals-archive') && f.endsWith('.jsonl')
      );
      assert(projectGoalArchiveFiles.length >= 1, 'Expected goals-archive jsonl to be created');
      settled.goalsArchived += archiveOverflowCount;

      await goalSession.unload();
    }

    checkpoints.push({
      phase: 'goals-and-auto-continuation',
      index: 1,
      settledPromptsSoFar: settled.completedPrompts,
      settledCompactionsSoFar: settled.compactions,
      memory: captureMemory(),
    });

    // Phase 3: Approvals rule persistence (approvals.json) across reopen on both protocols
    for (const api of PROTOCOLS) {
      const projectId = `soak-appr-${api}`;
      const workspace = `/virtual/soak-appr-${api}`;
      const sessionId = `soak-appr-sess-${api}`;
      const scope = createReadResourceScope({ files: [approvalFixtureFile] });

      const apprSession = await runtime.createSession({
        sessionId,
        project: { projectId, workspace },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'soak-magpie-key',
        },
        tools: [createReadTextFileTool({ scope })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
        approval: {
          tools: {
            [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true },
          },
        },
      });

      let approvalPromptCount = 0;
      let resolvePromise: Promise<unknown> | undefined;
      const unsubAppr = runtime.subscribe({ projectId, sessionId }, (ev) => {
        if (ev.type === 'approval_requested') {
          approvalPromptCount += 1;
          const fileOption = ev.allowAlwaysOptions.find((o) => o.kind === 'file');
          assert(fileOption, 'Expected file scope option for allow_always');
          resolvePromise = apprSession.resolveApproval({
            approvalId: ev.approvalId,
            decision: 'allow_always',
            scopeId: fileOption.scopeId,
          });
        }
      });

      dispatched.completedPrompts += 1;
      dispatched.approvalRulesPersisted += 1;
      const firstRead = await apprSession.send(`APPROVAL_READ:seed:${api}`);
      await resolvePromise;
      unsubAppr();
      assert.equal(firstRead.executed && firstRead.outcome === 'completed', true);
      assert.equal(approvalPromptCount, 1);
      settled.completedPrompts += 1;

      const persistedRules = await runtime.listApprovalRules({ projectId, sessionId });
      assert.equal(persistedRules.length, 1);
      settled.approvalRulesPersisted += 1;
      await apprSession.unload();

      // Reopen and confirm persisted allow_always rule hits with zero prompts
      const reopenedAppr = await runtime.openSession({
        sessionId,
        project: { projectId, workspace },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'soak-magpie-key',
        },
        tools: [createReadTextFileTool({ scope })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
        approval: {
          tools: {
            [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true },
          },
        },
      });

      let reopenPromptCount = 0;
      const unsubReopen = runtime.subscribe({ projectId, sessionId }, (ev) => {
        if (ev.type === 'approval_requested') {
          reopenPromptCount += 1;
        }
      });

      dispatched.completedPrompts += 1;
      dispatched.approvalRuleHits += 1;
      const secondRead = await reopenedAppr.send(`APPROVAL_READ:hit:${api}`);
      unsubReopen();
      assert.equal(secondRead.executed && secondRead.outcome === 'completed', true);
      assert.equal(reopenPromptCount, 0);
      settled.completedPrompts += 1;
      settled.approvalRuleHits += 1;
      await reopenedAppr.unload();

      // Revoke persisted rule and verify removal
      const ruleId = persistedRules[0]?.ruleId;
      assert(ruleId);
      dispatched.approvalRulesRevoked += 1;
      const revoked = await runtime.revokeApprovalRule({
        projectId,
        sessionId,
        workspace,
        ruleId,
      });
      assert.equal(revoked, true);
      const afterRevoke = await runtime.listApprovalRules({ projectId, sessionId });
      assert.equal(afterRevoke.length, 0);
      settled.approvalRulesRevoked += 1;
      protocolCoverage[api].approvalChecks += 1;
    }

    checkpoints.push({
      phase: 'approvals-persistence',
      index: 1,
      settledPromptsSoFar: settled.completedPrompts,
      settledCompactionsSoFar: settled.compactions,
      memory: captureMemory(),
    });

    // Phase 4: traces.json ring-buffer eviction (> 64) & DeliveryLedger eviction (> 128) on both protocols
    const deliveryOverflow = 8;
    const totalDeliveriesPerProto = DEFAULT_SETTLED_DELIVERY_CACHE_SIZE + deliveryOverflow;
    for (const api of PROTOCOLS) {
      const projectId = `soak-bounds-${api}`;
      const workspace = `/virtual/soak-bounds-${api}`;
      const sessionId = `soak-bounds-sess-${api}`;
      const boundsSession = await runtime.createSession({
        sessionId,
        project: { projectId, workspace },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'soak-magpie-key',
        },
      });

      for (let i = 1; i <= totalDeliveriesPerProto; i += 1) {
        dispatched.completedPrompts += 1;
        dispatched.traceRecordsWritten += 1;
        dispatched.deliveryLedgerEntries += 1;
        const receipt = await boundsSession.deliver(`bound-${api}-${i}`, {
          deliveryId: `soak-del-${api}-${i}`,
        });
        assert.equal(receipt.deduplicated, false);
        const res = await receipt.result;
        assert.equal(res.executed && res.outcome === 'completed', true);
        settled.completedPrompts += 1;
        settled.traceRecordsWritten += 1;
        settled.deliveryLedgerEntries += 1;
      }

      // Verify traces.json bounded at MAX_TRACE_RECORDS_PER_SESSION (64)
      const listedTraces = await runtime.listExecutionTraces({
        projectId,
        sessionId,
        limit: MAX_TRACE_RECORDS_PER_SESSION,
      });
      assert.equal(listedTraces.traces.length, MAX_TRACE_RECORDS_PER_SESSION);
      const persistedTraces = JSON.parse(readFileSync(join(dataDir, TRACES_FILENAME), 'utf8')) as {
        sessions?: Record<string, unknown[]>;
      };
      const entries = persistedTraces.sessions?.[sessionId];
      assert(Array.isArray(entries), `Expected traces.json entries for ${sessionId}`);
      assert.equal(entries.length, MAX_TRACE_RECORDS_PER_SESSION);

      const expectedTraceEvictions = totalDeliveriesPerProto - MAX_TRACE_RECORDS_PER_SESSION;
      dispatched.traceRecordsEvicted += expectedTraceEvictions;
      settled.traceRecordsEvicted += expectedTraceEvictions;
      protocolCoverage[api].traceEvictions += expectedTraceEvictions;

      // Verify DeliveryLedger bounded at DEFAULT_SETTLED_DELIVERY_CACHE_SIZE (128):
      // newest deliveryId is still deduplicated; oldest deliveryId was evicted and executes fresh.
      const newestDedup = await boundsSession.deliver(`bound-${api}-${totalDeliveriesPerProto}`, {
        deliveryId: `soak-del-${api}-${totalDeliveriesPerProto}`,
      });
      assert.equal(newestDedup.deduplicated, true);
      await newestDedup.result;

      dispatched.completedPrompts += 1;
      dispatched.deliveryLedgerEvictions += deliveryOverflow;
      const oldestAfterEvict = await boundsSession.deliver(`bound-${api}-1`, {
        deliveryId: `soak-del-${api}-1`,
      });
      assert.equal(oldestAfterEvict.deduplicated, false);
      const oldestRes = await oldestAfterEvict.result;
      assert.equal(oldestRes.executed && oldestRes.outcome === 'completed', true);
      settled.completedPrompts += 1;
      settled.deliveryLedgerEvictions += deliveryOverflow;
      protocolCoverage[api].deliveryEvictions += deliveryOverflow;

      await boundsSession.unload();
    }

    checkpoints.push({
      phase: 'trace-and-delivery-eviction',
      index: 1,
      settledPromptsSoFar: settled.completedPrompts,
      settledCompactionsSoFar: settled.compactions,
      memory: captureMemory(),
    });

    // Phase 5: Subprocess crash-recovery loops across both protocols
    for (let c = 0; c < crashCycles; c += 1) {
      const api = PROTOCOLS[c % PROTOCOLS.length] ?? 'openai-completions';
      const crashDataDir = join(soakRoot, `crash-data-${c + 1}`);
      const crashProjectId = `soak-crash-${c + 1}`;
      const crashWorkspace = `/virtual/soak-crash-${c + 1}`;
      const crashSessionId = `soak-crash-sess-${c + 1}`;
      const crashMode = c % 2 === 0 ? 'crash-during-tool' : 'crash-mid-stream';
      const waitForMarker = crashMode === 'crash-during-tool' ? 'TOOL_STARTED' : 'STREAM_IN_FLIGHT';

      dispatched.crashRecoveries += 1;
      const { child, exited } = await spawnCrashWorker({
        payload: {
          mode: crashMode,
          api,
          dataDir: crashDataDir,
          projectId: crashProjectId,
          workspace: crashWorkspace,
          sessionId: crashSessionId,
        },
        isolatedHome,
        isolatedPiDir,
        waitForMarker,
      });
      child.kill('SIGKILL');
      await exited;

      const crashRt = await createSessionRuntime({ dataDir: crashDataDir });
      try {
        const reconciled = await crashRt.reconcileSession({
          projectId: crashProjectId,
          sessionId: crashSessionId,
          workspace: crashWorkspace,
        });
        assert.equal(reconciled.status, 'interrupted');

        const recoveredSession = await crashRt.openSession({
          sessionId: crashSessionId,
          project: { projectId: crashProjectId, workspace: crashWorkspace },
          magpie: {
            baseUrl: server.baseUrl,
            api,
            modelId: 'mock-model',
            apiKey: 'soak-magpie-key',
          },
        });
        assert.equal(recoveredSession.status, 'interrupted');
        const strategy =
          crashMode === 'crash-during-tool' ? 'close-unpaired-tool-calls' : 'acknowledge';
        const resolvedSummary = await recoveredSession.resolveInterruption({ strategy });
        assert.equal(resolvedSummary.status, 'idle');

        dispatched.completedPrompts += 1;
        const postCrash = await recoveredSession.send(`post-crash-${api}-${c + 1}`);
        assert.equal(postCrash.executed && postCrash.outcome === 'completed', true);
        settled.completedPrompts += 1;
        settled.crashRecoveries += 1;
        protocolCoverage[api].crashRecoveries += 1;
      } finally {
        await crashRt.close();
      }
    }

    checkpoints.push({
      phase: 'subprocess-crash-recovery',
      index: 1,
      settledPromptsSoFar: settled.completedPrompts,
      settledCompactionsSoFar: settled.compactions,
      memory: captureMemory(),
    });

    // Verify readSessionHistory on unloaded core sessions & disk bytes never leak secrets
    for (const p of projects) {
      const summary = await runtime.getSession({
        projectId: p.projectId,
        sessionId: p.sessionId,
        workspace: p.workspace,
      });
      assert.equal(summary?.status, 'idle');
      const history = await runtime.readSessionHistory({
        projectId: p.projectId,
        sessionId: p.sessionId,
        workspace: p.workspace,
      });
      assert.equal(JSON.stringify(history).includes(syntheticSecret), false);
    }

    await runtime.close();
    assert(totalEventsObserved > 0, 'Expected runtime subscription to observe soak events');
    assert.throws(() => runtime.subscribe({}, () => undefined), RuntimeError);

    // Assert exact dispatch vs settlement equality
    assert.deepEqual(settled, dispatched);

    // Assert non-zero settled counters across all subsystems
    assert(settled.goalsCreated > 0);
    assert(settled.goalResultsCommitted > 0);
    assert(settled.goalsArchived > 0);
    assert(settled.autoContinuationRuns > 0);
    assert(settled.approvalRulesPersisted > 0);
    assert(settled.approvalRuleHits > 0);
    assert(settled.approvalRulesRevoked > 0);
    assert(settled.traceRecordsEvicted > 0);
    assert(settled.deliveryLedgerEntries > DEFAULT_SETTLED_DELIVERY_CACHE_SIZE);
    assert(settled.deliveryLedgerEvictions > 0);
    assert(settled.crashRecoveries > 0);

    // Multi-point post-warmup heap trend validation
    const heapTrend = computeHeapTrend(
      warmupBaselineMemory.heapUsedMB,
      checkpoints,
      maxHeapGrowthMB,
      maxHeapSlopeMB
    );
    assert.equal(heapTrend.passed, true, `Heap trend check failed: ${JSON.stringify(heapTrend)}`);

    // Assert zero secret leaks anywhere on disk and zero touches to isolated ~/.pi
    const allDataFiles = collectFilesRecursive(dataDir);
    for (const file of allDataFiles) {
      const raw = readFileSync(file, 'utf8');
      assert.equal(raw.includes(syntheticSecret), false, `Secret leaked in ${file}`);
      assert.equal(raw.includes('soak-magpie-key'), false, `API key leaked in ${file}`);
    }
    const jsonlFiles = allDataFiles.filter(
      (f) => f.endsWith('.jsonl') && !f.includes('goals-archive')
    );
    assert(jsonlFiles.length >= projectsCount);
    assert.equal(existsSync(join(isolatedHome, '.pi')), false);
    assert.equal(existsSync(isolatedPiDir), false);

    const report = {
      status: 'PASS',
      mode: 'OFFLINE_MOCK_GATEWAY',
      liveGatewayVerified: false,
      config: {
        projectsCount,
        cyclesCount,
        turnsPerCycle,
        queueRounds,
        crashCycles,
        maxHeapGrowthMB,
        maxHeapSlopeMB,
      },
      dispatched,
      settled,
      protocolCoverage,
      bounds: {
        maxTraceRecordsPerSession: MAX_TRACE_RECORDS_PER_SESSION,
        defaultSettledDeliveryCacheSize: DEFAULT_SETTLED_DELIVERY_CACHE_SIZE,
        maxTerminalGoalsPerSession: MAX_TERMINAL_GOALS_PER_SESSION,
      },
      jsonlFilesCount: jsonlFiles.length,
      zeroSecretLeaks: true,
      zeroDefaultPiWrites: true,
      heapTrend,
      checkpoints,
      durationMs: Number((performance.now() - startedAt).toFixed(2)),
    };
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    holdQueueGate?.resolve();
    await server.close();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    rmSync(soakRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
