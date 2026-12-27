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
  openSecretaryApp,
  SECRETARY_SILENT_REPLY_TOKEN,
  type SecretaryApp,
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

function makeSimpleProfiles(): WorkerProfileRegistry {
  return {
    'inc2-worker': {
      description: 'Increment 2 test worker',
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
      }),
    },
  };
}

describe('[Increment 2 Red-Before-Fix Defects] >20k search, background self-hit, traces JSON truncation, stop_work reopen consistency & withdraw predecessor', () => {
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

  it('Defect A: session_search finds needles past 20,000 Unicode code points in a single message', async () => {
    const env = createIsolatedEnv('mb-sec-inc2-20k-');
    cleanups.push(() => env.cleanup());

    const needle = 'LONG_NEEDLE_20K_🦄_9942';
    const longBody = `${'前'.repeat(25_000)}_${needle}_${'后'.repeat(500)}`;
    let workerId = '';
    let searchJson = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-20k') {
        if (userText === 'MAKE_LONG') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'c_long',
              name: 'session_create',
              args: { title: 'Long25k', taskBrief: 'EMIT_25K' },
            });
            return;
          }
          workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['created']);
          return;
        }
        if (userText === 'SEARCH_LONG') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 's_long',
              name: 'session_search',
              args: { query: needle, scope: 'session', sessionId: workerId },
            });
            return;
          }
          searchJson = toolOutputs[0] ?? '';
          await sendWireText(ctx, api, ['done']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      await sendWireText(ctx, api, [longBody]);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-20k', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-20k',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-20k',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
      autoReview: false,
    });
    apps.push(app);

    await app.send('MAKE_LONG');
    const dl = Date.now() + 5000;
    while (Date.now() < dl) {
      const d = await app.getWorkDetail(workerId);
      if (d.summary.settlement === 'settled') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    await app.send('SEARCH_LONG');
    const parsed = JSON.parse(searchJson) as {
      totalHits: number;
      hits: Array<{ snippet: string }>;
    };
    expect(parsed.totalHits).toBe(1);
    expect(parsed.hits[0]?.snippet).toContain(needle);
  });

  it('Defect B: session_search during BACKGROUND_REVIEW excludes the active background event prompt itself', async () => {
    const env = createIsolatedEnv('mb-sec-inc2-bgself-');
    cleanups.push(() => env.cleanup());

    const reviewSearchDone = createDeferred<void>();
    let workerId = '';
    let searchJson = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-bgself') {
        if (userText === 'GO_UNIQUE_BG_TOKEN_7788') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'c_bg',
              name: 'session_create',
              args: { title: 'UniqueBGTitle_7788', taskBrief: 'SIMPLE_WORK' },
            });
            return;
          }
          workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['dispatched']);
          return;
        }
        if (userText.startsWith('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 's_bg',
              name: 'session_search',
              args: { query: 'UniqueBGTitle_7788', scope: 'main' },
            });
            return;
          }
          searchJson = toolOutputs[0] ?? '';
          reviewSearchDone.resolve();
          await sendWireText(ctx, api, [SECRETARY_SILENT_REPLY_TOKEN]);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      await sendWireText(ctx, api, ['worker_done']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-bgself', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-bgself',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-bgself',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
    });
    apps.push(app);

    await app.send('GO_UNIQUE_BG_TOKEN_7788');
    await withTimeout(reviewSearchDone.promise, 5000, 'background review search done');
    expect(workerId).not.toBe('');

    const parsed = JSON.parse(searchJson) as {
      excludedSelfHit: boolean;
      hits: Array<{ source: string; snippet: string }>;
    };
    expect(parsed.excludedSelfHit).toBe(true);
    expect(parsed.hits.filter((h) => h.source === 'background_event')).toHaveLength(0);
  });

  it('Defect C: session_read(view="traces") returns valid parseable JSON with pagination even when traces exceed 32 KiB', async () => {
    const env = createIsolatedEnv('mb-sec-inc2-traces-');
    cleanups.push(() => env.cleanup());

    let tracesOutput = '';
    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-tr') {
        if (userText === 'READ_TRACES') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'r_tr',
              name: 'session_read',
              args: { sessionId: app.secretarySessionId, view: 'traces', traceLimit: 64 },
            });
            return;
          }
          tracesOutput = toolOutputs[0] ?? '';
          await sendWireText(ctx, api, ['read_traces_ok']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }
      await sendWireText(ctx, api, ['w']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-tr', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-tr',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-tr',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
      autoReview: false,
    });
    apps.push(app);

    // Generate 50 main-session traces so full raw JSON exceeds Host's 32 KiB tool output limit
    for (let i = 0; i < 50; i += 1) {
      await app.send(`ping-${i}`);
    }

    await app.send('READ_TRACES');
    // Must be valid, untruncated JSON (never sliced mid-string by Host 32 KiB cap!)
    const parsed = JSON.parse(tracesOutput) as {
      view: string;
      traces: unknown[];
      hasMore?: boolean;
    };
    expect(parsed.view).toBe('traces');
    expect(Array.isArray(parsed.traces)).toBe(true);
    expect(parsed.traces.length).toBeGreaterThanOrEqual(1);
    expect(typeof parsed.hasMore).toBe('boolean');
  });

  it('Defect D: stop_work on an already-completed worker reports result.available=false consistently BEFORE and AFTER reopen', async () => {
    const env = createIsolatedEnv('mb-sec-inc2-stopavail-');
    cleanups.push(() => env.cleanup());

    let workerId = '';
    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-sa') {
        if (userText === 'GO') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'c_sa',
              name: 'session_create',
              args: { title: 'CompletedThenStop', taskBrief: 'DO_OK' },
            });
            return;
          }
          workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['ok']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      await sendWireText(ctx, api, ['COMPLETED_ANSWER']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-sa', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-sa',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-sa',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
      autoReview: false,
    });
    apps.push(app);

    await app.send('GO');
    const dl = Date.now() + 5000;
    while (Date.now() < dl) {
      const d = await app.getWorkDetail(workerId);
      if (d.summary.settlement === 'settled') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    await app.stopWork(workerId, { reason: 'user_cancelled_after_done' });
    const beforeReopen = await app.getWorkDetail(workerId);
    await app.close();

    const reopened = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-sa', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-sa',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-sa',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
      autoReview: false,
    });
    apps.push(reopened);

    const afterReopen = await reopened.getWorkDetail(workerId);
    expect(beforeReopen.result.available).toBe(false);
    expect(beforeReopen.result.verificationStatus).toBe('stopped');
    expect(afterReopen.result.available).toBe(false);
    expect(afterReopen.result.verificationStatus).toBe('stopped');
  });

  it('Defect E: withdrawing a queued continuation preserves and delivers the still-valid running predecessor stage', async () => {
    const env = createIsolatedEnv('mb-sec-inc2-wd-');
    cleanups.push(() => env.cleanup());

    const v1Arrived = createDeferred<void>();
    const v1Release = createDeferred<void>();
    const v1Delivered = createDeferred<void>();
    let workerId = '';
    let queuedV2DeliveryId = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-wd') {
        if (userText === 'GO_V1') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'wd_c',
              name: 'session_create',
              args: { title: 'WithdrawKeepV1', taskBrief: 'RUN_V1' },
            });
            return;
          }
          workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['v1_started']);
          return;
        }
        if (userText === 'QUEUE_V2') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'wd_q2',
              name: 'session_send',
              args: { sessionId: workerId, instruction: 'RUN_V2_QUEUED' },
            });
            return;
          }
          queuedV2DeliveryId = (JSON.parse(toolOutputs[0] ?? '{}') as { deliveryId: string })
            .deliveryId;
          await sendWireText(ctx, api, ['v2_queued']);
          return;
        }
        if (userText === 'WITHDRAW_V2') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'wd_do',
              name: 'session_control',
              args: {
                sessionId: workerId,
                action: 'withdraw_delivery',
                deliveryId: queuedV2DeliveryId,
              },
            });
            return;
          }
          await sendWireText(ctx, api, [toolOutputs[0] ?? '']);
          return;
        }
        if (userText.startsWith('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'wd_read',
              name: 'session_read',
              args: { sessionId: workerId, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['V1_PRESERVED_AND_DELIVERED']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText === 'RUN_V1') {
        v1Arrived.resolve();
        await v1Release.promise;
        await sendWireText(ctx, api, ['V1_RESULT']);
        return;
      }
      await sendWireText(ctx, api, ['SHOULD_NOT_RUN_V2']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-wd', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-wd',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-wd',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered' && ev.delivery.sessionId === workerId) {
        v1Delivered.resolve();
      }
    });

    await app.send('GO_V1');
    await withTimeout(v1Arrived.promise, 5000, 'v1 arrived');
    await app.send('QUEUE_V2');
    const wdText = (await app.send('WITHDRAW_V2')).text;
    expect((JSON.parse(wdText) as { result: { withdrawn: boolean } }).result.withdrawn).toBe(true);

    // Release v1 -> MUST still review and deliver v1 cleanly!
    v1Release.resolve();
    await withTimeout(v1Delivered.promise, 5000, 'v1 delivered after v2 withdrawal');
    const dlv = app.getDeliveries({ sessionId: workerId });
    expect(dlv).toHaveLength(1);
    expect(dlv[0]?.stageVersion).toBe(1);
    expect(dlv[0]?.summary).toBe('V1_PRESERVED_AND_DELIVERED');
  });
});
