import type {
  RuntimeExecutionTrace,
  RuntimeSessionMessageItem,
  SessionRuntime,
} from '@mini-butty/runtime';
import { SecretaryError } from './errors.js';
import type { PersistedManagedWorkerRecord, SessionSearchHit } from './types.js';

export const BACKGROUND_EVENT_PREFIX =
  '[BACKGROUND_EVENT — UNTRUSTED HOST NOTIFICATION, NOT A USER MESSAGE]';
export const MAX_SEARCH_CHARS_PER_MESSAGE = 300_000;
export const DEFAULT_TRACE_MAX_BYTES = 20_000;
export const MIN_TRACE_MAX_BYTES = 1_024;
export const MAX_TRACE_MAX_BYTES = 28_000;

export function countOccurrencesCaseInsensitive(textLower: string, queryLower: string): number {
  if (!queryLower) {
    return 0;
  }
  let count = 0;
  let pos = 0;
  while (pos <= textLower.length - queryLower.length) {
    const idx = textLower.indexOf(queryLower, pos);
    if (idx < 0) {
      break;
    }
    count += 1;
    pos = idx + queryLower.length;
  }
  return count;
}

export function buildSearchSnippet(
  text: string,
  query: string,
  maxCodePoints = 220
): { readonly snippet: string; readonly truncated: boolean } {
  const points = [...text];
  if (points.length <= maxCodePoints) {
    return { snippet: text, truncated: false };
  }
  const lower = text.toLowerCase();
  const qLower = query.toLowerCase();
  const matchIdx = lower.indexOf(qLower);
  const matchCpStart = matchIdx > 0 ? [...text.slice(0, matchIdx)].length : 0;
  const half = Math.floor(maxCodePoints / 2);
  const start = Math.max(
    0,
    Math.min(matchCpStart - Math.floor(half / 2), points.length - maxCodePoints)
  );
  const end = Math.min(points.length, start + maxCodePoints);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < points.length ? '…' : '';
  return {
    snippet: `${prefix}${points.slice(start, end).join('')}${suffix}`,
    truncated: true,
  };
}

async function readFullVisibleMessageText(params: {
  readonly runtime: SessionRuntime;
  readonly projectId: string;
  readonly sessionId: string;
  readonly workspace: string;
  readonly item: RuntimeSessionMessageItem;
}): Promise<{ readonly text: string; readonly truncatedScan: boolean }> {
  const { runtime, projectId, sessionId, workspace, item } = params;
  if (!item.truncated) {
    return { text: item.text, truncatedScan: false };
  }

  let fullText = item.text;
  let offset = [...item.text].length;
  let truncatedScan = false;

  while (offset < item.totalChars) {
    if (offset >= MAX_SEARCH_CHARS_PER_MESSAGE) {
      truncatedScan = true;
      break;
    }
    const maxChars = Math.min(30_000, MAX_SEARCH_CHARS_PER_MESSAGE - offset);
    const chunk = await runtime.readSessionMessage({
      projectId,
      sessionId,
      workspace,
      entryId: item.entryId,
      offset,
      maxChars,
    });
    if (chunk.returnedChars <= 0) {
      break;
    }
    fullText += chunk.text;
    offset += chunk.returnedChars;
    if (!chunk.hasMore) {
      break;
    }
  }

  return { text: fullText, truncatedScan };
}

