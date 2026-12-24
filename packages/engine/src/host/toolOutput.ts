import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import type { HostToolOutputOptions } from './types.js';

/** Default UTF-8 byte budget for a single Host custom tool result (32 KiB). */
export const DEFAULT_TOOL_OUTPUT_MAX_BYTES = 32 * 1024;

/** Minimum adaptive byte cap used when scaling down for small context windows. */
const MIN_ADAPTIVE_TOOL_OUTPUT_BYTES = 512;

export interface ResolvedToolOutputLimits {
  readonly configuredMaxBytes: number;
  readonly effectiveMaxBytes: number;
  readonly adaptToContextWindow: boolean;
}

export interface ToolTextTruncationResult {
  readonly text: string;
  readonly truncated: boolean;
  readonly originalBytes: number;
  readonly outputBytes: number;
  readonly omittedBytes: number;
  readonly limitBytes: number;
}

export interface ToolContentBlock {
  readonly type: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

export interface ToolResultLike {
  readonly content: readonly (TextContent | ImageContent | ToolContentBlock)[];
  readonly details?: unknown;
}

function utf8BytesOfCodePoint(cp: number): number {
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
 * Resolves effective tool output UTF-8 byte limit from configuration and model context window.
 *
 * Small-window heuristic: when `adaptToContextWindow` is enabled (default `true`), caps the
 * effective limit to `max(512, floor(contextWindow))` bytes (~25% of contextWindow for ASCII,
 * ~33% for 3-byte UTF-8 CJK) so a single tool output does not immediately swamp a small window.
 * For standard windows (>= 32768 tokens), the default 32 KiB budget is preserved unchanged.
 */
export function resolveToolOutputLimits(
  options: HostToolOutputOptions | undefined,
  contextWindow: number
): ResolvedToolOutputLimits {
  const configuredMaxBytes = options?.maxBytes ?? DEFAULT_TOOL_OUTPUT_MAX_BYTES;
  if (!Number.isSafeInteger(configuredMaxBytes) || configuredMaxBytes < 1) {
    throw new Error(
      `Invalid toolOutput.maxBytes "${String(options?.maxBytes)}": expected a positive safe integer.`
    );
  }
  const adaptToContextWindow = options?.adaptToContextWindow ?? true;
  if (!adaptToContextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return {
      configuredMaxBytes,
      effectiveMaxBytes: configuredMaxBytes,
      adaptToContextWindow,
    };
  }
  const windowCapBytes = Math.max(MIN_ADAPTIVE_TOOL_OUTPUT_BYTES, Math.floor(contextWindow));
  return {
    configuredMaxBytes,
    effectiveMaxBytes: Math.min(configuredMaxBytes, windowCapBytes),
    adaptToContextWindow,
  };
}

function buildOmissionNotice(
  omittedBytes: number,
  originalBytes: number,
  limitBytes: number,
  compact: boolean
): string {
  if (compact) {
    return `\n[... truncated: omitted ${omittedBytes}B/${originalBytes}B (limit ${limitBytes}B); not saved to disk ...]\n`;
  }
  return `\n\n[... tool output truncated by host: omitted ${omittedBytes} of ${originalBytes} UTF-8 bytes (limit ${limitBytes} bytes); full output was not saved to disk ...]\n\n`;
}

/**
 * Truncates a single text string to fit strictly within `maxBytes` UTF-8 bytes,
 * preserving head + honest omission notice + tail on valid UTF-8 / UTF-16 code-point boundaries.
 * Never writes to disk and never fabricates a saved file path.
 */
export function truncateToolOutputText(text: string, maxBytes: number): ToolTextTruncationResult {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error(`Invalid maxBytes "${String(maxBytes)}": expected a positive safe integer.`);
  }
  const originalBytes = Buffer.byteLength(text, 'utf8');
  if (originalBytes <= maxBytes) {
    return {
      text,
      truncated: false,
      originalBytes,
      outputBytes: originalBytes,
      omittedBytes: 0,
      limitBytes: maxBytes,
    };
  }

  // Reserve notice budget using originalBytes as upper-bound digit length for omittedBytes.
  const fullNoticeBudget = Buffer.byteLength(
    buildOmissionNotice(originalBytes, originalBytes, maxBytes, false),
    'utf8'
  );
  const compactNoticeBudget = Buffer.byteLength(
    buildOmissionNotice(originalBytes, originalBytes, maxBytes, true),
    'utf8'
  );

  let useCompactNotice = false;
  let noticeBudget = fullNoticeBudget;
  if (maxBytes - fullNoticeBudget < 32) {
    useCompactNotice = true;
    noticeBudget = compactNoticeBudget;
  }

  const contentBudget = maxBytes - noticeBudget;
  if (contentBudget >= 8) {
    const headBudget = Math.floor(contentBudget / 2);
    const tailBudget = contentBudget - headBudget;
    const head = sliceHeadUtf8(text, headBudget);
    const tail = sliceTailUtf8(text, tailBudget);
    const headBytes = Buffer.byteLength(head, 'utf8');
    const tailBytes = Buffer.byteLength(tail, 'utf8');
    const omittedBytes = Math.max(0, originalBytes - headBytes - tailBytes);
    const notice = buildOmissionNotice(omittedBytes, originalBytes, maxBytes, useCompactNotice);
    const combined = `${head}${notice}${tail}`;
    const outputBytes = Buffer.byteLength(combined, 'utf8');
    if (outputBytes <= maxBytes) {
      return {
        text: combined,
        truncated: true,
        originalBytes,
        outputBytes,
        omittedBytes,
        limitBytes: maxBytes,
      };
    }
  }

  // Ultra-small limit fallback: keep a tiny bounded marker that still obeys maxBytes & UTF-8 safety.
  const minimalNotice = `[truncated ${originalBytes}B>${maxBytes}B]`;
  const fallback =
    Buffer.byteLength(minimalNotice, 'utf8') <= maxBytes
      ? minimalNotice
      : sliceHeadUtf8('[truncated]', maxBytes);
  const outputBytes = Buffer.byteLength(fallback, 'utf8');
  return {
    text: fallback,
    truncated: true,
    originalBytes,
    outputBytes,
    omittedBytes: originalBytes,
    limitBytes: maxBytes,
  };
}

function isTextBlock(
  block: TextContent | ImageContent | ToolContentBlock | undefined
): block is TextContent {
  return (
    typeof block === 'object' &&
    block !== null &&
    block.type === 'text' &&
    typeof (block as { text?: unknown }).text === 'string'
  );
}

/**
 * Enforces the UTF-8 byte budget across the ENTIRE tool result (including multiple text blocks),
 * returning a new result object only when truncation is needed.
 * Preserves all non-text blocks (e.g. images) in relative order and keeps `details` intact.
 */
export function limitToolResultOutput<T extends ToolResultLike>(
  result: T,
  maxBytes: number
): { readonly result: T; readonly truncated: boolean; readonly originalBytes: number } {
  if (!result || !Array.isArray(result.content) || result.content.length === 0) {
    return { result, truncated: false, originalBytes: 0 };
  }

  const textBlocks: TextContent[] = [];
  let totalTextBytes = 0;
  for (const block of result.content) {
    if (isTextBlock(block)) {
      textBlocks.push(block);
      totalTextBytes += Buffer.byteLength(block.text, 'utf8');
    }
  }

  if (textBlocks.length === 0 || totalTextBytes <= maxBytes) {
    return { result, truncated: false, originalBytes: totalTextBytes };
  }

  // Combine all text blocks into a single logical text stream so head comes from the beginning
  // and tail comes from the end of the complete tool output, bounded strictly by maxBytes.
  const combinedText =
    textBlocks.length === 1
      ? (textBlocks[0]?.text ?? '')
      : textBlocks.map((block) => block.text).join('\n');
  const truncated = truncateToolOutputText(combinedText, maxBytes);

  const nextContent: Array<TextContent | ImageContent | ToolContentBlock> = [];
  let insertedTruncatedText = false;
  for (const block of result.content) {
    if (isTextBlock(block)) {
      if (!insertedTruncatedText) {
        nextContent.push({ type: 'text', text: truncated.text });
        insertedTruncatedText = true;
      }
      continue;
    }
    nextContent.push(block);
  }

  return {
    result: {
      ...result,
      content: nextContent,
    },
    truncated: true,
    originalBytes: totalTextBytes,
  };
}
