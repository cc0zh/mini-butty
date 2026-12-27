import type { RuntimeEvent, SessionRuntime, TransientContextItem } from '@mini-butty/runtime';
import { SecretaryError } from './errors.js';
import {
  buildBoundedFollowUpsContext,
  type FollowUpHostAdapter,
  type ResolvedFollowUpConfig,
} from './followUps/config.js';
import {
  buildFollowUpSummary,
  type FollowUpPropagationDraft,
  propagateStaleAndBlockedInDraft,
} from './followUps/dependencies.js';
import {
  type FollowUpDispatchDeps,
  handleTargetWorkerSettled,
  runEvaluatePass,
} from './followUps/dispatch.js';
import {
  cancelFollowUpRecord,
  createFollowUpRecord,
  type FollowUpMutationDeps,
  getFollowUpRecord,
  listFollowUpRecords,
  updateFollowUpRecord,
} from './followUps/mutations.js';
import { reconcileFollowUpsOnOpenState } from './followUps/openReconcile.js';
import {
  FollowUpReviewOrchestrator,
  type RecordReviewerVerdictParams,
} from './followUps/review.js';
import type { FollowUpToolCoordinator } from './followUps/tools.js';
import type { SerializedSecretaryStore } from './storage.js';
import type {
  CancelFollowUpOptions,
  CancelFollowUpResult,
  ListFollowUpsOptions,
  PersistedFollowUpRecord,
  PersistedManagedWorkerRecord,
  ReadWorkResultOptions,
  SecretaryFollowUpReviewVerdict,
  SecretaryFollowUpSummary,
  SecretaryWorkResultView,
  WorkerProfileRegistry,
} from './types.js';

export {
  buildBoundedFollowUpsContext,
  buildCandidateRef,
  computeCandidateFingerprint,
  DEFAULT_MAX_ACTIVE_FOLLOW_UPS,
  DEFAULT_MAX_REWORK_ROUNDS,
  extractSubstantiveDeliverableText,
  FOLLOW_UPS_CONTEXT_LABEL,
  type FollowUpHostAdapter,
  MAX_FOLLOW_UP_DEPENDS_ON,
  MAX_FOLLOW_UPS_INDEX_CHARS,
  MAX_FOLLOW_UPS_INDEX_ITEMS,
  MAX_REVIEW_CRITERIA_CHARS,
  MAX_REVIEW_ISSUE_CHARS,
  MAX_REVIEW_ISSUES,
  MAX_REVIEW_SUMMARY_CHARS,
  MAX_SOURCE_INPUT_CHARS,
  MAX_TOTAL_INPUT_CHARS,
  type ResolvedFollowUpConfig,
  resolveFollowUpConfig,
  type TurnObservedFollowUpSnapshot,
  toTurnObservedFollowUpSnapshot,
} from './followUps/config.js';
export {
  detectFollowUpCycle,
  type EvaluatedDependencyResult,
  evaluateFollowUpDependency,
} from './followUps/dependencies.js';
export { buildFollowUpDispatchBrief } from './followUps/dispatch.js';
export { buildReviewerBrief, buildReworkDispatchBrief } from './followUps/review.js';
export {
  createFollowUpTools,
  createSubmitReviewVerdictTool,
  type FollowUpCreateParams,
  type FollowUpDependencyInput,
  type FollowUpReviewInput,
  type FollowUpToolCoordinator,
  type FollowUpUpdateParams,
} from './followUps/tools.js';

export class FollowUpManager {
  readonly #host: FollowUpHostAdapter;
  readonly #config: ResolvedFollowUpConfig;
  readonly #preOpenReconcile: boolean;
  readonly #review: FollowUpReviewOrchestrator;
  readonly #dispatchDeps: FollowUpDispatchDeps;
  readonly #mutationDeps: FollowUpMutationDeps;
  #evalTimer: ReturnType<typeof setImmediate> | undefined;
  #evalTail: Promise<void> = Promise.resolve();
  #evalQueued = false;

