import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import type { CompactionResult, SessionEntry } from '@earendil-works/pi-coding-agent';
import { cloneRunInputCacheStats, cloneTurnInputCacheStats } from '../inputCache.js';
import type { PiCompactionPreparation } from '../session.js';
import { TRANSIENT_CONTEXT_CUSTOM_TYPE } from '../transientContext.js';
import type {
  CompactionSummaryRecord,
  EngineCompactResult,
  EngineEvent,
  EngineRunResult,
  ObservedToolCall,
} from '../types.js';
import {
  limitToolResultOutput,
  type ToolContentBlock,
  truncateToolOutputText,
} from './toolOutput.js';
import type { HostRedactionOptions, ToolArgRedactionMode } from './types.js';

export const REDACTED_VALUE = '[REDACTED]';
export const REDACTED_ERROR_FALLBACK = '[TOOL_ERROR_REDACTED]';
const MAX_REDACTION_DEPTH = 32;
const MAX_SCRUB_VALUES = 64;
const MAX_KNOWN_SENSITIVE_VALUES = 256;
const DEFAULT_SENSITIVE_KEY_PATTERN =
  /(?:pass(?:word|wd)?|pwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|auth(?:orization)?|credential|cookie|bearer|jwt|signature|sig[-_]?key|encryption[-_]?key|session[-_]?(?:key|secret|token))/iu;

const PI_VALIDATION_RECEIVED_ARGS_PATTERN = /\r?\n\r?\nReceived arguments:[\s\S]*$/u;
const PI_MALFORMED_JSON_ECHO_PATTERN =
  /^(Invalid arguments for tool "[^"]+"):[^\r\n]*\bis not valid JSON\b[^\r\n]*/mu;

export interface ToolRedactionRule {
  readonly sensitiveParams: ReadonlySet<string>;
  readonly observableArgs: ReadonlySet<string>;
}

export interface SessionRedactorConfig {
  readonly mode: ToolArgRedactionMode;
  readonly globalSensitiveParams: ReadonlySet<string>;
  readonly toolRules: ReadonlyMap<string, ToolRedactionRule>;
  readonly customRedactArgs?: HostRedactionOptions['redactArgs'];
}

function normalizeParamKey(key: string): string {
  return key.trim().toLowerCase();
}

