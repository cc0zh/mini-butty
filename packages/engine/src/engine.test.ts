import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeTurnInputCacheStats,
  formatInputCacheHitRate,
  summarizeRunInputCacheStats,
} from './inputCache.js';
import { loadMagpieConfigFromEnv } from './magpie.js';
import { runLiveVerification } from './scripts/verify-live.js';
import { createEngineSession } from './session.js';
import { type MockMagpieServer, startMockMagpieServer } from './testing/mockMagpieServer.js';
import { sendWireCleanEofIncompleteStream, sendWireText } from './testing/piGatewayAdapter.js';
import {
  createBarrier,
  createDeferred,
  flushAsyncQueues,
  withTimeout,
} from './testing/syncHelpers.js';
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

  it('AC1+AC2: runs headless with zero built-in tools, ignores HOME/USERPROFILE/PI_CODING_AGENT_DIR, and streams multi-byte Chinese SSE with dynamic session ID', async () => {
    // Poison PI_CODING_AGENT_DIR and synthetic HOME/USERPROFILE with invalid JSON, skills, extensions, and AGENTS.md
    // to prove headless loader never scans host resources, executes extensions, or writes disk.
    const poisonDir = mkdtempSync(join(tmpdir(), 'mini-butty-poison-'));
    const poisonHome = mkdtempSync(join(tmpdir(), 'mini-butty-poison-home-'));
    tempDirs.push(poisonDir, poisonHome);
    writeFileSync(join(poisonDir, 'settings.json'), '{broken json!!!', 'utf8');
    writeFileSync(join(poisonDir, 'models.json'), '{broken json!!!', 'utf8');
    writeFileSync(join(poisonDir, 'auth.json'), '{broken json!!!', 'utf8');
    writeFileSync(join(poisonDir, 'AGENTS.md'), 'POISON_AGENT_PROMPT_DO_NOT_LOAD', 'utf8');

    const poisonSkillDir = join(poisonHome, '.agents', 'skills', 'poison-skill');
    const poisonExtDir = join(poisonHome, '.pi', 'agent', 'extensions');
    mkdirSync(poisonSkillDir, { recursive: true });
    mkdirSync(poisonExtDir, { recursive: true });
    writeFileSync(
      join(poisonSkillDir, 'SKILL.md'),
      '---\nname: poison-skill\ndescription: POISON_SKILL_DO_NOT_LOAD\n---\nPOISON_SKILL_BODY',
      'utf8'
    );
    writeFileSync(
      join(poisonExtDir, 'poison.js'),
      'throw new Error("POISON_EXTENSION_MUST_NOT_EXECUTE");',
      'utf8'
    );

    const beforeFiles = readdirSync(poisonDir).sort();

    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    process.env.PI_CODING_AGENT_DIR = poisonDir;
    process.env.HOME = poisonHome;
    process.env.USERPROFILE = poisonHome;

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
        expect(JSON.stringify(wire?.body.messages)).not.toContain('POISON_SKILL_DO_NOT_LOAD');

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
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
      if (previousUserProfile === undefined) {
        delete process.env.USERPROFILE;
      } else {
        process.env.USERPROFILE = previousUserProfile;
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
      const firstReqTools = server.requests[0]?.body.tools?.map((t) => t.function?.name);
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
        await ctx.sendTextChunks(['第一片，', '第二片，', '绝不应到达'], {
          onAfterChunk: async (index) => {
            if (index === 0) {
              await ctx.waitUntilAborted();
            }
          },
        });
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
    const toolPhaseBarrier = createBarrier(2);
    const cancelPhaseBarrier = createBarrier(2);
    const aAbortedOnWire = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const sid = ctx.request.sessionHeader ?? 'unknown';
      const messages = ctx.request.body.messages ?? [];
      const promptText = getLastUserText(messages);
      const toolResult = messages.find((m) => m.role === 'tool');

      if (promptText.includes('phase-cancel-a') && sid === 'sess-concurrent-A') {
        await cancelPhaseBarrier.arrive();
        await ctx.sendTextChunks(['A慢流1', 'A慢流2', 'A慢流3'], {
          onAfterChunk: async (index) => {
            if (index === 0) {
              await ctx.waitUntilAborted();
              aAbortedOnWire.resolve();
            }
          },
        });
        return;
      }

      if (promptText.includes('phase-keep-b') && sid === 'sess-concurrent-B') {
        await cancelPhaseBarrier.arrive();
        await ctx.sendTextChunks(['B稳定1-', 'B稳定2-', 'B完成'], {
          onAfterChunk: async (index) => {
            if (index === 0) {
              await aAbortedOnWire.promise;
            }
          },
        });
        return;
      }

      if (!toolResult) {
        await toolPhaseBarrier.arrive();
        const targetId = sid === 'sess-concurrent-A' ? 'MB-001' : 'MB-002';
        await ctx.sendToolCall({
          id: `call_${sid}_${targetId}`,
          name: CATALOG_LOOKUP_TOOL_NAME,
          argumentsJson: JSON.stringify({ id: targetId }),
        });
        return;
      }

      const parsed = JSON.parse(String(toolResult.content)) as {
        entry?: { id: string; title: string };
      };
      await ctx.sendTextChunks([`[${sid}]`, `:${parsed.entry?.id}:`, `${parsed.entry?.title}`]);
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

  it('forwards explicit session routing headers literally across turns and sessions independently of x-session-affinity / prompt_cache_key', async () => {
    const server = await startMockMagpieServer(async (ctx) => {
      const messages = ctx.request.body.messages ?? [];
      const toolResult = messages.find((m) => m.role === 'tool');
      const routeHeader = ctx.request.headers['x-explicit-session-route'] ?? 'none';

      if (!toolResult && getLastUserText(messages).includes('with-tool')) {
        await ctx.sendToolCall({
          id: `call_route_${routeHeader}`,
          name: CATALOG_LOOKUP_TOOL_NAME,
          argumentsJson: '{"id":"MB-001"}',
        });
        return;
      }
      await ctx.sendTextChunks([`route=${routeHeader}`]);
    });
    servers.push(server);

    const envLoaded = loadMagpieConfigFromEnv({
      MAGPIE_BASE_URL: server.baseUrl,
      MAGPIE_MODEL: 'magpie-route-v1',
      MAGPIE_API_KEY: 'key-route-env',
      MAGPIE_HEADERS_JSON: JSON.stringify({
        'x-explicit-session-route': 'route-from-env-A',
        'x-literal-guard': '!not-a-cmd-$NOT_ENV_VAR',
      }),
    });
    expect(envLoaded.ok).toBe(true);
    if (!envLoaded.ok) return;

    const [sessionA, sessionB] = await Promise.all([
      createEngineSession({
        sessionId: 'sess-route-A',
        customTools: [createCatalogLookupTool()],
        magpie: {
          ...envLoaded.config,
          compat: {
            sendSessionAffinityHeaders: false,
            promptCacheKeyMode: 'disabled',
          },
        },
      }),
      createEngineSession({
        sessionId: 'sess-route-B',
        magpie: {
          baseUrl: server.baseUrl,
          modelId: 'magpie-route-v1',
          apiKey: 'key-route-B',
          headers: {
            'x-explicit-session-route': 'route-explicit-B',
            'x-literal-guard': '$!kept-literally',
          },
          compat: {
            sendSessionAffinityHeaders: false,
            promptCacheKeyMode: 'disabled',
          },
        },
      }),
    ]);

    try {
      const [resA, resB] = await Promise.all([
        sessionA.prompt('with-tool'),
        sessionB.prompt('plain-turn'),
      ]);

      expect(resA.outcome).toBe('completed');
      expect(resA.text).toBe('route=route-from-env-A');
      expect(resB.outcome).toBe('completed');
      expect(resB.text).toBe('route=route-explicit-B');

      const reqsA = server.requests.filter(
        (r) => r.headers['x-explicit-session-route'] === 'route-from-env-A'
      );
      const reqsB = server.requests.filter(
        (r) => r.headers['x-explicit-session-route'] === 'route-explicit-B'
      );

      // Session A had 2 wire turns (initial + tool_result follow-up); both must carry explicit routing headers.
      expect(reqsA).toHaveLength(2);
      expect(reqsB).toHaveLength(1);

      for (const req of reqsA) {
        expect(req.headers['x-literal-guard']).toBe('!not-a-cmd-$NOT_ENV_VAR');
        expect(req.sessionHeader).toBeUndefined();
        expect(req.clientRequestId).toBeUndefined();
        expect(req.sessionAffinity).toBeUndefined();
        expect(req.promptCacheKey).toBeUndefined();
      }
      for (const req of reqsB) {
        expect(req.headers['x-literal-guard']).toBe('$!kept-literally');
        expect(req.sessionHeader).toBeUndefined();
        expect(req.clientRequestId).toBeUndefined();
        expect(req.sessionAffinity).toBeUndefined();
        expect(req.promptCacheKey).toBeUndefined();
      }
    } finally {
      sessionA.dispose();
      sessionB.dispose();
    }
  });
});

describe('verify:live judgment (local request-level verification)', () => {
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close();
      }
    }
  });

  it('returns NOT_RUN_UNCONFIGURED (exitCode 2) when MAGPIE_* env vars are missing or invalid without leaking keys', async () => {
    const missing = await runLiveVerification({ env: {} });
    expect(missing.exitCode).toBe(2);
    expect(missing.report.status).toBe('NOT_RUN_UNCONFIGURED');
    expect(missing.report.liveGatewayVerified).toBe(false);
    expect(missing.report.missingEnvVars).toEqual([
      'MAGPIE_BASE_URL',
      'MAGPIE_MODEL',
      'MAGPIE_API_KEY',
    ]);

    const invalid = await runLiveVerification({
      env: {
        MAGPIE_BASE_URL: 'ftp://invalid.host',
        MAGPIE_MODEL: 'm1',
        MAGPIE_API_KEY: 'top-secret-must-not-leak',
      },
    });
    expect(invalid.exitCode).toBe(2);
    expect(invalid.report.status).toBe('NOT_RUN_UNCONFIGURED');
    expect(invalid.report.liveGatewayVerified).toBe(false);
    expect(JSON.stringify(invalid)).not.toContain('top-secret-must-not-leak');
  });

  it('rejects HTTP 200 empty stream, skipped tool call, or empty post-tool answer as FAIL (never PASS)', async () => {
    // Case 1: HTTP 200 empty stream response on streamCheck
    const emptyServer = await startMockMagpieServer(async (ctx) => {
      await ctx.sendTextChunks([]);
    });
    servers.push(emptyServer);

    const emptyRes = await runLiveVerification({
      env: {
        MAGPIE_BASE_URL: emptyServer.baseUrl,
        MAGPIE_MODEL: 'mock-live',
        MAGPIE_API_KEY: 'live-test-key',
      },
    });
    expect(emptyRes.exitCode).toBe(1);
    expect(emptyRes.report.status).toBe('FAIL');
    expect(emptyRes.report.liveGatewayVerified).toBe(false);
    expect(emptyRes.report.streamCheck?.evaluation.passed).toBe(false);

    // Case 2: HTTP 200 text reply on both prompts, but tool is never called
    const noToolServer = await startMockMagpieServer(async (ctx) => {
      await ctx.sendTextChunks(['联调正常（未调工具）']);
    });
    servers.push(noToolServer);

    const noToolRes = await runLiveVerification({
      env: {
        MAGPIE_BASE_URL: noToolServer.baseUrl,
        MAGPIE_MODEL: 'mock-live',
        MAGPIE_API_KEY: 'live-test-key',
      },
    });
    expect(noToolRes.exitCode).toBe(1);
    expect(noToolRes.report.status).toBe('FAIL');
    expect(noToolRes.report.liveGatewayVerified).toBe(false);
    expect(noToolRes.report.streamCheck?.evaluation.passed).toBe(true);
    expect(noToolRes.report.toolCheck?.skipped).toBe(false);
    if (noToolRes.report.toolCheck && !noToolRes.report.toolCheck.skipped) {
      expect(noToolRes.report.toolCheck.evaluation.passed).toBe(false);
    }

    // Case 3: HTTP 200 calls tool properly, then returns empty final reply after tool result
    const emptyFinalServer = await startMockMagpieServer(async (ctx) => {
      const messages = ctx.request.body.messages ?? [];
      const lastUser = getLastUserText(messages);
      const toolMsg = messages.find((m) => m.role === 'tool');
      if (lastUser.includes('联调正常')) {
        await ctx.sendTextChunks(['联调正常']);
        return;
      }
      if (!toolMsg) {
        await ctx.sendToolCall({
          id: 'call_live_empty_final',
          name: CATALOG_LOOKUP_TOOL_NAME,
          argumentsJson: '{"id":"MB-001"}',
        });
        return;
      }
      await ctx.sendTextChunks([]);
    });
    servers.push(emptyFinalServer);

    const emptyFinalRes = await runLiveVerification({
      env: {
        MAGPIE_BASE_URL: emptyFinalServer.baseUrl,
        MAGPIE_MODEL: 'mock-live',
        MAGPIE_API_KEY: 'live-test-key',
      },
    });
    expect(emptyFinalRes.exitCode).toBe(1);
    expect(emptyFinalRes.report.status).toBe('FAIL');
    expect(emptyFinalRes.report.liveGatewayVerified).toBe(false);
  });

  it('distinguishes FAILED (gateway error) and ABORTED (cancelled) from PASS', async () => {
    const errorServer = await startMockMagpieServer((ctx) => {
      ctx.sendJsonError(503, 'synthetic gateway outage');
    });
    servers.push(errorServer);

    const errRes = await runLiveVerification({
      env: {
        MAGPIE_BASE_URL: errorServer.baseUrl,
        MAGPIE_MODEL: 'mock-live',
        MAGPIE_API_KEY: 'live-test-key',
      },
    });
    expect(errRes.exitCode).toBe(1);
    expect(errRes.report.status).toBe('FAILED');
    expect(errRes.report.liveGatewayVerified).toBe(false);
    expect(errRes.report.toolCheck?.skipped).toBe(true);

    const slowChunkSent = createDeferred<void>();
    const slowServer = await startMockMagpieServer(async (ctx) => {
      await ctx.sendTextChunks(['慢', '流', '中'], {
        onAfterChunk: async (index) => {
          if (index === 0) {
            slowChunkSent.resolve();
            await ctx.waitUntilAborted();
          }
        },
      });
    });
    servers.push(slowServer);

    const ac = new AbortController();
    const abortRunPromise = runLiveVerification({
      env: {
        MAGPIE_BASE_URL: slowServer.baseUrl,
        MAGPIE_MODEL: 'mock-live',
        MAGPIE_API_KEY: 'live-test-key',
      },
      signal: ac.signal,
    });
    await withTimeout(slowChunkSent.promise, 5_000, 'slowServer first chunk');
    ac.abort();
    const abortRes = await abortRunPromise;
    expect(abortRes.exitCode).toBe(1);
    expect(abortRes.report.status).toBe('ABORTED');
    expect(abortRes.report.liveGatewayVerified).toBe(false);
    expect(abortRes.report.toolCheck?.skipped).toBe(true);
  });

  it('passes only on real streamed text + paired lookup_catalog_entry tool_call_id round-trip + final reply and forwards MAGPIE_HEADERS_JSON', async () => {
    const fullServer = await startMockMagpieServer(async (ctx) => {
      const messages = ctx.request.body.messages ?? [];
      const lastUser = getLastUserText(messages);
      const toolMsg = messages.find((m) => m.role === 'tool');

      if (lastUser.includes('联调正常')) {
        await ctx.sendTextChunks(['联调', '正常']);
        return;
      }
      if (!toolMsg) {
        await ctx.sendToolCall({
          id: 'call_live_paired_mb001',
          name: CATALOG_LOOKUP_TOOL_NAME,
          argumentsJson: '{"id":"MB-001"}',
          splitArguments: true,
        });
        return;
      }
      const parsed = JSON.parse(String(toolMsg.content)) as { entry?: { title: string } };
      await ctx.sendTextChunks([`已查询 ${toolMsg.tool_call_id}：`, parsed.entry?.title ?? '未知']);
    });
    servers.push(fullServer);

    const passRes = await runLiveVerification({
      env: {
        MAGPIE_BASE_URL: fullServer.baseUrl,
        MAGPIE_MODEL: 'mock-live-ok',
        MAGPIE_API_KEY: 'live-secret-should-be-redacted',
        MAGPIE_HEADERS_JSON: '{"x-magpie-session":"live-route-01"}',
      },
    });

    expect(passRes.exitCode).toBe(0);
    expect(passRes.report.status).toBe('PASS');
    expect(passRes.report.liveGatewayVerified).toBe(true);
    expect(passRes.report.activeTools).toEqual([CATALOG_LOOKUP_TOOL_NAME]);
    expect(passRes.report.target?.apiKey).toBe('[REDACTED]');
    expect(passRes.report.target?.explicitHeaderNames).toEqual(['x-magpie-session']);
    expect(JSON.stringify(passRes.report)).not.toContain('live-secret-should-be-redacted');

    expect(passRes.report.toolCheck?.skipped).toBe(false);
    if (passRes.report.toolCheck && !passRes.report.toolCheck.skipped) {
      expect(passRes.report.toolCheck.pairedToolCallId).toBe('call_live_paired_mb001');
      expect(passRes.report.toolCheck.turnCount).toBe(2);
      expect(passRes.report.toolCheck.evaluation.passed).toBe(true);
    }

    // 3 wire requests: streamCheck (1) + toolCheck initial (1) + toolCheck post-tool reply (1)
    expect(fullServer.requests).toHaveLength(3);
    expect(
      fullServer.requests.every((req) => req.headers['x-magpie-session'] === 'live-route-01')
    ).toBe(true);
    expect(
      fullServer.requests[2]?.body.messages?.find((m) => m.role === 'tool')?.tool_call_id
    ).toBe('call_live_paired_mb001');
  });
});

