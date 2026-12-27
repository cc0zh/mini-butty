import { randomUUID } from 'node:crypto';
import {
  buildQueueSnapshot,
  computeDeliveryPayloadDigest,
  DeliveryLedger,
  deriveIsolatedResultPromise,
  guardResultPromise,
  normalizeDeliveryId,
  requireDeliveryId,
  snapshotTransientContext,
} from '../delivery.js';
import { RuntimeError } from '../errors.js';
import { buildDeliveryTerminalPayload, type RuntimeEventPayload } from '../events.js';
import {
  type ContinuationGoalTarget,
  hasEnteredHostExecution,
  makeCancelledSendResult,
  type QueuedSendItem,
  type ResolvedQueueConfig,
  type SessionLifecycleState,
} from '../lifecycle.js';
import type {
  QueueCancellationReason,
  RuntimeDeliveryReceipt,
  RuntimeDeliveryStatus,
  RuntimeQueuedDelivery,
  RuntimeSendOptions,
  RuntimeSendResult,
  RuntimeWithdrawResult,
} from '../types.js';

export type DeliveryOriginInput =
  | { readonly kind: 'user'; readonly input: string }
  | { readonly kind: 'internal_continuation'; readonly targetGoal: ContinuationGoalTarget }
  | { readonly kind: 'host_background' };

export interface SessionDeliveryQueueParams {
  readonly sessionId: string;
  readonly projectId: string;
  readonly queueConfig: ResolvedQueueConfig;
  readonly assertUsableForMutation: () => void;
  readonly isRuntimeClosed: () => boolean;
  readonly getLifecycleState: () => SessionLifecycleState;
  readonly isBusy: () => boolean;
  readonly emit: (payload: RuntimeEventPayload) => void;
  readonly getActiveDispatchAutoContinuation: () => {
    readonly depth: number | undefined;
    readonly noProgressCorrection: boolean;
  };
  readonly onUserDeliveryAccepted: () => void;
  readonly matchesContinuationTarget: (target: ContinuationGoalTarget) => boolean;
  readonly dispatchPromptItem: (
    item: QueuedSendItem,
    markRunning: (executionId: string | undefined) => void
  ) => void;
}

