import {
  type EngineEvent,
  EnginePersistenceError,
  type EngineRunOutcome,
  type EngineRunResult,
  type RunInputCacheStats,
} from '@mini-butty/engine';
import { RuntimeError, type RuntimeErrorCode } from './errors.js';
import { validateIdentifier } from './storage.js';
import type {
  GoalAutoContinuationStopReason,
  InterruptionReason,
  PersistedSessionStatus,
  QueueCancellationReason,
  RuntimeEntryAssociationStatus,
  RuntimeEvent,
  RuntimeEventListener,
  RuntimeEventType,
  RuntimeExecutionDetailEventType,
  RuntimeGoalSettlement,
  RuntimeRunAutoContinuationStatus,
  RuntimeRunOrigin,
  RuntimeRunStage,
  RuntimeSubscribeOptions,
  RuntimeUnsubscribe,
} from './types.js';

export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type RuntimeEventPayload = DistributiveOmit<RuntimeEvent, 'seq' | 'timestamp'>;

export interface ParsedRuntimeSubscribeFilter {
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly includeExecutionDetails: boolean;
}

const ALLOWED_SUBSCRIBE_KEYS = new Set(['projectId', 'sessionId', 'includeExecutionDetails']);

const EXECUTION_DETAIL_EVENT_TYPES = new Set<RuntimeExecutionDetailEventType>([
  'tool_started',
  'tool_finished',
  'compaction_started',
  'compaction_finished',
]);

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

export function isExecutionDetailEventType(type: RuntimeEventType): boolean {
  return EXECUTION_DETAIL_EVENT_TYPES.has(type as RuntimeExecutionDetailEventType);
}

/**
 * Validates `runtime.subscribe(options, listener)` filter options strictly so explicit invalid,
 * blank, nullish, or unknown filter fields fail loudly rather than degrading into a wildcard.
 */