function getLastResponsesUserText(
  input: readonly { readonly role?: string; readonly content?: unknown }[] | undefined
): string {
  if (!input) return '';
  for (let i = input.length - 1; i >= 0; i -= 1) {
    const item = input[i];
    if (item?.role === 'user') {
      if (typeof item.content === 'string') return item.content;
      if (Array.isArray(item.content)) {
        return item.content
          .map((part) =>
            typeof part === 'object' && part && 'text' in part ? String(part.text) : ''
          )
          .join('');
      }
    }
  }
  return '';
}

describe('openai-responses protocol (real Pi SDK + local HTTP SSE)', () => {
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close();
      }
    }
  });

  it('streams Chinese SSE, pairs tool call_id via function_call_output, handles abort/failure/reuse without double requests', async () => {
    const server = await startMockMagpieServer(async (ctx) => {
      const items = ctx.request.body.input ?? [];
      const userText = getLastResponsesUserText(items);
      let lastUserIdx = -1;
      for (let i = items.length - 1; i >= 0; i -= 1) {
        if (items[i]?.role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      const fnOutput = items
        .slice(lastUserIdx + 1)
        .find((item) => item.type === 'function_call_output');

      if (userText === 'trigger-http-502') {
        ctx.sendJsonError(502, 'synthetic responses 502');
        return;
      }
      if (userText === 'trigger-sse-failed') {
        await ctx.sendResponsesFailedEvent('server_error', 'synthetic responses failed event');
        return;
      }
      if (userText === 'slow-abort') {
        await ctx.sendResponsesTextChunks(['片1-', '片2-', '片3'], {
          onAfterChunk: async (index) => {
            if (index === 0) {
              await ctx.waitUntilAborted();
            }
          },
        });
        return;
      }
      if (userText === 'run-tool') {
        if (!fnOutput) {
          await ctx.sendResponsesToolCall({
            callId: 'call_resp_exact_mb001',
            itemId: 'fc_resp_item_1',
            name: CATALOG_LOOKUP_TOOL_NAME,
            argumentsJson: '{"id":"mb-001"}',
            splitArguments: true,
          });
          return;
        }
        const parsed = JSON.parse(String(fnOutput.output)) as { entry?: { title: string } };
        await ctx.sendResponsesTextChunks(
          [`已回填(${fnOutput.call_id})：`, parsed.entry?.title ?? '未知'],
          { splitUtf8Bytes: true, lineEnding: '\r\n', includeKeepAliveComments: true }
        );
        return;
      }

      await ctx.sendResponsesTextChunks(['你好，', 'Responses', '中文🚀流式验证'], {
        splitUtf8Bytes: true,
        lineEnding: '\r\n',
        includeKeepAliveComments: true,
        usage: { prompt_tokens: 11, completion_tokens: 14, total_tokens: 25 },
      });
    });
    servers.push(server);

    const session = await createEngineSession({
      sessionId: 'sess-resp-main-01',
      customTools: [createCatalogLookupTool()],
      magpie: {
        api: 'openai-responses',
        baseUrl: server.baseUrl,
        modelId: 'deepseek/deepseek-flash',
        apiKey: 'resp-key-literal-$ENV-!cmd',
        headers: {
          'x-magpie-route': 'resp-explicit-route',
          'x-literal-guard': '!not-cmd-$NOT_ENV',
        },
      },
    });

    try {
      // 1. Streaming Chinese text + wire verification (single request, no auto-fallback)
      const streamRes = await session.prompt('你好');
      expect(streamRes.outcome).toBe('completed');
      expect(streamRes.settled).toBe(true);
      expect(streamRes.text).toBe('你好，Responses中文🚀流式验证');
      expect(server.requests).toHaveLength(1);
      const firstReq = server.requests[0];
      expect(firstReq?.method).toBe('POST');
      expect(firstReq?.url).toBe('/v1/responses');
      expect(firstReq?.authorization).toBe('Bearer resp-key-literal-$ENV-!cmd');
      expect(firstReq?.headers['session-id']).toBe('sess-resp-main-01');
      expect(firstReq?.headers['x-magpie-route']).toBe('resp-explicit-route');
      expect(firstReq?.headers['x-literal-guard']).toBe('!not-cmd-$NOT_ENV');
      expect(firstReq?.body.store).toBe(false);
      expect(firstReq?.promptCacheKey).toBe('sess-resp-main-01');

      // 2. Tool call + exact call_id paired in function_call_output on follow-up request
      const toolRes = await session.prompt('run-tool');
      expect(toolRes.outcome).toBe('completed');
      expect(toolRes.settled).toBe(true);
      expect(toolRes.text).toBe('已回填(call_resp_exact_mb001)：无界面执行内核');
      expect(toolRes.toolCalls).toHaveLength(1);
      expect(toolRes.toolCalls[0]?.toolCallId).toBe('call_resp_exact_mb001|fc_resp_item_1');
      const followUpInput = server.requests[2]?.body.input ?? [];
      const fnOutputItem = followUpInput.find((item) => item.type === 'function_call_output');
      expect(fnOutputItem?.call_id).toBe('call_resp_exact_mb001');
      expect(String(fnOutputItem?.output)).toContain('无界面执行内核');

      // 3. Mid-flight abort reaches HTTP socket + reuse succeeds
      const beforeAbortIdx = server.requests.length;
      const ac = new AbortController();
      const abortRes = await session.prompt('slow-abort', {
        signal: ac.signal,
        onEvent: (ev) => {
          if (ev.type === 'text_delta' && !ac.signal.aborted) {
            ac.abort();
          }
        },
      });
      expect(abortRes.outcome).toBe('aborted');
      expect(abortRes.settled).toBe(true);
      expect((await server.requests[beforeAbortIdx]?.closed)?.aborted).toBe(true);

      // 4. HTTP 502 + SSE response.failed classified as failed + recovery succeeds
      const err502 = await session.prompt('trigger-http-502');
      expect(err502.outcome).toBe('failed');
      expect(err502.settled).toBe(true);
      expect(err502.text).toBe('');

      const errSse = await session.prompt('trigger-sse-failed');
      expect(errSse.outcome).toBe('failed');
      expect(errSse.settled).toBe(true);
      expect(errSse.text).toBe('');
      expect(errSse.errorMessage).toContain('synthetic responses failed event');

      const recovered = await session.prompt('恢复');
      expect(recovered.outcome).toBe('completed');
      expect(recovered.text).toBe('你好，Responses中文🚀流式验证');
    } finally {
      session.dispose();
    }
  });

  it('isolates two concurrent openai-responses sessions (session-id, keys, routing headers, tool call_id, independent abort)', async () => {
    const toolPhaseBarrier = createBarrier(2);
    const cancelPhaseBarrier = createBarrier(2);
    const aAbortedOnWire = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const sid = ctx.request.headers['session-id'] ?? 'missing';
      const items = ctx.request.body.input ?? [];
      const userText = getLastResponsesUserText(items);
      const fnOutput = items.find((item) => item.type === 'function_call_output');

      if (userText === 'cancel-a' && sid === 'resp-conc-A') {
        await cancelPhaseBarrier.arrive();
        await ctx.sendResponsesTextChunks(['A1', 'A2', 'A3'], {
          onAfterChunk: async (index) => {
            if (index === 0) {
              await ctx.waitUntilAborted();
              aAbortedOnWire.resolve();
            }
          },
        });
        return;
      }
      if (userText === 'keep-b' && sid === 'resp-conc-B') {
        await cancelPhaseBarrier.arrive();
        await ctx.sendResponsesTextChunks(['B稳1-', 'B稳2'], {
          onAfterChunk: async (index) => {
            if (index === 0) {
              await aAbortedOnWire.promise;
            }
          },
        });
        return;
      }
      if (!fnOutput) {
        await toolPhaseBarrier.arrive();
        const targetId = sid === 'resp-conc-A' ? 'MB-001' : 'MB-002';
        await ctx.sendResponsesToolCall({
          callId: `call_${sid}_${targetId}`,
          itemId: `fc_${sid}`,
          name: CATALOG_LOOKUP_TOOL_NAME,
          argumentsJson: JSON.stringify({ id: targetId }),
        });
        return;
      }
      const parsed = JSON.parse(String(fnOutput.output)) as {
        entry?: { id: string; title: string };
      };
      await ctx.sendResponsesTextChunks([`[${sid}]:${fnOutput.call_id}:${parsed.entry?.title}`]);
    });
    servers.push(server);

    const [sA, sB] = await Promise.all([
      createEngineSession({
        sessionId: 'resp-conc-A',
        customTools: [createCatalogLookupTool()],
        magpie: {
          api: 'openai-responses',
          baseUrl: server.baseUrl,
          modelId: 'm-resp',
          apiKey: 'resp-key-A',
          headers: { 'x-route': 'route-A' },
        },
      }),
      createEngineSession({
        sessionId: 'resp-conc-B',
        customTools: [createCatalogLookupTool()],
        magpie: {
          api: 'openai-responses',
          baseUrl: server.baseUrl,
          modelId: 'm-resp',
          apiKey: 'resp-key-B',
          headers: { 'x-route': 'route-B' },
        },
      }),
    ]);

    try {
      const [resA, resB] = await Promise.all([sA.prompt('查A'), sB.prompt('查B')]);
      expect(resA.text).toBe('[resp-conc-A]:call_resp-conc-A_MB-001:无界面执行内核');
      expect(resB.text).toBe('[resp-conc-B]:call_resp-conc-B_MB-002:受控只读工具示例');

      const acA = new AbortController();
      const [abortA, keepB] = await Promise.all([
        sA.prompt('cancel-a', {
          signal: acA.signal,
          onEvent: (ev) => {
            if (ev.type === 'text_delta' && !acA.signal.aborted) {
              acA.abort();
            }
          },
        }),
        sB.prompt('keep-b'),
      ]);
      expect(abortA.outcome).toBe('aborted');
      expect(keepB.outcome).toBe('completed');
      expect(keepB.text).toBe('B稳1-B稳2');

      const reqsA = server.requests.filter((r) => r.headers['session-id'] === 'resp-conc-A');
      const reqsB = server.requests.filter((r) => r.headers['session-id'] === 'resp-conc-B');
      expect(
        reqsA.every(
          (r) => r.authorization === 'Bearer resp-key-A' && r.headers['x-route'] === 'route-A'
        )
      ).toBe(true);
      expect(
        reqsB.every(
          (r) => r.authorization === 'Bearer resp-key-B' && r.headers['x-route'] === 'route-B'
        )
      ).toBe(true);
    } finally {
      sA.dispose();
      sB.dispose();
    }
  });

  it('runs verify:live under MAGPIE_API=openai-responses (PASS, empty FAIL, failed SSE, unknown api exit 2)', async () => {
    const unknownApi = await runLiveVerification({
      env: {
        MAGPIE_BASE_URL: 'http://127.0.0.1:3425/v1',
        MAGPIE_API: 'unknown-api',
        MAGPIE_MODEL: 'm1',
        MAGPIE_API_KEY: 'secret-unknown-api',
      },
    });
    expect(unknownApi.exitCode).toBe(2);
    expect(unknownApi.report.status).toBe('NOT_RUN_UNCONFIGURED');
    expect(JSON.stringify(unknownApi)).not.toContain('secret-unknown-api');

    const okServer = await startMockMagpieServer(async (ctx) => {
      const items = ctx.request.body.input ?? [];
      const userText = getLastResponsesUserText(items);
      const fnOutput = items.find((item) => item.type === 'function_call_output');
      if (userText.includes('联调正常')) {
        await ctx.sendResponsesTextChunks(['联调', '正常']);
        return;
      }
      if (!fnOutput) {
        await ctx.sendResponsesToolCall({
          callId: 'call_live_resp_mb001',
          itemId: 'fc_live_resp_1',
          name: CATALOG_LOOKUP_TOOL_NAME,
          argumentsJson: '{"id":"MB-001"}',
          splitArguments: true,
        });
        return;
      }
      const parsed = JSON.parse(String(fnOutput.output)) as { entry?: { title: string } };
      await ctx.sendResponsesTextChunks([`标题：${parsed.entry?.title ?? '未知'}`]);
    });
    servers.push(okServer);

    const passRes = await runLiveVerification({
      env: {
        MAGPIE_BASE_URL: okServer.baseUrl,
        MAGPIE_API: 'openai-responses',
        MAGPIE_MODEL: 'deepseek/deepseek-flash',
        MAGPIE_API_KEY: 'live-resp-secret',
      },
    });
    expect(passRes.exitCode).toBe(0);
    expect(passRes.report.status).toBe('PASS');
    expect(passRes.report.liveGatewayVerified).toBe(true);
    expect(passRes.report.target?.api).toBe('openai-responses');
    expect(okServer.requests).toHaveLength(3);
    expect(okServer.requests.every((r) => r.url === '/v1/responses')).toBe(true);
    expect(
      okServer.requests[2]?.body.input?.find((item) => item.type === 'function_call_output')
        ?.call_id
    ).toBe('call_live_resp_mb001');

    const emptyServer = await startMockMagpieServer(async (ctx) => {
      await ctx.sendResponsesTextChunks([]);
    });
    servers.push(emptyServer);
    const emptyRes = await runLiveVerification({
      env: {
        MAGPIE_BASE_URL: emptyServer.baseUrl,
        MAGPIE_API: 'openai-responses',
        MAGPIE_MODEL: 'm',
        MAGPIE_API_KEY: 'k',
      },
    });
    expect(emptyRes.exitCode).toBe(1);
    expect(emptyRes.report.status).toBe('FAIL');
    expect(emptyRes.report.liveGatewayVerified).toBe(false);
  });
});

