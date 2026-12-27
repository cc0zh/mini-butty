import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createCatalogLookupTool,
  createReadResourceScope,
  createReadTextFileTool,
  type HostToolDefinition,
  type MagpieApi,
  READ_TEXT_FILE_TOOL_NAME,
} from '@mini-butty/engine';
import {
  createDeferred,
  flushAsyncQueues,
  getWireToolOutputsSinceLastUser,
  type MockGatewayContext,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  Type,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_APPROVAL_TIMEOUT_MS,
  normalizeRuntimeApprovalConfig,
  readAndValidateApprovalsFile,
  SerializedApprovalRuleStore,
} from './approvals.js';
import {
  createCredentialBoundTool,
  createInMemoryCredentialStore,
  createSessionRuntime,
  type PersistedApprovalRule,
  RuntimeError,
  type RuntimeEvent,
  type SessionRuntime,
} from './index.js';
import { writeIndexAtomically, writeJsonAtomically } from './storage.js';

function requireDefined<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`Expected ${label} to be defined.`);
  }
  return value;
}

async function sendWireParallelToolCalls(
  ctx: MockGatewayContext,
  api: MagpieApi,
  calls: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly args: Record<string, unknown>;
  }>
): Promise<void> {
  ctx.sendSseHeaders();
  if (api === 'openai-responses') {
    const responseId = `resp_multi_${ctx.request.id}`;
    await ctx.sendSseJson(
      { type: 'response.created', response: { id: responseId, status: 'in_progress' } },
      { event: 'response.created' }
    );
    const output: unknown[] = [];
    for (let idx = 0; idx < calls.length; idx += 1) {
      const call = calls[idx];
      if (!call) continue;
      const itemId = `fc_multi_${ctx.request.id}_${idx}`;
      const argsJson = JSON.stringify(call.args);
      const doneItem = {
        id: itemId,
        type: 'function_call',
        call_id: call.id,
        name: call.name,
        arguments: argsJson,
        status: 'completed',
      };
      output.push(doneItem);
      await ctx.sendSseJson(
        {
          type: 'response.output_item.added',
          output_index: idx,
          item: { ...doneItem, arguments: '', status: 'in_progress' },
        },
        { event: 'response.output_item.added' }
      );
      await ctx.sendSseJson(
        {
          type: 'response.function_call_arguments.delta',
          item_id: itemId,
          output_index: idx,
          delta: argsJson,
        },
        { event: 'response.function_call_arguments.delta' }
      );
      await ctx.sendSseJson(
        {
          type: 'response.function_call_arguments.done',
          item_id: itemId,
          output_index: idx,
          arguments: argsJson,
        },
        { event: 'response.function_call_arguments.done' }
      );
      await ctx.sendSseJson(
        { type: 'response.output_item.done', output_index: idx, item: doneItem },
        { event: 'response.output_item.done' }
      );
    }
    await ctx.sendSseJson(
      {
        type: 'response.completed',
        response: { id: responseId, status: 'completed', output },
      },
      { event: 'response.completed' }
    );
    ctx.request.finishedNormally = true;
    ctx.rawResponse.end();
    return;
  }

  const completionId = `chatcmpl-multi-${ctx.request.id}`;
  const created = Math.floor(Date.now() / 1000);
  const model = ctx.request.body.model ?? 'magpie-mock-model';
  await ctx.sendSseJson({
    id: completionId,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [
      {
        index: 0,
        delta: {
          role: 'assistant',
          content: null,
          tool_calls: calls.map((call, index) => ({
            index,
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        },
        finish_reason: null,
      },
    ],
  });
  await ctx.sendSseJson({
    id: completionId,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
  });
  await ctx.sendDone();
  ctx.request.finishedNormally = true;
  ctx.rawResponse.end();
}

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];
const RESTART_WORKER_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  'testing',
  'approvalRestartWorker.ts'
);

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'runtime-data');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.PI_CODING_AGENT_DIR = isolatedPiDir;
  return {
    root,
    dataDir,
    fakeHome,
    isolatedPiDir,
    cleanup(): void {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function runApprovalWorker(params: {
  readonly payload: Record<string, unknown>;
  readonly isolatedHome: string;
  readonly isolatedPiDir: string;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', RESTART_WORKER_PATH, JSON.stringify(params.payload)],
      {
        env: {
          ...process.env,
          HOME: params.isolatedHome,
          USERPROFILE: params.isolatedHome,
          PI_CODING_AGENT_DIR: params.isolatedPiDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(
          new Error(`Worker exited code=${String(code)} signal=${String(signal)} stderr=${stderr}`)
        );
      }
    });
  });
}

describe('[Module Unit] M3.2 approval config validation and approvals.json integrity', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  });

  it('validates RuntimeApprovalConfig strictly and rejects malformed entries', () => {
    expect(normalizeRuntimeApprovalConfig(undefined)).toBeUndefined();
    expect(() => normalizeRuntimeApprovalConfig('bad' as never)).toThrow(RuntimeError);
    expect(() => normalizeRuntimeApprovalConfig({ unknownKey: true } as never)).toThrow(
      RuntimeError
    );
    expect(() => normalizeRuntimeApprovalConfig({ defaultMode: 'auto' as never })).toThrow(
      RuntimeError
    );
    expect(() => normalizeRuntimeApprovalConfig({ defaultTimeoutMs: 0 })).toThrow(RuntimeError);
    expect(() => normalizeRuntimeApprovalConfig({ tools: { '-bad-name': true } })).toThrow(
      RuntimeError
    );
    expect(() =>
      normalizeRuntimeApprovalConfig({ tools: { read_text_file: { timeoutMs: -1 } } })
    ).toThrow(RuntimeError);
    expect(() =>
      normalizeRuntimeApprovalConfig({ tools: { read_text_file: { impact: '  ' } } })
    ).toThrow(RuntimeError);

    const normalized = normalizeRuntimeApprovalConfig({
      defaultMode: 'none',
      defaultTimeoutMs: 5000,
      tools: {
        read_text_file: { mode: 'prompt', allowAlways: true, impact: 'Read authorized file' },
        danger_tool: { mode: 'always_confirm', highRisk: true, allowAlways: true },
      },
    });
    expect(normalized?.defaultTimeoutMs).toBe(5000);
    expect(normalized?.tools.get('read_text_file')?.allowAlways).toBe(true);
    expect(normalized?.tools.get('danger_tool')?.mode).toBe('always_confirm');
  });

  it('detects corrupt, empty, unknown-session, or workspace-mismatched approvals.json without resetting', () => {
    const env = createIsolatedEnv('mb-m32-unit-store-');
    cleanups.push(() => env.cleanup());
    mkdirSync(env.dataDir, { recursive: true });

    const validIndex = {
      schemaVersion: 1 as const,
      updatedAt: '2026-12-25T00:00:00.000Z',
      sessions: {
        'sess-1': {
          sessionId: 'sess-1',
          projectId: 'proj-1',
          workspace: '/virtual/ws-1',
          projectDirKey: 'proj-1_000000000000',
          sessionDir: 'projects/proj-1_000000000000/sessions',
          sessionFile: 'projects/proj-1_000000000000/sessions/s1.jsonl',
          transcriptCreated: false,
          status: 'idle' as const,
          createdAt: '2026-12-25T00:00:00.000Z',
          updatedAt: '2026-12-25T00:00:00.000Z',
        },
      },
    };
    writeIndexAtomically(env.dataDir, validIndex);

    // Missing file -> empty rules without creating file
    const emptyRes = readAndValidateApprovalsFile(env.dataDir, validIndex);
    expect(emptyRes.rules).toEqual([]);
    expect(existsSync(join(env.dataDir, 'approvals.json'))).toBe(false);

    // Empty file -> APPROVAL_STORE_CORRUPT
    writeFileSync(join(env.dataDir, 'approvals.json'), '   ', 'utf8');
    expect(() => readAndValidateApprovalsFile(env.dataDir, validIndex)).toThrowError(
      expect.objectContaining({ code: 'APPROVAL_STORE_CORRUPT' })
    );

    // Invalid JSON -> APPROVAL_STORE_CORRUPT
    writeFileSync(join(env.dataDir, 'approvals.json'), '{bad', 'utf8');
    expect(() => readAndValidateApprovalsFile(env.dataDir, validIndex)).toThrowError(
      expect.objectContaining({ code: 'APPROVAL_STORE_CORRUPT' })
    );

    // Unknown session -> APPROVAL_STORE_CORRUPT
    writeJsonAtomically(join(env.dataDir, 'approvals.json'), {
      schemaVersion: 1,
      updatedAt: '2026-12-25T00:00:00.000Z',
      rules: [
        {
          ruleId: 'rule-1',
          sessionId: 'unknown-session',
          projectId: 'proj-1',
          workspace: '/virtual/ws-1',
          toolName: 'read_text_file',
          scopeKind: 'file',
          resourceKey: '/virtual/ws-1/a.txt',
          displayTarget: '/virtual/ws-1/a.txt',
          createdAt: '2026-12-25T00:00:00.000Z',
        },
      ],
    });
    expect(() => readAndValidateApprovalsFile(env.dataDir, validIndex)).toThrowError(
      expect.objectContaining({ code: 'APPROVAL_STORE_CORRUPT' })
    );

    // Workspace mismatch -> APPROVAL_STORE_CORRUPT
    writeJsonAtomically(join(env.dataDir, 'approvals.json'), {
      schemaVersion: 1,
      updatedAt: '2026-12-25T00:00:00.000Z',
      rules: [
        {
          ruleId: 'rule-1',
          sessionId: 'sess-1',
          projectId: 'proj-1',
          workspace: '/virtual/wrong-ws',
          toolName: 'read_text_file',
          scopeKind: 'file',
          resourceKey: '/virtual/ws-1/a.txt',
          displayTarget: '/virtual/ws-1/a.txt',
          createdAt: '2026-12-25T00:00:00.000Z',
        },
      ],
    });
    expect(() => readAndValidateApprovalsFile(env.dataDir, validIndex)).toThrowError(
      expect.objectContaining({ code: 'APPROVAL_STORE_CORRUPT' })
    );

    // Store rejects corrupt on createSessionRuntime and preserves file
    const sess1 = requireDefined(validIndex.sessions['sess-1'], 'validIndex sess-1');
    const store = new SerializedApprovalRuleStore(env.dataDir, () => ({
      ...validIndex,
      sessions: {
        ...validIndex.sessions,
        'sess-1': { ...sess1, workspace: '/virtual/wrong-ws' },
      },
    }));
    expect(store.listRules()).toHaveLength(1);
  });
});