export function isDefaultSensitiveArgKey(key: string): boolean {
  return DEFAULT_SENSITIVE_KEY_PATTERN.test(key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function isSensitiveKey(
  key: string,
  path: string,
  globalSensitive: ReadonlySet<string>,
  toolRule: ToolRedactionRule | undefined
): boolean {
  const normalizedKey = normalizeParamKey(key);
  const normalizedPath = normalizeParamKey(path);
  if (isDefaultSensitiveArgKey(key)) {
    return true;
  }
  if (globalSensitive.has(normalizedKey) || globalSensitive.has(normalizedPath)) {
    return true;
  }
  if (
    toolRule &&
    (toolRule.sensitiveParams.has(normalizedKey) || toolRule.sensitiveParams.has(normalizedPath))
  ) {
    return true;
  }
  return false;
}

function sanitizeValueInternal(
  value: unknown,
  config: SessionRedactorConfig,
  toolRule: ToolRedactionRule | undefined,
  effectiveMode: ToolArgRedactionMode,
  parentPath: string,
  depth: number,
  seen: WeakSet<object>
): unknown {
  if (depth > MAX_REDACTION_DEPTH) {
    return REDACTED_VALUE;
  }
  if (value === undefined) {
    return undefined;
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return effectiveMode === 'redact-all' ? REDACTED_VALUE : value;
  }
  if (typeof value === 'string') {
    return effectiveMode === 'redact-all' ? REDACTED_VALUE : value;
  }
  if (typeof value !== 'object') {
    return REDACTED_VALUE;
  }
  if (seen.has(value)) {
    return REDACTED_VALUE;
  }

  if (Array.isArray(value)) {
    if (effectiveMode === 'redact-all') {
      return REDACTED_VALUE;
    }
    seen.add(value);
    try {
      return value.map((item, idx) =>
        sanitizeValueInternal(
          item,
          config,
          toolRule,
          effectiveMode,
          parentPath ? `${parentPath}.${idx}` : String(idx),
          depth + 1,
          seen
        )
      );
    } finally {
      seen.delete(value);
    }
  }

  if (!isPlainRecord(value)) {
    return REDACTED_VALUE;
  }

  seen.add(value);
  try {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value);
    for (const key of keys) {
      const childPath = parentPath ? `${parentPath}.${key}` : key;
      const rawChild = value[key];
      const sensitive = isSensitiveKey(key, childPath, config.globalSensitiveParams, toolRule);
      if (sensitive) {
        out[key] = REDACTED_VALUE;
        continue;
      }

      if (effectiveMode === 'redact-all') {
        const normalizedKey = normalizeParamKey(key);
        const normalizedPath = normalizeParamKey(childPath);
        const isObservable =
          toolRule !== undefined &&
          (toolRule.observableArgs.has(normalizedKey) ||
            toolRule.observableArgs.has(normalizedPath));
        if (!isObservable) {
          out[key] = REDACTED_VALUE;
          continue;
        }
        // Explicitly allowlisted non-sensitive key: recursively inspect nested values
        // in 'sensitive-only' mode so nested sensitive keys remain redacted.
        out[key] = sanitizeValueInternal(
          rawChild,
          config,
          toolRule,
          'sensitive-only',
          childPath,
          depth + 1,
          seen
        );
        continue;
      }

      out[key] = sanitizeValueInternal(
        rawChild,
        config,
        toolRule,
        'sensitive-only',
        childPath,
        depth + 1,
        seen
      );
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function safeCloneUnknown(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (depth > MAX_REDACTION_DEPTH) {
    throw new Error('Maximum redaction depth exceeded.');
  }
  if (
    value === undefined ||
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value !== 'object') {
    throw new Error(`Unsupported redacted value type: ${typeof value}`);
  }
  if (seen.has(value)) {
    throw new Error('Circular reference in redacted output.');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => safeCloneUnknown(item, depth + 1, seen));
    }
    if (!isPlainRecord(value)) {
      throw new Error('Non-plain object in redacted output.');
    }
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      copy[key] = safeCloneUnknown(value[key], depth + 1, seen);
    }
    return copy;
  } finally {
    seen.delete(value);
  }
}

function makeFailClosedRecord(): Record<string, unknown> {
  return { _redacted: REDACTED_VALUE };
}

/**
 * Sanitizes tool arguments fail-closed: any failure in property access, custom redaction,
 * circular references, or unsupported types returns a safe redacted placeholder and never raw args.
 */
export function sanitizeToolArguments(
  toolName: string,
  toolCallId: string,
  rawArgs: unknown,
  config: SessionRedactorConfig,
  options?: { readonly requireRecord?: boolean }
): unknown {
  const requireRecord = options?.requireRecord === true;
  if (rawArgs === undefined) {
    return requireRecord ? {} : undefined;
  }

  try {
    const toolRule = config.toolRules.get(toolName);
    // Undeclared / hallucinated tools are always redacted in strict 'redact-all' mode.
    const effectiveMode: ToolArgRedactionMode = toolRule === undefined ? 'redact-all' : config.mode;

    if (config.customRedactArgs) {
      // Pass an isolated clone so a custom redactor cannot mutate Pi SDK's live argument object.
      const inputClone = safeCloneUnknown(rawArgs);
      const customOutput = config.customRedactArgs({
        toolName,
        toolCallId,
        args: inputClone,
      });
      if (customOutput === undefined) {
        return requireRecord ? makeFailClosedRecord() : REDACTED_VALUE;
      }
      // Enforce sensitive parameter redaction even on custom redactor output, and verify safe structure.
      const verified = sanitizeValueInternal(
        safeCloneUnknown(customOutput),
        config,
        toolRule,
        'sensitive-only',
        '',
        0,
        new WeakSet<object>()
      );
      if (requireRecord && !isPlainRecord(verified)) {
        return makeFailClosedRecord();
      }
      return verified;
    }

    const sanitized = sanitizeValueInternal(
      rawArgs,
      config,
      toolRule,
      effectiveMode,
      '',
      0,
      new WeakSet<object>()
    );
    if (requireRecord && !isPlainRecord(sanitized)) {
      return makeFailClosedRecord();
    }
    return sanitized;
  } catch {
    return requireRecord ? makeFailClosedRecord() : REDACTED_VALUE;
  }
}

/**
 * Extracts raw argument string values that must be scrubbed from tool error messages
 * so denied/failed tool calls do not echo sensitive or redacted arguments.
 */
export function extractScrubValues(
  toolName: string,
  rawArgs: unknown,
  config: SessionRedactorConfig
): readonly string[] {
  const values = new Set<string>();
  const toolRule = config.toolRules.get(toolName);
  const effectiveMode: ToolArgRedactionMode = toolRule === undefined ? 'redact-all' : config.mode;

  const collect = (
    value: unknown,
    parentPath: string,
    parentSensitive: boolean,
    depth: number,
    seen: WeakSet<object>
  ): void => {
    if (values.size >= MAX_SCRUB_VALUES || depth > MAX_REDACTION_DEPTH || value == null) {
      return;
    }
    if (typeof value === 'string') {
      const minLen = parentSensitive ? 3 : 4;
      if (value.length >= minLen && (parentSensitive || effectiveMode === 'redact-all')) {
        values.add(value);
      }
      return;
    }
    if (typeof value === 'number' || typeof value === 'bigint') {
      const str = String(value);
      if (parentSensitive && str.length >= 3) {
        values.add(str);
      }
      return;
    }
    if (typeof value !== 'object' || seen.has(value)) {
      return;
    }
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) {
          collect(
            value[i],
            parentPath ? `${parentPath}.${i}` : String(i),
            parentSensitive,
            depth + 1,
            seen
          );
        }
        return;
      }
      if (!isPlainRecord(value)) {
        return;
      }
      for (const key of Object.keys(value)) {
        const childPath = parentPath ? `${parentPath}.${key}` : key;
        const sensitive =
          parentSensitive || isSensitiveKey(key, childPath, config.globalSensitiveParams, toolRule);
        collect(value[key], childPath, sensitive, depth + 1, seen);
      }
    } finally {
      seen.delete(value);
    }
  };

  try {
    collect(rawArgs, '', false, 0, new WeakSet<object>());
  } catch {
    // Ignore hostile argument objects during scrub extraction; error text still fails closed below.
  }

  return [...values].sort((a, b) => b.length - a.length);
}

