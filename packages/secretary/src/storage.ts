import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep, win32 } from 'node:path';
import { SecretaryError } from './errors.js';
import type {
  PersistedFeedbackItem,
  PersistedManagedWorkerRecord,
  PersistedQuestionRecord,
  PersistedRequirementRevision,
  PersistedUserDeliveryRecord,
  PersistedWorkerStageRecord,
  SecretaryFeedbackKind,
  SecretaryFeedbackStatus,
  SecretaryFeedbackTriggerOutcome,
  SecretaryQuestionAskerRole,
  SecretaryQuestionStatus,
  SecretaryRequirementRevisionMode,
  SecretaryStageKind,
  SecretaryStageSettlementStatus,
  SecretaryStoreFile,
  SecretaryToolFailureSummary,
  SecretaryUserDeliveryKind,
  SecretaryUserDeliverySourceRef,
  SecretaryUserDeliveryState,
  SecretaryVerificationStatus,
  SecretaryWorkLifecycleStatus,
} from './types.js';

export const SECRETARY_STORE_FILENAME = 'secretary.json';
export const SECRETARY_LOCK_FILENAME = 'secretary.lock';
export const SECRETARY_RUNTIME_SUBDIR = 'runtime';
export const MAX_RETAINED_STAGES_PER_WORKER = 16;
export const MAX_RETAINED_FEEDBACKS = 64;
export const MAX_RETAINED_QUESTIONS = 64;
export const MAX_RETAINED_USER_DELIVERIES = 64;

const SAFE_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/u;
const ACTIVE_SECRETARY_DIRS = new Set<string>();

const VALID_SETTLEMENTS = new Set<SecretaryStageSettlementStatus>([
  'pending',
  'settled',
  'cancelled_pre_exec',
  'interrupted',
  'unsettled_unknown',
]);

const VALID_LIFECYCLE_STATUSES = new Set<SecretaryWorkLifecycleStatus>([
  'active',
  'paused',
  'cancelled',
]);

const VALID_REVISION_MODES = new Set<SecretaryRequirementRevisionMode>([
  'initial',
  'append',
  'replace',
]);

const VALID_STAGE_KINDS = new Set<SecretaryStageKind>([
  'delegate',
  'revise',
  'retry',
  'continue',
  'resume',
  'answer_resume',
]);