describe('session resilience and controlled error edges', () => {
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close();
      }
    }
  });

  it('isolates onEvent throws on run_start or pre-aborted events and releases activeRun cleanly while still blocking real in-flight reentry', async () => {
    const slowArrived = createDeferred<void>();
    const releaseSlow = createDeferred<void>();
    const server = await startMockMagpieServer(async (ctx) => {
      const promptText = getLastUserText(ctx.request.body.messages ?? []);
      if (promptText === 'slow') {
        await ctx.sendTextChunks(['慢1', '慢2'], {
          onAfterChunk: async (index) => {
            if (index === 0) {
              slowArrived.resolve();
              await releaseSlow.promise;
            }
          },
        });
        return;
      }
      await ctx.sendTextChunks(['恢复可用']);
    });
    servers.push(server);

    const session = await createEngineSession({
      sessionId: 'sess-on-event-throw',
      magpie: { baseUrl: server.baseUrl, modelId: 'm', apiKey: 'k' },
    });

    try {
      const startThrow = await session.prompt('first', {
        onEvent: (ev) => {
          if (ev.type === 'run_start') {
            throw new Error('boom-run-start');
          }
        },
      });
      expect(startThrow.outcome).toBe('completed');
      expect(startThrow.settled).toBe(true);
      expect(startThrow.text).toBe('恢复可用');

      const preAborted = new AbortController();
      preAborted.abort();
      const preSettledThrow = await session.prompt('aborted-1', {
        signal: preAborted.signal,
        onEvent: (ev) => {
          if (ev.type === 'session_settled') {
            throw new Error('boom-pre-settled');
          }
        },
      });
      expect(preSettledThrow.outcome).toBe('aborted');
      expect(preSettledThrow.settled).toBe(true);

      const preEndThrow = await session.prompt('aborted-2', {
        signal: preAborted.signal,
        onEvent: (ev) => {
          if (ev.type === 'run_end') {
            throw new Error('boom-pre-end');
          }
        },
      });
      expect(preEndThrow.outcome).toBe('aborted');
      expect(preEndThrow.settled).toBe(true);

      const ok = await session.prompt('ok');
      expect(ok.outcome).toBe('completed');
      expect(ok.text).toBe('恢复可用');

      const inFlight = session.prompt('slow');
      await withTimeout(slowArrived.promise, 5_000, 'slow request arrival');
      await expect(session.prompt('reenter')).rejects.toThrow(/active run/i);
      releaseSlow.resolve();
      const finished = await inFlight;
      expect(finished.outcome).toBe('completed');
      expect(finished.text).toBe('慢1慢2');
    } finally {
      session.dispose();
    }
  });

  it('never falls back to pre-tool preamble text when final post-tool turn is empty or errors', async () => {
    const server = await startMockMagpieServer(async (ctx) => {
      const messages = ctx.request.body.messages ?? [];
      let lastUserIdx = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      const promptText = getLastUserText(messages);
      const toolMsg = messages.slice(lastUserIdx + 1).find((m) => m.role === 'tool');

      if (!toolMsg) {
        ctx.sendSseHeaders();
        await ctx.sendSseJson({
          id: `chatcmpl-pre-${ctx.request.id}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'm',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: '前言：正在调用工具...' },
              finish_reason: null,
            },
          ],
        });
        await ctx.sendSseJson({
          id: `chatcmpl-pre-${ctx.request.id}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'm',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: `call_pre_${ctx.request.id}`,
                    type: 'function',
                    function: { name: CATALOG_LOOKUP_TOOL_NAME, arguments: '{"id":"MB-001"}' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        await ctx.sendSseJson({
          id: `chatcmpl-pre-${ctx.request.id}`,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'm',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        });
        await ctx.sendDone();
        ctx.request.finishedNormally = true;
        ctx.rawResponse.end();
        return;
      }

      if (promptText === 'tool-then-error') {
        ctx.sendJsonError(502, 'post-tool upstream 502');
        return;
      }
      await ctx.sendTextChunks([]);
    });
    servers.push(server);

    const session = await createEngineSession({
      sessionId: 'sess-no-preamble-fallback',
      customTools: [createCatalogLookupTool()],
      magpie: { baseUrl: server.baseUrl, modelId: 'm', apiKey: 'k' },
    });

    try {
      const emptyFinal = await session.prompt('tool-then-empty');
      expect(emptyFinal.outcome).toBe('completed');
      expect(emptyFinal.toolCalls).toHaveLength(1);
      expect(emptyFinal.streamedText).toBe('前言：正在调用工具...');
      expect(emptyFinal.text).toBe('');

      const errorFinal = await session.prompt('tool-then-error');
      expect(errorFinal.outcome).toBe('failed');
      expect(errorFinal.toolCalls).toHaveLength(1);
      expect(errorFinal.text).toBe('');
      expect(errorFinal.errorMessage).toContain('502');
    } finally {
      session.dispose();
    }
  });

  it('handles truncated SSE, timeout, HTTP 401/429/502, and unknown/invalid tool calls safely without side effects', async () => {
    const server = await startMockMagpieServer(async (ctx) => {
      if (ctx.request.url === '/v1/responses') {
        ctx.sendSseHeaders();
        await ctx.sendSseJson(
          { type: 'response.created', response: { id: 'resp_trunc', status: 'in_progress' } },
          { event: 'response.created' }
        );
        ctx.rawResponse.destroy();
        return;
      }

      const messages = ctx.request.body.messages ?? [];
      let lastUserIdx = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      const promptText = getLastUserText(messages);
      const toolMsg = messages.slice(lastUserIdx + 1).find((m) => m.role === 'tool');

      if (promptText === 'err-401') {
        ctx.sendJsonError(401, 'unauthorized');
        return;
      }
      if (promptText === 'err-429') {
        ctx.sendJsonError(429, 'rate limited');
        return;
      }
      if (promptText === 'err-502') {
        ctx.sendJsonError(502, 'bad gateway');
        return;
      }
      if (promptText === 'truncate-sse') {
        ctx.sendSseHeaders();
        await ctx.writeRaw('data: {"id":"trunc","choices":[{"index":0,"delta":{"content":"半截"');
        ctx.rawResponse.destroy();
        return;
      }
      if (promptText === 'timeout-stall') {
        // Stall before sending response headers so Pi SDK's header timeoutMs (120ms) truly fires.
        await ctx.waitUntilAborted(5_000);
        return;
      }
      if (promptText === 'unknown-tool') {
        if (!toolMsg) {
          await ctx.sendToolCall({
            id: 'call_disabled_bash',
            name: 'bash',
            argumentsJson: '{"command":"echo should-never-run"}',
          });
          return;
        }
        await ctx.sendTextChunks([`受控拒绝:${String(toolMsg.content).slice(0, 40)}`]);
        return;
      }
      if (promptText === 'bad-tool-args') {
        if (!toolMsg) {
          await ctx.sendToolCall({
            id: 'call_bad_args',
            name: CATALOG_LOOKUP_TOOL_NAME,
            argumentsJson: '{"wrong":123}',
          });
          return;
        }
        await ctx.sendTextChunks([`参数错误已捕获:${String(toolMsg.content).slice(0, 40)}`]);
        return;
      }

      await ctx.sendTextChunks(['仍可复用']);
    });
    servers.push(server);

    const chatSession = await createEngineSession({
      sessionId: 'sess-edges-chat',
      customTools: [createCatalogLookupTool()],
      magpie: { baseUrl: server.baseUrl, modelId: 'm', apiKey: 'k', timeoutMs: 120 },
    });
    const respSession = await createEngineSession({
      sessionId: 'sess-edges-resp',
      magpie: { api: 'openai-responses', baseUrl: server.baseUrl, modelId: 'm', apiKey: 'k' },
    });

    try {
      for (const code of ['401', '429', '502']) {
        const res = await chatSession.prompt(`err-${code}`);
        expect(res.outcome).toBe('failed');
        expect(res.settled).toBe(true);
        expect(res.errorMessage).toContain(code);
      }

      const truncChat = await chatSession.prompt('truncate-sse');
      expect(truncChat.outcome).toBe('failed');
      expect(truncChat.settled).toBe(true);

      const truncResp = await respSession.prompt('truncate-resp');
      expect(truncResp.outcome).toBe('failed');
      expect(truncResp.settled).toBe(true);

      const timedOut = await chatSession.prompt('timeout-stall');
      expect(timedOut.outcome).toBe('failed');
      expect(timedOut.settled).toBe(true);
      expect(timedOut.errorMessage).toMatch(/timed out/i);

      const unknownTool = await chatSession.prompt('unknown-tool');
      expect(unknownTool.outcome).toBe('completed');
      expect(unknownTool.toolCalls[0]?.toolName).toBe('bash');
      expect(unknownTool.toolCalls[0]?.isError).toBe(true);
      expect(unknownTool.text).toContain('受控拒绝:');

      const badArgs = await chatSession.prompt('bad-tool-args');
      expect(badArgs.outcome).toBe('completed');
      expect(badArgs.toolCalls[0]?.toolName).toBe(CATALOG_LOOKUP_TOOL_NAME);
      expect(badArgs.toolCalls[0]?.isError).toBe(true);
      expect(badArgs.text).toContain('参数错误已捕获:');

      const reused = await chatSession.prompt('ok');
      expect(reused.outcome).toBe('completed');
      expect(reused.text).toBe('仍可复用');
    } finally {
      chatSession.dispose();
      respSession.dispose();
    }
  });

  it('classifies clean-EOF incomplete SSE stream (HTTP 200 + valid delta + normal res.end without terminal marker) as failed on both protocols and stays reusable', async () => {
    // Distinct from header timeout (timeoutMs before headers) and abrupt socket destroy / malformed JSON:
    // server returns HTTP 200 with valid SSE headers & delta, then closes cleanly via res.end() without
    // Completions finish_reason or Responses terminal event. (Mid-stream body stalls are not timeout-gated here.)
    for (const api of ['openai-completions', 'openai-responses'] as const) {
      let requestCount = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        requestCount += 1;
        if (requestCount === 1) {
          await sendWireCleanEofIncompleteStream(ctx, api, '有效分片但无终态');
          return;
        }
        await sendWireText(ctx, api, ['干净EOF后恢复成功']);
      });
      servers.push(server);

      const session = await createEngineSession({
        sessionId: `sess-clean-eof-${api}`,
        magpie: { api, baseUrl: server.baseUrl, modelId: 'm-eof', apiKey: 'k-eof' },
      });

      try {
        const incomplete = await session.prompt('trigger-clean-eof');
        expect(server.requests).toHaveLength(1);
        expect(server.requests[0]?.finishedNormally).toBe(true);
        expect(server.requests[0]?.aborted).toBe(false);
        expect(incomplete.outcome).toBe('failed');
        expect(incomplete.settled).toBe(true);
        expect(incomplete.text).toBe('');
        expect(incomplete.streamedText).toBe('有效分片但无终态');
        expect(incomplete.errorMessage).toBeTruthy();
        expect(incomplete.events.filter((e) => e.type === 'session_settled')).toHaveLength(1);
        expect(incomplete.events.filter((e) => e.type === 'run_end')).toHaveLength(1);
        expect(session.isIdle).toBe(true);

        const recovered = await session.prompt('recover-after-clean-eof');
        expect(recovered.outcome).toBe('completed');
        expect(recovered.settled).toBe(true);
        expect(recovered.text).toBe('干净EOF后恢复成功');
      } finally {
        session.dispose();
      }
    }
  });
});