/**
 * Extracts raw argument values strictly from sensitive keys (built-in sensitive key patterns,
 * session-wide `sensitiveParams`, or per-tool `sensitiveParams`). Used to protect summaries,
 * `previousSummary`, `compactionSummary`, and compaction errors from echoing known secrets
 * without corrupting ordinary non-sensitive domain terms in prose summaries.
 */
export function extractSensitiveValues(
  toolName: string,
  rawArgs: unknown,
  config: SessionRedactorConfig
): readonly string[] {
  const values = new Set<string>();
  const toolRule = config.toolRules.get(toolName);

  const collect = (
    value: unknown,
    parentPath: string,
    parentSensitive: boolean,
    depth: number,
    seen: WeakSet<object>
  ): void => {
    if (values.size >= MAX_SCRUB_VALUES || depth > MAX_REDACTION_DEPTH || value == null) {
      return;
    }
    if (typeof value === 'string') {
      if (parentSensitive && value.length >= 3) {
        values.add(value);
      }
      return;
    }
    if (typeof value === 'number' || typeof value === 'bigint') {
      const str = String(value);
      if (parentSensitive && str.length >= 3) {
        values.add(str);
      }
      return;
    }
    if (typeof value !== 'object' || seen.has(value)) {
      return;
    }
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i += 1) {
          collect(
            value[i],
            parentPath ? `${parentPath}.${i}` : String(i),
            parentSensitive,
            depth + 1,
            seen
          );
        }
        return;
      }
      if (!isPlainRecord(value)) {
        return;
      }
      for (const key of Object.keys(value)) {
        const childPath = parentPath ? `${parentPath}.${key}` : key;
        const sensitive =
          parentSensitive || isSensitiveKey(key, childPath, config.globalSensitiveParams, toolRule);
        collect(value[key], childPath, sensitive, depth + 1, seen);
      }
    } finally {
      seen.delete(value);
    }
  };

  try {
    collect(rawArgs, '', false, 0, new WeakSet<object>());
  } catch {
    // Ignore hostile argument objects during sensitive extraction; callers fail closed where needed.
  }

  return [...values].sort((a, b) => b.length - a.length);
}

/**
 * Scrubs known sensitive values (longest-first) from text such as compaction summaries,
 * previous summaries, compactionSummary messages, and compaction error messages.
 */
export function scrubKnownSensitiveText(
  rawText: string,
  knownSensitiveValues: Iterable<string>
): string {
  const ordered = [...new Set(knownSensitiveValues)]
    .filter((value) => typeof value === 'string' && value.length >= 3)
    .sort((a, b) => b.length - a.length);
  let cleaned = rawText;
  for (const secret of ordered) {
    if (cleaned.includes(secret)) {
      cleaned = cleaned.split(secret).join(REDACTED_VALUE);
    }
  }
  return cleaned;
}

function scrubUnknownSecretsInternal(
  value: unknown,
  knownSensitiveValues: ReadonlySet<string>,
  depth: number,
  seen: WeakSet<object>
): { readonly value: unknown; readonly changed: boolean } {
  if (depth > MAX_REDACTION_DEPTH) {
    return { value: REDACTED_VALUE, changed: true };
  }
  if (typeof value === 'string') {
    const cleaned = scrubKnownSensitiveText(value, knownSensitiveValues);
    return { value: cleaned, changed: cleaned !== value };
  }
  if (value === null || typeof value !== 'object') {
    return { value, changed: false };
  }
  if (seen.has(value)) {
    return { value: REDACTED_VALUE, changed: true };
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      let changed = false;
      const out = value.map((item) => {
        const res = scrubUnknownSecretsInternal(item, knownSensitiveValues, depth + 1, seen);
        if (res.changed) {
          changed = true;
        }
        return res.value;
      });
      return changed ? { value: out, changed: true } : { value, changed: false };
    }
    if (!isPlainRecord(value)) {
      return { value, changed: false };
    }
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const res = scrubUnknownSecretsInternal(value[key], knownSensitiveValues, depth + 1, seen);
      if (res.changed) {
        changed = true;
      }
      out[key] = res.value;
    }
    return changed ? { value: out, changed: true } : { value, changed: false };
  } finally {
    seen.delete(value);
  }
}

export function scrubUnknownValueSecrets(
  value: unknown,
  knownSensitiveValues: ReadonlySet<string>
): unknown {
  if (knownSensitiveValues.size === 0) {
    return value;
  }
  return scrubUnknownSecretsInternal(value, knownSensitiveValues, 0, new WeakSet<object>()).value;
}

/**
 * Scrubs known sensitive values (e.g. host-injected background credentials) from normal tool
 * result `content` text blocks and `details` before the result is returned to Pi SDK or written to disk.
 */
export function scrubToolResultSecrets<
  T extends {
    readonly content: readonly (TextContent | ImageContent | ToolContentBlock)[];
    readonly details?: unknown;
  },
