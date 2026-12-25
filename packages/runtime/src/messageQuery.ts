import { createHash } from 'node:crypto';
import type {
  PersistedAssistantEntryLookupResult,
  PersistedVisibleMessageRecord,
} from '@mini-butty/engine';
import { RuntimeError } from './errors.js';
import type {
  ExecutionUnavailableEntry,
  ReadExecutionMessagesOptions,
  ReadExecutionMessagesResult,
  ReadSessionMessageOptions,
  ReadSessionMessagesOptions,
  RuntimeExecutionTrace,
  RuntimeSessionMessageChunk,
  RuntimeSessionMessageItem,
  RuntimeSessionMessagesPage,
} from './types.js';

export const DEFAULT_MESSAGE_LIST_LIMIT = 6;
export const MAX_MESSAGE_LIST_LIMIT = 20;
export const DEFAULT_MESSAGE_PREVIEW_MAX_CHARS = 2_000;
export const MAX_MESSAGE_PREVIEW_MAX_CHARS = 20_000;
export const DEFAULT_MESSAGE_PAGE_MAX_CHARS = 16_000;
export const MAX_MESSAGE_PAGE_MAX_CHARS = 64_000;
export const DEFAULT_SINGLE_MESSAGE_MAX_CHARS = 20_000;
export const MAX_SINGLE_MESSAGE_MAX_CHARS = 30_000;

export interface ParsedMessagesQuery {
  readonly limit: number;
  readonly beforeEntryId?: string;
  readonly previewMaxChars: number;
  readonly pageMaxChars: number;
}

export interface ParsedSingleMessageQuery {
  readonly entryId: string;
  readonly offset: number;
  readonly maxChars: number;
}

function validateBoundedPositiveInt(
  name: string,
  raw: number | undefined,
  defaultValue: number,
  maxValue: number
): number {
  if (raw === undefined) {
    return defaultValue;
  }
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1 || raw > maxValue) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Invalid ${name} "${String(raw)}": expected an integer between 1 and ${maxValue}.`
    );
  }
  return raw;
}

function validateNonNegativeInt(
  name: string,
  raw: number | undefined,
  defaultValue: number
): number {
  if (raw === undefined) {
    return defaultValue;
  }
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Invalid ${name} "${String(raw)}": expected a non-negative safe integer.`
    );
  }
  return raw;
}

