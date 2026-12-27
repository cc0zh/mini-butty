import type {
  AgentMessage,
  EngineCompactOptions,
  EngineCompactResult,
  EngineContextUsage,
  EngineStartupMetrics,
  ExecutionHostSession,
  HostDisposeResult,
} from '@mini-butty/engine';
import {
  type NormalizedRuntimeApprovalConfig,
  type SerializedApprovalRuleStore,
  SessionApprovalCoordinator,
} from './approvals.js';
import { RuntimeError } from './errors.js';
import type { RuntimeEventPayload } from './events.js';
import type { ResolvedGoalAutoContinuationConfig } from './goalAutoContinuation.js';
import type {
  PauseGoalIfMatchOptions,
  PauseGoalIfMatchResult,
  SettleSessionGoalOptions,
} from './goals.js';
import type { GoalDeclarationSink } from './goalTools.js';
import type { ResolvedQueueConfig } from './lifecycle.js';
import type { LiveSessionSummaryOverlay } from './reconcile.js';
import { SessionDeliveryQueue } from './session/deliveryQueue.js';
import { SessionExecutionRunner } from './session/executionRunner.js';
import {
  GoalContinuationController,
  type InternalContinuationOptions,
} from './session/goalContinuation.js';
import {
  createHostForRuntime,
  type GoalToolAuthorizationGuard,
  normalizeGoalTools,
  type RuntimeApprovalGateSink,
  type RuntimeToolHostSink,
  SessionHostManager,
} from './session/hostManager.js';
import { SessionLifecycleRecoveryController } from './session/lifecycleRecovery.js';
import type { SerializedIndexStore } from './storage.js';
import type { RecordTraceOutcome } from './trace.js';
import type {
  GoalDeclarationToolName,
  PersistedInterruptionInfo,
  PersistedSessionRecord,
  PersistedSessionStatus,
  PersistedSessionSummary,
  ResolveInterruptionOptions,
  ResolveToolApprovalOptions,
  RuntimeAbortResult,
  RuntimeBackgroundTurnOptions,
  RuntimeDeliveryReceipt,
  RuntimeExecutionTrace,
  RuntimeGoalSettlement,
  RuntimeHostSessionOptions,
  RuntimePendingApproval,
  RuntimeQueuedDelivery,
  RuntimeResolveApprovalResult,
  RuntimeSendOptions,
  RuntimeSendResult,
  RuntimeSession,
  RuntimeStopExecutionAndWithdrawOptions,
  RuntimeStopExecutionAndWithdrawResult,
  RuntimeStopExecutionResult,
  RuntimeWithdrawResult,
  SessionGoal,
} from './types.js';

export {
  createHostForRuntime,
  type GoalToolAuthorizationGuard,
  type InternalContinuationOptions,
  normalizeGoalTools,
  type RuntimeApprovalGateSink,
  type RuntimeToolHostSink,
};

const INTERNAL_CONTINUATION_INVOKERS = new WeakMap<
  RuntimeSession,
  (options: InternalContinuationOptions) => Promise<RuntimeSendResult>
>();

/**
 * Package-internal single-shot internal continuation entry for Runtime (not exported from
 * `@mini-butty/runtime`). Reuses the session's existing FIFO queue, delivery ledger, Host
 * guards, per-turn goal snapshot, declaration settlement, and persistence boundaries.
 */
export function runInternalContinuation(
  session: RuntimeSession,
  options: InternalContinuationOptions
): Promise<RuntimeSendResult> {
  const invoke = INTERNAL_CONTINUATION_INVOKERS.get(session);
  if (!invoke) {
    return Promise.reject(
      new RuntimeError(
        'INVALID_CONFIG',
        'runInternalContinuation requires a live RuntimeSession created by SessionRuntime.'
      )
    );
  }
  return invoke(options);
}

export class RuntimeSessionImpl implements RuntimeSession {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;

