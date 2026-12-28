import { DEFAULT_TOOL_OUTPUT_MAX_BYTES, type TransientContextItem } from '@mini-butty/engine';
import {
  DATA_BEGIN_TAG,
  DATA_END_TAG,
  fitCodePointsToUtf8ByteBudget,
  sliceHeadUtf8,
} from '@mini-butty/shared';

export type ContextBudgetPriority = 'required' | 'high' | 'normal' | 'optional';

export interface ContextBudgetSlotInput {
  readonly label?: string;
  readonly content: string;
  readonly priority?: ContextBudgetPriority;
}

export interface ContextBudgetTruncationRecord {
  readonly label: string;
  readonly priority: ContextBudgetPriority;
  readonly originalBytes: number;
  readonly allocatedBytes: number;
  readonly status: 'trimmed' | 'dropped';
}

export interface ContextBudgetConfig {
  /** Resolved model context window in tokens. Defaults to `DEFAULT_MODEL_CONTEXT_WINDOW` (128000). */
  readonly contextWindow?: number;
  /** UTF-8 byte length of the static system prompt sharing the model window. */
  readonly systemPromptBytes?: number;
  /** Optional explicit override for the total transient context UTF-8 byte ceiling. */
  readonly maxTransientBytes?: number;
}

export interface ContextBudgetAllocationResult {
  readonly items: readonly TransientContextItem[];
  readonly totalBudgetBytes: number;
  readonly estimatedTokenCeiling: number;
  readonly usedBytes: number;
  readonly truncations: readonly ContextBudgetTruncationRecord[];
}

export const DEFAULT_MODEL_CONTEXT_WINDOW = 128_000;

/** Conservative UTF-8 bytes-per-token factor covering mixed ASCII (~4B/tok) and CJK (~1.5-3B/tok). */
const ESTIMATED_UTF8_BYTES_PER_TOKEN = 3;
/** Fraction of post-system-prompt window allocated to transient context (leaving 75% for history + output). */
const TRANSIENT_CONTEXT_WINDOW_SHARE = 0.25;
/** Minimum transient context token ceiling so even very small models retain core authority/work state. */
const MIN_TRANSIENT_TOKEN_CEILING = 256;
/** Minimum useful UTF-8 bytes when trimming an unfenced slot before dropping it. */
const MIN_TRIMMED_SLOT_BYTES = 96;

const TRUNCATION_MARKER = '\n... [truncated]';
const TRUNCATION_MARKER_BYTES = Buffer.byteLength(TRUNCATION_MARKER, 'utf8');

const DEGRADATION_TIERS: readonly Exclude<ContextBudgetPriority, 'required'>[] = [
  'optional',
  'normal',
  'high',
];

/**
 * Known default priorities for standard runtime and secretary transient context labels.
 */
const DEFAULT_LABEL_PRIORITIES: Readonly<Record<string, ContextBudgetPriority>> = {
  'secretary-turn-authority': 'required',
  'active-session-goal': 'required',
  'goal-declaration-rules': 'required',
  'goal-no-progress-correction': 'required',
  'secretary-review-target': 'required',
  'secretary-work-index': 'high',
  'secretary-memory-context': 'normal',
  'secretary-todo-context': 'normal',
  'secretary-skills-catalog': 'optional',
  'secretary-schedule-context': 'optional',
  'secretary-trigger-context': 'optional',
};

export function resolveDefaultSlotPriority(label: string | undefined): ContextBudgetPriority {
  if (!label) {
    return 'normal';
  }
  return DEFAULT_LABEL_PRIORITIES[label] ?? 'normal';
}

/**
 * Computes a deterministic transient-context token and UTF-8 byte ceiling from the resolved
 * model `contextWindow` and system prompt size.
 */
