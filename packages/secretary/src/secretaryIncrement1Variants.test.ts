import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSecretaryApp,
  type SecretaryApp,
  type SecretaryEvent,
  type WorkerProfileRegistry,
} from './index.js';

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'sec-data');
  const workspace = join(root, 'workspace');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });

  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.PI_CODING_AGENT_DIR = isolatedPiDir;

  return {
    root,
    dataDir,
    workspace,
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

function makeProfiles(options?: {
  readonly goalAutoContinuation?: boolean;
  readonly goalDeclarationTools?: readonly ('goal_complete' | 'goal_blocked' | 'goal_wait')[];
}): WorkerProfileRegistry {
  return {
    'var-worker': {
      description: 'Variant test worker',
      ...(options?.goalDeclarationTools
        ? { goalDeclarationTools: options.goalDeclarationTools }
        : {}),
      ...(options?.goalAutoContinuation !== undefined
        ? { goalAutoContinuation: options.goalAutoContinuation }
        : {}),
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
      }),
    },
  };
}

describe('[Contract Variants / Increment 1] Queued review withdrawal, goalAutoContinuation single review & search/read variants', () => {
  const cleanups: Array<() => void> = [];
  const apps: SecretaryApp[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      if (!app.isClosed) {
        await app.close();
      }
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  });

  it('withdraws queued background review for stopped work without affecting foreground chat or other workers', async () => {
    const env = createIsolatedEnv('mb-sec-inc1-qwd-');
    cleanups.push(() => env.cleanup());

    const fgArrived = createDeferred<void>();
    const fgRelease = createDeferred<void>();
    const reviewAScheduled = createDeferred<void>();
    const workerBDelivered = createDeferred<void>();
    let workerAId = '';
    let workerBId = '';
    let reviewAHitModel = false;

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-qwd') {
        if (userText === 'GO_A') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'qwd_a',
              name: 'session_create',
              args: { title: 'QueuedRevA', taskBrief: 'FAST_A' },
            });
            return;
          }
          workerAId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['a_sent']);
          return;
        }
        if (userText === 'GO_B') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'qwd_b',
              name: 'session_create',
              args: { title: 'QueuedRevB', taskBrief: 'FAST_B' },
            });
            return;
          }
          workerBId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['b_sent']);
          return;
        }
        if (userText === 'HOLD_FG') {
          fgArrived.resolve();
          await fgRelease.promise;
          await sendWireText(ctx, api, ['FG_COMPLETED_CLEANLY']);
          return;
        }
        if (userText.startsWith('[BACKGROUND_EVENT')) {
          if (userText.includes(`sessionId: ${workerAId}`)) {
            reviewAHitModel = true;
            await sendWireText(ctx, api, ['A_SHOULD_HAVE_BEEN_WITHDRAWN']);
            return;
          }
          await sendWireText(ctx, api, ['B_DELIVERED_CLEANLY']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      await sendWireText(ctx, api, [`done:${userText}`]);
    });
    servers.push(server);

    const events: SecretaryEvent[] = [];
    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-qwd', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-qwd',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-qwd',
        apiKey: 'k',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      events.push(ev);
      if (ev.type === 'work_review_scheduled' && ev.sessionId === workerAId) {
        reviewAScheduled.resolve();
      }
      if (ev.type === 'work_delivered' && ev.delivery.sessionId === workerBId) {
        workerBDelivered.resolve();
      }
    });

    // Hold main session on a foreground turn so Worker A's review queues in mainSession!
    const fgPromise = app.send('HOLD_FG');
    await withTimeout(fgArrived.promise, 5000, 'foreground arrived');

    // Also test via direct stopWork: create A & B first before holding? Better: use send on idle first, then hold.
    fgRelease.resolve();
    expect((await fgPromise).text).toBe('FG_COMPLETED_CLEANLY');

    // Now create A & B with autoReview disabled? No, test real queued withdrawal using a second hold on main!
    const aRelease = createDeferred<void>();
    const bRelease = createDeferred<void>();
    const server2 = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
      if (model === 'sec-qwd2') {
        if (userText === 'GO_A') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'q2_a',
              name: 'session_create',
              args: { title: 'A', taskBrief: 'WAIT_A' },
            });
            return;
          }
          workerAId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['a2']);
          return;
        }
        if (userText === 'GO_B') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'q2_b',
              name: 'session_create',
              args: { title: 'B', taskBrief: 'WAIT_B' },
            });
            return;
          }
          workerBId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['b2']);
          return;
        }
        if (userText === 'HOLD_FG2') {
          fgArrived2.resolve();
          await fgRelease2.promise;
          await sendWireText(ctx, api, ['FG2_OK']);
          return;
        }
        if (userText.startsWith('[BACKGROUND_EVENT')) {
          if (userText.includes(`sessionId: ${workerAId}`)) {
            reviewAHitModel = true;
            await sendWireText(ctx, api, ['BAD_A']);
            return;
          }
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'q2_rb',
              name: 'session_read',
              args: { sessionId: workerBId, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['GOOD_B']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }
      if (userText === 'WAIT_A') {
        await aRelease.promise;
        await sendWireText(ctx, api, ['A_DONE']);
        return;
      }
      await bRelease.promise;
      await sendWireText(ctx, api, ['B_DONE']);
    });
    servers.push(server2);

    const fgArrived2 = createDeferred<void>();
    const fgRelease2 = createDeferred<void>();
    const revASched2 = createDeferred<void>();
    const delivB2 = createDeferred<void>();
    reviewAHitModel = false;

    const env2 = createIsolatedEnv('mb-sec-inc1-qwd2-');
    cleanups.push(() => env2.cleanup());
    const app2 = await createSecretaryApp({
      dataDir: env2.dataDir,
      project: { projectId: 'proj-qwd2', workspace: env2.workspace },
      magpie: {
        baseUrl: server2.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-qwd2',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server2.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-qwd2',
        apiKey: 'k',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app2);
    app2.subscribe((ev) => {
      if (ev.type === 'work_review_scheduled' && ev.sessionId === workerAId) {
        revASched2.resolve();
      }
      if (ev.type === 'work_delivered' && ev.delivery.sessionId === workerBId) {
        delivB2.resolve();
      }
    });

    await app2.send('GO_A');
    await app2.send('GO_B');

    // Hold main session on foreground turn
    const fg2 = app2.send('HOLD_FG2');
    await withTimeout(fgArrived2.promise, 5000, 'fg2 arrived');

    // Release A so its review is queued behind HOLD_FG2!
    aRelease.resolve();
    await withTimeout(revASched2.promise, 5000, 'A review queued behind fg2');

    // Stop A while its review is queued -> cancelledReviewCount === 1!
    const stopA = await app2.stopWork(workerAId, { reason: 'withdrawn_while_queued' });
    expect(stopA.workStatus).toBe('stopped');
    expect(stopA.cancelledReviewCount).toBe(1);

    // Release B and foreground -> fg2 completes, A's review NEVER even hits the model, B delivers!
    bRelease.resolve();
    fgRelease2.resolve();
    expect((await fg2).text).toBe('FG2_OK');
    await withTimeout(delivB2.promise, 5000, 'B delivered after fg2');

    expect(reviewAHitModel).toBe(false);
    expect(app2.getDeliveries()).toHaveLength(1);
    expect(app2.getDeliveries()[0]?.summary).toBe('GOOD_B');
  });

  it('triggers background review only once on the final hop of goalAutoContinuation and supports case-insensitive/empty search & background_event trust tag', async () => {
    const env = createIsolatedEnv('mb-sec-inc1-acvar-');
    cleanups.push(() => env.cleanup());

    const delivered = createDeferred<void>();
    let workerId = '';
    let reviewCount = 0;
    let searchCaseOut = '';
    let searchEmptyOut = '';
    let searchBgTagOut = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-acv') {
        if (userText === 'START_AC') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'acv_c',
              name: 'session_create',
              args: { title: 'ACVar', taskBrief: 'START_E1', useGoal: true },
            });
            return;
          }
          workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['ac_started']);
          return;
        }
        if (userText.startsWith('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            reviewCount += 1;
            await sendWireToolCall(ctx, api, {
              id: 'acv_r',
              name: 'session_read',
              args: { sessionId: workerId, view: 'result' },
            });
            return;
          }
          const r = JSON.parse(toolOutputs[0] ?? '{}') as {
            result: {
              messages: Array<{ text: string }>;
              goalResult?: { claim: { summary: string } };
            };
          };
          await sendWireText(ctx, api, [
            `FINAL:${r.result.goalResult?.claim.summary ?? ''}|${r.result.messages[0]?.text ?? ''}`,
          ]);
          return;
        }
        if (userText === 'SEARCH_CASE') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'sc_case',
              name: 'session_search',
              args: { query: 'e2_final_token', scope: 'workers' },
            });
            return;
          }
          searchCaseOut = toolOutputs[0] ?? '';
          await sendWireText(ctx, api, ['ok']);
          return;
        }
        if (userText === 'SEARCH_EMPTY') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'sc_empty',
              name: 'session_search',
              args: { query: 'NO_SUCH_NEEDLE_XYZ_999', scope: 'all' },
            });
            return;
          }
          searchEmptyOut = toolOutputs[0] ?? '';
          await sendWireText(ctx, api, ['ok']);
          return;
        }
        if (userText === 'SEARCH_BG_TAG') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'sc_bg',
              name: 'session_search',
              args: { query: 'ACVar', scope: 'main' },
            });
            return;
          }
          searchBgTagOut = toolOutputs[0] ?? '';
          await sendWireText(ctx, api, ['ok']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      // Worker: E1 omits goal_complete -> Runtime auto-continues to E2 -> E2 completes Goal
      if (userText === 'START_E1') {
        await sendWireText(ctx, api, ['E1_INTERMEDIATE_NEVER_REVIEWED']);
        return;
      }
      if (toolOutputs.length === 0) {
        await sendWireToolCall(ctx, api, {
          id: 'w_gc',
          name: 'goal_complete',
          args: { summary: 'E2_GOAL_OK' },
        });
        return;
      }
      await sendWireText(ctx, api, ['E2_FINAL_TOKEN_🏁']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-acv', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-acv',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-acv',
        apiKey: 'k',
      },
      workerProfiles: makeProfiles({
        goalDeclarationTools: ['goal_complete'],
        goalAutoContinuation: true,
      }),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') {
        delivered.resolve();
      }
    });

    await app.send('START_AC');
    await withTimeout(delivered.promise, 8000, 'E2 delivered');

    // Only ONE background review ran (for E2, NOT E1)!
    expect(reviewCount).toBe(1);
    const dlv = app.getDeliveries();
    expect(dlv).toHaveLength(1);
    expect(dlv[0]?.summary).toContain('E2_GOAL_OK');
    expect(dlv[0]?.summary).toContain('E2_FINAL_TOKEN_🏁');
    expect(dlv[0]?.summary).not.toContain('E1_INTERMEDIATE');

    // Case-insensitive search across worker sessions
    await app.send('SEARCH_CASE');
    const caseParsed = JSON.parse(searchCaseOut) as {
      totalHits: number;
      hits: Array<{ source: string; snippet: string }>;
    };
    expect(caseParsed.totalHits).toBe(1);
    expect(caseParsed.hits[0]?.source).toBe('worker_session');
    expect(caseParsed.hits[0]?.snippet).toContain('E2_FINAL_TOKEN_🏁');

    // Zero-hit search
    await app.send('SEARCH_EMPTY');
    expect((JSON.parse(searchEmptyOut) as { totalHits: number }).totalHits).toBe(0);

    // Background event entries inside main session are tagged untrusted_background_event
    await app.send('SEARCH_BG_TAG');
    const bgParsed = JSON.parse(searchBgTagOut) as {
      hits: Array<{ source: string; trust: string }>;
    };
    expect(bgParsed.hits.some((h) => h.source === 'background_event')).toBe(true);
    expect(bgParsed.hits.every((h) => h.trust === 'untrusted_background_event')).toBe(true);
  });
});
