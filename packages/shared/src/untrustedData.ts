import { truncateCodePoints } from './text.js';

export const DATA_BEGIN_TAG = '<DATA_BEGIN>';
export const DATA_END_TAG = '<DATA_END>';

/**
 * Collapses all ASCII control characters (including NUL `0x00`, newlines, tabs, space `0x20`,
 * and DEL `0x7f`) into single spaces and trims leading/trailing whitespace.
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
 * `<DATA_BEGIN>..<DATA_END>` prompt envelopes:
 * 1. Collapses ASCII control characters (including NUL and newlines) into single spaces.
 * 2. Truncates on Unicode code-point boundaries to `maxCodePoints`.
 * 3. Escapes backslashes, double quotes, and angle brackets (`<`, `>`).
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
 * Serializes an untrusted payload as pretty JSON with angle brackets (`<`, `>`) and
 * Unicode line separators (`\u2028`, `\u2029`) escaped so embedded content cannot break
 * out of `<DATA_BEGIN>..<DATA_END>` or XML-like prompt delimiters.
 */
export function serializeUntrustedJson(payload: unknown): string {
  return JSON.stringify(payload, null, 2)
    .replace(/</gu, '\\u003c')
    .replace(/>/gu, '\\u003e')
    .replace(/\u2028/gu, '\\u2028')
    .replace(/\u2029/gu, '\\u2029');
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function escapeTagAngleBrackets(tag: string): string {
  return tag.replace(/</gu, '\\u003c').replace(/>/gu, '\\u003e');
}

export interface DataDelimiterOptions {
  readonly beginTag?: string;
  readonly endTag?: string;
}

/**
 * Escapes literal delimiter tags (by default `<DATA_BEGIN>` and `<DATA_END>`, case-insensitively)
 * and strips NUL bytes from untrusted multiline content so it cannot prematurely close or spoof
 * a `<DATA_BEGIN>..<DATA_END>` envelope.
 */
export function escapeDataDelimiters(text: string, options?: DataDelimiterOptions): string {
  const beginTag = options?.beginTag ?? DATA_BEGIN_TAG;
  const endTag = options?.endTag ?? DATA_END_TAG;
  let out = text.replace(/\0/gu, '');

  const tags = new Set<string>([beginTag, endTag]);
  for (const tag of tags) {
    if (tag.length === 0) {
      continue;
    }
    const pattern = new RegExp(escapeRegExp(tag), 'giu');
    out = out.replace(pattern, (matched) => escapeTagAngleBrackets(matched));
  }
  return out;
}

/**
 * Wraps untrusted multiline content inside `<DATA_BEGIN>\n...\n<DATA_END>` (or custom
 * begin/end tags), escaping any embedded delimiter tags and stripping NUL bytes first.
 */
export function wrapUntrustedDataBlock(content: string, options?: DataDelimiterOptions): string {
  const beginTag = options?.beginTag ?? DATA_BEGIN_TAG;
  const endTag = options?.endTag ?? DATA_END_TAG;
  const escaped = escapeDataDelimiters(content, { beginTag, endTag });
  return `${beginTag}\n${escaped}\n${endTag}`;
}