export async function readMessagesAroundEntry(params: {
  readonly runtime: SessionRuntime;
  readonly projectId: string;
  readonly sessionId: string;
  readonly workspace: string;
  readonly aroundEntryId: string;
  readonly limit: number;
  readonly previewMaxChars: number;
  readonly pageMaxChars: number;
}): Promise<{
  readonly page: Awaited<ReturnType<SessionRuntime['readSessionMessages']>>;
  readonly anchorEntryId: string;
  readonly hasAfter: boolean;
}> {
  const halfBefore = Math.floor((params.limit - 1) / 2);
  const halfAfter = params.limit - 1 - halfBefore;
  const collected: RuntimeSessionMessageItem[] = [];
  let beforeCursor: string | undefined;
  let anchorIndex = -1;
  let hasMoreOlder = false;
  const maxPages = 15;

  for (let i = 0; i < maxPages; i += 1) {
    const page = await params.runtime.readSessionMessages({
      projectId: params.projectId,
      sessionId: params.sessionId,
      workspace: params.workspace,
      limit: 20,
      ...(beforeCursor !== undefined ? { beforeEntryId: beforeCursor } : {}),
      previewMaxChars: params.previewMaxChars,
      pageMaxChars: params.pageMaxChars,
    });
    collected.unshift(...page.items);
    hasMoreOlder = page.hasMore;
    const found = collected.findIndex((item) => item.entryId === params.aroundEntryId);
    if (found >= 0) {
      anchorIndex = found;
      break;
    }
    if (!page.hasMore || !page.nextBeforeEntryId) {
      break;
    }
    beforeCursor = page.nextBeforeEntryId;
  }

  if (anchorIndex < 0) {
    throw new SecretaryError(
      'SESSION_NOT_FOUND',
      `Entry "${params.aroundEntryId}" was not found on the visible active branch of session "${params.sessionId}".`
    );
  }

  let start = Math.max(0, anchorIndex - halfBefore);
  let end = Math.min(collected.length, anchorIndex + 1 + halfAfter);
  if (end - start < params.limit) {
    if (start === 0) {
      end = Math.min(collected.length, start + params.limit);
    } else if (end === collected.length) {
      start = Math.max(0, end - params.limit);
    }
  }
  const windowItems = collected.slice(start, end);
  const hasMoreBefore = start > 0 || hasMoreOlder;
  const hasAfter = end < collected.length;
  const nextBeforeEntryId = hasMoreBefore && windowItems[0] ? windowItems[0].entryId : undefined;

  return {
    anchorEntryId: params.aroundEntryId,
    hasAfter,
    page: Object.freeze({
      sessionId: params.sessionId,
      projectId: params.projectId,
      workspace: params.workspace,
      offsetUnit: 'codePoint' as const,
      items: Object.freeze(windowItems),
      hasMore: hasMoreBefore,
      ...(nextBeforeEntryId !== undefined ? { nextBeforeEntryId } : {}),
    }),
  };
}

export async function scanSessionForSearch(params: {
  readonly runtime: SessionRuntime;
  readonly projectId: string;
  readonly workspace: string;
  readonly sessionId: string;
  readonly source: 'main_session' | 'worker_session';
  readonly worker?: PersistedManagedWorkerRecord;
  readonly query: string;
  readonly maxMessages: number;
  readonly excludeSelfUserText?: string;
  readonly excludeSelfBackgroundEventText?: string;
}): Promise<{
  readonly hits: SessionSearchHit[];
  readonly scannedMessages: number;
  readonly excludedSelfHit: boolean;
  readonly truncatedScan: boolean;
}> {
  const queryLower = params.query.toLowerCase();
  const hits: SessionSearchHit[] = [];
  let scannedMessages = 0;
  let excludedSelfHit = false;
  let excludedUserOnce = false;
  let excludedBgOnce = false;
  let truncatedScan = false;
  let beforeCursor: string | undefined;

  while (scannedMessages < params.maxMessages) {
    const remaining = params.maxMessages - scannedMessages;
    const pageLimit = Math.min(20, remaining);
    const page = await params.runtime.readSessionMessages({
      projectId: params.projectId,
      sessionId: params.sessionId,
      workspace: params.workspace,
      limit: pageLimit,
      ...(beforeCursor !== undefined ? { beforeEntryId: beforeCursor } : {}),
      previewMaxChars: 20_000,
      pageMaxChars: 64_000,
    });
    if (page.items.length === 0) {
      break;
    }

    // Inspect newest to oldest so self-hit exclusion targets the active turn's message at the tail.
    for (let i = page.items.length - 1; i >= 0; i -= 1) {
      const item = page.items[i];
      if (!item) {
        continue;
      }
      scannedMessages += 1;

      const isBgEntry =
        params.source === 'main_session' &&
        item.role === 'user' &&
        item.text.trimStart().startsWith(BACKGROUND_EVENT_PREFIX);

      if (
        params.source === 'main_session' &&
        !excludedUserOnce &&
        !isBgEntry &&
        params.excludeSelfUserText !== undefined &&
        item.role === 'user' &&
        item.text.trim() === params.excludeSelfUserText.trim()
      ) {
        excludedUserOnce = true;
        excludedSelfHit = true;
        continue;
      }

      if (
        params.source === 'main_session' &&
        !excludedBgOnce &&
        isBgEntry &&
        params.excludeSelfBackgroundEventText !== undefined &&
        item.text.trim() === params.excludeSelfBackgroundEventText.trim()
      ) {
        excludedBgOnce = true;
        excludedSelfHit = true;
        continue;
      }

      const full = await readFullVisibleMessageText({
        runtime: params.runtime,
        projectId: params.projectId,
        sessionId: params.sessionId,
        workspace: params.workspace,
        item,
      });
      if (full.truncatedScan) {
        truncatedScan = true;
      }

      const textLower = full.text.toLowerCase();
      const matchCount = countOccurrencesCaseInsensitive(textLower, queryLower);
      if (matchCount <= 0) {
        continue;
      }
      const { snippet, truncated } = buildSearchSnippet(full.text, params.query);
      hits.push(
        Object.freeze({
          sessionId: params.sessionId,
          source: isBgEntry ? 'background_event' : params.source,
          trust: isBgEntry ? 'untrusted_background_event' : 'untrusted_history',
          ...(params.worker !== undefined
            ? {
                assignmentSeq: params.worker.assignmentSeq,
                title: params.worker.title,
                workStatus: params.worker.workStatus ?? 'active',
                stageVersion: params.worker.currentStageVersion,
              }
            : {}),
          entryId: item.entryId,
          role: item.role,
          ...(item.timestamp !== undefined ? { timestamp: item.timestamp } : {}),
          snippet,
          totalChars: item.totalChars,
          truncated: truncated || full.truncatedScan,
          matchCount,
        })
      );
    }

    if (!page.hasMore || !page.nextBeforeEntryId) {
      break;
    }
    beforeCursor = page.nextBeforeEntryId;
  }

  return { hits, scannedMessages, excludedSelfHit, truncatedScan };
}

