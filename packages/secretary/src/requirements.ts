import type { PersistedSessionSummary } from '@mini-butty/runtime';
import { SecretaryError } from './errors.js';
import type {
  PersistedManagedWorkerRecord,
  PersistedRequirementRevision,
  PersistedWorkerStageRecord,
  SecretaryVerificationStatus,
  SecretaryWorkLifecycleStatus,
} from './types.js';

export const MAX_RETAINED_REQUIREMENT_HISTORY = 24;

export interface TurnObservedWorkerSnapshot {
  readonly sessionId: string;
  readonly requirementVersion: number;
  readonly stageVersion: number;
  readonly lifecycleStatus: SecretaryWorkLifecycleStatus;
}

export function getWorkerLifecycleStatus(
  worker: PersistedManagedWorkerRecord
): SecretaryWorkLifecycleStatus {
  return worker.lifecycleStatus ?? 'active';
}

export function getWorkerRequirementVersion(worker: PersistedManagedWorkerRecord): number {
  if (worker.requirementVersion !== undefined) {
    return worker.requirementVersion;
  }
  return worker.stages.length > 0 ? 1 : 0;
}

export function getStageRequirementVersion(stage: PersistedWorkerStageRecord): number {
  return stage.requirementVersion ?? 1;
}

export function getWorkerOriginalRequirement(worker: PersistedManagedWorkerRecord): string {
  if (worker.originalRequirement !== undefined) {
    return worker.originalRequirement;
  }
  return worker.stages[0]?.taskBrief ?? '';
}

export function getWorkerOriginalUserRequest(worker: PersistedManagedWorkerRecord): string {
  if (worker.originalUserRequest !== undefined) {
    return worker.originalUserRequest;
  }
  return worker.stages[0]?.originalUserRequest ?? '';
}

export function getWorkerEffectiveRequirement(worker: PersistedManagedWorkerRecord): string {
  if (worker.effectiveRequirement !== undefined) {
    return worker.effectiveRequirement;
  }
  const latestStage =
    worker.currentStageVersion > 0
      ? worker.stages.find((s) => s.stageVersion === worker.currentStageVersion)
      : undefined;
  return latestStage?.taskBrief ?? worker.stages[0]?.taskBrief ?? '';
}

export function getWorkerRequirementHistory(
  worker: PersistedManagedWorkerRecord
): readonly PersistedRequirementRevision[] {
  if (worker.requirementHistory && worker.requirementHistory.length > 0) {
    return worker.requirementHistory;
  }
  const firstStage = worker.stages[0];
  if (!firstStage) {
    return [];
  }
  return [
    {
      requirementVersion: 1,
      mode: 'initial',
      changeSummary: firstStage.taskBrief,
      effectiveRequirement: firstStage.taskBrief,
      sourceUserRequest: firstStage.originalUserRequest,
      sourceDeliveryId: firstStage.deliveryId,
      recordedAt: firstStage.acceptedAt,
    },
  ];
}

export function computeAppendedRequirement(
  previousEffectiveRequirement: string,
  addition: string
): string {
  const base = previousEffectiveRequirement.trimEnd();
  const extra = addition.trim();
  if (base.length === 0) {
    return extra;
  }
  return `${base}\n[追加约束] ${extra}`;
}

export function computeReplacedRequirement(updatedRequirement: string): string {
  const trimmed = updatedRequirement.trim();
  if (trimmed.length === 0) {
    throw new SecretaryError(
      'INVALID_CONFIG',
      'updatedRequirement must be a non-empty string when replacing requirements.'
    );
  }
  return trimmed;
}

export function appendBoundedRequirementHistory(
  existing: readonly PersistedRequirementRevision[],
  nextRevision: PersistedRequirementRevision
): PersistedRequirementRevision[] {
  const filtered = existing.filter((r) => r.requirementVersion !== nextRevision.requirementVersion);
  filtered.push(nextRevision);
  filtered.sort((a, b) => a.requirementVersion - b.requirementVersion);
  if (filtered.length <= MAX_RETAINED_REQUIREMENT_HISTORY) {
    return filtered;
  }
  return filtered.slice(filtered.length - MAX_RETAINED_REQUIREMENT_HISTORY);
}

export function buildRevisionDispatchBrief(params: {
  readonly requirementVersion: number;
  readonly mode: 'append' | 'replace';
  readonly instruction: string;
  readonly effectiveRequirement: string;
}): string {
  return [
    `[Requirement Revision v${params.requirementVersion} (${params.mode})]`,
    `Change: ${params.instruction.trim()}`,
    'Latest Effective Requirement (authoritative):',
    params.effectiveRequirement,
  ].join('\n');
}

export function buildRetryDispatchBrief(params: {
  readonly requirementVersion: number;
  readonly effectiveRequirement: string;
  readonly note?: string;
}): string {
  const lines = [`[Retry Execution (Requirement v${params.requirementVersion})]`];
  if (params.note && params.note.trim().length > 0) {
    lines.push(`Retry note: ${params.note.trim()}`);
  }
  lines.push('Execute the latest effective requirement (authoritative):');
  lines.push(params.effectiveRequirement);
  return lines.join('\n');
}

