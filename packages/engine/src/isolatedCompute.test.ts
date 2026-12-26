import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createEngineSession,
  createExecutionHostSession,
  createIsolatedComputeTool,
  type ExecutionHostSession,
  ISOLATED_COMPUTE_TOOL_NAME,
  type IsolatedComputeDetails,
  type MagpieApi,
  REDACTED_VALUE,
} from './index.js';
import {
  getWireToolNames,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
} from './testing/index.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

function execTool(
  tool: ReturnType<typeof createIsolatedComputeTool>,
  id: string,
  params: Record<string, unknown>,
  signal?: AbortSignal
) {
  return tool.execute(id, params as never, signal, undefined, undefined as never);
}

function parseTextPayload(result: { content: ReadonlyArray<{ type: string; text?: string }> }) {
  const block = result.content.find(
    (item): item is { type: 'text'; text: string } =>
      item.type === 'text' && typeof item.text === 'string'
  );
  if (!block) {
    throw new Error('Expected text content block in tool result.');
  }
  return JSON.parse(block.text) as { ok: true; value: unknown; logs?: string[] };
}

describe('[Module Unit & Contract] isolated_compute QuickJS-WASM tool', () => {
  const hosts: ExecutionHostSession[] = [];
  const servers: MockMagpieServer[] = [];
  const tempRoots: string[] = [];

  function createIsolatedProcessEnv(prefix: string): () => void {
    const root = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(root);
    const fakeHome = join(root, 'home');
    const fakeAgentDir = join(root, 'pi-agent');
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    process.env.PI_CODING_AGENT_DIR = fakeAgentDir;
    return () => {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    };
  }

  afterEach(async () => {
    for (const host of hosts.splice(0)) {
      if (!host.isDisposed) {
        await host.dispose();
      }
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('remains disabled by default and validates factory options & arguments strictly', async () => {
    const defaultEngine = await createEngineSession({
      magpie: { baseUrl: 'http://127.0.0.1:1/v1', modelId: 'm', apiKey: 'k' },
    });
    try {
      expect(defaultEngine.activeTools).toEqual([]);
    } finally {
      defaultEngine.dispose();
    }

    const ungrantedHost = await createExecutionHostSession({
      magpie: { baseUrl: 'http://127.0.0.1:1/v1', modelId: 'm', apiKey: 'k' },
      tools: [createIsolatedComputeTool()],
    });
    hosts.push(ungrantedHost);
    expect(ungrantedHost.assembledTools).toEqual([]);

    expect(() => createIsolatedComputeTool(null as never)).toThrow();
    expect(() => createIsolatedComputeTool({ defaultTimeoutMs: 0 })).toThrow();
    expect(() => createIsolatedComputeTool({ maxTimeoutMs: -5 })).toThrow();
    expect(() =>
      createIsolatedComputeTool({ defaultTimeoutMs: 5000, maxTimeoutMs: 1000 })
    ).toThrow();
    expect(() => createIsolatedComputeTool({ memoryLimitBytes: 1.5 })).toThrow();

    const tool = createIsolatedComputeTool({
      maxCodeBytes: 64,
      maxInputBytes: 64,
      maxOutputBytes: 128,
      maxLogItems: 2,
    });

    await expect(execTool(tool, 'c1', { code: '   ' })).rejects.toThrow('[INVALID_CODE]');
    await expect(execTool(tool, 'c2', { code: 'x'.repeat(65) })).rejects.toThrow(
      '[CODE_TOO_LARGE]'
    );
    await expect(execTool(tool, 'c3', { code: 'return 1;', extra: true })).rejects.toThrow(
      '[INVALID_ARGUMENTS]'
    );
    await expect(
      execTool(tool, 'c4', { code: 'return 1;', input: { bad: Number.NaN } })
    ).rejects.toThrow('[INVALID_INPUT]');
    await expect(
      execTool(tool, 'c5', { code: 'return 1;', input: { bad: () => 1 } })
    ).rejects.toThrow('[INVALID_INPUT]');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(execTool(tool, 'c6', { code: 'return 1;', input: circular })).rejects.toThrow(
      '[INVALID_INPUT]'
    );
    await expect(
      execTool(tool, 'c7', { code: 'return 1;', input: { text: 'a'.repeat(100) } })
    ).rejects.toThrow('[INPUT_TOO_LARGE]');
    await expect(
      execTool(tool, 'c8', { code: 'return 1;\n// @options: {"timeout_ms": 100}' })
    ).rejects.toThrow('[INVALID_CODE]');
  });

  it('computes empty/minimal, Unicode variants, and deterministic synthetic group-by inside QuickJS with zero host capabilities', async () => {
    const tool = createIsolatedComputeTool();

    // Minimal & empty inputs
    const emptyRes = await execTool(tool, 'u1', { code: 'return { inputType: typeof input };' });
    expect(parseTextPayload(emptyRes)).toEqual({ ok: true, value: { inputType: 'undefined' } });

    const emptyArrRes = await execTool(tool, 'u2', {
      code: 'return input.length;',
      input: [],
    });
    expect(parseTextPayload(emptyArrRes)).toEqual({ ok: true, value: 0 });

    // Unicode variants (CJK, emoji, CRLF, U+2028/U+2029) & line-number-preserving @options
    const unicodeInput = {
      note: '预算🚀中文\r\n第二行\u2028分隔\u2029段',
      items: [
        { dept: '研发', amount: 120 },
        { dept: '市场🚀', amount: 80 },
        { dept: '研发', amount: 30 },
      ],
    };
    const groupedRes = await execTool(tool, 'u3', {
      code: [
        '// @options: {"timeout_ms": 5000}',
        'const totals = {};',
        'const counts = {};',
        'for (const item of input.items) {',
        '  totals[item.dept] = (totals[item.dept] ?? 0) + item.amount;',
        '  counts[item.dept] = (counts[item.dept] ?? 0) + 1;',
        '}',
        'const summary = Object.keys(totals).sort().map((dept) => ({',
        '  dept,',
        '  count: counts[dept],',
        '  total: totals[dept],',
        '}));',
        'console.log("grouped:" + summary.length);',
        'return { noteLength: input.note.length, summary };',
      ].join('\n'),
      input: unicodeInput,
    });
    const parsedGrouped = parseTextPayload(groupedRes);
    expect(parsedGrouped).toEqual({
      ok: true,
      value: {
        noteLength: unicodeInput.note.length,
        summary: [
          { dept: '市场🚀', count: 1, total: 80 },
          { dept: '研发', count: 2, total: 150 },
        ],
      },
      logs: ['grouped:2'],
    });
    expect((groupedRes.details as IsolatedComputeDetails).logCount).toBe(1);

    // Frozen input + absence of Node/network/fs/timers/tools inside the sandbox
    const capRes = await execTool(tool, 'u4', {
      code: [
        '"use strict";',
        'let mutated = false;',
        'try { input.nested.flag = true; mutated = true; } catch { mutated = false; }',
        'return {',
        '  hasProcess: typeof process !== "undefined",',
        '  hasRequire: typeof require !== "undefined",',
        '  hasFetch: typeof fetch !== "undefined",',
        '  hasSetTimeout: typeof setTimeout !== "undefined",',
        '  hasWebAssembly: typeof WebAssembly !== "undefined",',
        '  toolKeys: Object.keys(tools),',
        '  allToolsCount: ALL_TOOLS.length,',
        '  inputFrozen: Object.isFrozen(input) && Object.isFrozen(input.nested),',
        '  afterFlag: input.nested.flag,',
        '  mutated,',
        '};',
      ].join('\n'),
      input: { nested: { flag: false } },
    });
    expect(parseTextPayload(capRes)).toEqual({
      ok: true,
      value: {
        hasProcess: false,
        hasRequire: false,
        hasFetch: false,
        hasSetTimeout: false,
        hasWebAssembly: false,
        toolKeys: [],
        allToolsCount: 0,
        inputFrozen: true,
        afterFlag: false,
        mutated: false,
      },
    });
  });

  it('enforces memory and output bounds with normal product timeout and recovers cleanly', async () => {
    const tool = createIsolatedComputeTool({
      memoryLimitBytes: 4 * 1024 * 1024,
      maxOutputBytes: 512,
      maxLogItems: 3,
    });

    // 1. Output size bound & log item bound & unsupported image output
    await expect(execTool(tool, 'b1', { code: 'return "x".repeat(600);' })).rejects.toThrow(
      '[OUTPUT_TOO_LARGE]'
    );
    await expect(
      execTool(tool, 'b2', { code: 'text("1"); text("2"); text("3"); text("4"); return 0;' })
    ).rejects.toThrow('[OUTPUT_TOO_LARGE]');
    await expect(
      execTool(tool, 'b3', {
        code: 'image("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="); return 1;',
      })
    ).rejects.toThrow('[UNSUPPORTED_OUTPUT]');

    // 2. QuickJS heap memory limit enforcement (decoupled from 200ms timeout)
    await expect(
      execTool(tool, 'b4', {
        code: 'const arr = []; for (let i = 0; i < 100000; i++) arr.push("mem_" + i); return arr.length;',
      })
    ).rejects.toThrow('[COMPUTE_SCRIPT_ERROR]');

    // 3. Subsequent valid execution succeeds cleanly after output-bound and OOM failures
    const recoveredAfterOom = await execTool(tool, 'b4_recover', {
      code: 'return input.nums.reduce((acc, n) => acc + n, 0);',
      input: { nums: [10, 20, 12] },
    });
    expect(parseTextPayload(recoveredAfterOom)).toEqual({ ok: true, value: 42 });
  });

  it('enforces timeout (with clamped @options) and abort recovery cleanly', async () => {
    const tool = createIsolatedComputeTool({
      defaultTimeoutMs: 200,
      maxTimeoutMs: 300,
      memoryLimitBytes: 4 * 1024 * 1024,
      maxOutputBytes: 512,
      maxLogItems: 3,
    });

    // 1. Timeout enforcement even when script requests huge timeout_ms via @options
    await expect(
      execTool(tool, 'b5', {
        code: '// @options: {"timeout_ms": 999999}\nwhile (true) {}',
      })
    ).rejects.toThrow('[COMPUTE_TIMEOUT]');

    // 2. AbortSignal cancellation
    const ac = new AbortController();
    const pendingAbort = execTool(tool, 'b6', { code: 'while (true) {}' }, ac.signal);
    setTimeout(() => ac.abort(), 30);
    await expect(pendingAbort).rejects.toThrow('[EXECUTION_ABORTED]');

    // 3. Subsequent valid execution succeeds cleanly after timeout and abort
    const recovered = await execTool(tool, 'b7', {
      code: 'return input.nums.reduce((acc, n) => acc + n, 0);',
      input: { nums: [10, 20, 12] },
    });
    expect(parseTextPayload(recovered)).toEqual({ ok: true, value: 42 });
  });

  for (const api of PROTOCOLS) {
    it(`integrates with ExecutionHost (${api}): redacts outward args, scrubs secrets, and honors tool revocation`, async () => {
      const cleanupEnv = createIsolatedProcessEnv(`mb-ic-host-${api}-`);
      const secretToken = 'SECRET_COMPUTE_TOKEN_9182';

      let step = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        step += 1;
        if (step === 1) {
          expect(getWireToolNames(ctx.request)).toEqual([ISOLATED_COMPUTE_TOOL_NAME]);
          await sendWireToolCall(ctx, api, {
            id: 'ic_call_1',
            name: ISOLATED_COMPUTE_TOOL_NAME,
            args: {
              code: 'return { sum: input.values.reduce((a, b) => a + b, 0), leak: input.apiKey };',
              input: { values: [4, 6], apiKey: secretToken },
            },
          });
          return;
        }
        if (step === 2) {
          const outputs = getWireToolOutputsSinceLastUser(ctx, api);
          expect(outputs.at(-1)).toContain('"sum":10');
          expect(outputs.at(-1)).not.toContain(secretToken);
          await sendWireText(ctx, api, ['Computed sum=10 safely.']);
          return;
        }
        expect(getWireToolNames(ctx.request)).toEqual([]);
        await sendWireText(ctx, api, ['No compute tool after revocation.']);
      });
      servers.push(server);

      const host = await createExecutionHostSession({
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [createIsolatedComputeTool()],
        policy: { allowedTools: [ISOLATED_COMPUTE_TOOL_NAME] },
      });
      hosts.push(host);

      try {
        const res1 = await host.prompt('Run compute');
        expect(res1.outcome).toBe('completed');
        expect(res1.text).toBe('Computed sum=10 safely.');
        expect(res1.toolCalls).toHaveLength(1);
        expect(res1.toolCalls[0]?.args).toEqual({
          code: REDACTED_VALUE,
          input: REDACTED_VALUE,
        });
        expect(JSON.stringify(host.getMessages())).not.toContain(secretToken);

        expect(host.revokeTool(ISOLATED_COMPUTE_TOOL_NAME)).toBe(true);
        const res2 = await host.prompt('Try after revoke');
        expect(res2.outcome).toBe('completed');
        expect(res2.text).toBe('No compute tool after revocation.');
      } finally {
        cleanupEnv();
      }
    });
  }
});
