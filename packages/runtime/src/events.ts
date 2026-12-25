import { type EngineEvent, EnginePersistenceError } from '@mini-butty/engine';
import { RuntimeError, type RuntimeErrorCode } from './errors.js';
import { validateIdentifier } from './storage.js';
import type {
  RuntimeEvent,
  RuntimeEventListener,
  RuntimeEventType,
  RuntimeExecutionDetailEventType,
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
  readonly runId: string;
  readonly deliveryId?: string;
  readonly event: EngineEvent;
}): RuntimeEventPayload | undefined {
  const { projectId, sessionId, runId, deliveryId, event } = params;
  const deliveryField = deliveryId !== undefined ? { deliveryId } : {};

  switch (event.type) {
    case 'tool_call_start':
      return {
        type: 'tool_started',
        projectId,
        sessionId,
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
        runId,
        ...deliveryField,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
        outcome: event.isError ? 'failed' : 'succeeded',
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
