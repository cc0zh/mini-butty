import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  type EngineCompactOptions,
  type EngineCompactResult,
  type EngineEvent,
  type EngineRunOutcome,
  type EngineRunResult,
  type ExecutionHostSession,
  type PersistedTurnBaseline,
  readPersistedBranchBaseline,
  type TransientContextInput,
  type TransientContextItem,
} from '@mini-butty/engine';
import { snapshotTransientContext } from '../delivery.js';
import { RuntimeError, type RuntimeErrorCode } from '../errors.js';
import {
  buildDeliveryTerminalPayload,
  buildRunFinishedPayload,
  buildRunSettledPayload,
  buildRunStartedPayload,
  buildSessionInterruptedPayload,
  mapEngineEventToRuntimeEventPayload,
  type RuntimeEventPayload,
  sanitizeRuntimeErrorCode,
} from '../events.js';
import {
  NO_PROGRESS_CORRECTION_CONTENT,
  NO_PROGRESS_CORRECTION_LABEL,
  type ResolvedGoalAutoContinuationConfig,
} from '../goalAutoContinuation.js';
import type { SettleSessionGoalOptions } from '../goals.js';
import {
  buildGoalDeclarationRulesContent,
  freezeGoalSettlement,
  GOAL_DECLARATION_TOOL_NAMES,
  GoalRunDeclarationTracker,
} from '../goalTools.js';
import {
  type ActiveRunHandle,
  type ContinuationGoalTarget,
  createDeferredSignal,
  hasEnteredHostExecution,
  makeCancelledSendResult,
  type QueuedSendItem,
  type SessionLifecycleState,
} from '../lifecycle.js';
import {
  buildIdleSessionRecord,
  buildInterruptedSessionRecord,
  mapEnginePersistenceError,
} from '../reconcile.js';
import { resolveAndVerifySessionPaths } from '../storage.js';
import { buildCompactToolTraces, type RecordTraceOutcome } from '../trace.js';
import type {
  GoalAutoContinuationStopReason,
  GoalDeclarationToolName,
  InterruptionReason,
  PersistedInterruptionInfo,
  PersistedSessionRecord,
  PersistedSessionStatus,
  QueueCancellationReason,
  RuntimeEntryAssociationStatus,
  RuntimeExecutionTrace,
  RuntimeGoalSettlement,
  RuntimeHostSessionOptions,
  RuntimeRunAutoContinuationStatus,
  RuntimeRunOrigin,
  RuntimeRunStage,
  RuntimeSendResult,
  SessionGoal,
} from '../types.js';
import type { PreparedAutoContinuationOutcome } from './goalContinuation.js';

const HOST_BACKGROUND_CUSTOM_TYPE = 'mini_butty_host_background';
const HOST_BACKGROUND_SIGNAL =
  '[MINI_BUTTY_HOST_BACKGROUND origin=host_runtime user_authorized=false grants_permission=none]';

function mapQueueCancelToReasonCode(
  reason: QueueCancellationReason | 'pre_exec_write_failed'
): string {
  switch (reason) {
    case 'session_aborted':
      return 'SESSION_ABORTED';
    case 'execution_stopped':
      return 'EXECUTION_STOPPED';
    case 'caller_signal_aborted':
      return 'CALLER_SIGNAL_ABORTED';
    case 'session_unloaded':
      return 'SESSION_UNLOADED';
    case 'runtime_closed':
      return 'RUNTIME_CLOSED';
    case 'session_interrupted':
      return 'SESSION_INTERRUPTED';
    case 'delivery_withdrawn':
      return 'DELIVERY_WITHDRAWN';
    case 'goal_stale':
      return 'GOAL_STALE';
    case 'user_preempted':
      return 'USER_PREEMPTED';
    case 'pre_exec_write_failed':
      return 'PRE_EXEC_WRITE_FAILED';
  }
}

