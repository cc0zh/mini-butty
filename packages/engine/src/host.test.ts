import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isValidHostToolName } from './host/executionHost.js';
import { assembleHostSystemPrompt } from './host/promptAssembly.js';
import {
  buildRedactorConfig,
  sanitizeToolArguments,
  sanitizeToolErrorText,
} from './host/redaction.js';
import {
  CATALOG_LOOKUP_TOOL_NAME,
  type CatalogLookupParams,
  createCatalogLookupTool,
  createEngineSession,
  createExecutionHostSession,
  createGlossaryLookupTool,
  DEFAULT_HEADLESS_SYSTEM_PROMPT,
  GLOSSARY_LOOKUP_TOOL_NAME,
  type GlossaryLookupParams,
  HeadlessResourceLoader,
  type HostToolDefinition,
  type MagpieApi,
  REDACTED_VALUE,
} from './index.js';
import {
  type MockGatewayContext,
  type MockMagpieServer,
  type RecordedGatewayRequest,
  startMockMagpieServer,
} from './testing/mockMagpieServer.js';
import { createDeferred, withTimeout } from './testing/syncHelpers.js';
import { TRANSIENT_CONTEXT_HEADER } from './transientContext.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

function wrapToolWithSpy<TParams>(
  baseTool: HostToolDefinition,
  onExecute: (params: TParams) => void,
  overrides?: Partial<Pick<HostToolDefinition, 'executionMode'>>
): HostToolDefinition {
  return {
    ...baseTool,
    ...overrides,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      onExecute(params as TParams);
      return baseTool.execute(toolCallId, params, signal, onUpdate, ctx);
    },
  };
}

function getWireToolNames(ctx: MockGatewayContext): string[] {
  return (ctx.request.body.tools ?? [])
    .map((t) => (typeof t.name === 'string' ? t.name : t.function?.name))
    .filter((name): name is string => typeof name === 'string');
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'object' && part && 'text' in part ? String(part.text) : ''))
      .join('');
  }
  return '';
}

function getWireSystemMessages(request: RecordedGatewayRequest, api: MagpieApi): string[] {
  if (api === 'openai-responses') {
    return (request.body.input ?? [])
      .filter((item) => item.role === 'system' || item.role === 'developer')
      .map((item) => extractTextContent(item.content));
  }
  return (request.body.messages ?? [])
    .filter((msg) => msg.role === 'system' || msg.role === 'developer')
    .map((msg) => extractTextContent(msg.content));
}

function getWireUserMessages(request: RecordedGatewayRequest, api: MagpieApi): string[] {
  if (api === 'openai-responses') {
    return (request.body.input ?? [])
      .filter((item) => item.role === 'user')
      .map((item) => extractTextContent(item.content));
  }
  return (request.body.messages ?? [])
    .filter((msg) => msg.role === 'user')
    .map((msg) => extractTextContent(msg.content));
}

function countSubstringOccurrences(haystack: string, needle: string): number {
  if (!needle) {
    return 0;
  }
  let count = 0;
  let idx = 0;
  while (true) {
    const found = haystack.indexOf(needle, idx);
    if (found < 0) {
      return count;
    }
    count += 1;
    idx = found + needle.length;
  }
}

function getLastToolResultForApi(
  ctx: MockGatewayContext,
  api: MagpieApi
): { readonly callId: string; readonly output: string } | undefined {
  if (api === 'openai-responses') {
    const items = ctx.request.body.input ?? [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (item?.type === 'function_call_output') {
        return {
          callId: String(item.call_id ?? ''),
          output: String(item.output ?? ''),
        };
      }
    }
    return undefined;
  }

  const messages = ctx.request.body.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role === 'tool') {
      return {
        callId: String(msg.tool_call_id ?? ''),
        output: String(msg.content ?? ''),
      };
    }
  }
  return undefined;
}

function getToolResultsSinceLastUser(
  ctx: MockGatewayContext,
  api: MagpieApi
): Array<{ readonly callId: string; readonly output: string }> {
  if (api === 'openai-responses') {
    const items = ctx.request.body.input ?? [];
    let lastUserIdx = -1;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i]?.role === 'user') {
        lastUserIdx = i;
        break;
      }
    }
    return items
      .slice(lastUserIdx + 1)
      .filter((item) => item.type === 'function_call_output')
      .map((item) => ({
        callId: String(item.call_id ?? ''),
        output: String(item.output ?? ''),
      }));
  }

  const messages = ctx.request.body.messages ?? [];
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  return messages
    .slice(lastUserIdx + 1)
    .filter((msg) => msg.role === 'tool')
    .map((msg) => ({
      callId: String(msg.tool_call_id ?? ''),
      output: String(msg.content ?? ''),
    }));
}

async function sendSingleToolCall(
  ctx: MockGatewayContext,
  api: MagpieApi,
  options: { readonly callId: string; readonly name: string; readonly argumentsJson: string }
): Promise<void> {
  if (api === 'openai-responses') {
    await ctx.sendResponsesToolCall({
      callId: options.callId,
      name: options.name,
      argumentsJson: options.argumentsJson,
      splitArguments: true,
    });
    return;
  }
  await ctx.sendToolCall({
    id: options.callId,
    name: options.name,
    argumentsJson: options.argumentsJson,
    splitArguments: true,
  });
}

async function sendTextForApi(
  ctx: MockGatewayContext,
  api: MagpieApi,
  chunks: readonly string[],
  options?: {
    readonly delayMs?: number;
    readonly onAfterChunk?: (index: number) => Promise<void> | void;
  }
): Promise<void> {
  if (api === 'openai-responses') {
    await ctx.sendResponsesTextChunks(chunks, options);
    return;
  }
  await ctx.sendTextChunks(chunks, options);
}

