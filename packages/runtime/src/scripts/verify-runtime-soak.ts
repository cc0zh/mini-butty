import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  CATALOG_LOOKUP_TOOL_NAME,
  createCatalogLookupTool,
  type MagpieApi,
  REDACTED_VALUE,
} from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  isPiSummarizationRequest,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  Type,
  withTimeout,
} from '@mini-butty/engine/testing';
import {
  createCredentialBoundTool,
  createInMemoryCredentialStore,
  createSessionRuntime,
  RuntimeError,
} from '../index.js';

interface MemorySnapshot {
  readonly heapUsedMB: number;
  readonly heapTotalMB: number;
  readonly rssMB: number;
}

interface SoakCheckpoint {
  readonly cycle: number;
  readonly settledPromptsSoFar: number;
  readonly settledCompactionsSoFar: number;
  readonly memory: MemorySnapshot;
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

async function main(): Promise<void> {
  const startedAt = performance.now();
  const projectsCount = parsePositiveIntEnv('RUNTIME_SOAK_PROJECTS', 3);
  const cyclesCount = parsePositiveIntEnv('RUNTIME_SOAK_UNLOAD_CYCLES', 6);
  const turnsPerCycle = parsePositiveIntEnv('RUNTIME_SOAK_TURNS_PER_CYCLE', 4);
  const queueRounds = parsePositiveIntEnv('RUNTIME_SOAK_QUEUE_ROUNDS', 6);

  const soakRoot = mkdtempSync(join(tmpdir(), 'mini-butty-rt-soak-'));
  const dataDir = join(soakRoot, 'runtime-data');
  const isolatedHome = join(soakRoot, 'isolated-home');
  const isolatedPiDir = join(soakRoot, 'isolated-pi');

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
  };
  const settled = {
    completedPrompts: 0,
    abortedActivePrompts: 0,
    cancelledQueueItems: 0,
    rejectedBusyPrompts: 0,
    compactions: 0,
    toolCalls: 0,
    unloadReopens: 0,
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
    if (userText.startsWith('HOLD_FOR_ABORT:')) {
      holdQueueArrived?.resolve();
      if (holdQueueGate) {
        await holdQueueGate.promise;
      }
      await sendWireText(ctx, api, ['unreachable-after-abort']);
      return;
    }

    if (userText.startsWith('TOOL:')) {
      const bodyStr = JSON.stringify(ctx.request.body);
      const alreadyHasToolResult =
        bodyStr.includes('"role":"tool"') || bodyStr.includes('function_call_output');
      if (!alreadyHasToolResult) {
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

    // Create initial sessions concurrently across projects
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

    // Unload all initial sessions cleanly before cycling
    await Promise.all(initialSessions.map((s) => s.unload()));

    for (let cycle = 1; cycle <= cyclesCount; cycle += 1) {
      // Reopen all projects concurrently (alternating permissions & workspace format variants)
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

      // Verify reopen permission check updated granted tools accurately
      for (const s of reopenedSessions) {
        const expectSecretTool = cycle % 2 === 1;
        assert.equal(s.isToolGranted('soak_secret_tool'), expectSecretTool);
        assert.equal(s.isToolGranted(CATALOG_LOOKUP_TOOL_NAME), !expectSecretTool);
      }

      // Run concurrent turns across all projects (including minimal 1-char, CJK, whitespace transientContext, and tools)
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

          // Compact every 2nd cycle on each project
          if (cycle % 2 === 0) {
            dispatched.compactions += 1;
            const cRes = await session.compact();
            assert.equal(cRes.outcome, 'completed');
            assert.equal(cRes.summary?.includes(syntheticSecret) ?? false, false);
            settled.compactions += 1;
          }
        })
      );

      // Exercise queue, reject, and abort clearing on project 0 every cycle up to queueRounds
      if (cycle <= queueRounds) {
        const target = reopenedSessions[0];
        assert(target);
        holdQueueGate = createDeferred<void>();
        holdQueueArrived = createDeferred<void>();

        dispatched.abortedActivePrompts += 1;
        const pActive = target.send(`HOLD_FOR_ABORT:${cycle}`);
        await withTimeout(holdQueueArrived.promise, 5000, `soak hold arrival cycle ${cycle}`);

        dispatched.rejectedBusyPrompts += 1;
        try {
          await target.send('should-reject-busy', { busyPolicy: 'reject' });
          assert.fail('Expected busy reject');
        } catch (err) {
          assert(err instanceof RuntimeError && err.code === 'SESSION_BUSY');
          settled.rejectedBusyPrompts += 1;
        }

        dispatched.cancelledQueueItems += 2;
        const pQ1 = target.send(`queued-1-${cycle}`);
        const pQ2 = target.send(`queued-2-${cycle}`);
        assert.equal(target.queueLength, 2);

        const abortRes = await withTimeout(target.abort(), 5000, `soak abort cycle ${cycle}`);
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

        // Verify post-abort reuse works cleanly
        dispatched.completedPrompts += 1;
        const postAbort = await target.send(`post-abort-reuse-${cycle}`);
        assert.equal(postAbort.executed && postAbort.outcome === 'completed', true);
        settled.completedPrompts += 1;
      }

      // Unload all sessions; on every 3rd cycle also restart Runtime to exercise full close/reopen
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
        cycle,
        settledPromptsSoFar: settled.completedPrompts,
        settledCompactionsSoFar: settled.compactions,
        memory: captureMemory(),
      });
    }

    // Verify readSessionHistory on unloaded sessions & disk bytes never leak secrets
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

    // Assert zero secret leaks anywhere on disk and zero touches to isolated ~/.pi
    const indexBytes = readFileSync(join(dataDir, 'index.json'), 'utf8');
    assert.equal(indexBytes.includes(syntheticSecret), false);
    assert.equal(indexBytes.includes('soak-magpie-key'), false);

    const jsonlFiles = collectFilesRecursive(join(dataDir, 'projects')).filter((f) =>
      f.endsWith('.jsonl')
    );
    assert.equal(jsonlFiles.length, projectsCount);
    for (const jf of jsonlFiles) {
      const raw = readFileSync(jf, 'utf8');
      assert.equal(raw.includes(syntheticSecret), false);
      assert.equal(raw.includes('soak-magpie-key'), false);
    }
    assert.equal(existsSync(join(isolatedHome, '.pi')), false);
    assert.equal(existsSync(isolatedPiDir), false);

    const report = {
      status: 'PASS',
      mode: 'OFFLINE_MOCK_GATEWAY',
      liveGatewayVerified: false,
      config: { projectsCount, cyclesCount, turnsPerCycle, queueRounds },
      dispatched,
      settled,
      jsonlFilesCount: jsonlFiles.length,
      zeroSecretLeaks: true,
      zeroDefaultPiWrites: true,
      singlePointNotLeakProof: true,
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
