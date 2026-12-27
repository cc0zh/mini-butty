import { randomUUID } from 'node:crypto';
import type {
  PersistedSessionSummary,
  RuntimeEvent,
  RuntimeSession,
  SessionRuntime,
} from '@mini-butty/runtime';
import { SecretaryError } from '../errors.js';
import {
  buildDeliverySourceRefFromFeedback,
  buildReportFeedbackDedupeKey,
  buildUserDeliveryWithLiveVerification,
  deriveTriggerOutcomeFromStage,
  type ResolvedProactiveFeedbackConfig,
  shouldSuppressOrdinaryReportFeedback,
  summarizeStageVerificationForFeedback,
  validateFeedbackForCurrentStore,
} from '../feedback.js';
import { evaluateQuestionActionability } from '../questions.js';
import { getCurrentStage, mergeToolFailures } from '../reconcile.js';
import {
  getStageRequirementVersion,
  getWorkerLifecycleStatus,
  getWorkerRequirementVersion,
} from '../requirements.js';
import {
  appendBoundedFeedback,
  appendBoundedUserDelivery,
  type SerializedSecretaryStore,
} from '../storage.js';
import type {
  ListUserDeliveriesOptions,
  PersistedFeedbackItem,
  PersistedManagedWorkerRecord,
  PersistedUserDeliveryRecord,
  SecretaryFeedbackOverview,
  SecretaryUserDelivery,
  SecretaryUserDeliveryListener,
  SecretaryUserDeliverySourceRef,
  SecretaryWorkOverview,
  SecretaryWorkResultView,
} from '../types.js';
import type { ActiveBackgroundTurnSnapshot } from './turnPolicy.js';

export interface ProactiveSchedulerHost {
  readonly secretarySessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly store: SerializedSecretaryStore;
  readonly runtime: SessionRuntime;
  readonly mainSession: RuntimeSession;
  readonly proactiveConfig: ResolvedProactiveFeedbackConfig;
  readonly initialUserDeliveryListener?: SecretaryUserDeliveryListener;
  isClosed(): boolean;
  assertOpen(): void;
  getMainSessionSummary(): Promise<PersistedSessionSummary>;
  resolveWorkResult(worker: PersistedManagedWorkerRecord): Promise<SecretaryWorkResultView>;
  consumeSilencedExecution(executionId: string): string | undefined;
  trackPendingPromise(task: Promise<void>): void;
}

export class SecretaryProactiveScheduler {
  readonly #host: ProactiveSchedulerHost;
  readonly #enqueuedFeedbackKeys = new Set<string>();
  readonly #userDeliveryListeners = new Set<SecretaryUserDeliveryListener>();
  #wakeupTimer: ReturnType<typeof setImmediate> | undefined;
  #backgroundDispatchInFlight = false;
  #consecutiveBackgroundFailures = 0;

  constructor(host: ProactiveSchedulerHost) {
    this.#host = host;
    if (host.initialUserDeliveryListener) {
      this.#userDeliveryListeners.add(host.initialUserDeliveryListener);
    }
  }

  resetConsecutiveBackgroundFailures(): void {
    this.#consecutiveBackgroundFailures = 0;
  }

