import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createEngineSession } from './session.js';
import { type MockMagpieServer, startMockMagpieServer } from './testing/mockMagpieServer.js';
import { CATALOG_LOOKUP_TOOL_NAME, createCatalogLookupTool } from './tools/catalogLookup.js';

function getLastUserText(
  messages: readonly { readonly role: string; readonly content?: unknown }[]
) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role === 'user') {
      if (typeof msg.content === 'string') return msg.content;
      if (Array.isArray(msg.content)) {
        return msg.content
          .map((part) =>
            typeof part === 'object' && part && 'text' in part ? String(part.text) : ''
          )
          .join('');
      }
    }
  }
  return '';
}

describe('mini-butty headless engine (real Pi SDK + local HTTP SSE)', () => {
  const servers: MockMagpieServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('AC1+AC2: runs headless with zero built-in tools, ignores PI_CODING_AGENT_DIR, and streams multi-byte Chinese SSE with dynamic session ID', async () => {
    // Poison PI_CODING_AGENT_DIR with invalid JSON and AGENTS.md to prove headless loader never reads or writes it.
    const poisonDir = mkdtempSync(join(tmpdir(), 'mini-butty-poison-'));
    tempDirs.push(poisonDir);
    writeFileSync(join(poisonDir, 'settings.json'), '{broken json!!!', 'utf8');
    writeFileSync(join(poisonDir, 'models.json'), '{broken json!!!', 'utf8');
    writeFileSync(join(poisonDir, 'auth.json'), '{broken json!!!', 'utf8');
    writeFileSync(join(poisonDir, 'AGENTS.md'), 'POISON_AGENT_PROMPT_DO_NOT_LOAD', 'utf8');
    const beforeFiles = readdirSync(poisonDir).sort();

    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = poisonDir;

    try {
      const server = await startMockMagpieServer(async (ctx) => {
        await ctx.sendTextChunks(['你好，', '迷你', '管家', '！中文分片🚀验证成功。'], {
          splitUtf8Bytes: true,
          lineEnding: '\r\n',
          includeKeepAliveComments: true,
          usage: { prompt_tokens: 12, completion_tokens: 18, total_tokens: 30 },
        });
      });
      servers.push(server);

      const session = await createEngineSession({
        sessionId: 'sess-cn-stream-001',
        systemPrompt: '你是 mini-butty 最小后端测试助手。',
        magpie: {
          baseUrl: server.baseUrl,
          modelId: 'magpie-cn-v1',
          apiKey: 'literal-key-$NOT_ENV-!notcmd',
        },
      });

      try {
        expect(session.sessionId).toBe('sess-cn-stream-001');
        expect(session.activeTools).toEqual([]);
        expect(session.startupMetrics.discoveryMode).toBe('headless-in-memory');

        const deltas: string[] = [];
        const result = await session.prompt('请回复一句中文测试消息', {
          runId: 'run-cn-001',
          onEvent: (event) => {
            if (event.type === 'text_delta') {
              deltas.push(event.delta);
            }
          },
        });

        expect(result.outcome).toBe('completed');
        expect(result.settled).toBe(true);
        expect(result.sessionId).toBe('sess-cn-stream-001');
        expect(result.runId).toBe('run-cn-001');
        expect(result.text).toBe('你好，迷你管家！中文分片🚀验证成功。');
        expect(deltas.join('')).toBe('你好，迷你管家！中文分片🚀验证成功。');
        expect(session.isIdle).toBe(true);

        // Verify wire-level HTTP request sent by official Pi SDK.
        expect(server.requests).toHaveLength(1);
        const wire = server.requests[0];
        expect(wire?.method).toBe('POST');
        expect(wire?.url).toBe('/v1/chat/completions');
        expect(wire?.authorization).toBe('Bearer literal-key-$NOT_ENV-!notcmd');
        expect(wire?.sessionHeader).toBe('sess-cn-stream-001');
        expect(wire?.clientRequestId).toBe('sess-cn-stream-001');
        expect(wire?.sessionAffinity).toBe('sess-cn-stream-001');
        expect(wire?.promptCacheKey).toBe('sess-cn-stream-001');
        expect(wire?.body.model).toBe('magpie-cn-v1');
        expect(wire?.body.stream).toBe(true);
        expect(wire?.body.tools).toBeUndefined();
        expect(JSON.stringify(wire?.body.messages)).not.toContain(
          'POISON_AGENT_PROMPT_DO_NOT_LOAD'
        );

        // Confirm zero files written to poisonDir.
        expect(readdirSync(poisonDir).sort()).toEqual(beforeFiles);
      } finally {
        session.dispose();
      }
    } finally {
      if (previousAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      }
    }
  });

  it('AC3+AC4: executes read-only custom tool, pairs exact tool_call_id on follow-up request, and distinguishes agent_end from session_settled', async () => {
    const server = await startMockMagpieServer(async (ctx) => {
      const messages = ctx.request.body.messages ?? [];
      const toolResultMsg = messages.find((m) => m.role === 'tool');

      if (!toolResultMsg) {
        await ctx.sendToolCall({
          id: 'call_exact_mb001_98765',
          name: CATALOG_LOOKUP_TOOL_NAME,
          argumentsJson: '{"id":"mb-001"}',
          splitArguments: true,
        });
        return;
      }

      const payload = JSON.parse(String(toolResultMsg.content)) as {
        found: boolean;
        entry?: { id: string; title: string };
      };
      await ctx.sendTextChunks([
        `已检索 ${payload.entry?.id ?? 'unknown'}：`,
        `${payload.entry?.title ?? 'missing'}`,
      ]);
    });
    servers.push(server);

    const session = await createEngineSession({
      sessionId: 'sess-tool-loop-001',
      systemPrompt: '需要查目录时请调用受控只读工具。',
      customTools: [createCatalogLookupTool()],
      magpie: {
        baseUrl: server.baseUrl,
        modelId: 'magpie-tool-v1',
        apiKey: 'mock-key-tool',
      },
    });

    try {
      expect(session.activeTools).toEqual([CATALOG_LOOKUP_TOOL_NAME]);

      const result = await session.prompt('查询 MB-001 的标题', { runId: 'run-tool-001' });

      expect(result.outcome).toBe('completed');
      expect(result.settled).toBe(true);
      expect(result.text).toBe('已检索 MB-001：无界面执行内核');
      expect(result.toolCalls).toHaveLength(1);
      expect(result.toolCalls[0]).toMatchObject({
        toolCallId: 'call_exact_mb001_98765',
        toolName: CATALOG_LOOKUP_TOOL_NAME,
        isError: false,
      });

      // Verify exact tool_call_id round-trip on the second wire request.
      expect(server.requests).toHaveLength(2);
      const firstReqTools = server.requests[0]?.body.tools?.map((t) => t.function.name);
      expect(firstReqTools).toEqual([CATALOG_LOOKUP_TOOL_NAME]);

      const secondMessages = server.requests[1]?.body.messages ?? [];
      const toolMessage = secondMessages.find((m) => m.role === 'tool');
      expect(toolMessage?.tool_call_id).toBe('call_exact_mb001_98765');
      expect(String(toolMessage?.content)).toContain('无界面执行内核');

      // Verify observable event ordering: partial loop end (`agent_end`) precedes session stability (`session_settled`).
      const eventTypes = result.events.map((e) => e.type);
      const agentEndIndex = eventTypes.indexOf('agent_end');
      const settledIndex = eventTypes.indexOf('session_settled');
      const runEndIndex = eventTypes.indexOf('run_end');

      expect(eventTypes[0]).toBe('run_start');
      expect(eventTypes).toContain('tool_call_start');
      expect(eventTypes).toContain('tool_call_end');
      expect(agentEndIndex).toBeGreaterThan(0);
      expect(settledIndex).toBeGreaterThan(agentEndIndex);
      expect(runEndIndex).toBe(eventTypes.length - 1);

      // Every event carries monotonic seq and exact trace correlation IDs.
      for (let i = 0; i < result.events.length; i += 1) {
        const event = result.events[i];
        expect(event?.seq).toBe(i + 1);
        expect(event?.sessionId).toBe('sess-tool-loop-001');
        expect(event?.runId).toBe('run-tool-001');
      }
    } finally {
      session.dispose();
    }
  });

  it('AC4 (failure outcome): classifies HTTP gateway error as failed, settles cleanly, and allows subsequent recovery run', async () => {
    let attempt = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      attempt += 1;
      if (attempt === 1) {
        ctx.sendJsonError(500, 'synthetic upstream 500 failure');
        return;
      }
      await ctx.sendTextChunks(['恢复成功']);
    });
    servers.push(server);

    const session = await createEngineSession({
      sessionId: 'sess-error-recovery',
      magpie: {
        baseUrl: server.baseUrl,
        modelId: 'magpie-err-v1',
        apiKey: 'mock-key-err',
      },
    });

    try {
      const failed = await session.prompt('触发失败');
      expect(failed.outcome).toBe('failed');
      expect(failed.settled).toBe(true);
      expect(failed.errorMessage).toContain('500');
      expect(session.isIdle).toBe(true);

      const recovered = await session.prompt('再次请求');
      expect(recovered.outcome).toBe('completed');
      expect(recovered.settled).toBe(true);
      expect(recovered.text).toBe('恢复成功');
    } finally {
      session.dispose();
    }
  });

  it('AC5: mid-flight abort reaches HTTP server, settles cleanly, and allows session reuse', async () => {
    const server = await startMockMagpieServer(async (ctx) => {
      const promptText = getLastUserText(ctx.request.body.messages ?? []);
      if (promptText.includes('慢流取消')) {
        ctx.sendSseHeaders();
        await ctx.sendTextChunks(['第一片，', '第二片，', '绝不应到达'], { delayMs: 120 });
        return;
      }
      await ctx.sendTextChunks(['取消后复用成功']);
    });
    servers.push(server);

    const session = await createEngineSession({
      sessionId: 'sess-abort-reuse',
      magpie: {
        baseUrl: server.baseUrl,
        modelId: 'magpie-abort-v1',
        apiKey: 'mock-key-abort',
      },
    });

    try {
      const controller = new AbortController();
      const abortedRun = await session.prompt('请开始慢流取消测试', {
        runId: 'run-abort-1',
        signal: controller.signal,
        onEvent: (event) => {
          if (event.type === 'text_delta' && !controller.signal.aborted) {
            controller.abort();
          }
        },
      });

      expect(abortedRun.outcome).toBe('aborted');
      expect(abortedRun.settled).toBe(true);
      expect(session.isIdle).toBe(true);
      expect(
        abortedRun.events.some((e) => e.type === 'session_settled' && e.aborted === true)
      ).toBe(true);

      // Verify the HTTP connection on the server was actually aborted mid-stream.
      const firstServerReq = server.requests[0];
      expect(firstServerReq).toBeDefined();
      const closeState = await firstServerReq?.closed;
      expect(closeState?.aborted).toBe(true);
      expect(firstServerReq?.aborted).toBe(true);

      // Immediately reuse the same session and verify full completion.
      const reuseRun = await session.prompt('验证复用', { runId: 'run-reuse-2' });
      expect(reuseRun.outcome).toBe('completed');
      expect(reuseRun.settled).toBe(true);
      expect(reuseRun.sessionId).toBe('sess-abort-reuse');
      expect(reuseRun.text).toBe('取消后复用成功');
    } finally {
      session.dispose();
    }
  });

  it('AC6: two concurrent sessions keep session IDs, messages, tool results, and cancellation isolated', async () => {
    const server = await startMockMagpieServer(async (ctx) => {
      const sid = ctx.request.sessionHeader ?? 'unknown';
      const messages = ctx.request.body.messages ?? [];
      const promptText = getLastUserText(messages);
      const toolResult = messages.find((m) => m.role === 'tool');

      if (promptText.includes('phase-cancel-a') && sid === 'sess-concurrent-A') {
        await ctx.sendTextChunks(['A慢流1', 'A慢流2', 'A慢流3'], { delayMs: 120 });
        return;
      }

      if (promptText.includes('phase-keep-b') && sid === 'sess-concurrent-B') {
        await ctx.sendTextChunks(['B稳定1-', 'B稳定2-', 'B完成'], { delayMs: 60 });
        return;
      }

      if (!toolResult) {
        const targetId = sid === 'sess-concurrent-A' ? 'MB-001' : 'MB-002';
        await ctx.sendToolCall({
          id: `call_${sid}_${targetId}`,
          name: CATALOG_LOOKUP_TOOL_NAME,
          argumentsJson: JSON.stringify({ id: targetId }),
          delayMs: sid === 'sess-concurrent-A' ? 40 : 15,
        });
        return;
      }

      const parsed = JSON.parse(String(toolResult.content)) as {
        entry?: { id: string; title: string };
      };
      await ctx.sendTextChunks([`[${sid}]`, `:${parsed.entry?.id}:`, `${parsed.entry?.title}`], {
        delayMs: sid === 'sess-concurrent-A' ? 20 : 35,
      });
    });
    servers.push(server);

    const [sessionA, sessionB] = await Promise.all([
      createEngineSession({
        sessionId: 'sess-concurrent-A',
        customTools: [createCatalogLookupTool()],
        magpie: { baseUrl: server.baseUrl, modelId: 'magpie-conc', apiKey: 'key-a' },
      }),
      createEngineSession({
        sessionId: 'sess-concurrent-B',
        customTools: [createCatalogLookupTool()],
        magpie: { baseUrl: server.baseUrl, modelId: 'magpie-conc', apiKey: 'key-b' },
      }),
    ]);

    try {
      // Phase 1: Concurrent tool-call round-trips.
      const [resA, resB] = await Promise.all([
        sessionA.prompt('查A目录', { runId: 'run-A-1' }),
        sessionB.prompt('查B目录', { runId: 'run-B-1' }),
      ]);

      expect(resA.outcome).toBe('completed');
      expect(resB.outcome).toBe('completed');
      expect(resA.text).toBe('[sess-concurrent-A]:MB-001:无界面执行内核');
      expect(resB.text).toBe('[sess-concurrent-B]:MB-002:受控只读工具示例');
      expect(resA.toolCalls[0]?.toolCallId).toBe('call_sess-concurrent-A_MB-001');
      expect(resB.toolCalls[0]?.toolCallId).toBe('call_sess-concurrent-B_MB-002');
      expect(
        resA.events.every((e) => e.sessionId === 'sess-concurrent-A' && e.runId === 'run-A-1')
      ).toBe(true);
      expect(
        resB.events.every((e) => e.sessionId === 'sess-concurrent-B' && e.runId === 'run-B-1')
      ).toBe(true);

      // Phase 2: Cancel A mid-flight while B runs concurrently; B must complete untouched.
      const abortA = new AbortController();
      const [cancelA, keepB] = await Promise.all([
        sessionA.prompt('phase-cancel-a', {
          runId: 'run-A-2',
          signal: abortA.signal,
          onEvent: (event) => {
            if (event.type === 'text_delta' && !abortA.signal.aborted) {
              abortA.abort();
            }
          },
        }),
        sessionB.prompt('phase-keep-b', { runId: 'run-B-2' }),
      ]);

      expect(cancelA.outcome).toBe('aborted');
      expect(cancelA.settled).toBe(true);
      expect(keepB.outcome).toBe('completed');
      expect(keepB.settled).toBe(true);
      expect(keepB.text).toBe('B稳定1-B稳定2-B完成');

      // Verify wire headers never crossed between A and B.
      const reqsA = server.requests.filter((r) => r.sessionHeader === 'sess-concurrent-A');
      const reqsB = server.requests.filter((r) => r.sessionHeader === 'sess-concurrent-B');
      expect(reqsA.every((r) => r.authorization === 'Bearer key-a')).toBe(true);
      expect(reqsB.every((r) => r.authorization === 'Bearer key-b')).toBe(true);
    } finally {
      sessionA.dispose();
      sessionB.dispose();
    }
  });

  it('handles empty, whitespace, minimal, and boundary-size inputs predictably', async () => {
    const server = await startMockMagpieServer(async (ctx) => {
      const userText = getLastUserText(ctx.request.body.messages ?? []);
      await ctx.sendTextChunks([`len=${userText.length}`]);
    });
    servers.push(server);

    const session = await createEngineSession({
      sessionId: 'sess-boundary',
      magpie: { baseUrl: server.baseUrl, modelId: 'magpie-edge', apiKey: 'key-edge' },
    });

    try {
      const empty = await session.prompt('');
      expect(empty.errorMessage).toBeUndefined();
      expect(empty.outcome).toBe('completed');
      expect(empty.text).toBe('len=0');

      const spaces = await session.prompt('   \t\n  ');
      expect(spaces.outcome).toBe('completed');
      expect(spaces.text).toBe('len=7');

      const single = await session.prompt('中');
      expect(single.outcome).toBe('completed');
      expect(single.text).toBe('len=1');

      const large = '边界测试'.repeat(2_000);
      const big = await session.prompt(large);
      expect(big.outcome).toBe('completed');
      expect(big.text).toBe(`len=${large.length}`);

      // Pre-aborted signal should short-circuit before sending any HTTP request.
      const requestCountBefore = server.requests.length;
      const preAborted = new AbortController();
      preAborted.abort();
      const preAbortedRes = await session.prompt('不应发出网络请求', {
        signal: preAborted.signal,
      });
      expect(preAbortedRes.outcome).toBe('aborted');
      expect(preAbortedRes.settled).toBe(true);
      expect(server.requests.length).toBe(requestCountBefore);
    } finally {
      session.dispose();
    }

    await expect(session.prompt('disposed')).rejects.toThrow(/disposed/i);
  });
});
