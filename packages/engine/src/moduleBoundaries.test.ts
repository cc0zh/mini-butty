import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assembleHostSystemPrompt } from './host/promptAssembly.js';
import {
  buildRedactorConfig,
  governToolErrorText,
  REDACTED_ERROR_FALLBACK,
  REDACTED_VALUE,
  sanitizeHostToolResultMessage,
  sanitizeToolErrorText,
} from './host/redaction.js';
import {
  limitToolResultOutput,
  resolveToolOutputLimits,
  sliceHeadUtf8,
  sliceTailUtf8,
  truncateToolOutputText,
} from './host/toolOutput.js';
import {
  computeTurnInputCacheStats,
  formatInputCacheHitRate,
  inspectProviderStreamUsage,
  summarizeRunInputCacheStats,
} from './inputCache.js';
import { createMagpieRegistration, loadMagpieConfigFromEnv } from './magpie.js';
import { DEFAULT_HEADLESS_SYSTEM_PROMPT, HeadlessResourceLoader } from './resourceLoader.js';
import { resolveEffectiveCompactionSettings } from './session.js';
import { formatTransientContext, TRANSIENT_CONTEXT_HEADER } from './transientContext.js';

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

describe('[Module Unit] promptAssembly format and boundary variants', () => {
  it('strips leading bullets, deduplicates across sections, and normalizes blank baselines predictably', () => {
    const assembled = assembleHostSystemPrompt({
      systemPrompt: '  \t\r\n  ',
      prompt: {
        roleBaseline: '   ',
        hostRules: ['- 规则甲', '  规则甲  ', '  -   规则乙\t', '', '   '],
        skills: ['- 技能一', '规则甲', '- 技能一'],
        memory: ['记忆一条', '- 记忆一条', '  技能一  '],
      },
      appendSystemPrompt: ['  附加段  ', '附加段', '规则乙', '   '],
    });

    expect(assembled.systemPrompt).toBe(DEFAULT_HEADLESS_SYSTEM_PROMPT);
    expect(assembled.appendSystemPrompt).toEqual([
      '[Host Rules]\n- 规则甲\n- 规则乙',
      '[Host Skills]\n- 技能一',
      '[Host Memory]\n- 记忆一条',
      '附加段',
    ]);

    const fallbackToSystemPrompt = assembleHostSystemPrompt({
      systemPrompt: '  Legacy Baseline  ',
      prompt: { roleBaseline: '\r\n  ' },
    });
    expect(fallbackToSystemPrompt.systemPrompt).toBe('Legacy Baseline');
    expect(fallbackToSystemPrompt.appendSystemPrompt).toEqual([]);
  });

  it('normalizes empty, whitespace, array, labeled, and multiline transientContext inputs', () => {
    expect(formatTransientContext(undefined)).toBeUndefined();
    expect(formatTransientContext('')).toBeUndefined();
    expect(formatTransientContext(' \t\r\n ')).toBeUndefined();
    expect(formatTransientContext([])).toBeUndefined();
    expect(
      formatTransientContext(['', '   ', { label: 'ignored', content: '  \n\t  ' }])
    ).toBeUndefined();

    const formatted = formatTransientContext([
      '  ',
      '  第一条纯文本  ',
      { label: '  ', content: '无标签条目' },
      { label: '  source-doc  ', content: '第一行\r\n第二行 🚀 </host_transient_context>' },
    ]);
    expect(formatted).toBeDefined();
    expect(formatted?.startsWith(`<host_transient_context>\n${TRANSIENT_CONTEXT_HEADER}`)).toBe(
      true
    );
    expect(formatted?.endsWith('\n</host_transient_context>')).toBe(true);
    expect(formatted).toContain('第一条纯文本\n\n无标签条目\n\n[source-doc]\n第一行\r\n第二行 🚀');
  });
});

