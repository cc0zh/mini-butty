import type { RuntimeDeliveryReceipt, RuntimeEvent, RuntimeRunOrigin } from '@mini-butty/runtime';
import { buildQuestionFeedbackDedupeKey } from '../feedback.js';
import {
  getCurrentStage,
  mergeStageWithBuffer,
  mergeToolFailures,
  type PendingDeliveryBuffer,
} from '../reconcile.js';
import {
  getStageRequirementVersion,
  getWorkerLifecycleStatus,
  getWorkerRequirementVersion,
  getWorkerStageInvalidation,
} from '../requirements.js';
import { appendBoundedFeedback, type SerializedSecretaryStore } from '../storage.js';
import type { PersistedQuestionRecord, SecretaryToolFailureSummary } from '../types.js';
import type { ActiveBackgroundTurnSnapshot } from './turnPolicy.js';

export interface EventMultiplexerHost {
  readonly projectId: string;
  readonly secretarySessionId: string;
  readonly store: SerializedSecretaryStore;
  readonly proactiveEnabled: boolean;
  isClosed(): boolean;
  isClosing(): boolean;
  setActiveMainOrigin(origin: RuntimeRunOrigin | undefined): void;
  onMainBackgroundRunStarted(params: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly executionId?: string;
  }): void;
  onMainForegroundRunStarted(params: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly executionId?: string;
    readonly hasExplicitFocusBeforeTurn: boolean;
  }): void;
  onMainDelegateWorkToolStarted(runId: string, toolCallId: string): void;
  onMainDelegateWorkToolFinished(runId: string, toolCallId: string): void;
  takeActiveBackgroundTurn(deliveryId?: string): ActiveBackgroundTurnSnapshot | undefined;
  onMainForegroundTurnEnded(deliveryId: string, clearOrigin?: boolean): void;
  deleteTrustedMainTurn(deliveryId: string): void;
  scheduleBackgroundTurnFinalization(
    bgTurn: ActiveBackgroundTurnSnapshot,
    event: Extract<RuntimeEvent, { type: 'run_settled' }>
  ): void;
  maybeScheduleBackgroundWakeup(): void;
  resetConsecutiveBackgroundFailures(): void;
  scheduleReportFeedbackEnqueue(sessionId: string, deliveryId: string): void;
  isActiveReviewerSession(sessionId: string): boolean;
  onReviewerRuntimeEvent(event: RuntimeEvent): void;
  onWorkerStageSettled(sessionId: string, deliveryId: string): Promise<void>;
  isKnownOpenOrOpeningWorker(sessionId: string): boolean;
}

export class SecretaryEventMultiplexer {
  readonly #host: EventMultiplexerHost;
  readonly #pendingDeliveries = new Map<string, PendingDeliveryBuffer>();
  readonly #executionToDelivery = new Map<string, string>();
  readonly #pendingAutoContinuation = new Map<
    string,
    {
      readonly stageDeliveryId: string;
      readonly goalId: string;
      readonly goalRevision: number;
    }
  >();
  readonly #continuationToStageDelivery = new Map<string, string>();
  readonly #pendingResultPromises = new Set<Promise<void>>();

  constructor(host: EventMultiplexerHost) {
    this.#host = host;
  }

  getOrCreatePendingBuffer(sessionId: string, deliveryId: string): PendingDeliveryBuffer {
    let buffer = this.#pendingDeliveries.get(deliveryId);
    if (!buffer) {
      buffer = {
        sessionId,
        deliveryId,
        settlement: 'pending',
        assistantEntryIds: [],
        toolFailures: [],
      };
      this.#pendingDeliveries.set(deliveryId, buffer);
    }
    return buffer;
  }

  getPendingBuffer(deliveryId: string): PendingDeliveryBuffer | undefined {
    return this.#pendingDeliveries.get(deliveryId);
  }

