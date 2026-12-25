import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostToolDefinition, MagpieApi } from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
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
  type PersistedSessionRecord,
  type SessionRuntime,
} from './index.js';
import {
  createDeferredSignal,
  extractActiveRunInfo,
  type SessionLifecycleState,
} from './lifecycle.js';
import { buildOpeningSessionSummary, toSessionSummary } from './reconcile.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

function makeMockRecord(overrides?: Partial<PersistedSessionRecord>): PersistedSessionRecord {
  return {
    sessionId: 'sess-unit-01',
    projectId: 'proj-unit',
    workspace: '/virtual/unit',
    projectDirKey: 'proj-unit_000000000000',
    sessionDir: 'projects/proj-unit_000000000000/sessions',
    sessionFile: 'projects/proj-unit_000000000000/sessions/t_sess-unit-01.jsonl',
    transcriptCreated: false,
    status: 'idle',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    ...overrides,
  };
}

describe('[Module Unit] Stage 3.2.2-A live query projection, phases, and nullability', () => {
  it('extracts activeRun only for running/aborting and omits deliveryId for manual compaction', () => {
    const fakeHost = {} as never;
    const baseActive = {
      runId: 'run-1',
      startedAt: '2026-12-25T01:00:00.000Z',
      hostInstance: fakeHost,
      abortController: new AbortController(),
      hostFinished: createDeferredSignal<void>(),
      done: createDeferredSignal<void>(),
    };

    const states: readonly SessionLifecycleState[] = [
      { phase: 'idle' },
      {
        phase: 'interrupted',
        info: {
          status: 'interrupted',
          reason: 'unsettled_run',
          detectedAt: '2026-12-25T01:00:00.000Z',
          unpairedToolCalls: [],
          warning: 'warn',
          requiresExplicitHandling: true,
        },
      },
      {
        phase: 'resolving',
        resolving: {
          strategy: 'acknowledge',
          previousInfo: {
            status: 'interrupted',
            reason: 'unsettled_run',
            detectedAt: '2026-12-25T01:00:00.000Z',
            unpairedToolCalls: [],
            warning: 'warn',
            requiresExplicitHandling: true,
          },
          abortController: new AbortController(),
          done: createDeferredSignal<void>(),
        },
      },
      { phase: 'unloading', promise: Promise.resolve({ cleanupErrors: [] }) },
      { phase: 'unloaded' },
    ];

    for (const s of states) {
      expect(extractActiveRunInfo(s)).toBeUndefined();
    }

    const promptRun = extractActiveRunInfo({
      phase: 'running',
      active: { ...baseActive, kind: 'prompt', deliveryId: 'deliv-1' },
    });
    expect(promptRun).toEqual({
      runId: 'run-1',
      kind: 'prompt',
      startedAt: '2026-12-25T01:00:00.000Z',
      deliveryId: 'deliv-1',
    });

    const abortingCompact = extractActiveRunInfo({
      phase: 'aborting',
      active: { ...baseActive, kind: 'compact' },
    });
    expect(abortingCompact).toEqual({
      runId: 'run-1',
      kind: 'compact',
      startedAt: '2026-12-25T01:00:00.000Z',
    });
    expect(abortingCompact && 'deliveryId' in abortingCompact).toBe(false);
  });

  it('maps unloaded, opening, unknown, and live overlay states with cloned interruption', () => {
    const recIdle = makeMockRecord({ status: 'idle' });
    const unloadedIdle = toSessionSummary(recIdle, false);
    expect(unloadedIdle.isLoaded).toBe(false);
    expect(unloadedIdle.phase).toBe('unloaded');
    expect(unloadedIdle.isBusy).toBe(false);
    expect(unloadedIdle.queueLength).toBe(0);
    expect('activeRun' in unloadedIdle).toBe(false);

    const recInFlight = makeMockRecord({ status: 'in_flight' });
    const unreconciledUnloaded = toSessionSummary(recInFlight, false);
    expect(unreconciledUnloaded.phase).toBe('unknown');
    expect(unreconciledUnloaded.isLoaded).toBe(false);

    const openingSummary = buildOpeningSessionSummary({
      sessionId: 'sess-open',
      projectId: 'proj-open',
      workspace: '/virtual/open',
      startedAt: '2026-12-25T02:00:00.000Z',
    });
    expect(openingSummary).toEqual({
      sessionId: 'sess-open',
      projectId: 'proj-open',
      workspace: '/virtual/open',
      status: 'idle',
      transcriptCreated: false,
      isLoaded: false,
      phase: 'opening',
      isBusy: false,
      queueLength: 0,
      createdAt: '2026-12-25T02:00:00.000Z',
      updatedAt: '2026-12-25T02:00:00.000Z',
    });

    const recInterrupted = makeMockRecord({
      status: 'interrupted',
      interruption: {
        status: 'interrupted',
        reason: 'unpaired_tool_call',
        detectedAt: '2026-12-25T02:00:00.000Z',
        unpairedToolCalls: [{ toolCallId: 'tc-1', toolName: 'probe' }],
        warning: 'warn',
        requiresExplicitHandling: true,
      },
    });
    const summaryInterrupted = toSessionSummary(recInterrupted, false);
    expect(summaryInterrupted.status).toBe('interrupted');
    expect(summaryInterrupted.phase).toBe('unloaded');
    summaryInterrupted.interruption?.unpairedToolCalls &&
      (summaryInterrupted.interruption.unpairedToolCalls as unknown[]).push({
        toolCallId: 'tamper',
        toolName: 'tamper',
      });
    expect(recInterrupted.interruption?.unpairedToolCalls).toHaveLength(1);
  });
});

