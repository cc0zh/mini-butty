import { getCurrentStage } from '../reconcile.js';
import {
  doesFollowUpOwnWorkerStage,
  getWorkerLifecycleStatus,
  getWorkerRequirementVersion,
  getWorkerStageInvalidation,
} from '../requirements.js';
import { appendBoundedFeedback } from '../storage.js';
import type {
  PersistedFeedbackItem,
  PersistedFollowUpDependency,
  PersistedFollowUpRecord,
  PersistedFollowUpSourceSnapshot,
  PersistedManagedWorkerRecord,
  PersistedQuestionRecord,
  ReadWorkResultOptions,
  SecretaryFollowUpDependencyStatus,
  SecretaryFollowUpSummary,
  SecretaryStoreFile,
  SecretaryWorkResultView,
} from '../types.js';
import { buildFollowUpFeedbackItem, computeCandidateFingerprint } from './config.js';

export interface EvaluatedDependencyResult {
  readonly status: SecretaryFollowUpDependencyStatus;
  readonly snapshot?: PersistedFollowUpSourceSnapshot;
  readonly substantiveText?: string;
}

export async function evaluateFollowUpDependency(params: {
  readonly dep: PersistedFollowUpDependency;
  readonly store: SecretaryStoreFile;
  readonly resolveWorkResult: (
    worker: PersistedManagedWorkerRecord,
    options?: ReadWorkResultOptions
  ) => Promise<SecretaryWorkResultView>;
  readonly isAutoContinuationPending: (sessionId: string) => boolean;
  readonly visitedFollowUps?: Set<string>;
}): Promise<EvaluatedDependencyResult> {
  const { dep, store, resolveWorkResult, isAutoContinuationPending } = params;

  if (dep.kind === 'work') {
    const sessionId = dep.sessionId ?? '';
    const worker = store.workers[sessionId];
    if (!worker) {
      return {
        status: {
          kind: 'work',
          sourceId: sessionId,
          satisfied: false,
          terminalFailure: true,
          reasonCode: 'dependency_missing',
          reason: `Upstream worker "${sessionId}" is missing.`,
        },
      };
    }

    const reqVer = getWorkerRequirementVersion(worker);
    const stageVer = worker.currentStageVersion;
    const lifecycle = getWorkerLifecycleStatus(worker);

    if (lifecycle === 'cancelled') {
      return {
        status: {
          kind: 'work',
          sourceId: sessionId,
          satisfied: false,
          terminalFailure: true,
          reasonCode: 'dependency_cancelled',
          reason: `Upstream work [#${worker.assignmentSeq}] "${worker.title}" was cancelled.`,
          requirementVersion: reqVer,
          stageVersion: stageVer,
        },
      };
    }

    if (dep.pinnedRequirementVersion !== undefined && reqVer !== dep.pinnedRequirementVersion) {
      return {
        status: {
          kind: 'work',
          sourceId: sessionId,
          satisfied: false,
          terminalFailure: true,
          reasonCode: 'dependency_revised',
          reason: `Upstream work [#${worker.assignmentSeq}] "${worker.title}" requirement changed from v${dep.pinnedRequirementVersion} to v${reqVer}.`,
          requirementVersion: reqVer,
          stageVersion: stageVer,
        },
      };
    }

    if (lifecycle === 'paused') {
      return {
        status: {
          kind: 'work',
          sourceId: sessionId,
          satisfied: false,
          terminalFailure: false,
          reasonCode: 'dependency_paused',
          reason: `Upstream work [#${worker.assignmentSeq}] "${worker.title}" is paused.`,
          requirementVersion: reqVer,
          stageVersion: stageVer,
        },
      };
    }

    if (isAutoContinuationPending(sessionId)) {
      return {
        status: {
          kind: 'work',
          sourceId: sessionId,
          satisfied: false,
          terminalFailure: false,
          reasonCode: 'dependency_pending',
          reason: `Upstream work [#${worker.assignmentSeq}] "${worker.title}" auto-continuation is still running.`,
          requirementVersion: reqVer,
          stageVersion: stageVer,
        },
      };
    }

    const stage = getCurrentStage(worker);
    const stageInvalidation = stage
      ? getWorkerStageInvalidation(worker, stage, store.followUps)
      : undefined;
    if (stageInvalidation !== undefined) {
      return {
        status: {
          kind: 'work',
          sourceId: sessionId,
          satisfied: false,
          terminalFailure: true,
          reasonCode: 'dependency_revised',
          reason: stageInvalidation.reason,
          requirementVersion: reqVer,
          stageVersion: stageVer,
        },
      };
    }
    if (!stage || stage.settlement === 'pending') {
      return {
        status: {
          kind: 'work',
          sourceId: sessionId,
          satisfied: false,
          terminalFailure: false,
          reasonCode: 'dependency_pending',
          reason: `Upstream work [#${worker.assignmentSeq}] "${worker.title}" is still running.`,
          requirementVersion: reqVer,
          stageVersion: stageVer,
        },
      };
    }

    const result = await resolveWorkResult(worker);
    if (!result.available) {
      const nonTerminal =
        result.verificationStatus === 'pending' ||
        result.verificationStatus === 'waiting_answer' ||
        result.verificationStatus === 'paused' ||
        result.verificationStatus === 'not_dispatched';
      const reasonCode =
        result.verificationStatus === 'stale_requirement'
          ? 'dependency_revised'
          : `dependency_${result.verificationStatus}`;
      return {
        status: {
          kind: 'work',
          sourceId: sessionId,
          satisfied: false,
          terminalFailure: !nonTerminal,
          reasonCode,
          reason: result.reason,
          requirementVersion: reqVer,
          stageVersion: stageVer,
          ...(result.executionId !== undefined ? { executionId: result.executionId } : {}),
        },
      };
    }

    const { fingerprint, substantiveText } = computeCandidateFingerprint(result);
    if (substantiveText.length === 0) {
      return {
        status: {
          kind: 'work',
          sourceId: sessionId,
          satisfied: false,
          terminalFailure: true,
          reasonCode: 'dependency_unverified_no_result',
          reason: `Upstream work [#${worker.assignmentSeq}] "${worker.title}" produced empty output.`,
          requirementVersion: reqVer,
          stageVersion: stageVer,
          ...(result.executionId !== undefined ? { executionId: result.executionId } : {}),
        },
      };
    }

    return {
      status: {
        kind: 'work',
        sourceId: sessionId,
        satisfied: true,
        terminalFailure: false,
        reasonCode: 'satisfied',
        reason: 'Verified upstream deliverable available.',
        requirementVersion: reqVer,
        stageVersion: result.stageVersion,
        ...(result.executionId !== undefined ? { executionId: result.executionId } : {}),
      },
      snapshot: {
        kind: 'work',
        sourceId: sessionId,
        sessionId: worker.sessionId,
        assignmentSeq: worker.assignmentSeq,
        title: worker.title,
        requirementVersion: reqVer,
        stageVersion: result.stageVersion,
        ...(result.executionId !== undefined ? { executionId: result.executionId } : {}),
        deliveryId: result.deliveryId ?? stage.deliveryId,
        ...(result.goalResult?.resultId !== undefined
          ? { resultId: result.goalResult.resultId }
          : {}),
        assistantEntryIds: result.messages.map((m) => m.entryId),
        contentFingerprint: fingerprint,
      },
      substantiveText,
    };
  }

  // kind === 'follow_up'
  const followUpId = dep.followUpId ?? '';
  const visited = params.visitedFollowUps ?? new Set<string>();
  if (visited.has(followUpId)) {
    return {
      status: {
        kind: 'follow_up',
        sourceId: followUpId,
        satisfied: false,
        terminalFailure: true,
        reasonCode: 'dependency_cycle',
        reason: `Cycle detected at follow-up "${followUpId}".`,
      },
    };
  }
  visited.add(followUpId);

  const upstream = (store.followUps ?? []).find((f) => f.followUpId === followUpId);
  if (!upstream) {
    return {
      status: {
        kind: 'follow_up',
        sourceId: followUpId,
        satisfied: false,
        terminalFailure: true,
        reasonCode: 'dependency_missing',
        reason: `Upstream follow-up "${followUpId}" was not found.`,
      },
    };
  }

  if (upstream.status === 'cancelled') {
    return {
      status: {
        kind: 'follow_up',
        sourceId: followUpId,
        satisfied: false,
        terminalFailure: true,
        reasonCode: 'dependency_cancelled',
        reason: `Upstream follow-up "${upstream.title}" was cancelled.`,
      },
    };
  }

  if (upstream.stale === true) {
    return {
      status: {
        kind: 'follow_up',
        sourceId: followUpId,
        satisfied: false,
        terminalFailure: true,
        reasonCode: 'dependency_stale',
        reason: `Upstream follow-up "${upstream.title}" became stale after its own inputs changed.`,
      },
    };
  }

  if (upstream.status === 'blocked') {
    return {
      status: {
        kind: 'follow_up',
        sourceId: followUpId,
        satisfied: false,
        terminalFailure: true,
        reasonCode: upstream.blockedReasonCode ?? 'dependency_blocked',
        reason: `Upstream follow-up "${upstream.title}" is blocked (${upstream.blockedReason ?? 'blocked'}).`,
      },
    };
  }

  if (upstream.status !== 'completed') {
    return {
      status: {
        kind: 'follow_up',
        sourceId: followUpId,
        satisfied: false,
        terminalFailure: false,
        reasonCode: `dependency_${upstream.status}`,
        reason: `Upstream follow-up "${upstream.title}" is currently ${upstream.status}.`,
      },
    };
  }

  if (upstream.reviewPolicy && upstream.reviewState?.status !== 'passed') {
    return {
      status: {
        kind: 'follow_up',
        sourceId: followUpId,
        satisfied: false,
        terminalFailure: true,
        reasonCode: 'dependency_review_not_passed',
        reason: `Upstream follow-up "${upstream.title}" did not pass required independent review.`,
      },
    };
  }

  const candidate = upstream.completedCandidate;
  if (!candidate) {
    return {
      status: {
        kind: 'follow_up',
        sourceId: followUpId,
        satisfied: false,
        terminalFailure: true,
        reasonCode: 'dependency_unverified_no_result',
        reason: `Upstream follow-up "${upstream.title}" has no verified completed candidate.`,
      },
    };
  }

  const worker = store.workers[candidate.sessionId];
  if (!worker || getWorkerLifecycleStatus(worker) === 'cancelled') {
    return {
      status: {
        kind: 'follow_up',
        sourceId: followUpId,
        satisfied: false,
        terminalFailure: true,
        reasonCode: 'dependency_cancelled',
        reason: `Upstream follow-up worker "${candidate.sessionId}" is missing or cancelled.`,
      },
    };
  }

  if (
    getWorkerRequirementVersion(worker) !== candidate.requirementVersion ||
    worker.currentStageVersion !== candidate.stageVersion
  ) {
    return {
      status: {
        kind: 'follow_up',
        sourceId: followUpId,
        satisfied: false,
        terminalFailure: true,
        reasonCode: 'dependency_stale',
        reason: `Upstream follow-up "${upstream.title}" candidate v${candidate.requirementVersion}/s${candidate.stageVersion} is superseded by live worker v${getWorkerRequirementVersion(worker)}/s${worker.currentStageVersion}.`,
      },
    };
  }

  const result = await resolveWorkResult(worker);
  if (!result.available) {
    return {
      status: {
        kind: 'follow_up',
        sourceId: followUpId,
        satisfied: false,
        terminalFailure: true,
        reasonCode: 'dependency_stale',
        reason: result.reason,
      },
    };
  }

  const { fingerprint, substantiveText } = computeCandidateFingerprint(result);
  if (fingerprint !== candidate.contentFingerprint || substantiveText.length === 0) {
    return {
      status: {
        kind: 'follow_up',
        sourceId: followUpId,
        satisfied: false,
        terminalFailure: true,
        reasonCode: 'dependency_stale',
        reason: `Upstream follow-up "${upstream.title}" candidate fingerprint mismatch.`,
      },
    };
  }

  return {
    status: {
      kind: 'follow_up',
      sourceId: followUpId,
      satisfied: true,
      terminalFailure: false,
      reasonCode: 'satisfied',
      reason: 'Verified upstream follow-up deliverable available.',
      requirementVersion: candidate.requirementVersion,
      stageVersion: candidate.stageVersion,
      ...(candidate.executionId !== undefined ? { executionId: candidate.executionId } : {}),
    },
    snapshot: {
      kind: 'follow_up',
      sourceId: followUpId,
      sessionId: worker.sessionId,
      assignmentSeq: worker.assignmentSeq,
      title: upstream.title,
      requirementVersion: candidate.requirementVersion,
      stageVersion: candidate.stageVersion,
      ...(candidate.executionId !== undefined ? { executionId: candidate.executionId } : {}),
      deliveryId: candidate.deliveryId,
      ...(candidate.resultId !== undefined ? { resultId: candidate.resultId } : {}),
      assistantEntryIds: [...candidate.assistantEntryIds],
      contentFingerprint: fingerprint,
      ...(upstream.reviewPolicy ? { reviewPassed: true } : {}),
    },
    substantiveText,
  };
}

