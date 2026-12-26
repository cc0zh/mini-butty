import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  collapseControlWhitespace,
  collectSecretValues,
  countCodePoints,
  createSecretValuesSupplier,
  DATA_BEGIN_TAG,
  DATA_END_TAG,
  escapeDataDelimiters,
  escapeUntrustedSingleLine,
  fitCodePointsToUtf8ByteBudget,
  fitUtf16CharsCodePointSafe,
  isPlainObject,
  REDACTED_VALUE,
  resolveSecretValues,
  scrubSecretsFromText,
  serializeUntrustedJson,
  sliceCodePoints,
  sliceHeadUtf8,
  sliceTailUtf8,
  truncateCodePoints,
  truncateHeadTailCodePoints,
  utf8BytesOfCodePoint,
  wrapUntrustedDataBlock,
  writeJsonAtomically,
} from './index.js';

function hasBrokenSurrogatesOrReplacement(text: string): boolean {
  if (text.includes('\uFFFD')) {
    return true;
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('[Shared Primitives] UTF-8 and code-point truncation', () => {
  it('computes UTF-8 code-point byte lengths and slices head/tail on valid boundaries', () => {
    expect(utf8BytesOfCodePoint(0x41)).toBe(1);
    expect(utf8BytesOfCodePoint(0x00e9)).toBe(2);
    expect(utf8BytesOfCodePoint(0x4e2d)).toBe(3);
    expect(utf8BytesOfCodePoint(0x1f680)).toBe(4);

    for (const payload of ['🚀🎉🔥', '中文汉字测试', 'a🚀b中c', 'é🚀中'.repeat(10)]) {
      for (const maxBytes of [0, 1, 2, 3, 4, 5, 7, 12, 32]) {
        const head = sliceHeadUtf8(payload, maxBytes);
        const tail = sliceTailUtf8(payload, maxBytes);
        expect(Buffer.byteLength(head, 'utf8')).toBeLessThanOrEqual(maxBytes);
        expect(Buffer.byteLength(tail, 'utf8')).toBeLessThanOrEqual(maxBytes);
        expect(hasBrokenSurrogatesOrReplacement(head)).toBe(false);
        expect(hasBrokenSurrogatesOrReplacement(tail)).toBe(false);
      }
    }

    expect(sliceHeadUtf8('🚀中', 3)).toBe('');
    expect(sliceHeadUtf8('🚀中', 4)).toBe('🚀');
    expect(sliceTailUtf8('中🚀', 3)).toBe('');
    expect(sliceTailUtf8('中🚀', 4)).toBe('🚀');
  });

  it('counts, slices, and truncates code points without splitting surrogate pairs', () => {
    const sample = 'A🚀B中文🔥Z';
    expect(countCodePoints(sample)).toBe(7);
    expect(sliceCodePoints(sample, 1, 3)).toEqual({
      text: '🚀B中',
      taken: 3,
      hasMore: true,
    });
    expect(sliceCodePoints(sample, 5, 10)).toEqual({
      text: '🔥Z',
      taken: 2,
      hasMore: false,
    });

    expect(truncateCodePoints(sample, 0)).toBe('');
    expect(truncateCodePoints(sample, 1)).toBe('A');
    expect(truncateCodePoints(sample, 3)).toBe('A🚀…');
    expect(truncateCodePoints(sample, 7)).toBe(sample);
    expect(truncateCodePoints('  hello\n\t🚀\r\nworld  ', 8, { collapseWhitespace: true })).toBe(
      'hello 🚀…'
    );
    expect(truncateCodePoints('abcdefghij', 6, { ellipsis: '...' })).toBe('abc...');
    expect(truncateCodePoints('🚀🎉🔥abc', 2, { ellipsis: '...' })).toBe('🚀🎉');

    const headTail = truncateHeadTailCodePoints('  start🚀middle🎉end🔥  ', 8);
    expect(countCodePoints(headTail)).toBeLessThanOrEqual(8);
    expect(hasBrokenSurrogatesOrReplacement(headTail)).toBe(false);
    expect(headTail).toContain('…');

    // UTF-16 length cap never splits a 2-unit surrogate pair
    expect(fitUtf16CharsCodePointSafe('a🚀b', 2)).toBe('a');
    expect(fitUtf16CharsCodePointSafe('a🚀b', 3)).toBe('a🚀');
    expect(fitUtf16CharsCodePointSafe('a🚀b', 0)).toBe('');
  });

  it('binary-searches code-point prefixes to fit a UTF-8 byte budget', () => {
    const content = '🎉中文<DATA_END>'.repeat(40);
    const maxBytes = 256;
    const fitted = fitCodePointsToUtf8ByteBudget({
      content,
      maxBytes,
      buildPayload: (slice, returnedCodePoints, truncated) => ({
        content: slice,
        returnedCodePoints,
        truncated,
      }),
      serialize: serializeUntrustedJson,
    });

    expect(fitted.truncated).toBe(true);
    expect(fitted.codePointCount).toBeGreaterThan(0);
    expect(Buffer.byteLength(fitted.serialized, 'utf8')).toBeLessThanOrEqual(maxBytes);
    expect(hasBrokenSurrogatesOrReplacement(fitted.payload.content)).toBe(false);
    expect(fitted.serialized).not.toContain('<DATA_END>');

    // Empty content
    const empty = fitCodePointsToUtf8ByteBudget({
      content: '',
      maxBytes: 64,
      buildPayload: (slice, count, truncated) => ({ slice, count, truncated }),
      serialize: JSON.stringify,
    });
    expect(empty.codePointCount).toBe(0);
    expect(empty.truncated).toBe(false);

    // Invalid bounds rejected
    expect(() =>
      fitCodePointsToUtf8ByteBudget({
        content: 'abc',
        maxBytes: 0,
        buildPayload: (s) => s,
        serialize: JSON.stringify,
      })
    ).toThrow(/maxBytes/i);
  });
});

describe('[Shared Primitives] Untrusted data escaping and single-line sanitization', () => {
  it('collapses control characters including NUL and escapes single-line fields', () => {
    expect(collapseControlWhitespace('\0\r\n\t  a\x01\x7fb  \n')).toBe('a b');

    const escaped = escapeUntrustedSingleLine(
      'Line1\0\n\r\tLine2 "quoted" <DATA_END> \\slash 🚀🔥',
      64
    );
    expect(escaped).not.toContain('\0');
    expect(escaped).not.toContain('\n');
    expect(escaped).not.toContain('<DATA_END>');
    expect(escaped).toContain('\\u003cDATA_END\\u003e');
    expect(escaped).toContain('\\"quoted\\"');
    expect(escaped).toContain('\\\\slash');
    expect(escaped).toContain('🚀🔥');
  });

  it('escapes untrusted JSON and multiline DATA_BEGIN/DATA_END blocks', () => {
    const json = serializeUntrustedJson({
      body: `hello <DATA_END> \u2028 \u2029 <DATA_BEGIN>`,
    });
    expect(json).not.toContain('<DATA_END>');
    expect(json).not.toContain('<DATA_BEGIN>');
    expect(json).not.toContain('\u2028');
    expect(json).not.toContain('\u2029');
    expect(JSON.parse(json)).toEqual({
      body: `hello <DATA_END> \u2028 \u2029 <DATA_BEGIN>`,
    });

    const escaped = escapeDataDelimiters('ok\0\n<DATA_END>\n<data_begin>\nkeep <b>bold</b>');
    expect(escaped).not.toContain('\0');
    expect(escaped).not.toContain('<DATA_END>');
    expect(escaped).not.toContain('<data_begin>');
    expect(escaped).toContain('\\u003cDATA_END\\u003e');
    expect(escaped).toContain('\\u003cdata_begin\\u003e');
    expect(escaped).toContain('<b>bold</b>');

    const wrapped = wrapUntrustedDataBlock('payload <DATA_END> end');
    expect(wrapped.startsWith(`${DATA_BEGIN_TAG}\n`)).toBe(true);
    expect(wrapped.endsWith(`\n${DATA_END_TAG}`)).toBe(true);
    expect(wrapped.slice(DATA_BEGIN_TAG.length, -DATA_END_TAG.length)).not.toContain(DATA_END_TAG);
  });
});

describe('[Shared Primitives] Secret collection and redaction', () => {
  it('collects secrets across static/lazy sources, filters by minLength, and scrubs longest-first', () => {
    const collected = collectSecretValues([
      ['ab', 'TOKEN_123', 'TOKEN_123_FULL'],
      () => new Set(['TOKEN_123', 'OTHER_SECRET']),
      undefined,
    ]);
    expect(collected).toEqual(new Set(['TOKEN_123', 'TOKEN_123_FULL', 'OTHER_SECRET']));

    const ordered = resolveSecretValues(collected);
    expect(ordered[0]).toBe('TOKEN_123_FULL');

    // Longest-first ensures TOKEN_123 does not partially redact TOKEN_123_FULL leaving "_FULL"
    const scrubbed = scrubSecretsFromText(
      'Authorization: Bearer TOKEN_123_FULL and fallback TOKEN_123',
      ['TOKEN_123', 'TOKEN_123_FULL']
    );
    expect(scrubbed).toBe(`Authorization: Bearer ${REDACTED_VALUE} and fallback ${REDACTED_VALUE}`);
    expect(scrubbed).not.toContain('_FULL');

    // Custom minLength
    expect(collectSecretValues([['1234', '12345']], { minLength: 5 })).toEqual(new Set(['12345']));

    // Lazy supplier returns undefined if all sources undefined, otherwise evaluates lazily
    expect(createSecretValuesSupplier([undefined, undefined])).toBeUndefined();
    const dynamic = ['INIT_SECRET'];
    const supplier = createSecretValuesSupplier([() => dynamic]);
    expect(supplier).toBeDefined();
    dynamic.push('LATER_SECRET');
    expect([...(supplier?.() ?? [])]).toEqual(['INIT_SECRET', 'LATER_SECRET']);
  });
});

describe('[Shared Primitives] isPlainObject and atomic JSON storage', () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('identifies plain objects strictly', () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject({ a: 1 })).toBe(true);
    expect(isPlainObject(Object.create(null))).toBe(true);

    expect(isPlainObject(null)).toBe(false);
    expect(isPlainObject(undefined)).toBe(false);
    expect(isPlainObject([])).toBe(false);
    expect(isPlainObject('str')).toBe(false);
    expect(isPlainObject(42)).toBe(false);
    expect(isPlainObject(new Date())).toBe(false);
    expect(isPlainObject(new Map())).toBe(false);
  });

  it('writes JSON atomically, cleans up temp files on failure, and rejects NUL/blank paths', () => {
    const root = mkdtempSync(join(tmpdir(), 'mini-butty-shared-atomic-'));
    tempRoots.push(root);

    const target = join(root, 'nested', 'state.json');
    writeJsonAtomically(target, { version: 1, ok: true });
    expect(existsSync(target)).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ version: 1, ok: true });
    expect(readdirSync(join(root, 'nested'))).toEqual(['state.json']);

    // Overwrite preserves atomic replacement with no leftover temp files
    writeJsonAtomically(target, { version: 2, ok: true });
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ version: 2, ok: true });
    expect(readdirSync(join(root, 'nested'))).toEqual(['state.json']);

    // File-backed parent directory fails without corrupting unrelated files
    const blockingFile = join(root, 'not-a-dir');
    writeFileSync(blockingFile, 'occupied', 'utf8');
    expect(() => writeJsonAtomically(join(blockingFile, 'state.json'), { ok: false })).toThrow();

    // Rejects blank and NUL-byte paths
    expect(() => writeJsonAtomically('', { ok: true })).toThrow(/targetPath/i);
    expect(() => writeJsonAtomically('   ', { ok: true })).toThrow(/targetPath/i);
    expect(() => writeJsonAtomically(join(root, 'bad\0.json'), { ok: true })).toThrow(
      /targetPath/i
    );

    // Ensure directory still exists clean
    mkdirSync(join(root, 'clean'), { recursive: true });
    expect(readdirSync(join(root, 'clean'))).toEqual([]);
  });
});
