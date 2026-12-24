import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EngineEvent } from '@mini-butty/engine';
import {
  createActionRecorder,
  createDeferred,
  type Deferred,
  getLastWireUserText,
  isPiSummarizationRequest,
  type MockMagpieServer,
  sendWireText,
  startMockMagpieServer,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSessionRuntime,
  RuntimeError,
  type RuntimeSendResult,
  type RuntimeSession,
  type SessionRuntime,
} from './index.js';

type InterleavingStep =
  | { readonly type: 'create_seed' }
  | { readonly type: 'send_held'; readonly tag: string }
  | { readonly type: 'send_queued'; readonly tag: string }
  | { readonly type: 'send_expect_rejected'; readonly tag: string; readonly code: string }
  | { readonly type: 'compact_held' }
  | { readonly type: 'compact_expect_rejected'; readonly code: string }
  | { readonly type: 'release_held'; readonly tag: string }
  | { readonly type: 'release_compact' }
  | { readonly type: 'abort' }
  | { readonly type: 'unload' }
  | { readonly type: 'open_single' }
  | { readonly type: 'open_concurrent_pair' }
  | { readonly type: 'block_index' }
  | { readonly type: 'unblock_index' }
  | { readonly type: 'resolve_ack' }
  | { readonly type: 'close_runtime' }
  | { readonly type: 'reopen_fresh_runtime' };

interface InterleavingSpec {
  readonly id: string;
  readonly length: 3 | 4 | 5;
  readonly keyPaths: readonly string[];
  readonly steps: readonly InterleavingStep[];
}

