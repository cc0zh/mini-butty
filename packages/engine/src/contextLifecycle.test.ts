import { Type } from 'typebox';
import { afterEach, describe, expect, it } from 'vitest';
import {
  limitToolResultOutput,
  resolveToolOutputLimits,
  sliceHeadUtf8,
  sliceTailUtf8,
  truncateToolOutputText,
} from './host/toolOutput.js';
import {
  createEngineSession,
  createExecutionHostSession,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  type EngineEvent,
  type HostToolDefinition,
  type MagpieApi,
  REDACTED_VALUE,
} from './index.js';
import { resolveEffectiveCompactionSettings } from './session.js';
import {
  type MockGatewayContext,
  type MockMagpieServer,
  type RecordedGatewayRequest,
  startMockMagpieServer,
} from './testing/mockMagpieServer.js';
import { isPiSummarizationRequest as isSummarizationRequest } from './testing/piGatewayAdapter.js';
import { createDeferred, withTimeout } from './testing/syncHelpers.js';

const servers: MockMagpieServer[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (server) {
      await server.close();
    }
  }
});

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

function getToolOutputsFromRequest(ctx: MockGatewayContext, api: MagpieApi): string[] {
  if (api === 'openai-responses') {
    return (ctx.request.body.input ?? [])
      .filter((item) => item.type === 'function_call_output')
      .map((item) => (typeof item.output === 'string' ? item.output : JSON.stringify(item.output)));
  }
  return (ctx.request.body.messages ?? [])
    .filter((msg) => msg.role === 'tool')
    .map((msg) => (typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)));
}

async function sendToolCallForApi(
  ctx: MockGatewayContext,
  api: MagpieApi,
  options: { readonly id: string; readonly name: string; readonly args: Record<string, unknown> }
): Promise<void> {
  if (api === 'openai-responses') {
    await ctx.sendResponsesToolCall({
      callId: options.id,
      name: options.name,
      argumentsJson: JSON.stringify(options.args),
    });
    return;
  }
  await ctx.sendToolCall({
    id: options.id,
    name: options.name,
    argumentsJson: JSON.stringify(options.args),
  });
}

async function sendTextForApi(
  ctx: MockGatewayContext,
  api: MagpieApi,
  chunks: readonly string[],
  usage?: {
    readonly prompt_tokens: number;
    readonly completion_tokens: number;
    readonly total_tokens: number;
    readonly cached_tokens?: number;
  },
  extra?: { readonly delayMs?: number; readonly finishReason?: 'stop' | 'length' }
): Promise<void> {
  const opts = {
    ...(usage ? { usage } : {}),
    ...(extra?.delayMs !== undefined ? { delayMs: extra.delayMs } : {}),
    ...(extra?.finishReason !== undefined ? { finishReason: extra.finishReason } : {}),
  };
  if (api === 'openai-responses') {
    await ctx.sendResponsesTextChunks(chunks, opts);
    return;
  }
  await ctx.sendTextChunks(chunks, opts);
}

function getRequestText(req: RecordedGatewayRequest): string {
  return JSON.stringify(req.body);
}

function getOrderedWireEntries(
  req: RecordedGatewayRequest,
  api: MagpieApi
): Array<{ readonly roleOrType: string; readonly text: string }> {
  if (api === 'openai-responses') {
    return (req.body.input ?? []).map((item) => ({
      roleOrType: String(item.type ?? item.role ?? 'unknown'),
      text: JSON.stringify(item),
    }));
  }
  return (req.body.messages ?? []).map((msg) => ({
    roleOrType: msg.role,
    text: JSON.stringify(msg),
  }));
}