>(
  result: T,
  knownSensitiveValues: ReadonlySet<string>
): { readonly result: T; readonly changed: boolean } {
  if (knownSensitiveValues.size === 0 || !result || !Array.isArray(result.content)) {
    return { result, changed: false };
  }
  let contentChanged = false;
  const nextContent = result.content.map((block) => {
    if (isTextBlock(block)) {
      const cleaned = scrubKnownSensitiveText(block.text, knownSensitiveValues);
      if (cleaned !== block.text) {
        contentChanged = true;
        return { ...block, text: cleaned };
      }
    }
    return block;
  });

  let detailsChanged = false;
  let nextDetails = result.details;
  if ('details' in result && result.details !== undefined) {
    const scrubbedDetails = scrubUnknownSecretsInternal(
      result.details,
      knownSensitiveValues,
      0,
      new WeakSet<object>()
    );
    if (scrubbedDetails.changed) {
      detailsChanged = true;
      nextDetails = scrubbedDetails.value;
    }
  }

  if (!contentChanged && !detailsChanged) {
    return { result, changed: false };
  }
  return {
    result: {
      ...result,
      content: contentChanged ? nextContent : result.content,
      ...(detailsChanged ? { details: nextDetails } : {}),
    },
    changed: true,
  };
}

/**
 * Scans messages and session entries to ensure all assistant `toolCall` blocks have their
 * scrub values and known sensitive values indexed before compaction serialization runs.
 */
export function indexSensitiveValuesFromHistory(
  messages: readonly AgentMessage[],
  branchEntries: readonly SessionEntry[],
  config: SessionRedactorConfig,
  scrubValuesByCallId: Map<string, readonly string[]>,
  knownSensitiveValues: Set<string>
): void {
  const indexMessage = (message: AgentMessage): void => {
    if (
      typeof message !== 'object' ||
      message === null ||
      !('role' in message) ||
      message.role !== 'assistant' ||
      !Array.isArray(message.content)
    ) {
      return;
    }
    for (const block of message.content) {
      if (
        typeof block !== 'object' ||
        block === null ||
        block.type !== 'toolCall' ||
        !('name' in block) ||
        !('id' in block)
      ) {
        continue;
      }
      const toolName = typeof block.name === 'string' ? block.name : 'unknown';
      const toolCallId = typeof block.id === 'string' ? block.id : '';
      const rawArgs = 'arguments' in block ? block.arguments : undefined;
      if (toolCallId && !scrubValuesByCallId.has(toolCallId)) {
        scrubValuesByCallId.set(toolCallId, extractScrubValues(toolName, rawArgs, config));
      }
      for (const secret of extractSensitiveValues(toolName, rawArgs, config)) {
        if (knownSensitiveValues.size >= MAX_KNOWN_SENSITIVE_VALUES) {
          break;
        }
        knownSensitiveValues.add(secret);
      }
    }
  };

  for (const message of messages) {
    indexMessage(message);
  }
  for (const entry of branchEntries) {
    if (entry.type === 'message') {
      indexMessage(entry.message);
    }
  }
}

function stripTransientContextMessages(messages: readonly AgentMessage[]): AgentMessage[] {
  return messages.filter(
    (msg) =>
      !(
        typeof msg === 'object' &&
        msg !== null &&
        'role' in msg &&
        msg.role === 'custom' &&
        'customType' in msg &&
        msg.customType === TRANSIENT_CONTEXT_CUSTOM_TYPE
      )
  );
}

/**
 * Produces a fail-closed sanitized copy of Pi's `CompactionPreparation` covering every
 * outbound path sent to the summarization model:
 * - `messagesToSummarize` (full history segment)
 * - `turnPrefixMessages` (split-turn prefix segment)
 * - `previousSummary` (prior checkpoint summary)
 * - `fileOps` (cleared so raw tool paths never leak via `<read-files>` / `<modified-files>`)
 */
export function sanitizeCompactionPreparation(
  preparation: PiCompactionPreparation,
  branchEntries: readonly SessionEntry[],
  config: SessionRedactorConfig,
  scrubValuesByCallId: Map<string, readonly string[]>,
  knownSensitiveValues: Set<string>,
  revokedTools?: ReadonlySet<string>,
  maxToolErrorBytes?: number,
  hiddenTools?: ReadonlySet<string>
): PiCompactionPreparation {
  indexSensitiveValuesFromHistory(
    [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages],
    branchEntries,
    config,
    scrubValuesByCallId,
    knownSensitiveValues
  );

  const sanitizedHistory = sanitizeEngineMessages(
    stripTransientContextMessages(preparation.messagesToSummarize),
    config,
    scrubValuesByCallId,
    revokedTools,
    knownSensitiveValues,
    maxToolErrorBytes,
    hiddenTools
  );
  const sanitizedTurnPrefix = sanitizeEngineMessages(
    stripTransientContextMessages(preparation.turnPrefixMessages),
    config,
    scrubValuesByCallId,
    revokedTools,
    knownSensitiveValues,
    maxToolErrorBytes,
    hiddenTools
  );
  const sanitizedPreviousSummary =
    preparation.previousSummary !== undefined
      ? scrubKnownSensitiveText(preparation.previousSummary, knownSensitiveValues)
      : undefined;

  return {
    ...preparation,
    messagesToSummarize: [...sanitizedHistory],
    turnPrefixMessages: [...sanitizedTurnPrefix],
    ...(sanitizedPreviousSummary !== undefined
      ? { previousSummary: sanitizedPreviousSummary }
      : {}),
    fileOps: {
      read: new Set<string>(),
      written: new Set<string>(),
      edited: new Set<string>(),
    },
  };
}