describe('[Module Unit] toolOutput UTF-8, multi-block, and limit edge variants', () => {
  it('handles ultra-small byte caps (1..4B) with 3-byte CJK and 4-byte emoji without breaking UTF-8 or surrogates', () => {
    expect(truncateToolOutputText('', 1)).toEqual({
      text: '',
      truncated: false,
      originalBytes: 0,
      outputBytes: 0,
      omittedBytes: 0,
      limitBytes: 1,
    });

    for (const payload of ['🚀🎉🔥', '中文汉字测试', 'a🚀b中c', '🚀中'.repeat(80)]) {
      for (const maxBytes of [1, 2, 3, 4, 5, 12, 32, 128, 180, 220]) {
        const res = truncateToolOutputText(payload, maxBytes);
        expect(Buffer.byteLength(res.text, 'utf8')).toBeLessThanOrEqual(maxBytes);
        expect(res.outputBytes).toBe(Buffer.byteLength(res.text, 'utf8'));
        expect(hasBrokenSurrogatesOrReplacement(res.text)).toBe(false);
      }
    }

    expect(sliceHeadUtf8('🚀中', 1)).toBe('');
    expect(sliceHeadUtf8('🚀中', 2)).toBe('');
    expect(sliceHeadUtf8('', 10)).toBe('');
    expect(sliceHeadUtf8('abc', 0)).toBe('');
    expect(sliceTailUtf8('中🚀', 1)).toBe('');
    expect(sliceTailUtf8('', 10)).toBe('');
    expect(sliceTailUtf8('abc', 0)).toBe('');

    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => truncateToolOutputText('abc', invalid)).toThrow(/maxBytes/i);
      expect(() => resolveToolOutputLimits({ maxBytes: invalid }, 4096)).toThrow(/maxBytes/i);
    }
  });

  it('bounds combined UTF-8 bytes across many small text blocks while preserving image-only and empty results', () => {
    const empty = limitToolResultOutput({ content: [], details: { k: 1 } }, 512);
    expect(empty.truncated).toBe(false);
    expect(empty.originalBytes).toBe(0);

    const img = { type: 'image' as const, data: 'AAAA', mimeType: 'image/png' };
    const imageOnly = limitToolResultOutput({ content: [img], details: { img: true } }, 16);
    expect(imageOnly.truncated).toBe(false);
    expect(imageOnly.result.content).toEqual([img]);

    // Each individual text block is only 100 bytes (< 256), but 5 blocks sum to 500 bytes (> 256).
    const multiSmall = {
      content: [
        { type: 'text' as const, text: `B0_${'a'.repeat(97)}` },
        img,
        { type: 'text' as const, text: `B1_${'b'.repeat(97)}` },
        { type: 'text' as const, text: `B2_${'c'.repeat(97)}` },
        { type: 'text' as const, text: `B3_${'d'.repeat(97)}` },
        { type: 'text' as const, text: `B4_${'e'.repeat(93)}_END` },
      ],
      details: { keep: 'meta' },
    };
    const bounded = limitToolResultOutput(multiSmall, 256);
    expect(bounded.truncated).toBe(true);
    expect(bounded.originalBytes).toBe(500);
    const texts = bounded.result.content.filter((b) => b.type === 'text');
    const images = bounded.result.content.filter((b) => b.type === 'image');
    expect(texts).toHaveLength(1);
    expect(images).toEqual([img]);
    expect(bounded.result.details).toEqual({ keep: 'meta' });
    const combinedText = texts[0]?.text ?? '';
    expect(Buffer.byteLength(combinedText, 'utf8')).toBeLessThanOrEqual(256);
    expect(combinedText.startsWith('B0_')).toBe(true);
    expect(combinedText.endsWith('_END')).toBe(true);
  });

  it('adapts limits consistently when contextWindow is non-finite or non-positive', () => {
    expect(resolveToolOutputLimits({ maxBytes: 4096 }, 0)).toEqual({
      configuredMaxBytes: 4096,
      effectiveMaxBytes: 4096,
      adaptToContextWindow: true,
    });
    expect(resolveToolOutputLimits({ maxBytes: 4096 }, Number.NaN)).toEqual({
      configuredMaxBytes: 4096,
      effectiveMaxBytes: 4096,
      adaptToContextWindow: true,
    });
  });
});

