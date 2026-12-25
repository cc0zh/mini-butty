import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { buildSessionProjection } from '@earendil-works/pi-coding-agent';
import {
  inspectPersistedBranchAssistantEntries,
  type PersistedEntryLookupStatus,
  readPersistedBranchMessages,
  readValidatedTranscriptEntries,
} from '../persistence.js';
import { normalizeExplicitCwd, projectSystemMessageCwd } from '../session.js';
import {
  buildRedactorConfig,
  indexSensitiveValuesFromHistory,
  sanitizeEngineMessages,
  type ToolRedactionRule,
} from './redaction.js';
import type { HostRedactionOptions, HostToolInput, HostToolRegistration } from './types.js';

export interface PersistedVisibleMessageRecord {
  readonly entryId: string;
  readonly role: 'user' | 'assistant';
  readonly timestamp?: string;
  readonly text: string;
}

export interface ReadSanitizedPersistedVisibleMessagesOptions {
  readonly sessionDir: string;
  readonly sessionFile: string;
  readonly expectedSessionId?: string;
  readonly expectedCwd?: string;
}

export interface PersistedAssistantEntryLookupResult {
  readonly entryId: string;
  readonly status: PersistedEntryLookupStatus;
  readonly role?: 'assistant';
  readonly timestamp?: string;
  readonly text?: string;
}

export interface ReadSanitizedPersistedAssistantEntriesOptions {
  readonly sessionDir: string;
  readonly sessionFile: string;
  readonly entryIds: readonly string[];
  readonly expectedSessionId?: string;
  readonly expectedCwd?: string;
}

export interface ReadSanitizedPersistedMessagesOptions {
  readonly sessionDir: string;
  readonly sessionFile: string;
  readonly expectedSessionId?: string;
  readonly cwd?: string;
  readonly tools?: readonly HostToolInput[];
  readonly redaction?: HostRedactionOptions;
}

function isToolRegistration(entry: HostToolInput): entry is HostToolRegistration {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'tool' in entry &&
    typeof entry.tool === 'object' &&
    entry.tool !== null
  );
}

/**
 * Reads an existing persisted session transcript strictly in read-only mode (no `AgentSession`,
 * no model/tool execution, no disk mutation) and returns a deep-cloned, Host-redacted active
 * message view matching `ExecutionHostSession.getMessages()`.
 */
export function readSanitizedPersistedMessages(
  options: ReadSanitizedPersistedMessagesOptions
): readonly AgentMessage[] {
  const { entries: sessionEntries } = readValidatedTranscriptEntries({
    sessionDir: options.sessionDir,
    sessionFile: options.sessionFile,
    ...(options.expectedSessionId !== undefined
      ? { expectedSessionId: options.expectedSessionId }
      : {}),
  });

  const projection = buildSessionProjection([...sessionEntries]);
  const explicitCwd = normalizeExplicitCwd(options.cwd);
  const projected = projectSystemMessageCwd(structuredClone(projection.messages), explicitCwd);

  const toolRules = new Map<string, ToolRedactionRule>();
  for (const raw of options.tools ?? []) {
    const isReg = isToolRegistration(raw);
    const toolDef = isReg ? raw.tool : raw;
    const sensitiveParams = new Set<string>();
    const observableArgs = new Set<string>();
    if (isReg) {
      for (const key of raw.sensitiveParams ?? []) {
        const normalized = key.trim().toLowerCase();
        if (normalized) {
          sensitiveParams.add(normalized);
        }
      }
      for (const key of raw.observableArgs ?? []) {
        const normalized = key.trim().toLowerCase();
        if (normalized) {
          observableArgs.add(normalized);
        }
      }
    }
    toolRules.set(toolDef.name, { sensitiveParams, observableArgs });
  }

  const redactorConfig = buildRedactorConfig(options.redaction, toolRules);
  const scrubValuesByCallId = new Map<string, readonly string[]>();
  const knownSensitiveValues = new Set<string>();

  if (options.redaction?.secretValues) {
    const rawSecrets =
      typeof options.redaction.secretValues === 'function'
        ? options.redaction.secretValues()
        : options.redaction.secretValues;
    for (const secret of rawSecrets) {
      if (typeof secret === 'string' && secret.length >= 3) {
        knownSensitiveValues.add(secret);
      }
    }
  }

  indexSensitiveValuesFromHistory(
    projected,
    sessionEntries,
    redactorConfig,
    scrubValuesByCallId,
    knownSensitiveValues
  );

  return sanitizeEngineMessages(
    projected,
    redactorConfig,
    scrubValuesByCallId,
    undefined,
    knownSensitiveValues
  );
}