/**
 * Post-processes the summarization result returned by Pi's `compact()` BEFORE it is
 * committed to session history as a `compactionSummary`, protecting against echo of
 * known sensitive values via summary text, details, events, or future summaries.
 */
export function sanitizeCompactionResult(
  result: CompactionResult,
  knownSensitiveValues: ReadonlySet<string>
): CompactionResult {
  const scrubbedSummary = scrubKnownSensitiveText(result.summary, knownSensitiveValues);
  return {
    ...result,
    summary: scrubbedSummary,
    details: { readFiles: [], modifiedFiles: [] },
  };
}

/**
 * Sanitizes tool error messages to remove Pi SDK's `Received arguments:` echo block
 * and scrub any tracked raw argument values. Fails closed on error.
 */
export function sanitizeToolErrorText(
  rawText: string,
  scrubValues: readonly string[] = []
): string {
  try {
    let cleaned = rawText
      .replace(PI_VALIDATION_RECEIVED_ARGS_PATTERN, '\n\n[Arguments omitted by host redaction]')
      .replace(PI_MALFORMED_JSON_ECHO_PATTERN, '$1: Malformed JSON arguments');
    for (const secret of scrubValues) {
      if (secret.length > 0 && cleaned.includes(secret)) {
        cleaned = cleaned.split(secret).join(REDACTED_VALUE);
      }
    }
    return cleaned;
  } catch {
    return REDACTED_ERROR_FALLBACK;
  }
}

function normalizeUnavailableToolErrorText(
  toolName: string,
  rawText: string,
  revokedTools: ReadonlySet<string> | undefined,
  hiddenTools: ReadonlySet<string> | undefined
): string {
  if (rawText.trim() === `Tool ${toolName} not found`) {
    if (revokedTools?.has(toolName)) {
      return `Tool "${toolName}" execution denied by host policy [TOOL_REVOKED].`;
    }
    if (hiddenTools?.has(toolName)) {
      return `Tool "${toolName}" execution denied by host policy [TOOL_HIDDEN].`;
    }
  }
  return rawText;
}

export interface GovernToolErrorOptions {
  readonly scrubValues?: readonly string[];
  readonly revokedTools?: ReadonlySet<string>;
  readonly hiddenTools?: ReadonlySet<string>;
  readonly knownSensitiveValues?: ReadonlySet<string>;
  readonly maxBytes?: number;
}

/**
 * Unified fail-closed governance for Host tool error texts (execute throws, Pi pre-validation
 * errors, malformed JSON argumentsError, and revoked/hidden tool calls):
 * 1. Normalizes revoked/hidden tool short-circuits to `[TOOL_REVOKED]` / `[TOOL_HIDDEN]`
 * 2. Strips Pi's `Received arguments:` echo block and scrubs tracked arg/sensitive values FIRST
 * 3. Enforces UTF-8 byte budget AFTER redaction so truncation never splits a secret across a cut
 */
export function governToolErrorText(
  toolName: string,
  rawText: string,
  options?: GovernToolErrorOptions
): string {
  try {
    const normalized = normalizeUnavailableToolErrorText(
      toolName,
      rawText,
      options?.revokedTools,
      options?.hiddenTools
    );
    let cleaned = sanitizeToolErrorText(normalized, options?.scrubValues);
    if (options?.knownSensitiveValues && options.knownSensitiveValues.size > 0) {
      cleaned = scrubKnownSensitiveText(cleaned, options.knownSensitiveValues);
    }
    if (options?.maxBytes !== undefined) {
      return truncateToolOutputText(cleaned, options.maxBytes).text;
    }
    return cleaned;
  } catch {
    if (options?.maxBytes !== undefined) {
      return truncateToolOutputText(REDACTED_ERROR_FALLBACK, options.maxBytes).text;
    }
    return REDACTED_ERROR_FALLBACK;
  }
}

function isTextBlock(
  block: TextContent | ImageContent | ToolContentBlock | unknown
): block is TextContent {
  return (
    typeof block === 'object' &&
    block !== null &&
    (block as { type?: unknown }).type === 'text' &&
    typeof (block as { text?: unknown }).text === 'string'
  );
}

function hasNonEmptyDetails(details: unknown): boolean {
  if (details === undefined || details === null) {
    return false;
  }
  if (isPlainRecord(details)) {
    return Object.keys(details).length > 0;
  }
  return true;
}

/**
 * Governs a `toolResult` AgentMessage inside Pi's `message_end` lifecycle hook BEFORE it enters
 * session history, `turn_end`, compaction, or the next model HTTP request.
 * Returns `undefined` when the message already satisfies Host budget and redaction invariants.
 */