  readonly #isRuntimeClosed: () => boolean;
  readonly #hostManager: SessionHostManager;
  readonly #deliveryQueue: SessionDeliveryQueue;
  readonly #goalContinuation: GoalContinuationController;
  readonly #executionRunner: SessionExecutionRunner;
  readonly #lifecycle: SessionLifecycleRecoveryController;
  readonly #approvalCoordinator?: SessionApprovalCoordinator;

  constructor(params: {
    readonly dataDir: string;
    readonly indexStore: SerializedIndexStore;
    readonly initialRecord: PersistedSessionRecord;
    readonly hostSession: ExecutionHostSession;
    readonly hostOptions: RuntimeHostSessionOptions;
    readonly queueConfig: ResolvedQueueConfig;
    readonly goalTools: ReadonlySet<string>;
    readonly goalToolGuard: GoalToolAuthorizationGuard;
    readonly enabledDeclarationTools: ReadonlySet<GoalDeclarationToolName>;
    readonly goalDeclarationSink: GoalDeclarationSink;
    readonly toolHostSink?: RuntimeToolHostSink;
    readonly autoContinuationConfig?: ResolvedGoalAutoContinuationConfig;
    readonly approvalConfig?: NormalizedRuntimeApprovalConfig;
    readonly approvalRuleStore?: SerializedApprovalRuleStore;
    readonly approvalGate?: RuntimeApprovalGateSink;
    readonly getActiveGoal: () => SessionGoal | undefined;
    readonly getGoalById: (goalId: string) => SessionGoal | undefined;
    readonly settleGoal: (options: SettleSessionGoalOptions) => Promise<RuntimeGoalSettlement>;
    readonly pauseGoalIfMatch?: (
      options: PauseGoalIfMatchOptions
    ) => Promise<PauseGoalIfMatchResult>;
    readonly recordTrace?: (trace: RuntimeExecutionTrace) => Promise<RecordTraceOutcome>;
    readonly isRuntimeClosed: () => boolean;
    readonly emitEvent: (payload: RuntimeEventPayload) => void;
    readonly hasDetailSubscribers: () => boolean;
    readonly onUnloading: (promise: Promise<HostDisposeResult>) => void;
    readonly onUnloaded: () => void;
  }) {
    this.sessionId = params.initialRecord.sessionId;
    this.projectId = params.initialRecord.projectId;
    this.workspace = params.initialRecord.workspace;
    this.#isRuntimeClosed = params.isRuntimeClosed;

    const autoContinuationConfig: ResolvedGoalAutoContinuationConfig =
      params.autoContinuationConfig ?? {
        enabled: false,
        maxConsecutiveRuns: 25,
        maxToolCallsPerRun: 25,
      };
    const pauseGoalIfMatch: (options: PauseGoalIfMatchOptions) => Promise<PauseGoalIfMatchResult> =
      params.pauseGoalIfMatch ??
      (async () => ({ status: 'skipped', reason: 'goal_not_found' }) as const);

    const approvalCoordinator =
      params.approvalConfig && params.approvalRuleStore && params.approvalGate
        ? new SessionApprovalCoordinator({
            sessionId: this.sessionId,
            projectId: this.projectId,
            workspace: this.workspace,
            config: params.approvalConfig,
            ruleStore: params.approvalRuleStore,
            isSessionRunning: () => lifecycle.phase === 'running',
            isSessionUnloaded: () =>
              lifecycle.phase === 'unloading' || lifecycle.phase === 'unloaded',
            isRuntimeClosed: () => params.isRuntimeClosed(),
            getExecutionIdForRun: (runId) => lifecycle.getExecutionIdForRun(runId),
            getDeliveryIdForRun: (runId) => lifecycle.getDeliveryIdForRun(runId),
            onApprovalRejectedInRun: (runId) => lifecycle.markApprovalRejectedInRun(runId),
            emitEvent: (payload) => lifecycle.emit(payload),
          })
        : undefined;
    if (approvalCoordinator && params.approvalGate) {
      this.#approvalCoordinator = approvalCoordinator;
      params.approvalGate.onRequest = (request) => approvalCoordinator.handleHostApproval(request);
    }

    const lifecycle: SessionLifecycleRecoveryController = new SessionLifecycleRecoveryController({
      sessionId: this.sessionId,
      projectId: this.projectId,
      workspace: this.workspace,
      dataDir: params.dataDir,
      indexStore: params.indexStore,
      initialRecord: params.initialRecord,
      ...(params.recordTrace !== undefined ? { recordTrace: params.recordTrace } : {}),
      isRuntimeClosed: params.isRuntimeClosed,
      emitEvent: params.emitEvent,
      onUnloading: params.onUnloading,
      onUnloaded: params.onUnloaded,
      getQueueLength: () => deliveryQueue.queueLength,
      cancelQueuedItems: (reason) => deliveryQueue.cancelQueuedItems(reason),
      withdrawQueuedOrLedger: (normalizedId) => deliveryQueue.withdrawQueuedOrLedger(normalizedId),
      clearDeliveryLedger: () => deliveryQueue.clearLedger(),
      scheduleNext: () => deliveryQueue.scheduleNext(),
      getCurrentHostSession: () => hostManager.hostSession,
      createReplacementHost: (persistence) => hostManager.createReplacementHost(persistence),
      syncHostPermanentRevocations: (host) => hostManager.syncHostPermanentRevocations(host),
      replaceHostSession: (nextHost) => hostManager.replaceHostSession(nextHost),
      syncIdleGoalToolVisibility: () => hostManager.syncIdleGoalToolVisibility(),
      clearGrantedToolsForUnload: () => hostManager.clearGrantedToolsForUnload(),
      clearNoProgressChain: () => goalContinuation.clearNoProgressChain(),
      cancelPendingAutoContinuation: (reason, emitStopEvent) =>
        goalContinuation.cancelPendingAutoContinuation(reason, emitStopEvent),
      cancelPendingAutoContinuationForStop: () =>
        goalContinuation.cancelPendingAutoContinuationForStop(),
      buildHungUnloadAutoContinuation: (active, fromRuntimeClose) =>
        goalContinuation.buildHungUnloadAutoContinuation(active, fromRuntimeClose),
      cancelAllPendingApprovals: (reason) => approvalCoordinator?.cancelAllPending(reason),
      emitRunSettled: (active, fields) => executionRunner.emitRunSettled(active, fields),
      emitSessionInterrupted: (reason, executionId, runId, deliveryId) =>
        executionRunner.emitSessionInterrupted(reason, executionId, runId, deliveryId),
    });

    const hostManager: SessionHostManager = new SessionHostManager({
      sessionId: this.sessionId,
      hostSession: params.hostSession,
      hostOptions: params.hostOptions,
      goalTools: params.goalTools,
      goalToolGuard: params.goalToolGuard,
      enabledDeclarationTools: params.enabledDeclarationTools,
      goalDeclarationSink: params.goalDeclarationSink,
      ...(params.toolHostSink !== undefined ? { toolHostSink: params.toolHostSink } : {}),
      ...(params.approvalGate !== undefined ? { approvalGate: params.approvalGate } : {}),
      getPhase: () => lifecycle.phase,
      getResolvingCandidateHost: () => lifecycle.getResolvingCandidateHost(),
      getActiveGoal: params.getActiveGoal,
      onDeclarationChannelRevoked: () => {
        goalContinuation.clearNoProgressChain();
        goalContinuation.cancelPendingAutoContinuation('declaration_channel_unavailable', true);
      },
    });

    const goalContinuation: GoalContinuationController = new GoalContinuationController({
      sessionId: this.sessionId,
      projectId: this.projectId,
      hostOptions: params.hostOptions,
      goalTools: params.goalTools,
      enabledDeclarationTools: params.enabledDeclarationTools,
      autoContinuationConfig,
      assertUsableForMutation: () => lifecycle.assertUsableForMutation(),
      getLifecycleState: () => lifecycle.state,
      getSessionStatus: () => lifecycle.status,
      getAbortEpoch: () => lifecycle.abortEpoch,
      isEventsClosed: () => lifecycle.eventsClosed,
      isRuntimeClosed: params.isRuntimeClosed,
      getQueueLength: () => deliveryQueue.queueLength,
      getActiveGoal: params.getActiveGoal,
      getGoalById: params.getGoalById,
      pauseGoalIfMatch,
      isDeclarationChannelAvailable: (latestActiveGoal) =>
        hostManager.isDeclarationChannelAvailableForAutoContinuation(latestActiveGoal),
      syncHostGoalToolsVisibility: (host, visible) =>
        hostManager.syncHostGoalToolsVisibility(host, visible),
      getCurrentHostSession: () => hostManager.hostSession,
      emit: (payload) => lifecycle.emit(payload),
      acceptContinuationDelivery: (targetGoal, options) =>
        deliveryQueue.acceptDeliveryInternal(
          { kind: 'internal_continuation', targetGoal },
          options
        ),
    });

    const executionRunner: SessionExecutionRunner = new SessionExecutionRunner({
      sessionId: this.sessionId,
      projectId: this.projectId,
      workspace: this.workspace,
      dataDir: params.dataDir,
      hostOptions: params.hostOptions,
      goalTools: params.goalTools,
      enabledDeclarationTools: params.enabledDeclarationTools,
      ...(params.recordTrace !== undefined ? { recordTrace: params.recordTrace } : {}),
      assertUsableForMutation: () => lifecycle.assertUsableForMutation(),
      isRuntimeClosed: params.isRuntimeClosed,
      isBusy: () => lifecycle.isBusy,
      getLifecycleState: () => lifecycle.state,
      getAbortEpoch: () => lifecycle.abortEpoch,
      isEventsClosed: () => lifecycle.eventsClosed,
      hasDetailSubscribers: params.hasDetailSubscribers,
      getRecord: () => lifecycle.record,
      setRecord: (record) => lifecycle.setRecord(record),
      mutateRecord: (updater) => lifecycle.mutateRecord(updater),
      transitionToRunning: (active) => lifecycle.transitionToRunning(active),
      transitionToIdleIfRunningOrAborting: () => lifecycle.transitionToIdleIfRunningOrAborting(),
      enterInterruptedInMemory: (executionId, runId, reason, baseline) =>
        lifecycle.enterInterruptedInMemory(executionId, runId, reason, baseline),
      emit: (payload) => lifecycle.emit(payload),
      getCurrentHostSession: () => hostManager.hostSession,
      syncHostGoalToolsVisibility: (host, visible) =>
        hostManager.syncHostGoalToolsVisibility(host, visible),
      syncIdleGoalToolVisibility: () => hostManager.syncIdleGoalToolVisibility(),
      getInstanceGrantedToolsSnapshot: () => hostManager.getInstanceGrantedToolsSnapshot(),
      hasInstanceGrantedTool: (toolName) => hostManager.hasInstanceGrantedTool(toolName),
      isDeclarationChannelAvailable: (latestActiveGoal) =>
        hostManager.isDeclarationChannelAvailableForAutoContinuation(latestActiveGoal),
      getQueueLength: () => deliveryQueue.queueLength,
      hasUserWaiting: () => deliveryQueue.hasUserWaiting(),
      markDeliverySettledResolved: (deliveryId, status, result) =>
        deliveryQueue.markDeliverySettledResolved(deliveryId, status, result),
      markDeliverySettledRejected: (deliveryId, error) =>
        deliveryQueue.markDeliverySettledRejected(deliveryId, error),
      scheduleNext: () => deliveryQueue.scheduleNext(),
      getActiveGoal: params.getActiveGoal,
      settleGoal: params.settleGoal,
      matchesContinuationTarget: (target) => goalContinuation.matchesContinuationTarget(target),
      getAutoContinuationConfig: () => goalContinuation.config,
      clearNoProgressChain: () => goalContinuation.clearNoProgressChain(),
      cancelPendingAutoContinuation: (reason, emitStopEvent) =>
        goalContinuation.cancelPendingAutoContinuation(reason, emitStopEvent),
      armAutoContinuation: (target, nextConsecutiveRuns, injectNoProgressCorrection) =>
        goalContinuation.armAutoContinuation(
          target,
          nextConsecutiveRuns,
          injectNoProgressCorrection
        ),
      prepareAutoContinuationOnSettled: (args) =>
        goalContinuation.prepareAutoContinuationOnSettled(args),
      buildStoppedAutoContinuation: (active, reason) =>
        goalContinuation.buildStoppedAutoContinuation(active, reason),
      buildPreHostStoppedAutoContinuation: (active, cancelReason) =>
        goalContinuation.buildPreHostStoppedAutoContinuation(active, cancelReason),
      onPreHostCancelledStoppedAutoContinuation: (active, cancelReason) =>
        goalContinuation.onPreHostCancelledStoppedAutoContinuation(active, cancelReason),
    });

    const deliveryQueue: SessionDeliveryQueue = new SessionDeliveryQueue({
      sessionId: this.sessionId,
      projectId: this.projectId,
      queueConfig: params.queueConfig,
      assertUsableForMutation: () => lifecycle.assertUsableForMutation(),
      isRuntimeClosed: params.isRuntimeClosed,
      getLifecycleState: () => lifecycle.state,
      isBusy: () => lifecycle.isBusy,
      emit: (payload) => lifecycle.emit(payload),
      getActiveDispatchAutoContinuation: () => goalContinuation.getActiveDispatchContext(),
      onUserDeliveryAccepted: () => {
        goalContinuation.cancelPendingAutoContinuation('user_input_pending', true);
        lifecycle.markActivePreemptedByUser();
      },
      matchesContinuationTarget: (target) => goalContinuation.matchesContinuationTarget(target),
      dispatchPromptItem: (next, markRunning) => {
        const { handle, cleanupSignal } = executionRunner.createActiveHandle(
          next.id,
          'prompt',
          next.signal,
          next.deliveryId,
          next.continuationTarget,
          next.autoContinuationDepth,
          next.noProgressCorrection,
          next.origin
        );
        markRunning(handle.executionId);
        lifecycle.transitionToRunning(handle);
        void executionRunner.executePromptItem(next, handle, cleanupSignal);
      },
    });

    this.#lifecycle = lifecycle;
    this.#hostManager = hostManager;
    this.#goalContinuation = goalContinuation;
    this.#executionRunner = executionRunner;
    this.#deliveryQueue = deliveryQueue;

    INTERNAL_CONTINUATION_INVOKERS.set(this, (options) =>
      goalContinuation.acceptInternalContinuation(options)
    );

    params.goalToolGuard.isToolValidForRun = (toolName, runId) =>
      goalContinuation.isGoalToolValidForRun(toolName, runId);
    params.goalDeclarationSink.onDeclare = (record) =>
      goalContinuation.recordBuiltInDeclaration(record);
    if (params.toolHostSink) {
      params.toolHostSink.getActiveRun = () => lifecycle.getActiveRunSnapshot();
      params.toolHostSink.requestExternalWait = (req) => goalContinuation.requestExternalWait(req);
    }
  }