export function extractReadableTextFromMessage(message: AgentMessage): string | undefined {
  if (typeof message !== 'object' || message === null || !('role' in message)) {
    return undefined;
  }
  if (message.role !== 'user' && message.role !== 'assistant') {
    return undefined;
  }
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') {
    return content.trim().length > 0 ? content : undefined;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const parts: string[] = [];
  for (const block of content) {
    if (
      typeof block === 'object' &&
      block !== null &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      const text = (block as { text: string }).text;
      if (text.trim().length > 0) {
        parts.push(text);
      }
    }
  }
  if (parts.length === 0) {
    return undefined;
  }
  return parts.length === 1 ? parts[0] : parts.join('\n');
}

/**
 * Reads active-branch visible `user` / `assistant` text records from a persisted Pi JSONL
 * transcript strictly in read-only mode (including pre-compaction entries, applying all
 * `context_edit`s across the branch, excluding omitted/side-branch/non-body entries),
 * applying Host outward message sanitization BEFORE extracting readable body text.
 */
export function readSanitizedPersistedVisibleMessages(
  options: ReadSanitizedPersistedVisibleMessagesOptions
): readonly PersistedVisibleMessageRecord[] {
  const branch = readPersistedBranchMessages({
    sessionDir: options.sessionDir,
    sessionFile: options.sessionFile,
    ...(options.expectedSessionId !== undefined
      ? { expectedSessionId: options.expectedSessionId }
      : {}),
    ...(options.expectedCwd !== undefined ? { expectedCwd: options.expectedCwd } : {}),
  });

  if (branch.messages.length === 0) {
    return [];
  }

  const redactorConfig = buildRedactorConfig(undefined, new Map());
  const emptyScrubMap = new Map<string, readonly string[]>();
  const out: PersistedVisibleMessageRecord[] = [];

  for (const item of branch.messages) {
    const [sanitized] = sanitizeEngineMessages([item.message], redactorConfig, emptyScrubMap);
    if (!sanitized) {
      continue;
    }
    const text = extractReadableTextFromMessage(sanitized);
    if (text === undefined) {
      continue;
    }
    out.push({
      entryId: item.entryId,
      role: item.role,
      ...(item.timestamp !== undefined ? { timestamp: item.timestamp } : {}),
      text,
    });
  }

  return out;
}

/**
 * Resolves specific `entryId`s from a persisted Pi JSONL transcript strictly in read-only mode
 * with Host outward sanitization, distinguishing visible active-branch assistant replies from
 * discarded/omitted, side-branch, non-visible, and missing entries.
 */
export function readSanitizedPersistedAssistantEntriesByIds(
  options: ReadSanitizedPersistedAssistantEntriesOptions
): readonly PersistedAssistantEntryLookupResult[] {
  if (options.entryIds.length === 0) {
    return [];
  }
  const inspection = inspectPersistedBranchAssistantEntries({
    sessionDir: options.sessionDir,
    sessionFile: options.sessionFile,
    entryIds: options.entryIds,
    ...(options.expectedSessionId !== undefined
      ? { expectedSessionId: options.expectedSessionId }
      : {}),
    ...(options.expectedCwd !== undefined ? { expectedCwd: options.expectedCwd } : {}),
  });

  const redactorConfig = buildRedactorConfig(undefined, new Map());
  const emptyScrubMap = new Map<string, readonly string[]>();

  return inspection.results.map((item) => {
    if (item.status !== 'visible' || !item.message) {
      return {
        entryId: item.entryId,
        status: item.status,
      };
    }
    const [sanitized] = sanitizeEngineMessages([item.message], redactorConfig, emptyScrubMap);
    if (!sanitized) {
      return {
        entryId: item.entryId,
        status: 'not_visible_assistant',
      };
    }
    const text = extractReadableTextFromMessage(sanitized);
    if (text === undefined) {
      return {
        entryId: item.entryId,
        status: 'not_visible_assistant',
      };
    }
    return {
      entryId: item.entryId,
      status: 'visible',
      role: 'assistant',
      ...(item.timestamp !== undefined ? { timestamp: item.timestamp } : {}),
      text,
    };
  });
}