describe('Stage 2.3 Step 1: Tool output limits & context budget query', () => {
  it('truncates text cleanly on UTF-8 / UTF-16 surrogate boundaries across boundary sizes without disk paths', () => {
    expect(DEFAULT_TOOL_OUTPUT_MAX_BYTES).toBe(32 * 1024);

    // Exact boundary checks around maxBytes
    const exact = 'a'.repeat(512);
    expect(truncateToolOutputText(exact, 512).truncated).toBe(false);
    expect(truncateToolOutputText(exact, 512).text).toBe(exact);

    const overByOne = 'a'.repeat(513);
    const overRes = truncateToolOutputText(overByOne, 512);
    expect(overRes.truncated).toBe(true);
    expect(Buffer.byteLength(overRes.text, 'utf8')).toBeLessThanOrEqual(512);
    expect(overRes.text).toContain('not saved to disk');
    expect(overRes.text).not.toMatch(/\/tmp\/|C:\\|saved to file|saved at /i);

    // Multi-byte Chinese + 4-byte emoji surrogate pairs across awkward byte limits
    const headMarker = 'HEAD_中文开头🚀';
    const tailMarker = '尾部验证🎉_TAIL';
    const middle = '中文块🚀👨‍👩‍👧‍👦'.repeat(4_000);
    const payload = `${headMarker}${middle}${tailMarker}`;
    expect(Buffer.byteLength(payload, 'utf8')).toBeGreaterThan(60 * 1024);

    for (const limit of [32 * 1024, 4097, 1023, 255, 64, 15, 3]) {
      const res = truncateToolOutputText(payload, limit);
      expect(res.truncated).toBe(true);
      expect(Buffer.byteLength(res.text, 'utf8')).toBeLessThanOrEqual(limit);
      expect(hasBrokenSurrogatesOrReplacement(res.text)).toBe(false);
      if (limit >= 512) {
        expect(res.text.startsWith(headMarker)).toBe(true);
        expect(res.text.endsWith(tailMarker)).toBe(true);
        expect(res.text).toContain('not saved to disk');
      }
    }

    // Direct UTF-8 head/tail slicer boundary checks on 3-byte and 4-byte code points
    expect(sliceHeadUtf8('🚀中', 3)).toBe('');
    expect(sliceHeadUtf8('🚀中', 4)).toBe('🚀');
    expect(sliceHeadUtf8('🚀中', 6)).toBe('🚀');
    expect(sliceHeadUtf8('🚀中', 7)).toBe('🚀中');
    expect(sliceTailUtf8('中🚀', 3)).toBe('');
    expect(sliceTailUtf8('中🚀', 4)).toBe('🚀');
    expect(sliceTailUtf8('中🚀', 6)).toBe('🚀');
    expect(sliceTailUtf8('中🚀', 7)).toBe('中🚀');
  });

  it('measures multi-text-block tool results as a whole and preserves non-text blocks and details', () => {
    const imageBlock = { type: 'image', data: 'AQID', mimeType: 'image/png' } as const;
    const rawResult = {
      content: [
        { type: 'text' as const, text: `BLOCK1_START_${'汉'.repeat(8_000)}` },
        imageBlock,
        { type: 'text' as const, text: `${'🚀'.repeat(6_000)}_BLOCK2_END` },
      ],
      details: { source: 'multi-block-test' },
    };

    const { result, truncated } = limitToolResultOutput(rawResult, 4096);
    expect(truncated).toBe(true);
    expect(result.details).toEqual({ source: 'multi-block-test' });
    const textBlocks = result.content.filter((b) => b.type === 'text');
    const nonTextBlocks = result.content.filter((b) => b.type !== 'text');
    expect(textBlocks).toHaveLength(1);
    expect(nonTextBlocks).toEqual([imageBlock]);
    const text = textBlocks[0]?.text ?? '';
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(4096);
    expect(text.startsWith('BLOCK1_START_')).toBe(true);
    expect(text.endsWith('_BLOCK2_END')).toBe(true);
    expect(hasBrokenSurrogatesOrReplacement(text)).toBe(false);
  });

  it('adapts effective tool output limit for small context windows while honoring opt-out and validation', () => {
    expect(resolveToolOutputLimits(undefined, 128_000).effectiveMaxBytes).toBe(32 * 1024);
    expect(resolveToolOutputLimits(undefined, 4096).effectiveMaxBytes).toBe(4096);
    expect(resolveToolOutputLimits(undefined, 256).effectiveMaxBytes).toBe(512);
    expect(
      resolveToolOutputLimits({ maxBytes: 16_000, adaptToContextWindow: false }, 4096)
        .effectiveMaxBytes
    ).toBe(16_000);
    expect(resolveToolOutputLimits({ maxBytes: 1024 }, 4096).effectiveMaxBytes).toBe(1024);
    expect(() => resolveToolOutputLimits({ maxBytes: 0 }, 128_000)).toThrow(/maxBytes/i);
  });

  for (const api of ['openai-completions', 'openai-responses'] as const) {
    it(`enforces 60KB multi-block tool output limit and scrub-before-truncate error safety over real Pi SDK (${api})`, async () => {
      const server = await startMockMagpieServer(async (ctx) => {
        const toolOutputs = getToolOutputsFromRequest(ctx, api);
        const bodyText = JSON.stringify(ctx.request.body);

        if (bodyText.includes('RUN_BIG_MULTI') && toolOutputs.length === 0) {
          await sendToolCallForApi(ctx, api, {
            id: 'call_big_1',
            name: 'emit_large_payload',
            args: { mode: 'multi', apiSecret: 'SYNTH_SECRET_BOUNDARY_998877' },
          });
          return;
        }
        if (bodyText.includes('RUN_BIG_ERROR') && toolOutputs.length <= 1) {
          await sendToolCallForApi(ctx, api, {
            id: 'call_err_2',
            name: 'emit_large_payload',
            args: { mode: 'error', apiSecret: 'SYNTH_SECRET_BOUNDARY_998877' },
          });
          return;
        }
        await sendTextForApi(ctx, api, [`ACK_${api}_${toolOutputs.length}`], {
          prompt_tokens: 300,
          completion_tokens: 20,
          total_tokens: 320,
          cached_tokens: 150,
        });
      });
      servers.push(server);

      const bigTool: HostToolDefinition = {
        name: 'emit_large_payload',
        label: 'Emit Large Payload',
        description: 'Synthetic large output tool for boundary verification',
        parameters: Type.Object({
          mode: Type.String(),
          apiSecret: Type.String(),
        }),
        async execute(_id, params) {
          const mode = (params as { mode: string; apiSecret: string }).mode;
          const secret = (params as { mode: string; apiSecret: string }).apiSecret;
          if (mode === 'error') {
            // Place secret right near the expected head/tail truncation cut point inside a 60KB error!
            const padBefore = 'E'.repeat(16_000);
            const padMid = 'M'.repeat(30_000);
            const padAfter = 'Z'.repeat(16_000);
            throw new Error(
              `ERR_HEAD_${padBefore}${secret}${padMid}${secret}${padAfter}_${secret}_ERR_TAIL`
            );
          }
          return {
            content: [
              { type: 'text', text: `MULTI_HEAD_中文_${'汉'.repeat(12_000)}` },
              { type: 'text', text: `${'🚀'.repeat(10_000)}_MULTI_TAIL_🎉` },
            ],
            details: { ok: true },
          };
        },
      };

      const host = await createExecutionHostSession({
        sessionId: `sess-out-${api}`,
        magpie: {
          api,
          baseUrl: server.baseUrl,
          modelId: 'magpie-23-step1',
          apiKey: 'mock-key-step1',
          contextWindow: 128_000,
        },
        tools: [{ tool: bigTool, sensitiveParams: ['apiSecret'], observableArgs: ['mode'] }],
        policy: { allowedTools: ['emit_large_payload'] },
      });

      try {
        // 1. 60KB+ multi-block output truncated <= 32 KiB BEFORE entering history & model request
        const r1 = await host.prompt('RUN_BIG_MULTI');
        expect(r1.outcome).toBe('completed');
        expect(r1.settled).toBe(true);
        expect(r1.toolCalls).toHaveLength(1);
        expect(r1.toolCalls[0]?.toolCallId).toContain('call_big_1');
        expect(r1.toolCalls[0]?.isError).toBe(false);
        const observedText = r1.toolCalls[0]?.resultText ?? '';
        expect(Buffer.byteLength(observedText, 'utf8')).toBeLessThanOrEqual(32 * 1024);
        expect(observedText.startsWith('MULTI_HEAD_中文_')).toBe(true);
        expect(observedText.endsWith('_MULTI_TAIL_🎉')).toBe(true);
        expect(observedText).toContain('not saved to disk');
        expect(hasBrokenSurrogatesOrReplacement(observedText)).toBe(false);

        // Verify the actual wire request sent to the model received the truncated tool result
        const secondReq = server.requests[1];
        expect(secondReq).toBeDefined();
        const wireToolText =
          api === 'openai-responses'
            ? String(
                secondReq?.body.input?.find((i) => i.type === 'function_call_output')?.output ?? ''
              )
            : String(secondReq?.body.messages?.find((m) => m.role === 'tool')?.content ?? '');
        expect(Buffer.byteLength(wireToolText, 'utf8')).toBeLessThanOrEqual(32 * 1024);
        expect(wireToolText).toContain('not saved to disk');
        expect(hasBrokenSurrogatesOrReplacement(wireToolText)).toBe(false);

        // 2. 60KB+ tool error with secret placed near cut boundaries -> ZERO secret or fragment leaks!
        const r2 = await host.prompt('RUN_BIG_ERROR');
        expect(r2.outcome).toBe('completed');
        expect(r2.toolCalls).toHaveLength(1);
        expect(r2.toolCalls[0]?.isError).toBe(true);
        const errText = r2.toolCalls[0]?.resultText ?? '';
        expect(Buffer.byteLength(errText, 'utf8')).toBeLessThanOrEqual(32 * 1024);
        expect(errText).toContain(REDACTED_VALUE);
        expect(errText).not.toContain('SYNTH_SECRET_BOUNDARY_998877');
        expect(errText).not.toContain('SYNTH_SECRET_BOUNDARY');
        expect(errText).not.toContain('BOUNDARY_998877');

        const errToolWireOutputs = server.requests.flatMap((req) =>
          api === 'openai-responses'
            ? (req.body.input ?? [])
                .filter((item) => item.type === 'function_call_output')
                .map((item) => String(item.output ?? ''))
            : (req.body.messages ?? [])
                .filter((msg) => msg.role === 'tool')
                .map((msg) => String(msg.content ?? ''))
        );
        const joinedToolOutputs = errToolWireOutputs.join('\n');
        expect(joinedToolOutputs).not.toContain('SYNTH_SECRET_BOUNDARY_998877');
        expect(joinedToolOutputs).not.toContain('SYNTH_SECRET_BOUNDARY');
        expect(joinedToolOutputs).not.toContain('BOUNDARY_998877');
        expect(JSON.stringify(r2.events)).not.toContain('SYNTH_SECRET_BOUNDARY');
        expect(JSON.stringify(host.getMessages())).not.toContain('SYNTH_SECRET_BOUNDARY');
      } finally {
        await host.dispose();
      }
    });
  }

  it('distinguishes unknown, reported, estimated, cumulative billing, and inputCache via Pi getContextUsage', async () => {
    let reqIndex = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      reqIndex += 1;
      if (reqIndex === 1) {
        // Turn 1: NO usage returned by upstream
        await ctx.sendTextChunks(['no-usage-reply']);
        return;
      }
      if (reqIndex === 2) {
        // Turn 2: explicit all-zero usage returned by upstream
        await ctx.sendTextChunks(['zero-usage-reply'], {
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        });
        return;
      }
      if (reqIndex === 3) {
        // Turn 3: valid usage with cache read
        await ctx.sendTextChunks(['reported-turn-3'], {
          usage: {
            prompt_tokens: 400,
            completion_tokens: 50,
            total_tokens: 450,
            cached_tokens: 200,
          },
        });
        return;
      }
      // Turn 4: higher occupancy so cumulative billing (450 + 680 = 1130) != current occupancy (680)
      await ctx.sendTextChunks(['reported-turn-4'], {
        usage: {
          prompt_tokens: 600,
          completion_tokens: 80,
          total_tokens: 680,
          cached_tokens: 300,
        },
      });
    });
    servers.push(server);

    const session = await createEngineSession({
      sessionId: 'sess-budget-01',
      magpie: {
        baseUrl: server.baseUrl,
        modelId: 'magpie-budget',
        apiKey: 'mock-key-budget',
        contextWindow: 4096,
      },
    });

    try {
      // Fresh empty session -> unknown
      const fresh = session.getContextUsage();
      expect(fresh.source).toBe('unknown');
      expect(fresh.tokens).toBeNull();
      expect(fresh.remainingTokens).toBeNull();
      expect(fresh.percent).toBeNull();
      expect(fresh.ratio).toBeNull();
      expect(fresh.contextWindow).toBe(4096);
      expect(fresh.compactionThresholdTokens).toBeNull();
      expect(fresh.cumulativeUsage.totalTokens).toBe(0);

      // Turn 1 (no usage from gateway) -> estimated via Pi native chars/4
      const r1 = await session.prompt('你好世界，测试无 usage 场景');
      expect(r1.outcome).toBe('completed');
      expect(r1.usage).toBeUndefined();
      expect(r1.inputCache?.status).toBe('missing');
      const u1 = session.getContextUsage();
      expect(u1.source).toBe('estimated');
      expect(u1.tokens).not.toBeNull();
      expect(u1.tokens ?? 0).toBeGreaterThan(0);
      expect(u1.remainingTokens).toBe(4096 - (u1.tokens ?? 0));
      expect(u1.ratio).toBeCloseTo((u1.tokens ?? 0) / 4096, 6);
      expect(u1.cumulativeUsage.totalTokens).toBe(0);

      // Turn 2 (all-zero usage) -> still estimated, cumulative still 0, inputCache zero_input
      const r2 = await session.prompt('测试全零 usage 场景');
      expect(r2.outcome).toBe('completed');
      expect(r2.inputCache?.status).toBe('zero_input');
      const u2 = session.getContextUsage();
      expect(u2.source).toBe('estimated');
      expect(u2.tokens ?? 0).toBeGreaterThan(u1.tokens ?? 0);
      expect(u2.cumulativeUsage.totalTokens).toBe(0);

      // Turn 3 (reported usage) -> source: 'reported', occupancy = 450, cumulative = 450, inputCache = 50%
      const r3 = await session.prompt('测试正常上报 usage');
      expect(r3.outcome).toBe('completed');
      expect(r3.inputCache?.status).toBe('measured');
      expect(r3.inputCache?.hitRate).toBe(0.5);
      const u3 = session.getContextUsage();
      expect(u3.source).toBe('reported');
      expect(u3.tokens).toBe(450);
      expect(u3.remainingTokens).toBe(4096 - 450);
      expect(u3.ratio).toBeCloseTo(450 / 4096, 6);
      expect(u3.percent).toBeCloseTo((450 / 4096) * 100, 6);
      expect(u3.cumulativeUsage.totalTokens).toBe(450);

      // Turn 4 (reported usage) -> occupancy = 680, cumulative billing = 450 + 680 = 1130!
      const r4 = await session.prompt('测试多轮当前占用与累积账单分离');
      expect(r4.outcome).toBe('completed');
      expect(r4.inputCache?.status).toBe('measured');
      expect(r4.inputCache?.hitRate).toBe(0.5);
      const u4 = session.getContextUsage();
      expect(u4.source).toBe('reported');
      expect(u4.tokens).toBe(680);
      expect(u4.remainingTokens).toBe(4096 - 680);
      expect(u4.cumulativeUsage.totalTokens).toBe(1130);
      expect(u4.cumulativeUsage.compactionTotalTokens).toBe(0);
    } finally {
      session.dispose();
    }
  });
});