export function parseRuntimeSubscribeOptions(
  options: RuntimeSubscribeOptions
): ParsedRuntimeSubscribeFilter {
  if (!isPlainObject(options)) {
    throw new RuntimeError('INVALID_CONFIG', 'subscribe options must be a plain object.');
  }

  for (const key of Object.keys(options)) {
    if (!ALLOWED_SUBSCRIBE_KEYS.has(key)) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Unknown subscribe filter option "${key}". Allowed keys: projectId, sessionId, includeExecutionDetails.`
      );
    }
  }

  let projectId: string | undefined;
  if (Object.hasOwn(options, 'projectId')) {
    projectId = validateIdentifier('projectId', options.projectId as string);
  }

  let sessionId: string | undefined;
  if (Object.hasOwn(options, 'sessionId')) {
    sessionId = validateIdentifier('sessionId', options.sessionId as string);
  }

  let includeExecutionDetails = false;
  if (Object.hasOwn(options, 'includeExecutionDetails')) {
    if (typeof options.includeExecutionDetails !== 'boolean') {
      throw new RuntimeError(
        'INVALID_CONFIG',
        'Invalid subscribe option "includeExecutionDetails": expected a boolean.'
      );
    }
    includeExecutionDetails = options.includeExecutionDetails;
  }

  return {
    ...(projectId !== undefined ? { projectId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    includeExecutionDetails,
  };
}

export function matchesRuntimeEventFilter(
  filter: ParsedRuntimeSubscribeFilter,
  event: Pick<RuntimeEvent, 'type' | 'projectId' | 'sessionId'>
): boolean {
  if (!filter.includeExecutionDetails && isExecutionDetailEventType(event.type)) {
    return false;
  }
  if (filter.projectId !== undefined && event.projectId !== filter.projectId) {
    return false;
  }
  if (filter.sessionId !== undefined && event.sessionId !== filter.sessionId) {
    return false;
  }
  return true;
}

/**
 * Extracts only a safe machine-readable error code; raw exception messages and stacks are never
 * propagated to runtime event subscribers.
 */
export function sanitizeRuntimeErrorCode(error: unknown): RuntimeErrorCode | undefined {
  if (error instanceof RuntimeError) {
    return error.code;
  }
  if (error instanceof EnginePersistenceError) {
    switch (error.code) {
      case 'FORBIDDEN_DEFAULT_PI_PATH':
        return 'DATA_DIR_FORBIDDEN';
      case 'STORAGE_BOUNDARY_VIOLATION':
        return 'STORAGE_BOUNDARY_VIOLATION';
      case 'TRANSCRIPT_MISSING':
        return 'TRANSCRIPT_MISSING';
      case 'TRANSCRIPT_CORRUPT':
        return 'TRANSCRIPT_CORRUPT';
      case 'SESSION_IDENTITY_MISMATCH':
        return 'PROJECT_MISMATCH';
      case 'UNSETTLED_BOUNDARY_UNPROVABLE':
        return 'UNSETTLED_BOUNDARY_UNPROVABLE';
      default:
        return 'INVALID_CONFIG';
    }
  }
  return undefined;
}

/**
 * Maps allowlisted Host/Engine execution activity events into metadata-only runtime event
 * payloads, stripping prompt text, `text_delta`, tool arguments/results, compaction summaries,
 * raw error text, transient context, and credentials.
 */
export function mapEngineEventToRuntimeEventPayload(params: {
  readonly projectId: string;
  readonly sessionId: string;
  readonly executionId?: string;
  readonly runId: string;
  readonly deliveryId?: string;
  readonly event: EngineEvent;
}): RuntimeEventPayload | undefined {
  const { projectId, sessionId, executionId, runId, deliveryId, event } = params;
  const executionField = executionId !== undefined ? { executionId } : {};
  const deliveryField = deliveryId !== undefined ? { deliveryId } : {};

  switch (event.type) {
    case 'tool_call_start':
      return {
        type: 'tool_started',
        projectId,
        sessionId,
        ...executionField,
        runId,
        ...deliveryField,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
      };
    case 'tool_call_end':
      return {
        type: 'tool_finished',
        projectId,
        sessionId,
        ...executionField,
        runId,
        ...deliveryField,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
        outcome: event.isError ? 'failed' : 'succeeded',
        ...(event.enteredExecution !== undefined
          ? { enteredExecution: event.enteredExecution }
          : {}),
        ...(event.executionStage !== undefined ? { stage: event.executionStage } : {}),
        ...(event.reasonCode !== undefined ? { reasonCode: event.reasonCode } : {}),
        ...(typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)
          ? { durationMs: event.durationMs }
          : {}),
      };
    case 'compaction_start': {
      const mode = event.reason === 'manual' ? 'manual' : 'auto';
      return {
        type: 'compaction_started',
        projectId,
        sessionId,
        ...executionField,
        runId,
        ...(mode === 'auto' ? deliveryField : {}),
        mode,
        reason: event.reason,
      };
    }
    case 'compaction_end': {
      const mode = event.reason === 'manual' ? 'manual' : 'auto';
      return {
        type: 'compaction_finished',
        projectId,
        sessionId,
        ...executionField,
        runId,
        ...(mode === 'auto' ? deliveryField : {}),
        mode,
        reason: event.reason,
        outcome: event.outcome,
        aborted: event.aborted,
        willRetry: event.willRetry,
        ...(typeof event.tokensBefore === 'number' && Number.isFinite(event.tokensBefore)
          ? { tokensBefore: event.tokensBefore }
          : {}),
        ...(typeof event.estimatedTokensAfter === 'number' &&
        Number.isFinite(event.estimatedTokensAfter)
          ? { estimatedTokensAfter: event.estimatedTokensAfter }
          : {}),
      };
    }
    default:
      return undefined;
  }
}

export function buildDeliveryTerminalPayload(params: {
  readonly projectId: string;
  readonly sessionId: string;
  readonly deliveryId: string;
  readonly runId: string;
  readonly reason: QueueCancellationReason | 'pre_exec_write_failed';
  readonly errorCode?: RuntimeErrorCode;
}): RuntimeEventPayload {
  if (params.reason === 'delivery_withdrawn') {
    return {
      type: 'delivery_withdrawn',
      projectId: params.projectId,
      sessionId: params.sessionId,
      deliveryId: params.deliveryId,
      runId: params.runId,
      executed: false,
    };
  }
  return {
    type: 'delivery_cancelled',
    projectId: params.projectId,
    sessionId: params.sessionId,
    deliveryId: params.deliveryId,
    runId: params.runId,
    outcome: params.reason === 'pre_exec_write_failed' ? 'failed' : 'aborted',
    reason: params.reason,
    executed: false,
    ...(params.errorCode !== undefined ? { errorCode: params.errorCode } : {}),
  };
}

export function buildRunStartedPayload(params: {
  readonly projectId: string;
  readonly sessionId: string;
  readonly kind: 'prompt' | 'compact';
  readonly executionId?: string;
  readonly origin?: RuntimeRunOrigin;
  readonly runId: string;
  readonly deliveryId?: string;
}): RuntimeEventPayload {
  return {
    type: 'run_started',
    projectId: params.projectId,
    sessionId: params.sessionId,
    kind: params.kind,
    ...(params.executionId !== undefined ? { executionId: params.executionId } : {}),
    ...(params.kind === 'prompt' && params.origin !== undefined ? { origin: params.origin } : {}),
    runId: params.runId,
    ...(params.kind === 'prompt' && params.deliveryId !== undefined
      ? { deliveryId: params.deliveryId }
      : {}),
  };
}

export function buildRunFinishedPayload(params: {
  readonly projectId: string;
  readonly sessionId: string;
  readonly kind: 'prompt' | 'compact';
  readonly executionId?: string;
  readonly origin?: RuntimeRunOrigin;
  readonly runId: string;
  readonly deliveryId?: string;
  readonly outcome: EngineRunOutcome;
  readonly hostSettled: boolean;
  readonly durationMs: number;
  readonly stopReason?: EngineRunResult['stopReason'];
  readonly compacted?: boolean;
  readonly errorCode?: RuntimeErrorCode;
}): RuntimeEventPayload {
  return {
    type: 'run_finished',
    projectId: params.projectId,
    sessionId: params.sessionId,
    kind: params.kind,
    ...(params.executionId !== undefined ? { executionId: params.executionId } : {}),
    ...(params.kind === 'prompt' && params.origin !== undefined ? { origin: params.origin } : {}),
    runId: params.runId,
    ...(params.kind === 'prompt' && params.deliveryId !== undefined
      ? { deliveryId: params.deliveryId }
      : {}),
    outcome: params.outcome,
    hostSettled: params.hostSettled,
    durationMs: params.durationMs,
    ...(params.stopReason !== undefined ? { stopReason: params.stopReason } : {}),
    ...(params.compacted !== undefined ? { compacted: params.compacted } : {}),
    ...(params.errorCode !== undefined ? { errorCode: params.errorCode } : {}),
  };
}

export type BuildRunSettledPayloadParams =
  | {
      readonly projectId: string;
      readonly sessionId: string;
      readonly kind: 'prompt';
      readonly executionId?: string;
      readonly origin?: RuntimeRunOrigin;
      readonly runId: string;
      readonly deliveryId?: string;
      readonly executed: boolean;
      readonly outcome: EngineRunOutcome | 'unknown';
      readonly settled: boolean;
      readonly sessionStatus: PersistedSessionStatus;
      readonly interrupted: boolean;
      readonly stage?: RuntimeRunStage;
      readonly reasonCode?: string;
      readonly stopReason?: EngineRunResult['stopReason'];
      readonly durationMs?: number;
      readonly usage?: EngineRunResult['usage'];
      readonly compactionUsage?: EngineRunResult['compactionUsage'];
      readonly inputCache?: RunInputCacheStats;
      readonly assistantEntryIds?: readonly string[];
      readonly entryAssociation?: RuntimeEntryAssociationStatus;
      readonly traceRecorded?: boolean;
      readonly errorCode?: RuntimeErrorCode;
      readonly goalSettlement?: RuntimeGoalSettlement;
      readonly autoContinuation?: RuntimeRunAutoContinuationStatus;
      readonly externalWaitRequested?: boolean;
    }
  | {
      readonly projectId: string;
      readonly sessionId: string;
      readonly kind: 'compact';
      readonly executionId?: string;
      readonly runId: string;
      readonly outcome: EngineRunOutcome | 'unknown';
      readonly settled: boolean;
      readonly sessionStatus: PersistedSessionStatus;
      readonly interrupted: boolean;
      readonly stage?: RuntimeRunStage;
      readonly reasonCode?: string;
      readonly durationMs?: number;
      readonly usage?: EngineRunResult['usage'];
      readonly compacted?: boolean;
      readonly traceRecorded?: boolean;
      readonly errorCode?: RuntimeErrorCode;
    };

export function buildRunSettledPayload(params: BuildRunSettledPayloadParams): RuntimeEventPayload {
  if (params.kind === 'prompt') {
    return {
      type: 'run_settled',
      projectId: params.projectId,
      sessionId: params.sessionId,
      kind: 'prompt',
      ...(params.executionId !== undefined ? { executionId: params.executionId } : {}),
      ...(params.origin !== undefined ? { origin: params.origin } : {}),
      runId: params.runId,
      ...(params.deliveryId !== undefined ? { deliveryId: params.deliveryId } : {}),
      executed: params.executed,
      outcome: params.outcome,
      settled: params.settled,
      sessionStatus: params.sessionStatus,
      interrupted: params.interrupted,
      ...(params.stage !== undefined ? { stage: params.stage } : {}),
      ...(params.reasonCode !== undefined ? { reasonCode: params.reasonCode } : {}),
      ...(params.stopReason !== undefined ? { stopReason: params.stopReason } : {}),
      ...(params.durationMs !== undefined ? { durationMs: params.durationMs } : {}),
      ...(params.usage !== undefined ? { usage: structuredClone(params.usage) } : {}),
      ...(params.compactionUsage !== undefined
        ? { compactionUsage: structuredClone(params.compactionUsage) }
        : {}),
      ...(params.inputCache !== undefined
        ? { inputCache: structuredClone(params.inputCache) }
        : {}),
      ...(params.assistantEntryIds !== undefined
        ? { assistantEntryIds: Object.freeze([...params.assistantEntryIds]) }
        : {}),
      ...(params.entryAssociation !== undefined
        ? { entryAssociation: params.entryAssociation }
        : {}),
      ...(params.traceRecorded !== undefined ? { traceRecorded: params.traceRecorded } : {}),
      ...(params.errorCode !== undefined ? { errorCode: params.errorCode } : {}),
      ...(params.goalSettlement !== undefined
        ? { goalSettlement: Object.freeze({ ...params.goalSettlement }) }
        : {}),
      ...(params.autoContinuation !== undefined
        ? { autoContinuation: Object.freeze({ ...params.autoContinuation }) }
        : {}),
      ...(params.externalWaitRequested === true ? { externalWaitRequested: true } : {}),
    };
  }
  return {
    type: 'run_settled',
    projectId: params.projectId,
    sessionId: params.sessionId,
    kind: 'compact',
    ...(params.executionId !== undefined ? { executionId: params.executionId } : {}),
    runId: params.runId,
    outcome: params.outcome,
    settled: params.settled,
    sessionStatus: params.sessionStatus,
    interrupted: params.interrupted,
    ...(params.stage !== undefined ? { stage: params.stage } : {}),
    ...(params.reasonCode !== undefined ? { reasonCode: params.reasonCode } : {}),
    ...(params.durationMs !== undefined ? { durationMs: params.durationMs } : {}),
    ...(params.usage !== undefined ? { usage: structuredClone(params.usage) } : {}),
    ...(params.compacted !== undefined ? { compacted: params.compacted } : {}),
    ...(params.traceRecorded !== undefined ? { traceRecorded: params.traceRecorded } : {}),
    ...(params.errorCode !== undefined ? { errorCode: params.errorCode } : {}),
  };
}

export function buildGoalAutoContinuationStoppedPayload(params: {
  readonly projectId: string;
  readonly sessionId: string;
  readonly reason: GoalAutoContinuationStopReason;
  readonly goalId?: string;
  readonly goalRevision?: number;
  readonly consecutiveRuns: number;
}): RuntimeEventPayload {
  return {
    type: 'goal_auto_continuation_stopped',
    projectId: params.projectId,
    sessionId: params.sessionId,
    reason: params.reason,
    ...(params.goalId !== undefined ? { goalId: params.goalId } : {}),
    ...(params.goalRevision !== undefined ? { goalRevision: params.goalRevision } : {}),
    consecutiveRuns: params.consecutiveRuns,
  };
}

export function buildSessionInterruptedPayload(params: {
  readonly projectId: string;
  readonly sessionId: string;
  readonly reason: InterruptionReason;
  readonly executionId?: string;
  readonly runId?: string;
  readonly deliveryId?: string;
  readonly unpairedToolCallCount?: number;
}): RuntimeEventPayload {
  return {
    type: 'session_interrupted',
    projectId: params.projectId,
    sessionId: params.sessionId,
    reason: params.reason,
    ...(params.executionId !== undefined ? { executionId: params.executionId } : {}),
    ...(params.runId !== undefined ? { runId: params.runId } : {}),
    ...(params.deliveryId !== undefined ? { deliveryId: params.deliveryId } : {}),
    unpairedToolCallCount: params.unpairedToolCallCount ?? 0,
  };
}

interface SubscriptionEntry {
  readonly id: symbol;
  readonly filter: ParsedRuntimeSubscribeFilter;
  readonly listener: RuntimeEventListener;
  active: boolean;
}

/**
 * In-process runtime event dispatcher with monotonic per-runtime `seq`, per-subscriber read-only
 * snapshots, listener fault isolation (sync throws, async rejections, non-blocking async), and
 * strict FIFO re-entrancy queuing so nested emits never overtake earlier events across listeners.
 */
export class RuntimeEventDispatcher {
  #seq = 0;
  #closed = false;
  #dispatching = false;
  #detailSubscriberCount = 0;
  readonly #subscriptions = new Map<symbol, SubscriptionEntry>();
  readonly #pendingQueue: RuntimeEvent[] = [];

  get isClosed(): boolean {
    return this.#closed;
  }

  get subscriberCount(): number {
    return this.#subscriptions.size;
  }

  hasDetailSubscribers(): boolean {
    return !this.#closed && this.#detailSubscriberCount > 0;
  }

  subscribe(options: RuntimeSubscribeOptions, listener: RuntimeEventListener): RuntimeUnsubscribe {
    if (this.#closed) {
      throw new RuntimeError('RUNTIME_CLOSED', 'SessionRuntime has been closed.');
    }
    const filter = parseRuntimeSubscribeOptions(options);
    if (typeof listener !== 'function') {
      throw new RuntimeError('INVALID_CONFIG', 'Event listener must be a function.');
    }

    const id = Symbol('runtime-subscription');
    const entry: SubscriptionEntry = {
      id,
      filter,
      listener,
      active: true,
    };
    this.#subscriptions.set(id, entry);
    if (filter.includeExecutionDetails) {
      this.#detailSubscriberCount += 1;
    }

    return () => {
      if (!entry.active) {
        return;
      }
      entry.active = false;
      this.#subscriptions.delete(id);
      if (entry.filter.includeExecutionDetails) {
        this.#detailSubscriberCount = Math.max(0, this.#detailSubscriberCount - 1);
      }
    };
  }

  emit(payload: RuntimeEventPayload): void {
    if (this.#closed) {
      return;
    }
    this.#seq += 1;
    const event = Object.freeze({
      ...payload,
      seq: this.#seq,
      timestamp: new Date().toISOString(),
    }) as RuntimeEvent;

    this.#pendingQueue.push(event);
    if (this.#dispatching) {
      return;
    }

    this.#dispatching = true;
    try {
      while (!this.#closed && this.#pendingQueue.length > 0) {
        const nextEvent = this.#pendingQueue.shift();
        if (!nextEvent) {
          continue;
        }
        const snapshot = [...this.#subscriptions.values()];
        for (const entry of snapshot) {
          if (this.#closed) {
            break;
          }
          if (!entry.active || !matchesRuntimeEventFilter(entry.filter, nextEvent)) {
            continue;
          }
          const isolatedEvent = Object.freeze({ ...nextEvent }) as RuntimeEvent;
          try {
            const result: unknown = entry.listener(isolatedEvent);
            if (isPromiseLike(result)) {
              result.then(undefined, () => {
                // Isolate listener async rejections from runtime execution and peer subscribers.
              });
            }
          } catch {
            // Isolate listener synchronous throws from runtime execution and peer subscribers.
          }
        }
      }
    } finally {
      if (this.#closed) {
        this.#pendingQueue.length = 0;
      }
      this.#dispatching = false;
    }
  }

  close(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    this.#pendingQueue.length = 0;
    for (const entry of this.#subscriptions.values()) {
      entry.active = false;
    }
    this.#subscriptions.clear();
    this.#detailSubscriberCount = 0;
  }
}