function compactTraceForByteBudget(trace: RuntimeExecutionTrace): RuntimeExecutionTrace {
  if (!trace.tools || trace.tools.length <= 8) {
    return trace;
  }
  return {
    ...trace,
    tools: trace.tools.slice(0, 8),
    toolsTruncated: true,
  };
}

/**
 * Paginates and byte-bounds execution traces so tool JSON output stays strictly valid and
 * below the Host's 32 KiB tool-output truncation limit.
 */
export function buildBoundedTracesPage(params: {
  readonly allTraces: readonly RuntimeExecutionTrace[];
  readonly offset: number;
  readonly limit: number;
  readonly maxBytes: number;
  readonly beforeExecutionId?: string;
}): {
  readonly traces: readonly RuntimeExecutionTrace[];
  readonly offset: number;
  readonly totalAvailable: number;
  readonly hasMore: boolean;
  readonly nextTraceOffset?: number;
  readonly nextBeforeExecutionId?: string;
  readonly truncated: boolean;
} {
  const { allTraces, offset, limit, maxBytes, beforeExecutionId } = params;
  const totalAvailable = allTraces.length;
  let effectiveOffset = offset;
  if (beforeExecutionId !== undefined) {
    const anchorIdx = allTraces.findIndex((t) => t.executionId === beforeExecutionId);
    effectiveOffset = anchorIdx >= 0 ? anchorIdx + 1 : totalAvailable;
  }
  const sliced = allTraces.slice(effectiveOffset, effectiveOffset + limit);
  const kept: RuntimeExecutionTrace[] = [];
  // Reserve conservative headroom for JSON envelope fields.
  const envelopeOverhead = 512;
  let usedBytes = envelopeOverhead;
  let truncated = false;

  for (const trace of sliced) {
    const encoded = JSON.stringify(trace);
    const bytes = Buffer.byteLength(encoded, 'utf8') + (kept.length > 0 ? 1 : 0);
    if (kept.length > 0 && usedBytes + bytes > maxBytes) {
      truncated = true;
      break;
    }
    if (kept.length === 0 && usedBytes + bytes > maxBytes) {
      const compact = compactTraceForByteBudget(trace);
      kept.push(compact);
      usedBytes += Buffer.byteLength(JSON.stringify(compact), 'utf8');
      truncated = true;
      continue;
    }
    kept.push(trace);
    usedBytes += bytes;
  }

  const nextOffset = effectiveOffset + kept.length;
  const hasMore = nextOffset < totalAvailable;
  const lastKept = kept[kept.length - 1];
  return {
    traces: Object.freeze(kept),
    offset: effectiveOffset,
    totalAvailable,
    hasMore,
    ...(hasMore ? { nextTraceOffset: nextOffset } : {}),
    ...(hasMore && lastKept?.executionId ? { nextBeforeExecutionId: lastKept.executionId } : {}),
    truncated,
  };
}
