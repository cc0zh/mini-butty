import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineEvent, HostToolDefinition } from '@mini-butty/engine';
import {
  createDeferred,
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
      promise: pendingPromise,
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
});
