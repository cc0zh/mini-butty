import { randomUUID } from 'node:crypto';
import type {
  HostToolRegistration,
  MagpieConfig,
  PersistedSessionSummary,
  RuntimeDeliveryReceipt,
  RuntimeSession,
  RuntimeStopExecutionResult,
  RuntimeToolContext,
  RuntimeWithdrawResult,
  SessionGoal,
  SessionRuntime,
} from '@mini-butty/runtime';
import { SecretaryError } from '../errors.js';
import type { FollowUpPropagationDraft } from '../followUps/dependencies.js';
import { buildWorkerRuntimeHostOptions } from '../prompts.js';
import {
  createSharedAskUserTool,
  type QuestionToolCoordinator,
  type ResolvedQuestionRoutingConfig,
} from '../questions.js';
import {
  buildStageFromBuffer,
  getCurrentStage,
  type PendingDeliveryBuffer,
  resolveWorkResult,
} from '../reconcile.js';
import {
  appendBoundedRequirementHistory,
  buildResumeDispatchBrief,
  buildRetryDispatchBrief,
  buildRevisionDispatchBrief,
  computeAppendedRequirement,
  computeReplacedRequirement,
  deriveVerificationStatus,
  getStageRequirementVersion,
  getWorkerEffectiveRequirement,
  getWorkerLifecycleStatus,
  getWorkerOriginalRequirement,
  getWorkerOriginalUserRequest,
  getWorkerRequirementHistory,
  getWorkerRequirementVersion,
} from '../requirements.js';
import { appendBoundedStage, type SerializedSecretaryStore, validateSafeId } from '../storage.js';
import type {
  ContinueWorkToolParams,
  ContinueWorkToolResult,
  DelegateWorkToolParams,
  DelegateWorkToolResult,
  ListWorksToolParams,
  ListWorksToolResult,
  RetryWorkToolParams,
  RetryWorkToolResult,
  ReviseWorkToolParams,
  ReviseWorkToolResult,
  SecretaryToolCoordinator,
} from '../tools.js';
import type {
  CancelWorkOptions,
  CancelWorkResult,
  PauseWorkOptions,
  PauseWorkResult,
  PersistedFollowUpRecord,
  PersistedManagedWorkerRecord,
  PersistedRequirementRevision,
  PersistedWorkerStageRecord,
  ReadWorkProcessOptions,
  ReadWorkResultOptions,
  ResumeWorkOptions,
  ResumeWorkResult,
  SecretaryWorkDetail,
  SecretaryWorkerSummary,
  SecretaryWorkProcessView,
  SecretaryWorkResultView,
  SetWorkFocusResult,
  WithdrawWorkDeliveryResult,
  WorkerCapabilityProfile,
  WorkerProfileRegistry,
} from '../types.js';
import {
  createWorkerGoal,
  ensureWorkerGoalForContinue,
  getWorkerGoalSnapshot,
  projectWorkerGoalForCancel,
  projectWorkerGoalForPause,
  syncWorkerGoalForResume,
  syncWorkerGoalForRetry,
  syncWorkerGoalForRevision,
  type WorkerGoalProjectionContext,
} from '../workerGoals.js';
import { sortWorkerSummaries } from '../workIndex.js';
import {
  type DelegationOrderSlotHandle,
  hasUntrustedWorkerResultPayload,
  invalidateWorkerOpenItemsInDraft,
} from './turnPolicy.js';

export function collectWorkerKnownDeliveryIds(worker: PersistedManagedWorkerRecord): string[] {
  const ids = new Set<string>();
  for (const stage of worker.stages) {
    ids.add(stage.deliveryId);
    if (stage.latestDeliveryId) {
      ids.add(stage.latestDeliveryId);
    }
  }
  return [...ids];
}

export interface WorkerControlHost {
  readonly projectId: string;
  readonly workspace: string;
  readonly secretarySessionId: string;
  readonly store: SerializedSecretaryStore;
  readonly runtime: SessionRuntime;
  readonly workerProfiles: WorkerProfileRegistry;
  readonly defaultWorkerProfileRef?: string;
  readonly workerMagpie: MagpieConfig;
  readonly questionConfig: ResolvedQuestionRoutingConfig;
  assertOpen(): void;
  getGoalProjectionContext(): WorkerGoalProjectionContext;
  createQuestionCoordinator(): QuestionToolCoordinator;
  getActiveOriginalUserRequest(): string;
  getActiveForegroundDeliveryId(): string | undefined;
  getActiveForegroundOriginalUserRequestOrUndefined(): string | undefined;
  assertNotBackgroundTurn(requireTurnObservation: boolean): void;
  recordObservedWorkers(workers: readonly PersistedManagedWorkerRecord[]): void;
  assertWorkerEligibleForTurnOperation(params: {
    readonly worker: PersistedManagedWorkerRecord;
    readonly requireTurnObservation: boolean;
    readonly expectedRequirementVersion?: number;
    readonly expectedStageVersion?: number;
  }): void;
  markUntrustedExternalContentIfForeground(hasUntrustedPayload: boolean): void;
  beginDelegationOrderSlot(toolCallId?: string): DelegationOrderSlotHandle | undefined;
  recordDelegatedWorkerAndResolveFocus(
    draft: { focusedSessionId?: string },
    workerSessionId: string,
    setFocus?: boolean
  ): void;
  markFocusUpdatedByTurn(): void;
  getOrCreatePendingBuffer(sessionId: string, deliveryId: string): PendingDeliveryBuffer;
  getPendingBuffer(deliveryId: string): PendingDeliveryBuffer | undefined;
  deletePendingBuffer(deliveryId: string): void;
  clearPendingAutoContinuation(sessionId: string): void;
  trackDeliveryReceipt(sessionId: string, receipt: RuntimeDeliveryReceipt): void;
  runFollowUpSyncPropagation(draft: FollowUpPropagationDraft, now: string): void;
  onFollowUpWorkerOrStoreChanged(): void;
  rebindFollowUpTargetStageOnDraft(
    draft: { followUps?: PersistedFollowUpRecord[] },
    params: {
      readonly sessionId: string;
      readonly stageVersion: number;
      readonly deliveryId: string;
      readonly executionId?: string;
      readonly now: string;
    }
  ): void;
}

export class SecretaryWorkerControlController {
  readonly #host: WorkerControlHost;
  readonly #openWorkers = new Map<string, RuntimeSession>();
  readonly #openingWorkers = new Map<string, Promise<RuntimeSession>>();
  readonly #workerOpLocks = new Map<string, Promise<void>>();
  readonly #unreconciledStageErrors = new Map<
    string,
    { readonly deliveryId: string; readonly stageVersion: number; readonly reason: string }
  >();

  constructor(host: WorkerControlHost) {
    this.#host = host;
  }

  hasOpenOrOpeningWorker(sessionId: string): boolean {
    return this.#openWorkers.has(sessionId) || this.#openingWorkers.has(sessionId);
  }

  clearOnClose(): void {
    this.#openWorkers.clear();
    this.#openingWorkers.clear();
    this.#workerOpLocks.clear();
    this.#unreconciledStageErrors.clear();
  }

  assertProfileAuthorized(profileRef: string): WorkerCapabilityProfile {
    const profile = this.#host.workerProfiles[profileRef];
    if (!profile) {
      throw new SecretaryError(
        'PROFILE_NOT_AUTHORIZED',
        `Worker capability profile "${profileRef}" is no longer registered or authorized by host.`
      );
    }
    return profile;
  }

