import { createHash, randomUUID } from 'node:crypto';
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
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { isPathWithinDirectory, validateSessionDirPath } from '@mini-butty/engine';
import { RuntimeError } from './errors.js';
import type { PersistedSessionRecord, PersistedSessionStatus, RuntimeIndexFile } from './types.js';

const SAFE_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/u;
const ACTIVE_DATA_DIRS = new Set<string>();
const INDEX_FILENAME = 'index.json';
const LOCK_FILENAME = 'runtime.lock';
const PROJECTS_DIRNAME = 'projects';
const SESSIONS_DIRNAME = 'sessions';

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

export function validateRuntimeDataDir(rawDataDir: string): string {
  if (typeof rawDataDir !== 'string' || rawDataDir.includes('\0')) {
    throw new RuntimeError('INVALID_CONFIG', 'Runtime dataDir must be a valid string.');
  }
  const trimmed = rawDataDir.trim();
  if (trimmed.length === 0 || !isAbsolute(trimmed)) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      'Runtime dataDir must be an explicit non-empty absolute directory path.'
    );
  }
  const resolved = resolve(trimmed);
  const defaultPiDir = join(homedir(), '.pi');
  if (isSameOrInside(defaultPiDir, resolved)) {
    throw new RuntimeError(
      'DATA_DIR_FORBIDDEN',
      `Runtime dataDir "${resolved}" must not point inside default Pi directory "${defaultPiDir}".`
    );
  }
  const envAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (envAgentDir && isAbsolute(envAgentDir) && isSameOrInside(envAgentDir, resolved)) {
    throw new RuntimeError(
      'DATA_DIR_FORBIDDEN',
      `Runtime dataDir "${resolved}" must not overlap PI_CODING_AGENT_DIR "${envAgentDir}".`
    );
  }
  if (existsSync(resolved) && !statSync(resolved).isDirectory()) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Runtime dataDir "${resolved}" exists and is not a directory.`
    );
  }
  return resolved;
}

export function validateIdentifier(
  kind: 'projectId' | 'sessionId' | 'goalId' | 'resultId' | 'ruleId' | 'approvalId',
  raw: string
): string {
  if (
    typeof raw !== 'string' ||
    raw.includes('\0') ||
    raw.trim() !== raw ||
    !SAFE_ID_PATTERN.test(raw)
  ) {
    throw new RuntimeError(
      'INVALID_IDENTITY',
      `${kind} must match ${SAFE_ID_PATTERN.source} with no leading/trailing whitespace or path separators.`
    );
  }
  return raw;
}

export function validateWorkspace(rawWorkspace: string): string {
  if (typeof rawWorkspace !== 'string' || rawWorkspace.includes('\0')) {
    throw new RuntimeError('INVALID_IDENTITY', 'Project workspace must be a valid string.');
  }
  const trimmed = rawWorkspace.trim();
  if (trimmed.length === 0) {
    throw new RuntimeError('INVALID_IDENTITY', 'Project workspace must be a non-empty string.');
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

/**
 * Verifies that a session record, live instance, or registry slot belongs to `projectId` and
 * (when specified) an equivalent `workspace`, throwing `PROJECT_MISMATCH` or `WORKSPACE_MISMATCH`.
 */
export function verifySessionOwnership(
  target: {
    readonly sessionId: string;
    readonly projectId: string;
    readonly workspace: string;
  },
  projectId: string,
  workspace?: string
): void {
  if (target.projectId !== projectId) {
    throw new RuntimeError(
      'PROJECT_MISMATCH',
      `Session "${target.sessionId}" does not belong to project "${projectId}".`
    );
  }
  if (workspace !== undefined && !workspacesEqual(target.workspace, workspace)) {
    throw new RuntimeError(
      'WORKSPACE_MISMATCH',
      `Session "${target.sessionId}" workspace mismatch for project "${projectId}".`
    );
  }
}

export function computeProjectDirKey(projectId: string): string {
  const slug =
    projectId
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'proj';
  const hash = createHash('sha256').update(projectId, 'utf8').digest('hex').slice(0, 12);
  return `${slug}_${hash}`;
}

export function getExpectedProjectSessionsRelativeDir(projectDirKey: string): string {
  return join(PROJECTS_DIRNAME, projectDirKey, SESSIONS_DIRNAME);
}

export function getExpectedProjectSessionsAbsDir(dataDir: string, projectDirKey: string): string {
  return validateSessionDirPath(
    join(dataDir, getExpectedProjectSessionsRelativeDir(projectDirKey))
  );
}

export function resolveAndVerifySessionPaths(
  dataDir: string,
  record: PersistedSessionRecord
): { readonly resolvedDir: string; readonly resolvedFile: string } {
  const expectedKey = computeProjectDirKey(record.projectId);
  if (record.projectDirKey !== expectedKey) {
    throw new RuntimeError(
      'STORAGE_BOUNDARY_VIOLATION',
      `Session "${record.sessionId}" has mismatched projectDirKey "${record.projectDirKey}".`
    );
  }
  const expectedRelDir = getExpectedProjectSessionsRelativeDir(expectedKey);
  const expectedAbsDir = getExpectedProjectSessionsAbsDir(dataDir, expectedKey);

  const resolvedDir = resolve(dataDir, record.sessionDir);
  if (
    normalizePathKey(resolvedDir) !== normalizePathKey(expectedAbsDir) ||
    record.sessionDir !== expectedRelDir
  ) {
    throw new RuntimeError(
      'STORAGE_BOUNDARY_VIOLATION',
      `Session "${record.sessionId}" sessionDir "${record.sessionDir}" escapes project directory.`
    );
  }

  const resolvedFile = resolve(dataDir, record.sessionFile);
  if (!isPathWithinDirectory(expectedAbsDir, resolvedFile)) {
    throw new RuntimeError(
      'STORAGE_BOUNDARY_VIOLATION',
      `Session "${record.sessionId}" transcript path "${record.sessionFile}" escapes project sessions directory.`
    );
  }

  return { resolvedDir: expectedAbsDir, resolvedFile };
}

export function toRelativeDataPath(dataDir: string, targetPath: string): string {
  const resolvedDataDir = resolve(dataDir);
  const resolvedTarget = resolve(targetPath);
  if (!isPathWithinDirectory(resolvedDataDir, resolvedTarget)) {
    throw new RuntimeError(
      'STORAGE_BOUNDARY_VIOLATION',
      `Path "${resolvedTarget}" is outside runtime dataDir "${resolvedDataDir}".`
    );
  }
  return relative(resolvedDataDir, resolvedTarget);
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

export interface DataDirLockHandle {
  release(): void;
}

export function acquireDataDirLock(dataDir: string): DataDirLockHandle {
  const key = normalizePathKey(dataDir);
  if (ACTIVE_DATA_DIRS.has(key)) {
    throw new RuntimeError(
      'DATA_DIR_IN_USE',
      `Runtime dataDir "${dataDir}" is already owned by another active SessionRuntime in this process.`
    );
  }

  try {
    mkdirSync(dataDir, { recursive: true });
  } catch (error) {
    throw new RuntimeError(
      'WRITE_FAILED',
      `Failed to prepare runtime dataDir "${dataDir}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }

  const lockPath = join(dataDir, LOCK_FILENAME);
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
      throw new RuntimeError(
        'WRITE_FAILED',
        `Failed to acquire runtime lock in "${dataDir}": ${error instanceof Error ? error.message : String(error)}`,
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
      throw new RuntimeError(
        'DATA_DIR_IN_USE',
        `Runtime dataDir "${dataDir}" is locked by active process ${existingPid}.`
      );
    }

    // Either stale lock from a terminated process, corrupt lock, or dead PID: reclaim safely.
    try {
      unlinkSync(lockPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        throw new RuntimeError(
          'DATA_DIR_IN_USE',
          `Runtime dataDir "${dataDir}" lock file could not be reclaimed.`,
          { cause: error }
        );
      }
    }

    if (!tryCreate()) {
      throw new RuntimeError(
        'DATA_DIR_IN_USE',
        `Runtime dataDir "${dataDir}" lock is contested by another writer.`
      );
    }
  }

  ACTIVE_DATA_DIRS.add(key);
  let released = false;

  return {
    release(): void {
      if (released) {
        return;
      }
      released = true;
      ACTIVE_DATA_DIRS.delete(key);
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

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

const VALID_STATUSES = new Set<PersistedSessionStatus>(['idle', 'in_flight', 'interrupted']);

function validatePersistedBaselineField(
  value: unknown,
  sessionIdKey: string,
  location: string
): void {
  if (value === undefined) {
    return;
  }
  if (!isPlainObject(value) || (value.kind !== 'empty' && value.kind !== 'entry')) {
    throw new RuntimeError(
      'INDEX_CORRUPT',
      `Malformed ${location}.baseline for session "${sessionIdKey}".`
    );
  }
  if (value.kind === 'entry') {
    if (
      typeof value.leafId !== 'string' ||
      value.leafId.includes('\0') ||
      value.leafId.trim().length === 0
    ) {
      throw new RuntimeError(
        'INDEX_CORRUPT',
        `Malformed ${location}.baseline.leafId for session "${sessionIdKey}".`
      );
    }
  }
}

function validatePersistedRecord(
  sessionIdKey: string,
  value: unknown,
  dataDir: string
): PersistedSessionRecord {
  if (!isPlainObject(value)) {
    throw new RuntimeError('INDEX_CORRUPT', `Corrupt index record for "${sessionIdKey}".`);
  }
  const rec = value as Record<string, unknown>;
  if (
    typeof rec.sessionId !== 'string' ||
    rec.sessionId !== sessionIdKey ||
    typeof rec.projectId !== 'string' ||
    typeof rec.workspace !== 'string' ||
    typeof rec.projectDirKey !== 'string' ||
    typeof rec.sessionDir !== 'string' ||
    typeof rec.sessionFile !== 'string' ||
    typeof rec.transcriptCreated !== 'boolean' ||
    typeof rec.status !== 'string' ||
    !VALID_STATUSES.has(rec.status as PersistedSessionStatus) ||
    typeof rec.createdAt !== 'string' ||
    typeof rec.updatedAt !== 'string'
  ) {
    throw new RuntimeError(
      'INDEX_CORRUPT',
      `Malformed index record fields for session "${sessionIdKey}".`
    );
  }

  if (rec.activeRun !== undefined) {
    if (!isPlainObject(rec.activeRun)) {
      throw new RuntimeError(
        'INDEX_CORRUPT',
        `Malformed activeRun field for session "${sessionIdKey}".`
      );
    }
    if (
      rec.activeRun.executionId !== undefined &&
      (typeof rec.activeRun.executionId !== 'string' ||
        rec.activeRun.executionId.includes('\0') ||
        rec.activeRun.executionId.trim().length === 0)
    ) {
      throw new RuntimeError(
        'INDEX_CORRUPT',
        `Malformed activeRun.executionId for session "${sessionIdKey}".`
      );
    }
    validatePersistedBaselineField(rec.activeRun.baseline, sessionIdKey, 'activeRun');
  }
  if (rec.interruption !== undefined) {
    if (!isPlainObject(rec.interruption)) {
      throw new RuntimeError(
        'INDEX_CORRUPT',
        `Malformed interruption field for session "${sessionIdKey}".`
      );
    }
    if (
      rec.interruption.executionId !== undefined &&
      (typeof rec.interruption.executionId !== 'string' ||
        rec.interruption.executionId.includes('\0') ||
        rec.interruption.executionId.trim().length === 0)
    ) {
      throw new RuntimeError(
        'INDEX_CORRUPT',
        `Malformed interruption.executionId for session "${sessionIdKey}".`
      );
    }
    validatePersistedBaselineField(rec.interruption.baseline, sessionIdKey, 'interruption');
  }

  const typed = value as unknown as PersistedSessionRecord;
  resolveAndVerifySessionPaths(dataDir, typed);
  return typed;
}

function directoryHasAnyFiles(dirPath: string): boolean {
  if (!existsSync(dirPath)) {
    return false;
  }
  const entries = readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dirPath, entry.name);
    if (entry.isFile()) {
      return true;
    }
    if (entry.isDirectory() && directoryHasAnyFiles(full)) {
      return true;
    }
  }
  return false;
}