export function resolveContextBudgetCeiling(config?: ContextBudgetConfig): {
  readonly totalBudgetBytes: number;
  readonly estimatedTokenCeiling: number;
} {
  if (
    config?.maxTransientBytes !== undefined &&
    Number.isSafeInteger(config.maxTransientBytes) &&
    config.maxTransientBytes > 0
  ) {
    return {
      totalBudgetBytes: config.maxTransientBytes,
      estimatedTokenCeiling: Math.max(
        1,
        Math.floor(config.maxTransientBytes / ESTIMATED_UTF8_BYTES_PER_TOKEN)
      ),
    };
  }

  const contextWindow =
    config?.contextWindow !== undefined &&
    Number.isFinite(config.contextWindow) &&
    config.contextWindow > 0
      ? Math.floor(config.contextWindow)
      : DEFAULT_MODEL_CONTEXT_WINDOW;

  const systemPromptBytes =
    config?.systemPromptBytes !== undefined &&
    Number.isFinite(config.systemPromptBytes) &&
    config.systemPromptBytes > 0
      ? Math.floor(config.systemPromptBytes)
      : 0;

  const systemPromptTokens = Math.ceil(systemPromptBytes / ESTIMATED_UTF8_BYTES_PER_TOKEN);
  const remainingTokens = Math.max(0, contextWindow - systemPromptTokens);
  const estimatedTokenCeiling = Math.max(
    MIN_TRANSIENT_TOKEN_CEILING,
    Math.floor(remainingTokens * TRANSIENT_CONTEXT_WINDOW_SHARE)
  );
  const totalBudgetBytes = estimatedTokenCeiling * ESTIMATED_UTF8_BYTES_PER_TOKEN;

  return { totalBudgetBytes, estimatedTokenCeiling };
}

function measureSlotBytes(label: string | undefined, content: string): number {
  const labelBytes = label ? Buffer.byteLength(`[${label}]\n`, 'utf8') : 0;
  return labelBytes + Buffer.byteLength(content, 'utf8');
}

/**
 * Truncates `content` to fit within `maxContentBytes` UTF-8 bytes on code-point boundaries.
 * If `content` contains `<DATA_BEGIN>..<DATA_END>` fences, strictly trims inside the fenced
 * body and preserves both delimiters intact. Returns `undefined` when the budget is too small
 * to keep a valid framed block or meaningful preview.
 */
function trimSlotContentPreservingFences(
  content: string,
  maxContentBytes: number
): string | undefined {
  if (maxContentBytes <= 0) {
    return undefined;
  }
  if (Buffer.byteLength(content, 'utf8') <= maxContentBytes) {
    return content;
  }

  const beginIdx = content.indexOf(DATA_BEGIN_TAG);
  const endIdx = beginIdx >= 0 ? content.lastIndexOf(DATA_END_TAG) : -1;

  if (beginIdx >= 0 && endIdx > beginIdx) {
    const preamble = content.slice(0, beginIdx);
    const bodyStart = beginIdx + DATA_BEGIN_TAG.length;
    const rawBody = content.slice(bodyStart, endIdx);
    const suffix = content.slice(endIdx + DATA_END_TAG.length);

    const trimmedBody = rawBody.replace(/^\n/u, '').replace(/\n$/u, '');
    const overhead = `${preamble}${DATA_BEGIN_TAG}\n${TRUNCATION_MARKER}\n${DATA_END_TAG}${suffix}`;
    const overheadBytes = Buffer.byteLength(overhead, 'utf8');
    const bodyBudget = maxContentBytes - overheadBytes;
    if (bodyBudget < 16) {
      return undefined;
    }
    const slicedBody = sliceHeadUtf8(trimmedBody, bodyBudget);
    const candidate = `${preamble}${DATA_BEGIN_TAG}\n${slicedBody}${TRUNCATION_MARKER}\n${DATA_END_TAG}${suffix}`;
    if (Buffer.byteLength(candidate, 'utf8') <= maxContentBytes) {
      return candidate;
    }
    return undefined;
  }

  if (maxContentBytes < MIN_TRIMMED_SLOT_BYTES) {
    return undefined;
  }
  const headBudget = maxContentBytes - TRUNCATION_MARKER_BYTES;
  if (headBudget < 16) {
    return undefined;
  }
  const sliced = sliceHeadUtf8(content, headBudget);
  return `${sliced}${TRUNCATION_MARKER}`;
}