  #createWorkerAskUserFactory(
    workerSessionId: string
  ): (
    toolContext: RuntimeToolContext,
    getSecretValues?: () => Iterable<string>
  ) => HostToolRegistration {
    return (toolContext: RuntimeToolContext, getSecretValues?: () => Iterable<string>) =>
      createSharedAskUserTool({
        role: 'worker',
        workerSessionId,
        toolContext,
        coordinator: this.#host.createQuestionCoordinator(),
        ...(getSecretValues !== undefined ? { getSecretValues } : {}),
      });
  }

  async createAndRegisterWorkerSession(params: {
    readonly workerSessionId: string;
    readonly profileRef: string;
    readonly useGoal: boolean;
    readonly goalText?: string;
  }): Promise<{ readonly session: RuntimeSession; readonly goalId?: string }> {
    const profile = this.assertProfileAuthorized(params.profileRef);
    const enableAskUser =
      this.#host.questionConfig.enabled &&
      this.#host.questionConfig.enableForWorkers &&
      profile.allowAskUser !== false;
    const hostOpts = buildWorkerRuntimeHostOptions({
      profileRef: params.profileRef,
      profile,
      context: {
        projectId: this.#host.projectId,
        workspace: this.#host.workspace,
        sessionId: params.workerSessionId,
        mode: 'create',
      },
      magpie: this.#host.workerMagpie,
      ...(enableAskUser
        ? { askUserToolFactory: this.#createWorkerAskUserFactory(params.workerSessionId) }
        : {}),
    });
    const session = await this.#host.runtime.createSession({
      sessionId: params.workerSessionId,
      project: { projectId: this.#host.projectId, workspace: this.#host.workspace },
      ...hostOpts,
    });
    this.#openWorkers.set(params.workerSessionId, session);
    if (params.useGoal) {
      const goal = await createWorkerGoal(
        this.#host.getGoalProjectionContext(),
        params.workerSessionId,
        params.goalText ?? 'Complete follow-up task'
      );
      return { session, goalId: goal.goalId };
    }
    return { session };
  }

  async withWorkerLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#workerOpLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => gate,
      () => gate
    );
    this.#workerOpLocks.set(sessionId, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.#workerOpLocks.get(sessionId) === tail) {
        this.#workerOpLocks.delete(sessionId);
      }
    }
  }

  async requireOwnedWorker(rawSessionId: string): Promise<PersistedManagedWorkerRecord> {
    const sessionId = validateSafeId('sessionId', rawSessionId);
    if (sessionId === this.#host.secretarySessionId) {
      throw new SecretaryError(
        'FORBIDDEN_MAIN_SESSION',
        `Session "${sessionId}" is the main secretary session and cannot be targeted as a worker.`
      );
    }
    const worker = this.#host.store.getSnapshot().workers[sessionId];
    if (worker) {
      return worker;
    }
    const runtimeSession = await this.#host.runtime
      .getSession({
        projectId: this.#host.projectId,
        sessionId,
        workspace: this.#host.workspace,
      })
      .catch(() => undefined);
    if (runtimeSession) {
      throw new SecretaryError(
        'SESSION_NOT_OWNED',
        `Session "${sessionId}" exists in Runtime but is not owned by this secretary.`
      );
    }
    const anyProjectMatch = (await this.#host.runtime.listSessions()).some(
      (s) => s.sessionId === sessionId
    );
    if (anyProjectMatch) {
      throw new SecretaryError(
        'SESSION_NOT_OWNED',
        `Session "${sessionId}" exists in another project/workspace and is not owned by this secretary.`
      );
    }
    throw new SecretaryError(
      'SESSION_NOT_FOUND',
      `Managed worker session "${sessionId}" was not found.`
    );
  }

  async ensureWorkerLoaded(worker: PersistedManagedWorkerRecord): Promise<RuntimeSession> {
    const existing = this.#openWorkers.get(worker.sessionId);
    if (existing && !existing.isUnloaded) {
      return existing;
    }
    const inflight = this.#openingWorkers.get(worker.sessionId);
    if (inflight) {
      return inflight;
    }

    const profile = this.assertProfileAuthorized(worker.capabilityProfileRef);

    const opening = (async () => {
      const enableAskUser =
        this.#host.questionConfig.enabled &&
        this.#host.questionConfig.enableForWorkers &&
        profile.allowAskUser !== false;
      const hostOpts = buildWorkerRuntimeHostOptions({
        profileRef: worker.capabilityProfileRef,
        profile,
        context: {
          projectId: this.#host.projectId,
          workspace: this.#host.workspace,
          sessionId: worker.sessionId,
          mode: 'open',
        },
        magpie: this.#host.workerMagpie,
        ...(enableAskUser
          ? {
              askUserToolFactory: (toolCtx: RuntimeToolContext) =>
                createSharedAskUserTool({
                  role: 'worker',
                  workerSessionId: worker.sessionId,
                  toolContext: toolCtx,
                  coordinator: this.#host.createQuestionCoordinator(),
                }),
            }
          : {}),
      });
      const session = await this.#host.runtime.openSession({
        sessionId: worker.sessionId,
        project: { projectId: this.#host.projectId, workspace: this.#host.workspace },
        ...hostOpts,
      });
      this.#openWorkers.set(worker.sessionId, session);
      return session;
    })();

    this.#openingWorkers.set(worker.sessionId, opening);
    try {
      return await opening;
    } finally {
      this.#openingWorkers.delete(worker.sessionId);
    }
  }

  async buildWorkerSummary(worker: PersistedManagedWorkerRecord): Promise<SecretaryWorkerSummary> {
    const runtimeStatus = await this.#host.runtime.getSession({
      projectId: this.#host.projectId,
      sessionId: worker.sessionId,
      workspace: this.#host.workspace,
    });
    if (!runtimeStatus) {
      throw new SecretaryError(
        'STORE_CORRUPT',
        `Runtime record missing for managed worker "${worker.sessionId}".`
      );
    }

    const storeSnap = this.#host.store.getSnapshot();
    const currentStage = getCurrentStage(worker);
    const goal = await getWorkerGoalSnapshot(this.#host.getGoalProjectionContext(), worker);

    const loadedSession = this.#openWorkers.get(worker.sessionId);
    const queuedSnap =
      loadedSession && !loadedSession.isUnloaded ? loadedSession.getQueueSnapshot() : [];
    const queuedDeliveryIds = queuedSnap.map((q) => q.deliveryId);

    const hasUnreconciledError = this.#unreconciledStageErrors.has(worker.sessionId);
    const verificationStatus = deriveVerificationStatus(
      worker,
      currentStage,
      runtimeStatus,
      hasUnreconciledError
    );
    const resultAvailable =
      !hasUnreconciledError &&
      (verificationStatus === 'available_goal_result' ||
        verificationStatus === 'available_assistant_output');

    const activeDeliveryId =
      currentStage?.settlement === 'pending'
        ? currentStage.deliveryId
        : runtimeStatus.activeRun?.deliveryId;
    const activeExecutionId =
      currentStage?.settlement === 'pending'
        ? (currentStage.executionId ?? runtimeStatus.activeRun?.executionId)
        : runtimeStatus.activeRun?.executionId;

    const lifecycleStatus = getWorkerLifecycleStatus(worker);
    const requirementVersion = getWorkerRequirementVersion(worker);
    const originalRequirement = getWorkerOriginalRequirement(worker);
    const originalUserRequest =
      currentStage?.originalUserRequest ?? getWorkerOriginalUserRequest(worker);
    const effectiveRequirement = getWorkerEffectiveRequirement(worker);

    return Object.freeze({
      sessionId: worker.sessionId,
      assignmentSeq: worker.assignmentSeq,
      title: worker.title,
      capabilityProfileRef: worker.capabilityProfileRef,
      profileAuthorized: Object.hasOwn(this.#host.workerProfiles, worker.capabilityProfileRef),
      lifecycleStatus,
      isFocused: storeSnap.focusedSessionId === worker.sessionId,
      isLastCompleted: storeSnap.lastCompletedSessionId === worker.sessionId,
      requirementVersion,
      originalRequirement,
      effectiveRequirement,
      deferredExecution: worker.deferredExecution === true,
      stageVersion: worker.currentStageVersion,
      originalUserRequest,
      taskBrief: currentStage?.taskBrief ?? effectiveRequirement,
      goalMode: worker.goalMode,
      ...(worker.goalId !== undefined ? { goalId: worker.goalId } : {}),
      ...(goal !== undefined ? { goalStatus: goal.status, goalRevision: goal.revision } : {}),
      ...(activeDeliveryId !== undefined ? { activeDeliveryId } : {}),
      ...(activeExecutionId !== undefined ? { activeExecutionId } : {}),
      ...(currentStage?.settlement === 'settled' &&
      !hasUnreconciledError &&
      runtimeStatus.status !== 'interrupted' &&
      currentStage.executionId !== undefined
        ? { settledExecutionId: currentStage.executionId }
        : {}),
      queuedCount: queuedDeliveryIds.length,
      queuedDeliveryIds: Object.freeze(queuedDeliveryIds),
      settlement: hasUnreconciledError
        ? 'unsettled_unknown'
        : runtimeStatus.status === 'interrupted'
          ? 'interrupted'
          : (currentStage?.settlement ?? 'not_dispatched'),
      ...(currentStage?.outcome !== undefined ? { outcome: currentStage.outcome } : {}),
      ...(currentStage?.stopReason !== undefined ? { stopReason: currentStage.stopReason } : {}),
      ...(currentStage?.errorCode !== undefined ? { errorCode: currentStage.errorCode } : {}),
      ...(currentStage?.reasonCode !== undefined ? { reasonCode: currentStage.reasonCode } : {}),
      toolFailures: Object.freeze([...(currentStage?.toolFailures ?? [])]),
      verificationStatus,
      resultAvailable,
      ...(resultAvailable && currentStage?.resultId !== undefined
        ? { resultId: currentStage.resultId }
        : {}),
      assistantEntryIds: Object.freeze(
        resultAvailable && currentStage ? [...currentStage.assistantEntryIds] : []
      ),
      runtimeStatus,
      ...(worker.pausedAt !== undefined ? { pausedAt: worker.pausedAt } : {}),
      ...(worker.pauseReason !== undefined ? { pauseReason: worker.pauseReason } : {}),
      ...(worker.cancelledAt !== undefined ? { cancelledAt: worker.cancelledAt } : {}),
      ...(worker.cancelReason !== undefined ? { cancelReason: worker.cancelReason } : {}),
      ...(currentStage?.settledAt !== undefined ? { lastSettledAt: currentStage.settledAt } : {}),
      createdAt: worker.createdAt,
      updatedAt: worker.updatedAt,
    });
  }

  async resolveWorkResult(
    worker: PersistedManagedWorkerRecord,
    options?: ReadWorkResultOptions
  ): Promise<SecretaryWorkResultView> {
    const unreconciledError = this.#unreconciledStageErrors.get(worker.sessionId);
    const followUps = this.#host.store.getSnapshot().followUps;
    return resolveWorkResult({
      runtime: this.#host.runtime,
      projectId: this.#host.projectId,
      workspace: this.#host.workspace,
      worker,
      ...(followUps !== undefined ? { followUps } : {}),
      ...(unreconciledError !== undefined ? { unreconciledError } : {}),
      ...(options !== undefined ? { options } : {}),
    });
  }

  async resolveWorkerInterruption(options: {
    readonly sessionId: string;
    readonly strategy: Parameters<RuntimeSession['resolveInterruption']>[0]['strategy'];
  }): Promise<PersistedSessionSummary> {
    this.#host.assertOpen();
    const initialWorker = await this.requireOwnedWorker(options.sessionId);
    return this.withWorkerLock(initialWorker.sessionId, async () => {
      const worker = await this.requireOwnedWorker(initialWorker.sessionId);
      const workerSession = await this.ensureWorkerLoaded(worker);
      const summary = await workerSession.resolveInterruption({ strategy: options.strategy });
      const stage = getCurrentStage(worker);
      const hasUnreconciled = this.#unreconciledStageErrors.has(worker.sessionId);
      if (
        stage &&
        (stage.settlement === 'interrupted' || stage.settlement === 'settled' || hasUnreconciled)
      ) {
        await this.#host.store.mutate((draft) => {
          const latest = draft.workers[worker.sessionId];
          if (!latest) return;
          const idx = latest.stages.findIndex((s) => s.stageVersion === stage.stageVersion);
          if (idx < 0) return;
          const cur = latest.stages[idx];
          if (!cur) return;
          if (cur.settlement === 'interrupted' || cur.settlement === 'settled') {
            const nextStages = [...latest.stages];
            nextStages[idx] = {
              ...cur,
              settlement: 'unsettled_unknown',
              reasonCode: `interruption_resolved:${options.strategy}`,
            };
            const nowIso = new Date().toISOString();
            invalidateWorkerOpenItemsInDraft(
              draft,
              worker.sessionId,
              `interruption_resolved:${options.strategy}`,
              nowIso
            );
            draft.workers[worker.sessionId] = {
              ...latest,
              updatedAt: nowIso,
              stages: nextStages,
            };
            this.#host.runFollowUpSyncPropagation(draft, nowIso);
          }
        });
        this.#unreconciledStageErrors.delete(worker.sessionId);
        this.#host.onFollowUpWorkerOrStoreChanged();
      }
      return summary;
    });
  }

  async getWorkDetail(
    sessionId: string,
    options?: ReadWorkResultOptions
  ): Promise<SecretaryWorkDetail> {
    this.#host.assertOpen();
    const worker = await this.requireOwnedWorker(sessionId);
    const summary = await this.buildWorkerSummary(worker);
    const result = await this.resolveWorkResult(worker, options);
    const goal = await getWorkerGoalSnapshot(this.#host.getGoalProjectionContext(), worker);
    return Object.freeze({
      summary,
      result,
      ...(goal !== undefined ? { goal } : {}),
      requirementHistory: Object.freeze([...getWorkerRequirementHistory(worker)]),
      stages: Object.freeze([...worker.stages]),
    });
  }

  async readWorkProcess(
    sessionId: string,
    options?: ReadWorkProcessOptions
  ): Promise<SecretaryWorkProcessView> {
    this.#host.assertOpen();
    const worker = await this.requireOwnedWorker(sessionId);
    const page = await this.#host.runtime.readSessionMessages({
      projectId: this.#host.projectId,
      sessionId: worker.sessionId,
      workspace: this.#host.workspace,
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      ...(options?.beforeEntryId !== undefined ? { beforeEntryId: options.beforeEntryId } : {}),
    });
    const tracesRes = await this.#host.runtime.listExecutionTraces({
      projectId: this.#host.projectId,
      sessionId: worker.sessionId,
      workspace: this.#host.workspace,
      ...(options?.traceLimit !== undefined ? { limit: options.traceLimit } : {}),
    });
    return Object.freeze({
      sessionId: worker.sessionId,
      projectId: this.#host.projectId,
      workspace: this.#host.workspace,
      page,
      traces: tracesRes.traces,
      ...(tracesRes.reason !== undefined ? { tracesUnavailableReason: tracesRes.reason } : {}),
    });
  }

  async #stopAndWithdrawOldWorkerWork(worker: PersistedManagedWorkerRecord): Promise<{
    readonly stopResult?: RuntimeStopExecutionResult;
    readonly withdrawnDeliveryIds: string[];
  }> {
    const loaded = this.#openWorkers.get(worker.sessionId);
    if (!loaded || loaded.isUnloaded) {
      return { withdrawnDeliveryIds: [] };
    }

    const oldDeliveryIds = collectWorkerKnownDeliveryIds(worker);
    const currentStage = getCurrentStage(worker);
    const pendingBuf = currentStage
      ? this.#host.getPendingBuffer(currentStage.deliveryId)
      : undefined;
    const activeExecId = pendingBuf?.executionId ?? currentStage?.executionId;

    this.#host.clearPendingAutoContinuation(worker.sessionId);
    const swRes = await loaded.stopExecutionAndWithdraw({
      ...(activeExecId !== undefined ? { expectedExecutionId: activeExecId } : {}),
      withdrawDeliveryIds: oldDeliveryIds,
      stopMatchingActiveDeliveries: true,
      cancelPendingAutoContinuation: true,
      ...(worker.goalMode === 'goal' && worker.goalId !== undefined
        ? { stopActiveInternalContinuationForGoalId: worker.goalId }
        : {}),
    });

    const withdrawnDeliveryIds: string[] = [];
    const now = new Date().toISOString();
    for (const wr of swRes.withdrawnResults) {
      if (wr.withdrawn) {
        withdrawnDeliveryIds.push(wr.deliveryId);
        const buf = this.#host.getOrCreatePendingBuffer(worker.sessionId, wr.deliveryId);
        buf.settlement = 'cancelled_pre_exec';
        buf.executed = false;
        buf.outcome = 'aborted';
        buf.reasonCode = 'delivery_withdrawn';
        buf.settledAt = now;
      }
    }

    return {
      ...(swRes.stopResult !== undefined ? { stopResult: swRes.stopResult } : {}),
      withdrawnDeliveryIds,
    };
  }

  #markWithdrawnStagesOnWorker(
    worker: PersistedManagedWorkerRecord,
    withdrawnIds: readonly string[],
    now: string
  ): PersistedManagedWorkerRecord {
    if (withdrawnIds.length === 0) {
      return worker;
    }
    const withdrawnSet = new Set(withdrawnIds);
    let changed = false;
    const nextStages = worker.stages.map((s) => {
      if (
        s.settlement === 'pending' &&
        (withdrawnSet.has(s.deliveryId) ||
          (s.latestDeliveryId !== undefined && withdrawnSet.has(s.latestDeliveryId)))
      ) {
        changed = true;
        return {
          ...s,
          settlement: 'cancelled_pre_exec' as const,
          executed: false,
          outcome: 'aborted' as const,
          reasonCode: 'delivery_withdrawn',
          settledAt: s.settledAt ?? now,
        };
      }
      return s;
    });
    return changed ? { ...worker, stages: nextStages } : worker;
  }

  async pauseWork(
    options: PauseWorkOptions,
    requireTurnObservation: boolean
  ): Promise<PauseWorkResult> {
    this.#host.assertOpen();
    this.#host.assertNotBackgroundTurn(requireTurnObservation);
    const initialWorker = await this.requireOwnedWorker(options.sessionId);

    return this.withWorkerLock(initialWorker.sessionId, async () => {
      const worker = await this.requireOwnedWorker(initialWorker.sessionId);
      this.#host.assertWorkerEligibleForTurnOperation({
        worker,
        requireTurnObservation,
        ...(options.expectedRequirementVersion !== undefined
          ? { expectedRequirementVersion: options.expectedRequirementVersion }
          : {}),
        ...(options.expectedStageVersion !== undefined
          ? { expectedStageVersion: options.expectedStageVersion }
          : {}),
      });

      const lifecycle = getWorkerLifecycleStatus(worker);
      if (lifecycle === 'cancelled') {
        throw new SecretaryError(
          'WORK_CANCELLED',
          `Work "${worker.sessionId}" has already been cancelled and cannot be paused.`
        );
      }

      const runtimeSummary = await this.#host.runtime.getSession({
        projectId: this.#host.projectId,
        sessionId: worker.sessionId,
        workspace: this.#host.workspace,
      });
      if (runtimeSummary?.status === 'interrupted') {
        throw new SecretaryError(
          'SESSION_INTERRUPTED',
          `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution.`
        );
      }

      const reqVer = getWorkerRequirementVersion(worker);
      if (lifecycle === 'paused') {
        return Object.freeze({
          sessionId: worker.sessionId,
          assignmentSeq: worker.assignmentSeq,
          title: worker.title,
          lifecycleStatus: 'paused' as const,
          alreadyPaused: true,
          requirementVersion: reqVer,
          stageVersion: worker.currentStageVersion,
          stoppedExecution: false,
          alreadyEnteredHostPossible: false,
          withdrawnDeliveryIds: Object.freeze([]),
          pausedAt: worker.pausedAt ?? worker.updatedAt,
        });
      }

      const { stopResult, withdrawnDeliveryIds } = await this.#stopAndWithdrawOldWorkerWork(worker);
      const now = new Date().toISOString();

      // Commit authoritative paused lifecycle to secretary.json first, then project to goals.json.
      await this.#host.store.mutate((draft) => {
        const latest = draft.workers[worker.sessionId];
        if (!latest) {
          throw new SecretaryError('STORE_CORRUPT', `Worker "${worker.sessionId}" missing.`);
        }
        const withWithdrawn = this.#markWithdrawnStagesOnWorker(latest, withdrawnDeliveryIds, now);
        draft.workers[worker.sessionId] = {
          ...withWithdrawn,
          lifecycleStatus: 'paused',
          pausedAt: now,
          ...(options.reason !== undefined ? { pauseReason: options.reason } : {}),
          updatedAt: now,
        };
      });

      const goalStatus = await projectWorkerGoalForPause(
        this.#host.getGoalProjectionContext(),
        worker
      );

      const updated = this.#host.store.getSnapshot().workers[worker.sessionId];
      if (updated) {
        this.#host.recordObservedWorkers([updated]);
      }
      this.#host.onFollowUpWorkerOrStoreChanged();

      const stoppedExecution = stopResult?.stopRequested === true;
      const alreadyEnteredHostPossible =
        stoppedExecution &&
        (stopResult.stage === 'in_host' || stopResult.stage === 'host_finished');

      return Object.freeze({
        sessionId: worker.sessionId,
        assignmentSeq: worker.assignmentSeq,
        title: worker.title,
        lifecycleStatus: 'paused' as const,
        alreadyPaused: false,
        requirementVersion: reqVer,
        stageVersion: worker.currentStageVersion,
        stoppedExecution,
        ...(stoppedExecution && stopResult.executionId
          ? { stoppedExecutionId: stopResult.executionId }
          : {}),
        ...(stopResult !== undefined ? { stopResult } : {}),
        alreadyEnteredHostPossible,
        withdrawnDeliveryIds: Object.freeze(withdrawnDeliveryIds),
        ...(goalStatus !== undefined ? { goalStatus } : {}),
        pausedAt: now,
      });
    });
  }

  async resumeWork(
    options: ResumeWorkOptions & { readonly setFocus?: boolean },
    requireTurnObservation: boolean
  ): Promise<ResumeWorkResult> {
    this.#host.assertOpen();
    this.#host.assertNotBackgroundTurn(requireTurnObservation);
    const initialWorker = await this.requireOwnedWorker(options.sessionId);

    return this.withWorkerLock(initialWorker.sessionId, async () => {
      const worker = await this.requireOwnedWorker(initialWorker.sessionId);
      this.#host.assertWorkerEligibleForTurnOperation({
        worker,
        requireTurnObservation,
        ...(options.expectedRequirementVersion !== undefined
          ? { expectedRequirementVersion: options.expectedRequirementVersion }
          : {}),
        ...(options.expectedStageVersion !== undefined
          ? { expectedStageVersion: options.expectedStageVersion }
          : {}),
      });

      const lifecycle = getWorkerLifecycleStatus(worker);
      if (lifecycle === 'cancelled') {
        throw new SecretaryError(
          'WORK_CANCELLED',
          `Work "${worker.sessionId}" is cancelled and cannot be resumed.`
        );
      }
      if (lifecycle !== 'paused') {
        throw new SecretaryError(
          'WORK_NOT_PAUSED',
          `Work "${worker.sessionId}" is not paused (current lifecycleStatus="${lifecycle}").`
        );
      }
      if (this.#unreconciledStageErrors.has(worker.sessionId)) {
        throw new SecretaryError(
          'STAGE_CONFLICT',
          `Worker "${worker.sessionId}" has an unreconciled persistence error; reopen before resuming.`
        );
      }

      this.assertProfileAuthorized(worker.capabilityProfileRef);

      const runtimeSummary = await this.#host.runtime.getSession({
        projectId: this.#host.projectId,
        sessionId: worker.sessionId,
        workspace: this.#host.workspace,
      });
      if (runtimeSummary?.status === 'interrupted') {
        throw new SecretaryError(
          'SESSION_INTERRUPTED',
          `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution before resuming.`
        );
      }

      const reqVer = getWorkerRequirementVersion(worker);
      const effectiveRequirement = getWorkerEffectiveRequirement(worker);
      const currentStage = getCurrentStage(worker);
      const needsDispatch =
        worker.deferredExecution === true ||
        options.instruction !== undefined ||
        !currentStage ||
        getStageRequirementVersion(currentStage) !== reqVer ||
        currentStage.settlement !== 'settled' ||
        currentStage.executed !== true ||
        currentStage.outcome !== 'completed';

      // Verify worker session loadability and interruption state BEFORE any Goal mutation.
      let workerSession: RuntimeSession | undefined;
      if (needsDispatch) {
        workerSession = await this.ensureWorkerLoaded(worker);
        if (workerSession.status === 'interrupted') {
          throw new SecretaryError(
            'SESSION_INTERRUPTED',
            `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution.`
          );
        }
      }

      const { goalId: nextGoalId, goalStatus } = await syncWorkerGoalForResume(
        this.#host.getGoalProjectionContext(),
        worker,
        { needsDispatch, effectiveRequirement }
      );

      const now = new Date().toISOString();

      if (!needsDispatch) {
        await this.#host.store.mutate((draft) => {
          const latest = draft.workers[worker.sessionId];
          if (!latest) {
            throw new SecretaryError('STORE_CORRUPT', `Worker "${worker.sessionId}" missing.`);
          }
          const copy = { ...latest };
          delete copy.pausedAt;
          delete copy.pauseReason;
          if (options.setFocus !== false && requireTurnObservation) {
            draft.focusedSessionId = worker.sessionId;
            this.#host.markFocusUpdatedByTurn();
          }
          draft.workers[worker.sessionId] = {
            ...copy,
            lifecycleStatus: 'active',
            deferredExecution: false,
            ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
            updatedAt: now,
          };
        });

        const updated = this.#host.store.getSnapshot().workers[worker.sessionId];
        if (updated) {
          this.#host.recordObservedWorkers([updated]);
        }
        this.#host.onFollowUpWorkerOrStoreChanged();

        return Object.freeze({
          sessionId: worker.sessionId,
          assignmentSeq: worker.assignmentSeq,
          title: worker.title,
          lifecycleStatus: 'active' as const,
          requirementVersion: reqVer,
          stageVersion: worker.currentStageVersion,
          dispatched: false,
          ...(goalStatus !== undefined ? { goalStatus } : {}),
          resumedAt: now,
        });
      }

      if (!workerSession) {
        workerSession = await this.ensureWorkerLoaded(worker);
      }

      const brief = buildResumeDispatchBrief({
        requirementVersion: reqVer,
        effectiveRequirement,
        ...(worker.pendingAnswerInstruction !== undefined
          ? { pendingAnswerInstruction: worker.pendingAnswerInstruction }
          : {}),
        ...(options.instruction !== undefined ? { instruction: options.instruction } : {}),
      });
      const sourceRequest =
        this.#host.getActiveForegroundOriginalUserRequestOrUndefined() ??
        getWorkerOriginalUserRequest(worker);

      this.#host.clearPendingAutoContinuation(worker.sessionId);
      const deliveryId = randomUUID();
      this.#host.getOrCreatePendingBuffer(worker.sessionId, deliveryId);
      let receipt: RuntimeDeliveryReceipt;
      try {
        receipt = await workerSession.deliver(brief, { deliveryId });
      } catch (error) {
        this.#host.deletePendingBuffer(deliveryId);
        throw error;
      }
      this.#host.trackDeliveryReceipt(worker.sessionId, receipt);

      let committedStage: PersistedWorkerStageRecord;
      try {
        committedStage = await this.#host.store.mutate((draft) => {
          const latest = draft.workers[worker.sessionId];
          if (!latest) {
            throw new SecretaryError('STORE_CORRUPT', `Worker "${worker.sessionId}" missing.`);
          }
          const stageVer = latest.currentStageVersion + 1;
          const buf = this.#host.getPendingBuffer(deliveryId);
          const builtStage = buildStageFromBuffer({
            stageVersion: stageVer,
            requirementVersion: reqVer,
            stageKind: 'resume',
            deliveryId,
            originalUserRequest: sourceRequest,
            taskBrief: brief,
            acceptedAt: receipt.acceptedAt,
            ...(receipt.executionId !== undefined
              ? { initialExecutionId: receipt.executionId }
              : {}),
            initialRunId: receipt.runId,
            ...(buf !== undefined ? { buffer: buf } : {}),
          });
          const copy = { ...latest };
          delete copy.pausedAt;
          delete copy.pauseReason;
          delete copy.pendingAnswerInstruction;
          if (options.setFocus !== false && requireTurnObservation) {
            draft.focusedSessionId = worker.sessionId;
            this.#host.markFocusUpdatedByTurn();
          }
          invalidateWorkerOpenItemsInDraft(draft, worker.sessionId, 'work_resumed', now);
          draft.workers[worker.sessionId] = {
            ...copy,
            lifecycleStatus: 'active',
            deferredExecution: false,
            ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
            updatedAt: now,
            currentStageVersion: stageVer,
            stages: appendBoundedStage(latest.stages, builtStage),
          };
          this.#host.rebindFollowUpTargetStageOnDraft(draft, {
            sessionId: worker.sessionId,
            stageVersion: stageVer,
            deliveryId,
            ...(builtStage.executionId !== undefined
              ? { executionId: builtStage.executionId }
              : {}),
            now,
          });
          return builtStage;
        });
      } catch (storeError) {
        this.#unreconciledStageErrors.set(worker.sessionId, {
          deliveryId,
          stageVersion: worker.currentStageVersion + 1,
          reason:
            'Secretary persistence failed after Runtime accepted resume dispatch; reopen to reconcile.',
        });
        throw storeError;
      }
      this.#unreconciledStageErrors.delete(worker.sessionId);

      const updated = this.#host.store.getSnapshot().workers[worker.sessionId];
      if (updated) {
        this.#host.recordObservedWorkers([updated]);
      }

      return Object.freeze({
        sessionId: worker.sessionId,
        assignmentSeq: worker.assignmentSeq,
        title: worker.title,
        lifecycleStatus: 'active' as const,
        requirementVersion: reqVer,
        stageVersion: committedStage.stageVersion,
        dispatched: true,
        deliveryId,
        ...(committedStage.executionId !== undefined
          ? { executionId: committedStage.executionId }
          : {}),
        initialStatus: receipt.initialStatus,
        ...(goalStatus !== undefined ? { goalStatus } : {}),
        resumedAt: now,
      });
    });
  }

  async cancelWork(
    options: CancelWorkOptions,
    requireTurnObservation: boolean
  ): Promise<CancelWorkResult> {
    this.#host.assertOpen();
    this.#host.assertNotBackgroundTurn(requireTurnObservation);
    const initialWorker = await this.requireOwnedWorker(options.sessionId);

    return this.withWorkerLock(initialWorker.sessionId, async () => {
      const worker = await this.requireOwnedWorker(initialWorker.sessionId);
      this.#host.assertWorkerEligibleForTurnOperation({
        worker,
        requireTurnObservation,
        ...(options.expectedRequirementVersion !== undefined
          ? { expectedRequirementVersion: options.expectedRequirementVersion }
          : {}),
        ...(options.expectedStageVersion !== undefined
          ? { expectedStageVersion: options.expectedStageVersion }
          : {}),
      });

      const reqVer = getWorkerRequirementVersion(worker);
      const priorCompletedStage = [...worker.stages]
        .reverse()
        .find(
          (s) => s.settlement === 'settled' && s.executed === true && s.outcome === 'completed'
        );

      const lifecycle = getWorkerLifecycleStatus(worker);
      if (lifecycle === 'cancelled') {
        return Object.freeze({
          sessionId: worker.sessionId,
          assignmentSeq: worker.assignmentSeq,
          title: worker.title,
          lifecycleStatus: 'cancelled' as const,
          alreadyCancelled: true,
          requirementVersion: reqVer,
          stageVersion: worker.currentStageVersion,
          stoppedExecution: false,
          alreadyEnteredHostPossible: worker.stages.some((s) => s.executed === true),
          ...(priorCompletedStage !== undefined
            ? { priorCompletedStageVersion: priorCompletedStage.stageVersion }
            : {}),
          withdrawnDeliveryIds: Object.freeze([]),
          cancelledAt: worker.cancelledAt ?? worker.updatedAt,
        });
      }

      const { stopResult, withdrawnDeliveryIds } = await this.#stopAndWithdrawOldWorkerWork(worker);
      const now = new Date().toISOString();

      // Commit authoritative cancelled lifecycle to secretary.json first, then project to goals.json.
      await this.#host.store.mutate((draft) => {
        const latest = draft.workers[worker.sessionId];
        if (!latest) {
          throw new SecretaryError('STORE_CORRUPT', `Worker "${worker.sessionId}" missing.`);
        }
        const withWithdrawn = this.#markWithdrawnStagesOnWorker(latest, withdrawnDeliveryIds, now);
        if (draft.focusedSessionId === worker.sessionId) {
          delete draft.focusedSessionId;
        }
        invalidateWorkerOpenItemsInDraft(draft, worker.sessionId, 'work_cancelled', now);
        const copy = { ...withWithdrawn };
        delete copy.pendingAnswerInstruction;
        draft.workers[worker.sessionId] = {
          ...copy,
          lifecycleStatus: 'cancelled',
          deferredExecution: false,
          cancelledAt: now,
          ...(options.reason !== undefined ? { cancelReason: options.reason } : {}),
          updatedAt: now,
        };
        this.#host.runFollowUpSyncPropagation(draft, now);
      });

      const { goalStatus, goalAlreadyTerminal } = await projectWorkerGoalForCancel(
        this.#host.getGoalProjectionContext(),
        worker
      );
      this.#host.onFollowUpWorkerOrStoreChanged();

      const updated = this.#host.store.getSnapshot().workers[worker.sessionId];
      if (updated) {
        this.#host.recordObservedWorkers([updated]);
      }

      const stoppedExecution = stopResult?.stopRequested === true;
      const alreadyEnteredHostPossible =
        (stoppedExecution &&
          (stopResult.stage === 'in_host' || stopResult.stage === 'host_finished')) ||
        worker.stages.some((s) => s.executed === true);

      return Object.freeze({
        sessionId: worker.sessionId,
        assignmentSeq: worker.assignmentSeq,
        title: worker.title,
        lifecycleStatus: 'cancelled' as const,
        alreadyCancelled: false,
        requirementVersion: reqVer,
        stageVersion: worker.currentStageVersion,
        stoppedExecution,
        ...(stoppedExecution && stopResult.executionId
          ? { stoppedExecutionId: stopResult.executionId }
          : {}),
        ...(stopResult !== undefined ? { stopResult } : {}),
        alreadyEnteredHostPossible,
        ...(priorCompletedStage !== undefined
          ? { priorCompletedStageVersion: priorCompletedStage.stageVersion }
          : {}),
        withdrawnDeliveryIds: Object.freeze(withdrawnDeliveryIds),
        ...(goalStatus !== undefined ? { goalStatus } : {}),
        ...(goalAlreadyTerminal !== undefined ? { goalAlreadyTerminal } : {}),
        cancelledAt: now,
      });
    });
  }

  async withdrawWorkDelivery(
    sessionId: string,
    deliveryId: string,
    requireTurnObservation: boolean
  ): Promise<WithdrawWorkDeliveryResult> {
    this.#host.assertOpen();
    this.#host.assertNotBackgroundTurn(requireTurnObservation);
    const initialWorker = await this.requireOwnedWorker(sessionId);
    const trimmedDeliveryId = deliveryId.trim();
    if (
      typeof deliveryId !== 'string' ||
      deliveryId.includes('\0') ||
      trimmedDeliveryId.length === 0
    ) {
      throw new SecretaryError(
        'INVALID_CONFIG',
        'deliveryId must be a non-empty string without NUL bytes.'
      );
    }

    return this.withWorkerLock(initialWorker.sessionId, async () => {
      const worker = await this.requireOwnedWorker(initialWorker.sessionId);
      this.#host.assertWorkerEligibleForTurnOperation({
        worker,
        requireTurnObservation,
      });

      const loaded = this.#openWorkers.get(worker.sessionId);
      if (!loaded || loaded.isUnloaded) {
        const withdrawResult: RuntimeWithdrawResult = {
          deliveryId: trimmedDeliveryId,
          withdrawn: false,
          status: 'not_found',
          reason: 'session_unloaded',
        };
        return Object.freeze({
          sessionId: worker.sessionId,
          deliveryId: trimmedDeliveryId,
          withdrawResult,
        });
      }

      const withdrawResult = loaded.withdrawDelivery(trimmedDeliveryId);
      let matchedStageVersion: number | undefined;
      if (withdrawResult.withdrawn) {
        const now = new Date().toISOString();
        const buf = this.#host.getOrCreatePendingBuffer(worker.sessionId, trimmedDeliveryId);
        buf.settlement = 'cancelled_pre_exec';
        buf.executed = false;
        buf.outcome = 'aborted';
        buf.reasonCode = 'delivery_withdrawn';
        buf.settledAt = now;

        await this.#host.store.mutate((draft) => {
          const latest = draft.workers[worker.sessionId];
          if (!latest) return;
          const stage = latest.stages.find(
            (s) => s.deliveryId === trimmedDeliveryId || s.latestDeliveryId === trimmedDeliveryId
          );
          if (stage) {
            matchedStageVersion = stage.stageVersion;
          }
          draft.workers[worker.sessionId] = {
            ...this.#markWithdrawnStagesOnWorker(latest, [trimmedDeliveryId], now),
            updatedAt: now,
          };
        });
      }

      const updated = this.#host.store.getSnapshot().workers[worker.sessionId];
      if (updated) {
        this.#host.recordObservedWorkers([updated]);
      }

      return Object.freeze({
        sessionId: worker.sessionId,
        deliveryId: trimmedDeliveryId,
        withdrawResult,
        ...(matchedStageVersion !== undefined ? { stageVersion: matchedStageVersion } : {}),
      });
    });
  }

  async setWorkFocus(
    sessionId: string | null,
    requireTurnObservation: boolean
  ): Promise<SetWorkFocusResult> {
    this.#host.assertOpen();
    this.#host.assertNotBackgroundTurn(requireTurnObservation);
    if (sessionId === null) {
      await this.#host.store.mutate((draft) => {
        delete draft.focusedSessionId;
      });
      this.#host.markFocusUpdatedByTurn();
      return Object.freeze({ focusedSessionId: null });
    }

    const worker = await this.requireOwnedWorker(sessionId);
    this.#host.assertWorkerEligibleForTurnOperation({
      worker,
      requireTurnObservation,
    });
    if (getWorkerLifecycleStatus(worker) === 'cancelled') {
      throw new SecretaryError(
        'WORK_CANCELLED',
        `Cannot focus cancelled work "${worker.sessionId}".`
      );
    }

    await this.#host.store.mutate((draft) => {
      draft.focusedSessionId = worker.sessionId;
    });
    this.#host.markFocusUpdatedByTurn();

    return Object.freeze({
      focusedSessionId: worker.sessionId,
      assignmentSeq: worker.assignmentSeq,
      title: worker.title,
    });
  }

  async stopWorkerExecution(
    sessionId: string,
    expectedExecutionId: string,
    requireTurnObservation: boolean,
    guards?: {
      readonly expectedStageVersion?: number;
      readonly expectedRequirementVersion?: number;
    }
  ): Promise<RuntimeStopExecutionResult> {
    this.#host.assertOpen();
    this.#host.assertNotBackgroundTurn(requireTurnObservation);
    const worker = await this.requireOwnedWorker(sessionId);
    this.#host.assertWorkerEligibleForTurnOperation({
      worker,
      requireTurnObservation,
      ...(guards?.expectedRequirementVersion !== undefined
        ? { expectedRequirementVersion: guards.expectedRequirementVersion }
        : {}),
      ...(guards?.expectedStageVersion !== undefined
        ? { expectedStageVersion: guards.expectedStageVersion }
        : {}),
    });

    const trimmedExecId = expectedExecutionId.trim();
    if (
      typeof expectedExecutionId !== 'string' ||
      expectedExecutionId.includes('\0') ||
      trimmedExecId.length === 0
    ) {
      throw new SecretaryError(
        'INVALID_CONFIG',
        'expectedExecutionId must be a non-empty string without NUL bytes.'
      );
    }

    // Refuse weak IDs explicitly.
    const isKnownWeakId =
      trimmedExecId === worker.sessionId ||
      worker.stages.some(
        (s) =>
          s.deliveryId === trimmedExecId ||
          s.latestDeliveryId === trimmedExecId ||
          s.runId === trimmedExecId
      );
    if (isKnownWeakId) {
      return Object.freeze({
        executionId: trimmedExecId,
        stopRequested: false,
        alreadyStopping: false,
        reason: 'execution_mismatch',
      });
    }

    const loaded = this.#openWorkers.get(worker.sessionId);
    if (!loaded || loaded.isUnloaded) {
      return Object.freeze({
        executionId: trimmedExecId,
        stopRequested: false,
        alreadyStopping: false,
        reason: 'session_unloaded',
      });
    }

    return loaded.stopExecution(trimmedExecId);
  }

  createCoordinator(): SecretaryToolCoordinator {
    return {
      delegateWork: async (
        params: DelegateWorkToolParams,
        toolCallId?: string
      ): Promise<DelegateWorkToolResult> => {
        this.#host.assertOpen();
        const originalUserRequest = this.#host.getActiveOriginalUserRequest();
        const slot = this.#host.beginDelegationOrderSlot(toolCallId);

        try {
          const availableRefs = Object.keys(this.#host.workerProfiles);
          const profileRef = params.capabilityProfileRef
            ? validateSafeId('capabilityProfileRef', params.capabilityProfileRef)
            : (this.#host.defaultWorkerProfileRef ??
              (availableRefs.length === 1 ? availableRefs[0] : undefined));

          if (!profileRef) {
            throw new SecretaryError(
              'PROFILE_NOT_FOUND',
              `capabilityProfileRef is required because ${availableRefs.length} profiles are configured (${availableRefs.join(', ') || 'none'}).`
            );
          }
          const profile = this.#host.workerProfiles[profileRef];
          if (!profile) {
            throw new SecretaryError(
              'PROFILE_NOT_AUTHORIZED',
              `Unknown or unauthorized worker capability profile "${profileRef}".`
            );
          }

          const workerSessionId = randomUUID();
          const deliveryId = randomUUID();
          const enableAskUser =
            this.#host.questionConfig.enabled &&
            this.#host.questionConfig.enableForWorkers &&
            profile.allowAskUser !== false;
          const hostOpts = buildWorkerRuntimeHostOptions({
            profileRef,
            profile,
            context: {
              projectId: this.#host.projectId,
              workspace: this.#host.workspace,
              sessionId: workerSessionId,
              mode: 'create',
            },
            magpie: this.#host.workerMagpie,
            ...(enableAskUser
              ? { askUserToolFactory: this.#createWorkerAskUserFactory(workerSessionId) }
              : {}),
          });

          const workerSession = await this.#host.runtime.createSession({
            sessionId: workerSessionId,
            project: { projectId: this.#host.projectId, workspace: this.#host.workspace },
            ...hostOpts,
          });
          this.#openWorkers.set(workerSessionId, workerSession);

          let goal: SessionGoal | undefined;
          const goalMode: 'none' | 'goal' = params.useGoal === true ? 'goal' : 'none';
          try {
            if (goalMode === 'goal') {
              goal = await createWorkerGoal(
                this.#host.getGoalProjectionContext(),
                workerSessionId,
                params.goalText ?? params.taskBrief
              );
            }

            // Preserve trusted in-turn tool call order for assignmentSeq without serializing worker execution.
            if (slot) {
              await slot.waitForPredecessors();
            }

            this.#host.getOrCreatePendingBuffer(workerSessionId, deliveryId);
            let receipt: RuntimeDeliveryReceipt;
            try {
              receipt = await workerSession.deliver(params.taskBrief, { deliveryId });
            } catch (error) {
              this.#host.deletePendingBuffer(deliveryId);
              throw error;
            }

            this.#host.trackDeliveryReceipt(workerSessionId, receipt);

            const now = new Date().toISOString();
            const initialHistory: PersistedRequirementRevision = {
              requirementVersion: 1,
              mode: 'initial',
              changeSummary: params.taskBrief,
              effectiveRequirement: params.taskBrief,
              sourceUserRequest: originalUserRequest,
              ...(slot?.deliveryId !== undefined ? { sourceDeliveryId: slot.deliveryId } : {}),
              recordedAt: now,
            };

            const { assignmentSeq, stage } = await this.#host.store.mutate((draft) => {
              const seq = draft.nextAssignmentSeq;
              draft.nextAssignmentSeq = seq + 1;

              const buf = this.#host.getPendingBuffer(deliveryId);
              const builtStage = buildStageFromBuffer({
                stageVersion: 1,
                requirementVersion: 1,
                stageKind: 'delegate',
                deliveryId,
                originalUserRequest,
                taskBrief: params.taskBrief,
                acceptedAt: receipt.acceptedAt,
                ...(receipt.executionId !== undefined
                  ? { initialExecutionId: receipt.executionId }
                  : {}),
                initialRunId: receipt.runId,
                ...(buf !== undefined ? { buffer: buf } : {}),
              });

              this.#host.recordDelegatedWorkerAndResolveFocus(
                draft,
                workerSessionId,
                params.setFocus
              );

              const hasVerifiedDeliverable =
                builtStage.resultId !== undefined ||
                (builtStage.assistantEntryIds.length > 0 &&
                  builtStage.entryAssociation === 'associated');
              if (
                builtStage.settlement === 'settled' &&
                builtStage.executed === true &&
                builtStage.outcome === 'completed' &&
                hasVerifiedDeliverable
              ) {
                draft.lastCompletedSessionId = workerSessionId;
                draft.lastCompletedAt = builtStage.settledAt ?? now;
              }

              draft.workers[workerSessionId] = {
                sessionId: workerSessionId,
                assignmentSeq: seq,
                title: params.title,
                capabilityProfileRef: profileRef,
                goalMode,
                ...(goal !== undefined ? { goalId: goal.goalId } : {}),
                lifecycleStatus: 'active',
                requirementVersion: 1,
                originalRequirement: params.taskBrief,
                originalUserRequest,
                effectiveRequirement: params.taskBrief,
                deferredExecution: false,
                requirementHistory: [initialHistory],
                createdAt: now,
                updatedAt: now,
                currentStageVersion: 1,
                stages: [builtStage],
              };

              return { assignmentSeq: seq, stage: builtStage };
            });

            const committedWorker = this.#host.store.getSnapshot().workers[workerSessionId];
            if (committedWorker) {
              this.#host.recordObservedWorkers([committedWorker]);
            }

            return {
              sessionId: workerSessionId,
              assignmentSeq,
              title: params.title,
              capabilityProfileRef: profileRef,
              requirementVersion: 1,
              stageVersion: 1,
              deliveryId,
              ...(stage.executionId !== undefined ? { executionId: stage.executionId } : {}),
              initialStatus: receipt.initialStatus,
              goalMode,
              ...(goal !== undefined ? { goalId: goal.goalId } : {}),
              acceptedAt: receipt.acceptedAt,
            };
          } catch (error) {
            await workerSession.unload().catch(() => undefined);
            this.#openWorkers.delete(workerSessionId);
            throw error;
          }
        } finally {
          slot?.settle();
        }
      },

      listWorks: async (params: ListWorksToolParams): Promise<ListWorksToolResult> => {
        this.#host.assertOpen();
        const limit = params.limit ?? 10;
        const listOrder = params.sortBy ?? 'priority';
        const includeCancelled = params.includeCancelled ?? true;

        const storeSnap = this.#host.store.getSnapshot();
        const rawWorkers = Object.values(storeSnap.workers);
        const summaries = await Promise.all(rawWorkers.map((w) => this.buildWorkerSummary(w)));

        let filtered = summaries;
        if (!includeCancelled) {
          filtered = filtered.filter((item) => item.lifecycleStatus !== 'cancelled');
        }
        if (params.lifecycleStatus !== undefined) {
          filtered = filtered.filter((item) => item.lifecycleStatus === params.lifecycleStatus);
        }
        const sorted = sortWorkerSummaries(filtered, listOrder);
        const q = params.query?.toLowerCase();
        const matched = q
          ? sorted.filter(
              (item) =>
                item.title.toLowerCase().includes(q) ||
                item.originalRequirement.toLowerCase().includes(q) ||
                item.effectiveRequirement.toLowerCase().includes(q) ||
                item.originalUserRequest.toLowerCase().includes(q) ||
                item.sessionId.toLowerCase().includes(q) ||
                String(item.assignmentSeq) === q ||
                `#${item.assignmentSeq}` === q
            )
          : sorted;

        const returnedItems = matched.slice(0, limit);
        const returnedRecords = returnedItems
          .map((item) => storeSnap.workers[item.sessionId])
          .filter((w): w is PersistedManagedWorkerRecord => w !== undefined);
        this.#host.recordObservedWorkers(returnedRecords);

        return {
          totalManaged: summaries.length,
          ...(storeSnap.focusedSessionId !== undefined
            ? { focusedSessionId: storeSnap.focusedSessionId }
            : {}),
          ...(storeSnap.lastCompletedSessionId !== undefined
            ? { lastCompletedSessionId: storeSnap.lastCompletedSessionId }
            : {}),
          ...(storeSnap.lastCompletedAt !== undefined
            ? { lastCompletedAt: storeSnap.lastCompletedAt }
            : {}),
          listOrder,
          availableProfileRefs: Object.keys(this.#host.workerProfiles),
          items: returnedItems,
        };
      },

      getWorkStatus: async (sessionId: string): Promise<SecretaryWorkerSummary> => {
        this.#host.assertOpen();
        const worker = await this.requireOwnedWorker(sessionId);
        this.#host.recordObservedWorkers([worker]);
        return this.buildWorkerSummary(worker);
      },

      readWorkResult: async (
        sessionId: string,
        options?: ReadWorkResultOptions
      ): Promise<SecretaryWorkResultView> => {
        this.#host.assertOpen();
        const worker = await this.requireOwnedWorker(sessionId);
        this.#host.recordObservedWorkers([worker]);
        const result = await this.resolveWorkResult(worker, options);
        this.#host.markUntrustedExternalContentIfForeground(
          hasUntrustedWorkerResultPayload(result)
        );
        return result;
      },

      continueWork: async (params: ContinueWorkToolParams): Promise<ContinueWorkToolResult> => {
        this.#host.assertOpen();
        const originalUserRequest = this.#host.getActiveOriginalUserRequest();
        const initialWorker = await this.requireOwnedWorker(params.sessionId);

        return this.withWorkerLock(initialWorker.sessionId, async () => {
          const worker = await this.requireOwnedWorker(initialWorker.sessionId);
          this.#host.assertWorkerEligibleForTurnOperation({
            worker,
            requireTurnObservation: true,
            ...(params.expectedRequirementVersion !== undefined
              ? { expectedRequirementVersion: params.expectedRequirementVersion }
              : {}),
            ...(params.expectedStageVersion !== undefined
              ? { expectedStageVersion: params.expectedStageVersion }
              : {}),
          });

          const lifecycle = getWorkerLifecycleStatus(worker);
          if (lifecycle === 'cancelled') {
            throw new SecretaryError(
              'WORK_CANCELLED',
              `Worker "${worker.sessionId}" is cancelled and cannot be continued.`
            );
          }
          if (lifecycle === 'paused') {
            throw new SecretaryError(
              'WORK_PAUSED',
              `Worker "${worker.sessionId}" is paused; resume it with resume_work before continuing.`
            );
          }

          if (this.#unreconciledStageErrors.has(worker.sessionId)) {
            throw new SecretaryError(
              'STAGE_CONFLICT',
              `Worker "${worker.sessionId}" has an unreconciled persistence failure after Runtime acceptance; close and reopen to reconcile before continuing.`
            );
          }

          const runtimeSummary = await this.#host.runtime.getSession({
            projectId: this.#host.projectId,
            sessionId: worker.sessionId,
            workspace: this.#host.workspace,
          });
          if (runtimeSummary?.status === 'interrupted') {
            throw new SecretaryError(
              'SESSION_INTERRUPTED',
              `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution before continuing.`
            );
          }

          const workerSession = await this.ensureWorkerLoaded(worker);
          if (workerSession.status === 'interrupted') {
            throw new SecretaryError(
              'SESSION_INTERRUPTED',
              `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution before continuing.`
            );
          }

          let nextGoalMode = worker.goalMode;
          let nextGoalId = worker.goalId;
          if (params.useGoal === true) {
            const ensured = await ensureWorkerGoalForContinue(
              this.#host.getGoalProjectionContext(),
              worker,
              params.goalText ?? params.instruction
            );
            nextGoalMode = ensured.goalMode;
            nextGoalId = ensured.goalId;
          }

          const phaseMode = params.phaseMode ?? 'new_stage';
          const reqVer = getWorkerRequirementVersion(worker);
          const continuesStageVersion =
            phaseMode === 'existing_stage' && worker.currentStageVersion > 0
              ? worker.currentStageVersion
              : undefined;

          this.#host.clearPendingAutoContinuation(worker.sessionId);
          const deliveryId = randomUUID();
          this.#host.getOrCreatePendingBuffer(worker.sessionId, deliveryId);
          let receipt: RuntimeDeliveryReceipt;
          try {
            receipt = await workerSession.deliver(params.instruction, { deliveryId });
          } catch (error) {
            this.#host.deletePendingBuffer(deliveryId);
            throw error;
          }

          this.#host.trackDeliveryReceipt(worker.sessionId, receipt);

          let stage: PersistedWorkerStageRecord;
          try {
            stage = await this.#host.store.mutate((draft) => {
              const latestWorker = draft.workers[worker.sessionId];
              if (!latestWorker) {
                throw new SecretaryError(
                  'STORE_CORRUPT',
                  `Worker "${worker.sessionId}" missing during continueWork commit.`
                );
              }
              const stageVer = latestWorker.currentStageVersion + 1;
              const buf = this.#host.getPendingBuffer(deliveryId);
              const builtStage = buildStageFromBuffer({
                stageVersion: stageVer,
                requirementVersion: reqVer,
                stageKind: 'continue',
                ...(continuesStageVersion !== undefined ? { continuesStageVersion } : {}),
                deliveryId,
                originalUserRequest,
                taskBrief: params.instruction,
                acceptedAt: receipt.acceptedAt,
                ...(receipt.executionId !== undefined
                  ? { initialExecutionId: receipt.executionId }
                  : {}),
                initialRunId: receipt.runId,
                ...(buf !== undefined ? { buffer: buf } : {}),
              });
              if (params.setFocus !== false) {
                draft.focusedSessionId = worker.sessionId;
                this.#host.markFocusUpdatedByTurn();
              }
              const nowIso = new Date().toISOString();
              invalidateWorkerOpenItemsInDraft(draft, worker.sessionId, 'work_continued', nowIso);
              const copy = { ...latestWorker };
              delete copy.pendingAnswerInstruction;
              draft.workers[worker.sessionId] = {
                ...copy,
                goalMode: nextGoalMode,
                ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
                updatedAt: nowIso,
                currentStageVersion: stageVer,
                stages: appendBoundedStage(latestWorker.stages, builtStage),
              };
              return builtStage;
            });
          } catch (storeError) {
            this.#unreconciledStageErrors.set(worker.sessionId, {
              deliveryId,
              stageVersion: worker.currentStageVersion + 1,
              reason:
                'Secretary persistence failed after Runtime accepted continuation; outcome cannot be verified without reopening.',
            });
            throw storeError;
          }
          this.#unreconciledStageErrors.delete(worker.sessionId);

          const updated = this.#host.store.getSnapshot().workers[worker.sessionId];
          if (updated) {
            this.#host.recordObservedWorkers([updated]);
          }

          return {
            sessionId: worker.sessionId,
            assignmentSeq: worker.assignmentSeq,
            title: worker.title,
            capabilityProfileRef: worker.capabilityProfileRef,
            requirementVersion: reqVer,
            stageVersion: stage.stageVersion,
            phaseMode,
            deliveryId,
            ...(stage.executionId !== undefined ? { executionId: stage.executionId } : {}),
            initialStatus: receipt.initialStatus,
            ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
            acceptedAt: receipt.acceptedAt,
          };
        });
      },

      reviseWork: async (params: ReviseWorkToolParams): Promise<ReviseWorkToolResult> => {
        this.#host.assertOpen();
        const originalUserRequest = this.#host.getActiveOriginalUserRequest();
        const initialWorker = await this.requireOwnedWorker(params.sessionId);

        return this.withWorkerLock(initialWorker.sessionId, async () => {
          const worker = await this.requireOwnedWorker(initialWorker.sessionId);
          this.#host.assertWorkerEligibleForTurnOperation({
            worker,
            requireTurnObservation: true,
            ...(params.expectedRequirementVersion !== undefined
              ? { expectedRequirementVersion: params.expectedRequirementVersion }
              : {}),
            ...(params.expectedStageVersion !== undefined
              ? { expectedStageVersion: params.expectedStageVersion }
              : {}),
          });

          const lifecycle = getWorkerLifecycleStatus(worker);
          if (lifecycle === 'cancelled') {
            throw new SecretaryError(
              'WORK_CANCELLED',
              `Worker "${worker.sessionId}" is cancelled and cannot be revised.`
            );
          }
          if (lifecycle === 'paused' && params.dispatch === true) {
            throw new SecretaryError(
              'WORK_PAUSED',
              `Worker "${worker.sessionId}" is paused; omit dispatch or set dispatch=false to record revision without waking, or call resume_work.`
            );
          }
          if (this.#unreconciledStageErrors.has(worker.sessionId)) {
            throw new SecretaryError(
              'STAGE_CONFLICT',
              `Worker "${worker.sessionId}" has an unreconciled persistence failure; reopen before revising.`
            );
          }

          this.assertProfileAuthorized(worker.capabilityProfileRef);

          const runtimeSummary = await this.#host.runtime.getSession({
            projectId: this.#host.projectId,
            sessionId: worker.sessionId,
            workspace: this.#host.workspace,
          });
          if (runtimeSummary?.status === 'interrupted') {
            throw new SecretaryError(
              'SESSION_INTERRUPTED',
              `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution before revising.`
            );
          }

          const prevReqVer = getWorkerRequirementVersion(worker);
          const nextReqVer = prevReqVer + 1;
          const prevEffective = getWorkerEffectiveRequirement(worker);
          const nextEffective =
            params.mode === 'append'
              ? computeAppendedRequirement(prevEffective, params.instruction)
              : computeReplacedRequirement(params.updatedRequirement ?? '');

          const shouldDispatch = lifecycle === 'active' && params.dispatch !== false;

          // When dispatching, load worker session and check interruption BEFORE any Goal mutation or stop/withdraw.
          let workerSession: RuntimeSession | undefined;
          if (shouldDispatch) {
            workerSession = await this.ensureWorkerLoaded(worker);
            if (workerSession.status === 'interrupted') {
              throw new SecretaryError(
                'SESSION_INTERRUPTED',
                `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution.`
              );
            }
          }

          // Update or create Goal projection BEFORE stopping old execution so Goal failures never damage running state.
          const targetGoalText = params.goalText ?? nextEffective;
          const { goalId: nextGoalId, updatedGoalRevision } = await syncWorkerGoalForRevision(
            this.#host.getGoalProjectionContext(),
            worker,
            { shouldDispatch, targetGoalText }
          );

          const { stopResult, withdrawnDeliveryIds } =
            await this.#stopAndWithdrawOldWorkerWork(worker);

          const now = new Date().toISOString();
          const sourceDeliveryId = this.#host.getActiveForegroundDeliveryId();
          const revRecord: PersistedRequirementRevision = {
            requirementVersion: nextReqVer,
            mode: params.mode,
            changeSummary: params.instruction,
            effectiveRequirement: nextEffective,
            sourceUserRequest: originalUserRequest,
            ...(sourceDeliveryId !== undefined ? { sourceDeliveryId } : {}),
            recordedAt: now,
          };

          if (!shouldDispatch) {
            await this.#host.store.mutate((draft) => {
              const latest = draft.workers[worker.sessionId];
              if (!latest) {
                throw new SecretaryError('STORE_CORRUPT', `Worker "${worker.sessionId}" missing.`);
              }
              const withWithdrawn = this.#markWithdrawnStagesOnWorker(
                latest,
                withdrawnDeliveryIds,
                now
              );
              const existingHistory = getWorkerRequirementHistory(withWithdrawn);
              if (params.setFocus !== false) {
                draft.focusedSessionId = worker.sessionId;
                this.#host.markFocusUpdatedByTurn();
              }
              invalidateWorkerOpenItemsInDraft(
                draft,
                worker.sessionId,
                'requirement_revised_deferred',
                now
              );
              const copy = { ...withWithdrawn };
              delete copy.pendingAnswerInstruction;
              draft.workers[worker.sessionId] = {
                ...copy,
                ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
                requirementVersion: nextReqVer,
                originalRequirement: getWorkerOriginalRequirement(withWithdrawn),
                originalUserRequest: getWorkerOriginalUserRequest(withWithdrawn),
                effectiveRequirement: nextEffective,
                deferredExecution: true,
                requirementHistory: appendBoundedRequirementHistory(existingHistory, revRecord),
                updatedAt: now,
              };
              this.#host.runFollowUpSyncPropagation(draft, now);
            });
            this.#host.onFollowUpWorkerOrStoreChanged();

            const updated = this.#host.store.getSnapshot().workers[worker.sessionId];
            if (updated) {
              this.#host.recordObservedWorkers([updated]);
            }

            return {
              sessionId: worker.sessionId,
              assignmentSeq: worker.assignmentSeq,
              title: worker.title,
              mode: params.mode,
              lifecycleStatus: lifecycle,
              requirementVersion: nextReqVer,
              effectiveRequirement: nextEffective,
              stageVersion: worker.currentStageVersion,
              dispatched: false,
              deferredExecution: true,
              ...(stopResult?.stopRequested && stopResult.executionId
                ? { stoppedPriorExecutionId: stopResult.executionId }
                : {}),
              withdrawnDeliveryIds: Object.freeze(withdrawnDeliveryIds),
              ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
              ...(updatedGoalRevision !== undefined ? { goalRevision: updatedGoalRevision } : {}),
              acceptedAt: now,
            };
          }

          if (!workerSession) {
            workerSession = await this.ensureWorkerLoaded(worker);
          }

          const dispatchBrief = buildRevisionDispatchBrief({
            requirementVersion: nextReqVer,
            mode: params.mode,
            instruction: params.instruction,
            effectiveRequirement: nextEffective,
          });

          const deliveryId = randomUUID();
          this.#host.getOrCreatePendingBuffer(worker.sessionId, deliveryId);
          let receipt: RuntimeDeliveryReceipt;
          try {
            receipt = await workerSession.deliver(dispatchBrief, { deliveryId });
          } catch (error) {
            this.#host.deletePendingBuffer(deliveryId);
            throw error;
          }
          this.#host.trackDeliveryReceipt(worker.sessionId, receipt);

          let committedStage: PersistedWorkerStageRecord;
          try {
            committedStage = await this.#host.store.mutate((draft) => {
              const latest = draft.workers[worker.sessionId];
              if (!latest) {
                throw new SecretaryError('STORE_CORRUPT', `Worker "${worker.sessionId}" missing.`);
              }
              const withWithdrawn = this.#markWithdrawnStagesOnWorker(
                latest,
                withdrawnDeliveryIds,
                now
              );
              const existingHistory = getWorkerRequirementHistory(withWithdrawn);
              const stageVer = withWithdrawn.currentStageVersion + 1;
              const buf = this.#host.getPendingBuffer(deliveryId);
              const builtStage = buildStageFromBuffer({
                stageVersion: stageVer,
                requirementVersion: nextReqVer,
                stageKind: 'revise',
                deliveryId,
                originalUserRequest,
                taskBrief: dispatchBrief,
                acceptedAt: receipt.acceptedAt,
                ...(receipt.executionId !== undefined
                  ? { initialExecutionId: receipt.executionId }
                  : {}),
                initialRunId: receipt.runId,
                ...(buf !== undefined ? { buffer: buf } : {}),
              });
              if (params.setFocus !== false) {
                draft.focusedSessionId = worker.sessionId;
                this.#host.markFocusUpdatedByTurn();
              }
              invalidateWorkerOpenItemsInDraft(draft, worker.sessionId, 'requirement_revised', now);
              const copy = { ...withWithdrawn };
              delete copy.pendingAnswerInstruction;
              draft.workers[worker.sessionId] = {
                ...copy,
                ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
                requirementVersion: nextReqVer,
                originalRequirement: getWorkerOriginalRequirement(withWithdrawn),
                originalUserRequest: getWorkerOriginalUserRequest(withWithdrawn),
                effectiveRequirement: nextEffective,
                deferredExecution: false,
                requirementHistory: appendBoundedRequirementHistory(existingHistory, revRecord),
                updatedAt: now,
                currentStageVersion: stageVer,
                stages: appendBoundedStage(withWithdrawn.stages, builtStage),
              };
              this.#host.runFollowUpSyncPropagation(draft, now);
              return builtStage;
            });
            this.#host.onFollowUpWorkerOrStoreChanged();
          } catch (storeError) {
            this.#unreconciledStageErrors.set(worker.sessionId, {
              deliveryId,
              stageVersion: worker.currentStageVersion + 1,
              reason:
                'Secretary persistence failed after Runtime accepted revision dispatch; reopen to reconcile.',
            });
            throw storeError;
          }
          this.#unreconciledStageErrors.delete(worker.sessionId);

          const updated = this.#host.store.getSnapshot().workers[worker.sessionId];
          if (updated) {
            this.#host.recordObservedWorkers([updated]);
          }

          return {
            sessionId: worker.sessionId,
            assignmentSeq: worker.assignmentSeq,
            title: worker.title,
            mode: params.mode,
            lifecycleStatus: 'active',
            requirementVersion: nextReqVer,
            effectiveRequirement: nextEffective,
            stageVersion: committedStage.stageVersion,
            dispatched: true,
            deferredExecution: false,
            deliveryId,
            ...(committedStage.executionId !== undefined
              ? { executionId: committedStage.executionId }
              : {}),
            initialStatus: receipt.initialStatus,
            ...(stopResult?.stopRequested && stopResult.executionId
              ? { stoppedPriorExecutionId: stopResult.executionId }
              : {}),
            withdrawnDeliveryIds: Object.freeze(withdrawnDeliveryIds),
            ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
            ...(updatedGoalRevision !== undefined ? { goalRevision: updatedGoalRevision } : {}),
            acceptedAt: receipt.acceptedAt,
          };
        });
      },

      retryWork: async (params: RetryWorkToolParams): Promise<RetryWorkToolResult> => {
        this.#host.assertOpen();
        const originalUserRequest = this.#host.getActiveOriginalUserRequest();
        const initialWorker = await this.requireOwnedWorker(params.sessionId);

        return this.withWorkerLock(initialWorker.sessionId, async () => {
          const worker = await this.requireOwnedWorker(initialWorker.sessionId);
          this.#host.assertWorkerEligibleForTurnOperation({
            worker,
            requireTurnObservation: true,
            ...(params.expectedRequirementVersion !== undefined
              ? { expectedRequirementVersion: params.expectedRequirementVersion }
              : {}),
            ...(params.expectedStageVersion !== undefined
              ? { expectedStageVersion: params.expectedStageVersion }
              : {}),
          });

          const lifecycle = getWorkerLifecycleStatus(worker);
          if (lifecycle === 'cancelled') {
            throw new SecretaryError(
              'WORK_CANCELLED',
              `Worker "${worker.sessionId}" is cancelled and cannot be retried.`
            );
          }
          if (lifecycle === 'paused') {
            throw new SecretaryError(
              'WORK_PAUSED',
              `Worker "${worker.sessionId}" is paused; resume it with resume_work before retrying.`
            );
          }
          if (this.#unreconciledStageErrors.has(worker.sessionId)) {
            throw new SecretaryError(
              'STAGE_CONFLICT',
              `Worker "${worker.sessionId}" has an unreconciled persistence error; reopen before retrying.`
            );
          }

          this.assertProfileAuthorized(worker.capabilityProfileRef);

          const runtimeSummary = await this.#host.runtime.getSession({
            projectId: this.#host.projectId,
            sessionId: worker.sessionId,
            workspace: this.#host.workspace,
          });
          if (runtimeSummary?.status === 'interrupted') {
            throw new SecretaryError(
              'SESSION_INTERRUPTED',
              `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution before retrying.`
            );
          }

          const currentStage = getCurrentStage(worker);
          if (currentStage?.settlement === 'pending' && params.replaceActive !== true) {
            throw new SecretaryError(
              'STAGE_CONFLICT',
              `Worker "${worker.sessionId}" currently has pending stage v${currentStage.stageVersion}; stop it first or pass replaceActive=true.`
            );
          }

          // Load and verify worker session BEFORE any Goal transition or stop/withdraw side effect.
          const workerSession = await this.ensureWorkerLoaded(worker);
          if (workerSession.status === 'interrupted') {
            throw new SecretaryError(
              'SESSION_INTERRUPTED',
              `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution.`
            );
          }

          const reqVer = getWorkerRequirementVersion(worker);
          const effectiveRequirement = getWorkerEffectiveRequirement(worker);

          const { goalId: nextGoalId } = await syncWorkerGoalForRetry(
            this.#host.getGoalProjectionContext(),
            worker,
            effectiveRequirement
          );

          let withdrawnDeliveryIds: string[] = [];
          if (params.replaceActive === true) {
            const stopped = await this.#stopAndWithdrawOldWorkerWork(worker);
            withdrawnDeliveryIds = stopped.withdrawnDeliveryIds;
          }

          const retryBrief = buildRetryDispatchBrief({
            requirementVersion: reqVer,
            effectiveRequirement,
            ...(params.note !== undefined ? { note: params.note } : {}),
          });

          const deliveryId = randomUUID();
          this.#host.getOrCreatePendingBuffer(worker.sessionId, deliveryId);
          let receipt: RuntimeDeliveryReceipt;
          try {
            receipt = await workerSession.deliver(retryBrief, { deliveryId });
          } catch (error) {
            this.#host.deletePendingBuffer(deliveryId);
            throw error;
          }
          this.#host.trackDeliveryReceipt(worker.sessionId, receipt);

          const now = new Date().toISOString();
          let committedStage: PersistedWorkerStageRecord;
          try {
            committedStage = await this.#host.store.mutate((draft) => {
              const latest = draft.workers[worker.sessionId];
              if (!latest) {
                throw new SecretaryError('STORE_CORRUPT', `Worker "${worker.sessionId}" missing.`);
              }
              const withWithdrawn = this.#markWithdrawnStagesOnWorker(
                latest,
                withdrawnDeliveryIds,
                now
              );
              const stageVer = withWithdrawn.currentStageVersion + 1;
              const buf = this.#host.getPendingBuffer(deliveryId);
              const builtStage = buildStageFromBuffer({
                stageVersion: stageVer,
                requirementVersion: reqVer,
                stageKind: 'retry',
                deliveryId,
                originalUserRequest,
                taskBrief: retryBrief,
                acceptedAt: receipt.acceptedAt,
                ...(receipt.executionId !== undefined
                  ? { initialExecutionId: receipt.executionId }
                  : {}),
                initialRunId: receipt.runId,
                ...(buf !== undefined ? { buffer: buf } : {}),
              });
              if (params.setFocus !== false) {
                draft.focusedSessionId = worker.sessionId;
                this.#host.markFocusUpdatedByTurn();
              }
              invalidateWorkerOpenItemsInDraft(draft, worker.sessionId, 'work_retried', now);
              const copy = { ...withWithdrawn };
              delete copy.pendingAnswerInstruction;
              draft.workers[worker.sessionId] = {
                ...copy,
                ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
                deferredExecution: false,
                updatedAt: now,
                currentStageVersion: stageVer,
                stages: appendBoundedStage(withWithdrawn.stages, builtStage),
              };
              this.#host.runFollowUpSyncPropagation(draft, now);
              return builtStage;
            });
            this.#host.onFollowUpWorkerOrStoreChanged();
          } catch (storeError) {
            this.#unreconciledStageErrors.set(worker.sessionId, {
              deliveryId,
              stageVersion: worker.currentStageVersion + 1,
              reason:
                'Secretary persistence failed after Runtime accepted retry dispatch; reopen to reconcile.',
            });
            throw storeError;
          }
          this.#unreconciledStageErrors.delete(worker.sessionId);

          const updated = this.#host.store.getSnapshot().workers[worker.sessionId];
          if (updated) {
            this.#host.recordObservedWorkers([updated]);
          }

          return {
            sessionId: worker.sessionId,
            assignmentSeq: worker.assignmentSeq,
            title: worker.title,
            requirementVersion: reqVer,
            effectiveRequirement,
            stageVersion: committedStage.stageVersion,
            deliveryId,
            ...(committedStage.executionId !== undefined
              ? { executionId: committedStage.executionId }
              : {}),
            initialStatus: receipt.initialStatus,
            withdrawnDeliveryIds: Object.freeze(withdrawnDeliveryIds),
            ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
            acceptedAt: receipt.acceptedAt,
          };
        });
      },

      pauseWork: (options) => this.pauseWork(options, true),
      resumeWork: (options) => this.resumeWork(options, true),
      cancelWork: (options) => this.cancelWork(options, true),
      withdrawWorkDelivery: (sessionId, deliveryId) =>
        this.withdrawWorkDelivery(sessionId, deliveryId, true),
      stopWorkerExecution: (sessionId, expectedExecutionId, guards) =>
        this.stopWorkerExecution(sessionId, expectedExecutionId, true, guards),
      setWorkFocus: (sessionId) => this.setWorkFocus(sessionId, true),
    };
  }
}