export function sanitizeHostToolResultMessage(
  message: AgentMessage,
  options: {
    readonly scrubValuesByCallId: ReadonlyMap<string, readonly string[]>;
    readonly revokedTools?: ReadonlySet<string>;
    readonly hiddenTools?: ReadonlySet<string>;
    readonly knownSensitiveValues?: ReadonlySet<string>;
    readonly maxBytes: number;
  }
): AgentMessage | undefined {
  if (typeof message !== 'object' || message === null || !('role' in message)) {
    return undefined;
  }
  if (message.role !== 'toolResult') {
    return undefined;
  }

  const toolCallId =
    'toolCallId' in message && typeof message.toolCallId === 'string' ? message.toolCallId : '';
  const toolName =
    'toolName' in message && typeof message.toolName === 'string' ? message.toolName : '';
  const isError = 'isError' in message && message.isError === true;

  try {
    const rawContent = Array.isArray(message.content) ? message.content : [];
    if (!isError) {
      const scrubbed =
        options.knownSensitiveValues && options.knownSensitiveValues.size > 0
          ? scrubToolResultSecrets(
              {
                content: rawContent,
                ...('details' in message ? { details: message.details } : {}),
              },
              options.knownSensitiveValues
            )
          : {
              result: {
                content: rawContent,
                ...('details' in message ? { details: message.details } : {}),
              },
              changed: false,
            };
      const limited = limitToolResultOutput({ content: scrubbed.result.content }, options.maxBytes);
      if (!scrubbed.changed && !limited.truncated) {
        return undefined;
      }
      return {
        ...message,
        content: limited.result.content,
        ...('details' in scrubbed.result ? { details: scrubbed.result.details } : {}),
      } as AgentMessage;
    }

    const textBlocks: TextContent[] = [];
    for (const block of rawContent) {
      if (isTextBlock(block)) {
        textBlocks.push(block);
      }
    }
    const combinedText =
      textBlocks.length === 1
        ? (textBlocks[0]?.text ?? '')
        : textBlocks.map((block) => block.text).join('\n');

    const scrubValues = options.scrubValuesByCallId.get(toolCallId);
    const governedText = governToolErrorText(toolName, combinedText, {
      ...(scrubValues !== undefined ? { scrubValues } : {}),
      ...(options.revokedTools !== undefined ? { revokedTools: options.revokedTools } : {}),
      ...(options.hiddenTools !== undefined ? { hiddenTools: options.hiddenTools } : {}),
      ...(options.knownSensitiveValues !== undefined
        ? { knownSensitiveValues: options.knownSensitiveValues }
        : {}),
      maxBytes: options.maxBytes,
    });

    const detailsDirty = 'details' in message && hasNonEmptyDetails(message.details);
    if (textBlocks.length <= 1 && governedText === combinedText && !detailsDirty) {
      return undefined;
    }

    const nextContent: Array<TextContent | ImageContent | ToolContentBlock> = [];
    let inserted = false;
    for (const block of rawContent) {
      if (isTextBlock(block)) {
        if (!inserted) {
          nextContent.push({ type: 'text', text: governedText });
          inserted = true;
        }
        continue;
      }
      nextContent.push(block as TextContent | ImageContent | ToolContentBlock);
    }
    if (!inserted && governedText.length > 0) {
      nextContent.push({ type: 'text', text: governedText });
    }

    return {
      ...message,
      content: nextContent,
      details: {},
    } as AgentMessage;
  } catch {
    const fallbackText = truncateToolOutputText(REDACTED_ERROR_FALLBACK, options.maxBytes).text;
    return {
      ...message,
      content: [{ type: 'text', text: fallbackText }],
      details: {},
      isError: true,
    } as AgentMessage;
  }
}

export function sanitizeEngineEvent(
  event: EngineEvent,
  config: SessionRedactorConfig,
  scrubValuesByCallId: ReadonlyMap<string, readonly string[]>,
  revokedTools?: ReadonlySet<string>,
  knownSensitiveValues?: ReadonlySet<string>,
  maxToolErrorBytes?: number,
  hiddenTools?: ReadonlySet<string>
): EngineEvent {
  switch (event.type) {
    case 'tool_call_start':
      return {
        ...event,
        args: sanitizeToolArguments(event.toolName, event.toolCallId, event.args, config),
      };
    case 'tool_call_end': {
      if (!event.isError) {
        if (knownSensitiveValues && knownSensitiveValues.size > 0) {
          return {
            ...event,
            resultText: scrubKnownSensitiveText(event.resultText, knownSensitiveValues),
          };
        }
        return { ...event };
      }
      const scrubValues = scrubValuesByCallId.get(event.toolCallId);
      return {
        ...event,
        resultText: governToolErrorText(event.toolName, event.resultText, {
          ...(scrubValues !== undefined ? { scrubValues } : {}),
          ...(revokedTools !== undefined ? { revokedTools } : {}),
          ...(hiddenTools !== undefined ? { hiddenTools } : {}),
          ...(knownSensitiveValues !== undefined ? { knownSensitiveValues } : {}),
          ...(maxToolErrorBytes !== undefined ? { maxBytes: maxToolErrorBytes } : {}),
        }),
      };
    }
    case 'turn_end':
      return {
        ...event,
        ...(event.inputCache !== undefined
          ? { inputCache: cloneTurnInputCacheStats(event.inputCache) }
          : {}),
      };
    case 'compaction_end':
      return {
        ...event,
        ...(event.errorMessage !== undefined && knownSensitiveValues
          ? { errorMessage: scrubKnownSensitiveText(event.errorMessage, knownSensitiveValues) }
          : {}),
      };
    case 'run_end':
      return {
        ...event,
        ...(event.errorMessage !== undefined && knownSensitiveValues
          ? { errorMessage: scrubKnownSensitiveText(event.errorMessage, knownSensitiveValues) }
          : {}),
      };
    default:
      return { ...event };
  }
}

