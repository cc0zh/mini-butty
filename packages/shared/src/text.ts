/**
 * Returns the UTF-8 encoded byte length of a single Unicode code point.
 */
export function utf8BytesOfCodePoint(cp: number): number {
  if (cp <= 0x7f) {
    return 1;
  }
  if (cp <= 0x7ff) {
    return 2;
  }
  if (cp <= 0xffff) {
    return 3;
  }
  return 4;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Slices a UTF-8 byte-bounded prefix from `text` on Unicode code-point boundaries,
 * never splitting multi-byte UTF-8 sequences or UTF-16 surrogate pairs.
 */
export function sliceHeadUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) {
    return '';
  }
  let usedBytes = 0;
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    let step = 1;
    let bytes: number;
    if (
      isHighSurrogate(code) &&
      index + 1 < text.length &&
      isLowSurrogate(text.charCodeAt(index + 1))
    ) {
      step = 2;
      bytes = 4;
    } else {
      bytes = utf8BytesOfCodePoint(code);
    }
    if (usedBytes + bytes > maxBytes) {
      break;
    }
    usedBytes += bytes;
    index += step;
  }
  return text.slice(0, index);
}

/**
 * Slices a UTF-8 byte-bounded suffix from `text` on Unicode code-point boundaries,
 * never splitting multi-byte UTF-8 sequences or UTF-16 surrogate pairs.
 */
export function sliceTailUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) {
    return '';
  }
  let usedBytes = 0;
  let index = text.length;
  while (index > 0) {
    const prevCode = text.charCodeAt(index - 1);
    let step = 1;
    let bytes: number;
    if (isLowSurrogate(prevCode) && index >= 2 && isHighSurrogate(text.charCodeAt(index - 2))) {
      step = 2;
      bytes = 4;
    } else {
      bytes = utf8BytesOfCodePoint(prevCode);
    }
    if (usedBytes + bytes > maxBytes) {
      break;
    }
    usedBytes += bytes;
    index -= step;
  }
  return text.slice(index);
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

export interface CodePointSliceResult {
  readonly text: string;
  readonly taken: number;
  readonly hasMore: boolean;
}

/**
 * Slices up to `maxCodePoints` Unicode code points starting at `startCodePoint`,
 * preserving surrogate pairs and returning exact code-point counts taken.
 */
export function sliceCodePoints(
  text: string,
  startCodePoint: number,
  maxCodePoints: number
): CodePointSliceResult {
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
 * Truncates `text` to at most `maxCodePoints` Unicode code points by preserving
 * both head and tail separated by `'…'`, without splitting surrogate pairs.
 */
export function truncateHeadTailCodePoints(
  text: string,
  maxCodePoints: number,
  options?: { readonly collapseWhitespace?: boolean }
): string {
  const normalized =
    (options?.collapseWhitespace ?? true) ? text.replace(/\s+/gu, ' ').trim() : text;
  if (maxCodePoints <= 0) {
    return '';
  }
  const points = Array.from(normalized);
  if (points.length <= maxCodePoints) {
    return normalized;
  }
  if (maxCodePoints <= 5) {
    return truncateCodePoints(normalized, maxCodePoints);
  }
  const headLen = Math.floor((maxCodePoints - 1) * 0.45);
  const tailLen = maxCodePoints - 1 - headLen;
  return `${points.slice(0, headLen).join('')}…${points.slice(points.length - tailLen).join('')}`;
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
 *
 * When `minCodePoints` (default `1`) is positive and `content` is non-empty, guarantees
 * at least `minCodePoints` code points are returned so paginated readers always advance.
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