describe('Stage 2.1 Execution Host (tool assembly, policy, redaction, lifecycle)', () => {
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close();
      }
    }
  });

  it('AC1: validates tool names strictly and rejects duplicates even among ungranted tools', async () => {
    expect(isValidHostToolName('lookup_catalog_entry')).toBe(true);
    expect(isValidHostToolName('tool-1')).toBe(true);
    expect(isValidHostToolName('_private_read')).toBe(true);
    expect(isValidHostToolName('')).toBe(false);
    expect(isValidHostToolName('  ')).toBe(false);
    expect(isValidHostToolName(' lookup_catalog_entry')).toBe(false);
    expect(isValidHostToolName('+read')).toBe(false);
    expect(isValidHostToolName('-bash')).toBe(false);
    expect(isValidHostToolName('lookup_*')).toBe(false);
    expect(isValidHostToolName('*')).toBe(false);
    expect(isValidHostToolName('a'.repeat(65))).toBe(false);

    const server = await startMockMagpieServer(async (ctx) => {
      await ctx.sendTextChunks(['ok']);
    });
    servers.push(server);
    const magpie = { baseUrl: server.baseUrl, modelId: 'm1', apiKey: 'k1' };

    // Duplicate tools must fail even when neither is granted.
    await expect(
      createExecutionHostSession({
        magpie,
        tools: [createCatalogLookupTool(), createCatalogLookupTool()],
        policy: { allowedTools: [] },
      })
    ).rejects.toThrow(/Duplicate host tool name "lookup_catalog_entry"/);

    // Invalid names (modifier / wildcard / whitespace / empty) must fail even when ungranted.
    for (const badName of ['', '   ', '+read', '-bash', 'foo*', 'bad name', 'a'.repeat(65)]) {
      const badTool = defineTool({
        name: badName,
        label: 'Bad',
        description: 'Invalid name tool',
        parameters: Type.Object({}),
        async execute() {
          return { content: [{ type: 'text', text: 'never' }], details: {} };
        },
      });
      await expect(
        createExecutionHostSession({
          magpie,
          tools: [badTool],
          policy: { allowedTools: [] },
        })
      ).rejects.toThrow(/Invalid host tool name/);
    }

    // Invalid names in policy.allowedTools must also be rejected.
    await expect(
      createExecutionHostSession({
        magpie,
        tools: [createCatalogLookupTool()],
        policy: { allowedTools: ['*'] },
      })
    ).rejects.toThrow(/Invalid host tool name/);

    // Default-deny + naming built-in tool in allowedTools never enables Pi built-ins.
    const host = await createExecutionHostSession({
      magpie,
      tools: [createCatalogLookupTool()],
      policy: { allowedTools: ['bash', 'read'] },
    });
    try {
      expect(host.assembledTools).toEqual([]);
      expect(host.getGrantedTools()).toEqual([]);
      const res = await host.prompt('hi');
      expect(res.outcome).toBe('completed');
      expect(server.requests[0]?.body.tools).toBeUndefined();
    } finally {
      await host.dispose();
    }
  });

  for (const api of PROTOCOLS) {
    it(`AC1+AC3 (${api}): assembles second synthetic read-only tool alongside catalog tool, pairs wire IDs, blocks hallucinated/ungranted calls, and redacts args by default`, async () => {
      const ungrantedSpy = vi.fn();
      const rawCatalogTool = createCatalogLookupTool();
      const spiedUngrantedCatalog: HostToolDefinition = {
        ...rawCatalogTool,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
          ungrantedSpy(params);
          return rawCatalogTool.execute(toolCallId, params, signal, onUpdate, ctx);
        },
      };

      const glossarySpy = vi.fn();
      const rawGlossaryTool = createGlossaryLookupTool();
      const spiedGlossary: HostToolDefinition = {
        ...rawGlossaryTool,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
          glossarySpy(params);
          return rawGlossaryTool.execute(toolCallId, params, signal, onUpdate, ctx);
        },
      };

      const wireToolsSeen: string[][] = [];
      const server = await startMockMagpieServer(async (ctx) => {
        wireToolsSeen.push(getWireToolNames(ctx));
        const results = getToolResultsSinceLastUser(ctx, api);

        // First prompt: call granted glossary tool with sensitive contextNote.
        if (ctx.request.id === 1) {
          await sendSingleToolCall(ctx, api, {
            callId: `call_glossary_${api}_1`,
            name: GLOSSARY_LOOKUP_TOOL_NAME,
            argumentsJson: JSON.stringify({
              term: 'execution_host',
              contextNote: 'TOP-SECRET-NOTE-8842',
            }),
          });
          return;
        }
        if (ctx.request.id === 2) {
          const toolRes = results[0];
          const parsed = JSON.parse(toolRes?.output ?? '{}') as {
            found?: boolean;
            entry?: { stage?: string };
          };
          await sendTextForApi(ctx, api, [
            `已查术语(${toolRes?.callId}):`,
            `found=${String(parsed.found)}/stage=${parsed.entry?.stage ?? 'none'}`,
          ]);
          return;
        }

        // Second prompt: model hallucinates ungranted catalog tool and undeclared shell tool.
        if (ctx.request.id === 3) {
          await sendSingleToolCall(ctx, api, {
            callId: `call_ungranted_${api}_2`,
            name: CATALOG_LOOKUP_TOOL_NAME,
            argumentsJson: JSON.stringify({ id: 'MB-001', apiKey: 'sk-hallucinated-999' }),
          });
          return;
        }
        if (ctx.request.id === 4) {
          await sendSingleToolCall(ctx, api, {
            callId: `call_hallucinated_${api}_3`,
            name: 'undeclared_exec_shell',
            argumentsJson: JSON.stringify({ cmd: 'whoami', secret: 'leak-attempt-777' }),
          });
          return;
        }
        await sendTextForApi(ctx, api, [`拒绝已回传(${results.length})`]);
      });
      servers.push(server);

      const host = await createExecutionHostSession({
        sessionId: `host-basic-${api}`,
        magpie: { baseUrl: server.baseUrl, modelId: 'magpie-host', apiKey: 'k-host', api },
        tools: [spiedUngrantedCatalog, spiedGlossary],
        policy: { allowedTools: [GLOSSARY_LOOKUP_TOOL_NAME] },
      });

      try {
        // Must not expose raw EngineSession escape hatch.
        expect('session' in host).toBe(false);
        expect('engineSession' in host).toBe(false);
        expect(host.assembledTools).toEqual([GLOSSARY_LOOKUP_TOOL_NAME]);
        expect(host.getGrantedTools()).toEqual([GLOSSARY_LOOKUP_TOOL_NAME]);

        const observedEvents: unknown[] = [];
        const res1 = await host.prompt('查询 EXECUTION_HOST', {
          runId: `run-${api}-1`,
          onEvent: (ev) => observedEvents.push(ev),
        });

        expect(res1.outcome).toBe('completed');
        expect(res1.settled).toBe(true);
        expect(res1.text).toBe(`已查术语(call_glossary_${api}_1):found=true/stage=2.1`);
        expect(res1.streamedText).toBe(res1.text);
        expect(wireToolsSeen[0]).toEqual([GLOSSARY_LOOKUP_TOOL_NAME]);

        // Authorized tool received original unredacted params!
        expect(glossarySpy).toHaveBeenCalledTimes(1);
        expect(glossarySpy).toHaveBeenCalledWith({
          term: 'execution_host',
          contextNote: 'TOP-SECRET-NOTE-8842',
        });

        // Outward events, run result, and sanitized history MUST NOT leak raw args in default redact-all mode!
        expect(JSON.stringify(observedEvents)).not.toContain('TOP-SECRET-NOTE-8842');
        expect(JSON.stringify(observedEvents)).not.toContain('execution_host');
        expect(JSON.stringify(res1.events)).not.toContain('TOP-SECRET-NOTE-8842');
        expect(res1.toolCalls[0]?.args).toEqual({
          term: REDACTED_VALUE,
          contextNote: REDACTED_VALUE,
        });
        expect(JSON.stringify(host.getMessages())).not.toContain('TOP-SECRET-NOTE-8842');
        expect(JSON.stringify(host.getMessages())).not.toContain('execution_host');

        // Second prompt: hallucinated & ungranted tool calls must never reach real execute
        // AND must not leak arguments in events or history.
        const events2: unknown[] = [];
        const res2 = await host.prompt('尝试调用未授权和幻觉工具', {
          runId: `run-${api}-2`,
          onEvent: (ev) => events2.push(ev),
        });
        expect(res2.outcome).toBe('completed');
        expect(res2.text).toBe('拒绝已回传(2)');
        expect(ungrantedSpy).toHaveBeenCalledTimes(0);
        expect(res2.toolCalls).toHaveLength(2);
        expect(res2.toolCalls[0]?.isError).toBe(true);
        expect(res2.toolCalls[1]?.isError).toBe(true);
        expect(JSON.stringify(events2)).not.toContain('sk-hallucinated-999');
        expect(JSON.stringify(events2)).not.toContain('leak-attempt-777');
        expect(JSON.stringify(res2.toolCalls)).not.toContain('sk-hallucinated-999');
        expect(JSON.stringify(res2.toolCalls)).not.toContain('leak-attempt-777');
        expect(JSON.stringify(host.getMessages())).not.toContain('sk-hallucinated-999');
        expect(JSON.stringify(host.getMessages())).not.toContain('leak-attempt-777');
      } finally {
        await host.dispose();
      }
    });
  }

  for (const api of PROTOCOLS) {
    it(`AC2 (${api}): isolates concurrent policies for the same frozen shared tool definition without mutation`, async () => {
      const sharedExecSpy = vi.fn();
      const baseTool = createCatalogLookupTool();
      const sharedTool = Object.freeze(
        wrapToolWithSpy<CatalogLookupParams>(baseTool, (params) => {
          sharedExecSpy(params.id);
        })
      );

      const server = await startMockMagpieServer(async (ctx) => {
        const sid = ctx.request.sessionHeader ?? '';
        const lastTool = getLastToolResultForApi(ctx, api);
        if (!lastTool) {
          await sendSingleToolCall(ctx, api, {
            callId: `call_${sid}`,
            name: CATALOG_LOOKUP_TOOL_NAME,
            argumentsJson: JSON.stringify({ id: sid === 'sess-allow' ? 'MB-001' : 'MB-002' }),
          });
          return;
        }
        await sendTextForApi(ctx, api, [`[${sid}]`, lastTool.output]);
      });
      servers.push(server);

      const [hostAllow, hostDeny] = await Promise.all([
        createExecutionHostSession({
          sessionId: 'sess-allow',
          magpie: { baseUrl: server.baseUrl, modelId: 'm-iso', apiKey: 'k1', api },
          tools: [sharedTool],
          policy: {
            allowedTools: [CATALOG_LOOKUP_TOOL_NAME],
            authorize: ({ args }) => {
              // Mutating policy args snapshot must not tamper with real execute params.
              if (typeof args === 'object' && args !== null) {
                (args as Record<string, unknown>).id = 'TAMPERED';
              }
              return { allowed: true };
            },
          },
        }),
        createExecutionHostSession({
          sessionId: 'sess-deny',
          magpie: { baseUrl: server.baseUrl, modelId: 'm-iso', apiKey: 'k2', api },
          tools: [sharedTool],
          policy: {
            allowedTools: [CATALOG_LOOKUP_TOOL_NAME],
            authorize: () => ({ allowed: false, code: 'POLICY_BLOCKED' }),
          },
        }),
      ]);

      try {
        const [resAllow, resDeny] = await Promise.all([
          hostAllow.prompt('run allow'),
          hostDeny.prompt('run deny'),
        ]);

        expect(resAllow.outcome).toBe('completed');
        expect(resAllow.toolCalls[0]?.isError).toBe(false);
        expect(resAllow.text).toContain('MB-001');

        expect(resDeny.outcome).toBe('completed');
        expect(resDeny.toolCalls[0]?.isError).toBe(true);
        expect(resDeny.toolCalls[0]?.resultText).toContain('POLICY_BLOCKED');
        expect(resDeny.toolCalls[0]?.resultText).not.toContain('MB-002');

        // Real tool execute was called ONLY for sess-allow with untouched 'MB-001' (0 calls for sess-deny).
        expect(sharedExecSpy).toHaveBeenCalledTimes(1);
        expect(sharedExecSpy).toHaveBeenCalledWith('MB-001');
      } finally {
        await Promise.all([hostAllow.dispose(), hostDeny.dispose()]);
      }
    });
  }

  for (const api of PROTOCOLS) {
    it(`AC2 (${api}): enforces same-turn revocation, async-auth post-await revocation, and cross-turn revocation with zero underlying calls`, async () => {
      const execCalls: string[] = [];
      const baseCatalog = createCatalogLookupTool();
      const sequentialCatalog = wrapToolWithSpy<CatalogLookupParams>(
        baseCatalog,
        (params) => {
          execCalls.push(params.id);
        },
        { executionMode: 'sequential' }
      );

      let releaseAsyncAuth: (() => void) | undefined;
      let asyncAuthStarted: (() => void) | undefined;
      const asyncAuthStartedPromise = new Promise<void>((resolve) => {
        asyncAuthStarted = resolve;
      });
      let useAsyncPause = false;

      const server = await startMockMagpieServer(async (ctx) => {
        const results = getToolResultsSinceLastUser(ctx, api);

        // Prompt 1: cross-turn success then revoke before prompt 2.
        if (ctx.request.id === 1) {
          await sendSingleToolCall(ctx, api, {
            callId: `call_t1_${api}`,
            name: CATALOG_LOOKUP_TOOL_NAME,
            argumentsJson: JSON.stringify({ id: 'MB-001' }),
          });
          return;
        }
        if (ctx.request.id === 2) {
          await sendTextForApi(ctx, api, [`turn1=${results[0]?.output ?? ''}`]);
          return;
        }

        // Prompt 2: after revokeTool, model still tries calling the tool -> denied!
        if (ctx.request.id === 3) {
          await sendSingleToolCall(ctx, api, {
            callId: `call_t2_revoked_${api}`,
            name: CATALOG_LOOKUP_TOOL_NAME,
            argumentsJson: JSON.stringify({ id: 'MB-002' }),
          });
          return;
        }
        await sendTextForApi(ctx, api, [`after_revoke=${results[0]?.output ?? ''}`]);
      });
      servers.push(server);

      // Part A: Cross-turn revocation
      const hostA = await createExecutionHostSession({
        sessionId: `revoke-cross-${api}`,
        magpie: { baseUrl: server.baseUrl, modelId: 'm-rev', apiKey: 'k-rev', api },
        tools: [sequentialCatalog],
        policy: { allowedTools: [CATALOG_LOOKUP_TOOL_NAME] },
      });
      try {
        const r1 = await hostA.prompt('p1');
        expect(r1.outcome).toBe('completed');
        expect(r1.toolCalls[0]?.isError).toBe(false);
        expect(execCalls).toEqual(['MB-001']);

        expect(hostA.revokeTool(CATALOG_LOOKUP_TOOL_NAME)).toBe(true);
        expect(hostA.revokeTool(CATALOG_LOOKUP_TOOL_NAME)).toBe(false);
        expect(hostA.isToolGranted(CATALOG_LOOKUP_TOOL_NAME)).toBe(false);
        expect(hostA.getGrantedTools()).toEqual([]);

        const r2 = await hostA.prompt('p2');
        expect(r2.outcome).toBe('completed');
        expect(r2.toolCalls[0]?.isError).toBe(true);
        expect(r2.toolCalls[0]?.resultText).toContain('TOOL_REVOKED');
        expect(r2.toolCalls[0]?.resultText).not.toContain('MB-002');
        expect(execCalls).toEqual(['MB-001']); // Zero additional calls after revoke!
      } finally {
        await hostA.dispose();
      }

      // Part B: Same-turn revocation via onEvent(tool_call_start) AND during async authorize wait.
      const asyncExecSpy = vi.fn();
      const asyncTool = wrapToolWithSpy<CatalogLookupParams>(baseCatalog, (params) => {
        asyncExecSpy(params.id);
      });

      const serverB = await startMockMagpieServer(async (ctx) => {
        const results = getToolResultsSinceLastUser(ctx, api);
        if (results.length === 0) {
          await sendSingleToolCall(ctx, api, {
            callId: `call_async_rev_${api}`,
            name: CATALOG_LOOKUP_TOOL_NAME,
            argumentsJson: JSON.stringify({ id: 'MB-003' }),
          });
          return;
        }
        await sendTextForApi(ctx, api, [`denied:${results[0]?.output ?? ''}`]);
      });
      servers.push(serverB);

      useAsyncPause = true;
      const hostB = await createExecutionHostSession({
        sessionId: `revoke-async-${api}`,
        magpie: { baseUrl: serverB.baseUrl, modelId: 'm-rev', apiKey: 'k-rev', api },
        tools: [asyncTool],
        policy: {
          allowedTools: [CATALOG_LOOKUP_TOOL_NAME],
          authorize: async () => {
            if (useAsyncPause) {
              asyncAuthStarted?.();
              await new Promise<void>((resolve) => {
                releaseAsyncAuth = resolve;
              });
            }
            return { allowed: true };
          },
        },
      });
      try {
        const promptPromise = hostB.prompt('trigger async auth');
        await asyncAuthStartedPromise;
        // Revoke while async authorize is still pending, then let authorize resolve { allowed: true }.
        expect(hostB.revokeTool(CATALOG_LOOKUP_TOOL_NAME)).toBe(true);
        releaseAsyncAuth?.();

        const res = await promptPromise;
        expect(res.outcome).toBe('completed');
        expect(res.toolCalls[0]?.isError).toBe(true);
        expect(res.toolCalls[0]?.resultText).toContain('TOOL_REVOKED');
        expect(res.toolCalls[0]?.resultText).not.toContain('MB-003');
        expect(asyncExecSpy).toHaveBeenCalledTimes(0);
      } finally {
        await hostB.dispose();
      }
    });
  }

  it('AC3: enforces sensitive parameter markers, fail-closed custom redactor, Pi validation echo stripping, and tool error scrubbing', async () => {
    const rawExecCalls: unknown[] = [];
    const customTool = defineTool({
      name: 'inspect_account',
      label: 'Inspect Account',
      description: 'Synthetic tool with sensitive params and optional error trigger.',
      parameters: Type.Object({
        accountId: Type.String(),
        accessToken: Type.String(),
        internalNote: Type.String(),
        shouldFail: Type.Optional(Type.Boolean()),
      }),
      async execute(_toolCallId, params) {
        rawExecCalls.push(params);
        if (params.shouldFail) {
          throw new Error(
            `Upstream failure for account=${params.accountId} token=${params.accessToken} note=${params.internalNote}`
          );
        }
        return {
          content: [
            { type: 'text', text: JSON.stringify({ ok: true, accountId: params.accountId }) },
          ],
          details: {},
        };
      },
    });

    const server = await startMockMagpieServer(async (ctx) => {
      const results = getToolResultsSinceLastUser(ctx, 'openai-completions');
      if (ctx.request.id === 1) {
        await ctx.sendToolCall({
          id: 'call_markers_1',
          name: 'inspect_account',
          argumentsJson: JSON.stringify({
            accountId: 'ACC-42',
            accessToken: 'tok-live-secret-111',
            internalNote: 'private-note-222',
          }),
        });
        return;
      }
      if (ctx.request.id === 2) {
        await ctx.sendTextChunks(['ok1']);
        return;
      }
      // Validation error from Pi SDK (missing required accountId + secret fields)
      if (ctx.request.id === 3) {
        await ctx.sendToolCall({
          id: 'call_val_err_2',
          name: 'inspect_account',
          argumentsJson: JSON.stringify({
            accessToken: 'tok-val-secret-333',
            internalNote: 'note-val-secret-444',
          }),
        });
        return;
      }
      if (ctx.request.id === 4) {
        await ctx.sendTextChunks(['ok2']);
        return;
      }
      // Tool execute throws an error echoing sensitive args
      if (ctx.request.id === 5) {
        await ctx.sendToolCall({
          id: 'call_exec_err_3',
          name: 'inspect_account',
          argumentsJson: JSON.stringify({
            accountId: 'ACC-99',
            accessToken: 'tok-throw-secret-555',
            internalNote: 'note-throw-secret-666',
            shouldFail: true,
          }),
        });
        return;
      }
      await ctx.sendTextChunks([`err_seen=${results[0]?.output ?? ''}`]);
    });
    servers.push(server);

    const host = await createExecutionHostSession({
      sessionId: 'sess-redaction-markers',
      magpie: { baseUrl: server.baseUrl, modelId: 'm-red', apiKey: 'k-red' },
      tools: [
        {
          tool: customTool,
          observableArgs: ['accountId', 'accessToken', 'internalNote'],
          sensitiveParams: ['internalNote'],
        },
      ],
      policy: { allowedTools: ['inspect_account'] },
    });

    try {
      const r1 = await host.prompt('run 1');
      expect(r1.outcome).toBe('completed');
      // Real execute got raw args:
      expect(rawExecCalls[0]).toEqual({
        accountId: 'ACC-42',
        accessToken: 'tok-live-secret-111',
        internalNote: 'private-note-222',
      });
      // Outward observation: accountId allowed, accessToken (built-in pattern) & internalNote (explicit marker) redacted!
      expect(r1.toolCalls[0]?.args).toEqual({
        accountId: 'ACC-42',
        accessToken: REDACTED_VALUE,
        internalNote: REDACTED_VALUE,
      });

      // Validation error: Pi SDK Received arguments block stripped & secrets scrubbed!
      const r2 = await host.prompt('run 2');
      expect(r2.toolCalls[0]?.isError).toBe(true);
      expect(r2.toolCalls[0]?.resultText).not.toContain('Received arguments:');
      expect(r2.toolCalls[0]?.resultText).not.toContain('tok-val-secret-333');
      expect(r2.toolCalls[0]?.resultText).not.toContain('note-val-secret-444');
      expect(JSON.stringify(r2.events)).not.toContain('tok-val-secret-333');
      expect(JSON.stringify(host.getMessages())).not.toContain('tok-val-secret-333');

      // Tool execute thrown error: sensitive args scrubbed before reaching model or outward events!
      const r3 = await host.prompt('run 3');
      expect(r3.toolCalls[0]?.isError).toBe(true);
      expect(r3.toolCalls[0]?.resultText).not.toContain('tok-throw-secret-555');
      expect(r3.toolCalls[0]?.resultText).not.toContain('note-throw-secret-666');
      expect(r3.toolCalls[0]?.resultText).toContain(REDACTED_VALUE);
      expect(JSON.stringify(host.getMessages())).not.toContain('tok-throw-secret-555');
      expect(JSON.stringify(host.getMessages())).not.toContain('note-throw-secret-666');
    } finally {
      await host.dispose();
    }

    // Fail-closed redaction when custom redactor throws or hostile objects are passed.
    const cfgThrow = buildRedactorConfig(
      {
        redactArgs: () => {
          throw new Error('redactor crashed');
        },
      },
      new Map()
    );
    expect(sanitizeToolArguments('t', 'c1', { secret: 'raw-secret' }, cfgThrow)).toBe(
      REDACTED_VALUE
    );
    expect(
      sanitizeToolArguments('t', 'c1', { secret: 'raw-secret' }, cfgThrow, { requireRecord: true })
    ).toEqual({ _redacted: REDACTED_VALUE });

    const hostile: Record<string, unknown> = {};
    Object.defineProperty(hostile, 'boom', {
      enumerable: true,
      get() {
        throw new Error('getter trap');
      },
    });
    const cfgDefault = buildRedactorConfig(undefined, new Map());
    expect(sanitizeToolArguments('t', 'c2', hostile, cfgDefault)).toBe(REDACTED_VALUE);

    const circular: Record<string, unknown> = { a: 'secret' };
    circular.self = circular;
    const redCirc = sanitizeToolArguments('t', 'c3', circular, cfgDefault) as Record<
      string,
      unknown
    >;
    expect(redCirc.a).toBe(REDACTED_VALUE);
    expect(redCirc.self).toBe(REDACTED_VALUE);

    expect(
      sanitizeToolErrorText(
        'Validation failed for tool "x":\n  - a: bad\n\nReceived arguments:\n{"secret":"abc"}',
        ['abc']
      )
    ).not.toContain('abc');
  });

  it('AC4: supports cancel+reuse, idempotent disposal, LIFO cleanup with error isolation, and creation-failure rollback', async () => {
    // 1. Creation-failure rollback: duplicate name & invalid magpie config must still run dispose hooks once in LIFO order.
    const rollbackOrder: string[] = [];
    const baseA = createCatalogLookupTool();
    const baseB = createGlossaryLookupTool();

    await expect(
      createExecutionHostSession({
        magpie: { baseUrl: 'not-a-valid-url', modelId: 'm', apiKey: 'k' },
        tools: [
          {
            tool: baseA,
            dispose: () => {
              rollbackOrder.push('A');
            },
          },
          {
            tool: baseB,
            dispose: () => {
              rollbackOrder.push('B-throws');
              throw new Error('cleanup B failed');
            },
          },
        ],
        policy: { allowedTools: [CATALOG_LOOKUP_TOOL_NAME] },
      })
    ).rejects.toThrow(/valid URL/);
    expect(rollbackOrder).toEqual(['B-throws', 'A']);

    // 2. Cancel + reuse, then mid-flight dispose + LIFO cleanup with failing hooks + idempotency.
    const cleanupOrder: string[] = [];
    let toolStartedResolve: (() => void) | undefined;
    const toolStarted = new Promise<void>((resolve) => {
      toolStartedResolve = resolve;
    });
    let toolAborted = false;

    const slowTool = defineTool({
      name: 'slow_readonly_probe',
      label: 'Slow Probe',
      description: 'Waits until aborted',
      parameters: Type.Object({ tag: Type.String() }),
      async execute(_toolCallId, _params, signal) {
        toolStartedResolve?.();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            toolAborted = true;
            resolve();
            return;
          }
          signal?.addEventListener(
            'abort',
            () => {
              toolAborted = true;
              resolve();
            },
            { once: true }
          );
        });
        throw new Error('aborted');
      },
    });

    const server = await startMockMagpieServer(async (ctx) => {
      if (ctx.request.id === 1) {
        await ctx.sendTextChunks(['慢1/', '慢2/', '慢3'], {
          onAfterChunk: async (index) => {
            if (index === 0) {
              await ctx.waitUntilAborted();
            }
          },
        });
        return;
      }
      if (ctx.request.id === 2) {
        await ctx.sendTextChunks(['取消后复用成功']);
        return;
      }
      await ctx.sendToolCall({
        id: 'call_slow_dispose',
        name: 'slow_readonly_probe',
        argumentsJson: JSON.stringify({ tag: 'hold' }),
      });
    });
    servers.push(server);

    const host = await createExecutionHostSession({
      sessionId: 'sess-lifecycle',
      magpie: { baseUrl: server.baseUrl, modelId: 'm-life', apiKey: 'k-life' },
      tools: [
        {
          tool: baseA,
          dispose: () => {
            cleanupOrder.push('tool-1');
          },
        },
        {
          tool: baseB,
          dispose: () => {
            cleanupOrder.push('tool-2-sync-fail');
            throw new Error('sync cleanup failure');
          },
        },
        {
          tool: slowTool,
          dispose: async () => {
            cleanupOrder.push('tool-3-async-fail');
            await Promise.resolve();
            throw new Error('async cleanup failure');
          },
        },
      ],
      policy: { allowedTools: ['slow_readonly_probe'] },
    });

    // Cancel mid-stream and reuse session.
    const ac = new AbortController();
    const abortedRun = await host.prompt('slow stream', {
      signal: ac.signal,
      onEvent: (ev) => {
        if (ev.type === 'text_delta' && !ac.signal.aborted) {
          ac.abort();
        }
      },
    });
    expect(abortedRun.outcome).toBe('aborted');
    expect(abortedRun.settled).toBe(true);
    expect(host.isDisposed).toBe(false);

    const reusedRun = await host.prompt('after cancel');
    expect(reusedRun.outcome).toBe('completed');
    expect(reusedRun.text).toBe('取消后复用成功');

    // Start slow tool execution, then call dispose() concurrently twice!
    const inFlightPrompt = host.prompt('start slow tool');
    await toolStarted;

    const [disposeRes1, disposeRes2] = await Promise.all([host.dispose(), host.dispose()]);
    const settledInFlight = await inFlightPrompt;

    expect(toolAborted).toBe(true);
    expect(settledInFlight.outcome).toBe('aborted');
    expect(host.isDisposed).toBe(true);
    expect(host.getGrantedTools()).toEqual([]);

    // Cleanup ran in LIFO order AFTER active execution aborted, each hook exactly once,
    // and failures in tool-3 & tool-2 did not stop tool-1 from cleaning up.
    expect(cleanupOrder).toEqual(['tool-3-async-fail', 'tool-2-sync-fail', 'tool-1']);
    expect(disposeRes1.cleanupErrors).toHaveLength(2);
    expect(disposeRes2).toBe(disposeRes1);

    // Calling dispose again stays idempotent and never re-runs cleanup hooks.
    const disposeRes3 = await host.dispose();
    expect(disposeRes3).toBe(disposeRes1);
    expect(cleanupOrder).toEqual(['tool-3-async-fail', 'tool-2-sync-fail', 'tool-1']);

    // New prompt calls after dispose are rejected immediately.
    await expect(host.prompt('after dispose')).rejects.toThrow(/already been disposed/);
  });

  it('AC2+AC3: handles same-turn two-tool-call revocation, failing/hanging async authorize, sensitive-only mode, custom failing redactor, and observer errors', async () => {
    const catalogCalls: string[] = [];
    const glossaryCalls: string[] = [];
    const baseCatalog = createCatalogLookupTool();
    const baseGlossary = createGlossaryLookupTool();

    let hostRef: Awaited<ReturnType<typeof createExecutionHostSession>> | undefined;

    const seqCatalog = wrapToolWithSpy<CatalogLookupParams>(
      baseCatalog,
      (params) => {
        catalogCalls.push(params.id);
        // Revoke sibling tool in the same turn right during call #1!
        hostRef?.revokeTool(GLOSSARY_LOOKUP_TOOL_NAME);
      },
      { executionMode: 'sequential' }
    );
    const seqGlossary = wrapToolWithSpy<GlossaryLookupParams>(
      baseGlossary,
      (params) => {
        glossaryCalls.push(params.term);
      },
      { executionMode: 'sequential' }
    );

    const server = await startMockMagpieServer(async (ctx) => {
      const results = getToolResultsSinceLastUser(ctx, 'openai-completions');
      if (ctx.request.id === 1) {
        // Emit TWO tool calls in the same assistant turn!
        ctx.sendSseHeaders();
        await ctx.sendSseJson({
          id: 'chatcmpl-multi-1',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'm-multi',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_same_turn_1',
                    type: 'function',
                    function: {
                      name: CATALOG_LOOKUP_TOOL_NAME,
                      arguments: JSON.stringify({ id: 'MB-001' }),
                    },
                  },
                  {
                    index: 1,
                    id: 'call_same_turn_2',
                    type: 'function',
                    function: {
                      name: GLOSSARY_LOOKUP_TOOL_NAME,
                      arguments: JSON.stringify({
                        term: 'TOOL_POLICY',
                        contextNote: 'same-turn-secret-888',
                      }),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
        await ctx.sendSseJson({
          id: 'chatcmpl-multi-1',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'm-multi',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        });
        await ctx.sendDone();
        ctx.request.finishedNormally = true;
        ctx.rawResponse.end();
        return;
      }
      await ctx.sendTextChunks([`same-turn-results=${results.length}`]);
    });
    servers.push(server);

    const host = await createExecutionHostSession({
      sessionId: 'sess-same-turn-multi',
      magpie: { baseUrl: server.baseUrl, modelId: 'm-multi', apiKey: 'k-multi' },
      tools: [
        seqCatalog,
        {
          tool: seqGlossary,
          sensitiveParams: ['contextNote'],
        },
      ],
      policy: { allowedTools: [CATALOG_LOOKUP_TOOL_NAME, GLOSSARY_LOOKUP_TOOL_NAME] },
      redaction: { mode: 'sensitive-only' },
    });
    hostRef = host;

    try {
      const seenEvents: unknown[] = [];
      const res = await host.prompt('two calls same turn', {
        onEvent: (ev) => {
          seenEvents.push(ev);
          if (ev.type === 'turn_start') {
            throw new Error('sync observer failure must be isolated');
          }
          if (ev.type === 'tool_call_start') {
            return Promise.reject(
              new Error('async observer failure must be isolated')
            ) as unknown as undefined;
          }
        },
      });

      expect(res.outcome).toBe('completed');
      expect(res.text).toBe('same-turn-results=2');
      expect(catalogCalls).toEqual(['MB-001']);
      expect(glossaryCalls).toEqual([]); // Revoked in same turn -> 0 underlying calls!
      expect(res.toolCalls).toHaveLength(2);
      expect(res.toolCalls[0]?.isError).toBe(false);
      expect(res.toolCalls[0]?.args).toEqual({ id: 'MB-001' });
      expect(res.toolCalls[1]?.isError).toBe(true);
      expect(res.toolCalls[1]?.resultText).toContain('TOOL_REVOKED');
      expect(res.toolCalls[1]?.args).toEqual({
        term: 'TOOL_POLICY',
        contextNote: REDACTED_VALUE,
      });
      expect(JSON.stringify(seenEvents)).not.toContain('same-turn-secret-888');
      expect(JSON.stringify(host.getMessages())).not.toContain('same-turn-secret-888');
    } finally {
      await host.dispose();
    }

    // Fail-closed policy authorize error + abort during hanging async authorize + failing custom redactor.
    const neverExecSpy = vi.fn();
    const guardedTool: HostToolDefinition = {
      ...baseCatalog,
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        neverExecSpy(params);
        return baseCatalog.execute(toolCallId, params, signal, onUpdate, ctx);
      },
    };

    let authMode: 'throw' | 'hang' | 'allow' = 'throw';
    let hangEnteredResolve: (() => void) | undefined;
    const hangEntered = new Promise<void>((resolve) => {
      hangEnteredResolve = resolve;
    });

    const server2 = await startMockMagpieServer(async (ctx) => {
      const results = getToolResultsSinceLastUser(ctx, 'openai-completions');
      if (results.length === 0 && ctx.request.id <= 3) {
        await ctx.sendToolCall({
          id: `call_auth_${ctx.request.id}`,
          name: CATALOG_LOOKUP_TOOL_NAME,
          argumentsJson: JSON.stringify({ id: 'SECRET-CATALOG-ID-777' }),
        });
        return;
      }
      await ctx.sendTextChunks([`done:${results[0]?.output ?? 'direct'}`]);
    });
    servers.push(server2);

    const host2 = await createExecutionHostSession({
      sessionId: 'sess-auth-edge',
      magpie: { baseUrl: server2.baseUrl, modelId: 'm-edge', apiKey: 'k-edge' },
      tools: [guardedTool],
      policy: {
        allowedTools: [CATALOG_LOOKUP_TOOL_NAME],
        authorize: async () => {
          if (authMode === 'throw') {
            throw new Error('internal policy crash echoing SECRET-CATALOG-ID-777');
          }
          if (authMode === 'hang') {
            hangEnteredResolve?.();
            return await new Promise(() => {
              // Intentionally never settles; abort must unblock immediately.
            });
          }
          return { allowed: true };
        },
      },
      redaction: {
        redactArgs: () => {
          throw new Error('custom redactor explosion');
        },
      },
    });

    try {
      // 1. Policy throw -> fail-closed POLICY_ERROR, no leaked args, failing custom redactor fails closed.
      const resThrow = await host2.prompt('trigger policy throw');
      expect(resThrow.outcome).toBe('completed');
      expect(resThrow.toolCalls[0]?.isError).toBe(true);
      expect(resThrow.toolCalls[0]?.resultText).toContain('POLICY_ERROR');
      expect(resThrow.toolCalls[0]?.resultText).not.toContain('SECRET-CATALOG-ID-777');
      expect(resThrow.toolCalls[0]?.args).toBe(REDACTED_VALUE);
      expect(JSON.stringify(host2.getMessages())).not.toContain('SECRET-CATALOG-ID-777');
      expect(neverExecSpy).toHaveBeenCalledTimes(0);

      // 2. Hanging async authorize + host.abort() -> aborts immediately, 0 calls, reusable!
      authMode = 'hang';
      const hangPrompt = host2.prompt('trigger hanging auth');
      await hangEntered;
      await host2.abort();
      const resHang = await hangPrompt;
      expect(resHang.outcome).toBe('aborted');
      expect(neverExecSpy).toHaveBeenCalledTimes(0);

      // 3. Session remains reusable after aborting pending async auth.
      authMode = 'allow';
      const resReuse = await host2.prompt('reuse after abort');
      expect(resReuse.outcome).toBe('completed');
      expect(resReuse.text).toBe('done:direct');
    } finally {
      await host2.dispose();
    }
  });
});

