import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

interface ScenarioResult {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

async function main(): Promise<void> {
  // 1. Measure cold SDK import cost before importing engine modules.
  const piAiImportStart = performance.now();
  await import('@earendil-works/pi-ai');
  const piAiImportMs = performance.now() - piAiImportStart;

  const piCodingAgentImportStart = performance.now();
  const { DefaultResourceLoader, SettingsManager } = await import(
    '@earendil-works/pi-coding-agent'
  );
  const piCodingAgentImportMs = performance.now() - piCodingAgentImportStart;

  const {
    CATALOG_LOOKUP_TOOL_NAME,
    createCatalogLookupTool,
    createEngineSession,
    HeadlessResourceLoader,
  } = await import('../index.js');
  const { startMockMagpieServer } = await import('../testing/mockMagpieServer.js');

  // 2. Measure default resource discovery vs pure in-memory headless loader.
  const isolatedAgentDir = mkdtempSync(join(tmpdir(), 'mini-butty-discovery-bench-'));
  let defaultDiscoveryMs = 0;
  let defaultBuiltinExtensionCount = 0;
  let defaultSkillCount = 0;
  let defaultContextFileCount = 0;
  let headlessDiscoveryMs = 0;

  try {
    const defaultStart = performance.now();
    const defaultLoader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: isolatedAgentDir,
      settingsManager: SettingsManager.inMemory(),
    });
    await defaultLoader.reload();
    defaultDiscoveryMs = performance.now() - defaultStart;
    defaultBuiltinExtensionCount = defaultLoader.getExtensions().extensions.length;
    defaultSkillCount = defaultLoader.getSkills().skills.length;
    defaultContextFileCount = defaultLoader.getAgentsFiles().agentsFiles.length;

    const headlessStart = performance.now();
    const headlessLoader = new HeadlessResourceLoader({
      systemPrompt: 'headless benchmark',
    });
    await headlessLoader.reload();
    headlessDiscoveryMs = performance.now() - headlessStart;
  } finally {
    rmSync(isolatedAgentDir, { recursive: true, force: true });
  }

  const results: ScenarioResult[] = [];
  const server = await startMockMagpieServer(async (ctx) => {
    const sid = ctx.request.sessionHeader ?? 'missing';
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
      await ctx.sendTextChunks(['慢流片1|', '慢流片2|', '慢流片3'], { delayMs: 120 });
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
      await ctx.sendTextChunks(['并发B-1/', '并发B-2/', '并发B-完成'], {
        delayMs: 55,
        splitUtf8Bytes: true,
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
        customTools: [createCatalogLookupTool()],
        magpie: { baseUrl: server.baseUrl, modelId: 'magpie-e2e', apiKey: 'e2e-key-A' },
      }),
      createEngineSession({
        sessionId: 'e2e-conc-B',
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

    const summary = {
      status: 'PASS',
      metrics: {
        piAiImportMs: Number(piAiImportMs.toFixed(2)),
        piCodingAgentImportMs: Number(piCodingAgentImportMs.toFixed(2)),
        defaultResourceDiscoveryMs: Number(defaultDiscoveryMs.toFixed(2)),
        defaultDiscoveryLoaded: {
          extensions: defaultBuiltinExtensionCount,
          skills: defaultSkillCount,
          contextFiles: defaultContextFileCount,
        },
        headlessResourceLoaderMs: Number(headlessDiscoveryMs.toFixed(2)),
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
