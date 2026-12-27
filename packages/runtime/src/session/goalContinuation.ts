import type {
  EngineEvent,
  EngineRunResult,
  ExecutionHostSession,
  TransientContextInput,
} from '@mini-butty/engine';
import { scrubSecretsFromText } from '@mini-butty/shared';
import { RuntimeError } from '../errors.js';
import { buildGoalAutoContinuationStoppedPayload, type RuntimeEventPayload } from '../events.js';
import {
  evaluateNoProgressTurn,
  evaluatePendingAutoContinuationGate,
  evaluatePostRunAutoContinuation,
  isDeclarationToolDeniedInRun,
  mapCancellationReasonToStopReason,
  mapGoalMismatchToStopReason,
  type ResolvedGoalAutoContinuationConfig,
} from '../goalAutoContinuation.js';
import type { PauseGoalIfMatchOptions, PauseGoalIfMatchResult } from '../goals.js';
import {
  type BuiltInGoalDeclarationRecord,
  isValidGoalDeclarationFinalText,
} from '../goalTools.js';
import {
  type ActiveRunHandle,
  type ContinuationGoalTarget,
  hasEnteredHostExecution,
  type SessionLifecycleState,
} from '../lifecycle.js';
import { isPlainObject, validateIdentifier } from '../storage.js';
import type {
  GoalAutoContinuationStopReason,
  GoalDeclarationToolName,
  PersistedSessionStatus,
  QueueCancellationReason,
  RuntimeDeliveryReceipt,
  RuntimeGoalSettlement,
  RuntimeHostSessionOptions,
  RuntimeRunAutoContinuationStatus,
  RuntimeRunOrigin,
  RuntimeRunWaitRequest,
  RuntimeRunWaitResult,
  RuntimeSendOptions,
  RuntimeSendResult,
  SessionGoal,
} from '../types.js';
import { buildCombinedSecretValues } from './hostManager.js';

export interface InternalContinuationOptions {
  readonly expectedGoalId: string;
  readonly expectedGoalRevision: number;
  readonly deliveryId?: string;
  readonly runId?: string;
  readonly busyPolicy?: RuntimeSendOptions['busyPolicy'];
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: EngineEvent) => void;
  readonly transientContext?: TransientContextInput;
}

export interface PreparedAutoContinuationOutcome {
  readonly status: RuntimeRunAutoContinuationStatus;
  readonly schedule?: {
    readonly target: ContinuationGoalTarget;
    readonly nextConsecutiveRuns: number;
    readonly injectNoProgressCorrection: boolean;
  };
}

export interface GoalContinuationControllerParams {
  readonly sessionId: string;
  readonly projectId: string;
  readonly hostOptions: RuntimeHostSessionOptions;
  readonly goalTools: ReadonlySet<string>;
  readonly enabledDeclarationTools: ReadonlySet<GoalDeclarationToolName>;
  readonly autoContinuationConfig: ResolvedGoalAutoContinuationConfig;
  readonly assertUsableForMutation: () => void;
  readonly getLifecycleState: () => SessionLifecycleState;
  readonly getSessionStatus: () => PersistedSessionStatus;
  readonly getAbortEpoch: () => number;
  readonly isEventsClosed: () => boolean;
  readonly isRuntimeClosed: () => boolean;
  readonly getQueueLength: () => number;
  readonly getActiveGoal: () => SessionGoal | undefined;
  readonly getGoalById: (goalId: string) => SessionGoal | undefined;
  readonly pauseGoalIfMatch: (options: PauseGoalIfMatchOptions) => Promise<PauseGoalIfMatchResult>;
  readonly isDeclarationChannelAvailable: (latestActiveGoal: SessionGoal | undefined) => boolean;
  readonly syncHostGoalToolsVisibility: (host: ExecutionHostSession, visible: boolean) => void;
  readonly getCurrentHostSession: () => ExecutionHostSession;
  readonly emit: (payload: RuntimeEventPayload) => void;
  readonly acceptContinuationDelivery: (
    targetGoal: ContinuationGoalTarget,
    options: RuntimeSendOptions
  ) => RuntimeDeliveryReceipt;
}

