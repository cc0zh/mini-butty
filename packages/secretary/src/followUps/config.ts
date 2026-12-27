import { createHash, randomUUID } from 'node:crypto';
import type {
  RuntimeDeliveryReceipt,
  RuntimeSession,
  SessionRuntime,
  TransientContextItem,
} from '@mini-butty/runtime';
import { truncateCodePoints as sharedTruncateCodePoints } from '@mini-butty/shared';
import { SecretaryError } from '../errors.js';
import { getCurrentStage } from '../reconcile.js';
import { getStageRequirementVersion, getWorkerRequirementVersion } from '../requirements.js';
import { isPlainObject, type SerializedSecretaryStore } from '../storage.js';
import type {
  PersistedFeedbackItem,
  PersistedFollowUpCandidateRef,
  PersistedFollowUpRecord,
  PersistedManagedWorkerRecord,
  ReadWorkResultOptions,
  SecretaryFollowUpConfig,
  SecretaryFollowUpStatus,
  SecretaryStoreFile,
  SecretaryWorkResultView,
  WorkerProfileRegistry,
} from '../types.js';

export const FOLLOW_UPS_CONTEXT_LABEL = 'secretary-follow-ups';
export const DEFAULT_MAX_REWORK_ROUNDS = 2;
export const DEFAULT_MAX_ACTIVE_FOLLOW_UPS = 32;
export const MAX_FOLLOW_UPS_INDEX_ITEMS = 12;
export const MAX_FOLLOW_UPS_INDEX_CHARS = 3_000;
export const MAX_SOURCE_INPUT_CHARS = 3_000;
export const MAX_TOTAL_INPUT_CHARS = 10_000;
export const MAX_REVIEW_CRITERIA_CHARS = 4_000;
export const MAX_REVIEW_SUMMARY_CHARS = 4_000;
export const MAX_REVIEW_ISSUES = 12;
export const MAX_REVIEW_ISSUE_CHARS = 500;
export const MAX_FOLLOW_UP_DEPENDS_ON = 12;

export interface ResolvedFollowUpConfig {
  readonly enabled: boolean;
  readonly defaultMaxReworkRounds: number;
  readonly maxActiveFollowUps: number;
}

const ALLOWED_FOLLOW_UP_CONFIG_KEYS = new Set([
  'enabled',
  'defaultMaxReworkRounds',
  'maxActiveFollowUps',
]);

export function resolveFollowUpConfig(
  raw: boolean | SecretaryFollowUpConfig | undefined
): ResolvedFollowUpConfig {
  if (raw === undefined || raw === false) {
    return {
      enabled: false,
      defaultMaxReworkRounds: DEFAULT_MAX_REWORK_ROUNDS,
      maxActiveFollowUps: DEFAULT_MAX_ACTIVE_FOLLOW_UPS,
    };
  }
  if (raw === true) {
    return {
      enabled: true,
      defaultMaxReworkRounds: DEFAULT_MAX_REWORK_ROUNDS,
      maxActiveFollowUps: DEFAULT_MAX_ACTIVE_FOLLOW_UPS,
    };
  }
  if (!isPlainObject(raw)) {
    throw new SecretaryError(
      'INVALID_CONFIG',
      'followUps must be a boolean or a plain configuration object.'
    );
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_FOLLOW_UP_CONFIG_KEYS.has(key)) {
      throw new SecretaryError(
        'INVALID_CONFIG',
        `Unknown followUps option "${key}". Allowed keys: enabled, defaultMaxReworkRounds, maxActiveFollowUps.`
      );
    }
  }
  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== 'boolean') {
    throw new SecretaryError('INVALID_CONFIG', 'followUps.enabled must be a boolean.');
  }
  const defaultMaxReworkRounds = raw.defaultMaxReworkRounds ?? DEFAULT_MAX_REWORK_ROUNDS;
  if (
    typeof defaultMaxReworkRounds !== 'number' ||
    !Number.isSafeInteger(defaultMaxReworkRounds) ||
    defaultMaxReworkRounds < 0 ||
    defaultMaxReworkRounds > 5
  ) {
    throw new SecretaryError(
      'INVALID_CONFIG',
      'followUps.defaultMaxReworkRounds must be an integer between 0 and 5.'
    );
  }
  const maxActiveFollowUps = raw.maxActiveFollowUps ?? DEFAULT_MAX_ACTIVE_FOLLOW_UPS;
  if (
    typeof maxActiveFollowUps !== 'number' ||
    !Number.isSafeInteger(maxActiveFollowUps) ||
    maxActiveFollowUps < 1 ||
    maxActiveFollowUps > 64
  ) {
    throw new SecretaryError(
      'INVALID_CONFIG',
      'followUps.maxActiveFollowUps must be an integer between 1 and 64.'
    );
  }
  return { enabled, defaultMaxReworkRounds, maxActiveFollowUps };
}