  get status(): PersistedSessionStatus {
    return this.#lifecycle.status;
  }

  get isBusy(): boolean {
    return this.#lifecycle.isBusy;
  }

  get isUnloaded(): boolean {
    return this.#lifecycle.isUnloaded;
  }

  get queueLength(): number {
    return this.#deliveryQueue.queueLength;
  }

  get assembledTools(): readonly string[] {
    return this.#hostManager.assembledTools;
  }

  get startupMetrics(): EngineStartupMetrics {
    return this.#hostManager.startupMetrics;
  }

  getGrantedTools(): readonly string[] {
    return this.#hostManager.getGrantedTools();
  }

  getVisibleTools(): readonly string[] {
    return this.#hostManager.getVisibleTools();
  }

  isToolGranted(toolName: string): boolean {
    return this.#hostManager.isToolGranted(toolName);
  }

  revokeTool(toolName: string): boolean {
    return this.#hostManager.revokeTool(toolName);
  }

  revokeAllTools(): void {
    this.#hostManager.revokeAllTools();
  }

  getInterruption(): PersistedInterruptionInfo | undefined {
    return this.#lifecycle.getInterruption();
  }

  getLiveSnapshot(): {
    readonly record: PersistedSessionRecord;
    readonly overlay: LiveSessionSummaryOverlay;
  } {
    return this.#lifecycle.getLiveSnapshot();
  }

