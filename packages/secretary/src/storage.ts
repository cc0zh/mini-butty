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
  PersistedManagedWorkerRecord,
  PersistedRequirementRevision,
  PersistedWorkerStageRecord,
  SecretaryRequirementRevisionMode,
  SecretaryStageKind,
  SecretaryStageSettlementStatus,
  SecretaryStoreFile,
  SecretaryToolFailureSummary,
  SecretaryWorkLifecycleStatus,
} from './types.js';

export const SECRETARY_STORE_FILENAME = 'secretary.json';
export const SECRETARY_LOCK_FILENAME = 'secretary.lock';
export const SECRETARY_RUNTIME_SUBDIR = 'runtime';
export const MAX_RETAINED_STAGES_PER_WORKER = 16;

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
  };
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