const VALID_FEEDBACK_KINDS = new Set<SecretaryFeedbackKind>(['report', 'question']);
const VALID_FEEDBACK_STATUSES = new Set<SecretaryFeedbackStatus>([
  'pending',
  'processing',
  'delivered_to_user',
  'resolved_by_secretary',
  'silenced',
  'superseded',
  'failed_exhausted',
]);
const VALID_FEEDBACK_OUTCOMES = new Set<SecretaryFeedbackTriggerOutcome>([
  'completed',
  'failed',
  'aborted',
  'interrupted',
  'unsettled_unknown',
  'cancelled_pre_exec',
  'question',
]);
const VALID_QUESTION_ROLES = new Set<SecretaryQuestionAskerRole>(['worker', 'secretary']);
const VALID_QUESTION_STATUSES = new Set<SecretaryQuestionStatus>([
  'pending_secretary',
  'escalated_to_user',
  'pending_user',
  'answered',
  'superseded',
  'cancelled',
]);
const VALID_USER_DELIVERY_KINDS = new Set<SecretaryUserDeliveryKind>([
  'proactive_report',
  'user_question',
  'mixed',
]);
const VALID_USER_DELIVERY_STATES = new Set<SecretaryUserDeliveryState>([
  'pending_display',
  'presented',
  'acknowledged',
]);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function normalizePathKey(targetPath: string): string {
  const resolved = resolve(targetPath);
  let canonical = resolved;
  if (existsSync(resolved)) {
    try {
      canonical = realpathSync(resolved);
    } catch {
      canonical = resolved;
    }
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

function isSameOrInside(parentDir: string, candidatePath: string): boolean {
  const parentKey = normalizePathKey(parentDir);
  const candidateKey = normalizePathKey(candidatePath);
  if (parentKey === candidateKey) {
    return true;
  }
  const prefix = parentKey.endsWith(sep) ? parentKey : `${parentKey}${sep}`;
  return candidateKey.startsWith(prefix);
}

export function validateSecretaryDataDir(rawDataDir: string): string {
  if (typeof rawDataDir !== 'string' || rawDataDir.includes('\0')) {
    throw new SecretaryError('INVALID_CONFIG', 'Secretary dataDir must be a valid string.');
  }
  const trimmed = rawDataDir.trim();
  if (trimmed.length === 0 || !isAbsolute(trimmed)) {
    throw new SecretaryError(
      'INVALID_CONFIG',
      'Secretary dataDir must be an explicit non-empty absolute directory path.'
    );
  }
  const resolved = resolve(trimmed);
  const defaultPiDir = join(homedir(), '.pi');
  if (isSameOrInside(defaultPiDir, resolved)) {
    throw new SecretaryError(
      'DATA_DIR_FORBIDDEN',
      `Secretary dataDir "${resolved}" must not point inside default Pi directory "${defaultPiDir}".`
    );
  }
  const envAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (envAgentDir && isAbsolute(envAgentDir) && isSameOrInside(envAgentDir, resolved)) {
    throw new SecretaryError(
      'DATA_DIR_FORBIDDEN',
      `Secretary dataDir "${resolved}" must not overlap PI_CODING_AGENT_DIR "${envAgentDir}".`
    );
  }
  if (existsSync(resolved) && !statSync(resolved).isDirectory()) {
    throw new SecretaryError(
      'INVALID_CONFIG',
      `Secretary dataDir "${resolved}" exists and is not a directory.`
    );
  }
  return resolved;
}

export function validateSafeId(
  kind: 'projectId' | 'sessionId' | 'secretarySessionId' | 'capabilityProfileRef',
  raw: unknown
): string {
  if (
    typeof raw !== 'string' ||
    raw.includes('\0') ||
    raw.trim() !== raw ||
    !SAFE_ID_PATTERN.test(raw)
  ) {
    throw new SecretaryError(
      'INVALID_IDENTITY',
      `${kind} must match ${SAFE_ID_PATTERN.source} with no leading/trailing whitespace or path separators.`
    );
  }
  return raw;
}

export function validateWorkspacePath(rawWorkspace: unknown): string {
  if (typeof rawWorkspace !== 'string' || rawWorkspace.includes('\0')) {
    throw new SecretaryError('INVALID_IDENTITY', 'Project workspace must be a valid string.');
  }
  const trimmed = rawWorkspace.trim();
  if (trimmed.length === 0) {
    throw new SecretaryError('INVALID_IDENTITY', 'Project workspace must be a non-empty string.');
  }
  return trimmed;
}

export function normalizeWorkspaceComparisonKey(workspace: string): string {
  const trimmed = workspace.trim();
  let normalized = trimmed.replace(/\\/g, '/');
  while (normalized.length > 1 && normalized.endsWith('/') && !/^[A-Za-z]:\/$/u.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  if (process.platform === 'win32' && win32.isAbsolute(trimmed)) {
    return normalized.toLowerCase();
  }
  return normalized;
}

export function workspacesEqual(left: string, right: string): boolean {
  return normalizeWorkspaceComparisonKey(left) === normalizeWorkspaceComparisonKey(right);
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export interface SecretaryLockHandle {
  release(): void;
}

export function acquireSecretaryLock(dataDir: string): SecretaryLockHandle {
  const key = normalizePathKey(dataDir);
  if (ACTIVE_SECRETARY_DIRS.has(key)) {
    throw new SecretaryError(
      'DATA_DIR_IN_USE',
      `Secretary dataDir "${dataDir}" is already owned by another active SecretaryApp in this process.`
    );
  }

  try {
    mkdirSync(dataDir, { recursive: true });
  } catch (error) {
    throw new SecretaryError(
      'WRITE_FAILED',
      `Failed to prepare secretary dataDir "${dataDir}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }

  const lockPath = join(dataDir, SECRETARY_LOCK_FILENAME);
  const writerId = randomUUID();
  const payload = JSON.stringify({
    writerId,
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  });

  const tryCreate = (): boolean => {
    try {
      writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx' });
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        return false;
      }
      throw new SecretaryError(
        'WRITE_FAILED',
        `Failed to acquire secretary lock in "${dataDir}": ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  };

  if (!tryCreate()) {
    let existingPid: number | undefined;
    try {
      const raw = readFileSync(lockPath, 'utf8');
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed.pid === 'number') {
        existingPid = parsed.pid;
      }
    } catch {
      existingPid = undefined;
    }

    if (existingPid !== undefined && existingPid !== process.pid && isPidAlive(existingPid)) {
      throw new SecretaryError(
        'DATA_DIR_IN_USE',
        `Secretary dataDir "${dataDir}" is locked by active process ${existingPid}.`
      );
    }

    try {
      unlinkSync(lockPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        throw new SecretaryError(
          'DATA_DIR_IN_USE',
          `Secretary dataDir "${dataDir}" lock file could not be reclaimed.`,
          { cause: error }
        );
      }
    }

    if (!tryCreate()) {
      throw new SecretaryError(
        'DATA_DIR_IN_USE',
        `Secretary dataDir "${dataDir}" lock is contested by another writer.`
      );
    }
  }

  ACTIVE_SECRETARY_DIRS.add(key);
  let released = false;

  return {
    release(): void {
      if (released) {
        return;
      }
      released = true;
      ACTIVE_SECRETARY_DIRS.delete(key);
      try {
        if (existsSync(lockPath)) {
          const raw = readFileSync(lockPath, 'utf8');
          const parsed = JSON.parse(raw) as { writerId?: unknown };
          if (parsed.writerId === writerId) {
            unlinkSync(lockPath);
          }
        }
      } catch {
        // Best-effort lock cleanup on close.
      }
    },
  };
}

export function writeJsonAtomically(targetPath: string, data: unknown): void {
  const dir = resolve(targetPath, '..');
  const fileName = targetPath.slice(dir.length + 1) || 'store.json';
  const tempPath = join(dir, `.${fileName}.tmp-${process.pid}-${randomUUID()}`);
  const encoded = `${JSON.stringify(data, null, 2)}\n`;
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, 'w');
    writeFileSync(fd, encoded, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, targetPath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    try {
      if (existsSync(tempPath)) {
        unlinkSync(tempPath);
      }
    } catch {
      // ignore temp cleanup error
    }
    throw new SecretaryError(
      'WRITE_FAILED',
      `Failed to atomically write "${targetPath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
}

function isNonEmptySafeString(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0') && value.trim().length > 0;
}

function validateToolFailureSummary(raw: unknown, context: string): SecretaryToolFailureSummary {
  if (!isPlainObject(raw)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid toolFailure entry in ${context}.`);
  }
  if (!isNonEmptySafeString(raw.toolName) || !isNonEmptySafeString(raw.stage)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid toolFailure fields in ${context}.`);
  }
  if (raw.reasonCode !== undefined && !isNonEmptySafeString(raw.reasonCode)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid toolFailure reasonCode in ${context}.`);
  }
  return {
    toolName: raw.toolName,
    stage: raw.stage,
    ...(raw.reasonCode !== undefined ? { reasonCode: raw.reasonCode } : {}),
  };
}

function validateRequirementRevision(
  raw: unknown,
  sessionId: string,
  index: number
): PersistedRequirementRevision {
  const ctx = `worker "${sessionId}" requirementHistory[${index}]`;
  if (!isPlainObject(raw)) {
    throw new SecretaryError('STORE_CORRUPT', `Corrupt ${ctx}.`);
  }
  if (
    typeof raw.requirementVersion !== 'number' ||
    !Number.isSafeInteger(raw.requirementVersion) ||
    raw.requirementVersion < 1 ||
    typeof raw.mode !== 'string' ||
    !VALID_REVISION_MODES.has(raw.mode as SecretaryRequirementRevisionMode) ||
    !isNonEmptySafeString(raw.changeSummary) ||
    !isNonEmptySafeString(raw.effectiveRequirement) ||
    typeof raw.sourceUserRequest !== 'string' ||
    raw.sourceUserRequest.includes('\0') ||
    !isNonEmptySafeString(raw.recordedAt)
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Malformed fields in ${ctx}.`);
  }
  if (raw.sourceDeliveryId !== undefined && !isNonEmptySafeString(raw.sourceDeliveryId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid sourceDeliveryId in ${ctx}.`);
  }
  return {
    requirementVersion: raw.requirementVersion,
    mode: raw.mode as SecretaryRequirementRevisionMode,
    changeSummary: raw.changeSummary,
    effectiveRequirement: raw.effectiveRequirement,
    sourceUserRequest: raw.sourceUserRequest,
    ...(raw.sourceDeliveryId !== undefined ? { sourceDeliveryId: raw.sourceDeliveryId } : {}),
    recordedAt: raw.recordedAt,
  };
}

function validateStageRecord(
  raw: unknown,
  sessionId: string,
  index: number
): PersistedWorkerStageRecord {
  const ctx = `worker "${sessionId}" stage[${index}]`;
  if (!isPlainObject(raw)) {
    throw new SecretaryError('STORE_CORRUPT', `Corrupt ${ctx}.`);
  }
  if (
    typeof raw.stageVersion !== 'number' ||
    !Number.isSafeInteger(raw.stageVersion) ||
    raw.stageVersion < 1 ||
    !isNonEmptySafeString(raw.deliveryId) ||
    typeof raw.originalUserRequest !== 'string' ||
    raw.originalUserRequest.includes('\0') ||
    !isNonEmptySafeString(raw.taskBrief) ||
    !isNonEmptySafeString(raw.acceptedAt) ||
    typeof raw.settlement !== 'string' ||
    !VALID_SETTLEMENTS.has(raw.settlement as SecretaryStageSettlementStatus) ||
    !Array.isArray(raw.assistantEntryIds) ||
    !Array.isArray(raw.toolFailures)
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Malformed required fields in ${ctx}.`);
  }

  for (const id of raw.assistantEntryIds) {
    if (!isNonEmptySafeString(id)) {
      throw new SecretaryError('STORE_CORRUPT', `Invalid assistantEntryIds entry in ${ctx}.`);
    }
  }
  const toolFailures = raw.toolFailures.map((item) => validateToolFailureSummary(item, ctx));

  if (raw.executionId !== undefined && !isNonEmptySafeString(raw.executionId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid executionId in ${ctx}.`);
  }
  if (raw.originExecutionId !== undefined && !isNonEmptySafeString(raw.originExecutionId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid originExecutionId in ${ctx}.`);
  }
  if (raw.latestDeliveryId !== undefined && !isNonEmptySafeString(raw.latestDeliveryId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid latestDeliveryId in ${ctx}.`);
  }
  if (raw.runId !== undefined && !isNonEmptySafeString(raw.runId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid runId in ${ctx}.`);
  }
  if (raw.resultId !== undefined && !isNonEmptySafeString(raw.resultId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid resultId in ${ctx}.`);
  }
  if (raw.goalId !== undefined && !isNonEmptySafeString(raw.goalId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid goalId in ${ctx}.`);
  }
  if (
    raw.requirementVersion !== undefined &&
    (typeof raw.requirementVersion !== 'number' ||
      !Number.isSafeInteger(raw.requirementVersion) ||
      raw.requirementVersion < 1)
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid requirementVersion in ${ctx}.`);
  }
  if (
    raw.stageKind !== undefined &&
    (typeof raw.stageKind !== 'string' ||
      !VALID_STAGE_KINDS.has(raw.stageKind as SecretaryStageKind))
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid stageKind in ${ctx}.`);
  }
  if (
    raw.continuesStageVersion !== undefined &&
    (typeof raw.continuesStageVersion !== 'number' ||
      !Number.isSafeInteger(raw.continuesStageVersion) ||
      raw.continuesStageVersion < 1)
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid continuesStageVersion in ${ctx}.`);
  }

  return {
    stageVersion: raw.stageVersion,
    ...(raw.requirementVersion !== undefined ? { requirementVersion: raw.requirementVersion } : {}),
    ...(raw.stageKind !== undefined ? { stageKind: raw.stageKind as SecretaryStageKind } : {}),
    ...(raw.continuesStageVersion !== undefined
      ? { continuesStageVersion: raw.continuesStageVersion }
      : {}),
    deliveryId: raw.deliveryId,
    ...(raw.latestDeliveryId !== undefined ? { latestDeliveryId: raw.latestDeliveryId } : {}),
    ...(raw.originExecutionId !== undefined ? { originExecutionId: raw.originExecutionId } : {}),
    ...(raw.executionId !== undefined ? { executionId: raw.executionId } : {}),
    ...(raw.runId !== undefined ? { runId: raw.runId } : {}),
    originalUserRequest: raw.originalUserRequest,
    taskBrief: raw.taskBrief,
    acceptedAt: raw.acceptedAt,
    settlement: raw.settlement as SecretaryStageSettlementStatus,
    ...(typeof raw.executed === 'boolean' ? { executed: raw.executed } : {}),
    ...(typeof raw.outcome === 'string'
      ? { outcome: raw.outcome as Exclude<PersistedWorkerStageRecord['outcome'], undefined> }
      : {}),
    ...(typeof raw.stopReason === 'string' ? { stopReason: raw.stopReason } : {}),
    ...(typeof raw.errorCode === 'string' ? { errorCode: raw.errorCode } : {}),
    ...(typeof raw.reasonCode === 'string' ? { reasonCode: raw.reasonCode } : {}),
    assistantEntryIds: [...(raw.assistantEntryIds as string[])],
    ...(typeof raw.entryAssociation === 'string'
      ? {
          entryAssociation: raw.entryAssociation as Exclude<
            PersistedWorkerStageRecord['entryAssociation'],
            undefined
          >,
        }
      : {}),
    ...(raw.resultId !== undefined ? { resultId: raw.resultId } : {}),
    ...(raw.goalId !== undefined ? { goalId: raw.goalId } : {}),
    ...(typeof raw.goalRevision === 'number' ? { goalRevision: raw.goalRevision } : {}),
    ...(typeof raw.goalSettlementStatus === 'string'
      ? {
          goalSettlementStatus: raw.goalSettlementStatus as Exclude<
            PersistedWorkerStageRecord['goalSettlementStatus'],
            undefined
          >,
        }
      : {}),
    ...(typeof raw.goalSettlementReason === 'string'
      ? {
          goalSettlementReason: raw.goalSettlementReason as Exclude<
            PersistedWorkerStageRecord['goalSettlementReason'],
            undefined
          >,
        }
      : {}),
    ...(typeof raw.externalWaitRequested === 'boolean'
      ? { externalWaitRequested: raw.externalWaitRequested }
      : {}),
    toolFailures,
    ...(typeof raw.settledAt === 'string' ? { settledAt: raw.settledAt } : {}),
  };
}

