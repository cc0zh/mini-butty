import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  type MockMagpieServer,
  sendWireText,
  startMockMagpieServer,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSessionRuntime,
  RuntimeError,
  type RuntimeEvent,
  type SessionRuntime,
} from './index.js';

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

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

describe('[Runtime Contract] resolveTransientContext pre-host assembly, idempotency, failure & cancellation', () => {
  const cleanups: Array<() => void> = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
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
    it(`(${api}) resolves fresh transientContext right before queued execution without affecting deliveryId dedup or persisting to JSONL`, async () => {
      const env = createIsolatedEnv(`mb-rt-resolve-tc-${api}-`);
      cleanups.push(() => env.cleanup());

      const firstArrived = createDeferred<void>();
      const firstRelease = createDeferred<void>();
      let dynamicCounter = 0;
      let secondWireMessages = '';

      const server = await startMockMagpieServer(async (ctx) => {
        const txt = getLastWireUserText(ctx, api);
        if (txt === 'FIRST') {
          firstArrived.resolve();
          await firstRelease.promise;
          dynamicCounter = 42;
        } else if (txt === 'SECOND') {
          secondWireMessages = JSON.stringify(
            api === 'openai-completions'
              ? (ctx.request.body.messages ?? [])
              : (ctx.request.body.input ?? [])
          );
        }
        await sendWireText(ctx, api, [`reply:${txt}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const badOpts = {
        sessionId: 'bad-tc',
        project: { projectId: 'p-tc', workspace: '/virtual/p-tc' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'm',
          apiKey: 'k',
        },
        resolveTransientContext: 'not-a-fn' as unknown as () => undefined,
      };
      await expect(rt.createSession(badOpts)).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

      const session = await rt.createSession({
        sessionId: 's-tc',
        project: { projectId: 'p-tc', workspace: '/virtual/p-tc' },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'm', apiKey: 'k' },
        resolveTransientContext: (ctx) => ({
          label: 'dynamic-state',
          content: `counter=${dynamicCounter};delivery=${ctx.deliveryId}`,
        }),
      });

      const r1 = await session.deliver('FIRST', { deliveryId: 'del-1' });
      await withTimeout(firstArrived.promise, 5000, 'first arrived');

      const r2 = await session.deliver('SECOND', {
        deliveryId: 'del-2',
        transientContext: { label: 'static-note', content: 'STATIC_VAL' },
      });
      expect(r2.initialStatus).toBe('queued');

      firstRelease.resolve();
      const [res1, res2] = await Promise.all([r1.result, r2.result]);
      expect(res1.outcome).toBe('completed');
      expect(res2.outcome).toBe('completed');

      expect(secondWireMessages).toContain('counter=42;delivery=del-2');
      expect(secondWireMessages).toContain('STATIC_VAL');

      // Dynamic counter changed, yet retry with same deliveryId + same input + static transientContext is deduplicated!
      dynamicCounter = 99;
      const r2Dedup = await session.deliver('SECOND', {
        deliveryId: 'del-2',
        transientContext: { label: 'static-note', content: 'STATIC_VAL' },
      });
      expect(r2Dedup.deduplicated).toBe(true);

      // Changing input with same deliveryId still throws DELIVERY_CONFLICT
      await expect(
        session.deliver('SECOND_MODIFIED', { deliveryId: 'del-2' })
      ).rejects.toMatchObject({ code: 'DELIVERY_CONFLICT' });

      // Persisted messages must NOT retain dynamic transientContext
      const page = await rt.readSessionMessages({
        projectId: 'p-tc',
        sessionId: 's-tc',
        workspace: '/virtual/p-tc',
        limit: 20,
      });
      expect(JSON.stringify(page.items)).not.toContain('counter=42');
    });

    it(`(${api}) settles cleanly on resolveTransientContext errors and uncooperative-signal abort/stopExecution/unload`, async () => {
      const env = createIsolatedEnv(`mb-rt-resolve-tc-err-${api}-`);
      cleanups.push(() => env.cleanup());

      let httpCalls = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        httpCalls += 1;
        await sendWireText(ctx, api, [`ok:${getLastWireUserText(ctx, api)}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const events: RuntimeEvent[] = [];
      rt.subscribe({ projectId: 'p-tc-err' }, (ev) => events.push(ev));

      let mode: 'throw' | 'hang' | 'ok' = 'throw';
      const hangEntered = createDeferred<void>();

      const session = await rt.createSession({
        sessionId: 's-tc-err',
        project: { projectId: 'p-tc-err', workspace: '/virtual/p-tc-err' },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'm', apiKey: 'k' },
        resolveTransientContext: async () => {
          if (mode === 'throw') {
            throw new RuntimeError('INVALID_CONFIG', 'Dynamic transient failure');
          }
          if (mode === 'hang') {
            hangEntered.resolve();
            // Intentionally never resolves even when signal aborts
            return await new Promise<undefined>(() => undefined);
          }
          return { label: 'dyn', content: 'ready' };
        },
      });

      // 1. Throw path settles cleanly as executed: false, outcome: 'failed', sessionStatus: 'idle', zero HTTP calls
      await expect(session.send('FAIL_PREP', { deliveryId: 'del-fail' })).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
      });
      expect(httpCalls).toBe(0);
      const summaryAfterFail = await rt.getSession({
        projectId: 'p-tc-err',
        sessionId: 's-tc-err',
        workspace: '/virtual/p-tc-err',
      });
      expect(summaryAfterFail?.status).toBe('idle');
      const settledFail = events.find(
        (e) => e.type === 'run_settled' && e.deliveryId === 'del-fail'
      );
      expect(settledFail).toMatchObject({
        type: 'run_settled',
        executed: false,
        outcome: 'failed',
        settled: true,
        sessionStatus: 'idle',
        interrupted: false,
        stage: 'run_started',
      });

      // 2. Uncooperative hang during resolveTransientContext is immediately unblocked by stopExecution while preserving queued item
      mode = 'hang';
      const rHang = await session.deliver('HANG_PREP', { deliveryId: 'del-hang' });
      await withTimeout(hangEntered.promise, 5000, 'hang entered');
      mode = 'ok';
      const rAfter = await session.deliver('AFTER_HANG', { deliveryId: 'del-after' });

      const execId = rHang.executionId ?? '';
      expect(execId).not.toBe('');
      const stopRes = await session.stopExecution(execId);
      expect(stopRes).toMatchObject({
        stopRequested: true,
        reason: 'stop_requested',
        stage: 'run_started',
      });

      const [hangResult, afterResult] = await Promise.all([rHang.result, rAfter.result]);
      expect(hangResult.executed).toBe(false);
      expect(hangResult.outcome).toBe('aborted');
      expect(afterResult.executed).toBe(true);
      expect(afterResult.text).toBe('ok:AFTER_HANG');
      expect(httpCalls).toBe(1);

      // 3. Unload while hanging in resolveTransientContext does not block
      mode = 'hang';
      const hang2 = createDeferred<void>();
      const s2 = await rt.createSession({
        sessionId: 's-tc-unload',
        project: { projectId: 'p-tc-err', workspace: '/virtual/p-tc-err' },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'm', apiKey: 'k' },
        resolveTransientContext: async () => {
          hang2.resolve();
          return await new Promise<undefined>(() => undefined);
        },
      });
      const rUnload = await s2.deliver('UNLOAD_HANG');
      await withTimeout(hang2.promise, 5000, 'hang2 entered');
      await withTimeout(s2.unload(), 3000, 'unload converges');
      const unloadRes = await rUnload.result;
      expect(unloadRes.executed).toBe(false);
      expect(unloadRes.outcome).toBe('aborted');
    });
  }
});