describe('[Module Unit] inputCache edge, fallback, and sanitization variants', () => {
  const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

  it('inspects choices[0].usage fallback, response.incomplete usage, and malformed provider payloads safely', () => {
    expect(inspectProviderStreamUsage('openai-completions', null)).toEqual({ sawUsage: false });
    expect(inspectProviderStreamUsage('openai-responses', { type: 'response.created' })).toEqual({
      sawUsage: false,
    });

    // openai-completions fallback path: chunk.choices[0].usage
    expect(
      inspectProviderStreamUsage('openai-completions', {
        choices: [{ usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 40 } }],
      })
    ).toEqual({ sawUsage: true, cacheReadReported: true });

    expect(
      inspectProviderStreamUsage('openai-completions', {
        choices: [{ usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: -1 } } }],
      })
    ).toEqual({ sawUsage: true, cacheReadReported: false });

    // openai-responses terminal response.incomplete with explicit 0 cached_tokens
    expect(
      inspectProviderStreamUsage('openai-responses', {
        type: 'response.incomplete',
        response: { usage: { input_tokens: 50, input_tokens_details: { cached_tokens: 0 } } },
      })
    ).toEqual({ sawUsage: true, cacheReadReported: true });
  });

  it('sanitizes negative/NaN/Infinity counters and handles empty, zero_input+measured, unknown-only, and mixed missing+unknown runs', () => {
    const dirtyTurn = computeTurnInputCacheStats({
      usage: {
        input: Number.NaN,
        output: Number.POSITIVE_INFINITY,
        cacheRead: -10,
        cacheWrite: Number.NEGATIVE_INFINITY,
        totalTokens: 0,
        cost: zeroCost,
      },
      cacheReadReported: true,
    });
    expect(dirtyTurn.status).toBe('zero_input');
    expect(dirtyTurn.totalInputTokens).toBe(0);
    expect(dirtyTurn.hitRate).toBeUndefined();

    expect(computeTurnInputCacheStats({})).toEqual({ status: 'missing' });
    expect(formatInputCacheHitRate(undefined)).toBe('missing');

    const emptyRun = summarizeRunInputCacheStats([]);
    expect(emptyRun).toMatchObject({ status: 'missing', complete: false, totalTurns: 0 });

    const measuredTurn = computeTurnInputCacheStats({
      usage: {
        input: 20,
        output: 10,
        cacheRead: 80,
        cacheWrite: 0,
        totalTokens: 110,
        cost: zeroCost,
      },
      cacheReadReported: true,
    });
    const zeroPlusMeasured = summarizeRunInputCacheStats([dirtyTurn, measuredTurn]);
    expect(zeroPlusMeasured).toMatchObject({
      status: 'measured',
      complete: true,
      measuredTurns: 1,
      zeroInputTurns: 1,
      cacheReadTokens: 80,
      totalInputTokens: 100,
      hitRate: 0.8,
    });

    const unknownTurn = computeTurnInputCacheStats({
      usage: {
        input: 100,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 110,
        cost: zeroCost,
      },
    });
    const missingTurn = computeTurnInputCacheStats({
      usage: {
        input: 150,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 160,
        cost: zeroCost,
      },
      cacheReadReported: false,
    });

    const unknownOnly = summarizeRunInputCacheStats([unknownTurn]);
    expect(unknownOnly).toMatchObject({
      status: 'unknown',
      complete: false,
      unknownTurns: 1,
      unmeasuredInputTokens: 100,
    });
    expect(formatInputCacheHitRate(unknownOnly)).toBe('unknown');

    const unknownPlusMissing = summarizeRunInputCacheStats([unknownTurn, missingTurn]);
    expect(unknownPlusMissing).toMatchObject({
      status: 'missing',
      complete: false,
      unknownTurns: 1,
      missingTurns: 1,
      unmeasuredInputTokens: 250,
    });
  });
});