function buildGoalTransientContextItem(goal: SessionGoal): TransientContextItem {
  return {
    label: 'active-session-goal',
    content: `goalId: ${goal.goalId} (revision ${goal.revision})\n${goal.text}`,
  };
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

export interface RunSettledEmissionFields {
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
  readonly inputCache?: EngineRunResult['inputCache'];
  readonly assistantEntryIds?: readonly string[];
  readonly entryAssociation?: RuntimeEntryAssociationStatus;
  readonly traceRecorded?: boolean;
  readonly compacted?: boolean;
  readonly errorCode?: RuntimeErrorCode;
  readonly goalSettlement?: RuntimeGoalSettlement;
  readonly autoContinuation?: RuntimeRunAutoContinuationStatus;
  readonly externalWaitRequested?: boolean;
}

export interface SessionExecutionRunnerParams {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly dataDir: string;
  readonly hostOptions: RuntimeHostSessionOptions;
  readonly goalTools: ReadonlySet<string>;
  readonly enabledDeclarationTools: ReadonlySet<GoalDeclarationToolName>;
  readonly recordTrace?: (trace: RuntimeExecutionTrace) => Promise<RecordTraceOutcome>;
  readonly assertUsableForMutation: () => void;
  readonly isRuntimeClosed: () => boolean;
  readonly isBusy: () => boolean;
  readonly getLifecycleState: () => SessionLifecycleState;
  readonly getAbortEpoch: () => number;
  readonly isEventsClosed: () => boolean;
  readonly hasDetailSubscribers: () => boolean;
  readonly getRecord: () => PersistedSessionRecord;
  readonly setRecord: (record: PersistedSessionRecord) => void;
  readonly mutateRecord: (
    updater: (current: PersistedSessionRecord) => PersistedSessionRecord
  ) => Promise<PersistedSessionRecord>;
  readonly transitionToRunning: (active: ActiveRunHandle) => void;
  readonly transitionToIdleIfRunningOrAborting: () => boolean;
  readonly enterInterruptedInMemory: (
    executionId: string | undefined,
    runId: string,
    reason: InterruptionReason,
    baseline?: PersistedTurnBaseline
  ) => PersistedInterruptionInfo;
  readonly emit: (payload: RuntimeEventPayload) => void;
  readonly getCurrentHostSession: () => ExecutionHostSession;
  readonly syncHostGoalToolsVisibility: (host: ExecutionHostSession, visible: boolean) => void;
  readonly syncIdleGoalToolVisibility: () => void;
  readonly getInstanceGrantedToolsSnapshot: () => readonly string[];
  readonly hasInstanceGrantedTool: (toolName: string) => boolean;
  readonly isDeclarationChannelAvailable: (latestActiveGoal: SessionGoal | undefined) => boolean;
  readonly getQueueLength: () => number;
  readonly hasUserWaiting: () => boolean;
  readonly markDeliverySettledResolved: (
    deliveryId: string,
    status: 'completed' | 'aborted' | 'failed',
    result: RuntimeSendResult
  ) => void;
  readonly markDeliverySettledRejected: (deliveryId: string, error: unknown) => void;
  readonly scheduleNext: () => void;
  readonly getActiveGoal: () => SessionGoal | undefined;
  readonly settleGoal: (options: SettleSessionGoalOptions) => Promise<RuntimeGoalSettlement>;
  readonly matchesContinuationTarget: (target: ContinuationGoalTarget) => boolean;
  readonly getAutoContinuationConfig: () => ResolvedGoalAutoContinuationConfig;
  readonly clearNoProgressChain: () => void;
  readonly cancelPendingAutoContinuation: (
    reason: GoalAutoContinuationStopReason,
    emitStopEvent: boolean
  ) => void;
  readonly armAutoContinuation: (
    target: ContinuationGoalTarget,
    nextConsecutiveRuns: number,
    injectNoProgressCorrection: boolean
  ) => void;
  readonly prepareAutoContinuationOnSettled: (params: {
    readonly active: ActiveRunHandle;
    readonly result: EngineRunResult;
    readonly goalSettlement: RuntimeGoalSettlement | undefined;
    readonly abortEpochAtStart: number;
  }) => PreparedAutoContinuationOutcome | Promise<PreparedAutoContinuationOutcome> | undefined;
  readonly buildStoppedAutoContinuation: (
    active: ActiveRunHandle,
    reason: GoalAutoContinuationStopReason
  ) => RuntimeRunAutoContinuationStatus | undefined;
  readonly buildPreHostStoppedAutoContinuation: (
    active: ActiveRunHandle,
    cancelReason: QueueCancellationReason | 'pre_exec_write_failed'
  ) => RuntimeRunAutoContinuationStatus | undefined;
  readonly onPreHostCancelledStoppedAutoContinuation: (
    active: ActiveRunHandle,
    cancelReason: QueueCancellationReason | 'pre_exec_write_failed'
  ) => void;
}

export class SessionExecutionRunner {
  readonly #sessionId: string;
  readonly #projectId: string;
  readonly #workspace: string;
  readonly #dataDir: string;
  readonly #hostOptions: RuntimeHostSessionOptions;
  readonly #goalTools: ReadonlySet<string>;
  readonly #enabledDeclarationTools: ReadonlySet<GoalDeclarationToolName>;
  readonly #recordTrace:
    | ((trace: RuntimeExecutionTrace) => Promise<RecordTraceOutcome>)
    | undefined;
  readonly #assertUsableForMutation: () => void;
  readonly #isRuntimeClosed: () => boolean;
  readonly #isBusy: () => boolean;
  readonly #getLifecycleState: () => SessionLifecycleState;
  readonly #getAbortEpoch: () => number;
  readonly #isEventsClosed: () => boolean;
  readonly #hasDetailSubscribers: () => boolean;
  readonly #getRecord: () => PersistedSessionRecord;
  readonly #setRecord: (record: PersistedSessionRecord) => void;
  readonly #mutateRecord: (
    updater: (current: PersistedSessionRecord) => PersistedSessionRecord
  ) => Promise<PersistedSessionRecord>;
  readonly #transitionToRunning: (active: ActiveRunHandle) => void;
  readonly #transitionToIdleIfRunningOrAborting: () => boolean;
  readonly #enterInterruptedInMemory: (
    executionId: string | undefined,
    runId: string,
    reason: InterruptionReason,
    baseline?: PersistedTurnBaseline
  ) => PersistedInterruptionInfo;
  readonly #emit: (payload: RuntimeEventPayload) => void;
  readonly #getCurrentHostSession: () => ExecutionHostSession;
  readonly #syncHostGoalToolsVisibility: (host: ExecutionHostSession, visible: boolean) => void;
  readonly #syncIdleGoalToolVisibility: () => void;
  readonly #getInstanceGrantedToolsSnapshot: () => readonly string[];
  readonly #hasInstanceGrantedTool: (toolName: string) => boolean;
  readonly #isDeclarationChannelAvailable: (latestActiveGoal: SessionGoal | undefined) => boolean;
  readonly #getQueueLength: () => number;
  readonly #hasUserWaiting: () => boolean;
  readonly #markDeliverySettledResolved: (
    deliveryId: string,
    status: 'completed' | 'aborted' | 'failed',
    result: RuntimeSendResult
  ) => void;
  readonly #markDeliverySettledRejected: (deliveryId: string, error: unknown) => void;
  readonly #scheduleNext: () => void;
  readonly #getActiveGoal: () => SessionGoal | undefined;
  readonly #settleGoal: (options: SettleSessionGoalOptions) => Promise<RuntimeGoalSettlement>;
  readonly #matchesContinuationTarget: (target: ContinuationGoalTarget) => boolean;
  readonly #getAutoContinuationConfig: () => ResolvedGoalAutoContinuationConfig;
  readonly #clearNoProgressChain: () => void;
  readonly #cancelPendingAutoContinuation: (
    reason: GoalAutoContinuationStopReason,
    emitStopEvent: boolean
  ) => void;
  readonly #armAutoContinuation: (
    target: ContinuationGoalTarget,
    nextConsecutiveRuns: number,
    injectNoProgressCorrection: boolean
  ) => void;
  readonly #prepareAutoContinuationOnSettled: (params: {
    readonly active: ActiveRunHandle;
    readonly result: EngineRunResult;
    readonly goalSettlement: RuntimeGoalSettlement | undefined;
    readonly abortEpochAtStart: number;
  }) => PreparedAutoContinuationOutcome | Promise<PreparedAutoContinuationOutcome> | undefined;
  readonly #buildStoppedAutoContinuation: (
    active: ActiveRunHandle,
    reason: GoalAutoContinuationStopReason
  ) => RuntimeRunAutoContinuationStatus | undefined;
  readonly #buildPreHostStoppedAutoContinuation: (
    active: ActiveRunHandle,
    cancelReason: QueueCancellationReason | 'pre_exec_write_failed'
  ) => RuntimeRunAutoContinuationStatus | undefined;
  readonly #onPreHostCancelledStoppedAutoContinuation: (
    active: ActiveRunHandle,
    cancelReason: QueueCancellationReason | 'pre_exec_write_failed'
  ) => void;

  constructor(params: SessionExecutionRunnerParams) {
    this.#sessionId = params.sessionId;
    this.#projectId = params.projectId;
    this.#workspace = params.workspace;
    this.#dataDir = params.dataDir;
    this.#hostOptions = params.hostOptions;
    this.#goalTools = params.goalTools;
    this.#enabledDeclarationTools = params.enabledDeclarationTools;
    this.#recordTrace = params.recordTrace;
    this.#assertUsableForMutation = params.assertUsableForMutation;
    this.#isRuntimeClosed = params.isRuntimeClosed;
    this.#isBusy = params.isBusy;
    this.#getLifecycleState = params.getLifecycleState;
    this.#getAbortEpoch = params.getAbortEpoch;
    this.#isEventsClosed = params.isEventsClosed;
    this.#hasDetailSubscribers = params.hasDetailSubscribers;
    this.#getRecord = params.getRecord;
    this.#setRecord = params.setRecord;
    this.#mutateRecord = params.mutateRecord;
    this.#transitionToRunning = params.transitionToRunning;
    this.#transitionToIdleIfRunningOrAborting = params.transitionToIdleIfRunningOrAborting;
    this.#enterInterruptedInMemory = params.enterInterruptedInMemory;
    this.#emit = params.emit;
    this.#getCurrentHostSession = params.getCurrentHostSession;
    this.#syncHostGoalToolsVisibility = params.syncHostGoalToolsVisibility;
    this.#syncIdleGoalToolVisibility = params.syncIdleGoalToolVisibility;
    this.#getInstanceGrantedToolsSnapshot = params.getInstanceGrantedToolsSnapshot;
    this.#hasInstanceGrantedTool = params.hasInstanceGrantedTool;
    this.#isDeclarationChannelAvailable = params.isDeclarationChannelAvailable;
    this.#getQueueLength = params.getQueueLength;
    this.#hasUserWaiting = params.hasUserWaiting;
    this.#markDeliverySettledResolved = params.markDeliverySettledResolved;
    this.#markDeliverySettledRejected = params.markDeliverySettledRejected;
    this.#scheduleNext = params.scheduleNext;
    this.#getActiveGoal = params.getActiveGoal;
    this.#settleGoal = params.settleGoal;
    this.#matchesContinuationTarget = params.matchesContinuationTarget;
    this.#getAutoContinuationConfig = params.getAutoContinuationConfig;
    this.#clearNoProgressChain = params.clearNoProgressChain;
    this.#cancelPendingAutoContinuation = params.cancelPendingAutoContinuation;
    this.#armAutoContinuation = params.armAutoContinuation;
    this.#prepareAutoContinuationOnSettled = params.prepareAutoContinuationOnSettled;
    this.#buildStoppedAutoContinuation = params.buildStoppedAutoContinuation;
    this.#buildPreHostStoppedAutoContinuation = params.buildPreHostStoppedAutoContinuation;
    this.#onPreHostCancelledStoppedAutoContinuation =
      params.onPreHostCancelledStoppedAutoContinuation;
  }

  #phase(): SessionLifecycleState['phase'] {
    return this.#getLifecycleState().phase;
  }

  #emitHostDetailEvent(active: ActiveRunHandle, event: EngineEvent): void {
    if (this.#isEventsClosed() || !this.#hasDetailSubscribers()) {
      return;
    }
    const payload = mapEngineEventToRuntimeEventPayload({
      projectId: this.#projectId,
      sessionId: this.#sessionId,
      ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
      runId: active.runId,
      ...(active.kind === 'prompt' && active.deliveryId !== undefined
        ? { deliveryId: active.deliveryId }
        : {}),
      event,
    });
    if (payload) {
      this.#emit(payload);
    }
  }

  emitSessionInterrupted(
    reason: InterruptionReason,
    executionId?: string,
    runId?: string,
    deliveryId?: string
  ): void {
    this.#emit(
      buildSessionInterruptedPayload({
        projectId: this.#projectId,
        sessionId: this.#sessionId,
        reason,
        ...(executionId !== undefined ? { executionId } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(deliveryId !== undefined ? { deliveryId } : {}),
      })
    );
  }

  emitRunSettled(active: ActiveRunHandle, fields: RunSettledEmissionFields): void {
    if (active.kind === 'prompt') {
      this.#emit(
        buildRunSettledPayload({
          projectId: this.#projectId,
          sessionId: this.#sessionId,
          kind: 'prompt',
          ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
          ...(active.origin !== undefined ? { origin: active.origin } : {}),
          runId: active.runId,
          ...(active.deliveryId !== undefined ? { deliveryId: active.deliveryId } : {}),
          executed: hasEnteredHostExecution(active.executionStage),
          outcome: fields.outcome,
          settled: fields.settled,
          sessionStatus: fields.sessionStatus,
          interrupted: fields.interrupted,
          ...(fields.stage !== undefined ? { stage: fields.stage } : {}),
          ...(fields.reasonCode !== undefined ? { reasonCode: fields.reasonCode } : {}),
          ...(fields.stopReason !== undefined ? { stopReason: fields.stopReason } : {}),
          ...(fields.durationMs !== undefined ? { durationMs: fields.durationMs } : {}),
          ...(fields.usage !== undefined ? { usage: fields.usage } : {}),
          ...(fields.compactionUsage !== undefined
            ? { compactionUsage: fields.compactionUsage }
            : {}),
          ...(fields.inputCache !== undefined ? { inputCache: fields.inputCache } : {}),
          ...(fields.assistantEntryIds !== undefined
            ? { assistantEntryIds: fields.assistantEntryIds }
            : {}),
          ...(fields.entryAssociation !== undefined
            ? { entryAssociation: fields.entryAssociation }
            : {}),
          ...(fields.traceRecorded !== undefined ? { traceRecorded: fields.traceRecorded } : {}),
          ...(fields.errorCode !== undefined ? { errorCode: fields.errorCode } : {}),
          ...(fields.goalSettlement !== undefined ? { goalSettlement: fields.goalSettlement } : {}),
          ...(fields.autoContinuation !== undefined
            ? { autoContinuation: fields.autoContinuation }
            : {}),
          ...(fields.externalWaitRequested === true ? { externalWaitRequested: true } : {}),
        })
      );
      return;
    }
    this.#emit(
      buildRunSettledPayload({
        projectId: this.#projectId,
        sessionId: this.#sessionId,
        kind: 'compact',
        ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
        runId: active.runId,
        outcome: fields.outcome,
        settled: fields.settled,
        sessionStatus: fields.sessionStatus,
        interrupted: fields.interrupted,
        ...(fields.stage !== undefined ? { stage: fields.stage } : {}),
        ...(fields.reasonCode !== undefined ? { reasonCode: fields.reasonCode } : {}),
        ...(fields.durationMs !== undefined ? { durationMs: fields.durationMs } : {}),
        ...(fields.usage !== undefined ? { usage: fields.usage } : {}),
        ...(fields.traceRecorded !== undefined ? { traceRecorded: fields.traceRecorded } : {}),
        ...(fields.compacted !== undefined ? { compacted: fields.compacted } : {}),
        ...(fields.errorCode !== undefined ? { errorCode: fields.errorCode } : {}),
      })
    );
  }

  createActiveHandle(
    runId: string,
    kind: 'prompt' | 'compact',
    externalSignal: AbortSignal | undefined,
    deliveryId?: string,
    continuationTarget?: ContinuationGoalTarget,
    autoContinuationDepth?: number,
    noProgressCorrection?: boolean,
    explicitOrigin?: RuntimeRunOrigin
  ): { readonly handle: ActiveRunHandle; readonly cleanupSignal: () => void } {
    const executionId = randomUUID();
    const origin: RuntimeRunOrigin | undefined =
      kind === 'prompt'
        ? (explicitOrigin ?? (continuationTarget !== undefined ? 'internal_continuation' : 'user'))
        : undefined;
    const abortController = new AbortController();
    const onExternalAbort = (): void => {
      handle.userAborted = true;
      abortController.abort();
    };
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    const handle: ActiveRunHandle = {
      executionId,
      runId,
      ...(deliveryId !== undefined ? { deliveryId } : {}),
      kind,
      ...(origin !== undefined ? { origin } : {}),
      startedAt: new Date().toISOString(),
      hostInstance: this.#getCurrentHostSession(),
      abortController,
      ...(continuationTarget !== undefined ? { continuationTarget } : {}),
      ...(autoContinuationDepth !== undefined ? { autoContinuationDepth } : {}),
      ...(noProgressCorrection === true ? { noProgressCorrection: true } : {}),
      executionStage: 'pre_host',
      goalBound: false,
      boundGoal: undefined,
      goalInvalidated: false,
      done: createDeferredSignal<void>(),
    };
    return {
      handle,
      cleanupSignal: () => {
        externalSignal?.removeEventListener('abort', onExternalAbort);
      },
    };
  }

  #canDeliverEventsFor(active: ActiveRunHandle): boolean {
    const phase = this.#phase();
    return (
      phase !== 'unloading' &&
      phase !== 'unloaded' &&
      this.#getCurrentHostSession() === active.hostInstance &&
      active.executionStage === 'in_host'
    );
  }

  #getPreHostCancellationReason(params: {
    readonly active: ActiveRunHandle;
    readonly isItemCancelled?: () => boolean;
    readonly callerSignalAborted?: () => boolean;
  }): QueueCancellationReason | undefined {
    const phase = this.#phase();
    const isAutoRun = params.active.autoContinuationDepth !== undefined;
    const isContinuation = params.active.continuationTarget !== undefined;
    const isBackground = params.active.origin === 'host_background';
    const staleGoal =
      params.active.continuationTarget !== undefined &&
      !this.#matchesContinuationTarget(params.active.continuationTarget);
    const hasUserWaiting = this.#hasUserWaiting();
    const preemptedByUser =
      (isContinuation && (params.active.preemptedByUser === true || this.#getQueueLength() > 0)) ||
      (isBackground && (params.active.preemptedByUser === true || hasUserWaiting));
    const channelUnavailable =
      isAutoRun && !this.#isDeclarationChannelAvailable(this.#getActiveGoal());
    const cancelled =
      params.isItemCancelled?.() ||
      params.active.abortController.signal.aborted ||
      params.active.hostInstance.isDisposed ||
      this.#getCurrentHostSession() !== params.active.hostInstance ||
      phase !== 'running' ||
      this.#isRuntimeClosed() ||
      preemptedByUser ||
      staleGoal ||
      channelUnavailable;
    if (!cancelled) {
      return undefined;
    }
    if (this.#isRuntimeClosed()) {
      return 'runtime_closed';
    }
    if (phase === 'unloading' || phase === 'unloaded' || params.active.hostInstance.isDisposed) {
      return 'session_unloaded';
    }
    if (params.callerSignalAborted?.() && phase !== 'aborting') {
      return 'caller_signal_aborted';
    }
    if (preemptedByUser && phase === 'running' && !params.active.abortController.signal.aborted) {
      return 'user_preempted';
    }
    if (
      (staleGoal || channelUnavailable) &&
      phase === 'running' &&
      !params.active.abortController.signal.aborted
    ) {
      return 'goal_stale';
    }
    if (params.active.executionStopped && !params.active.sessionAborted) {
      return 'execution_stopped';
    }
    return 'session_aborted';
  }

  async #runManagedExecution<
    TResult extends { readonly settled: boolean; readonly outcome: EngineRunOutcome },
    TPrepared = undefined,
  >(params: {
    readonly active: ActiveRunHandle;
    readonly cleanupSignal: () => void;
    readonly isItemCancelled?: () => boolean;
    readonly callerSignalAborted?: () => boolean;
    readonly prepareBeforeHost?: () => TPrepared | Promise<TPrepared>;
    readonly runOnHost: (prepared: TPrepared) => Promise<TResult>;
    readonly settleGoalAfterIndex?: (result: TResult) => Promise<RuntimeGoalSettlement | undefined>;
    readonly finalizeNonCommittedGoal?: (
      result: TResult | undefined
    ) => RuntimeGoalSettlement | undefined;
    readonly prepareAutoContinuationOnSettled?: (params: {
      readonly result: TResult;
      readonly goalSettlement: RuntimeGoalSettlement | undefined;
      readonly abortEpochAtStart: number;
    }) => PreparedAutoContinuationOutcome | Promise<PreparedAutoContinuationOutcome> | undefined;
    readonly buildStoppedAutoContinuation?: (
      reason: GoalAutoContinuationStopReason
    ) => RuntimeRunAutoContinuationStatus | undefined;
    readonly buildPreHostStoppedAutoContinuation?: (
      reason: QueueCancellationReason | 'pre_exec_write_failed'
    ) => RuntimeRunAutoContinuationStatus | undefined;
    readonly onPreHostCancelledStoppedAutoContinuation?: (
      reason: QueueCancellationReason | 'pre_exec_write_failed'
    ) => void;
    readonly onPreExecCancelled: (reason: QueueCancellationReason) => TResult;
    readonly onDeliverySettled?: (
      outcome:
        | {
            readonly kind: 'resolved';
            readonly status: 'completed' | 'aborted' | 'failed';
            readonly result: TResult;
          }
        | { readonly kind: 'rejected'; readonly error: unknown }
    ) => void;
  }): Promise<TResult> {
    const { active, cleanupSignal, runOnHost, onPreExecCancelled, onDeliverySettled } = params;
    const abortEpochAtStart = this.#getAbortEpoch();
    const { resolvedDir, resolvedFile } = resolveAndVerifySessionPaths(
      this.#dataDir,
      this.#getRecord()
    );
    const deliveryId = active.kind === 'prompt' ? active.deliveryId : undefined;
    const baseRun = {
      projectId: this.#projectId,
      sessionId: this.#sessionId,
      kind: active.kind,
      ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
      ...(active.kind === 'prompt' && active.origin !== undefined ? { origin: active.origin } : {}),
      runId: active.runId,
      ...(deliveryId !== undefined ? { deliveryId } : {}),
    } as const;
    const compactFallbackFlag = active.kind === 'compact' ? { compacted: false } : {};

    const persistRunTrace = async (traceParams: {
      readonly executed: boolean;
      readonly outcome: EngineRunOutcome | 'unknown';
      readonly settled: boolean;
      readonly interrupted: boolean;
      readonly stage: RuntimeRunStage;
      readonly reasonCode: string;
      readonly durationMs?: number;
      readonly compacted?: boolean;
      readonly errorCode?: RuntimeErrorCode;
      readonly rawResult?: TResult;
      readonly goalSettlement?: RuntimeGoalSettlement;
      readonly autoContinuation?: RuntimeRunAutoContinuationStatus;
    }): Promise<{
      readonly stopReason?: EngineRunResult['stopReason'];
      readonly durationMs?: number;
      readonly usage?: EngineRunResult['usage'];
      readonly compactionUsage?: EngineRunResult['compactionUsage'];
      readonly inputCache?: EngineRunResult['inputCache'];
      readonly assistantEntryIds: readonly string[];
      readonly entryAssociation: RuntimeEntryAssociationStatus;
      readonly traceRecorded: boolean;
    }> => {
      const promptResult =
        active.kind === 'prompt'
          ? (traceParams.rawResult as unknown as EngineRunResult | undefined)
          : undefined;
      const compactResult =
        active.kind === 'compact'
          ? (traceParams.rawResult as unknown as EngineCompactResult | undefined)
          : undefined;
      const stopReason = promptResult?.stopReason;
      const durationMs =
        traceParams.durationMs ?? promptResult?.durationMs ?? compactResult?.durationMs;
      const usage = promptResult?.usage ?? compactResult?.usage;
      const compactionUsage = promptResult?.compactionUsage;
      const inputCache = promptResult?.inputCache;
      const compactions = promptResult?.compactions;
      const toolTraces = promptResult?.toolCalls
        ? buildCompactToolTraces(promptResult.toolCalls)
        : {};
      const assistantEntryIds: readonly string[] =
        active.kind === 'compact' || !traceParams.executed
          ? []
          : promptResult?.assistantEntryIds !== undefined
            ? promptResult.assistantEntryIds
            : [];
      const entryAssociation: RuntimeEntryAssociationStatus =
        active.kind === 'compact' || !traceParams.executed
          ? 'none'
          : promptResult?.entryAssociation !== undefined
            ? promptResult.entryAssociation
            : 'unknown';

      let traceRecorded = true;
      if (this.#recordTrace && active.executionId !== undefined) {
        const traceRecord: RuntimeExecutionTrace = {
          executionId: active.executionId,
          sessionId: this.#sessionId,
          projectId: this.#projectId,
          workspace: this.#workspace,
          kind: active.kind,
          ...(active.kind === 'prompt' && active.origin !== undefined
            ? { origin: active.origin }
            : {}),
          runId: active.runId,
          ...(deliveryId !== undefined ? { deliveryId } : {}),
          executed: traceParams.executed,
          outcome: traceParams.outcome,
          settled: traceParams.settled,
          interrupted: traceParams.interrupted,
          stage: traceParams.stage,
          reasonCode: traceParams.reasonCode,
          ...(stopReason !== undefined ? { stopReason } : {}),
          ...(traceParams.errorCode !== undefined ? { errorCode: traceParams.errorCode } : {}),
          startedAt: active.startedAt,
          settledAt: new Date().toISOString(),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(traceParams.compacted !== undefined ? { compacted: traceParams.compacted } : {}),
          ...(usage !== undefined ? { usage: structuredClone(usage) } : {}),
          ...(compactionUsage !== undefined
            ? { compactionUsage: structuredClone(compactionUsage) }
            : {}),
          ...(inputCache !== undefined ? { inputCache: structuredClone(inputCache) } : {}),
          ...(compactions !== undefined && compactions.length > 0
            ? { compactions: structuredClone(compactions) }
            : {}),
          ...toolTraces,
          assistantEntryIds: Object.freeze([...assistantEntryIds]),
          entryAssociation,
          ...(active.boundGoal !== undefined
            ? { goalId: active.boundGoal.goalId, goalRevision: active.boundGoal.revision }
            : active.continuationTarget !== undefined
              ? {
                  goalId: active.continuationTarget.goalId,
                  goalRevision: active.continuationTarget.revision,
                }
              : {}),
          ...(traceParams.goalSettlement !== undefined
            ? { goalSettlement: Object.freeze({ ...traceParams.goalSettlement }) }
            : {}),
          ...(traceParams.autoContinuation !== undefined
            ? { autoContinuation: Object.freeze({ ...traceParams.autoContinuation }) }
            : {}),
          ...(active.kind === 'prompt' && active.externalWaitRequested === true
            ? { externalWaitRequested: true }
            : {}),
        };
        const recordOutcome = await this.#recordTrace(traceRecord);
        traceRecorded = recordOutcome.recorded;
      }

      return {
        ...(stopReason !== undefined ? { stopReason } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(compactionUsage !== undefined ? { compactionUsage } : {}),
        ...(inputCache !== undefined ? { inputCache } : {}),
        assistantEntryIds,
        entryAssociation,
        traceRecorded,
      };
    };

    const settlePreHostCancelled = async (reason: QueueCancellationReason): Promise<TResult> => {
      if (this.#phase() === 'unloaded' || this.#isEventsClosed()) {
        return onPreExecCancelled(reason);
      }
      const hadEmittedRunStarted = active.executionStage === 'run_started';
      const cancelStage: RuntimeRunStage = hadEmittedRunStarted ? 'run_started' : 'pre_host';
      if (hadEmittedRunStarted) {
        this.#emit(
          buildRunFinishedPayload({
            ...baseRun,
            outcome: 'aborted',
            hostSettled: true,
            durationMs: 0,
            ...compactFallbackFlag,
          })
        );
      }
      const transcriptCreated = this.#getRecord().transcriptCreated || existsSync(resolvedFile);
      try {
        await this.#mutateRecord((current) => buildIdleSessionRecord(current, transcriptCreated));
        if (this.#transitionToIdleIfRunningOrAborting()) {
          this.#syncIdleGoalToolVisibility();
        }
      } catch (revertError) {
        const info = this.#enterInterruptedInMemory(
          active.executionId,
          active.runId,
          'unknown_state',
          active.baseline
        );
        this.#setRecord(buildInterruptedSessionRecord(this.#getRecord(), transcriptCreated, info));
        const errorCode = sanitizeRuntimeErrorCode(revertError) ?? 'WRITE_FAILED';
        const autoContinuation = hadEmittedRunStarted
          ? params.buildPreHostStoppedAutoContinuation?.('pre_exec_write_failed')
          : undefined;
        const traceInfo = await persistRunTrace({
          executed: false,
          outcome: 'failed',
          settled: false,
          interrupted: true,
          stage: cancelStage,
          reasonCode: errorCode,
          durationMs: 0,
          ...compactFallbackFlag,
          errorCode,
          ...(autoContinuation !== undefined ? { autoContinuation } : {}),
        });
        onDeliverySettled?.({ kind: 'rejected', error: revertError });
        if (hadEmittedRunStarted) {
          this.emitRunSettled(active, {
            outcome: 'failed',
            settled: false,
            sessionStatus: 'interrupted',
            interrupted: true,
            stage: cancelStage,
            reasonCode: errorCode,
            durationMs: 0,
            assistantEntryIds: traceInfo.assistantEntryIds,
            entryAssociation: traceInfo.entryAssociation,
            ...(traceInfo.traceRecorded === false ? { traceRecorded: false } : {}),
            ...compactFallbackFlag,
            errorCode,
            ...(autoContinuation !== undefined ? { autoContinuation } : {}),
          });
        } else {
          params.onPreHostCancelledStoppedAutoContinuation?.('pre_exec_write_failed');
          if (deliveryId !== undefined) {
            this.#emit(
              buildDeliveryTerminalPayload({
                projectId: this.#projectId,
                sessionId: this.#sessionId,
                deliveryId,
                runId: active.runId,
                reason: 'pre_exec_write_failed',
                errorCode,
              })
            );
          }
        }
        this.emitSessionInterrupted('unknown_state', active.executionId, active.runId, deliveryId);
        throw revertError;
      }

      const cancelledResult = onPreExecCancelled(reason);
      const cancelReasonCode = mapQueueCancelToReasonCode(reason);
      const autoContinuation = hadEmittedRunStarted
        ? params.buildPreHostStoppedAutoContinuation?.(reason)
        : undefined;
      const traceInfo = await persistRunTrace({
        executed: false,
        outcome: 'aborted',
        settled: true,
        interrupted: false,
        stage: cancelStage,
        reasonCode: cancelReasonCode,
        durationMs: 0,
        ...compactFallbackFlag,
        ...(autoContinuation !== undefined ? { autoContinuation } : {}),
      });
      onDeliverySettled?.({ kind: 'resolved', status: 'aborted', result: cancelledResult });
      if (hadEmittedRunStarted) {
        this.emitRunSettled(active, {
          outcome: 'aborted',
          settled: true,
          sessionStatus: 'idle',
          interrupted: false,
          stage: cancelStage,
          reasonCode: cancelReasonCode,
          durationMs: 0,
          assistantEntryIds: traceInfo.assistantEntryIds,
          entryAssociation: traceInfo.entryAssociation,
          ...(traceInfo.traceRecorded === false ? { traceRecorded: false } : {}),
          ...compactFallbackFlag,
          ...(autoContinuation !== undefined ? { autoContinuation } : {}),
        });
      } else {
        params.onPreHostCancelledStoppedAutoContinuation?.(reason);
        if (deliveryId !== undefined) {
          this.#emit(
            buildDeliveryTerminalPayload({
              projectId: this.#projectId,
              sessionId: this.#sessionId,
              deliveryId,
              runId: active.runId,
              reason,
            })
          );
        }
      }
      return cancelledResult;
    };

    const settlePreHostFailed = async (prepareError: unknown): Promise<TResult> => {
      if (this.#phase() === 'unloaded' || this.#isEventsClosed()) {
        throw prepareError;
      }
      const failErrorCode = sanitizeRuntimeErrorCode(prepareError);
      const failReasonCode = failErrorCode ?? 'TRANSIENT_CONTEXT_FAILED';
      this.#emit(
        buildRunFinishedPayload({
          ...baseRun,
          outcome: 'failed',
          hostSettled: true,
          durationMs: 0,
          ...compactFallbackFlag,
          ...(failErrorCode !== undefined ? { errorCode: failErrorCode } : {}),
        })
      );
      const transcriptCreated = this.#getRecord().transcriptCreated || existsSync(resolvedFile);
      try {
        await this.#mutateRecord((current) => buildIdleSessionRecord(current, transcriptCreated));
        if (this.#transitionToIdleIfRunningOrAborting()) {
          this.#syncIdleGoalToolVisibility();
        }
      } catch (revertError) {
        const info = this.#enterInterruptedInMemory(
          active.executionId,
          active.runId,
          'unknown_state',
          active.baseline
        );
        this.#setRecord(buildInterruptedSessionRecord(this.#getRecord(), transcriptCreated, info));
        const errorCode = sanitizeRuntimeErrorCode(revertError) ?? 'WRITE_FAILED';
        const autoContinuation =
          params.buildPreHostStoppedAutoContinuation?.('pre_exec_write_failed');
        const traceInfo = await persistRunTrace({
          executed: false,
          outcome: 'failed',
          settled: false,
          interrupted: true,
          stage: 'run_started',
          reasonCode: errorCode,
          durationMs: 0,
          ...compactFallbackFlag,
          errorCode,
          ...(autoContinuation !== undefined ? { autoContinuation } : {}),
        });
        onDeliverySettled?.({ kind: 'rejected', error: revertError });
        this.emitRunSettled(active, {
          outcome: 'failed',
          settled: false,
          sessionStatus: 'interrupted',
          interrupted: true,
          stage: 'run_started',
          reasonCode: errorCode,
          durationMs: 0,
          assistantEntryIds: traceInfo.assistantEntryIds,
          entryAssociation: traceInfo.entryAssociation,
          ...(traceInfo.traceRecorded === false ? { traceRecorded: false } : {}),
          ...compactFallbackFlag,
          errorCode,
          ...(autoContinuation !== undefined ? { autoContinuation } : {}),
        });
        this.emitSessionInterrupted('unknown_state', active.executionId, active.runId, deliveryId);
        throw revertError;
      }

      const traceInfo = await persistRunTrace({
        executed: false,
        outcome: 'failed',
        settled: true,
        interrupted: false,
        stage: 'run_started',
        reasonCode: failReasonCode,
        durationMs: 0,
        ...compactFallbackFlag,
        ...(failErrorCode !== undefined ? { errorCode: failErrorCode } : {}),
      });
      onDeliverySettled?.({ kind: 'rejected', error: prepareError });
      this.emitRunSettled(active, {
        outcome: 'failed',
        settled: true,
        sessionStatus: 'idle',
        interrupted: false,
        stage: 'run_started',
        reasonCode: failReasonCode,
        durationMs: 0,
        assistantEntryIds: traceInfo.assistantEntryIds,
        entryAssociation: traceInfo.entryAssociation,
        ...(traceInfo.traceRecorded === false ? { traceRecorded: false } : {}),
        ...compactFallbackFlag,
        ...(failErrorCode !== undefined ? { errorCode: failErrorCode } : {}),
      });
      throw prepareError;
    };

    try {
      // 1. Capture pre-run persisted branch baseline and record in_flight before any Host execution.
      try {
        let baseline: PersistedTurnBaseline;
        try {
          baseline = existsSync(resolvedFile)
            ? readPersistedBranchBaseline({
                sessionDir: resolvedDir,
                sessionFile: resolvedFile,
                expectedSessionId: this.#sessionId,
                expectedCwd: this.#workspace,
              })
            : { kind: 'empty' };
        } catch (baselineError) {
          mapEnginePersistenceError(baselineError);
        }
        active.baseline = baseline;

        await this.#mutateRecord((current) => ({
          ...current,
          status: 'in_flight',
          activeRun: {
            ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
            runId: active.runId,
            kind: active.kind,
            startedAt: active.startedAt,
            baseline,
          },
          updatedAt: new Date().toISOString(),
        }));
      } catch (preExecWriteError) {
        this.#transitionToIdleIfRunningOrAborting();
        const errorCode = sanitizeRuntimeErrorCode(preExecWriteError);
        await persistRunTrace({
          executed: false,
          outcome: 'failed',
          settled: false,
          interrupted: false,
          stage: 'pre_host',
          reasonCode: errorCode ?? 'PRE_EXEC_WRITE_FAILED',
          durationMs: 0,
          ...compactFallbackFlag,
          ...(errorCode !== undefined ? { errorCode } : {}),
        });
        onDeliverySettled?.({ kind: 'rejected', error: preExecWriteError });
        params.onPreHostCancelledStoppedAutoContinuation?.('pre_exec_write_failed');
        if (deliveryId !== undefined) {
          this.#emit(
            buildDeliveryTerminalPayload({
              projectId: this.#projectId,
              sessionId: this.#sessionId,
              deliveryId,
              runId: active.runId,
              reason: 'pre_exec_write_failed',
              ...(errorCode !== undefined ? { errorCode } : {}),
            })
          );
        }
        throw preExecWriteError;
      }

      // 2. Re-check ownership/cancellation right after in_flight write before emitting run_started.
      const preStartCancel = this.#getPreHostCancellationReason({
        active,
        ...(params.isItemCancelled ? { isItemCancelled: params.isItemCancelled } : {}),
        ...(params.callerSignalAborted ? { callerSignalAborted: params.callerSignalAborted } : {}),
      });
      if (preStartCancel !== undefined) {
        return await settlePreHostCancelled(preStartCancel);
      }

      // 3. Emit run_started, then re-verify ownership & cancellation BEFORE entering Host so a
      // synchronous unload/close/abort inside the run_started callback never invokes a disposed Host.
      active.executionStage = 'run_started';
      this.#emit(buildRunStartedPayload(baseRun));

      const postStartCancel = this.#getPreHostCancellationReason({
        active,
        ...(params.isItemCancelled ? { isItemCancelled: params.isItemCancelled } : {}),
        ...(params.callerSignalAborted ? { callerSignalAborted: params.callerSignalAborted } : {}),
      });
      if (postStartCancel !== undefined) {
        return await settlePreHostCancelled(postStartCancel);
      }

      // 4. Bind Goal snapshot / dynamic host transient context (if provided) and execute on Host.
      // Race async preparation against active.abortController.signal so abort/stopExecution/unload
      // never blocks on an uncooperative resolveTransientContext callback.
      let prepared: TPrepared;
      try {
        const preparedMaybe = params.prepareBeforeHost?.();
        if (isPromiseLike(preparedMaybe)) {
          preparedMaybe.then(undefined, () => undefined);
          let cleanupPrepareAbort: (() => void) | undefined;
          try {
            const abortRace = new Promise<never>((_resolve, reject) => {
              if (active.abortController.signal.aborted) {
                reject(new Error('PREPARATION_ABORTED'));
                return;
              }
              const onAbort = (): void => {
                reject(new Error('PREPARATION_ABORTED'));
              };
              active.abortController.signal.addEventListener('abort', onAbort, { once: true });
              cleanupPrepareAbort = () => {
                active.abortController.signal.removeEventListener('abort', onAbort);
              };
            });
            prepared = (await Promise.race([preparedMaybe, abortRace])) as TPrepared;
          } finally {
            cleanupPrepareAbort?.();
          }
        } else {
          prepared = preparedMaybe as TPrepared;
        }
      } catch (prepareError) {
        const prepareCancel = this.#getPreHostCancellationReason({
          active,
          ...(params.isItemCancelled ? { isItemCancelled: params.isItemCancelled } : {}),
          ...(params.callerSignalAborted
            ? { callerSignalAborted: params.callerSignalAborted }
            : {}),
        });
        if (prepareCancel !== undefined) {
          return await settlePreHostCancelled(prepareCancel);
        }
        return await settlePreHostFailed(prepareError);
      }

      const postPrepareCancel = this.#getPreHostCancellationReason({
        active,
        ...(params.isItemCancelled ? { isItemCancelled: params.isItemCancelled } : {}),
        ...(params.callerSignalAborted ? { callerSignalAborted: params.callerSignalAborted } : {}),
      });
      if (postPrepareCancel !== undefined) {
        return await settlePreHostCancelled(postPrepareCancel);
      }

      active.executionStage = 'in_host';
      let result: TResult | undefined;
      let hostError: unknown;
      let hasHostError = false;
      try {
        result = await runOnHost(prepared);
      } catch (err) {
        hasHostError = true;
        hostError = err;
      } finally {
        active.executionStage = 'host_finished';
      }

      // If unload() timed out past disposeGracePeriodMs, do not touch disk, state, or emit late events.
      if (this.#phase() === 'unloaded' || this.#isEventsClosed()) {
        if (hasHostError) {
          throw hostError;
        }
        return result as TResult;
      }

      const compacted =
        active.kind === 'compact' && !hasHostError && result && 'compacted' in result
          ? Boolean((result as unknown as EngineCompactResult).compacted)
          : undefined;
      const compactedField = compacted !== undefined ? { compacted } : {};
      const finishedDurationMs =
        !hasHostError &&
        result &&
        'durationMs' in result &&
        typeof (result as { readonly durationMs?: unknown }).durationMs === 'number'
          ? (result as { readonly durationMs: number }).durationMs
          : Math.max(0, Date.now() - Date.parse(active.startedAt));
      const hostErrorCode = hasHostError ? sanitizeRuntimeErrorCode(hostError) : undefined;
      const hostStopReason =
        active.kind === 'prompt' && !hasHostError && result
          ? (result as unknown as EngineRunResult).stopReason
          : undefined;

      this.#emit(
        buildRunFinishedPayload({
          ...baseRun,
          outcome: !hasHostError && result ? result.outcome : 'failed',
          hostSettled: !hasHostError && result ? result.settled : false,
          durationMs: finishedDurationMs,
          ...(hostStopReason !== undefined ? { stopReason: hostStopReason } : {}),
          ...compactedField,
          ...(hostErrorCode !== undefined ? { errorCode: hostErrorCode } : {}),
        })
      );

      const transcriptCreated = this.#getRecord().transcriptCreated || existsSync(resolvedFile);

      if (!hasHostError && result?.settled) {
        try {
          await this.#mutateRecord((current) => buildIdleSessionRecord(current, transcriptCreated));
          const goalSettlement = await params.settleGoalAfterIndex?.(result);
          if (goalSettlement?.status === 'rejected' && goalSettlement.reason === 'write_failed') {
            const info = this.#enterInterruptedInMemory(
              active.executionId,
              active.runId,
              'unsettled_goal',
              active.baseline
            );
            this.#setRecord(
              buildInterruptedSessionRecord(this.#getRecord(), transcriptCreated, info)
            );
            await this.#mutateRecord((current) =>
              buildInterruptedSessionRecord(current, transcriptCreated, info)
            ).catch(() => undefined);
            const autoContinuation = params.buildStoppedAutoContinuation?.('session_interrupted');
            const finalResult = { ...result, goalSettlement } as TResult;
            onDeliverySettled?.({ kind: 'resolved', status: result.outcome, result: finalResult });
            const traceInfo = await persistRunTrace({
              executed: true,
              outcome: result.outcome,
              settled: false,
              interrupted: true,
              stage: 'post_host_settlement',
              reasonCode: 'WRITE_FAILED',
              durationMs: finishedDurationMs,
              ...compactedField,
              errorCode: 'WRITE_FAILED',
              rawResult: finalResult,
              goalSettlement,
              ...(autoContinuation !== undefined ? { autoContinuation } : {}),
            });
            this.emitRunSettled(active, {
              outcome: result.outcome,
              settled: false,
              sessionStatus: 'interrupted',
              interrupted: true,
              stage: 'post_host_settlement',
              reasonCode: 'WRITE_FAILED',
              ...(traceInfo.stopReason !== undefined ? { stopReason: traceInfo.stopReason } : {}),
              durationMs: finishedDurationMs,
              ...(traceInfo.usage !== undefined ? { usage: traceInfo.usage } : {}),
              ...(traceInfo.compactionUsage !== undefined
                ? { compactionUsage: traceInfo.compactionUsage }
                : {}),
              ...(traceInfo.inputCache !== undefined ? { inputCache: traceInfo.inputCache } : {}),
              assistantEntryIds: traceInfo.assistantEntryIds,
              entryAssociation: traceInfo.entryAssociation,
              ...(traceInfo.traceRecorded === false ? { traceRecorded: false } : {}),
              ...compactedField,
              errorCode: 'WRITE_FAILED',
              goalSettlement,
              ...(autoContinuation !== undefined ? { autoContinuation } : {}),
              ...(active.externalWaitRequested === true ? { externalWaitRequested: true } : {}),
            });
            this.emitSessionInterrupted(
              'unsettled_goal',
              active.executionId,
              active.runId,
              deliveryId
            );
            return finalResult;
          }
          if (goalSettlement?.status === 'rejected' && existsSync(resolvedFile)) {
            let rejectedLeafId: string | undefined;
            try {
              const baselineAfterReject = readPersistedBranchBaseline({
                sessionDir: resolvedDir,
                sessionFile: resolvedFile,
                expectedSessionId: this.#sessionId,
                expectedCwd: this.#workspace,
              });
              if (baselineAfterReject.kind === 'entry') {
                rejectedLeafId = baselineAfterReject.leafId;
              }
            } catch {
              // Best-effort leaf capture for cleanly rejected goal declarations.
            }
            if (rejectedLeafId !== undefined) {
              await this.#mutateRecord((current) =>
                buildIdleSessionRecord(current, transcriptCreated, undefined, rejectedLeafId)
              ).catch(() => undefined);
            }
          }
          const preparedMaybe = params.prepareAutoContinuationOnSettled?.({
            result,
            goalSettlement,
            abortEpochAtStart,
          });
          const preparedAuto = isPromiseLike(preparedMaybe) ? await preparedMaybe : preparedMaybe;
          if (this.#transitionToIdleIfRunningOrAborting()) {
            this.#syncIdleGoalToolVisibility();
          }
          const finalResult =
            goalSettlement !== undefined ? ({ ...result, goalSettlement } as TResult) : result;
          onDeliverySettled?.({ kind: 'resolved', status: result.outcome, result: finalResult });
          let autoContinuation = preparedAuto?.status;
          if (preparedAuto?.schedule) {
            if (
              this.#phase() === 'idle' &&
              this.#getQueueLength() === 0 &&
              abortEpochAtStart === this.#getAbortEpoch() &&
              !this.#isRuntimeClosed()
            ) {
              this.#armAutoContinuation(
                preparedAuto.schedule.target,
                preparedAuto.schedule.nextConsecutiveRuns,
                preparedAuto.schedule.injectNoProgressCorrection
              );
            } else {
              this.#clearNoProgressChain();
              autoContinuation = {
                ...preparedAuto.status,
                status: 'stopped',
                reason: this.#isRuntimeClosed()
                  ? 'runtime_closed'
                  : this.#getQueueLength() > 0
                    ? 'user_input_pending'
                    : abortEpochAtStart !== this.#getAbortEpoch()
                      ? 'run_aborted'
                      : 'session_busy',
              };
            }
          }
          const settledReasonCode =
            result.outcome === 'completed'
              ? 'COMPLETED'
              : result.outcome === 'aborted'
                ? active.toolCallLimitExceeded
                  ? 'MAX_TOOL_CALLS_PER_RUN'
                  : active.sessionAborted
                    ? 'SESSION_ABORTED'
                    : active.executionStopped
                      ? 'EXECUTION_STOPPED'
                      : params.callerSignalAborted?.()
                        ? 'CALLER_SIGNAL_ABORTED'
                        : 'EXECUTION_ABORTED'
                : hostStopReason === 'error'
                  ? 'MODEL_OR_GATEWAY_ERROR'
                  : 'EXECUTION_FAILED';
          const traceInfo = await persistRunTrace({
            executed: true,
            outcome: result.outcome,
            settled: true,
            interrupted: false,
            stage: 'in_host',
            reasonCode: settledReasonCode,
            durationMs: finishedDurationMs,
            ...compactedField,
            rawResult: finalResult,
            ...(goalSettlement !== undefined ? { goalSettlement } : {}),
            ...(autoContinuation !== undefined ? { autoContinuation } : {}),
          });
          this.emitRunSettled(active, {
            outcome: result.outcome,
            settled: true,
            sessionStatus: 'idle',
            interrupted: false,
            stage: 'in_host',
            reasonCode: settledReasonCode,
            ...(traceInfo.stopReason !== undefined ? { stopReason: traceInfo.stopReason } : {}),
            durationMs: finishedDurationMs,
            ...(traceInfo.usage !== undefined ? { usage: traceInfo.usage } : {}),
            ...(traceInfo.compactionUsage !== undefined
              ? { compactionUsage: traceInfo.compactionUsage }
              : {}),
            ...(traceInfo.inputCache !== undefined ? { inputCache: traceInfo.inputCache } : {}),
            assistantEntryIds: traceInfo.assistantEntryIds,
            entryAssociation: traceInfo.entryAssociation,
            ...(traceInfo.traceRecorded === false ? { traceRecorded: false } : {}),
            ...compactedField,
            ...(goalSettlement !== undefined ? { goalSettlement } : {}),
            ...(autoContinuation !== undefined ? { autoContinuation } : {}),
            ...(active.externalWaitRequested === true ? { externalWaitRequested: true } : {}),
          });
          return finalResult;
        } catch (settlementWriteError) {
          // Post-execution settlement failed while disk remains in_flight -> force blocking interrupted state.
          const info = this.#enterInterruptedInMemory(
            active.executionId,
            active.runId,
            'unknown_state',
            active.baseline
          );
          this.#setRecord(
            buildInterruptedSessionRecord(this.#getRecord(), transcriptCreated, info)
          );
          const goalSettlement = params.finalizeNonCommittedGoal?.(result);
          const autoContinuation = params.buildStoppedAutoContinuation?.('session_interrupted');
          const settleErrorCode = sanitizeRuntimeErrorCode(settlementWriteError) ?? 'WRITE_FAILED';
          const traceInfo = await persistRunTrace({
            executed: true,
            outcome: 'failed',
            settled: false,
            interrupted: true,
            stage: 'post_host_settlement',
            reasonCode: settleErrorCode,
            durationMs: finishedDurationMs,
            ...compactedField,
            errorCode: settleErrorCode,
            rawResult: result,
            ...(goalSettlement !== undefined ? { goalSettlement } : {}),
            ...(autoContinuation !== undefined ? { autoContinuation } : {}),
          });
          onDeliverySettled?.({ kind: 'rejected', error: settlementWriteError });
          this.emitRunSettled(active, {
            outcome: 'failed',
            settled: false,
            sessionStatus: 'interrupted',
            interrupted: true,
            stage: 'post_host_settlement',
            reasonCode: settleErrorCode,
            ...(traceInfo.stopReason !== undefined ? { stopReason: traceInfo.stopReason } : {}),
            durationMs: finishedDurationMs,
            ...(traceInfo.usage !== undefined ? { usage: traceInfo.usage } : {}),
            ...(traceInfo.compactionUsage !== undefined
              ? { compactionUsage: traceInfo.compactionUsage }
              : {}),
            ...(traceInfo.inputCache !== undefined ? { inputCache: traceInfo.inputCache } : {}),
            assistantEntryIds: traceInfo.assistantEntryIds,
            entryAssociation: traceInfo.entryAssociation,
            ...(traceInfo.traceRecorded === false ? { traceRecorded: false } : {}),
            ...compactedField,
            errorCode: settleErrorCode,
            ...(goalSettlement !== undefined ? { goalSettlement } : {}),
            ...(autoContinuation !== undefined ? { autoContinuation } : {}),
          });
          this.emitSessionInterrupted(
            'unknown_state',
            active.executionId,
            active.runId,
            deliveryId
          );
          throw settlementWriteError;
        }
      }

      const interruptReason: InterruptionReason = hasHostError ? 'unknown_state' : 'unsettled_run';
      const info = this.#enterInterruptedInMemory(
        active.executionId,
        active.runId,
        interruptReason,
        active.baseline
      );
      this.#setRecord(buildInterruptedSessionRecord(this.#getRecord(), transcriptCreated, info));
      await this.#mutateRecord((current) =>
        buildInterruptedSessionRecord(current, transcriptCreated, info)
      ).catch(() => undefined);

      const nonCommittedGoal = params.finalizeNonCommittedGoal?.(hasHostError ? undefined : result);
      const autoContinuation = params.buildStoppedAutoContinuation?.(
        active.userAborted || abortEpochAtStart !== this.#getAbortEpoch()
          ? 'run_aborted'
          : 'session_interrupted'
      );
      const finalUnsettledResult =
        !hasHostError && result && nonCommittedGoal !== undefined
          ? ({ ...result, goalSettlement: nonCommittedGoal } as TResult)
          : result;

      const unsettledReasonCode = hostErrorCode ?? 'UNSETTLED_RUN';
      const traceInfo = await persistRunTrace({
        executed: true,
        outcome: 'failed',
        settled: false,
        interrupted: true,
        stage: 'in_host',
        reasonCode: unsettledReasonCode,
        durationMs: finishedDurationMs,
        ...compactedField,
        ...(hostErrorCode !== undefined ? { errorCode: hostErrorCode } : {}),
        ...(hasHostError || finalUnsettledResult === undefined
          ? {}
          : { rawResult: finalUnsettledResult }),
        ...(nonCommittedGoal !== undefined ? { goalSettlement: nonCommittedGoal } : {}),
        ...(autoContinuation !== undefined ? { autoContinuation } : {}),
      });

      if (hasHostError) {
        onDeliverySettled?.({ kind: 'rejected', error: hostError });
      } else if (finalUnsettledResult) {
        onDeliverySettled?.({
          kind: 'resolved',
          status: finalUnsettledResult.outcome,
          result: finalUnsettledResult,
        });
      }
      this.emitRunSettled(active, {
        outcome: 'failed',
        settled: false,
        sessionStatus: 'interrupted',
        interrupted: true,
        stage: 'in_host',
        reasonCode: unsettledReasonCode,
        ...(traceInfo.stopReason !== undefined ? { stopReason: traceInfo.stopReason } : {}),
        durationMs: finishedDurationMs,
        ...(traceInfo.usage !== undefined ? { usage: traceInfo.usage } : {}),
        ...(traceInfo.compactionUsage !== undefined
          ? { compactionUsage: traceInfo.compactionUsage }
          : {}),
        ...(traceInfo.inputCache !== undefined ? { inputCache: traceInfo.inputCache } : {}),
        assistantEntryIds: traceInfo.assistantEntryIds,
        entryAssociation: traceInfo.entryAssociation,
        ...(traceInfo.traceRecorded === false ? { traceRecorded: false } : {}),
        ...compactedField,
        ...(hostErrorCode !== undefined ? { errorCode: hostErrorCode } : {}),
        ...(nonCommittedGoal !== undefined ? { goalSettlement: nonCommittedGoal } : {}),
        ...(autoContinuation !== undefined ? { autoContinuation } : {}),
      });
      this.emitSessionInterrupted(interruptReason, active.executionId, active.runId, deliveryId);

      if (hasHostError) {
        throw hostError;
      }
      return finalUnsettledResult as TResult;
    } finally {
      cleanupSignal();
      if (active.executionStage === 'in_host') {
        active.executionStage = 'host_finished';
      }
      active.done.resolve();
    }
  }

  async executePromptItem(
    item: QueuedSendItem,
    active: ActiveRunHandle,
    cleanupSignal: () => void
  ): Promise<void> {
    let settleItem: (() => void) | undefined;
    let preExecCancellationReason: QueueCancellationReason | undefined;
    const toSendResult = (runResult: EngineRunResult): RuntimeSendResult =>
      hasEnteredHostExecution(active.executionStage)
        ? {
            ...runResult,
            executionId: active.executionId ?? randomUUID(),
            deliveryId: item.deliveryId,
            origin: active.origin ?? 'user',
            executed: true,
            assistantEntryIds: runResult.assistantEntryIds ?? [],
            entryAssociation: runResult.entryAssociation ?? 'none',
            ...(active.externalWaitRequested === true ? { externalWaitRequested: true } : {}),
          }
        : {
            ...makeCancelledSendResult(
              this.#sessionId,
              item.deliveryId,
              active.runId,
              preExecCancellationReason ?? 'session_aborted'
            ),
            ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
            ...(active.origin !== undefined ? { origin: active.origin } : {}),
          };
    const commitDeliverySettlement = (
      outcome:
        | {
            readonly kind: 'resolved';
            readonly status: 'completed' | 'aborted' | 'failed';
            readonly result: RuntimeSendResult;
          }
        | { readonly kind: 'rejected'; readonly error: unknown }
    ): void => {
      if (item.settled) {
        return;
      }
      item.settled = true;
      if (outcome.kind === 'resolved') {
        this.#markDeliverySettledResolved(item.deliveryId, outcome.status, outcome.result);
      } else {
        this.#markDeliverySettledRejected(item.deliveryId, outcome.error);
      }
      settleItem =
        outcome.kind === 'resolved'
          ? () => item.resolve(outcome.result)
          : () => item.reject(outcome.error);
    };

    try {
      const observer = item.onEvent;
      const runResult = await this.#runManagedExecution<
        EngineRunResult,
        TransientContextInput | undefined
      >({
        active,
        cleanupSignal,
        isItemCancelled: () => item.cancelled,
        callerSignalAborted: () => item.signal?.aborted === true,
        prepareBeforeHost: async () => {
          const boundGoal = this.#getActiveGoal();
          active.boundGoal = boundGoal;
          active.goalInvalidated = false;
          active.goalBound = true;
          active.goalTracker = new GoalRunDeclarationTracker({
            boundGoal,
            enabledDeclarationToolsCount: this.#enabledDeclarationTools.size,
            enabledDeclarationTools: this.#enabledDeclarationTools,
          });

          this.#syncHostGoalToolsVisibility(
            active.hostInstance,
            boundGoal !== undefined && boundGoal.status === 'active'
          );

          for (const toolName of this.#getInstanceGrantedToolsSnapshot()) {
            if (!this.#goalTools.has(toolName)) {
              active.hostInstance.setToolVisibility(toolName, true);
            }
          }
          if (this.#hostOptions.resolveTurnToolVisibility) {
            const vis = await this.#hostOptions.resolveTurnToolVisibility({
              sessionId: this.#sessionId,
              projectId: this.#projectId,
              workspace: this.#workspace,
              runId: active.runId,
              ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
              deliveryId: item.deliveryId,
              origin: active.origin ?? 'user',
              signal: active.abortController.signal,
            });
            if (vis?.hiddenTools) {
              for (const hiddenName of vis.hiddenTools) {
                if (!this.#goalTools.has(hiddenName)) {
                  active.hostInstance.setToolVisibility(hiddenName, false);
                }
              }
            }
          }

          const resolvedDynamic = this.#hostOptions.resolveTransientContext
            ? snapshotTransientContext(
                await this.#hostOptions.resolveTransientContext({
                  sessionId: this.#sessionId,
                  projectId: this.#projectId,
                  workspace: this.#workspace,
                  runId: active.runId,
                  ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
                  deliveryId: item.deliveryId,
                  origin: active.origin ?? 'user',
                  signal: active.abortController.signal,
                })
              )
            : undefined;

          const contextItems: TransientContextItem[] = [];
          if (boundGoal !== undefined) {
            contextItems.push(buildGoalTransientContextItem(boundGoal));
            const usableDeclarationTools = GOAL_DECLARATION_TOOL_NAMES.filter(
              (name) =>
                this.#enabledDeclarationTools.has(name) && this.#hasInstanceGrantedTool(name)
            );
            if (usableDeclarationTools.length > 0) {
              contextItems.push({
                label: 'goal-declaration-rules',
                content: buildGoalDeclarationRulesContent(usableDeclarationTools),
              });
            }
            if (active.noProgressCorrection === true) {
              contextItems.push({
                label: NO_PROGRESS_CORRECTION_LABEL,
                content: NO_PROGRESS_CORRECTION_CONTENT,
              });
            }
          }
          if (resolvedDynamic !== undefined) {
            contextItems.push(...resolvedDynamic);
          }
          if (item.transientContext !== undefined) {
            contextItems.push(...item.transientContext);
          }
          return contextItems.length > 0 ? contextItems : undefined;
        },
        runOnHost: (transientContext) => {
          const autoContinuationConfig = this.#getAutoContinuationConfig();
          const runOptions = {
            runId: active.runId,
            signal: active.abortController.signal,
            ...(transientContext !== undefined ? { transientContext } : {}),
            onEvent: (event: EngineEvent) => {
              if (!item.settled && this.#canDeliverEventsFor(active)) {
                active.goalTracker?.onEngineEvent(event);
                if (
                  event.type === 'tool_call_start' &&
                  active.autoContinuationDepth !== undefined &&
                  autoContinuationConfig.enabled
                ) {
                  const nextToolCount = (active.toolCallCount ?? 0) + 1;
                  active.toolCallCount = nextToolCount;
                  if (nextToolCount > autoContinuationConfig.maxToolCallsPerRun) {
                    active.toolCallLimitExceeded = true;
                    active.abortController.abort();
                  }
                }
                this.#emitHostDetailEvent(active, event);
                if (observer) {
                  return observer(event);
                }
              }
              return undefined;
            },
          };
          if (active.continuationTarget !== undefined) {
            return active.hostInstance.continueInternal(runOptions);
          }
          if (active.origin === 'host_background') {
            return active.hostInstance.continueInternal({
              ...runOptions,
              trigger: {
                customType: HOST_BACKGROUND_CUSTOM_TYPE,
                content: HOST_BACKGROUND_SIGNAL,
                details: {
                  origin: 'host_background',
                  version: 1,
                },
              },
            });
          }
          return active.hostInstance.prompt(item.input, runOptions);
        },
        settleGoalAfterIndex: async (runResult) => {
          const tracker = active.goalTracker;
          if (!tracker?.shouldEmitGoalSettlement) {
            return undefined;
          }
          const decision = tracker.evaluateForSettlement({
            outcome: runResult.outcome,
            settled: runResult.settled,
            aborted: active.abortController.signal.aborted,
          });
          if (decision.action === 'none') {
            return freezeGoalSettlement({ status: 'no_proposal' });
          }
          const bound = tracker.boundGoal;
          if (decision.action === 'reject') {
            return freezeGoalSettlement({
              status: 'rejected',
              reason: decision.reason,
              ...(bound !== undefined ? { goalId: bound.goalId } : {}),
              ...(decision.proposal !== undefined
                ? {
                    targetStatus: decision.proposal.targetStatus,
                    toolName: decision.proposal.toolName,
                  }
                : {}),
            });
          }
          if (!bound) {
            return freezeGoalSettlement({
              status: 'rejected',
              reason: 'goal_not_bound',
              targetStatus: decision.proposal.targetStatus,
              toolName: decision.proposal.toolName,
            });
          }
          const canCommitRun = (): boolean =>
            !this.#isRuntimeClosed() &&
            this.#phase() === 'running' &&
            !active.abortController.signal.aborted;
          if (!canCommitRun()) {
            return freezeGoalSettlement({
              status: 'rejected',
              reason: 'run_not_completed',
              goalId: bound.goalId,
              targetStatus: decision.proposal.targetStatus,
              toolName: decision.proposal.toolName,
            });
          }
          return this.#settleGoal({
            sessionId: this.#sessionId,
            expectedGoalId: bound.goalId,
            expectedRevision: bound.revision,
            targetStatus: decision.proposal.targetStatus,
            toolName: decision.proposal.toolName,
            text: decision.proposal.text,
            ...(decision.proposal.claim !== undefined ? { claim: decision.proposal.claim } : {}),
            ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
            runId: active.runId,
            ...(active.deliveryId !== undefined ? { deliveryId: active.deliveryId } : {}),
            toolCallId: decision.toolCallId,
            canCommit: canCommitRun,
            isInvalidated: () => active.goalInvalidated === true,
          });
        },
        finalizeNonCommittedGoal: (runResult) =>
          active.goalTracker?.buildNonCommittedSettlement({
            outcome: runResult?.outcome ?? 'failed',
            settled: runResult?.settled ?? false,
            aborted: active.abortController.signal.aborted,
          }),
        prepareAutoContinuationOnSettled: ({ result, goalSettlement, abortEpochAtStart }) =>
          this.#prepareAutoContinuationOnSettled({
            active,
            result,
            goalSettlement,
            abortEpochAtStart,
          }),
        buildStoppedAutoContinuation: (reason) =>
          this.#buildStoppedAutoContinuation(active, reason),
        buildPreHostStoppedAutoContinuation: (cancelReason) =>
          this.#buildPreHostStoppedAutoContinuation(active, cancelReason),
        onPreHostCancelledStoppedAutoContinuation: (cancelReason) =>
          this.#onPreHostCancelledStoppedAutoContinuation(active, cancelReason),
        onPreExecCancelled: (reason) => {
          preExecCancellationReason = reason;
          return {
            sessionId: this.#sessionId,
            runId: active.runId,
            outcome: 'aborted',
            settled: true,
            text: '',
            streamedText: '',
            toolCalls: [],
            events: [],
            durationMs: 0,
          };
        },
        onDeliverySettled: (outcome) => {
          if (outcome.kind === 'rejected') {
            commitDeliverySettlement(outcome);
            return;
          }
          const sendResult = toSendResult(outcome.result);
          commitDeliverySettlement({
            kind: 'resolved',
            status: sendResult.executed ? outcome.status : 'aborted',
            result: sendResult,
          });
        },
      });

      const sendResult = toSendResult(runResult);
      commitDeliverySettlement({
        kind: 'resolved',
        status: sendResult.executed ? runResult.outcome : 'aborted',
        result: sendResult,
      });
    } catch (error) {
      commitDeliverySettlement({ kind: 'rejected', error });
    } finally {
      settleItem?.();
      if (this.#phase() === 'idle' && this.#getQueueLength() > 0) {
        this.#scheduleNext();
      }
    }
  }

  async compact(options?: EngineCompactOptions): Promise<EngineCompactResult> {
    this.#assertUsableForMutation();
    const phase = this.#phase();
    if (phase === 'interrupted' || phase === 'resolving') {
      throw new RuntimeError(
        'SESSION_INTERRUPTED',
        `RuntimeSession "${this.#sessionId}" is in interrupted state; call resolveInterruption() before compacting.`
      );
    }
    if (this.#isBusy()) {
      throw new RuntimeError(
        'SESSION_BUSY',
        `RuntimeSession "${this.#sessionId}" is busy and cannot run manual compaction.`
      );
    }

    this.#clearNoProgressChain();
    this.#cancelPendingAutoContinuation('session_busy', true);

    const runId = (options?.runId ?? randomUUID()).trim() || randomUUID();
    const { handle: active, cleanupSignal } = this.createActiveHandle(
      runId,
      'compact',
      options?.signal
    );
    this.#transitionToRunning(active);

    try {
      const observer = options?.onEvent;
      return await this.#runManagedExecution<EngineCompactResult>({
        active,
        cleanupSignal,
        callerSignalAborted: () => options?.signal?.aborted === true,
        runOnHost: () =>
          active.hostInstance.compact({
            runId,
            signal: active.abortController.signal,
            ...(options?.customInstructions !== undefined
              ? { customInstructions: options.customInstructions }
              : {}),
            onEvent: (event: EngineEvent) => {
              if (this.#canDeliverEventsFor(active)) {
                this.#emitHostDetailEvent(active, event);
                if (observer) {
                  return observer(event);
                }
              }
              return undefined;
            },
          }),
        onPreExecCancelled: () => ({
          sessionId: this.#sessionId,
          runId,
          reason: 'manual',
          outcome: 'aborted',
          settled: true,
          compacted: false,
          events: [],
          durationMs: 0,
        }),
      });
    } finally {
      if (this.#phase() === 'idle' && this.#getQueueLength() > 0) {
        this.#scheduleNext();
      }
    }
  }
}