export function buildResumeDispatchBrief(params: {
  readonly requirementVersion: number;
  readonly effectiveRequirement: string;
  readonly instruction?: string;
  readonly pendingAnswerInstruction?: string;
}): string {
  const lines = [`[Resume Execution (Requirement v${params.requirementVersion})]`];
  if (params.pendingAnswerInstruction && params.pendingAnswerInstruction.trim().length > 0) {
    lines.push(params.pendingAnswerInstruction.trim());
  }
  if (params.instruction && params.instruction.trim().length > 0) {
    lines.push(`Resume instruction: ${params.instruction.trim()}`);
  }
  lines.push('Execute the latest effective requirement (authoritative):');
  lines.push(params.effectiveRequirement);
  return lines.join('\n');
}

export function toTurnObservedSnapshot(
  worker: PersistedManagedWorkerRecord
): TurnObservedWorkerSnapshot {
  return {
    sessionId: worker.sessionId,
    requirementVersion: getWorkerRequirementVersion(worker),
    stageVersion: worker.currentStageVersion,
    lifecycleStatus: getWorkerLifecycleStatus(worker),
  };
}

export function assertWorkerVersionAndTurnObservation(params: {
  readonly worker: PersistedManagedWorkerRecord;
  readonly observedInTurn?: ReadonlyMap<string, TurnObservedWorkerSnapshot>;
  readonly requireTurnObservation: boolean;
  readonly expectedRequirementVersion?: number;
  readonly expectedStageVersion?: number;
}): void {
  const {
    worker,
    observedInTurn,
    requireTurnObservation,
    expectedRequirementVersion,
    expectedStageVersion,
  } = params;
  const liveReqVer = getWorkerRequirementVersion(worker);
  const liveStageVer = worker.currentStageVersion;
  const liveLifecycle = getWorkerLifecycleStatus(worker);

  if (expectedRequirementVersion !== undefined && expectedRequirementVersion !== liveReqVer) {
    throw new SecretaryError(
      'REQUIREMENT_CONFLICT',
      `Worker "${worker.sessionId}" is at requirementVersion ${liveReqVer}, expected ${expectedRequirementVersion}.`
    );
  }

  if (expectedStageVersion !== undefined && expectedStageVersion !== liveStageVer) {
    throw new SecretaryError(
      'STAGE_CONFLICT',
      `Worker "${worker.sessionId}" is at stageVersion ${liveStageVer}, expected ${expectedStageVersion}.`
    );
  }

  if (!requireTurnObservation) {
    return;
  }

  const observed = observedInTurn?.get(worker.sessionId);
  if (!observed) {
    throw new SecretaryError(
      'STALE_REFERENCE',
      `Worker "${worker.sessionId}" was not observed in the current turn index or live queries; call list_works or get_work_status to inspect live state first.`
    );
  }

  if (
    observed.requirementVersion !== liveReqVer ||
    observed.stageVersion !== liveStageVer ||
    observed.lifecycleStatus !== liveLifecycle
  ) {
    throw new SecretaryError(
      'STALE_REFERENCE',
      `Worker "${worker.sessionId}" state changed since it was last observed in this turn (observed req=v${observed.requirementVersion}, stage=v${observed.stageVersion}, lifecycle=${observed.lifecycleStatus}; live req=v${liveReqVer}, stage=v${liveStageVer}, lifecycle=${liveLifecycle}). Call get_work_status to refresh before mutating.`
    );
  }
}

export function deriveVerificationStatus(
  worker: PersistedManagedWorkerRecord,
  stage: PersistedWorkerStageRecord | undefined,
  runtimeStatus: PersistedSessionSummary,
  hasUnreconciledError = false
): SecretaryVerificationStatus {
  if (hasUnreconciledError) {
    return 'unsettled_unknown';
  }
  const lifecycleStatus = getWorkerLifecycleStatus(worker);
  if (lifecycleStatus === 'cancelled') {
    return 'cancelled';
  }
  if (runtimeStatus.status === 'interrupted') {
    return 'interrupted';
  }
  if (!stage) {
    return lifecycleStatus === 'paused' ? 'paused' : 'not_dispatched';
  }
  if (stage.settlement === 'pending') {
    return 'pending';
  }
  if (stage.settlement === 'interrupted') {
    return 'interrupted';
  }
  if (stage.settlement === 'unsettled_unknown') {
    return 'unsettled_unknown';
  }
  if (
    lifecycleStatus === 'paused' &&
    (worker.deferredExecution === true ||
      stage.settlement !== 'settled' ||
      stage.outcome !== 'completed')
  ) {
    return 'paused';
  }
  if (stage.settlement === 'cancelled_pre_exec') {
    return 'cancelled_pre_exec';
  }
  const currentReqVer = getWorkerRequirementVersion(worker);
  if (getStageRequirementVersion(stage) !== currentReqVer) {
    return 'stale_requirement';
  }
  if (stage.executed !== true) {
    return stage.outcome === 'aborted' ? 'cancelled_pre_exec' : 'failed';
  }
  if (stage.outcome === 'aborted') {
    return 'aborted';
  }
  if (stage.outcome !== 'completed') {
    return 'failed';
  }
  if (stage.externalWaitRequested === true) {
    return 'waiting_answer';
  }
  if (stage.resultId !== undefined) {
    return 'available_goal_result';
  }
  if (stage.assistantEntryIds.length > 0 && stage.entryAssociation === 'associated') {
    return 'available_assistant_output';
  }
  return 'unverified_no_result';
}
