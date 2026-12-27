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
  PersistedDeliveryBundle,
  PersistedManagedWorkerRecord,
  PersistedPendingDispatch,
  PersistedRequirementHistoryEntry,
  PersistedWorkerQuestion,
  PersistedWorkerStageRecord,
  SecretaryDeliveryKind,
  SecretaryDeliveryRecord,
  SecretaryDeliverySource,
  SecretaryDeliveryStatus,
  SecretarySendMode,
  SecretaryStageSettlementStatus,
  SecretaryStoreFile,
  SecretaryToolFailureSummary,
  SecretaryWorkStatus,
} from './types.js';

export const SECRETARY_STORE_FILENAME = 'secretary.json';
export const SECRETARY_LOCK_FILENAME = 'secretary.lock';
export const SECRETARY_RUNTIME_SUBDIR = 'runtime';
export const MAX_RETAINED_STAGES_PER_WORKER = 16;
export const MAX_RETAINED_DELIVERIES = 64;
export const MAX_RETAINED_DELIVERY_BUNDLES = 32;
export const MAX_RETAINED_REQUIREMENT_HISTORY = 12;

const SAFE_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/u;
const ACTIVE_SECRETARY_DIRS = new Set<string>();

const VALID_SETTLEMENTS = new Set<SecretaryStageSettlementStatus>([
  'pending',
  'settled',
  'cancelled_pre_exec',
  'interrupted',
  'unsettled_unknown',
  'stopped',
]);

const VALID_WORK_STATUSES = new Set<SecretaryWorkStatus>(['active', 'paused', 'stopped']);
const VALID_SEND_MODES = new Set<SecretarySendMode>(['followup', 'supplement', 'revise']);

const VALID_DELIVERY_KINDS = new Set<SecretaryDeliveryKind>([
  'completed',
  'partial',
  'failed',
  'blocked',
  'interrupted',
  'aborted',
]);

const VALID_DELIVERY_STATUSES = new Set<SecretaryDeliveryStatus>(['undelivered', 'delivered']);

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

function validateDeliverySource(raw: unknown, context: string): SecretaryDeliverySource {
  if (!isPlainObject(raw)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid delivery source in ${context}.`);
  }
  if (
    !isNonEmptySafeString(raw.sessionId) ||
    typeof raw.assignmentSeq !== 'number' ||
    !Number.isSafeInteger(raw.assignmentSeq) ||
    raw.assignmentSeq < 1 ||
    !isNonEmptySafeString(raw.title) ||
    typeof raw.stageVersion !== 'number' ||
    !Number.isSafeInteger(raw.stageVersion) ||
    raw.stageVersion < 1 ||
    typeof raw.requirementRevision !== 'number' ||
    !Number.isSafeInteger(raw.requirementRevision) ||
    raw.requirementRevision < 1 ||
    typeof raw.verificationStatus !== 'string'
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Malformed delivery source in ${context}.`);
  }
  if (raw.executionId !== undefined && !isNonEmptySafeString(raw.executionId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid source executionId in ${context}.`);
  }
  if (raw.resultId !== undefined && !isNonEmptySafeString(raw.resultId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid source resultId in ${context}.`);
  }
  return {
    sessionId: validateSafeId('sessionId', raw.sessionId),
    assignmentSeq: raw.assignmentSeq,
    title: raw.title,
    stageVersion: raw.stageVersion,
    requirementRevision: raw.requirementRevision,
    ...(raw.executionId !== undefined ? { executionId: raw.executionId } : {}),
    ...(raw.resultId !== undefined ? { resultId: raw.resultId } : {}),
    verificationStatus: raw.verificationStatus as SecretaryDeliverySource['verificationStatus'],
    inspected: raw.inspected === true,
  };
}

