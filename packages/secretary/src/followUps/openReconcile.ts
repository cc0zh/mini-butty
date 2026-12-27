import type { SessionRuntime } from '@mini-butty/runtime';
import { mergeToolFailures } from '../reconcile.js';
import { getWorkerRequirementVersion } from '../requirements.js';
import type { SerializedSecretaryStore } from '../storage.js';
import type {
  PersistedWorkerStageRecord,
  SecretaryStageSettlementStatus,
  SecretaryToolFailureSummary,
} from '../types.js';
import { propagateStaleAndBlockedInDraft } from './dependencies.js';
import type { ReviewerSettledParams } from './review.js';

export interface FollowUpOpenReconcileDeps {
  readonly enabled: boolean;
  readonly projectId: string;
  readonly workspace: string;
  readonly store: SerializedSecretaryStore;
  readonly runtime: SessionRuntime;
  readonly proactiveEnabled: boolean;
  handleTargetWorkerSettled(followUpId: string): Promise<void>;
  handleReviewerSettled(params: ReviewerSettledParams): Promise<void>;
}

interface PendingDispatchReconcileInfo {
  readonly foundInRuntime: boolean;
  readonly interrupted: boolean;
  readonly originExecutionId?: string;
  readonly executionId?: string;
  readonly latestDeliveryId?: string;
  readonly runId?: string;
  readonly acceptedAt?: string;
  readonly settlement?: SecretaryStageSettlementStatus;
  readonly executed?: boolean;
  readonly outcome?: PersistedWorkerStageRecord['outcome'];
  readonly stopReason?: string;
  readonly errorCode?: string;
  readonly reasonCode?: string;
  readonly assistantEntryIds?: readonly string[];
  readonly entryAssociation?: PersistedWorkerStageRecord['entryAssociation'];
  readonly resultId?: string;
  readonly goalId?: string;
  readonly goalRevision?: number;
  readonly goalSettlementStatus?: PersistedWorkerStageRecord['goalSettlementStatus'];
  readonly goalSettlementReason?: PersistedWorkerStageRecord['goalSettlementReason'];
  readonly externalWaitRequested?: boolean;
  readonly toolFailures?: readonly SecretaryToolFailureSummary[];
  readonly settledAt?: string;
}

