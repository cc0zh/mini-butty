import { randomUUID } from 'node:crypto';
import type {
  RuntimeDeliveryReceipt,
  RuntimeRunOrigin,
  RuntimeSession,
  SessionRuntime,
} from '@mini-butty/runtime';
import { SecretaryError } from '../errors.js';
import { evaluateQuestionActionability, type QuestionToolCoordinator } from '../questions.js';
import { buildStageFromBuffer, getCurrentStage, type PendingDeliveryBuffer } from '../reconcile.js';
import {
  getWorkerEffectiveRequirement,
  getWorkerLifecycleStatus,
  getWorkerOriginalUserRequest,
  getWorkerRequirementVersion,
} from '../requirements.js';
import {
  appendBoundedQuestion,
  appendBoundedStage,
  type SerializedSecretaryStore,
} from '../storage.js';
import type {
  AnswerQuestionOptions,
  AnswerQuestionResult,
  ListPendingQuestionsOptions,
  PersistedFollowUpRecord,
  PersistedManagedWorkerRecord,
  PersistedQuestionRecord,
  SecretaryQuestionSummary,
  WorkerCapabilityProfile,
} from '../types.js';
import {
  getWorkerGoalSnapshot,
  syncWorkerGoalForAnswerResume,
  type WorkerGoalProjectionContext,
} from '../workerGoals.js';
import { hasUntrustedQuestionPayload, invalidateWorkerOpenItemsInDraft } from './turnPolicy.js';

export interface QuestionRouterHost {
  readonly secretarySessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly store: SerializedSecretaryStore;
  readonly runtime: SessionRuntime;
  assertOpen(): void;
  getGoalProjectionContext(): WorkerGoalProjectionContext;
  requireOwnedWorker(rawSessionId: string): Promise<PersistedManagedWorkerRecord>;
  withWorkerLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  assertProfileAuthorized(profileRef: string): WorkerCapabilityProfile;
  ensureWorkerLoaded(worker: PersistedManagedWorkerRecord): Promise<RuntimeSession>;
  getActiveMainOrigin(): RuntimeRunOrigin | undefined;
  recordBackgroundAskedQuestion(
    activeRun: { readonly executionId?: string; readonly deliveryId?: string },
    questionId: string
  ): void;
  recordBackgroundAnsweredQuestion(questionId: string): void;
  getActiveBackgroundTurnGuardView():
    | {
        readonly askedQuestionIds: readonly string[];
        readonly batchFeedbackIds: readonly string[];
      }
    | undefined;
  markBackgroundTurnSilenced(): void;
  recordObservedWorkers(workers: readonly PersistedManagedWorkerRecord[]): void;
  markUntrustedExternalContentIfForeground(hasUntrustedPayload: boolean): void;
  clearPendingAutoContinuation(sessionId: string): void;
  getOrCreatePendingBuffer(sessionId: string, deliveryId: string): PendingDeliveryBuffer;
  getPendingBuffer(deliveryId: string): PendingDeliveryBuffer | undefined;
  deletePendingBuffer(deliveryId: string): void;
  trackDeliveryReceipt(sessionId: string, receipt: RuntimeDeliveryReceipt): void;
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

export class SecretaryQuestionRouter {
  readonly #host: QuestionRouterHost;
  readonly #silencedExecutions = new Map<string, string>();

  constructor(host: QuestionRouterHost) {
    this.#host = host;
  }

  consumeSilencedExecution(executionId: string): string | undefined {
    const reason = this.#silencedExecutions.get(executionId);
    if (reason !== undefined) {
      this.#silencedExecutions.delete(executionId);
    }
    return reason;
  }

  clearOnClose(): void {
    this.#silencedExecutions.clear();
  }

