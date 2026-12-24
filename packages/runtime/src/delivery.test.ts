import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  EngineEvent,
  HostToolDefinition,
  MagpieApi,
  TransientContextItem,
} from '@mini-butty/engine';
import {
  createDeferred,
  flushAsyncQueues,
  getLastWireUserText,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  Type,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  computeDeliveryPayloadDigest,
  DEFAULT_SETTLED_DELIVERY_CACHE_SIZE,
  DeliveryLedger,
  normalizeDeliveryId,
} from './delivery.js';
import {
  createSessionRuntime,
  RuntimeError,
  type RuntimeSendResult,
  type SessionRuntime,
} from './index.js';
import { makeCancelledSendResult } from './lifecycle.js';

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

describe('[Module Unit] Delivery ID validation, payload digest, and bounded DeliveryLedger', () => {
  it('validates, trims, and auto-generates deliveryId across boundary and format variants', () => {
    const auto1 = normalizeDeliveryId();
    const auto2 = normalizeDeliveryId(undefined);
    expect(auto1.length).toBeGreaterThan(0);
    expect(auto2.length).toBeGreaterThan(0);
    expect(auto1).not.toBe(auto2);

    expect(normalizeDeliveryId('a')).toBe('a');
    expect(normalizeDeliveryId('  deliv-trim-01  ')).toBe('deliv-trim-01');

    for (const bad of ['', '   ', '\t\n', 'bad\0id', 123 as unknown as string]) {
      expect(() => normalizeDeliveryId(bad)).toThrow(RuntimeError);
    }
  });

  it('computes canonical payload digests covering input, explicit runId, and transientContext', () => {
    const base = computeDeliveryPayloadDigest('hello', undefined, undefined);
    expect(computeDeliveryPayloadDigest('hello', undefined, '')).toBe(base);
    expect(computeDeliveryPayloadDigest('hello', undefined, '   ')).toBe(base);
    expect(computeDeliveryPayloadDigest('hello', undefined, [])).toBe(base);

    expect(computeDeliveryPayloadDigest('hello ', undefined, undefined)).not.toBe(base);
    expect(computeDeliveryPayloadDigest('hello', 'run-1', undefined)).not.toBe(base);

    const ctxStr = computeDeliveryPayloadDigest('hello', undefined, 'note-a');
    expect(computeDeliveryPayloadDigest('hello', undefined, ['note-a'])).toBe(ctxStr);
    expect(computeDeliveryPayloadDigest('hello', undefined, { content: '  note-a ' })).toBe(ctxStr);
    expect(
      computeDeliveryPayloadDigest('hello', undefined, { label: 'L1', content: 'note-a' })
    ).not.toBe(ctxStr);
  });

  it('bounds settled history to 128 entries, strips events, and never evicts active entries', async () => {
    const ledger = new DeliveryLedger();
    expect(DEFAULT_SETTLED_DELIVERY_CACHE_SIZE).toBe(128);

    const pendingPromise = Promise.resolve(
      makeCancelledSendResult('s1', 'active-queued', 'r-active', 'session_aborted')
    );
    ledger.registerActive({
      deliveryId: 'active-queued',
      runId: 'r-active',
      acceptedAt: '2026-12-25T00:00:00.000Z',
      payloadDigest: 'digest-active',
      settlement: pendingPromise,
    });

    for (let i = 0; i < 130; i += 1) {
      const id = `settled-${i}`;
      const result: RuntimeSendResult = {
        sessionId: 's1',
        deliveryId: id,
        runId: `run-${i}`,
        executed: true,
        outcome: 'completed',
        settled: true,
        text: `text-${i}`,
        streamedText: `text-${i}`,
        toolCalls: [],
        events: [
          {
            type: 'run_start',
            sessionId: 's1',
            runId: `run-${i}`,
            seq: 1,
            timestampMs: 1,
            inputLength: 5,
          },
        ],
        durationMs: 1,
      };
      ledger.recordPreSettled({
        deliveryId: id,
        runId: `run-${i}`,
        acceptedAt: '2026-12-25T00:00:00.000Z',
        payloadDigest: `digest-${i}`,
        status: 'completed',
        result,
      });
    }

    expect(ledger.activeCount).toBe(1);
    expect(ledger.settledCount).toBe(128);
    expect(ledger.lookup('active-queued')?.kind).toBe('active');
    expect(ledger.lookup('settled-0')).toBeUndefined();
    expect(ledger.lookup('settled-1')).toBeUndefined();
    const kept = ledger.lookup('settled-2');
    expect(kept?.kind).toBe('settled');
    if (kept?.kind === 'settled') {
      const retryRes = await ledger.createSettledResultPromise(kept);
      expect(retryRes.events).toEqual([]);
    }

    ledger.clear();
    expect(ledger.activeCount).toBe(0);
    expect(ledger.settledCount).toBe(0);
  });
});

