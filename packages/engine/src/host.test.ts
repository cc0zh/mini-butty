import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildRedactorConfig,
  sanitizeToolArguments,
  sanitizeToolErrorText,
} from './host/redaction.js';
import {
  CATALOG_LOOKUP_TOOL_NAME,
  type CatalogLookupParams,
  createCatalogLookupTool,
  createExecutionHostSession,
  createGlossaryLookupTool,
  GLOSSARY_LOOKUP_TOOL_NAME,
  type GlossaryLookupParams,
  type HostToolDefinition,
  isValidHostToolName,
  type MagpieApi,
  REDACTED_VALUE,
} from './index.js';
import {
  type MockGatewayContext,
  type MockMagpieServer,
  startMockMagpieServer,
} from './testing/mockMagpieServer.js';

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
  options?: { readonly delayMs?: number }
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
        await ctx.sendTextChunks(['慢1/', '慢2/', '慢3'], { delayMs: 120 });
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