describe('Stage 2.3 Step 2: Safe native compaction, redaction, overflow recovery, and transientContext', () => {
  it('adapts compaction reserveTokens and keepRecentTokens for small context windows and validates inputs', () => {
    const std = resolveEffectiveCompactionSettings(128_000, { enabled: true });
    expect(std).toEqual({
      enabled: true,
      reserveTokens: 16_384,
      keepRecentTokens: 20_000,
      thresholdTokens: 128_000 - 16_384,
    });

    const small = resolveEffectiveCompactionSettings(4096, { enabled: true });
    expect(small.enabled).toBe(true);
    expect(small.reserveTokens).toBe(1024);
    expect(small.thresholdTokens).toBe(3072);
    expect(small.keepRecentTokens).toBeGreaterThan(0);
    expect(small.keepRecentTokens).toBeLessThan(small.thresholdTokens);

    // Explicit values below contextWindow are honored verbatim
    const explicit = resolveEffectiveCompactionSettings(4096, {
      enabled: true,
      reserveTokens: 3200,
      keepRecentTokens: 200,
    });
    expect(explicit).toEqual({
      enabled: true,
      reserveTokens: 3200,
      keepRecentTokens: 200,
      thresholdTokens: 896,
    });

    // Oversized explicit values >= contextWindow are safely adapted
    const clamped = resolveEffectiveCompactionSettings(2048, {
      enabled: true,
      reserveTokens: 16_384,
      keepRecentTokens: 20_000,
    });
    expect(clamped.reserveTokens).toBeLessThan(2048);
    expect(clamped.thresholdTokens).toBeGreaterThan(0);
    expect(clamped.keepRecentTokens).toBeLessThan(2048);

    expect(() => resolveEffectiveCompactionSettings(4096, { reserveTokens: -1 })).toThrow(
      /reserveTokens/i
    );
    expect(() => resolveEffectiveCompactionSettings(4096, { keepRecentTokens: 1.5 })).toThrow(
      /keepRecentTokens/i
    );
  });

  it('keeps Stage 2.2 behavior by default and never blindly retries ordinary 503 network errors even when compaction is enabled', async () => {
    const server = await startMockMagpieServer(async (ctx) => {
      if (getRequestText(ctx.request).includes('TRIGGER_503')) {
        ctx.sendJsonError(503, 'upstream temporary 503');
        return;
      }
      await ctx.sendTextChunks(['normal-reply'], {
        usage: { prompt_tokens: 3900, completion_tokens: 50, total_tokens: 3950 },
      });
    });
    servers.push(server);

    // 1. Default disabled: even high usage > threshold does not auto-compact
    const hostOff = await createExecutionHostSession({
      sessionId: 'sess-default-off',
      magpie: {
        baseUrl: server.baseUrl,
        modelId: 'magpie-off',
        apiKey: 'mock-key-off',
        contextWindow: 4096,
      },
    });
    try {
      await hostOff.prompt('turn 1 '.repeat(60));
      const r2 = await hostOff.prompt('turn 2 '.repeat(60));
      expect(r2.outcome).toBe('completed');
      expect(r2.compactions).toBeUndefined();
      expect(r2.compactionUsage).toBeUndefined();
      expect(server.requests.filter(isSummarizationRequest)).toHaveLength(0);
      expect(hostOff.getContextUsage().compactionThresholdTokens).toBeNull();
    } finally {
      await hostOff.dispose();
    }

    server.clearRequests();

    // 2. Compaction enabled: ordinary 503 still fails immediately with 1 wire request (no blind retry)
    const hostOn = await createExecutionHostSession({
      sessionId: 'sess-503-no-retry',
      magpie: {
        baseUrl: server.baseUrl,
        modelId: 'magpie-on',
        apiKey: 'mock-key-on',
        contextWindow: 4096,
      },
      compaction: { enabled: true },
    });
    try {
      const r503 = await hostOn.prompt('TRIGGER_503');
      expect(r503.outcome).toBe('failed');
      expect(r503.settled).toBe(true);
      expect(r503.errorMessage).toContain('503');
      expect(server.requests).toHaveLength(1);
      expect(r503.compactions).toBeUndefined();
    } finally {
      await hostOn.dispose();
    }
  });

  for (const api of ['openai-completions', 'openai-responses'] as const) {
    it(`runs threshold auto-compaction & manual compaction cleanly over ${api} with separate usage and unpolluted inputCache`, async () => {
      let mainCount = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        if (isSummarizationRequest(ctx.request)) {
          const isManual = getRequestText(ctx.request).includes('FOCUS_MANUAL_CHECK');
          await sendTextForApi(
            ctx,
            api,
            [
              isManual
                ? '## Goal\nManual checkpoint summary.\n## Progress\n### Done\n- [x] manual'
                : '## Goal\nThreshold checkpoint summary.\n## Progress\n### Done\n- [x] auto',
            ],
            // Deliberately emit cached_tokens=0 on summarizer to prove it never pollutes main inputCache!
            { prompt_tokens: 180, completion_tokens: 40, total_tokens: 220, cached_tokens: 0 }
          );
          return;
        }
        mainCount += 1;
        if (mainCount === 1) {
          await sendTextForApi(ctx, api, [`reply-1-${'A'.repeat(400)}`], {
            prompt_tokens: 200,
            completion_tokens: 120,
            total_tokens: 320,
            cached_tokens: 100,
          });
          return;
        }
        if (mainCount === 2) {
          // Cross threshold (4096 - 1024 = 3072) -> triggers threshold auto-compaction!
          await sendTextForApi(ctx, api, [`reply-2-${'B'.repeat(400)}`], {
            prompt_tokens: 3000,
            completion_tokens: 200,
            total_tokens: 3200,
            cached_tokens: 2400,
          });
          return;
        }
        await sendTextForApi(ctx, api, [`reply-${mainCount}-${'C'.repeat(300)}`], {
          prompt_tokens: 500,
          completion_tokens: 60,
          total_tokens: 560,
          cached_tokens: 300,
        });
      });
      servers.push(server);

      const host = await createExecutionHostSession({
        sessionId: `sess-thresh-${api}`,
        magpie: {
          api,
          baseUrl: server.baseUrl,
          modelId: `magpie-thresh-${api}`,
          apiKey: 'mock-key-thresh',
          contextWindow: 4096,
        },
        compaction: {
          enabled: true,
          reserveTokens: 1024,
          keepRecentTokens: 120,
        },
      });

      try {
        expect(host.getContextUsage().compactionThresholdTokens).toBe(3072);

        const r1 = await host.prompt(`first-user-turn-${'X'.repeat(600)}`);
        expect(r1.outcome).toBe('completed');
        expect(r1.compactions).toBeUndefined();

        const observedEvents: EngineEvent[] = [];
        const r2 = await host.prompt(`second-user-turn-${'Y'.repeat(600)}`, {
          onEvent: (ev) => observedEvents.push(ev),
        });
        expect(r2.outcome).toBe('completed');
        expect(r2.settled).toBe(true);

        // Threshold auto-compaction ran!
        expect(r2.compactions).toHaveLength(1);
        expect(r2.compactions?.[0]?.reason).toBe('threshold');
        expect(r2.compactions?.[0]?.outcome).toBe('completed');
        expect(r2.compactions?.[0]?.willRetry).toBe(false);
        expect(r2.compactions?.[0]?.tokensBefore).toBeGreaterThan(0);

        // Main usage & inputCache MUST NOT be polluted by compaction summarization call!
        expect(r2.usage?.totalTokens).toBe(3200);
        expect(r2.compactionUsage?.totalTokens).toBe(220);
        expect(r2.inputCache?.status).toBe('measured');
        expect(r2.inputCache?.totalInputTokens).toBe(3000);
        expect(r2.inputCache?.cacheReadTokens).toBe(2400);
        expect(r2.inputCache?.hitRate).toBeCloseTo(0.8, 6);

        const eventTypes = observedEvents.map((e) => e.type);
        expect(eventTypes).toContain('compaction_start');
        expect(eventTypes).toContain('compaction_end');
        expect(eventTypes.indexOf('compaction_end')).toBeLessThan(
          eventTypes.indexOf('session_settled')
        );

        // Immediately after compaction (before next LLM response), occupancy is 'unknown'
        const afterCompactUsage = host.getContextUsage();
        expect(afterCompactUsage.source).toBe('unknown');
        expect(afterCompactUsage.tokens).toBeNull();
        expect(afterCompactUsage.remainingTokens).toBeNull();
        expect(afterCompactUsage.cumulativeUsage.compactionTotalTokens).toBe(220);
        expect(afterCompactUsage.cumulativeUsage.totalTokens).toBe(320 + 3200 + 220);

        // getMessages() reflects the current compacted session view (contains compactionSummary, omits compacted turn 1)
        const viewAfterAuto = host.getMessages();
        expect(viewAfterAuto.some((m) => m.role === 'compactionSummary')).toBe(true);
        expect(JSON.stringify(viewAfterAuto)).toContain('Threshold checkpoint summary.');
        expect(JSON.stringify(viewAfterAuto)).not.toContain('first-user-turn-');

        // Turn 3 after compaction restores 'reported' context usage
        const r3 = await host.prompt(`third-user-turn-${'Z'.repeat(600)}`);
        expect(r3.outcome).toBe('completed');
        const u3 = host.getContextUsage();
        expect(u3.source).toBe('reported');
        expect(u3.tokens).toBe(560);
        expect(u3.remainingTokens).toBe(4096 - 560);

        // Turn 4 to accumulate enough new content, then manual compact()
        await host.prompt(`fourth-user-turn-${'W'.repeat(600)}`);
        const manualEvents: EngineEvent[] = [];
        const manualRes = await host.compact({
          runId: 'manual-compact-1',
          customInstructions: 'FOCUS_MANUAL_CHECK',
          onEvent: (ev) => manualEvents.push(ev),
        });
        expect(manualRes.outcome).toBe('completed');
        expect(manualRes.settled).toBe(true);
        expect(manualRes.compacted).toBe(true);
        expect(manualRes.summary).toContain('Manual checkpoint summary.');
        expect(manualRes.usage?.totalTokens).toBe(220);
        expect(manualEvents.map((e) => e.type)).toEqual(['compaction_start', 'compaction_end']);
        expect(host.getContextUsage().source).toBe('unknown');

        // Calling manual compact() again immediately returns clean failed result ("Already compacted")
        const alreadyRes = await host.compact();
        expect(alreadyRes.outcome).toBe('failed');
        expect(alreadyRes.settled).toBe(true);
        expect(alreadyRes.compacted).toBe(false);
        expect(alreadyRes.errorMessage).toMatch(/already compacted/i);
      } finally {
        await host.dispose();
      }
    });

    it(`recovers from explicit context overflow at most once without re-running completed tools or misreading first agent_end (${api})`, async () => {
      let toolExecCount = 0;
      let overflowSentCount = 0;
      let forceDoubleOverflow = false;

      const server = await startMockMagpieServer(async (ctx) => {
        if (isSummarizationRequest(ctx.request)) {
          await sendTextForApi(
            ctx,
            api,
            ['## Goal\nOverflow recovery summary.\n## Progress\n### Done\n- [x] compacted'],
            { prompt_tokens: 150, completion_tokens: 30, total_tokens: 180 }
          );
          return;
        }

        const toolOutputs = getToolOutputsFromRequest(ctx, api);
        const bodyText = getRequestText(ctx.request);

        if (
          bodyText.includes('OVERFLOW_WITH_TOOL') ||
          bodyText.includes('Overflow recovery summary.')
        ) {
          if (toolOutputs.length === 0) {
            await sendToolCallForApi(ctx, api, {
              id: 'call_once_1',
              name: 'single_run_probe',
              args: { tag: 'once-only' },
            });
            return;
          }
          // First tool-backfill request triggers explicit provider context overflow!
          if (overflowSentCount === 0 || forceDoubleOverflow) {
            overflowSentCount += 1;
            if (forceDoubleOverflow && overflowSentCount > 1) {
              // Ensure retried turn's timestamp is strictly after compactionEntry.timestamp (ms resolution).
              await ctx.wait(5);
            }
            if (api === 'openai-responses') {
              await ctx.sendResponsesFailedEvent(
                'context_length_exceeded',
                'Your input exceeds the context window of this model.'
              );
              return;
            }
            ctx.sendJsonError(
              400,
              "This model's maximum context length is 4096 tokens. However, your messages resulted in 5000 tokens."
            );
            return;
          }
          await sendTextForApi(ctx, api, ['RECOVERED_FINAL_ANSWER'], {
            prompt_tokens: 600,
            completion_tokens: 25,
            total_tokens: 625,
            cached_tokens: 300,
          });
          return;
        }

        if (bodyText.includes('WARMUP_TURN')) {
          await sendTextForApi(ctx, api, [`warmup-ack-${'P'.repeat(700)}`], {
            prompt_tokens: 300,
            completion_tokens: 100,
            total_tokens: 400,
          });
          return;
        }

        await sendTextForApi(ctx, api, ['fallback-ok']);
      });
      servers.push(server);

      const probeTool: HostToolDefinition = {
        name: 'single_run_probe',
        label: 'Single Run Probe',
        description:
          'Counts exact executions to prove completed tools are never re-executed on overflow retry',
        parameters: Type.Object({ tag: Type.String() }),
        async execute(_id, params) {
          toolExecCount += 1;
          return {
            content: [
              {
                type: 'text',
                text: `probe-result(${(params as { tag: string }).tag})-${'R'.repeat(600)}`,
              },
            ],
            details: { execCount: toolExecCount },
          };
        },
      };

      const host = await createExecutionHostSession({
        sessionId: `sess-overflow-${api}`,
        magpie: {
          api,
          baseUrl: server.baseUrl,
          modelId: `magpie-overflow-${api}`,
          apiKey: 'mock-key-overflow',
          contextWindow: 4096,
        },
        tools: [probeTool],
        policy: { allowedTools: ['single_run_probe'] },
        compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 120 },
      });

      try {
        await host.prompt(`WARMUP_TURN ${'Q'.repeat(800)}`);
        const res = await host.prompt(`OVERFLOW_WITH_TOOL ${'U'.repeat(600)}`);
        expect(res.outcome).toBe('completed');
        expect(res.settled).toBe(true);
        expect(res.text).toBe('RECOVERED_FINAL_ANSWER');
        // Completed tool ran EXACTLY ONCE — never re-executed after overflow compaction!
        expect(toolExecCount).toBe(1);
        expect(overflowSentCount).toBe(1);

        // Two agent_end events (before and after overflow retry); run finalized only after recovery!
        const agentEndEvents = res.events.filter((e) => e.type === 'agent_end');
        expect(agentEndEvents.length).toBeGreaterThanOrEqual(2);
        expect(res.compactions).toHaveLength(1);
        expect(res.compactions?.[0]?.reason).toBe('overflow');
        expect(res.compactions?.[0]?.outcome).toBe('completed');
        expect(res.compactions?.[0]?.willRetry).toBe(true);
        // Compaction usage accounts for every summarization call in this overflow recovery
        // while staying strictly separated from main turn usage (625).
        const overflowSumReqs = server.requests.filter(isSummarizationRequest);
        expect(overflowSumReqs.length).toBeGreaterThanOrEqual(1);
        expect(res.compactionUsage?.totalTokens).toBe(overflowSumReqs.length * 180);
        expect(res.usage?.totalTokens).toBe(625);

        // Verify at-most-one overflow retry cap when the retried attempt STILL overflows!
        forceDoubleOverflow = true;
        overflowSentCount = 0;
        const capRes = await host.prompt(`OVERFLOW_WITH_TOOL ${'V'.repeat(800)}`);
        expect(capRes.outcome).toBe('failed');
        expect(capRes.settled).toBe(true);
        // Tool ran once for this new run, overflow happened twice (initial + 1 retry), NEVER a 3rd retry!
        expect(toolExecCount).toBe(2);
        expect(overflowSentCount).toBe(2);
        const overflowCompactions = (capRes.compactions ?? []).filter(
          (c) => c.reason === 'overflow'
        );
        // At most one overflow compaction+retry is ever executed; any subsequent overflow event is rejected without retry.
        expect(overflowCompactions.filter((c) => c.outcome === 'completed')).toHaveLength(1);
        expect(overflowCompactions[0]?.willRetry).toBe(true);
        for (const extra of overflowCompactions.slice(1)) {
          expect(extra.outcome).toBe('failed');
          expect(extra.willRetry).toBe(false);
        }
      } finally {
        await host.dispose();
      }
    });
  }

  it('redacts tool args/errors across full history, split-turn prefix, previousSummary, and returned summary in both redact-all and sensitive-only modes', async () => {
    const SECRET_API_KEY = 'SYNTH_SECRET_APIKEY_A1';
    const SECRET_CUSTOM = 'SYNTH_SECRET_CUSTOM_B2';
    const OPAQUE_ARG = 'SYNTH_OPAQUE_REDACTALL_C3';
    const OBSERVABLE_OK = 'SYNTH_OBSERVABLE_OK_D4';
    const ERR_SECRET = 'SYNTH_ERR_SECRET_E5';

    for (const mode of ['redact-all', 'sensitive-only'] as const) {
      const receivedRawArgs: unknown[] = [];
      let callSeq = 0;
      let summaryCallCount = 0;
      let compactionRound = 1;
      const FIRST_SUMMARY_CARRYOVER_MARKER = `FIRST_SUMMARY_UNIQUE_CARRYOVER_${mode}_901`;

      const server = await startMockMagpieServer(async (ctx) => {
        if (isSummarizationRequest(ctx.request)) {
          summaryCallCount += 1;
          const carryover = compactionRound === 1 ? ` ${FIRST_SUMMARY_CARRYOVER_MARKER}` : '';
          // Deliberately echo known sensitive values in the summarizer's reply to verify
          // post-summary protection scrubs them BEFORE committing compactionSummary!
          await ctx.sendTextChunks(
            [
              `## Goal\nSummary #${summaryCallCount} (${OBSERVABLE_OK})${carryover} leaked=${SECRET_API_KEY} and ${SECRET_CUSTOM}`,
            ],
            { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } }
          );
          return;
        }

        const bodyText = getRequestText(ctx.request);
        const toolOutputs = getToolOutputsFromRequest(ctx, 'openai-completions');

        if (bodyText.includes('STEP_TOOL_OK') && toolOutputs.length === 0) {
          callSeq += 1;
          await ctx.sendToolCall({
            id: `call_sec_${mode}_${callSeq}`,
            name: 'secure_lookup',
            argumentsJson: JSON.stringify({
              publicCode: OBSERVABLE_OK,
              opaqueTag: OPAQUE_ARG,
              apiKey: SECRET_API_KEY,
              privateMemo: SECRET_CUSTOM,
              shouldFail: false,
            }),
          });
          return;
        }
        if (bodyText.includes('STEP_TOOL_ERR') && toolOutputs.length === 1) {
          callSeq += 1;
          await ctx.sendToolCall({
            id: `call_err_${mode}_${callSeq}`,
            name: 'secure_lookup',
            argumentsJson: JSON.stringify({
              publicCode: OBSERVABLE_OK,
              opaqueTag: OPAQUE_ARG,
              apiKey: ERR_SECRET,
              privateMemo: SECRET_CUSTOM,
              shouldFail: true,
            }),
          });
          return;
        }
        if (bodyText.includes('STEP_SPLIT_TURN')) {
          if (toolOutputs.length === 2) {
            callSeq += 1;
            await ctx.sendToolCall({
              id: `call_split_a_${mode}_${callSeq}`,
              name: 'secure_lookup',
              argumentsJson: JSON.stringify({
                publicCode: OBSERVABLE_OK,
                opaqueTag: OPAQUE_ARG,
                apiKey: SECRET_API_KEY,
                privateMemo: SECRET_CUSTOM,
                shouldFail: false,
              }),
            });
            return;
          }
          if (toolOutputs.length === 3) {
            callSeq += 1;
            await ctx.sendToolCall({
              id: `call_split_b_${mode}_${callSeq}`,
              name: 'secure_lookup',
              argumentsJson: JSON.stringify({
                publicCode: OBSERVABLE_OK,
                opaqueTag: OPAQUE_ARG,
                apiKey: SECRET_API_KEY,
                privateMemo: SECRET_CUSTOM,
                shouldFail: false,
              }),
            });
            return;
          }
        }
        await ctx.sendTextChunks([`done-${mode}-${'M'.repeat(450)}`], {
          usage: { prompt_tokens: 300, completion_tokens: 50, total_tokens: 350 },
        });
      });
      servers.push(server);

      const secureTool: HostToolDefinition = {
        name: 'secure_lookup',
        label: 'Secure Lookup',
        description: 'Synthetic tool with sensitive and observable params',
        parameters: Type.Object({
          publicCode: Type.String(),
          opaqueTag: Type.String(),
          apiKey: Type.String(),
          privateMemo: Type.String(),
          shouldFail: Type.Boolean(),
        }),
        async execute(_id, params) {
          receivedRawArgs.push(params);
          const p = params as { shouldFail: boolean; apiKey: string; publicCode: string };
          if (p.shouldFail) {
            throw new Error(`Synthetic failure echoing ${p.apiKey} and ${SECRET_CUSTOM}`);
          }
          return {
            content: [{ type: 'text', text: `ok-result(${p.publicCode})-${'K'.repeat(500)}` }],
            details: {},
          };
        },
      };

      const host = await createExecutionHostSession({
        sessionId: `sess-sec-${mode}`,
        magpie: {
          baseUrl: server.baseUrl,
          modelId: `magpie-sec-${mode}`,
          apiKey: 'mock-key-sec',
          contextWindow: 4096,
        },
        tools: [
          {
            tool: secureTool,
            sensitiveParams: ['privateMemo'],
            observableArgs: ['publicCode'],
          },
        ],
        policy: { allowedTools: ['secure_lookup'] },
        redaction: { mode },
        compaction: { enabled: false, keepRecentTokens: 150 },
      });

      try {
        await host.prompt(`STEP_TOOL_OK ${'A'.repeat(400)}`);
        await host.prompt(`STEP_TOOL_ERR ${'B'.repeat(400)}`);
        // Multi-tool turn so manual compaction with small keepRecentTokens triggers a SPLIT-TURN!
        await host.prompt(`STEP_SPLIT_TURN ${'C'.repeat(400)}`);

        // Real tool execute MUST still receive untouched raw arguments!
        expect(receivedRawArgs.length).toBe(4);
        expect(receivedRawArgs[0]).toEqual({
          publicCode: OBSERVABLE_OK,
          opaqueTag: OPAQUE_ARG,
          apiKey: SECRET_API_KEY,
          privateMemo: SECRET_CUSTOM,
          shouldFail: false,
        });

        // 1st compaction (covers full history + split-turn prefix!)
        const c1 = await host.compact();
        expect(c1.outcome).toBe('completed');
        expect(c1.compacted).toBe(true);

        const sumReqs1 = server.requests.filter(isSummarizationRequest);
        // Verify outbound summarization requests cover both prior history and split-turn content
        // without locking onto a hard-coded internal segment count.
        expect(sumReqs1.length).toBeGreaterThanOrEqual(1);
        const combinedSum1Text = sumReqs1.map(getRequestText).join('\n');
        expect(combinedSum1Text).toContain('STEP_TOOL_OK');
        expect(combinedSum1Text).toContain('STEP_SPLIT_TURN');
        for (const req of sumReqs1) {
          const text = getRequestText(req);
          expect(text).not.toContain(SECRET_API_KEY);
          expect(text).not.toContain(SECRET_CUSTOM);
          expect(text).not.toContain(ERR_SECRET);
          expect(text).toContain(OBSERVABLE_OK); // Positive control!
          if (mode === 'redact-all') {
            expect(text).not.toContain(OPAQUE_ARG);
          } else {
            expect(text).toContain(OPAQUE_ARG); // Positive control for sensitive-only!
          }
        }

        // Post-summary protection scrubbed echoed sensitive values BEFORE committing!
        expect(c1.summary).not.toContain(SECRET_API_KEY);
        expect(c1.summary).not.toContain(SECRET_CUSTOM);
        expect(c1.summary).toContain(REDACTED_VALUE);
        expect(c1.summary).toContain(OBSERVABLE_OK);
        expect(JSON.stringify(host.getMessages())).not.toContain(SECRET_API_KEY);
        expect(JSON.stringify(host.getMessages())).not.toContain(SECRET_CUSTOM);
        expect(JSON.stringify(host.getMessages())).not.toContain(ERR_SECRET);

        // 2nd compaction verifies prior summary content carries over cleanly without secrets
        // (asserting summary #1's unique positive marker instead of Pi XML tag formatting).
        compactionRound = 2;
        await host.prompt(`post-compact-turn-1 ${'D'.repeat(500)}`);
        await host.prompt(`post-compact-turn-2 ${'E'.repeat(500)}`);
        const beforeC2 = server.requests.length;
        const c2 = await host.compact();
        expect(c2.outcome).toBe('completed');
        const sumReqs2 = server.requests.slice(beforeC2).filter(isSummarizationRequest);
        expect(sumReqs2.length).toBeGreaterThanOrEqual(1);
        const combinedSum2Text = sumReqs2.map(getRequestText).join('\n');
        expect(combinedSum2Text).toContain(FIRST_SUMMARY_CARRYOVER_MARKER);
        for (const req of sumReqs2) {
          const text = getRequestText(req);
          expect(text).not.toContain(SECRET_API_KEY);
          expect(text).not.toContain(SECRET_CUSTOM);
        }
      } finally {
        await host.dispose();
      }
    }
  });

  it('rejects compaction fail-closed on guard error, HTTP 500, length truncation, abort, and mid-compaction dispose without committing corrupted summary', async () => {
    const SECRET_IN_ERR = 'SYNTH_ERR_LEAK_GUARD_999';
    let summaryMode: 'length' | 'http500' | 'slow_abort' | 'ok' = 'length';
    let onSlowSummaryStarted: (() => void) | undefined;

    const server = await startMockMagpieServer(async (ctx) => {
      if (isSummarizationRequest(ctx.request)) {
        if (summaryMode === 'length') {
          await ctx.sendTextChunks(['partial truncated summary...'], { finishReason: 'length' });
          return;
        }
        if (summaryMode === 'http500') {
          ctx.sendJsonError(500, `summarizer crashed near ${SECRET_IN_ERR}`);
          return;
        }
        if (summaryMode === 'slow_abort') {
          await ctx.sendTextChunks(['slow-1', 'slow-2', 'slow-3'], {
            onAfterChunk: async (index) => {
              if (index === 0) {
                onSlowSummaryStarted?.();
                await ctx.waitUntilAborted();
              }
            },
          });
          return;
        }
        await ctx.sendTextChunks(['## Goal\nClean summary after recovery.']);
        return;
      }
      const toolOutputs = getToolOutputsFromRequest(ctx, 'openai-completions');
      if (getRequestText(ctx.request).includes('SEED_SECRET') && toolOutputs.length === 0) {
        await ctx.sendToolCall({
          id: 'call_seed_1',
          name: 'seed_tool',
          argumentsJson: JSON.stringify({ apiKey: SECRET_IN_ERR }),
        });
        return;
      }
      await ctx.sendTextChunks([`ack-${'N'.repeat(500)}`]);
    });
    servers.push(server);

    const disposedTools: string[] = [];
    const seedTool: HostToolDefinition = {
      name: 'seed_tool',
      label: 'Seed Tool',
      description: 'Seeds a known sensitive arg',
      parameters: Type.Object({ apiKey: Type.String() }),
      async execute() {
        return { content: [{ type: 'text', text: `seeded-${'S'.repeat(400)}` }], details: {} };
      },
    };

    const host = await createExecutionHostSession({
      sessionId: 'sess-fail-closed',
      magpie: {
        baseUrl: server.baseUrl,
        modelId: 'magpie-fail-closed',
        apiKey: 'mock-key-fc',
        contextWindow: 4096,
      },
      tools: [
        {
          tool: seedTool,
          dispose: () => {
            disposedTools.push('seed_tool');
          },
        },
      ],
      policy: { allowedTools: ['seed_tool'] },
      compaction: { enabled: false, keepRecentTokens: 80 },
    });

    try {
      await host.prompt(`SEED_SECRET ${'A'.repeat(400)}`);
      await host.prompt(`second-msg ${'B'.repeat(400)}`);

      // 1. Truncated summary (finish_reason: 'length') -> rejected, NOT committed, NOT misreported as aborted!
      summaryMode = 'length';
      const lenRes = await host.compact();
      expect(lenRes.outcome).toBe('failed');
      expect(lenRes.settled).toBe(true);
      expect(lenRes.compacted).toBe(false);
      expect(lenRes.errorMessage).toMatch(/token cap|incomplete/i);
      expect(host.getMessages().some((m) => m.role === 'compactionSummary')).toBe(false);

      // 2. Summarizer HTTP 500 echoing secret -> rejected, secret scrubbed from errorMessage & events, NOT committed!
      summaryMode = 'http500';
      const errRes = await host.compact();
      expect(errRes.outcome).toBe('failed');
      expect(errRes.settled).toBe(true);
      expect(errRes.compacted).toBe(false);
      expect(errRes.errorMessage).toContain(REDACTED_VALUE);
      expect(errRes.errorMessage).not.toContain(SECRET_IN_ERR);
      expect(JSON.stringify(errRes.events)).not.toContain(SECRET_IN_ERR);
      expect(host.getMessages().some((m) => m.role === 'compactionSummary')).toBe(false);

      // 3. Mid-flight abort of manual compaction -> aborts HTTP socket, does NOT commit, session remains reusable!
      summaryMode = 'slow_abort';
      const abortSummaryStarted = createDeferred<void>();
      onSlowSummaryStarted = () => abortSummaryStarted.resolve();
      const beforeAbortIdx = server.requests.length;
      const ac = new AbortController();
      const abortPromise = host.compact({ signal: ac.signal });
      await withTimeout(abortSummaryStarted.promise, 5_000, 'manual compaction request arrival');
      ac.abort();
      const abortRes = await abortPromise;
      expect(abortRes.outcome).toBe('aborted');
      expect(abortRes.settled).toBe(true);
      expect(abortRes.compacted).toBe(false);
      expect(host.getMessages().some((m) => m.role === 'compactionSummary')).toBe(false);
      const abortedSumReq = server.requests[beforeAbortIdx];
      expect(abortedSumReq).toBeDefined();
      expect((await abortedSumReq?.closed)?.aborted).toBe(true);

      // Session remains reusable after abort!
      summaryMode = 'ok';
      const okRes = await host.compact();
      expect(okRes.outcome).toBe('completed');
      expect(okRes.compacted).toBe(true);
    } finally {
      await host.dispose();
    }
    expect(disposedTools).toEqual(['seed_tool']);

    // 4. Mid-compaction dispose -> settles without hanging, runs cleanup hook, rejects further calls
    const hostDispose = await createExecutionHostSession({
      sessionId: 'sess-dispose-mid-compact',
      magpie: {
        baseUrl: server.baseUrl,
        modelId: 'magpie-dispose-mid',
        apiKey: 'mock-key-dm',
        contextWindow: 4096,
      },
      tools: [
        {
          tool: seedTool,
          dispose: () => {
            disposedTools.push('dispose_mid_tool');
          },
        },
      ],
      policy: { allowedTools: ['seed_tool'] },
      compaction: { enabled: false, keepRecentTokens: 80 },
    });
    await hostDispose.prompt(`turn-a ${'X'.repeat(500)}`);
    await hostDispose.prompt(`turn-b ${'Y'.repeat(500)}`);
    summaryMode = 'slow_abort';
    const disposeSummaryStarted = createDeferred<void>();
    onSlowSummaryStarted = () => disposeSummaryStarted.resolve();
    const compactInFlight = hostDispose.compact();
    await withTimeout(disposeSummaryStarted.promise, 5_000, 'dispose-mid-compact request arrival');
    const disposeResult = await hostDispose.dispose();
    const settledCompact = await compactInFlight;
    expect(disposeResult.cleanupErrors).toEqual([]);
    expect(settledCompact.outcome).toBe('aborted');
    expect(settledCompact.settled).toBe(true);
    expect(settledCompact.compacted).toBe(false);
    expect(disposedTools).toContain('dispose_mid_tool');
    await expect(hostDispose.compact()).rejects.toThrow(/disposed/i);
  });

  it('protects transientContext across split-turn overflow tool backfill and never resurrects revoked tools after compaction', async () => {
    const TRANSIENT_MARKER = 'SYNTH_TRANSIENT_SPLIT_T9';
    let overflowOnce = false;
    let probeExecs = 0;

    const server = await startMockMagpieServer(async (ctx) => {
      if (isSummarizationRequest(ctx.request)) {
        await ctx.sendTextChunks(['## Goal\nSplit-turn checkpoint summary.'], {
          usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 },
        });
        return;
      }

      const bodyText = getRequestText(ctx.request);
      const toolOutputs = getToolOutputsFromRequest(ctx, 'openai-completions');

      if (bodyText.includes('MEMORY_RECALL_REVOKED') && toolOutputs.length === 0) {
        // Model attempts to call revoked tool from memory after compaction!
        await ctx.sendToolCall({
          id: 'call_revoked_after_compact',
          name: 'split_probe',
          argumentsJson: JSON.stringify({ step: 'after-revoke' }),
        });
        return;
      }

      if (
        bodyText.includes('SPLIT_TRANSIENT_RUN') ||
        (bodyText.includes('Split-turn checkpoint summary.') &&
          !bodyText.includes('plain next turn') &&
          !bodyText.includes('extra-turn-before-manual') &&
          !bodyText.includes('MEMORY_RECALL_REVOKED'))
      ) {
        if (toolOutputs.length === 0) {
          await ctx.sendToolCall({
            id: 'call_split_t1',
            name: 'split_probe',
            argumentsJson: JSON.stringify({ step: 'first' }),
          });
          return;
        }
        if (toolOutputs.length === 1 && !overflowOnce) {
          overflowOnce = true;
          ctx.sendJsonError(
            400,
            "This model's maximum context length is 4096 tokens. However, your messages resulted in 5000 tokens."
          );
          return;
        }
        await ctx.sendTextChunks(['SPLIT_TRANSIENT_DONE'], {
          usage: {
            prompt_tokens: 400,
            completion_tokens: 20,
            total_tokens: 420,
            cached_tokens: 200,
          },
        });
        return;
      }

      await ctx.sendTextChunks(['PLAIN_FOLLOWUP_DONE'], {
        usage: { prompt_tokens: 200, completion_tokens: 15, total_tokens: 215, cached_tokens: 100 },
      });
    });
    servers.push(server);

    const splitTool: HostToolDefinition = {
      name: 'split_probe',
      label: 'Split Probe',
      description: 'Produces large tool result to force split-turn cut point on overflow',
      parameters: Type.Object({ step: Type.String() }),
      async execute() {
        probeExecs += 1;
        return {
          content: [{ type: 'text', text: `split-tool-payload-${'T'.repeat(1200)}` }],
          details: {},
        };
      },
    };

    const host = await createExecutionHostSession({
      sessionId: 'sess-split-transient-revoke',
      magpie: {
        baseUrl: server.baseUrl,
        modelId: 'magpie-split',
        apiKey: 'mock-key-split',
        contextWindow: 4096,
      },
      tools: [splitTool],
      policy: { allowedTools: ['split_probe'] },
      // Tiny keepRecentTokens so toolResult (300 tokens) keeps assistant(toolCall)+toolResult
      // while folding this run's user message into the split-turn summary!
      compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 200 },
    });

    try {
      const r1 = await host.prompt(`SPLIT_TRANSIENT_RUN ${'U'.repeat(900)}`, {
        transientContext: { label: 'ephemeral-note', content: TRANSIENT_MARKER },
      });
      expect(r1.outcome).toBe('completed');
      expect(r1.text).toBe('SPLIT_TRANSIENT_DONE');
      expect(probeExecs).toBe(1);

      // 1. Outbound summarization requests MUST NEVER contain transientContext!
      const sumReqs = server.requests.filter(isSummarizationRequest);
      expect(sumReqs.length).toBeGreaterThanOrEqual(1);
      for (const req of sumReqs) {
        expect(getRequestText(req)).not.toContain(TRANSIENT_MARKER);
      }

      // 2. Retry main request after split-turn compaction MUST contain transientContext,
      //    placed BEFORE assistant(toolCall) and toolResult — NEVER after the last toolResult!
      const retryReq = server.requests[server.requests.length - 1];
      if (!retryReq) {
        throw new Error('Expected retry wire request after split-turn overflow compaction.');
      }
      const entries = getOrderedWireEntries(retryReq, 'openai-completions');
      const transientIdx = entries.findIndex((e) => e.text.includes(TRANSIENT_MARKER));
      const toolIdx = entries.findIndex((e) => e.roleOrType === 'tool');
      expect(transientIdx).toBeGreaterThan(0);
      expect(toolIdx).toBeGreaterThan(transientIdx);
      expect(entries[entries.length - 1]?.roleOrType).toBe('tool');

      // 3. History NEVER contains transientContext!
      expect(JSON.stringify(host.getMessages())).not.toContain(TRANSIENT_MARKER);

      // 4. Next prompt without transientContext has ZERO residual transientContext!
      const beforeNext = server.requests.length;
      const r2 = await host.prompt('plain next turn');
      expect(r2.outcome).toBe('completed');
      const nextReq = server.requests[beforeNext];
      if (!nextReq) {
        throw new Error('Expected next wire request after split-turn run.');
      }
      expect(getRequestText(nextReq)).not.toContain(TRANSIENT_MARKER);

      // 5. Revoke tool -> compact -> next prompt: revoked tool NEVER resurrects in declarations or execution!
      expect(host.revokeTool('split_probe')).toBe(true);
      await host.prompt(`extra-turn-before-manual ${'F'.repeat(900)}`);
      const cManual = await host.compact();
      expect(cManual.outcome).toBe('completed');

      const beforeRevokedCheck = server.requests.length;
      const rRevoked = await host.prompt('MEMORY_RECALL_REVOKED');
      expect(rRevoked.outcome).toBe('completed');
      const postCompactReq = server.requests[beforeRevokedCheck];
      expect(postCompactReq?.body.tools).toBeUndefined();
      // Even if model calls revoked tool from memory, real execute runs 0 times and error maps to [TOOL_REVOKED]!
      expect(probeExecs).toBe(1);
      expect(rRevoked.toolCalls[0]?.isError).toBe(true);
      expect(rRevoked.toolCalls[0]?.resultText).toContain('[TOOL_REVOKED]');
    } finally {
      await host.dispose();
    }
  });

  it('rejects blank/whitespace summary from model without committing (fail-closed)', async () => {
    const server = await startMockMagpieServer(async (ctx) => {
      if (isSummarizationRequest(ctx.request)) {
        await ctx.sendTextChunks(['   \n\t  ']);
        return;
      }
      await ctx.sendTextChunks([`ack-${'G'.repeat(500)}`]);
    });
    servers.push(server);

    const hostBlank = await createExecutionHostSession({
      sessionId: 'sess-blank-summary',
      magpie: {
        baseUrl: server.baseUrl,
        modelId: 'magpie-blank',
        apiKey: 'mock-key-blank',
        contextWindow: 4096,
      },
      compaction: { enabled: false, keepRecentTokens: 80 },
    });
    try {
      await hostBlank.prompt(`turn1 ${'A'.repeat(450)}`);
      await hostBlank.prompt(`turn2 ${'B'.repeat(450)}`);
      const res = await hostBlank.compact();
      expect(res.outcome).toBe('failed');
      expect(res.settled).toBe(true);
      expect(res.compacted).toBe(false);
      expect(res.errorMessage).toMatch(/empty summary/i);
      expect(hostBlank.getMessages().some((m) => m.role === 'compactionSummary')).toBe(false);
    } finally {
      await hostBlank.dispose();
    }
  });

  it('protects transientContext across split-turn overflow on openai-responses and stays isolated from HOME/USERPROFILE/PI_CODING_AGENT_DIR', async () => {
    const TRANSIENT_RESP = 'SYNTH_RESP_TRANSIENT_R7';
    let overflowed = false;
    let execs = 0;

    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevPiDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = '/nonexistent/isolated-home-23';
    process.env.USERPROFILE = 'Z:\\nonexistent\\isolated-user-23';
    process.env.PI_CODING_AGENT_DIR = '/nonexistent/isolated-pi-23';

    const server = await startMockMagpieServer(async (ctx) => {
      if (isSummarizationRequest(ctx.request)) {
        await ctx.sendResponsesTextChunks(['## Goal\nResponses split checkpoint.'], {
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        });
        return;
      }
      const bodyText = getRequestText(ctx.request);
      const toolOutputs = getToolOutputsFromRequest(ctx, 'openai-responses');
      if (toolOutputs.length === 0 && bodyText.includes('RESP_SPLIT_RUN')) {
        await ctx.sendResponsesToolCall({
          callId: 'call_resp_split_1',
          name: 'resp_split_tool',
          argumentsJson: JSON.stringify({ q: 'probe' }),
        });
        return;
      }
      if (toolOutputs.length === 1 && !overflowed) {
        overflowed = true;
        await ctx.sendResponsesFailedEvent(
          'context_length_exceeded',
          'Your input exceeds the context window of this model.'
        );
        return;
      }
      await ctx.sendResponsesTextChunks(['RESP_SPLIT_OK'], {
        usage: { prompt_tokens: 300, completion_tokens: 20, total_tokens: 320, cached_tokens: 150 },
      });
    });
    servers.push(server);

    const tool: HostToolDefinition = {
      name: 'resp_split_tool',
      label: 'Resp Split Tool',
      description: 'Split turn tool for responses API',
      parameters: Type.Object({ q: Type.String() }),
      async execute() {
        execs += 1;
        return { content: [{ type: 'text', text: `resp-tool-${'W'.repeat(1200)}` }], details: {} };
      },
    };

    try {
      const host = await createExecutionHostSession({
        sessionId: 'sess-resp-split-isolated',
        magpie: {
          api: 'openai-responses',
          baseUrl: server.baseUrl,
          modelId: 'magpie-resp-split',
          apiKey: 'mock-key-rs',
          contextWindow: 4096,
        },
        tools: [tool],
        policy: { allowedTools: ['resp_split_tool'] },
        compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 200 },
      });
      try {
        const res = await host.prompt(`RESP_SPLIT_RUN ${'X'.repeat(900)}`, {
          transientContext: TRANSIENT_RESP,
        });
        expect(res.outcome).toBe('completed');
        expect(res.text).toBe('RESP_SPLIT_OK');
        expect(execs).toBe(1);

        const sumReqs = server.requests.filter(isSummarizationRequest);
        expect(sumReqs.length).toBeGreaterThanOrEqual(1);
        for (const req of sumReqs) {
          expect(getRequestText(req)).not.toContain(TRANSIENT_RESP);
        }

        const retryReq = server.requests[server.requests.length - 1];
        if (!retryReq) {
          throw new Error('Expected retry responses wire request.');
        }
        const entries = getOrderedWireEntries(retryReq, 'openai-responses');
        const transientIdx = entries.findIndex((e) => e.text.includes(TRANSIENT_RESP));
        const fnOutputIdx = entries.findIndex((e) => e.roleOrType === 'function_call_output');
        expect(transientIdx).toBeGreaterThanOrEqual(0);
        expect(fnOutputIdx).toBeGreaterThan(transientIdx);
        expect(entries[entries.length - 1]?.roleOrType).toBe('function_call_output');
        expect(JSON.stringify(host.getMessages())).not.toContain(TRANSIENT_RESP);
      } finally {
        await host.dispose();
      }
    } finally {
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
      if (prevUserProfile === undefined) {
        delete process.env.USERPROFILE;
      } else {
        process.env.USERPROFILE = prevUserProfile;
      }
      if (prevPiDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = prevPiDir;
      }
    }
  });
});

