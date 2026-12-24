import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HostToolDefinition } from '@mini-butty/engine';
import * as enginePublic from '@mini-butty/engine';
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
import { createSessionRuntime, RuntimeError, type SessionRuntime } from './index.js';

const WORKER_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  'testing',
  'subprocessCrashWorker.ts'
);

function spawnCrashWorker(params: {
  readonly payload: Record<string, unknown>;
  readonly isolatedHome: string;
  readonly isolatedPiDir: string;
  readonly waitForMarker: string;
}): Promise<{
  readonly child: ReturnType<typeof spawn>;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', WORKER_PATH, JSON.stringify(params.payload)],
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
    let resolved = false;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolveExit) => {
        child.on('exit', (code, signal) => {
          resolveExit({ code, signal });
          if (!resolved) {
            reject(
              new Error(
                `Worker exited before "${params.waitForMarker}" (code=${String(code)}, signal=${String(signal)}). stderr=${stderr}`
              )
            );
          }
        });
      }
    );

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (!resolved && stdout.includes(params.waitForMarker)) {
        resolved = true;
        resolve({ child, exited });
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (!resolved) {
        resolved = true;
        reject(err);
      }
    });
  });
}

describe('[Stage 3.1.1 Regression] P0 defect counterexamples & Engine export boundary', () => {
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

  it('Defect #1: discard-unsettled-turn persists idle across unload, getSession, reconcileSession, openSession, and process restart', async () => {
    const root = createExactTempRoot('mini-butty-p0-d1-');
    const dataDir = join(root, 'data');
    const isolatedHome = join(root, 'child-home');
    const isolatedPiDir = join(root, 'child-pi');

    const { child, exited } = await spawnCrashWorker({
      payload: {
        mode: 'crash-during-tool',
        dataDir,
        projectId: 'proj-d1',
        workspace: '/virtual/proj-d1',
        sessionId: 'sess-d1-01',
      },
      isolatedHome,
      isolatedPiDir,
      waitForMarker: 'TOOL_STARTED',
    });
    child.kill('SIGKILL');
    await exited;

    let outboundRequests = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      outboundRequests += 1;
      await sendWireText(ctx, 'openai-completions', [
        `ok:${getLastWireUserText(ctx, 'openai-completions')}`,
      ]);
    });
    servers.push(server);

    const project = { projectId: 'proj-d1', workspace: '/virtual/proj-d1' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key',
    };

    const rt1 = await createSessionRuntime({ dataDir });
    runtimes.push(rt1);

    const s1 = await rt1.openSession({ sessionId: 'sess-d1-01', project, magpie });
    expect(s1.status).toBe('interrupted');
    expect(s1.getInterruption()?.unpairedToolCalls).toHaveLength(1);
    expect(outboundRequests).toBe(0);

    const resolved = await s1.resolveInterruption({ strategy: 'discard-unsettled-turn' });
    expect(resolved.status).toBe('idle');
    expect(resolved.interruption).toBeUndefined();
    await s1.unload();

    // Must remain idle across getSession, reconcileSession, openSession, and fresh runtime restart
    const summaryAfterUnload = await rt1.getSession({
      projectId: project.projectId,
      sessionId: 'sess-d1-01',
      workspace: project.workspace,
    });
    expect(summaryAfterUnload?.status).toBe('idle');
    expect(summaryAfterUnload?.interruption).toBeUndefined();

    const reconciledAfterUnload = await rt1.reconcileSession({
      projectId: project.projectId,
      sessionId: 'sess-d1-01',
      workspace: project.workspace,
    });
    expect(reconciledAfterUnload.status).toBe('idle');

    const reopenedSameRt = await rt1.openSession({ sessionId: 'sess-d1-01', project, magpie });
    expect(reopenedSameRt.status).toBe('idle');
    expect(reopenedSameRt.getInterruption()).toBeUndefined();
    await reopenedSameRt.unload();
    await rt1.close();

    // Simulated process restart
    const rt2 = await createSessionRuntime({ dataDir });
    runtimes.push(rt2);
    const restarted = await rt2.openSession({ sessionId: 'sess-d1-01', project, magpie });
    expect(restarted.status).toBe('idle');
    expect(outboundRequests).toBe(0);

    const next = await restarted.send('继续正常对话');
    expect(next.executed && next.text).toBe('ok:继续正常对话');
    expect(outboundRequests).toBe(1);
  });

  it('Defect #2: concurrent openSession on same sessionId yields single owner, never orphans instances across close', async () => {
    const root = createExactTempRoot('mini-butty-p0-d2-');
    const dataDir = join(root, 'data');

    let requests = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      requests += 1;
      await sendWireText(ctx, 'openai-completions', [
        `ok:${getLastWireUserText(ctx, 'openai-completions')}`,
      ]);
    });
    servers.push(server);

    const project = { projectId: 'proj-d2', workspace: '/virtual/proj-d2' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key',
    };

    const rt = await createSessionRuntime({ dataDir });
    runtimes.push(rt);

    const created = await rt.createSession({ sessionId: 'sess-d2-01', project, magpie });
    const seed = await created.send('seed');
    expect(seed.executed && seed.outcome).toBe('completed');
    await created.unload();

    // Concurrent openSession race on same sessionId
    const settled = await Promise.allSettled([
      rt.openSession({ sessionId: 'sess-d2-01', project, magpie }),
      rt.openSession({ sessionId: 'sess-d2-01', project, magpie }),
    ]);

    const fulfilled = settled.filter((r) => r.status === 'fulfilled');
    const rejected = settled.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(RuntimeError);

    const winner = (
      fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof rt.openSession>>>
    ).value;

    // Closing runtime must unload the winning instance (zero orphans)
    const closeResult = await rt.close();
    expect(closeResult.unloadedSessions).toBe(1);
    await expect(winner.send('after-close')).rejects.toMatchObject({ code: 'RUNTIME_CLOSED' });
    expect(requests).toBe(1);
  });

  it('Defect #3a: post-execution send settlement failure enters blocking interrupted state without allowing un-resolved send/compact/unload wash', async () => {
    const root = createExactTempRoot('mini-butty-p0-d3a-');
    const dataDir = join(root, 'data');
    const indexPath = join(dataDir, 'index.json');
    const backupIndexPath = join(root, 'index.json.bak');

    const runArrived = createDeferred<void>();
    const releaseRun = createDeferred<void>();
    let outboundCount = 0;

    const server = await startMockMagpieServer(async (ctx) => {
      outboundCount += 1;
      runArrived.resolve();
      await releaseRun.promise;
      await sendWireText(ctx, 'openai-completions', ['done']);
    });
    servers.push(server);

    const project = { projectId: 'proj-d3a', workspace: '/virtual/proj-d3a' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key',
    };

    const rt = await createSessionRuntime({ dataDir });
    runtimes.push(rt);

    const session = await rt.createSession({ sessionId: 'sess-d3a-01', project, magpie });
    const pRun = session.send('in-flight-write-fail');
    await withTimeout(runArrived.promise, 5000, 'run arrival');

    // Confirm index.json on disk is in_flight, then block index.json with a same-name directory
    const diskWhileRunning = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      sessions: Record<string, { status: string }>;
    };
    expect(diskWhileRunning.sessions['sess-d3a-01']?.status).toBe('in_flight');

    renameSync(indexPath, backupIndexPath);
    mkdirSync(indexPath);

    // Also queue a follow-up message while busy to verify queue settles cleanly on settlement failure
    const pQueued = session.send('queued-behind-fail');

    releaseRun.resolve();
    await expect(pRun).rejects.toMatchObject({ code: 'WRITE_FAILED' });

    const queuedResult = await withTimeout(pQueued, 5000, 'queued item settlement');
    expect(queuedResult.executed).toBe(false);
    expect(queuedResult.events).toEqual([]);
    if (!queuedResult.executed) {
      expect(queuedResult.cancellationReason).toBe('session_interrupted');
    }

    // Restore original index.json (still in_flight on disk)
    rmSync(indexPath, { recursive: true, force: true });
    renameSync(backupIndexPath, indexPath);

    expect(session.status).toBe('interrupted');
    // Must block send & compact with ZERO additional HTTP requests
    await expect(session.send('must-not-run')).rejects.toMatchObject({
      code: 'SESSION_INTERRUPTED',
    });
    await expect(session.compact()).rejects.toMatchObject({ code: 'SESSION_INTERRUPTED' });
    expect(outboundCount).toBe(1);

    // Unload + close + reopen must NOT wash interrupted/in_flight back to idle
    await session.unload();
    await rt.close();

    const diskAfterClose = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      sessions: Record<string, { status: string }>;
    };
    expect(diskAfterClose.sessions['sess-d3a-01']?.status).not.toBe('idle');

    const rt2 = await createSessionRuntime({ dataDir });
    runtimes.push(rt2);
    const reopened = await rt2.openSession({ sessionId: 'sess-d3a-01', project, magpie });
    expect(reopened.status).toBe('interrupted');
    expect(outboundCount).toBe(1);

    // Only explicit resolveInterruption allows continuing
    await reopened.resolveInterruption({ strategy: 'acknowledge' });
    expect(reopened.status).toBe('idle');
    const afterResolve = await reopened.send('after-ack');
    expect(afterResolve.executed && afterResolve.text).toBe('done');
    expect(outboundCount).toBe(2);
  });

  it('Defect #3b: post-execution compact settlement failure enters blocking interrupted state and never washes back to idle', async () => {
    const root = createExactTempRoot('mini-butty-p0-d3b-');
    const dataDir = join(root, 'data');
    const indexPath = join(dataDir, 'index.json');
    const backupIndexPath = join(root, 'index.json.bak');

    const compactArrived = createDeferred<void>();
    const releaseCompact = createDeferred<void>();
    let outboundCount = 0;

    const server = await startMockMagpieServer(async (ctx) => {
      outboundCount += 1;
      if (isPiSummarizationRequest(ctx.request)) {
        compactArrived.resolve();
        await releaseCompact.promise;
        await sendWireText(ctx, 'openai-completions', ['compacted-summary']);
        return;
      }
      await sendWireText(ctx, 'openai-completions', [
        `ok:${getLastWireUserText(ctx, 'openai-completions')}`,
      ]);
    });
    servers.push(server);

    const project = { projectId: 'proj-d3b', workspace: '/virtual/proj-d3b' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key',
    };

    const rt = await createSessionRuntime({ dataDir });
    runtimes.push(rt);
    const session = await rt.createSession({
      sessionId: 'sess-d3b-01',
      project,
      magpie,
      compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
    });

    await session.send('turn-1-for-compaction');
    await session.send('turn-2-for-compaction');

    const pCompact = session.compact();
    await withTimeout(compactArrived.promise, 5000, 'compaction arrival');

    const diskWhileCompacting = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      sessions: Record<string, { status: string }>;
    };
    expect(diskWhileCompacting.sessions['sess-d3b-01']?.status).toBe('in_flight');

    renameSync(indexPath, backupIndexPath);
    mkdirSync(indexPath);

    const pQueued = session.send('queued-during-compact-fail');
    releaseCompact.resolve();

    await expect(pCompact).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    const queuedRes = await withTimeout(pQueued, 5000, 'queued behind failed compact');
    expect(queuedRes.executed).toBe(false);
    if (!queuedRes.executed) {
      expect(queuedRes.cancellationReason).toBe('session_interrupted');
    }

    rmSync(indexPath, { recursive: true, force: true });
    renameSync(backupIndexPath, indexPath);

    const outboundAfterCompactFail = outboundCount;
    expect(session.status).toBe('interrupted');
    await expect(session.send('blocked-send')).rejects.toMatchObject({
      code: 'SESSION_INTERRUPTED',
    });
    await expect(session.compact()).rejects.toMatchObject({ code: 'SESSION_INTERRUPTED' });
    expect(outboundCount).toBe(outboundAfterCompactFail);

    await session.unload();
    await rt.close();

    const rt2 = await createSessionRuntime({ dataDir });
    runtimes.push(rt2);
    const reopened = await rt2.openSession({ sessionId: 'sess-d3b-01', project, magpie });
    expect(reopened.status).toBe('interrupted');
    await reopened.resolveInterruption({ strategy: 'acknowledge' });
    const resumed = await reopened.send('resumed');
    expect(resumed.executed && resumed.text).toBe('ok:resumed');
  });

  it('distinguishes pre-execution write rejection (no HTTP call, stays idle) from post-execution settlement failure', async () => {
    const root = createExactTempRoot('mini-butty-p0-d3c-');
    const dataDir = join(root, 'data');
    const indexPath = join(dataDir, 'index.json');
    const backupIndexPath = join(root, 'index.json.bak');

    let outboundCount = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      outboundCount += 1;
      await sendWireText(ctx, 'openai-completions', ['ok']);
    });
    servers.push(server);

    const project = { projectId: 'proj-d3c', workspace: '/virtual/proj-d3c' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key',
    };

    const rt = await createSessionRuntime({ dataDir });
    runtimes.push(rt);
    const session = await rt.createSession({ sessionId: 'sess-d3c-01', project, magpie });

    renameSync(indexPath, backupIndexPath);
    mkdirSync(indexPath);

    await expect(session.send('pre-exec-blocked')).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    expect(outboundCount).toBe(0);

    rmSync(indexPath, { recursive: true, force: true });
    renameSync(backupIndexPath, indexPath);

    // Pre-execution failure executed zero model/tool calls -> session stays idle and reusable
    expect(session.status).toBe('idle');
    const okRes = await session.send('now-runs');
    expect(okRes.executed && okRes.text).toBe('ok');
    expect(outboundCount).toBe(1);
    expect(existsSync(indexPath)).toBe(true);
  });

  it('retracts internal createConfiguredSessionManager from @mini-butty/engine public exports while keeping stable persistence APIs', () => {
    expect('createConfiguredSessionManager' in enginePublic).toBe(false);
    expect(typeof enginePublic.validateAndInspectTranscriptFile).toBe('function');
    expect(typeof enginePublic.resolveInterruptedTranscript).toBe('function');
    expect(typeof enginePublic.readSanitizedPersistedMessages).toBe('function');
    expect(typeof enginePublic.validateSessionDirPath).toBe('function');
    expect(typeof enginePublic.isPathWithinDirectory).toBe('function');
    expect(typeof enginePublic.EnginePersistenceError).toBe('function');
  });

  it('preserves completed prior turns and catches subsequent crashes across discard-unsettled-turn and close-unpaired-tool-calls', async () => {
    const root = createExactTempRoot('mini-butty-p0-multi-crash-');
    const dataDir = join(root, 'data');
    const isolatedHome = join(root, 'child-home');
    const isolatedPiDir = join(root, 'child-pi');

    const { child, exited } = await spawnCrashWorker({
      payload: {
        mode: 'seed-then-crash-during-tool',
        dataDir,
        projectId: 'proj-mc',
        workspace: '/virtual/proj-mc',
        sessionId: 'sess-mc-01',
      },
      isolatedHome,
      isolatedPiDir,
      waitForMarker: 'TOOL_STARTED',
    });
    child.kill('SIGKILL');
    await exited;

    let outboundRequests = 0;
    const outboundBodies: string[] = [];
    const server = await startMockMagpieServer(async (ctx) => {
      outboundRequests += 1;
      outboundBodies.push(JSON.stringify(ctx.request.body));
      await sendWireText(ctx, 'openai-completions', [
        `ok:${getLastWireUserText(ctx, 'openai-completions')}`,
      ]);
    });
    servers.push(server);

    const project = { projectId: 'proj-mc', workspace: '/virtual/proj-mc' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key',
    };

    const rt1 = await createSessionRuntime({ dataDir });
    runtimes.push(rt1);

    const s1 = await rt1.openSession({ sessionId: 'sess-mc-01', project, magpie });
    expect(s1.status).toBe('interrupted');
    expect(s1.getInterruption()?.unpairedToolCalls).toEqual([
      { toolCallId: 'call_crash_tool_2', toolName: 'side_effect_op' },
    ]);

    await s1.resolveInterruption({ strategy: 'discard-unsettled-turn' });
    await s1.unload();

    const s2 = await rt1.openSession({ sessionId: 'sess-mc-01', project, magpie });
    expect(s2.status).toBe('idle');
    const t3 = await s2.send('第三轮正常继续');
    expect(t3.executed && t3.text).toBe('ok:第三轮正常继续');
    // Prior settled Turn 1 remains in model context while discarded Turn 2 is omitted!
    expect(outboundBodies[0]).toContain('SEED_TURN_1_COMPLETED');
    expect(outboundBodies[0]).not.toContain('call_crash_tool_2');
    expect(outboundRequests).toBe(1);
    await s2.unload();
  });

  it('distinguishes hung non-cooperative tool past disposeGracePeriodMs from clean fast completion during unload()', async () => {
    const root = createExactTempRoot('mini-butty-p0-grace-');
    const dataDir = join(root, 'data');

    const toolStarted = createDeferred<void>();
    const releaseHungTool = createDeferred<void>();

    const hungTool: HostToolDefinition = {
      name: 'hung_tool',
      label: 'Hung Tool',
      description: 'Ignores AbortSignal past disposeGracePeriodMs',
      parameters: Type.Object({ note: Type.String() }),
      async execute() {
        toolStarted.resolve();
        await releaseHungTool.promise;
        return { content: [{ type: 'text', text: 'late-tool-done' }], details: {} };
      },
    };

    let reqIndex = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      reqIndex += 1;
      if (reqIndex === 1) {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_hung_1',
          name: 'hung_tool',
          args: { note: 'hang' },
        });
        return;
      }
      await sendWireText(ctx, 'openai-completions', ['late-reply']);
    });
    servers.push(server);

    const project = { projectId: 'proj-grace', workspace: '/virtual/proj-grace' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'mock-key',
    };

    const rt = await createSessionRuntime({ dataDir });
    runtimes.push(rt);

    const s1 = await rt.createSession({
      sessionId: 'sess-grace-01',
      project,
      magpie,
      tools: [hungTool],
      policy: { allowedTools: ['hung_tool'] },
      disposeGracePeriodMs: 40,
    });

    const pHung = s1.send('trigger-hung-tool');
    await withTimeout(toolStarted.promise, 5000, 'hung tool start');

    // Unload times out past 40ms grace period while tool is still hung -> must mark interrupted!
    await s1.unload();
    const summaryWhileHung = await rt.getSession({
      projectId: project.projectId,
      sessionId: 'sess-grace-01',
    });
    expect(summaryWhileHung?.status).toBe('interrupted');

    // Late wakeup of hung tool MUST NOT wash disk back to idle
    releaseHungTool.resolve();
    await pHung.catch(() => undefined);

    const summaryAfterLateTool = await rt.getSession({
      projectId: project.projectId,
      sessionId: 'sess-grace-01',
    });
    expect(summaryAfterLateTool?.status).toBe('interrupted');
    expect(summaryAfterLateTool?.interruption?.unpairedToolCalls).toEqual([
      { toolCallId: 'call_hung_1', toolName: 'hung_tool' },
    ]);
  });
});