export function readAndValidateIndex(dataDir: string): RuntimeIndexFile {
  const indexPath = join(dataDir, INDEX_FILENAME);
  if (!existsSync(indexPath)) {
    const projectsDir = join(dataDir, PROJECTS_DIRNAME);
    if (directoryHasAnyFiles(projectsDir)) {
      throw new RuntimeError(
        'INDEX_MISSING',
        `Runtime index file "${indexPath}" is missing while project session files exist under "${projectsDir}". Refusing to silently create an empty replacement index.`
      );
    }
    return {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      sessions: {},
    };
  }

  let rawText: string;
  try {
    rawText = readFileSync(indexPath, 'utf8');
  } catch (error) {
    throw new RuntimeError(
      'INDEX_CORRUPT',
      `Failed to read runtime index "${indexPath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }

  if (rawText.trim().length === 0) {
    throw new RuntimeError(
      'INDEX_CORRUPT',
      `Runtime index file "${indexPath}" is empty; refusing to silently reset index.`
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new RuntimeError('INDEX_CORRUPT', `Runtime index "${indexPath}" contains invalid JSON.`, {
      cause: error,
    });
  }

  if (
    !isPlainObject(parsed) ||
    parsed.schemaVersion !== 1 ||
    typeof parsed.updatedAt !== 'string' ||
    !isPlainObject(parsed.sessions)
  ) {
    throw new RuntimeError(
      'INDEX_CORRUPT',
      `Runtime index "${indexPath}" has invalid schema structure.`
    );
  }

  const sessions: Record<string, PersistedSessionRecord> = {};
  for (const [key, entry] of Object.entries(parsed.sessions)) {
    sessions[key] = validatePersistedRecord(key, entry, dataDir);
  }

  return {
    schemaVersion: 1,
    updatedAt: parsed.updatedAt,
    sessions,
  };
}

function renameWithWindowsRetry(tempPath: string, targetPath: string): void {
  const maxAttempts = process.platform === 'win32' ? 4 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      renameSync(tempPath, targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable =
        process.platform === 'win32' &&
        (code === 'EPERM' || code === 'EBUSY') &&
        attempt < maxAttempts;
      if (!retryable) {
        throw error;
      }
      // Brief synchronous spin-free backoff only on transient Windows antivirus/indexer handle contention.
      const waitUntil = Date.now() + 15 * attempt;
      while (Date.now() < waitUntil) {
        // Intentional short sync wait inside serialized index write critical section.
      }
    }
  }
}

export function writeJsonAtomically(
  targetPath: string,
  payload: unknown,
  label = 'runtime data'
): void {
  const parentDir = dirname(targetPath);
  const fileName = basename(targetPath);
  const tempPath = join(parentDir, `${fileName}.tmp.${process.pid}.${randomUUID()}`);
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;

  try {
    mkdirSync(parentDir, { recursive: true });
    const fd = openSync(tempPath, 'wx');
    try {
      writeFileSync(fd, serialized, 'utf8');
      try {
        fsyncSync(fd);
      } catch {
        // Ignore fsync errors on filesystems that do not support fsync on regular files.
      }
    } finally {
      closeSync(fd);
    }
    renameWithWindowsRetry(tempPath, targetPath);
  } catch (error) {
    try {
      if (existsSync(tempPath)) {
        unlinkSync(tempPath);
      }
    } catch {
      // Ignore cleanup failure when surfacing primary write error.
    }
    throw new RuntimeError(
      'WRITE_FAILED',
      `Failed to atomically write ${label} "${targetPath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }
}

export function writeIndexAtomically(dataDir: string, index: RuntimeIndexFile): void {
  writeJsonAtomically(join(dataDir, INDEX_FILENAME), index, 'runtime index');
}

export class SerializedIndexStore {
  private readonly dataDir: string;
  private tail: Promise<void> = Promise.resolve();
  private cached: RuntimeIndexFile;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.cached = readAndValidateIndex(dataDir);
  }

  getSnapshot(): RuntimeIndexFile {
    return structuredClone(this.cached);
  }

  async mutate<T>(
    mutator: (draft: RuntimeIndexFile) => T | Promise<T>
  ): Promise<{ readonly result: T; readonly index: RuntimeIndexFile }> {
    let outcome!: { readonly result: T; readonly index: RuntimeIndexFile };
    const run = this.tail.then(async () => {
      const current = this.getSnapshot();
      const draft: RuntimeIndexFile = {
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        sessions: { ...current.sessions },
      };
      const result = await mutator(draft);
      const next: RuntimeIndexFile = {
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        sessions: draft.sessions,
      };
      writeIndexAtomically(this.dataDir, next);
      this.cached = next;
      outcome = { result, index: structuredClone(next) };
    });

    this.tail = run.then(
      () => undefined,
      () => undefined
    );
    await run;
    return outcome;
  }

  async flush(): Promise<void> {
    await this.tail;
  }
}