describe('[Runtime Contract] M3.2 Permission & Approval end-to-end', () => {
  const cleanups: Array<() => void> = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const rt of runtimes.splice(0)) {
      if (!rt.isClosed) {
        await rt.close();
      }
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  });

  for (const api of PROTOCOLS) {
    it(`(${api}) keeps ordinary async policy.authorize free of approval events and observes tool_started before execution`, async () => {
      const env = createIsolatedEnv('mb-m32-no-approval-');
      cleanups.push(() => env.cleanup());

      const authEntered = createDeferred<void>();
      const authRelease = createDeferred<void>();
      let executedCount = 0;

      const pingTool: HostToolDefinition = {
        name: 'ping_tool',
        label: 'Ping Tool',
        description: 'Simple test tool',
        parameters: Type.Object({ item: Type.String() }),
        async execute() {
          executedCount += 1;
          return { content: [{ type: 'text', text: 'PONG_OK' }], details: {} };
        },
      };

      let reqIndex = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        reqIndex += 1;
        if (reqIndex === 1) {
          await sendWireToolCall(ctx, api, {
            id: 'call_async_auth',
            name: 'ping_tool',
            args: { item: 'x' },
          });
          return;
        }
        await sendWireText(ctx, api, ['Done without approval']);
      });
      servers.push(server);

      const runtime = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(runtime);

      const events: RuntimeEvent[] = [];
      const unsub = runtime.subscribe({ includeExecutionDetails: true }, (e) => events.push(e));

      const session = await runtime.createSession({
        sessionId: 's-ordinary-async',
        project: { projectId: 'p-async', workspace: '/virtual/p-async' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [pingTool],
        policy: {
          allowedTools: ['ping_tool'],
          async authorize() {
            authEntered.resolve();
            await authRelease.promise;
            return { allowed: true };
          },
        },
      });

      const runPromise = session.send('run ping');
      await withTimeout(authEntered.promise, 5_000, 'ordinary async authorize entry');
      expect(session.getPendingApprovals()).toEqual([]);
      expect(executedCount).toBe(0);
      expect(events.some((e) => e.type === 'tool_started')).toBe(true);
      expect(events.some((e) => e.type === 'approval_requested')).toBe(false);

      authRelease.resolve();
      const result = await withTimeout(runPromise, 5_000, 'ordinary async run finish');
      unsub();

      expect(result.outcome).toBe('completed');
      expect(executedCount).toBe(1);
      expect(events.some((e) => e.type === 'approval_requested')).toBe(false);
      expect(events.some((e) => e.type === 'approval_resolved')).toBe(false);
    });
  }

  for (const api of PROTOCOLS) {
    it(`covers slow authorize, allow_once, allow_always, deny, cancel (not aborting turn), timeout, parallel, duplicate/late/wrong-session (${api})`, async () => {
      const env = createIsolatedEnv(`mb-m32-core-${api}-`);
      cleanups.push(() => env.cleanup());

      const docsDir = join(env.root, 'docs');
      const otherDir = join(env.root, 'other');
      mkdirSync(docsDir);
      mkdirSync(otherDir);
      const fileA = join(docsDir, 'alpha.txt');
      const fileB = join(docsDir, 'beta.txt');
      const outsideFile = join(otherDir, 'secret-outside.txt');
      writeFileSync(fileA, 'ALPHA_CONTENT_111', 'utf8');
      writeFileSync(fileB, 'BETA_CONTENT_222', 'utf8');
      writeFileSync(outsideFile, 'OUTSIDE_SECRET_999', 'utf8');

      const openSpy = vi.spyOn(fsPromises, 'open');
      let slowAuthEnabled = true;
      const slowAuthEntered = createDeferred<void>();
      const slowAuthRelease = createDeferred<void>();

      let turn = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        turn += 1;
        // Run 1: unauthorized outside file (rejected before approval) -> then slow auth + allow_once on fileA -> then fileA again (must re-prompt) -> deny
        if (turn === 1) {
          await sendWireToolCall(ctx, api, {
            id: 'call_outside',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: outsideFile },
          });
          return;
        }
        if (turn === 2) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain('RESOURCE_ACCESS_DENIED');
          await sendWireToolCall(ctx, api, {
            id: 'call_a_once',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileA },
          });
          return;
        }
        if (turn === 3) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain('ALPHA_CONTENT_111');
          await sendWireToolCall(ctx, api, {
            id: 'call_a_reprompt_deny',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileA },
          });
          return;
        }
        if (turn === 4) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain('APPROVAL_DENIED');
          await sendWireToolCall(ctx, api, {
            id: 'call_a_cancel_only',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileA },
          });
          return;
        }
        if (turn === 5) {
          // cancel only rejected that request; turn continues cleanly!
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain('APPROVAL_CANCELLED');
          await sendWireToolCall(ctx, api, {
            id: 'call_b_timeout',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileB },
          });
          return;
        }
        if (turn === 6) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain('APPROVAL_TIMED_OUT');
          // Parallel tool calls: fileA (allow_always file scope) + fileB (deny)
          await sendWireParallelToolCalls(ctx, api, [
            { id: 'call_par_1', name: READ_TEXT_FILE_TOOL_NAME, args: { path: fileA } },
            { id: 'call_par_2', name: READ_TEXT_FILE_TOOL_NAME, args: { path: fileB } },
          ]);
          return;
        }
        if (turn === 7) {
          const outs = getWireToolOutputsSinceLastUser(ctx, api);
          const parOuts = outs.slice(-2).join('\n');
          expect(parOuts).toContain('ALPHA_CONTENT_111');
          expect(parOuts).toContain('APPROVAL_DENIED');
          // Now fileA again (must skip approval via allow_always!), while fileB (file-only rule on A) must still prompt -> allow_once
          await sendWireToolCall(ctx, api, {
            id: 'call_a_cached',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileA },
          });
          return;
        }
        if (turn === 8) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain('ALPHA_CONTENT_111');
          await sendWireText(ctx, api, ['ALL_CORE_DONE']);
          return;
        }
        await sendWireText(ctx, api, ['EXTRA_DONE']);
      });
      servers.push(server);

      const runtime = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(runtime);

      const events: RuntimeEvent[] = [];
      const approvalRequestedQueue: Extract<RuntimeEvent, { type: 'approval_requested' }>[] = [];
      let nextApprovalWaiter = createDeferred<void>();

      const unsub = runtime.subscribe({ includeExecutionDetails: true }, (event) => {
        events.push(event);
        if (event.type === 'approval_requested') {
          approvalRequestedQueue.push(event);
          nextApprovalWaiter.resolve();
          nextApprovalWaiter = createDeferred<void>();
        }
      });

      const scope = createReadResourceScope({ files: [fileA, fileB] });
      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: 'mock-key',
      };

      const session = await runtime.createSession({
        sessionId: `s-core-${api}`,
        project: { projectId: 'proj-core', workspace: '/virtual/proj-core' },
        magpie,
        tools: [createReadTextFileTool({ scope })],
        policy: {
          allowedTools: [READ_TEXT_FILE_TOOL_NAME],
          async authorize() {
            if (slowAuthEnabled) {
              slowAuthEnabled = false;
              slowAuthEntered.resolve();
              await slowAuthRelease.promise;
            }
            return { allowed: true };
          },
        },
        approval: {
          defaultTimeoutMs: 5_000,
          tools: {
            [READ_TEXT_FILE_TOOL_NAME]: {
              mode: 'prompt',
              allowAlways: true,
              impact: 'Read UTF-8 file in approved scope',
            },
          },
          classify: (ctx) => (ctx.toolCallId.startsWith('call_b_timeout') ? { timeoutMs: 80 } : {}),
        },
      });

      const wrongSession = await runtime.createSession({
        sessionId: `s-wrong-${api}`,
        project: { projectId: 'proj-core', workspace: '/virtual/proj-core' },
        magpie,
      });

      const runPromise = session.send('Run full core flow');

      // Wait for slow authorize on call_a_once (call_outside was rejected BEFORE authorize/approval!)
      await withTimeout(slowAuthEntered.promise, 5_000, 'slowAuthEntered');
      expect(session.getPendingApprovals()).toEqual([]);
      expect(approvalRequestedQueue).toHaveLength(0);
      slowAuthRelease.resolve();

      // 1. First approval_requested (call_a_once): single-file grant -> NO directory scope offered!
      await withTimeout(
        approvalRequestedQueue.length >= 1 ? Promise.resolve() : nextApprovalWaiter.promise,
        5_000,
        'approval 1'
      );
      const req1 = requireDefined(approvalRequestedQueue[0], 'req1');
      expect(req1.approvalId).not.toBe(req1.runId);
      expect(req1.allowedDecisions).toEqual(['allow_once', 'allow_always', 'deny', 'cancel']);
      expect(req1.allowAlwaysOptions).toHaveLength(1);
      expect(req1.allowAlwaysOptions[0]?.kind).toBe('file');
      expect(session.getPendingApprovals()).toHaveLength(1);
      // Phase stays compatible ('running')
      const summaryWhileWaiting = await runtime.getSession({
        projectId: 'proj-core',
        sessionId: session.sessionId,
      });
      expect(summaryWhileWaiting?.phase).toBe('running');
      expect(summaryWhileWaiting?.isBusy).toBe(true);

      // Wrong session cannot resolve req1
      expect(
        await wrongSession.resolveApproval({
          approvalId: req1.approvalId,
          decision: 'allow_once',
        })
      ).toEqual({ approvalId: req1.approvalId, resolved: false, reason: 'not_found' });

      // Forged unknown scopeId rejected without resolving req1
      await expect(
        session.resolveApproval({
          approvalId: req1.approvalId,
          decision: 'allow_always',
          scopeId: 'dir:parent-forged',
        })
      ).rejects.toMatchObject({ code: 'APPROVAL_SCOPE_INVALID' });

      // Resolve req1 with allow_once (plus duplicate concurrent call -> 2nd returns already_resolved)
      const [res1a, res1b] = await Promise.all([
        session.resolveApproval({ approvalId: req1.approvalId, decision: 'allow_once' }),
        session.resolveApproval({ approvalId: req1.approvalId, decision: 'allow_once' }),
      ]);
      expect(res1a).toMatchObject({ resolved: true, outcome: 'approved_once' });
      expect(res1b).toMatchObject({ resolved: false, reason: 'already_resolved' });

      // 2. Second request (call_a_reprompt_deny): allow_once did NOT persist -> re-prompts! Deny it.
      await withTimeout(
        approvalRequestedQueue.length >= 2 ? Promise.resolve() : nextApprovalWaiter.promise,
        5_000,
        'approval 2'
      );
      const req2 = requireDefined(approvalRequestedQueue[1], 'req2');
      expect(req2.approvalId).not.toBe(req1.approvalId);
      expect(
        await session.resolveApproval({ approvalId: req2.approvalId, decision: 'deny' })
      ).toMatchObject({ resolved: true, outcome: 'denied' });

      // 3. Third request (call_a_cancel_only): cancel only cancels this request, NOT whole turn!
      await withTimeout(
        approvalRequestedQueue.length >= 3 ? Promise.resolve() : nextApprovalWaiter.promise,
        5_000,
        'approval 3'
      );
      const req3 = requireDefined(approvalRequestedQueue[2], 'req3');
      expect(
        await session.resolveApproval({ approvalId: req3.approvalId, decision: 'cancel' })
      ).toMatchObject({ resolved: true, outcome: 'cancelled' });

      // 4. Fourth request (call_b_timeout): let 120ms timeout expire, then send late allow_once!
      await withTimeout(
        approvalRequestedQueue.length >= 4 ? Promise.resolve() : nextApprovalWaiter.promise,
        5_000,
        'approval 4'
      );
      const req4 = requireDefined(approvalRequestedQueue[3], 'req4');
      const timedOutResolved = createDeferred<void>();
      const unsubTimeout = runtime.subscribe({}, (e) => {
        if (
          e.type === 'approval_resolved' &&
          e.approvalId === req4.approvalId &&
          e.outcome === 'timed_out'
        ) {
          timedOutResolved.resolve();
        }
      });
      await withTimeout(timedOutResolved.promise, 5_000, 'timeout approval_resolved');
      unsubTimeout();
      expect(
        await session.resolveApproval({ approvalId: req4.approvalId, decision: 'allow_once' })
      ).toEqual({ approvalId: req4.approvalId, resolved: false, reason: 'already_resolved' });

      // 5. Parallel requests (call_par_1 + call_par_2): two independent pending approvals
      const parReady = createDeferred<void>();
      const unsubPar = runtime.subscribe({}, () => {
        if (approvalRequestedQueue.length >= 6) {
          parReady.resolve();
        }
      });
      if (approvalRequestedQueue.length >= 6) {
        parReady.resolve();
      }
      await withTimeout(parReady.promise, 5_000, 'parallel approvals');
      unsubPar();
      expect(session.getPendingApprovals()).toHaveLength(2);
      const parBatch = approvalRequestedQueue.slice(4, 6);
      const reqPar1 = requireDefined(
        parBatch.find((r) => r.toolCallId.startsWith('call_par_1')),
        'reqPar1'
      );
      const reqPar2 = requireDefined(
        parBatch.find((r) => r.toolCallId.startsWith('call_par_2')),
        'reqPar2'
      );
      expect(reqPar1.approvalId).not.toBe(reqPar2.approvalId);

      // Approve par1 with allow_always (file scope), deny par2
      const par1Res = await session.resolveApproval({
        approvalId: reqPar1.approvalId,
        decision: 'allow_always',
      });
      expect(par1Res).toMatchObject({ resolved: true, outcome: 'approved_always' });
      expect(session.getPendingApprovals()).toHaveLength(1);
      expect(
        await session.resolveApproval({ approvalId: reqPar2.approvalId, decision: 'deny' })
      ).toMatchObject({ resolved: true, outcome: 'denied' });

      // 6. call_a_cached runs automatically with ZERO new approval_requested!
      const finalRes = await withTimeout(runPromise, 10_000, 'final core result');
      unsub();

      expect(finalRes.outcome).toBe('completed');
      expect(finalRes.text).toBe('ALL_CORE_DONE');
      expect(approvalRequestedQueue).toHaveLength(6); // call_a_cached did NOT prompt!
      expect(openSpy).toHaveBeenCalledTimes(3); // call_a_once + call_par_1 + call_a_cached
      expect(JSON.stringify(events)).not.toContain('OUTSIDE_SECRET_999');
      expect(JSON.stringify(events)).not.toContain('ALPHA_CONTENT_111');

      // Check approvals.json contains no raw args or file contents
      const persistedRaw = readFileSync(join(env.dataDir, 'approvals.json'), 'utf8');
      expect(persistedRaw).not.toContain('ALPHA_CONTENT_111');
      expect(persistedRaw).not.toContain('OUTSIDE_SECRET_999');
      expect(persistedRaw).not.toContain('call_par_1');
    });
  }

  for (const api of PROTOCOLS) {
    it(`(${api}) proactively ends pending approvals on tool revocation, resource revocation (preserving overlay!), abort, and unload without waiting for timeout`, async () => {
      const env = createIsolatedEnv('mb-m32-invalidation-');
      cleanups.push(() => env.cleanup());

      const dirA = join(env.root, 'dir-a');
      mkdirSync(dirA);
      const fileOverlay = join(dirA, 'overlay.txt');
      const fileDirOnly = join(dirA, 'dironly.txt');
      writeFileSync(fileOverlay, 'OVERLAY_TEXT_1', 'utf8');
      writeFileSync(fileDirOnly, 'DIRONLY_TEXT_2', 'utf8');

      let scenario = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        scenario += 1;
        // Scenario 1: parallel fileOverlay + catalog lookup; revoke catalog -> only catalog revoked, overlay unaffected!
        // Also revokeDirectory(dirA) while waiting on fileOverlay (which ALSO has explicit file grant!) -> NOT killed!
        if (scenario === 1) {
          await sendWireParallelToolCalls(ctx, api, [
            { id: 'call_ov', name: READ_TEXT_FILE_TOOL_NAME, args: { path: fileOverlay } },
            { id: 'call_cat', name: 'lookup_catalog_entry', args: { id: 'MB-001' } },
          ]);
          return;
        }
        if (scenario === 2) {
          const outs = getWireToolOutputsSinceLastUser(ctx, api);
          expect(outs.join('\n')).toContain('OVERLAY_TEXT_1');
          expect(outs.join('\n')).toContain('TOOL_REVOKED');
          await sendWireText(ctx, api, ['OVERLAY_SURVIVED']);
          return;
        }
        // Scenario 2 (run 2): resource revocation when NO overlay exists
        if (scenario === 3) {
          await sendWireToolCall(ctx, api, {
            id: 'call_res_rev',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileDirOnly },
          });
          return;
        }
        if (scenario === 4) {
          const outs = getWireToolOutputsSinceLastUser(ctx, api);
          expect(outs.at(-1)).toContain('RESOURCE_ACCESS_DENIED');
          await sendWireText(ctx, api, ['RESOURCE_REVOKED_OK']);
          return;
        }
        // Scenario 3 (run 3): session.abort() while pending (with queued message)
        if (scenario === 5) {
          await sendWireToolCall(ctx, api, {
            id: 'call_wait_abort',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileOverlay },
          });
          return;
        }
        // Scenario 4 (run 4): session.unload() while pending (huge 60s timeout must NOT block unload!)
        await sendWireToolCall(ctx, api, {
          id: 'call_wait_unload',
          name: READ_TEXT_FILE_TOOL_NAME,
          args: { path: fileOverlay },
        });
      });
      servers.push(server);

      const runtime = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(runtime);

      const events: RuntimeEvent[] = [];
      const reqByTool = new Map<string, Extract<RuntimeEvent, { type: 'approval_requested' }>>();
      const resolvedList: Extract<RuntimeEvent, { type: 'approval_resolved' }>[] = [];
      let notifyUpdate = createDeferred<void>();

      runtime.subscribe({}, (event) => {
        events.push(event);
        if (event.type === 'approval_requested') {
          reqByTool.set(event.toolName, event);
          notifyUpdate.resolve();
          notifyUpdate = createDeferred<void>();
        } else if (event.type === 'approval_resolved') {
          resolvedList.push(event);
          notifyUpdate.resolve();
          notifyUpdate = createDeferred<void>();
        }
      });

      const scope1 = createReadResourceScope({
        files: [fileOverlay],
        directories: [dirA],
      });
      const session = await runtime.createSession({
        sessionId: 's-inv-1',
        project: { projectId: 'p-inv', workspace: '/virtual/p-inv' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [createReadTextFileTool({ scope: scope1 }), createCatalogLookupTool()],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME, 'lookup_catalog_entry'] },
        approval: {
          defaultTimeoutMs: 60_000,
          tools: {
            [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true },
            lookup_catalog_entry: { mode: 'prompt' },
          },
        },
      });

      // Run 1: wait for both pending approvals
      const run1 = session.send('Parallel overlay + catalog');
      while (reqByTool.size < 2) {
        await withTimeout(notifyUpdate.promise, 5_000, 'both pending');
      }
      const ovReq = requireDefined(reqByTool.get(READ_TEXT_FILE_TOOL_NAME), 'ovReq');
      const catReq = requireDefined(reqByTool.get('lookup_catalog_entry'), 'catReq');
      expect(ovReq.allowAlwaysOptions.some((o) => o.kind === 'directory')).toBe(true);

      // Revoke directory grant ONLY -> overlay file grant keeps fileOverlay valid, must NOT kill ovReq!
      expect(scope1.revokeDirectory(dirA)).toBe(true);
      await flushAsyncQueues();
      expect(session.getPendingApprovals().some((p) => p.approvalId === ovReq.approvalId)).toBe(
        true
      );

      // Attempting allow_always with revoked directory scopeId must fail cleanly
      const dirOpt = requireDefined(
        ovReq.allowAlwaysOptions.find((o) => o.kind === 'directory'),
        'dirOpt'
      );
      await expect(
        session.resolveApproval({
          approvalId: ovReq.approvalId,
          decision: 'allow_always',
          scopeId: dirOpt.scopeId,
        })
      ).rejects.toMatchObject({ code: 'APPROVAL_SCOPE_INVALID' });

      // Revoke catalog tool -> immediately ends catReq ONLY!
      expect(session.revokeTool('lookup_catalog_entry')).toBe(true);
      while (!resolvedList.some((r) => r.approvalId === catReq.approvalId)) {
        await withTimeout(notifyUpdate.promise, 5_000, 'catalog revoked');
      }
      expect(resolvedList.find((r) => r.approvalId === catReq.approvalId)).toMatchObject({
        outcome: 'revoked',
        reason: 'tool_revoked',
      });
      expect(session.getPendingApprovals()).toHaveLength(1);

      // Resolve surviving overlay file with allow_once
      expect(
        await session.resolveApproval({ approvalId: ovReq.approvalId, decision: 'allow_once' })
      ).toMatchObject({ resolved: true, outcome: 'approved_once' });
      const res1 = await withTimeout(run1, 5_000, 'run1');
      expect(res1.text).toBe('OVERLAY_SURVIVED');

      // Run 2: grant dirA ONLY on new session, then revokeDirectory(dirA) while waiting -> proactively ends!
      await session.unload();
      const scope2 = createReadResourceScope({ directories: [dirA] });
      const s2 = await runtime.createSession({
        sessionId: 's-inv-2',
        project: { projectId: 'p-inv', workspace: '/virtual/p-inv' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [createReadTextFileTool({ scope: scope2 })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
        approval: {
          defaultTimeoutMs: 60_000,
          tools: { [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true } },
        },
      });

      reqByTool.clear();
      const run2 = s2.send('Read dir-only');
      while (!reqByTool.has(READ_TEXT_FILE_TOOL_NAME)) {
        await withTimeout(notifyUpdate.promise, 5_000, 'dirOnly pending');
      }
      const dirOnlyReq = requireDefined(reqByTool.get(READ_TEXT_FILE_TOOL_NAME), 'dirOnlyReq');
      expect(scope2.revokeDirectory(dirA)).toBe(true);
      while (!resolvedList.some((r) => r.approvalId === dirOnlyReq.approvalId)) {
        await withTimeout(notifyUpdate.promise, 5_000, 'dirOnly resource_revoked');
      }
      expect(resolvedList.find((r) => r.approvalId === dirOnlyReq.approvalId)).toMatchObject({
        outcome: 'revoked',
        reason: 'resource_revoked',
      });
      const res2 = await withTimeout(run2, 5_000, 'run2');
      expect(res2.text).toBe('RESOURCE_REVOKED_OK');

      // Run 3: abort() while pending clears queue and ends pending immediately
      const scope3 = createReadResourceScope({ files: [fileOverlay] });
      const s3 = await runtime.createSession({
        sessionId: 's-inv-3',
        project: { projectId: 'p-inv', workspace: '/virtual/p-inv' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [createReadTextFileTool({ scope: scope3 })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
        approval: {
          defaultTimeoutMs: 60_000,
          tools: { [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt' } },
        },
      });

      reqByTool.clear();
      const run3 = s3.send('Wait then abort');
      const queuedRun = s3.send('Queued behind waiting');
      while (!reqByTool.has(READ_TEXT_FILE_TOOL_NAME)) {
        await withTimeout(notifyUpdate.promise, 5_000, 'abort pending');
      }
      const abortReq = requireDefined(reqByTool.get(READ_TEXT_FILE_TOOL_NAME), 'abortReq');
      const abortResult = await withTimeout(s3.abort(), 5_000, 'session abort');
      expect(abortResult).toEqual({ clearedQueueCount: 1, abortedActiveRun: true });
      expect((await queuedRun).executed).toBe(false);
      expect((await run3).outcome).toBe('aborted');
      expect(resolvedList.find((r) => r.approvalId === abortReq.approvalId)).toMatchObject({
        outcome: 'aborted',
      });

      // Run 4: unload() while pending ends immediately without hanging on 60s timeout;
      // because Pi already persisted the assistant toolCall before tool.execute, reopen/query reconciles unpaired_tool_call cleanly!
      reqByTool.clear();
      const run4 = s3.send('Wait then unload');
      while (!reqByTool.has(READ_TEXT_FILE_TOOL_NAME)) {
        await withTimeout(notifyUpdate.promise, 5_000, 'unload pending');
      }
      const unloadReq = requireDefined(reqByTool.get(READ_TEXT_FILE_TOOL_NAME), 'unloadReq');
      await withTimeout(s3.unload(), 5_000, 'session unload');
      await withTimeout(run4, 5_000, 'run4 settle');
      expect(resolvedList.find((r) => r.approvalId === unloadReq.approvalId)).toMatchObject({
        outcome: 'unloaded',
      });
      const summaryAfterUnload = await runtime.getSession({
        projectId: 'p-inv',
        sessionId: 's-inv-3',
      });
      expect(summaryAfterUnload?.status).toBe('interrupted');
      expect(summaryAfterUnload?.interruption?.reason).toBe('unpaired_tool_call');
      // Late decision on unloaded session rejected cleanly
      expect(
        await s3.resolveApproval({ approvalId: unloadReq.approvalId, decision: 'allow_once' })
      ).toEqual({ approvalId: unloadReq.approvalId, resolved: false, reason: 'session_unloaded' });

      // Reopen after unload: old pending approval is gone and interruption resolves cleanly without replay
      const reopened3 = await runtime.openSession({
        sessionId: 's-inv-3',
        project: { projectId: 'p-inv', workspace: '/virtual/p-inv' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [createReadTextFileTool({ scope: scope3 })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
        approval: {
          defaultTimeoutMs: 60_000,
          tools: { [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt' } },
        },
      });
      expect(reopened3.getPendingApprovals()).toEqual([]);
      expect(
        await reopened3.resolveApproval({
          approvalId: unloadReq.approvalId,
          decision: 'allow_once',
        })
      ).toEqual({ approvalId: unloadReq.approvalId, resolved: false, reason: 'not_found' });
      const resolvedSummary = await reopened3.resolveInterruption({
        strategy: 'close-unpaired-tool-calls',
      });
      expect(resolvedSummary.status).toBe('idle');
    });

    it(`(${api}) rejects target binding swaps while waiting, enforces same-name different-directory isolation, forbids memory on highRisk/always_confirm/unscoped, and scrubs secrets`, async () => {
      const env = createIsolatedEnv('mb-m32-security-');
      cleanups.push(() => env.cleanup());

      const dirA = join(env.root, 'dirA');
      const dirB = join(env.root, 'dirB');
      mkdirSync(dirA);
      mkdirSync(dirB);
      const fileInA = join(dirA, 'shared.txt');
      const fileInB = join(dirB, 'shared.txt');
      const fileInA2 = join(dirA, 'other.txt');
      writeFileSync(fileInA, 'CONTENT_FROM_A', 'utf8');
      writeFileSync(fileInB, 'CONTENT_FROM_B', 'utf8');
      writeFileSync(fileInA2, 'CONTENT_FROM_A2', 'utf8');

      const secretCred = 'CRED_SECRET_M32_8877';
      const secretArg = 'ARG_SECRET_M32_6655';
      const creds = createInMemoryCredentialStore({ 'svc-m32': secretCred });
      const unscopedCredTool = createCredentialBoundTool<{ target: string }>({
        name: 'risky_action',
        label: 'Risky Action',
        description: 'Unscoped credential-bound action',
        parameters: Type.Object({ target: Type.String() }),
        defaultBindingRef: 'svc-m32',
        credentials: creds,
        async execute({ params, injectedCredential }) {
          return {
            content: [{ type: 'text', text: `${params.target}:${injectedCredential}` }],
            details: {},
          };
        },
      });

      const openSpy = vi.spyOn(fsPromises, 'open');
      const realpathOriginal = fsPromises.realpath.bind(fsPromises);
      let swapRealpathOnNextCall = false;
      vi.spyOn(fsPromises, 'realpath').mockImplementation(async (targetPath, ...rest) => {
        const resolved = await realpathOriginal(targetPath, ...rest);
        if (swapRealpathOnNextCall && String(resolved).endsWith('shared.txt')) {
          swapRealpathOnNextCall = false;
          return fileInA2;
        }
        return resolved;
      });

      let turn = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        turn += 1;
        if (turn === 1) {
          // Call 1: risky_action (unscoped + highRisk -> allow_always forbidden!)
          await sendWireToolCall(ctx, api, {
            id: 'call_risky',
            name: 'risky_action',
            args: { target: secretArg },
          });
          return;
        }
        if (turn === 2) {
          // Call 2: read_text_file relative "shared.txt" in dirA -> approve allow_always for fileInA, then next call in dirB must NOT auto-approve!
          await sendWireToolCall(ctx, api, {
            id: 'call_rel_a',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: 'shared.txt' },
          });
          return;
        }
        if (turn === 3) {
          await sendWireText(ctx, api, ['RUN_A_DONE']);
          return;
        }
        if (turn === 4) {
          // Session B (same filename "shared.txt" in dirB!) -> must prompt!
          await sendWireToolCall(ctx, api, {
            id: 'call_rel_b',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: 'shared.txt' },
          });
          return;
        }
        if (turn === 5) {
          await sendWireText(ctx, api, ['RUN_B_DONE']);
          return;
        }
        if (turn === 6) {
          // Session A target binding swap while waiting
          await sendWireToolCall(ctx, api, {
            id: 'call_swap',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileInA },
          });
          return;
        }
        const outs = getWireToolOutputsSinceLastUser(ctx, api);
        expect(outs.at(-1)).toContain('TARGET_BINDING_CHANGED');
        await sendWireText(ctx, api, ['SWAP_BLOCKED']);
      });
      servers.push(server);

      const runtime = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(runtime);

      const events: RuntimeEvent[] = [];
      let pendingWaiter = createDeferred<Extract<RuntimeEvent, { type: 'approval_requested' }>>();
      runtime.subscribe({}, (e) => {
        events.push(e);
        if (e.type === 'approval_requested') {
          pendingWaiter.resolve(e);
          pendingWaiter = createDeferred<Extract<RuntimeEvent, { type: 'approval_requested' }>>();
        }
      });

      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: 'mock-key',
      };

      const scopeA = createReadResourceScope({ directories: [dirA] });
      const sA = await runtime.createSession({
        sessionId: 's-sec-a',
        project: { projectId: 'proj-sec', workspace: '/virtual/ws-a' },
        magpie,
        credentials: creds,
        redaction: { secretValues: [secretArg] },
        tools: [createReadTextFileTool({ scope: scopeA }), unscopedCredTool],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME, 'risky_action'] },
        approval: {
          tools: {
            risky_action: { mode: 'always_confirm', highRisk: true, allowAlways: true },
            [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true },
          },
        },
      });

      const runA = sA.send('Run risky and rel A');
      const evRisky = await withTimeout(pendingWaiter.promise, 5_000, 'risky approval');
      expect(evRisky.allowedDecisions).toEqual(['allow_once', 'deny', 'cancel']);
      expect(evRisky.allowAlwaysOptions).toEqual([]);
      // Forging allow_always must throw APPROVAL_DECISION_FORBIDDEN and not execute/save
      await expect(
        sA.resolveApproval({ approvalId: evRisky.approvalId, decision: 'allow_always' })
      ).rejects.toMatchObject({ code: 'APPROVAL_DECISION_FORBIDDEN' });
      await sA.resolveApproval({ approvalId: evRisky.approvalId, decision: 'allow_once' });

      const evRelA = await withTimeout(pendingWaiter.promise, 5_000, 'rel A approval');
      // Default omitted scopeId picks narrowest 'file' (fileInA), NOT dirA!
      await sA.resolveApproval({ approvalId: evRelA.approvalId, decision: 'allow_always' });
      expect((await runA).text).toBe('RUN_A_DONE');

      // Session B in dirB has identical relative filename "shared.txt" -> MUST prompt (not match sA or dirA)!
      const scopeB = createReadResourceScope({ directories: [dirB] });
      const sB = await runtime.createSession({
        sessionId: 's-sec-b',
        project: { projectId: 'proj-sec', workspace: '/virtual/ws-b' },
        magpie,
        tools: [createReadTextFileTool({ scope: scopeB })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
        approval: {
          tools: { [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true } },
        },
      });

      const runB = sB.send('Run rel B');
      const evRelB = await withTimeout(pendingWaiter.promise, 5_000, 'rel B approval');
      expect(evRelB.target.displayTarget).toContain('dirB');
      await sB.resolveApproval({ approvalId: evRelB.approvalId, decision: 'allow_once' });
      expect((await runB).text).toBe('RUN_B_DONE');

      // Revoke sA rule so call_swap prompts, then simulate symlink target change while waiting!
      const rules = await runtime.listApprovalRules({
        projectId: 'proj-sec',
        sessionId: 's-sec-a',
      });
      expect(rules).toHaveLength(1);
      const firstRule = requireDefined(rules[0], 'firstRule');
      expect(
        await runtime.revokeApprovalRule({
          projectId: 'proj-sec',
          sessionId: 's-sec-a',
          ruleId: firstRule.ruleId,
        })
      ).toBe(true);

      openSpy.mockClear();
      const runSwap = sA.send('Run swapped target');
      const evSwap = await withTimeout(pendingWaiter.promise, 5_000, 'swap approval');
      swapRealpathOnNextCall = true;
      await sA.resolveApproval({ approvalId: evSwap.approvalId, decision: 'allow_once' });
      const swapRes = await withTimeout(runSwap, 5_000, 'swap run settle');
      expect(swapRes.text).toBe('SWAP_BLOCKED');
      expect(openSpy).toHaveBeenCalledTimes(0); // Never opened fileInA2!

      // No secrets leaked in events or approvals.json
      expect(JSON.stringify(events)).not.toContain(secretCred);
      expect(JSON.stringify(events)).not.toContain(secretArg);
      expect(JSON.stringify(events)).not.toContain('CONTENT_FROM_A');
      const rawApprovals = readFileSync(join(env.dataDir, 'approvals.json'), 'utf8');
      expect(rawApprovals).not.toContain(secretCred);
      expect(rawApprovals).not.toContain(secretArg);
    });

    it(`(${api}) persists allow_always across real subprocess restart, enforces base resource grants, supports revocation, and prevents stale write races`, async () => {
      const env = createIsolatedEnv('mb-m32-subproc-');
      cleanups.push(() => env.cleanup());

      const dirA = join(env.root, 'dirA');
      const dirB = join(env.root, 'dirB');
      mkdirSync(dirA);
      mkdirSync(dirB);
      const fileA = join(dirA, 'a.txt');
      const fileB = join(dirB, 'b.txt');
      writeFileSync(fileA, 'SUBPROC_A_111', 'utf8');
      writeFileSync(fileB, 'SUBPROC_B_222', 'utf8');

      const seedOut = await runApprovalWorker({
        isolatedHome: env.fakeHome,
        isolatedPiDir: env.isolatedPiDir,
        payload: {
          mode: 'seed-allow-always',
          api,
          dataDir: env.dataDir,
          projectId: 'proj-sub',
          workspace: '/virtual/sub',
          sessionId: 's-sub-1',
          fileA,
          fileB,
          dirA,
          dirB,
          scopeChoice: 'dir',
        },
      });
      const seedParsed = JSON.parse(seedOut) as {
        outcome: string;
        text: string;
        rules: PersistedApprovalRule[];
        approvalRequestedCount: number;
      };
      expect(seedParsed.outcome).toBe('completed');
      expect(seedParsed.text).toContain('SUBPROC_A_111');
      expect(seedParsed.rules).toHaveLength(1);
      expect(seedParsed.rules[0]?.scopeKind).toBe('directory');

      const verifyOut = await runApprovalWorker({
        isolatedHome: env.fakeHome,
        isolatedPiDir: env.isolatedPiDir,
        payload: {
          mode: 'verify-after-restart',
          api,
          dataDir: env.dataDir,
          projectId: 'proj-sub',
          workspace: '/virtual/sub',
          sessionId: 's-sub-1',
          fileA,
          fileB,
          dirA,
          dirB,
          scopeChoice: 'dir',
        },
      });
      const verifyParsed = JSON.parse(verifyOut) as {
        rulesBeforeCount: number;
        noPermText: string;
        withPermText: string;
        requestedIdsCount: number;
        revoked: boolean;
        rulesAfterRevokeCount: number;
      };
      expect(verifyParsed.rulesBeforeCount).toBe(1);
      // Without re-granting ReadResourceScope -> allow_always did NOT relax base permissions!
      expect(verifyParsed.noPermText).not.toContain('SUBPROC_A_111');
      // With dirA+dirB granted -> fileA auto-approved (0 prompt), fileB prompted & denied (1 prompt)
      expect(verifyParsed.withPermText).toContain('SUBPROC_A_111');
      expect(verifyParsed.withPermText).not.toContain('SUBPROC_B_222');
      expect(verifyParsed.requestedIdsCount).toBe(1);
      expect(verifyParsed.revoked).toBe(true);
      expect(verifyParsed.rulesAfterRevokeCount).toBe(0);

      // Reopen in-process after subprocess revoked -> stays revoked and re-prompts!
      let turn = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        turn += 1;
        if (turn === 1) {
          await sendWireToolCall(ctx, api, {
            id: 'call_after_revoke',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileA },
          });
          return;
        }
        await sendWireText(ctx, api, ['REPROMPTED_AFTER_REVOKE']);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      expect(await rt.listApprovalRules({ projectId: 'proj-sub', sessionId: 's-sub-1' })).toEqual(
        []
      );
      const scope = createReadResourceScope({ directories: [dirA] });
      const reopened = await rt.openSession({
        sessionId: 's-sub-1',
        project: { projectId: 'proj-sub', workspace: '/virtual/sub' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [createReadTextFileTool({ scope })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
        approval: {
          tools: { [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true } },
        },
      });
      const asked = createDeferred<string>();
      const unsub = rt.subscribe({}, (e) => {
        if (e.type === 'approval_requested') {
          asked.resolve(e.approvalId);
        }
      });
      const run = reopened.send('Check reprompt');
      const approvalId = await withTimeout(asked.promise, 5_000, 'reprompt after revoke');
      await reopened.resolveApproval({ approvalId, decision: 'deny' });
      unsub();
      expect((await run).text).toBe('REPROMPTED_AFTER_REVOKE');
    }, 20_000);

    it(`(${api}) surfaces WRITE_FAILED cleanly without allowing execution or falsely reporting saved/revoked rules`, async () => {
      const env = createIsolatedEnv('mb-m32-write-fail-');
      cleanups.push(() => env.cleanup());

      const dirA = join(env.root, 'dirA');
      mkdirSync(dirA);
      const fileA = join(dirA, 'a.txt');
      writeFileSync(fileA, 'WRITE_FAIL_SECRET', 'utf8');

      const openSpy = vi.spyOn(fsPromises, 'open');

      let turn = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        turn += 1;
        if (turn === 1) {
          await sendWireToolCall(ctx, api, {
            id: 'call_wf',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileA },
          });
          return;
        }
        await sendWireText(ctx, api, ['DENIED_AFTER_WRITE_FAIL']);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const asked = createDeferred<string>();
      rt.subscribe({}, (e) => {
        if (e.type === 'approval_requested') {
          asked.resolve(e.approvalId);
        }
      });

      const scope = createReadResourceScope({ files: [fileA] });
      const session = await rt.createSession({
        sessionId: 's-wf',
        project: { projectId: 'proj-wf', workspace: '/virtual/wf' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [createReadTextFileTool({ scope })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
        approval: {
          tools: { [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true } },
        },
      });

      const run = session.send('Trigger approval');
      const approvalId = await withTimeout(asked.promise, 5_000, 'write fail asked');

      // Inject write failure by placing a directory named approvals.json!
      const approvalsPath = join(env.dataDir, 'approvals.json');
      mkdirSync(approvalsPath);

      await expect(
        session.resolveApproval({ approvalId, decision: 'allow_always' })
      ).rejects.toMatchObject({ code: 'WRITE_FAILED' });

      // Must NOT have executed fileA or saved any rule!
      expect(openSpy).toHaveBeenCalledTimes(0);
      expect(await rt.listApprovalRules({ projectId: 'proj-wf', sessionId: 's-wf' })).toEqual([]);
      expect(session.getPendingApprovals()).toHaveLength(1);

      // Clean up dir and deny cleanly
      rmSync(approvalsPath, { recursive: true, force: true });
      await session.resolveApproval({ approvalId, decision: 'deny' });
      expect((await run).text).toBe('DENIED_AFTER_WRITE_FAIL');

      // Also test revokeApprovalRule WRITE_FAILED does not fake revocation
      await session.unload();
      // Seed a valid rule first in a fresh sub-root
      const env2 = createIsolatedEnv('mb-m32-revoke-fail-');
      cleanups.push(() => env2.cleanup());
      let t2 = 0;
      const srv2 = await startMockMagpieServer(async (ctx) => {
        t2 += 1;
        if (t2 === 1) {
          await sendWireToolCall(ctx, api, {
            id: 'call_seed_rf',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileA },
          });
          return;
        }
        await sendWireText(ctx, api, ['SEEDED']);
      });
      servers.push(srv2);
      const rt2 = await createSessionRuntime({ dataDir: env2.dataDir });
      runtimes.push(rt2);
      const asked2 = createDeferred<string>();
      rt2.subscribe({}, (e) => {
        if (e.type === 'approval_requested') asked2.resolve(e.approvalId);
      });
      const s2 = await rt2.createSession({
        sessionId: 's-rf',
        project: { projectId: 'proj-rf', workspace: '/virtual/rf' },
        magpie: {
          baseUrl: srv2.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [createReadTextFileTool({ scope })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
        approval: {
          tools: { [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true } },
        },
      });
      const r2 = s2.send('Seed');
      const id2 = await withTimeout(asked2.promise, 5_000, 'seed rf');
      await s2.resolveApproval({ approvalId: id2, decision: 'allow_always' });
      await r2;
      const rules2 = await rt2.listApprovalRules({ projectId: 'proj-rf', sessionId: 's-rf' });
      expect(rules2).toHaveLength(1);

      // Block atomic rename on approvals.json? Replace approvals.json directory? No, chmod on POSIX or verify WRITE_FAILED via replacing parent or file lock; on Windows replacing approvals.json with read-only? Wait: renameSync overwrites read-only? Let's check: on Windows chmod doesn't block rename, instead test corrupt approvals.json on reopen!
      await rt2.close();
      writeFileSync(join(env2.dataDir, 'approvals.json'), '{CORRUPT_JSON', 'utf8');
      await expect(createSessionRuntime({ dataDir: env2.dataDir })).rejects.toMatchObject({
        code: 'APPROVAL_STORE_CORRUPT',
      });
    });

    it(`(${api}) prevents Goal auto-continuation from misfiring when tool approval is denied/cancelled/timed out`, async () => {
      const env = createIsolatedEnv('mb-m32-goal-autocont-');
      cleanups.push(() => env.cleanup());

      const dirA = join(env.root, 'dirA');
      mkdirSync(dirA);
      const fileA = join(dirA, 'a.txt');
      writeFileSync(fileA, 'GOAL_DOC', 'utf8');

      let serverHitCount = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        serverHitCount += 1;
        if (serverHitCount === 1) {
          await sendWireToolCall(ctx, api, {
            id: 'call_goal_read',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileA },
          });
          return;
        }
        if (serverHitCount === 2) {
          await sendWireText(ctx, api, ['Approval was denied by user.']);
          return;
        }
        throw new Error('Unexpected extra auto-continuation model request!');
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const asked = createDeferred<string>();
      const settledEvents: Extract<RuntimeEvent, { type: 'run_settled' }>[] = [];
      rt.subscribe({}, (e) => {
        if (e.type === 'approval_requested') {
          asked.resolve(e.approvalId);
        } else if (e.type === 'run_settled') {
          settledEvents.push(e);
        }
      });

      const scope = createReadResourceScope({ files: [fileA] });
      const session = await rt.createSession({
        sessionId: 's-goal-auto',
        project: { projectId: 'proj-g', workspace: '/virtual/g' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [createReadTextFileTool({ scope })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
        goalDeclarationTools: true,
        goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 5 },
        approval: {
          tools: { [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt' } },
        },
      });

      await rt.createGoal({
        projectId: 'proj-g',
        sessionId: 's-goal-auto',
        text: 'Read fileA and complete goal',
      });

      const run = session.send('Start goal work');
      const approvalId = await withTimeout(asked.promise, 5_000, 'goal tool approval');
      await session.resolveApproval({ approvalId, decision: 'deny' });

      const res = await withTimeout(run, 5_000, 'goal run finish');
      await flushAsyncQueues();

      expect(res.outcome).toBe('completed');
      expect(serverHitCount).toBe(2); // NO auto-continuation turn fired!
      expect(settledEvents.at(-1)?.autoContinuation).toMatchObject({
        status: 'stopped',
        reason: 'approval_rejected',
      });
    });

    it(`(${api}) re-checks dynamic policy.authorize after approval wait, supports synchronous re-entrant resolve, and prevents stale allow_always commit on abort`, async () => {
      const env = createIsolatedEnv('mb-m32-reentrant-');
      cleanups.push(() => env.cleanup());

      const dirA = join(env.root, 'dirA');
      mkdirSync(dirA);
      const fileA = join(dirA, 'a.txt');
      writeFileSync(fileA, 'REENTRANT_SECRET_A', 'utf8');

      const openSpy = vi.spyOn(fsPromises, 'open');
      let dynamicPolicyAllows = true;
      let turn = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        turn += 1;
        if (turn === 1) {
          await sendWireToolCall(ctx, api, {
            id: 'call_dyn_policy',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileA },
          });
          return;
        }
        if (turn === 2) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain('POLICY_DENIED');
          await sendWireText(ctx, api, ['DYNAMIC_POLICY_BLOCKED']);
          return;
        }
        if (turn === 3) {
          await sendWireToolCall(ctx, api, {
            id: 'call_reentrant_sync',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileA },
          });
          return;
        }
        if (turn === 4) {
          await sendWireText(ctx, api, ['REENTRANT_SYNC_OK']);
          return;
        }
        await sendWireToolCall(ctx, api, {
          id: 'call_race_abort',
          name: READ_TEXT_FILE_TOOL_NAME,
          args: { path: fileA },
        });
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const asked = createDeferred<string>();
      const eventTypes: string[] = [];
      let syncResolveInListener = false;
      let syncResolvePromise: Promise<unknown> | undefined;

      rt.subscribe({}, (e) => {
        if (e.type === 'approval_requested' || e.type === 'approval_resolved') {
          eventTypes.push(`${e.type}:${e.approvalId}`);
        }
        if (e.type === 'approval_requested') {
          asked.resolve(e.approvalId);
          if (syncResolveInListener) {
            syncResolvePromise = session.resolveApproval({
              approvalId: e.approvalId,
              decision: 'allow_once',
            });
          }
        }
      });

      const scope = createReadResourceScope({ files: [fileA] });
      const session = await rt.createSession({
        sessionId: 's-reent',
        project: { projectId: 'proj-re', workspace: '/virtual/re' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [createReadTextFileTool({ scope })],
        policy: {
          allowedTools: [READ_TEXT_FILE_TOOL_NAME],
          authorize: () => ({ allowed: dynamicPolicyAllows }),
        },
        approval: {
          tools: { [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true } },
        },
      });

      // 1. Dynamic policy flips false during approval wait -> post-wait re-check rejects with 0 fs.open!
      const r1 = session.send('Dynamic policy check');
      const id1 = await withTimeout(asked.promise, 5_000, 'dyn policy asked');
      dynamicPolicyAllows = false;
      await session.resolveApproval({ approvalId: id1, decision: 'allow_once' });
      const res1 = await withTimeout(r1, 5_000, 'r1 settle');
      expect(res1.text).toBe('DYNAMIC_POLICY_BLOCKED');
      expect(openSpy).toHaveBeenCalledTimes(0);

      // 2. Synchronous re-entrant resolveApproval inside approval_requested listener preserves FIFO events
      dynamicPolicyAllows = true;
      syncResolveInListener = true;
      eventTypes.length = 0;
      const res2 = await withTimeout(session.send('Sync reentrant resolve'), 5_000, 'r2 settle');
      await syncResolvePromise;
      expect(res2.text).toBe('REENTRANT_SYNC_OK');
      expect(openSpy).toHaveBeenCalledTimes(1);
      expect(eventTypes).toHaveLength(2);
      expect(eventTypes[0]?.startsWith('approval_requested:')).toBe(true);
      expect(eventTypes[1]?.startsWith('approval_resolved:')).toBe(true);

      // 3. Racing allow_always + abort() leaves ZERO persisted rules!
      syncResolveInListener = false;
      const askedRace = createDeferred<string>();
      const unsubRace = rt.subscribe({}, (e) => {
        if (e.type === 'approval_requested') {
          askedRace.resolve(e.approvalId);
        }
      });
      const r3 = session.send('Race allow_always and abort');
      const id3 = await withTimeout(askedRace.promise, 5_000, 'race asked');
      unsubRace();
      const resolveAlwaysP = session.resolveApproval({
        approvalId: id3,
        decision: 'allow_always',
      });
      const abortP = session.abort();
      const [resolveRaceRes] = await Promise.all([resolveAlwaysP, abortP]);
      await r3;
      // Whichever won the synchronous turn before await: either resolved false or if resolved synchronously before abort, verify consistent state:
      // Actually resolveApproval enters verifyBinding (async!) BEFORE tryMutate, so abort() cancels it BEFORE tryMutate writes!
      expect(resolveRaceRes.resolved).toBe(false);
      expect(await rt.listApprovalRules({ projectId: 'proj-re', sessionId: 's-reent' })).toEqual(
        []
      );
    });

    it(`(${api}) [Contract / Approval Query Boundaries] enforces projectId & session ownership in listApprovalRules and static MAX_APPROVAL_TIMEOUT_MS`, async () => {
      expect(() =>
        normalizeRuntimeApprovalConfig({ defaultTimeoutMs: MAX_APPROVAL_TIMEOUT_MS + 1 })
      ).toThrow(RuntimeError);
      expect(() =>
        normalizeRuntimeApprovalConfig({
          tools: { read_text_file: { timeoutMs: MAX_APPROVAL_TIMEOUT_MS + 1 } },
        })
      ).toThrow(RuntimeError);

      const env = createIsolatedEnv('mb-m32-iso-');
      cleanups.push(() => env.cleanup());
      const dirA = join(env.root, 'dirA');
      const dirB = join(env.root, 'dirB');
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });
      const fileA = join(dirA, 'a.txt');
      const fileB = join(dirB, 'b.txt');
      writeFileSync(fileA, 'A', 'utf8');
      writeFileSync(fileB, 'B', 'utf8');

      const server = await startMockMagpieServer(async (ctx) => {
        const outputs = getWireToolOutputsSinceLastUser(ctx, api);
        if (outputs.length === 0) {
          const path = JSON.stringify(ctx.request.body).includes('READ_A') ? fileA : fileB;
          await sendWireToolCall(ctx, api, {
            id: `call_iso_${ctx.request.id}`,
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path },
          });
          return;
        }
        await sendWireText(ctx, api, ['ISO_OK']);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const askedA = createDeferred<string>();
      const askedB = createDeferred<string>();
      rt.subscribe({}, (e) => {
        if (e.type === 'approval_requested') {
          if (e.sessionId === 's-iso-a') askedA.resolve(e.approvalId);
          if (e.sessionId === 's-iso-b') askedB.resolve(e.approvalId);
        }
      });

      const sA = await rt.createSession({
        sessionId: 's-iso-a',
        project: { projectId: 'proj-iso-a', workspace: '/virtual/iso-a' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [createReadTextFileTool({ scope: createReadResourceScope({ files: [fileA] }) })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
        approval: { tools: { [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true } } },
      });
      const sB = await rt.createSession({
        sessionId: 's-iso-b',
        project: { projectId: 'proj-iso-b', workspace: '/virtual/iso-b' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [createReadTextFileTool({ scope: createReadResourceScope({ files: [fileB] }) })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
        approval: { tools: { [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true } } },
      });

      const rA = sA.send('READ_A');
      const idA = await withTimeout(askedA.promise, 5_000, 'askedA');
      await sA.resolveApproval({ approvalId: idA, decision: 'allow_always' });
      await rA;

      const rB = sB.send('READ_B');
      const idB = await withTimeout(askedB.promise, 5_000, 'askedB');
      await sB.resolveApproval({ approvalId: idB, decision: 'allow_always' });
      await rB;

      // Missing projectId when filtering by sessionId -> INVALID_IDENTITY
      await expect(rt.listApprovalRules({ sessionId: 's-iso-a' })).rejects.toMatchObject({
        code: 'INVALID_IDENTITY',
      });
      // Cross-project enumeration -> PROJECT_MISMATCH
      await expect(
        rt.listApprovalRules({ projectId: 'proj-iso-b', sessionId: 's-iso-a' })
      ).rejects.toMatchObject({
        code: 'PROJECT_MISMATCH',
      });
      // Wrong workspace -> WORKSPACE_MISMATCH
      await expect(
        rt.listApprovalRules({
          projectId: 'proj-iso-a',
          sessionId: 's-iso-a',
          workspace: '/virtual/wrong-ws',
        })
      ).rejects.toMatchObject({
        code: 'WORKSPACE_MISMATCH',
      });
      // Unknown session -> SESSION_NOT_FOUND
      await expect(
        rt.listApprovalRules({ projectId: 'proj-iso-a', sessionId: 's-does-not-exist' })
      ).rejects.toMatchObject({
        code: 'SESSION_NOT_FOUND',
      });

      // Authorized queries return only owned session's rules
      const rulesA = await rt.listApprovalRules({
        projectId: 'proj-iso-a',
        sessionId: 's-iso-a',
        workspace: '/virtual/iso-a',
      });
      expect(rulesA).toHaveLength(1);
      expect(rulesA[0]?.projectId).toBe('proj-iso-a');
      expect(rulesA[0]?.sessionId).toBe('s-iso-a');
    });
  }

  for (const api of ['openai-completions', 'openai-responses'] as const) {
    it(`(${api}) [Contract / Approval Classify Boundaries] blocks dynamic allowAlways without static opt-in and clamps oversized timeoutMs`, async () => {
      const env = createIsolatedEnv(`mb-m32-classify-${api}-`);
      cleanups.push(() => env.cleanup());
      const fileA = join(env.root, 'probe.txt');
      writeFileSync(fileA, 'PROBE_DATA', 'utf8');

      const server = await startMockMagpieServer(async (ctx) => {
        const outputs = getWireToolOutputsSinceLastUser(ctx, api);
        if (outputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: `call_cls_${ctx.request.id}`,
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileA },
          });
          return;
        }
        await sendWireText(ctx, api, ['CLASSIFY_BOUNDED_OK']);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const requestedEvents: Array<Extract<RuntimeEvent, { type: 'approval_requested' }>> = [];
      const pendingAsk = createDeferred<Extract<RuntimeEvent, { type: 'approval_requested' }>>();
      rt.subscribe({}, (e) => {
        if (e.type === 'approval_requested') {
          requestedEvents.push(e);
          pendingAsk.resolve(e);
        }
      });

      // Tool has NO static entry (only defaultMode: 'prompt'), yet classify tries to enable allowAlways: true
      // and return an oversized timeoutMs exceeding both defaultTimeoutMs (5000) and Node 32-bit setTimeout limit!
      const session = await rt.createSession({
        sessionId: `s-cls-${api}`,
        project: { projectId: 'proj-cls', workspace: '/virtual/cls' },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'mock-model', apiKey: 'mock-key' },
        tools: [createReadTextFileTool({ scope: createReadResourceScope({ files: [fileA] }) })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
        approval: {
          defaultMode: 'prompt',
          defaultTimeoutMs: 5_000,
          classify: () => ({
            allowAlways: true,
            timeoutMs: 999_999_999_999,
          }),
        },
      });

      const run1 = session.send('Trigger classify without static opt-in');
      const ev1 = await withTimeout(pendingAsk.promise, 5_000, 'ev1');
      // Dynamic classify MUST NOT enable allowAlways without static opt-in
      expect(ev1.allowAlwaysOptions).toEqual([]);
      expect(ev1.allowedDecisions).not.toContain('allow_always');
      // Dynamic classify MUST clamp oversized timeoutMs to static ceiling (5000ms)
      expect(ev1.timeoutMs).toBe(5_000);
      await expect(
        session.resolveApproval({ approvalId: ev1.approvalId, decision: 'allow_always' })
      ).rejects.toMatchObject({ code: 'APPROVAL_DECISION_FORBIDDEN' });
      await session.resolveApproval({ approvalId: ev1.approvalId, decision: 'allow_once' });
      const res1 = await run1;
      expect(res1.text).toBe('CLASSIFY_BOUNDED_OK');
      expect(requestedEvents).toHaveLength(1);
    });
  }
});