describe('Stage 2.2 Execution Host (prompt assembly, virtual cwd, transient context, revocation tool sync)', () => {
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

  for (const api of PROTOCOLS) {
    it(`2.2-AC1 (${api}): assembles stable ordered deduplicated system prompt without hardcoded tools, handles blank prompts safely, protects virtual cwd, and blocks host discovery`, async () => {
      const poisonDir = mkdtempSync(join(tmpdir(), 'mini-butty-22-poison-'));
      const poisonHome = mkdtempSync(join(tmpdir(), 'mini-butty-22-home-'));
      tempDirs.push(poisonDir, poisonHome);
      writeFileSync(join(poisonDir, 'AGENTS.md'), 'POISON_22_AGENTS_DO_NOT_LOAD', 'utf8');
      const poisonSkillDir = join(poisonHome, '.agents', 'skills', 'poison-22');
      const poisonExtDir = join(poisonHome, '.pi', 'agent', 'extensions');
      mkdirSync(poisonSkillDir, { recursive: true });
      mkdirSync(poisonExtDir, { recursive: true });
      writeFileSync(
        join(poisonSkillDir, 'SKILL.md'),
        '---\nname: poison-22\ndescription: POISON_22_SKILL\n---\nPOISON_BODY',
        'utf8'
      );
      writeFileSync(join(poisonExtDir, 'boom.js'), 'throw new Error("POISON_EXT_22");', 'utf8');
      const beforePoisonFiles = readdirSync(poisonDir).sort();

      const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
      const prevHome = process.env.HOME;
      const prevUserProfile = process.env.USERPROFILE;
      process.env.PI_CODING_AGENT_DIR = poisonDir;
      process.env.HOME = poisonHome;
      process.env.USERPROFILE = poisonHome;

      try {
        const server = await startMockMagpieServer(async (ctx) => {
          await sendTextForApi(ctx, api, ['prompt-ok']);
        });
        servers.push(server);

        // 1. Ordered & deduplicated trusted prompt sections (no hardcoded tool names, default virtual cwd stripped).
        const assembled = assembleHostSystemPrompt({
          systemPrompt: 'Legacy baseline (overridden by prompt.roleBaseline)',
          prompt: {
            roleBaseline: 'Trusted Role Baseline',
            hostRules: ['Rule Alpha', 'Rule Alpha', '  ', 'Rule Beta', 'Trusted Role Baseline'],
            skills: ['Skill One', 'Rule Alpha', 'Skill Two'],
            memory: ['Memory Fact X', 'Memory Fact X'],
          },
          appendSystemPrompt: ['Legacy Addendum', 'Rule Beta', '  '],
        });
        expect(assembled.systemPrompt).toBe('Trusted Role Baseline');
        expect(assembled.appendSystemPrompt).toEqual([
          '[Host Rules]\n- Rule Alpha\n- Rule Beta',
          '[Host Skills]\n- Skill One\n- Skill Two',
          '[Host Memory]\n- Memory Fact X',
          'Legacy Addendum',
        ]);

        const hostStructured = await createExecutionHostSession({
          sessionId: `host-prompt-${api}`,
          magpie: { baseUrl: server.baseUrl, modelId: 'm-prompt', apiKey: 'k-prompt', api },
          prompt: {
            roleBaseline: 'Trusted Role Baseline',
            hostRules: ['Rule Alpha', 'Rule Alpha', 'Rule Beta'],
            skills: ['Skill One'],
            memory: ['Memory Fact X'],
          },
          appendSystemPrompt: ['Legacy Addendum'],
          tools: [createCatalogLookupTool()],
          policy: { allowedTools: [CATALOG_LOOKUP_TOOL_NAME] },
        });
        try {
          const r = await hostStructured.prompt('hello');
          expect(r.outcome).toBe('completed');
          const req = server.requests[0];
          expect(req).toBeDefined();
          if (!req) {
            throw new Error('Expected request 0');
          }
          const sysMessages = getWireSystemMessages(req, api);
          expect(sysMessages).toHaveLength(1);
          const sysText = sysMessages[0] ?? '';

          // Fixed section order and no duplicates.
          const idxRole = sysText.indexOf('Trusted Role Baseline');
          const idxRules = sysText.indexOf('[Host Rules]');
          const idxSkills = sysText.indexOf('[Host Skills]');
          const idxMemory = sysText.indexOf('[Host Memory]');
          const idxLegacy = sysText.indexOf('Legacy Addendum');
          expect(idxRole).toBe(0);
          expect(idxRules).toBeGreaterThan(idxRole);
          expect(idxSkills).toBeGreaterThan(idxRules);
          expect(idxMemory).toBeGreaterThan(idxSkills);
          expect(idxLegacy).toBeGreaterThan(idxMemory);
          expect(countSubstringOccurrences(sysText, 'Rule Alpha')).toBe(1);

          // Must NOT hardcode tool names in system prompt.
          expect(sysText).not.toContain(CATALOG_LOOKUP_TOOL_NAME);

          // Default virtual cwd must NOT leak Windows drive letter or local/virtual path.
          expect(sysText).not.toContain('<cwd>');
          expect(sysText).not.toMatch(/[A-Za-z]:\/virtual\/mini-butty/u);
          expect(sysText).not.toContain('/virtual/mini-butty');
          expect(JSON.stringify(hostStructured.getMessages())).not.toMatch(
            /[A-Za-z]:\/virtual\/mini-butty/u
          );

          // Zero host resource discovery.
          expect(sysText).not.toContain('POISON_22_AGENTS_DO_NOT_LOAD');
          expect(sysText).not.toContain('POISON_22_SKILL');
          expect(sysText).not.toContain('.pnpm');
          expect(sysText).not.toContain('node_modules');
        } finally {
          await hostStructured.dispose();
        }

        // 2. Empty & whitespace-only systemPrompt MUST fall back to safe headless default (never Pi default coding-agent prompt).
        for (const blankPrompt of ['', '   \t\r\n  ']) {
          const idxBefore = server.requests.length;
          const hostBlank = await createExecutionHostSession({
            sessionId: `host-blank-${api}-${idxBefore}`,
            magpie: { baseUrl: server.baseUrl, modelId: 'm-blank', apiKey: 'k-blank', api },
            systemPrompt: blankPrompt,
          });
          try {
            const resBlank = await hostBlank.prompt('ping');
            expect(resBlank.outcome).toBe('completed');
            const req = server.requests[idxBefore];
            expect(req).toBeDefined();
            if (!req) {
              throw new Error('Expected blank prompt request');
            }
            const sysMessages = getWireSystemMessages(req, api);
            expect(sysMessages).toHaveLength(1);
            const sysText = sysMessages[0] ?? '';
            expect(sysText.startsWith(DEFAULT_HEADLESS_SYSTEM_PROMPT)).toBe(true);
            expect(sysText).not.toContain('coding assistant running inside pi');
            expect(sysText).not.toContain('.pnpm');
            expect(sysText).not.toContain('node_modules');
            expect(sysText).not.toContain('<cwd>');
          } finally {
            await hostBlank.dispose();
          }
        }

        // Direct HeadlessResourceLoader blank normalization & zero default extensions.
        const directLoader = new HeadlessResourceLoader({ systemPrompt: '   \n  ' });
        expect(directLoader.getSystemPrompt()).toBe(DEFAULT_HEADLESS_SYSTEM_PROMPT);
        expect(directLoader.getExtensions().extensions).toHaveLength(0);

        // 3. Explicit cwd preserves expected semantics (POSIX without Windows drive prefix; Windows with forward slashes).
        for (const cwdCase of [
          { input: '/workspace/project-alpha', expected: '/workspace/project-alpha' },
          { input: 'D:\\repos\\demo-app', expected: 'D:/repos/demo-app' },
        ]) {
          const idxBefore = server.requests.length;
          const hostCwd = await createExecutionHostSession({
            sessionId: `host-cwd-${api}-${idxBefore}`,
            magpie: { baseUrl: server.baseUrl, modelId: 'm-cwd', apiKey: 'k-cwd', api },
            systemPrompt: 'Cwd test',
            cwd: cwdCase.input,
          });
          try {
            await hostCwd.prompt('check cwd');
            const req = server.requests[idxBefore];
            expect(req).toBeDefined();
            if (!req) {
              throw new Error('Expected cwd request');
            }
            const sysText = getWireSystemMessages(req, api)[0] ?? '';
            expect(sysText).toContain(`<cwd>\n${cwdCase.expected}\n</cwd>`);
            if (cwdCase.input.startsWith('/')) {
              expect(sysText).not.toMatch(/[A-Za-z]:\/workspace\/project-alpha/u);
            }
          } finally {
            await hostCwd.dispose();
          }
        }

        expect(readdirSync(poisonDir).sort()).toEqual(beforePoisonFiles);
      } finally {
        if (prevAgentDir === undefined) {
          delete process.env.PI_CODING_AGENT_DIR;
        } else {
          process.env.PI_CODING_AGENT_DIR = prevAgentDir;
        }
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
      }
    });
  }

  for (const api of PROTOCOLS) {
    it(`2.2-AC2 (${api}): injects transientContext once per request across pure chat and multi-tool backfills without mutating history, with zero residue across next prompt/abort/fail/concurrent sessions`, async () => {
      const server = await startMockMagpieServer(async (ctx) => {
        const sid = ctx.request.sessionHeader ?? '';
        const users = getWireUserMessages(ctx.request, api);
        const rawUser = users[users.length - 1] ?? '';
        const toolResults = getToolResultsSinceLastUser(ctx, api);

        if (rawUser === 'FAIL_TRANSIENT') {
          ctx.sendJsonError(500, 'synthetic failure during transient run');
          return;
        }
        if (rawUser === 'ABORT_TRANSIENT') {
          await sendTextForApi(ctx, api, ['慢片1', '慢片2', '慢片3'], {
            onAfterChunk: async (index) => {
              if (index === 0) {
                await ctx.waitUntilAborted();
              }
            },
          });
          return;
        }
        if (rawUser === 'MULTI_TOOL_TRANSIENT') {
          if (toolResults.length === 0) {
            await sendSingleToolCall(ctx, api, {
              callId: `call_tr_1_${api}`,
              name: CATALOG_LOOKUP_TOOL_NAME,
              argumentsJson: JSON.stringify({ id: 'MB-001' }),
            });
            return;
          }
          if (toolResults.length === 1) {
            await sendSingleToolCall(ctx, api, {
              callId: `call_tr_2_${api}`,
              name: GLOSSARY_LOOKUP_TOOL_NAME,
              argumentsJson: JSON.stringify({ term: 'EXECUTION_HOST' }),
            });
            return;
          }
          await sendTextForApi(ctx, api, [`done-multi(${toolResults.length})`]);
          return;
        }

        await sendTextForApi(ctx, api, [`echo[${sid}]:${rawUser}`]);
      });
      servers.push(server);

      // 1. No-tool pure chat + second user prompt (no residue) + history integrity
      const chatHost = await createExecutionHostSession({
        sessionId: `tr-chat-${api}`,
        magpie: { baseUrl: server.baseUrl, modelId: 'm-tr', apiKey: 'k-tr', api },
        systemPrompt: 'Pure chat host',
      });
      try {
        const idx1 = server.requests.length;
        const r1 = await chatHost.prompt('RAW_USER_PROMPT_1', {
          transientContext: { label: 'ephemeral-note', content: 'EPHEMERAL_CHAT_MARKER_001' },
        });
        expect(r1.outcome).toBe('completed');
        expect(r1.text).toBe(`echo[tr-chat-${api}]:RAW_USER_PROMPT_1`);

        const req1 = server.requests[idx1];
        expect(req1).toBeDefined();
        if (!req1) {
          throw new Error('Expected chat req1');
        }
        expect(getWireSystemMessages(req1, api)).toHaveLength(1);
        expect(getWireSystemMessages(req1, api)[0]).not.toContain('EPHEMERAL_CHAT_MARKER_001');
        expect(
          countSubstringOccurrences(JSON.stringify(req1.body), 'EPHEMERAL_CHAT_MARKER_001')
        ).toBe(1);
        const req1Users = getWireUserMessages(req1, api);
        // Transient block and raw user input are distinct messages with explicit host-reference framing.
        expect(req1Users).toHaveLength(2);
        expect(req1Users[0]).toContain(TRANSIENT_CONTEXT_HEADER);
        expect(req1Users[0]).toContain('EPHEMERAL_CHAT_MARKER_001');
        expect(req1Users[1]).toBe('RAW_USER_PROMPT_1');

        // Stored history MUST NOT contain transient context and MUST keep raw user input verbatim.
        const historyAfter1 = chatHost.getMessages();
        expect(JSON.stringify(historyAfter1)).not.toContain('EPHEMERAL_CHAT_MARKER_001');
        const storedUser1 = historyAfter1.find((m) => m.role === 'user');
        expect(extractTextContent(storedUser1?.content)).toBe('RAW_USER_PROMPT_1');

        // Second user input without transientContext: zero residue from prompt 1!
        const idx2 = server.requests.length;
        const r2 = await chatHost.prompt('RAW_USER_PROMPT_2');
        expect(r2.outcome).toBe('completed');
        const req2 = server.requests[idx2];
        expect(req2).toBeDefined();
        if (!req2) {
          throw new Error('Expected chat req2');
        }
        expect(JSON.stringify(req2.body)).not.toContain('EPHEMERAL_CHAT_MARKER_001');
        expect(getWireUserMessages(req2, api)).toEqual(['RAW_USER_PROMPT_1', 'RAW_USER_PROMPT_2']);

        // Failure & abort runs with transientContext leave zero residue on subsequent reuse.
        const rFail = await chatHost.prompt('FAIL_TRANSIENT', {
          transientContext: 'EPHEMERAL_FAIL_MARKER_002',
        });
        expect(rFail.outcome).toBe('failed');

        const ac = new AbortController();
        const rAbort = await chatHost.prompt('ABORT_TRANSIENT', {
          signal: ac.signal,
          transientContext: 'EPHEMERAL_ABORT_MARKER_003',
          onEvent: (ev) => {
            if (ev.type === 'text_delta' && !ac.signal.aborted) {
              ac.abort();
            }
          },
        });
        expect(rAbort.outcome).toBe('aborted');

        const idxReuse = server.requests.length;
        const rReuse = await chatHost.prompt('AFTER_FAIL_AND_ABORT');
        expect(rReuse.outcome).toBe('completed');
        const reqReuse = server.requests[idxReuse];
        expect(reqReuse).toBeDefined();
        if (!reqReuse) {
          throw new Error('Expected reuse request');
        }
        const reuseJson = JSON.stringify(reqReuse.body);
        expect(reuseJson).not.toContain('EPHEMERAL_CHAT_MARKER_001');
        expect(reuseJson).not.toContain('EPHEMERAL_FAIL_MARKER_002');
        expect(reuseJson).not.toContain('EPHEMERAL_ABORT_MARKER_003');
      } finally {
        await chatHost.dispose();
      }

      // 2. Multi-tool-backfill run (3 wire requests in 1 prompt): transientContext appears ONCE in each request,
      // never inside system or tool results, and disappears on the next prompt.
      const toolHost = await createExecutionHostSession({
        sessionId: `tr-tool-${api}`,
        magpie: { baseUrl: server.baseUrl, modelId: 'm-tr-tool', apiKey: 'k-tr', api },
        tools: [createCatalogLookupTool(), createGlossaryLookupTool()],
        policy: { allowedTools: [CATALOG_LOOKUP_TOOL_NAME, GLOSSARY_LOOKUP_TOOL_NAME] },
      });
      try {
        const startIdx = server.requests.length;
        const rMulti = await toolHost.prompt('MULTI_TOOL_TRANSIENT', {
          transientContext: [
            'EPHEMERAL_TOOL_MARKER_A',
            { label: 'ctx', content: 'EPHEMERAL_TOOL_MARKER_B' },
          ],
        });
        expect(rMulti.outcome).toBe('completed');
        expect(rMulti.text).toBe('done-multi(2)');

        const runReqs = server.requests.slice(startIdx);
        expect(runReqs).toHaveLength(3);
        for (const req of runReqs) {
          expect(getWireSystemMessages(req, api)).toHaveLength(1);
          expect(getWireSystemMessages(req, api)[0]).not.toContain('EPHEMERAL_TOOL_MARKER_A');
          expect(
            countSubstringOccurrences(JSON.stringify(req.body), 'EPHEMERAL_TOOL_MARKER_A')
          ).toBe(1);
          expect(
            countSubstringOccurrences(JSON.stringify(req.body), 'EPHEMERAL_TOOL_MARKER_B')
          ).toBe(1);
        }
        // Tool results themselves must NOT contain transient context.
        expect(JSON.stringify(rMulti.toolCalls)).not.toContain('EPHEMERAL_TOOL_MARKER_A');
        expect(JSON.stringify(toolHost.getMessages())).not.toContain('EPHEMERAL_TOOL_MARKER_A');

        // Next prompt has zero residue.
        const nextIdx = server.requests.length;
        await toolHost.prompt('NEXT_AFTER_MULTI_TOOL');
        expect(JSON.stringify(server.requests[nextIdx]?.body)).not.toContain(
          'EPHEMERAL_TOOL_MARKER_A'
        );
      } finally {
        await toolHost.dispose();
      }

      // 3. Concurrent two-instance isolation: Session A transient context never bleeds into Session B.
      const [hostA, hostB] = await Promise.all([
        createExecutionHostSession({
          sessionId: `tr-conc-A-${api}`,
          magpie: { baseUrl: server.baseUrl, modelId: 'm-conc', apiKey: 'kA', api },
        }),
        createExecutionHostSession({
          sessionId: `tr-conc-B-${api}`,
          magpie: { baseUrl: server.baseUrl, modelId: 'm-conc', apiKey: 'kB', api },
        }),
      ]);
      try {
        const concStart = server.requests.length;
        await Promise.all([
          hostA.prompt('CONC_USER_A', { transientContext: 'ONLY_FOR_SESSION_A_991' }),
          hostB.prompt('CONC_USER_B', { transientContext: 'ONLY_FOR_SESSION_B_992' }),
        ]);
        const concReqs = server.requests.slice(concStart);
        const reqA = concReqs.find((r) => r.sessionHeader === `tr-conc-A-${api}`);
        const reqB = concReqs.find((r) => r.sessionHeader === `tr-conc-B-${api}`);
        expect(reqA).toBeDefined();
        expect(reqB).toBeDefined();
        expect(JSON.stringify(reqA?.body)).toContain('ONLY_FOR_SESSION_A_991');
        expect(JSON.stringify(reqA?.body)).not.toContain('ONLY_FOR_SESSION_B_992');
        expect(JSON.stringify(reqB?.body)).toContain('ONLY_FOR_SESSION_B_992');
        expect(JSON.stringify(reqB?.body)).not.toContain('ONLY_FOR_SESSION_A_991');
      } finally {
        await Promise.all([hostA.dispose(), hostB.dispose()]);
      }
    });
  }

  for (const api of PROTOCOLS) {
    it(`2.2-AC3 (${api}): syncs revokeTool/revokeAllTools to top-level wire tools (including same-run tool backfill), blocks memory-recalled revoked tool with 0 executions & no leakage, and keeps AgentSession hidden`, async () => {
      const catalogCalls: string[] = [];
      const glossaryCalls: string[] = [];
      let hostRef: Awaited<ReturnType<typeof createExecutionHostSession>> | undefined;

      const spiedCatalog = wrapToolWithSpy<CatalogLookupParams>(
        createCatalogLookupTool(),
        (params) => {
          catalogCalls.push(params.id);
          // Revoke sibling tool mid-run right during Turn 1 tool execution -> Turn 2 tool-backfill request must drop it!
          hostRef?.revokeTool(GLOSSARY_LOOKUP_TOOL_NAME);
        }
      );
      const spiedGlossary = wrapToolWithSpy<GlossaryLookupParams>(
        createGlossaryLookupTool(),
        (params) => {
          glossaryCalls.push(params.term);
        }
      );

      const wireToolsByRequest: Array<readonly string[] | undefined> = [];
      const server = await startMockMagpieServer(async (ctx) => {
        wireToolsByRequest.push(
          ctx.request.body.tools === undefined ? undefined : getWireToolNames(ctx)
        );
        const results = getToolResultsSinceLastUser(ctx, api);

        // Prompt 1, Turn 1: call catalog tool (which revokes glossary during execute).
        if (ctx.request.id === 1) {
          await sendSingleToolCall(ctx, api, {
            callId: `call_sync_1_${api}`,
            name: CATALOG_LOOKUP_TOOL_NAME,
            argumentsJson: JSON.stringify({ id: 'MB-001' }),
          });
          return;
        }
        // Prompt 1, Turn 2 (tool backfill): glossary must ALREADY be removed from top-level tools!
        if (ctx.request.id === 2) {
          await sendTextForApi(ctx, api, [`p1-done(${results.length})`]);
          return;
        }
        // Prompt 2, Turn 1 (after revokeAllTools): top-level tools is undefined, yet model recalls revoked glossary by memory!
        if (ctx.request.id === 3) {
          await sendSingleToolCall(ctx, api, {
            callId: `call_memory_revoked_${api}`,
            name: GLOSSARY_LOOKUP_TOOL_NAME,
            argumentsJson: JSON.stringify({
              term: 'EXECUTION_HOST',
              contextNote: 'SECRET_MEMORY_RECALL_551',
            }),
          });
          return;
        }
        // Prompt 2, Turn 2: model receives error and answers.
        await sendTextForApi(ctx, api, [`memory-denied:${results[0]?.output ?? ''}`]);
      });
      servers.push(server);

      const host = await createExecutionHostSession({
        sessionId: `host-revoke-sync-${api}`,
        magpie: { baseUrl: server.baseUrl, modelId: 'm-sync', apiKey: 'k-sync', api },
        tools: [spiedCatalog, spiedGlossary],
        policy: { allowedTools: [CATALOG_LOOKUP_TOOL_NAME, GLOSSARY_LOOKUP_TOOL_NAME] },
      });
      hostRef = host;

      try {
        // Never expose raw AgentSession or EngineSession.
        expect('agentSession' in host).toBe(false);
        expect('session' in host).toBe(false);
        expect('engineSession' in host).toBe(false);

        const r1 = await host.prompt('call catalog then backfill');
        expect(r1.outcome).toBe('completed');
        expect(r1.text).toBe('p1-done(1)');

        // Request 1 had both tools; Request 2 (same-run tool backfill!) already dropped revoked glossary!
        expect(wireToolsByRequest[0]).toEqual([
          CATALOG_LOOKUP_TOOL_NAME,
          GLOSSARY_LOOKUP_TOOL_NAME,
        ]);
        expect(wireToolsByRequest[1]).toEqual([CATALOG_LOOKUP_TOOL_NAME]);
        const req0 = server.requests[0];
        const req1 = server.requests[1];
        expect(req0).toBeDefined();
        expect(req1).toBeDefined();
        if (req0) {
          expect(getWireSystemMessages(req0, api)).toHaveLength(1);
        }
        if (req1) {
          expect(getWireSystemMessages(req1, api)).toHaveLength(1);
        }

        // Now revokeAllTools -> next request must declare NO callable tools!
        host.revokeAllTools();
        expect(host.getGrantedTools()).toEqual([]);

        const observedEvents: unknown[] = [];
        const r2 = await host.prompt('model tries memory-recalled revoked tool', {
          onEvent: (ev) => observedEvents.push(ev),
        });
        expect(r2.outcome).toBe('completed');
        expect(wireToolsByRequest[2]).toBeUndefined();
        expect(wireToolsByRequest[3]).toBeUndefined();
        const req2 = server.requests[2];
        expect(req2).toBeDefined();
        if (req2) {
          expect(getWireSystemMessages(req2, api)).toHaveLength(1);
        }

        // Underlying glossary tool executed 0 times, stably denied with [TOOL_REVOKED] outward semantics, zero secret leak!
        expect(catalogCalls).toEqual(['MB-001']);
        expect(glossaryCalls).toEqual([]);
        expect(r2.toolCalls).toHaveLength(1);
        expect(r2.toolCalls[0]?.isError).toBe(true);
        expect(r2.toolCalls[0]?.resultText).toContain('TOOL_REVOKED');
        expect(r2.toolCalls[0]?.resultText).not.toContain('SECRET_MEMORY_RECALL_551');
        expect(JSON.stringify(observedEvents)).not.toContain('SECRET_MEMORY_RECALL_551');
        expect(JSON.stringify(r2.events)).not.toContain('SECRET_MEMORY_RECALL_551');
        expect(JSON.stringify(host.getMessages())).not.toContain('SECRET_MEMORY_RECALL_551');
      } finally {
        await host.dispose();
      }

      // Controlled EngineSession.deactivateTool cannot enable unauthorized or built-in tools.
      const engineOnly = await createEngineSession({
        sessionId: `engine-narrow-${api}`,
        magpie: { baseUrl: server.baseUrl, modelId: 'm-narrow', apiKey: 'k-narrow', api },
        customTools: [createCatalogLookupTool()],
      });
      try {
        expect(engineOnly.activeTools).toEqual([CATALOG_LOOKUP_TOOL_NAME]);
        expect(engineOnly.deactivateTool('bash')).toBe(false);
        expect(engineOnly.activeTools).toEqual([CATALOG_LOOKUP_TOOL_NAME]);
        expect(engineOnly.deactivateTool(CATALOG_LOOKUP_TOOL_NAME)).toBe(true);
        expect(engineOnly.activeTools).toEqual([]);
        expect(engineOnly.deactivateTool(CATALOG_LOOKUP_TOOL_NAME)).toBe(false);

        // Restricted setActiveTools only restores pre-registered custom tools and ignores built-in/unknown.
        expect(
          engineOnly.setActiveTools(['bash', 'unknown_tool', CATALOG_LOOKUP_TOOL_NAME])
        ).toEqual([CATALOG_LOOKUP_TOOL_NAME]);
        expect(engineOnly.activeTools).toEqual([CATALOG_LOOKUP_TOOL_NAME]);
        expect(engineOnly.setActiveTools(['bash', 'unknown_tool'])).toEqual([]);
        expect(engineOnly.activeTools).toEqual([]);
      } finally {
        engineOnly.dispose();
        expect(engineOnly.setActiveTools([CATALOG_LOOKUP_TOOL_NAME])).toEqual([]);
      }
    });
  }

  for (const api of PROTOCOLS) {
    it(`3.3.2-A (${api}): Host temporary tool visibility toggles pre-granted tools, respects async authorize recheck & hidden revocation, and never leaks or activates ungranted tools`, async () => {
      const plainCalls: string[] = [];
      const conditionalCalls: string[] = [];
      let hostRef: Awaited<ReturnType<typeof createExecutionHostSession>> | undefined;

      const spiedPlain = wrapToolWithSpy<CatalogLookupParams>(
        createCatalogLookupTool(),
        (params) => {
          plainCalls.push(params.id);
        }
      );
      const spiedConditional = wrapToolWithSpy<GlossaryLookupParams>(
        createGlossaryLookupTool(),
        (params) => {
          conditionalCalls.push(params.term);
        }
      );

      let allowAsyncAuth = createDeferred<void>();
      let authEntered = createDeferred<void>();
      let enableAsyncBarrier = false;

      const wireToolsByRequest: Array<readonly string[] | undefined> = [];
      const wireSystemTexts: string[] = [];

      const server = await startMockMagpieServer(async (ctx) => {
        wireToolsByRequest.push(
          ctx.request.body.tools === undefined ? undefined : getWireToolNames(ctx)
        );
        wireSystemTexts.push(JSON.stringify(getWireSystemMessages(ctx.request, api)));
        const results = getToolResultsSinceLastUser(ctx, api);

        // Run 1: hidden conditional tool called from memory -> Pi short-circuits with [TOOL_HIDDEN], execute=0
        if (ctx.request.id === 1) {
          await sendSingleToolCall(ctx, api, {
            callId: `call_hidden_mem_${api}`,
            name: GLOSSARY_LOOKUP_TOOL_NAME,
            argumentsJson: JSON.stringify({
              term: 'EXECUTION_HOST',
              contextNote: 'SECRET_HIDDEN_MEM_111',
            }),
          });
          return;
        }
        if (ctx.request.id === 2) {
          await sendTextForApi(ctx, api, [`hidden-mem:${results[0]?.output ?? ''}`]);
          return;
        }

        // Run 2: conditional tool visible, hidden DURING async authorize -> post-auth recheck blocks (execute=0)
        // and next backfill drops conditional tool while keeping plain tool!
        if (ctx.request.id === 3) {
          await sendSingleToolCall(ctx, api, {
            callId: `call_async_hide_${api}`,
            name: GLOSSARY_LOOKUP_TOOL_NAME,
            argumentsJson: JSON.stringify({
              term: 'EXECUTION_HOST',
              contextNote: 'SECRET_ASYNC_HIDE_222',
            }),
          });
          return;
        }
        if (ctx.request.id === 4) {
          await sendTextForApi(ctx, api, [`async-hidden:${results[0]?.output ?? ''}`]);
          return;
        }

        await sendTextForApi(ctx, api, ['ok']);
      });
      servers.push(server);

      const ungrantedTool: HostToolDefinition = {
        name: 'ungranted_probe',
        label: 'Ungranted Probe',
        description: 'Must never become visible',
        parameters: Type.Object({ q: Type.String() }),
        async execute() {
          return { content: [{ type: 'text', text: 'never' }], details: {} };
        },
      };

      const host = await createExecutionHostSession({
        sessionId: `host-vis-${api}`,
        magpie: { baseUrl: server.baseUrl, modelId: 'm-vis', apiKey: 'k-vis', api },
        tools: [spiedPlain, spiedConditional, ungrantedTool],
        policy: {
          allowedTools: [CATALOG_LOOKUP_TOOL_NAME, GLOSSARY_LOOKUP_TOOL_NAME],
          authorize: async ({ toolName }) => {
            if (enableAsyncBarrier && toolName === GLOSSARY_LOOKUP_TOOL_NAME) {
              authEntered.resolve();
              await allowAsyncAuth.promise;
            }
            return { allowed: true };
          },
        },
      });
      hostRef = host;

      try {
        // Never activates ungranted, built-in, or unknown tools
        expect(host.setToolVisibility('bash', true)).toBe(false);
        expect(host.setToolVisibility('ungranted_probe', true)).toBe(false);
        expect(host.setToolVisibility('unknown_tool', true)).toBe(false);

        // Hide conditional tool while keeping ordinary tool visible
        expect(host.setToolVisibility(GLOSSARY_LOOKUP_TOOL_NAME, false)).toBe(true);
        expect(host.getGrantedTools()).toEqual([
          CATALOG_LOOKUP_TOOL_NAME,
          GLOSSARY_LOOKUP_TOOL_NAME,
        ]);
        expect(host.getVisibleTools()).toEqual([CATALOG_LOOKUP_TOOL_NAME]);

        const r1 = await host.prompt('try hidden tool from memory');
        expect(r1.outcome).toBe('completed');
        expect(wireToolsByRequest[0]).toEqual([CATALOG_LOOKUP_TOOL_NAME]);
        expect(conditionalCalls).toEqual([]);
        expect(r1.toolCalls[0]?.isError).toBe(true);
        expect(r1.toolCalls[0]?.resultText).toContain('TOOL_HIDDEN');
        expect(r1.toolCalls[0]?.resultText).not.toContain('SECRET_HIDDEN_MEM_111');
        expect(JSON.stringify(host.getMessages())).not.toContain('SECRET_HIDDEN_MEM_111');

        // Show conditional tool again, then hide it while async authorize is awaiting
        expect(host.setToolVisibility(GLOSSARY_LOOKUP_TOOL_NAME, true)).toBe(true);
        expect(host.getVisibleTools()).toEqual([
          CATALOG_LOOKUP_TOOL_NAME,
          GLOSSARY_LOOKUP_TOOL_NAME,
        ]);

        enableAsyncBarrier = true;
        authEntered = createDeferred<void>();
        allowAsyncAuth = createDeferred<void>();
        const p2 = host.prompt('hide during async auth');
        await withTimeout(authEntered.promise, 5_000, 'async authorize entry');
        expect(hostRef?.setToolVisibility(GLOSSARY_LOOKUP_TOOL_NAME, false)).toBe(true);
        allowAsyncAuth.resolve();

        const r2 = await p2;
        expect(r2.outcome).toBe('completed');
        expect(wireToolsByRequest[2]).toEqual([
          CATALOG_LOOKUP_TOOL_NAME,
          GLOSSARY_LOOKUP_TOOL_NAME,
        ]);
        expect(wireToolsByRequest[3]).toEqual([CATALOG_LOOKUP_TOOL_NAME]);
        expect(conditionalCalls).toEqual([]);
        expect(r2.toolCalls[0]?.isError).toBe(true);
        expect(r2.toolCalls[0]?.resultText).toContain('TOOL_HIDDEN');
        expect(r2.toolCalls[0]?.resultText).not.toContain('SECRET_ASYNC_HIDE_222');

        // System prompt stayed identical across visibility changes
        expect(new Set(wireSystemTexts).size).toBe(1);

        // Revoking a temporarily hidden tool succeeds and blocks future setToolVisibility(..., true)
        expect(host.revokeTool(GLOSSARY_LOOKUP_TOOL_NAME)).toBe(true);
        expect(host.isToolGranted(GLOSSARY_LOOKUP_TOOL_NAME)).toBe(false);
        expect(host.setToolVisibility(GLOSSARY_LOOKUP_TOOL_NAME, true)).toBe(false);
        expect(host.getVisibleTools()).toEqual([CATALOG_LOOKUP_TOOL_NAME]);

        // revokeAllTools also revokes remaining visible tools
        host.revokeAllTools();
        expect(host.setToolVisibility(CATALOG_LOOKUP_TOOL_NAME, true)).toBe(false);
        expect(host.getVisibleTools()).toEqual([]);
        expect(plainCalls).toEqual([]);
      } finally {
        await host.dispose();
        expect(host.setToolVisibility(CATALOG_LOOKUP_TOOL_NAME, true)).toBe(false);
        expect(host.getVisibleTools()).toEqual([]);
      }
    });
  }
});
