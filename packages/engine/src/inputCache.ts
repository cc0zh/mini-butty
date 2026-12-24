import type { Usage } from '@earendil-works/pi-ai';
import type { MagpieApi } from './types.js';

export type TurnInputCacheStatus = 'measured' | 'missing' | 'unknown' | 'zero_input';

export type RunInputCacheStatus = 'measured' | 'partial' | 'missing' | 'unknown' | 'zero_input';

export interface TurnInputCacheStats {
  readonly status: TurnInputCacheStatus;
  /**
   * Cached input tokens read (numerator). Present when `status === 'measured'`, or `0` when
   * `status === 'zero_input'` and upstream reported the field; undefined when missing/unknown.
   */
  readonly cacheReadTokens?: number;
  /**
   * Total input tokens = `usage.input + usage.cacheRead + usage.cacheWrite` (excludes output;
   * never double-counts `cached_tokens` or Anthropic's `cacheWrite1h` subset).
   */
  readonly totalInputTokens?: number;
  /** Non-cached, non-cache-write input tokens (`usage.input`). */
  readonly uncachedInputTokens?: number;
  /** Cache-write input tokens (`usage.cacheWrite`). */
  readonly cacheWriteTokens?: number;
  /** Input token cache hit rate in `[0, 1]` (`cacheReadTokens / totalInputTokens`), ONLY when `status === 'measured'`. */
  readonly hitRate?: number;
  /**
   * Whether the upstream provider payload explicitly included a numeric cache-read field
   * (`true`), explicitly omitted it (`false`), or could not be reliably distinguished from
   * normalized zero (`undefined`).
   */
  readonly cacheReadReported?: boolean;
}

export interface RunInputCacheStats {
  readonly status: RunInputCacheStatus;
  /** `true` iff every turn in the run is accounted for without missing/unknown cache telemetry. */
  readonly complete: boolean;
  readonly totalTurns: number;
  readonly measuredTurns: number;
  readonly missingTurns: number;
  readonly unknownTurns: number;
  readonly zeroInputTurns: number;
  /** Sum of `cacheReadTokens` across measured turns (numerator). */
  readonly cacheReadTokens?: number;
  /** Sum of `totalInputTokens` across measured turns (denominator; excludes output). */
  readonly totalInputTokens?: number;
  /** Sum of `totalInputTokens` across turns that reported input tokens without confirmed cache-read telemetry. */
  readonly unmeasuredInputTokens?: number;
  /**
   * Total-weighted input cache hit rate across the whole run (`cacheReadTokens / totalInputTokens`).
   * Populated ONLY when `status === 'measured'` (`complete === true`); never averages per-turn percentages.
   */
  readonly hitRate?: number;
  /**
   * Diagnostic total-weighted hit rate over ONLY the measured subset of turns when `status === 'partial'`.
   * Top-level `hitRate` remains `undefined` so incomplete runs are never mistaken for complete metrics.
   */
  readonly measuredOnlyHitRate?: number;
}

export interface TurnInputCacheInput {
  readonly usage?: Usage;
  /**
   * Optional explicit ground-truth signal (e.g. from Pi's public `provider_stream_event`)
   * indicating whether the upstream usage payload actually contained a numeric cache-read field.
   * When omitted and `usage.cacheRead === 0`, status becomes `'unknown'` instead of assuming `0%`.
   */
  readonly cacheReadReported?: boolean;
}