describe('[Module Unit] magpie config, compaction settings, and HeadlessResourceLoader edge variants', () => {
  it('validates casing/whitespace variants and rejects invalid MAGPIE_CONTEXT_WINDOW and MAGPIE_HEADERS_JSON without leaking secrets', () => {
    const ok = loadMagpieConfigFromEnv({
      MAGPIE_BASE_URL: '  https://gw.example.invalid/v1///  ',
      MAGPIE_MODEL: '  model-a  ',
      MAGPIE_API_KEY: '  secret-trimmed  ',
      MAGPIE_API: '  OpenAI-Completions ',
      MAGPIE_PROVIDER_ID: '  custom-magpie  ',
      MAGPIE_CONTEXT_WINDOW: '32768',
      MAGPIE_HEADERS_JSON: '  {}  ',
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.config.baseUrl).toBe('https://gw.example.invalid/v1');
      expect(ok.config.api).toBe('openai-completions');
      expect(ok.config.providerId).toBe('custom-magpie');
      expect(ok.config.contextWindow).toBe(32_768);
      expect(ok.config.headers).toBeUndefined();
    }

    const bad = loadMagpieConfigFromEnv({
      MAGPIE_BASE_URL: 'http://127.0.0.1:8080/v1',
      MAGPIE_MODEL: 'm',
      MAGPIE_API_KEY: 'SUPER_SECRET_NEVER_PRINT_881',
      MAGPIE_CONTEXT_WINDOW: '1.5',
      MAGPIE_HEADERS_JSON: '{"x-num":123}',
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.invalid.length).toBe(2);
      expect(JSON.stringify(bad)).not.toContain('SUPER_SECRET_NEVER_PRINT_881');
    }

    const badJson = loadMagpieConfigFromEnv({
      MAGPIE_BASE_URL: 'http://127.0.0.1:8080/v1',
      MAGPIE_MODEL: 'm',
      MAGPIE_API_KEY: 'SUPER_SECRET_NEVER_PRINT_882',
      MAGPIE_HEADERS_JSON: '{not json',
    });
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) {
      expect(badJson.invalid[0]).toContain('not valid JSON');
      expect(JSON.stringify(badJson)).not.toContain('SUPER_SECRET_NEVER_PRINT_882');
    }

    expect(() =>
      createMagpieRegistration({
        baseUrl: 'http://127.0.0.1:8080/v1',
        modelId: 'm',
        apiKey: 'k',
        providerId: '   ',
      })
    ).toThrow(/providerId/i);
  });

  it('handles extreme contextWindow values and boundary reserve/keepRecent settings safely', () => {
    expect(resolveEffectiveCompactionSettings(1, { enabled: true })).toEqual({
      enabled: true,
      reserveTokens: 0,
      keepRecentTokens: 1,
      thresholdTokens: 1,
    });
    expect(resolveEffectiveCompactionSettings(0, { enabled: true })).toEqual({
      enabled: true,
      reserveTokens: 0,
      keepRecentTokens: 1,
      thresholdTokens: 1,
    });
    expect(
      resolveEffectiveCompactionSettings(4096, {
        enabled: false,
        reserveTokens: 0,
        keepRecentTokens: 0,
      })
    ).toEqual({
      enabled: false,
      reserveTokens: 0,
      keepRecentTokens: 0,
      thresholdTokens: 4096,
    });
    expect(() =>
      resolveEffectiveCompactionSettings(4096, { reserveTokens: Number.POSITIVE_INFINITY })
    ).toThrow(/reserveTokens/i);
    expect(() => resolveEffectiveCompactionSettings(4096, { keepRecentTokens: -5 })).toThrow(
      /keepRecentTokens/i
    );
  });

  it('keeps HeadlessResourceLoader purely in-memory, defensively copied, and immune to extendResources/reload', async () => {
    const loader = new HeadlessResourceLoader({
      systemPrompt: '   ',
      appendSystemPrompt: ['  rule-1  ', '', '   \n  ', 'rule-2'],
    });
    expect(loader.getSystemPrompt()).toBe(DEFAULT_HEADLESS_SYSTEM_PROMPT);
    expect(loader.getSystemPromptSource()).toBeUndefined();
    expect(loader.getAppendSystemPromptSources()).toEqual([]);

    const appended = loader.getAppendSystemPrompt();
    expect(appended).toEqual(['rule-1', 'rule-2']);
    appended.push('mutated-by-caller');
    expect(loader.getAppendSystemPrompt()).toEqual(['rule-1', 'rule-2']);

    loader.extendResources();
    await loader.reload();
    expect(loader.getSkills().skills).toEqual([]);
    expect(loader.getPrompts().prompts).toEqual([]);
    expect(loader.getThemes().themes).toEqual([]);
    expect(loader.getAgentsFiles().agentsFiles).toEqual([]);
    expect(loader.getExtensions().extensions).toEqual([]);
  });
});

