import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  type MockGatewayContext,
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
  type SecretaryDeliveryRecord,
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

function makeProfiles(): WorkerProfileRegistry {
  return {
    'post-joint-worker': {
      description: 'Post-joint regression worker',
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
      }),
    },
  };
}

async function sendTwoCompletionsToolCalls(
  ctx: MockGatewayContext,
  calls: readonly [
    { id: string; name: string; args: Record<string, unknown> },
    { id: string; name: string; args: Record<string, unknown> },
  ]
): Promise<void> {
  ctx.sendSseHeaders();
  await ctx.sendSseJson({
    id: 'chatcmpl-pj-par',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'sec-pj',
    choices: [
      {
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: calls.map((c, idx) => ({
            index: idx,
            id: c.id,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.args) },
          })),
        },
        finish_reason: null,
      },
    ],
  });
  await ctx.sendSseJson({
    id: 'chatcmpl-pj-par',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'sec-pj',
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
  });
  await ctx.sendDone();
}

describe('[Increment 2 Post-Joint Red-Before-Fix] per-work resume scope isolation & bundle post-read stopWork invalidation', () => {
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

  it('Defect 1a: multi-work pause+resume sends ONLY that work scope without sibling file or false "已替代此前旧要求"', async () => {
    const env = createIsolatedEnv('mb-sec-pj1a-scope-');
    cleanups.push(() => env.cleanup());

    const turn1Original =
      '同时整理两份：第一份处理 east-only.csv 按部门汇总；第二份处理 south-only.csv 按部门汇总。';
    const w1Started = createDeferred<void>();
    const w1Release = createDeferred<void>();
    const w1Prompts: string[] = [];
    let w1Id = '';
    const delivered = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-pj') {
        if (userText === turn1Original) {
          if (toolOutputs.length === 0) {
            await sendTwoCompletionsToolCalls(ctx, [
              {
                id: 'pj_c1',
                name: 'session_create',
                args: {
                  title: 'EastWork',
                  taskBrief: 'ONLY_EAST_TASK: read east-only.csv and sum by dept.',
                },
              },
              {
                id: 'pj_c2',
                name: 'session_create',
                args: {
                  title: 'SouthWork',
                  taskBrief: 'ONLY_SOUTH_TASK: read south-only.csv and sum by dept.',
                },
              },
            ]);
            return;
          }
          for (const raw of toolOutputs) {
            const p = JSON.parse(raw) as { title: string; sessionId: string };
            if (p.title === 'EastWork') w1Id = p.sessionId;
          }
          await sendWireText(ctx, api, ['dispatched']);
          return;
        }
        if (userText === 'PAUSE_EAST') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'pj_p',
              name: 'session_control',
              args: { sessionId: w1Id, action: 'pause' },
            });
            return;
          }
          await sendWireText(ctx, api, ['paused']);
          return;
        }
        if (userText === 'RESUME_EAST') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'pj_r',
              name: 'session_control',
              args: { sessionId: w1Id, action: 'resume' },
            });
            return;
          }
          await sendWireText(ctx, api, ['resumed']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            const match = /sessionId:\s*([A-Za-z0-9._-]+)/.exec(userText);
            await sendWireToolCall(ctx, api, {
              id: 'pj_rd',
              name: 'session_read',
              args: { sessionId: match?.[1] ?? w1Id, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['DELIVERED']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('ONLY_EAST_TASK') || userText.includes('east-only.csv')) {
        w1Prompts.push(userText);
        if (w1Prompts.length === 1) {
          w1Started.resolve();
          await w1Release.promise;
          if (ctx.rawResponse.writableEnded || ctx.rawResponse.destroyed) return;
        }
        await sendWireText(ctx, api, ['EAST_DONE']);
        return;
      }
      await sendWireText(ctx, api, ['SOUTH_DONE']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-pj1a', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-pj',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-pj',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered' && ev.delivery.sessionId === w1Id) {
        delivered.resolve();
      }
    });

    await app.send(turn1Original);
    await withTimeout(w1Started.promise, 10_000, 'w1 started');
    await app.send('PAUSE_EAST');
    await app.send('RESUME_EAST');
    w1Release.resolve();
    await withTimeout(delivered.promise, 10_000, 'w1 delivered');

    const resumedPrompt = w1Prompts[1] ?? '';
    expect(resumedPrompt).toContain('ONLY_EAST_TASK');
    expect(resumedPrompt).not.toContain('south-only.csv');
    expect(resumedPrompt).not.toContain('ONLY_SOUTH_TASK');
    expect(resumedPrompt).not.toContain('已替代此前旧要求');

    // Secretary still preserves full original multi-work user request for audit/lookup.
    const detail = await app.getWorkDetail(w1Id);
    expect(detail.summary.requirementHistory[0]?.originalUserRequest).toBe(turn1Original);
  });

  it('Defect 1b: multi-work pause+supplement+resume isolates sibling work and does not falsely claim old requirement was replaced', async () => {
    const env = createIsolatedEnv('mb-sec-pj1b-supp-');
    cleanups.push(() => env.cleanup());

    const turn1Original =
      '同时整理两份：第一份处理 east-only.csv 按部门汇总；第二份处理 south-only.csv 按部门汇总。';
    const w1Started = createDeferred<void>();
    const w1Release = createDeferred<void>();
    const w1Prompts: string[] = [];
    let w1Id = '';
    const delivered = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-pj') {
        if (userText === turn1Original) {
          if (toolOutputs.length === 0) {
            await sendTwoCompletionsToolCalls(ctx, [
              {
                id: 'pj_s1',
                name: 'session_create',
                args: {
                  title: 'EastWork',
                  taskBrief: 'ONLY_EAST_TASK: read east-only.csv and sum by dept.',
                },
              },
              {
                id: 'pj_s2',
                name: 'session_create',
                args: {
                  title: 'SouthWork',
                  taskBrief: 'ONLY_SOUTH_TASK: read south-only.csv and sum by dept.',
                },
              },
            ]);
            return;
          }
          for (const raw of toolOutputs) {
            const p = JSON.parse(raw) as { title: string; sessionId: string };
            if (p.title === 'EastWork') w1Id = p.sessionId;
          }
          await sendWireText(ctx, api, ['dispatched']);
          return;
        }
        if (userText === 'PAUSE_EAST') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'pj_sp',
              name: 'session_control',
              args: { sessionId: w1Id, action: 'pause' },
            });
            return;
          }
          await sendWireText(ctx, api, ['paused']);
          return;
        }
        if (userText === 'SUPP_EAST') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'pj_ss',
              name: 'session_send',
              args: {
                sessionId: w1Id,
                mode: 'supplement',
                instruction: 'EXCLUDE_ZERO_ROWS',
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['supplemented']);
          return;
        }
        if (userText === 'RESUME_EAST') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'pj_sr',
              name: 'session_control',
              args: { sessionId: w1Id, action: 'resume' },
            });
            return;
          }
          await sendWireText(ctx, api, ['resumed']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            const match = /sessionId:\s*([A-Za-z0-9._-]+)/.exec(userText);
            await sendWireToolCall(ctx, api, {
              id: 'pj_srd',
              name: 'session_read',
              args: { sessionId: match?.[1] ?? w1Id, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['DELIVERED']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('ONLY_EAST_TASK') || userText.includes('east-only.csv')) {
        w1Prompts.push(userText);
        if (w1Prompts.length === 1) {
          w1Started.resolve();
          await w1Release.promise;
          if (ctx.rawResponse.writableEnded || ctx.rawResponse.destroyed) return;
        }
        await sendWireText(ctx, api, ['EAST_SUPP_DONE']);
        return;
      }
      await sendWireText(ctx, api, ['SOUTH_DONE']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-pj1b', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-pj',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-pj',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered' && ev.delivery.sessionId === w1Id) {
        delivered.resolve();
      }
    });

    await app.send(turn1Original);
    await withTimeout(w1Started.promise, 10_000, 'w1 started');
    await app.send('PAUSE_EAST');
    await app.send('SUPP_EAST');
    await app.send('RESUME_EAST');
    w1Release.resolve();
    await withTimeout(delivered.promise, 10_000, 'w1 delivered');

    const resumedPrompt = w1Prompts[1] ?? '';
    expect(resumedPrompt).toContain('ONLY_EAST_TASK');
    expect(resumedPrompt).toContain('EXCLUDE_ZERO_ROWS');
    expect(resumedPrompt).not.toContain('south-only.csv');
    expect(resumedPrompt).not.toContain('已替代此前旧要求');
  });

  it('Defect 2: bundle review post-read stopWork(A) suppresses stale combined prose/total, keeps A undelivered, and delivers valid B scope once', async () => {
    const env = createIsolatedEnv('mb-sec-pj2-stop-race-');
    cleanups.push(() => env.cleanup());

    const w1Gate = createDeferred<void>();
    const w2Gate = createDeferred<void>();
    const firstReviewReadBoth = createDeferred<void>();
    const releaseStaleReply = createDeferred<void>();
    const deliveries: SecretaryDeliveryRecord[] = [];
    const delivered = createDeferred<void>();
    let w1Id = '';
    let w2Id = '';
    let reviewTurnCount = 0;

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-pj') {
        if (userText === 'START_AB') {
          if (toolOutputs.length === 0) {
            await sendTwoCompletionsToolCalls(ctx, [
              { id: 'r_ca', name: 'session_create', args: { title: 'Work-A', taskBrief: 'JOB_A' } },
              { id: 'r_cb', name: 'session_create', args: { title: 'Work-B', taskBrief: 'JOB_B' } },
            ]);
            return;
          }
          for (const raw of toolOutputs) {
            const p = JSON.parse(raw) as { title: string; sessionId: string };
            if (p.title === 'Work-A') w1Id = p.sessionId;
            if (p.title === 'Work-B') w2Id = p.sessionId;
          }
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'WAIT_AB') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'r_w',
              name: 'session_control',
              args: {
                sessionId: w1Id,
                action: 'wait_for',
                waitForSessionIds: [w2Id],
                reason: '两份齐备后合并一次汇报',
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['waiting']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          const isRefreshedAfterStop = userText.includes('work=stopped');
          if (!isRefreshedAfterStop) {
            if (toolOutputs.length === 0) {
              reviewTurnCount += 1;
              await sendTwoCompletionsToolCalls(ctx, [
                { id: 'r_ra', name: 'session_read', args: { sessionId: w1Id, view: 'result' } },
                { id: 'r_rb', name: 'session_read', args: { sessionId: w2Id, view: 'result' } },
              ]);
              return;
            }
            // Hold AFTER reading both A and B so caller calls stopWork(A) before final reply returns!
            firstReviewReadBoth.resolve();
            await releaseStaleReply.promise;
            await sendWireText(ctx, api, ['STALE_WITH_A_AND_OLD_TOTAL_300']);
            return;
          }
          if (toolOutputs.length === 0) {
            reviewTurnCount += 1;
            await sendWireToolCall(ctx, api, {
              id: 'r_rb_fresh',
              name: 'session_read',
              args: { sessionId: w2Id, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['B_ONLY_VALID_200_A_STOPPED']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('JOB_A')) {
        await w1Gate.promise;
        await sendWireText(ctx, api, ['A_VAL=100']);
        return;
      }
      await w2Gate.promise;
      await sendWireText(ctx, api, ['B_VAL=200']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-pj2', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-pj',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-pj',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') {
        deliveries.push(ev.delivery);
        delivered.resolve();
      }
    });

    await app.send('START_AB');
    await app.send('WAIT_AB');
    w1Gate.resolve();
    w2Gate.resolve();

    await withTimeout(firstReviewReadBoth.promise, 10_000, 'first review read both A and B');
    await app.stopWork(w1Id, { reason: 'user stopped A mid-review' });
    releaseStaleReply.resolve();

    await withTimeout(delivered.promise, 10_000, 'fresh narrowed delivery');
    await new Promise((r) => setTimeout(r, 250));

    expect(deliveries.length).toBe(1);
    expect(deliveries[0]?.kind).toBe('partial');
    expect(deliveries[0]?.summary).not.toContain('STALE_WITH_A_AND_OLD_TOTAL_300');
    expect(deliveries[0]?.summary).toContain('B_ONLY_VALID_200_A_STOPPED');
    expect(reviewTurnCount).toBe(2);

    const detailA = await app.getWorkDetail(w1Id);
    const detailB = await app.getWorkDetail(w2Id);
    expect(detailA.summary.deliveryStatus).not.toBe('delivered');
    expect(detailB.summary.deliveryStatus).toBe('delivered');
  });

  it('Variant A: preserves shared constraints and explicit cross-work reference on multi-work resume without leaking sibling file', async () => {
    const env = createIsolatedEnv('mb-sec-pj-varA-');
    cleanups.push(() => env.cleanup());

    const turn1Original = '统一按人民币元输出，同时处理 east-v.csv 和 south-v.csv。';
    const w1Started = createDeferred<void>();
    const w1Release = createDeferred<void>();
    const w1Prompts: string[] = [];
    let w1Id = '';
    const delivered = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-pj') {
        if (userText === turn1Original) {
          if (toolOutputs.length === 0) {
            await sendTwoCompletionsToolCalls(ctx, [
              {
                id: 'va_c1',
                name: 'session_create',
                args: {
                  title: 'EastRef',
                  taskBrief: 'TASK_E: read east-v.csv; CURRENCY=CNY; REF=#2-FORMAT',
                },
              },
              {
                id: 'va_c2',
                name: 'session_create',
                args: {
                  title: 'SouthRef',
                  taskBrief: 'TASK_S: read south-v.csv; CURRENCY=CNY',
                },
              },
            ]);
            return;
          }
          for (const raw of toolOutputs) {
            const p = JSON.parse(raw) as { title: string; sessionId: string };
            if (p.title === 'EastRef') w1Id = p.sessionId;
          }
          await sendWireText(ctx, api, ['dispatched']);
          return;
        }
        if (userText === 'PAUSE') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'va_p',
              name: 'session_control',
              args: { sessionId: w1Id, action: 'pause' },
            });
            return;
          }
          await sendWireText(ctx, api, ['paused']);
          return;
        }
        if (userText === 'RESUME') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'va_r',
              name: 'session_control',
              args: { sessionId: w1Id, action: 'resume' },
            });
            return;
          }
          await sendWireText(ctx, api, ['resumed']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            const match = /sessionId:\s*([A-Za-z0-9._-]+)/.exec(userText);
            await sendWireToolCall(ctx, api, {
              id: 'va_rd',
              name: 'session_read',
              args: { sessionId: match?.[1] ?? w1Id, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['DONE']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('TASK_E')) {
        w1Prompts.push(userText);
        if (w1Prompts.length === 1) {
          w1Started.resolve();
          await w1Release.promise;
          if (ctx.rawResponse.writableEnded || ctx.rawResponse.destroyed) return;
        }
        await sendWireText(ctx, api, ['EAST_OK']);
        return;
      }
      await sendWireText(ctx, api, ['SOUTH_OK']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-pj-varA', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-pj',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-pj',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered' && ev.delivery.sessionId === w1Id) delivered.resolve();
    });

    await app.send(turn1Original);
    await withTimeout(w1Started.promise, 10_000, 'w1 started');
    await app.send('PAUSE');
    await app.send('RESUME');
    w1Release.resolve();
    await withTimeout(delivered.promise, 10_000, 'w1 delivered');

    const resumedPrompt = w1Prompts[1] ?? '';
    expect(resumedPrompt).toContain('CURRENCY=CNY');
    expect(resumedPrompt).toContain('REF=#2-FORMAT');
    expect(resumedPrompt).not.toContain('south-v.csv');
    expect(resumedPrompt).not.toContain('已替代此前旧要求');
  });

  it('Variant B: bundle post-read stopWork on ALL members suppresses stale delivery completely and keeps both undelivered', async () => {
    const env = createIsolatedEnv('mb-sec-pj-varB-');
    cleanups.push(() => env.cleanup());

    const w1Gate = createDeferred<void>();
    const w2Gate = createDeferred<void>();
    const firstReviewReadBoth = createDeferred<void>();
    const releaseStaleReply = createDeferred<void>();
    const deliveries: SecretaryDeliveryRecord[] = [];
    let w1Id = '';
    let w2Id = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-pj') {
        if (userText === 'START') {
          if (toolOutputs.length === 0) {
            await sendTwoCompletionsToolCalls(ctx, [
              { id: 'vb_ca', name: 'session_create', args: { title: 'A', taskBrief: 'A_JOB' } },
              { id: 'vb_cb', name: 'session_create', args: { title: 'B', taskBrief: 'B_JOB' } },
            ]);
            return;
          }
          for (const raw of toolOutputs) {
            const p = JSON.parse(raw) as { title: string; sessionId: string };
            if (p.title === 'A') w1Id = p.sessionId;
            if (p.title === 'B') w2Id = p.sessionId;
          }
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'WAIT') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'vb_w',
              name: 'session_control',
              args: { sessionId: w1Id, action: 'wait_for', waitForSessionIds: [w2Id] },
            });
            return;
          }
          await sendWireText(ctx, api, ['waiting']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendTwoCompletionsToolCalls(ctx, [
              { id: 'vb_ra', name: 'session_read', args: { sessionId: w1Id, view: 'result' } },
              { id: 'vb_rb', name: 'session_read', args: { sessionId: w2Id, view: 'result' } },
            ]);
            return;
          }
          firstReviewReadBoth.resolve();
          await releaseStaleReply.promise;
          await sendWireText(ctx, api, ['STALE_ALL_STOPPED_TEXT']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('A_JOB')) {
        await w1Gate.promise;
        await sendWireText(ctx, api, ['A_OK']);
        return;
      }
      await w2Gate.promise;
      await sendWireText(ctx, api, ['B_OK']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-pj-varB', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-pj',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-pj',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') deliveries.push(ev.delivery);
    });

    await app.send('START');
    await app.send('WAIT');
    w1Gate.resolve();
    w2Gate.resolve();
    await withTimeout(firstReviewReadBoth.promise, 10_000, 'read both');

    await app.stopWork(w1Id, { reason: 'stop A' });
    await app.stopWork(w2Id, { reason: 'stop B' });
    releaseStaleReply.resolve();
    await new Promise((r) => setTimeout(r, 400));

    expect(deliveries.length).toBe(0);
    expect((await app.getWorkDetail(w1Id)).summary.deliveryStatus).not.toBe('delivered');
    expect((await app.getWorkDetail(w2Id)).summary.deliveryStatus).not.toBe('delivered');
  });

  it('Variant C (openai-responses): bundle post-read stopWork(A) discards stale prose and waits/re-reviews valid B once', async () => {
    const env = createIsolatedEnv('mb-sec-pj-varC-');
    cleanups.push(() => env.cleanup());

    const w1Gate = createDeferred<void>();
    const w2Gate = createDeferred<void>();
    const firstReviewReadBoth = createDeferred<void>();
    const releaseStaleReply = createDeferred<void>();
    const deliveries: SecretaryDeliveryRecord[] = [];
    const delivered = createDeferred<void>();
    let w1Id = '';
    let w2Id = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-responses';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-pj') {
        if (userText === 'CA') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'vc_ca',
              name: 'session_create',
              args: { title: 'RA', taskBrief: 'RA_JOB' },
            });
            return;
          }
          w1Id = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['a']);
          return;
        }
        if (userText === 'CB') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'vc_cb',
              name: 'session_create',
              args: { title: 'RB', taskBrief: 'RB_JOB' },
            });
            return;
          }
          w2Id = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['b']);
          return;
        }
        if (userText === 'WAIT') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'vc_w',
              name: 'session_control',
              args: { sessionId: w1Id, action: 'wait_for', waitForSessionIds: [w2Id] },
            });
            return;
          }
          await sendWireText(ctx, api, ['w']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          const isRefreshed = userText.includes('work=stopped');
          if (!isRefreshed) {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'vc_ra',
                name: 'session_read',
                args: { sessionId: w1Id, view: 'result' },
              });
              return;
            }
            if (toolOutputs.length === 1) {
              await sendWireToolCall(ctx, api, {
                id: 'vc_rb',
                name: 'session_read',
                args: { sessionId: w2Id, view: 'result' },
              });
              return;
            }
            firstReviewReadBoth.resolve();
            await releaseStaleReply.promise;
            await sendWireText(ctx, api, ['RESP_STALE_WITH_A']);
            return;
          }
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'vc_rb2',
              name: 'session_read',
              args: { sessionId: w2Id, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['RESP_FRESH_B_ONLY']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('RA_JOB')) {
        await w1Gate.promise;
        await sendWireText(ctx, api, ['RA_100']);
        return;
      }
      await w2Gate.promise;
      await sendWireText(ctx, api, ['RB_200']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-pj-varC', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-responses',
        modelId: 'sec-pj',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-responses',
        modelId: 'wrk-pj',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') {
        deliveries.push(ev.delivery);
        delivered.resolve();
      }
    });

    await app.send('CA');
    await app.send('CB');
    await app.send('WAIT');
    w1Gate.resolve();
    w2Gate.resolve();
    await withTimeout(firstReviewReadBoth.promise, 10_000, 'read both responses');
    await app.stopWork(w1Id, { reason: 'stop A responses' });
    releaseStaleReply.resolve();

    await withTimeout(delivered.promise, 10_000, 'fresh responses delivery');
    await new Promise((r) => setTimeout(r, 200));

    expect(deliveries.length).toBe(1);
    expect(deliveries[0]?.kind).toBe('partial');
    expect(deliveries[0]?.summary).not.toContain('RESP_STALE_WITH_A');
    expect(deliveries[0]?.summary).toContain('RESP_FRESH_B_ONLY');
    expect((await app.getWorkDetail(w1Id)).summary.deliveryStatus).not.toBe('delivered');
    expect((await app.getWorkDetail(w2Id)).summary.deliveryStatus).toBe('delivered');
  });
});