export function detectFollowUpCycle(
  followUps: readonly PersistedFollowUpRecord[],
  rootFollowUpId: string,
  newDeps: readonly PersistedFollowUpDependency[]
): boolean {
  const depsById = new Map<string, readonly PersistedFollowUpDependency[]>(
    followUps.map((f) => [f.followUpId, f.dependsOn])
  );
  depsById.set(rootFollowUpId, newDeps);

  const stack = newDeps
    .filter((d) => d.kind === 'follow_up' && d.followUpId !== undefined)
    .map((d) => d.followUpId as string);
  const visited = new Set<string>();
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) continue;
    if (cur === rootFollowUpId) {
      return true;
    }
    if (visited.has(cur)) continue;
    visited.add(cur);
    const deps = depsById.get(cur) ?? [];
    for (const d of deps) {
      if (d.kind === 'follow_up' && d.followUpId) {
        stack.push(d.followUpId);
      }
    }
  }
  return false;
}

export interface FollowUpPropagationDraft {
  followUps?: PersistedFollowUpRecord[];
  pendingFeedbacks?: PersistedFeedbackItem[];
  questions?: PersistedQuestionRecord[];
  workers: Record<string, PersistedManagedWorkerRecord>;
}

export function invalidateFollowUpOwnedStageInDraft(
  draft: {
    pendingFeedbacks?: PersistedFeedbackItem[];
    questions?: PersistedQuestionRecord[];
    workers: Record<string, PersistedManagedWorkerRecord>;
  },
  fu: PersistedFollowUpRecord,
  reasonCode: string,
  reason: string,
  now: string
): void {
  const targetSessionId = fu.targetSessionId ?? fu.pendingDispatch?.sessionId;
  if (!targetSessionId) {
    return;
  }
  const worker = draft.workers[targetSessionId];
  if (!worker) {
    return;
  }
  const invalidatedStages = new Set<number>();
  let changed = false;
  const nextStages = worker.stages.map((s) => {
    if (!doesFollowUpOwnWorkerStage(fu, worker.sessionId, s)) {
      return s;
    }
    invalidatedStages.add(s.stageVersion);
    if (s.invalidatedReasonCode !== undefined) {
      return s;
    }
    changed = true;
    return {
      ...s,
      invalidatedReasonCode: reasonCode,
      invalidatedReason: reason,
      invalidatedByFollowUpId: fu.followUpId,
      invalidatedByFollowUpVersion: fu.version,
      invalidatedAt: now,
    };
  });
  if (changed) {
    draft.workers[targetSessionId] = {
      ...worker,
      stages: nextStages,
      updatedAt: now,
    };
  }
  if (invalidatedStages.size === 0) {
    return;
  }
  if (draft.pendingFeedbacks) {
    draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) =>
      fb.kind !== 'follow_up' &&
      fb.sourceSessionId === targetSessionId &&
      invalidatedStages.has(fb.stageVersion) &&
      fb.status === 'pending'
        ? {
            ...fb,
            status: 'superseded' as const,
            invalidationReason: reasonCode,
            updatedAt: now,
            resolvedAt: now,
          }
        : fb
    );
  }
  if (draft.questions) {
    const invalidatedWorkerQIds = new Set<string>();
    draft.questions = draft.questions.map((q) => {
      if (
        q.askerRole === 'worker' &&
        q.sourceSessionId === targetSessionId &&
        q.stageVersion !== undefined &&
        invalidatedStages.has(q.stageVersion) &&
        (q.status === 'pending_secretary' ||
          q.status === 'escalated_to_user' ||
          q.status === 'pending_user')
      ) {
        invalidatedWorkerQIds.add(q.questionId);
        return {
          ...q,
          status: 'superseded' as const,
          invalidationReason: reasonCode,
          updatedAt: now,
        };
      }
      return q;
    });
    if (invalidatedWorkerQIds.size > 0) {
      draft.questions = draft.questions.map((q) =>
        q.linkedWorkerQuestionId &&
        invalidatedWorkerQIds.has(q.linkedWorkerQuestionId) &&
        q.status === 'pending_user'
          ? {
              ...q,
              status: 'superseded' as const,
              invalidationReason: reasonCode,
              updatedAt: now,
            }
          : q
      );
    }
  }
}