export class SessionDeliveryQueue {
  readonly #sessionId: string;
  readonly #projectId: string;
  readonly #queueConfig: ResolvedQueueConfig;
  readonly #assertUsableForMutation: () => void;
  readonly #isRuntimeClosed: () => boolean;
  readonly #getLifecycleState: () => SessionLifecycleState;
  readonly #isBusy: () => boolean;
  readonly #emit: (payload: RuntimeEventPayload) => void;
  readonly #getActiveDispatchAutoContinuation: () => {
    readonly depth: number | undefined;
    readonly noProgressCorrection: boolean;
  };
  readonly #onUserDeliveryAccepted: () => void;
  readonly #matchesContinuationTarget: (target: ContinuationGoalTarget) => boolean;
  readonly #dispatchPromptItem: (
    item: QueuedSendItem,
    markRunning: (executionId: string | undefined) => void
  ) => void;

  readonly #queue: QueuedSendItem[] = [];
  readonly #deliveryLedger = new DeliveryLedger();

  constructor(params: SessionDeliveryQueueParams) {
    this.#sessionId = params.sessionId;
    this.#projectId = params.projectId;
    this.#queueConfig = params.queueConfig;
    this.#assertUsableForMutation = params.assertUsableForMutation;
    this.#isRuntimeClosed = params.isRuntimeClosed;
    this.#getLifecycleState = params.getLifecycleState;
    this.#isBusy = params.isBusy;
    this.#emit = params.emit;
    this.#getActiveDispatchAutoContinuation = params.getActiveDispatchAutoContinuation;
    this.#onUserDeliveryAccepted = params.onUserDeliveryAccepted;
    this.#matchesContinuationTarget = params.matchesContinuationTarget;
    this.#dispatchPromptItem = params.dispatchPromptItem;
  }

  get queueLength(): number {
    return this.#queue.length;
  }

  hasUserWaiting(): boolean {
    return this.#queue.some((q) => (q.origin ?? 'user') === 'user');
  }

  getQueueSnapshot(): readonly RuntimeQueuedDelivery[] {
    const phase = this.#getLifecycleState().phase;
    if (phase === 'unloading' || phase === 'unloaded') {
      return Object.freeze([]);
    }
    return buildQueueSnapshot(this.#queue);
  }

  #settleCancelledQueueItem(item: QueuedSendItem, reason: QueueCancellationReason): void {
    item.cancelled = true;
    item.cleanupAbortListener();
    if (item.settled) {
      return;
    }
    item.settled = true;
    const cancelled = makeCancelledSendResult(this.#sessionId, item.deliveryId, item.id, reason);
    const phase = this.#getLifecycleState().phase;
    if (phase !== 'unloading' && phase !== 'unloaded') {
      this.#deliveryLedger.markSettledResolved(
        item.deliveryId,
        reason === 'delivery_withdrawn' ? 'withdrawn' : 'aborted',
        cancelled
      );
    }
    this.#emit(
      buildDeliveryTerminalPayload({
        projectId: this.#projectId,
        sessionId: this.#sessionId,
        deliveryId: item.deliveryId,
        runId: item.id,
        reason,
      })
    );
    item.resolve(cancelled);
  }

  cancelQueuedItems(reason: QueueCancellationReason): number {
    if (this.#queue.length === 0) {
      return 0;
    }
    const items = this.#queue.splice(0, this.#queue.length);
    for (const item of items) {
      this.#settleCancelledQueueItem(item, reason);
    }
    return items.length;
  }

  clearLedger(): void {
    this.#deliveryLedger.clear();
  }

  markDeliverySettledResolved(
    deliveryId: string,
    status: 'completed' | 'aborted' | 'failed',
    result: RuntimeSendResult
  ): void {
    const phase = this.#getLifecycleState().phase;
    if (phase !== 'unloading' && phase !== 'unloaded') {
      this.#deliveryLedger.markSettledResolved(deliveryId, status, result);
    }
  }

  markDeliverySettledRejected(deliveryId: string, error: unknown): void {
    const phase = this.#getLifecycleState().phase;
    if (phase !== 'unloading' && phase !== 'unloaded') {
      this.#deliveryLedger.markSettledRejected(deliveryId, error);
    }
  }

  scheduleNext(): void {
    while (this.#getLifecycleState().phase === 'idle' && this.#queue.length > 0) {
      if (this.#isRuntimeClosed()) {
        this.cancelQueuedItems('runtime_closed');
        return;
      }
      const next = this.#queue.shift();
      if (!next) {
        return;
      }
      next.cleanupAbortListener();
      if (next.cancelled || next.settled) {
        this.#settleCancelledQueueItem(next, 'session_aborted');
        continue;
      }
      if (next.signal?.aborted) {
        this.#settleCancelledQueueItem(next, 'caller_signal_aborted');
        continue;
      }
      if (
        next.continuationTarget !== undefined &&
        !this.#matchesContinuationTarget(next.continuationTarget)
      ) {
        this.#settleCancelledQueueItem(next, 'goal_stale');
        continue;
      }

      this.#dispatchPromptItem(next, (executionId) => {
        this.#deliveryLedger.markRunning(next.deliveryId, executionId);
      });
      return;
    }
  }

  acceptDelivery(input: string, options?: RuntimeSendOptions): RuntimeDeliveryReceipt {
    if (typeof input !== 'string') {
      throw new RuntimeError('INVALID_CONFIG', 'send() input must be a string.');
    }
    return this.acceptDeliveryInternal({ kind: 'user', input }, options);
  }

  acceptDeliveryInternal(
    origin: DeliveryOriginInput,
    options?: RuntimeSendOptions
  ): RuntimeDeliveryReceipt {
    this.#assertUsableForMutation();

    const deliveryId = normalizeDeliveryId(options?.deliveryId);
    const busyPolicy = options?.busyPolicy ?? this.#queueConfig.busyPolicy;
    if (busyPolicy !== 'queue' && busyPolicy !== 'reject') {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Invalid busyPolicy "${String(busyPolicy)}": expected "queue" or "reject".`
      );
    }

    const explicitRunId =
      typeof options?.runId === 'string' && options.runId.trim().length > 0
        ? options.runId.trim()
        : undefined;
    const transientContextSnapshot = snapshotTransientContext(options?.transientContext);
    const inputText = origin.kind === 'user' ? origin.input : '';
    const payloadDigest = computeDeliveryPayloadDigest(
      inputText,
      explicitRunId,
      transientContextSnapshot,
      origin.kind === 'internal_continuation'
        ? {
            kind: 'internal_continuation',
            goalId: origin.targetGoal.goalId,
            goalRevision: origin.targetGoal.revision,
          }
        : origin.kind === 'host_background'
          ? { kind: 'host_background' }
          : undefined
    );

    const existing = this.#deliveryLedger.lookup(deliveryId);
    if (existing) {
      const queueIndex =
        existing.kind === 'active'
          ? this.#queue.findIndex((queued) => queued.deliveryId === deliveryId)
          : -1;
      return this.#deliveryLedger.buildDeduplicatedReceipt({
        sessionId: this.#sessionId,
        deliveryId,
        payloadDigest,
        entry: existing,
        queueIndex,
      });
    }

    const state = this.#getLifecycleState();
    const phase = state.phase;
    if (phase === 'interrupted' || phase === 'resolving') {
      throw new RuntimeError(
        'SESSION_INTERRUPTED',
        `RuntimeSession "${this.#sessionId}" is in interrupted state; call resolveInterruption() before sending new messages.`
      );
    }

    if (origin.kind === 'user') {
      // Cancel any queued host_background items first so user input always takes priority.
      for (let i = this.#queue.length - 1; i >= 0; i -= 1) {
        const queued = this.#queue[i];
        if (queued?.origin === 'host_background') {
          this.#queue.splice(i, 1);
          this.#settleCancelledQueueItem(queued, 'user_preempted');
        }
      }
    }

    const hasUnenteredAutoOrBg =
      state.phase === 'running' &&
      (state.active.continuationTarget !== undefined ||
        state.active.origin === 'host_background') &&
      !hasEnteredHostExecution(state.active.executionStage) &&
      !state.active.userAborted &&
      !state.active.abortController.signal.aborted;

    if (origin.kind === 'user' && hasUnenteredAutoOrBg) {
      if (this.#queue.length > 0) {
        if (busyPolicy === 'reject') {
          throw new RuntimeError(
            'SESSION_BUSY',
            `RuntimeSession "${this.#sessionId}" is busy and busyPolicy is "reject".`
          );
        }
        const effectiveQueueLength = this.#queue.length - 1;
        if (effectiveQueueLength >= this.#queueConfig.maxQueueSize) {
          throw new RuntimeError(
            'QUEUE_FULL',
            `RuntimeSession "${this.#sessionId}" queue is full (maxQueueSize=${this.#queueConfig.maxQueueSize}).`
          );
        }
      }
    } else if (this.#isBusy()) {
      if (busyPolicy === 'reject') {
        throw new RuntimeError(
          'SESSION_BUSY',
          `RuntimeSession "${this.#sessionId}" is busy and busyPolicy is "reject".`
        );
      }
      if (this.#queue.length >= this.#queueConfig.maxQueueSize) {
        throw new RuntimeError(
          'QUEUE_FULL',
          `RuntimeSession "${this.#sessionId}" queue is full (maxQueueSize=${this.#queueConfig.maxQueueSize}).`
        );
      }
    }

    const runId = explicitRunId ?? randomUUID();
    const acceptedAt = new Date().toISOString();

    if (options?.signal?.aborted) {
      const cancelled = makeCancelledSendResult(
        this.#sessionId,
        deliveryId,
        runId,
        'caller_signal_aborted'
      );
      this.#deliveryLedger.recordPreSettled({
        deliveryId,
        runId,
        acceptedAt,
        payloadDigest,
        status: 'aborted',
        result: cancelled,
      });
      this.#emit(
        buildDeliveryTerminalPayload({
          projectId: this.#projectId,
          sessionId: this.#sessionId,
          deliveryId,
          runId,
          reason: 'caller_signal_aborted',
        })
      );
      return {
        sessionId: this.#sessionId,
        deliveryId,
        runId,
        acceptedAt,
        initialStatus: 'aborted',
        deduplicated: false,
        result: Promise.resolve(cancelled),
      };
    }

    let resolveItem!: (result: RuntimeSendResult) => void;
    let rejectItem!: (error: unknown) => void;
    const settlementPromise = guardResultPromise(
      new Promise<RuntimeSendResult>((resolve, reject) => {
        resolveItem = resolve;
        rejectItem = reject;
      })
    );

    const signal = options?.signal;
    const activeDispatch = this.#getActiveDispatchAutoContinuation();
    const autoContinuationDepth =
      origin.kind === 'internal_continuation' ? activeDispatch.depth : undefined;
    const noProgressCorrection =
      origin.kind === 'internal_continuation' && activeDispatch.noProgressCorrection;
    const item: QueuedSendItem = {
      deliveryId,
      id: runId,
      input: inputText,
      origin:
        origin.kind === 'internal_continuation'
          ? 'internal_continuation'
          : origin.kind === 'host_background'
            ? 'host_background'
            : 'user',
      ...(origin.kind === 'internal_continuation' ? { continuationTarget: origin.targetGoal } : {}),
      ...(autoContinuationDepth !== undefined ? { autoContinuationDepth } : {}),
      ...(noProgressCorrection ? { noProgressCorrection: true } : {}),
      transientContext: transientContextSnapshot,
      signal,
      onEvent: options?.onEvent,
      enqueuedAt: acceptedAt,
      settlement: settlementPromise,
      cancelled: false,
      settled: false,
      cleanupAbortListener: () => undefined,
      resolve: resolveItem,
      reject: rejectItem,
    };

    if (signal) {
      const onAbort = (): void => {
        item.cancelled = true;
        const idx = this.#queue.indexOf(item);
        if (idx >= 0) {
          this.#queue.splice(idx, 1);
          this.#settleCancelledQueueItem(item, 'caller_signal_aborted');
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      item.cleanupAbortListener = () => {
        signal.removeEventListener('abort', onAbort);
      };
    }

    this.#deliveryLedger.registerActive({
      deliveryId,
      runId,
      acceptedAt,
      payloadDigest,
      settlement: settlementPromise,
    });
    if (origin.kind === 'user') {
      this.#onUserDeliveryAccepted();
    }
    this.#queue.push(item);

    if (this.#getLifecycleState().phase === 'idle') {
      this.scheduleNext();
    }

    const queueIndex = this.#queue.indexOf(item);
    const initialStatus: RuntimeDeliveryStatus = queueIndex >= 0 ? 'queued' : 'running';
    const currentState = this.#getLifecycleState();
    const runningExecutionId =
      initialStatus === 'running' &&
      currentState.phase === 'running' &&
      currentState.active.deliveryId === deliveryId
        ? currentState.active.executionId
        : undefined;
    if (initialStatus === 'queued') {
      this.#emit({
        type: 'delivery_queued',
        projectId: this.#projectId,
        sessionId: this.#sessionId,
        deliveryId,
        runId,
        queuePosition: queueIndex,
      });
    }

    return {
      sessionId: this.#sessionId,
      deliveryId,
      runId,
      ...(runningExecutionId !== undefined ? { executionId: runningExecutionId } : {}),
      acceptedAt,
      initialStatus,
      deduplicated: false,
      ...(queueIndex >= 0 ? { queuePosition: queueIndex } : {}),
      result: deriveIsolatedResultPromise(settlementPromise),
    };
  }

  withdrawQueuedOrLedger(normalizedId: string): RuntimeWithdrawResult {
    const idx = this.#queue.findIndex((item) => item.deliveryId === normalizedId);
    if (idx >= 0) {
      const [item] = this.#queue.splice(idx, 1);
      if (item) {
        this.#settleCancelledQueueItem(item, 'delivery_withdrawn');
      }
      return Object.freeze({
        deliveryId: normalizedId,
        withdrawn: true,
        status: 'withdrawn',
        reason: 'withdrawn',
      });
    }

    return Object.freeze(this.#deliveryLedger.resolveNonQueuedWithdraw(normalizedId));
  }

  withdrawDelivery(deliveryId: string): RuntimeWithdrawResult {
    const normalizedId = requireDeliveryId(deliveryId);
    const phase = this.#getLifecycleState().phase;
    if (this.#isRuntimeClosed() || phase === 'unloading' || phase === 'unloaded') {
      return {
        deliveryId: normalizedId,
        withdrawn: false,
        status: 'not_found',
        reason: 'session_unloaded',
      };
    }

    return this.withdrawQueuedOrLedger(normalizedId);
  }
}