export function sanitizeObservedToolCall(
  toolCall: ObservedToolCall,
  config: SessionRedactorConfig,
  scrubValuesByCallId: ReadonlyMap<string, readonly string[]>,
  revokedTools?: ReadonlySet<string>,
  knownSensitiveValues?: ReadonlySet<string>,
  maxToolErrorBytes?: number,
  hiddenTools?: ReadonlySet<string>
): ObservedToolCall {
  const scrubValues = scrubValuesByCallId.get(toolCall.toolCallId);
  return {
    ...toolCall,
    args: sanitizeToolArguments(toolCall.toolName, toolCall.toolCallId, toolCall.args, config),
    ...(toolCall.isError
      ? {
          resultText: governToolErrorText(toolCall.toolName, toolCall.resultText, {
            ...(scrubValues !== undefined ? { scrubValues } : {}),
            ...(revokedTools !== undefined ? { revokedTools } : {}),
            ...(hiddenTools !== undefined ? { hiddenTools } : {}),
            ...(knownSensitiveValues !== undefined ? { knownSensitiveValues } : {}),
            ...(maxToolErrorBytes !== undefined ? { maxBytes: maxToolErrorBytes } : {}),
          }),
        }
      : knownSensitiveValues && knownSensitiveValues.size > 0
        ? {
            resultText: scrubKnownSensitiveText(toolCall.resultText, knownSensitiveValues),
          }
        : {}),
  };
}

function sanitizeCompactionSummaryRecord(
  record: CompactionSummaryRecord,
  knownSensitiveValues?: ReadonlySet<string>
): CompactionSummaryRecord {
  if (!knownSensitiveValues || record.errorMessage === undefined) {
    return { ...record };
  }
  return {
    ...record,
    errorMessage: scrubKnownSensitiveText(record.errorMessage, knownSensitiveValues),
  };
}

export function sanitizeEngineRunResult(
  result: EngineRunResult,
  config: SessionRedactorConfig,
  scrubValuesByCallId: ReadonlyMap<string, readonly string[]>,
  revokedTools?: ReadonlySet<string>,
  knownSensitiveValues?: ReadonlySet<string>,
  maxToolErrorBytes?: number,
  hiddenTools?: ReadonlySet<string>
): EngineRunResult {
  return {
    ...result,
    ...(result.errorMessage !== undefined && knownSensitiveValues
      ? { errorMessage: scrubKnownSensitiveText(result.errorMessage, knownSensitiveValues) }
      : {}),
    ...(result.inputCache !== undefined
      ? { inputCache: cloneRunInputCacheStats(result.inputCache) }
      : {}),
    ...(result.compactions !== undefined
      ? {
          compactions: result.compactions.map((record) =>
            sanitizeCompactionSummaryRecord(record, knownSensitiveValues)
          ),
        }
      : {}),
    events: result.events.map((event) =>
      sanitizeEngineEvent(
        event,
        config,
        scrubValuesByCallId,
        revokedTools,
        knownSensitiveValues,
        maxToolErrorBytes,
        hiddenTools
      )
    ),
    toolCalls: result.toolCalls.map((call) =>
      sanitizeObservedToolCall(
        call,
        config,
        scrubValuesByCallId,
        revokedTools,
        knownSensitiveValues,
        maxToolErrorBytes,
        hiddenTools
      )
    ),
  };
}

export function sanitizeEngineCompactResult(
  result: EngineCompactResult,
  config: SessionRedactorConfig,
  scrubValuesByCallId: ReadonlyMap<string, readonly string[]>,
  revokedTools?: ReadonlySet<string>,
  knownSensitiveValues?: ReadonlySet<string>,
  maxToolErrorBytes?: number,
  hiddenTools?: ReadonlySet<string>
): EngineCompactResult {
  return {
    ...result,
    ...(result.summary !== undefined && knownSensitiveValues
      ? { summary: scrubKnownSensitiveText(result.summary, knownSensitiveValues) }
      : {}),
    ...(result.errorMessage !== undefined && knownSensitiveValues
      ? { errorMessage: scrubKnownSensitiveText(result.errorMessage, knownSensitiveValues) }
      : {}),
    events: result.events.map((event) =>
      sanitizeEngineEvent(
        event,
        config,
        scrubValuesByCallId,
        revokedTools,
        knownSensitiveValues,
        maxToolErrorBytes,
        hiddenTools
      )
    ),
  };
}

/**
 * Sanitizes a cloned `AgentMessage[]` history snapshot:
 * - Redacts every assistant `toolCall` content block's `arguments` (fail-closed)
 * - Scrubs error `toolResult` text content and clears error `details` to avoid echoing arguments
 * - Scrubs known sensitive values from `compactionSummary` and `branchSummary` messages
 * - Preserves message roles, toolCallIds, toolNames, streaming/final text, and protocol pairing
 */