describe('[Module Boundary] Engine implementation must not reverse-depend on Host', () => {
  it('ensures non-host engine implementation files have zero imports from ./host while keeping root barrel index.ts intact', () => {
    const srcDir = dirname(fileURLToPath(import.meta.url));
    const rootFiles = readdirSync(srcDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => entry.name)
      .filter((name) => name !== 'index.ts' && !name.endsWith('.test.ts'));

    const hostImportPattern = /from\s+['"]\.\.?\/host(?:\/|['"])/;
    for (const fileName of rootFiles) {
      const source = readFileSync(join(srcDir, fileName), 'utf8');
      expect(source, `${fileName} must not import from host/`).not.toMatch(hostImportPattern);
    }

    const indexSource = readFileSync(join(srcDir, 'index.ts'), 'utf8');
    expect(indexSource).toMatch(/from\s+['"]\.\/host\/index\.js['"]/);
    // Keep raw Pi SessionManager factory internal to @mini-butty/engine
    expect(indexSource).not.toContain('createConfiguredSessionManager');
    expect(indexSource).toContain('validateAndInspectTranscriptFile');
    expect(indexSource).toContain('resolveInterruptedTranscript');
    expect(indexSource).toContain('readSanitizedPersistedMessages');
  });
});

describe('[Module Unit] tool error governance and message_end guard', () => {
  it('sanitizes malformed JSON V8 snippets, scrubs secrets before truncation, and handles ultra-small budgets', () => {
    const malformed =
      'Invalid arguments for tool "ops": Unexpected token \'S\', ..."apiToken": "SUPER_SECRET_XYZ"... is not valid JSON\n\nReceived arguments:\n{"apiToken": "SUPER_SECRET_XYZ"}';
    const governed = governToolErrorText('ops', malformed, { maxBytes: 512 });
    expect(governed).toContain('Invalid arguments for tool "ops": Malformed JSON arguments');
    expect(governed).not.toContain('SUPER_SECRET_XYZ');
    expect(governed).not.toContain('Received arguments:');
    expect(Buffer.byteLength(governed, 'utf8')).toBeLessThanOrEqual(512);

    // Scrub BEFORE truncate even when secret sits right at a small cut boundary
    const boundarySecret = 'BOUNDARY_KEY_778899';
    const raw = `Error: ${'A'.repeat(24)}${boundarySecret}${'B'.repeat(400)}`;
    const bounded = governToolErrorText('ops', raw, {
      scrubValues: [boundarySecret],
      maxBytes: 120,
    });
    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(120);
    expect(bounded).not.toContain(boundarySecret);
    expect(bounded).not.toContain('BOUNDARY_KEY');
    expect(bounded).not.toContain('778899');

    // Ultra-small cap (12B) with CJK + emoji remains valid UTF-8
    const tiny = governToolErrorText('ops', '错误：🚀中文长诊断信息', { maxBytes: 12 });
    expect(Buffer.byteLength(tiny, 'utf8')).toBeLessThanOrEqual(12);
    expect(hasBrokenSurrogatesOrReplacement(tiny)).toBe(false);

    // Fallback when scrubValues has non-array/unexpected input
    expect(sanitizeToolErrorText('safe error', [])).toBe('safe error');
    expect(REDACTED_ERROR_FALLBACK).toBe('[TOOL_ERROR_REDACTED]');
  });

  it('governs toolResult messages without touching assistant toolCalls or double-truncating clean results', () => {
    const assistantMsg = {
      role: 'assistant' as const,
      content: [{ type: 'toolCall' as const, id: 'c1', name: 'ops', arguments: { apiKey: 'RAW' } }],
      api: 'openai-completions' as const,
      provider: 'magpie',
      model: 'm',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse' as const,
      timestamp: 1,
    };
    expect(
      sanitizeHostToolResultMessage(assistantMsg, {
        scrubValuesByCallId: new Map(),
        maxBytes: 64,
      })
    ).toBeUndefined();

    // Clean, already-bounded error toolResult returns undefined (no double-truncation)
    const cleanErr = {
      role: 'toolResult' as const,
      toolCallId: 'c2',
      toolName: 'ops',
      content: [{ type: 'text' as const, text: 'already bounded' }],
      details: {},
      isError: true,
      timestamp: 2,
    };
    expect(
      sanitizeHostToolResultMessage(cleanErr, {
        scrubValuesByCallId: new Map(),
        maxBytes: 64,
      })
    ).toBeUndefined();

    // Multi-block error toolResult with image block preserves image, clears details, bounds text
    const img = { type: 'image' as const, data: 'AQID', mimeType: 'image/png' };
    const multiErr = {
      role: 'toolResult' as const,
      toolCallId: 'c3',
      toolName: 'ops',
      content: [
        { type: 'text' as const, text: `PART1_${'甲'.repeat(100)}` },
        img,
        { type: 'text' as const, text: 'PART2\n\nReceived arguments:\n{"secret":"VAL_999"}' },
      ],
      details: { rawArgs: { secret: 'VAL_999' } },
      isError: true,
      timestamp: 3,
    };
    const replaced = sanitizeHostToolResultMessage(multiErr, {
      scrubValuesByCallId: new Map([['c3', ['VAL_999']]]),
      knownSensitiveValues: new Set(['VAL_999']),
      maxBytes: 256,
    });
    expect(replaced).toBeDefined();
    if (replaced && replaced.role === 'toolResult') {
      expect(replaced.toolCallId).toBe('c3');
      expect(replaced.isError).toBe(true);
      expect(replaced.details).toEqual({});
      expect(replaced.content.filter((b) => b.type === 'image')).toEqual([img]);
      const txt = replaced.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('');
      expect(Buffer.byteLength(txt, 'utf8')).toBeLessThanOrEqual(256);
      expect(txt).not.toContain('Received arguments:');
      expect(txt).not.toContain('VAL_999');
    }

    // Sanity reference so buildRedactorConfig/REDACTED_VALUE stay verified together
    const cfg = buildRedactorConfig(undefined, new Map());
    expect(cfg.mode).toBe('redact-all');
    expect(REDACTED_VALUE).toBe('[REDACTED]');
  });
});