  async listPendingQuestions(
    options?: ListPendingQuestionsOptions
  ): Promise<readonly SecretaryQuestionSummary[]> {
    this.#host.assertOpen();
    const snap = this.#host.store.getSnapshot();
    const all = (snap.questions ?? []).map((q) => evaluateQuestionActionability(q, snap));
    const filtered = all.filter((q) => {
      if (options?.status !== undefined) {
        if (q.status !== options.status) return false;
      } else if (options?.includeResolved !== true) {
        if (q.status !== 'pending_secretary' && q.status !== 'pending_user') {
          return false;
        }
      }
      if (options?.sessionId !== undefined) {
        if (q.sourceSessionId !== options.sessionId && q.targetSessionId !== options.sessionId) {
          return false;
        }
      }
      return true;
    });
    return Object.freeze(filtered);
  }

  async getQuestion(questionId: string): Promise<SecretaryQuestionSummary | undefined> {
    this.#host.assertOpen();
    const snap = this.#host.store.getSnapshot();
    const found = (snap.questions ?? []).find((q) => q.questionId === questionId);
    return found ? evaluateQuestionActionability(found, snap) : undefined;
  }

  createQuestionCoordinator(): QuestionToolCoordinator {
    return {
      recordWorkerQuestion: async (params) => {
        this.#host.assertOpen();
        const worker = await this.#host.requireOwnedWorker(params.workerSessionId);
        const now = new Date().toISOString();
        const questionId = `q-${randomUUID()}`;
        const stage = getCurrentStage(worker);
        const stageVer = stage?.stageVersion ?? worker.currentStageVersion;

        let goalId = worker.goalId;
        let goalRevision: number | undefined;
        const goal = await getWorkerGoalSnapshot(
          this.#host.getGoalProjectionContext(),
          worker
        ).catch(() => undefined);
        if (goal) {
          goalId = goal.goalId;
          goalRevision = goal.revision;
        }

        await this.#host.store.mutate((draft) => {
          const latestWorker = draft.workers[worker.sessionId];
          if (!latestWorker || getWorkerLifecycleStatus(latestWorker) === 'cancelled') {
            throw new SecretaryError(
              'WORK_CANCELLED',
              `Worker "${worker.sessionId}" is cancelled and cannot ask questions.`
            );
          }
          const dup = (draft.questions ?? []).some(
            (q) =>
              q.askerRole === 'worker' &&
              q.sourceSessionId === worker.sessionId &&
              ((params.activeRun.executionId !== undefined &&
                q.executionId === params.activeRun.executionId) ||
                (params.activeRun.deliveryId !== undefined &&
                  q.deliveryId === params.activeRun.deliveryId)) &&
              q.status !== 'superseded' &&
              q.status !== 'cancelled'
          );
          if (dup) {
            throw new SecretaryError(
              'QUESTION_CONFLICT',
              `Worker "${worker.sessionId}" already recorded a question for this execution.`
            );
          }
          const record: PersistedQuestionRecord = {
            questionId,
            askerRole: 'worker',
            sourceSessionId: worker.sessionId,
            assignmentSeq: latestWorker.assignmentSeq,
            workTitle: latestWorker.title,
            requirementVersion: getWorkerRequirementVersion(latestWorker),
            stageVersion: stageVer,
            ...(params.activeRun.executionId !== undefined
              ? { executionId: params.activeRun.executionId }
              : {}),
            ...(params.activeRun.deliveryId !== undefined
              ? { deliveryId: params.activeRun.deliveryId }
              : {}),
            toolCallId: params.toolCallId,
            ...(goalId !== undefined ? { goalId } : {}),
            ...(goalRevision !== undefined ? { goalRevision } : {}),
            question: params.question,
            ...(params.context !== undefined ? { context: params.context } : {}),
            ...(params.options !== undefined ? { options: [...params.options] } : {}),
            status: 'pending_secretary',
            stageSettled: false,
            createdAt: now,
            updatedAt: now,
          };
          draft.questions = appendBoundedQuestion(draft.questions, record);
        });

        return {
          recorded: true,
          questionId,
          status: 'pending_secretary',
          routedTo: 'secretary',
          instruction:
            'Question recorded asynchronously. Do not call goal_complete or duplicate ask_user; stop now and await the answer.',
        };
      },