export interface TurnObservedFollowUpSnapshot {
  readonly followUpId: string;
  readonly version: number;
  readonly status: SecretaryFollowUpStatus;
}

export function toTurnObservedFollowUpSnapshot(
  fu: PersistedFollowUpRecord
): TurnObservedFollowUpSnapshot {
  return {
    followUpId: fu.followUpId,
    version: fu.version,
    status: fu.status,
  };
}

export function truncateCodePoints(text: string, maxChars: number): string {
  return sharedTruncateCodePoints(text, maxChars, { collapseWhitespace: true });
}

export function truncateBodyCodePoints(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (maxChars <= 4) {
    return sharedTruncateCodePoints(trimmed, maxChars, { ellipsis: '' });
  }
  return sharedTruncateCodePoints(trimmed, maxChars);
}

export function extractSubstantiveDeliverableText(result: SecretaryWorkResultView): string {
  const parts: string[] = [];
  if (result.goalResult) {
    const summary = result.goalResult.claim.summary.trim();
    if (summary.length > 0) {
      parts.push(summary);
    }
    const artifacts = result.goalResult.claim.artifacts ?? [];
    if (artifacts.length > 0) {
      const artifactLines = artifacts.map(
        (a) => `- [${a.kind}] ${a.ref}${a.label ? `: ${a.label}` : ''}`
      );
      parts.push(`Artifacts:\n${artifactLines.join('\n')}`);
    }
    const checks = result.goalResult.claim.checks ?? [];
    if (checks.length > 0) {
      const checkLines = checks.map(
        (c) => `- ${c.name}: ${c.outcome}${c.detail ? ` (${c.detail})` : ''}`
      );
      parts.push(`Checks:\n${checkLines.join('\n')}`);
    }
  }
  const msgTexts = result.messages.map((m) => m.text.trim()).filter((t) => t.length > 0);
  if (msgTexts.length > 0) {
    const joined = msgTexts.join('\n\n');
    if (!parts.some((p) => p === joined)) {
      parts.push(joined);
    }
  }
  return parts.join('\n\n').trim();
}

export function computeCandidateFingerprint(result: SecretaryWorkResultView): {
  readonly fingerprint: string;
  readonly substantiveText: string;
} {
  const substantiveText = extractSubstantiveDeliverableText(result);
  const canonical = JSON.stringify({
    sessionId: result.sessionId,
    requirementVersion: result.requirementVersion,
    goalSummary: result.goalResult?.claim.summary.trim() ?? null,
    goalArtifacts: result.goalResult?.claim.artifacts ?? null,
    goalChecks: result.goalResult?.claim.checks ?? null,
    messages: result.messages.map((m) => m.text.trim()).filter((t) => t.length > 0),
  });
  const fingerprint = createHash('sha256').update(canonical).digest('hex');
  return { fingerprint, substantiveText };
}

