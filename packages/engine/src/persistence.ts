import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  buildSessionProjection,
  type ContextEditEntry,
  type FileEntry,
  migrateSessionEntries,
  type SessionEntry,
  type SessionHeader,
  SessionManager,
  sessionEntryToContextMessages,
} from '@earendil-works/pi-coding-agent';
import type { EngineSessionPersistenceConfig } from './types.js';

export type EnginePersistenceErrorCode =
  | 'INVALID_PERSISTENCE_CONFIG'
  | 'FORBIDDEN_DEFAULT_PI_PATH'
  | 'STORAGE_BOUNDARY_VIOLATION'
  | 'TRANSCRIPT_MISSING'
  | 'TRANSCRIPT_CORRUPT'
  | 'SESSION_IDENTITY_MISMATCH'
  | 'UNSETTLED_BOUNDARY_UNPROVABLE';

export type PersistedTurnBaseline =
  { readonly kind: 'empty' } | { readonly kind: 'entry'; readonly leafId: string };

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

export interface PersistedBranchVisibleMessage {
  readonly entryId: string;
  readonly role: 'user' | 'assistant';
  readonly timestamp?: string;
  readonly message: AgentMessage;
}

export interface PersistedBranchMessagesResult {
  readonly sessionId: string;
  readonly cwd: string;
  readonly entryCount: number;
  readonly messages: readonly PersistedBranchVisibleMessage[];
}

export type PersistedEntryLookupStatus =
  | 'visible'
  | 'discarded_or_omitted'
  | 'side_branch'
  | 'not_visible_assistant'
  | 'missing_in_transcript';

export interface PersistedBranchAssistantEntryLookup {
  readonly entryId: string;
  readonly status: PersistedEntryLookupStatus;
  readonly timestamp?: string;
  readonly message?: AgentMessage;
}

export interface ResolveInterruptedTranscriptOptions extends InspectTranscriptOptions {
  readonly cwd: string;
  readonly strategy: 'close-unpaired-tool-calls' | 'discard-unsettled-turn';
  readonly turnBaseline?: PersistedTurnBaseline;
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

function assertNoActiveBranchCycle(entries: readonly SessionEntry[], filePath: string): void {
  if (entries.length === 0) {
    return;
  }
  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) {
    if (typeof entry.id !== 'string' || entry.id.trim().length === 0) {
      throw new EnginePersistenceError(
        'TRANSCRIPT_CORRUPT',
        `Transcript entry missing valid string id in "${filePath}".`
      );
    }
    byId.set(entry.id, entry);
  }
  const visited = new Set<string>();
  let current: SessionEntry | undefined = entries[entries.length - 1];
  while (current) {
    if (visited.has(current.id)) {
      throw new EnginePersistenceError(
        'TRANSCRIPT_CORRUPT',
        `Cycle detected in transcript parentId chain at entry "${current.id}" in "${filePath}".`
      );
    }
    visited.add(current.id);
    current =
      typeof current.parentId === 'string' && current.parentId.length > 0
        ? byId.get(current.parentId)
        : undefined;
  }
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

