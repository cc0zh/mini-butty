import type {
  EngineEvent,
  ExecutionHostSession,
  HostDisposeResult,
  PersistedTurnBaseline,
  TransientContextItem,
} from '@mini-butty/engine';
import { RuntimeError } from './errors.js';
import type { GoalRunDeclarationTracker } from './goalTools.js';
import type {
  InterruptionResolutionStrategy,
  PersistedInterruptionInfo,
  QueueCancellationReason,
  RuntimeActiveRunInfo,
  RuntimeRunOrigin,
  RuntimeSendResult,
  SessionBusyPolicy,
  SessionGoal,
  SessionQueueConfig,
} from './types.js';

const DEFAULT_MAX_QUEUE_SIZE = 32;

export interface DeferredSignal<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
  isSettled(): boolean;
}

export function createDeferredSignal<T = void>(): DeferredSignal<T> {
  let settled = false;
  let resolveFn!: (value: T | PromiseLike<T>) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    rejectFn = (reason) => {
      if (!settled) {
        settled = true;
        reject(reason);
      }
    };
  });

  return {
    promise,
    resolve: resolveFn,
    reject: rejectFn,
    isSettled(): boolean {
      return settled;
    },
  };
}

export type ActiveExecutionStage = 'pre_host' | 'run_started' | 'in_host' | 'host_finished';

export function hasEnteredHostExecution(stage: ActiveExecutionStage): boolean {
  return stage === 'in_host' || stage === 'host_finished';
}

export interface ContinuationGoalTarget {
  readonly goalId: string;
  readonly revision: number;
}

export interface ActiveRunHandle {
  readonly executionId?: string;
  readonly runId: string;
  readonly deliveryId?: string;
  readonly kind: 'prompt' | 'compact';
  readonly origin?: RuntimeRunOrigin;
  readonly startedAt: string;
  readonly hostInstance: ExecutionHostSession;
  readonly abortController: AbortController;
  readonly continuationTarget?: ContinuationGoalTarget;
  readonly autoContinuationDepth?: number;
  readonly noProgressCorrection?: boolean;
  baseline?: PersistedTurnBaseline;
  executionStage: ActiveExecutionStage;
  goalBound?: boolean;
  boundGoal?: SessionGoal | undefined;
  goalInvalidated?: boolean;
  goalTracker?: GoalRunDeclarationTracker;
  preemptedByUser?: boolean;
  userAborted?: boolean;
  sessionAborted?: boolean;
  executionStopped?: boolean;
  toolCallCount?: number;
  toolCallLimitExceeded?: boolean;
  approvalRejectedInRun?: boolean;
  externalWaitRequested?: boolean;
  externalWaitReason?: string;
  externalWaitToolCallId?: string;
  /** Resolved once pre-host cancellation or host execution + index settlement complete. */
  readonly done: DeferredSignal<void>;
}

export interface ResolvingHandle {
  readonly strategy: InterruptionResolutionStrategy;
  readonly previousInfo: PersistedInterruptionInfo;
  readonly abortController: AbortController;
  candidateHost?: ExecutionHostSession;
  readonly done: DeferredSignal<void>;
}

export type SessionLifecycleState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'running'; readonly active: ActiveRunHandle }
  | { readonly phase: 'aborting'; readonly active: ActiveRunHandle }
  | { readonly phase: 'interrupted'; readonly info: PersistedInterruptionInfo }
  | { readonly phase: 'resolving'; readonly resolving: ResolvingHandle }
  | { readonly phase: 'unloading'; readonly promise: Promise<HostDisposeResult> }
  | { readonly phase: 'unloaded' };

export interface QueuedSendItem {
  readonly deliveryId: string;
  readonly id: string;
  readonly input: string;
  readonly origin?: RuntimeRunOrigin;
  readonly continuationTarget?: ContinuationGoalTarget;
  readonly autoContinuationDepth?: number;
  readonly noProgressCorrection?: boolean;
  readonly transientContext: readonly TransientContextItem[] | undefined;
  readonly signal: AbortSignal | undefined;
  readonly onEvent: ((event: EngineEvent) => void) | undefined;
  readonly enqueuedAt: string;
  readonly settlement: Promise<RuntimeSendResult>;
  cancelled: boolean;
  settled: boolean;
  cleanupAbortListener: () => void;
  resolve: (result: RuntimeSendResult) => void;
  reject: (error: unknown) => void;
}

export interface ResolvedQueueConfig {
  readonly busyPolicy: SessionBusyPolicy;
  readonly maxQueueSize: number;
}

export function resolveQueueConfig(
  sessionQueue?: SessionQueueConfig,
  defaultQueue?: SessionQueueConfig
): ResolvedQueueConfig {
  const busyPolicy = sessionQueue?.busyPolicy ?? defaultQueue?.busyPolicy ?? 'queue';
  if (busyPolicy !== 'queue' && busyPolicy !== 'reject') {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Invalid queue.busyPolicy "${String(busyPolicy)}": expected "queue" or "reject".`
    );
  }
  const maxQueueSize =
    sessionQueue?.maxQueueSize ?? defaultQueue?.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
  if (!Number.isSafeInteger(maxQueueSize) || maxQueueSize < 1) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Invalid queue.maxQueueSize "${String(maxQueueSize)}": expected a positive safe integer.`
    );
  }
  return { busyPolicy, maxQueueSize };
}

export function extractActiveRunInfo(
  state: SessionLifecycleState
): RuntimeActiveRunInfo | undefined {
  if (state.phase !== 'running' && state.phase !== 'aborting') {
    return undefined;
  }
  const { active } = state;
  return {
    ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
    runId: active.runId,
    kind: active.kind,
    ...(active.kind === 'prompt' && active.origin !== undefined ? { origin: active.origin } : {}),
    startedAt: active.startedAt,
    ...(active.kind === 'prompt' && active.deliveryId !== undefined
      ? { deliveryId: active.deliveryId }
      : {}),
  };
}

export function makeCancelledSendResult(
  sessionId: string,
  deliveryId: string,
  runId: string,
  cancellationReason: QueueCancellationReason
): RuntimeSendResult {
  return {
    sessionId,
    deliveryId,
    runId,
    executed: false,
    outcome: 'aborted',
    settled: true,
    cancellationReason,
    text: '',
    streamedText: '',
    toolCalls: [],
    events: [],
    durationMs: 0,
  };
}