  beginClose(): void {
    if (this.#wakeupTimer !== undefined) {
      clearImmediate(this.#wakeupTimer);
      this.#wakeupTimer = undefined;
    }
  }

  clearOnClose(): void {
    this.beginClose();
    this.#userDeliveryListeners.clear();
    this.#enqueuedFeedbackKeys.clear();
  }

  subscribe(listener: SecretaryUserDeliveryListener): () => void {
    this.#host.assertOpen();
    if (typeof listener !== 'function') {
      throw new SecretaryError('INVALID_CONFIG', 'User delivery listener must be a function.');
    }
    this.#userDeliveryListeners.add(listener);
    return () => {
      this.#userDeliveryListeners.delete(listener);
    };
  }

  emitUserDelivery(record: PersistedUserDeliveryRecord): boolean {
    const view = buildUserDeliveryWithLiveVerification(record, this.#host.store.getSnapshot());
    let presented = false;
    for (const listener of [...this.#userDeliveryListeners]) {
      try {
        const res = listener(view);
        if (res && typeof (res as PromiseLike<void>).then === 'function') {
          void (res as Promise<void>).catch(() => undefined);
        }
        presented = true;
      } catch {
        // Isolate subscriber throw from host execution and sibling subscribers.
      }
    }
    return presented;
  }

  async listUserDeliveries(
    options?: ListUserDeliveriesOptions
  ): Promise<readonly SecretaryUserDelivery[]> {
    this.#host.assertOpen();
    const snap = this.#host.store.getSnapshot();
    const all = (snap.userDeliveries ?? []).map((d) =>
      buildUserDeliveryWithLiveVerification(d, snap)
    );
    const filtered =
      options?.unacknowledgedOnly === true
        ? all.filter((d) => d.deliveryState !== 'acknowledged')
        : all;
    const limit = options?.limit ?? 64;
    return Object.freeze(filtered.slice(Math.max(0, filtered.length - limit)));
  }

  async acknowledgeUserDelivery(userDeliveryId: string): Promise<SecretaryUserDelivery> {
    this.#host.assertOpen();
    if (
      typeof userDeliveryId !== 'string' ||
      userDeliveryId.includes('\0') ||
      userDeliveryId.trim().length === 0
    ) {
      throw new SecretaryError('INVALID_CONFIG', 'userDeliveryId must be a non-empty string.');
    }
    const id = userDeliveryId.trim();
    const updated = await this.#host.store.mutate((draft) => {
      const list = draft.userDeliveries ?? [];
      const idx = list.findIndex((d) => d.userDeliveryId === id);
      if (idx < 0) {
        throw new SecretaryError('DELIVERY_NOT_FOUND', `User delivery "${id}" was not found.`);
      }
      const cur = list[idx];
      if (!cur) {
        throw new SecretaryError('DELIVERY_NOT_FOUND', `User delivery "${id}" was not found.`);
      }
      if (cur.deliveryState === 'acknowledged') {
        return cur;
      }
      const next: PersistedUserDeliveryRecord = {
        ...cur,
        deliveryState: 'acknowledged',
        acknowledgedAt: new Date().toISOString(),
      };
      const nextList = [...list];
      nextList[idx] = next;
      draft.userDeliveries = nextList;
      return next;
    });
    return buildUserDeliveryWithLiveVerification(updated, this.#host.store.getSnapshot());
  }

  async replayUnacknowledgedDeliveries(): Promise<readonly SecretaryUserDelivery[]> {
    this.#host.assertOpen();
    const snap = this.#host.store.getSnapshot();
    const pending = (snap.userDeliveries ?? []).filter((d) => d.deliveryState !== 'acknowledged');
    const replayed: SecretaryUserDelivery[] = [];
    const presentedIds: string[] = [];

    for (const rec of pending) {
      const liveView = buildUserDeliveryWithLiveVerification(rec, this.#host.store.getSnapshot());
      replayed.push(liveView);
      const presented = this.emitUserDelivery(rec);
      if (presented && rec.deliveryState === 'pending_display') {
        presentedIds.push(rec.userDeliveryId);
      }
    }

    if (presentedIds.length > 0) {
      const idSet = new Set(presentedIds);
      const presentedAt = new Date().toISOString();
      await this.#host.store.mutate((draft) => {
        if (!draft.userDeliveries) return;
        draft.userDeliveries = draft.userDeliveries.map((d) =>
          idSet.has(d.userDeliveryId) && d.deliveryState === 'pending_display'
            ? { ...d, deliveryState: 'presented' as const, presentedAt }
            : d
        );
      });
    }

    return Object.freeze(replayed);
  }

  buildFeedbackOverview(overview: SecretaryWorkOverview): SecretaryFeedbackOverview {
    const snap = this.#host.store.getSnapshot();
    const feedbacks = snap.pendingFeedbacks ?? [];
    const questions = (snap.questions ?? []).map((q) => evaluateQuestionActionability(q, snap));
    const deliveries = (snap.userDeliveries ?? []).map((d) =>
      buildUserDeliveryWithLiveVerification(d, snap)
    );
    const uncertainWorkers = overview.workers.filter(
      (w) =>
        w.verificationStatus === 'interrupted' ||
        w.verificationStatus === 'unsettled_unknown' ||
        w.verificationStatus === 'unverified_no_result' ||
        w.verificationStatus === 'failed'
    );
    const completedWorkersCount = overview.workers.filter((w) => w.resultAvailable).length;
    const pendingFeedbacks = feedbacks.filter((f) => f.status === 'pending');
    const processingFeedbackCount = feedbacks.filter((f) => f.status === 'processing').length;
    const failedExhaustedCount = feedbacks.filter((f) => f.status === 'failed_exhausted').length;
    const pendingSecretaryQuestionsCount = questions.filter(
      (q) => q.status === 'pending_secretary' && q.isActionable
    ).length;
    const pendingUserQuestionsCount = questions.filter(
      (q) => q.status === 'pending_user' && q.isActionable
    ).length;
    const pendingDisplayDeliveriesCount = deliveries.filter(
      (d) => d.deliveryState === 'pending_display'
    ).length;
    const presentedUnacknowledgedDeliveriesCount = deliveries.filter(
      (d) => d.deliveryState === 'presented'
    ).length;
    const acknowledgedDeliveriesCount = deliveries.filter(
      (d) => d.deliveryState === 'acknowledged'
    ).length;

    return Object.freeze({
      completedWorkersCount,
      pendingFeedbackCount: pendingFeedbacks.length,
      processingFeedbackCount,
      pendingSecretaryQuestionsCount,
      pendingUserQuestionsCount,
      pendingDisplayDeliveriesCount,
      presentedUnacknowledgedDeliveriesCount,
      acknowledgedDeliveriesCount,
      uncertainCount: uncertainWorkers.length + failedExhaustedCount,
      pendingFeedbacks: Object.freeze(pendingFeedbacks),
      pendingQuestions: Object.freeze(
        questions.filter((q) => q.status === 'pending_secretary' || q.status === 'pending_user')
      ),
      unacknowledgedDeliveries: Object.freeze(
        deliveries.filter((d) => d.deliveryState !== 'acknowledged')
      ),
      uncertainWorkers: Object.freeze(uncertainWorkers),
    });
  }

  async triggerBackgroundProcessing(): Promise<boolean> {
    this.#host.assertOpen();
    if (!this.#host.proactiveConfig.enabled) {
      return false;
    }
    this.#consecutiveBackgroundFailures = 0;
    const snap = this.#host.store.getSnapshot();
    const hasPending = (snap.pendingFeedbacks ?? []).some((f) => f.status === 'pending');
    if (!hasPending) {
      return false;
    }
    this.maybeScheduleBackgroundWakeup();
    return true;
  }

  maybeScheduleBackgroundWakeup(): void {
    if (
      this.#host.isClosed() ||
      !this.#host.proactiveConfig.enabled ||
      this.#wakeupTimer !== undefined ||
      this.#backgroundDispatchInFlight ||
      this.#consecutiveBackgroundFailures >= this.#host.proactiveConfig.maxBackgroundRetries
    ) {
      return;
    }
    if (
      this.#host.mainSession.isUnloaded ||
      this.#host.mainSession.status !== 'idle' ||
      this.#host.mainSession.isBusy ||
      this.#host.mainSession.queueLength > 0
    ) {
      return;
    }
    const snap = this.#host.store.getSnapshot();
    const hasPending = (snap.pendingFeedbacks ?? []).some((fb) => fb.status === 'pending');
    if (!hasPending) {
      return;
    }

    this.#wakeupTimer = setImmediate(() => {
      this.#wakeupTimer = undefined;
      void this.#runScheduledBackgroundWakeup();
    });
  }

  async #runScheduledBackgroundWakeup(): Promise<void> {
    if (
      this.#host.isClosed() ||
      !this.#host.proactiveConfig.enabled ||
      this.#backgroundDispatchInFlight ||
      this.#consecutiveBackgroundFailures >= this.#host.proactiveConfig.maxBackgroundRetries
    ) {
      return;
    }
    if (
      this.#host.mainSession.isUnloaded ||
      this.#host.mainSession.status !== 'idle' ||
      this.#host.mainSession.isBusy ||
      this.#host.mainSession.queueLength > 0
    ) {
      return;
    }

    this.#backgroundDispatchInFlight = true;
    try {
      const mainSummary = await this.#host.getMainSessionSummary().catch(() => undefined);
      if (
        mainSummary?.status !== 'idle' ||
        mainSummary.isBusy ||
        mainSummary.queueLength > 0 ||
        this.#host.isClosed()
      ) {
        return;
      }

      // Re-validate pending feedbacks and prune any superseded ones before waking the LLM.
      let validPendingCount = 0;
      await this.#host.store.mutate((draft) => {
        if (!draft.pendingFeedbacks || draft.pendingFeedbacks.length === 0) {
          return;
        }
        const now = new Date().toISOString();
        let changed = false;
        draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) => {
          if (fb.status !== 'pending') {
            return fb;
          }
          const check = validateFeedbackForCurrentStore(fb, draft);
          if (!check.valid) {
            changed = true;
            return {
              ...fb,
              status: 'superseded' as const,
              invalidationReason: check.reason,
              updatedAt: now,
              resolvedAt: now,
            };
          }
          validPendingCount += 1;
          return fb;
        });
        if (!changed && validPendingCount === 0) {
          return;
        }
      });

      if (
        validPendingCount === 0 ||
        this.#host.isClosed() ||
        this.#host.mainSession.isBusy ||
        this.#host.mainSession.queueLength > 0 ||
        this.#host.mainSession.status !== 'idle'
      ) {
        return;
      }

      await this.#host.mainSession.deliverBackground();
    } catch {
      // Session busy/interrupted/closed — will re-evaluate on next idle/event.
    } finally {
      this.#backgroundDispatchInFlight = false;
    }
  }

  scheduleReportFeedbackEnqueue(sessionId: string, deliveryId: string): void {
    if (this.#host.isClosed() || !this.#host.proactiveConfig.enabled) {
      return;
    }
    const task = (async () => {
      const snap = this.#host.store.getSnapshot();
      const worker = snap.workers[sessionId];
      if (!worker || getWorkerLifecycleStatus(worker) === 'cancelled') {
        return;
      }
      const stage = getCurrentStage(worker);
      if (!stage || stage.deliveryId !== deliveryId || stage.settlement === 'pending') {
        return;
      }
      const reqVer = getWorkerRequirementVersion(worker);
      if (getStageRequirementVersion(stage) !== reqVer) {
        return;
      }

      if (stage.externalWaitRequested === true && stage.outcome === 'completed') {
        this.maybeScheduleBackgroundWakeup();
        return;
      }

      if (
        stage.settlement === 'cancelled_pre_exec' &&
        (getWorkerLifecycleStatus(worker) === 'paused' ||
          stage.reasonCode === 'delivery_withdrawn' ||
          stage.reasonCode === 'EXECUTION_STOPPED')
      ) {
        return;
      }
      if (stage.outcome === 'aborted' && stage.reasonCode === 'EXECUTION_STOPPED') {
        return;
      }

      const triggerOutcome = deriveTriggerOutcomeFromStage(worker);
      if (!triggerOutcome || triggerOutcome === 'question') {
        return;
      }
      if (shouldSuppressOrdinaryReportFeedback(snap, worker, stage, triggerOutcome)) {
        return;
      }

      const dedupeKey = buildReportFeedbackDedupeKey({
        sessionId: worker.sessionId,
        requirementVersion: reqVer,
        stageVersion: stage.stageVersion,
        ...(stage.executionId !== undefined ? { executionId: stage.executionId } : {}),
        deliveryId: stage.deliveryId,
      });
      if (this.#enqueuedFeedbackKeys.has(dedupeKey)) {
        return;
      }
      this.#enqueuedFeedbackKeys.add(dedupeKey);

      const resultView = await this.#host.resolveWorkResult(worker).catch(() => undefined);
      if (this.#host.isClosed()) {
        return;
      }

      const previewText =
        resultView?.goalResult?.claim.summary ??
        (resultView && resultView.messages.length > 0
          ? resultView.messages.map((m) => m.text).join(' ')
          : resultView?.reason);

      const verificationStatus = resultView?.verificationStatus ?? 'unverified_no_result';
      const now = new Date().toISOString();

      const inserted = await this.#host.store.mutate((draft) => {
        const latestWorker = draft.workers[sessionId];
        if (!latestWorker || getWorkerLifecycleStatus(latestWorker) === 'cancelled') {
          return false;
        }
        const latestStage = getCurrentStage(latestWorker);
        if (!latestStage || latestStage.stageVersion !== stage.stageVersion) {
          return false;
        }
        if (getWorkerRequirementVersion(latestWorker) !== reqVer) {
          return false;
        }
        if (
          shouldSuppressOrdinaryReportFeedback(draft, latestWorker, latestStage, triggerOutcome)
        ) {
          return false;
        }
        if ((draft.pendingFeedbacks ?? []).some((f) => f.dedupeKey === dedupeKey)) {
          return false;
        }
        const summaryPreview = summarizeStageVerificationForFeedback({
          worker: latestWorker,
          verificationStatus,
          ...(previewText !== undefined ? { previewText } : {}),
        });
        const item: PersistedFeedbackItem = {
          feedbackId: `fb-${randomUUID()}`,
          dedupeKey,
          kind: 'report',
          sourceSessionId: latestWorker.sessionId,
          assignmentSeq: latestWorker.assignmentSeq,
          title: latestWorker.title,
          requirementVersion: reqVer,
          stageVersion: latestStage.stageVersion,
          deliveryId: latestStage.deliveryId,
          ...(latestStage.executionId !== undefined
            ? { executionId: latestStage.executionId }
            : {}),
          triggerOutcome,
          verificationStatus,
          summaryPreview,
          toolFailures: mergeToolFailures([], latestStage.toolFailures),
          status: 'pending',
          attempts: 0,
          createdAt: now,
          updatedAt: now,
        };
        draft.pendingFeedbacks = appendBoundedFeedback(draft.pendingFeedbacks, item);
        return true;
      });

      if (inserted) {
        this.#consecutiveBackgroundFailures = 0;
        this.maybeScheduleBackgroundWakeup();
      }
    })().catch(() => {
      // Non-fatal; startup reconciliation catches unrecorded stages.
    });

    this.#host.trackPendingPromise(task);
  }

  scheduleBackgroundTurnFinalization(
    bgTurn: ActiveBackgroundTurnSnapshot,
    event: Extract<RuntimeEvent, { type: 'run_settled' }>
  ): void {
    const task = (async () => {
      const execId = event.executionId ?? bgTurn.executionId;
      const now = new Date().toISOString();

      if (event.executed === false) {
        await this.#host.store.mutate((draft) => {
          if (!draft.pendingFeedbacks) return;
          const batchSet = new Set(bgTurn.batchFeedbackIds);
          draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) => {
            if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
              return fb;
            }
            const copy = { ...fb, status: 'pending' as const, updatedAt: now };
            delete copy.processingExecutionId;
            return copy;
          });
        });
        this.maybeScheduleBackgroundWakeup();
        return;
      }

      const silencedReason = execId ? this.#host.consumeSilencedExecution(execId) : undefined;
      if (silencedReason !== undefined && bgTurn.askedQuestionIds.length === 0) {
        await this.#host.store.mutate((draft) => {
          if (!draft.pendingFeedbacks) return;
          const batchSet = new Set(bgTurn.batchFeedbackIds);
          const qById = new Map((draft.questions ?? []).map((q) => [q.questionId, q]));
          draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) => {
            if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
              return fb;
            }
            const q = fb.questionId ? qById.get(fb.questionId) : undefined;
            const resolved = q?.status === 'answered';
            const copy = {
              ...fb,
              status: resolved ? ('resolved_by_secretary' as const) : ('silenced' as const),
              updatedAt: now,
              resolvedAt: now,
            };
            delete copy.processingExecutionId;
            return copy;
          });
        });
        this.#consecutiveBackgroundFailures = 0;
        this.maybeScheduleBackgroundWakeup();
        return;
      }

      if (event.settled && !event.interrupted && event.outcome === 'completed' && execId) {
        let execText = '';
        const execMsgs = await this.#host.runtime
          .readExecutionMessages({
            projectId: this.#host.projectId,
            sessionId: this.#host.secretarySessionId,
            workspace: this.#host.workspace,
            executionId: execId,
            ...(event.deliveryId !== undefined ? { deliveryId: event.deliveryId } : {}),
            previewMaxChars: 4_000,
            pageMaxChars: 24_000,
          })
          .catch(() => undefined);
        if (execMsgs?.status === 'resolved' && execMsgs.items.length > 0) {
          execText = execMsgs.items
            .map((m) => m.text)
            .join('\n\n')
            .trim();
        }

        let createdDelivery: PersistedUserDeliveryRecord | undefined;
        let retryNeeded = false;

        await this.#host.store.mutate((draft) => {
          const batchSet = new Set(bgTurn.batchFeedbackIds);
          const qById = new Map((draft.questions ?? []).map((q) => [q.questionId, q]));
          const validReports: PersistedFeedbackItem[] = [];
          const validEscalated: PersistedFeedbackItem[] = [];
          const answeredBySecIds = new Set<string>();
          const invalidatedInfos: string[] = [];
          const invalidatedSessionIds = new Set<string>();

          for (const fb of draft.pendingFeedbacks ?? []) {
            if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
              continue;
            }
            if (fb.kind === 'question' && fb.questionId) {
              const q = qById.get(fb.questionId);
              if (q?.status === 'answered') {
                answeredBySecIds.add(fb.feedbackId);
                continue;
              }
            }
            const check = validateFeedbackForCurrentStore(fb, draft);
            if (!check.valid) {
              invalidatedInfos.push(`[#${fb.assignmentSeq} ${fb.title}: ${check.reason}]`);
              invalidatedSessionIds.add(fb.sourceSessionId);
              continue;
            }
            if (fb.kind === 'question') {
              validEscalated.push(fb);
            } else {
              validReports.push(fb);
            }
          }

          const askedQs = (draft.questions ?? []).filter(
            (q) => bgTurn.askedQuestionIds.includes(q.questionId) && q.status === 'pending_user'
          );

          const hasUserVisibleItems = validReports.length > 0 || askedQs.length > 0;

          if (!hasUserVisibleItems) {
            // Either all items were answered by secretary directly or became superseded mid-turn.
            draft.pendingFeedbacks = (draft.pendingFeedbacks ?? []).map((fb) => {
              if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
                return fb;
              }
              if (answeredBySecIds.has(fb.feedbackId)) {
                const copy = {
                  ...fb,
                  status: 'resolved_by_secretary' as const,
                  updatedAt: now,
                  resolvedAt: now,
                };
                delete copy.processingExecutionId;
                return copy;
              }
              const check = validateFeedbackForCurrentStore(fb, draft);
              if (!check.valid) {
                const copy = {
                  ...fb,
                  status: 'superseded' as const,
                  invalidationReason: check.reason,
                  updatedAt: now,
                  resolvedAt: now,
                };
                delete copy.processingExecutionId;
                return copy;
              }
              // Otherwise a still-valid question wasn't answered or escalated; keep pending cleanly.
              const nextAttempts = fb.attempts + 1;
              retryNeeded = nextAttempts <= this.#host.proactiveConfig.maxBackgroundRetries;
              const copy = {
                ...fb,
                attempts: nextAttempts,
                status:
                  nextAttempts > this.#host.proactiveConfig.maxBackgroundRetries
                    ? ('failed_exhausted' as const)
                    : ('pending' as const),
                updatedAt: now,
              };
              delete copy.processingExecutionId;
              return copy;
            });
            return;
          }

          if (execText.length === 0 && askedQs.length === 0) {
            // Model completed empty turn without silence_turn or ask_user -> keep pending up to retry limit.
            draft.pendingFeedbacks = (draft.pendingFeedbacks ?? []).map((fb) => {
              if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
                return fb;
              }
              if (answeredBySecIds.has(fb.feedbackId)) {
                const copy = {
                  ...fb,
                  status: 'resolved_by_secretary' as const,
                  updatedAt: now,
                  resolvedAt: now,
                };
                delete copy.processingExecutionId;
                return copy;
              }
              const nextAttempts = fb.attempts + 1;
              retryNeeded = nextAttempts <= this.#host.proactiveConfig.maxBackgroundRetries;
              const copy = {
                ...fb,
                attempts: nextAttempts,
                status:
                  nextAttempts > this.#host.proactiveConfig.maxBackgroundRetries
                    ? ('failed_exhausted' as const)
                    : ('pending' as const),
                updatedAt: now,
              };
              delete copy.processingExecutionId;
              return copy;
            });
            return;
          }

          const finalText =
            execText.length > 0
              ? execText
              : askedQs
                  .map((q) =>
                    q.assignmentSeq !== undefined
                      ? `[#${q.assignmentSeq} ${q.workTitle ?? ''}] ${q.question}`
                      : q.question
                  )
                  .join('\n');

          const sourceRefs: SecretaryUserDeliverySourceRef[] = [
            ...validReports,
            ...validEscalated,
          ].map((fb) => buildDeliverySourceRefFromFeedback(fb, this.#host.secretarySessionId));
          for (const q of askedQs) {
            if (!sourceRefs.some((r) => r.questionId === q.questionId)) {
              sourceRefs.push({
                questionId: q.questionId,
                ...(q.targetSessionId !== undefined ? { sessionId: q.targetSessionId } : {}),
                ...(q.assignmentSeq !== undefined ? { assignmentSeq: q.assignmentSeq } : {}),
                ...(q.requirementVersion !== undefined
                  ? { requirementVersion: q.requirementVersion }
                  : {}),
                ...(q.stageVersion !== undefined ? { stageVersion: q.stageVersion } : {}),
              });
            }
          }

          const userDeliveryId = `udel-${randomUUID()}`;
          const kind =
            askedQs.length > 0 && validReports.length > 0
              ? 'mixed'
              : askedQs.length > 0
                ? 'user_question'
                : 'proactive_report';

          createdDelivery = {
            userDeliveryId,
            executionId: execId,
            origin: 'host_background',
            kind,
            text: finalText,
            sourceRefs,
            questionIds: askedQs.map((q) => q.questionId),
            deliveryState: 'pending_display',
            createdAt: now,
            ...(invalidatedInfos.length > 0
              ? { supersededNotice: `Superseded during processing: ${invalidatedInfos.join('; ')}` }
              : {}),
            ...(invalidatedSessionIds.size > 0
              ? { supersededSourceSessionIds: [...invalidatedSessionIds] }
              : {}),
          };
          draft.userDeliveries = appendBoundedUserDelivery(draft.userDeliveries, createdDelivery);

          const deliveredSet = new Set([
            ...validReports.map((f) => f.feedbackId),
            ...validEscalated.map((f) => f.feedbackId),
          ]);
          draft.pendingFeedbacks = (draft.pendingFeedbacks ?? []).map((fb) => {
            if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
              return fb;
            }
            if (answeredBySecIds.has(fb.feedbackId)) {
              const copy = {
                ...fb,
                status: 'resolved_by_secretary' as const,
                updatedAt: now,
                resolvedAt: now,
              };
              delete copy.processingExecutionId;
              return copy;
            }
            if (deliveredSet.has(fb.feedbackId)) {
              const copy = {
                ...fb,
                status: 'delivered_to_user' as const,
                userDeliveryId,
                updatedAt: now,
                resolvedAt: now,
              };
              delete copy.processingExecutionId;
              return copy;
            }
            const check = validateFeedbackForCurrentStore(fb, draft);
            const copy = {
              ...fb,
              status: 'superseded' as const,
              invalidationReason: check.valid ? 'unmatched_in_batch' : check.reason,
              updatedAt: now,
              resolvedAt: now,
            };
            delete copy.processingExecutionId;
            return copy;
          });
        });

        if (createdDelivery) {
          this.#consecutiveBackgroundFailures = 0;
          const presented = this.emitUserDelivery(createdDelivery);
          if (presented) {
            const presentedAt = new Date().toISOString();
            await this.#host.store
              .mutate((draft) => {
                if (!draft.userDeliveries) return;
                draft.userDeliveries = draft.userDeliveries.map((d) =>
                  d.userDeliveryId === createdDelivery?.userDeliveryId &&
                  d.deliveryState === 'pending_display'
                    ? { ...d, deliveryState: 'presented' as const, presentedAt }
                    : d
                );
              })
              .catch(() => undefined);
          }
        } else if (retryNeeded) {
          this.#consecutiveBackgroundFailures += 1;
        } else {
          this.#consecutiveBackgroundFailures = 0;
        }
        this.maybeScheduleBackgroundWakeup();
        return;
      }

      // Background run failed, aborted, or interrupted: preserve pending feedback responsibly.
      this.#consecutiveBackgroundFailures += 1;
      await this.#host.store.mutate((draft) => {
        if (!draft.pendingFeedbacks) return;
        const batchSet = new Set(bgTurn.batchFeedbackIds);
        draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) => {
          if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
            return fb;
          }
          const nextAttempts = event.interrupted ? fb.attempts : fb.attempts + 1;
          const exhausted =
            !event.interrupted && nextAttempts > this.#host.proactiveConfig.maxBackgroundRetries;
          const copy = {
            ...fb,
            attempts: nextAttempts,
            status: exhausted ? ('failed_exhausted' as const) : ('pending' as const),
            updatedAt: now,
          };
          delete copy.processingExecutionId;
          return copy;
        });
      });
      if (!event.interrupted) {
        this.maybeScheduleBackgroundWakeup();
      }
    })().catch(() => {
      // Non-fatal; startup reconciliation catches unfinalized items.
    });

    this.#host.trackPendingPromise(task);
  }
}