  getContextUsage(): EngineContextUsage {
    return this.#hostManager.getContextUsage();
  }

  getMessages(): readonly AgentMessage[] {
    return this.#hostManager.getMessages();
  }

  getPendingApprovals(): readonly RuntimePendingApproval[] {
    const phase = this.#lifecycle.phase;
    if (phase === 'unloading' || phase === 'unloaded') {
      return Object.freeze([]);
    }
    return this.#approvalCoordinator?.getPendingApprovals() ?? Object.freeze([]);
  }

  async resolveApproval(
    options: ResolveToolApprovalOptions
  ): Promise<RuntimeResolveApprovalResult> {
    if (!this.#approvalCoordinator) {
      const normalized = new SessionApprovalCoordinator({
        sessionId: this.sessionId,
        projectId: this.projectId,
        workspace: this.workspace,
        config: { defaultMode: 'none', defaultTimeoutMs: 60_000, tools: new Map() },
        ruleStore: undefined as never,
        isSessionRunning: () => this.#lifecycle.phase === 'running',
        isSessionUnloaded: () =>
          this.#lifecycle.phase === 'unloading' || this.#lifecycle.phase === 'unloaded',
        isRuntimeClosed: () => this.#isRuntimeClosed(),
        getDeliveryIdForRun: () => undefined,
        onApprovalRejectedInRun: () => undefined,
        emitEvent: () => undefined,
      });
      return normalized.resolveApproval(options);
    }
    return this.#approvalCoordinator.resolveApproval(options);
  }

