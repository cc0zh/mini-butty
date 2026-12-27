export const DATA_BEGIN_TAG = '<DATA_BEGIN>';
export const DATA_END_TAG = '<DATA_END>';
export const DEFAULT_MIN_SECRET_LENGTH = 3;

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

export interface TruncateCodePointsOptions {
  /** Ellipsis suffix appended when truncated. Defaults to `'…'`. */
  readonly ellipsis?: string;
  /** When true, collapses all whitespace runs to a single space and trims first. */
  readonly collapseWhitespace?: boolean;
}

/**
 * Truncates `text` to at most `maxCodePoints` Unicode code points without splitting
 * surrogate pairs. Always obeys `countCodePoints(result) <= Math.max(0, maxCodePoints)`.
 */
export function truncateCodePoints(
  text: string,
  maxCodePoints: number,
  options?: TruncateCodePointsOptions
): string {
  const normalized = options?.collapseWhitespace ? text.replace(/\s+/gu, ' ').trim() : text;
  if (maxCodePoints <= 0) {
    return '';
  }
  const points = Array.from(normalized);
  if (points.length <= maxCodePoints) {
    return normalized;
  }
  const ellipsis = options?.ellipsis ?? '…';
  const ellipsisPoints = countCodePoints(ellipsis);
  if (ellipsisPoints === 0 || maxCodePoints <= ellipsisPoints) {
    return points.slice(0, maxCodePoints).join('');
  }
  return `${points.slice(0, maxCodePoints - ellipsisPoints).join('')}${ellipsis}`;
}

/**
 * Truncates `text` so its UTF-16 `.length` does not exceed `maxChars`,
 * never splitting UTF-16 surrogate pairs.
 */
export function fitUtf16CharsCodePointSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return '';
  }
  if (text.length <= maxChars) {
    return text;
  }
  const points = Array.from(text);
  let out = '';
  for (const cp of points) {
    if (out.length + cp.length > maxChars) {
      break;
    }
    out += cp;
  }
  return out;
}

export interface BinaryUtf8FitResult<TPayload> {
  readonly serialized: string;
  readonly payload: TPayload;
  readonly codePointCount: number;
  readonly truncated: boolean;
}

/**
 * Binary-searches the longest Unicode code-point prefix of `content` whose serialized
 * payload fits within `maxBytes` UTF-8 bytes.
 */
export function fitCodePointsToUtf8ByteBudget<TPayload>(params: {
  readonly content: string;
  readonly maxBytes: number;
  readonly buildPayload: (
    contentSlice: string,
    returnedCodePoints: number,
    truncated: boolean
  ) => TPayload;
  readonly serialize: (payload: TPayload) => string;
  readonly minCodePoints?: number;
}): BinaryUtf8FitResult<TPayload> {
  const { content, maxBytes, buildPayload, serialize } = params;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error(`Invalid maxBytes "${String(maxBytes)}": expected a positive safe integer.`);
  }
  const minCodePoints = params.minCodePoints ?? 1;
  if (!Number.isSafeInteger(minCodePoints) || minCodePoints < 0) {
    throw new Error(
      `Invalid minCodePoints "${String(minCodePoints)}": expected a non-negative safe integer.`
    );
  }

  const codePoints = Array.from(content);
  if (codePoints.length === 0) {
    const payload = buildPayload('', 0, false);
    return {
      serialized: serialize(payload),
      payload,
      codePointCount: 0,
      truncated: false,
    };
  }

  const floor = Math.min(minCodePoints, codePoints.length);
  let lo = floor;
  let hi = codePoints.length;
  let best = floor;
  let bestPayload: TPayload | undefined;
  let bestSerialized: string | undefined;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const slice = codePoints.slice(0, mid).join('');
    const candidate = buildPayload(slice, mid, mid < codePoints.length);
    const serialized = serialize(candidate);
    if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
      best = mid;
      bestPayload = candidate;
      bestSerialized = serialized;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (bestPayload !== undefined && bestSerialized !== undefined) {
    return {
      serialized: bestSerialized,
      payload: bestPayload,
      codePointCount: best,
      truncated: best < codePoints.length,
    };
  }

  const fallbackSlice = codePoints.slice(0, best).join('');
  const fallbackPayload = buildPayload(fallbackSlice, best, best < codePoints.length);
  return {
    serialized: serialize(fallbackPayload),
    payload: fallbackPayload,
    codePointCount: best,
    truncated: best < codePoints.length,
  };
}

/**
 * Collapses all ASCII control characters (including NUL, newlines, tabs, space, and DEL)
 * into single spaces and trims leading/trailing whitespace.
 */
export function collapseControlWhitespace(raw: string): string {
  let out = '';
  let prevSpace = true;
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp <= 0x20 || cp === 0x7f) {
      if (!prevSpace) {
        out += ' ';
        prevSpace = true;
      }
    } else {
      out += ch;
      prevSpace = false;
    }
  }
  return prevSpace && out.endsWith(' ') ? out.slice(0, -1) : out;
}

/**
 * Sanitizes untrusted text for safe single-line rendering inside quoted fields and
 * `<DATA_BEGIN>..<DATA_END>` prompt envelopes.
 */
export function escapeUntrustedSingleLine(raw: string, maxCodePoints: number): string {
  const collapsed = collapseControlWhitespace(raw);
  const truncated = truncateCodePoints(collapsed, maxCodePoints);
  return truncated
    .replace(/\\/gu, '\\\\')
    .replace(/"/gu, '\\"')
    .replace(/</gu, '\\u003c')
    .replace(/>/gu, '\\u003e');
}

/**
 * Serializes an untrusted payload as pretty JSON with angle brackets and Unicode line
 * separators escaped so embedded content cannot break out of prompt delimiters.
 */
export function serializeUntrustedJson(payload: unknown): string {
  return JSON.stringify(payload, null, 2)
    .replace(/</gu, '\\u003c')
    .replace(/>/gu, '\\u003e')
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029');
}

/**
 * Collects unique non-empty secret strings meeting `minLength` (default `3`).
 */
export function collectConfiguredSecrets(
  sources: readonly (string | undefined)[],
  minLength = DEFAULT_MIN_SECRET_LENGTH
): string[] {
  const out = new Set<string>();
  for (const value of sources) {
    if (typeof value === 'string' && value.length >= minLength) {
      out.add(value);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}
