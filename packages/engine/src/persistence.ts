import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  buildSessionProjection,
  type FileEntry,
  type SessionEntry,
  type SessionHeader,
  SessionManager,
} from '@earendil-works/pi-coding-agent';
import type { EngineSessionPersistenceConfig } from './types.js';

export type EnginePersistenceErrorCode =
  | 'INVALID_PERSISTENCE_CONFIG'
  | 'FORBIDDEN_DEFAULT_PI_PATH'
  | 'STORAGE_BOUNDARY_VIOLATION'
  | 'TRANSCRIPT_MISSING'
  | 'TRANSCRIPT_CORRUPT'
  | 'SESSION_IDENTITY_MISMATCH';

export class EnginePersistenceError extends Error {
  readonly code: EnginePersistenceErrorCode;

  constructor(code: EnginePersistenceErrorCode, message: string) {
    super(message);
    this.name = 'EnginePersistenceError';
    this.code = code;
  }
}

export interface UnpairedToolCallInfo {
  readonly toolCallId: string;
  readonly toolName: string;
}

export interface TranscriptInspection {
  readonly sessionId: string;
  readonly cwd: string;
  readonly entryCount: number;
  readonly hasConversation: boolean;
  readonly lastMessageRole?: string;
  readonly unpairedToolCalls: readonly UnpairedToolCallInfo[];
}

export interface InspectTranscriptOptions {
  readonly sessionDir: string;
  readonly sessionFile: string;
  readonly expectedSessionId?: string;
  readonly expectedCwd?: string;
}

export interface ResolveInterruptedTranscriptOptions extends InspectTranscriptOptions {
  readonly cwd: string;
  readonly strategy: 'close-unpaired-tool-calls' | 'discard-unsettled-turn';
}

function normalizeForComparison(targetPath: string): string {
  const resolved = resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function canonicalizeBestEffort(targetPath: string): string {
  const resolved = resolve(targetPath);
  if (existsSync(resolved)) {
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
  const missingSegments: string[] = [];
  let current = resolved;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) {
      return resolved;
    }
    missingSegments.unshift(current.slice(parent.length).replace(/^[/\\]+/, ''));
    current = parent;
  }
  try {
    return join(realpathSync(current), ...missingSegments);
  } catch {
    return resolved;
  }
}

function isSameOrInsideDir(parentDir: string, candidatePath: string): boolean {
  const parentKey = normalizeForComparison(canonicalizeBestEffort(parentDir));
  const candidateKey = normalizeForComparison(canonicalizeBestEffort(candidatePath));
  if (parentKey === candidateKey) {
    return true;
  }
  const prefix = parentKey.endsWith(sep) ? parentKey : `${parentKey}${sep}`;
  return candidateKey.startsWith(prefix);
}

/**
 * Checks whether `candidatePath` lies strictly inside `parentDir` (not equal to `parentDir`),
 * resolving symlinks/junctions where possible.
 */
export function isPathWithinDirectory(parentDir: string, candidatePath: string): boolean {
  const parentKey = normalizeForComparison(canonicalizeBestEffort(parentDir));
  const candidateKey = normalizeForComparison(canonicalizeBestEffort(candidatePath));
  if (parentKey === candidateKey) {
    return false;
  }
  const prefix = parentKey.endsWith(sep) ? parentKey : `${parentKey}${sep}`;
  return candidateKey.startsWith(prefix);
}

/**
 * Validates that an explicit session directory is non-empty, absolute, valid, and strictly
 * isolated from default Pi user directories (`~/.pi` / `PI_CODING_AGENT_DIR`).
 */