function validateDeliveryBundle(raw: unknown, context: string): PersistedDeliveryBundle {
  if (!isPlainObject(raw)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid delivery bundle in ${context}.`);
  }
  if (
    !isNonEmptySafeString(raw.bundleId) ||
    !Array.isArray(raw.sessionIds) ||
    raw.sessionIds.length < 1 ||
    typeof raw.originalUserRequest !== 'string' ||
    raw.originalUserRequest.includes('\0') ||
    (raw.status !== 'waiting' && raw.status !== 'delivered' && raw.status !== 'cancelled') ||
    !isNonEmptySafeString(raw.createdAt) ||
    !isNonEmptySafeString(raw.updatedAt)
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Malformed delivery bundle in ${context}.`);
  }
  const sessionIds = raw.sessionIds.map((id) => validateSafeId('sessionId', id));
  if (
    raw.deliveryNote !== undefined &&
    (typeof raw.deliveryNote !== 'string' || raw.deliveryNote.includes('\0'))
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid deliveryNote in ${context}.`);
  }
  if (raw.deliveryEventId !== undefined && !isNonEmptySafeString(raw.deliveryEventId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid deliveryEventId in ${context}.`);
  }
  return {
    bundleId: raw.bundleId,
    sessionIds,
    ...(raw.deliveryNote !== undefined ? { deliveryNote: raw.deliveryNote } : {}),
    originalUserRequest: raw.originalUserRequest,
    status: raw.status,
    ...(raw.deliveryEventId !== undefined ? { deliveryEventId: raw.deliveryEventId } : {}),
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

function validateDeliveryRecord(raw: unknown, context: string): SecretaryDeliveryRecord {
  if (!isPlainObject(raw)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid delivery record in ${context}.`);
  }
  if (
    !isNonEmptySafeString(raw.deliveryEventId) ||
    !isNonEmptySafeString(raw.sessionId) ||
    typeof raw.assignmentSeq !== 'number' ||
    !Number.isSafeInteger(raw.assignmentSeq) ||
    raw.assignmentSeq < 1 ||
    !isNonEmptySafeString(raw.title) ||
    typeof raw.stageVersion !== 'number' ||
    !Number.isSafeInteger(raw.stageVersion) ||
    raw.stageVersion < 1 ||
    typeof raw.requirementRevision !== 'number' ||
    !Number.isSafeInteger(raw.requirementRevision) ||
    raw.requirementRevision < 1 ||
    typeof raw.kind !== 'string' ||
    !VALID_DELIVERY_KINDS.has(raw.kind as SecretaryDeliveryKind) ||
    typeof raw.summary !== 'string' ||
    raw.summary.includes('\0') ||
    typeof raw.verificationStatus !== 'string' ||
    !isNonEmptySafeString(raw.deliveredAt)
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Malformed delivery record in ${context}.`);
  }
  if (raw.executionId !== undefined && !isNonEmptySafeString(raw.executionId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid delivery executionId in ${context}.`);
  }
  if (raw.resultId !== undefined && !isNonEmptySafeString(raw.resultId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid delivery resultId in ${context}.`);
  }
  if (raw.bundleId !== undefined && !isNonEmptySafeString(raw.bundleId)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid delivery bundleId in ${context}.`);
  }
  const sources =
    raw.sources !== undefined
      ? Array.isArray(raw.sources)
        ? raw.sources.map((s, idx) => validateDeliverySource(s, `${context}.sources[${idx}]`))
        : (() => {
            throw new SecretaryError('STORE_CORRUPT', `Invalid delivery sources in ${context}.`);
          })()
      : undefined;
  return {
    deliveryEventId: raw.deliveryEventId,
    sessionId: validateSafeId('sessionId', raw.sessionId),
    assignmentSeq: raw.assignmentSeq,
    title: raw.title,
    stageVersion: raw.stageVersion,
    requirementRevision: raw.requirementRevision,
    ...(raw.executionId !== undefined ? { executionId: raw.executionId } : {}),
    ...(raw.resultId !== undefined ? { resultId: raw.resultId } : {}),
    ...(raw.bundleId !== undefined ? { bundleId: raw.bundleId } : {}),
    ...(sources !== undefined ? { sources } : {}),
    kind: raw.kind as SecretaryDeliveryKind,
    summary: raw.summary,
    verificationStatus: raw.verificationStatus as SecretaryDeliveryRecord['verificationStatus'],
    inspected: raw.inspected === true,
    deliveredAt: raw.deliveredAt,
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

  return {
    stageVersion: raw.stageVersion,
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
    ...(typeof raw.requirementRevision === 'number' &&
    Number.isSafeInteger(raw.requirementRevision) &&
    raw.requirementRevision >= 1
      ? { requirementRevision: raw.requirementRevision }
      : {}),
    ...(typeof raw.effectiveRequirement === 'string' && !raw.effectiveRequirement.includes('\0')
      ? { effectiveRequirement: raw.effectiveRequirement }
      : {}),
    ...(raw.triggerSource === 'user' || raw.triggerSource === 'background_review'
      ? { triggerSource: raw.triggerSource }
      : {}),
    ...(typeof raw.sendMode === 'string' && VALID_SEND_MODES.has(raw.sendMode as SecretarySendMode)
      ? { sendMode: raw.sendMode as SecretarySendMode }
      : {}),
    ...(typeof raw.supersededByRevision === 'number' &&
    Number.isSafeInteger(raw.supersededByRevision) &&
    raw.supersededByRevision >= 1
      ? { supersededByRevision: raw.supersededByRevision }
      : {}),
    ...(typeof raw.pausedAt === 'string' ? { pausedAt: raw.pausedAt } : {}),
    ...(typeof raw.stoppedAt === 'string' ? { stoppedAt: raw.stoppedAt } : {}),
    ...(typeof raw.stoppedReason === 'string' ? { stoppedReason: raw.stoppedReason } : {}),
    ...(typeof raw.inspectedExecutionId === 'string' &&
    isNonEmptySafeString(raw.inspectedExecutionId)
      ? { inspectedExecutionId: raw.inspectedExecutionId }
      : {}),
    ...(typeof raw.inspectedAt === 'string' ? { inspectedAt: raw.inspectedAt } : {}),
    ...(raw.inspectedLevel === 'preview' || raw.inspectedLevel === 'full'
      ? { inspectedLevel: raw.inspectedLevel }
      : {}),
    ...(typeof raw.deliveryStatus === 'string' &&
    VALID_DELIVERY_STATUSES.has(raw.deliveryStatus as SecretaryDeliveryStatus)
      ? { deliveryStatus: raw.deliveryStatus as SecretaryDeliveryStatus }
      : {}),
    ...(typeof raw.deliveredAt === 'string' ? { deliveredAt: raw.deliveredAt } : {}),
    ...(typeof raw.deliveredKind === 'string' &&
    VALID_DELIVERY_KINDS.has(raw.deliveredKind as SecretaryDeliveryKind)
      ? { deliveredKind: raw.deliveredKind as SecretaryDeliveryKind }
      : {}),
    ...(typeof raw.deliveryEventId === 'string' && isNonEmptySafeString(raw.deliveryEventId)
      ? { deliveryEventId: raw.deliveryEventId }
      : {}),
  };
}

function validateRequirementHistoryEntry(
  raw: unknown,
  context: string
): PersistedRequirementHistoryEntry {
  if (!isPlainObject(raw)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid requirementHistory entry in ${context}.`);
  }
  if (
    typeof raw.revision !== 'number' ||
    !Number.isSafeInteger(raw.revision) ||
    raw.revision < 1 ||
    (raw.mode !== 'create' && raw.mode !== 'supplement' && raw.mode !== 'revise') ||
    typeof raw.requirement !== 'string' ||
    raw.requirement.includes('\0') ||
    typeof raw.originalUserRequest !== 'string' ||
    raw.originalUserRequest.includes('\0') ||
    !isNonEmptySafeString(raw.updatedAt)
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Malformed requirementHistory entry in ${context}.`);
  }
  return {
    revision: raw.revision,
    mode: raw.mode,
    requirement: raw.requirement,
    originalUserRequest: raw.originalUserRequest,
    updatedAt: raw.updatedAt,
  };
}

function validateWorkerQuestion(raw: unknown, context: string): PersistedWorkerQuestion {
  if (!isPlainObject(raw)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid question entry in ${context}.`);
  }
  if (
    !isNonEmptySafeString(raw.questionId) ||
    !isNonEmptySafeString(raw.sessionId) ||
    typeof raw.assignmentSeq !== 'number' ||
    !Number.isSafeInteger(raw.assignmentSeq) ||
    raw.assignmentSeq < 1 ||
    !isNonEmptySafeString(raw.title) ||
    typeof raw.stageVersion !== 'number' ||
    !Number.isSafeInteger(raw.stageVersion) ||
    raw.stageVersion < 1 ||
    typeof raw.requirementRevision !== 'number' ||
    !Number.isSafeInteger(raw.requirementRevision) ||
    raw.requirementRevision < 1 ||
    !isNonEmptySafeString(raw.question) ||
    (raw.status !== 'open' && raw.status !== 'answered' && raw.status !== 'expired') ||
    !isNonEmptySafeString(raw.askedAt)
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Malformed question entry in ${context}.`);
  }
  const options =
    raw.options !== undefined
      ? Array.isArray(raw.options) && raw.options.every((o) => isNonEmptySafeString(o))
        ? [...(raw.options as string[])]
        : (() => {
            throw new SecretaryError('STORE_CORRUPT', `Invalid question options in ${context}.`);
          })()
      : undefined;
  return {
    questionId: raw.questionId,
    sessionId: validateSafeId('sessionId', raw.sessionId),
    assignmentSeq: raw.assignmentSeq,
    title: raw.title,
    stageVersion: raw.stageVersion,
    requirementRevision: raw.requirementRevision,
    ...(isNonEmptySafeString(raw.executionId) ? { executionId: raw.executionId } : {}),
    question: raw.question,
    ...(options !== undefined ? { options } : {}),
    ...(isNonEmptySafeString(raw.reason) ? { reason: raw.reason } : {}),
    status: raw.status,
    ...(typeof raw.answerText === 'string' && !raw.answerText.includes('\0')
      ? { answerText: raw.answerText }
      : {}),
    ...(raw.answerSource === 'secretary' || raw.answerSource === 'user_relayed'
      ? { answerSource: raw.answerSource }
      : {}),
    ...(isNonEmptySafeString(raw.answeredAt) ? { answeredAt: raw.answeredAt } : {}),
    ...(isNonEmptySafeString(raw.expiredReason) ? { expiredReason: raw.expiredReason } : {}),
    askedAt: raw.askedAt,
  };
}

function validatePendingDispatch(raw: unknown, context: string): PersistedPendingDispatch {
  if (!isPlainObject(raw)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid pendingDispatch in ${context}.`);
  }
  if (
    typeof raw.mode !== 'string' ||
    !VALID_SEND_MODES.has(raw.mode as SecretarySendMode) ||
    !isNonEmptySafeString(raw.instruction) ||
    typeof raw.requirementRevision !== 'number' ||
    !Number.isSafeInteger(raw.requirementRevision) ||
    raw.requirementRevision < 1 ||
    typeof raw.effectiveRequirement !== 'string' ||
    raw.effectiveRequirement.includes('\0') ||
    typeof raw.originalUserRequest !== 'string' ||
    raw.originalUserRequest.includes('\0') ||
    !isNonEmptySafeString(raw.updatedAt)
  ) {
    throw new SecretaryError('STORE_CORRUPT', `Malformed pendingDispatch in ${context}.`);
  }
  return {
    mode: raw.mode as SecretarySendMode,
    instruction: raw.instruction,
    requirementRevision: raw.requirementRevision,
    effectiveRequirement: raw.effectiveRequirement,
    ...(typeof raw.workerRequirement === 'string' && !raw.workerRequirement.includes('\0')
      ? { workerRequirement: raw.workerRequirement }
      : {}),
    originalUserRequest: raw.originalUserRequest,
    ...(typeof raw.useGoal === 'boolean' ? { useGoal: raw.useGoal } : {}),
    ...(typeof raw.goalText === 'string' && !raw.goalText.includes('\0')
      ? { goalText: raw.goalText }
      : {}),
    updatedAt: raw.updatedAt,
  };
}