  deletePendingBuffer(deliveryId: string): void {
    this.#pendingDeliveries.delete(deliveryId);
  }

  hasPendingAutoContinuation(sessionId: string): boolean {
    return this.#pendingAutoContinuation.has(sessionId);
  }

  clearPendingAutoContinuation(sessionId: string): void {
    this.#pendingAutoContinuation.delete(sessionId);
  }

  trackPendingPromise(task: Promise<void>): void {
    const tracked = task.finally(() => {
      this.#pendingResultPromises.delete(tracked);
    });
    this.#pendingResultPromises.add(tracked);
  }

  async drainPendingPromises(): Promise<void> {
    if (this.#pendingResultPromises.size > 0) {
      await Promise.allSettled([...this.#pendingResultPromises]);
    }
  }

  clearOnClose(): void {
    this.#pendingDeliveries.clear();
    this.#executionToDelivery.clear();
    this.#pendingAutoContinuation.clear();
    this.#continuationToStageDelivery.clear();
    this.#pendingResultPromises.clear();
  }

  #findStageDeliveryIdByExecutionId(sessionId: string, executionId: string): string | undefined {
    const mapped = this.#executionToDelivery.get(executionId);
    if (mapped) {
      return mapped;
    }
    const worker = this.#host.store.getSnapshot().workers[sessionId];
    if (!worker) {
      return undefined;
    }
    const stage = worker.stages.find((s) => s.executionId === executionId);
    return stage?.deliveryId;
  }

  #scheduleBufferSyncToStore(sessionId: string, deliveryId: string): void {
    if (this.#host.isClosed() && !this.#host.isClosing()) {
      return;
    }
    const buffer = this.#pendingDeliveries.get(deliveryId);
    if (!buffer) {
      return;
    }
    void this.#host.store
      .mutate((draft) => {
        const worker = draft.workers[sessionId];
        if (!worker) {
          return;
        }
        const idx = worker.stages.findIndex((s) => s.deliveryId === deliveryId);
        if (idx < 0) {
          return;
        }
        const current = worker.stages[idx];
        if (!current) {
          return;
        }
        const updated = mergeStageWithBuffer(current, buffer);
        const nextStages = [...worker.stages];
        nextStages[idx] = updated;

        const isCurrentStage = updated.stageVersion === worker.currentStageVersion;
        const reqMatches =
          getStageRequirementVersion(updated) === getWorkerRequirementVersion(worker);
        const hasVerifiedDeliverable =
          updated.resultId !== undefined ||
          (updated.assistantEntryIds.length > 0 && updated.entryAssociation === 'associated');

        const completedCurrentStage =
          isCurrentStage &&
          reqMatches &&
          getWorkerLifecycleStatus(worker) !== 'cancelled' &&
          updated.settlement === 'settled' &&
          updated.executed === true &&
          updated.outcome === 'completed' &&
          updated.externalWaitRequested !== true &&
          hasVerifiedDeliverable &&
          getWorkerStageInvalidation(worker, updated, draft.followUps) === undefined;

        if (completedCurrentStage) {
          draft.lastCompletedSessionId = sessionId;
          draft.lastCompletedAt = updated.settledAt ?? new Date().toISOString();
        }

        // Mark matching worker questions as stageSettled once the asking run completes cleanly.
        if (
          updated.settlement === 'settled' &&
          updated.outcome === 'completed' &&
          updated.externalWaitRequested === true &&
          draft.questions
        ) {
          const nowIso = new Date().toISOString();
          const stageInvalidated = getWorkerStageInvalidation(worker, updated, draft.followUps);
          let settledQuestion: PersistedQuestionRecord | undefined;
          draft.questions = draft.questions.map((q) => {
            if (
              q.askerRole === 'worker' &&
              q.sourceSessionId === sessionId &&
              !q.stageSettled &&
              (q.deliveryId === updated.deliveryId ||
                (updated.executionId !== undefined && q.executionId === updated.executionId))
            ) {
              if (stageInvalidated) {
                return {
                  ...q,
                  status: 'superseded' as const,
                  invalidationReason: stageInvalidated.reasonCode,
                  updatedAt: nowIso,
                };
              }
              const nextQ = { ...q, stageSettled: true, updatedAt: nowIso };
              settledQuestion = nextQ;
              return nextQ;
            }
            return q;
          });
          if (settledQuestion && this.#host.proactiveEnabled) {
            const dedupeKey = buildQuestionFeedbackDedupeKey(settledQuestion.questionId);
            if (!(draft.pendingFeedbacks ?? []).some((f) => f.dedupeKey === dedupeKey)) {
              draft.pendingFeedbacks = appendBoundedFeedback(draft.pendingFeedbacks, {
                feedbackId: `fb-q-${settledQuestion.questionId}`,
                dedupeKey,
                kind: 'question',
                sourceSessionId: worker.sessionId,
                assignmentSeq: worker.assignmentSeq,
                title: worker.title,
                requirementVersion: getWorkerRequirementVersion(worker),
                stageVersion: updated.stageVersion,
                deliveryId: updated.deliveryId,
                ...(updated.executionId !== undefined ? { executionId: updated.executionId } : {}),
                questionId: settledQuestion.questionId,
                triggerOutcome: 'question',
                verificationStatus: 'question_pending',
                summaryPreview: settledQuestion.question,
                toolFailures: mergeToolFailures([], updated.toolFailures),
                status: 'pending',
                attempts: 0,
                createdAt: nowIso,
                updatedAt: nowIso,
              });
            }
          }
        }

        // Background settlement MUST NEVER mutate draft.focusedSessionId!
        draft.workers[sessionId] = {
          ...worker,
          updatedAt: new Date().toISOString(),
          stages: nextStages,
        };
        return {
          settledNow: updated.settlement !== 'pending',
          autoContinuationScheduled: buffer.autoContinuationScheduled === true,
          externalWaitRequested: updated.externalWaitRequested === true,
        };
      })
      .then((res) => {
        if (!res?.settledNow || res.autoContinuationScheduled) {
          return;
        }
        if (res.externalWaitRequested) {
          this.#host.resetConsecutiveBackgroundFailures();
          this.#host.maybeScheduleBackgroundWakeup();
          return;
        }
        void this.#host.onWorkerStageSettled(sessionId, deliveryId).finally(() => {
          this.#host.scheduleReportFeedbackEnqueue(sessionId, deliveryId);
        });
      })
      .catch(() => {
        // Store closed or write error; surfaces on flush/query via reconciliation.
      });
  }

  onRuntimeEvent(event: RuntimeEvent): void {
    if (event.projectId !== this.#host.projectId) {
      return;
    }

    if (event.sessionId === this.#host.secretarySessionId) {
      if (event.type === 'run_started' && event.kind === 'prompt' && event.deliveryId) {
        this.#host.setActiveMainOrigin(event.origin ?? 'user');
        if (event.origin === 'host_background') {
          this.#host.onMainBackgroundRunStarted({
            deliveryId: event.deliveryId,
            runId: event.runId,
            ...(event.executionId !== undefined ? { executionId: event.executionId } : {}),
          });
          return;
        }
        this.#host.onMainForegroundRunStarted({
          deliveryId: event.deliveryId,
          runId: event.runId,
          ...(event.executionId !== undefined ? { executionId: event.executionId } : {}),
          hasExplicitFocusBeforeTurn: Boolean(this.#host.store.getSnapshot().focusedSessionId),
        });
      } else if (event.type === 'tool_started' && event.toolName === 'delegate_work') {
        this.#host.onMainDelegateWorkToolStarted(event.runId, event.toolCallId);
      } else if (event.type === 'tool_finished' && event.toolName === 'delegate_work') {
        this.#host.onMainDelegateWorkToolFinished(event.runId, event.toolCallId);
      } else if (event.type === 'run_settled') {
        this.#host.setActiveMainOrigin(undefined);
        if (event.kind === 'prompt' && event.origin === 'host_background') {
          const bgTurn = this.#host.takeActiveBackgroundTurn(event.deliveryId);
          if (bgTurn) {
            this.#host.scheduleBackgroundTurnFinalization(bgTurn, event);
          } else {
            this.#host.maybeScheduleBackgroundWakeup();
          }
          return;
        }
        if (event.kind === 'prompt' && event.deliveryId) {
          this.#host.onMainForegroundTurnEnded(event.deliveryId);
          this.#host.deleteTrustedMainTurn(event.deliveryId);
          if (event.settled && !event.interrupted) {
            this.#host.resetConsecutiveBackgroundFailures();
          }
        }
        if (!event.interrupted) {
          this.#host.maybeScheduleBackgroundWakeup();
        }
      } else if (event.type === 'session_interruption_resolved') {
        this.#host.resetConsecutiveBackgroundFailures();
        this.#host.maybeScheduleBackgroundWakeup();
      } else if (
        (event.type === 'delivery_cancelled' || event.type === 'delivery_withdrawn') &&
        event.deliveryId
      ) {
        const bgTurn = this.#host.takeActiveBackgroundTurn(event.deliveryId);
        if (bgTurn) {
          void this.#host.store
            .mutate((draft) => {
              if (!draft.pendingFeedbacks) return;
              const batchSet = new Set(bgTurn.batchFeedbackIds);
              const now = new Date().toISOString();
              draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) => {
                if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
                  return fb;
                }
                const copy = { ...fb, status: 'pending' as const, updatedAt: now };
                delete copy.processingExecutionId;
                return copy;
              });
            })
            .catch(() => undefined);
          this.#host.setActiveMainOrigin(undefined);
        }
        this.#host.onMainForegroundTurnEnded(event.deliveryId, true);
        this.#host.deleteTrustedMainTurn(event.deliveryId);
        this.#host.maybeScheduleBackgroundWakeup();
      }
      return;
    }

    if (this.#host.isActiveReviewerSession(event.sessionId)) {
      this.#host.onReviewerRuntimeEvent(event);
      return;
    }

    const isKnownWorker =
      this.#host.store.getSnapshot().workers[event.sessionId] !== undefined ||
      this.#host.isKnownOpenOrOpeningWorker(event.sessionId);
    if (!isKnownWorker) {
      return;
    }

    if (event.type === 'run_started' && event.kind === 'prompt' && event.deliveryId) {
      if (event.origin === 'internal_continuation') {
        const armed = this.#pendingAutoContinuation.get(event.sessionId);
        const worker = this.#host.store.getSnapshot().workers[event.sessionId];
        const currentStage = worker ? getCurrentStage(worker) : undefined;
        const expectedGoalId =
          currentStage?.goalId ?? (worker?.goalMode === 'goal' ? worker.goalId : undefined);
        if (
          armed &&
          expectedGoalId !== undefined &&
          armed.goalId === expectedGoalId &&
          currentStage?.deliveryId === armed.stageDeliveryId
        ) {
          this.#continuationToStageDelivery.set(event.deliveryId, armed.stageDeliveryId);
          const buffer = this.getOrCreatePendingBuffer(event.sessionId, armed.stageDeliveryId);
          if (buffer.originExecutionId === undefined && buffer.executionId !== undefined) {
            buffer.originExecutionId = buffer.executionId;
          }
          buffer.latestDeliveryId = event.deliveryId;
          if (event.executionId !== undefined) {
            buffer.executionId = event.executionId;
            this.#executionToDelivery.set(event.executionId, armed.stageDeliveryId);
          }
          buffer.runId = event.runId;
          buffer.settlement = 'pending';
          delete buffer.executed;
          delete buffer.outcome;
          delete buffer.stopReason;
          delete buffer.errorCode;
          delete buffer.reasonCode;
          buffer.assistantEntryIds = [];
          delete buffer.entryAssociation;
          delete buffer.resultId;
          delete buffer.goalSettlementStatus;
          delete buffer.goalSettlementReason;
          delete buffer.settledAt;
          this.#scheduleBufferSyncToStore(event.sessionId, armed.stageDeliveryId);
        }
        return;
      }

      this.#pendingAutoContinuation.delete(event.sessionId);
      const buffer = this.getOrCreatePendingBuffer(event.sessionId, event.deliveryId);
      if (buffer.originExecutionId === undefined && event.executionId !== undefined) {
        buffer.originExecutionId = event.executionId;
      }
      if (event.executionId !== undefined) {
        buffer.executionId = event.executionId;
        this.#executionToDelivery.set(event.executionId, event.deliveryId);
      }
      buffer.runId = event.runId;
      this.#scheduleBufferSyncToStore(event.sessionId, event.deliveryId);
      return;
    }

    if (event.type === 'goal_auto_continuation_stopped') {
      this.#pendingAutoContinuation.delete(event.sessionId);
      return;
    }

    if (event.type === 'tool_finished' && event.isError && event.executionId) {
      const deliveryId =
        event.deliveryId ??
        this.#findStageDeliveryIdByExecutionId(event.sessionId, event.executionId);
      if (!deliveryId) {
        return;
      }
      const buffer = this.getOrCreatePendingBuffer(event.sessionId, deliveryId);
      buffer.toolFailures = mergeToolFailures(buffer.toolFailures, [
        {
          toolName: event.toolName,
          stage: event.stage ?? 'execution',
          ...(event.reasonCode !== undefined ? { reasonCode: event.reasonCode } : {}),
        },
      ]);
      this.#scheduleBufferSyncToStore(event.sessionId, deliveryId);
      return;
    }

    if (event.type === 'delivery_withdrawn') {
      const buffer = this.getOrCreatePendingBuffer(event.sessionId, event.deliveryId);
      buffer.runId = event.runId;
      buffer.settlement = 'cancelled_pre_exec';
      buffer.executed = false;
      buffer.outcome = 'aborted';
      buffer.reasonCode = 'delivery_withdrawn';
      buffer.settledAt = event.timestamp;
      this.#scheduleBufferSyncToStore(event.sessionId, event.deliveryId);
      return;
    }

    if (event.type === 'delivery_cancelled') {
      const buffer = this.getOrCreatePendingBuffer(event.sessionId, event.deliveryId);
      buffer.runId = event.runId;
      buffer.settlement = 'cancelled_pre_exec';
      buffer.executed = false;
      buffer.outcome = event.outcome;
      buffer.reasonCode = event.reason;
      if (event.errorCode !== undefined) {
        buffer.errorCode = event.errorCode;
      }
      buffer.settledAt = event.timestamp;
      this.#scheduleBufferSyncToStore(event.sessionId, event.deliveryId);
      return;
    }

    if (event.type === 'run_settled' && event.kind === 'prompt' && event.deliveryId) {
      const stageDeliveryId =
        this.#continuationToStageDelivery.get(event.deliveryId) ?? event.deliveryId;
      if (
        event.origin === 'internal_continuation' &&
        !this.#continuationToStageDelivery.has(event.deliveryId)
      ) {
        return;
      }
      const buffer = this.getOrCreatePendingBuffer(event.sessionId, stageDeliveryId);
      const candidateOrigin = buffer.executionId ?? event.executionId;
      if (buffer.originExecutionId === undefined && candidateOrigin !== undefined) {
        buffer.originExecutionId = candidateOrigin;
      }
      if (stageDeliveryId !== event.deliveryId) {
        buffer.latestDeliveryId = event.deliveryId;
      }
      if (event.executionId !== undefined) {
        buffer.executionId = event.executionId;
        this.#executionToDelivery.set(event.executionId, stageDeliveryId);
      }
      buffer.runId = event.runId;
      if (event.executed !== undefined) {
        buffer.executed = event.executed;
      }
      buffer.outcome = event.outcome;
      if (event.stopReason !== undefined) {
        buffer.stopReason = event.stopReason;
      } else {
        delete buffer.stopReason;
      }
      if (event.errorCode !== undefined) {
        buffer.errorCode = event.errorCode;
      } else {
        delete buffer.errorCode;
      }
      if (event.reasonCode !== undefined) {
        buffer.reasonCode = event.reasonCode;
      } else {
        delete buffer.reasonCode;
      }
      if (event.assistantEntryIds !== undefined) {
        buffer.assistantEntryIds = [...event.assistantEntryIds];
      }
      if (event.entryAssociation !== undefined) {
        buffer.entryAssociation = event.entryAssociation;
      }
      if (event.goalSettlement !== undefined) {
        buffer.goalSettlementStatus = event.goalSettlement.status;
        if (event.goalSettlement.goalId !== undefined) {
          buffer.goalId = event.goalSettlement.goalId;
        }
        if (event.goalSettlement.revision !== undefined) {
          buffer.goalRevision = event.goalSettlement.revision;
        }
        if (event.goalSettlement.resultId !== undefined) {
          buffer.resultId = event.goalSettlement.resultId;
        } else {
          delete buffer.resultId;
        }
        if (event.goalSettlement.reason !== undefined) {
          buffer.goalSettlementReason = event.goalSettlement.reason;
        } else {
          delete buffer.goalSettlementReason;
        }
      } else {
        delete buffer.resultId;
        delete buffer.goalSettlementStatus;
        delete buffer.goalSettlementReason;
      }
      if (event.interrupted) {
        buffer.settlement = 'interrupted';
      } else if (!event.settled) {
        buffer.settlement = 'unsettled_unknown';
      } else if (event.executed === false) {
        buffer.settlement = 'cancelled_pre_exec';
      } else {
        buffer.settlement = 'settled';
      }
      if (event.externalWaitRequested === true) {
        buffer.externalWaitRequested = true;
      } else {
        delete buffer.externalWaitRequested;
      }
      buffer.autoContinuationScheduled = event.autoContinuation?.status === 'scheduled';
      buffer.settledAt = event.timestamp;

      if (
        event.autoContinuation?.status === 'scheduled' &&
        event.autoContinuation.goalId !== undefined &&
        event.autoContinuation.goalRevision !== undefined
      ) {
        this.#pendingAutoContinuation.set(event.sessionId, {
          stageDeliveryId,
          goalId: event.autoContinuation.goalId,
          goalRevision: event.autoContinuation.goalRevision,
        });
      } else {
        this.#pendingAutoContinuation.delete(event.sessionId);
      }

      this.#scheduleBufferSyncToStore(event.sessionId, stageDeliveryId);
      return;
    }

    if (event.type === 'session_interrupted') {
      const deliveryId =
        event.deliveryId ??
        (event.executionId
          ? this.#findStageDeliveryIdByExecutionId(event.sessionId, event.executionId)
          : undefined);
      if (deliveryId) {
        const buffer = this.getOrCreatePendingBuffer(event.sessionId, deliveryId);
        if (buffer.settlement === 'pending') {
          buffer.settlement = 'interrupted';
          buffer.settledAt = event.timestamp;
          this.#scheduleBufferSyncToStore(event.sessionId, deliveryId);
        }
      }
    }
  }

  trackDeliveryReceipt(sessionId: string, receipt: RuntimeDeliveryReceipt): void {
    const buffer = this.getOrCreatePendingBuffer(sessionId, receipt.deliveryId);
    if (buffer.latestDeliveryId === undefined) {
      buffer.runId = receipt.runId;
      if (receipt.executionId !== undefined) {
        if (buffer.originExecutionId === undefined) {
          buffer.originExecutionId = receipt.executionId;
        }
        buffer.executionId = receipt.executionId;
        this.#executionToDelivery.set(receipt.executionId, receipt.deliveryId);
      }
    }

    const tracked = receipt.result
      .then((res) => {
        const currentBuf = this.getOrCreatePendingBuffer(sessionId, receipt.deliveryId);
        if (res.executed) {
          const failedTools: SecretaryToolFailureSummary[] = res.toolCalls
            .filter((tc) => tc.isError)
            .map((tc) => ({
              toolName: tc.toolName,
              stage: tc.executionStage ?? 'execution',
              ...(tc.reasonCode !== undefined ? { reasonCode: tc.reasonCode } : {}),
            }));
          if (failedTools.length > 0) {
            currentBuf.toolFailures = mergeToolFailures(currentBuf.toolFailures, failedTools);
          }
        }
        if (
          currentBuf.latestDeliveryId !== undefined &&
          currentBuf.latestDeliveryId !== receipt.deliveryId
        ) {
          this.#scheduleBufferSyncToStore(sessionId, receipt.deliveryId);
          return;
        }
        if (res.executionId !== undefined) {
          if (currentBuf.originExecutionId === undefined) {
            currentBuf.originExecutionId = res.executionId;
          }
          currentBuf.executionId = res.executionId;
          this.#executionToDelivery.set(res.executionId, receipt.deliveryId);
        }
        currentBuf.runId = res.runId;
        currentBuf.executed = res.executed;
        currentBuf.outcome = res.outcome;
        if (res.executed) {
          if (res.stopReason !== undefined) {
            currentBuf.stopReason = res.stopReason;
          }
          if (res.assistantEntryIds !== undefined) {
            currentBuf.assistantEntryIds = [...res.assistantEntryIds];
          }
          if (res.entryAssociation !== undefined) {
            currentBuf.entryAssociation = res.entryAssociation;
          }
          if (res.goalSettlement !== undefined) {
            currentBuf.goalSettlementStatus = res.goalSettlement.status;
            if (res.goalSettlement.goalId !== undefined) {
              currentBuf.goalId = res.goalSettlement.goalId;
            }
            if (res.goalSettlement.revision !== undefined) {
              currentBuf.goalRevision = res.goalSettlement.revision;
            }
            if (res.goalSettlement.resultId !== undefined) {
              currentBuf.resultId = res.goalSettlement.resultId;
            }
            if (res.goalSettlement.reason !== undefined) {
              currentBuf.goalSettlementReason = res.goalSettlement.reason;
            }
          }
          if (res.externalWaitRequested === true) {
            currentBuf.externalWaitRequested = true;
          }
          currentBuf.settlement = res.settled ? 'settled' : 'unsettled_unknown';
        } else {
          currentBuf.settlement = 'cancelled_pre_exec';
          currentBuf.reasonCode = res.cancellationReason;
        }
        currentBuf.settledAt = currentBuf.settledAt ?? new Date().toISOString();
        this.#scheduleBufferSyncToStore(sessionId, receipt.deliveryId);
      })
      .catch(() => {
        const currentBuf = this.getOrCreatePendingBuffer(sessionId, receipt.deliveryId);
        if (
          currentBuf.latestDeliveryId !== undefined &&
          currentBuf.latestDeliveryId !== receipt.deliveryId
        ) {
          return;
        }
        if (currentBuf.settlement === 'pending') {
          currentBuf.settlement = 'unsettled_unknown';
          currentBuf.outcome = 'unknown';
          currentBuf.settledAt = new Date().toISOString();
          this.#scheduleBufferSyncToStore(sessionId, receipt.deliveryId);
        }
      });

    this.trackPendingPromise(tracked);
  }
}