describe('[Runtime Contract] Stage 3.2.2-A live read-only session & queue queries', () => {
  const tempRoots: string[] = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  function createIsolatedEnv(prefix: string) {
    const root = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(root);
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
      restoreEnv: () => {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevUserProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = prevUserProfile;
        if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      },
    };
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

  it('handles empty runtime, unloaded/restarted sessions, zero implicit loads/writes, and privacy redaction', async () => {
    const env = createIsolatedEnv('mini-butty-322a-empty-');
    try {
      let outboundRequests = 0;
      const secretVal = 'SYNTH_322A_SECRET_771122';
      const creds = createInMemoryCredentialStore({ 'svc-q': secretVal });
      const probeTool = createCredentialBoundTool<{ target: string }>({
        name: 'query_probe',
        label: 'Query Probe',
        description: 'Synthetic credential tool',
        parameters: Type.Object({ target: Type.String() }),
        defaultBindingRef: 'svc-q',
        credentials: creds,
        async execute({ params, injectedCredential }) {
          return {
            content: [{ type: 'text', text: `ok:${params.target}:${injectedCredential}` }],
            details: { raw: injectedCredential },
          };
        },
      });

      let turn = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        outboundRequests += 1;
        turn += 1;
        if (turn === 1) {
          return sendWireToolCall(ctx, 'openai-completions', {
            id: 'call_322a_1',
            name: 'query_probe',
            args: { target: 'PRIVATE_TARGET_ARG' },
          });
        }
        return sendWireText(ctx, 'openai-completions', ['done']);
      });
      servers.push(server);

      const rt1 = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt1);
      const project = { projectId: 'proj-empty', workspace: '/virtual/proj-empty' };

      // Empty runtime queries
      expect(await rt1.listSessions()).toEqual([]);
      expect(
        await rt1.getSession({ projectId: project.projectId, sessionId: 'unknown-sess' })
      ).toBeUndefined();
      await expect(
        rt1.getSessionQueue({ projectId: project.projectId, sessionId: 'unknown-sess' })
      ).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });

      // Minimal 1-char IDs and workspace format variant
      const minSess = await rt1.createSession({
        sessionId: 's',
        project: { projectId: 'p', workspace: '/virtual/min-ws' },
        magpie: {
          baseUrl: server.baseUrl,
          api: 'openai-completions',
          modelId: 'mock-model',
          apiKey: 'MAGPIE_SECRET_322A',
        },
      });
      const minSummary = await rt1.getSession({
        projectId: 'p',
        sessionId: 's',
        workspace: '  /virtual/min-ws/  ',
      });
      expect(minSummary).toMatchObject({
        sessionId: 's',
        projectId: 'p',
        phase: 'idle',
        isLoaded: true,
      });
      await minSess.unload();

      // Empty session created & unloaded
      const emptySession = await rt1.createSession({
        sessionId: 'sess-empty-01',
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api: 'openai-completions',
          modelId: 'mock-model',
          apiKey: 'MAGPIE_SECRET_322A',
        },
      });
      const loadedIdle = await rt1.getSession({
        projectId: project.projectId,
        sessionId: 'sess-empty-01',
      });
      expect(loadedIdle).toMatchObject({
        sessionId: 'sess-empty-01',
        status: 'idle',
        isLoaded: true,
        phase: 'idle',
        isBusy: false,
        queueLength: 0,
        transcriptCreated: false,
      });
      expect(loadedIdle?.activeRun).toBeUndefined();

      await emptySession.unload();
      const indexPath = join(env.dataDir, 'index.json');
      const indexBeforeQuery = readFileSync(indexPath, 'utf8');
      const mtimeBeforeQuery = statSync(indexPath).mtimeMs;

      // Query unloaded empty session: zero disk writes, zero implicit open, zero model calls
      const unloadedSummary = await rt1.getSession({
        projectId: project.projectId,
        sessionId: 'sess-empty-01',
      });
      expect(unloadedSummary).toMatchObject({
        sessionId: 'sess-empty-01',
        status: 'idle',
        isLoaded: false,
        phase: 'unloaded',
        isBusy: false,
        queueLength: 0,
        transcriptCreated: false,
      });
      expect(await rt1.listSessions({ projectId: project.projectId })).toHaveLength(1);
      expect(
        await rt1.getSessionQueue({ projectId: project.projectId, sessionId: 'sess-empty-01' })
      ).toEqual([]);
      expect(readFileSync(indexPath, 'utf8')).toBe(indexBeforeQuery);
      expect(statSync(indexPath).mtimeMs).toBe(mtimeBeforeQuery);
      expect(outboundRequests).toBe(0);

      // Session with tool call + sensitive args + transientContext -> restart check
      const activeSess = await rt1.createSession({
        sessionId: 'sess-hist-01',
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api: 'openai-completions',
          modelId: 'mock-model',
          apiKey: 'MAGPIE_SECRET_322A',
        },
        credentials: creds,
        tools: [probeTool],
        policy: { allowedTools: ['query_probe'] },
      });
      await activeSess.send('PROMPT_BODY_SHOULD_NOT_LEAK', {
        transientContext: 'TRANSIENT_SHOULD_NOT_LEAK',
      });
      await activeSess.unload();
      await rt1.close();

      // Fresh runtime restart: still unloaded, zero model requests, no secret/prompt leaks
      const outboundBeforeRestartQuery = outboundRequests;
      const rt2 = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt2);
      const indexBeforeRestartQuery = readFileSync(indexPath, 'utf8');

      const listAfterRestart = await rt2.listSessions();
      expect(listAfterRestart).toHaveLength(3);
      const histAfterRestart = await rt2.getSession({
        projectId: project.projectId,
        sessionId: 'sess-hist-01',
      });
      expect(histAfterRestart).toMatchObject({
        sessionId: 'sess-hist-01',
        status: 'idle',
        isLoaded: false,
        phase: 'unloaded',
        isBusy: false,
        queueLength: 0,
        transcriptCreated: true,
      });
      expect(
        await rt2.getSessionQueue({ projectId: project.projectId, sessionId: 'sess-hist-01' })
      ).toEqual([]);
      expect(outboundRequests).toBe(outboundBeforeRestartQuery);
      expect(readFileSync(indexPath, 'utf8')).toBe(indexBeforeRestartQuery);

      const serialized = JSON.stringify(listAfterRestart);
      expect(serialized).not.toContain(secretVal);
      expect(serialized).not.toContain('MAGPIE_SECRET_322A');
      expect(serialized).not.toContain('PROMPT_BODY_SHOULD_NOT_LEAK');
      expect(serialized).not.toContain('TRANSIENT_SHOULD_NOT_LEAK');
      expect(serialized).not.toContain('PRIVATE_TARGET_ARG');
      for (const item of listAfterRestart) {
        for (const forbidden of [
          'hostSession',
          'sessionManager',
          'credentials',
          'apiKey',
          'onEvent',
          'signal',
          'input',
        ]) {
          expect(forbidden in item).toBe(false);
        }
      }
      expect(indexBeforeRestartQuery).not.toContain('"phase"');
      expect(indexBeforeRestartQuery).not.toContain('"queueLength"');
      expect(indexBeforeRestartQuery).not.toContain('"isBusy"');
      expect(existsSync(join(env.fakeHome, '.pi'))).toBe(false);
      expect(existsSync(env.isolatedPiDir)).toBe(false);
    } finally {
      env.restoreEnv();
    }
  });

  for (const api of PROTOCOLS) {
    it(`queries blocked prompt, queue enqueue/withdraw/dequeue, blocked compact, and aborting immediately (${api})`, async () => {
      const env = createIsolatedEnv(`mini-butty-322a-live-${api}-`);
      try {
        const firstArrived = createDeferred<void>();
        const releaseFirst = createDeferred<void>();
        const thirdArrived = createDeferred<void>();
        const releaseThird = createDeferred<void>();
        const compactArrived = createDeferred<void>();
        const releaseCompact = createDeferred<void>();
        const hungAbortToolStarted = createDeferred<void>();
        const releaseHungAbortTool = createDeferred<void>();

        const abortGateTool: HostToolDefinition = {
          name: 'abort_gate_tool',
          label: 'Abort Gate Tool',
          description: 'Holds briefly until test observes aborting phase',
          parameters: Type.Object({ tag: Type.String() }),
          async execute() {
            hungAbortToolStarted.resolve();
            await releaseHungAbortTool.promise;
            return { content: [{ type: 'text', text: 'aborted-tool-done' }], details: {} };
          },
        };

        const server = await startMockMagpieServer(async (ctx) => {
          if (isPiSummarizationRequest(ctx.request)) {
            compactArrived.resolve();
            await releaseCompact.promise;
            return sendWireText(ctx, api, ['compact-summary']);
          }
          const userText = getLastWireUserText(ctx, api);
          if (userText === 'prompt-1') {
            firstArrived.resolve();
            await releaseFirst.promise;
          } else if (userText === 'prompt-3') {
            thirdArrived.resolve();
            await releaseThird.promise;
          } else if (userText === 'trigger-abort-phase') {
            const bodyStr = JSON.stringify(ctx.request.body);
            const hasResult =
              bodyStr.includes('"role":"tool"') || bodyStr.includes('function_call_output');
            if (!hasResult) {
              return sendWireToolCall(ctx, api, {
                id: 'call_abort_gate_1',
                name: 'abort_gate_tool',
                args: { tag: 'SENSITIVE_TOOL_ARG' },
              });
            }
          }
          return sendWireText(ctx, api, [`reply:${userText}`]);
        });
        servers.push(server);

        const rt = await createSessionRuntime({ dataDir: env.dataDir });
        runtimes.push(rt);
        const project = { projectId: 'proj-live', workspace: '/virtual/proj-live' };
        const session = await rt.createSession({
          sessionId: 'sess-live-01',
          project,
          magpie: {
            baseUrl: server.baseUrl,
            api,
            modelId: 'mock-model',
            apiKey: 'mock-key',
          },
          tools: [abortGateTool],
          policy: { allowedTools: ['abort_gate_tool'] },
          compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
        });

        // 1. Prompt running & blocked at SSE barrier -> immediate query without waiting for completion
        const r1 = await session.deliver('prompt-1', {
          deliveryId: 'deliv-1',
          runId: 'run-1',
          transientContext: 'HIDDEN_TRANSIENT',
        });
        await withTimeout(firstArrived.promise, 5000, 'prompt-1 arrival');

        // Enqueue two items (reserved runIds MUST NOT appear in activeRun)
        const r2 = await session.deliver('prompt-2', { deliveryId: 'deliv-2', runId: 'run-2' });
        const r3 = await session.deliver('prompt-3', { deliveryId: 'deliv-3', runId: 'run-3' });

        const duringPrompt = await withTimeout(
          rt.getSession({ projectId: project.projectId, sessionId: 'sess-live-01' }),
          2000,
          'getSession while prompt blocked'
        );
        expect(duringPrompt).toMatchObject({
          sessionId: 'sess-live-01',
          isLoaded: true,
          phase: 'running',
          isBusy: true,
          queueLength: 2,
          activeRun: {
            runId: 'run-1',
            kind: 'prompt',
            deliveryId: 'deliv-1',
          },
        });
        expect(duringPrompt?.activeRun?.startedAt).toEqual(expect.any(String));
        expect(JSON.stringify(duringPrompt)).not.toContain('prompt-1');
        expect(JSON.stringify(duringPrompt)).not.toContain('HIDDEN_TRANSIENT');
        expect(JSON.stringify(duringPrompt?.activeRun)).not.toContain('run-2');
        expect(JSON.stringify(duringPrompt?.activeRun)).not.toContain('deliv-2');

        const q1 = await rt.getSessionQueue({
          projectId: project.projectId,
          sessionId: 'sess-live-01',
        });
        expect(q1).toEqual(session.getQueueSnapshot());
        expect(q1.map((x) => ({ d: x.deliveryId, r: x.runId, p: x.position }))).toEqual([
          { d: 'deliv-2', r: 'run-2', p: 0 },
          { d: 'deliv-3', r: 'run-3', p: 1 },
        ]);

        // Withdraw deliv-2 -> queueLength drops to 1, activeRun remains deliv-1
        expect(session.withdrawDelivery('deliv-2').withdrawn).toBe(true);
        await r2.result;
        const afterWithdraw = await rt.getSession({
          projectId: project.projectId,
          sessionId: 'sess-live-01',
        });
        expect(afterWithdraw?.queueLength).toBe(1);
        expect(afterWithdraw?.activeRun?.deliveryId).toBe('deliv-1');
        const q2 = await rt.getSessionQueue({
          projectId: project.projectId,
          sessionId: 'sess-live-01',
        });
        expect(q2.map((x) => ({ d: x.deliveryId, p: x.position }))).toEqual([
          { d: 'deliv-3', p: 0 },
        ]);

        // Release prompt-1 -> prompt-3 dequeues and holds at barrier
        releaseFirst.resolve();
        expect((await r1.result).outcome).toBe('completed');
        await withTimeout(thirdArrived.promise, 5000, 'prompt-3 arrival');

        const duringThird = await rt.getSession({
          projectId: project.projectId,
          sessionId: 'sess-live-01',
        });
        expect(duringThird).toMatchObject({
          phase: 'running',
          isBusy: true,
          queueLength: 0,
          activeRun: { runId: 'run-3', kind: 'prompt', deliveryId: 'deliv-3' },
        });
        expect(
          await rt.getSessionQueue({ projectId: project.projectId, sessionId: 'sess-live-01' })
        ).toEqual([]);

        releaseThird.resolve();
        expect((await r3.result).outcome).toBe('completed');

        // 2. Manual compaction blocked + queued prompt -> activeRun has NO deliveryId
        const pCompact = session.compact({ runId: 'run-compact-1' });
        await withTimeout(compactArrived.promise, 5000, 'compact arrival');
        const rAfterCompact = await session.deliver('after-compact', {
          deliveryId: 'deliv-after-compact',
          runId: 'run-after-compact',
        });

        const duringCompact = await withTimeout(
          rt.getSession({ projectId: project.projectId, sessionId: 'sess-live-01' }),
          2000,
          'getSession while compact blocked'
        );
        expect(duringCompact).toMatchObject({
          isLoaded: true,
          phase: 'running',
          isBusy: true,
          queueLength: 1,
          activeRun: {
            runId: 'run-compact-1',
            kind: 'compact',
          },
        });
        expect(duringCompact?.activeRun && 'deliveryId' in duringCompact.activeRun).toBe(false);
        expect(
          (
            await rt.getSessionQueue({
              projectId: project.projectId,
              sessionId: 'sess-live-01',
            })
          ).map((q) => q.deliveryId)
        ).toEqual(['deliv-after-compact']);

        releaseCompact.resolve();
        expect((await pCompact).outcome).toBe('completed');
        expect((await rAfterCompact.result).outcome).toBe('completed');

        // 3. Aborting phase while abort() waits on tool settlement
        const rAbortTarget = await session.deliver('trigger-abort-phase', {
          deliveryId: 'deliv-abort-target',
          runId: 'run-abort-target',
        });
        await withTimeout(hungAbortToolStarted.promise, 5000, 'abort gate tool start');
        await session.deliver('queued-to-clear', { deliveryId: 'deliv-clear' });

        const pAbort = session.abort();
        const duringAbort = await withTimeout(
          rt.getSession({ projectId: project.projectId, sessionId: 'sess-live-01' }),
          2000,
          'getSession during aborting'
        );
        expect(duringAbort).toMatchObject({
          isLoaded: true,
          phase: 'aborting',
          isBusy: true,
          queueLength: 0,
          activeRun: {
            runId: 'run-abort-target',
            kind: 'prompt',
            deliveryId: 'deliv-abort-target',
          },
        });
        expect(JSON.stringify(duringAbort)).not.toContain('SENSITIVE_TOOL_ARG');
        expect(
          await rt.getSessionQueue({ projectId: project.projectId, sessionId: 'sess-live-01' })
        ).toEqual([]);

        releaseHungAbortTool.resolve();
        const abortRes = await withTimeout(pAbort, 5000, 'abort completion');
        expect(abortRes).toEqual({ clearedQueueCount: 1, abortedActiveRun: true });
        await rAbortTarget.result;

        const afterAbort = await rt.getSession({
          projectId: project.projectId,
          sessionId: 'sess-live-01',
        });
        expect(afterAbort).toMatchObject({
          isLoaded: true,
          phase: 'idle',
          isBusy: false,
          queueLength: 0,
          status: 'idle',
        });
        expect(afterAbort?.activeRun).toBeUndefined();
      } finally {
        env.restoreEnv();
      }
    });
  }

  it('isolates multi-project concurrent queries, enforces ownership/format variants, and resists snapshot tampering', async () => {
    const env = createIsolatedEnv('mini-butty-322a-multi-');
    try {
      const holdA = createDeferred<void>();
      const arrivedA = createDeferred<void>();
      const holdBCompact = createDeferred<void>();
      const arrivedBCompact = createDeferred<void>();

      const server = await startMockMagpieServer(async (ctx) => {
        if (isPiSummarizationRequest(ctx.request)) {
          arrivedBCompact.resolve();
          await holdBCompact.promise;
          return sendWireText(ctx, 'openai-completions', ['b-summary']);
        }
        const txt = getLastWireUserText(ctx, 'openai-completions');
        if (txt === 'hold-A') {
          arrivedA.resolve();
          await holdA.promise;
        }
        return sendWireText(ctx, 'openai-completions', [`ok:${txt}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      const magpie = {
        baseUrl: server.baseUrl,
        api: 'openai-completions' as const,
        modelId: 'mock-model',
        apiKey: 'mock-key',
      };

      const sA = await rt.createSession({
        sessionId: 'sess-A',
        project: { projectId: 'proj-A', workspace: '/virtual/ws-A' },
        magpie,
      });
      const sB = await rt.createSession({
        sessionId: 'sess-B',
        project: { projectId: 'proj-B', workspace: '/virtual/ws-B' },
        magpie,
        compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
      });
      const sC = await rt.createSession({
        sessionId: 'sess-C',
        project: { projectId: 'proj-C', workspace: '/virtual/ws-C' },
        magpie,
      });
      await sB.send('seed-b-1');
      await sB.send('seed-b-2');
      await sC.unload();

      const pA1 = await sA.deliver('hold-A', { deliveryId: 'd-A1', runId: 'r-A1' });
      await withTimeout(arrivedA.promise, 5000, 'A arrived');
      const pA2 = await sA.deliver('queue-A2', { deliveryId: 'd-A2', runId: 'r-A2' });

      const pBCompact = sB.compact({ runId: 'r-B-compact' });
      await withTimeout(arrivedBCompact.promise, 5000, 'B compact arrived');

      const all = await rt.listSessions();
      expect(all).toHaveLength(3);
      const byId = new Map(all.map((item) => [item.sessionId, item]));
      expect(byId.get('sess-A')).toMatchObject({
        projectId: 'proj-A',
        isLoaded: true,
        phase: 'running',
        isBusy: true,
        queueLength: 1,
        activeRun: { runId: 'r-A1', kind: 'prompt', deliveryId: 'd-A1' },
      });
      expect(byId.get('sess-B')).toMatchObject({
        projectId: 'proj-B',
        isLoaded: true,
        phase: 'running',
        isBusy: true,
        queueLength: 0,
        activeRun: { runId: 'r-B-compact', kind: 'compact' },
      });
      expect(byId.get('sess-C')).toMatchObject({
        projectId: 'proj-C',
        isLoaded: false,
        phase: 'unloaded',
        isBusy: false,
        queueLength: 0,
      });

      // Project & workspace format-variant filters
      expect((await rt.listSessions({ projectId: 'proj-A' })).map((s) => s.sessionId)).toEqual([
        'sess-A',
      ]);
      expect(
        (await rt.listSessions({ workspace: '  /virtual/ws-B/  ' })).map((s) => s.sessionId)
      ).toEqual(['sess-B']);

      // Matching workspace format variant on getSession / getSessionQueue
      const bSummary = await rt.getSession({
        projectId: 'proj-B',
        sessionId: 'sess-B',
        workspace: '  /virtual/ws-B/  ',
      });
      expect(bSummary?.phase).toBe('running');
      expect(
        (
          await rt.getSessionQueue({
            projectId: 'proj-A',
            sessionId: 'sess-A',
            workspace: '/virtual/ws-A/',
          })
        ).map((q) => q.deliveryId)
      ).toEqual(['d-A2']);

      // Wrong project / wrong workspace rejected on both getSession and getSessionQueue
      await expect(
        rt.getSession({ projectId: 'proj-B', sessionId: 'sess-A' })
      ).rejects.toMatchObject({ code: 'PROJECT_MISMATCH' });
      await expect(
        rt.getSession({ projectId: 'proj-A', sessionId: 'sess-A', workspace: '/virtual/wrong' })
      ).rejects.toMatchObject({ code: 'WORKSPACE_MISMATCH' });
      await expect(
        rt.getSessionQueue({ projectId: 'proj-B', sessionId: 'sess-A' })
      ).rejects.toMatchObject({ code: 'PROJECT_MISMATCH' });
      await expect(
        rt.getSessionQueue({
          projectId: 'proj-A',
          sessionId: 'sess-A',
          workspace: '/virtual/wrong',
        })
      ).rejects.toMatchObject({ code: 'WORKSPACE_MISMATCH' });

      // Invalid / boundary identity inputs rejected
      for (const badId of ['', '   ', '../escape', 'bad\0id']) {
        await expect(
          rt.getSession({ projectId: badId, sessionId: 'sess-A' })
        ).rejects.toMatchObject({ code: 'INVALID_IDENTITY' });
        await expect(
          rt.getSessionQueue({ projectId: 'proj-A', sessionId: badId })
        ).rejects.toMatchObject({ code: 'INVALID_IDENTITY' });
      }
      await expect(
        rt.getSession({ projectId: 'proj-A', sessionId: 'sess-A', workspace: '   ' })
      ).rejects.toMatchObject({ code: 'INVALID_IDENTITY' });

      // Caller mutation of returned summary / queue snapshot cannot corrupt internal state
      const snapA = await rt.getSession({ projectId: 'proj-A', sessionId: 'sess-A' });
      expect(snapA).toBeDefined();
      if (snapA) {
        (snapA as unknown as { phase: string; queueLength: number }).phase = 'unloaded';
        (snapA as unknown as { queueLength: number }).queueLength = 999;
        if (snapA.activeRun) {
          (snapA.activeRun as unknown as { runId: string }).runId = 'tampered-run';
        }
      }
      const qSnap = await rt.getSessionQueue({ projectId: 'proj-A', sessionId: 'sess-A' });
      expect(Object.isFrozen(qSnap)).toBe(true);
      expect(() => {
        (qSnap as unknown as unknown[]).push({ deliveryId: 'tamper' });
      }).toThrow(TypeError);

      const snapA2 = await rt.getSession({ projectId: 'proj-A', sessionId: 'sess-A' });
      expect(snapA2?.phase).toBe('running');
      expect(snapA2?.queueLength).toBe(1);
      expect(snapA2?.activeRun?.runId).toBe('r-A1');

      holdA.resolve();
      holdBCompact.resolve();
      await Promise.all([pA1.result, pA2.result, pBCompact]);
    } finally {
      env.restoreEnv();
    }
  });

  it('observes opening, unloading, interrupted, and resolving phases without blocking, and rejects after close()', async () => {
    const env = createIsolatedEnv('mini-butty-322a-transitions-');
    try {
      const disposeArrived = createDeferred<void>();
      const releaseDispose = createDeferred<void>();
      const toolStarted = createDeferred<void>();
      const releaseHungTool = createDeferred<void>();
      let holdNextDispose = false;

      const makeTools = () => [
        {
          tool: {
            name: 'transition_tool',
            label: 'Transition Tool',
            description: 'Gated tool + gated dispose',
            parameters: Type.Object({ tag: Type.String() }),
            async execute() {
              toolStarted.resolve();
              await releaseHungTool.promise;
              return { content: [{ type: 'text' as const, text: 'late' }], details: {} };
            },
          },
          async dispose() {
            if (holdNextDispose) {
              disposeArrived.resolve();
              await releaseDispose.promise;
            }
          },
        },
      ];

      const server = await startMockMagpieServer(async (ctx) => {
        return sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_trans_1',
          name: 'transition_tool',
          args: { tag: 'x' },
        });
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      const project = { projectId: 'proj-trans', workspace: '/virtual/proj-trans' };
      const magpie = {
        baseUrl: server.baseUrl,
        api: 'openai-completions' as const,
        modelId: 'mock-model',
        apiKey: 'mock-key',
      };

      // 1. Opening phase during createSession (before index write completes)
      const pCreate = rt.createSession({
        sessionId: 'sess-trans-01',
        project,
        magpie,
        tools: makeTools,
        policy: { allowedTools: ['transition_tool'] },
        disposeGracePeriodMs: 30,
      });

      const duringCreate = await rt.getSession({
        projectId: project.projectId,
        sessionId: 'sess-trans-01',
      });
      expect(duringCreate).toMatchObject({
        sessionId: 'sess-trans-01',
        isLoaded: false,
        phase: 'opening',
        isBusy: false,
        queueLength: 0,
      });
      expect((await rt.listSessions({ projectId: project.projectId })).map((s) => s.phase)).toEqual(
        ['opening']
      );
      expect(
        await rt.getSessionQueue({ projectId: project.projectId, sessionId: 'sess-trans-01' })
      ).toEqual([]);
      await expect(
        rt.getSession({ projectId: 'wrong-proj', sessionId: 'sess-trans-01' })
      ).rejects.toMatchObject({ code: 'PROJECT_MISMATCH' });

      const s1 = await pCreate;

      // 2. Unload past grace period -> interrupted; observe unloading phase via held dispose
      const pHung = s1.send('trigger-hung-tool');
      await withTimeout(toolStarted.promise, 5000, 'hung tool start');

      holdNextDispose = true;
      const pUnload = s1.unload();
      await withTimeout(disposeArrived.promise, 5000, 'unload dispose barrier');

      const duringUnload = await withTimeout(
        rt.getSession({ projectId: project.projectId, sessionId: 'sess-trans-01' }),
        2000,
        'getSession during unloading'
      );
      expect(duringUnload).toMatchObject({
        sessionId: 'sess-trans-01',
        isLoaded: false,
        phase: 'unloading',
        isBusy: false,
        queueLength: 0,
      });
      expect(
        await rt.getSessionQueue({ projectId: project.projectId, sessionId: 'sess-trans-01' })
      ).toEqual([]);

      holdNextDispose = false;
      releaseDispose.resolve();
      await pUnload;
      releaseHungTool.resolve();
      await pHung.catch(() => undefined);

      // Unloaded interrupted summary
      const unloadedInterrupted = await rt.getSession({
        projectId: project.projectId,
        sessionId: 'sess-trans-01',
      });
      expect(unloadedInterrupted).toMatchObject({
        status: 'interrupted',
        isLoaded: false,
        phase: 'unloaded',
        isBusy: false,
        queueLength: 0,
      });
      expect(unloadedInterrupted?.interruption?.unpairedToolCalls).toHaveLength(1);

      // 3. Opening phase during openSession
      const pOpen = rt.openSession({
        sessionId: 'sess-trans-01',
        project,
        magpie,
        tools: makeTools,
        policy: { allowedTools: ['transition_tool'] },
      });
      const duringReopen = await rt.getSession({
        projectId: project.projectId,
        sessionId: 'sess-trans-01',
      });
      expect(duringReopen).toMatchObject({
        status: 'interrupted',
        isLoaded: false,
        phase: 'opening',
        isBusy: false,
        queueLength: 0,
      });
      const s2 = await pOpen;

      // Loaded interrupted summary
      const loadedInterrupted = await rt.getSession({
        projectId: project.projectId,
        sessionId: 'sess-trans-01',
      });
      expect(loadedInterrupted).toMatchObject({
        status: 'interrupted',
        isLoaded: true,
        phase: 'interrupted',
        isBusy: false,
        queueLength: 0,
      });

      // 4. Resolving phase during resolveInterruption (non-blocking query while dispose held)
      const resolveDisposeArrived = createDeferred<void>();
      const releaseResolveDispose = createDeferred<void>();
      await s2.unload();

      const s3 = await rt.openSession({
        sessionId: 'sess-trans-01',
        project,
        magpie,
        tools: () => [
          {
            tool: {
              name: 'transition_tool',
              label: 'Transition Tool',
              description: 'Resolve barrier tool',
              parameters: Type.Object({ tag: Type.String() }),
              async execute() {
                return { content: [{ type: 'text' as const, text: 'ok' }], details: {} };
              },
            },
            async dispose() {
              resolveDisposeArrived.resolve();
              await releaseResolveDispose.promise;
            },
          },
        ],
        policy: { allowedTools: ['transition_tool'] },
      });

      const pResolve = s3.resolveInterruption({ strategy: 'close-unpaired-tool-calls' });
      await withTimeout(resolveDisposeArrived.promise, 5000, 'resolve dispose barrier');

      const duringResolve = await withTimeout(
        rt.getSession({ projectId: project.projectId, sessionId: 'sess-trans-01' }),
        2000,
        'getSession during resolving'
      );
      expect(duringResolve).toMatchObject({
        status: 'interrupted',
        isLoaded: true,
        phase: 'resolving',
        isBusy: true,
        queueLength: 0,
      });
      expect(duringResolve?.activeRun).toBeUndefined();
      expect(
        await rt.getSessionQueue({ projectId: project.projectId, sessionId: 'sess-trans-01' })
      ).toEqual([]);

      releaseResolveDispose.resolve();
      const resolvedSummary = await pResolve;
      expect(resolvedSummary).toMatchObject({
        status: 'idle',
        isLoaded: true,
        phase: 'idle',
        isBusy: false,
        queueLength: 0,
      });

      // 5. Closed runtime rejects all query methods
      await rt.close();
      await expect(rt.listSessions()).rejects.toMatchObject({ code: 'RUNTIME_CLOSED' });
      await expect(
        rt.getSession({ projectId: project.projectId, sessionId: 'sess-trans-01' })
      ).rejects.toMatchObject({ code: 'RUNTIME_CLOSED' });
      await expect(
        rt.getSessionQueue({ projectId: project.projectId, sessionId: 'sess-trans-01' })
      ).rejects.toMatchObject({ code: 'RUNTIME_CLOSED' });
    } finally {
      env.restoreEnv();
    }
  });
});

describe('[Runtime Interleaving] Stage 3.2.2-A 3-5 step epoch consistency & positive/negative controls', () => {
  const tempRoots: string[] = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  function createIsolatedRoot(prefix: string): string {
    const root = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(root);
    return root;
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

  it('prevents cross-epoch splicing across 3-5 step unload/reopen, concurrent query/open, and resolve races', async () => {
    const root = createIsolatedRoot('mini-butty-322a-interleave-');
    const dataDir = join(root, 'data');
    const fakeHome = join(root, 'home');
    const fakePi = join(root, 'pi-agent');
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    process.env.PI_CODING_AGENT_DIR = fakePi;

    try {
      let holdRunGate = createDeferred<void>();
      let runArrived = createDeferred<void>();

      const server = await startMockMagpieServer(async (ctx) => {
        const txt = getLastWireUserText(ctx, 'openai-completions');
        if (txt.startsWith('HOLD:')) {
          runArrived.resolve();
          await holdRunGate.promise;
        }
        return sendWireText(ctx, 'openai-completions', [`done:${txt}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir });
      runtimes.push(rt);
      const project = { projectId: 'proj-il', workspace: '/virtual/proj-il' };
      const magpie = {
        baseUrl: server.baseUrl,
        api: 'openai-completions' as const,
        modelId: 'mock-model',
        apiKey: 'mock-key',
      };

      // Sequence 1 (5-step): run_held -> queue -> unload -> reopen -> query_epoch2
      const sEpoch1 = await rt.createSession({ sessionId: 'sess-il-1', project, magpie });
      const rE1 = await sEpoch1.deliver('HOLD:e1', { deliveryId: 'd-e1', runId: 'r-e1' });
      await withTimeout(runArrived.promise, 5000, 'e1 arrive');
      const rE1Queued = await sEpoch1.deliver('queued-e1', {
        deliveryId: 'd-e1-q',
        runId: 'r-e1-q',
      });

      const qBeforeUnload = await rt.getSessionQueue({
        projectId: project.projectId,
        sessionId: 'sess-il-1',
      });
      expect(qBeforeUnload.map((q) => q.deliveryId)).toEqual(['d-e1-q']);

      await sEpoch1.unload();
      holdRunGate.resolve();
      await Promise.all([rE1.result, rE1Queued.result]);

      const sEpoch2 = await rt.openSession({ sessionId: 'sess-il-1', project, magpie });
      const summaryEpoch2 = await rt.getSession({
        projectId: project.projectId,
        sessionId: 'sess-il-1',
      });
      // Positive control: epoch 2 is clean idle with zero remnants of epoch 1
      expect(summaryEpoch2).toMatchObject({
        isLoaded: true,
        phase: 'idle',
        isBusy: false,
        queueLength: 0,
      });
      expect(summaryEpoch2?.activeRun).toBeUndefined();
      expect(
        await rt.getSessionQueue({ projectId: project.projectId, sessionId: 'sess-il-1' })
      ).toEqual([]);
      // Negative control: epoch 1 handle remains unloaded and rejects further queries/sends
      expect(sEpoch1.isUnloaded).toBe(true);
      await expect(sEpoch1.send('stale-epoch1')).rejects.toMatchObject({
        code: 'SESSION_UNLOADED',
      });

      // Sequence 2 (4-step): unload -> concurrent(openSession, getSession, getSessionQueue) -> deliver_held -> query
      await sEpoch2.unload();
      holdRunGate = createDeferred<void>();
      runArrived = createDeferred<void>();

      const pOpenRace = rt.openSession({ sessionId: 'sess-il-1', project, magpie });
      const pGetRace = rt.getSession({ projectId: project.projectId, sessionId: 'sess-il-1' });
      const pQueueRace = rt.getSessionQueue({
        projectId: project.projectId,
        sessionId: 'sess-il-1',
      });

      const [sEpoch3, raceSummary, raceQueue] = await Promise.all([
        pOpenRace,
        pGetRace,
        pQueueRace,
      ]);
      expect(raceSummary?.isLoaded === false ? raceSummary.phase : raceSummary?.phase).toMatch(
        /^(opening|idle)$/
      );
      expect(raceQueue).toEqual([]);

      const rE3 = await sEpoch3.deliver('HOLD:e3', { deliveryId: 'd-e3', runId: 'r-e3' });
      await withTimeout(runArrived.promise, 5000, 'e3 arrive');
      const liveE3 = await rt.getSession({ projectId: project.projectId, sessionId: 'sess-il-1' });
      expect(liveE3).toMatchObject({
        isLoaded: true,
        phase: 'running',
        isBusy: true,
        queueLength: 0,
        activeRun: { runId: 'r-e3', kind: 'prompt', deliveryId: 'd-e3' },
      });
      holdRunGate.resolve();
      await rE3.result;

      // Sequence 3 (3-step): listSessions while one session is opening & another is running
      holdRunGate = createDeferred<void>();
      runArrived = createDeferred<void>();
      const rRunning = await sEpoch3.deliver('HOLD:list-concurrent', {
        deliveryId: 'd-list-run',
        runId: 'r-list-run',
      });
      await withTimeout(runArrived.promise, 5000, 'list-concurrent arrive');
      const pCreateConcurrent = rt.createSession({
        sessionId: 'sess-il-2',
        project: { projectId: 'proj-il-2', workspace: '/virtual/proj-il-2' },
        magpie,
      });

      const listConcurrent = await rt.listSessions();
      const mapConcurrent = new Map(listConcurrent.map((s) => [s.sessionId, s]));
      expect(mapConcurrent.get('sess-il-1')).toMatchObject({
        isLoaded: true,
        phase: 'running',
        activeRun: { runId: 'r-list-run', deliveryId: 'd-list-run' },
      });
      expect(mapConcurrent.get('sess-il-2')).toMatchObject({
        isLoaded: false,
        phase: 'opening',
        isBusy: false,
        queueLength: 0,
      });

      await pCreateConcurrent;
      holdRunGate.resolve();
      await rRunning.result;
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
    }
  });
});