export function buildCandidateRef(
  worker: PersistedManagedWorkerRecord,
  result: SecretaryWorkResultView,
  fingerprint: string
): PersistedFollowUpCandidateRef {
  const stage = getCurrentStage(worker);
  const deliveryId = result.deliveryId ?? stage?.deliveryId ?? 'unknown';
  const reqVer = getWorkerRequirementVersion(worker);
  return {
    sessionId: worker.sessionId,
    requirementVersion: reqVer,
    stageVersion: result.stageVersion,
    ...(result.executionId !== undefined ? { executionId: result.executionId } : {}),
    deliveryId,
    ...(result.goalResult?.resultId !== undefined ? { resultId: result.goalResult.resultId } : {}),
    assistantEntryIds: result.messages.map((m) => m.entryId),
    contentFingerprint: fingerprint,
    candidateId: `cand-${worker.sessionId.slice(0, 12)}-v${reqVer}-s${result.stageVersion}-${fingerprint.slice(0, 12)}`,
  };
}

export function buildBoundedFollowUpsContext(
  store: SecretaryStoreFile
): TransientContextItem | undefined {
  const followUps = store.followUps ?? [];
  if (followUps.length === 0) {
    return undefined;
  }

  // Prioritize active/blocked/waiting follow-ups first, then recent terminal ones.
  const ordered = [...followUps].sort((a, b) => {
    const rank = (s: SecretaryFollowUpStatus): number => {
      if (s === 'blocked') return 0;
      if (s === 'reviewing' || s === 'rework_dispatched' || s === 'dispatched') return 1;
      if (s === 'ready' || s === 'waiting') return 2;
      return 3;
    };
    const diff = rank(a.status) - rank(b.status);
    if (diff !== 0) return diff;
    return b.seq - a.seq;
  });

  const lines: string[] = [
    `Follow-up commitments (total=${followUps.length}; call follow_up_list for details):`,
  ];
  let totalChars = lines[0]?.length ?? 0;
  let included = 0;

  for (const fu of ordered) {
    if (included >= MAX_FOLLOW_UPS_INDEX_ITEMS) {
      break;
    }
    const depsText = fu.dependsOn
      .map((d) =>
        d.kind === 'work'
          ? `work:${d.sessionId}(pin=v${d.pinnedRequirementVersion ?? '?'})`
          : `fu:${d.followUpId}`
      )
      .join(',');
    const revText = fu.reviewPolicy
      ? ` review=${fu.reviewState?.status ?? 'not_started'}(rework=${fu.reviewState?.reworkCount ?? 0}/${fu.reviewPolicy.maxReworkRounds})`
      : '';
    const blockText = fu.blockedReasonCode ? ` block=${fu.blockedReasonCode}` : '';
    const targetText = fu.targetSessionId ? ` target=${fu.targetSessionId}` : '';
    const line = `- followUpId=${fu.followUpId} [#F${fu.seq}] v${fu.version} "${truncateCodePoints(fu.title, 40)}" action=${fu.action} status=${fu.status}${fu.stale ? ' [STALE]' : ''}${targetText}${revText}${blockText} deps=[${truncateCodePoints(depsText, 120)}]`;
    if (totalChars + line.length + 1 > MAX_FOLLOW_UPS_INDEX_CHARS) {
      lines.push('... (more follow-ups; call follow_up_list)');
      break;
    }
    lines.push(line);
    totalChars += line.length + 1;
    included += 1;
  }

  return {
    label: FOLLOW_UPS_CONTEXT_LABEL,
    content: lines.join('\n'),
  };
}