/**
 * Allocates transient context slots under a shared `ContextBudget` ceiling with deterministic
 * priority-tier degradation (`optional` -> `normal` -> `high`, never dropping `required`),
 * preserving `<DATA_BEGIN>..<DATA_END>` untrusted framing and emitting structured truncation
 * telemetry records.
 */
export function allocateContextBudget(
  slots: readonly ContextBudgetSlotInput[],
  config?: ContextBudgetConfig
): ContextBudgetAllocationResult {
  const { totalBudgetBytes, estimatedTokenCeiling } = resolveContextBudgetCeiling(config);

  interface MutableSlot {
    readonly index: number;
    readonly label: string | undefined;
    readonly labelKey: string;
    readonly priority: ContextBudgetPriority;
    readonly originalBytes: number;
    content: string;
    currentBytes: number;
    dropped: boolean;
    trimmed: boolean;
  }

  const entries: MutableSlot[] = [];
  for (let i = 0; i < slots.length; i += 1) {
    const slot = slots[i];
    if (!slot || slot.content.trim().length === 0) {
      continue;
    }
    const priority = slot.priority ?? resolveDefaultSlotPriority(slot.label);
    const originalBytes = measureSlotBytes(slot.label, slot.content);
    entries.push({
      index: i,
      label: slot.label,
      labelKey: slot.label ?? `unnamed-slot-${i}`,
      priority,
      originalBytes,
      content: slot.content,
      currentBytes: originalBytes,
      dropped: false,
      trimmed: false,
    });
  }

  let totalBytes = entries.reduce((sum, entry) => sum + entry.currentBytes, 0);

  if (totalBytes > totalBudgetBytes) {
    let excess = totalBytes - totalBudgetBytes;

    for (const tier of DEGRADATION_TIERS) {
      if (excess <= 0) {
        break;
      }
      // Degrade later slots within the same tier first so deterministic ordering is preserved.
      const tierEntries = entries
        .filter((entry) => entry.priority === tier && !entry.dropped)
        .reverse();

      for (const entry of tierEntries) {
        if (excess <= 0) {
          break;
        }
        const labelBytes = entry.label ? Buffer.byteLength(`[${entry.label}]\n`, 'utf8') : 0;
        const targetTotalBytes = Math.max(0, entry.currentBytes - excess);
        const targetContentBytes = targetTotalBytes - labelBytes;

        const trimmed =
          targetContentBytes > 0
            ? trimSlotContentPreservingFences(entry.content, targetContentBytes)
            : undefined;

        if (trimmed !== undefined) {
          const nextBytes = measureSlotBytes(entry.label, trimmed);
          const freed = entry.currentBytes - nextBytes;
          if (freed > 0) {
            entry.content = trimmed;
            entry.currentBytes = nextBytes;
            entry.trimmed = true;
            excess -= freed;
            totalBytes -= freed;
            continue;
          }
        }

        // Could not trim meaningfully within remaining allowance -> drop the slot.
        const freed = entry.currentBytes;
        entry.dropped = true;
        entry.trimmed = false;
        entry.currentBytes = 0;
        excess -= freed;
        totalBytes -= freed;
      }
    }
  }

  const items: TransientContextItem[] = [];
  const truncations: ContextBudgetTruncationRecord[] = [];

  for (const entry of entries) {
    if (entry.dropped) {
      truncations.push({
        label: entry.labelKey,
        priority: entry.priority,
        originalBytes: entry.originalBytes,
        allocatedBytes: 0,
        status: 'dropped',
      });
      continue;
    }
    if (entry.trimmed) {
      truncations.push({
        label: entry.labelKey,
        priority: entry.priority,
        originalBytes: entry.originalBytes,
        allocatedBytes: entry.currentBytes,
        status: 'trimmed',
      });
    }
    items.push({
      ...(entry.label !== undefined ? { label: entry.label } : {}),
      content: entry.content,
    });
  }

  return {
    items,
    totalBudgetBytes,
    estimatedTokenCeiling,
    usedBytes: totalBytes,
    truncations,
  };
}

/** Minimum adaptive byte cap used when scaling down for small context windows (aligned with Engine's resolveToolOutputLimits). */
const MIN_ADAPTIVE_TOOL_OUTPUT_BYTES = 512;

