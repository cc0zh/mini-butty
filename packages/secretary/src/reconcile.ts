import type {
  GoalResult,
  RuntimeEntryAssociationStatus,
  RuntimeExecutionTrace,
  RuntimeSessionMessageItem,
  SessionGoal,
  SessionRuntime,
} from '@mini-butty/runtime';
import { SecretaryError } from './errors.js';
import {
  deriveVerificationStatus,
  getStageRequirementVersion,
  getWorkerLifecycleStatus,
  getWorkerRequirementVersion,
  getWorkerStageInvalidation,
} from './requirements.js';
import type { SerializedSecretaryStore } from './storage.js';
import type {
  PersistedFollowUpRecord,
  PersistedManagedWorkerRecord,
  PersistedWorkerStageRecord,
  ReadWorkResultOptions,
  SecretaryStageSettlementStatus,
  SecretaryToolFailureSummary,
  SecretaryVerificationStatus,
  SecretaryWorkLifecycleStatus,
  SecretaryWorkResultView,
} from './types.js';

export const MAX_TOOL_FAILURES_PER_STAGE = 32;

export interface PendingDeliveryBuffer {
  readonly sessionId: string;
  readonly deliveryId: string;
  latestDeliveryId?: string;
  originExecutionId?: string;
  executionId?: string;
  runId?: string;
  settlement: SecretaryStageSettlementStatus;
  executed?: boolean;
  outcome?: PersistedWorkerStageRecord['outcome'];
  stopReason?: string;
  errorCode?: string;
  reasonCode?: string;
  assistantEntryIds: string[];
  entryAssociation?: RuntimeEntryAssociationStatus;
  resultId?: string;
  goalId?: string;
  goalRevision?: number;
  goalSettlementStatus?: PersistedWorkerStageRecord['goalSettlementStatus'];
  goalSettlementReason?: PersistedWorkerStageRecord['goalSettlementReason'];
  externalWaitRequested?: boolean;
  autoContinuationScheduled?: boolean;
  toolFailures: SecretaryToolFailureSummary[];
  settledAt?: string;
}

