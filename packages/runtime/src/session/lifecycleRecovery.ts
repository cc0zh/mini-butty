import { existsSync } from 'node:fs';
import {
  type EngineSessionPersistenceConfig,
  type ExecutionHostSession,
  type HostDisposeResult,
  type PersistedTurnBaseline,
  readPersistedBranchBaseline,
  resolveInterruptedTranscript,
} from '@mini-butty/engine';
import { requireDeliveryId } from '../delivery.js';
import { RuntimeError } from '../errors.js';
import type { RuntimeEventPayload } from '../events.js';
import {
  type ActiveRunHandle,
  createDeferredSignal,
  extractActiveRunInfo,
  hasEnteredHostExecution,
  type ResolvingHandle,
  type SessionLifecycleState,
} from '../lifecycle.js';
import {
  buildIdleSessionRecord,
  buildInterruptedSessionRecord,
  buildInterruptionInfo,
  type LiveSessionSummaryOverlay,
  mapEnginePersistenceError,
  refreshInterruptionFromTranscript,
  toSessionSummary,
} from '../reconcile.js';
import {
  isPlainObject,
  resolveAndVerifySessionPaths,
  type SerializedIndexStore,
  toRelativeDataPath,
  validateIdentifier,
} from '../storage.js';
import type { RecordTraceOutcome } from '../trace.js';
import type {
  GoalAutoContinuationStopReason,
  InterruptionReason,
  PersistedInterruptionInfo,
  PersistedSessionRecord,
  PersistedSessionStatus,
  PersistedSessionSummary,
  QueueCancellationReason,
  ResolveInterruptionOptions,
  RuntimeAbortResult,
  RuntimeActiveRunSnapshot,
  RuntimeExecutionTrace,
  RuntimeRunAutoContinuationStatus,
  RuntimeStopExecutionAndWithdrawOptions,
  RuntimeStopExecutionAndWithdrawResult,
  RuntimeStopExecutionResult,
  RuntimeWithdrawResult,
} from '../types.js';
import type { RunSettledEmissionFields } from './executionRunner.js';

export interface SessionLifecycleRecoveryControllerParams {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly dataDir: string;
  readonly indexStore: SerializedIndexStore;
  readonly initialRecord: PersistedSessionRecord;
  readonly recordTrace?: (trace: RuntimeExecutionTrace) => Promise<RecordTraceOutcome>;
  readonly isRuntimeClosed: () => boolean;
  readonly emitEvent: (payload: RuntimeEventPayload) => void;
  readonly onUnloading: (promise: Promise<HostDisposeResult>) => void;
  readonly onUnloaded: () => void;
  readonly getQueueLength: () => number;
  readonly cancelQueuedItems: (reason: QueueCancellationReason) => number;
  readonly withdrawQueuedOrLedger: (normalizedId: string) => RuntimeWithdrawResult;
  readonly clearDeliveryLedger: () => void;
  readonly scheduleNext: () => void;
  readonly getCurrentHostSession: () => ExecutionHostSession;
  readonly createReplacementHost: (
    persistence: EngineSessionPersistenceConfig
  ) => Promise<ExecutionHostSession>;
  readonly syncHostPermanentRevocations: (host: ExecutionHostSession) => void;
  readonly replaceHostSession: (nextHost: ExecutionHostSession) => void;
  readonly syncIdleGoalToolVisibility: () => void;
  readonly clearGrantedToolsForUnload: () => void;
  readonly clearNoProgressChain: () => void;
  readonly cancelPendingAutoContinuation: (
    reason: GoalAutoContinuationStopReason,
    emitStopEvent: boolean
  ) => void;
  readonly cancelPendingAutoContinuationForStop: () => boolean;
  readonly buildHungUnloadAutoContinuation: (
    active: ActiveRunHandle,
    fromRuntimeClose: boolean
  ) => RuntimeRunAutoContinuationStatus | undefined;
  readonly cancelAllPendingApprovals: (
    reason: 'session_aborted' | 'execution_stopped' | 'session_unloaded' | 'runtime_closed'
  ) => void;
  readonly emitRunSettled: (active: ActiveRunHandle, fields: RunSettledEmissionFields) => void;
  readonly emitSessionInterrupted: (
    reason: InterruptionReason,
    executionId?: string,
    runId?: string,
    deliveryId?: string
  ) => void;
}

