import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { Type } from 'typebox';

interface ScenarioResult {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

const VIRTUAL_E2E_CWD = '/virtual/mini-butty-e2e';

async function main(): Promise<void> {
  // 1. Measure cold SDK import cost before importing engine modules.
  const piAiImportStart = performance.now();
  await import('@earendil-works/pi-ai');
  const piAiImportMs = performance.now() - piAiImportStart;

  const piCodingAgentImportStart = performance.now();
  await import('@earendil-works/pi-coding-agent');
  const piCodingAgentImportMs = performance.now() - piCodingAgentImportStart;

  const {
    CATALOG_LOOKUP_TOOL_NAME,
    createCatalogLookupTool,
    createEngineSession,
    createExecutionHostSession,
    createGlossaryLookupTool,
    DEFAULT_HEADLESS_SYSTEM_PROMPT,
    formatInputCacheHitRate,
    GLOSSARY_LOOKUP_TOOL_NAME,
    HeadlessResourceLoader,
    REDACTED_VALUE,
  } = await import('../index.js');
  const { startMockMagpieServer } = await import('../testing/mockMagpieServer.js');
  const { createBarrier, createDeferred } = await import('../testing/syncHelpers.js');

  // 2. Verify pure in-memory HeadlessResourceLoader performs zero host discovery.
  // Intentionally never instantiate DefaultResourceLoader here so host skills,
  // project context files, or user extensions are never scanned or executed.
  const headlessStart = performance.now();
  const headlessLoader = new HeadlessResourceLoader({
    systemPrompt: 'headless synthetic benchmark',
  });
  await headlessLoader.reload();
  const headlessDiscoveryMs = performance.now() - headlessStart;

  const headlessLoaded = {
    extensions: headlessLoader.getExtensions().extensions.length,
    skills: headlessLoader.getSkills().skills.length,
    prompts: headlessLoader.getPrompts().prompts.length,
    themes: headlessLoader.getThemes().themes.length,
    contextFiles: headlessLoader.getAgentsFiles().agentsFiles.length,
  };
  assert.deepEqual(headlessLoaded, {
    extensions: 0,
    skills: 0,
    prompts: 0,
    themes: 0,
    contextFiles: 0,
  });

  const results: ScenarioResult[] = [];
  const concCancelBarrier = createBarrier(2);
  const concAAborted = createDeferred<void>();
  const server = await startMockMagpieServer(async (ctx) => {
    const sid =
      ctx.request.sessionHeader ?? ctx.request.headers['x-explicit-session-route'] ?? 'missing';
    const rawBodyText = JSON.stringify(ctx.request.body);

    if (rawBodyText.includes('You are a context summarization assistant')) {
      const summaryText =
        '## Goal\nE2E Stage 2.3 checkpoint summary.\n## Progress\n### Done\n- [x] compacted';
      if (ctx.request.url === '/v1/responses') {
        await ctx.sendResponsesTextChunks([summaryText], {
          usage: { prompt_tokens: 90, completion_tokens: 20, total_tokens: 110, cached_tokens: 0 },
        });
        return;
      }
      await ctx.sendTextChunks([summaryText], {
        usage: { prompt_tokens: 90, completion_tokens: 20, total_tokens: 110, cached_tokens: 0 },
      });
      return;
    }

    if (ctx.request.url === '/v1/responses') {
      const items = ctx.request.body.input ?? [];
      let lastUserIdx = -1;
      for (let i = items.length - 1; i >= 0; i -= 1) {
        if (items[i]?.role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      const lastUser = lastUserIdx >= 0 ? items[lastUserIdx] : undefined;
      const userText =
        typeof lastUser?.content === 'string'
          ? lastUser.content
          : Array.isArray(lastUser?.content)
            ? lastUser.content
                .map((p) => (typeof p === 'object' && p && 'text' in p ? String(p.text) : ''))
                .join('')
            : '';
      const fnOutput = items
        .slice(lastUserIdx + 1)
        .find((item) => item.type === 'function_call_output');

      if (userText.startsWith('__SLOW_CANCEL__')) {
        await ctx.sendResponsesTextChunks(['响应慢片1|', '响应慢片2|', '响应慢片3'], {
          onAfterChunk: async (index) => {
            if (index === 0) {
              await ctx.waitUntilAborted();
            }
          },
        });
        return;
      }

      if (userText.startsWith('__TOOL__:')) {
        const targetId = userText.slice('__TOOL__:'.length).trim();
        if (!fnOutput) {
          await ctx.sendResponsesToolCall({
            callId: `call_resp_${sid}_${targetId}`,
            itemId: `fc_resp_${ctx.request.id}`,
            name: CATALOG_LOOKUP_TOOL_NAME,
            argumentsJson: JSON.stringify({ id: targetId }),
            splitArguments: true,
          });
          return;
        }
        const parsed = JSON.parse(String(fnOutput.output)) as {
          found: boolean;
          normalizedId: string;
          entry?: { title: string };
        };
        await ctx.sendResponsesTextChunks(
          [
            `响应回填(${fnOutput.call_id}):`,
            parsed.found
              ? `${parsed.normalizedId}=${parsed.entry?.title}`
              : `${parsed.normalizedId}=NOT_FOUND`,
          ],
          { splitUtf8Bytes: true, lineEnding: '\r\n', includeKeepAliveComments: true }
        );
        return;
      }

      await ctx.sendResponsesTextChunks(
        [`响应回显[${sid}]`, ` len=${userText.length} `, '中文✅'],
        {
          splitUtf8Bytes: true,
          lineEnding: '\r\n',
          includeKeepAliveComments: true,
          usage: { prompt_tokens: 8, completion_tokens: 9, total_tokens: 17 },
        }
      );
      return;
    }

    const messages = ctx.request.body.messages ?? [];
    let lastUserIndex = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user') {
        lastUserIndex = i;
        break;
      }
    }
    const lastUser = lastUserIndex >= 0 ? messages[lastUserIndex] : undefined;
    const userText =
      typeof lastUser?.content === 'string'
        ? lastUser.content
        : Array.isArray(lastUser?.content)
          ? lastUser.content
              .map((p) => (typeof p === 'object' && p && 'text' in p ? String(p.text) : ''))
              .join('')
          : '';
    const toolResult = messages.slice(lastUserIndex + 1).find((m) => m.role === 'tool');

    if (userText.startsWith('__ERR503__')) {
      ctx.sendJsonError(503, 'synthetic 503 service unavailable');
      return;
    }

    if (userText.startsWith('__SLOW_CANCEL__')) {
      const isConcA = sid === 'e2e-conc-A';
      if (isConcA) {
        await concCancelBarrier.arrive();
      }
      await ctx.sendTextChunks(['慢流片1|', '慢流片2|', '慢流片3'], {
        onAfterChunk: async (index) => {
          if (index === 0) {
            await ctx.waitUntilAborted();
            if (isConcA) {
              concAAborted.resolve();
            }
          }
        },
      });
      return;
    }

    if (userText.startsWith('__TOOL__:')) {
      const targetId = userText.slice('__TOOL__:'.length).trim();
      if (!toolResult) {
        await ctx.sendToolCall({
          id: `call_e2e_${sid}_${targetId}`,
          name: CATALOG_LOOKUP_TOOL_NAME,
          argumentsJson: JSON.stringify({ id: targetId }),
          splitArguments: true,
        });
        return;
      }
      const parsed = JSON.parse(String(toolResult.content)) as {
        found: boolean;
        normalizedId: string;
        entry?: { title: string };
      };
      await ctx.sendTextChunks(
        [
          `工具回填(${toolResult.tool_call_id}):`,
          parsed.found
            ? `${parsed.normalizedId}=${parsed.entry?.title}`
            : `${parsed.normalizedId}=NOT_FOUND`,
        ],
        { splitUtf8Bytes: true, lineEnding: '\r\n', includeKeepAliveComments: true }
      );
      return;
    }

    if (userText.startsWith('__CONC_KEEP__')) {
      await concCancelBarrier.arrive();
      await ctx.sendTextChunks(['并发B-1/', '并发B-2/', '并发B-完成'], {
        splitUtf8Bytes: true,
        onAfterChunk: async (index) => {
          if (index === 0) {
            await concAAborted.promise;
          }
        },
      });
      return;
    }

    if (userText.startsWith('__HOST_22__')) {
      await ctx.sendTextChunks([`宿主2.2[${sid}]`], {
        usage: {
          prompt_tokens: 200,
          completion_tokens: 10,
          total_tokens: 210,
          cached_tokens: 150,
        },
      });
      return;
    }

    if (userText.startsWith('__HOST_23__')) {
      if (!toolResult) {
        await ctx.sendToolCall({
          id: `call_e2e_23_${ctx.request.id}`,
          name: 'e2e_big_tool',
          argumentsJson: JSON.stringify({
            label: 'E2E_OBS_23',
            apiKey: 'E2E_SECRET_23_NEVER_LEAK',
          }),
          usage: {
            prompt_tokens: 900,
            completion_tokens: 100,
            total_tokens: 1000,
            cached_tokens: 720,
          },
        });
        return;
      }
      await ctx.sendTextChunks([`宿主2.3[${sid}]`], {
        usage: {
          prompt_tokens: 3100,
          completion_tokens: 100,
          total_tokens: 3200,
          cached_tokens: 2480,
        },
      });
      return;
    }

    await ctx.sendTextChunks([`回显[${sid}]`, ` len=${userText.length} `, '中文✅分片'], {
      splitUtf8Bytes: true,
      lineEnding: '\r\n',
      includeKeepAliveComments: true,
      usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
    });
  });

  try {
    // Scenario A: Minimal / empty / whitespace / boundary inputs + Chinese UTF-8 split + CRLF SSE
    const edgeSession = await createEngineSession({
      sessionId: 'e2e-edge-01',
      cwd: VIRTUAL_E2E_CWD,
      magpie: { baseUrl: server.baseUrl, modelId: 'magpie-e2e', apiKey: 'e2e-key-1' },
    });
    try {
      assert.deepEqual(edgeSession.activeTools, []);
      const emptyRes = await edgeSession.prompt('');
      assert.equal(emptyRes.outcome, 'completed');
      assert.equal(emptyRes.settled, true);
      assert.equal(emptyRes.text, '回显[e2e-edge-01] len=0 中文✅分片');

      const wsRes = await edgeSession.prompt('  \t\r\n ');
      assert.equal(wsRes.outcome, 'completed');
      assert.equal(wsRes.text, '回显[e2e-edge-01] len=6 中文✅分片');

      const minRes = await edgeSession.prompt('好');
      assert.equal(minRes.outcome, 'completed');
      assert.equal(minRes.text, '回显[e2e-edge-01] len=1 中文✅分片');

      const bigInput = '边界验证_'.repeat(2_500);
      const bigRes = await edgeSession.prompt(bigInput);
      assert.equal(bigRes.outcome, 'completed');
      assert.equal(bigRes.text, `回显[e2e-edge-01] len=${bigInput.length} 中文✅分片`);

      results.push({
        name: 'boundary_and_chinese_sse_variants',
        passed: true,
        detail: `empty/ws/1-char/${bigInput.length}-char + CRLF + keep-alive + 2-byte UTF-8 split passed`,
      });
    } finally {
      edgeSession.dispose();
    }

    // Scenario B: Read-only custom tool round-trip (found + missing ID) + event ordering
    const toolSession = await createEngineSession({
      sessionId: 'e2e-tool-02',
      cwd: VIRTUAL_E2E_CWD,
      customTools: [createCatalogLookupTool()],
      magpie: { baseUrl: server.baseUrl, modelId: 'magpie-e2e', apiKey: 'e2e-key-2' },
    });
    try {
      assert.deepEqual(toolSession.activeTools, [CATALOG_LOOKUP_TOOL_NAME]);

      const foundRes = await toolSession.prompt('__TOOL__:mb-001', { runId: 'e2e-run-tool-found' });
      assert.equal(foundRes.outcome, 'completed');
      assert.equal(foundRes.text, '工具回填(call_e2e_e2e-tool-02_mb-001):MB-001=无界面执行内核');
      const types = foundRes.events.map((e) => e.type);
      assert.ok(types.indexOf('agent_end') > 0);
      assert.ok(types.indexOf('session_settled') > types.indexOf('agent_end'));

      const missingRes = await toolSession.prompt('__TOOL__:MB-404', {
        runId: 'e2e-run-tool-missing',
      });
      assert.equal(missingRes.outcome, 'completed');
      assert.equal(missingRes.text, '工具回填(call_e2e_e2e-tool-02_MB-404):MB-404=NOT_FOUND');

      results.push({
        name: 'readonly_tool_roundtrip_and_event_settlement',
        passed: true,
        detail: 'found(MB-001) + missing(MB-404) tool_call_id paired; agent_end < session_settled',
      });
    } finally {
      toolSession.dispose();
    }

    // Scenario C: Error outcome + Mid-flight cancellation reaching HTTP server + reuse
    const ctrlSession = await createEngineSession({
      sessionId: 'e2e-ctrl-03',
      cwd: VIRTUAL_E2E_CWD,
      magpie: { baseUrl: server.baseUrl, modelId: 'magpie-e2e', apiKey: 'e2e-key-3' },
    });
    try {
      const errRes = await ctrlSession.prompt('__ERR503__');
      assert.equal(errRes.outcome, 'failed');
      assert.equal(errRes.settled, true);
      assert.ok(errRes.errorMessage?.includes('503'));

      const beforeAbortIdx = server.requests.length;
      const ac = new AbortController();
      const abortRes = await ctrlSession.prompt('__SLOW_CANCEL__', {
        signal: ac.signal,
        onEvent: (ev) => {
          if (ev.type === 'text_delta' && !ac.signal.aborted) {
            ac.abort();
          }
        },
      });
      assert.equal(abortRes.outcome, 'aborted');
      assert.equal(abortRes.settled, true);
      const abortedWire = server.requests[beforeAbortIdx];
      assert.ok(abortedWire);
      const closeResult = await abortedWire.closed;
      assert.equal(closeResult.aborted, true);

      const reuseRes = await ctrlSession.prompt('ok');
      assert.equal(reuseRes.outcome, 'completed');
      assert.equal(reuseRes.text, '回显[e2e-ctrl-03] len=2 中文✅分片');

      results.push({
        name: 'error_abort_wire_propagation_and_reuse',
        passed: true,
        detail: '503 -> failed; mid-stream abort closed server socket; subsequent run succeeded',
      });
    } finally {
      ctrlSession.dispose();
    }

    // Scenario D: Concurrent two-session isolation (tools + independent abort)
    const [sA, sB] = await Promise.all([
      createEngineSession({
        sessionId: 'e2e-conc-A',
        cwd: VIRTUAL_E2E_CWD,
        customTools: [createCatalogLookupTool()],
        magpie: { baseUrl: server.baseUrl, modelId: 'magpie-e2e', apiKey: 'e2e-key-A' },
      }),
      createEngineSession({
        sessionId: 'e2e-conc-B',
        cwd: VIRTUAL_E2E_CWD,
        customTools: [createCatalogLookupTool()],
        magpie: { baseUrl: server.baseUrl, modelId: 'magpie-e2e', apiKey: 'e2e-key-B' },
      }),
    ]);
    try {
      const [toolA, toolB] = await Promise.all([
        sA.prompt('__TOOL__:MB-001', { runId: 'conc-A-1' }),
        sB.prompt('__TOOL__:MB-003', { runId: 'conc-B-1' }),
      ]);
      assert.equal(toolA.text, '工具回填(call_e2e_e2e-conc-A_MB-001):MB-001=无界面执行内核');
      assert.equal(toolB.text, '工具回填(call_e2e_e2e-conc-B_MB-003):MB-003=并发会话隔离规范');

      const cancelA = new AbortController();
      const [abortedA, keptB] = await Promise.all([
        sA.prompt('__SLOW_CANCEL__', {
          runId: 'conc-A-2',
          signal: cancelA.signal,
          onEvent: (ev) => {
            if (ev.type === 'text_delta' && !cancelA.signal.aborted) {
              cancelA.abort();
            }
          },
        }),
        sB.prompt('__CONC_KEEP__', { runId: 'conc-B-2' }),
      ]);
      assert.equal(abortedA.outcome, 'aborted');
      assert.equal(keptB.outcome, 'completed');
      assert.equal(keptB.text, '并发B-1/并发B-2/并发B-完成');

      results.push({
        name: 'concurrent_two_session_isolation',
        passed: true,
        detail: 'concurrent tool calls & independent abort of A did not affect B',
      });
    } finally {
      sA.dispose();
      sB.dispose();
    }

    // Scenario E: Explicit session routing headers independent of x-session-affinity / prompt_cache_key
    const beforeHeaderIdx = server.requests.length;
    const headerSession = await createEngineSession({
      sessionId: 'e2e-route-05',
      cwd: VIRTUAL_E2E_CWD,
      magpie: {
        baseUrl: server.baseUrl,
        modelId: 'magpie-e2e',
        apiKey: 'e2e-key-route',
        headers: {
          'x-explicit-session-route': 'route-explicit-05',
          'x-literal-guard': '!not-a-cmd-$NOT_AN_ENV',
        },
        compat: {
          sendSessionAffinityHeaders: false,
          promptCacheKeyMode: 'disabled',
        },
      },
    });
    try {
      const routeRes = await headerSession.prompt('route');
      assert.equal(routeRes.outcome, 'completed');
      assert.equal(routeRes.text, '回显[route-explicit-05] len=5 中文✅分片');

      const wire = server.requests[beforeHeaderIdx];
      assert.ok(wire);
      assert.equal(wire.headers['x-explicit-session-route'], 'route-explicit-05');
      assert.equal(wire.headers['x-literal-guard'], '!not-a-cmd-$NOT_AN_ENV');
      assert.equal(wire.sessionAffinity, undefined);
      assert.equal(wire.promptCacheKey, undefined);

      results.push({
        name: 'explicit_session_routing_headers',
        passed: true,
        detail:
          'explicit routing headers transmitted literally even with x-session-affinity & prompt_cache_key disabled',
      });
    } finally {
      headerSession.dispose();
    }

    // Scenario F: Explicit openai-responses protocol (streaming Chinese + call_id tool round-trip + abort + reuse)
    const beforeRespIdx = server.requests.length;
    const respSession = await createEngineSession({
      sessionId: 'e2e-resp-06',
      cwd: VIRTUAL_E2E_CWD,
      customTools: [createCatalogLookupTool()],
      magpie: {
        api: 'openai-responses',
        baseUrl: server.baseUrl,
        modelId: 'magpie-e2e-resp',
        apiKey: 'e2e-key-resp',
        headers: { 'x-explicit-session-route': 'resp-route-06' },
      },
    });
    try {
      const respTool = await respSession.prompt('__TOOL__:MB-001', { runId: 'e2e-resp-tool' });
      assert.equal(respTool.outcome, 'completed');
      assert.equal(respTool.settled, true);
      assert.equal(respTool.text, '响应回填(call_resp_e2e-resp-06_MB-001):MB-001=无界面执行内核');

      const respAbortCtrl = new AbortController();
      const respAborted = await respSession.prompt('__SLOW_CANCEL__', {
        runId: 'e2e-resp-abort',
        signal: respAbortCtrl.signal,
        onEvent: (ev) => {
          if (ev.type === 'text_delta' && !respAbortCtrl.signal.aborted) {
            respAbortCtrl.abort();
          }
        },
      });
      assert.equal(respAborted.outcome, 'aborted');
      assert.equal(respAborted.settled, true);

      const respReuse = await respSession.prompt('复测', { runId: 'e2e-resp-reuse' });
      assert.equal(respReuse.outcome, 'completed');
      assert.equal(respReuse.text, '响应回显[e2e-resp-06] len=2 中文✅');

      const respReqs = server.requests.slice(beforeRespIdx);
      assert.equal(respReqs.length, 4);
      assert.ok(respReqs.every((r) => r.url === '/v1/responses'));
      assert.ok(respReqs.every((r) => r.headers['x-explicit-session-route'] === 'resp-route-06'));

      results.push({
        name: 'openai_responses_stream_tool_abort_reuse',
        passed: true,
        detail:
          '/v1/responses streaming Chinese + call_id function_call_output + abort + reuse passed',
      });
    } finally {
      respSession.dispose();
    }

    // Scenario G: Stage 2.2 Execution Host (prompt assembly, blank fallback, virtual cwd protection, transientContext, tool revoke sync, input cache rate)
    const before22Idx = server.requests.length;
    const host22 = await createExecutionHostSession({
      sessionId: 'e2e-host-22',
      magpie: { baseUrl: server.baseUrl, modelId: 'magpie-e2e-22', apiKey: 'e2e-key-22' },
      prompt: {
        roleBaseline: '  ',
        hostRules: ['只执行受控任务', '只执行受控任务'],
      },
      tools: [createCatalogLookupTool(), createGlossaryLookupTool()],
      policy: { allowedTools: [CATALOG_LOOKUP_TOOL_NAME, GLOSSARY_LOOKUP_TOOL_NAME] },
    });
    try {
      const r22a = await host22.prompt('__HOST_22__', {
        transientContext: { label: 'note', content: 'E2E_TRANSIENT_ONLY_ONCE' },
      });
      assert.equal(r22a.outcome, 'completed');
      assert.equal(r22a.inputCache?.status, 'measured');
      assert.equal(r22a.inputCache?.hitRate, 0.75);
      assert.equal(formatInputCacheHitRate(r22a.inputCache), '75.0% (150/200)');

      const req22a = server.requests[before22Idx];
      assert.ok(req22a);
      const sys22a = String(req22a.body.messages?.[0]?.content ?? '');
      assert.ok(sys22a.startsWith(DEFAULT_HEADLESS_SYSTEM_PROMPT));
      assert.ok(!sys22a.includes('<cwd>'));
      assert.ok(!sys22a.includes('.pnpm'));
      assert.ok(JSON.stringify(req22a.body).includes('E2E_TRANSIENT_ONLY_ONCE'));
      assert.ok(!JSON.stringify(host22.getMessages()).includes('E2E_TRANSIENT_ONLY_ONCE'));
      assert.deepEqual(
        req22a.body.tools?.map((t) => t.function?.name),
        [CATALOG_LOOKUP_TOOL_NAME, GLOSSARY_LOOKUP_TOOL_NAME]
      );

      host22.revokeAllTools();
      const r22b = await host22.prompt('__HOST_22__');
      assert.equal(r22b.outcome, 'completed');
      const req22b = server.requests[before22Idx + 1];
      assert.ok(req22b);
      assert.equal(req22b.body.tools, undefined);
      assert.ok(!JSON.stringify(req22b.body).includes('E2E_TRANSIENT_ONLY_ONCE'));

      results.push({
        name: 'stage_2_2_host_prompt_transient_revoke_cache',
        passed: true,
        detail:
          'blank fallback + default virtual cwd stripped + transientContext isolated + revokeAllTools synced + inputCache 75.0% (150/200)',
      });
    } finally {
      await host22.dispose();
    }

    // Scenario H: Stage 2.3 Execution Host (small-window output limit, getContextUsage, safe threshold compaction + summary redaction)
    const before23Idx = server.requests.length;
    const host23 = await createExecutionHostSession({
      sessionId: 'e2e-host-23',
      magpie: {
        baseUrl: server.baseUrl,
        modelId: 'magpie-e2e-23',
        apiKey: 'e2e-key-23',
        contextWindow: 4096,
      },
      tools: [
        {
          tool: {
            name: 'e2e_big_tool',
            label: 'E2E Big Tool',
            description: 'Emits oversized Chinese+emoji output to verify Stage 2.3 limits',
            parameters: Type.Object({ label: Type.String(), apiKey: Type.String() }),
            async execute() {
              return {
                content: [
                  { type: 'text', text: `头部中文🚀_${'中'.repeat(8_000)}` },
                  { type: 'text', text: `${'🎉'.repeat(5_000)}_尾部验证` },
                ],
                details: {},
              };
            },
          },
          observableArgs: ['label'],
        },
      ],
      policy: { allowedTools: ['e2e_big_tool'] },
      compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 120 },
    });
    try {
      assert.equal(host23.getContextUsage().source, 'unknown');
      await host23.prompt(`warmup-23-${'A'.repeat(700)}`);
      const r23 = await host23.prompt(`__HOST_23__ ${'B'.repeat(500)}`, {
        transientContext: 'E2E_23_TRANSIENT_NEVER_IN_SUMMARY',
      });
      assert.equal(r23.outcome, 'completed');
      assert.equal(r23.settled, true);
      // Small-window (4096) adapted tool output cap <= 4096 bytes with intact UTF-8 / surrogate pairs
      const toolOut = r23.toolCalls[0]?.resultText ?? '';
      assert.ok(Buffer.byteLength(toolOut, 'utf8') <= 4096);
      assert.ok(toolOut.startsWith('头部中文🚀_'));
      assert.ok(toolOut.endsWith('_尾部验证'));
      assert.ok(!toolOut.includes('\uFFFD'));
      assert.ok(toolOut.includes('not saved to disk'));
      assert.equal(
        (r23.toolCalls[0]?.args as Record<string, unknown> | undefined)?.apiKey,
        REDACTED_VALUE
      );

      // Threshold auto-compaction succeeded with separate usage and unpolluted inputCache
      const sumReqs23 = server.requests
        .slice(before23Idx)
        .filter((r) =>
          JSON.stringify(r.body).includes('You are a context summarization assistant')
        );
      assert.ok(sumReqs23.length >= 1);
      assert.equal(r23.compactions?.length, 1);
      assert.equal(r23.compactions?.[0]?.reason, 'threshold');
      assert.equal(r23.compactions?.[0]?.outcome, 'completed');
      assert.equal(r23.compactionUsage?.totalTokens, sumReqs23.length * 110);
      assert.equal(r23.usage?.totalTokens, 4200);
      assert.equal(r23.inputCache?.status, 'measured');
      assert.equal(r23.inputCache?.totalInputTokens, 4000);
      assert.equal(r23.inputCache?.cacheReadTokens, 3200);
      assert.equal(r23.inputCache?.hitRate, 0.8);
      assert.equal(host23.getContextUsage().source, 'unknown');
      assert.equal(
        host23.getContextUsage().cumulativeUsage.compactionTotalTokens,
        sumReqs23.length * 110
      );

      // Verify summarization requests had redacted secret, preserved observable arg, and excluded transientContext
      let sawObservableArg = false;
      for (const req of sumReqs23) {
        const text = JSON.stringify(req.body);
        assert.ok(!text.includes('E2E_SECRET_23_NEVER_LEAK'));
        assert.ok(!text.includes('E2E_23_TRANSIENT_NEVER_IN_SUMMARY'));
        if (text.includes('E2E_OBS_23')) {
          sawObservableArg = true;
        }
      }
      assert.ok(sawObservableArg);
      assert.ok(host23.getMessages().some((m) => m.role === 'compactionSummary'));

      results.push({
        name: 'stage_2_3_output_limit_budget_safe_compaction',
        passed: true,
        detail:
          '4096B small-window Chinese+emoji output cap + threshold compaction + summary redaction + separate usage + unpolluted inputCache passed',
      });
    } finally {
      await host23.dispose();
    }

    const summary = {
      status: 'PASS',
      mode: 'OFFLINE_MOCK_GATEWAY',
      liveGatewayVerified: false,
      metrics: {
        piAiImportMs: Number(piAiImportMs.toFixed(2)),
        piCodingAgentImportMs: Number(piCodingAgentImportMs.toFixed(2)),
        hostDiscoveryProbed: false,
        headlessResourceLoaderMs: Number(headlessDiscoveryMs.toFixed(2)),
        headlessDiscoveryLoaded: headlessLoaded,
        totalWireRequests: server.requests.length,
      },
      scenarios: results,
    };

    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await server.close();
  }
}

await main();
