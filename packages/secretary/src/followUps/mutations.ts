import { randomUUID } from 'node:crypto';
import { SecretaryError } from '../errors.js';
import { getWorkerLifecycleStatus, getWorkerRequirementVersion } from '../requirements.js';
import {
  appendBoundedFollowUp,
  type SerializedSecretaryStore,
  validateSafeId,
} from '../storage.js';
import type {
  CancelFollowUpOptions,
  CancelFollowUpResult,
  ListFollowUpsOptions,
  PersistedFollowUpDependency,
  PersistedFollowUpRecord,
  PersistedFollowUpReviewPolicy,
  PersistedFollowUpReviewState,
  PersistedManagedWorkerRecord,
  ReadWorkResultOptions,
  SecretaryFollowUpSummary,
  SecretaryWorkResultView,
  WorkerProfileRegistry,
} from '../types.js';
import type { ResolvedFollowUpConfig, TurnObservedFollowUpSnapshot } from './config.js';
import {
  buildFollowUpSummary,
  detectFollowUpCycle,
  invalidateFollowUpOwnedStageInDraft,
  propagateStaleAndBlockedInDraft,
} from './dependencies.js';
import type { FollowUpCreateParams, FollowUpUpdateParams } from './tools.js';

export interface FollowUpMutationDeps {
  readonly config: ResolvedFollowUpConfig;
  readonly store: SerializedSecretaryStore;
  readonly workerProfiles: WorkerProfileRegistry;
  readonly defaultWorkerProfileRef?: string;
  readonly proactiveEnabled: boolean;
  isBackgroundTurn(): boolean;
  getActiveUserRequest(): string;
  getObservedFollowUpsMap(): ReadonlyMap<string, TurnObservedFollowUpSnapshot> | undefined;
  recordObservedFollowUps(items: readonly PersistedFollowUpRecord[]): void;
  requireOwnedWorker(sessionId: string): Promise<PersistedManagedWorkerRecord>;
  resolveWorkResult(
    worker: PersistedManagedWorkerRecord,
    options?: ReadWorkResultOptions
  ): Promise<SecretaryWorkResultView>;
  isAutoContinuationPending(sessionId: string): boolean;
  scheduleBackgroundWakeup(): void;
  scheduleEvaluation(): void;
  stopAndCloseReviewer(
    reviewerSessionId: string,
    activeReviewerDeliveryId?: string
  ): Promise<{ readonly stoppedExecution: boolean; readonly withdrawnDeliveryIds: string[] }>;
}

export async function listFollowUpRecords(
  deps: FollowUpMutationDeps,
  options?: ListFollowUpsOptions
): Promise<readonly SecretaryFollowUpSummary[]> {
  const snap = deps.store.getSnapshot();
  const all = snap.followUps ?? [];
  const filtered = all.filter((f) => {
    if (options?.status !== undefined) {
      return f.status === options.status;
    }
    if (options?.includeTerminal === false) {
      return f.status !== 'completed' && f.status !== 'cancelled';
    }
    return true;
  });
  const limit = options?.limit ?? 50;
  const sliced = filtered.slice(0, limit);
  deps.recordObservedFollowUps(sliced);
  return Promise.all(
    sliced.map((f) =>
      buildFollowUpSummary({
        followUp: f,
        store: deps.store.getSnapshot(),
        resolveWorkResult: (w, opts) => deps.resolveWorkResult(w, opts),
        isAutoContinuationPending: (sid) => deps.isAutoContinuationPending(sid),
      })
    )
  );
}

export async function getFollowUpRecord(
  deps: FollowUpMutationDeps,
  followUpId: string
): Promise<SecretaryFollowUpSummary | undefined> {
  const snap = deps.store.getSnapshot();
  const found = (snap.followUps ?? []).find((f) => f.followUpId === followUpId);
  if (!found) return undefined;
  deps.recordObservedFollowUps([found]);
  return buildFollowUpSummary({
    followUp: found,
    store: snap,
    resolveWorkResult: (w, opts) => deps.resolveWorkResult(w, opts),
    isAutoContinuationPending: (sid) => deps.isAutoContinuationPending(sid),
  });
}