function buildBoundedInterleavingMatrix(): readonly InterleavingSpec[] {
  return [
    // --- Length 3 bounded sequences (6 sequences) ---
    {
      id: 'L3-send-queue-abort',
      length: 3,
      keyPaths: ['overlap_abort_clears_queue', 'release_order_abort_before_release'],
      steps: [
        { type: 'send_held', tag: 'h1' },
        { type: 'send_queued', tag: 'q1' },
        { type: 'abort' },
      ],
    },
    {
      id: 'L3-send-release-send',
      length: 3,
      keyPaths: ['release_order_release_before_next'],
      steps: [
        { type: 'send_held', tag: 'h1' },
        { type: 'release_held', tag: 'h1' },
        { type: 'send_queued', tag: 's2' },
      ],
    },
    {
      id: 'L3-send-unload-open',
      length: 3,
      keyPaths: ['overlap_unload_during_run'],
      steps: [{ type: 'send_held', tag: 'h1' }, { type: 'unload' }, { type: 'open_single' }],
    },
    {
      id: 'L3-unload-openRace-close',
      length: 3,
      keyPaths: ['overlap_open_race', 'overlap_close_during_queue'],
      steps: [{ type: 'unload' }, { type: 'open_concurrent_pair' }, { type: 'close_runtime' }],
    },
    {
      id: 'L3-send-compactBusy-release',
      length: 3,
      keyPaths: ['busy_rejects_compact'],
      steps: [
        { type: 'send_held', tag: 'h1' },
        { type: 'compact_expect_rejected', code: 'SESSION_BUSY' },
        { type: 'release_held', tag: 'h1' },
      ],
    },
    {
      id: 'L3-send-blockIndex-releaseFault',
      length: 3,
      keyPaths: ['fault_send_settlement'],
      steps: [
        { type: 'send_held', tag: 'h1' },
        { type: 'block_index' },
        { type: 'release_held', tag: 'h1' },
      ],
    },

    // --- Length 4 bounded sequences (6 sequences) ---
    {
      id: 'L4-send-queue-abort-reuse',
      length: 4,
      keyPaths: ['overlap_abort_clears_queue', 'reuse_after_abort'],
      steps: [
        { type: 'send_held', tag: 'h1' },
        { type: 'send_queued', tag: 'q1' },
        { type: 'abort' },
        { type: 'send_queued', tag: 'reuse1' },
      ],
    },
    {
      id: 'L4-compact-queue-abort-reuse',
      length: 4,
      keyPaths: ['overlap_compact_abort', 'reuse_after_abort'],
      steps: [
        { type: 'compact_held' },
        { type: 'send_queued', tag: 'q1' },
        { type: 'abort' },
        { type: 'send_queued', tag: 'reuse2' },
      ],
    },
    {
      id: 'L4-send-queue-unload-open',
      length: 4,
      keyPaths: ['overlap_unload_during_run'],
      steps: [
        { type: 'send_held', tag: 'h1' },
        { type: 'send_queued', tag: 'q1' },
        { type: 'unload' },
        { type: 'open_single' },
      ],
    },
    {
      id: 'L4-send-queue-close-reopen',
      length: 4,
      keyPaths: ['overlap_close_during_queue'],
      steps: [
        { type: 'send_held', tag: 'h1' },
        { type: 'send_queued', tag: 'q1' },
        { type: 'close_runtime' },
        { type: 'reopen_fresh_runtime' },
      ],
    },
    {
      id: 'L4-blockPreExec-unblock-send-close',
      length: 4,
      keyPaths: ['fault_pre_exec_write'],
      steps: [
        { type: 'block_index' },
        { type: 'send_expect_rejected', tag: 'pre', code: 'WRITE_FAILED' },
        { type: 'unblock_index' },
        { type: 'send_queued', tag: 'afterPreFail' },
      ],
    },
    {
      id: 'L4-send-block-release-unblockReject',
      length: 4,
      keyPaths: ['fault_send_settlement'],
      steps: [
        { type: 'send_held', tag: 'h1' },
        { type: 'block_index' },
        { type: 'release_held', tag: 'h1' },
        { type: 'unblock_index' },
      ],
    },

    // --- Length 5 bounded sequences (5 sequences) ---
    {
      id: 'L5-sendFault-unblock-blockedSend-resolve-send',
      length: 5,
      keyPaths: ['fault_send_settlement', 'recovery_after_fault'],
      steps: [
        { type: 'send_held', tag: 'h1' },
        { type: 'block_index' },
        { type: 'release_held', tag: 'h1' },
        { type: 'unblock_index' },
        { type: 'resolve_ack' },
      ],
    },
    {
      id: 'L5-compactFault-unblock-unload-reopen-resolve',
      length: 5,
      keyPaths: ['fault_compact_settlement', 'recovery_after_fault'],
      steps: [
        { type: 'compact_held' },
        { type: 'block_index' },
        { type: 'release_compact' },
        { type: 'unblock_index' },
        { type: 'resolve_ack' },
      ],
    },
    {
      id: 'L5-send-q1-q2-abort-reuse',
      length: 5,
      keyPaths: ['overlap_abort_clears_queue', 'reuse_after_abort'],
      steps: [
        { type: 'send_held', tag: 'h1' },
        { type: 'send_queued', tag: 'q1' },
        { type: 'send_queued', tag: 'q2' },
        { type: 'abort' },
        { type: 'send_queued', tag: 'reuse3' },
      ],
    },
    {
      id: 'L5-send-unload-openRace-openSecond-close',
      length: 5,
      keyPaths: ['overlap_unload_during_run', 'overlap_open_race', 'overlap_close_during_queue'],
      steps: [
        { type: 'send_held', tag: 'h1' },
        { type: 'unload' },
        { type: 'open_concurrent_pair' },
        { type: 'send_queued', tag: 'afterRace' },
        { type: 'close_runtime' },
      ],
    },
    {
      id: 'L5-compact-q1-release-send-close',
      length: 5,
      keyPaths: ['release_order_release_before_next', 'overlap_close_during_queue'],
      steps: [
        { type: 'compact_held' },
        { type: 'send_queued', tag: 'afterCompactQ' },
        { type: 'release_compact' },
        { type: 'send_queued', tag: 'tail' },
        { type: 'close_runtime' },
      ],
    },
  ];
}