  assertNoActiveBranchCycle(entries, resolvedFile);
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

function extractAvailableMessageTimestamp(
  entryTimestamp: unknown,
  message: AgentMessage
): string | undefined {
  if (typeof entryTimestamp === 'string') {
    const trimmed = entryTimestamp.trim();
    if (trimmed.length > 0 && !Number.isNaN(Date.parse(trimmed))) {
      return trimmed;
    }
  }
  if (
    typeof message === 'object' &&
    message !== null &&
    'timestamp' in message &&
    typeof message.timestamp === 'number' &&
    Number.isFinite(message.timestamp)
  ) {
    return new Date(message.timestamp).toISOString();
  }
  return undefined;
}

function projectEntryWithEdit(
  entry: SessionEntry,
  edit: ContextEditEntry | undefined
): readonly AgentMessage[] {
  const messages = sessionEntryToContextMessages(entry);
  if (!edit) {
    return messages;
  }
  const { replacement } = edit;
  if (replacement === null) {
    return [];
  }
  return messages.map((message) => {
    if (
      message.role !== 'user' &&
      message.role !== 'assistant' &&
      message.role !== 'toolResult' &&
      message.role !== 'custom'
    ) {
      return message;
    }
    const content =
      (message.role === 'assistant' || message.role === 'toolResult') &&
      typeof replacement.content === 'string'
        ? [{ type: 'text' as const, text: replacement.content }]
        : replacement.content;
    return { ...message, content } as AgentMessage;
  });
}

/**
 * Reads all active-branch `user` and `assistant` messages from a persisted Pi JSONL transcript
 * strictly in read-only mode:
 * - Walks the active branch from current leaf to root (excluding side branches and rolled-back paths)
 * - Preserves pre-compaction messages on the active branch (compaction only affects model projection)
 * - Applies every `context_edit` across the entire active branch in chronological order (including
 *   edits targeting pre-compaction entries or crossing compaction boundaries, latest edit wins)
 * - Excludes omitted/discarded entries (`replacement: null`) and non-user/assistant entries
 */
export function readPersistedBranchMessages(
  options: InspectTranscriptOptions
): PersistedBranchMessagesResult {
  const { header, entries, inspection } = readValidatedTranscriptEntries(options);
  if (entries.length === 0) {
    return {
      sessionId: inspection.sessionId,
      cwd: inspection.cwd,
      entryCount: 0,
      messages: [],
    };
  }

  let effectiveEntries: readonly SessionEntry[] = entries;
  if ((header.version ?? 1) < 3) {
    const clonedFileEntries: FileEntry[] = [structuredClone(header), ...structuredClone(entries)];
    migrateSessionEntries(clonedFileEntries);
    effectiveEntries = clonedFileEntries.filter(
      (entry): entry is SessionEntry => entry.type !== 'session'
    );
  }

  const byId = new Map<string, SessionEntry>();
  for (const entry of effectiveEntries) {
    if (typeof entry.id !== 'string' || entry.id.trim().length === 0) {
      throw new EnginePersistenceError(
        'TRANSCRIPT_CORRUPT',
        `Transcript entry missing valid string id in "${inspection.resolvedFile}".`
      );
    }
    byId.set(entry.id, entry);
  }

  const activePath: SessionEntry[] = [];
  const visited = new Set<string>();
  let current: SessionEntry | undefined = effectiveEntries[effectiveEntries.length - 1];
  while (current) {
    if (visited.has(current.id)) {
      throw new EnginePersistenceError(
        'TRANSCRIPT_CORRUPT',
        `Cycle detected in transcript parentId chain at entry "${current.id}" in "${inspection.resolvedFile}".`
      );
    }
    visited.add(current.id);
    activePath.push(current);
    current =
      typeof current.parentId === 'string' && current.parentId.length > 0
        ? byId.get(current.parentId)
        : undefined;
  }
  activePath.reverse();

  const edits = new Map<string, ContextEditEntry>();
  for (const entry of activePath) {
    if (entry.type === 'context_edit') {
      edits.set(entry.targetId, entry);
    }
  }

  const messages: PersistedBranchVisibleMessage[] = [];
  for (const entry of activePath) {
    if (entry.type !== 'message') {
      continue;
    }
    const projected = projectEntryWithEdit(entry, edits.get(entry.id));
    for (const msg of projected) {
      if (msg.role === 'user' || msg.role === 'assistant') {
        const timestamp = extractAvailableMessageTimestamp(entry.timestamp, msg);
        messages.push({
          entryId: entry.id,
          role: msg.role,
          ...(timestamp !== undefined ? { timestamp } : {}),
          message: msg,
        });
      }
    }
  }

  return {
    sessionId: inspection.sessionId,
    cwd: inspection.cwd,
    entryCount: effectiveEntries.length,
    messages,
  };
}

/**
 * Inspects specific `entryId`s against the persisted transcript strictly in read-only mode,
 * distinguishing visible active-branch assistant entries from omitted/discarded, side-branch,
 * non-assistant, and missing entries without guessing by time, text, or latest reply.
 */
export function inspectPersistedBranchAssistantEntries(
  options: InspectTranscriptOptions & { readonly entryIds: readonly string[] }
): {
  readonly sessionId: string;
  readonly cwd: string;
  readonly results: readonly PersistedBranchAssistantEntryLookup[];
} {
  const { header, entries, inspection } = readValidatedTranscriptEntries(options);
  if (entries.length === 0) {
    return {
      sessionId: inspection.sessionId,
      cwd: inspection.cwd,
      results: options.entryIds.map((entryId) => ({
        entryId,
        status: 'missing_in_transcript' as const,
      })),
    };
  }

  let effectiveEntries: readonly SessionEntry[] = entries;
  if ((header.version ?? 1) < 3) {
    const clonedFileEntries: FileEntry[] = [structuredClone(header), ...structuredClone(entries)];
    migrateSessionEntries(clonedFileEntries);
    effectiveEntries = clonedFileEntries.filter(
      (entry): entry is SessionEntry => entry.type !== 'session'
    );
  }

  const byId = new Map<string, SessionEntry>();
  for (const entry of effectiveEntries) {
    if (typeof entry.id !== 'string' || entry.id.trim().length === 0) {
      throw new EnginePersistenceError(
        'TRANSCRIPT_CORRUPT',
        `Transcript entry missing valid string id in "${inspection.resolvedFile}".`
      );
    }
    byId.set(entry.id, entry);
  }

  const activeIds = new Set<string>();
  const activePath: SessionEntry[] = [];
  let current: SessionEntry | undefined = effectiveEntries[effectiveEntries.length - 1];
  while (current) {
    if (activeIds.has(current.id)) {
      throw new EnginePersistenceError(
        'TRANSCRIPT_CORRUPT',
        `Cycle detected in transcript parentId chain at entry "${current.id}" in "${inspection.resolvedFile}".`
      );
    }
    activeIds.add(current.id);
    activePath.push(current);
    current =
      typeof current.parentId === 'string' && current.parentId.length > 0
        ? byId.get(current.parentId)
        : undefined;
  }
  activePath.reverse();

  const edits = new Map<string, ContextEditEntry>();
  for (const entry of activePath) {
    if (entry.type === 'context_edit') {
      edits.set(entry.targetId, entry);
    }
  }

  const results: PersistedBranchAssistantEntryLookup[] = options.entryIds.map((entryId) => {
    const entry = byId.get(entryId);
    if (!entry) {
      return { entryId, status: 'missing_in_transcript' };
    }
    if (!activeIds.has(entryId)) {
      return { entryId, status: 'side_branch' };
    }
    const edit = edits.get(entryId);
    if (edit?.replacement === null) {
      return { entryId, status: 'discarded_or_omitted' };
    }
    if (entry.type !== 'message') {
      return { entryId, status: 'not_visible_assistant' };
    }
    const projected = projectEntryWithEdit(entry, edit);
    const assistantMessage = projected.find((msg) => msg.role === 'assistant');
    if (!assistantMessage) {
      return { entryId, status: 'not_visible_assistant' };
    }
    const timestamp = extractAvailableMessageTimestamp(entry.timestamp, assistantMessage);
    return {
      entryId,
      status: 'visible',
      ...(timestamp !== undefined ? { timestamp } : {}),
      message: assistantMessage,
    };
  });

  return {
    sessionId: inspection.sessionId,
    cwd: inspection.cwd,
    results,
  };
}

/**
 * Extracts visible assistant entry IDs on `branch` strictly after `preRunLeafId`, applying
 * active-branch `context_edit`s and the caller's readability predicate.
 */
export function collectAssistantEntryIdsAfterLeaf(params: {
  readonly branch: readonly SessionEntry[];
  readonly preRunLeafId: string | null;
  readonly isReadableAssistantMessage: (message: AgentMessage) => boolean;
}): {
  readonly entryAssociation: 'associated' | 'none' | 'unprovable';
  readonly assistantEntryIds: readonly string[];
} {
  const { branch, preRunLeafId, isReadableAssistantMessage } = params;
  let slice: readonly SessionEntry[];
  if (preRunLeafId === null) {
    slice = branch;
  } else {
    const idx = branch.findIndex((entry) => entry.id === preRunLeafId);
    if (idx < 0) {
      return { entryAssociation: 'unprovable', assistantEntryIds: [] };
    }
    slice = branch.slice(idx + 1);
  }

  const edits = new Map<string, ContextEditEntry>();
  for (const entry of branch) {
    if (entry.type === 'context_edit') {
      edits.set(entry.targetId, entry);
    }
  }

  const assistantEntryIds: string[] = [];
  for (const entry of slice) {
    if (entry.type !== 'message') {
      continue;
    }
    const projected = projectEntryWithEdit(entry, edits.get(entry.id));
    if (projected.some((msg) => msg.role === 'assistant' && isReadableAssistantMessage(msg))) {
      assistantEntryIds.push(entry.id);
    }
  }

  return {
    entryAssociation: assistantEntryIds.length > 0 ? 'associated' : 'none',
    assistantEntryIds,
  };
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

export function readPersistedBranchBaseline(
  options: InspectTranscriptOptions
): PersistedTurnBaseline {
  const resolvedDir = validateSessionDirPath(options.sessionDir);
  const resolvedFile = validateTranscriptPath(resolvedDir, options.sessionFile);
  if (!existsSync(resolvedFile)) {
    return { kind: 'empty' };
  }
  const { entries } = readValidatedTranscriptEntries(options);
  if (entries.length === 0) {
    return { kind: 'empty' };
  }
  const tail = entries[entries.length - 1];
  if (!tail || typeof tail.id !== 'string' || tail.id.trim().length === 0) {
    throw new EnginePersistenceError(
      'TRANSCRIPT_CORRUPT',
      `Transcript tail entry missing valid id in "${resolvedFile}".`
    );
  }
  return { kind: 'entry', leafId: tail.id };
}

function isDiscardableTurnEntry(entry: SessionEntry): boolean {
  return (
    entry.type === 'custom_message' ||
    (entry.type === 'message' &&
      (entry.message.role === 'user' ||
        entry.message.role === 'assistant' ||
        entry.message.role === 'toolResult'))
  );
}

function validateTurnBaseline(baseline: PersistedTurnBaseline): PersistedTurnBaseline {
  if (typeof baseline !== 'object' || baseline === null) {
    throw new EnginePersistenceError(
      'UNSETTLED_BOUNDARY_UNPROVABLE',
      'Invalid turnBaseline: expected an object.'
    );
  }
  if (baseline.kind === 'empty') {
    return baseline;
  }
  if (
    baseline.kind === 'entry' &&
    typeof baseline.leafId === 'string' &&
    !baseline.leafId.includes('\0') &&
    baseline.leafId.trim().length > 0
  ) {
    return baseline;
  }
  throw new EnginePersistenceError(
    'UNSETTLED_BOUNDARY_UNPROVABLE',
    'Invalid turnBaseline: entry baseline must carry a non-empty leafId.'
  );
}

function discardWithProvableBaseline(
  manager: SessionManager,
  rawBaseline: PersistedTurnBaseline
): void {
  const baseline = validateTurnBaseline(rawBaseline);
  const branchEntries = manager.getBranch();
  const projection = manager.buildSessionProjection();
  const projectedById = new Map<string, readonly AgentMessage[]>();
  for (const projected of projection.entries) {
    projectedById.set(projected.sourceEntry.id, projected.messages);
  }

  let discardScope: readonly SessionEntry[];
  if (baseline.kind === 'empty') {
    discardScope = branchEntries;
  } else {
    const baselineIdx = branchEntries.findIndex((entry) => entry.id === baseline.leafId);
    if (baselineIdx < 0) {
      throw new EnginePersistenceError(
        'UNSETTLED_BOUNDARY_UNPROVABLE',
        `Cannot discard unsettled turn safely: baseline entry "${baseline.leafId}" is not on the active branch (possible rollback, branch switch, or mismatched history). Use "acknowledge" or "close-unpaired-tool-calls" instead.`
      );
    }

    const preBaselineMessages = branchEntries
      .slice(0, baselineIdx + 1)
      .flatMap((entry) => projectedById.get(entry.id) ?? []);
    const preBaselineUnpaired = collectUnpairedToolCallsFromMessages(preBaselineMessages);
    if (preBaselineUnpaired.length > 0) {
      throw new EnginePersistenceError(
        'UNSETTLED_BOUNDARY_UNPROVABLE',
        `Cannot discard unsettled turn safely: ${preBaselineUnpaired.length} unpaired tool call(s) already exist at or before baseline "${baseline.leafId}". Use "close-unpaired-tool-calls" instead.`
      );
    }

    discardScope = branchEntries.slice(baselineIdx + 1);
  }

  const discardScopeIds = new Set(discardScope.map((entry) => entry.id));
  for (const entry of discardScope) {
    if (entry.type === 'compaction' || entry.type === 'branch_summary') {
      throw new EnginePersistenceError(
        'UNSETTLED_BOUNDARY_UNPROVABLE',
        `Cannot discard unsettled turn safely: a "${entry.type}" boundary occurred after the pre-run baseline. Use "acknowledge" or "close-unpaired-tool-calls" instead.`
      );
    }
    if (entry.type === 'context_edit' && !discardScopeIds.has(entry.targetId)) {
      throw new EnginePersistenceError(
        'UNSETTLED_BOUNDARY_UNPROVABLE',
        `Cannot discard unsettled turn safely: context_edit "${entry.id}" after the pre-run baseline targets earlier entry "${entry.targetId}".`
      );
    }
  }

  for (const entry of discardScope) {
    if (!isDiscardableTurnEntry(entry)) {
      continue;
    }
    const projectedMessages = projectedById.get(entry.id);
    if (!projectedMessages || projectedMessages.length === 0) {
      continue;
    }
    manager.appendContextEdit(entry.id, null);
  }
}

function discardLegacyWithoutBaseline(
  manager: SessionManager,
  inspection: TranscriptInspection
): void {
  const projection = manager.buildSessionProjection();
  const effectiveEntries = projection.entries
    .filter((projected) => projected.messages.length > 0)
    .map((projected) => projected.sourceEntry);
  const projectedById = new Map<string, readonly AgentMessage[]>();
  for (const projected of projection.entries) {
    projectedById.set(projected.sourceEntry.id, projected.messages);
  }

  if (effectiveEntries.length === 0 && inspection.unpairedToolCalls.length === 0) {
    return;
  }

  let lastUserIdx = -1;
  for (let i = effectiveEntries.length - 1; i >= 0; i -= 1) {
    const entry = effectiveEntries[i];
    if (entry?.type === 'message' && entry.message.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }

  if (lastUserIdx < 0) {
    throw new EnginePersistenceError(
      'UNSETTLED_BOUNDARY_UNPROVABLE',
      'Cannot discard unsettled turn safely without a pre-run baseline when no ordinary user turn boundary exists; use "acknowledge" or "close-unpaired-tool-calls" after inspecting history.'
    );
  }

  const tail = effectiveEntries.slice(lastUserIdx);
  for (const entry of tail) {
    if (
      entry.type === 'custom_message' ||
      entry.type === 'compaction' ||
      entry.type === 'branch_summary'
    ) {
      throw new EnginePersistenceError(
        'UNSETTLED_BOUNDARY_UNPROVABLE',
        `Cannot discard unsettled turn safely without a pre-run baseline because "${entry.type}" entry "${entry.id}" lies in or after the last user turn; refuse destructive discard to protect prior turns.`
      );
    }
  }

  const preTailMessages = effectiveEntries
    .slice(0, lastUserIdx)
    .flatMap((entry) => projectedById.get(entry.id) ?? []);
  const preTailUnpaired = collectUnpairedToolCallsFromMessages(preTailMessages);
  if (preTailUnpaired.length > 0) {
    throw new EnginePersistenceError(
      'UNSETTLED_BOUNDARY_UNPROVABLE',
      `Cannot discard unsettled turn safely: ${preTailUnpaired.length} unpaired tool call(s) exist before the last user turn. Use "close-unpaired-tool-calls" instead.`
    );
  }

  const lastEntry = tail[tail.length - 1];
  const hasUnpaired = inspection.unpairedToolCalls.length > 0;
  const tailSettledAssistant =
    lastEntry?.type === 'message' &&
    lastEntry.message.role === 'assistant' &&
    lastEntry.message.stopReason !== 'toolUse' &&
    lastEntry.message.stopReason !== 'aborted' &&
    lastEntry.message.stopReason !== 'error';

  if (!hasUnpaired && tailSettledAssistant) {
    throw new EnginePersistenceError(
      'UNSETTLED_BOUNDARY_UNPROVABLE',
      'Cannot discard unsettled turn safely without a pre-run baseline when the active branch already ends in a settled assistant reply; inspect history and use "acknowledge" if appropriate.'
    );
  }

  for (const entry of tail) {
    if (
      entry.type === 'message' &&
      (entry.message.role === 'user' ||
        entry.message.role === 'assistant' ||
        entry.message.role === 'toolResult')
    ) {
      manager.appendContextEdit(entry.id, null);
    }
  }
}

/**
 * Explicitly reconciles an interrupted JSONL transcript on disk ONLY when requested by the caller:
 * - `'close-unpaired-tool-calls'`: appends explicit interrupted error `toolResult` entries for any
 *   unpaired `toolCall` blocks without executing any tools or calling any model.
 * - `'discard-unsettled-turn'`: marks unsettled turn messages as omitted via Pi's append-only
 *   `appendContextEdit(id, null)` without rewriting or deleting existing JSONL lines, strictly
 *   bounded by the pre-run persisted baseline (or refusing when the boundary cannot be proven).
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
  } else if (options.turnBaseline !== undefined) {
    discardWithProvableBaseline(manager, options.turnBaseline);
  } else {
    discardLegacyWithoutBaseline(manager, inspection);
  }

  return validateAndInspectTranscriptFile(options);
}