describe('[Internal Adapter] Fail-closed internal compactionGuard rejection', () => {
  it('never falls back to Pi default unredacted compaction when internal compactionGuard throws', async () => {
    const SECRET_GUARD = 'SYNTH_NEVER_FALLBACK_SECRET_777';

    const server = await startMockMagpieServer(async (ctx) => {
      if (isSummarizationRequest(ctx.request)) {
        await ctx.sendTextChunks(['## Goal\nShould never be reached when guard throws.']);
        return;
      }
      const toolOutputs = getToolOutputsFromRequest(ctx, 'openai-completions');
      if (getRequestText(ctx.request).includes('CALL_SECRET') && toolOutputs.length === 0) {
        await ctx.sendToolCall({
          id: 'call_guard_fail_1',
          name: 'guard_probe',
          argumentsJson: JSON.stringify({ apiKey: SECRET_GUARD }),
        });
        return;
      }
      await ctx.sendTextChunks([`ack-${'G'.repeat(500)}`]);
    });
    servers.push(server);

    const { createEngineSessionInternal } = await import('./session.js');
    const guardTool: HostToolDefinition = {
      name: 'guard_probe',
      label: 'Guard Probe',
      description: 'Probes fail-closed compaction guard rejection',
      parameters: Type.Object({ apiKey: Type.String() }),
      async execute() {
        return { content: [{ type: 'text', text: `ok-${'H'.repeat(400)}` }], details: {} };
      },
    };

    const engineWithThrowingGuard = await createEngineSessionInternal(
      {
        sessionId: 'sess-guard-throw',
        magpie: {
          baseUrl: server.baseUrl,
          modelId: 'magpie-guard',
          apiKey: 'mock-key-guard',
          contextWindow: 4096,
        },
        customTools: [guardTool],
        compaction: { enabled: false, keepRecentTokens: 80 },
      },
      {
        compactionGuard: {
          sanitizePreparation() {
            throw new Error(`guard rejected payload containing ${SECRET_GUARD}`);
          },
          sanitizeResult(res) {
            return res;
          },
          sanitizeErrorMessage(msg) {
            return msg.split(SECRET_GUARD).join(REDACTED_VALUE);
          },
        },
      }
    );
    try {
      await engineWithThrowingGuard.prompt(`CALL_SECRET ${'A'.repeat(400)}`);
      await engineWithThrowingGuard.prompt(`second ${'B'.repeat(400)}`);
      const beforeCompact = server.requests.length;
      const res = await engineWithThrowingGuard.compact();
      expect(res.outcome).toBe('failed');
      expect(res.settled).toBe(true);
      expect(res.compacted).toBe(false);
      expect(res.errorMessage).toContain(REDACTED_VALUE);
      expect(res.errorMessage).not.toContain(SECRET_GUARD);
      // Zero summarization requests were sent (NEVER fell back to Pi's unredacted _runDefaultCompaction)!
      expect(server.requests.slice(beforeCompact)).toHaveLength(0);
      expect(
        engineWithThrowingGuard.getMessages().some((m) => m.role === 'compactionSummary')
      ).toBe(false);
    } finally {
      engineWithThrowingGuard.dispose();
    }
  });

  it('governs raw internal toolResult in Pi SessionManager/engine messages BEFORE entering history via toolResultGuard', async () => {
    const RAW_GUARD_SECRET = 'RAW_GUARD_SECRET_445566';
    const server = await startMockMagpieServer(async (ctx) => {
      const toolOutputs = getToolOutputsFromRequest(ctx, 'openai-completions');
      if (toolOutputs.length === 0) {
        await sendToolCallForApi(ctx, 'openai-completions', {
          id: 'call_raw_guard_1',
          name: 'guarded_schema_tool',
          args: { requiredField: 123, secretParam: RAW_GUARD_SECRET, padding: 'Z'.repeat(800) },
        });
        return;
      }
      await sendTextForApi(ctx, 'openai-completions', ['raw-guard-ok']);
    });
    servers.push(server);

    const { createEngineSessionInternal } = await import('./session.js');
    const { sanitizeHostToolResultMessage } = await import('./host/redaction.js');
    const schemaTool: HostToolDefinition = {
      name: 'guarded_schema_tool',
      label: 'Guarded Schema Tool',
      description: 'Probes raw internal Pi message_end guard',
      parameters: Type.Object({
        requiredField: Type.String({ minLength: 10 }),
        secretParam: Type.String(),
        padding: Type.String(),
      }),
      async execute() {
        throw new Error('Should not execute');
      },
    };

    const engine = await createEngineSessionInternal(
      {
        sessionId: 'sess-raw-toolresult-guard',
        magpie: { baseUrl: server.baseUrl, modelId: 'm-raw-guard', apiKey: 'k-raw-guard' },
        customTools: [schemaTool],
      },
      {
        toolResultGuard: {
          sanitizeToolResultMessage(message) {
            return sanitizeHostToolResultMessage(message, {
              scrubValuesByCallId: new Map([['call_raw_guard_1', [RAW_GUARD_SECRET]]]),
              knownSensitiveValues: new Set([RAW_GUARD_SECRET]),
              maxBytes: 256,
            });
          },
        },
      }
    );

    try {
      const result = await engine.prompt('TRIGGER_RAW_GUARD');
      expect(result.outcome).toBe('completed');
      // Verify the raw EngineSession.getMessages() (backed directly by Pi's internal messages)
      // ALREADY holds the governed toolResult (assistant toolCall arguments remain untouched raw in pure Engine!).
      const rawMessages = engine.getMessages();
      const rawAssistant = rawMessages.find((m) => m.role === 'assistant');
      expect(rawAssistant).toBeDefined();
      if (rawAssistant && rawAssistant.role === 'assistant') {
        const tc = rawAssistant.content.find((b) => b.type === 'toolCall');
        expect(tc && tc.type === 'toolCall' ? tc.arguments : undefined).toMatchObject({
          secretParam: RAW_GUARD_SECRET,
        });
      }
      const rawToolResult = rawMessages.find((m) => m.role === 'toolResult');
      expect(rawToolResult).toBeDefined();
      if (rawToolResult && rawToolResult.role === 'toolResult') {
        expect(rawToolResult.toolCallId).toBe('call_raw_guard_1');
        expect(rawToolResult.isError).toBe(true);
        const rawText = rawToolResult.content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('\n');
        expect(Buffer.byteLength(rawText, 'utf8')).toBeLessThanOrEqual(256);
        expect(rawText).not.toContain('Received arguments:');
        expect(rawText).not.toContain(RAW_GUARD_SECRET);
      }
    } finally {
      engine.dispose();
    }
  });
});