export async function createFollowUpRecord(
  deps: FollowUpMutationDeps,
  params: FollowUpCreateParams
): Promise<SecretaryFollowUpSummary> {
  if (!deps.config.enabled) {
    throw new SecretaryError('INVALID_CONFIG', 'Follow-ups are not enabled.');
  }
  const sourceUserRequest = deps.getActiveUserRequest();
  const availableRefs = Object.keys(deps.workerProfiles);

  let capabilityProfileRef: string | undefined;
  if (params.action === 'delegate_worker' || !params.action) {
    capabilityProfileRef = params.capabilityProfileRef
      ? validateSafeId('capabilityProfileRef', params.capabilityProfileRef)
      : (deps.defaultWorkerProfileRef ??
        (availableRefs.length === 1 ? availableRefs[0] : undefined));
    if (!capabilityProfileRef) {
      throw new SecretaryError(
        'PROFILE_NOT_FOUND',
        `capabilityProfileRef is required because ${availableRefs.length} profiles are configured.`
      );
    }
    if (!Object.hasOwn(deps.workerProfiles, capabilityProfileRef)) {
      throw new SecretaryError(
        'PROFILE_NOT_AUTHORIZED',
        `Unknown or unauthorized worker capability profile "${capabilityProfileRef}".`
      );
    }
  }

  if (params.review) {
    const revRef = validateSafeId('capabilityProfileRef', params.review.reviewerProfileRef);
    if (!Object.hasOwn(deps.workerProfiles, revRef)) {
      throw new SecretaryError(
        'PROFILE_NOT_AUTHORIZED',
        `Unknown or unauthorized reviewer capability profile "${revRef}".`
      );
    }
  }

  if (params.targetSessionId !== undefined) {
    const targetWorker = await deps.requireOwnedWorker(params.targetSessionId);
    if (getWorkerLifecycleStatus(targetWorker) === 'cancelled') {
      throw new SecretaryError(
        'WORK_CANCELLED',
        `Target worker "${targetWorker.sessionId}" is cancelled.`
      );
    }
  }

  const now = new Date().toISOString();
  const followUpId = `fu-${randomUUID()}`;

  const created = await deps.store.mutate((draft) => {
    const existing = draft.followUps ?? [];
    const activeCount = existing.filter(
      (f) => f.status !== 'completed' && f.status !== 'cancelled'
    ).length;
    if (activeCount >= deps.config.maxActiveFollowUps) {
      throw new SecretaryError(
        'FOLLOW_UP_CONFLICT',
        `Active follow-up limit (${deps.config.maxActiveFollowUps}) reached.`
      );
    }

    const persistedDeps: PersistedFollowUpDependency[] = [];
    for (const dep of params.dependsOn) {
      if (dep.kind === 'work' && dep.sessionId) {
        const sid = validateSafeId('sessionId', dep.sessionId);
        const w = draft.workers[sid];
        if (!w) {
          throw new SecretaryError(
            'SESSION_NOT_FOUND',
            `Dependency worker "${sid}" was not found or is not owned by this secretary.`
          );
        }
        if (getWorkerLifecycleStatus(w) === 'cancelled') {
          throw new SecretaryError(
            'WORK_CANCELLED',
            `Dependency worker "${sid}" is already cancelled.`
          );
        }
        const liveReqVer = getWorkerRequirementVersion(w);
        if (
          dep.expectedRequirementVersion !== undefined &&
          dep.expectedRequirementVersion !== liveReqVer
        ) {
          throw new SecretaryError(
            'REQUIREMENT_CONFLICT',
            `Dependency worker "${sid}" is at requirementVersion ${liveReqVer}, expected ${dep.expectedRequirementVersion}.`
          );
        }
        if (
          dep.expectedStageVersion !== undefined &&
          dep.expectedStageVersion !== w.currentStageVersion
        ) {
          throw new SecretaryError(
            'STAGE_CONFLICT',
            `Dependency worker "${sid}" is at stageVersion ${w.currentStageVersion}, expected ${dep.expectedStageVersion}.`
          );
        }
        persistedDeps.push({
          kind: 'work',
          sessionId: sid,
          pinnedRequirementVersion: liveReqVer,
        });
      } else if (dep.kind === 'follow_up' && dep.followUpId) {
        const up = existing.find((f) => f.followUpId === dep.followUpId);
        if (!up) {
          throw new SecretaryError(
            'FOLLOW_UP_NOT_FOUND',
            `Dependency follow-up "${dep.followUpId}" was not found.`
          );
        }
        if (up.status === 'cancelled') {
          throw new SecretaryError(
            'FOLLOW_UP_CANCELLED',
            `Dependency follow-up "${dep.followUpId}" is already cancelled.`
          );
        }
        if (dep.expectedVersion !== undefined && dep.expectedVersion !== up.version) {
          throw new SecretaryError(
            'FOLLOW_UP_CONFLICT',
            `Dependency follow-up "${dep.followUpId}" is at version ${up.version}, expected ${dep.expectedVersion}.`
          );
        }
        persistedDeps.push({
          kind: 'follow_up',
          followUpId: up.followUpId,
          pinnedFollowUpVersion: up.version,
        });
      }
    }

    const seq = draft.nextFollowUpSeq ?? 1;
    draft.nextFollowUpSeq = seq + 1;

    const reviewPolicy: PersistedFollowUpReviewPolicy | undefined = params.review
      ? {
          reviewerProfileRef: params.review.reviewerProfileRef,
          criteria: params.review.criteria,
          maxReworkRounds: params.review.maxReworkRounds ?? deps.config.defaultMaxReworkRounds,
          ...(params.review.useGoal !== undefined ? { useGoal: params.review.useGoal } : {}),
        }
      : undefined;

    const record: PersistedFollowUpRecord = {
      followUpId,
      seq,
      version: 1,
      title: params.title,
      action: params.action ?? 'delegate_worker',
      status: 'waiting',
      ...(params.taskBrief !== undefined ? { taskBrief: params.taskBrief } : {}),
      ...(capabilityProfileRef !== undefined ? { capabilityProfileRef } : {}),
      ...(params.targetSessionId !== undefined ? { targetSessionId: params.targetSessionId } : {}),
      useGoal: params.useGoal === true,
      ...(params.goalText !== undefined ? { goalText: params.goalText } : {}),
      ...(params.setFocus !== undefined ? { setFocus: params.setFocus } : {}),
      sourceUserRequest,
      dependsOn: persistedDeps,
      ...(reviewPolicy !== undefined ? { reviewPolicy } : {}),
      ...(reviewPolicy !== undefined
        ? {
            reviewState: {
              status: 'not_started',
              reworkCount: 0,
              totalReworkCount: 0,
              currentRound: 0,
              rejectedFingerprints: [],
              attempts: [],
            },
          }
        : {}),
      createdAt: now,
      updatedAt: now,
    };

    draft.followUps = appendBoundedFollowUp(draft.followUps, record);
    return record;
  });

  deps.recordObservedFollowUps([created]);
  deps.scheduleEvaluation();
  return buildFollowUpSummary({
    followUp: created,
    store: deps.store.getSnapshot(),
    resolveWorkResult: (w, opts) => deps.resolveWorkResult(w, opts),
    isAutoContinuationPending: (sid) => deps.isAutoContinuationPending(sid),
  });
}