describe('[Runtime Contract] Stage 3.2.1 Step 1: deliveryId, immediate receipt, dedup, and conflict', () => {
  const tempRoots: string[] = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  function createIsolatedTestEnv(prefix: string) {
    const root = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(root);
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

  it('provides immediate acceptance receipts distinguishing running vs queued, deduplicates retries across states without side-effects, and detects payload conflicts', async () => {
    const env = createIsolatedTestEnv('mini-butty-321-s1-');
    try {
      const firstArrived = createDeferred<void>();
      const releaseFirst = createDeferred<void>();
      const secondArrived = createDeferred<void>();
      const releaseSecond = createDeferred<void>();
      let modelRequests = 0;
      let toolCalls = 0;

      const echoTool: HostToolDefinition = {
        name: 'echo_counter',
        label: 'Echo Counter',
        description: 'Counts deterministic tool invocations',
        parameters: Type.Object({ tag: Type.String() }),
        async execute(_id, params: { tag: string }) {
          toolCalls += 1;
          return {
            content: [{ type: 'text', text: `tool:${params.tag}:${toolCalls}` }],
            details: { count: toolCalls },
          };
        },
      };

      const server = await startMockMagpieServer(async (ctx) => {
        modelRequests += 1;
        const userText = getLastWireUserText(ctx, 'openai-completions');
        if (userText === 'first-prompt') {
          if (ctx.request.id === 1) {
            firstArrived.resolve();
            await releaseFirst.promise;
            return sendWireToolCall(ctx, 'openai-completions', {
              id: 'tc-1',
              name: 'echo_counter',
              args: { tag: 'alpha' },
            });
          }
          return sendWireText(ctx, 'openai-completions', ['done:first']);
        }
        if (userText === 'second-prompt') {
          secondArrived.resolve();
          await releaseSecond.promise;
        }
        return sendWireText(ctx, 'openai-completions', [`done:${userText}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const session = await rt.createSession({
        sessionId: 'sess-321-dedup',
        project: { projectId: 'p-321', workspace: '/virtual/p-321' },
        magpie: {
          baseUrl: server.baseUrl,
          api: 'openai-completions',
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [echoTool],
        policy: { allowedTools: ['echo_counter'] },
        queue: { busyPolicy: 'queue', maxQueueSize: 2 },
      });

      // 1. Immediate receipt for idle session -> initialStatus: 'running', auto-generated deliveryId
      const receipt1 = await session.deliver('first-prompt', {
        runId: 'run-first',
        transientContext: 'ctx-1',
      });
      expect(receipt1.deliveryId.length).toBeGreaterThan(0);
      expect(receipt1.runId).toBe('run-first');
      expect(receipt1.initialStatus).toBe('running');
      expect(receipt1.deduplicated).toBe(false);
      expect(receipt1.queuePosition).toBeUndefined();

      await withTimeout(firstArrived.promise, 5000, 'first prompt arrived at mock server');

      // 2. Queued receipts while running -> initialStatus: 'queued' (never falsely 'running')
      const receipt2 = await session.deliver('second-prompt', {
        deliveryId: '  deliv-second  ',
        transientContext: ['ctx-2'],
      });
      expect(receipt2.deliveryId).toBe('deliv-second');
      expect(receipt2.initialStatus).toBe('queued');
      expect(receipt2.queuePosition).toBe(0);
      expect(receipt2.deduplicated).toBe(false);

      const receipt3 = await session.deliver('third-prompt', {
        deliveryId: 'deliv-third',
      });
      expect(receipt3.initialStatus).toBe('queued');
      expect(receipt3.queuePosition).toBe(1);
      expect(session.queueLength).toBe(2);

      // 3. Queue full rejects new deliveryId AND does NOT record it in dedup
      await expect(
        session.deliver('rejected-full', { deliveryId: 'deliv-rejected-full' })
      ).rejects.toMatchObject({ code: 'QUEUE_FULL' });
      await expect(
        session.send('rejected-busy', { deliveryId: 'deliv-rejected-busy', busyPolicy: 'reject' })
      ).rejects.toMatchObject({ code: 'SESSION_BUSY' });

      // 4. Retry active (running) delivery with aborted second signal & busyPolicy: 'reject' -> deduplicated, no cancel!
      const secondRunSignal = new AbortController();
      secondRunSignal.abort();
      const retryRunning = await session.deliver('first-prompt', {
        deliveryId: receipt1.deliveryId,
        runId: 'run-first',
        transientContext: { content: 'ctx-1' },
        busyPolicy: 'reject',
        signal: secondRunSignal.signal,
      });
      expect(retryRunning.deduplicated).toBe(true);
      expect(retryRunning.initialStatus).toBe('running');
      expect(retryRunning.runId).toBe('run-first');

      // 5. Retry queued delivery while queue is FULL & with aborted second signal -> deduplicated, no QUEUE_FULL, no cancel!
      const queuedRetrySignal = new AbortController();
      const retryQueued = await session.deliver('second-prompt', {
        deliveryId: 'deliv-second',
        transientContext: 'ctx-2',
        signal: queuedRetrySignal.signal,
      });
      queuedRetrySignal.abort(); // Must NOT cancel original queued item
      expect(retryQueued.deduplicated).toBe(true);
      expect(retryQueued.initialStatus).toBe('queued');
      expect(retryQueued.queuePosition).toBe(0);
      expect(session.queueLength).toBe(2);

      // 6. Conflict with same deliveryId (different input / explicit runId / transientContext) -> DELIVERY_CONFLICT, leaves original intact
      await expect(
        session.deliver('first-prompt-modified', {
          deliveryId: receipt1.deliveryId,
          runId: 'run-first',
          transientContext: 'ctx-1',
        })
      ).rejects.toMatchObject({ code: 'DELIVERY_CONFLICT' });
      await expect(
        session.send('second-prompt', {
          deliveryId: 'deliv-second',
          transientContext: 'ctx-DIFFERENT',
        })
      ).rejects.toMatchObject({ code: 'DELIVERY_CONFLICT' });
      await expect(
        session.deliver('third-prompt', {
          deliveryId: 'deliv-third',
          runId: 'different-explicit-run',
        })
      ).rejects.toMatchObject({ code: 'DELIVERY_CONFLICT' });

      // Release first & second prompts
      releaseFirst.resolve();
      const res1 = await withTimeout(receipt1.result, 5000, 'receipt1 settle');
      const retryRunningRes = await withTimeout(retryRunning.result, 5000, 'retry running settle');
      expect(res1.executed).toBe(true);
      expect(res1.deliveryId).toBe(receipt1.deliveryId);
      expect(res1.text).toBe('done:first');
      expect(retryRunningRes.text).toBe('done:first');
      expect(toolCalls).toBe(1);

      await withTimeout(secondArrived.promise, 5000, 'second prompt arrived');
      releaseSecond.resolve();
      const [res2, retryRes2, res3] = await withTimeout(
        Promise.all([receipt2.result, retryQueued.result, receipt3.result]),
        5000,
        'queued receipts settle'
      );
      expect(res2.executed && res2.text).toBe('done:second-prompt');
      expect(retryRes2.deliveryId).toBe('deliv-second');
      expect(retryRes2.executed && retryRes2.text).toBe('done:second-prompt');
      expect(res3.executed && res3.text).toBe('done:third-prompt');

      const requestsBeforeSettledRetries = modelRequests;
      // 7. Retry after completed -> reuses terminal state, zero extra requests, compact result (events: [])
      const retryCompleted = await session.deliver('first-prompt', {
        deliveryId: receipt1.deliveryId,
        runId: 'run-first',
        transientContext: 'ctx-1',
      });
      expect(retryCompleted.deduplicated).toBe(true);
      expect(retryCompleted.initialStatus).toBe('completed');
      const retryCompletedRes = await retryCompleted.result;
      expect(retryCompletedRes.executed && retryCompletedRes.text).toBe('done:first');
      expect(retryCompletedRes.events).toEqual([]);
      expect(modelRequests).toBe(requestsBeforeSettledRetries);
      expect(toolCalls).toBe(1);

      // 8. Previously rejected deliveryId ('deliv-rejected-full') was NOT recorded, so it now succeeds (even with changed input)
      const acceptedAfterDrain = await session.send('now-accepted-new-text', {
        deliveryId: 'deliv-rejected-full',
      });
      expect(acceptedAfterDrain.executed && acceptedAfterDrain.text).toBe(
        'done:now-accepted-new-text'
      );

      // 9. Preserves runId compatibility when deliveryId is omitted (two calls with same runId execute twice)
      const compat1 = await session.send('compat-a', { runId: 'shared-run-compat' });
      const compat2 = await session.send('compat-b', { runId: 'shared-run-compat' });
      expect(compat1.deliveryId).not.toBe(compat2.deliveryId);
      expect(compat1.runId).toBe('shared-run-compat');
      expect(compat2.runId).toBe('shared-run-compat');
      expect(compat1.executed && compat1.text).toBe('done:compat-a');
      expect(compat2.executed && compat2.text).toBe('done:compat-b');
    } finally {
      env.restoreEnv();
    }
  });

  it('reuses aborted terminal state on retry, allows resend with new deliveryId, isolates across sessions, releases on unload, and never writes deliveryId to disk', async () => {
    const env = createIsolatedTestEnv('mini-butty-321-s1-iso-');
    try {
      const heldArrived = createDeferred<void>();
      let outboundCount = 0;

      const server = await startMockMagpieServer(async (ctx) => {
        outboundCount += 1;
        const userText = getLastWireUserText(ctx, 'openai-completions');
        if (userText === 'hang-then-abort') {
          heldArrived.resolve();
          await ctx.wait(10_000);
          return;
        }
        await sendWireText(ctx, 'openai-completions', [`reply:${userText}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const magpie = {
        baseUrl: server.baseUrl,
        api: 'openai-completions' as const,
        modelId: 'mock-model',
        apiKey: 'mock-key',
      };

      const sessA = await rt.createSession({
        sessionId: 'sess-A',
        project: { projectId: 'p-iso', workspace: '/virtual/p-iso' },
        magpie,
      });
      const sessB = await rt.createSession({
        sessionId: 'sess-B',
        project: { projectId: 'p-iso', workspace: '/virtual/p-iso' },
        magpie,
      });

      // Abort active + queued item -> retry aborted queued item reuses aborted terminal state
      const rActive = await sessA.deliver('hang-then-abort', { deliveryId: 'deliv-hang' });
      await withTimeout(heldArrived.promise, 5000, 'hang-then-abort arrival');

      const rQueued = await sessA.deliver('queued-to-abort', { deliveryId: 'deliv-q-abort' });
      expect(rQueued.initialStatus).toBe('queued');

      await sessA.abort();
      const [resActive, resQueued] = await Promise.all([rActive.result, rQueued.result]);
      expect(resActive.outcome).toBe('aborted');
      expect(resQueued.executed).toBe(false);
      if (!resQueued.executed) {
        expect(resQueued.cancellationReason).toBe('session_aborted');
      }

      const requestsBeforeRetry = outboundCount;
      const retryAborted = await sessA.deliver('queued-to-abort', { deliveryId: 'deliv-q-abort' });
      expect(retryAborted.deduplicated).toBe(true);
      expect(retryAborted.initialStatus).toBe('aborted');
      const retryAbortedRes = await retryAborted.result;
      expect(retryAbortedRes.executed).toBe(false);
      expect(outboundCount).toBe(requestsBeforeRetry);

      // Active resend with a NEW deliveryId executes cleanly
      const resent = await sessA.deliver('queued-to-abort', { deliveryId: 'deliv-q-resend-2' });
      expect(resent.deduplicated).toBe(false);
      const resentRes = await resent.result;
      expect(resentRes.executed && resentRes.text).toBe('reply:queued-to-abort');

      // Different session instance is completely independent for same deliveryId
      const sessBReceipt = await sessB.deliver('different-body-same-id-in-B', {
        deliveryId: 'deliv-q-resend-2',
      });
      expect(sessBReceipt.deduplicated).toBe(false);
      const sessBRes = await sessBReceipt.result;
      expect(sessBRes.executed && sessBRes.text).toBe('reply:different-body-same-id-in-B');

      // Bounded 128 settled eviction via public API (pre-aborted items settle immediately without model calls,
      // while an active/queued item is also verified or evicted cleanly)
      for (let i = 0; i < 130; i += 1) {
        const preAborted = new AbortController();
        preAborted.abort();
        const r = await sessA.deliver(`evict-body-${i}`, {
          deliveryId: `evict-${i}`,
          signal: preAborted.signal,
        });
        expect(r.deduplicated).toBe(false);
        expect(r.initialStatus).toBe('aborted');
      }
      // evict-2 is still within recent 128 window -> conflict if payload differs, deduplicated if same
      await expect(
        sessA.deliver('evict-body-2-conflict', { deliveryId: 'evict-2' })
      ).rejects.toMatchObject({ code: 'DELIVERY_CONFLICT' });

      // evict-0 & evict-1 evicted from 128-entry window -> reusing 'evict-0' is fresh (not deduplicated)
      const afterEvictOld = await sessA.deliver('evict-body-0-new', { deliveryId: 'evict-0' });
      expect(afterEvictOld.deduplicated).toBe(false);
      const afterEvictOldRes = await afterEvictOld.result;
      expect(afterEvictOldRes.executed && afterEvictOldRes.text).toBe('reply:evict-body-0-new');

      // Unload and reopen releases dedup ledger
      await sessA.unload();
      const reopenedA = await rt.openSession({
        sessionId: 'sess-A',
        project: { projectId: 'p-iso', workspace: '/virtual/p-iso' },
        magpie,
      });
      const afterReopen = await reopenedA.deliver('fresh-after-reopen', {
        deliveryId: 'deliv-q-resend-2',
      });
      expect(afterReopen.deduplicated).toBe(false);
      const afterReopenRes = await afterReopen.result;
      expect(afterReopenRes.executed && afterReopenRes.text).toBe('reply:fresh-after-reopen');

      // Neither index.json nor Pi JSONL stores deliveryId or delivery ledger
      await reopenedA.unload();
      await sessB.unload();
      for (const file of collectFilesRecursive(env.dataDir)) {
        if (file.endsWith('index.json') || file.endsWith('.jsonl')) {
          const content = readFileSync(file, 'utf8');
          expect(content).not.toContain('deliv-q-resend-2');
          expect(content).not.toContain('deliv-q-abort');
          expect(content).not.toContain('deliveryId');
        }
      }
    } finally {
      env.restoreEnv();
    }
  });

  it('exposes immutable queue snapshots, withdraws single pending items cleanly without side effects, and handles both dequeue/withdraw interleavings', async () => {
    const env = createIsolatedTestEnv('mini-butty-321-s2-');
    try {
      const firstArrived = createDeferred<void>();
      const releaseFirst = createDeferred<void>();
      const fourthArrived = createDeferred<void>();
      const releaseFourth = createDeferred<void>();
      const seenInputs: string[] = [];
      let toolInvocations = 0;

      const gatedTool: HostToolDefinition = {
        name: 'step2_tool',
        label: 'Step 2 Tool',
        description: 'Records tool invocations',
        parameters: Type.Object({ item: Type.String() }),
        async execute(_id, params: { item: string }) {
          toolInvocations += 1;
          return {
            content: [{ type: 'text', text: `ok:${params.item}` }],
            details: {},
          };
        },
      };

      const server = await startMockMagpieServer(async (ctx) => {
        const userText = getLastWireUserText(ctx, 'openai-completions');
        seenInputs.push(userText);
        if (userText === 'active-1') {
          firstArrived.resolve();
          await releaseFirst.promise;
        } else if (userText === 'item-4-running') {
          fourthArrived.resolve();
          await releaseFourth.promise;
        }
        await sendWireText(ctx, 'openai-completions', [`done:${userText}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const session = await rt.createSession({
        sessionId: 'sess-321-step2',
        project: { projectId: 'p-321-s2', workspace: '/virtual/p-321-s2' },
        magpie: {
          baseUrl: server.baseUrl,
          api: 'openai-completions',
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [gatedTool],
        policy: { allowedTools: ['step2_tool'] },
      });

      expect(session.getQueueSnapshot()).toEqual([]);

      // Hold item 1 active
      const d1 = await session.deliver('active-1', { deliveryId: 'd-1' });
      await withTimeout(firstArrived.promise, 5000, 'active-1 arrival');

      // Enqueue 3 items: d-2, d-3 (middle to withdraw), d-4 (to test dequeue-before-withdraw)
      const d3Events: EngineEvent[] = [];
      const d2 = await session.deliver('item-2', { deliveryId: 'd-2' });
      const d3 = await session.deliver('item-3-withdrawn', {
        deliveryId: 'd-3',
        onEvent: (ev) => d3Events.push(ev),
      });
      const d4 = await session.deliver('item-4-running', { deliveryId: 'd-4' });

      // Read-only queue snapshot shows exact FIFO positions and resists external mutation
      const snap1 = session.getQueueSnapshot();
      expect(snap1.map((q) => ({ id: q.deliveryId, pos: q.position }))).toEqual([
        { id: 'd-2', pos: 0 },
        { id: 'd-3', pos: 1 },
        { id: 'd-4', pos: 2 },
      ]);
      expect(Object.isFrozen(snap1)).toBe(true);
      expect(Object.isFrozen(snap1[0])).toBe(true);
      expect(() => {
        (snap1 as unknown as unknown[]).push({ deliveryId: 'tamper' });
      }).toThrow(TypeError);
      expect(() => {
        (snap1[0] as unknown as { position: number }).position = 99;
      }).toThrow(TypeError);
      expect(session.queueLength).toBe(3);

      // Order A: Withdraw BEFORE dequeue (middle item d-3)
      const w3 = session.withdrawDelivery('  d-3  ');
      expect(w3).toEqual({
        deliveryId: 'd-3',
        withdrawn: true,
        status: 'withdrawn',
        reason: 'withdrawn',
      });
      const res3 = await withTimeout(d3.result, 5000, 'withdrawn d-3 settles immediately');
      expect(res3.executed).toBe(false);
      expect(res3.outcome).toBe('aborted');
      expect(res3.events).toEqual([]);
      if (!res3.executed) {
        expect(res3.cancellationReason).toBe('delivery_withdrawn');
      }
      expect(d3Events).toEqual([]);

      // Remaining queued items keep strict FIFO order
      const snap2 = session.getQueueSnapshot();
      expect(snap2.map((q) => ({ id: q.deliveryId, pos: q.position }))).toEqual([
        { id: 'd-2', pos: 0 },
        { id: 'd-4', pos: 1 },
      ]);

      // Repeat withdraw of d-3 reports already_withdrawn
      expect(session.withdrawDelivery('d-3')).toEqual({
        deliveryId: 'd-3',
        withdrawn: false,
        status: 'withdrawn',
        reason: 'already_withdrawn',
      });

      // Retry of withdrawn delivery reuses withdrawn terminal state without re-queuing or running
      const retryWithdrawn = await session.deliver('item-3-withdrawn', { deliveryId: 'd-3' });
      expect(retryWithdrawn.deduplicated).toBe(true);
      expect(retryWithdrawn.initialStatus).toBe('withdrawn');
      const retryWithdrawnRes = await retryWithdrawn.result;
      expect(retryWithdrawnRes.executed).toBe(false);
      if (!retryWithdrawnRes.executed) {
        expect(retryWithdrawnRes.cancellationReason).toBe('delivery_withdrawn');
      }
      await expect(session.deliver('item-3-changed', { deliveryId: 'd-3' })).rejects.toMatchObject({
        code: 'DELIVERY_CONFLICT',
      });

      // Active d-1 was never disturbed -> release d-1 -> d-2 completes -> d-4 starts and holds
      releaseFirst.resolve();
      const [res1, res2] = await withTimeout(
        Promise.all([d1.result, d2.result]),
        5000,
        'd-1 and d-2 complete'
      );
      expect(res1.executed && res1.text).toBe('done:active-1');
      expect(res2.executed && res2.text).toBe('done:item-2');

      // Order B: Dequeue BEFORE withdraw (d-4 has started running at mock server)
      await withTimeout(fourthArrived.promise, 5000, 'd-4 started running');
      const w4Running = session.withdrawDelivery('d-4');
      expect(w4Running).toEqual({
        deliveryId: 'd-4',
        withdrawn: false,
        status: 'running',
        reason: 'already_running',
      });

      // d-4 was NOT stopped and completes cleanly
      releaseFourth.resolve();
      const res4 = await withTimeout(d4.result, 5000, 'd-4 completes normally');
      expect(res4.executed && res4.text).toBe('done:item-4-running');

      // Withdraw after settled -> already_settled
      expect(session.withdrawDelivery('d-4')).toEqual({
        deliveryId: 'd-4',
        withdrawn: false,
        status: 'completed',
        reason: 'already_settled',
      });

      // Unknown deliveryId -> not_found; invalid blank/NUL -> INVALID_CONFIG
      expect(session.withdrawDelivery('never-existed')).toEqual({
        deliveryId: 'never-existed',
        withdrawn: false,
        status: 'not_found',
        reason: 'not_found',
      });
      expect(() => session.withdrawDelivery('')).toThrow(RuntimeError);
      expect(() => session.withdrawDelivery('   ')).toThrow(RuntimeError);
      expect(() => session.withdrawDelivery('bad\0id')).toThrow(RuntimeError);

      // Verify d-3 produced zero model requests, zero tools, and zero JSONL transcript entries
      expect(seenInputs).toEqual(['active-1', 'item-2', 'item-4-running']);
      expect(toolInvocations).toBe(0);
      const historyTexts = session
        .getMessages()
        .map((m) => JSON.stringify(m))
        .join('\n');
      expect(historyTexts).not.toContain('item-3-withdrawn');

      // Resending same content with a NEW deliveryId executes cleanly
      const d3Resend = await session.deliver('item-3-withdrawn', { deliveryId: 'd-3-new-id' });
      const d3ResendRes = await withTimeout(d3Resend.result, 5000, 'd-3 resend completes');
      expect(d3ResendRes.executed && d3ResendRes.text).toBe('done:item-3-withdrawn');

      // Unload clears queue snapshot & withdraw reports session_unloaded
      await session.unload();
      expect(session.getQueueSnapshot()).toEqual([]);
      expect(session.withdrawDelivery('d-4')).toEqual({
        deliveryId: 'd-4',
        withdrawn: false,
        status: 'not_found',
        reason: 'session_unloaded',
      });
    } finally {
      env.restoreEnv();
    }
  });

  it('preserves abort() queue clearing, runtime.close() settlement, and openai-responses protocol compatibility alongside single withdrawal', async () => {
    const env = createIsolatedTestEnv('mini-butty-321-s2-compat-');
    try {
      let holdArrived = createDeferred<void>();
      const server = await startMockMagpieServer(async (ctx) => {
        const userText = getLastWireUserText(ctx, 'openai-responses');
        if (userText === 'hold-resp') {
          holdArrived.resolve();
          await ctx.wait(10_000);
          return;
        }
        await sendWireText(ctx, 'openai-responses', [`resp:${userText}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const session = await rt.createSession({
        sessionId: 'sess-resp-compat',
        project: { projectId: 'p-resp', workspace: '/virtual/p-resp' },
        magpie: {
          baseUrl: server.baseUrl,
          api: 'openai-responses',
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
      });

      const rHold = await session.deliver('hold-resp', { deliveryId: 'resp-hold' });
      await withTimeout(holdArrived.promise, 5000, 'openai-responses hold arrived');

      const rWithdraw = await session.deliver('w-item', { deliveryId: 'resp-w' });
      const rKeep = await session.deliver('keep-item', { deliveryId: 'resp-keep' });

      expect(session.withdrawDelivery('resp-w').withdrawn).toBe(true);
      expect(session.queueLength).toBe(1);

      const abortRes = await withTimeout(session.abort(), 5000, 'abort after single withdraw');
      expect(abortRes).toEqual({ clearedQueueCount: 1, abortedActiveRun: true });

      const [resHold, resWithdraw, resKeep] = await Promise.all([
        rHold.result,
        rWithdraw.result,
        rKeep.result,
      ]);
      expect(resHold.outcome).toBe('aborted');
      expect(resWithdraw.executed).toBe(false);
      if (!resWithdraw.executed) {
        expect(resWithdraw.cancellationReason).toBe('delivery_withdrawn');
      }
      expect(resKeep.executed).toBe(false);
      if (!resKeep.executed) {
        expect(resKeep.cancellationReason).toBe('session_aborted');
      }

      // Reusable after abort, then verify runtime.close() settles queued delivery
      const okSend = await session.send('post-abort-ok', { deliveryId: 'resp-ok' });
      expect(okSend.executed && okSend.text).toBe('resp:post-abort-ok');

      holdArrived = createDeferred<void>();
      const rHold2 = await session.deliver('hold-resp', { deliveryId: 'resp-hold-2' });
      await withTimeout(holdArrived.promise, 5000, 'openai-responses hold-2 arrived');
      const rCloseQueued = await session.deliver('close-queued', { deliveryId: 'resp-close-q' });
      expect(rCloseQueued.initialStatus).toBe('queued');

      await withTimeout(rt.close(), 5000, 'runtime.close()');
      const [resHold2, resCloseQ] = await Promise.all([rHold2.result, rCloseQueued.result]);
      expect(resHold2.outcome).toBe('aborted');
      expect(resCloseQ.executed).toBe(false);
      if (!resCloseQ.executed) {
        expect(resCloseQ.cancellationReason).toBe('runtime_closed');
      }
    } finally {
      env.restoreEnv();
    }
  });

  for (const api of [
    'openai-completions',
    'openai-responses',
  ] as const satisfies readonly MagpieApi[]) {
    it(`snapshots transientContext and runId at acceptance without freezing caller objects while preserving signal and onEvent (${api})`, async () => {
      const env = createIsolatedTestEnv(`mini-butty-321-repro1-${api}-`);
      try {
        const holdArrived = createDeferred<void>();
        const releaseHold = createDeferred<void>();
        const wireBodies: string[] = [];

        const server = await startMockMagpieServer(async (ctx) => {
          const userText = getLastWireUserText(ctx, api);
          wireBodies.push(JSON.stringify(ctx.request.body));
          if (userText === 'hold-gate') {
            holdArrived.resolve();
            await releaseHold.promise;
          }
          await sendWireText(ctx, api, [`reply:${userText}`]);
        });
        servers.push(server);

        const rt = await createSessionRuntime({ dataDir: env.dataDir });
        runtimes.push(rt);

        const session = await rt.createSession({
          sessionId: `sess-repro1-${api}`,
          project: { projectId: 'p-repro1', workspace: '/virtual/p-repro1' },
          magpie: {
            baseUrl: server.baseUrl,
            api,
            modelId: 'mock-model',
            apiKey: 'mock-key',
          },
        });

        // Case A: Idle pre-exec wait (deliver + send) — caller mutates options & transientContext immediately after call
        const preExecCtxItem: { label?: string; content: string } = {
          label: 'lbl-orig',
          content: 'ctx-preexec-original',
        };
        const preExecCtxArr: TransientContextItem[] = [preExecCtxItem];
        const preExecEvents: EngineEvent[] = [];
        const preExecOpts: {
          deliveryId: string;
          runId: string;
          transientContext: TransientContextItem[];
          onEvent: (ev: EngineEvent) => void;
        } = {
          deliveryId: 'repro1-preexec-deliver',
          runId: 'run-preexec-orig',
          transientContext: preExecCtxArr,
          onEvent: (ev) => preExecEvents.push(ev),
        };

        const preReceiptPromise = session.deliver('preexec-deliver-msg', preExecOpts);

        // Mutate immediately (before in_flight index write finishes & before host prompt runs)
        expect(Object.isFrozen(preExecOpts)).toBe(false);
        expect(Object.isFrozen(preExecCtxArr)).toBe(false);
        expect(Object.isFrozen(preExecCtxItem)).toBe(false);
        preExecOpts.transientContext = [{ label: 'lbl-hack', content: 'ctx-replaced-prop' }];
        preExecOpts.runId = 'run-replaced';
        preExecCtxItem.content = 'ctx-mutated-nested';
        preExecCtxItem.label = 'lbl-mutated';
        preExecCtxArr.push({ content: 'ctx-pushed-item' });

        const preReceipt = await preReceiptPromise;
        const preRes = await withTimeout(preReceipt.result, 5000, 'pre-exec deliver settle');
        expect(preRes.executed).toBe(true);
        expect(preRes.runId).toBe('run-preexec-orig');
        expect(
          preExecEvents.some((e) => e.type === 'run_start' && e.runId === 'run-preexec-orig')
        ).toBe(true);

        const preExecBody = wireBodies[0] ?? '';
        expect(preExecBody).toContain('ctx-preexec-original');
        expect(preExecBody).toContain('lbl-orig');
        expect(preExecBody).not.toContain('ctx-mutated-nested');
        expect(preExecBody).not.toContain('ctx-pushed-item');
        expect(preExecBody).not.toContain('ctx-replaced-prop');

        // Case B: Queued deliver() and send() while busy, plus live AbortSignal & onEvent preservation
        const holdReceipt = await session.deliver('hold-gate', { deliveryId: 'repro1-hold' });
        await withTimeout(holdArrived.promise, 5000, 'hold-gate arrival');

        const queuedItem: { label?: string; content: string } = {
          label: 'q-label',
          content: 'q-ctx-original',
        };
        const queuedArr: TransientContextItem[] = [queuedItem];
        const queuedEvents: EngineEvent[] = [];
        const queuedOpts: {
          deliveryId: string;
          runId: string;
          transientContext: TransientContextItem[];
          onEvent: (ev: EngineEvent) => void;
        } = {
          deliveryId: 'repro1-queued-deliver',
          runId: 'run-q-deliver-orig',
          transientContext: queuedArr,
          onEvent: (ev) => queuedEvents.push(ev),
        };
        const qDeliverReceipt = await session.deliver('queued-deliver-msg', queuedOpts);

        // Mutate queued deliver options & nested array while queued
        expect(Object.isFrozen(queuedOpts)).toBe(false);
        expect(Object.isFrozen(queuedArr)).toBe(false);
        expect(Object.isFrozen(queuedItem)).toBe(false);
        queuedOpts.transientContext = [{ content: 'q-prop-replaced' }];
        queuedOpts.runId = 'run-q-replaced';
        queuedItem.content = 'q-ctx-mutated';
        queuedItem.label = 'q-label-mutated';
        queuedArr.splice(0, 1, { content: 'q-spliced' });

        // Also test send() with queued mutation
        const sendItem: { label?: string; content: string } = {
          label: 's-label',
          content: 's-ctx-original',
        };
        const sendArr: TransientContextItem[] = [sendItem];
        const sendOpts: {
          deliveryId: string;
          runId: string;
          transientContext: TransientContextItem[];
        } = {
          deliveryId: 'repro1-queued-send',
          runId: 'run-q-send-orig',
          transientContext: sendArr,
        };
        const qSendPromise = session.send('queued-send-msg', sendOpts);
        sendOpts.transientContext = ['s-prop-replaced'] as unknown as TransientContextItem[];
        sendItem.content = 's-ctx-mutated';
        sendArr.push({ content: 's-ctx-pushed' });

        // Also verify original AbortSignal still cancels in real time even if options.signal is replaced
        const abortCtrl = new AbortController();
        const abortCtrlReplacement = new AbortController();
        const abortOpts: {
          deliveryId: string;
          transientContext: TransientContextItem[];
          signal: AbortSignal;
        } = {
          deliveryId: 'repro1-queued-signal',
          transientContext: [{ content: 'abort-ctx' }],
          signal: abortCtrl.signal,
        };
        const qAbortReceipt = await session.deliver('queued-abort-msg', abortOpts);
        abortOpts.signal = abortCtrlReplacement.signal;
        abortCtrl.abort();
        const qAbortRes = await withTimeout(qAbortReceipt.result, 5000, 'original signal abort');
        expect(qAbortRes.executed).toBe(false);
        if (!qAbortRes.executed) {
          expect(qAbortRes.cancellationReason).toBe('caller_signal_aborted');
        }

        const wireCountBeforeRelease = wireBodies.length;
        releaseHold.resolve();

        const [holdRes, qDeliverRes, qSendRes] = await withTimeout(
          Promise.all([holdReceipt.result, qDeliverReceipt.result, qSendPromise]),
          5000,
          'queued deliveries settle'
        );
        expect(holdRes.executed).toBe(true);
        expect(qDeliverRes.executed && qDeliverRes.runId).toBe('run-q-deliver-orig');
        expect(qSendRes.executed && qSendRes.runId).toBe('run-q-send-orig');
        expect(queuedEvents.some((e) => e.type === 'run_end')).toBe(true);

        const queuedBodies = wireBodies.slice(wireCountBeforeRelease);
        expect(queuedBodies).toHaveLength(2);
        expect(queuedBodies[0]).toContain('q-ctx-original');
        expect(queuedBodies[0]).toContain('q-label');
        expect(queuedBodies[0]).not.toContain('q-ctx-mutated');
        expect(queuedBodies[0]).not.toContain('q-spliced');
        expect(queuedBodies[0]).not.toContain('q-prop-replaced');

        expect(queuedBodies[1]).toContain('s-ctx-original');
        expect(queuedBodies[1]).toContain('s-label');
        expect(queuedBodies[1]).not.toContain('s-ctx-mutated');
        expect(queuedBodies[1]).not.toContain('s-ctx-pushed');
        expect(queuedBodies[1]).not.toContain('s-prop-replaced');

        // Dedup checks: old content hits cache (no extra requests), new/mutated content reports DELIVERY_CONFLICT
        const requestsBeforeRetries = wireBodies.length;
        const retryOldDeliver = await session.deliver('queued-deliver-msg', {
          deliveryId: 'repro1-queued-deliver',
          runId: 'run-q-deliver-orig',
          transientContext: [{ label: 'q-label', content: 'q-ctx-original' }],
        });
        expect(retryOldDeliver.deduplicated).toBe(true);
        expect(retryOldDeliver.initialStatus).toBe('completed');

        const retryOldSend = await session.send('queued-send-msg', {
          deliveryId: 'repro1-queued-send',
          runId: 'run-q-send-orig',
          transientContext: [{ label: 's-label', content: 's-ctx-original' }],
        });
        expect(retryOldSend.executed && retryOldSend.text).toBe('reply:queued-send-msg');

        await expect(
          session.deliver('queued-deliver-msg', {
            deliveryId: 'repro1-queued-deliver',
            runId: 'run-q-deliver-orig',
            transientContext: [{ label: 'q-label-mutated', content: 'q-ctx-mutated' }],
          })
        ).rejects.toMatchObject({ code: 'DELIVERY_CONFLICT' });

        await expect(
          session.send('queued-send-msg', {
            deliveryId: 'repro1-queued-send',
            runId: 'run-q-send-orig',
            transientContext: ['s-prop-replaced'],
          })
        ).rejects.toMatchObject({ code: 'DELIVERY_CONFLICT' });

        expect(wireBodies.length).toBe(requestsBeforeRetries);
      } finally {
        env.restoreEnv();
      }
    });
  }

  it('isolates result snapshots across concurrent in-flight/queued callers, settled cache, and both registration/mutation orders without unhandledRejection', async () => {
    const env = createIsolatedTestEnv('mini-butty-321-repro2-');
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const activeArrived = createDeferred<void>();
      const releaseActive = createDeferred<void>();
      const queuedArrived = createDeferred<void>();
      const releaseQueued = createDeferred<void>();
      let modelCalls = 0;
      let toolCalls = 0;
      let runningTurn = 0;
      let queuedTurn = 0;

      const nestedTool: HostToolDefinition = {
        name: 'nested_tool',
        label: 'Nested Tool',
        description: 'Returns deterministic result for nested args',
        parameters: Type.Object({
          nested: Type.Object({ tag: Type.String(), items: Type.Array(Type.String()) }),
        }),
        async execute(_id, params: { nested: { tag: string; items: string[] } }) {
          toolCalls += 1;
          return {
            content: [{ type: 'text', text: `ok:${params.nested.tag}` }],
            details: { ok: true },
          };
        },
      };

      const server = await startMockMagpieServer(async (ctx) => {
        modelCalls += 1;
        const userText = getLastWireUserText(ctx, 'openai-completions');
        if (userText === 'running-work') {
          runningTurn += 1;
          if (runningTurn === 1) {
            activeArrived.resolve();
            await releaseActive.promise;
            return sendWireToolCall(ctx, 'openai-completions', {
              id: 'tc-run-1',
              name: 'nested_tool',
              args: { nested: { tag: 'orig-run', items: ['a', 'b'] } },
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            });
          }
          return sendWireText(ctx, 'openai-completions', ['done:running'], {
            usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
          });
        }
        if (userText === 'queued-work') {
          queuedTurn += 1;
          if (queuedTurn === 1) {
            queuedArrived.resolve();
            await releaseQueued.promise;
            return sendWireToolCall(ctx, 'openai-completions', {
              id: 'tc-q-1',
              name: 'nested_tool',
              args: { nested: { tag: 'orig-queued', items: ['q1'] } },
              usage: { prompt_tokens: 20, completion_tokens: 7, total_tokens: 27 },
            });
          }
          return sendWireText(ctx, 'openai-completions', ['done:queued'], {
            usage: { prompt_tokens: 22, completion_tokens: 8, total_tokens: 30 },
          });
        }
        return sendWireText(ctx, 'openai-completions', [`done:${userText}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const session = await rt.createSession({
        sessionId: 'sess-repro2',
        project: { projectId: 'p-repro2', workspace: '/virtual/p-repro2' },
        magpie: {
          baseUrl: server.baseUrl,
          api: 'openai-completions',
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [nestedTool],
        policy: { allowedTools: ['nested_tool'] },
        redaction: { mode: 'sensitive-only' },
      });

      // --- Part 1: Running concurrent retry (mixed send + deliver), forward mutation order ---
      const pFirstSend = session.send('running-work', { deliveryId: 'deliv-run' });
      await withTimeout(activeArrived.promise, 5000, 'running-work arrival');

      const rConcurrentDeliver = await session.deliver('running-work', { deliveryId: 'deliv-run' });
      expect(rConcurrentDeliver.deduplicated).toBe(true);
      expect(rConcurrentDeliver.initialStatus).toBe('running');

      const pConcurrentSend = session.send('running-work', { deliveryId: 'deliv-run' });

      // First waiter registers .then() FIRST and mutates toolCalls, nested args, and usage in place
      const pFirstMutated = pFirstSend.then((res) => {
        if (res.executed) {
          (res.toolCalls as unknown as unknown[]).push({
            toolCallId: 'injected-by-first',
            toolName: 'fake_tool',
            args: {},
            isError: false,
            resultText: 'fake',
          });
          const firstArgs = res.toolCalls[0]?.args as {
            nested: { tag: string; items: string[] };
          };
          firstArgs.nested.tag = 'mutated-by-first';
          firstArgs.nested.items.push('z-by-first');
          if (res.usage) {
            (res.usage as { input: number }).input = 999_999;
          }
        }
        return res;
      });

      const pSecondRead = rConcurrentDeliver.result;
      const pThirdRead = pConcurrentSend;

      // --- Part 2: Queued concurrent retry (deliver + send), reverse mutation order (retry mutates first!) ---
      const qFirstDeliver = await session.deliver('queued-work', { deliveryId: 'deliv-q' });
      expect(qFirstDeliver.initialStatus).toBe('queued');
      const qRetrySend = session.send('queued-work', { deliveryId: 'deliv-q' });
      const qRetryDeliver = await session.deliver('queued-work', { deliveryId: 'deliv-q' });
      expect(qRetryDeliver.deduplicated).toBe(true);
      expect(qRetryDeliver.initialStatus).toBe('queued');

      // Reverse order: retry registers .then() FIRST and mutates before qFirstDeliver reads
      const qRetryMutatedFirst = qRetrySend.then((res) => {
        if (res.executed) {
          (res.toolCalls as unknown as unknown[]).push({
            toolCallId: 'injected-by-retry',
            toolName: 'fake_retry_tool',
            args: {},
            isError: false,
            resultText: 'fake',
          });
          const qArgs = res.toolCalls[0]?.args as { nested: { tag: string; items: string[] } };
          qArgs.nested.tag = 'mutated-by-retry';
          qArgs.nested.items.push('z-by-retry');
        }
        return res;
      });

      // Release Part 1
      releaseActive.resolve();
      const [resFirst, resSecond, resThird] = await withTimeout(
        Promise.all([pFirstMutated, pSecondRead, pThirdRead]),
        5000,
        'Part 1 running results'
      );

      expect(resFirst.executed && resFirst.toolCalls.length).toBe(2);
      expect(resSecond.executed && resSecond.toolCalls.length).toBe(1);
      expect(resThird.executed && resThird.toolCalls.length).toBe(1);
      if (resSecond.executed && resThird.executed) {
        expect(resSecond.toolCalls[0]?.args).toEqual({
          nested: { tag: 'orig-run', items: ['a', 'b'] },
        });
        expect(resThird.toolCalls[0]?.args).toEqual({
          nested: { tag: 'orig-run', items: ['a', 'b'] },
        });
        expect(resSecond.usage?.input).not.toBe(999_999);
        expect(resThird.usage?.input).not.toBe(999_999);
      }

      // Settled cache also stays unpolluted
      const settledRetry = await session.deliver('running-work', { deliveryId: 'deliv-run' });
      expect(settledRetry.deduplicated).toBe(true);
      expect(settledRetry.initialStatus).toBe('completed');
      const settledRes = await settledRetry.result;
      expect(settledRes.executed && settledRes.toolCalls.length).toBe(1);
      if (settledRes.executed) {
        expect(settledRes.toolCalls[0]?.args).toEqual({
          nested: { tag: 'orig-run', items: ['a', 'b'] },
        });
        expect(settledRes.events).toEqual([]);
      }

      // Release Part 2
      await withTimeout(queuedArrived.promise, 5000, 'queued-work arrival');
      releaseQueued.resolve();
      const [resQRetryMutated, resQFirst, resQThird] = await withTimeout(
        Promise.all([qRetryMutatedFirst, qFirstDeliver.result, qRetryDeliver.result]),
        5000,
        'Part 2 queued results'
      );

      expect(resQRetryMutated.executed && resQRetryMutated.toolCalls.length).toBe(2);
      expect(resQFirst.executed && resQFirst.toolCalls.length).toBe(1);
      expect(resQThird.executed && resQThird.toolCalls.length).toBe(1);
      if (resQFirst.executed && resQThird.executed) {
        expect(resQFirst.toolCalls[0]?.args).toEqual({
          nested: { tag: 'orig-queued', items: ['q1'] },
        });
        expect(resQThird.toolCalls[0]?.args).toEqual({
          nested: { tag: 'orig-queued', items: ['q1'] },
        });
      }

      expect(modelCalls).toBe(4); // 2 turns for running-work + 2 turns for queued-work
      expect(toolCalls).toBe(2);

      // --- Part 3: Rejected execution + unawaited / late-awaited receipts do not emit unhandledRejection ---
      await session.unload();
      await rt.close();

      // Test index write failure on a fresh runtime where only receipt is taken or awaited late
      const failDataDir = join(env.root, 'fail-data');
      const failRt = await createSessionRuntime({ dataDir: failDataDir });
      runtimes.push(failRt);
      const failSess = await failRt.createSession({
        sessionId: 'sess-reject-no-unhandled',
        project: { projectId: 'p-fail', workspace: '/virtual/p-fail' },
        magpie: {
          baseUrl: server.baseUrl,
          api: 'openai-completions',
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
      });
      // Force pre-exec index write failure by replacing index.json with a directory
      const idxPath = join(failDataDir, 'index.json');
      const idxBackup = join(failDataDir, 'index.json.bak');
      renameSync(idxPath, idxBackup);
      mkdirSync(idxPath);
      try {
        // 1) Take receipt ONLY (never await receipt1.result)
        const receiptNoAwait = await failSess.deliver('will-reject-write', {
          deliveryId: 'deliv-fail-1',
        });
        expect(receiptNoAwait.deliveryId).toBe('deliv-fail-1');

        // 2) Concurrent retry, awaited LATE after queues flush
        const receiptLateAwait = await failSess.deliver('will-reject-write', {
          deliveryId: 'deliv-fail-1',
        });
        await flushAsyncQueues();

        // Late await still preserves exact WRITE_FAILED RuntimeError
        await expect(receiptLateAwait.result).rejects.toMatchObject({ code: 'WRITE_FAILED' });

        // 3) Settled retry also preserves WRITE_FAILED without unhandledRejection
        const receiptSettledRetry = await failSess.deliver('will-reject-write', {
          deliveryId: 'deliv-fail-1',
        });
        expect(receiptSettledRetry.deduplicated).toBe(true);
        expect(receiptSettledRetry.initialStatus).toBe('failed');
        await flushAsyncQueues();
        await expect(receiptSettledRetry.result).rejects.toMatchObject({ code: 'WRITE_FAILED' });
      } finally {
        rmSync(idxPath, { recursive: true, force: true });
        if (existsSync(idxBackup)) {
          renameSync(idxBackup, idxPath);
        }
      }
      await failSess.unload();
      await flushAsyncQueues();
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      env.restoreEnv();
    }
  });
});