function validateWorkerRecord(
  sessionIdKey: string,
  raw: unknown,
  secretarySessionId: string
): PersistedManagedWorkerRecord {
  if (!isPlainObject(raw)) {
    throw new SecretaryError('STORE_CORRUPT', `Corrupt worker record "${sessionIdKey}".`);
  }
  const sessionId = validateSafeId('sessionId', raw.sessionId);
  if (sessionId !== sessionIdKey) {
    throw new SecretaryError(
      'STORE_CORRUPT',
      `Worker record key "${sessionIdKey}" mismatches sessionId "${sessionId}".`
    );
  }
  if (sessionId === secretarySessionId) {
    throw new SecretaryError(
      'STORE_CORRUPT',
      `Main secretarySessionId "${secretarySessionId}" cannot be persisted as a worker.`
    );
  }
  if (
    typeof raw.assignmentSeq !== 'number' ||
    !Number.isSafeInteger(raw.assignmentSeq) ||
    raw.assignmentSeq < 1 ||
    !isNonEmptySafeString(raw.title) ||
    !isNonEmptySafeString(raw.capabilityProfileRef) ||
    (raw.goalMode !== 'none' && raw.goalMode !== 'goal') ||
    !isNonEmptySafeString(raw.createdAt) ||
    !isNonEmptySafeString(raw.updatedAt) ||
    typeof raw.currentStageVersion !== 'number' ||
    !Number.isSafeInteger(raw.currentStageVersion) ||
    raw.currentStageVersion < 0 ||
    !Array.isArray(raw.stages)
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Malformed worker record "${sessionIdKey}".`);
  }
  const capabilityProfileRef = validateSafeId('capabilityProfileRef', raw.capabilityProfileRef);
  if (raw.goalId !== undefined && !isNonEmptySafeString(raw.goalId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid goalId on worker "${sessionIdKey}".`);
  }
  if (
    raw.lifecycleStatus !== undefined &&
    (typeof raw.lifecycleStatus !== 'string' ||
      !VALID_LIFECYCLE_STATUSES.has(raw.lifecycleStatus as SecretaryWorkLifecycleStatus))
  ) {
    throw new SecretaryError(
      'STORE_CORRUPT',
      `Invalid lifecycleStatus on worker "${sessionIdKey}".`
    );
  }
  if (raw.pausedAt !== undefined && !isNonEmptySafeString(raw.pausedAt)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid pausedAt on worker "${sessionIdKey}".`);
  }
  if (
    raw.pauseReason !== undefined &&
    (typeof raw.pauseReason !== 'string' || raw.pauseReason.includes('\0'))
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid pauseReason on worker "${sessionIdKey}".`);
  }
  if (raw.cancelledAt !== undefined && !isNonEmptySafeString(raw.cancelledAt)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid cancelledAt on worker "${sessionIdKey}".`);
  }
  if (
    raw.cancelReason !== undefined &&
    (typeof raw.cancelReason !== 'string' || raw.cancelReason.includes('\0'))
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid cancelReason on worker "${sessionIdKey}".`);
  }
  if (
    raw.requirementVersion !== undefined &&
    (typeof raw.requirementVersion !== 'number' ||
      !Number.isSafeInteger(raw.requirementVersion) ||
      raw.requirementVersion < 0)
  ) {
    throw new SecretaryError(
      'STORE_CORRUPT',
      `Invalid requirementVersion on worker "${sessionIdKey}".`
    );
  }
  if (
    raw.originalRequirement !== undefined &&
    (typeof raw.originalRequirement !== 'string' || raw.originalRequirement.includes('\0'))
  ) {
    throw new SecretaryError(
      'STORE_CORRUPT',
      `Invalid originalRequirement on worker "${sessionIdKey}".`
    );
  }
  if (
    raw.originalUserRequest !== undefined &&
    (typeof raw.originalUserRequest !== 'string' || raw.originalUserRequest.includes('\0'))
  ) {
    throw new SecretaryError(
      'STORE_CORRUPT',
      `Invalid originalUserRequest on worker "${sessionIdKey}".`
    );
  }
  if (
    raw.effectiveRequirement !== undefined &&
    (typeof raw.effectiveRequirement !== 'string' || raw.effectiveRequirement.includes('\0'))
  ) {
    throw new SecretaryError(
      'STORE_CORRUPT',
      `Invalid effectiveRequirement on worker "${sessionIdKey}".`
    );
  }
  if (raw.deferredExecution !== undefined && typeof raw.deferredExecution !== 'boolean') {
    throw new SecretaryError(
      'STORE_CORRUPT',
      `Invalid deferredExecution on worker "${sessionIdKey}".`
    );
  }
  if (
    raw.pendingAnswerInstruction !== undefined &&
    (typeof raw.pendingAnswerInstruction !== 'string' ||
      raw.pendingAnswerInstruction.includes('\0'))
  ) {
    throw new SecretaryError(
      'STORE_CORRUPT',
      `Invalid pendingAnswerInstruction on worker "${sessionIdKey}".`
    );
  }
  let requirementHistory: PersistedRequirementRevision[] | undefined;
  if (raw.requirementHistory !== undefined) {
    if (!Array.isArray(raw.requirementHistory)) {
      throw new SecretaryError(
        'STORE_CORRUPT',
        `Invalid requirementHistory on worker "${sessionIdKey}".`
      );
    }
    requirementHistory = raw.requirementHistory.map((item, idx) =>
      validateRequirementRevision(item, sessionId, idx)
    );
  }

  const stages = raw.stages.map((item, idx) => validateStageRecord(item, sessionId, idx));
  if (raw.currentStageVersion > 0) {
    const hasCurrent = stages.some((stage) => stage.stageVersion === raw.currentStageVersion);
    if (!hasCurrent) {
      throw new SecretaryError(
        'STORE_CORRUPT',
        `Worker "${sessionId}" currentStageVersion ${raw.currentStageVersion} missing from stages.`
      );
    }
  }

  return {
    sessionId,
    assignmentSeq: raw.assignmentSeq,
    title: raw.title,
    capabilityProfileRef,
    goalMode: raw.goalMode,
    ...(raw.goalId !== undefined ? { goalId: raw.goalId } : {}),
    ...(raw.lifecycleStatus !== undefined
      ? { lifecycleStatus: raw.lifecycleStatus as SecretaryWorkLifecycleStatus }
      : {}),
    ...(raw.pausedAt !== undefined ? { pausedAt: raw.pausedAt } : {}),
    ...(raw.pauseReason !== undefined ? { pauseReason: raw.pauseReason } : {}),
    ...(raw.cancelledAt !== undefined ? { cancelledAt: raw.cancelledAt } : {}),
    ...(raw.cancelReason !== undefined ? { cancelReason: raw.cancelReason } : {}),
    ...(raw.requirementVersion !== undefined ? { requirementVersion: raw.requirementVersion } : {}),
    ...(raw.originalRequirement !== undefined
      ? { originalRequirement: raw.originalRequirement }
      : {}),
    ...(raw.originalUserRequest !== undefined
      ? { originalUserRequest: raw.originalUserRequest }
      : {}),
    ...(raw.effectiveRequirement !== undefined
      ? { effectiveRequirement: raw.effectiveRequirement }
      : {}),
    ...(raw.deferredExecution !== undefined ? { deferredExecution: raw.deferredExecution } : {}),
    ...(raw.pendingAnswerInstruction !== undefined
      ? { pendingAnswerInstruction: raw.pendingAnswerInstruction }
      : {}),
    ...(requirementHistory !== undefined ? { requirementHistory } : {}),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    currentStageVersion: raw.currentStageVersion,
    stages,
  };
}