export function propagateStaleAndBlockedInDraft(params: {
  readonly draft: FollowUpPropagationDraft;
  readonly now: string;
  readonly proactiveEnabled: boolean;
  readonly secretarySessionId: string;
}): boolean {
  const { draft, now, proactiveEnabled, secretarySessionId } = params;
  if (!draft.followUps || draft.followUps.length === 0) {
    return false;
  }
  let anyBlocked = false;
  const byId = new Map(draft.followUps.map((f) => [f.followUpId, f]));
  const markBlocked = (
    fu: PersistedFollowUpRecord,
    reasonCode: string,
    reason: string,
    markStale: boolean
  ): PersistedFollowUpRecord => {
    anyBlocked = true;
    const nextFu: PersistedFollowUpRecord = {
      ...fu,
      status: 'blocked',
      ...(markStale ? { stale: true } : {}),
      blockedReasonCode: reasonCode,
      blockedReason: reason,
      updatedAt: now,
    };
    if (markStale) {
      invalidateFollowUpOwnedStageInDraft(draft, nextFu, reasonCode, reason, now);
    }
    if (proactiveEnabled) {
      const fb = buildFollowUpFeedbackItem({
        followUp: nextFu,
        outcome: 'follow_up_blocked',
        preview: reason,
        now,
        secretarySessionId,
        workers: draft.workers,
      });
      if (!(draft.pendingFeedbacks ?? []).some((item) => item.dedupeKey === fb.dedupeKey)) {
        draft.pendingFeedbacks = appendBoundedFeedback(draft.pendingFeedbacks, fb);
      }
    }
    return nextFu;
  };

  let changed = true;
  while (changed) {
    changed = false;
    draft.followUps = draft.followUps.map((fu) => {
      if (fu.status === 'cancelled' || (fu.status === 'blocked' && fu.stale === true)) {
        return fu;
      }
      for (const dep of fu.dependsOn) {
        if (dep.kind === 'work' && dep.sessionId) {
          const w = draft.workers[dep.sessionId];
          if (!w || getWorkerLifecycleStatus(w) === 'cancelled') {
            if (fu.status !== 'blocked') {
              changed = true;
              const wasStarted =
                fu.status === 'dispatched' ||
                fu.status === 'reviewing' ||
                fu.status === 'rework_dispatched' ||
                fu.status === 'completed';
              return markBlocked(
                fu,
                'dependency_cancelled',
                `Upstream work "${dep.sessionId}" was cancelled.`,
                wasStarted
              );
            }
          } else if (
            dep.pinnedRequirementVersion !== undefined &&
            getWorkerRequirementVersion(w) !== dep.pinnedRequirementVersion
          ) {
            const wasStarted =
              fu.status === 'dispatched' ||
              fu.status === 'reviewing' ||
              fu.status === 'rework_dispatched' ||
              fu.status === 'completed';
            if (fu.status !== 'blocked' || (wasStarted && !fu.stale)) {
              changed = true;
              return markBlocked(
                fu,
                'dependency_revised',
                `Upstream work [#${w.assignmentSeq}] "${w.title}" requirement revised from v${dep.pinnedRequirementVersion} to v${getWorkerRequirementVersion(w)}.`,
                wasStarted
              );
            }
          } else if (
            fu.sourceSnapshots &&
            !(
              dep.sessionId === fu.targetSessionId &&
              (fu.action === 'review_work' || fu.action === 'continue_worker')
            )
          ) {
            const snap = fu.sourceSnapshots.find(
              (s) => s.kind === 'work' && s.sourceId === dep.sessionId
            );
            if (snap && w.currentStageVersion !== snap.stageVersion) {
              if (fu.status !== 'blocked' || !fu.stale) {
                changed = true;
                return markBlocked(
                  fu,
                  'dependency_changed',
                  `Upstream work [#${w.assignmentSeq}] "${w.title}" moved from stage v${snap.stageVersion} to v${w.currentStageVersion}.`,
                  true
                );
              }
            }
          }
        } else if (dep.kind === 'follow_up' && dep.followUpId) {
          const up = byId.get(dep.followUpId);
          if (!up || up.status === 'cancelled') {
            if (fu.status !== 'blocked') {
              changed = true;
              const wasStarted =
                fu.status === 'dispatched' ||
                fu.status === 'reviewing' ||
                fu.status === 'rework_dispatched' ||
                fu.status === 'completed';
              return markBlocked(
                fu,
                'dependency_cancelled',
                `Upstream follow-up "${dep.followUpId}" was cancelled.`,
                wasStarted
              );
            }
          } else if (up.stale === true || up.status === 'blocked') {
            const wasStarted =
              fu.status === 'dispatched' ||
              fu.status === 'reviewing' ||
              fu.status === 'rework_dispatched' ||
              fu.status === 'completed';
            if (fu.status !== 'blocked' || (wasStarted && !fu.stale)) {
              changed = true;
              return markBlocked(
                fu,
                up.stale ? 'dependency_stale' : 'dependency_blocked',
                `Upstream follow-up "${up.title}" is ${up.stale ? 'stale' : 'blocked'}.`,
                wasStarted
              );
            }
          }
        }
      }
      if ((fu.action === 'review_work' || fu.action === 'continue_worker') && fu.targetSessionId) {
        const targetW = draft.workers[fu.targetSessionId];
        if (!targetW || getWorkerLifecycleStatus(targetW) === 'cancelled') {
          if (fu.status !== 'blocked') {
            changed = true;
            const wasStarted =
              fu.status === 'dispatched' ||
              fu.status === 'reviewing' ||
              fu.status === 'rework_dispatched' ||
              fu.status === 'completed';
            return markBlocked(
              fu,
              'target_cancelled',
              `Target worker "${fu.targetSessionId}" was cancelled.`,
              wasStarted
            );
          }
        } else if (
          fu.status === 'reviewing' &&
          fu.reviewState?.activeCandidate &&
          (getWorkerRequirementVersion(targetW) !==
            fu.reviewState.activeCandidate.requirementVersion ||
            targetW.currentStageVersion !== fu.reviewState.activeCandidate.stageVersion)
        ) {
          changed = true;
          return markBlocked(
            fu,
            'target_changed_during_review',
            `Target work "${targetW.title}" changed while independent review was in progress.`,
            true
          );
        }
      }
      return fu;
    });
    for (const f of draft.followUps) {
      byId.set(f.followUpId, f);
    }
  }
  return anyBlocked;
}

export async function buildFollowUpSummary(params: {
  readonly followUp: PersistedFollowUpRecord;
  readonly store: SecretaryStoreFile;
  readonly resolveWorkResult: (
    worker: PersistedManagedWorkerRecord,
    options?: ReadWorkResultOptions
  ) => Promise<SecretaryWorkResultView>;
  readonly isAutoContinuationPending: (sessionId: string) => boolean;
}): Promise<SecretaryFollowUpSummary> {
  const { followUp, store, resolveWorkResult, isAutoContinuationPending } = params;
  const depStatuses = await Promise.all(
    followUp.dependsOn.map((dep) =>
      evaluateFollowUpDependency({
        dep,
        store,
        resolveWorkResult,
        isAutoContinuationPending,
      }).then((r) => r.status)
    )
  );
  return Object.freeze({
    ...followUp,
    dependencyStatuses: Object.freeze(depStatuses),
  });
}