export async function updateFollowUpRecord(
  deps: FollowUpMutationDeps,
  params: FollowUpUpdateParams
): Promise<SecretaryFollowUpSummary> {
  if (!deps.config.enabled) {
    throw new SecretaryError('INVALID_CONFIG', 'Follow-ups are not enabled.');
  }
  if (deps.isBackgroundTurn()) {
    throw new SecretaryError(
      'BACKGROUND_FORBIDDEN',
      'Background turns cannot modify follow-up commitments.'
    );
  }

  const observedMap = deps.getObservedFollowUpsMap();
  if (params.capabilityProfileRef !== undefined) {
    const ref = validateSafeId('capabilityProfileRef', params.capabilityProfileRef);
    if (!Object.hasOwn(deps.workerProfiles, ref)) {
      throw new SecretaryError(
        'PROFILE_NOT_AUTHORIZED',
        `Unknown or unauthorized worker capability profile "${ref}".`
      );
    }
  }
  if (params.review?.reviewerProfileRef !== undefined) {
    const ref = validateSafeId('capabilityProfileRef', params.review.reviewerProfileRef);
    if (!Object.hasOwn(deps.workerProfiles, ref)) {
      throw new SecretaryError(
        'PROFILE_NOT_AUTHORIZED',
        `Unknown or unauthorized reviewer capability profile "${ref}".`
      );
    }
  }

  const now = new Date().toISOString();
  const updated = await deps.store.mutate((draft) => {
    const existingList = draft.followUps ?? [];
    const cur = existingList.find((f) => f.followUpId === params.followUpId);
    if (!cur) {
      throw new SecretaryError(
        'FOLLOW_UP_NOT_FOUND',
        `Follow-up "${params.followUpId}" was not found.`
      );
    }
    if (params.expectedVersion !== undefined && params.expectedVersion !== cur.version) {
      throw new SecretaryError(
        'FOLLOW_UP_CONFLICT',
        `Follow-up "${cur.followUpId}" is at version ${cur.version}, expected ${params.expectedVersion}.`
      );
    }
    if (
      params.expectedTargetSessionId !== undefined &&
      params.expectedTargetSessionId !== cur.targetSessionId
    ) {
      throw new SecretaryError(
        'FOLLOW_UP_CONFLICT',
        `Follow-up "${cur.followUpId}" targets "${cur.targetSessionId ?? '(none)'}", expected "${params.expectedTargetSessionId}".`
      );
    }
    if (observedMap) {
      const obs = observedMap.get(cur.followUpId);
      if (!obs) {
        throw new SecretaryError(
          'STALE_REFERENCE',
          `Follow-up "${cur.followUpId}" was not observed in current turn; call follow_up_list first.`
        );
      }
      if (obs.version !== cur.version || obs.status !== cur.status) {
        throw new SecretaryError(
          'STALE_REFERENCE',
          `Follow-up "${cur.followUpId}" changed since observed in current turn.`
        );
      }
    }
    if (cur.status === 'cancelled') {
      throw new SecretaryError(
        'FOLLOW_UP_CANCELLED',
        `Follow-up "${cur.followUpId}" is cancelled and cannot be updated.`
      );
    }
    if (
      cur.status === 'dispatched' ||
      cur.status === 'reviewing' ||
      cur.status === 'rework_dispatched' ||
      cur.status === 'completed'
    ) {
      throw new SecretaryError(
        'FOLLOW_UP_CONFLICT',
        `Follow-up "${cur.followUpId}" is in status "${cur.status}" and cannot be updated in place.`
      );
    }

    let nextDeps: PersistedFollowUpDependency[] = [...cur.dependsOn];
    if (params.dependsOn !== undefined) {
      nextDeps = [];
      for (const dep of params.dependsOn) {
        if (dep.kind === 'work' && dep.sessionId) {
          const sid = validateSafeId('sessionId', dep.sessionId);
          const w = draft.workers[sid];
          if (!w) {
            throw new SecretaryError(
              'SESSION_NOT_FOUND',
              `Dependency worker "${sid}" was not found.`
            );
          }
          if (getWorkerLifecycleStatus(w) === 'cancelled') {
            throw new SecretaryError('WORK_CANCELLED', `Dependency worker "${sid}" is cancelled.`);
          }
          const liveReq = getWorkerRequirementVersion(w);
          if (
            dep.expectedRequirementVersion !== undefined &&
            dep.expectedRequirementVersion !== liveReq
          ) {
            throw new SecretaryError(
              'REQUIREMENT_CONFLICT',
              `Dependency worker "${sid}" is at v${liveReq}, expected v${dep.expectedRequirementVersion}.`
            );
          }
          nextDeps.push({
            kind: 'work',
            sessionId: sid,
            pinnedRequirementVersion: liveReq,
          });
        } else if (dep.kind === 'follow_up' && dep.followUpId) {
          if (dep.followUpId === cur.followUpId) {
            throw new SecretaryError(
              'FOLLOW_UP_CYCLE',
              `Follow-up "${cur.followUpId}" cannot depend on itself.`
            );
          }
          const up = existingList.find((f) => f.followUpId === dep.followUpId);
          if (!up) {
            throw new SecretaryError(
              'FOLLOW_UP_NOT_FOUND',
              `Dependency follow-up "${dep.followUpId}" was not found.`
            );
          }
          if (up.status === 'cancelled') {
            throw new SecretaryError(
              'FOLLOW_UP_CANCELLED',
              `Dependency follow-up "${dep.followUpId}" is cancelled.`
            );
          }
          if (dep.expectedVersion !== undefined && dep.expectedVersion !== up.version) {
            throw new SecretaryError(
              'FOLLOW_UP_CONFLICT',
              `Dependency follow-up "${dep.followUpId}" is at version ${up.version}, expected ${dep.expectedVersion}.`
            );
          }
          nextDeps.push({
            kind: 'follow_up',
            followUpId: up.followUpId,
            pinnedFollowUpVersion: up.version,
          });
        }
      }
      if (detectFollowUpCycle(existingList, cur.followUpId, nextDeps)) {
        throw new SecretaryError(
          'FOLLOW_UP_CYCLE',
          `Updating follow-up "${cur.followUpId}" dependencies would create a cycle.`
        );
      }
    } else if (params.rebindDependencies === true) {
      nextDeps = cur.dependsOn.map((dep) => {
        if (dep.kind === 'work' && dep.sessionId) {
          const w = draft.workers[dep.sessionId];
          if (!w || getWorkerLifecycleStatus(w) === 'cancelled') {
            throw new SecretaryError(
              'WORK_CANCELLED',
              `Cannot rebind cancelled/missing dependency worker "${dep.sessionId}".`
            );
          }
          return {
            kind: 'work' as const,
            sessionId: dep.sessionId,
            pinnedRequirementVersion: getWorkerRequirementVersion(w),
          };
        }
        if (dep.kind === 'follow_up' && dep.followUpId) {
          const up = existingList.find((f) => f.followUpId === dep.followUpId);
          if (!up || up.status === 'cancelled') {
            throw new SecretaryError(
              'FOLLOW_UP_CANCELLED',
              `Cannot rebind cancelled/missing dependency follow-up "${dep.followUpId}".`
            );
          }
          return {
            kind: 'follow_up' as const,
            followUpId: dep.followUpId,
            pinnedFollowUpVersion: up.version,
          };
        }
        return dep;
      });
    }

    let nextReviewPolicy = cur.reviewPolicy;
    if (params.review) {
      if (!cur.reviewPolicy && (!params.review.reviewerProfileRef || !params.review.criteria)) {
        throw new SecretaryError(
          'INVALID_CONFIG',
          'Adding review policy requires both reviewerProfileRef and criteria.'
        );
      }
      nextReviewPolicy = {
        reviewerProfileRef:
          params.review.reviewerProfileRef ?? (cur.reviewPolicy?.reviewerProfileRef as string),
        criteria: params.review.criteria ?? (cur.reviewPolicy?.criteria as string),
        maxReworkRounds:
          params.review.maxReworkRounds ??
          cur.reviewPolicy?.maxReworkRounds ??
          deps.config.defaultMaxReworkRounds,
        ...(params.review.useGoal !== undefined
          ? { useGoal: params.review.useGoal }
          : cur.reviewPolicy?.useGoal !== undefined
            ? { useGoal: cur.reviewPolicy.useGoal }
            : {}),
      };
    }

    // Preserve totalReworkCount / reworkCount across updates so budget cannot be infinitely reset!
    const nextReviewState: PersistedFollowUpReviewState | undefined =
      nextReviewPolicy !== undefined
        ? cur.reviewState
          ? {
              ...cur.reviewState,
              status:
                cur.reviewState.status === 'exhausted' || cur.reviewState.status === 'no_progress'
                  ? cur.reviewState.status
                  : 'not_started',
            }
          : {
              status: 'not_started',
              reworkCount: 0,
              totalReworkCount: 0,
              currentRound: 0,
              rejectedFingerprints: [],
              attempts: [],
            }
        : undefined;

    const copy: PersistedFollowUpRecord = {
      ...cur,
      version: cur.version + 1,
      title: params.title ?? cur.title,
      ...(params.taskBrief !== undefined
        ? { taskBrief: params.taskBrief }
        : cur.taskBrief !== undefined
          ? { taskBrief: cur.taskBrief }
          : {}),
      ...(params.capabilityProfileRef !== undefined
        ? { capabilityProfileRef: params.capabilityProfileRef }
        : cur.capabilityProfileRef !== undefined
          ? { capabilityProfileRef: cur.capabilityProfileRef }
          : {}),
      useGoal: params.useGoal !== undefined ? params.useGoal : cur.useGoal,
      ...(params.goalText !== undefined
        ? { goalText: params.goalText }
        : cur.goalText !== undefined
          ? { goalText: cur.goalText }
          : {}),
      dependsOn: nextDeps,
      ...(nextReviewPolicy !== undefined ? { reviewPolicy: nextReviewPolicy } : {}),
      ...(nextReviewState !== undefined ? { reviewState: nextReviewState } : {}),
      status: 'waiting',
      updatedAt: now,
    };
    invalidateFollowUpOwnedStageInDraft(
      draft,
      cur,
      'follow_up_updated',
      `Follow-up "${cur.followUpId}" updated in-place to v${cur.version + 1}.`,
      now
    );
    delete (copy as { blockedReasonCode?: string }).blockedReasonCode;
    delete (copy as { blockedReason?: string }).blockedReason;
    delete (copy as { stale?: boolean }).stale;
    delete (copy as { readyAt?: string }).readyAt;
    delete (copy as { sourceSnapshots?: unknown }).sourceSnapshots;
    delete (copy as { completedCandidate?: unknown }).completedCandidate;
    delete (copy as { targetStageVersion?: number }).targetStageVersion;
    delete (copy as { targetDeliveryId?: string }).targetDeliveryId;
    delete (copy as { targetExecutionId?: string }).targetExecutionId;
    delete (copy as { dispatchedAt?: string }).dispatchedAt;
    delete (copy as { completedAt?: string }).completedAt;
    if (copy.action === 'delegate_worker') {
      delete (copy as { targetSessionId?: string }).targetSessionId;
    }

    // Supersede old pending follow-up feedbacks on this followUpId.
    if (draft.pendingFeedbacks) {
      draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) =>
        fb.kind === 'follow_up' && fb.followUpId === cur.followUpId && fb.status === 'pending'
          ? {
              ...fb,
              status: 'superseded' as const,
              invalidationReason: 'follow_up_updated',
              updatedAt: now,
              resolvedAt: now,
            }
          : fb
      );
    }

    draft.followUps = appendBoundedFollowUp(draft.followUps, copy);
    return copy;
  });

  deps.recordObservedFollowUps([updated]);
  deps.scheduleEvaluation();
  return buildFollowUpSummary({
    followUp: updated,
    store: deps.store.getSnapshot(),
    resolveWorkResult: (w, opts) => deps.resolveWorkResult(w, opts),
    isAutoContinuationPending: (sid) => deps.isAutoContinuationPending(sid),
  });
}

