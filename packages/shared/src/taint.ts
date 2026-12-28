import { collapseControlWhitespace, truncateCodePoints } from './text.js';

export const DATA_BEGIN_TAG = '<DATA_BEGIN>';
export const DATA_END_TAG = '<DATA_END>';

declare const TRUSTED_METADATA_BRAND: unique symbol;
declare const UNTRUSTED_TEXT_BRAND: unique symbol;
declare const FENCED_PROMPT_BLOCK_BRAND: unique symbol;

/**
 * Host-authored or host-verified metadata string (e.g. IDs, counts, timestamps, status tags,
 * prompt framing preambles) safe to emit outside `<DATA_BEGIN>..<DATA_END>` boundaries.
 */
export type TrustedMetadata = string & {
  readonly [TRUSTED_METADATA_BRAND]: 'TrustedMetadata';
};

/**
 * Externally-supplied or user/worker/tool-authored text that must be escaped or framed inside
 * `<DATA_BEGIN>..<DATA_END>` before being interpolated into model prompts or tool responses.
 */
export type UntrustedText = string & {
  readonly [UNTRUSTED_TEXT_BRAND]: 'UntrustedText';
};

/**
 * A prompt block whose untrusted body has been framed inside `<DATA_BEGIN>..<DATA_END>`
 * with angle-bracket breakout sequences neutralized. Distinct from raw `UntrustedText`
 * so prompt builders can require fenced blocks at compile time.
 */
export type FencedPromptBlock = string & {
  readonly [FENCED_PROMPT_BLOCK_BRAND]: 'FencedPromptBlock';
};

/**
 * Marks a host-authored metadata string as `TrustedMetadata`.
 * Never pass user, worker, memory, skill, or tool prose through this helper.
 */
export function asTrustedMetadata(value: string): TrustedMetadata {
  return value as TrustedMetadata;
}

/**
 * Marks raw external/user/worker text as `UntrustedText` so TypeScript prevents it from being
 * passed into `TrustedMetadata`-only framing slots.
 */
export function asUntrustedText(value: string): UntrustedText {
  return value as UntrustedText;
}

/**
 * Tagged template helper for assembling `TrustedMetadata` lines from host-authored literals and
 * already-trusted values (`TrustedMetadata`, numbers, booleans). Passing an `UntrustedText`
 * value is rejected at compile time.
 */
export function trustedMetadata(
  strings: TemplateStringsArray,
  ...values: readonly (TrustedMetadata | number | boolean)[]
): TrustedMetadata {
  let out = strings[0] ?? '';
  for (let i = 0; i < values.length; i += 1) {
    out += `${String(values[i])}${strings[i + 1] ?? ''}`;
  }
  return out as TrustedMetadata;
}

/**
 * Sanitizes untrusted text for safe single-line rendering inside quoted fields and
 * `<DATA_BEGIN>..<DATA_END>` prompt envelopes.
 */
export function escapeUntrustedSingleLine(
  raw: UntrustedText | string,
  maxCodePoints: number
): string {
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
export function serializeUntrustedJson(payload: unknown, space?: number): string {
  const indent = space === undefined ? 2 : space === 0 ? undefined : space;
  return JSON.stringify(payload, null, indent)
    .replace(/</gu, '\\u003c')
    .replace(/>/gu, '\\u003e')
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029');
}

export interface UntrustedDataFrameInput {
  /** Host-authored preamble lines placed before `<DATA_BEGIN>`. */
  readonly preamble: readonly TrustedMetadata[];
  /** Untrusted content placed strictly between `<DATA_BEGIN>` and `<DATA_END>`. */
  readonly body: UntrustedText | string | readonly (UntrustedText | string)[];
  /**
   * When `true` and `body` is an empty string, omits the empty line between `<DATA_BEGIN>`
   * and `<DATA_END>` (preserving bounded context builder formatting when budget is exhausted).
   */
  readonly omitEmptyBody?: boolean;
}

/**
 * Escapes angle brackets and Unicode line separators in multi-line untrusted text so literal
 * `<DATA_BEGIN>`, `<DATA_END>`, or XML-style tags inside untrusted content cannot break out
 * of a `<DATA_BEGIN>..<DATA_END>` fence.
 */
export function escapeUntrustedBlockText(raw: UntrustedText | string): string {
  return raw
    .replace(/</gu, '\\u003c')
    .replace(/>/gu, '\\u003e')
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029');
}

/**
 * Frames untrusted content inside a `<DATA_BEGIN>..<DATA_END>` envelope preceded by a
 * `TrustedMetadata` preamble. Enforces at compile time that `UntrustedText` cannot be placed
 * into the trusted `preamble`.
 *
 * Callers whose `body` lines are not already angle-bracket escaped should prefer
 * `renderUntrustedBlock`, which escapes `<` / `>` / Unicode line separators automatically.
 */
export function frameUntrustedDataBlock(input: UntrustedDataFrameInput): FencedPromptBlock {
  if (Array.isArray(input.body)) {
    return [...input.preamble, DATA_BEGIN_TAG, ...input.body, DATA_END_TAG].join(
      '\n'
    ) as FencedPromptBlock;
  }
  if (input.omitEmptyBody && input.body.length === 0) {
    return [...input.preamble, DATA_BEGIN_TAG, DATA_END_TAG].join('\n') as FencedPromptBlock;
  }
  return [...input.preamble, DATA_BEGIN_TAG, input.body, DATA_END_TAG].join(
    '\n'
  ) as FencedPromptBlock;
}

/**
 * Centralized fencing helper that escapes angle brackets and Unicode line separators across
 * `input.body` before wrapping it in `<DATA_BEGIN>..<DATA_END>` with a `TrustedMetadata`
 * preamble, returning a branded `FencedPromptBlock`.
 */
export function renderUntrustedBlock(input: UntrustedDataFrameInput): FencedPromptBlock {
  const escapedBody =
    typeof input.body === 'string'
      ? escapeUntrustedBlockText(input.body)
      : input.body.map((line) => escapeUntrustedBlockText(line));
  return frameUntrustedDataBlock({
    preamble: input.preamble,
    body: escapedBody,
    ...(input.omitEmptyBody !== undefined ? { omitEmptyBody: input.omitEmptyBody } : {}),
  });
}