export class GoalContinuationController {
  readonly #sessionId: string;
  readonly #projectId: string;
  readonly #hostOptions: RuntimeHostSessionOptions;
  readonly #goalTools: ReadonlySet<string>;
  readonly #enabledDeclarationTools: ReadonlySet<GoalDeclarationToolName>;
  readonly #autoContinuationConfig: ResolvedGoalAutoContinuationConfig;
  readonly #assertUsableForMutation: () => void;
  readonly #getLifecycleState: () => SessionLifecycleState;
  readonly #getSessionStatus: () => PersistedSessionStatus;
  readonly #getAbortEpoch: () => number;
  readonly #isEventsClosed: () => boolean;
  readonly #isRuntimeClosed: () => boolean;
  readonly #getQueueLength: () => number;
  readonly #getActiveGoal: () => SessionGoal | undefined;
  readonly #getGoalById: (goalId: string) => SessionGoal | undefined;
  readonly #pauseGoalIfMatch: (options: PauseGoalIfMatchOptions) => Promise<PauseGoalIfMatchResult>;
  readonly #isDeclarationChannelAvailable: (latestActiveGoal: SessionGoal | undefined) => boolean;
  readonly #syncHostGoalToolsVisibility: (host: ExecutionHostSession, visible: boolean) => void;
  readonly #getCurrentHostSession: () => ExecutionHostSession;
  readonly #emit: (payload: RuntimeEventPayload) => void;
  readonly #acceptContinuationDelivery: (
    targetGoal: ContinuationGoalTarget,
    options: RuntimeSendOptions
  ) => RuntimeDeliveryReceipt;

  #autoContinuationEpoch = 0;
  #activeDispatchAutoDepth: number | undefined;
  #activeDispatchNoProgressCorrection = false;
  #noProgressChain:
    | {
        readonly goalId: string;
        readonly goalRevision: number;
        consecutiveNoProgressRuns: number;
        lastComparableReplyDigest: string | undefined;
      }
    | undefined;
  #pendingAutoContinuation:
    | {
        readonly epoch: number;
        readonly abortEpoch: number;
        readonly target: ContinuationGoalTarget;
        readonly nextConsecutiveRuns: number;
        readonly injectNoProgressCorrection: boolean;
        readonly timer: ReturnType<typeof setImmediate>;
      }
    | undefined;

  constructor(params: GoalContinuationControllerParams) {
    this.#sessionId = params.sessionId;
    this.#projectId = params.projectId;
    this.#hostOptions = params.hostOptions;
    this.#goalTools = params.goalTools;
    this.#enabledDeclarationTools = params.enabledDeclarationTools;
    this.#autoContinuationConfig = params.autoContinuationConfig;
    this.#assertUsableForMutation = params.assertUsableForMutation;
    this.#getLifecycleState = params.getLifecycleState;
    this.#getSessionStatus = params.getSessionStatus;
    this.#getAbortEpoch = params.getAbortEpoch;
    this.#isEventsClosed = params.isEventsClosed;
    this.#isRuntimeClosed = params.isRuntimeClosed;
    this.#getQueueLength = params.getQueueLength;
    this.#getActiveGoal = params.getActiveGoal;
    this.#getGoalById = params.getGoalById;
    this.#pauseGoalIfMatch = params.pauseGoalIfMatch;
    this.#isDeclarationChannelAvailable = params.isDeclarationChannelAvailable;
    this.#syncHostGoalToolsVisibility = params.syncHostGoalToolsVisibility;
    this.#getCurrentHostSession = params.getCurrentHostSession;
    this.#emit = params.emit;
    this.#acceptContinuationDelivery = params.acceptContinuationDelivery;
  }

  get config(): ResolvedGoalAutoContinuationConfig {
    return this.#autoContinuationConfig;
  }

  getActiveDispatchContext(): {
    readonly depth: number | undefined;
    readonly noProgressCorrection: boolean;
  } {
    return {
      depth: this.#activeDispatchAutoDepth,
      noProgressCorrection: this.#activeDispatchNoProgressCorrection,
    };
  }

  clearNoProgressChain(): void {
    this.#noProgressChain = undefined;
  }

  cancelPendingAutoContinuation(
    reason: GoalAutoContinuationStopReason,
    emitStopEvent: boolean,
    clearChain = true
  ): void {
    const pending = this.#pendingAutoContinuation;
    if (!pending) {
      return;
    }
    if (clearChain) {
      this.#noProgressChain = undefined;
    }
    clearImmediate(pending.timer);
    this.#pendingAutoContinuation = undefined;
    this.#autoContinuationEpoch += 1;
    if (emitStopEvent && !this.#isEventsClosed() && !this.#isRuntimeClosed()) {
      const phase = this.#getLifecycleState().phase;
      if (phase !== 'unloading' && phase !== 'unloaded') {
        this.#emit(
          buildGoalAutoContinuationStoppedPayload({
            projectId: this.#projectId,
            sessionId: this.#sessionId,
            reason,
            goalId: pending.target.goalId,
            goalRevision: pending.target.revision,
            consecutiveRuns: Math.max(0, pending.nextConsecutiveRuns - 1),
          })
        );
      }
    }
  }

  cancelPendingAutoContinuationForStop(): boolean {
    const pending = this.#pendingAutoContinuation;
    if (!pending) {
      return false;
    }
    const latestGoal = this.#getActiveGoal() ?? this.#getGoalById(pending.target.goalId);
    const effectiveReason =
      latestGoal !== undefined &&
      latestGoal.status === 'active' &&
      latestGoal.revision === pending.target.revision
        ? 'run_aborted'
        : mapGoalMismatchToStopReason(pending.target, latestGoal);
    this.cancelPendingAutoContinuation(effectiveReason, true);
    return true;
  }

  armAutoContinuation(
    target: ContinuationGoalTarget,
    nextConsecutiveRuns: number,
    injectNoProgressCorrection: boolean
  ): void {
    this.cancelPendingAutoContinuation('session_busy', false, false);
    this.#autoContinuationEpoch += 1;
    const epoch = this.#autoContinuationEpoch;
    const abortEpoch = this.#getAbortEpoch();
    const timer = setImmediate(() => {
      this.#dispatchPendingAutoContinuation(epoch, abortEpoch);
    });
    this.#pendingAutoContinuation = {
      epoch,
      abortEpoch,
      target,
      nextConsecutiveRuns,
      injectNoProgressCorrection,
      timer,
    };
  }

  #dispatchPendingAutoContinuation(epoch: number, expectedAbortEpoch: number): void {
    const pending = this.#pendingAutoContinuation;
    if (!pending || pending.epoch !== epoch) {
      return;
    }
    this.#pendingAutoContinuation = undefined;

    const currentActiveGoal = this.#getActiveGoal();
    const latestGoal = currentActiveGoal ?? this.#getGoalById(pending.target.goalId);
    const phase = this.#getLifecycleState().phase;
    const gate = evaluatePendingAutoContinuationGate({
      enabled: this.#autoContinuationConfig.enabled,
      maxConsecutiveRuns: this.#autoContinuationConfig.maxConsecutiveRuns,
      nextConsecutiveRuns: pending.nextConsecutiveRuns,
      target: pending.target,
      runtimeClosed: this.#isRuntimeClosed(),
      sessionUnloaded: phase === 'unloading' || phase === 'unloaded',
      aborted: expectedAbortEpoch !== this.#getAbortEpoch(),
      sessionPhase: phase,
      userQueueLength: this.#getQueueLength(),
      latestGoal,
      declarationChannelAvailable: this.#isDeclarationChannelAvailable(latestGoal),
    });

    if (!gate.shouldStart) {
      this.#noProgressChain = undefined;
      if (!this.#isEventsClosed() && !this.#isRuntimeClosed()) {
        const phaseNow = this.#getLifecycleState().phase;
        if (phaseNow !== 'unloading' && phaseNow !== 'unloaded') {
          this.#emit(
            buildGoalAutoContinuationStoppedPayload({
              projectId: this.#projectId,
              sessionId: this.#sessionId,
              reason: gate.reason,
              goalId: pending.target.goalId,
              goalRevision: pending.target.revision,
              consecutiveRuns: Math.max(0, pending.nextConsecutiveRuns - 1),
            })
          );
        }
      }
      return;
    }

    this.#activeDispatchAutoDepth = pending.nextConsecutiveRuns;
    this.#activeDispatchNoProgressCorrection = pending.injectNoProgressCorrection;
    let continuationPromise: Promise<RuntimeSendResult>;
    try {
      continuationPromise = this.acceptInternalContinuation({
        expectedGoalId: pending.target.goalId,
        expectedGoalRevision: pending.target.revision,
      });
    } finally {
      this.#activeDispatchAutoDepth = undefined;
      this.#activeDispatchNoProgressCorrection = false;
    }
    continuationPromise.catch(() => undefined);
  }

  acceptInternalContinuation(options: InternalContinuationOptions): Promise<RuntimeSendResult> {
    try {
      if (!isPlainObject(options)) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          'Internal continuation options object is required.'
        );
      }
      const expectedGoalId = validateIdentifier('goalId', options.expectedGoalId);
      const expectedGoalRevision = options.expectedGoalRevision;
      if (
        typeof expectedGoalRevision !== 'number' ||
        !Number.isSafeInteger(expectedGoalRevision) ||
        expectedGoalRevision < 1
      ) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          `Invalid expectedGoalRevision "${String(expectedGoalRevision)}": expected a positive safe integer >= 1.`
        );
      }

      this.#assertUsableForMutation();

      const targetGoal = this.#getGoalById(expectedGoalId);
      if (!targetGoal) {
        throw new RuntimeError(
          'GOAL_NOT_FOUND',
          `Goal "${expectedGoalId}" was not found on session "${this.#sessionId}".`
        );
      }
      if (targetGoal.status !== 'active') {
        throw new RuntimeError(
          'GOAL_INVALID_TRANSITION',
          `Cannot run internal continuation for goal "${expectedGoalId}" in status "${targetGoal.status}".`
        );
      }
      if (targetGoal.revision !== expectedGoalRevision) {
        throw new RuntimeError(
          'GOAL_CONFLICT',
          `Goal "${expectedGoalId}" revision conflict: expected ${expectedGoalRevision}, current is ${targetGoal.revision}.`
        );
      }

      return this.#acceptContinuationDelivery(
        { goalId: expectedGoalId, revision: expectedGoalRevision },
        {
          ...(options.deliveryId !== undefined ? { deliveryId: options.deliveryId } : {}),
          ...(options.runId !== undefined ? { runId: options.runId } : {}),
          ...(options.busyPolicy !== undefined ? { busyPolicy: options.busyPolicy } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
          ...(options.transientContext !== undefined
            ? { transientContext: options.transientContext }
            : {}),
        }
      ).result;
    } catch (error) {
      return Promise.reject(error);
    }
  }

  matchesContinuationTarget(target: ContinuationGoalTarget): boolean {
    const latest = this.#getActiveGoal();
    return (
      latest !== undefined &&
      latest.status === 'active' &&
      latest.goalId === target.goalId &&
      latest.revision === target.revision
    );
  }

  isGoalToolValidForRun(toolName: string, runId: string): boolean {
    if (!this.#goalTools.has(toolName)) {
      return true;
    }
    const state = this.#getLifecycleState();
    if (state.phase !== 'running' && state.phase !== 'aborting') {
      return false;
    }
    const { active } = state;
    if (
      active.kind !== 'prompt' ||
      active.runId !== runId ||
      !active.goalBound ||
      active.boundGoal === undefined ||
      active.goalInvalidated
    ) {
      return false;
    }
    const latest = this.#getActiveGoal();
    return (
      latest !== undefined &&
      latest.status === 'active' &&
      latest.goalId === active.boundGoal.goalId &&
      latest.revision === active.boundGoal.revision
    );
  }

  requestExternalWait(request: RuntimeRunWaitRequest): RuntimeRunWaitResult {
    const state = this.#getLifecycleState();
    if (
      state.phase !== 'running' ||
      state.active.kind !== 'prompt' ||
      state.active.executionStage !== 'in_host'
    ) {
      return { accepted: false, reason: 'not_in_host_run' };
    }
    if (
      typeof request.reason !== 'string' ||
      request.reason.includes('\0') ||
      request.reason.trim().length === 0
    ) {
      return { accepted: false, reason: 'invalid_reason' };
    }
    const trimmedReason = request.reason.trim();
    if (!isValidGoalDeclarationFinalText(trimmedReason)) {
      return { accepted: false, reason: 'invalid_reason' };
    }
    const scrubbedReason = scrubSecretsFromText(
      trimmedReason,
      buildCombinedSecretValues(this.#hostOptions)
    ).trim();
    if (!isValidGoalDeclarationFinalText(scrubbedReason)) {
      return { accepted: false, reason: 'invalid_reason' };
    }
    const active = state.active;
    if (request.singlePerRun !== false && active.externalWaitRequested === true) {
      return { accepted: false, reason: 'already_waiting_in_run' };
    }
    active.externalWaitRequested = true;
    active.externalWaitReason = scrubbedReason;
    active.externalWaitToolCallId = request.toolCallId;
    active.goalTracker?.recordExternalWait({
      toolCallId: request.toolCallId,
      reason: scrubbedReason,
    });
    if (request.singlePerRun !== false) {
      for (const declTool of this.#enabledDeclarationTools) {
        active.hostInstance.setToolVisibility(declTool, false);
      }
    }
    return { accepted: true };
  }

  recordBuiltInDeclaration(record: BuiltInGoalDeclarationRecord): boolean {
    const state = this.#getLifecycleState();
    if (state.phase !== 'running') {
      return false;
    }
    const { active } = state;
    if (
      active.kind !== 'prompt' ||
      active.executionStage !== 'in_host' ||
      !active.goalBound ||
      active.boundGoal === undefined ||
      active.goalInvalidated ||
      active.goalTracker === undefined
    ) {
      return false;
    }
    if (!this.isGoalToolValidForRun(record.toolName, active.runId)) {
      return false;
    }
    return active.goalTracker.recordBuiltInExecution(record);
  }

  onGoalCommitted(latestActiveGoal: SessionGoal | undefined): void {
    if (this.#noProgressChain) {
      const chainMatches =
        latestActiveGoal !== undefined &&
        latestActiveGoal.status === 'active' &&
        latestActiveGoal.goalId === this.#noProgressChain.goalId &&
        latestActiveGoal.revision === this.#noProgressChain.goalRevision;
      if (!chainMatches) {
        this.#noProgressChain = undefined;
      }
    }

    const pending = this.#pendingAutoContinuation;
    if (pending) {
      const matchesPending =
        latestActiveGoal !== undefined &&
        latestActiveGoal.status === 'active' &&
        latestActiveGoal.goalId === pending.target.goalId &&
        latestActiveGoal.revision === pending.target.revision;
      if (!matchesPending) {
        const latestForPending = latestActiveGoal ?? this.#getGoalById(pending.target.goalId);
        this.cancelPendingAutoContinuation(
          mapGoalMismatchToStopReason(pending.target, latestForPending),
          true
        );
      }
    }

    if (this.#goalTools.size === 0) {
      return;
    }
    const state = this.#getLifecycleState();
    if (state.phase === 'unloading' || state.phase === 'unloaded') {
      return;
    }
    if (
      (state.phase === 'running' || state.phase === 'aborting') &&
      state.active.kind === 'prompt'
    ) {
      const { active } = state;
      if (!active.goalBound) {
        return;
      }
      if (active.boundGoal === undefined || active.goalInvalidated) {
        return;
      }
      const stillValid =
        latestActiveGoal !== undefined &&
        latestActiveGoal.status === 'active' &&
        latestActiveGoal.goalId === active.boundGoal.goalId &&
        latestActiveGoal.revision === active.boundGoal.revision;
      if (!stillValid) {
        active.goalInvalidated = true;
        this.#syncHostGoalToolsVisibility(active.hostInstance, false);
      }
      return;
    }
    this.#syncHostGoalToolsVisibility(
      this.#getCurrentHostSession(),
      latestActiveGoal !== undefined && latestActiveGoal.status === 'active'
    );
  }

  prepareAutoContinuationOnSettled(params: {
    readonly active: ActiveRunHandle;
    readonly result: EngineRunResult;
    readonly goalSettlement: RuntimeGoalSettlement | undefined;
    readonly abortEpochAtStart: number;
  }): PreparedAutoContinuationOutcome | Promise<PreparedAutoContinuationOutcome> | undefined {
    const { active, result, goalSettlement, abortEpochAtStart } = params;
    if (!this.#autoContinuationConfig.enabled) {
      this.#noProgressChain = undefined;
      return undefined;
    }
    const origin: RuntimeRunOrigin =
      active.autoContinuationDepth !== undefined ? 'internal_continuation' : 'user';
    const consecutiveRuns = active.autoContinuationDepth ?? 0;
    const boundTarget = active.boundGoal
      ? { goalId: active.boundGoal.goalId, revision: active.boundGoal.revision }
      : active.continuationTarget;
    const currentActiveGoal = this.#getActiveGoal();
    const latestGoal =
      currentActiveGoal ??
      (boundTarget !== undefined ? this.#getGoalById(boundTarget.goalId) : undefined);

    const chainMatches =
      origin === 'internal_continuation' &&
      boundTarget !== undefined &&
      this.#noProgressChain !== undefined &&
      this.#noProgressChain.goalId === boundTarget.goalId &&
      this.#noProgressChain.goalRevision === boundTarget.revision;

    const noProgressTurn = evaluateNoProgressTurn({
      origin,
      previousConsecutiveNoProgressRuns: chainMatches
        ? (this.#noProgressChain?.consecutiveNoProgressRuns ?? 0)
        : 0,
      previousComparableReplyDigest: chainMatches
        ? this.#noProgressChain?.lastComparableReplyDigest
        : undefined,
      assistantText: result.text,
      toolCalls: result.toolCalls,
    });

    const phase = this.#getLifecycleState().phase;
    const sessionStatus = this.#getSessionStatus();
    const decision = evaluatePostRunAutoContinuation({
      enabled: this.#autoContinuationConfig.enabled,
      maxConsecutiveRuns: this.#autoContinuationConfig.maxConsecutiveRuns,
      currentConsecutiveRuns: consecutiveRuns,
      runtimeClosed: this.#isRuntimeClosed(),
      sessionUnloaded: phase === 'unloading' || phase === 'unloaded',
      runKind: active.kind,
      executed: hasEnteredHostExecution(active.executionStage),
      outcome: result.outcome,
      settled: result.settled,
      aborted: active.abortController.signal.aborted,
      userAborted: active.userAborted === true || abortEpochAtStart !== this.#getAbortEpoch(),
      toolCallLimitReached: active.toolCallLimitExceeded === true,
      sessionStatus,
      interrupted: sessionStatus === 'interrupted',
      boundGoal: boundTarget,
      latestGoal,
      goalSettlement,
      declarationToolDeniedInRun: isDeclarationToolDeniedInRun(result.toolCalls),
      declarationChannelAvailable: this.#isDeclarationChannelAvailable(latestGoal),
      approvalRejectedInRun: active.approvalRejectedInRun === true,
      externalWaitRequested: active.externalWaitRequested === true,
      userQueueLength: this.#getQueueLength(),
      noProgressReached: noProgressTurn.shouldStopForNoProgress,
    });

    if (decision.shouldContinue) {
      this.#noProgressChain = {
        goalId: decision.target.goalId,
        goalRevision: decision.target.revision,
        consecutiveNoProgressRuns: noProgressTurn.nextConsecutiveNoProgressRuns,
        lastComparableReplyDigest: noProgressTurn.nextComparableReplyDigest,
      };
      return {
        status: {
          origin,
          status: 'scheduled',
          goalId: decision.target.goalId,
          goalRevision: decision.target.revision,
          consecutiveRuns,
          ...(noProgressTurn.shouldInjectCorrectionOnNextRun
            ? { noProgressCorrectionScheduled: true }
            : {}),
        },
        schedule: {
          target: decision.target,
          nextConsecutiveRuns: decision.nextConsecutiveRuns,
          injectNoProgressCorrection: noProgressTurn.shouldInjectCorrectionOnNextRun,
        },
      };
    }

    this.#noProgressChain = undefined;
    if (decision.reason !== 'no_progress' || !boundTarget) {
      return {
        status: {
          origin,
          status: 'stopped',
          reason: decision.reason,
          ...(boundTarget !== undefined
            ? { goalId: boundTarget.goalId, goalRevision: boundTarget.revision }
            : {}),
          consecutiveRuns,
        },
      };
    }

    return (async () => {
      const pauseOutcome = await this.#pauseGoalIfMatch({
        sessionId: this.#sessionId,
        expectedGoalId: boundTarget.goalId,
        expectedRevision: boundTarget.revision,
        canCommit: () =>
          !this.#isRuntimeClosed() &&
          this.#getLifecycleState().phase === 'running' &&
          !active.abortController.signal.aborted &&
          !active.userAborted &&
          abortEpochAtStart === this.#getAbortEpoch() &&
          this.#getQueueLength() === 0,
        isInvalidated: () => active.goalInvalidated === true,
      });

      if (pauseOutcome.status === 'paused') {
        return {
          status: {
            origin,
            status: 'stopped' as const,
            reason: 'no_progress' as const,
            goalId: boundTarget.goalId,
            goalRevision: boundTarget.revision,
            consecutiveRuns,
            goalPaused: true,
          },
        };
      }

      if (pauseOutcome.status === 'write_failed') {
        return {
          status: {
            origin,
            status: 'stopped' as const,
            reason: 'no_progress' as const,
            goalId: boundTarget.goalId,
            goalRevision: boundTarget.revision,
            consecutiveRuns,
            goalPaused: false,
            errorCode: pauseOutcome.errorCode,
          },
        };
      }

      let finalReason: GoalAutoContinuationStopReason = 'no_progress';
      const phaseAfter = this.#getLifecycleState().phase;
      if (this.#isRuntimeClosed()) {
        finalReason = 'runtime_closed';
      } else if (phaseAfter === 'unloading' || phaseAfter === 'unloaded') {
        finalReason = 'session_unloaded';
      } else if (
        active.userAborted === true ||
        active.abortController.signal.aborted ||
        abortEpochAtStart !== this.#getAbortEpoch()
      ) {
        finalReason = 'run_aborted';
      } else if (this.#getQueueLength() > 0) {
        finalReason = 'user_input_pending';
      } else {
        const latestAfterSkip = this.#getActiveGoal() ?? this.#getGoalById(boundTarget.goalId);
        if (
          latestAfterSkip === undefined ||
          latestAfterSkip.goalId !== boundTarget.goalId ||
          latestAfterSkip.revision !== boundTarget.revision ||
          latestAfterSkip.status !== 'active'
        ) {
          finalReason = mapGoalMismatchToStopReason(boundTarget, latestAfterSkip);
        }
      }

      return {
        status: {
          origin,
          status: 'stopped' as const,
          reason: finalReason,
          goalId: boundTarget.goalId,
          goalRevision: boundTarget.revision,
          consecutiveRuns,
          ...(finalReason === 'no_progress' ? { goalPaused: false } : {}),
        },
      };
    })();
  }

  buildStoppedAutoContinuation(
    active: ActiveRunHandle,
    reason: GoalAutoContinuationStopReason
  ): RuntimeRunAutoContinuationStatus | undefined {
    this.#noProgressChain = undefined;
    if (!this.#autoContinuationConfig.enabled) {
      return undefined;
    }
    const origin: RuntimeRunOrigin =
      active.autoContinuationDepth !== undefined ? 'internal_continuation' : 'user';
    const consecutiveRuns = active.autoContinuationDepth ?? 0;
    const boundTarget = active.boundGoal
      ? { goalId: active.boundGoal.goalId, revision: active.boundGoal.revision }
      : active.continuationTarget;
    return {
      origin,
      status: 'stopped',
      reason,
      ...(boundTarget !== undefined
        ? { goalId: boundTarget.goalId, goalRevision: boundTarget.revision }
        : {}),
      consecutiveRuns,
    };
  }

  buildPreHostStoppedAutoContinuation(
    active: ActiveRunHandle,
    cancelReason: QueueCancellationReason | 'pre_exec_write_failed'
  ): RuntimeRunAutoContinuationStatus | undefined {
    this.#noProgressChain = undefined;
    if (!this.#autoContinuationConfig.enabled) {
      return undefined;
    }
    const origin: RuntimeRunOrigin =
      active.autoContinuationDepth !== undefined ? 'internal_continuation' : 'user';
    const consecutiveRuns =
      active.autoContinuationDepth !== undefined
        ? Math.max(0, active.autoContinuationDepth - 1)
        : 0;
    const boundTarget = active.continuationTarget;
    const currentActiveGoal = this.#getActiveGoal();
    const latestGoal =
      currentActiveGoal ??
      (boundTarget !== undefined ? this.#getGoalById(boundTarget.goalId) : undefined);
    let stopReason = mapCancellationReasonToStopReason(cancelReason, boundTarget, latestGoal);
    if (
      cancelReason === 'goal_stale' &&
      boundTarget !== undefined &&
      latestGoal !== undefined &&
      latestGoal.status === 'active' &&
      latestGoal.goalId === boundTarget.goalId &&
      latestGoal.revision === boundTarget.revision &&
      !this.#isDeclarationChannelAvailable(latestGoal)
    ) {
      stopReason = 'declaration_channel_unavailable';
    }
    return {
      origin,
      status: 'stopped',
      reason: stopReason,
      ...(boundTarget !== undefined
        ? { goalId: boundTarget.goalId, goalRevision: boundTarget.revision }
        : {}),
      consecutiveRuns,
    };
  }

  onPreHostCancelledStoppedAutoContinuation(
    active: ActiveRunHandle,
    cancelReason: QueueCancellationReason | 'pre_exec_write_failed'
  ): void {
    this.#noProgressChain = undefined;
    if (
      !this.#autoContinuationConfig.enabled ||
      active.autoContinuationDepth === undefined ||
      this.#isEventsClosed() ||
      this.#isRuntimeClosed()
    ) {
      return;
    }
    const phaseNow = this.#getLifecycleState().phase;
    if (phaseNow === 'unloading' || phaseNow === 'unloaded') {
      return;
    }
    const boundTarget = active.continuationTarget;
    const currentActiveGoal = this.#getActiveGoal();
    const latestGoal =
      currentActiveGoal ??
      (boundTarget !== undefined ? this.#getGoalById(boundTarget.goalId) : undefined);
    let stopReason = mapCancellationReasonToStopReason(cancelReason, boundTarget, latestGoal);
    if (
      cancelReason === 'goal_stale' &&
      boundTarget !== undefined &&
      latestGoal !== undefined &&
      latestGoal.status === 'active' &&
      latestGoal.goalId === boundTarget.goalId &&
      latestGoal.revision === boundTarget.revision &&
      !this.#isDeclarationChannelAvailable(latestGoal)
    ) {
      stopReason = 'declaration_channel_unavailable';
    }
    this.#emit(
      buildGoalAutoContinuationStoppedPayload({
        projectId: this.#projectId,
        sessionId: this.#sessionId,
        reason: stopReason,
        ...(boundTarget !== undefined
          ? { goalId: boundTarget.goalId, goalRevision: boundTarget.revision }
          : {}),
        consecutiveRuns: Math.max(0, active.autoContinuationDepth - 1),
      })
    );
  }

  buildHungUnloadAutoContinuation(
    active: ActiveRunHandle,
    fromRuntimeClose: boolean
  ): RuntimeRunAutoContinuationStatus | undefined {
    if (!this.#autoContinuationConfig.enabled || active.kind !== 'prompt') {
      return undefined;
    }
    return {
      origin: (active.autoContinuationDepth !== undefined
        ? 'internal_continuation'
        : 'user') as RuntimeRunOrigin,
      status: 'stopped' as const,
      reason: (fromRuntimeClose
        ? 'runtime_closed'
        : 'session_unloaded') as GoalAutoContinuationStopReason,
      ...(active.boundGoal !== undefined
        ? {
            goalId: active.boundGoal.goalId,
            goalRevision: active.boundGoal.revision,
          }
        : active.continuationTarget !== undefined
          ? {
              goalId: active.continuationTarget.goalId,
              goalRevision: active.continuationTarget.revision,
            }
          : {}),
      consecutiveRuns: active.autoContinuationDepth ?? 0,
    };
  }
}