  syncIdleGoalToolVisibility(): void {
    this.#hostManager.syncIdleGoalToolVisibility();
  }

  onGoalCommitted(latestActiveGoal: SessionGoal | undefined): void {
    this.#goalContinuation.onGoalCommitted(latestActiveGoal);
  }

  send(input: string, options?: RuntimeSendOptions): Promise<RuntimeSendResult> {
    try {
      return this.#deliveryQueue.acceptDelivery(input, options).result;
    } catch (error) {
      return Promise.reject(error);
    }
  }

  deliver(input: string, options?: RuntimeSendOptions): Promise<RuntimeDeliveryReceipt> {
    try {
      return Promise.resolve(this.#deliveryQueue.acceptDelivery(input, options));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  deliverBackground(options?: RuntimeBackgroundTurnOptions): Promise<RuntimeDeliveryReceipt> {
    try {
      return Promise.resolve(
        this.#deliveryQueue.acceptDeliveryInternal({ kind: 'host_background' }, options)
      );
    } catch (error) {
      return Promise.reject(error);
    }
  }

  getQueueSnapshot(): readonly RuntimeQueuedDelivery[] {
    return this.#deliveryQueue.getQueueSnapshot();
  }

  withdrawDelivery(deliveryId: string): RuntimeWithdrawResult {
    return this.#deliveryQueue.withdrawDelivery(deliveryId);
  }

  compact(options?: EngineCompactOptions): Promise<EngineCompactResult> {
    return this.#executionRunner.compact(options);
  }

  abort(): Promise<RuntimeAbortResult> {
    return this.#lifecycle.abort();
  }

  stopExecution(expectedExecutionId: string): Promise<RuntimeStopExecutionResult> {
    return this.#lifecycle.stopExecution(expectedExecutionId);
  }

  stopExecutionAndWithdraw(
    options: RuntimeStopExecutionAndWithdrawOptions
  ): Promise<RuntimeStopExecutionAndWithdrawResult> {
    return this.#lifecycle.stopExecutionAndWithdraw(options);
  }

  resolveInterruption(options: ResolveInterruptionOptions): Promise<PersistedSessionSummary> {
    return this.#lifecycle.resolveInterruption(options);
  }

  unload(internalOptions?: { readonly fromRuntimeClose?: boolean }): Promise<HostDisposeResult> {
    return this.#lifecycle.unload(internalOptions);
  }
}