export async function reconcileFollowUpsOnOpenState(
  deps: FollowUpOpenReconcileDeps
): Promise<void> {
  if (!deps.enabled) {
    return;
  }
  const snap = deps.store.getSnapshot();
  const followUps = snap.followUps ?? [];
  if (followUps.length === 0) {
    return;
  }

  // 1. Reconcile any active or pending-dispatch reviewer sessions first.
  const reviewerSettlements = new Map<
    string,
    {
      readonly settled: boolean;
      readonly interrupted: boolean;
      readonly executed: boolean;
      readonly outcome?: string;
      readonly errorCode?: string;
      readonly reasonCode?: string;
      readonly executionId?: string;
    }
  >();

  for (const fu of followUps) {
    const pd = fu.pendingDispatch;
    const revSessionId =
      fu.reviewState?.activeReviewerSessionId ?? (pd?.kind === 'review' ? pd.sessionId : undefined);
    const revDeliveryId =
      fu.reviewState?.activeReviewerDeliveryId ??
      (pd?.kind === 'review' ? pd.deliveryId : undefined);
    if ((fu.status === 'reviewing' || pd?.kind === 'review') && revSessionId && revDeliveryId) {
      const revSummary = await deps.runtime
        .reconcileSession({
          projectId: deps.projectId,
          sessionId: revSessionId,
          workspace: deps.workspace,
        })
        .catch(() => undefined);
      const tracesRes = await deps.runtime
        .listExecutionTraces({
          projectId: deps.projectId,
          sessionId: revSessionId,
          workspace: deps.workspace,
          limit: 16,
        })
        .catch(() => undefined);
      const trace = tracesRes?.traces.find((t) => t.deliveryId === revDeliveryId);
      if (trace) {
        reviewerSettlements.set(fu.followUpId, {
          settled: trace.settled,
          interrupted: revSummary?.status === 'interrupted' || trace.interrupted,
          executed: trace.executed,
          ...(trace.outcome !== undefined ? { outcome: trace.outcome } : {}),
          ...(trace.errorCode !== undefined ? { errorCode: trace.errorCode } : {}),
          ...(trace.reasonCode !== undefined ? { reasonCode: trace.reasonCode } : {}),
          executionId: trace.executionId,
        });
      } else if (revSummary?.status === 'interrupted') {
        reviewerSettlements.set(fu.followUpId, {
          settled: true,
          interrupted: true,
          executed: true,
        });
      }
    } else if (pd && pd.kind === 'review') {
      await deps.runtime
        .reconcileSession({
          projectId: deps.projectId,
          sessionId: pd.sessionId,
          workspace: deps.workspace,
        })
        .catch(() => undefined);
    }
  }

  // 2. Check pendingDispatch for worker / rework / review without blindly replaying.
  const workerPendingResults = new Map<string, PendingDispatchReconcileInfo>();

  for (const fu of followUps) {
    const pd = fu.pendingDispatch;
    if (!pd) continue;
    const summary = await deps.runtime
      .getSession({
        projectId: deps.projectId,
        sessionId: pd.sessionId,
        workspace: deps.workspace,
      })
      .catch(() => undefined);

    if (pd.kind === 'worker' || pd.kind === 'rework') {
      const workerRec = snap.workers[pd.sessionId];
      const knownDeliveryIds: string[] = [pd.deliveryId];
      const knownExecutionIds: string[] = [];
      if (workerRec) {
        for (const s of workerRec.stages) {
          knownDeliveryIds.push(s.deliveryId);
          if (s.latestDeliveryId !== undefined) {
            knownDeliveryIds.push(s.latestDeliveryId);
          }
          if (s.originExecutionId !== undefined) {
            knownExecutionIds.push(s.originExecutionId);
          }
          if (s.executionId !== undefined) {
            knownExecutionIds.push(s.executionId);
          }
        }
      }
      const expectedGoalId = workerRec?.goalMode === 'goal' ? workerRec.goalId : undefined;
      const chainResult = await deps.runtime
        .resolveExecutionChain({
          projectId: deps.projectId,
          sessionId: pd.sessionId,
          workspace: deps.workspace,
          deliveryId: pd.deliveryId,
          ...(expectedGoalId !== undefined ? { expectedGoalId } : {}),
          acceptedAt: pd.createdAt,
          knownDeliveryIds,
          knownExecutionIds,
        })
        .catch(() => undefined);

      if (chainResult?.status === 'resolved') {
        const { anchor, finalTrace, chain: chainTraces } = chainResult;
        const nextSettlement: SecretaryStageSettlementStatus =
          summary?.status === 'interrupted' || finalTrace.interrupted
            ? 'interrupted'
            : !finalTrace.settled
              ? 'unsettled_unknown'
              : !finalTrace.executed
                ? 'cancelled_pre_exec'
                : 'settled';
        const targetResultId =
          nextSettlement === 'settled' ? finalTrace.goalSettlement?.resultId : undefined;
        const targetEntries = nextSettlement === 'settled' ? [...finalTrace.assistantEntryIds] : [];
        const targetLatestDeliveryId =
          finalTrace.deliveryId !== undefined && finalTrace.deliveryId !== pd.deliveryId
            ? finalTrace.deliveryId
            : undefined;
        const aggFailures = mergeToolFailures(
          [],
          chainTraces.flatMap((trace) =>
            (trace.tools ?? [])
              .filter((t) => t.isError)
              .map((t) => ({
                toolName: t.toolName,
                stage: t.stage,
                ...(t.reasonCode !== undefined ? { reasonCode: t.reasonCode } : {}),
              }))
          )
        );
        workerPendingResults.set(fu.followUpId, {
          foundInRuntime: true,
          interrupted: summary?.status === 'interrupted' || finalTrace.interrupted,
          originExecutionId: anchor.executionId,
          executionId: finalTrace.executionId,
          ...(targetLatestDeliveryId !== undefined
            ? { latestDeliveryId: targetLatestDeliveryId }
            : {}),
          runId: finalTrace.runId,
          acceptedAt: anchor.startedAt ?? pd.createdAt,
          settlement: nextSettlement,
          executed: finalTrace.executed,
          outcome: finalTrace.outcome,
          ...(finalTrace.stopReason !== undefined ? { stopReason: finalTrace.stopReason } : {}),
          ...(finalTrace.errorCode !== undefined ? { errorCode: finalTrace.errorCode } : {}),
          ...(finalTrace.reasonCode !== undefined ? { reasonCode: finalTrace.reasonCode } : {}),
          assistantEntryIds: targetEntries,
          entryAssociation: finalTrace.entryAssociation,
          ...(targetResultId !== undefined ? { resultId: targetResultId } : {}),
          ...(finalTrace.goalSettlement?.goalId !== undefined
            ? { goalId: finalTrace.goalSettlement.goalId }
            : {}),
          ...(finalTrace.goalSettlement?.revision !== undefined
            ? { goalRevision: finalTrace.goalSettlement.revision }
            : {}),
          ...(finalTrace.goalSettlement?.status !== undefined
            ? { goalSettlementStatus: finalTrace.goalSettlement.status }
            : {}),
          ...(finalTrace.goalSettlement?.reason !== undefined
            ? { goalSettlementReason: finalTrace.goalSettlement.reason }
            : {}),
          ...(finalTrace.externalWaitRequested === true ? { externalWaitRequested: true } : {}),
          toolFailures: aggFailures,
          settledAt: finalTrace.settledAt,
        });
        continue;
      }
    }

    const tracesRes = await deps.runtime
      .listExecutionTraces({
        projectId: deps.projectId,
        sessionId: pd.sessionId,
        workspace: deps.workspace,
        limit: 16,
      })
      .catch(() => undefined);
    const matchedTrace = tracesRes?.traces.find((t) => t.deliveryId === pd.deliveryId);
    const traceSettlement: SecretaryStageSettlementStatus | undefined = matchedTrace
      ? summary?.status === 'interrupted' || matchedTrace.interrupted
        ? 'interrupted'
        : !matchedTrace.settled
          ? 'unsettled_unknown'
          : !matchedTrace.executed
            ? 'cancelled_pre_exec'
            : 'settled'
      : undefined;
    workerPendingResults.set(fu.followUpId, {
      foundInRuntime: matchedTrace !== undefined,
      interrupted: summary?.status === 'interrupted' || matchedTrace?.interrupted === true,
      ...(matchedTrace?.executionId !== undefined
        ? { originExecutionId: matchedTrace.executionId, executionId: matchedTrace.executionId }
        : {}),
      ...(matchedTrace?.runId !== undefined ? { runId: matchedTrace.runId } : {}),
      ...(matchedTrace?.startedAt !== undefined ? { acceptedAt: matchedTrace.startedAt } : {}),
      ...(traceSettlement !== undefined ? { settlement: traceSettlement } : {}),
      ...(matchedTrace !== undefined ? { executed: matchedTrace.executed } : {}),
      ...(matchedTrace?.outcome !== undefined ? { outcome: matchedTrace.outcome } : {}),
      ...(matchedTrace?.stopReason !== undefined ? { stopReason: matchedTrace.stopReason } : {}),
      ...(matchedTrace?.errorCode !== undefined ? { errorCode: matchedTrace.errorCode } : {}),
      ...(matchedTrace?.reasonCode !== undefined ? { reasonCode: matchedTrace.reasonCode } : {}),
      ...(matchedTrace !== undefined
        ? {
            assistantEntryIds:
              traceSettlement === 'settled' ? [...matchedTrace.assistantEntryIds] : [],
            entryAssociation: matchedTrace.entryAssociation,
            ...(traceSettlement === 'settled' && matchedTrace.goalSettlement?.resultId !== undefined
              ? { resultId: matchedTrace.goalSettlement.resultId }
              : {}),
            ...(matchedTrace.goalSettlement?.goalId !== undefined
              ? { goalId: matchedTrace.goalSettlement.goalId }
              : {}),
            ...(matchedTrace.goalSettlement?.revision !== undefined
              ? { goalRevision: matchedTrace.goalSettlement.revision }
              : {}),
            ...(matchedTrace.goalSettlement?.status !== undefined
              ? { goalSettlementStatus: matchedTrace.goalSettlement.status }
              : {}),
            ...(matchedTrace.goalSettlement?.reason !== undefined
              ? { goalSettlementReason: matchedTrace.goalSettlement.reason }
              : {}),
            ...(matchedTrace.externalWaitRequested === true ? { externalWaitRequested: true } : {}),
            toolFailures: (matchedTrace.tools ?? [])
              .filter((t) => t.isError)
              .map((t) => ({
                toolName: t.toolName,
                stage: t.stage,
                ...(t.reasonCode !== undefined ? { reasonCode: t.reasonCode } : {}),
              })),
            settledAt: matchedTrace.settledAt,
          }
        : {}),
    });
  }

  const now = new Date().toISOString();
  await deps.store.mutate((draft) => {
    if (!draft.followUps) return;
    draft.followUps = draft.followUps.map((fu) => {
      if (!fu.pendingDispatch) return fu;
      const info = workerPendingResults.get(fu.followUpId);
      const pd = fu.pendingDispatch;
      const copy = { ...fu };
      delete copy.pendingDispatch;

      if (info?.interrupted) {
        return {
          ...copy,
          status: 'blocked',
          blockedReasonCode: 'SESSION_INTERRUPTED',
          blockedReason:
            'Crash recovery detected interrupted session during follow-up dispatch; not auto-replayed.',
          updatedAt: now,
        };
      }

      if (info?.foundInRuntime) {
        if (pd.kind === 'review') {
          const nextReviewState = copy.reviewState
            ? {
                ...copy.reviewState,
                status: 'reviewing' as const,
                activeReviewerSessionId: copy.reviewState.activeReviewerSessionId ?? pd.sessionId,
                activeReviewerDeliveryId:
                  copy.reviewState.activeReviewerDeliveryId ?? pd.deliveryId,
                ...(info.executionId !== undefined
                  ? { activeReviewerExecutionId: info.executionId }
                  : {}),
              }
            : undefined;
          return {
            ...copy,
            status: 'reviewing',
            ...(nextReviewState !== undefined ? { reviewState: nextReviewState } : {}),
            updatedAt: now,
          };
        }
        // Promote worker / rework dispatch without re-delivering, preserving resolved runtime settlement!
        const w = draft.workers[pd.sessionId];
        let resolvedStageVersion = pd.stageVersion;
        if (w) {
          const existingIdx = w.stages.findIndex((s) => s.deliveryId === pd.deliveryId);
          if (existingIdx < 0) {
            const stageVer = w.currentStageVersion + 1;
            resolvedStageVersion = stageVer;
            const promotedStage: PersistedWorkerStageRecord = {
              stageVersion: stageVer,
              requirementVersion: getWorkerRequirementVersion(w),
              stageKind: pd.kind === 'rework' ? 'rework' : 'follow_up',
              deliveryId: pd.deliveryId,
              ...(info.latestDeliveryId !== undefined
                ? { latestDeliveryId: info.latestDeliveryId }
                : {}),
              ...(info.originExecutionId !== undefined
                ? { originExecutionId: info.originExecutionId }
                : {}),
              ...(info.executionId !== undefined ? { executionId: info.executionId } : {}),
              ...(info.runId !== undefined ? { runId: info.runId } : {}),
              originalUserRequest: fu.sourceUserRequest,
              taskBrief: fu.taskBrief ?? fu.title,
              acceptedAt: info.acceptedAt ?? pd.createdAt,
              settlement: info.settlement ?? 'pending',
              ...(info.executed !== undefined ? { executed: info.executed } : {}),
              ...(info.outcome !== undefined ? { outcome: info.outcome } : {}),
              ...(info.stopReason !== undefined ? { stopReason: info.stopReason } : {}),
              ...(info.errorCode !== undefined ? { errorCode: info.errorCode } : {}),
              ...(info.reasonCode !== undefined ? { reasonCode: info.reasonCode } : {}),
              assistantEntryIds: info.assistantEntryIds ? [...info.assistantEntryIds] : [],
              ...(info.entryAssociation !== undefined
                ? { entryAssociation: info.entryAssociation }
                : {}),
              ...(info.resultId !== undefined ? { resultId: info.resultId } : {}),
              ...(info.goalId !== undefined ? { goalId: info.goalId } : {}),
              ...(info.goalRevision !== undefined ? { goalRevision: info.goalRevision } : {}),
              ...(info.goalSettlementStatus !== undefined
                ? { goalSettlementStatus: info.goalSettlementStatus }
                : {}),
              ...(info.goalSettlementReason !== undefined
                ? { goalSettlementReason: info.goalSettlementReason }
                : {}),
              ...(info.externalWaitRequested === true ? { externalWaitRequested: true } : {}),
              toolFailures: info.toolFailures ? [...info.toolFailures] : [],
              ...(info.settledAt !== undefined ? { settledAt: info.settledAt } : {}),
            };
            draft.workers[pd.sessionId] = {
              ...w,
              currentStageVersion: stageVer,
              stages: [...w.stages, promotedStage],
              updatedAt: now,
            };
          } else {
            const existingStage = w.stages[existingIdx];
            if (existingStage) {
              resolvedStageVersion = existingStage.stageVersion;
              if (
                existingStage.settlement === 'pending' &&
                info.settlement !== undefined &&
                info.settlement !== 'pending'
              ) {
                const nextStages = [...w.stages];
                nextStages[existingIdx] = {
                  ...existingStage,
                  ...(info.latestDeliveryId !== undefined
                    ? { latestDeliveryId: info.latestDeliveryId }
                    : {}),
                  ...(info.originExecutionId !== undefined
                    ? { originExecutionId: info.originExecutionId }
                    : {}),
                  ...(info.executionId !== undefined ? { executionId: info.executionId } : {}),
                  ...(info.runId !== undefined ? { runId: info.runId } : {}),
                  settlement: info.settlement,
                  ...(info.executed !== undefined ? { executed: info.executed } : {}),
                  ...(info.outcome !== undefined ? { outcome: info.outcome } : {}),
                  ...(info.stopReason !== undefined ? { stopReason: info.stopReason } : {}),
                  ...(info.errorCode !== undefined ? { errorCode: info.errorCode } : {}),
                  ...(info.reasonCode !== undefined ? { reasonCode: info.reasonCode } : {}),
                  assistantEntryIds: info.assistantEntryIds
                    ? [...info.assistantEntryIds]
                    : existingStage.assistantEntryIds,
                  ...(info.entryAssociation !== undefined
                    ? { entryAssociation: info.entryAssociation }
                    : {}),
                  ...(info.resultId !== undefined ? { resultId: info.resultId } : {}),
                  ...(info.goalId !== undefined ? { goalId: info.goalId } : {}),
                  ...(info.goalRevision !== undefined ? { goalRevision: info.goalRevision } : {}),
                  ...(info.goalSettlementStatus !== undefined
                    ? { goalSettlementStatus: info.goalSettlementStatus }
                    : {}),
                  ...(info.goalSettlementReason !== undefined
                    ? { goalSettlementReason: info.goalSettlementReason }
                    : {}),
                  ...((info.externalWaitRequested ?? existingStage.externalWaitRequested) === true
                    ? { externalWaitRequested: true }
                    : {}),
                  toolFailures: mergeToolFailures(
                    existingStage.toolFailures,
                    info.toolFailures ?? []
                  ),
                  ...(info.settledAt !== undefined ? { settledAt: info.settledAt } : {}),
                };
                draft.workers[pd.sessionId] = {
                  ...w,
                  stages: nextStages,
                  updatedAt: now,
                };
              }
            }
          }
        }
        return {
          ...copy,
          status: pd.kind === 'rework' ? 'rework_dispatched' : 'dispatched',
          targetSessionId: pd.sessionId,
          targetDeliveryId: pd.deliveryId,
          ...(resolvedStageVersion !== undefined
            ? { targetStageVersion: resolvedStageVersion }
            : {}),
          ...(info.executionId !== undefined ? { targetExecutionId: info.executionId } : {}),
          updatedAt: now,
        };
      }

      // Not found in Runtime -> never started -> revert safely to ready (for worker) or blocked (for rework/review).
      if (pd.kind === 'worker' && fu.action === 'delegate_worker') {
        return {
          ...copy,
          status: 'ready',
          updatedAt: now,
        };
      }
      return {
        ...copy,
        status: 'blocked',
        blockedReasonCode: 'reconciled_dispatch_unknown',
        blockedReason: 'Process restarted before dispatch confirmation; review or update to retry.',
        updatedAt: now,
      };
    });

    propagateStaleAndBlockedInDraft({
      draft,
      now,
      proactiveEnabled: deps.proactiveEnabled,
      secretarySessionId: draft.secretarySessionId,
    });
  });

  // 3. Process any dispatched/rework_dispatched follow-ups whose worker already settled before crash,
  // and any reviewing follow-ups whose reviewer already settled before crash!
  const afterReconcile = deps.store.getSnapshot();
  for (const fu of afterReconcile.followUps ?? []) {
    if (fu.status === 'dispatched' || fu.status === 'rework_dispatched') {
      await deps.handleTargetWorkerSettled(fu.followUpId);
    } else if (fu.status === 'reviewing') {
      const revSettle = reviewerSettlements.get(fu.followUpId);
      if (
        revSettle &&
        fu.reviewState?.activeReviewerSessionId &&
        fu.reviewState.activeReviewerDeliveryId
      ) {
        await deps.handleReviewerSettled({
          followUpId: fu.followUpId,
          reviewerSessionId: fu.reviewState.activeReviewerSessionId,
          deliveryId: fu.reviewState.activeReviewerDeliveryId,
          ...(revSettle.executionId !== undefined ? { executionId: revSettle.executionId } : {}),
          settled: revSettle.settled,
          interrupted: revSettle.interrupted,
          executed: revSettle.executed,
          ...(revSettle.outcome !== undefined ? { outcome: revSettle.outcome } : {}),
          ...(revSettle.errorCode !== undefined ? { errorCode: revSettle.errorCode } : {}),
          ...(revSettle.reasonCode !== undefined ? { reasonCode: revSettle.reasonCode } : {}),
        });
      } else if (
        fu.reviewState?.activeReviewerSessionId &&
        fu.reviewState.activeReviewerDeliveryId
      ) {
        // Reviewer still active/unloaded? Mark unknown/blocked conservatively if no active trace/session.
        const revSummary = await deps.runtime
          .getSession({
            projectId: deps.projectId,
            sessionId: fu.reviewState.activeReviewerSessionId,
            workspace: deps.workspace,
          })
          .catch(() => undefined);
        if (!revSummary || revSummary.status === 'idle') {
          await deps.handleReviewerSettled({
            followUpId: fu.followUpId,
            reviewerSessionId: fu.reviewState.activeReviewerSessionId,
            deliveryId: fu.reviewState.activeReviewerDeliveryId,
            settled: false,
            interrupted: false,
            executed: false,
            reasonCode: 'reconciled_reviewer_lost',
          });
        }
      }
    }
  }
}