  constructor(
    host: FollowUpHostAdapter,
    config: ResolvedFollowUpConfig,
    options?: { readonly preOpenReconcile?: boolean }
  ) {
    this.#host = host;
    this.#config = config;
    this.#preOpenReconcile = options?.preOpenReconcile === true;

    this.#review = new FollowUpReviewOrchestrator({
      enabled: config.enabled,
      projectId: host.projectId,
      workspace: host.workspace,
      store: host.store,
      runtime: host.runtime,
      workerProfiles: host.workerProfiles,
      proactiveEnabled: host.proactiveEnabled,
      isClosed: () => host.isClosed(),
      ensureWorkerLoaded: (worker) => host.ensureWorkerLoaded(worker),
      withWorkerLock: (sessionId, fn) => host.withWorkerLock(sessionId, fn),
      resolveWorkResult: (worker, opts) => host.resolveWorkResult(worker, opts),
      clearAutoContinuationPending: (sessionId) => host.clearAutoContinuationPending(sessionId),
      trackWorkerDeliveryReceipt: (sessionId, receipt) =>
        host.trackWorkerDeliveryReceipt(sessionId, receipt),
      deliverWorkerBrief: (params) => host.deliverWorkerBrief(params),
      createReviewerSession: (params) => host.createReviewerSession(params),
      getProfileSecretValues: (profileRef) => host.getProfileSecretValues(profileRef),
      scheduleBackgroundWakeup: () => host.scheduleBackgroundWakeup(),
      scheduleEvaluation: () => this.scheduleEvaluation(),
    });

    this.#dispatchDeps = {
      store: host.store,
      workerProfiles: host.workerProfiles,
      ...(host.defaultWorkerProfileRef !== undefined
        ? { defaultWorkerProfileRef: host.defaultWorkerProfileRef }
        : {}),
      proactiveEnabled: host.proactiveEnabled,
      preOpenReconcile: this.#preOpenReconcile,
      isClosed: () => host.isClosed(),
      ensureWorkerLoaded: (worker) => host.ensureWorkerLoaded(worker),
      withWorkerLock: (sessionId, fn) => host.withWorkerLock(sessionId, fn),
      resolveWorkResult: (worker, opts) => host.resolveWorkResult(worker, opts),
      isAutoContinuationPending: (sessionId) => host.isAutoContinuationPending(sessionId),
      trackWorkerDeliveryReceipt: (sessionId, receipt) =>
        host.trackWorkerDeliveryReceipt(sessionId, receipt),
      createAndRegisterWorkerSession: (params) => host.createAndRegisterWorkerSession(params),
      deliverWorkerBrief: (params) => host.deliverWorkerBrief(params),
      getProfileSecretValues: (profileRef) => host.getProfileSecretValues(profileRef),
      scheduleBackgroundWakeup: () => host.scheduleBackgroundWakeup(),
      scheduleEvaluation: () => this.scheduleEvaluation(),
      startIndependentReview: (params) => this.#review.startIndependentReview(params),
    };

    this.#mutationDeps = {
      config,
      store: host.store,
      workerProfiles: host.workerProfiles,
      ...(host.defaultWorkerProfileRef !== undefined
        ? { defaultWorkerProfileRef: host.defaultWorkerProfileRef }
        : {}),
      proactiveEnabled: host.proactiveEnabled,
      isBackgroundTurn: () => host.isBackgroundTurn(),
      getActiveUserRequest: () => host.getActiveUserRequest(),
      getObservedFollowUpsMap: () => host.getObservedFollowUpsMap(),
      recordObservedFollowUps: (items) => host.recordObservedFollowUps(items),
      requireOwnedWorker: (sessionId) => host.requireOwnedWorker(sessionId),
      resolveWorkResult: (worker, opts) => host.resolveWorkResult(worker, opts),
      isAutoContinuationPending: (sessionId) => host.isAutoContinuationPending(sessionId),
      scheduleBackgroundWakeup: () => host.scheduleBackgroundWakeup(),
      scheduleEvaluation: () => this.scheduleEvaluation(),
      stopAndCloseReviewer: (sessionId, deliveryId) =>
        this.#review.stopAndCloseReviewer(sessionId, deliveryId),
    };
  }

  get enabled(): boolean {
    return this.#config.enabled;
  }

  isActiveReviewerSession(sessionId: string): boolean {
    return this.#review.isActiveReviewerSession(sessionId);
  }

  isWorkerManagedByActiveFollowUp(sessionId: string): boolean {
    if (!this.#config.enabled) {
      return false;
    }
    const followUps = this.#host.store.getSnapshot().followUps ?? [];
    for (const fu of followUps) {
      if (
        fu.status === 'cancelled' ||
        fu.status === 'completed' ||
        fu.status === 'blocked' ||
        fu.stale === true
      ) {
        continue;
      }
      if (fu.targetSessionId === sessionId) {
        return true;
      }
      if (fu.dependsOn.some((d) => d.kind === 'work' && d.sessionId === sessionId)) {
        return true;
      }
    }
    return false;
  }

  buildTransientContext(): TransientContextItem | undefined {
    if (!this.#config.enabled) {
      return undefined;
    }
    return buildBoundedFollowUpsContext(this.#host.store.getSnapshot());
  }

  scheduleEvaluation(): void {
    if (!this.#config.enabled || this.#host.isClosed()) {
      return;
    }
    this.#evalQueued = true;
    if (this.#evalTimer !== undefined) {
      return;
    }
    this.#evalTimer = setImmediate(() => {
      this.#evalTimer = undefined;
      void this.runEvaluationNow();
    });
  }

  runEvaluationNow(): Promise<void> {
    if (!this.#config.enabled || this.#host.isClosed()) {
      return Promise.resolve();
    }
    const run = this.#evalTail.then(async () => {
      if (this.#host.isClosed()) return;
      do {
        this.#evalQueued = false;
        await runEvaluatePass(this.#dispatchDeps);
      } while (this.#evalQueued && !this.#host.isClosed());
    });
    this.#evalTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  onWorkerOrStoreChanged(): void {
    this.scheduleEvaluation();
  }

  rebindTargetStageOnDraft(
    draft: { followUps?: PersistedFollowUpRecord[] },
    params: {
      readonly sessionId: string;
      readonly stageVersion: number;
      readonly deliveryId: string;
      readonly executionId?: string;
      readonly now: string;
    }
  ): void {
    if (!this.#config.enabled || !draft.followUps) {
      return;
    }
    draft.followUps = draft.followUps.map((fu) => {
      if (
        (fu.status === 'dispatched' || fu.status === 'rework_dispatched') &&
        fu.targetSessionId === params.sessionId &&
        !fu.stale
      ) {
        return {
          ...fu,
          targetStageVersion: params.stageVersion,
          targetDeliveryId: params.deliveryId,
          ...(params.executionId !== undefined ? { targetExecutionId: params.executionId } : {}),
          updatedAt: params.now,
        };
      }
      return fu;
    });
  }

  async onWorkerStageSettled(sessionId: string, deliveryId: string): Promise<void> {
    if (!this.#config.enabled || this.#host.isClosed()) {
      return;
    }
    const snap = this.#host.store.getSnapshot();
    const matching = (snap.followUps ?? []).filter(
      (fu) =>
        (fu.status === 'dispatched' || fu.status === 'rework_dispatched') &&
        fu.targetSessionId === sessionId &&
        (fu.targetDeliveryId === deliveryId ||
          snap.workers[sessionId]?.stages.some(
            (s) =>
              s.stageVersion === fu.targetStageVersion &&
              (s.deliveryId === deliveryId || s.latestDeliveryId === deliveryId)
          ))
    );
    for (const fu of matching) {
      await handleTargetWorkerSettled(this.#dispatchDeps, fu.followUpId);
    }
    this.scheduleEvaluation();
  }

  onReviewerRuntimeEvent(event: RuntimeEvent): void {
    this.#review.onReviewerRuntimeEvent(event);
  }

  async recordReviewerVerdict(
    params: RecordReviewerVerdictParams
  ): Promise<{ readonly accepted: true; readonly verdict: SecretaryFollowUpReviewVerdict }> {
    return this.#review.recordReviewerVerdict(params);
  }

  runSyncPropagation(draft: FollowUpPropagationDraft, now: string): boolean {
    return propagateStaleAndBlockedInDraft({
      draft,
      now,
      proactiveEnabled: this.#host.proactiveEnabled,
      secretarySessionId: this.#host.store.getSnapshot().secretarySessionId,
    });
  }

  async buildSummary(fu: PersistedFollowUpRecord): Promise<SecretaryFollowUpSummary> {
    return buildFollowUpSummary({
      followUp: fu,
      store: this.#host.store.getSnapshot(),
      resolveWorkResult: (w, opts) => this.#host.resolveWorkResult(w, opts),
      isAutoContinuationPending: (sid) => this.#host.isAutoContinuationPending(sid),
    });
  }

  async listFollowUps(
    options?: ListFollowUpsOptions
  ): Promise<readonly SecretaryFollowUpSummary[]> {
    return listFollowUpRecords(this.#mutationDeps, options);
  }

  async getFollowUp(followUpId: string): Promise<SecretaryFollowUpSummary | undefined> {
    return getFollowUpRecord(this.#mutationDeps, followUpId);
  }

  createToolCoordinator(): FollowUpToolCoordinator {
    return {
      createFollowUp: (params) => createFollowUpRecord(this.#mutationDeps, params),
      updateFollowUp: (params) => updateFollowUpRecord(this.#mutationDeps, params),
      cancelFollowUp: (options) => this.cancelFollowUp(options, true),
      listFollowUps: async (options) => {
        const items = await this.listFollowUps(options);
        const total = (this.#host.store.getSnapshot().followUps ?? []).length;
        return { total, items };
      },
    };
  }

  async cancelFollowUp(
    options: CancelFollowUpOptions,
    requireTurnObservation: boolean
  ): Promise<CancelFollowUpResult> {
    return cancelFollowUpRecord(this.#mutationDeps, options, requireTurnObservation);
  }

  async reconcileOnOpen(): Promise<void> {
    await reconcileFollowUpsOnOpenState({
      enabled: this.#config.enabled,
      projectId: this.#host.projectId,
      workspace: this.#host.workspace,
      store: this.#host.store,
      runtime: this.#host.runtime,
      proactiveEnabled: this.#host.proactiveEnabled,
      handleTargetWorkerSettled: (followUpId) =>
        handleTargetWorkerSettled(this.#dispatchDeps, followUpId),
      handleReviewerSettled: (params) => this.#review.handleReviewerSettled(params),
    });
  }

  async close(): Promise<void> {
    if (this.#evalTimer !== undefined) {
      clearImmediate(this.#evalTimer);
      this.#evalTimer = undefined;
    }
    await this.#evalTail.catch(() => undefined);
    await this.#review.close();
  }
}

export async function reconcileFollowUpsOnOpen(params: {
  readonly runtime: SessionRuntime;
  readonly store: SerializedSecretaryStore;
  readonly projectId: string;
  readonly workspace: string;
  readonly workerProfiles: WorkerProfileRegistry;
  readonly defaultWorkerProfileRef?: string;
  readonly proactiveEnabled: boolean;
  readonly followUpsConfig: ResolvedFollowUpConfig;
  readonly resolveWorkResult: (
    worker: PersistedManagedWorkerRecord,
    options?: ReadWorkResultOptions
  ) => Promise<SecretaryWorkResultView>;
}): Promise<void> {
  if (!params.followUpsConfig.enabled) {
    return;
  }
  const snap = params.store.getSnapshot();
  if ((snap.followUps?.length ?? 0) === 0) {
    return;
  }

  // Construct a temporary read/reconcile-only FollowUpManager to resolve pending dispatches,
  // settled workers, and settled reviews without dispatching new turns before mainSession opens.
  const adapter: FollowUpHostAdapter = {
    projectId: params.projectId,
    workspace: params.workspace,
    store: params.store,
    runtime: params.runtime,
    workerProfiles: params.workerProfiles,
    ...(params.defaultWorkerProfileRef !== undefined
      ? { defaultWorkerProfileRef: params.defaultWorkerProfileRef }
      : {}),
    proactiveEnabled: params.proactiveEnabled,
    isClosed: () => false,
    isBackgroundTurn: () => false,
    getActiveUserRequest: () => '',
    getObservedFollowUpsMap: () => undefined,
    recordObservedFollowUps: () => undefined,
    requireOwnedWorker: (sid) => {
      const w = params.store.getSnapshot().workers[sid];
      if (!w) throw new SecretaryError('SESSION_NOT_FOUND', `Worker "${sid}" missing.`);
      return Promise.resolve(w);
    },
    ensureWorkerLoaded: () => {
      throw new SecretaryError(
        'DISPATCH_FAILED',
        'Cannot load workers during pre-open reconciliation.'
      );
    },
    withWorkerLock: (_sid, fn) => fn(),
    resolveWorkResult: params.resolveWorkResult,
    isAutoContinuationPending: () => false,
    clearAutoContinuationPending: () => undefined,
    trackWorkerDeliveryReceipt: () => undefined,
    createAndRegisterWorkerSession: () => {
      throw new SecretaryError(
        'DISPATCH_FAILED',
        'Cannot create workers during pre-open reconciliation.'
      );
    },
    deliverWorkerBrief: () => {
      throw new SecretaryError('DISPATCH_FAILED', 'Cannot deliver during pre-open reconciliation.');
    },
    createReviewerSession: () => {
      throw new SecretaryError(
        'DISPATCH_FAILED',
        'Cannot create reviewers during pre-open reconciliation.'
      );
    },
    getProfileSecretValues: () => [],
    scheduleBackgroundWakeup: () => undefined,
  };

  const manager = new FollowUpManager(adapter, params.followUpsConfig, {
    preOpenReconcile: true,
  });
  try {
    await manager.reconcileOnOpen();
  } finally {
    await manager.close();
  }
}