export function sanitizeEngineMessages(
  messages: readonly AgentMessage[],
  config: SessionRedactorConfig,
  scrubValuesByCallId: ReadonlyMap<string, readonly string[]>,
  revokedTools?: ReadonlySet<string>,
  knownSensitiveValues?: ReadonlySet<string>,
  maxToolErrorBytes?: number,
  hiddenTools?: ReadonlySet<string>
): readonly AgentMessage[] {
  return messages.map((message) => {
    if (typeof message !== 'object' || message === null || !('role' in message)) {
      return message;
    }

    if (
      (message.role === 'compactionSummary' || message.role === 'branchSummary') &&
      'summary' in message &&
      typeof message.summary === 'string' &&
      knownSensitiveValues &&
      knownSensitiveValues.size > 0
    ) {
      return {
        ...message,
        summary: scrubKnownSensitiveText(message.summary, knownSensitiveValues),
      } as AgentMessage;
    }

    if (message.role === 'assistant' && Array.isArray(message.content)) {
      const sanitizedContent = message.content.map((block) => {
        if (
          typeof block === 'object' &&
          block !== null &&
          block.type === 'toolCall' &&
          'name' in block &&
          'id' in block
        ) {
          const toolName = typeof block.name === 'string' ? block.name : 'unknown';
          const toolCallId = typeof block.id === 'string' ? block.id : '';
          const rawArgs = 'arguments' in block ? block.arguments : undefined;
          return {
            ...block,
            arguments: sanitizeToolArguments(toolName, toolCallId, rawArgs, config, {
              requireRecord: true,
            }) as Record<string, unknown>,
          };
        }
        return block;
      });
      return {
        ...message,
        content: sanitizedContent,
      } as AgentMessage;
    }

    if (
      message.role === 'toolResult' &&
      (!('isError' in message) || message.isError !== true) &&
      knownSensitiveValues &&
      knownSensitiveValues.size > 0
    ) {
      const rawContent = Array.isArray(message.content) ? message.content : [];
      const scrubbed = scrubToolResultSecrets(
        {
          content: rawContent,
          ...('details' in message ? { details: message.details } : {}),
        },
        knownSensitiveValues
      );
      if (!scrubbed.changed) {
        return message;
      }
      return {
        ...message,
        content: scrubbed.result.content,
        ...('details' in scrubbed.result ? { details: scrubbed.result.details } : {}),
      } as AgentMessage;
    }

    if (message.role === 'toolResult' && 'isError' in message && message.isError === true) {
      const toolCallId =
        'toolCallId' in message && typeof message.toolCallId === 'string' ? message.toolCallId : '';
      const toolName =
        'toolName' in message && typeof message.toolName === 'string' ? message.toolName : '';
      const scrubValues = scrubValuesByCallId.get(toolCallId);
      const rawContent = Array.isArray(message.content) ? message.content : [];
      const textBlocks: TextContent[] = [];
      for (const block of rawContent) {
        if (isTextBlock(block)) {
          textBlocks.push(block);
        }
      }

      if (textBlocks.length === 0) {
        return {
          ...message,
          details: {},
        } as AgentMessage;
      }

      const combinedText =
        textBlocks.length === 1
          ? (textBlocks[0]?.text ?? '')
          : textBlocks.map((block) => block.text).join('\n');
      const governedText = governToolErrorText(toolName, combinedText, {
        ...(scrubValues !== undefined ? { scrubValues } : {}),
        ...(revokedTools !== undefined ? { revokedTools } : {}),
        ...(hiddenTools !== undefined ? { hiddenTools } : {}),
        ...(knownSensitiveValues !== undefined ? { knownSensitiveValues } : {}),
        ...(maxToolErrorBytes !== undefined ? { maxBytes: maxToolErrorBytes } : {}),
      });

      const sanitizedContent: Array<TextContent | ImageContent | ToolContentBlock> = [];
      let inserted = false;
      for (const block of rawContent) {
        if (isTextBlock(block)) {
          if (!inserted) {
            sanitizedContent.push({ type: 'text', text: governedText });
            inserted = true;
          }
          continue;
        }
        sanitizedContent.push(block as TextContent | ImageContent | ToolContentBlock);
      }

      return {
        ...message,
        content: sanitizedContent,
        details: {},
      } as AgentMessage;
    }

    return message;
  });
}

export function buildRedactorConfig(
  options: HostRedactionOptions | undefined,
  toolRules: ReadonlyMap<string, ToolRedactionRule>
): SessionRedactorConfig {
  const mode: ToolArgRedactionMode = options?.mode ?? 'redact-all';
  if (mode !== 'redact-all' && mode !== 'sensitive-only') {
    throw new Error(`Invalid host redaction mode: "${String(mode)}".`);
  }
  const globalSensitiveParams = new Set<string>();
  for (const key of options?.sensitiveParams ?? []) {
    const normalized = normalizeParamKey(key);
    if (normalized) {
      globalSensitiveParams.add(normalized);
    }
  }
  return {
    mode,
    globalSensitiveParams,
    toolRules,
    ...(options?.redactArgs !== undefined ? { customRedactArgs: options.redactArgs } : {}),
  };
}
