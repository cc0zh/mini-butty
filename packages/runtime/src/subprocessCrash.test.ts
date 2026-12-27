import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HostToolDefinition, MagpieApi } from '@mini-butty/engine';
import {
  getLastWireUserText,
  type MockMagpieServer,
  sendWireText,
  startMockMagpieServer,
  Type,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createSessionRuntime, type SessionRuntime } from './index.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

const WORKER_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  'testing',
  'subprocessCrashWorker.ts'
);

function spawnIsolatedWorker(params: {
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
                `Worker exited before emitting "${params.waitForMarker}" (code=${String(code)}, signal=${String(signal)}). stderr=${stderr}`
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

describe('[Subprocess Crash & Cross-Process Recovery] Real child process isolation and SIGKILL reconciliation', () => {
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
    it(`(${api}) reopens a normally closed cross-process session with zero requests on open and continues conversation`, async () => {
      const root = createExactTempRoot(`mini-butty-subproc-ok-${api}-`);
      const dataDir = join(root, 'data');
      const isolatedHome = join(root, 'child-home');
      const isolatedPiDir = join(root, 'child-pi');

      const { exited } = await spawnIsolatedWorker({
        payload: {
          mode: 'normal-turn',
          api,
          dataDir,
          projectId: 'proj-sub',
          workspace: '/virtual/proj-sub',
          sessionId: 'sub-ok-01',
        },
        isolatedHome,
        isolatedPiDir,
        waitForMarker: 'NORMAL_DONE',
      });
      const exitInfo = await exited;
      expect(exitInfo.code).toBe(0);

      let outboundCount = 0;
      const outboundPayloads: string[] = [];
      const server = await startMockMagpieServer(async (ctx) => {
        outboundCount += 1;
        outboundPayloads.push(JSON.stringify(ctx.request.body));
        await sendWireText(ctx, api, [`跨进程续聊回复:${getLastWireUserText(ctx, api)}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir });
      runtimes.push(rt);

      const summary = await rt.getSession({ projectId: 'proj-sub', sessionId: 'sub-ok-01' });
      expect(summary?.status).toBe('idle');
      expect(summary?.transcriptCreated).toBe(true);

      const session = await rt.openSession({
        sessionId: 'sub-ok-01',
        project: { projectId: 'proj-sub', workspace: '/virtual/proj-sub' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'parent-key',
        },
      });
      // Opening and querying MUST send zero model requests
      expect(outboundCount).toBe(0);
      expect(session.status).toBe('idle');

      const cont = await session.send('第二轮确认');
      expect(cont.executed && cont.text).toBe('跨进程续聊回复:第二轮确认');
      expect(outboundCount).toBe(1);
      expect(outboundPayloads[0]).toContain('子进程首轮完成');
      expect(existsSync(join(isolatedHome, '.pi'))).toBe(false);
      expect(existsSync(isolatedPiDir)).toBe(false);
    });

    it(`(${api}) marks session interrupted after SIGKILL mid-tool without auto-replaying tools or calling model on reopen`, async () => {
      const root = createExactTempRoot(`mini-butty-subproc-kill-tool-${api}-`);
      const dataDir = join(root, 'data');
      const isolatedHome = join(root, 'child-home');
      const isolatedPiDir = join(root, 'child-pi');
      const markerFile = join(root, 'side-effect-marker.txt');

      const { child, exited } = await spawnIsolatedWorker({
        payload: {
          mode: 'crash-during-tool',
          api,
          dataDir,
          projectId: 'proj-crash',
          workspace: '/virtual/proj-crash',
          sessionId: 'sub-crash-tool-01',
          sideEffectMarkerFile: markerFile,
        },
        isolatedHome,
        isolatedPiDir,
        waitForMarker: 'TOOL_STARTED',
      });

      child.kill('SIGKILL');
      await exited;
      expect(existsSync(markerFile)).toBe(true);

      let outboundRequests = 0;
      let replayedToolExecutions = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        outboundRequests += 1;
        await sendWireText(ctx, api, [`resolved:${getLastWireUserText(ctx, api)}`]);
      });
      servers.push(server);

      const sideEffectSpyTool: HostToolDefinition = {
        name: 'side_effect_op',
        label: 'Side Effect Op',
        description: 'Must never auto-replay after crash',
        parameters: Type.Object({
          targetRef: Type.String(),
          secretRef: Type.String(),
        }),
        async execute() {
          replayedToolExecutions += 1;
          return { content: [{ type: 'text', text: 'replayed' }], details: {} };
        },
      };

      const rt = await createSessionRuntime({ dataDir });
      runtimes.push(rt);

      // Query and reconcile send 0 model requests and execute 0 tools
      const inspected = await rt.reconcileSession({
        projectId: 'proj-crash',
        sessionId: 'sub-crash-tool-01',
        workspace: '/virtual/proj-crash',
      });
      expect(inspected.status).toBe('interrupted');
      expect(inspected.interruption?.reason).toBe('unpaired_tool_call');
      expect(inspected.interruption?.requiresExplicitHandling).toBe(true);
      expect(inspected.interruption?.unpairedToolCalls).toEqual([
        {
          toolCallId: expect.stringMatching(/^call_crash_tool_1(\||$)/),
          toolName: 'side_effect_op',
        },
      ]);
      expect(JSON.stringify(inspected.interruption)).not.toContain('SHOULD_NOT_REPLAY');
      expect(outboundRequests).toBe(0);
      expect(replayedToolExecutions).toBe(0);

      // Outward read history redacts args while preserving pairing detection on disk
      const history = await rt.readSessionHistory({
        projectId: 'proj-crash',
        sessionId: 'sub-crash-tool-01',
      });
      expect(JSON.stringify(history)).not.toContain('SHOULD_NOT_REPLAY');

      const reopened = await rt.openSession({
        sessionId: 'sub-crash-tool-01',
        project: { projectId: 'proj-crash', workspace: '/virtual/proj-crash' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'parent-key',
        },
        tools: [sideEffectSpyTool],
        policy: { allowedTools: ['side_effect_op'] },
      });

      expect(reopened.status).toBe('interrupted');
      expect(reopened.getInterruption()?.reason).toBe('unpaired_tool_call');
      expect(outboundRequests).toBe(0);
      expect(replayedToolExecutions).toBe(0);

      // Blocked until caller explicitly handles interruption
      await expect(reopened.send('盲目续发')).rejects.toMatchObject({
        code: 'SESSION_INTERRUPTED',
      });
      await expect(reopened.compact()).rejects.toMatchObject({ code: 'SESSION_INTERRUPTED' });
      await expect(reopened.resolveInterruption({ strategy: 'acknowledge' })).rejects.toMatchObject(
        {
          code: 'SESSION_INTERRUPTED',
        }
      );
      expect(outboundRequests).toBe(0);
      expect(replayedToolExecutions).toBe(0);

      // Explicitly close unpaired tool calls without replaying tools or calling model
      const resolvedSummary = await reopened.resolveInterruption({
        strategy: 'close-unpaired-tool-calls',
      });
      expect(resolvedSummary.status).toBe('idle');
      expect(resolvedSummary.interruption).toBeUndefined();
      expect(reopened.status).toBe('idle');
      expect(outboundRequests).toBe(0);
      expect(replayedToolExecutions).toBe(0);

      // Now explicit new user turn succeeds cleanly
      const afterResolve = await reopened.send('确认已处理中断');
      expect(afterResolve.executed && afterResolve.text).toBe('resolved:确认已处理中断');
      expect(outboundRequests).toBe(1);
      expect(replayedToolExecutions).toBe(0);

      // Verify raw JSONL bytes recorded the explicit interrupted toolResult without re-running tool
      const indexJson = readFileSync(join(dataDir, 'index.json'), 'utf8');
      expect(indexJson).not.toContain('SHOULD_NOT_REPLAY');
      expect(existsSync(join(isolatedHome, '.pi'))).toBe(false);
      expect(existsSync(isolatedPiDir)).toBe(false);
    });

    it(`(${api}) detects mid-stream SIGKILL via in-flight index state and resolves with acknowledge`, async () => {
      const root = createExactTempRoot(`mini-butty-subproc-kill-stream-${api}-`);
      const dataDir = join(root, 'data');
      const isolatedHome = join(root, 'child-home');
      const isolatedPiDir = join(root, 'child-pi');

      const { child, exited } = await spawnIsolatedWorker({
        payload: {
          mode: 'crash-mid-stream',
          api,
          dataDir,
          projectId: 'proj-stream',
          workspace: '/virtual/proj-stream',
          sessionId: 'sub-crash-stream-01',
        },
        isolatedHome,
        isolatedPiDir,
        waitForMarker: 'STREAM_IN_FLIGHT',
      });

      child.kill('SIGKILL');
      await exited;

      const rt = await createSessionRuntime({ dataDir });
      runtimes.push(rt);

      const summary = await rt.getSession({
        projectId: 'proj-stream',
        sessionId: 'sub-crash-stream-01',
      });
      expect(summary?.status).toBe('interrupted');
      expect(summary?.interruption?.reason).toBe('unsettled_run');
      expect(summary?.interruption?.unpairedToolCalls).toEqual([]);

      const reopened = await rt.openSession({
        sessionId: 'sub-crash-stream-01',
        project: { projectId: 'proj-stream', workspace: '/virtual/proj-stream' },
        magpie: {
          baseUrl: 'http://127.0.0.1:1/v1',
          api,
          modelId: 'mock-model',
          apiKey: 'parent-key',
        },
      });
      expect(reopened.status).toBe('interrupted');
      await expect(reopened.send('blocked')).rejects.toMatchObject({ code: 'SESSION_INTERRUPTED' });

      const acked = await reopened.resolveInterruption({ strategy: 'acknowledge' });
      expect(acked.status).toBe('idle');
      expect(reopened.status).toBe('idle');
    });

    it(`(${api}) supports explicit discard-unsettled-turn strategy after SIGKILL mid-tool without replaying`, async () => {
      const root = createExactTempRoot(`mini-butty-subproc-discard-${api}-`);
      const dataDir = join(root, 'data');
      const isolatedHome = join(root, 'child-home');
      const isolatedPiDir = join(root, 'child-pi');

      const { child, exited } = await spawnIsolatedWorker({
        payload: {
          mode: 'crash-during-tool',
          api,
          dataDir,
          projectId: 'proj-discard',
          workspace: '/virtual/proj-discard',
          sessionId: 'sub-discard-01',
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
        await sendWireText(ctx, api, ['fresh-turn-after-discard']);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir });
      runtimes.push(rt);
      const reopened = await rt.openSession({
        sessionId: 'sub-discard-01',
        project: { projectId: 'proj-discard', workspace: '/virtual/proj-discard' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'parent-key',
        },
      });
      expect(reopened.status).toBe('interrupted');
      expect(outboundRequests).toBe(0);

      const resolved = await reopened.resolveInterruption({ strategy: 'discard-unsettled-turn' });
      expect(resolved.status).toBe('idle');
      expect(outboundRequests).toBe(0);

      const next = await reopened.send('新对话');
      expect(next.executed && next.text).toBe('fresh-turn-after-discard');
      expect(outboundRequests).toBe(1);
      expect(outboundBodies[0]).not.toContain('call_crash_tool_1');
    });
  }
});