export function validateSecretaryStoreFile(raw: unknown): SecretaryStoreFile {
  if (!isPlainObject(raw) || raw.schemaVersion !== 1 || !isPlainObject(raw.workers)) {
    throw new SecretaryError('STORE_CORRUPT', 'Invalid secretary.json schema or structure.');
  }
  const secretarySessionId = validateSafeId('secretarySessionId', raw.secretarySessionId);
  const projectId = validateSafeId('projectId', raw.projectId);
  const workspace = validateWorkspacePath(raw.workspace);
  if (
    typeof raw.nextAssignmentSeq !== 'number' ||
    !Number.isSafeInteger(raw.nextAssignmentSeq) ||
    raw.nextAssignmentSeq < 1 ||
    !isNonEmptySafeString(raw.createdAt) ||
    !isNonEmptySafeString(raw.updatedAt)
  ) {
    throw new SecretaryError('STORE_CORRUPT', 'Malformed secretary.json header fields.');
  }

  const workers: Record<string, PersistedManagedWorkerRecord> = {};
  let maxSeq = 0;
  for (const [key, value] of Object.entries(raw.workers)) {
    const validated = validateWorkerRecord(key, value, secretarySessionId);
    if (validated.assignmentSeq > maxSeq) {
      maxSeq = validated.assignmentSeq;
    }
    workers[key] = validated;
  }
  if (raw.nextAssignmentSeq <= maxSeq) {
    throw new SecretaryError(
      'STORE_CORRUPT',
      `secretary.json nextAssignmentSeq (${raw.nextAssignmentSeq}) must exceed max worker assignmentSeq (${maxSeq}).`
    );
  }

  let focusedSessionId: string | undefined;
  if (raw.focusedSessionId !== undefined) {
    focusedSessionId = validateSafeId('sessionId', raw.focusedSessionId);
    const focusedWorker = workers[focusedSessionId];
    if (!focusedWorker) {
      throw new SecretaryError(
        'STORE_CORRUPT',
        `secretary.json focusedSessionId "${focusedSessionId}" does not match any worker.`
      );
    }
    if (focusedWorker.lifecycleStatus === 'cancelled') {
      throw new SecretaryError(
        'STORE_CORRUPT',
        `secretary.json focusedSessionId "${focusedSessionId}" points to a cancelled worker.`
      );
    }
  }

  let lastCompletedSessionId: string | undefined;
  if (raw.lastCompletedSessionId !== undefined) {
    lastCompletedSessionId = validateSafeId('sessionId', raw.lastCompletedSessionId);
    if (!workers[lastCompletedSessionId]) {
      throw new SecretaryError(
        'STORE_CORRUPT',
        `secretary.json lastCompletedSessionId "${lastCompletedSessionId}" does not match any worker.`
      );
    }
  }

  if (raw.lastCompletedAt !== undefined && !isNonEmptySafeString(raw.lastCompletedAt)) {
    throw new SecretaryError('STORE_CORRUPT', 'Malformed secretary.json lastCompletedAt field.');
  }

  let pendingFeedbacks: PersistedFeedbackItem[] | undefined;
  if (raw.pendingFeedbacks !== undefined) {
    if (!Array.isArray(raw.pendingFeedbacks)) {
      throw new SecretaryError('STORE_CORRUPT', 'Malformed secretary.json pendingFeedbacks array.');
    }
    pendingFeedbacks = raw.pendingFeedbacks.map((item, idx) => validateFeedbackItem(item, idx));
  }

  let questions: PersistedQuestionRecord[] | undefined;
  if (raw.questions !== undefined) {
    if (!Array.isArray(raw.questions)) {
      throw new SecretaryError('STORE_CORRUPT', 'Malformed secretary.json questions array.');
    }
    questions = raw.questions.map((item, idx) => validateQuestionRecord(item, idx));
  }

  let userDeliveries: PersistedUserDeliveryRecord[] | undefined;
  if (raw.userDeliveries !== undefined) {
    if (!Array.isArray(raw.userDeliveries)) {
      throw new SecretaryError('STORE_CORRUPT', 'Malformed secretary.json userDeliveries array.');
    }
    userDeliveries = raw.userDeliveries.map((item, idx) => validateUserDeliveryRecord(item, idx));
  }

  return {
    schemaVersion: 1,
    secretarySessionId,
    projectId,
    workspace,
    nextAssignmentSeq: raw.nextAssignmentSeq,
    ...(focusedSessionId !== undefined ? { focusedSessionId } : {}),
    ...(lastCompletedSessionId !== undefined ? { lastCompletedSessionId } : {}),
    ...(typeof raw.lastCompletedAt === 'string' ? { lastCompletedAt: raw.lastCompletedAt } : {}),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    workers,
    ...(pendingFeedbacks !== undefined ? { pendingFeedbacks } : {}),
    ...(questions !== undefined ? { questions } : {}),
    ...(userDeliveries !== undefined ? { userDeliveries } : {}),
  };
}

