import type { EngineEvent } from '@mini-butty/engine';
import { createDeferred, flushAsyncQueues } from '@mini-butty/engine/testing';
import { describe, expect, it } from 'vitest';
import { RuntimeError } from './errors.js';
import {
  mapEngineEventToRuntimeEventPayload,
  parseRuntimeSubscribeOptions,
  RuntimeEventDispatcher,
  sanitizeRuntimeErrorCode,
} from './events.js';
import type { RuntimeEvent } from './types.js';

describe('[Module Unit] Stage 3.2.2-C event subscription filter, redaction, and dispatcher', () => {
  it('validates subscribe options strictly and rejects invalid filters instead of wildcarding', () => {
    expect(parseRuntimeSubscribeOptions({})).toEqual({ includeExecutionDetails: false });
    expect(
      parseRuntimeSubscribeOptions({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        includeExecutionDetails: true,
      })
    ).toEqual({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      includeExecutionDetails: true,
    });

    const invalidOptionInputs: unknown[] = [
      undefined,
      null,
      'proj-1',
      123,
      [],
      () => undefined,
      { project: 'proj-1' },
      { session: 'sess-1' },
      { workspace: '/tmp/ws' },
      { projectId: undefined },
      { sessionId: undefined },
      { projectId: '' },
      { projectId: '   ' },
      { projectId: null },
      { projectId: 42 },
      { projectId: ' bad-leading-space' },
      { projectId: '../escape' },
      { sessionId: '' },
      { sessionId: '  ' },
      { sessionId: null },
      { sessionId: 'a/b' },
      { includeExecutionDetails: undefined },
      { includeExecutionDetails: 'true' },
      { includeExecutionDetails: 1 },
      { includeExecutionDetails: null },
    ];

    for (const bad of invalidOptionInputs) {
      expect(() => parseRuntimeSubscribeOptions(bad as never)).toThrow(RuntimeError);
    }

    const dispatcher = new RuntimeEventDispatcher();
    expect(() => dispatcher.subscribe({}, null as never)).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG' })
    );
  });

  it('filters by all, projectId, sessionId, both, and includeExecutionDetails with monotonic seq gaps', () => {
    const dispatcher = new RuntimeEventDispatcher();
    const allStatus: RuntimeEvent[] = [];
    const projAOnly: RuntimeEvent[] = [];
    const sess2Only: RuntimeEvent[] = [];
    const bothMatch: RuntimeEvent[] = [];
    const withDetails: RuntimeEvent[] = [];

    const unsubAll = dispatcher.subscribe({}, (ev) => allStatus.push(ev));
    dispatcher.subscribe({ projectId: 'proj-A' }, (ev) => projAOnly.push(ev));
    dispatcher.subscribe({ sessionId: 'sess-2' }, (ev) => sess2Only.push(ev));
    dispatcher.subscribe({ projectId: 'proj-B', sessionId: 'sess-2' }, (ev) => bothMatch.push(ev));
    dispatcher.subscribe({ includeExecutionDetails: true }, (ev) => withDetails.push(ev));

    expect(dispatcher.hasDetailSubscribers()).toBe(true);

    dispatcher.emit({
      type: 'session_opened',
      projectId: 'proj-A',
      sessionId: 'sess-1',
      mode: 'create',
      status: 'idle',
    });
    dispatcher.emit({
      type: 'tool_started',
      projectId: 'proj-A',
      sessionId: 'sess-1',
      runId: 'r-1',
      deliveryId: 'd-1',
      toolCallId: 'tc-1',
      toolName: 'catalog_lookup',
    });
    dispatcher.emit({
      type: 'session_opened',
      projectId: 'proj-B',
      sessionId: 'sess-2',
      mode: 'open',
      status: 'idle',
    });
    dispatcher.emit({
      type: 'run_settled',
      projectId: 'proj-A',
      sessionId: 'sess-2',
      kind: 'prompt',
      runId: 'r-2',
      deliveryId: 'd-2',
      executed: true,
      outcome: 'completed',
      settled: true,
      sessionStatus: 'idle',
      interrupted: false,
    });

    // Global stream with details sees contiguous seq 1..4
    expect(withDetails.map((e) => [e.seq, e.type])).toEqual([
      [1, 'session_opened'],
      [2, 'tool_started'],
      [3, 'session_opened'],
      [4, 'run_settled'],
    ]);

    // Default status-only stream skips seq 2 (tool_started) -> visible gap 1, 3, 4
    expect(allStatus.map((e) => [e.seq, e.type])).toEqual([
      [1, 'session_opened'],
      [3, 'session_opened'],
      [4, 'run_settled'],
    ]);
    expect(projAOnly.map((e) => [e.seq, e.type])).toEqual([
      [1, 'session_opened'],
      [4, 'run_settled'],
    ]);
    expect(sess2Only.map((e) => [e.seq, e.type])).toEqual([
      [3, 'session_opened'],
      [4, 'run_settled'],
    ]);
    expect(bothMatch.map((e) => [e.seq, e.type])).toEqual([[3, 'session_opened']]);

    // Idempotent unsubscribe
    unsubAll();
    unsubAll();
    dispatcher.emit({
      type: 'session_unloaded',
      projectId: 'proj-A',
      sessionId: 'sess-1',
      reason: 'unload',
      status: 'idle',
    });
    expect(allStatus).toHaveLength(3);
    expect(projAOnly.map((e) => [e.seq, e.type])).toEqual([
      [1, 'session_opened'],
      [4, 'run_settled'],
      [5, 'session_unloaded'],
    ]);
  });

  it('prevents nested re-entrant emits in listener 1 from overtaking smaller seq on listener 2', () => {
    const dispatcher = new RuntimeEventDispatcher();
    const seen1: number[] = [];
    const seen2: number[] = [];

    dispatcher.subscribe({}, (ev) => {
      seen1.push(ev.seq);
      if (ev.seq === 1) {
        dispatcher.emit({
          type: 'delivery_cancelled',
          projectId: 'proj-1',
          sessionId: 'sess-1',
          deliveryId: 'd-nested',
          runId: 'r-nested',
          outcome: 'aborted',
          reason: 'session_aborted',
          executed: false,
        });
      }
    });
    dispatcher.subscribe({}, (ev) => {
      seen2.push(ev.seq);
    });

    dispatcher.emit({
      type: 'delivery_queued',
      projectId: 'proj-1',
      sessionId: 'sess-1',
      deliveryId: 'd-first',
      runId: 'r-first',
      queuePosition: 0,
    });

    expect(seen1).toEqual([1, 2]);
    expect(seen2).toEqual([1, 2]);
  });

  it('isolates sync throws, async rejections, hung async callbacks, mutation attempts, and mid-dispatch unsubscribes', async () => {
    const dispatcher = new RuntimeEventDispatcher();
    const neverSettled = createDeferred<void>();
    const healthy: RuntimeEvent[] = [];
    let thirdCalls = 0;

    let unsubPeer: (() => void) | undefined;
    let unsubSelf: (() => void) | undefined;

    unsubSelf = dispatcher.subscribe({}, (ev) => {
      expect(Object.isFrozen(ev)).toBe(true);
      try {
        (ev as unknown as { seq: number }).seq = 9999;
      } catch {
        // Strict mode throws TypeError on frozen object mutation
      }
      unsubSelf?.();
      unsubPeer?.();
      throw new Error('sync listener boom');
    });

    dispatcher.subscribe({}, async () => {
      await Promise.resolve();
      throw new Error('async listener boom');
    });

    dispatcher.subscribe({}, async () => {
      await neverSettled.promise;
    });

    unsubPeer = dispatcher.subscribe({}, () => {
      thirdCalls += 1;
    });

    dispatcher.subscribe({}, (ev) => {
      healthy.push(ev);
    });

    dispatcher.emit({
      type: 'session_opened',
      projectId: 'proj-1',
      sessionId: 'sess-1',
      mode: 'create',
      status: 'idle',
    });
    dispatcher.emit({
      type: 'session_unloaded',
      projectId: 'proj-1',
      sessionId: 'sess-1',
      reason: 'unload',
      status: 'idle',
    });

    await flushAsyncQueues();

    expect(thirdCalls).toBe(0);
    expect(healthy.map((e) => [e.seq, e.type])).toEqual([
      [1, 'session_opened'],
      [2, 'session_unloaded'],
    ]);
    expect(healthy[0]?.seq).toBe(1);

    // close() releases subscriptions, stops callbacks, and forbids new subscriptions
    dispatcher.close();
    expect(dispatcher.isClosed).toBe(true);
    expect(dispatcher.subscriberCount).toBe(0);
    expect(dispatcher.hasDetailSubscribers()).toBe(false);

    dispatcher.emit({
      type: 'session_opened',
      projectId: 'proj-1',
      sessionId: 'sess-1',
      mode: 'open',
      status: 'idle',
    });
    expect(healthy).toHaveLength(2);
    expect(() => dispatcher.subscribe({}, () => undefined)).toThrowError(
      expect.objectContaining({ code: 'RUNTIME_CLOSED' })
    );

    neverSettled.resolve();
    await flushAsyncQueues();
  });

  it('extracts metadata-only payloads from EngineEvent without leaking text, args, results, summaries, errors, or secrets', () => {
    const secret = 'SUPER_SECRET_CREDENTIAL_999';
    const rawEvents: EngineEvent[] = [
      {
        sessionId: 's1',
        runId: 'r1',
        seq: 1,
        timestampMs: 100,
        type: 'text_delta',
        delta: `hello ${secret}`,
      },
      {
        sessionId: 's1',
        runId: 'r1',
        seq: 2,
        timestampMs: 101,
        type: 'tool_call_start',
        toolCallId: 'tc-1',
        toolName: 'secret_tool',
        args: { token: secret, body: 'raw-arg' },
      },
      {
        sessionId: 's1',
        runId: 'r1',
        seq: 3,
        timestampMs: 102,
        type: 'tool_call_end',
        toolCallId: 'tc-1',
        toolName: 'secret_tool',
        isError: true,
        resultText: `failed with ${secret}`,
        durationMs: 15,
      },
      {
        sessionId: 's1',
        runId: 'r1',
        seq: 4,
        timestampMs: 103,
        type: 'compaction_start',
        reason: 'threshold',
      },
      {
        sessionId: 's1',
        runId: 'r1',
        seq: 5,
        timestampMs: 104,
        type: 'compaction_end',
        reason: 'manual',
        outcome: 'failed',
        aborted: false,
        willRetry: false,
        tokensBefore: 1200,
        estimatedTokensAfter: 400,
        errorMessage: `raw error ${secret}`,
      },
    ];

    const mapped = rawEvents
      .map((event) =>
        mapEngineEventToRuntimeEventPayload({
          projectId: 'p1',
          sessionId: 's1',
          runId: 'r1',
          deliveryId: 'd1',
          event,
        })
      )
      .filter((item) => item !== undefined);

    expect(mapped).toEqual([
      {
        type: 'tool_started',
        projectId: 'p1',
        sessionId: 's1',
        runId: 'r1',
        deliveryId: 'd1',
        toolCallId: 'tc-1',
        toolName: 'secret_tool',
      },
      {
        type: 'tool_finished',
        projectId: 'p1',
        sessionId: 's1',
        runId: 'r1',
        deliveryId: 'd1',
        toolCallId: 'tc-1',
        toolName: 'secret_tool',
        isError: true,
        outcome: 'failed',
        durationMs: 15,
      },
      {
        type: 'compaction_started',
        projectId: 'p1',
        sessionId: 's1',
        runId: 'r1',
        deliveryId: 'd1',
        mode: 'auto',
        reason: 'threshold',
      },
      {
        type: 'compaction_finished',
        projectId: 'p1',
        sessionId: 's1',
        runId: 'r1',
        mode: 'manual',
        reason: 'manual',
        outcome: 'failed',
        aborted: false,
        willRetry: false,
        tokensBefore: 1200,
        estimatedTokensAfter: 400,
      },
    ]);
    expect(JSON.stringify(mapped).includes(secret)).toBe(false);
    expect(sanitizeRuntimeErrorCode(new RuntimeError('WRITE_FAILED', `secret ${secret}`))).toBe(
      'WRITE_FAILED'
    );
    expect(sanitizeRuntimeErrorCode(new Error(`raw ${secret}`))).toBeUndefined();
  });
});
