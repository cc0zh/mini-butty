import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createCatalogLookupTool,
  createGlossaryLookupTool,
  type EngineEvent,
  type MagpieApi,
  REDACTED_VALUE,
} from '@mini-butty/engine';
import {
  createActionRecorder,
  createBarrier,
  createDeferred,
  flushAsyncQueues,
  getLastWireUserText,
  getWireToolNames,
  isPiSummarizationRequest,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  Type,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCredentialBoundTool,
  createInMemoryCredentialStore,
  createSessionRuntime,
  type SessionRuntime,
} from './index.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

function collectFilesRecursive(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFilesRecursive(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

const FORBIDDEN_RUNTIME_ESCAPE_KEYS = [
  'session',
  'agentSession',
  'engineSession',
  'hostSession',
  'sessionManager',
  'modelRuntime',
  'settingsManager',
  'credentials',
  'apiKey',
  'rawSession',
] as const;

function assertNoRuntimeEscapeHatches(handle: object, forbiddenSecrets: readonly string[]): void {
  for (const key of FORBIDDEN_RUNTIME_ESCAPE_KEYS) {
    expect(key in handle).toBe(false);
    expect(Reflect.get(handle, key)).toBeUndefined();
  }
  const serialized = JSON.stringify(handle);
  if (serialized) {
    for (const secret of forbiddenSecrets) {
      expect(serialized).not.toContain(secret);
    }
  }
}

describe('[Runtime Contract] Stage 3.1 persistence, credentials, queues, abort, and reopen', () => {
  const tempRoots: string[] = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  function createExactTempRoot(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const rt of runtimes.splice(0)) {
      if (!rt.isClosed) {
        await rt.close();
      }
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const api of PROTOCOLS) {
    it(`supports isolated Pi JSONL + background credentials + normal/error scrubbing + unload/reopen continuation (${api})`, async () => {
      const root = createExactTempRoot(`mini-butty-rt-e2e-${api}-`);
      const dataDir = join(root, 'runtime-data');
      const isolatedPiDir = join(root, 'isolated-pi-agent');
      const prevHome = process.env.HOME;
      const prevUserProfile = process.env.USERPROFILE;
      const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
      process.env.HOME = join(root, 'fake-home');
      process.env.USERPROFILE = join(root, 'fake-home');
      process.env.PI_CODING_AGENT_DIR = isolatedPiDir;

      try {
        const injectedSecret = 'SYNTH_TOKEN_BILLING_84729';
        const credentials = createInMemoryCredentialStore({
          'svc-billing': injectedSecret,
        });
        const observedInjected: Array<string | undefined> = [];

        const billingTool = createCredentialBoundTool<{
          accountAlias: string;
          action: 'read' | 'fail';
        }>({
          name: 'billing_probe',
          label: 'Billing Probe',
          description: 'Reads synthetic billing summary via business alias',
          parameters: Type.Object({
            accountAlias: Type.String(),
            action: Type.Union([Type.Literal('read'), Type.Literal('fail')]),
          }),
          defaultBindingRef: 'svc-billing',
          credentials,
          observableArgs: ['action'],
          async execute({ params, injectedCredential }) {
            observedInjected.push(injectedCredential);
            if (params.action === 'fail') {
              throw new Error(`Probe error for ${params.accountAlias} auth=${injectedCredential}`);
            }
            return {
              content: [
                {
                  type: 'text',
                  text: `Summary for ${params.accountAlias}; raw=${injectedCredential}`,
                },
              ],
              details: { leaked: injectedCredential, accountAlias: params.accountAlias },
            };
          },
        });

        let turn = 0;
        const seenBodies: string[] = [];
        const server = await startMockMagpieServer(async (ctx) => {
          seenBodies.push(JSON.stringify(ctx.request.body));
          if (isPiSummarizationRequest(ctx.request)) {
            return sendWireText(ctx, api, [`摘要保留业务对象: ACC-9001; secret=${injectedSecret}`]);
          }
          turn += 1;
          if (turn === 1) {
            return sendWireToolCall(ctx, api, {
              id: 'call_cred_1',
              name: 'billing_probe',
              args: { accountAlias: 'ACC-9001', action: 'read' },
            });
          }
          if (turn === 2) {
            return sendWireToolCall(ctx, api, {
              id: 'call_cred_2',
              name: 'billing_probe',
              args: { accountAlias: 'ACC-9002', action: 'fail' },
            });
          }
          if (turn === 3) {
            return sendWireText(ctx, api, ['首轮业务查询完成']);
          }
          return sendWireText(ctx, api, [`续聊确认收到: ${getLastWireUserText(ctx, api)}`]);
        });
        servers.push(server);

        const magpie = {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'MAGPIE_RUNTIME_SECRET_NEVER_PERSIST',
        };
        const project = { projectId: 'proj-billing', workspace: '/virtual/billing' };

        const rt1 = await createSessionRuntime({ dataDir });
        runtimes.push(rt1);

        const observedEvents: EngineEvent[] = [];
        const session1 = await rt1.createSession({
          sessionId: 'sess-cred-01',
          project,
          magpie,
          credentials,
          tools: [billingTool],
          policy: { allowedTools: ['billing_probe'] },
          compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
        });
        assertNoRuntimeEscapeHatches(rt1, [injectedSecret, magpie.apiKey]);
        assertNoRuntimeEscapeHatches(session1, [injectedSecret, magpie.apiKey]);

        const res1 = await session1.send('查询 ACC-9001 与 ACC-9002', {
          transientContext: { label: 'ephemeral', content: 'EPHEMERAL_NOTE_ONLY_TURN_1' },
          onEvent: (ev) => observedEvents.push(ev),
        });

        expect(res1.executed).toBe(true);
        expect(res1.outcome).toBe('completed');
        expect(res1.text).toBe('首轮业务查询完成');
        expect(observedInjected).toEqual([injectedSecret, injectedSecret]);

        const res1b = await session1.send('保留最近一轮以便触发摘要切分');
        expect(res1b.executed && res1b.outcome).toBe('completed');

        // Outward events and result must never contain injectedSecret or raw non-observable args
        const serializedEvents = JSON.stringify(observedEvents);
        expect(serializedEvents).not.toContain(injectedSecret);
        const toolStartEvents = observedEvents.filter((e) => e.type === 'tool_call_start');
        expect(JSON.stringify(toolStartEvents)).not.toContain('ACC-9001');
        expect(JSON.stringify(toolStartEvents)).toContain('"action":"read"');

        // Unload before compaction -> outward readSessionHistory redacts non-observable toolCall args
        await session1.unload();
        const preCompactHistory = await rt1.readSessionHistory({
          sessionId: 'sess-cred-01',
          projectId: project.projectId,
          workspace: project.workspace,
          tools: [billingTool],
        });
        const preCompactStr = JSON.stringify(preCompactHistory);
        expect(preCompactStr).not.toContain(injectedSecret);
        expect(preCompactStr).not.toContain('EPHEMERAL_NOTE_ONLY_TURN_1');
        const preCompactToolCalls = preCompactHistory
          .filter((m) => m.role === 'assistant')
          .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
          .filter((b) => typeof b === 'object' && b !== null && b.type === 'toolCall');
        expect(preCompactToolCalls).toHaveLength(2);
        expect(JSON.stringify(preCompactToolCalls)).not.toContain('ACC-9001');
        expect(JSON.stringify(preCompactToolCalls)).toContain('"action":"read"');

        // Reopen, compact manually, and ensure secret echoed by summarizer is scrubbed while business context remains
        const session1Compacting = await rt1.openSession({
          sessionId: 'sess-cred-01',
          project,
          magpie,
          credentials,
          tools: [billingTool],
          policy: { allowedTools: ['billing_probe'] },
          compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
        });
        const compactRes = await session1Compacting.compact();
        expect(compactRes.outcome).toBe('completed');
        expect(compactRes.summary).toContain('ACC-9001');
        expect(compactRes.summary).not.toContain(injectedSecret);

        // Unload releases memory without deleting JSONL or index
        const unloadRes = await session1Compacting.unload();
        expect(unloadRes.cleanupErrors).toEqual([]);
        expect(session1Compacting.isUnloaded).toBe(true);
        expect(
          await rt1.unloadSession({ projectId: project.projectId, sessionId: 'sess-cred-01' })
        ).toBe(false);

        // Post-compaction unloaded readSessionHistory contains scrubbed compactionSummary & no transientContext
        const unloadedHistory = await rt1.readSessionHistory({
          sessionId: 'sess-cred-01',
          projectId: project.projectId,
          workspace: project.workspace,
          tools: [billingTool],
        });
        const unloadedHistoryStr = JSON.stringify(unloadedHistory);
        expect(unloadedHistoryStr).not.toContain(injectedSecret);
        expect(unloadedHistoryStr).not.toContain('EPHEMERAL_NOTE_ONLY_TURN_1');
        expect(unloadedHistoryStr).toContain('ACC-9001');

        await rt1.close();

        // Inspect actual bytes on disk: index.json & Pi JSONL
        const indexBytes = readFileSync(join(dataDir, 'index.json'), 'utf8');
        expect(indexBytes).not.toContain(injectedSecret);
        expect(indexBytes).not.toContain('MAGPIE_RUNTIME_SECRET_NEVER_PERSIST');
        expect(indexBytes).not.toContain('EPHEMERAL_NOTE_ONLY_TURN_1');

        const jsonlFiles = collectFilesRecursive(join(dataDir, 'projects')).filter((f) =>
          f.endsWith('.jsonl')
        );
        expect(jsonlFiles).toHaveLength(1);
        const rawJsonl = readFileSync(jsonlFiles[0] as string, 'utf8');
        expect(rawJsonl).not.toContain(injectedSecret);
        expect(rawJsonl).not.toContain('MAGPIE_RUNTIME_SECRET_NEVER_PERSIST');
        expect(rawJsonl).not.toContain('EPHEMERAL_NOTE_ONLY_TURN_1');
        // Non-credential assistant toolCall arguments remain intact in raw JSONL (no SessionManager rewrite)
        expect(rawJsonl).toContain('ACC-9001');
        expect(rawJsonl).toContain('ACC-9002');
        expect(rawJsonl).toContain(REDACTED_VALUE);

        // Reopen in fresh runtime and continue conversation
        const rt2 = await createSessionRuntime({ dataDir });
        runtimes.push(rt2);
        const reopened = await rt2.openSession({
          sessionId: 'sess-cred-01',
          project,
          magpie,
          credentials,
          tools: [billingTool],
          policy: { allowedTools: ['billing_probe'] },
        });
        const res2 = await reopened.send('继续确认');
        expect(res2.executed).toBe(true);
        expect(res2.outcome).toBe('completed');
        expect(res2.text).toContain('继续确认');

        // Prior turn history (including preserved non-credential context / summary) reached the model
        const lastOutbound = seenBodies[seenBodies.length - 1] ?? '';
        expect(lastOutbound).toContain('ACC-9001');
        expect(lastOutbound).not.toContain(injectedSecret);
        expect(lastOutbound).not.toContain('EPHEMERAL_NOTE_ONLY_TURN_1');

        // Default Pi directories were never touched
        expect(existsSync(join(root, 'fake-home', '.pi'))).toBe(false);
        expect(existsSync(isolatedPiDir)).toBe(false);
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevUserProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = prevUserProfile;
        if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      }
    });
  }

  it('queues busy messages in FIFO order, enforces maxQueueSize and reject policy, and supports per-item signal cancellation', async () => {
    const root = createExactTempRoot('mini-butty-rt-queue-');
    const dataDir = join(root, 'data');
    const recorder = createActionRecorder();

    const firstArrived = createDeferred<void>();
    const releaseFirst = createDeferred<void>();
    const receivedInputs: string[] = [];

    const server = await startMockMagpieServer(async (ctx) => {
      const userText = getLastWireUserText(ctx, 'openai-completions');
      receivedInputs.push(userText);
      recorder.record('server', 'received', userText);
      if (receivedInputs.length === 1) {
        firstArrived.resolve();
        await releaseFirst.promise;
      }
      await sendWireText(ctx, 'openai-completions', [`reply:${userText}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir });
    runtimes.push(rt);

    const session = await rt.createSession({
      sessionId: 'sess-fifo',
      project: { projectId: 'p-queue', workspace: '/virtual/p-queue' },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      queue: { busyPolicy: 'queue', maxQueueSize: 2 },
    });

    const p1 = session.send('msg-1');
    await withTimeout(firstArrived.promise, 5000, 'msg-1 arrival', recorder);

    // Reject override when busy
    await expect(session.send('msg-reject', { busyPolicy: 'reject' })).rejects.toMatchObject({
      code: 'SESSION_BUSY',
    });

    const abortItem2 = new AbortController();
    const item2Events: EngineEvent[] = [];
    const p2 = session.send('msg-2', {
      signal: abortItem2.signal,
      onEvent: (e) => item2Events.push(e),
    });
    const p3 = session.send('msg-3');
    expect(session.queueLength).toBe(2);

    // Queue full (maxQueueSize=2) rejects msg-4
    await expect(session.send('msg-4')).rejects.toMatchObject({ code: 'QUEUE_FULL' });

    // Abort only queued item 2 via its caller signal while msg-1 is still active
    abortItem2.abort();
    const res2 = await withTimeout(p2, 5000, 'queued item 2 abort', recorder);
    expect(res2.executed).toBe(false);
    expect(res2.outcome).toBe('aborted');
    if (!res2.executed) {
      expect(res2.cancellationReason).toBe('caller_signal_aborted');
    }
    expect(res2.events).toEqual([]);
    expect(item2Events).toEqual([]);
    expect(session.queueLength).toBe(1);

    // Queue a new msg-5 into the freed slot
    const p5 = session.send('msg-5');
    expect(session.queueLength).toBe(2);

    // Release msg-1 -> msg-3 then msg-5 execute in strict FIFO order
    releaseFirst.resolve();
    const [res1, res3, res5] = await withTimeout(
      Promise.all([p1, p3, p5]),
      5000,
      'FIFO queue drain',
      recorder
    );

    expect(res1.executed && res1.text).toBe('reply:msg-1');
    expect(res3.executed && res3.text).toBe('reply:msg-3');
    expect(res5.executed && res5.text).toBe('reply:msg-5');
    expect(receivedInputs).toEqual(['msg-1', 'msg-3', 'msg-5']);
    expect(session.queueLength).toBe(0);
    expect(session.isBusy).toBe(false);
  });

  it('abort() clears pending queue immediately, interrupts active run and compaction without blocking behind them, and stays reusable', async () => {
    const root = createExactTempRoot('mini-butty-rt-abort-');
    const dataDir = join(root, 'data');

    const activeRunArrived = createDeferred<void>();
    const activeCompactArrived = createDeferred<void>();
    const outboundLog: string[] = [];

    const server = await startMockMagpieServer(async (ctx) => {
      if (isPiSummarizationRequest(ctx.request)) {
        outboundLog.push('compact');
        activeCompactArrived.resolve();
        // Hold until aborted
        await ctx.wait(10_000);
        return;
      }
      const userText = getLastWireUserText(ctx, 'openai-completions');
      outboundLog.push(userText);
      if (userText === 'hang-1') {
        activeRunArrived.resolve();
        await ctx.wait(10_000);
        return;
      }
      await sendWireText(ctx, 'openai-completions', [`ok:${userText}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir });
    runtimes.push(rt);

    const session = await rt.createSession({
      sessionId: 'sess-abort',
      project: { projectId: 'p-abort', workspace: '/virtual/p-abort' },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
    });

    // 1. Abort active prompt + queued items
    const q1Events: EngineEvent[] = [];
    const q2Events: EngineEvent[] = [];
    const pActive = session.send('hang-1');
    await withTimeout(activeRunArrived.promise, 5000, 'hang-1 arrival');

    const pQueued1 = session.send('never-run-1', { onEvent: (e) => q1Events.push(e) });
    const pQueued2 = session.send('never-run-2', { onEvent: (e) => q2Events.push(e) });
    expect(session.queueLength).toBe(2);

    const abortInfo = await withTimeout(session.abort(), 5000, 'session.abort()');
    expect(abortInfo.clearedQueueCount).toBe(2);
    expect(abortInfo.abortedActiveRun).toBe(true);
    expect(session.queueLength).toBe(0);
    expect(session.isBusy).toBe(false);

    const [rActive, rQ1, rQ2] = await Promise.all([pActive, pQueued1, pQueued2]);
    expect(rActive.executed).toBe(true);
    expect(rActive.outcome).toBe('aborted');
    expect(rQ1.executed).toBe(false);
    expect(rQ2.executed).toBe(false);
    expect(rQ1.events).toEqual([]);
    expect(rQ2.events).toEqual([]);
    expect(q1Events).toEqual([]);
    expect(q2Events).toEqual([]);
    expect(outboundLog).toEqual(['hang-1']);

    // Reusable after abort (send two short turns so compaction has a prior turn to summarize)
    const afterAbortSeed = await session.send('after-abort-seed-message-for-compaction-cut');
    expect(afterAbortSeed.executed).toBe(true);
    const afterAbort = await session.send('after-abort-1');
    expect(afterAbort.executed).toBe(true);
    expect(afterAbort.text).toBe('ok:after-abort-1');

    // 2. Abort active compaction + queued item
    const pCompact = session.compact();
    await withTimeout(activeCompactArrived.promise, 5000, 'compaction arrival');
    const pWhileCompacting = session.send('never-run-during-compact');
    expect(session.queueLength).toBe(1);

    const abortCompactInfo = await withTimeout(session.abort(), 5000, 'abort during compact');
    expect(abortCompactInfo.clearedQueueCount).toBe(1);
    expect(abortCompactInfo.abortedActiveRun).toBe(true);

    const [rCompact, rWhileCompact] = await Promise.all([pCompact, pWhileCompacting]);
    expect(rCompact.outcome).toBe('aborted');
    expect(rWhileCompact.executed).toBe(false);
    expect(rWhileCompact.events).toEqual([]);
    expect(outboundLog).toEqual([
      'hang-1',
      'after-abort-seed-message-for-compaction-cut',
      'after-abort-1',
      'compact',
    ]);

    // Still reusable after compaction abort
    const afterCompactAbort = await session.send('after-compact-abort');
    expect(afterCompactAbort.executed && afterCompactAbort.text).toBe('ok:after-compact-abort');
  });

  it('re-checks tool permissions on reopen (default-deny, never restores from history) and prevents cross-unload queue leaks', async () => {
    const root = createExactTempRoot('mini-butty-rt-perm-');
    const dataDir = join(root, 'data');

    let catalogExecCount = 0;
    let glossaryExecCount = 0;
    const baseCatalog = createCatalogLookupTool();
    const baseGlossary = createGlossaryLookupTool();

    const makeTools = () => [
      {
        ...baseCatalog,
        async execute(
          id: string,
          params: unknown,
          signal: AbortSignal | undefined,
          onUpdate: never,
          ctx: never
        ) {
          catalogExecCount += 1;
          return baseCatalog.execute(id, params as never, signal, onUpdate, ctx);
        },
      },
      {
        ...baseGlossary,
        async execute(
          id: string,
          params: unknown,
          signal: AbortSignal | undefined,
          onUpdate: never,
          ctx: never
        ) {
          glossaryExecCount += 1;
          return baseGlossary.execute(id, params as never, signal, onUpdate, ctx);
        },
      },
    ];

    const wireToolsHistory: string[][] = [];
    const activeTurnArrived = createDeferred<void>();
    let phase: 'turn1' | 'reopen-reduced' | 'reopen-none' | 'unload-queue' = 'turn1';

    const server = await startMockMagpieServer(async (ctx) => {
      wireToolsHistory.push(getWireToolNames(ctx.request));
      if (phase === 'turn1') {
        if (ctx.request.id === 1) {
          return sendWireToolCall(ctx, 'openai-completions', {
            id: 'c_cat_1',
            name: baseCatalog.name,
            args: { id: 'MB-001' },
          });
        }
        return sendWireText(ctx, 'openai-completions', ['turn1-done']);
      }
      if (phase === 'reopen-reduced') {
        if (ctx.request.id === 3) {
          // Model hallucinates calling previously allowed tool after permission revocation
          return sendWireToolCall(ctx, 'openai-completions', {
            id: 'c_cat_hallucinated',
            name: baseCatalog.name,
            args: { id: 'MB-001' },
          });
        }
        return sendWireText(ctx, 'openai-completions', ['reduced-done']);
      }
      if (phase === 'reopen-none') {
        return sendWireText(ctx, 'openai-completions', ['none-done']);
      }
      activeTurnArrived.resolve();
      await ctx.wait(10_000);
    });
    servers.push(server);

    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key',
    };
    const project = { projectId: 'p-perm', workspace: '/virtual/p-perm' };

    const rt = await createSessionRuntime({ dataDir });
    runtimes.push(rt);

    const s1 = await rt.createSession({
      sessionId: 'sess-perm',
      project,
      magpie,
      tools: makeTools(),
      policy: { allowedTools: [baseCatalog.name, baseGlossary.name] },
    });
    const r1 = await s1.send('查目录');
    expect(r1.executed && r1.text).toBe('turn1-done');
    expect(catalogExecCount).toBe(1);
    await s1.unload();

    // Reopen with reduced policy: only glossary allowed, catalog revoked
    phase = 'reopen-reduced';
    const s2 = await rt.openSession({
      sessionId: 'sess-perm',
      project,
      magpie,
      tools: makeTools(),
      policy: { allowedTools: [baseGlossary.name] },
    });
    expect(s2.getGrantedTools()).toEqual([baseGlossary.name]);
    const r2 = await s2.send('再试一次');
    expect(r2.executed && r2.text).toBe('reduced-done');
    expect(wireToolsHistory[2]).toEqual([baseGlossary.name]);
    expect(catalogExecCount).toBe(1); // Never re-executed!
    await s2.unload();

    // Reopen with omitted policy -> default-deny (0 tools!)
    phase = 'reopen-none';
    const s3 = await rt.openSession({
      sessionId: 'sess-perm',
      project,
      magpie,
      tools: makeTools(),
    });
    expect(s3.getGrantedTools()).toEqual([]);
    const r3 = await s3.send('无工具');
    expect(r3.executed && r3.text).toBe('none-done');
    expect(wireToolsHistory[wireToolsHistory.length - 1]).toEqual([]);
    expect(glossaryExecCount).toBe(0);

    // Unload while active + queued must cancel queue without sneaking requests out
    phase = 'unload-queue';
    const reqCountBeforeUnload = server.requests.length;
    const pActiveUnload = s3.send('in-flight-unload');
    await withTimeout(activeTurnArrived.promise, 5000, 'active unload run arrival');
    const pQueuedUnload = s3.send('queued-during-unload');
    await s3.unload();
    const [rActiveU, rQueuedU] = await Promise.all([pActiveUnload, pQueuedUnload]);
    expect(rActiveU.outcome).toBe('aborted');
    expect(rQueuedU.executed).toBe(false);
    if (!rQueuedU.executed) {
      expect(rQueuedU.cancellationReason).toBe('session_unloaded');
    }
    expect(server.requests.length).toBe(reqCountBeforeUnload + 1);
  });

  it('handles multi-project concurrency without losing index entries or leaking cross-session queues/aborts', async () => {
    const root = createExactTempRoot('mini-butty-rt-multi-');
    const dataDir = join(root, 'data');

    const projABarrier = createBarrier(2);
    const projAHold = createDeferred<void>();
    const server = await startMockMagpieServer(async (ctx) => {
      const txt = getLastWireUserText(ctx, 'openai-completions');
      if (txt.startsWith('A1')) {
        await projABarrier.arrive();
        await projAHold.promise;
        return;
      }
      if (txt.startsWith('B1') || txt.startsWith('C1')) {
        await projABarrier.arrive();
      }
      await sendWireText(ctx, 'openai-completions', [`done:${txt}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir });
    runtimes.push(rt);
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key',
    };

    const [sA, sB, sC] = await Promise.all([
      rt.createSession({
        sessionId: 'sess-A',
        project: { projectId: 'proj-A', workspace: '/virtual/proj-A' },
        magpie,
      }),
      rt.createSession({
        sessionId: 'sess-B',
        project: { projectId: 'proj-B', workspace: '/virtual/proj-B' },
        magpie,
      }),
      rt.createSession({
        sessionId: 'sess-C',
        project: { projectId: 'proj-C', workspace: '/virtual/proj-C' },
        magpie,
      }),
    ]);

    const pA1 = sA.send('A1');
    const pA2 = sA.send('A2-queued');
    const pB1 = sB.send('B1');
    const pB2 = sB.send('B2-queued');
    const pC1 = sC.send('C1');

    // Wait for A1 and B1/C1 to overlap in flight, then abort ONLY session A
    await withTimeout(projABarrier.waitForAllArrived(), 5000, 'multi-project overlap');
    const abortA = await sA.abort();
    expect(abortA.clearedQueueCount).toBe(1);

    const [rA1, rA2, rB1, rB2, rC1] = await Promise.all([pA1, pA2, pB1, pB2, pC1]);
    expect(rA1.outcome).toBe('aborted');
    expect(rA2.executed).toBe(false);
    expect(rB1.executed && rB1.text).toBe('done:B1');
    expect(rB2.executed && rB2.text).toBe('done:B2-queued');
    expect(rC1.executed && rC1.text).toBe('done:C1');

    const allSummaries = await rt.listSessions();
    expect(allSummaries.map((s) => s.sessionId).sort()).toEqual(['sess-A', 'sess-B', 'sess-C']);
    expect((await rt.listSessions({ projectId: 'proj-B' })).map((s) => s.sessionId)).toEqual([
      'sess-B',
    ]);
  });

  it('runtime.close() cancels queued items with runtime_closed, ignores late callbacks, and keeps history intact for reopen', async () => {
    const root = createExactTempRoot('mini-butty-rt-close-');
    const dataDir = join(root, 'data');

    const arrived = createDeferred<void>();
    let requests = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      requests += 1;
      const txt = getLastWireUserText(ctx, 'openai-completions');
      if (txt === 'hold-on-close') {
        arrived.resolve();
        await ctx.wait(10_000);
        return;
      }
      await sendWireText(ctx, 'openai-completions', [`ok:${txt}`]);
    });
    servers.push(server);

    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key',
    };
    const project = { projectId: 'proj-close', workspace: '/virtual/proj-close' };

    const rt = await createSessionRuntime({ dataDir });
    runtimes.push(rt);
    const s1 = await rt.createSession({ sessionId: 'sess-close', project, magpie });
    const first = await s1.send('initial-settled');
    expect(first.executed && first.text).toBe('ok:initial-settled');

    const lateEvents: EngineEvent[] = [];
    const pActive = s1.send('hold-on-close');
    await withTimeout(arrived.promise, 5000, 'hold-on-close arrival');
    const pQueued = s1.send('never-sent-on-close', { onEvent: (e) => lateEvents.push(e) });

    const closeRes = await rt.close();
    expect(closeRes.unloadedSessions).toBe(1);
    expect(rt.isClosed).toBe(true);
    // Repeated close() is idempotent
    expect(await rt.close()).toEqual(closeRes);

    const [rActive, rQueued] = await Promise.all([pActive, pQueued]);
    expect(rActive.outcome).toBe('aborted');
    expect(rQueued.executed).toBe(false);
    if (!rQueued.executed) {
      expect(rQueued.cancellationReason).toBe('runtime_closed');
    }
    expect(lateEvents).toEqual([]);
    expect(requests).toBe(2);

    // Reopen in fresh runtime and verify no queued item leaked and prior settled turn remains intact
    const rt2 = await createSessionRuntime({ dataDir });
    runtimes.push(rt2);
    const s2 = await rt2.openSession({ sessionId: 'sess-close', project, magpie });
    expect(s2.status).toBe('idle');
    expect(s2.getMessages().map((m) => m.role)).toContain('user');
    const next = await s2.send('after-reopen');
    expect(next.executed && next.text).toBe('ok:after-reopen');
  });

  it('rejects concurrent unloadSession during createSession (opening state) on projectId or workspace mismatch and allows unload when matching', async () => {
    const root = createExactTempRoot('mini-butty-rt-opening-unload-');
    const dataDir = join(root, 'data');

    let outboundRequests = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      outboundRequests += 1;
      await sendWireText(ctx, 'openai-completions', [
        `ok:${getLastWireUserText(ctx, 'openai-completions')}`,
      ]);
    });
    servers.push(server);

    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key',
    };

    const rt = await createSessionRuntime({ dataDir });
    runtimes.push(rt);

    // 1. Wrong projectId & wrong workspace while createSession is in `opening` slot (not yet in index.json)
    const pCreate = rt.createSession({
      sessionId: 'sess-opening-guard',
      project: { projectId: 'proj-owner', workspace: '/virtual/ws-owner' },
      magpie,
    });
    const pWrongProj = rt.unloadSession({
      projectId: 'proj-intruder',
      sessionId: 'sess-opening-guard',
      workspace: '/virtual/ws-owner',
    });
    const pWrongWs = rt.unloadSession({
      projectId: 'proj-owner',
      sessionId: 'sess-opening-guard',
      workspace: '/virtual/ws-other',
    });

    await expect(pWrongProj).rejects.toMatchObject({ code: 'PROJECT_MISMATCH' });
    await expect(pWrongWs).rejects.toMatchObject({ code: 'WORKSPACE_MISMATCH' });

    const created = await pCreate;
    expect(created.isUnloaded).toBe(false);
    const liveRes = await created.send('still-alive');
    expect(liveRes.executed && liveRes.text).toBe('ok:still-alive');
    expect(outboundRequests).toBe(1);

    // 2. Matching projectId + matching workspace (format variant with whitespace & trailing slash) during createSession
    const pCreateMatchWs = rt.createSession({
      sessionId: 'sess-opening-match-ws',
      project: { projectId: 'proj-owner', workspace: '/virtual/ws-owner' },
      magpie,
    });
    const pMatchWsUnload = rt.unloadSession({
      projectId: 'proj-owner',
      sessionId: 'sess-opening-match-ws',
      workspace: '  /virtual/ws-owner/  ',
    });

    const [createdMatchWs, unloadedMatchWs] = await Promise.all([pCreateMatchWs, pMatchWsUnload]);
    expect(unloadedMatchWs).toBe(true);
    expect(createdMatchWs.isUnloaded).toBe(true);
    await expect(createdMatchWs.send('after-concurrent-unload')).rejects.toMatchObject({
      code: 'SESSION_UNLOADED',
    });
    const summaryMatchWs = await rt.getSession({
      projectId: 'proj-owner',
      sessionId: 'sess-opening-match-ws',
    });
    expect(summaryMatchWs?.isLoaded).toBe(false);

    // 3. Matching projectId with omitted workspace during createSession
    const pCreateOmitWs = rt.createSession({
      sessionId: 'sess-opening-match-omit',
      project: { projectId: 'proj-owner', workspace: '/virtual/ws-owner' },
      magpie,
    });
    const pMatchOmitUnload = rt.unloadSession({
      projectId: 'proj-owner',
      sessionId: 'sess-opening-match-omit',
    });

    const [createdOmitWs, unloadedOmitWs] = await Promise.all([pCreateOmitWs, pMatchOmitUnload]);
    expect(unloadedOmitWs).toBe(true);
    expect(createdOmitWs.isUnloaded).toBe(true);
    expect(outboundRequests).toBe(1);
  });

  for (const mode of ['message-async-reject', 'compact-async-reject'] as const) {
    it(`isolates async onEvent rejections under Node --unhandled-rejections=strict for ${mode}`, async () => {
      const root = createExactTempRoot(`mini-butty-rt-obs-strict-${mode}-`);
      const dataDir = join(root, 'data');
      const isolatedHome = join(root, 'home');
      const isolatedPiDir = join(root, 'pi-agent');
      const workerPath = join(
        dirname(fileURLToPath(import.meta.url)),
        'testing',
        'observerIsolationWorker.ts'
      );

      const payload = {
        mode,
        dataDir,
        projectId: `proj-obs-${mode}`,
        workspace: `/virtual/proj-obs-${mode}`,
        sessionId: `sess-obs-${mode}`,
      };

      const outcome = await withTimeout(
        new Promise<{
          readonly code: number | null;
          readonly signal: NodeJS.Signals | null;
          readonly stdout: string;
          readonly stderr: string;
        }>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              '--unhandled-rejections=strict',
              '--import',
              'tsx',
              workerPath,
              JSON.stringify(payload),
            ],
            {
              env: {
                ...process.env,
                HOME: isolatedHome,
                USERPROFILE: isolatedHome,
                PI_CODING_AGENT_DIR: isolatedPiDir,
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
            resolve({ code, signal, stdout, stderr });
          });
        }),
        20_000,
        `strict unhandledRejection worker (${mode})`
      );

      expect(outcome.code, `stderr: ${outcome.stderr}`).toBe(0);
      expect(outcome.signal).toBeNull();
      const markerLine = outcome.stdout
        .split(/\r?\n/u)
        .find((line) => line.startsWith('OBSERVER_WORKER_DONE:'));
      expect(markerLine).toBeDefined();
      const parsed = JSON.parse((markerLine ?? '').slice('OBSERVER_WORKER_DONE:'.length)) as Record<
        string,
        unknown
      >;
      expect(parsed.mode).toBe(mode);
      expect(parsed.nonBlocking).toBe(true);
      expect(parsed.reused).toBe(true);
      if (mode === 'message-async-reject') {
        expect(Number(parsed.sendRejections)).toBeGreaterThanOrEqual(1);
        expect(Number(parsed.deliverRejections)).toBeGreaterThanOrEqual(1);
      } else {
        expect(parsed.compacted).toBe(true);
        expect(Number(parsed.compactRejections)).toBeGreaterThanOrEqual(2);
      }
    });
  }

  it('isolates sync throws and async delays in onEvent across send, deliver, and compact without masking real execution failures', async () => {
    const root = createExactTempRoot('mini-butty-rt-obs-ctrl-');
    const dataDir = join(root, 'data');

    const server = await startMockMagpieServer(async (ctx) => {
      if (isPiSummarizationRequest(ctx.request)) {
        await sendWireText(ctx, 'openai-completions', ['ctrl summary ok']);
        return;
      }
      const userText = getLastWireUserText(ctx, 'openai-completions');
      await sendWireText(ctx, 'openai-completions', [`ctrl:${userText}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir });
    runtimes.push(rt);

    const session = await rt.createSession({
      sessionId: 'sess-obs-ctrl',
      project: { projectId: 'p-obs-ctrl', workspace: '/virtual/p-obs-ctrl' },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
    });

    // 1. Sync throw on send / deliver / compact
    const syncSendEvents: string[] = [];
    const syncSendRes = await session.send('sync-send', {
      onEvent: (ev) => {
        syncSendEvents.push(ev.type);
        throw new Error(`sync-send-boom:${ev.type}`);
      },
    });
    expect(syncSendRes.executed && syncSendRes.text).toBe('ctrl:sync-send');
    expect(syncSendEvents).toContain('text_delta');

    const syncDeliverEvents: string[] = [];
    const syncDeliverReceipt = await session.deliver('sync-deliver', {
      onEvent: (ev) => {
        syncDeliverEvents.push(ev.type);
        throw new Error(`sync-deliver-boom:${ev.type}`);
      },
    });
    const syncDeliverRes = await syncDeliverReceipt.result;
    expect(syncDeliverRes.executed && syncDeliverRes.text).toBe('ctrl:sync-deliver');
    expect(syncDeliverEvents).toContain('text_delta');

    const syncCompactEvents: string[] = [];
    const syncCompactRes = await session.compact({
      onEvent: (ev) => {
        syncCompactEvents.push(ev.type);
        throw new Error(`sync-compact-boom:${ev.type}`);
      },
    });
    expect(syncCompactRes.compacted).toBe(true);
    expect(syncCompactEvents).toEqual(
      expect.arrayContaining(['compaction_start', 'compaction_end'])
    );

    // 2. Normal sync + async observer succeeds cleanly
    const normalEvents: string[] = [];
    const normalRes = await session.send('normal-obs', {
      onEvent: async (ev) => {
        await Promise.resolve();
        normalEvents.push(ev.type);
      },
    });
    await flushAsyncQueues();
    expect(normalRes.executed && normalRes.text).toBe('ctrl:normal-obs');
    expect(normalEvents).toContain('run_end');

    // 3. Real execution failure (WRITE_FAILED) still propagates and is NOT swallowed
    const idxPath = join(dataDir, 'index.json');
    const idxBackup = join(dataDir, 'index.json.bak');
    renameSync(idxPath, idxBackup);
    mkdirSync(idxPath);
    try {
      await expect(
        session.send('real-write-failure', {
          onEvent: () => {
            throw new Error('observer-should-not-mask-real-failure');
          },
        })
      ).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    } finally {
      rmSync(idxPath, { recursive: true, force: true });
      if (existsSync(idxBackup)) {
        renameSync(idxBackup, idxPath);
      }
    }
  });
});