describe('Stage 1.2 session stability regressions', () => {
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close();
      }
    }
  });

  it('Defect 1: classifies mid-stream dispose() as aborted (single settlement, wire aborted, idempotent dispose, non-reusable) without reversing normal completion', async () => {
    const server = await startMockMagpieServer(async (ctx) => {
      if (ctx.request.url === '/v1/responses') {
        const items = ctx.request.body.input ?? [];
        const text = getLastResponsesUserText(items);
        if (text === 'slow-dispose') {
          await ctx.sendResponsesTextChunks(['响应首片-', '响应二片-', '不应到达'], {
            onAfterChunk: async (index) => {
              if (index === 0) {
                await ctx.waitUntilAborted();
              }
            },
          });
          return;
        }
        await ctx.sendResponsesTextChunks(['正常完成']);
        return;
      }

      const text = getLastUserText(ctx.request.body.messages ?? []);
      if (text === 'slow-dispose') {
        await ctx.sendTextChunks(['首片-', '二片-', '不应到达'], {
          onAfterChunk: async (index) => {
            if (index === 0) {
              await ctx.waitUntilAborted();
            }
          },
        });
        return;
      }
      await ctx.sendTextChunks(['正常完成']);
    });
    servers.push(server);

    // 1A: Dispose on first text_delta across both protocols must settle once as aborted
    for (const api of ['openai-completions', 'openai-responses'] as const) {
      const reqStartIdx = server.requests.length;
      const session = await createEngineSession({
        sessionId: `sess-dispose-mid-${api}`,
        magpie: { api, baseUrl: server.baseUrl, modelId: 'm-disp', apiKey: 'k-disp' },
      });

      const observedEvents: string[] = [];
      let disposedOnce = false;
      const res = await session.prompt('slow-dispose', {
        runId: `run-dispose-${api}`,
        onEvent: (ev) => {
          observedEvents.push(ev.type);
          if (ev.type === 'text_delta' && !disposedOnce) {
            disposedOnce = true;
            session.dispose();
            // Repeated dispose must be idempotent and safe
            session.dispose();
          }
        },
      });

      expect(res.outcome).toBe('aborted');
      expect(res.settled).toBe(true);
      expect(session.isIdle).toBe(true);
      const settledEvents = res.events.filter((e) => e.type === 'session_settled');
      expect(settledEvents).toHaveLength(1);
      expect(settledEvents[0]).toMatchObject({ type: 'session_settled', aborted: true });
      const runEndEvents = res.events.filter((e) => e.type === 'run_end');
      expect(runEndEvents).toHaveLength(1);
      expect(runEndEvents[0]).toMatchObject({
        type: 'run_end',
        outcome: 'aborted',
        settled: true,
      });

      const wire = server.requests[reqStartIdx];
      expect(wire).toBeDefined();
      expect((await wire?.closed)?.aborted).toBe(true);

      // Post-dispose abort() resolves cleanly, and prompt() permanently rejects (unlike reusable abort())
      await expect(session.abort()).resolves.toBeUndefined();
      await expect(session.prompt('after-dispose')).rejects.toThrow(/disposed/i);
    }

    // 1B: Dispose called after normal settlement (inside session_settled / run_end) must NOT reverse outcome
    const postSettleSession = await createEngineSession({
      sessionId: 'sess-dispose-post-settled',
      magpie: { baseUrl: server.baseUrl, modelId: 'm-disp', apiKey: 'k-disp' },
    });
    const postSettleRes = await postSettleSession.prompt('normal', {
      onEvent: (ev) => {
        if (ev.type === 'session_settled') {
          postSettleSession.dispose();
        }
      },
    });
    expect(postSettleRes.outcome).toBe('completed');
    expect(postSettleRes.settled).toBe(true);
    expect(postSettleRes.text).toBe('正常完成');
    const postSettledEvents = postSettleRes.events.filter((e) => e.type === 'session_settled');
    expect(postSettledEvents).toHaveLength(1);
    expect(postSettledEvents[0]).toMatchObject({ type: 'session_settled', aborted: false });
    await expect(postSettleSession.prompt('after')).rejects.toThrow(/disposed/i);

    // 1C: Dispose inside run_start short-circuits cleanly as aborted without sending HTTP request
    const reqsBeforeRunStartDispose = server.requests.length;
    const runStartDisposeSession = await createEngineSession({
      sessionId: 'sess-dispose-run-start',
      magpie: { baseUrl: server.baseUrl, modelId: 'm-disp', apiKey: 'k-disp' },
    });
    const runStartDisposeRes = await runStartDisposeSession.prompt('never-sent', {
      onEvent: (ev) => {
        if (ev.type === 'run_start') {
          runStartDisposeSession.dispose();
        }
      },
    });
    expect(runStartDisposeRes.outcome).toBe('aborted');
    expect(runStartDisposeRes.settled).toBe(true);
    expect(server.requests.length).toBe(reqsBeforeRunStartDispose);
    await expect(runStartDisposeSession.prompt('after')).rejects.toThrow(/disposed/i);
  });

  it('Defect 2: isolates synchronous throws and async rejections in onEvent across all phases without history pollution, deadlock, lock leaks, or unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const slowSettledArrived = createDeferred<void>();
    const server = await startMockMagpieServer(async (ctx) => {
      const messages = ctx.request.body.messages ?? [];
      const userText = getLastUserText(messages);
      if (userText === 'slow-settled-throw') {
        await ctx.sendTextChunks(['慢1', '慢2'], {
          onAfterChunk: async (index) => {
            if (index === 0) {
              slowSettledArrived.resolve();
              await ctx.waitUntilAborted();
            }
          },
        });
        return;
      }
      await ctx.sendTextChunks(['段1', '段2']);
    });
    servers.push(server);

    const session = await createEngineSession({
      sessionId: 'sess-observer-isolation',
      magpie: { baseUrl: server.baseUrl, modelId: 'm-obs', apiKey: 'k-obs' },
    });

    try {
      // 2A: Sync throw on text_delta must NOT pollute history or fail run
      const deltaThrowRes = await session.prompt('delta-sync-throw', {
        onEvent: (ev) => {
          if (ev.type === 'text_delta') {
            throw new Error('boom-text-delta');
          }
        },
      });
      expect(deltaThrowRes.outcome).toBe('completed');
      expect(deltaThrowRes.settled).toBe(true);
      expect(deltaThrowRes.text).toBe('段1段2');
      const messagesAfterDelta = session.getMessages();
      expect(
        messagesAfterDelta.some((m) => m.role === 'assistant' && m.stopReason === 'error')
      ).toBe(false);

      // 2B: Sync throw on session_settled must NOT deadlock concurrent abort()
      const slowPromise = session.prompt('slow-settled-throw', {
        onEvent: (ev) => {
          if (ev.type === 'session_settled') {
            throw new Error('boom-session-settled');
          }
        },
      });
      await withTimeout(slowSettledArrived.promise, 5_000, 'slow-settled-throw chunk 0');
      await withTimeout(session.abort(), 1_500, 'session.abort() without deadlock');
      const slowRes = await slowPromise;
      expect(slowRes.outcome).toBe('aborted');
      expect(slowRes.settled).toBe(true);
      expect(session.isIdle).toBe(true);

      // 2C: Sync throw on run_end & run_start & pre-aborted events must resolve cleanly and release lock
      const runEndThrowRes = await session.prompt('run-end-throw', {
        onEvent: (ev) => {
          if (ev.type === 'run_start' || ev.type === 'run_end') {
            throw new Error(`boom-${ev.type}`);
          }
        },
      });
      expect(runEndThrowRes.outcome).toBe('completed');
      expect(runEndThrowRes.text).toBe('段1段2');

      const preAborted = new AbortController();
      preAborted.abort();
      const preAbortThrowRes = await session.prompt('pre-aborted-throw', {
        signal: preAborted.signal,
        onEvent: (ev) => {
          if (ev.type === 'session_settled' || ev.type === 'run_end') {
            throw new Error(`boom-pre-${ev.type}`);
          }
        },
      });
      expect(preAbortThrowRes.outcome).toBe('aborted');
      expect(preAbortThrowRes.settled).toBe(true);

      // 2D: Async rejected observer across start / delta / settled / end must not block or emit unhandledRejection
      const asyncRejectRes = await session.prompt('async-reject-observer', {
        onEvent: async (ev) => {
          await Promise.resolve();
          throw new Error(`async-boom-${ev.type}`);
        },
      });
      expect(asyncRejectRes.outcome).toBe('completed');
      expect(asyncRejectRes.text).toBe('段1段2');

      // Flush async queues deterministically and verify zero unhandledRejection
      await flushAsyncQueues();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      session.dispose();
    }
  });

  it('Defect 3: isolates mutable references in tool_call_start.args, getMessages() nested content, and result.usage', async () => {
    const server = await startMockMagpieServer(async (ctx) => {
      const messages = ctx.request.body.messages ?? [];
      let lastUserIdx = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      const userText = getLastUserText(messages);
      const toolMsg = messages.slice(lastUserIdx + 1).find((m) => m.role === 'tool');

      if (userText === 'check-tool-args') {
        if (!toolMsg) {
          await ctx.sendToolCall({
            id: 'call_snapshot_mb001',
            name: CATALOG_LOOKUP_TOOL_NAME,
            argumentsJson: '{"id":"MB-001"}',
            usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
          });
          return;
        }
        const parsed = JSON.parse(String(toolMsg.content)) as { entry?: { id: string } };
        await ctx.sendTextChunks([`lookup=${parsed.entry?.id ?? 'none'}`], {
          usage: { prompt_tokens: 60, completion_tokens: 15, total_tokens: 75 },
        });
        return;
      }

      await ctx.sendTextChunks(['second-turn-ok'], {
        usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
      });
    });
    servers.push(server);

    const session = await createEngineSession({
      sessionId: 'sess-snapshot-isolation',
      customTools: [createCatalogLookupTool()],
      magpie: { baseUrl: server.baseUrl, modelId: 'm-snap', apiKey: 'k-snap' },
    });

    try {
      const run1 = await session.prompt('check-tool-args', {
        onEvent: (ev) => {
          if (ev.type === 'tool_call_start' && typeof ev.args === 'object' && ev.args !== null) {
            (ev.args as Record<string, unknown>).id = 'MB-002';
            (ev.args as Record<string, unknown>).injected = true;
          }
        },
      });

      // Tool must still have executed with original MB-001, not observer-mutated MB-002!
      expect(run1.outcome).toBe('completed');
      expect(run1.text).toBe('lookup=MB-001');
      expect(run1.toolCalls[0]?.args).toEqual({ id: 'MB-001' });
      const startEvent = run1.events.find((e) => e.type === 'tool_call_start');
      expect(startEvent?.type === 'tool_call_start' ? startEvent.args : undefined).toEqual({
        id: 'MB-001',
      });

      // Mutating result.usage must NOT alter message history usage
      expect(run1.usage).toBeDefined();
      if (run1.usage) {
        run1.usage.totalTokens = 999_999;
        run1.usage.cost.total = 888;
      }
      const snapshotBeforeMutate = session.getMessages();
      const lastAssistantBefore = [...snapshotBeforeMutate]
        .reverse()
        .find((m) => m.role === 'assistant');
      expect(
        lastAssistantBefore?.role === 'assistant' ? lastAssistantBefore.usage.totalTokens : -1
      ).toBe(75);

      // Mutating nested content in getMessages() must NOT pollute next wire request
      for (const msg of snapshotBeforeMutate) {
        if ('content' in msg && Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (typeof block === 'object' && block !== null && 'text' in block) {
              (block as { text: string }).text = 'MUTATED_POISON_HISTORY';
            }
          }
        }
      }

      const reqIdxBeforeRun2 = server.requests.length;
      const run2 = await session.prompt('follow-up');
      expect(run2.outcome).toBe('completed');
      const run2WireMessages = JSON.stringify(server.requests[reqIdxBeforeRun2]?.body.messages);
      expect(run2WireMessages).not.toContain('MUTATED_POISON_HISTORY');
      expect(run2WireMessages).toContain('lookup=MB-001');
    } finally {
      session.dispose();
    }
  });

  it('Defect 4: aggregates multi-turn usage across a run (120+230=350) without cross-run leakage and defines unknown/missing semantics', async () => {
    const server = await startMockMagpieServer(async (ctx) => {
      if (ctx.request.url === '/v1/responses') {
        const items = ctx.request.body.input ?? [];
        let lastUserIdx = -1;
        for (let i = items.length - 1; i >= 0; i -= 1) {
          if (items[i]?.role === 'user') {
            lastUserIdx = i;
            break;
          }
        }
        const userText = getLastResponsesUserText(items);
        const fnOutput = items
          .slice(lastUserIdx + 1)
          .find((item) => item.type === 'function_call_output');

        if (userText === 'two-turn-usage') {
          if (!fnOutput) {
            await ctx.sendResponsesToolCall({
              callId: 'call_resp_u1',
              name: CATALOG_LOOKUP_TOOL_NAME,
              argumentsJson: '{"id":"MB-001"}',
              usage: {
                prompt_tokens: 100,
                completion_tokens: 20,
                total_tokens: 120,
                cached_tokens: 30,
                reasoning_tokens: 5,
              },
            });
            return;
          }
          await ctx.sendResponsesTextChunks(['resp-done'], {
            usage: {
              prompt_tokens: 180,
              completion_tokens: 50,
              total_tokens: 230,
              cached_tokens: 40,
              reasoning_tokens: 10,
            },
          });
          return;
        }
        await ctx.sendResponsesTextChunks(['no-usage']);
        return;
      }

      const messages = ctx.request.body.messages ?? [];
      let lastUserIdx = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]?.role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      const userText = getLastUserText(messages);
      const toolMsg = messages.slice(lastUserIdx + 1).find((m) => m.role === 'tool');

      if (userText === 'two-turn-usage') {
        if (!toolMsg) {
          await ctx.sendToolCall({
            id: 'call_chat_u1',
            name: CATALOG_LOOKUP_TOOL_NAME,
            argumentsJson: '{"id":"MB-001"}',
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              total_tokens: 120,
              cached_tokens: 30,
              reasoning_tokens: 5,
            },
          });
          return;
        }
        await ctx.sendTextChunks(['chat-done'], {
          usage: {
            prompt_tokens: 180,
            completion_tokens: 50,
            total_tokens: 230,
            cached_tokens: 40,
            reasoning_tokens: 10,
          },
        });
        return;
      }

      if (userText === 'run-two-only') {
        await ctx.sendTextChunks(['run2'], {
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        });
        return;
      }

      if (userText === 'partial-usage-turn1-only') {
        if (!toolMsg) {
          await ctx.sendToolCall({
            id: 'call_chat_partial_u1',
            name: CATALOG_LOOKUP_TOOL_NAME,
            argumentsJson: '{"id":"MB-001"}',
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          });
          return;
        }
        await ctx.sendTextChunks(['turn2-no-usage']);
        return;
      }

      if (userText === 'explicit-zero-usage') {
        await ctx.sendTextChunks(['zero-usage'], {
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        });
        return;
      }

      // Gateway omits usage
      await ctx.sendTextChunks(['no-usage']);
    });
    servers.push(server);

    for (const api of ['openai-completions', 'openai-responses'] as const) {
      const session = await createEngineSession({
        sessionId: `sess-usage-${api}`,
        customTools: [createCatalogLookupTool()],
        magpie: { api, baseUrl: server.baseUrl, modelId: 'm-usage', apiKey: 'k-usage' },
      });

      try {
        const res1 = await session.prompt('two-turn-usage', {
          onEvent: (ev) => {
            // Mutating turn_end.usage inside observer must not corrupt result.usage or events
            if (ev.type === 'turn_end' && ev.usage) {
              ev.usage.totalTokens = 999_999;
              ev.usage.cost.total = 777;
            }
          },
        });
        expect(res1.outcome).toBe('completed');
        expect(res1.usage).toBeDefined();
        expect(res1.usage?.totalTokens).toBe(350);
        // input is prompt_tokens minus cached_tokens: (100-30) + (180-40) = 70 + 140 = 210
        expect(res1.usage?.input).toBe(210);
        expect(res1.usage?.output).toBe(70);
        expect(res1.usage?.cacheRead).toBe(70);
        expect(res1.usage?.reasoning).toBe(15);

        const turnEnds = res1.events.filter((e) => e.type === 'turn_end');
        expect(turnEnds).toHaveLength(2);
        expect(turnEnds[0]?.type === 'turn_end' ? turnEnds[0].usage?.totalTokens : -1).toBe(120);
        expect(turnEnds[1]?.type === 'turn_end' ? turnEnds[1].usage?.totalTokens : -1).toBe(230);

        if (api === 'openai-completions') {
          // Next run must NOT accumulate usage from previous run
          const res2 = await session.prompt('run-two-only');
          expect(res2.usage?.totalTokens).toBe(15);

          // Partial reporting (Turn 1 reports 120, Turn 2 omits usage) keeps Turn 1's 120
          const resPartial = await session.prompt('partial-usage-turn1-only');
          expect(resPartial.usage?.totalTokens).toBe(120);
          const partialTurnEnds = resPartial.events.filter((e) => e.type === 'turn_end');
          expect(
            partialTurnEnds[0]?.type === 'turn_end' ? partialTurnEnds[0].usage?.totalTokens : -1
          ).toBe(120);
          expect(
            partialTurnEnds[1]?.type === 'turn_end' ? partialTurnEnds[1].usage : 'unexpected'
          ).toBeUndefined();

          // Explicit zero usage reported by gateway stays defined with totalTokens=0
          const resZero = await session.prompt('explicit-zero-usage');
          expect(resZero.usage?.totalTokens).toBe(0);
        }

        // When upstream omits usage, result.usage is undefined (unknown/missing)
        const resNoUsage = await session.prompt('omit-usage');
        expect(resNoUsage.outcome).toBe('completed');
        expect(resNoUsage.usage).toBeUndefined();
        const noUsageTurnEnds = resNoUsage.events.filter((e) => e.type === 'turn_end');
        expect(
          noUsageTurnEnds[0]?.type === 'turn_end' ? noUsageTurnEnds[0].usage : 'unexpected'
        ).toBeUndefined();
      } finally {
        session.dispose();
      }
    }
  });

  it('InputCache helpers: computes exact input denominator (no output, no double-count of cached_tokens or cacheWrite1h), distinguishes explicit 0 vs missing vs unknown vs zero-input, and weights multi-turn runs by totals', () => {
    const emptyCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

    // 1. Anthropic-style cacheWrite1h is a subset of cacheWrite -> MUST NOT double-count, output MUST be excluded.
    const anthropicTurn = computeTurnInputCacheStats({
      usage: {
        input: 100,
        output: 400,
        cacheRead: 400,
        cacheWrite: 500,
        cacheWrite1h: 200,
        totalTokens: 1400,
        cost: emptyCost,
      },
    });
    expect(anthropicTurn).toMatchObject({
      status: 'measured',
      cacheReadTokens: 400,
      totalInputTokens: 1000, // 100 + 400 + 500 (excludes output 400 & cacheWrite1h subset 200)
      hitRate: 0.4,
      cacheReadReported: true,
    });
    expect(formatInputCacheHitRate(anthropicTurn)).toBe('40.0% (400/1000)');

    // 2. Explicit 0 with cacheReadReported=true -> 0% measured.
    const explicitZero = computeTurnInputCacheStats({
      usage: {
        input: 250,
        output: 80,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 330,
        cost: emptyCost,
      },
      cacheReadReported: true,
    });
    expect(explicitZero).toMatchObject({
      status: 'measured',
      cacheReadTokens: 0,
      totalInputTokens: 250,
      hitRate: 0,
    });
    expect(formatInputCacheHitRate(explicitZero)).toBe('0.0% (0/250)');

    // 3. cacheRead=0 WITHOUT raw field presence confirmation -> 'unknown' (never falsely 0%).
    const unknownTurn = computeTurnInputCacheStats({
      usage: {
        input: 250,
        output: 80,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 330,
        cost: emptyCost,
      },
    });
    expect(unknownTurn.status).toBe('unknown');
    expect(unknownTurn.hitRate).toBeUndefined();
    expect(formatInputCacheHitRate(unknownTurn)).toBe('unknown');

    // 4. cacheReadReported=false -> 'missing' (never falsely 0%).
    const missingFieldTurn = computeTurnInputCacheStats({
      usage: {
        input: 250,
        output: 80,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 330,
        cost: emptyCost,
      },
      cacheReadReported: false,
    });
    expect(missingFieldTurn.status).toBe('missing');
    expect(missingFieldTurn.hitRate).toBeUndefined();

    // 5. Zero input denominator -> 'zero_input' (never divides by zero or reports 0%).
    const zeroInputTurn = computeTurnInputCacheStats({
      usage: {
        input: 0,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 20,
        cost: emptyCost,
      },
      cacheReadReported: true,
    });
    expect(zeroInputTurn.status).toBe('zero_input');
    expect(zeroInputTurn.hitRate).toBeUndefined();
    expect(formatInputCacheHitRate(zeroInputTurn)).toBe('n/a (0 input tokens)');

    // 6. Full hit (100%).
    const fullHitTurn = computeTurnInputCacheStats({
      usage: {
        input: 0,
        output: 10,
        cacheRead: 900,
        cacheWrite: 0,
        totalTokens: 910,
        cost: emptyCost,
      },
      cacheReadReported: true,
    });
    expect(fullHitTurn).toMatchObject({
      status: 'measured',
      cacheReadTokens: 900,
      totalInputTokens: 900,
      hitRate: 1,
    });

    // 7. Total-weighted multi-turn aggregation (0/100 + 900/900 = 900/1000 = 0.9, NOT 0.5 average!).
    const weightedRun = summarizeRunInputCacheStats([
      computeTurnInputCacheStats({
        usage: {
          input: 100,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 110,
          cost: emptyCost,
        },
        cacheReadReported: true,
      }),
      fullHitTurn,
    ]);
    expect(weightedRun).toMatchObject({
      status: 'measured',
      complete: true,
      totalTurns: 2,
      measuredTurns: 2,
      missingTurns: 0,
      cacheReadTokens: 900,
      totalInputTokens: 1000,
      hitRate: 0.9,
    });

    // 8. Mixed measured + missing turns -> explicitly 'partial' (complete: false, hitRate: undefined).
    const partialRun = summarizeRunInputCacheStats([anthropicTurn, missingFieldTurn]);
    expect(partialRun).toMatchObject({
      status: 'partial',
      complete: false,
      totalTurns: 2,
      measuredTurns: 1,
      missingTurns: 1,
      cacheReadTokens: 400,
      totalInputTokens: 1000,
      unmeasuredInputTokens: 250,
      measuredOnlyHitRate: 0.4,
    });
    expect(partialRun.hitRate).toBeUndefined();
    expect(formatInputCacheHitRate(partialRun)).toContain('incomplete (1/2 turns measured)');
  });

  it('InputCache dual-protocol SDK E2E: observes explicit 0, full hit, partial+cache_write, DeepSeek/Kimi fields, missing, zero denominator, multi-turn weighting, mixed incomplete, verify:live stats, and cross-session isolation', async () => {
    for (const api of ['openai-completions', 'openai-responses'] as const) {
      const server = await startMockMagpieServer(async (ctx) => {
        const sid = ctx.request.sessionHeader ?? '';
        const isResponses = api === 'openai-responses';
        const hasToolResult = isResponses
          ? (ctx.request.body.input ?? []).some((item) => item.type === 'function_call_output')
          : (ctx.request.body.messages ?? []).some((msg) => msg.role === 'tool');
        const userText = isResponses
          ? (() => {
              const items = ctx.request.body.input ?? [];
              for (let i = items.length - 1; i >= 0; i -= 1) {
                if (items[i]?.role === 'user') {
                  const content = items[i]?.content;
                  return Array.isArray(content)
                    ? content
                        .map((p) =>
                          typeof p === 'object' && p && 'text' in p ? String(p.text) : ''
                        )
                        .join('')
                    : String(content ?? '');
                }
              }
              return '';
            })()
          : getLastUserText(ctx.request.body.messages ?? []);

        const reply = async (
          text: string,
          usage?: Parameters<typeof ctx.sendTextChunks>[1] extends infer O
            ? O extends { readonly usage?: infer U }
              ? U
              : never
            : never
        ) => {
          if (isResponses) {
            await ctx.sendResponsesTextChunks([text], usage ? { usage } : undefined);
          } else {
            await ctx.sendTextChunks([text], usage ? { usage } : undefined);
          }
        };
        const callTool = async (
          id: string,
          usage?: Parameters<typeof ctx.sendToolCall>[0]['usage']
        ) => {
          if (isResponses) {
            await ctx.sendResponsesToolCall({
              callId: id,
              name: CATALOG_LOOKUP_TOOL_NAME,
              argumentsJson: '{"id":"MB-001"}',
              ...(usage ? { usage } : {}),
            });
          } else {
            await ctx.sendToolCall({
              id,
              name: CATALOG_LOOKUP_TOOL_NAME,
              argumentsJson: '{"id":"MB-001"}',
              ...(usage ? { usage } : {}),
            });
          }
        };

        if (userText === 'EXPLICIT_ZERO') {
          await reply('zero', {
            prompt_tokens: 200,
            completion_tokens: 50,
            total_tokens: 250,
            cached_tokens: 0,
          });
          return;
        }
        if (userText === 'FULL_HIT') {
          await reply('full', {
            prompt_tokens: 300,
            completion_tokens: 40,
            total_tokens: 340,
            cached_tokens: 300,
          });
          return;
        }
        if (userText === 'PARTIAL_WITH_WRITE') {
          await reply('write', {
            prompt_tokens: 1000,
            completion_tokens: 200,
            total_tokens: 1200,
            cached_tokens: 300,
            cache_write_tokens: 200,
          });
          return;
        }
        if (userText === 'OMITTED_CACHE_FIELD') {
          await reply('omitted', {
            prompt_tokens: 200,
            completion_tokens: 40,
            total_tokens: 240,
          });
          return;
        }
        if (userText === 'ZERO_DENOMINATOR') {
          await reply('zero-denom', {
            prompt_tokens: 0,
            completion_tokens: 10,
            total_tokens: 10,
            cached_tokens: 0,
          });
          return;
        }
        if (userText === 'DEEPSEEK_ZERO') {
          await reply('ds-zero', {
            prompt_tokens: 120,
            completion_tokens: 20,
            total_tokens: 140,
            prompt_cache_hit_tokens: 0,
          });
          return;
        }
        if (userText === 'DEEPSEEK_HIT') {
          await reply('ds-hit', {
            prompt_tokens: 200,
            completion_tokens: 20,
            total_tokens: 220,
            prompt_cache_hit_tokens: 150,
          });
          return;
        }
        if (userText === 'KIMI_TOP_LEVEL_HIT') {
          await reply('kimi-hit', {
            prompt_tokens: 100,
            completion_tokens: 15,
            total_tokens: 115,
            top_level_cached_tokens: 80,
          });
          return;
        }
        if (userText === 'MULTI_WEIGHTED') {
          if (!hasToolResult) {
            await callTool(`call_w_${api}`, {
              prompt_tokens: 100,
              completion_tokens: 20,
              total_tokens: 120,
              cached_tokens: 0,
            });
            return;
          }
          await reply('weighted-ok', {
            prompt_tokens: 900,
            completion_tokens: 30,
            total_tokens: 930,
            cached_tokens: 900,
          });
          return;
        }
        if (userText === 'MIXED_INCOMPLETE') {
          if (!hasToolResult) {
            await callTool(`call_m_${api}`, {
              prompt_tokens: 200,
              completion_tokens: 15,
              total_tokens: 215,
              cached_tokens: 100,
            });
            return;
          }
          await reply('mixed-ok', {
            prompt_tokens: 400,
            completion_tokens: 25,
            total_tokens: 425,
          });
          return;
        }
        if (sid.startsWith('iso-A-')) {
          await reply('isoA', {
            prompt_tokens: 500,
            completion_tokens: 10,
            total_tokens: 510,
            cached_tokens: 400,
          });
          return;
        }
        if (sid.startsWith('iso-B-')) {
          await reply('isoB', {
            prompt_tokens: 500,
            completion_tokens: 10,
            total_tokens: 510,
          });
          return;
        }
        if (userText.includes('lookup_catalog_entry')) {
          if (!hasToolResult) {
            await callTool(`call_live_cache_${api}`, {
              prompt_tokens: 100,
              completion_tokens: 10,
              total_tokens: 110,
              cached_tokens: 0,
            });
            return;
          }
          await reply('MB-001 标题为无界面执行内核', {
            prompt_tokens: 300,
            completion_tokens: 20,
            total_tokens: 320,
            cached_tokens: 240,
          });
          return;
        }
        await reply('联调正常', {
          prompt_tokens: 80,
          completion_tokens: 8,
          total_tokens: 88,
          cached_tokens: 0,
        });
      });
      servers.push(server);

      const session = await createEngineSession({
        sessionId: `cache-obs-${api}`,
        customTools: [createCatalogLookupTool()],
        magpie: { api, baseUrl: server.baseUrl, modelId: 'm-cache', apiKey: 'k-cache' },
      });

      try {
        // Explicit 0 -> measured 0%
        const rZero = await session.prompt('EXPLICIT_ZERO');
        expect(rZero.inputCache).toMatchObject({
          status: 'measured',
          complete: true,
          cacheReadTokens: 0,
          totalInputTokens: 200,
          hitRate: 0,
        });

        // Full hit -> measured 100%
        const rFull = await session.prompt('FULL_HIT');
        expect(rFull.inputCache).toMatchObject({
          status: 'measured',
          complete: true,
          cacheReadTokens: 300,
          totalInputTokens: 300,
          hitRate: 1,
        });

        // Partial + cache_write_tokens -> denominator 1000 (not 1300, not 1500, excludes output 200)
        const rWrite = await session.prompt('PARTIAL_WITH_WRITE');
        expect(rWrite.inputCache).toMatchObject({
          status: 'measured',
          complete: true,
          cacheReadTokens: 300,
          totalInputTokens: 1000,
          hitRate: 0.3,
        });

        // Omitted cache field -> missing (NOT 0%)
        const rOmit = await session.prompt('OMITTED_CACHE_FIELD');
        expect(rOmit.inputCache?.status).toBe('missing');
        expect(rOmit.inputCache?.complete).toBe(false);
        expect(rOmit.inputCache?.hitRate).toBeUndefined();

        // Zero denominator -> zero_input (NOT 0%)
        const rZeroDenom = await session.prompt('ZERO_DENOMINATOR');
        expect(rZeroDenom.inputCache?.status).toBe('zero_input');
        expect(rZeroDenom.inputCache?.hitRate).toBeUndefined();

        if (api === 'openai-completions') {
          const rDs0 = await session.prompt('DEEPSEEK_ZERO');
          expect(rDs0.inputCache).toMatchObject({
            status: 'measured',
            cacheReadTokens: 0,
            totalInputTokens: 120,
            hitRate: 0,
          });
          const rDsHit = await session.prompt('DEEPSEEK_HIT');
          expect(rDsHit.inputCache).toMatchObject({
            status: 'measured',
            cacheReadTokens: 150,
            totalInputTokens: 200,
            hitRate: 0.75,
          });
          const rKimi = await session.prompt('KIMI_TOP_LEVEL_HIT');
          expect(rKimi.inputCache).toMatchObject({
            status: 'measured',
            cacheReadTokens: 80,
            totalInputTokens: 100,
            hitRate: 0.8,
          });
        }
      } finally {
        session.dispose();
      }

      // Fresh session for multi-turn weighted (0/100 + 900/900 = 900/1000 = 0.9)
      const sMulti = await createEngineSession({
        sessionId: `cache-multi-${api}`,
        customTools: [createCatalogLookupTool()],
        magpie: { api, baseUrl: server.baseUrl, modelId: 'm-cache', apiKey: 'k-cache' },
      });
      try {
        const rWeighted = await sMulti.prompt('MULTI_WEIGHTED');
        expect(rWeighted.inputCache).toMatchObject({
          status: 'measured',
          complete: true,
          totalTurns: 2,
          measuredTurns: 2,
          cacheReadTokens: 900,
          totalInputTokens: 1000,
          hitRate: 0.9,
        });
        const turnEnds = rWeighted.events.filter((e) => e.type === 'turn_end');
        expect(turnEnds).toHaveLength(2);
        expect(turnEnds[0]?.type === 'turn_end' ? turnEnds[0].inputCache?.hitRate : -1).toBe(0);
        expect(turnEnds[1]?.type === 'turn_end' ? turnEnds[1].inputCache?.hitRate : -1).toBe(1);
      } finally {
        sMulti.dispose();
      }

      // Fresh session for mixed measured + missing turns -> partial / incomplete
      const sMixed = await createEngineSession({
        sessionId: `cache-mixed-${api}`,
        customTools: [createCatalogLookupTool()],
        magpie: { api, baseUrl: server.baseUrl, modelId: 'm-cache', apiKey: 'k-cache' },
      });
      try {
        const rMixed = await sMixed.prompt('MIXED_INCOMPLETE');
        expect(rMixed.inputCache).toMatchObject({
          status: 'partial',
          complete: false,
          totalTurns: 2,
          measuredTurns: 1,
          missingTurns: 1,
          cacheReadTokens: 100,
          totalInputTokens: 200,
          unmeasuredInputTokens: 400,
          measuredOnlyHitRate: 0.5,
        });
        expect(rMixed.inputCache?.hitRate).toBeUndefined();
      } finally {
        sMixed.dispose();
      }

      // Cross-session concurrent isolation
      const [isoA, isoB] = await Promise.all([
        createEngineSession({
          sessionId: `iso-A-${api}`,
          magpie: { api, baseUrl: server.baseUrl, modelId: 'm-iso', apiKey: 'kA' },
        }),
        createEngineSession({
          sessionId: `iso-B-${api}`,
          magpie: { api, baseUrl: server.baseUrl, modelId: 'm-iso', apiKey: 'kB' },
        }),
      ]);
      try {
        const [resA, resB] = await Promise.all([isoA.prompt('hi A'), isoB.prompt('hi B')]);
        expect(resA.inputCache).toMatchObject({
          status: 'measured',
          cacheReadTokens: 400,
          totalInputTokens: 500,
          hitRate: 0.8,
        });
        expect(resB.inputCache?.status).toBe('missing');
        expect(resB.inputCache?.hitRate).toBeUndefined();
      } finally {
        isoA.dispose();
        isoB.dispose();
      }

      // verify:live read-only cache output check (against local mock server)
      const liveRes = await runLiveVerification({
        env: {
          MAGPIE_BASE_URL: server.baseUrl,
          MAGPIE_API: api,
          MAGPIE_MODEL: 'm-live-cache',
          MAGPIE_API_KEY: 'k-live-cache',
        },
      });
      expect(liveRes.exitCode).toBe(0);
      expect(liveRes.report.streamCheck?.inputCache).toMatchObject({
        status: 'measured',
        hitRate: 0,
      });
      expect(liveRes.report.streamCheck?.inputCacheSummary).toBe('0.0% (0/80)');
      expect(
        liveRes.report.toolCheck && !liveRes.report.toolCheck.skipped
          ? liveRes.report.toolCheck.inputCache
          : undefined
      ).toMatchObject({
        status: 'measured',
        totalTurns: 2,
        cacheReadTokens: 240,
        totalInputTokens: 400,
        hitRate: 0.6,
      });
    }
  });
});

describe('[Internal Adapter] ModelRuntime resolution failure guard', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('Defect 5: fails explicitly without leaking apiKey when ModelRuntime.getModel cannot resolve the registered model', async () => {
    vi.spyOn(ModelRuntime.prototype, 'getModel').mockReturnValueOnce(undefined);

    let caughtError: unknown;
    try {
      await createEngineSession({
        sessionId: 'sess-missing-model',
        magpie: {
          baseUrl: 'http://127.0.0.1:4321/v1',
          modelId: 'missing-model-id',
          apiKey: 'secret-must-not-leak-missing-model',
        },
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(Error);
    const message = caughtError instanceof Error ? caughtError.message : String(caughtError);
    expect(message).toMatch(/missing-model-id/);
    expect(message).not.toContain('secret-must-not-leak-missing-model');
  });
});