export function validateSessionDirPath(rawSessionDir: string): string {
  if (typeof rawSessionDir !== 'string' || rawSessionDir.includes('\0')) {
    throw new EnginePersistenceError(
      'INVALID_PERSISTENCE_CONFIG',
      'Persistence sessionDir must be a valid string without NUL bytes.'
    );
  }
  const trimmed = rawSessionDir.trim();
  if (trimmed.length === 0 || !isAbsolute(trimmed)) {
    throw new EnginePersistenceError(
      'INVALID_PERSISTENCE_CONFIG',
      'Persistence sessionDir must be an explicit non-empty absolute path.'
    );
  }

  const resolved = resolve(trimmed);
  const defaultPiDir = join(homedir(), '.pi');
  if (isSameOrInsideDir(defaultPiDir, resolved)) {
    throw new EnginePersistenceError(
      'FORBIDDEN_DEFAULT_PI_PATH',
      `Persistence sessionDir "${resolved}" must not point to default Pi directory "${defaultPiDir}".`
    );
  }

  const envAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (envAgentDir && isAbsolute(envAgentDir) && isSameOrInsideDir(envAgentDir, resolved)) {
    throw new EnginePersistenceError(
      'FORBIDDEN_DEFAULT_PI_PATH',
      `Persistence sessionDir "${resolved}" must not overlap PI_CODING_AGENT_DIR "${envAgentDir}".`
    );
  }

  if (existsSync(resolved) && !statSync(resolved).isDirectory()) {
    throw new EnginePersistenceError(
      'INVALID_PERSISTENCE_CONFIG',
      `Persistence sessionDir "${resolved}" exists and is not a directory.`
    );
  }

  return resolved;
}

function validateTranscriptPath(sessionDir: string, rawSessionFile: string): string {
  if (typeof rawSessionFile !== 'string' || rawSessionFile.includes('\0')) {
    throw new EnginePersistenceError(
      'INVALID_PERSISTENCE_CONFIG',
      'Persistence sessionFile must be a valid string without NUL bytes.'
    );
  }
  const trimmed = rawSessionFile.trim();
  if (trimmed.length === 0) {
    throw new EnginePersistenceError(
      'INVALID_PERSISTENCE_CONFIG',
      'Persistence sessionFile must be non-empty.'
    );
  }
  const resolved = resolve(trimmed);
  if (!isPathWithinDirectory(sessionDir, resolved)) {
    throw new EnginePersistenceError(
      'STORAGE_BOUNDARY_VIOLATION',
      `Session transcript path "${resolved}" is outside sessionDir "${sessionDir}".`
    );
  }
  return resolved;
}

function parseAndValidateJsonlEntries(filePath: string): {
  readonly header: SessionHeader;
  readonly entries: readonly SessionEntry[];
} {
  if (!existsSync(filePath)) {
    throw new EnginePersistenceError(
      'TRANSCRIPT_MISSING',
      `Session transcript file does not exist: "${filePath}".`
    );
  }
  const stats = statSync(filePath);
  if (!stats.isFile()) {
    throw new EnginePersistenceError(
      'TRANSCRIPT_CORRUPT',
      `Session transcript path is not a regular file: "${filePath}".`
    );
  }
  if (stats.size === 0) {
    throw new EnginePersistenceError(
      'TRANSCRIPT_CORRUPT',
      `Session transcript file is empty (0 bytes): "${filePath}". Refusing to silently replace history.`
    );
  }

  const rawText = readFileSync(filePath, 'utf8');
  const lines = rawText.split(/\r?\n/u);
  const parsed: FileEntry[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || line.trim().length === 0) {
      continue;
    }
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      throw new EnginePersistenceError(
        'TRANSCRIPT_CORRUPT',
        `Corrupt JSONL line ${i + 1} in transcript "${filePath}".`
      );
    }
    if (
      typeof obj !== 'object' ||
      obj === null ||
      Array.isArray(obj) ||
      typeof (obj as { type?: unknown }).type !== 'string'
    ) {
      throw new EnginePersistenceError(
        'TRANSCRIPT_CORRUPT',
        `Malformed JSONL entry at line ${i + 1} in transcript "${filePath}".`
      );
    }
    parsed.push(obj as FileEntry);
  }

  if (parsed.length === 0) {
    throw new EnginePersistenceError(
      'TRANSCRIPT_CORRUPT',
      `Session transcript contains no entries: "${filePath}".`
    );
  }

  const first = parsed[0];
  if (first?.type !== 'session' || typeof first.id !== 'string' || first.id.trim().length === 0) {
    throw new EnginePersistenceError(
      'TRANSCRIPT_CORRUPT',
      `Session transcript missing valid session header: "${filePath}".`
    );
  }

  const sessionEntries = parsed.filter((entry): entry is SessionEntry => entry.type !== 'session');
  return {
    header: first,
    entries: sessionEntries,
  };
}