export function buildFollowUpFeedbackItem(params: {
  readonly followUp: PersistedFollowUpRecord;
  readonly outcome: 'follow_up_completed' | 'follow_up_blocked';
  readonly preview: string;
  readonly now: string;
  readonly secretarySessionId: string;
  readonly workers: Readonly<Record<string, PersistedManagedWorkerRecord>>;
}): PersistedFeedbackItem {
  const { followUp, outcome, preview, now, secretarySessionId, workers } = params;
  const sourceSessionId =
    followUp.targetSessionId ?? followUp.completedCandidate?.sessionId ?? secretarySessionId;
  const worker = followUp.targetSessionId ? workers[followUp.targetSessionId] : undefined;
  const targetStage =
    worker && followUp.targetStageVersion !== undefined
      ? worker.stages.find((s) => s.stageVersion === followUp.targetStageVersion)
      : undefined;
  const targetRequirementVersion =
    followUp.completedCandidate?.requirementVersion ??
    (targetStage ? getStageRequirementVersion(targetStage) : undefined) ??
    (worker ? getWorkerRequirementVersion(worker) : 0);
  const targetStageVersion =
    followUp.completedCandidate?.stageVersion ?? followUp.targetStageVersion ?? 0;
  return {
    feedbackId: `fb-fu-${randomUUID()}`,
    dedupeKey: `followup:${followUp.followUpId}:v${followUp.version}:${outcome}:${targetStageVersion}:${followUp.reviewState?.currentRound ?? 0}`,
    kind: 'follow_up',
    sourceSessionId,
    assignmentSeq: worker?.assignmentSeq ?? followUp.seq,
    title: followUp.title,
    requirementVersion: targetRequirementVersion,
    stageVersion: targetStageVersion,
    deliveryId: followUp.targetDeliveryId ?? followUp.followUpId,
    ...(followUp.targetExecutionId !== undefined
      ? { executionId: followUp.targetExecutionId }
      : {}),
    followUpId: followUp.followUpId,
    followUpVersion: followUp.version,
    followUpStatus: followUp.status,
    triggerOutcome: outcome,
    verificationStatus:
      outcome === 'follow_up_completed'
        ? followUp.reviewPolicy
          ? 'available_goal_result'
          : 'available_assistant_output'
        : 'failed',
    summaryPreview: truncateCodePoints(preview, 600),
    toolFailures: [],
    status: 'pending',
    attempts: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export function hasActiveDownstreamFollower(
  followUpId: string,
  followUps: readonly PersistedFollowUpRecord[]
): boolean {
  return followUps.some(
    (other) =>
      other.followUpId !== followUpId &&
      other.status !== 'cancelled' &&
      other.status !== 'blocked' &&
      other.status !== 'completed' &&
      other.dependsOn.some((d) => d.kind === 'follow_up' && d.followUpId === followUpId)
  );
}

export interface FollowUpHostAdapter {
  readonly projectId: string;
  readonly workspace: string;
  readonly store: SerializedSecretaryStore;
  readonly runtime: SessionRuntime;
  readonly workerProfiles: WorkerProfileRegistry;
  readonly defaultWorkerProfileRef?: string;
  readonly proactiveEnabled: boolean;
  isClosed(): boolean;
  isBackgroundTurn(): boolean;
  getActiveUserRequest(): string;
  getObservedFollowUpsMap(): ReadonlyMap<string, TurnObservedFollowUpSnapshot> | undefined;
  recordObservedFollowUps(items: readonly PersistedFollowUpRecord[]): void;
  requireOwnedWorker(sessionId: string): Promise<PersistedManagedWorkerRecord>;
  ensureWorkerLoaded(worker: PersistedManagedWorkerRecord): Promise<RuntimeSession>;
  withWorkerLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T>;
  resolveWorkResult(
    worker: PersistedManagedWorkerRecord,
    options?: ReadWorkResultOptions
  ): Promise<SecretaryWorkResultView>;
  isAutoContinuationPending(sessionId: string): boolean;
  clearAutoContinuationPending(sessionId: string): void;
  trackWorkerDeliveryReceipt(sessionId: string, receipt: RuntimeDeliveryReceipt): void;
  createAndRegisterWorkerSession(params: {
    readonly workerSessionId: string;
    readonly profileRef: string;
    readonly useGoal: boolean;
    readonly goalText?: string;
  }): Promise<{ readonly session: RuntimeSession; readonly goalId?: string }>;
  deliverWorkerBrief(params: {
    readonly workerSession: RuntimeSession;
    readonly sessionId: string;
    readonly deliveryId: string;
    readonly brief: string;
  }): Promise<RuntimeDeliveryReceipt>;
  createReviewerSession(params: {
    readonly reviewerSessionId: string;
    readonly profileRef: string;
    readonly followUpId: string;
    readonly candidateId: string;
    readonly candidateFingerprint: string;
  }): Promise<RuntimeSession>;
  getProfileSecretValues(profileRef: string): Iterable<string>;
  scheduleBackgroundWakeup(): void;
}