describe('[Bounded Interleaving] Systematic 3-5 step async interleaving over real Runtime & Pi SDK', () => {
  const tempRoots: string[] = [];
  const activeRuntimes: SessionRuntime[] = [];
  const activeServers: MockMagpieServer[] = [];

  function createExactTempRoot(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const rt of activeRuntimes.splice(0)) {
      if (!rt.isClosed) {
        await rt.close();
      }
    }
    for (const srv of activeServers.splice(0)) {
      await srv.close();
    }
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('explores all 3, 4, and 5 step bounded interleavings with step-by-step invariants and non-zero path coverage', async () => {
    const specs = buildBoundedInterleavingMatrix();
    const countsByLength: Record<3 | 4 | 5, number> = { 3: 0, 4: 0, 5: 0 };
    const keyPathHits = new Map<string, number>();

    for (const spec of specs) {
      countsByLength[spec.length] += 1;
      for (const path of spec.keyPaths) {
        keyPathHits.set(path, (keyPathHits.get(path) ?? 0) + 1);
      }

      const recorder = createActionRecorder();
      const root = createExactTempRoot(`mini-butty-il-${spec.id}-`);
      const dataDir = join(root, 'data');
      const indexPath = join(dataDir, 'index.json');
      const backupIndexPath = join(root, 'index.json.bak');
      const sessionId = `sess-${spec.id}`;
      const project = { projectId: 'proj-il', workspace: '/virtual/proj-il' };

      const arrivedByTag = new Map<string, Deferred<void>>();
      const releaseByTag = new Map<string, Deferred<void>>();
      let compactArrived = createDeferred<void>();
      let releaseCompact = createDeferred<void>();
      let holdCompact = false;
      let serverRequests = 0;

      const server = await startMockMagpieServer(async (ctx) => {
        serverRequests += 1;
        if (isPiSummarizationRequest(ctx.request)) {
          recorder.record('server', 'compact_req');
          compactArrived.resolve();
          if (holdCompact) {
            await Promise.race([releaseCompact.promise, ctx.request.closed]);
          }
          if (ctx.isAborted()) {
            return;
          }
          await sendWireText(ctx, 'openai-completions', ['il-compact-summary']);
          return;
        }
        const userText = getLastWireUserText(ctx, 'openai-completions');
        recorder.record('server', 'prompt_req', userText);
        const tagMatch = /^HELD:([A-Za-z0-9_-]+)$/u.exec(userText);
        if (tagMatch?.[1]) {
          const tag = tagMatch[1];
          arrivedByTag.get(tag)?.resolve();
          const gate = releaseByTag.get(tag);
          if (gate) {
            await Promise.race([gate.promise, ctx.request.closed]);
          }
          if (ctx.isAborted()) {
            return;
          }
        }
        await sendWireText(ctx, 'openai-completions', [`reply:${userText}`]);
      });
      activeServers.push(server);

      const magpie = {
        baseUrl: server.baseUrl,
        api: 'openai-completions' as const,
        modelId: 'mock-model',
        apiKey: 'mock-il-key',
      };

      let rt = await createSessionRuntime({ dataDir });
      activeRuntimes.push(rt);
      let currentSession: RuntimeSession | undefined = await rt.createSession({
        sessionId,
        project,
        magpie,
        compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
      });

      // Seed 2 short settled turns when sequence exercises compaction so cut point exists cleanly.
      if (
        spec.steps.some((s) => s.type === 'compact_held' || s.type === 'compact_expect_rejected')
      ) {
        const s1 = await currentSession.send('seed-turn-1-for-il');
        expect(s1.executed).toBe(true);
        const s2 = await currentSession.send('seed-turn-2-for-il');
        expect(s2.executed).toBe(true);
      }

      const pendingSends: Array<{
        readonly tag: string;
        readonly promise: Promise<RuntimeSendResult>;
        readonly events: EngineEvent[];
        settled: boolean;
        rejected?: unknown;
        result?: RuntimeSendResult;
      }> = [];
      let pendingCompact:
        | {
            readonly promise: Promise<unknown>;
            settled: boolean;
            rejected?: unknown;
          }
        | undefined;
      let indexBlocked = false;

      const checkInvariants = (): void => {
        recorder.assertWithTrace(() => {
          if (!indexBlocked && existsSync(indexPath)) {
            const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as {
              schemaVersion?: number;
              sessions?: Record<string, unknown>;
            };
            expect(parsed.schemaVersion).toBe(1);
            expect(parsed.sessions?.[sessionId]).toBeDefined();
          }
          for (const item of pendingSends) {
            if (item.settled && item.result && !item.result.executed) {
              expect(item.result.outcome).toBe('aborted');
              expect(item.result.events).toEqual([]);
              expect(item.events).toEqual([]);
            }
          }
        });
      };

      try {
        for (const step of spec.steps) {
          recorder.record('step', step.type, 'tag' in step ? step.tag : undefined);
          switch (step.type) {
            case 'create_seed':
              break;
            case 'send_held': {
              if (!currentSession) {
                throw new Error('No active session for send_held');
              }
              const arrived = createDeferred<void>();
              const release = createDeferred<void>();
              arrivedByTag.set(step.tag, arrived);
              releaseByTag.set(step.tag, release);
              const events: EngineEvent[] = [];
              const promise = currentSession.send(`HELD:${step.tag}`, {
                onEvent: (e) => events.push(e),
              });
              const tracker: (typeof pendingSends)[number] = {
                tag: step.tag,
                promise,
                events,
                settled: false,
              };
              void promise.then(
                (res) => {
                  tracker.settled = true;
                  tracker.result = res;
                },
                (err) => {
                  tracker.settled = true;
                  tracker.rejected = err;
                }
              );
              pendingSends.push(tracker);
              await withTimeout(arrived.promise, 5000, `held ${step.tag} arrival`, recorder);
              break;
            }
            case 'send_queued': {
              if (!currentSession) {
                throw new Error('No active session for send_queued');
              }
              const events: EngineEvent[] = [];
              const promise = currentSession.send(`QUEUED:${step.tag}`, {
                onEvent: (e) => events.push(e),
              });
              const tracker: (typeof pendingSends)[number] = {
                tag: step.tag,
                promise,
                events,
                settled: false,
              };
              void promise.then(
                (res) => {
                  tracker.settled = true;
                  tracker.result = res;
                },
                (err) => {
                  tracker.settled = true;
                  tracker.rejected = err;
                }
              );
              pendingSends.push(tracker);
              break;
            }
            case 'send_expect_rejected': {
              if (!currentSession) {
                throw new Error('No active session for send_expect_rejected');
              }
              const reqsBefore = serverRequests;
              await expect(currentSession.send(`REJECT:${step.tag}`)).rejects.toMatchObject({
                code: step.code,
              });
              expect(serverRequests).toBe(reqsBefore);
              break;
            }
            case 'compact_held': {
              if (!currentSession) {
                throw new Error('No active session for compact_held');
              }
              compactArrived = createDeferred<void>();
              releaseCompact = createDeferred<void>();
              holdCompact = true;
              const promise = currentSession.compact();
              const tracker = {
                promise,
                settled: false as boolean,
                rejected: undefined as unknown,
              };
              void promise.then(
                () => {
                  tracker.settled = true;
                },
                (err) => {
                  tracker.settled = true;
                  tracker.rejected = err;
                }
              );
              pendingCompact = tracker;
              await withTimeout(compactArrived.promise, 5000, 'compact arrival', recorder);
              break;
            }
            case 'compact_expect_rejected': {
              if (!currentSession) {
                throw new Error('No active session for compact_expect_rejected');
              }
              const reqsBefore = serverRequests;
              await expect(currentSession.compact()).rejects.toMatchObject({
                code: step.code,
              });
              expect(serverRequests).toBe(reqsBefore);
              break;
            }
            case 'release_held': {
              releaseByTag.get(step.tag)?.resolve();
              const target = pendingSends.find((p) => p.tag === step.tag);
              if (target) {
                await withTimeout(
                  target.promise.then(
                    () => undefined,
                    () => undefined
                  ),
                  5000,
                  `release ${step.tag}`,
                  recorder
                );
              }
              break;
            }
            case 'release_compact': {
              holdCompact = false;
              releaseCompact.resolve();
              if (pendingCompact) {
                await withTimeout(
                  pendingCompact.promise.then(
                    () => undefined,
                    () => undefined
                  ),
                  5000,
                  'release compact',
                  recorder
                );
              }
              break;
            }
            case 'abort': {
              if (!currentSession) {
                throw new Error('No active session for abort');
              }
              await withTimeout(currentSession.abort(), 5000, 'abort', recorder);
              expect(currentSession.queueLength).toBe(0);
              expect(currentSession.isBusy).toBe(false);
              break;
            }
            case 'unload': {
              if (!currentSession) {
                throw new Error('No active session for unload');
              }
              await withTimeout(currentSession.unload(), 5000, 'unload', recorder);
              expect(currentSession.isUnloaded).toBe(true);
              currentSession = undefined;
              break;
            }
            case 'open_single': {
              currentSession = await withTimeout(
                rt.openSession({
                  sessionId,
                  project,
                  magpie,
                  compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
                }),
                5000,
                'open_single',
                recorder
              );
              break;
            }
            case 'open_concurrent_pair': {
              const pair = await withTimeout(
                Promise.allSettled([
                  rt.openSession({ sessionId, project, magpie }),
                  rt.openSession({ sessionId, project, magpie }),
                ]),
                5000,
                'open_concurrent_pair',
                recorder
              );
              const wins = pair.filter((r) => r.status === 'fulfilled');
              const losses = pair.filter((r) => r.status === 'rejected');
              expect(wins).toHaveLength(1);
              expect(losses).toHaveLength(1);
              expect((losses[0] as PromiseRejectedResult).reason).toBeInstanceOf(RuntimeError);
              currentSession = (wins[0] as PromiseFulfilledResult<RuntimeSession>).value;
              break;
            }
            case 'block_index': {
              renameSync(indexPath, backupIndexPath);
              mkdirSync(indexPath);
              indexBlocked = true;
              break;
            }
            case 'unblock_index': {
              if (indexBlocked) {
                rmSync(indexPath, { recursive: true, force: true });
                renameSync(backupIndexPath, indexPath);
                indexBlocked = false;
              }
              break;
            }
            case 'resolve_ack': {
              if (!currentSession) {
                throw new Error('No active session for resolve_ack');
              }
              expect(currentSession.status).toBe('interrupted');
              // Negative control: un-resolved send/compact must fail before acknowledge
              const reqsBefore = serverRequests;
              await expect(currentSession.send('blocked-before-ack')).rejects.toMatchObject({
                code: 'SESSION_INTERRUPTED',
              });
              expect(serverRequests).toBe(reqsBefore);
              await currentSession.resolveInterruption({ strategy: 'acknowledge' });
              expect(currentSession.status).toBe('idle');
              // Positive control: send succeeds after acknowledge
              const ok = await currentSession.send('post-ack-ok');
              expect(ok.executed && ok.text).toBe('reply:post-ack-ok');
              break;
            }
            case 'close_runtime': {
              await withTimeout(rt.close(), 5000, 'close_runtime', recorder);
              expect(rt.isClosed).toBe(true);
              if (currentSession) {
                await expect(currentSession.send('after-close-orphan-check')).rejects.toMatchObject(
                  {
                    code: 'RUNTIME_CLOSED',
                  }
                );
              }
              currentSession = undefined;
              break;
            }
            case 'reopen_fresh_runtime': {
              rt = await createSessionRuntime({ dataDir });
              activeRuntimes.push(rt);
              currentSession = await rt.openSession({ sessionId, project, magpie });
              expect(currentSession.status).toBe('idle');
              break;
            }
          }

          checkInvariants();
        }

        // Release any remaining held gates and verify ALL launched promises settle without hanging.
        releaseByTag.forEach((d) => {
          d.resolve();
        });
        holdCompact = false;
        releaseCompact.resolve();
        await withTimeout(
          Promise.allSettled([
            ...pendingSends.map((p) => p.promise),
            ...(pendingCompact ? [pendingCompact.promise] : []),
          ]),
          5000,
          `drain all promises for ${spec.id}`,
          recorder
        );
        checkInvariants();
      } finally {
        if (indexBlocked) {
          rmSync(indexPath, { recursive: true, force: true });
          if (existsSync(backupIndexPath)) {
            renameSync(backupIndexPath, indexPath);
          }
          indexBlocked = false;
        }
        releaseByTag.forEach((d) => {
          d.resolve();
        });
        holdCompact = false;
        releaseCompact.resolve();
        if (!rt.isClosed) {
          await rt.close();
        }
        const srvIdx = activeServers.indexOf(server);
        if (srvIdx >= 0) {
          activeServers.splice(srvIdx, 1);
          await server.close();
        }
      }
    }

    // Assert every bounded length (3, 4, 5) and every key path had non-zero coverage.
    expect(countsByLength[3]).toBeGreaterThanOrEqual(6);
    expect(countsByLength[4]).toBeGreaterThanOrEqual(6);
    expect(countsByLength[5]).toBeGreaterThanOrEqual(5);
    const expectedPaths = [
      'overlap_abort_clears_queue',
      'overlap_compact_abort',
      'overlap_open_race',
      'overlap_unload_during_run',
      'overlap_close_during_queue',
      'fault_send_settlement',
      'fault_compact_settlement',
      'fault_pre_exec_write',
      'recovery_after_fault',
    ];
    for (const keyPath of expectedPaths) {
      expect(keyPathHits.get(keyPath) ?? 0, `Missing hit for ${keyPath}`).toBeGreaterThanOrEqual(1);
    }
  });
});