function collectUnpairedToolCallsFromMessages(
  messages: readonly AgentMessage[]
): readonly UnpairedToolCallInfo[] {
  const pending = new Map<string, UnpairedToolCallInfo>();
  for (const msg of messages) {
    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (
          typeof block === 'object' &&
          block !== null &&
          block.type === 'toolCall' &&
          typeof block.id === 'string'
        ) {
          const toolName = typeof block.name === 'string' ? block.name : 'unknown';
          pending.set(block.id, { toolCallId: block.id, toolName });
        }
      }
      continue;
    }
    if (msg.role === 'toolResult' && typeof msg.toolCallId === 'string') {
      pending.delete(msg.toolCallId);
    }
  }
  return [...pending.values()];
}

function checkExpectedCwd(headerCwd: string, expectedCwd: string): boolean {
  return normalizeForComparison(headerCwd) === normalizeForComparison(expectedCwd);
}

/**
 * Validates transcript integrity, path containment, session identity, and inspects the active
 * branch for unpaired tool calls without mutating the file or executing models/tools.
 */
export function validateAndInspectTranscriptFile(
  options: InspectTranscriptOptions
): TranscriptInspection & { readonly resolvedDir: string; readonly resolvedFile: string } {
  const resolvedDir = validateSessionDirPath(options.sessionDir);
  const resolvedFile = validateTranscriptPath(resolvedDir, options.sessionFile);
  const { header, entries } = parseAndValidateJsonlEntries(resolvedFile);

  if (options.expectedSessionId !== undefined && header.id !== options.expectedSessionId) {
    throw new EnginePersistenceError(
      'SESSION_IDENTITY_MISMATCH',
      `Session ID mismatch in "${resolvedFile}": expected "${options.expectedSessionId}", found "${header.id}".`
    );
  }
  if (options.expectedCwd !== undefined && !checkExpectedCwd(header.cwd, options.expectedCwd)) {
    throw new EnginePersistenceError(
      'SESSION_IDENTITY_MISMATCH',
      `Session workspace/cwd mismatch in "${resolvedFile}": expected "${resolve(options.expectedCwd)}", found "${header.cwd}".`
    );
  }

  const projection = buildSessionProjection([...entries]);
  const unpairedToolCalls = collectUnpairedToolCallsFromMessages(projection.messages);

  let hasConversation = false;
  let lastMessageRole: string | undefined;
  for (const msg of projection.messages) {
    lastMessageRole = msg.role;
    if (msg.role === 'user' || msg.role === 'assistant' || msg.role === 'compactionSummary') {
      hasConversation = true;
    }
  }

  return {
    resolvedDir,
    resolvedFile,
    sessionId: header.id,
    cwd: header.cwd,
    entryCount: entries.length,
    hasConversation,
    ...(lastMessageRole !== undefined ? { lastMessageRole } : {}),
    unpairedToolCalls,
  };
}

export function readValidatedTranscriptEntries(options: InspectTranscriptOptions): {
  readonly header: SessionHeader;
  readonly entries: readonly SessionEntry[];
  readonly inspection: TranscriptInspection & {
    readonly resolvedDir: string;
    readonly resolvedFile: string;
  };
} {
  const inspection = validateAndInspectTranscriptFile(options);
  const { header, entries } = parseAndValidateJsonlEntries(inspection.resolvedFile);
  return { header, entries, inspection };
}

/**
 * Minimal adapter over Pi SDK 1.10.0 public `SessionManager.inMemory`, `SessionManager.create`,
 * and `SessionManager.open`. Never falls back to default `~/.pi` storage when persistence is requested.
 */