function validateEntryId(name: string, raw: string): string {
  if (
    typeof raw !== 'string' ||
    raw.includes('\0') ||
    raw.trim().length === 0 ||
    raw.trim() !== raw
  ) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Invalid ${name}: expected a non-empty entryId string without leading/trailing whitespace or NUL bytes.`
    );
  }
  return raw;
}

export function parseReadSessionMessagesQuery(
  options: ReadSessionMessagesOptions
): ParsedMessagesQuery {
  if (!options || typeof options !== 'object') {
    throw new RuntimeError('INVALID_CONFIG', 'readSessionMessages options object is required.');
  }
  const limit = validateBoundedPositiveInt(
    'limit',
    options.limit,
    DEFAULT_MESSAGE_LIST_LIMIT,
    MAX_MESSAGE_LIST_LIMIT
  );
  const previewMaxChars = validateBoundedPositiveInt(
    'previewMaxChars',
    options.previewMaxChars,
    DEFAULT_MESSAGE_PREVIEW_MAX_CHARS,
    MAX_MESSAGE_PREVIEW_MAX_CHARS
  );
  const pageMaxChars = validateBoundedPositiveInt(
    'pageMaxChars',
    options.pageMaxChars,
    DEFAULT_MESSAGE_PAGE_MAX_CHARS,
    MAX_MESSAGE_PAGE_MAX_CHARS
  );
  const beforeEntryId =
    options.beforeEntryId !== undefined
      ? validateEntryId('beforeEntryId', options.beforeEntryId)
      : undefined;

  return {
    limit,
    ...(beforeEntryId !== undefined ? { beforeEntryId } : {}),
    previewMaxChars,
    pageMaxChars,
  };
}

export function parseReadSessionMessageQuery(
  options: ReadSessionMessageOptions
): ParsedSingleMessageQuery {
  if (!options || typeof options !== 'object') {
    throw new RuntimeError('INVALID_CONFIG', 'readSessionMessage options object is required.');
  }
  const entryId = validateEntryId('entryId', options.entryId);
  const offset = validateNonNegativeInt('offset', options.offset, 0);
  const maxChars = validateBoundedPositiveInt(
    'maxChars',
    options.maxChars,
    DEFAULT_SINGLE_MESSAGE_MAX_CHARS,
    MAX_SINGLE_MESSAGE_MAX_CHARS
  );
  return {
    entryId,
    offset,
    maxChars,
  };
}

/**
 * Counts Unicode code points in `text` without splitting UTF-16 surrogate pairs.
 */
export function countCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    i += cp !== undefined && cp > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}

/**
 * Slices up to `maxCodePoints` Unicode code points starting at `startCodePoint`,
 * preserving surrogate pairs and returning exact code-point counts taken.
 */
export function sliceCodePoints(
  text: string,
  startCodePoint: number,
  maxCodePoints: number
): { readonly text: string; readonly taken: number; readonly hasMore: boolean } {
  let i = 0;
  let cpIndex = 0;
  while (i < text.length && cpIndex < startCodePoint) {
    const cp = text.codePointAt(i);
    i += cp !== undefined && cp > 0xffff ? 2 : 1;
    cpIndex += 1;
  }
  const utf16Start = i;
  let taken = 0;
  while (i < text.length && taken < maxCodePoints) {
    const cp = text.codePointAt(i);
    i += cp !== undefined && cp > 0xffff ? 2 : 1;
    taken += 1;
  }
  return {
    text: text.slice(utf16Start, i),
    taken,
    hasMore: i < text.length,
  };
}

export function computeContentHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function buildSessionMessagesPage(params: {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly records: readonly PersistedVisibleMessageRecord[];
  readonly query: ParsedMessagesQuery;
}): RuntimeSessionMessagesPage {
  const { sessionId, projectId, workspace, records, query } = params;

  let endExclusive = records.length;
  if (query.beforeEntryId !== undefined) {
    const anchorIndex = records.findIndex((item) => item.entryId === query.beforeEntryId);
    if (anchorIndex < 0) {
      throw new RuntimeError(
        'INVALID_CURSOR',
        `Anchor beforeEntryId "${query.beforeEntryId}" is not visible on the current active branch of session "${sessionId}".`
      );
    }
    endExclusive = anchorIndex;
  }

  const selected: RuntimeSessionMessageItem[] = [];
  let usedChars = 0;

  for (let idx = endExclusive - 1; idx >= 0 && selected.length < query.limit; idx -= 1) {
    const record = records[idx];
    if (!record) {
      continue;
    }
    const totalChars = countCodePoints(record.text);
    const contentHash = computeContentHash(record.text);

    if (selected.length === 0) {
      // Always include at least one candidate when endExclusive > 0, bounded by both
      // previewMaxChars and pageMaxChars (>= 1), guaranteeing forward pagination progress.
      const itemLimit = Math.max(1, Math.min(query.previewMaxChars, query.pageMaxChars));
      const sliced = sliceCodePoints(record.text, 0, itemLimit);
      usedChars += sliced.taken;
      selected.push(
        Object.freeze({
          entryId: record.entryId,
          role: record.role,
          ...(record.timestamp !== undefined ? { timestamp: record.timestamp } : {}),
          text: sliced.text,
          totalChars,
          truncated: sliced.taken < totalChars,
          contentHash,
        })
      );
      continue;
    }

    const remainingBudget = query.pageMaxChars - usedChars;
    const neededChars = Math.min(totalChars, query.previewMaxChars);
    if (neededChars > remainingBudget) {
      break;
    }

    const sliced = sliceCodePoints(record.text, 0, query.previewMaxChars);
    usedChars += sliced.taken;
    selected.push(
      Object.freeze({
        entryId: record.entryId,
        role: record.role,
        ...(record.timestamp !== undefined ? { timestamp: record.timestamp } : {}),
        text: sliced.text,
        totalChars,
        truncated: sliced.taken < totalChars,
        contentHash,
      })
    );
  }

  selected.reverse();
  const oldestIndex = selected.length > 0 ? endExclusive - selected.length : -1;
  const hasMore = oldestIndex > 0;
  const nextBeforeEntryId = hasMore && selected[0] ? selected[0].entryId : undefined;

  return Object.freeze({
    sessionId,
    projectId,
    workspace,
    offsetUnit: 'codePoint' as const,
    items: Object.freeze(selected),
    hasMore,
    ...(nextBeforeEntryId !== undefined ? { nextBeforeEntryId } : {}),
  });
}

export function buildSessionMessageChunk(params: {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly records: readonly PersistedVisibleMessageRecord[];
  readonly query: ParsedSingleMessageQuery;
}): RuntimeSessionMessageChunk {
  const { sessionId, projectId, workspace, records, query } = params;

  const record = records.find((item) => item.entryId === query.entryId);
  if (!record) {
    throw new RuntimeError(
      'MESSAGE_NOT_FOUND',
      `Message entry "${query.entryId}" is not visible on the current active branch of session "${sessionId}".`
    );
  }

  const totalChars = countCodePoints(record.text);
  const contentHash = computeContentHash(record.text);
  const sliced = sliceCodePoints(record.text, query.offset, query.maxChars);
  const hasMore = query.offset + sliced.taken < totalChars;
  const nextOffset = hasMore ? query.offset + sliced.taken : undefined;
  const truncated = query.offset > 0 || hasMore;

  return Object.freeze({
    sessionId,
    projectId,
    workspace,
    entryId: record.entryId,
    role: record.role,
    ...(record.timestamp !== undefined ? { timestamp: record.timestamp } : {}),
    offsetUnit: 'codePoint' as const,
    offset: query.offset,
    text: sliced.text,
    returnedChars: sliced.taken,
    totalChars,
    truncated,
    hasMore,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    contentHash,
  });
}

export interface ParsedExecutionMessagesQuery {
  readonly previewMaxChars: number;
  readonly pageMaxChars: number;
}

export function parseReadExecutionMessagesQuery(
  options: ReadExecutionMessagesOptions
): ParsedExecutionMessagesQuery {
  if (!options || typeof options !== 'object') {
    throw new RuntimeError('INVALID_CONFIG', 'readExecutionMessages options object is required.');
  }
  return {
    previewMaxChars: validateBoundedPositiveInt(
      'previewMaxChars',
      options.previewMaxChars,
      DEFAULT_MESSAGE_PREVIEW_MAX_CHARS,
      MAX_MESSAGE_PREVIEW_MAX_CHARS
    ),
    pageMaxChars: validateBoundedPositiveInt(
      'pageMaxChars',
      options.pageMaxChars,
      DEFAULT_MESSAGE_PAGE_MAX_CHARS,
      MAX_MESSAGE_PAGE_MAX_CHARS
    ),
  };
}

export function buildResolvedExecutionMessagesResult(params: {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly trace: RuntimeExecutionTrace;
  readonly lookups: readonly PersistedAssistantEntryLookupResult[];
  readonly query: ParsedExecutionMessagesQuery;
}): ReadExecutionMessagesResult {
  const { sessionId, projectId, workspace, trace, lookups, query } = params;
  const items: RuntimeSessionMessageItem[] = [];
  const unavailableEntries: ExecutionUnavailableEntry[] = [];
  let usedChars = 0;

  for (const entry of lookups) {
    if (entry.status !== 'visible' || entry.text === undefined) {
      unavailableEntries.push(
        Object.freeze({
          entryId: entry.entryId,
          reason: entry.status === 'visible' ? 'not_visible_assistant' : entry.status,
        })
      );
      continue;
    }

    const totalChars = countCodePoints(entry.text);
    const contentHash = computeContentHash(entry.text);
    const remainingBudget = query.pageMaxChars - usedChars;
    if (items.length > 0 && remainingBudget <= 0) {
      break;
    }
    const cap =
      items.length === 0
        ? Math.max(1, Math.min(query.previewMaxChars, query.pageMaxChars))
        : Math.min(query.previewMaxChars, remainingBudget);
    const sliced = sliceCodePoints(entry.text, 0, cap);
    usedChars += sliced.taken;
    items.push(
      Object.freeze({
        entryId: entry.entryId,
        role: 'assistant',
        ...(entry.timestamp !== undefined ? { timestamp: entry.timestamp } : {}),
        text: sliced.text,
        totalChars,
        truncated: sliced.taken < totalChars,
        contentHash,
      })
    );
  }

  return Object.freeze({
    status: 'resolved' as const,
    sessionId,
    projectId,
    workspace,
    offsetUnit: 'codePoint' as const,
    trace,
    items: Object.freeze(items),
    unavailableEntries: Object.freeze(unavailableEntries),
  });
}