export interface ProviderStreamUsageObservation {
  readonly sawUsage: boolean;
  readonly cacheReadReported?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function sanitizeTokenCount(value: unknown): number {
  return isFiniteNonNegativeNumber(value) ? value : 0;
}

/**
 * Inspects a raw parsed provider SSE event (from Pi SDK's public `provider_stream_event`)
 * to detect whether upstream actually emitted a usage payload and whether a numeric
 * cache-read field was explicitly present (distinguishing explicit `0` from omitted).
 *
 * Matches Pi SDK 1.10.0 field mappings:
 * - `openai-completions`: `prompt_tokens_details.cached_tokens`, `prompt_cache_hit_tokens`, `cached_tokens`
 * - `openai-responses`: `response.usage.input_tokens_details.cached_tokens` on terminal events
 */
export function inspectProviderStreamUsage(
  api: MagpieApi,
  data: unknown
): ProviderStreamUsageObservation {
  if (!isRecord(data)) {
    return { sawUsage: false };
  }

  if (api === 'openai-responses') {
    const type = data.type;
    if (type !== 'response.completed' && type !== 'response.incomplete') {
      return { sawUsage: false };
    }
    const response = data.response;
    if (!isRecord(response) || !isRecord(response.usage)) {
      return { sawUsage: false };
    }
    const rawUsage = response.usage;
    const inputDetails = isRecord(rawUsage.input_tokens_details)
      ? rawUsage.input_tokens_details
      : undefined;
    const cacheReadReported = isFiniteNonNegativeNumber(inputDetails?.cached_tokens);
    return { sawUsage: true, cacheReadReported };
  }

  // openai-completions: Pi checks `chunk.usage`, then falls back to `chunk.choices[0].usage`.
  let rawUsage: Record<string, unknown> | undefined;
  if (isRecord(data.usage)) {
    rawUsage = data.usage;
  } else if (
    Array.isArray(data.choices) &&
    isRecord(data.choices[0]) &&
    isRecord(data.choices[0].usage)
  ) {
    rawUsage = data.choices[0].usage;
  }

  if (!rawUsage) {
    return { sawUsage: false };
  }

  const promptDetails = isRecord(rawUsage.prompt_tokens_details)
    ? rawUsage.prompt_tokens_details
    : undefined;
  const cacheReadReported =
    isFiniteNonNegativeNumber(promptDetails?.cached_tokens) ||
    isFiniteNonNegativeNumber(rawUsage.prompt_cache_hit_tokens) ||
    isFiniteNonNegativeNumber(rawUsage.cached_tokens);

  return { sawUsage: true, cacheReadReported };
}

/**
 * Computes single-turn input token cache hit rate from Pi SDK 1.10.0 normalized `Usage`.
 *
 * Pi SDK 1.10.0 already splits `cached_tokens` and `cache_write_tokens` out of `usage.input`
 * for both `openai-completions` and `openai-responses`, and `usage.cacheWrite1h` is a subset of
 * `usage.cacheWrite`. Therefore:
 * - Denominator (`totalInputTokens`) = `usage.input + usage.cacheRead + usage.cacheWrite` (no output, no double-counting)
 * - Numerator (`cacheReadTokens`) = `usage.cacheRead`
 */
export function computeTurnInputCacheStats(input: TurnInputCacheInput): TurnInputCacheStats {
  const { usage, cacheReadReported } = input;
  if (!usage) {
    return {
      status: 'missing',
      ...(cacheReadReported !== undefined ? { cacheReadReported } : {}),
    };
  }

  const uncachedInputTokens = sanitizeTokenCount(usage.input);
  const cacheReadTokens = sanitizeTokenCount(usage.cacheRead);
  const cacheWriteTokens = sanitizeTokenCount(usage.cacheWrite);
  // Note: `usage.cacheWrite1h` is a subset of `usage.cacheWrite` and MUST NOT be added again.
  const totalInputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;

  if (totalInputTokens <= 0) {
    return {
      status: 'zero_input',
      totalInputTokens: 0,
      uncachedInputTokens: 0,
      cacheWriteTokens: 0,
      ...(cacheReadReported === true ? { cacheReadTokens: 0 } : {}),
      ...(cacheReadReported !== undefined ? { cacheReadReported } : {}),
    };
  }

  // Any positive cacheRead proves upstream reported cache reads.
  if (cacheReadTokens > 0) {
    return {
      status: 'measured',
      cacheReadTokens,
      totalInputTokens,
      uncachedInputTokens,
      cacheWriteTokens,
      hitRate: Math.min(1, cacheReadTokens / totalInputTokens),
      cacheReadReported: true,
    };
  }

  // cacheReadTokens === 0: only report 0% when upstream explicitly reported a 0 cache-read field.
  if (cacheReadReported === true) {
    return {
      status: 'measured',
      cacheReadTokens: 0,
      totalInputTokens,
      uncachedInputTokens,
      cacheWriteTokens,
      hitRate: 0,
      cacheReadReported: true,
    };
  }

  if (cacheReadReported === false) {
    return {
      status: 'missing',
      totalInputTokens,
      uncachedInputTokens,
      cacheWriteTokens,
      cacheReadReported: false,
    };
  }

  return {
    status: 'unknown',
    totalInputTokens,
    uncachedInputTokens,
    cacheWriteTokens,
  };
}

/**
 * Aggregates per-turn input cache telemetry across a single run using total-token weighting
 * (`sum(cacheReadTokens) / sum(totalInputTokens)`), never arithmetic averaging of turn ratios.
 * Mixed turns where some turns lack cache data are explicitly marked `status: 'partial'` (`complete: false`).
 */
export function summarizeRunInputCacheStats(
  turns: readonly TurnInputCacheStats[]
): RunInputCacheStats {
  const totalTurns = turns.length;
  let measuredTurns = 0;
  let missingTurns = 0;
  let unknownTurns = 0;
  let zeroInputTurns = 0;
  let measuredCacheReadTokens = 0;
  let measuredInputTokens = 0;
  let unmeasuredInputTokens = 0;

  for (const turn of turns) {
    switch (turn.status) {
      case 'measured':
        measuredTurns += 1;
        measuredCacheReadTokens += turn.cacheReadTokens ?? 0;
        measuredInputTokens += turn.totalInputTokens ?? 0;
        break;
      case 'zero_input':
        zeroInputTurns += 1;
        break;
      case 'unknown':
        unknownTurns += 1;
        unmeasuredInputTokens += turn.totalInputTokens ?? 0;
        break;
      case 'missing':
        missingTurns += 1;
        unmeasuredInputTokens += turn.totalInputTokens ?? 0;
        break;
    }
  }

  const base = {
    totalTurns,
    measuredTurns,
    missingTurns,
    unknownTurns,
    zeroInputTurns,
  };

  if (totalTurns === 0) {
    return {
      ...base,
      status: 'missing',
      complete: false,
    };
  }

  // All non-zero-input turns are measured (and at least one turn had measurable input).
  if (measuredTurns > 0 && missingTurns === 0 && unknownTurns === 0) {
    return {
      ...base,
      status: 'measured',
      complete: true,
      cacheReadTokens: measuredCacheReadTokens,
      totalInputTokens: measuredInputTokens,
      hitRate:
        measuredInputTokens > 0 ? Math.min(1, measuredCacheReadTokens / measuredInputTokens) : 0,
    };
  }

  // Mixed turns: some turns measured, others missing/unknown -> explicitly incomplete ('partial').
  if (measuredTurns > 0 && (missingTurns > 0 || unknownTurns > 0)) {
    return {
      ...base,
      status: 'partial',
      complete: false,
      cacheReadTokens: measuredCacheReadTokens,
      totalInputTokens: measuredInputTokens,
      ...(unmeasuredInputTokens > 0 ? { unmeasuredInputTokens } : {}),
      ...(measuredInputTokens > 0
        ? { measuredOnlyHitRate: Math.min(1, measuredCacheReadTokens / measuredInputTokens) }
        : {}),
    };
  }

  // Zero measured turns.
  if (zeroInputTurns === totalTurns) {
    return {
      ...base,
      status: 'zero_input',
      complete: true,
      totalInputTokens: 0,
    };
  }

  if (unknownTurns > 0 && missingTurns === 0) {
    return {
      ...base,
      status: 'unknown',
      complete: false,
      ...(unmeasuredInputTokens > 0 ? { unmeasuredInputTokens } : {}),
    };
  }

  return {
    ...base,
    status: 'missing',
    complete: false,
    ...(unmeasuredInputTokens > 0 ? { unmeasuredInputTokens } : {}),
  };
}

/** Formats turn or run input cache telemetry into a concise human-readable label. */
export function formatInputCacheHitRate(
  stats: TurnInputCacheStats | RunInputCacheStats | undefined
): string {
  if (!stats) {
    return 'missing';
  }
  switch (stats.status) {
    case 'measured': {
      const pct = ((stats.hitRate ?? 0) * 100).toFixed(1);
      return `${pct}% (${stats.cacheReadTokens ?? 0}/${stats.totalInputTokens ?? 0})`;
    }
    case 'partial': {
      const runStats = stats as RunInputCacheStats;
      const subsetPct =
        runStats.measuredOnlyHitRate !== undefined
          ? ` [measured subset ${(runStats.measuredOnlyHitRate * 100).toFixed(1)}%]`
          : '';
      return `incomplete (${runStats.measuredTurns}/${runStats.totalTurns} turns measured)${subsetPct}`;
    }
    case 'zero_input':
      return 'n/a (0 input tokens)';
    case 'unknown':
      return 'unknown';
    case 'missing':
      return 'missing';
  }
}

export function cloneTurnInputCacheStats(stats: TurnInputCacheStats): TurnInputCacheStats {
  return { ...stats };
}

export function cloneRunInputCacheStats(stats: RunInputCacheStats): RunInputCacheStats {
  return { ...stats };
}