export function mergeToolFailures(
  existing: readonly SecretaryToolFailureSummary[],
  incoming: readonly SecretaryToolFailureSummary[]
): SecretaryToolFailureSummary[] {
  const seen = new Set(
    existing.map((item) => `${item.toolName}\0${item.stage}\0${item.reasonCode ?? ''}`)
  );
  const merged = [...existing];
  for (const item of incoming) {
    if (merged.length >= MAX_TOOL_FAILURES_PER_STAGE) {
      break;
    }
    const key = `${item.toolName}\0${item.stage}\0${item.reasonCode ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

export function getCurrentStage(
  worker: PersistedManagedWorkerRecord
): PersistedWorkerStageRecord | undefined {
  if (worker.currentStageVersion <= 0) {
    return undefined;
  }
  return worker.stages.find((s) => s.stageVersion === worker.currentStageVersion);
}

export function buildStageFromBuffer(params: {
  readonly stageVersion: number;
  readonly requirementVersion: number;
  readonly stageKind: PersistedWorkerStageRecord['stageKind'];
  readonly continuesStageVersion?: number;
  readonly deliveryId: string;
  readonly originalUserRequest: string;
  readonly taskBrief: string;
  readonly acceptedAt: string;
  readonly initialExecutionId?: string;
  readonly initialRunId?: string;
  readonly buffer?: PendingDeliveryBuffer;
}): PersistedWorkerStageRecord {
  const {
    stageVersion,
    requirementVersion,
    stageKind,
    continuesStageVersion,
    deliveryId,
    originalUserRequest,
    taskBrief,
    acceptedAt,
    initialExecutionId,
    initialRunId,
    buffer,
  } = params;

  const originExecutionId = buffer?.originExecutionId ?? buffer?.executionId ?? initialExecutionId;
  const executionId = buffer?.executionId ?? initialExecutionId;
  const runId = buffer?.runId ?? initialRunId;
  const settlement = buffer?.settlement ?? 'pending';

  return {
    stageVersion,
    requirementVersion,
    ...(stageKind !== undefined ? { stageKind } : {}),
    ...(continuesStageVersion !== undefined ? { continuesStageVersion } : {}),
    deliveryId,
    ...(buffer?.latestDeliveryId !== undefined
      ? { latestDeliveryId: buffer.latestDeliveryId }
      : {}),
    ...(originExecutionId !== undefined ? { originExecutionId } : {}),
    ...(executionId !== undefined ? { executionId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    originalUserRequest,
    taskBrief,
    acceptedAt,
    settlement,
    ...(buffer?.executed !== undefined ? { executed: buffer.executed } : {}),
    ...(buffer?.outcome !== undefined ? { outcome: buffer.outcome } : {}),
    ...(buffer?.stopReason !== undefined ? { stopReason: buffer.stopReason } : {}),
    ...(buffer?.errorCode !== undefined ? { errorCode: buffer.errorCode } : {}),
    ...(buffer?.reasonCode !== undefined ? { reasonCode: buffer.reasonCode } : {}),
    assistantEntryIds: buffer ? [...buffer.assistantEntryIds] : [],
    ...(buffer?.entryAssociation !== undefined
      ? { entryAssociation: buffer.entryAssociation }
      : {}),
    ...(buffer?.resultId !== undefined ? { resultId: buffer.resultId } : {}),
    ...(buffer?.goalId !== undefined ? { goalId: buffer.goalId } : {}),
    ...(buffer?.goalRevision !== undefined ? { goalRevision: buffer.goalRevision } : {}),
    ...(buffer?.goalSettlementStatus !== undefined
      ? { goalSettlementStatus: buffer.goalSettlementStatus }
      : {}),
    ...(buffer?.goalSettlementReason !== undefined
      ? { goalSettlementReason: buffer.goalSettlementReason }
      : {}),
    ...(buffer?.externalWaitRequested === true ? { externalWaitRequested: true } : {}),
    toolFailures: buffer ? [...buffer.toolFailures] : [],
    ...(buffer?.settledAt !== undefined ? { settledAt: buffer.settledAt } : {}),
  };
}

export function mergeStageWithBuffer(
  existing: PersistedWorkerStageRecord,
  buffer: PendingDeliveryBuffer
): PersistedWorkerStageRecord {
  const isContinuationAdvance =
    buffer.latestDeliveryId !== undefined && buffer.latestDeliveryId !== existing.latestDeliveryId;
  const keepTerminal =
    !isContinuationAdvance && existing.settlement !== 'pending' && buffer.settlement === 'pending';
  const nextSettlement = keepTerminal
    ? existing.settlement
    : isContinuationAdvance
      ? buffer.settlement
      : buffer.settlement !== 'pending'
        ? buffer.settlement
        : existing.settlement;

  const originExecutionId =
    existing.originExecutionId ?? buffer.originExecutionId ?? existing.executionId;
  const latestDeliveryId = isContinuationAdvance
    ? buffer.latestDeliveryId
    : (existing.latestDeliveryId ?? buffer.latestDeliveryId);
  const executionId = isContinuationAdvance
    ? buffer.executionId
    : (existing.executionId ?? buffer.executionId);
  const runId = isContinuationAdvance ? buffer.runId : (existing.runId ?? buffer.runId);
  const executed = isContinuationAdvance ? buffer.executed : (existing.executed ?? buffer.executed);
  const outcome = isContinuationAdvance ? buffer.outcome : (existing.outcome ?? buffer.outcome);
  const stopReason = isContinuationAdvance
    ? buffer.stopReason
    : (existing.stopReason ?? buffer.stopReason);
  const errorCode = isContinuationAdvance
    ? buffer.errorCode
    : (existing.errorCode ?? buffer.errorCode);
  const reasonCode = isContinuationAdvance
    ? buffer.reasonCode
    : (existing.reasonCode ?? buffer.reasonCode);
  const assistantEntryIds = isContinuationAdvance
    ? buffer.assistantEntryIds
    : existing.assistantEntryIds.length > 0
      ? existing.assistantEntryIds
      : buffer.assistantEntryIds;
  const entryAssociation = isContinuationAdvance
    ? buffer.entryAssociation
    : (existing.entryAssociation ?? buffer.entryAssociation);
  const resultId = isContinuationAdvance ? buffer.resultId : (existing.resultId ?? buffer.resultId);
  const goalId = isContinuationAdvance ? buffer.goalId : (existing.goalId ?? buffer.goalId);
  const goalRevision = isContinuationAdvance
    ? buffer.goalRevision
    : (existing.goalRevision ?? buffer.goalRevision);
  const goalSettlementStatus = isContinuationAdvance
    ? buffer.goalSettlementStatus
    : (existing.goalSettlementStatus ?? buffer.goalSettlementStatus);
  const goalSettlementReason = isContinuationAdvance
    ? buffer.goalSettlementReason
    : (existing.goalSettlementReason ?? buffer.goalSettlementReason);
  const externalWaitRequested = isContinuationAdvance
    ? buffer.externalWaitRequested
    : (existing.externalWaitRequested ?? buffer.externalWaitRequested);
  const settledAt = isContinuationAdvance
    ? buffer.settledAt
    : (existing.settledAt ?? buffer.settledAt);
  const toolFailures = mergeToolFailures(existing.toolFailures, buffer.toolFailures);

  return {
    stageVersion: existing.stageVersion,
    ...(existing.requirementVersion !== undefined
      ? { requirementVersion: existing.requirementVersion }
      : {}),
    ...(existing.stageKind !== undefined ? { stageKind: existing.stageKind } : {}),
    ...(existing.continuesStageVersion !== undefined
      ? { continuesStageVersion: existing.continuesStageVersion }
      : {}),
    deliveryId: existing.deliveryId,
    ...(latestDeliveryId !== undefined ? { latestDeliveryId } : {}),
    ...(originExecutionId !== undefined ? { originExecutionId } : {}),
    ...(executionId !== undefined ? { executionId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    originalUserRequest: existing.originalUserRequest,
    taskBrief: existing.taskBrief,
    acceptedAt: existing.acceptedAt,
    settlement: nextSettlement,
    ...(executed !== undefined ? { executed } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(reasonCode !== undefined ? { reasonCode } : {}),
    assistantEntryIds: [...assistantEntryIds],
    ...(entryAssociation !== undefined ? { entryAssociation } : {}),
    ...(resultId !== undefined ? { resultId } : {}),
    ...(goalId !== undefined ? { goalId } : {}),
    ...(goalRevision !== undefined ? { goalRevision } : {}),
    ...(goalSettlementStatus !== undefined ? { goalSettlementStatus } : {}),
    ...(goalSettlementReason !== undefined ? { goalSettlementReason } : {}),
    ...(externalWaitRequested === true ? { externalWaitRequested: true } : {}),
    ...(existing.invalidatedReasonCode !== undefined
      ? { invalidatedReasonCode: existing.invalidatedReasonCode }
      : {}),
    ...(existing.invalidatedReason !== undefined
      ? { invalidatedReason: existing.invalidatedReason }
      : {}),
    ...(existing.invalidatedByFollowUpId !== undefined
      ? { invalidatedByFollowUpId: existing.invalidatedByFollowUpId }
      : {}),
    ...(existing.invalidatedByFollowUpVersion !== undefined
      ? { invalidatedByFollowUpVersion: existing.invalidatedByFollowUpVersion }
      : {}),
    ...(existing.invalidatedAt !== undefined ? { invalidatedAt: existing.invalidatedAt } : {}),
    toolFailures,
    ...(settledAt !== undefined ? { settledAt } : {}),
  };
}

export async function resolveWorkResult(params: {
  readonly runtime: SessionRuntime;
  readonly projectId: string;
  readonly workspace: string;
  readonly worker: PersistedManagedWorkerRecord;
  readonly followUps?: readonly PersistedFollowUpRecord[];
  readonly unreconciledError?: {
    readonly deliveryId: string;
    readonly stageVersion: number;
    readonly reason: string;
  };
  readonly options?: ReadWorkResultOptions;
}): Promise<SecretaryWorkResultView> {
  const { runtime, projectId, workspace, worker, followUps, unreconciledError, options } = params;
  const runtimeStatus = await runtime.getSession({
    projectId,
    sessionId: worker.sessionId,
    workspace,
  });
  if (!runtimeStatus) {
    throw new SecretaryError(
      'STORE_CORRUPT',
      `Runtime record missing for managed worker "${worker.sessionId}".`
    );
  }

  const requirementVersion = getWorkerRequirementVersion(worker);
  const lifecycleStatus = getWorkerLifecycleStatus(worker);
  const currentStage = getCurrentStage(worker);

  if (
    options?.expectedRequirementVersion !== undefined &&
    options.expectedRequirementVersion !== requirementVersion
  ) {
    throw new SecretaryError(
      'REQUIREMENT_CONFLICT',
      `Worker "${worker.sessionId}" is at requirementVersion ${requirementVersion}, expected ${options.expectedRequirementVersion}.`
    );
  }
  if (
    options?.expectedStageVersion !== undefined &&
    options.expectedStageVersion !== worker.currentStageVersion
  ) {
    throw new SecretaryError(
      'STAGE_CONFLICT',
      `Worker "${worker.sessionId}" is at stageVersion ${worker.currentStageVersion}, expected ${options.expectedStageVersion}.`
    );
  }

  const stageInvalidation = currentStage
    ? getWorkerStageInvalidation(worker, currentStage, followUps)
    : undefined;
  const verificationStatus = deriveVerificationStatus(
    worker,
    currentStage,
    runtimeStatus,
    unreconciledError !== undefined,
    stageInvalidation !== undefined
  );

  if (unreconciledError !== undefined) {
    return Object.freeze({
      sessionId: worker.sessionId,
      stageVersion: unreconciledError.stageVersion,
      requirementVersion,
      lifecycleStatus,
      available: false,
      verificationStatus: 'unsettled_unknown',
      reason: unreconciledError.reason,
      deliveryId: unreconciledError.deliveryId,
      toolFailures: Object.freeze([...(currentStage?.toolFailures ?? [])]),
      usedTraceFallback: false,
      messages: Object.freeze([]),
      unavailableEntryIds: Object.freeze([]),
    });
  }

  if (lifecycleStatus === 'cancelled') {
    const hadPriorHostWork = worker.stages.some((s) => s.executed === true);
    return Object.freeze({
      sessionId: worker.sessionId,
      stageVersion: worker.currentStageVersion,
      requirementVersion,
      lifecycleStatus,
      available: false,
      verificationStatus: 'cancelled',
      reason: hadPriorHostWork
        ? 'Work has been cancelled (prior Host execution occurred and is not rolled back; see stages/process for audit).'
        : 'Work has been cancelled.',
      ...(currentStage?.executionId !== undefined ? { executionId: currentStage.executionId } : {}),
      ...(currentStage?.deliveryId !== undefined ? { deliveryId: currentStage.deliveryId } : {}),
      ...(currentStage?.outcome !== undefined ? { outcome: currentStage.outcome } : {}),
      ...(currentStage?.stopReason !== undefined ? { stopReason: currentStage.stopReason } : {}),
      ...(currentStage?.errorCode !== undefined ? { errorCode: currentStage.errorCode } : {}),
      toolFailures: Object.freeze([...(currentStage?.toolFailures ?? [])]),
      usedTraceFallback: false,
      messages: Object.freeze([]),
      unavailableEntryIds: Object.freeze([]),
      ...(runtimeStatus.interruption !== undefined
        ? { interruption: runtimeStatus.interruption }
        : {}),
    });
  }

  if (!currentStage) {
    return Object.freeze({
      sessionId: worker.sessionId,
      stageVersion: 0,
      requirementVersion,
      lifecycleStatus,
      available: false,
      verificationStatus,
      reason:
        runtimeStatus.status === 'interrupted'
          ? (runtimeStatus.interruption?.warning ?? 'Worker session is interrupted in Runtime.')
          : lifecycleStatus === 'paused'
            ? 'Work is paused and has no dispatched stage yet.'
            : 'Worker session has no dispatched stage yet.',
      toolFailures: Object.freeze([]),
      usedTraceFallback: false,
      messages: Object.freeze([]),
      unavailableEntryIds: Object.freeze([]),
      ...(runtimeStatus.interruption !== undefined
        ? { interruption: runtimeStatus.interruption }
        : {}),
    });
  }

  if (runtimeStatus.status === 'interrupted') {
    return Object.freeze({
      sessionId: worker.sessionId,
      stageVersion: currentStage.stageVersion,
      requirementVersion,
      lifecycleStatus,
      available: false,
      verificationStatus: 'interrupted',
      reason:
        runtimeStatus.interruption?.warning ??
        'Worker session was interrupted in Runtime during or after the latest stage and has not been resolved.',
      ...(currentStage.executionId !== undefined ? { executionId: currentStage.executionId } : {}),
      deliveryId: currentStage.deliveryId,
      ...(currentStage.outcome !== undefined ? { outcome: currentStage.outcome } : {}),
      ...(currentStage.stopReason !== undefined ? { stopReason: currentStage.stopReason } : {}),
      ...(currentStage.errorCode !== undefined ? { errorCode: currentStage.errorCode } : {}),
      toolFailures: Object.freeze([...currentStage.toolFailures]),
      usedTraceFallback: false,
      messages: Object.freeze([]),
      unavailableEntryIds: Object.freeze([]),
      ...(runtimeStatus.interruption !== undefined
        ? { interruption: runtimeStatus.interruption }
        : {}),
    });
  }

  if (currentStage.settlement !== 'settled') {
    if (lifecycleStatus === 'paused' && currentStage.settlement === 'cancelled_pre_exec') {
      return Object.freeze({
        sessionId: worker.sessionId,
        stageVersion: currentStage.stageVersion,
        requirementVersion,
        lifecycleStatus,
        available: false,
        verificationStatus: 'paused',
        reason: 'Work is paused and awaiting resume.',
        ...(currentStage.executionId !== undefined
          ? { executionId: currentStage.executionId }
          : {}),
        deliveryId: currentStage.deliveryId,
        toolFailures: Object.freeze([...currentStage.toolFailures]),
        usedTraceFallback: false,
        messages: Object.freeze([]),
        unavailableEntryIds: Object.freeze([]),
      });
    }
    const reasonMap: Record<Exclude<SecretaryStageSettlementStatus, 'settled'>, string> = {
      pending: 'Current work stage is still pending/running and has not settled.',
      cancelled_pre_exec: 'Current work stage was cancelled before execution entered Host.',
      interrupted:
        runtimeStatus.interruption?.warning ??
        'Worker session was interrupted during execution and has not been resolved.',
      unsettled_unknown:
        'Current work stage did not settle cleanly (crash/timeout); unknown side effects were not replayed.',
    };
    return Object.freeze({
      sessionId: worker.sessionId,
      stageVersion: currentStage.stageVersion,
      requirementVersion,
      lifecycleStatus,
      available: false,
      verificationStatus,
      reason: reasonMap[currentStage.settlement],
      ...(currentStage.executionId !== undefined ? { executionId: currentStage.executionId } : {}),
      deliveryId: currentStage.deliveryId,
      ...(currentStage.outcome !== undefined ? { outcome: currentStage.outcome } : {}),
      ...(currentStage.stopReason !== undefined ? { stopReason: currentStage.stopReason } : {}),
      ...(currentStage.errorCode !== undefined ? { errorCode: currentStage.errorCode } : {}),
      toolFailures: Object.freeze([...currentStage.toolFailures]),
      usedTraceFallback: false,
      messages: Object.freeze([]),
      unavailableEntryIds: Object.freeze([]),
      ...(runtimeStatus.interruption !== undefined
        ? { interruption: runtimeStatus.interruption }
        : {}),
    });
  }

  if (
    lifecycleStatus === 'paused' &&
    (worker.deferredExecution === true || currentStage.outcome !== 'completed')
  ) {
    return Object.freeze({
      sessionId: worker.sessionId,
      stageVersion: currentStage.stageVersion,
      requirementVersion,
      lifecycleStatus,
      available: false,
      verificationStatus: 'paused',
      reason: 'Work is paused and awaiting resume.',
      ...(currentStage.executionId !== undefined ? { executionId: currentStage.executionId } : {}),
      deliveryId: currentStage.deliveryId,
      toolFailures: Object.freeze([...currentStage.toolFailures]),
      usedTraceFallback: false,
      messages: Object.freeze([]),
      unavailableEntryIds: Object.freeze([]),
    });
  }

  const stageReqVer = getStageRequirementVersion(currentStage);
  if (stageReqVer !== requirementVersion || stageInvalidation !== undefined) {
    return Object.freeze({
      sessionId: worker.sessionId,
      stageVersion: currentStage.stageVersion,
      requirementVersion,
      lifecycleStatus,
      available: false,
      verificationStatus: 'stale_requirement',
      reason:
        stageInvalidation?.reason ??
        `Latest settled stage v${currentStage.stageVersion} only reflects requirementVersion v${stageReqVer}, whereas current effective requirement is v${requirementVersion}.`,
      ...(currentStage.executionId !== undefined ? { executionId: currentStage.executionId } : {}),
      deliveryId: currentStage.deliveryId,
      ...(currentStage.outcome !== undefined ? { outcome: currentStage.outcome } : {}),
      ...(currentStage.stopReason !== undefined ? { stopReason: currentStage.stopReason } : {}),
      ...(currentStage.errorCode !== undefined ? { errorCode: currentStage.errorCode } : {}),
      toolFailures: Object.freeze([...currentStage.toolFailures]),
      usedTraceFallback: false,
      messages: Object.freeze([]),
      unavailableEntryIds: Object.freeze([]),
    });
  }

  if (lifecycleStatus === 'paused' && worker.deferredExecution === true) {
    return Object.freeze({
      sessionId: worker.sessionId,
      stageVersion: currentStage.stageVersion,
      requirementVersion,
      lifecycleStatus,
      available: false,
      verificationStatus: 'paused',
      reason: 'Work is paused with pending updated requirements awaiting resume.',
      ...(currentStage.executionId !== undefined ? { executionId: currentStage.executionId } : {}),
      deliveryId: currentStage.deliveryId,
      toolFailures: Object.freeze([...currentStage.toolFailures]),
      usedTraceFallback: false,
      messages: Object.freeze([]),
      unavailableEntryIds: Object.freeze([]),
    });
  }

  if (currentStage.executed !== true || currentStage.outcome !== 'completed') {
    return Object.freeze({
      sessionId: worker.sessionId,
      stageVersion: currentStage.stageVersion,
      requirementVersion,
      lifecycleStatus,
      available: false,
      verificationStatus,
      reason: `Current work stage settled with outcome="${currentStage.outcome ?? 'unknown'}" (executed=${String(currentStage.executed)}).`,
      ...(currentStage.executionId !== undefined ? { executionId: currentStage.executionId } : {}),
      deliveryId: currentStage.deliveryId,
      ...(currentStage.outcome !== undefined ? { outcome: currentStage.outcome } : {}),
      ...(currentStage.stopReason !== undefined ? { stopReason: currentStage.stopReason } : {}),
      ...(currentStage.errorCode !== undefined ? { errorCode: currentStage.errorCode } : {}),
      toolFailures: Object.freeze([...currentStage.toolFailures]),
      usedTraceFallback: false,
      messages: Object.freeze([]),
      unavailableEntryIds: Object.freeze([]),
    });
  }

  if (currentStage.externalWaitRequested === true) {
    return Object.freeze({
      sessionId: worker.sessionId,
      stageVersion: currentStage.stageVersion,
      requirementVersion,
      lifecycleStatus,
      available: false,
      verificationStatus: 'waiting_answer',
      reason: 'Worker paused execution to await an answer to a pending question.',
      ...(currentStage.executionId !== undefined ? { executionId: currentStage.executionId } : {}),
      deliveryId: currentStage.deliveryId,
      outcome: currentStage.outcome,
      ...(currentStage.stopReason !== undefined ? { stopReason: currentStage.stopReason } : {}),
      toolFailures: Object.freeze([...currentStage.toolFailures]),
      usedTraceFallback: false,
      messages: Object.freeze([]),
      unavailableEntryIds: Object.freeze([]),
    });
  }

  let goalResult: GoalResult | undefined;
  if (currentStage.resultId !== undefined) {
    goalResult = await runtime.getGoalResult({
      projectId,
      sessionId: worker.sessionId,
      workspace,
      resultId: currentStage.resultId,
    });
  }

  const previewMaxChars = options?.previewMaxChars ?? 4_000;
  const pageMaxChars = options?.pageMaxChars ?? 24_000;
  let messages: RuntimeSessionMessageItem[] = [];
  let unavailableEntryIds: string[] = [];
  let usedTraceFallback = false;

  if (currentStage.executionId !== undefined) {
    const execMessages = await runtime.readExecutionMessages({
      projectId,
      sessionId: worker.sessionId,
      workspace,
      executionId: currentStage.executionId,
      deliveryId: currentStage.latestDeliveryId ?? currentStage.deliveryId,
      previewMaxChars,
      pageMaxChars,
    });
    if (execMessages.status === 'resolved') {
      messages = [...execMessages.items];
      unavailableEntryIds = execMessages.unavailableEntries.map((u) => u.entryId);
    } else if (
      execMessages.status === 'unassociated' &&
      execMessages.reason === 'execution_not_found' &&
      currentStage.assistantEntryIds.length > 0
    ) {
      usedTraceFallback = true;
    }
  } else if (currentStage.assistantEntryIds.length > 0) {
    usedTraceFallback = true;
  }

  if (usedTraceFallback && currentStage.assistantEntryIds.length > 0) {
    let remainingBudget = pageMaxChars;
    for (const entryId of currentStage.assistantEntryIds) {
      if (remainingBudget <= 0) {
        unavailableEntryIds.push(entryId);
        continue;
      }
      try {
        const chunk = await runtime.readSessionMessage({
          projectId,
          sessionId: worker.sessionId,
          workspace,
          entryId,
          offset: 0,
          maxChars: Math.min(previewMaxChars, remainingBudget),
        });
        remainingBudget -= chunk.returnedChars;
        messages.push(
          Object.freeze({
            entryId: chunk.entryId,
            role: chunk.role,
            ...(chunk.timestamp !== undefined ? { timestamp: chunk.timestamp } : {}),
            text: chunk.text,
            totalChars: chunk.totalChars,
            truncated: chunk.truncated,
            contentHash: chunk.contentHash,
          })
        );
      } catch {
        unavailableEntryIds.push(entryId);
      }
    }
  }

  const available = goalResult !== undefined || messages.length > 0;
  const finalStatus: SecretaryVerificationStatus = available
    ? goalResult !== undefined
      ? 'available_goal_result'
      : 'available_assistant_output'
    : 'unverified_no_result';

  return Object.freeze({
    sessionId: worker.sessionId,
    stageVersion: currentStage.stageVersion,
    requirementVersion,
    lifecycleStatus,
    available,
    verificationStatus: finalStatus,
    reason: available
      ? currentStage.toolFailures.length > 0
        ? 'Verified result available (execution recorded prior tool failures; see toolFailures).'
        : 'Verified result available.'
      : 'Execution completed, but no verified goalResult or visible assistant output could be resolved.',
    ...(currentStage.executionId !== undefined ? { executionId: currentStage.executionId } : {}),
    deliveryId: currentStage.deliveryId,
    outcome: currentStage.outcome,
    ...(currentStage.stopReason !== undefined ? { stopReason: currentStage.stopReason } : {}),
    ...(currentStage.errorCode !== undefined ? { errorCode: currentStage.errorCode } : {}),
    toolFailures: Object.freeze([...currentStage.toolFailures]),
    usedTraceFallback,
    ...(goalResult !== undefined ? { goalResult } : {}),
    messages: Object.freeze(messages),
    unavailableEntryIds: Object.freeze(unavailableEntryIds),
  });
}

export async function reconcilePendingStagesOnOpen(params: {
  readonly runtime: SessionRuntime;
  readonly store: SerializedSecretaryStore;
  readonly projectId: string;
  readonly workspace: string;
}): Promise<void> {
  const { runtime, store, projectId, workspace } = params;
  const snapshot = store.getSnapshot();

  // Reconcile secretary main session first without auto-replaying.
  await runtime.reconcileSession({
    projectId,
    sessionId: snapshot.secretarySessionId,
    workspace,
  });

  const stageUpdates: Array<{
    readonly sessionId: string;
    readonly stageVersion: number;
    readonly patch: Partial<PersistedWorkerStageRecord>;
  }> = [];

  const workerLifecycleUpdates: Array<{
    readonly sessionId: string;
    readonly lifecycleStatus?: SecretaryWorkLifecycleStatus;
    readonly pausedAt?: string;
    readonly pauseReason?: string;
    readonly cancelledAt?: string;
    readonly cancelReason?: string;
    readonly deferredExecution?: boolean;
  }> = [];

  let clearFocusedSessionId = false;

  for (const worker of Object.values(snapshot.workers)) {
    const summary = await runtime.reconcileSession({
      projectId,
      sessionId: worker.sessionId,
      workspace,
    });
    const currentStage = getCurrentStage(worker);
    let lifecycleStatus = getWorkerLifecycleStatus(worker);

    // Cross-check authoritative Runtime Goal state against Secretary lifecycle state.
    let goalMismatchDetected = false;
    if (worker.goalMode === 'goal' && worker.goalId) {
      const goal: SessionGoal | undefined = await runtime.getGoal({
        projectId,
        sessionId: worker.sessionId,
        workspace,
        goalId: worker.goalId,
        includeTerminal: true,
      });

      if (!goal) {
        goalMismatchDetected = true;
      } else if (goal.status === 'cancelled' && lifecycleStatus !== 'cancelled') {
        lifecycleStatus = 'cancelled';
        workerLifecycleUpdates.push({
          sessionId: worker.sessionId,
          lifecycleStatus: 'cancelled',
          cancelledAt: goal.cancelledAt ?? new Date().toISOString(),
          cancelReason: 'reconciled_goal_cancelled',
          deferredExecution: false,
        });
        if (snapshot.focusedSessionId === worker.sessionId) {
          clearFocusedSessionId = true;
        }
      } else if (goal.status === 'paused' && lifecycleStatus === 'active') {
        lifecycleStatus = 'paused';
        workerLifecycleUpdates.push({
          sessionId: worker.sessionId,
          lifecycleStatus: 'paused',
          pausedAt: goal.pausedAt ?? new Date().toISOString(),
          pauseReason: 'reconciled_goal_paused',
        });
      } else if (
        (lifecycleStatus === 'paused' || lifecycleStatus === 'cancelled') &&
        goal.status === 'active'
      ) {
        goalMismatchDetected = true;
      }
    }

    if (lifecycleStatus === 'cancelled' && snapshot.focusedSessionId === worker.sessionId) {
      clearFocusedSessionId = true;
    }

    if (!currentStage) {
      continue;
    }

    if (goalMismatchDetected && currentStage.settlement !== 'unsettled_unknown') {
      stageUpdates.push({
        sessionId: worker.sessionId,
        stageVersion: currentStage.stageVersion,
        patch: {
          settlement: 'unsettled_unknown',
          reasonCode: 'reconciled_goal_lifecycle_mismatch',
          assistantEntryIds: [],
        },
      });
      continue;
    }

    const list = await runtime.listExecutionTraces({
      projectId,
      sessionId: worker.sessionId,
      workspace,
      limit: 64,
    });

    if (list.status === 'unavailable') {
      if (summary.status === 'interrupted' && currentStage.settlement !== 'interrupted') {
        stageUpdates.push({
          sessionId: worker.sessionId,
          stageVersion: currentStage.stageVersion,
          patch: {
            settlement: 'interrupted',
            reasonCode: 'reconciled_runtime_interrupted',
            assistantEntryIds: [],
          },
        });
      }
      continue;
    }

    const chronological = [...list.traces].reverse();
    let anchorIdx = chronological.findIndex((t) => t.deliveryId === currentStage.deliveryId);
    if (anchorIdx < 0 && currentStage.originExecutionId) {
      anchorIdx = chronological.findIndex((t) => t.executionId === currentStage.originExecutionId);
    }
    if (anchorIdx < 0 && currentStage.executionId) {
      anchorIdx = chronological.findIndex((t) => t.executionId === currentStage.executionId);
    }

    if (anchorIdx >= 0) {
      const anchor = chronological[anchorIdx];
      if (!anchor) {
        continue;
      }
      const promptTail = chronological.slice(anchorIdx + 1).filter((t) => t.kind === 'prompt');
      const expectedGoalId =
        currentStage.goalId ?? (worker.goalMode === 'goal' ? worker.goalId : undefined);

      let prevTrace: RuntimeExecutionTrace = anchor;
      let chainValid = true;
      const chainTraces: RuntimeExecutionTrace[] = [anchor];

      for (const nextTrace of promptTail) {
        const expectedGoalRevision =
          prevTrace.autoContinuation?.goalRevision ?? prevTrace.goalRevision;
        const validContinuation =
          expectedGoalId !== undefined &&
          nextTrace.origin === 'internal_continuation' &&
          nextTrace.goalId === expectedGoalId &&
          prevTrace.autoContinuation?.status === 'scheduled' &&
          prevTrace.autoContinuation.goalId === expectedGoalId &&
          (expectedGoalRevision === undefined || nextTrace.goalRevision === expectedGoalRevision);

        if (!validContinuation) {
          chainValid = false;
          break;
        }
        chainTraces.push(nextTrace);
        prevTrace = nextTrace;
      }

      if (!chainValid) {
        stageUpdates.push({
          sessionId: worker.sessionId,
          stageVersion: currentStage.stageVersion,
          patch: {
            settlement: summary.status === 'interrupted' ? 'interrupted' : 'unsettled_unknown',
            reasonCode:
              summary.status === 'interrupted'
                ? 'reconciled_runtime_interrupted'
                : 'reconciled_untracked_runtime_execution',
            assistantEntryIds: [],
          },
        });
        continue;
      }

      const finalTrace = chainTraces[chainTraces.length - 1] ?? anchor;
      const aggFailures = mergeToolFailures(
        currentStage.toolFailures,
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

      const nextSettlement: SecretaryStageSettlementStatus =
        summary.status === 'interrupted' || finalTrace.interrupted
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
        finalTrace.deliveryId !== undefined && finalTrace.deliveryId !== currentStage.deliveryId
          ? finalTrace.deliveryId
          : undefined;
      const targetOriginExecutionId = currentStage.originExecutionId ?? anchor.executionId;

      const needsPatch =
        currentStage.settlement !== nextSettlement ||
        currentStage.executionId !== finalTrace.executionId ||
        currentStage.latestDeliveryId !== targetLatestDeliveryId ||
        currentStage.originExecutionId !== targetOriginExecutionId ||
        currentStage.resultId !== targetResultId ||
        currentStage.assistantEntryIds.join('\0') !== targetEntries.join('\0') ||
        currentStage.toolFailures.length !== aggFailures.length;

      if (needsPatch) {
        stageUpdates.push({
          sessionId: worker.sessionId,
          stageVersion: currentStage.stageVersion,
          patch: {
            ...(targetOriginExecutionId !== undefined
              ? { originExecutionId: targetOriginExecutionId }
              : {}),
            ...(targetLatestDeliveryId !== undefined
              ? { latestDeliveryId: targetLatestDeliveryId }
              : {}),
            executionId: finalTrace.executionId,
            runId: finalTrace.runId,
            settlement: nextSettlement,
            executed: finalTrace.executed,
            outcome: finalTrace.outcome,
            ...(finalTrace.stopReason !== undefined ? { stopReason: finalTrace.stopReason } : {}),
            ...(finalTrace.errorCode !== undefined ? { errorCode: finalTrace.errorCode } : {}),
            reasonCode:
              summary.status === 'interrupted' && !finalTrace.interrupted
                ? 'reconciled_runtime_interrupted'
                : finalTrace.reasonCode,
            assistantEntryIds: targetEntries,
            entryAssociation: finalTrace.entryAssociation,
            ...(finalTrace.goalSettlement?.status !== undefined
              ? { goalSettlementStatus: finalTrace.goalSettlement.status }
              : {}),
            ...(finalTrace.goalSettlement?.goalId !== undefined
              ? { goalId: finalTrace.goalSettlement.goalId }
              : {}),
            ...(finalTrace.goalSettlement?.revision !== undefined
              ? { goalRevision: finalTrace.goalSettlement.revision }
              : {}),
            ...(targetResultId !== undefined ? { resultId: targetResultId } : {}),
            ...(finalTrace.goalSettlement?.reason !== undefined
              ? { goalSettlementReason: finalTrace.goalSettlement.reason }
              : {}),
            toolFailures: aggFailures,
            settledAt: finalTrace.settledAt,
          },
        });
      }
      continue;
    }

    // anchorIdx < 0: currentStage's trace is absent from the 64-entry trace ring buffer.
    if (currentStage.settlement === 'pending') {
      const preExecCancelled =
        summary.status !== 'interrupted' &&
        (lifecycleStatus === 'cancelled' || lifecycleStatus === 'paused') &&
        currentStage.executionId === undefined;
      stageUpdates.push({
        sessionId: worker.sessionId,
        stageVersion: currentStage.stageVersion,
        patch: {
          settlement:
            summary.status === 'interrupted'
              ? 'interrupted'
              : preExecCancelled
                ? 'cancelled_pre_exec'
                : 'unsettled_unknown',
          outcome: preExecCancelled ? 'aborted' : 'unknown',
          ...(preExecCancelled ? { executed: false } : {}),
          reasonCode:
            summary.status === 'interrupted'
              ? 'reconciled_interrupted'
              : preExecCancelled
                ? 'reconciled_lifecycle_pre_exec'
                : 'reconciled_missing_trace',
          assistantEntryIds: [],
          settledAt: new Date().toISOString(),
        },
      });
      continue;
    }

    if (summary.status === 'interrupted' && currentStage.settlement !== 'interrupted') {
      stageUpdates.push({
        sessionId: worker.sessionId,
        stageVersion: currentStage.stageVersion,
        patch: {
          settlement: 'interrupted',
          reasonCode: 'reconciled_runtime_interrupted_on_settled_stage',
          assistantEntryIds: [],
        },
      });
      continue;
    }

    const promptTraces = chronological.filter((t) => t.kind === 'prompt');
    const hasUntrackedPromptInWindow = promptTraces.some((t) => {
      if (
        t.deliveryId === currentStage.deliveryId ||
        t.deliveryId === currentStage.latestDeliveryId ||
        worker.stages.some((s) => s.deliveryId === t.deliveryId || s.executionId === t.executionId)
      ) {
        return false;
      }
      if (currentStage.executionId !== undefined) {
        return true;
      }
      return t.startedAt >= currentStage.acceptedAt;
    });

    if (hasUntrackedPromptInWindow && currentStage.settlement !== 'unsettled_unknown') {
      stageUpdates.push({
        sessionId: worker.sessionId,
        stageVersion: currentStage.stageVersion,
        patch: {
          settlement: 'unsettled_unknown',
          reasonCode: 'reconciled_untracked_runtime_execution',
          assistantEntryIds: [],
        },
      });
    }
  }

  if (stageUpdates.length > 0 || workerLifecycleUpdates.length > 0 || clearFocusedSessionId) {
    await store.mutate((draft) => {
      if (clearFocusedSessionId) {
        delete draft.focusedSessionId;
      }
      for (const lcUpd of workerLifecycleUpdates) {
        const worker = draft.workers[lcUpd.sessionId];
        if (!worker) continue;
        draft.workers[lcUpd.sessionId] = {
          ...worker,
          ...(lcUpd.lifecycleStatus !== undefined
            ? { lifecycleStatus: lcUpd.lifecycleStatus }
            : {}),
          ...(lcUpd.pausedAt !== undefined ? { pausedAt: lcUpd.pausedAt } : {}),
          ...(lcUpd.pauseReason !== undefined ? { pauseReason: lcUpd.pauseReason } : {}),
          ...(lcUpd.cancelledAt !== undefined ? { cancelledAt: lcUpd.cancelledAt } : {}),
          ...(lcUpd.cancelReason !== undefined ? { cancelReason: lcUpd.cancelReason } : {}),
          ...(lcUpd.deferredExecution !== undefined
            ? { deferredExecution: lcUpd.deferredExecution }
            : {}),
          updatedAt: new Date().toISOString(),
        };
      }
      for (const upd of stageUpdates) {
        const worker = draft.workers[upd.sessionId];
        if (!worker) continue;
        const idx = worker.stages.findIndex((s) => s.stageVersion === upd.stageVersion);
        if (idx < 0) continue;
        const cur = worker.stages[idx];
        if (!cur) continue;
        const nextStages = [...worker.stages];
        const nextBase: PersistedWorkerStageRecord = {
          stageVersion: cur.stageVersion,
          ...(cur.requirementVersion !== undefined
            ? { requirementVersion: cur.requirementVersion }
            : {}),
          ...(cur.stageKind !== undefined ? { stageKind: cur.stageKind } : {}),
          ...(cur.continuesStageVersion !== undefined
            ? { continuesStageVersion: cur.continuesStageVersion }
            : {}),
          deliveryId: cur.deliveryId,
          originalUserRequest: cur.originalUserRequest,
          taskBrief: cur.taskBrief,
          acceptedAt: cur.acceptedAt,
          settlement: upd.patch.settlement ?? cur.settlement,
          assistantEntryIds: upd.patch.assistantEntryIds ?? cur.assistantEntryIds,
          toolFailures: upd.patch.toolFailures ?? cur.toolFailures,
          ...(upd.patch.latestDeliveryId !== undefined
            ? { latestDeliveryId: upd.patch.latestDeliveryId }
            : cur.latestDeliveryId !== undefined && upd.patch.settlement === undefined
              ? { latestDeliveryId: cur.latestDeliveryId }
              : {}),
          ...((upd.patch.originExecutionId ?? cur.originExecutionId) !== undefined
            ? { originExecutionId: upd.patch.originExecutionId ?? cur.originExecutionId }
            : {}),
          ...((upd.patch.executionId ?? cur.executionId) !== undefined
            ? { executionId: upd.patch.executionId ?? cur.executionId }
            : {}),
          ...((upd.patch.runId ?? cur.runId) !== undefined
            ? { runId: upd.patch.runId ?? cur.runId }
            : {}),
          ...((upd.patch.executed ?? cur.executed) !== undefined
            ? { executed: upd.patch.executed ?? cur.executed }
            : {}),
          ...((upd.patch.outcome ?? cur.outcome) !== undefined
            ? { outcome: upd.patch.outcome ?? cur.outcome }
            : {}),
          ...((upd.patch.stopReason ?? cur.stopReason) !== undefined
            ? { stopReason: upd.patch.stopReason ?? cur.stopReason }
            : {}),
          ...((upd.patch.errorCode ?? cur.errorCode) !== undefined
            ? { errorCode: upd.patch.errorCode ?? cur.errorCode }
            : {}),
          ...((upd.patch.reasonCode ?? cur.reasonCode) !== undefined
            ? { reasonCode: upd.patch.reasonCode ?? cur.reasonCode }
            : {}),
          ...((upd.patch.entryAssociation ?? cur.entryAssociation) !== undefined
            ? { entryAssociation: upd.patch.entryAssociation ?? cur.entryAssociation }
            : {}),
          ...(upd.patch.settlement === 'settled' && upd.patch.resultId !== undefined
            ? { resultId: upd.patch.resultId }
            : {}),
          ...((upd.patch.goalId ?? cur.goalId) !== undefined
            ? { goalId: upd.patch.goalId ?? cur.goalId }
            : {}),
          ...((upd.patch.goalRevision ?? cur.goalRevision) !== undefined
            ? { goalRevision: upd.patch.goalRevision ?? cur.goalRevision }
            : {}),
          ...(upd.patch.goalSettlementStatus !== undefined
            ? { goalSettlementStatus: upd.patch.goalSettlementStatus }
            : {}),
          ...(upd.patch.goalSettlementReason !== undefined
            ? { goalSettlementReason: upd.patch.goalSettlementReason }
            : {}),
          ...((upd.patch.settledAt ?? cur.settledAt) !== undefined
            ? { settledAt: upd.patch.settledAt ?? cur.settledAt }
            : {}),
        };
        nextStages[idx] = nextBase;
        draft.workers[upd.sessionId] = {
          ...worker,
          updatedAt: new Date().toISOString(),
          stages: nextStages,
        };
      }
    });
  }
}