      recordSecretaryQuestion: async (params) => {
        this.#host.assertOpen();
        const now = new Date().toISOString();
        const questionId = `q-${randomUUID()}`;
        const relatedKey = params.relatedQuestionId ?? '__direct__';

        const created = await this.#host.store.mutate((draft) => {
          const dupInRun = (draft.questions ?? []).some(
            (q) =>
              q.askerRole === 'secretary' &&
              params.activeRun.executionId !== undefined &&
              q.executionId === params.activeRun.executionId &&
              (q.linkedWorkerQuestionId ?? '__direct__') === relatedKey &&
              q.status === 'pending_user'
          );
          if (dupInRun) {
            throw new SecretaryError(
              'QUESTION_CONFLICT',
              'A matching user question was already recorded in this turn.'
            );
          }

          let targetSessionId: string | undefined;
          let assignmentSeq: number | undefined;
          let workTitle: string | undefined;
          let requirementVersion: number | undefined;
          let stageVersion: number | undefined;

          if (params.relatedQuestionId !== undefined) {
            const existingQuestions = draft.questions ?? [];
            const idx = existingQuestions.findIndex(
              (q) => q.questionId === params.relatedQuestionId
            );
            if (idx < 0) {
              throw new SecretaryError(
                'QUESTION_NOT_FOUND',
                `Related question "${params.relatedQuestionId}" was not found.`
              );
            }
            const workerQ = existingQuestions[idx];
            if (workerQ?.askerRole !== 'worker') {
              throw new SecretaryError(
                'QUESTION_MISMATCH',
                `Related question "${params.relatedQuestionId}" is not a worker question.`
              );
            }
            if (workerQ.status !== 'pending_secretary' || !workerQ.stageSettled) {
              throw new SecretaryError(
                'QUESTION_NOT_PENDING',
                `Related question "${params.relatedQuestionId}" is not pending secretary escalation (status=${workerQ.status}).`
              );
            }
            const worker = draft.workers[workerQ.sourceSessionId];
            if (!worker || getWorkerLifecycleStatus(worker) === 'cancelled') {
              throw new SecretaryError(
                'WORK_CANCELLED',
                `Worker "${workerQ.sourceSessionId}" is cancelled or missing.`
              );
            }
            if (
              workerQ.requirementVersion !== undefined &&
              getWorkerRequirementVersion(worker) !== workerQ.requirementVersion
            ) {
              throw new SecretaryError(
                'REQUIREMENT_CONFLICT',
                `Worker "${worker.sessionId}" requirementVersion changed since question was asked.`
              );
            }
            if (
              workerQ.stageVersion !== undefined &&
              worker.currentStageVersion !== workerQ.stageVersion
            ) {
              throw new SecretaryError(
                'STAGE_CONFLICT',
                `Worker "${worker.sessionId}" stageVersion changed since question was asked.`
              );
            }

            targetSessionId = worker.sessionId;
            assignmentSeq = worker.assignmentSeq;
            workTitle = worker.title;
            requirementVersion = workerQ.requirementVersion;
            stageVersion = workerQ.stageVersion;

            const updatedWorkerQ: PersistedQuestionRecord = {
              ...workerQ,
              status: 'escalated_to_user',
              escalatedToQuestionId: questionId,
              updatedAt: now,
            };
            const nextQs = [...existingQuestions];
            nextQs[idx] = updatedWorkerQ;
            draft.questions = nextQs;
          }

          const userQuestion: PersistedQuestionRecord = {
            questionId,
            askerRole: 'secretary',
            sourceSessionId: this.#host.secretarySessionId,
            ...(targetSessionId !== undefined ? { targetSessionId } : {}),
            ...(params.relatedQuestionId !== undefined
              ? { linkedWorkerQuestionId: params.relatedQuestionId }
              : {}),
            ...(assignmentSeq !== undefined ? { assignmentSeq } : {}),
            ...(workTitle !== undefined ? { workTitle } : {}),
            ...(requirementVersion !== undefined ? { requirementVersion } : {}),
            ...(stageVersion !== undefined ? { stageVersion } : {}),
            ...(params.activeRun.executionId !== undefined
              ? { executionId: params.activeRun.executionId }
              : {}),
            ...(params.activeRun.deliveryId !== undefined
              ? { deliveryId: params.activeRun.deliveryId }
              : {}),
            toolCallId: params.toolCallId,
            question: params.question,
            ...(params.context !== undefined ? { context: params.context } : {}),
            ...(params.options !== undefined ? { options: [...params.options] } : {}),
            status: 'pending_user',
            stageSettled: true,
            createdAt: now,
            updatedAt: now,
          };
          draft.questions = appendBoundedQuestion(draft.questions, userQuestion);
          return userQuestion;
        });