function validateFeedbackItem(raw: unknown, index: number): PersistedFeedbackItem {
  const ctx = `pendingFeedbacks[${index}]`;
  if (!isPlainObject(raw)) {
    throw new SecretaryError('STORE_CORRUPT', `Corrupt ${ctx}.`);
  }
  if (
    !isNonEmptySafeString(raw.feedbackId) ||
    !isNonEmptySafeString(raw.dedupeKey) ||
    typeof raw.kind !== 'string' ||
    !VALID_FEEDBACK_KINDS.has(raw.kind as SecretaryFeedbackKind) ||
    !isNonEmptySafeString(raw.sourceSessionId) ||
    typeof raw.assignmentSeq !== 'number' ||
    !Number.isSafeInteger(raw.assignmentSeq) ||
    raw.assignmentSeq < 1 ||
    !isNonEmptySafeString(raw.title) ||
    typeof raw.requirementVersion !== 'number' ||
    !Number.isSafeInteger(raw.requirementVersion) ||
    raw.requirementVersion < 0 ||
    typeof raw.stageVersion !== 'number' ||
    !Number.isSafeInteger(raw.stageVersion) ||
    raw.stageVersion < 0 ||
    !isNonEmptySafeString(raw.deliveryId) ||
    typeof raw.triggerOutcome !== 'string' ||
    !VALID_FEEDBACK_OUTCOMES.has(raw.triggerOutcome as SecretaryFeedbackTriggerOutcome) ||
    !isNonEmptySafeString(raw.verificationStatus) ||
    typeof raw.summaryPreview !== 'string' ||
    raw.summaryPreview.includes('\0') ||
    !Array.isArray(raw.toolFailures) ||
    typeof raw.status !== 'string' ||
    !VALID_FEEDBACK_STATUSES.has(raw.status as SecretaryFeedbackStatus) ||
    typeof raw.attempts !== 'number' ||
    !Number.isSafeInteger(raw.attempts) ||
    raw.attempts < 0 ||
    !isNonEmptySafeString(raw.createdAt) ||
    !isNonEmptySafeString(raw.updatedAt)
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Malformed fields in ${ctx}.`);
  }
  if (raw.executionId !== undefined && !isNonEmptySafeString(raw.executionId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid executionId in ${ctx}.`);
  }
  if (raw.questionId !== undefined && !isNonEmptySafeString(raw.questionId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid questionId in ${ctx}.`);
  }
  if (raw.processingExecutionId !== undefined && !isNonEmptySafeString(raw.processingExecutionId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid processingExecutionId in ${ctx}.`);
  }
  if (raw.userDeliveryId !== undefined && !isNonEmptySafeString(raw.userDeliveryId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid userDeliveryId in ${ctx}.`);
  }
  if (raw.invalidationReason !== undefined && !isNonEmptySafeString(raw.invalidationReason)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid invalidationReason in ${ctx}.`);
  }
  if (raw.resolvedAt !== undefined && !isNonEmptySafeString(raw.resolvedAt)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid resolvedAt in ${ctx}.`);
  }
  const toolFailures = raw.toolFailures.map((item) => validateToolFailureSummary(item, ctx));
  return {
    feedbackId: raw.feedbackId,
    dedupeKey: raw.dedupeKey,
    kind: raw.kind as SecretaryFeedbackKind,
    sourceSessionId: raw.sourceSessionId,
    assignmentSeq: raw.assignmentSeq,
    title: raw.title,
    requirementVersion: raw.requirementVersion,
    stageVersion: raw.stageVersion,
    deliveryId: raw.deliveryId,
    ...(raw.executionId !== undefined ? { executionId: raw.executionId } : {}),
    ...(raw.questionId !== undefined ? { questionId: raw.questionId } : {}),
    triggerOutcome: raw.triggerOutcome as SecretaryFeedbackTriggerOutcome,
    verificationStatus: raw.verificationStatus as SecretaryVerificationStatus | 'question_pending',
    summaryPreview: raw.summaryPreview,
    toolFailures,
    status: raw.status as SecretaryFeedbackStatus,
    attempts: raw.attempts,
    ...(raw.processingExecutionId !== undefined
      ? { processingExecutionId: raw.processingExecutionId }
      : {}),
    ...(raw.userDeliveryId !== undefined ? { userDeliveryId: raw.userDeliveryId } : {}),
    ...(raw.invalidationReason !== undefined ? { invalidationReason: raw.invalidationReason } : {}),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    ...(raw.resolvedAt !== undefined ? { resolvedAt: raw.resolvedAt } : {}),
  };
}

function validateQuestionRecord(raw: unknown, index: number): PersistedQuestionRecord {
  const ctx = `questions[${index}]`;
  if (!isPlainObject(raw)) {
    throw new SecretaryError('STORE_CORRUPT', `Corrupt ${ctx}.`);
  }
  if (
    !isNonEmptySafeString(raw.questionId) ||
    typeof raw.askerRole !== 'string' ||
    !VALID_QUESTION_ROLES.has(raw.askerRole as SecretaryQuestionAskerRole) ||
    !isNonEmptySafeString(raw.sourceSessionId) ||
    !isNonEmptySafeString(raw.toolCallId) ||
    !isNonEmptySafeString(raw.question) ||
    typeof raw.status !== 'string' ||
    !VALID_QUESTION_STATUSES.has(raw.status as SecretaryQuestionStatus) ||
    typeof raw.stageSettled !== 'boolean' ||
    !isNonEmptySafeString(raw.createdAt) ||
    !isNonEmptySafeString(raw.updatedAt)
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Malformed fields in ${ctx}.`);
  }
  let options: readonly string[] | undefined;
  if (raw.options !== undefined) {
    if (!Array.isArray(raw.options)) {
      throw new SecretaryError('STORE_CORRUPT', `Invalid options in ${ctx}.`);
    }
    for (const opt of raw.options) {
      if (!isNonEmptySafeString(opt)) {
        throw new SecretaryError('STORE_CORRUPT', `Invalid option item in ${ctx}.`);
      }
    }
    options = [...(raw.options as string[])];
  }
  return {
    questionId: raw.questionId,
    askerRole: raw.askerRole as SecretaryQuestionAskerRole,
    sourceSessionId: raw.sourceSessionId,
    ...(isNonEmptySafeString(raw.targetSessionId) ? { targetSessionId: raw.targetSessionId } : {}),
    ...(isNonEmptySafeString(raw.linkedWorkerQuestionId)
      ? { linkedWorkerQuestionId: raw.linkedWorkerQuestionId }
      : {}),
    ...(isNonEmptySafeString(raw.escalatedToQuestionId)
      ? { escalatedToQuestionId: raw.escalatedToQuestionId }
      : {}),
    ...(typeof raw.assignmentSeq === 'number' && Number.isSafeInteger(raw.assignmentSeq)
      ? { assignmentSeq: raw.assignmentSeq }
      : {}),
    ...(isNonEmptySafeString(raw.workTitle) ? { workTitle: raw.workTitle } : {}),
    ...(typeof raw.requirementVersion === 'number' && Number.isSafeInteger(raw.requirementVersion)
      ? { requirementVersion: raw.requirementVersion }
      : {}),
    ...(typeof raw.stageVersion === 'number' && Number.isSafeInteger(raw.stageVersion)
      ? { stageVersion: raw.stageVersion }
      : {}),
    ...(isNonEmptySafeString(raw.executionId) ? { executionId: raw.executionId } : {}),
    ...(isNonEmptySafeString(raw.deliveryId) ? { deliveryId: raw.deliveryId } : {}),
    toolCallId: raw.toolCallId,
    ...(isNonEmptySafeString(raw.goalId) ? { goalId: raw.goalId } : {}),
    ...(typeof raw.goalRevision === 'number' && Number.isSafeInteger(raw.goalRevision)
      ? { goalRevision: raw.goalRevision }
      : {}),
    question: raw.question,
    ...(isNonEmptySafeString(raw.context) ? { context: raw.context } : {}),
    ...(options !== undefined ? { options } : {}),
    status: raw.status as SecretaryQuestionStatus,
    stageSettled: raw.stageSettled,
    ...(typeof raw.answer === 'string' && !raw.answer.includes('\0') ? { answer: raw.answer } : {}),
    ...(raw.answeredBy === 'secretary' || raw.answeredBy === 'user' || raw.answeredBy === 'host'
      ? { answeredBy: raw.answeredBy }
      : {}),
    ...(isNonEmptySafeString(raw.answeredAt) ? { answeredAt: raw.answeredAt } : {}),
    ...(isNonEmptySafeString(raw.answerSourceExecutionId)
      ? { answerSourceExecutionId: raw.answerSourceExecutionId }
      : {}),
    ...(isNonEmptySafeString(raw.resumedDeliveryId)
      ? { resumedDeliveryId: raw.resumedDeliveryId }
      : {}),
    ...(isNonEmptySafeString(raw.resumedExecutionId)
      ? { resumedExecutionId: raw.resumedExecutionId }
      : {}),
    ...(typeof raw.resumedStageVersion === 'number' && Number.isSafeInteger(raw.resumedStageVersion)
      ? { resumedStageVersion: raw.resumedStageVersion }
      : {}),
    ...(typeof raw.deferredWhilePaused === 'boolean'
      ? { deferredWhilePaused: raw.deferredWhilePaused }
      : {}),
    ...(isNonEmptySafeString(raw.invalidationReason)
      ? { invalidationReason: raw.invalidationReason }
      : {}),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

function validateUserDeliveryRecord(raw: unknown, index: number): PersistedUserDeliveryRecord {
  const ctx = `userDeliveries[${index}]`;
  if (!isPlainObject(raw)) {
    throw new SecretaryError('STORE_CORRUPT', `Corrupt ${ctx}.`);
  }
  if (
    !isNonEmptySafeString(raw.userDeliveryId) ||
    !isNonEmptySafeString(raw.executionId) ||
    raw.origin !== 'host_background' ||
    typeof raw.kind !== 'string' ||
    !VALID_USER_DELIVERY_KINDS.has(raw.kind as SecretaryUserDeliveryKind) ||
    typeof raw.text !== 'string' ||
    raw.text.includes('\0') ||
    !Array.isArray(raw.sourceRefs) ||
    !Array.isArray(raw.questionIds) ||
    typeof raw.deliveryState !== 'string' ||
    !VALID_USER_DELIVERY_STATES.has(raw.deliveryState as SecretaryUserDeliveryState) ||
    !isNonEmptySafeString(raw.createdAt)
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Malformed fields in ${ctx}.`);
  }
  const sourceRefs: SecretaryUserDeliverySourceRef[] = raw.sourceRefs.map((ref, refIdx) => {
    if (!isPlainObject(ref)) {
      throw new SecretaryError('STORE_CORRUPT', `Malformed sourceRefs[${refIdx}] in ${ctx}.`);
    }
    return {
      ...(isNonEmptySafeString(ref.feedbackId) ? { feedbackId: ref.feedbackId } : {}),
      ...(isNonEmptySafeString(ref.questionId) ? { questionId: ref.questionId } : {}),
      ...(isNonEmptySafeString(ref.sessionId) ? { sessionId: ref.sessionId } : {}),
      ...(typeof ref.assignmentSeq === 'number' && Number.isSafeInteger(ref.assignmentSeq)
        ? { assignmentSeq: ref.assignmentSeq }
        : {}),
      ...(typeof ref.requirementVersion === 'number' && Number.isSafeInteger(ref.requirementVersion)
        ? { requirementVersion: ref.requirementVersion }
        : {}),
      ...(typeof ref.stageVersion === 'number' && Number.isSafeInteger(ref.stageVersion)
        ? { stageVersion: ref.stageVersion }
        : {}),
    };
  });
  for (const qid of raw.questionIds) {
    if (!isNonEmptySafeString(qid)) {
      throw new SecretaryError('STORE_CORRUPT', `Invalid questionId in ${ctx}.`);
    }
  }
  let supersededSourceSessionIds: string[] | undefined;
  if (raw.supersededSourceSessionIds !== undefined) {
    if (
      !Array.isArray(raw.supersededSourceSessionIds) ||
      !raw.supersededSourceSessionIds.every((id) => isNonEmptySafeString(id))
    ) {
      throw new SecretaryError('STORE_CORRUPT', `Invalid supersededSourceSessionIds in ${ctx}.`);
    }
    supersededSourceSessionIds = [...new Set(raw.supersededSourceSessionIds)];
  }
  return {
    userDeliveryId: raw.userDeliveryId,
    executionId: raw.executionId,
    origin: 'host_background',
    kind: raw.kind as SecretaryUserDeliveryKind,
    text: raw.text,
    sourceRefs,
    questionIds: [...(raw.questionIds as string[])],
    deliveryState: raw.deliveryState as SecretaryUserDeliveryState,
    createdAt: raw.createdAt,
    ...(isNonEmptySafeString(raw.presentedAt) ? { presentedAt: raw.presentedAt } : {}),
    ...(isNonEmptySafeString(raw.acknowledgedAt) ? { acknowledgedAt: raw.acknowledgedAt } : {}),
    ...(isNonEmptySafeString(raw.supersededNotice)
      ? { supersededNotice: raw.supersededNotice }
      : {}),
    ...(supersededSourceSessionIds !== undefined && supersededSourceSessionIds.length > 0
      ? { supersededSourceSessionIds }
      : {}),
  };
}

export function appendBoundedFeedback(
  existing: readonly PersistedFeedbackItem[] | undefined,
  nextItem: PersistedFeedbackItem
): PersistedFeedbackItem[] {
  const list = [...(existing ?? []).filter((f) => f.feedbackId !== nextItem.feedbackId), nextItem];
  if (list.length <= MAX_RETAINED_FEEDBACKS) {
    return list;
  }
  const active = list.filter((f) => f.status === 'pending' || f.status === 'processing');
  const terminal = list.filter((f) => f.status !== 'pending' && f.status !== 'processing');
  const keepTerminal = Math.max(0, MAX_RETAINED_FEEDBACKS - active.length);
  return [...terminal.slice(terminal.length - keepTerminal), ...active];
}

export function appendBoundedQuestion(
  existing: readonly PersistedQuestionRecord[] | undefined,
  nextItem: PersistedQuestionRecord
): PersistedQuestionRecord[] {
  const list = [...(existing ?? []).filter((q) => q.questionId !== nextItem.questionId), nextItem];
  if (list.length <= MAX_RETAINED_QUESTIONS) {
    return list;
  }
  const open = list.filter(
    (q) =>
      q.status === 'pending_secretary' ||
      q.status === 'escalated_to_user' ||
      q.status === 'pending_user'
  );
  const closed = list.filter(
    (q) =>
      q.status !== 'pending_secretary' &&
      q.status !== 'escalated_to_user' &&
      q.status !== 'pending_user'
  );
  const keepClosed = Math.max(0, MAX_RETAINED_QUESTIONS - open.length);
  return [...closed.slice(closed.length - keepClosed), ...open];
}

export function appendBoundedUserDelivery(
  existing: readonly PersistedUserDeliveryRecord[] | undefined,
  nextItem: PersistedUserDeliveryRecord
): PersistedUserDeliveryRecord[] {
  const list = [
    ...(existing ?? []).filter((d) => d.userDeliveryId !== nextItem.userDeliveryId),
    nextItem,
  ];
  if (list.length <= MAX_RETAINED_USER_DELIVERIES) {
    return list;
  }
  const unacked = list.filter((d) => d.deliveryState !== 'acknowledged');
  const acked = list.filter((d) => d.deliveryState === 'acknowledged');
  const keepAcked = Math.max(0, MAX_RETAINED_USER_DELIVERIES - unacked.length);
  return [...acked.slice(acked.length - keepAcked), ...unacked];
}

export function hasNonEmptyRuntimeDir(dataDir: string): boolean {
  const runtimeDir = join(dataDir, SECRETARY_RUNTIME_SUBDIR);
  if (!existsSync(runtimeDir)) {
    return false;
  }
  try {
    return readdirSync(runtimeDir).length > 0;
  } catch {
    return true;
  }
}

export function appendBoundedStage(
  existing: readonly PersistedWorkerStageRecord[],
  nextStage: PersistedWorkerStageRecord
): PersistedWorkerStageRecord[] {
  const filtered = existing.filter((s) => s.stageVersion !== nextStage.stageVersion);
  filtered.push(nextStage);
  filtered.sort((a, b) => a.stageVersion - b.stageVersion);
  if (filtered.length <= MAX_RETAINED_STAGES_PER_WORKER) {
    return filtered;
  }
  return filtered.slice(filtered.length - MAX_RETAINED_STAGES_PER_WORKER);
}

export class SerializedSecretaryStore {
  readonly #storePath: string;
  #snapshot: SecretaryStoreFile;
  #tail: Promise<void> = Promise.resolve();
  #closed = false;

  private constructor(storePath: string, initial: SecretaryStoreFile) {
    this.#storePath = storePath;
    this.#snapshot = initial;
  }

  static createNew(
    dataDir: string,
    params: {
      readonly secretarySessionId: string;
      readonly projectId: string;
      readonly workspace: string;
    }
  ): SerializedSecretaryStore {
    const storePath = join(dataDir, SECRETARY_STORE_FILENAME);
    if (existsSync(storePath) || hasNonEmptyRuntimeDir(dataDir)) {
      throw new SecretaryError(
        'STORE_ALREADY_EXISTS',
        `Secretary store already exists in "${dataDir}". Use openSecretaryApp() instead.`
      );
    }
    const now = new Date().toISOString();
    const initial: SecretaryStoreFile = {
      schemaVersion: 1,
      secretarySessionId: params.secretarySessionId,
      projectId: params.projectId,
      workspace: params.workspace,
      nextAssignmentSeq: 1,
      createdAt: now,
      updatedAt: now,
      workers: {},
    };
    writeJsonAtomically(storePath, initial);
    return new SerializedSecretaryStore(storePath, initial);
  }

  static openExisting(dataDir: string): SerializedSecretaryStore {
    const storePath = join(dataDir, SECRETARY_STORE_FILENAME);
    if (!existsSync(storePath)) {
      throw new SecretaryError(
        'STORE_MISSING',
        `Secretary store file "${storePath}" does not exist.`
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(storePath, 'utf8'));
    } catch (error) {
      throw new SecretaryError(
        'STORE_CORRUPT',
        `Failed to parse secretary.json at "${storePath}": ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
    const validated = validateSecretaryStoreFile(parsed);
    return new SerializedSecretaryStore(storePath, validated);
  }

  getSnapshot(): SecretaryStoreFile {
    return this.#snapshot;
  }

  async mutate<T>(
    mutator: (draft: {
      schemaVersion: 1;
      secretarySessionId: string;
      projectId: string;
      workspace: string;
      nextAssignmentSeq: number;
      focusedSessionId?: string;
      lastCompletedSessionId?: string;
      lastCompletedAt?: string;
      createdAt: string;
      updatedAt: string;
      workers: Record<string, PersistedManagedWorkerRecord>;
      pendingFeedbacks?: PersistedFeedbackItem[];
      questions?: PersistedQuestionRecord[];
      userDeliveries?: PersistedUserDeliveryRecord[];
    }) => T
  ): Promise<T> {
    if (this.#closed) {
      throw new SecretaryError('SECRETARY_CLOSED', 'Secretary store is closed.');
    }
    const run = this.#tail.then(() => {
      if (this.#closed) {
        throw new SecretaryError('SECRETARY_CLOSED', 'Secretary store is closed.');
      }
      const draft = structuredClone(this.#snapshot) as {
        schemaVersion: 1;
        secretarySessionId: string;
        projectId: string;
        workspace: string;
        nextAssignmentSeq: number;
        focusedSessionId?: string;
        lastCompletedSessionId?: string;
        lastCompletedAt?: string;
        createdAt: string;
        updatedAt: string;
        workers: Record<string, PersistedManagedWorkerRecord>;
        pendingFeedbacks?: PersistedFeedbackItem[];
        questions?: PersistedQuestionRecord[];
        userDeliveries?: PersistedUserDeliveryRecord[];
      };
      const result = mutator(draft);
      const next: SecretaryStoreFile = {
        ...draft,
        updatedAt: new Date().toISOString(),
      };
      const validated = validateSecretaryStoreFile(next);
      writeJsonAtomically(this.#storePath, validated);
      this.#snapshot = validated;
      return result;
    });
    this.#tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async flush(): Promise<void> {
    await this.#tail;
  }

  close(): void {
    this.#closed = true;
  }
}