export class SessionLifecycleRecoveryController {
  readonly #sessionId: string;
  readonly #projectId: string;
  readonly #workspace: string;
  readonly #dataDir: string;
  readonly #indexStore: SerializedIndexStore;
  readonly #recordTrace:
    | ((trace: RuntimeExecutionTrace) => Promise<RecordTraceOutcome>)
    | undefined;
  readonly #isRuntimeClosed: () => boolean;
  readonly #emitEvent: (payload: RuntimeEventPayload) => void;
  readonly #onUnloading: (promise: Promise<HostDisposeResult>) => void;
  readonly #onUnloaded: () => void;
  readonly #getQueueLength: () => number;
  readonly #cancelQueuedItems: (reason: QueueCancellationReason) => number;
  readonly #withdrawQueuedOrLedger: (normalizedId: string) => RuntimeWithdrawResult;
  readonly #clearDeliveryLedger: () => void;
  readonly #scheduleNext: () => void;
  readonly #getCurrentHostSession: () => ExecutionHostSession;
  readonly #createReplacementHost: (
    persistence: EngineSessionPersistenceConfig
  ) => Promise<ExecutionHostSession>;
  readonly #syncHostPermanentRevocations: (host: ExecutionHostSession) => void;
  readonly #replaceHostSession: (nextHost: ExecutionHostSession) => void;
  readonly #syncIdleGoalToolVisibility: () => void;
  readonly #clearGrantedToolsForUnload: () => void;
  readonly #clearNoProgressChain: () => void;
  readonly #cancelPendingAutoContinuation: (
    reason: GoalAutoContinuationStopReason,
    emitStopEvent: boolean
  ) => void;
  readonly #cancelPendingAutoContinuationForStop: () => boolean;
  readonly #buildHungUnloadAutoContinuation: (
    active: ActiveRunHandle,
    fromRuntimeClose: boolean
  ) => RuntimeRunAutoContinuationStatus | undefined;
  readonly #cancelAllPendingApprovals: (
    reason: 'session_aborted' | 'execution_stopped' | 'session_unloaded' | 'runtime_closed'
  ) => void;
  readonly #emitRunSettled: (active: ActiveRunHandle, fields: RunSettledEmissionFields) => void;
  readonly #emitSessionInterrupted: (
    reason: InterruptionReason,
    executionId?: string,
    runId?: string,
    deliveryId?: string
  ) => void;

  #record: PersistedSessionRecord;
  #state: SessionLifecycleState;
  #eventsClosed = false;
  #abortEpoch = 0;

  constructor(params: SessionLifecycleRecoveryControllerParams) {
    this.#sessionId = params.sessionId;
    this.#projectId = params.projectId;
    this.#workspace = params.workspace;
    this.#dataDir = params.dataDir;
    this.#indexStore = params.indexStore;
    this.#record = params.initialRecord;
    this.#recordTrace = params.recordTrace;
    this.#isRuntimeClosed = params.isRuntimeClosed;
    this.#emitEvent = params.emitEvent;
    this.#onUnloading = params.onUnloading;
    this.#onUnloaded = params.onUnloaded;
    this.#getQueueLength = params.getQueueLength;
    this.#cancelQueuedItems = params.cancelQueuedItems;
    this.#withdrawQueuedOrLedger = params.withdrawQueuedOrLedger;
    this.#clearDeliveryLedger = params.clearDeliveryLedger;
    this.#scheduleNext = params.scheduleNext;
    this.#getCurrentHostSession = params.getCurrentHostSession;
    this.#createReplacementHost = params.createReplacementHost;
    this.#syncHostPermanentRevocations = params.syncHostPermanentRevocations;
    this.#replaceHostSession = params.replaceHostSession;
    this.#syncIdleGoalToolVisibility = params.syncIdleGoalToolVisibility;
    this.#clearGrantedToolsForUnload = params.clearGrantedToolsForUnload;
    this.#clearNoProgressChain = params.clearNoProgressChain;
    this.#cancelPendingAutoContinuation = params.cancelPendingAutoContinuation;
    this.#cancelPendingAutoContinuationForStop = params.cancelPendingAutoContinuationForStop;
    this.#buildHungUnloadAutoContinuation = params.buildHungUnloadAutoContinuation;
    this.#cancelAllPendingApprovals = params.cancelAllPendingApprovals;
    this.#emitRunSettled = params.emitRunSettled;
    this.#emitSessionInterrupted = params.emitSessionInterrupted;

    this.#state =
      params.initialRecord.status === 'interrupted'
        ? {
            phase: 'interrupted',
            info:
              params.initialRecord.interruption ??
              buildInterruptionInfo({ reason: 'unknown_state', unpairedToolCalls: [] }),
          }
        : { phase: 'idle' };
  }

  get state(): SessionLifecycleState {
    return this.#state;
  }

  get phase(): SessionLifecycleState['phase'] {
    return this.#state.phase;
  }

  get abortEpoch(): number {
    return this.#abortEpoch;
  }

  get eventsClosed(): boolean {
    return this.#eventsClosed;
  }

  get record(): PersistedSessionRecord {
    return this.#record;
  }

  get status(): PersistedSessionStatus {
    const phase = this.#state.phase;
    return phase === 'interrupted' || phase === 'resolving' ? 'interrupted' : this.#record.status;
  }

  get isBusy(): boolean {
    const phase = this.#state.phase;
    return (
      phase === 'running' ||
      phase === 'aborting' ||
      phase === 'resolving' ||
      this.#getQueueLength() > 0
    );
  }

  get isUnloaded(): boolean {
    return this.#state.phase === 'unloaded';
  }

  getInterruption(): PersistedInterruptionInfo | undefined {
    if (this.#state.phase === 'interrupted') {
      return this.#state.info;
    }
    if (this.#state.phase === 'resolving') {
      return this.#state.resolving.previousInfo;
    }
    return this.#record.interruption;
  }

  getLiveSnapshot(): {
    readonly record: PersistedSessionRecord;
    readonly overlay: LiveSessionSummaryOverlay;
  } {
    const phase = this.#state.phase;
    const activeRun = extractActiveRunInfo(this.#state);
    const interruption = this.getInterruption();
    return {
      record: this.#record,
      overlay: {
        status: this.status,
        phase,
        isLoaded: phase !== 'unloading' && phase !== 'unloaded',
        isBusy: this.isBusy,
        queueLength: this.#getQueueLength(),
        ...(activeRun !== undefined ? { activeRun } : {}),
        ...(interruption !== undefined ? { interruption } : {}),
      },
    };
  }

  getActiveRunSnapshot(): RuntimeActiveRunSnapshot | undefined {
    if (this.#state.phase !== 'running' || this.#state.active.kind !== 'prompt') {
      return undefined;
    }
    const active = this.#state.active;
    return {
      ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
      runId: active.runId,
      ...(active.deliveryId !== undefined ? { deliveryId: active.deliveryId } : {}),
      ...(active.origin !== undefined ? { origin: active.origin } : {}),
    };
  }

  getResolvingCandidateHost(): ExecutionHostSession | undefined {
    return this.#state.phase === 'resolving' ? this.#state.resolving.candidateHost : undefined;
  }

  getExecutionIdForRun(runId: string): string | undefined {
    if (
      (this.#state.phase === 'running' || this.#state.phase === 'aborting') &&
      this.#state.active.runId === runId
    ) {
      return this.#state.active.executionId;
    }
    return undefined;
  }

  getDeliveryIdForRun(runId: string): string | undefined {
    if (
      (this.#state.phase === 'running' || this.#state.phase === 'aborting') &&
      this.#state.active.kind === 'prompt' &&
      this.#state.active.runId === runId
    ) {
      return this.#state.active.deliveryId;
    }
    return undefined;
  }

  markApprovalRejectedInRun(runId: string): void {
    if (
      (this.#state.phase === 'running' || this.#state.phase === 'aborting') &&
      this.#state.active.runId === runId
    ) {
      this.#state.active.approvalRejectedInRun = true;
    }
  }

  markActivePreemptedByUser(): void {
    if (
      this.#state.phase === 'running' &&
      (this.#state.active.continuationTarget !== undefined ||
        this.#state.active.origin === 'host_background') &&
      !hasEnteredHostExecution(this.#state.active.executionStage)
    ) {
      this.#state.active.preemptedByUser = true;
    }
  }

  assertUsableForMutation(): void {
    if (this.#isRuntimeClosed()) {
      throw new RuntimeError('RUNTIME_CLOSED', 'SessionRuntime has been closed.');
    }
    const phase = this.#state.phase;
    if (phase === 'unloading' || phase === 'unloaded') {
      throw new RuntimeError(
        'SESSION_UNLOADED',
        `RuntimeSession "${this.#sessionId}" has already been unloaded.`
      );
    }
  }

  emit(payload: RuntimeEventPayload): void {
    if (this.#eventsClosed) {
      return;
    }
    this.#emitEvent(payload);
  }

  setRecord(record: PersistedSessionRecord): void {
    this.#record = record;
  }

  async mutateRecord(
    updater: (current: PersistedSessionRecord) => PersistedSessionRecord
  ): Promise<PersistedSessionRecord> {
    const { result } = await this.#indexStore.mutate((draft) => {
      const existing = draft.sessions[this.#sessionId];
      if (!existing) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${this.#sessionId}" not found.`);
      }
      const updated = updater(existing);
      draft.sessions[this.#sessionId] = updated;
      return updated;
    });
    this.#record = result;
    return result;
  }

  transitionToRunning(active: ActiveRunHandle): void {
    this.#state = { phase: 'running', active };
  }

  transitionToIdleIfRunningOrAborting(): boolean {
    const phase = this.#state.phase;
    if (phase === 'running' || phase === 'aborting') {
      this.#state = { phase: 'idle' };
      return true;
    }
    return false;
  }

  enterInterruptedInMemory(
    executionId: string | undefined,
    runId: string,
    reason: InterruptionReason,
    baseline?: PersistedTurnBaseline
  ): PersistedInterruptionInfo {
    const info = buildInterruptionInfo({
      reason,
      ...(executionId !== undefined ? { executionId } : {}),
      runId,
      ...(baseline !== undefined ? { baseline } : {}),
      unpairedToolCalls: [],
    });
    const phase = this.#state.phase;
    if (phase !== 'unloading' && phase !== 'unloaded') {
      this.#state = { phase: 'interrupted', info };
    }
    this.#cancelQueuedItems('session_interrupted');
    return info;
  }

  async abort(): Promise<RuntimeAbortResult> {
    const state = this.#state;
    if (state.phase === 'unloading' || state.phase === 'unloaded') {
      return { clearedQueueCount: 0, abortedActiveRun: false };
    }

    this.#abortEpoch += 1;
    this.#clearNoProgressChain();
    this.#cancelPendingAutoContinuation('run_aborted', true);

    const clearedQueueCount = this.#cancelQueuedItems('session_aborted');

    if (state.phase === 'idle' || state.phase === 'interrupted' || state.phase === 'resolving') {
      return { clearedQueueCount, abortedActiveRun: false };
    }

    const active = state.active;
    active.userAborted = true;
    active.sessionAborted = true;
    if (state.phase === 'running') {
      this.#state = { phase: 'aborting', active };
    }
    active.abortController.abort();
    this.#cancelAllPendingApprovals('session_aborted');

    await this.#getCurrentHostSession().abort();
    await active.done.promise.catch(() => undefined);

    if (this.#state.phase === 'idle' && this.#getQueueLength() > 0) {
      this.#scheduleNext();
    }

    return { clearedQueueCount, abortedActiveRun: true };
  }

  #applyTargetedStopOnActive(
    phase: 'running' | 'aborting',
    active: ActiveRunHandle,
    executionId: string
  ): RuntimeStopExecutionResult {
    const stage = active.executionStage;
    if (
      stage === 'host_finished' &&
      phase === 'running' &&
      !active.abortController.signal.aborted
    ) {
      return Object.freeze({
        executionId,
        stopRequested: false,
        alreadyStopping: false,
        reason: 'already_finished',
        kind: active.kind,
        stage,
      });
    }

    if (phase === 'aborting' || active.abortController.signal.aborted) {
      return Object.freeze({
        executionId,
        stopRequested: false,
        alreadyStopping: true,
        reason: 'already_stopping',
        kind: active.kind,
        stage,
      });
    }

    // Atomic identity match + transition + cancel dispatch before any await:
    // preserves queued FIFO deliveries, DeliveryLedger, #abortEpoch, #pendingAutoContinuation, and Goal state.
    this.#state = { phase: 'aborting', active };
    active.executionStopped = true;
    this.#cancelAllPendingApprovals('execution_stopped');
    active.abortController.abort();
    if (
      active.executionStage === 'in_host' &&
      !active.hostInstance.isDisposed &&
      this.#state.phase === 'aborting'
    ) {
      void this.#getCurrentHostSession()
        .abort()
        .catch(() => undefined);
    }

    return Object.freeze({
      executionId,
      stopRequested: true,
      alreadyStopping: false,
      reason: 'stop_requested',
      kind: active.kind,
      stage,
    });
  }

  async stopExecution(expectedExecutionId: string): Promise<RuntimeStopExecutionResult> {
    if (
      typeof expectedExecutionId !== 'string' ||
      expectedExecutionId.includes('\0') ||
      expectedExecutionId.trim().length === 0
    ) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        'expectedExecutionId must be a non-empty string without NUL bytes.'
      );
    }
    const executionId = expectedExecutionId.trim();

    const state = this.#state;
    if (this.#isRuntimeClosed() || state.phase === 'unloading' || state.phase === 'unloaded') {
      return Object.freeze({
        executionId,
        stopRequested: false,
        alreadyStopping: false,
        reason: 'session_unloaded',
      });
    }

    if (state.phase !== 'running' && state.phase !== 'aborting') {
      return Object.freeze({
        executionId,
        stopRequested: false,
        alreadyStopping: false,
        reason: 'not_active',
      });
    }

    const active = state.active;
    if (active.executionId !== executionId) {
      return Object.freeze({
        executionId,
        stopRequested: false,
        alreadyStopping: false,
        reason: 'execution_mismatch',
      });
    }

    return this.#applyTargetedStopOnActive(state.phase, active, executionId);
  }

  async stopExecutionAndWithdraw(
    options: RuntimeStopExecutionAndWithdrawOptions
  ): Promise<RuntimeStopExecutionAndWithdrawResult> {
    if (!isPlainObject(options)) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        'stopExecutionAndWithdraw options object is required.'
      );
    }

    let expectedExecutionId: string | undefined;
    if (options.expectedExecutionId !== undefined) {
      if (
        typeof options.expectedExecutionId !== 'string' ||
        options.expectedExecutionId.includes('\0') ||
        options.expectedExecutionId.trim().length === 0
      ) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          'expectedExecutionId must be a non-empty string without NUL bytes.'
        );
      }
      expectedExecutionId = options.expectedExecutionId.trim();
    }

    const withdrawIds: string[] = [];
    if (options.withdrawDeliveryIds !== undefined) {
      if (!Array.isArray(options.withdrawDeliveryIds)) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          'withdrawDeliveryIds must be an array of valid deliveryId strings.'
        );
      }
      const seen = new Set<string>();
      const rawList: readonly unknown[] = options.withdrawDeliveryIds;
      for (const rawId of rawList) {
        const normalized = requireDeliveryId(rawId as string);
        if (!seen.has(normalized)) {
          seen.add(normalized);
          withdrawIds.push(normalized);
        }
      }
    }

    if (
      options.stopMatchingActiveDeliveries !== undefined &&
      typeof options.stopMatchingActiveDeliveries !== 'boolean'
    ) {
      throw new RuntimeError('INVALID_CONFIG', 'stopMatchingActiveDeliveries must be a boolean.');
    }
    if (
      options.cancelPendingAutoContinuation !== undefined &&
      typeof options.cancelPendingAutoContinuation !== 'boolean'
    ) {
      throw new RuntimeError('INVALID_CONFIG', 'cancelPendingAutoContinuation must be a boolean.');
    }

    const stopGoalId =
      options.stopActiveInternalContinuationForGoalId !== undefined
        ? validateIdentifier('goalId', options.stopActiveInternalContinuationForGoalId as string)
        : undefined;

    const state = this.#state;
    if (this.#isRuntimeClosed() || state.phase === 'unloading' || state.phase === 'unloaded') {
      return Object.freeze({
        withdrawnResults: Object.freeze(
          withdrawIds.map((deliveryId) =>
            Object.freeze({
              deliveryId,
              withdrawn: false,
              status: 'not_found' as const,
              reason: 'session_unloaded' as const,
            })
          )
        ),
        cancelledPendingAutoContinuation: false,
        ...(expectedExecutionId !== undefined
          ? {
              stopResult: Object.freeze({
                executionId: expectedExecutionId,
                stopRequested: false,
                alreadyStopping: false,
                reason: 'session_unloaded' as const,
              }),
            }
          : {}),
      });
    }

    // 1. Synchronously withdraw specified queued deliveries BEFORE stopping active execution
    //    so withdrawn deliveries can never dequeue (no race), preserving unrelated deliveries.
    const withdrawnResults = Object.freeze(
      withdrawIds.map((deliveryId) => this.#withdrawQueuedOrLedger(deliveryId))
    );

    // 2. Synchronously cancel pending Goal auto-continuation timer if requested.
    const cancelledPendingAutoContinuation =
      options.cancelPendingAutoContinuation === true
        ? this.#cancelPendingAutoContinuationForStop()
        : false;

    // 3. Synchronously stop matching active execution in the same turn.
    let stopResult: RuntimeStopExecutionResult | undefined;
    const withdrawSet = new Set(withdrawIds);
    const active =
      state.phase === 'running' || state.phase === 'aborting' ? state.active : undefined;

    const matchesExpectedExec =
      expectedExecutionId !== undefined && active?.executionId === expectedExecutionId;
    const matchesActiveDelivery =
      options.stopMatchingActiveDeliveries === true &&
      active?.kind === 'prompt' &&
      active.deliveryId !== undefined &&
      withdrawSet.has(active.deliveryId);
    const matchesActiveContinuation =
      stopGoalId !== undefined &&
      active?.kind === 'prompt' &&
      active.origin === 'internal_continuation' &&
      active.continuationTarget?.goalId === stopGoalId;

    if (
      active &&
      (state.phase === 'running' || state.phase === 'aborting') &&
      (matchesExpectedExec || matchesActiveDelivery || matchesActiveContinuation)
    ) {
      stopResult = this.#applyTargetedStopOnActive(
        state.phase,
        active,
        active.executionId ?? expectedExecutionId ?? ''
      );
    } else if (expectedExecutionId !== undefined) {
      stopResult = Object.freeze({
        executionId: expectedExecutionId,
        stopRequested: false,
        alreadyStopping: false,
        reason: active ? ('execution_mismatch' as const) : ('not_active' as const),
      });
    }

    return Object.freeze({
      withdrawnResults,
      cancelledPendingAutoContinuation,
      ...(stopResult !== undefined ? { stopResult } : {}),
    });
  }

  async resolveInterruption(options: ResolveInterruptionOptions): Promise<PersistedSessionSummary> {
    this.assertUsableForMutation();
    const phase = this.#state.phase;
    if (
      phase === 'running' ||
      phase === 'aborting' ||
      phase === 'resolving' ||
      this.#getQueueLength() > 0
    ) {
      throw new RuntimeError(
        'SESSION_BUSY',
        `Cannot resolve interruption while session "${this.#sessionId}" is busy.`
      );
    }
    if (this.#state.phase !== 'interrupted') {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `RuntimeSession "${this.#sessionId}" is not in interrupted state (current status: "${this.status}").`
      );
    }

    const strategy = options.strategy;
    if (
      strategy !== 'acknowledge' &&
      strategy !== 'close-unpaired-tool-calls' &&
      strategy !== 'discard-unsettled-turn'
    ) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Invalid interruption resolution strategy "${String(strategy)}".`
      );
    }

    const previousInfo = this.#state.info;
    if (strategy === 'acknowledge' && previousInfo.unpairedToolCalls.length > 0) {
      throw new RuntimeError(
        'SESSION_INTERRUPTED',
        `Session "${this.#sessionId}" has ${previousInfo.unpairedToolCalls.length} unpaired tool call(s); explicitly choose "close-unpaired-tool-calls" or "discard-unsettled-turn".`
      );
    }

    // Claim exclusive resolution ownership synchronously BEFORE any await or JSONL edit.
    const resolving: ResolvingHandle = {
      strategy,
      previousInfo,
      abortController: new AbortController(),
      done: createDeferredSignal<void>(),
    };
    this.#state = { phase: 'resolving', resolving };

    const isOwned = (): boolean =>
      !this.#isRuntimeClosed() &&
      !resolving.abortController.signal.aborted &&
      this.#state.phase === 'resolving' &&
      this.#state.resolving === resolving;

    const assertOwned = (): void => {
      this.assertUsableForMutation();
      if (!isOwned()) {
        throw new RuntimeError(
          'SESSION_UNLOADED',
          `RuntimeSession "${this.#sessionId}" lost interruption resolution ownership.`
        );
      }
    };

    let candidateHost: ExecutionHostSession | undefined;
    let committed = false;

    try {
      const { resolvedDir, resolvedFile } = resolveAndVerifySessionPaths(
        this.#dataDir,
        this.#record
      );

      await this.#getCurrentHostSession().dispose();
      assertOwned();

      const fileExists = existsSync(resolvedFile);
      if (strategy !== 'acknowledge' && fileExists) {
        try {
          resolveInterruptedTranscript({
            sessionDir: resolvedDir,
            sessionFile: resolvedFile,
            expectedSessionId: this.#sessionId,
            expectedCwd: this.#workspace,
            cwd: this.#workspace,
            strategy,
            ...(strategy === 'discard-unsettled-turn' && previousInfo.baseline !== undefined
              ? { turnBaseline: previousInfo.baseline }
              : {}),
          });
        } catch (error) {
          mapEnginePersistenceError(error);
        }
        assertOwned();
      }

      const persistence: EngineSessionPersistenceConfig =
        !this.#record.transcriptCreated && !fileExists
          ? { mode: 'create', sessionDir: resolvedDir }
          : {
              mode: 'open',
              sessionDir: resolvedDir,
              sessionFile: resolvedFile,
              expectedSessionId: this.#sessionId,
            };

      try {
        candidateHost = await this.#createReplacementHost(persistence);
      } catch (error) {
        mapEnginePersistenceError(error);
      }
      resolving.candidateHost = candidateHost;
      this.#syncHostPermanentRevocations(candidateHost);
      assertOwned();

      const nextSessionFile =
        !fileExists && candidateHost.persistenceInfo.sessionFile
          ? toRelativeDataPath(this.#dataDir, candidateHost.persistenceInfo.sessionFile)
          : undefined;
      const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
      let acknowledgedLeafId: string | undefined;
      if (existsSync(resolvedFile)) {
        try {
          const baselineAfterResolve = readPersistedBranchBaseline({
            sessionDir: resolvedDir,
            sessionFile: resolvedFile,
            expectedSessionId: this.#sessionId,
            expectedCwd: this.#workspace,
          });
          if (baselineAfterResolve.kind === 'entry') {
            acknowledgedLeafId = baselineAfterResolve.leafId;
          }
        } catch {
          // Best-effort leaf capture for acknowledged interruption state.
        }
      }

      const { result: updated } = await this.#indexStore.mutate((draft) => {
        assertOwned();
        const existing = draft.sessions[this.#sessionId];
        if (!existing) {
          throw new RuntimeError('SESSION_NOT_FOUND', `Session "${this.#sessionId}" not found.`);
        }
        const nextRecord = buildIdleSessionRecord(
          existing,
          transcriptCreated,
          nextSessionFile,
          acknowledgedLeafId
        );
        draft.sessions[this.#sessionId] = nextRecord;
        return nextRecord;
      });

      assertOwned();
      this.#syncHostPermanentRevocations(candidateHost);
      committed = true;
      this.#record = updated;
      this.#replaceHostSession(candidateHost);
      this.#state = { phase: 'idle' };
      this.#syncIdleGoalToolVisibility();

      this.emit({
        type: 'session_interruption_resolved',
        projectId: this.#projectId,
        sessionId: this.#sessionId,
        strategy,
        previousReason: previousInfo.reason,
        ...(previousInfo.executionId !== undefined
          ? { executionId: previousInfo.executionId }
          : {}),
        ...(previousInfo.runId !== undefined ? { runId: previousInfo.runId } : {}),
      });

      return toSessionSummary(updated, this.getLiveSnapshot().overlay);
    } catch (error) {
      if (isOwned()) {
        const nextInfo = refreshInterruptionFromTranscript({
          dataDir: this.#dataDir,
          record: this.#record,
          fallback: previousInfo,
        });
        if (isOwned()) {
          this.#state = { phase: 'interrupted', info: nextInfo };
        }
      }
      throw error;
    } finally {
      if (!committed && candidateHost) {
        await candidateHost.dispose().catch(() => undefined);
      }
      resolving.done.resolve();
    }
  }

  unload(internalOptions?: { readonly fromRuntimeClose?: boolean }): Promise<HostDisposeResult> {
    if (this.#state.phase === 'unloading') {
      return this.#state.promise;
    }
    if (this.#state.phase === 'unloaded') {
      return Promise.resolve({ cleanupErrors: [] });
    }

    const activeBeforeUnload =
      this.#state.phase === 'running' || this.#state.phase === 'aborting'
        ? this.#state.active
        : undefined;
    const interruptedBeforeUnload =
      this.#state.phase === 'interrupted' ? this.#state.info : undefined;
    const resolvingBeforeUnload =
      this.#state.phase === 'resolving' ? this.#state.resolving : undefined;

    const unloadReason: 'unload' | 'runtime_close' = internalOptions?.fromRuntimeClose
      ? 'runtime_close'
      : 'unload';
    const cancelReason: QueueCancellationReason = internalOptions?.fromRuntimeClose
      ? 'runtime_closed'
      : 'session_unloaded';

    const unloadDeferred = createDeferredSignal<HostDisposeResult>();
    this.#state = { phase: 'unloading', promise: unloadDeferred.promise };
    this.#onUnloading(unloadDeferred.promise);

    this.emit({
      type: 'session_unloading',
      projectId: this.#projectId,
      sessionId: this.#sessionId,
      reason: unloadReason,
    });

    this.#abortEpoch += 1;
    this.#clearNoProgressChain();
    this.#cancelPendingAutoContinuation(
      internalOptions?.fromRuntimeClose ? 'runtime_closed' : 'session_unloaded',
      false
    );
    this.#cancelQueuedItems(cancelReason);
    this.#clearDeliveryLedger();
    this.#clearGrantedToolsForUnload();
    this.#cancelAllPendingApprovals(
      internalOptions?.fromRuntimeClose ? 'runtime_closed' : 'session_unloaded'
    );

    if (activeBeforeUnload) {
      activeBeforeUnload.abortController.abort();
    }
    if (resolvingBeforeUnload) {
      resolvingBeforeUnload.abortController.abort();
    }

    void (async () => {
      let disposeResult: HostDisposeResult = { cleanupErrors: [] };
      try {
        disposeResult = await this.#getCurrentHostSession().dispose();

        if (resolvingBeforeUnload) {
          await resolvingBeforeUnload.done.promise.catch(() => undefined);
        }

        if (activeBeforeUnload) {
          if (activeBeforeUnload.executionStage !== 'in_host') {
            // Never entered Host (awaiting pre-exec index write or cancelled in run_started) or
            // Host already finished within grace period; wait for deterministic settlement.
            await activeBeforeUnload.done.promise.catch(() => undefined);
          } else {
            // Non-cooperative tool hung past disposeGracePeriodMs: transition unloaded first so late
            // wakeups cannot reset disk to idle, then persist interrupted best-effort.
            this.#state = { phase: 'unloaded' };
            const { resolvedFile } = resolveAndVerifySessionPaths(this.#dataDir, this.#record);
            const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
            const info = buildInterruptionInfo({
              reason: 'unsettled_run',
              ...(activeBeforeUnload.executionId !== undefined
                ? { executionId: activeBeforeUnload.executionId }
                : {}),
              runId: activeBeforeUnload.runId,
              ...(activeBeforeUnload.baseline !== undefined
                ? { baseline: activeBeforeUnload.baseline }
                : {}),
              unpairedToolCalls: [],
            });
            await this.mutateRecord((current) =>
              buildInterruptedSessionRecord(current, transcriptCreated, info)
            ).catch(() => undefined);
            this.#record = buildInterruptedSessionRecord(this.#record, transcriptCreated, info);

            const hungGoalSettlement = activeBeforeUnload.goalTracker?.buildNonCommittedSettlement({
              outcome: 'unknown',
              settled: false,
              aborted: true,
            });
            const hungAutoContinuation = this.#buildHungUnloadAutoContinuation(
              activeBeforeUnload,
              internalOptions?.fromRuntimeClose === true
            );
            if (this.#recordTrace && activeBeforeUnload.executionId !== undefined) {
              void this.#recordTrace({
                executionId: activeBeforeUnload.executionId,
                sessionId: this.#sessionId,
                projectId: this.#projectId,
                workspace: this.#workspace,
                kind: activeBeforeUnload.kind,
                ...(activeBeforeUnload.kind === 'prompt' && activeBeforeUnload.origin !== undefined
                  ? { origin: activeBeforeUnload.origin }
                  : {}),
                runId: activeBeforeUnload.runId,
                ...(activeBeforeUnload.kind === 'prompt' &&
                activeBeforeUnload.deliveryId !== undefined
                  ? { deliveryId: activeBeforeUnload.deliveryId }
                  : {}),
                executed: true,
                outcome: 'unknown',
                settled: false,
                interrupted: true,
                stage: 'unload_timeout',
                reasonCode: 'UNLOAD_TIMEOUT',
                startedAt: activeBeforeUnload.startedAt,
                settledAt: new Date().toISOString(),
                assistantEntryIds: Object.freeze([]),
                entryAssociation: 'unknown',
                ...(activeBeforeUnload.boundGoal !== undefined
                  ? {
                      goalId: activeBeforeUnload.boundGoal.goalId,
                      goalRevision: activeBeforeUnload.boundGoal.revision,
                    }
                  : activeBeforeUnload.continuationTarget !== undefined
                    ? {
                        goalId: activeBeforeUnload.continuationTarget.goalId,
                        goalRevision: activeBeforeUnload.continuationTarget.revision,
                      }
                    : {}),
                ...(hungGoalSettlement !== undefined
                  ? { goalSettlement: Object.freeze({ ...hungGoalSettlement }) }
                  : {}),
                ...(hungAutoContinuation !== undefined
                  ? { autoContinuation: Object.freeze({ ...hungAutoContinuation }) }
                  : {}),
              }).catch(() => undefined);
            }
            this.#emitRunSettled(activeBeforeUnload, {
              outcome: 'unknown',
              settled: false,
              sessionStatus: 'interrupted',
              interrupted: true,
              stage: 'unload_timeout',
              reasonCode: 'UNLOAD_TIMEOUT',
              assistantEntryIds: [],
              entryAssociation: 'unknown',
              ...(hungGoalSettlement !== undefined ? { goalSettlement: hungGoalSettlement } : {}),
              ...(hungAutoContinuation !== undefined
                ? { autoContinuation: hungAutoContinuation }
                : {}),
            });
            this.#emitSessionInterrupted(
              'unsettled_run',
              activeBeforeUnload.executionId,
              activeBeforeUnload.runId,
              activeBeforeUnload.kind === 'prompt' ? activeBeforeUnload.deliveryId : undefined
            );
          }
        } else {
          const interruptedToPersist =
            interruptedBeforeUnload ?? resolvingBeforeUnload?.previousInfo;
          if (interruptedToPersist) {
            const { resolvedFile } = resolveAndVerifySessionPaths(this.#dataDir, this.#record);
            const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
            await this.mutateRecord((current) =>
              buildInterruptedSessionRecord(current, transcriptCreated, interruptedToPersist)
            ).catch(() => undefined);
          }
        }
      } finally {
        this.#state = { phase: 'unloaded' };
        this.#eventsClosed = true;
        this.#onUnloaded();
        this.#emitEvent({
          type: 'session_unloaded',
          projectId: this.#projectId,
          sessionId: this.#sessionId,
          reason: unloadReason,
          status: this.#record.status,
        });
        unloadDeferred.resolve(disposeResult);
      }
    })();

    return unloadDeferred.promise;
  }
}