export async function cancelFollowUpRecord(
  deps: FollowUpMutationDeps,
  options: CancelFollowUpOptions,
  requireTurnObservation: boolean
): Promise<CancelFollowUpResult> {
  if (requireTurnObservation && deps.isBackgroundTurn()) {
    throw new SecretaryError(
      'BACKGROUND_FORBIDDEN',
      'Background turns cannot cancel follow-up commitments.'
    );
  }
  const snap0 = deps.store.getSnapshot();
  const cur0 = (snap0.followUps ?? []).find((f) => f.followUpId === options.followUpId);
  if (!cur0) {
    throw new SecretaryError(
      'FOLLOW_UP_NOT_FOUND',
      `Follow-up "${options.followUpId}" was not found.`
    );
  }
  if (options.expectedVersion !== undefined && options.expectedVersion !== cur0.version) {
    throw new SecretaryError(
      'FOLLOW_UP_CONFLICT',
      `Follow-up "${cur0.followUpId}" is at version ${cur0.version}, expected ${options.expectedVersion}.`
    );
  }
  if (requireTurnObservation) {
    const observedMap = deps.getObservedFollowUpsMap();
    if (observedMap) {
      const obs = observedMap.get(cur0.followUpId);
      if (!obs) {
        throw new SecretaryError(
          'STALE_REFERENCE',
          `Follow-up "${cur0.followUpId}" was not observed in current turn; call follow_up_list first.`
        );
      }
      if (obs.version !== cur0.version || obs.status !== cur0.status) {
        throw new SecretaryError(
          'STALE_REFERENCE',
          `Follow-up "${cur0.followUpId}" changed since observed in current turn.`
        );
      }
    }
  }

  if (cur0.status === 'cancelled') {
    return Object.freeze({
      followUpId: cur0.followUpId,
      version: cur0.version,
      status: 'cancelled' as const,
      alreadyCancelled: true,
      stoppedExecution: false,
      withdrawnDeliveryIds: Object.freeze([]),
      cancelledAt: cur0.cancelledAt ?? cur0.updatedAt,
    });
  }

  // Stop active reviewer session if any.
  let stoppedExecution = false;
  let withdrawnDeliveryIds: string[] = [];
  const activeReviewerId = cur0.reviewState?.activeReviewerSessionId;
  if (activeReviewerId) {
    const stopped = await deps.stopAndCloseReviewer(
      activeReviewerId,
      cur0.reviewState?.activeReviewerDeliveryId
    );
    stoppedExecution = stopped.stoppedExecution;
    withdrawnDeliveryIds = stopped.withdrawnDeliveryIds;
  }

  const now = new Date().toISOString();
  const { cancelledRecord, downstreamBlocked } = await deps.store.mutate((draft) => {
    const cur = (draft.followUps ?? []).find((f) => f.followUpId === options.followUpId);
    if (!cur) {
      throw new SecretaryError(
        'FOLLOW_UP_NOT_FOUND',
        `Follow-up "${options.followUpId}" was not found.`
      );
    }
    const next: PersistedFollowUpRecord = {
      ...cur,
      version: cur.version + 1,
      status: 'cancelled',
      cancelledAt: now,
      ...(options.reason !== undefined ? { cancelReason: options.reason } : {}),
      updatedAt: now,
    };
    delete (next as { pendingDispatch?: unknown }).pendingDispatch;
    draft.followUps = appendBoundedFollowUp(draft.followUps, next);
    invalidateFollowUpOwnedStageInDraft(
      draft,
      cur,
      'follow_up_cancelled',
      options.reason ?? `Follow-up "${cur.followUpId}" cancelled.`,
      now
    );

    if (draft.pendingFeedbacks) {
      draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) =>
        fb.kind === 'follow_up' && fb.followUpId === cur.followUpId && fb.status === 'pending'
          ? {
              ...fb,
              status: 'superseded' as const,
              invalidationReason: 'follow_up_cancelled',
              updatedAt: now,
              resolvedAt: now,
            }
          : fb
      );
    }
    const downstreamBlockedNow = propagateStaleAndBlockedInDraft({
      draft,
      now,
      proactiveEnabled: deps.proactiveEnabled,
      secretarySessionId: draft.secretarySessionId,
    });
    return { cancelledRecord: next, downstreamBlocked: downstreamBlockedNow };
  });

  deps.recordObservedFollowUps([cancelledRecord]);
  if (downstreamBlocked && deps.proactiveEnabled) {
    deps.scheduleBackgroundWakeup();
  }

  return Object.freeze({
    followUpId: cancelledRecord.followUpId,
    version: cancelledRecord.version,
    status: 'cancelled' as const,
    alreadyCancelled: false,
    stoppedExecution,
    withdrawnDeliveryIds: Object.freeze(withdrawnDeliveryIds),
    cancelledAt: now,
  });
}