export function appendBoundedRequirementHistory(
  existing: readonly PersistedRequirementHistoryEntry[] | undefined,
  nextEntry: PersistedRequirementHistoryEntry
): PersistedRequirementHistoryEntry[] {
  const list = [...(existing ?? []), nextEntry];
  if (list.length <= MAX_RETAINED_REQUIREMENT_HISTORY) {
    return list;
  }
  // Always keep entry[0] (original creation request) plus the newest revisions.
  const head = list[0];
  const tail = list.slice(list.length - (MAX_RETAINED_REQUIREMENT_HISTORY - 1));
  return head ? [head, ...tail] : tail;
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
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    currentStageVersion: raw.currentStageVersion,
    ...(typeof raw.requirementRevision === 'number' &&
    Number.isSafeInteger(raw.requirementRevision) &&
    raw.requirementRevision >= 1
      ? { requirementRevision: raw.requirementRevision }
      : {}),
    ...(typeof raw.effectiveRequirement === 'string' && !raw.effectiveRequirement.includes('\0')
      ? { effectiveRequirement: raw.effectiveRequirement }
      : {}),
    ...(typeof raw.scopedRequirement === 'string' && !raw.scopedRequirement.includes('\0')
      ? { scopedRequirement: raw.scopedRequirement }
      : {}),
    ...(Array.isArray(raw.requirementHistory)
      ? {
          requirementHistory: raw.requirementHistory.map((item, idx) =>
            validateRequirementHistoryEntry(
              item,
              `worker "${sessionId}".requirementHistory[${idx}]`
            )
          ),
        }
      : {}),
    ...(Array.isArray(raw.questions)
      ? {
          questions: raw.questions.map((item, idx) =>
            validateWorkerQuestion(item, `worker "${sessionId}".questions[${idx}]`)
          ),
        }
      : {}),
    ...(raw.pendingDispatch !== undefined
      ? {
          pendingDispatch: validatePendingDispatch(
            raw.pendingDispatch,
            `worker "${sessionId}".pendingDispatch`
          ),
        }
      : {}),
    ...(typeof raw.workStatus === 'string' &&
    VALID_WORK_STATUSES.has(raw.workStatus as SecretaryWorkStatus)
      ? { workStatus: raw.workStatus as SecretaryWorkStatus }
      : {}),
    ...(typeof raw.pausedAt === 'string' ? { pausedAt: raw.pausedAt } : {}),
    ...(typeof raw.pausedReason === 'string' ? { pausedReason: raw.pausedReason } : {}),
    ...(typeof raw.stoppedAt === 'string' ? { stoppedAt: raw.stoppedAt } : {}),
    ...(typeof raw.stoppedReason === 'string' ? { stoppedReason: raw.stoppedReason } : {}),
    ...(typeof raw.autoFollowUpCount === 'number' &&
    Number.isSafeInteger(raw.autoFollowUpCount) &&
    raw.autoFollowUpCount >= 0
      ? { autoFollowUpCount: raw.autoFollowUpCount }
      : {}),
    ...(typeof raw.autoAnswerCount === 'number' &&
    Number.isSafeInteger(raw.autoAnswerCount) &&
    raw.autoAnswerCount >= 0
      ? { autoAnswerCount: raw.autoAnswerCount }
      : {}),
    ...(raw.lastDelivery !== undefined
      ? {
          lastDelivery: validateDeliveryRecord(
            raw.lastDelivery,
            `worker "${sessionId}".lastDelivery`
          ),
        }
      : {}),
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

  const deliveries: SecretaryDeliveryRecord[] = [];
  if (raw.deliveries !== undefined) {
    if (!Array.isArray(raw.deliveries)) {
      throw new SecretaryError('STORE_CORRUPT', 'secretary.json deliveries must be an array.');
    }
    for (let i = 0; i < raw.deliveries.length; i += 1) {
      deliveries.push(validateDeliveryRecord(raw.deliveries[i], `deliveries[${i}]`));
    }
  }

  const deliveryBundles: PersistedDeliveryBundle[] = [];
  if (raw.deliveryBundles !== undefined) {
    if (!Array.isArray(raw.deliveryBundles)) {
      throw new SecretaryError('STORE_CORRUPT', 'secretary.json deliveryBundles must be an array.');
    }
    for (let i = 0; i < raw.deliveryBundles.length; i += 1) {
      deliveryBundles.push(validateDeliveryBundle(raw.deliveryBundles[i], `deliveryBundles[${i}]`));
    }
  }

  return {
    schemaVersion: 1,
    secretarySessionId,
    projectId,
    workspace,
    nextAssignmentSeq: raw.nextAssignmentSeq,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    workers,
    ...(deliveries.length > 0 ? { deliveries } : {}),
    ...(deliveryBundles.length > 0 ? { deliveryBundles } : {}),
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

export function appendBoundedDelivery(
  existing: readonly SecretaryDeliveryRecord[] | undefined,
  nextDelivery: SecretaryDeliveryRecord
): SecretaryDeliveryRecord[] {
  const list = [...(existing ?? [])];
  list.push(nextDelivery);
  if (list.length <= MAX_RETAINED_DELIVERIES) {
    return list;
  }
  return list.slice(list.length - MAX_RETAINED_DELIVERIES);
}

export function appendBoundedDeliveryBundle(
  existing: readonly PersistedDeliveryBundle[] | undefined,
  nextBundle: PersistedDeliveryBundle
): PersistedDeliveryBundle[] {
  const list = (existing ?? []).filter((b) => b.bundleId !== nextBundle.bundleId);
  list.push(nextBundle);
  if (list.length <= MAX_RETAINED_DELIVERY_BUNDLES) {
    return list;
  }
  const waiting = list.filter((b) => b.status === 'waiting');
  const delivered = list.filter((b) => b.status === 'delivered');
  const keepDelivered = Math.max(0, MAX_RETAINED_DELIVERY_BUNDLES - waiting.length);
  return [...delivered.slice(delivered.length - keepDelivered), ...waiting];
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
      createdAt: string;
      updatedAt: string;
      workers: Record<string, PersistedManagedWorkerRecord>;
      deliveries?: SecretaryDeliveryRecord[];
      deliveryBundles?: PersistedDeliveryBundle[];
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
        createdAt: string;
        updatedAt: string;
        workers: Record<string, PersistedManagedWorkerRecord>;
        deliveries?: SecretaryDeliveryRecord[];
        deliveryBundles?: PersistedDeliveryBundle[];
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