/**
 * Resolves the unified UTF-8 tool output byte budget aligned with Engine's
 * `resolveToolOutputLimits` (`min(configuredMaxBytes, max(512, floor(contextWindow)))`).
 * Exported by `@mini-butty/runtime` so `@mini-butty/secretary` never duplicates adaptive
 * byte constants or imports `@mini-butty/engine` directly.
 */
export function resolveUnifiedToolOutputBudgetBytes(
  contextWindow?: number,
  configuredMaxBytes: number = DEFAULT_TOOL_OUTPUT_MAX_BYTES
): number {
  if (!Number.isSafeInteger(configuredMaxBytes) || configuredMaxBytes < 1) {
    throw new Error(
      `Invalid configuredMaxBytes "${String(configuredMaxBytes)}": expected a positive safe integer.`
    );
  }
  const effectiveWindow =
    contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0
      ? contextWindow
      : DEFAULT_MODEL_CONTEXT_WINDOW;
  const windowCapBytes = Math.max(MIN_ADAPTIVE_TOOL_OUTPUT_BYTES, Math.floor(effectiveWindow));
  return Math.min(configuredMaxBytes, windowCapBytes);
}

export interface StructuredJsonItemsFitResult<TPayload> {
  readonly payload: TPayload;
  readonly serialized: string;
  readonly returnedCount: number;
  readonly totalCount: number;
  readonly truncated: boolean;
  readonly outputBytes: number;
  readonly budgetBytes: number;
}

/**
 * Binary-searches the longest prefix of `items` whose serialized JSON payload fits within
 * `maxBytes` UTF-8 bytes, guaranteeing valid UTF-8-bounded JSON on heavy ASCII and CJK payloads.
 */
export function fitStructuredJsonItemsToUtf8Budget<TItem, TPayload>(params: {
  readonly items: readonly TItem[];
  readonly maxBytes: number;
  readonly buildPayload: (
    includedItems: readonly TItem[],
    truncated: boolean,
    omittedCount: number
  ) => TPayload;
  readonly serialize: (payload: TPayload) => string;
}): StructuredJsonItemsFitResult<TPayload> {
  const { items, maxBytes, buildPayload, serialize } = params;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error(`Invalid maxBytes "${String(maxBytes)}": expected a positive safe integer.`);
  }

  const fullPayload = buildPayload(items, false, 0);
  const fullSerialized = serialize(fullPayload);
  const fullBytes = Buffer.byteLength(fullSerialized, 'utf8');
  if (fullBytes <= maxBytes) {
    return {
      payload: fullPayload,
      serialized: fullSerialized,
      returnedCount: items.length,
      totalCount: items.length,
      truncated: false,
      outputBytes: fullBytes,
      budgetBytes: maxBytes,
    };
  }

  let lo = 0;
  let hi = items.length - 1;
  let bestCount = 0;
  let bestPayload: TPayload | undefined;
  let bestSerialized: string | undefined;
  let bestBytes = 0;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const slice = items.slice(0, mid);
    const omitted = items.length - mid;
    const candidate = buildPayload(slice, omitted > 0, omitted);
    const serialized = serialize(candidate);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes <= maxBytes) {
      bestCount = mid;
      bestPayload = candidate;
      bestSerialized = serialized;
      bestBytes = bytes;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (bestPayload !== undefined && bestSerialized !== undefined) {
    return {
      payload: bestPayload,
      serialized: bestSerialized,
      returnedCount: bestCount,
      totalCount: items.length,
      truncated: bestCount < items.length,
      outputBytes: bestBytes,
      budgetBytes: maxBytes,
    };
  }

  const emptyPayload = buildPayload([], items.length > 0, items.length);
  const emptySerialized = serialize(emptyPayload);
  return {
    payload: emptyPayload,
    serialized: emptySerialized,
    returnedCount: 0,
    totalCount: items.length,
    truncated: items.length > 0,
    outputBytes: Buffer.byteLength(emptySerialized, 'utf8'),
    budgetBytes: maxBytes,
  };
}

export { fitCodePointsToUtf8ByteBudget };