        this.#host.recordBackgroundAskedQuestion(params.activeRun, created.questionId);

        return {
          recorded: true,
          questionId: created.questionId,
          status: 'pending_user',
          routedTo: 'user',
          ...(created.linkedWorkerQuestionId !== undefined
            ? { linkedWorkerQuestionId: created.linkedWorkerQuestionId }
            : {}),
          instruction:
            'Question recorded for user decision. Do not assume an answer or proceed as completed; wait for the user reply.',
        };
      },

      answerQuestionFromTool: async (options) => {
        const snap = this.#host.store.getSnapshot();
        const existing = (snap.questions ?? []).find((q) => q.questionId === options.questionId);
        const answeredBy: 'secretary' | 'user' =
          this.#host.getActiveMainOrigin() === 'host_background'
            ? 'secretary'
            : existing?.status === 'pending_user'
              ? 'user'
              : 'secretary';
        const res = await this.answerQuestion(options, answeredBy, options.activeRun?.executionId);
        this.#host.recordBackgroundAnsweredQuestion(res.questionId);
        return res;
      },

      listQuestionsFromTool: async (options) => {
        this.#host.assertOpen();
        const snap = this.#host.store.getSnapshot();
        const all = (snap.questions ?? []).map((q) => evaluateQuestionActionability(q, snap));
        const filtered = all.filter((q) => {
          if (options.status !== undefined) {
            if (q.status !== options.status) return false;
          } else if (options.includeResolved !== true) {
            if (q.status !== 'pending_secretary' && q.status !== 'pending_user') {
              return false;
            }
          }
          if (options.sessionId !== undefined) {
            if (
              q.sourceSessionId !== options.sessionId &&
              q.targetSessionId !== options.sessionId
            ) {
              return false;
            }
          }
          return true;
        });
        const limit = options.limit ?? 20;
        const items = filtered.slice(0, limit);
        const workersToRecord = items
          .map((q) => {
            const wid = q.askerRole === 'worker' ? q.sourceSessionId : q.targetSessionId;
            return wid ? snap.workers[wid] : undefined;
          })
          .filter((w): w is PersistedManagedWorkerRecord => w !== undefined);
        this.#host.recordObservedWorkers(workersToRecord);
        this.#host.markUntrustedExternalContentIfForeground(hasUntrustedQuestionPayload(items));
        return {
          total: filtered.length,
          items,
        };
      },

      silenceCurrentTurn: async (params) => {
        this.#host.assertOpen();
        if (
          this.#host.getActiveMainOrigin() !== 'host_background' ||
          params.activeRun?.origin !== 'host_background' ||
          !params.activeRun.executionId
        ) {
          throw new SecretaryError(
            'SILENCE_FORBIDDEN',
            'silence_turn is only allowed during host_background turns and can never silence foreground user replies.'
          );
        }
        const execId = params.activeRun.executionId;
        const bgGuard = this.#host.getActiveBackgroundTurnGuardView();
        if (bgGuard && bgGuard.askedQuestionIds.length > 0) {
          throw new SecretaryError(
            'SILENCE_FORBIDDEN',
            'Cannot silence a turn that raised a user question via ask_user.'
          );
        }
        const snap = this.#host.store.getSnapshot();
        if (
          (snap.questions ?? []).some(
            (q) => q.executionId === execId && q.status === 'pending_user'
          )
        ) {
          throw new SecretaryError(
            'SILENCE_FORBIDDEN',
            'Cannot silence a turn with an active pending_user question.'
          );
        }
        if (bgGuard) {
          const batchIds = new Set(bgGuard.batchFeedbackIds);
          const qById = new Map((snap.questions ?? []).map((q) => [q.questionId, q]));
          for (const fb of snap.pendingFeedbacks ?? []) {
            if (!batchIds.has(fb.feedbackId) || fb.kind !== 'question' || !fb.questionId) {
              continue;
            }
            const q = qById.get(fb.questionId);
            if (q && q.status === 'pending_secretary') {
              throw new SecretaryError(
                'SILENCE_FORBIDDEN',
                `Cannot silence turn while worker question "${q.questionId}" remains unresolved; answer via session_answer or escalate via ask_user.`
              );
            }
          }
          this.#host.markBackgroundTurnSilenced();
        }
        this.#silencedExecutions.set(execId, params.reason);
        return {
          silenced: true,
          executionId: execId,
          reason: params.reason,
        };
      },
    };
  }

  async answerQuestion(
    options: AnswerQuestionOptions,
    answeredBy: 'secretary' | 'user' | 'host',
    answerSourceExecutionId?: string
  ): Promise<AnswerQuestionResult> {
    this.#host.assertOpen();
    if (
      typeof options.questionId !== 'string' ||
      options.questionId.includes('\0') ||
      options.questionId.trim().length === 0
    ) {
      throw new SecretaryError('INVALID_CONFIG', 'questionId must be a non-empty string.');
    }
    if (
      typeof options.answer !== 'string' ||
      options.answer.includes('\0') ||
      options.answer.trim().length === 0
    ) {
      throw new SecretaryError('INVALID_CONFIG', 'answer must be a non-empty string.');
    }
    const questionId = options.questionId.trim();
    const answerText = options.answer.trim();

    const snap0 = this.#host.store.getSnapshot();
    const rawQ0 = (snap0.questions ?? []).find((q) => q.questionId === questionId);
    if (!rawQ0) {
      throw new SecretaryError('QUESTION_NOT_FOUND', `Question "${questionId}" was not found.`);
    }
    if (
      rawQ0.status !== 'pending_secretary' &&
      rawQ0.status !== 'escalated_to_user' &&
      rawQ0.status !== 'pending_user'
    ) {
      throw new SecretaryError(
        'QUESTION_NOT_PENDING',
        `Question "${questionId}" is no longer pending (status="${rawQ0.status}").`
      );
    }

    // Direct Secretary->User question (no linked worker question)
    if (rawQ0.askerRole === 'secretary' && !rawQ0.linkedWorkerQuestionId) {
      if (
        options.expectedSessionId !== undefined &&
        options.expectedSessionId !== this.#host.secretarySessionId
      ) {
        throw new SecretaryError(
          'QUESTION_MISMATCH',
          `Question "${questionId}" belongs to main secretary "${this.#host.secretarySessionId}", not "${options.expectedSessionId}".`
        );
      }
      if (
        options.expectedRequirementVersion !== undefined ||
        options.expectedStageVersion !== undefined
      ) {
        throw new SecretaryError(
          'QUESTION_MISMATCH',
          `Question "${questionId}" is a direct secretary question without worker requirement/stage versions.`
        );
      }
      const now = new Date().toISOString();
      await this.#host.store.mutate((draft) => {
        const list = draft.questions ?? [];
        const idx = list.findIndex((q) => q.questionId === questionId);
        if (idx < 0) {
          throw new SecretaryError('QUESTION_NOT_FOUND', `Question "${questionId}" missing.`);
        }
        const cur = list[idx];
        if (cur?.status !== 'pending_user') {
          throw new SecretaryError(
            'QUESTION_NOT_PENDING',
            `Question "${questionId}" is no longer pending (status="${cur?.status ?? 'missing'}").`
          );
        }
        const nextList = [...list];
        nextList[idx] = {
          ...cur,
          status: 'answered',
          answer: answerText,
          answeredBy,
          answeredAt: now,
          ...(answerSourceExecutionId !== undefined ? { answerSourceExecutionId } : {}),
          updatedAt: now,
        };
        draft.questions = nextList;
      });
      return Object.freeze({
        questionId,
        targetSessionId: this.#host.secretarySessionId,
        askerRole: 'secretary' as const,
        status: 'answered' as const,
        answeredBy,
        dispatched: false,
        deferredWhilePaused: false,
        answeredAt: now,
      });
    }

    const workerQuestionId = rawQ0.linkedWorkerQuestionId ?? rawQ0.questionId;
    const workerSessionId =
      rawQ0.askerRole === 'worker' ? rawQ0.sourceSessionId : rawQ0.targetSessionId;
    if (!workerSessionId) {
      throw new SecretaryError(
        'STORE_CORRUPT',
        `Question "${questionId}" missing target worker sessionId.`
      );
    }
    if (options.expectedSessionId !== undefined && options.expectedSessionId !== workerSessionId) {
      throw new SecretaryError(
        'QUESTION_MISMATCH',
        `Question "${questionId}" targets worker "${workerSessionId}", not "${options.expectedSessionId}".`
      );
    }

    return this.#host.withWorkerLock(workerSessionId, async () => {
      const worker = await this.#host.requireOwnedWorker(workerSessionId);
      const snap = this.#host.store.getSnapshot();
      const qs = snap.questions ?? [];
      const currentQ = qs.find((q) => q.questionId === questionId);
      const workerQ = qs.find((q) => q.questionId === workerQuestionId);
      if (!currentQ || !workerQ) {
        throw new SecretaryError(
          'QUESTION_NOT_FOUND',
          `Question "${questionId}" no longer exists.`
        );
      }
      if (
        (currentQ.status !== 'pending_secretary' &&
          currentQ.status !== 'escalated_to_user' &&
          currentQ.status !== 'pending_user') ||
        (workerQ.status !== 'pending_secretary' && workerQ.status !== 'escalated_to_user')
      ) {
        throw new SecretaryError(
          'QUESTION_NOT_PENDING',
          `Question "${questionId}" has already been resolved or superseded (status="${currentQ.status}").`
        );
      }
      if (!workerQ.stageSettled) {
        throw new SecretaryError(
          'QUESTION_CONFLICT',
          `Worker "${workerSessionId}" asking stage has not settled yet; wait before answering.`
        );
      }

      const now = new Date().toISOString();
      const lifecycle = getWorkerLifecycleStatus(worker);
      if (lifecycle === 'cancelled') {
        await this.#host.store.mutate((draft) => {
          invalidateWorkerOpenItemsInDraft(draft, workerSessionId, 'work_cancelled', now);
        });
        throw new SecretaryError(
          'WORK_CANCELLED',
          `Work "${workerSessionId}" has been cancelled; late answer rejected without restarting.`
        );
      }

      const liveReqVer = getWorkerRequirementVersion(worker);
      if (
        options.expectedRequirementVersion !== undefined &&
        options.expectedRequirementVersion !== liveReqVer
      ) {
        throw new SecretaryError(
          'REQUIREMENT_CONFLICT',
          `Worker "${workerSessionId}" is at requirementVersion ${liveReqVer}, expected ${options.expectedRequirementVersion}.`
        );
      }
      if (workerQ.requirementVersion !== undefined && workerQ.requirementVersion !== liveReqVer) {
        await this.#host.store.mutate((draft) => {
          invalidateWorkerOpenItemsInDraft(draft, workerSessionId, 'stale_requirement', now);
        });
        throw new SecretaryError(
          'REQUIREMENT_CONFLICT',
          `Question "${questionId}" was asked under requirementVersion v${workerQ.requirementVersion}, but work is now at v${liveReqVer}; late answer rejected without restarting.`
        );
      }

      const liveStageVer = worker.currentStageVersion;
      if (
        options.expectedStageVersion !== undefined &&
        options.expectedStageVersion !== liveStageVer
      ) {
        throw new SecretaryError(
          'STAGE_CONFLICT',
          `Worker "${workerSessionId}" is at stageVersion ${liveStageVer}, expected ${options.expectedStageVersion}.`
        );
      }
      if (workerQ.stageVersion !== undefined && workerQ.stageVersion !== liveStageVer) {
        await this.#host.store.mutate((draft) => {
          invalidateWorkerOpenItemsInDraft(draft, workerSessionId, 'stale_stage', now);
        });
        throw new SecretaryError(
          'STAGE_CONFLICT',
          `Question "${questionId}" was asked under stageVersion v${workerQ.stageVersion}, but work is now at v${liveStageVer}; late answer rejected without stopping current execution.`
        );
      }

      const answerBrief = [
        `[Answer to Question ${workerQ.questionId} (Requirement v${liveReqVer}, Stage v${liveStageVer})]`,
        `Question: ${workerQ.question}`,
        `Answer (${answeredBy}): ${answerText}`,
        'Resume and complete the current effective requirement:',
        getWorkerEffectiveRequirement(worker),
      ].join('\n');

      const relatedIds = new Set<string>([
        currentQ.questionId,
        workerQ.questionId,
        ...(workerQ.escalatedToQuestionId ? [workerQ.escalatedToQuestionId] : []),
      ]);

      // Paused state obeys pause semantics: store answer + deferred resume without waking worker.
      if (lifecycle === 'paused') {
        await this.#host.store.mutate((draft) => {
          const latestWorker = draft.workers[workerSessionId];
          if (!latestWorker) {
            throw new SecretaryError('STORE_CORRUPT', `Worker "${workerSessionId}" missing.`);
          }
          if (draft.questions) {
            draft.questions = draft.questions.map((q) =>
              relatedIds.has(q.questionId)
                ? {
                    ...q,
                    status: 'answered' as const,
                    answer: answerText,
                    answeredBy,
                    answeredAt: now,
                    ...(answerSourceExecutionId !== undefined ? { answerSourceExecutionId } : {}),
                    deferredWhilePaused: true,
                    updatedAt: now,
                  }
                : q
            );
          }
          if (draft.pendingFeedbacks) {
            draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) =>
              fb.questionId === workerQ.questionId &&
              (fb.status === 'pending' || fb.status === 'processing')
                ? {
                    ...fb,
                    status: 'resolved_by_secretary' as const,
                    updatedAt: now,
                    resolvedAt: now,
                  }
                : fb
            );
          }
          draft.workers[workerSessionId] = {
            ...latestWorker,
            deferredExecution: true,
            pendingAnswerInstruction: answerBrief,
            updatedAt: now,
          };
        });

        return Object.freeze({
          questionId: currentQ.questionId,
          ...(currentQ.linkedWorkerQuestionId !== undefined
            ? { linkedWorkerQuestionId: currentQ.linkedWorkerQuestionId }
            : {}),
          targetSessionId: workerSessionId,
          askerRole: currentQ.askerRole,
          status: 'answered' as const,
          answeredBy,
          dispatched: false,
          deferredWhilePaused: true,
          stageVersion: liveStageVer,
          requirementVersion: liveReqVer,
          answeredAt: now,
        });
      }

      // Active worker: re-check permissions & interruption BEFORE Goal mutation or dispatch!
      this.#host.assertProfileAuthorized(worker.capabilityProfileRef);
      const runtimeSummary = await this.#host.runtime.getSession({
        projectId: this.#host.projectId,
        sessionId: workerSessionId,
        workspace: this.#host.workspace,
      });
      if (runtimeSummary?.status === 'interrupted') {
        throw new SecretaryError(
          'SESSION_INTERRUPTED',
          `Worker "${workerSessionId}" is interrupted and requires explicit interruption resolution before resuming.`
        );
      }

      const workerSession = await this.#host.ensureWorkerLoaded(worker);
      if (workerSession.status === 'interrupted') {
        throw new SecretaryError(
          'SESSION_INTERRUPTED',
          `Worker "${workerSessionId}" is interrupted and requires explicit interruption resolution before resuming.`
        );
      }

      await syncWorkerGoalForAnswerResume(this.#host.getGoalProjectionContext(), worker);

      this.#host.clearPendingAutoContinuation(workerSessionId);
      const deliveryId = randomUUID();
      this.#host.getOrCreatePendingBuffer(workerSessionId, deliveryId);
      let receipt: RuntimeDeliveryReceipt;
      try {
        receipt = await workerSession.deliver(answerBrief, { deliveryId });
      } catch (error) {
        this.#host.deletePendingBuffer(deliveryId);
        throw error;
      }
      this.#host.trackDeliveryReceipt(workerSessionId, receipt);

      const sourceRequest = getWorkerOriginalUserRequest(worker);
      const committedStage = await this.#host.store.mutate((draft) => {
        const latestWorker = draft.workers[workerSessionId];
        if (!latestWorker) {
          throw new SecretaryError('STORE_CORRUPT', `Worker "${workerSessionId}" missing.`);
        }
        const stageVer = latestWorker.currentStageVersion + 1;
        const buf = this.#host.getPendingBuffer(deliveryId);
        const builtStage = buildStageFromBuffer({
          stageVersion: stageVer,
          requirementVersion: liveReqVer,
          stageKind: 'answer_resume',
          continuesStageVersion: liveStageVer,
          deliveryId,
          originalUserRequest: sourceRequest,
          taskBrief: answerBrief,
          acceptedAt: receipt.acceptedAt,
          ...(receipt.executionId !== undefined ? { initialExecutionId: receipt.executionId } : {}),
          initialRunId: receipt.runId,
          ...(buf !== undefined ? { buffer: buf } : {}),
        });
        if (draft.questions) {
          draft.questions = draft.questions.map((q) =>
            relatedIds.has(q.questionId)
              ? {
                  ...q,
                  status: 'answered' as const,
                  answer: answerText,
                  answeredBy,
                  answeredAt: now,
                  ...(answerSourceExecutionId !== undefined ? { answerSourceExecutionId } : {}),
                  resumedDeliveryId: deliveryId,
                  ...(builtStage.executionId !== undefined
                    ? { resumedExecutionId: builtStage.executionId }
                    : {}),
                  resumedStageVersion: stageVer,
                  deferredWhilePaused: false,
                  updatedAt: now,
                }
              : q
          );
        }
        if (draft.pendingFeedbacks) {
          draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) =>
            fb.questionId === workerQ.questionId &&
            (fb.status === 'pending' || fb.status === 'processing')
              ? {
                  ...fb,
                  status: 'resolved_by_secretary' as const,
                  updatedAt: now,
                  resolvedAt: now,
                }
              : fb
          );
        }
        const copy = { ...latestWorker };
        delete copy.pendingAnswerInstruction;
        draft.workers[workerSessionId] = {
          ...copy,
          deferredExecution: false,
          updatedAt: now,
          currentStageVersion: stageVer,
          stages: appendBoundedStage(latestWorker.stages, builtStage),
        };
        this.#host.rebindFollowUpTargetStageOnDraft(draft, {
          sessionId: workerSessionId,
          stageVersion: stageVer,
          deliveryId,
          ...(builtStage.executionId !== undefined ? { executionId: builtStage.executionId } : {}),
          now,
        });
        return builtStage;
      });

      const updated = this.#host.store.getSnapshot().workers[workerSessionId];
      if (updated) {
        this.#host.recordObservedWorkers([updated]);
      }

      return Object.freeze({
        questionId: currentQ.questionId,
        ...(currentQ.linkedWorkerQuestionId !== undefined
          ? { linkedWorkerQuestionId: currentQ.linkedWorkerQuestionId }
          : {}),
        targetSessionId: workerSessionId,
        askerRole: currentQ.askerRole,
        status: 'answered' as const,
        answeredBy,
        dispatched: true,
        deferredWhilePaused: false,
        deliveryId,
        ...(committedStage.executionId !== undefined
          ? { executionId: committedStage.executionId }
          : {}),
        stageVersion: committedStage.stageVersion,
        requirementVersion: liveReqVer,
        answeredAt: now,
      });
    });
  }
}