export function createConfiguredSessionManager(
  cwd: string,
  sessionId: string,
  persistence: EngineSessionPersistenceConfig | undefined
): SessionManager {
  if (!persistence || persistence.mode === 'memory') {
    return SessionManager.inMemory(cwd, { id: sessionId });
  }

  if (persistence.mode === 'create') {
    const resolvedDir = validateSessionDirPath(persistence.sessionDir);
    mkdirSync(resolvedDir, { recursive: true });
    const manager = SessionManager.create(cwd, resolvedDir, { id: sessionId });
    if (manager.usesDefaultSessionDir() || !manager.isPersisted()) {
      throw new EnginePersistenceError(
        'FORBIDDEN_DEFAULT_PI_PATH',
        'Refusing SessionManager that fell back to default Pi directory or non-persisted mode.'
      );
    }
    const plannedFile = manager.getSessionFile();
    if (!plannedFile || !isPathWithinDirectory(resolvedDir, plannedFile)) {
      throw new EnginePersistenceError(
        'STORAGE_BOUNDARY_VIOLATION',
        `Planned session file "${String(plannedFile)}" is outside "${resolvedDir}".`
      );
    }
    return manager;
  }

  const inspection = validateAndInspectTranscriptFile({
    sessionDir: persistence.sessionDir,
    sessionFile: persistence.sessionFile,
    expectedSessionId: persistence.expectedSessionId ?? sessionId,
  });
  const manager = SessionManager.open(inspection.resolvedFile, inspection.resolvedDir, cwd);
  if (manager.usesDefaultSessionDir() || !manager.isPersisted()) {
    throw new EnginePersistenceError(
      'FORBIDDEN_DEFAULT_PI_PATH',
      'Refusing reopened SessionManager that fell back to default Pi directory.'
    );
  }
  if (manager.getSessionId() !== inspection.sessionId) {
    throw new EnginePersistenceError(
      'SESSION_IDENTITY_MISMATCH',
      `Opened SessionManager ID "${manager.getSessionId()}" does not match header "${inspection.sessionId}".`
    );
  }
  return manager;
}

/**
 * Explicitly reconciles an interrupted JSONL transcript on disk ONLY when requested by the caller:
 * - `'close-unpaired-tool-calls'`: appends explicit interrupted error `toolResult` entries for any
 *   unpaired `toolCall` blocks without executing any tools or calling any model.
 * - `'discard-unsettled-turn'`: marks unsettled turn messages as omitted via Pi's append-only
 *   `appendContextEdit(id, null)` without rewriting or deleting existing JSONL lines.
 */
export function resolveInterruptedTranscript(
  options: ResolveInterruptedTranscriptOptions
): TranscriptInspection {
  const inspection = validateAndInspectTranscriptFile(options);
  const manager = SessionManager.open(inspection.resolvedFile, inspection.resolvedDir, options.cwd);
  if (manager.usesDefaultSessionDir() || !manager.isPersisted()) {
    throw new EnginePersistenceError(
      'FORBIDDEN_DEFAULT_PI_PATH',
      'Refusing SessionManager that uses default Pi directory.'
    );
  }

  if (options.strategy === 'close-unpaired-tool-calls') {
    for (const unpaired of inspection.unpairedToolCalls) {
      const toolResult: AgentMessage = {
        role: 'toolResult',
        toolCallId: unpaired.toolCallId,
        toolName: unpaired.toolName,
        content: [
          {
            type: 'text',
            text: 'Tool execution was interrupted by an unexpected shutdown before completion; side effects are unknown. Do not assume this tool succeeded or failed.',
          },
        ],
        details: {},
        isError: true,
        timestamp: Date.now(),
      };
      manager.appendMessage(toolResult);
    }
  } else {
    // Inspect the effective projected entries (respecting any prior context_edit omissions)
    // so only the active unsettled tail is omitted while physical JSONL remains append-only.
    const projection = manager.buildSessionProjection();
    const effectiveEntries = projection.entries
      .filter((projected) => projected.messages.length > 0)
      .map((projected) => projected.sourceEntry);

    let lastUserIdx = -1;
    for (let i = effectiveEntries.length - 1; i >= 0; i -= 1) {
      const entry = effectiveEntries[i];
      if (entry?.type === 'message' && entry.message.role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx >= 0) {
      const tail = effectiveEntries.slice(lastUserIdx);
      const lastEntry = tail[tail.length - 1];
      const hasUnpaired = inspection.unpairedToolCalls.length > 0;
      const tailSettledAssistant =
        lastEntry?.type === 'message' &&
        lastEntry.message.role === 'assistant' &&
        lastEntry.message.stopReason !== 'toolUse' &&
        lastEntry.message.stopReason !== 'aborted' &&
        lastEntry.message.stopReason !== 'error';
      if (hasUnpaired || !tailSettledAssistant) {
        for (const entry of tail) {
          if (
            entry.type === 'custom_message' ||
            (entry.type === 'message' &&
              (entry.message.role === 'user' ||
                entry.message.role === 'assistant' ||
                entry.message.role === 'toolResult'))
          ) {
            manager.appendContextEdit(entry.id, null);
          }
        }
      }
    }
  }

  return validateAndInspectTranscriptFile(options);
}
