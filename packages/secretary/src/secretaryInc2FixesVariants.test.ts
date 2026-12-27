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
  openSecretaryApp,
  SECRETARY_SILENT_REPLY_TOKEN,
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
    'inc2-var': {
      description: 'Increment 2 fix variant worker',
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
    id: 'chatcmpl-var-par',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'sec-var',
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
    id: 'chatcmpl-var-par',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'sec-var',
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
  });
  await ctx.sendDone();
}

describe('[Increment 2 Fix Variants] bundle cancel/fail/silent, completed/stopped resume guards, reopen pause->resume & responses protocol', () => {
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

  it('Variant 1: wait_for unblocks immediately when partner is cancelled and reports partial honestly (with deduped self/dup IDs)', async () => {
    const env = createIsolatedEnv('mb-sec-var-cancel-bundle-');
    cleanups.push(() => env.cleanup());

    const w1Gate = createDeferred<void>();
    const w2Gate = createDeferred<void>();
    const w1Started = createDeferred<void>();
    const w2Started = createDeferred<void>();
    const deliveries: SecretaryDeliveryRecord[] = [];
    const delivered = createDeferred<void>();
    let w1Id = '';
    let w2Id = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-var') {
        if (userText === 'START_TWO') {
          if (toolOutputs.length === 0) {
            await sendTwoCompletionsToolCalls(ctx, [
              { id: 'vc_1', name: 'session_create', args: { title: 'Keep-A', taskBrief: 'DO_A' } },
              { id: 'vc_2', name: 'session_create', args: { title: 'Drop-B', taskBrief: 'DO_B' } },
            ]);
            return;
          }
          for (const raw of toolOutputs) {
            const p = JSON.parse(raw) as { title: string; sessionId: string };
            if (p.title === 'Keep-A') w1Id = p.sessionId;
            if (p.title === 'Drop-B') w2Id = p.sessionId;
          }
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'WAIT_DEDUP') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'vc_wait',
              name: 'session_control',
              args: {
                sessionId: w1Id,
                action: 'wait_for',
                // Include self and duplicate partner ID to verify boundary deduplication.
                waitForSessionIds: [w1Id, w2Id, w2Id],
                reason: '只合并汇报一次',
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['waiting']);
          return;
        }
        if (userText === 'CANCEL_B') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'vc_cancel',
              name: 'session_control',
              args: { sessionId: w2Id, action: 'cancel', reason: '不再需要B' },
            });
            return;
          }
          await sendWireText(ctx, api, ['cancelled_b']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendTwoCompletionsToolCalls(ctx, [
              { id: 'vc_ra', name: 'session_read', args: { sessionId: w1Id, view: 'result' } },
              { id: 'vc_rb', name: 'session_read', args: { sessionId: w2Id, view: 'result' } },
            ]);
            return;
          }
          await sendWireText(ctx, api, ['A已完成，B已取消。']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('DO_A')) {
        w1Started.resolve();
        await w1Gate.promise;
        await sendWireText(ctx, api, ['OUTPUT_A']);
        return;
      }
      w2Started.resolve();
      await w2Gate.promise;
      if (ctx.rawResponse.writableEnded || ctx.rawResponse.destroyed) return;
      await sendWireText(ctx, api, ['OUTPUT_B']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-var1', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-var',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-var',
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

    await app.send('START_TWO');
    await withTimeout(Promise.all([w1Started.promise, w2Started.promise]), 10_000, 'start both');
    await app.send('WAIT_DEDUP');

    w1Gate.resolve();
    await new Promise((r) => setTimeout(r, 350));
    expect(deliveries.length).toBe(0);

    await app.send('CANCEL_B');
    w2Gate.resolve();
    await withTimeout(delivered.promise, 10_000, 'bundle unblock on cancel');
    await new Promise((r) => setTimeout(r, 150));

    expect(deliveries.length).toBe(1);
    expect(deliveries[0]?.kind).toBe('partial');
    expect(deliveries[0]?.sources?.length).toBe(2);
    expect(deliveries[0]?.sources?.find((s) => s.sessionId === w2Id)?.verificationStatus).toBe(
      'stopped'
    );
  });

  it('Variant 2: wait_for with partner HTTP 500 + silent NO_REPLY fallback emits ONE honest factual summary (no session_read leak, marks 已读取)', async () => {
    const env = createIsolatedEnv('mb-sec-var-fail-silent-');
    cleanups.push(() => env.cleanup());

    const w1Gate = createDeferred<void>();
    const w2Gate = createDeferred<void>();
    const deliveries: SecretaryDeliveryRecord[] = [];
    const delivered = createDeferred<void>();
    let w1Id = '';
    let w2Id = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-var') {
        if (userText === 'START') {
          if (toolOutputs.length === 0) {
            await sendTwoCompletionsToolCalls(ctx, [
              { id: 'vf_1', name: 'session_create', args: { title: 'Ok-1', taskBrief: 'OK_1' } },
              {
                id: 'vf_2',
                name: 'session_create',
                args: { title: 'Fail-2', taskBrief: 'FAIL_2' },
              },
            ]);
            return;
          }
          for (const raw of toolOutputs) {
            const p = JSON.parse(raw) as { title: string; sessionId: string };
            if (p.title === 'Ok-1') w1Id = p.sessionId;
            if (p.title === 'Fail-2') w2Id = p.sessionId;
          }
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'HOLD') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'vf_w',
              name: 'session_control',
              args: { sessionId: w1Id, action: 'wait_for', waitForSessionIds: [w2Id] },
            });
            return;
          }
          await sendWireText(ctx, api, ['held']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'vf_ra',
              name: 'session_read',
              args: { sessionId: w1Id, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, [SECRETARY_SILENT_REPLY_TOKEN]);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('OK_1')) {
        await w1Gate.promise;
        await sendWireText(ctx, api, ['GOOD_1']);
        return;
      }
      await w2Gate.promise;
      ctx.sendJsonError(500, 'synthetic upstream 500');
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-var2', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-var',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-var',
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

    await app.send('START');
    await app.send('HOLD');
    w1Gate.resolve();
    w2Gate.resolve();
    await withTimeout(delivered.promise, 10_000, 'combined fallback delivery');

    expect(deliveries.length).toBe(1);
    expect(deliveries[0]?.kind).toBe('partial');
    expect(deliveries[0]?.summary).not.toContain('session_read');
    expect(deliveries[0]?.summary).toContain('已读取');
  });

  it('Variant 3: completed work is NOT re-run on pause+resume, cancelled work rejects resume, and in-flight pause survives reopen', async () => {
    const env = createIsolatedEnv('mb-sec-var-reopen-resume-');
    cleanups.push(() => env.cleanup());

    const w2Gate = createDeferred<void>();
    const w2Started = createDeferred<void>();
    let w1Calls = 0;
    let w2Calls = 0;
    let w1Id = '';
    let w2Id = '';
    let w3Id = '';
    let resumeW1Dispatched: boolean | undefined;
    let resumeW3Error = false;
    const deliveries: SecretaryDeliveryRecord[] = [];
    const w1Delivered = createDeferred<void>();
    const w2Delivered = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-var') {
        if (userText === 'CREATE_1') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'r1_c',
              name: 'session_create',
              args: { title: 'DoneWork', taskBrief: 'TASK_1' },
            });
            return;
          }
          w1Id = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['c1']);
          return;
        }
        if (userText === 'CREATE_2') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'r2_c',
              name: 'session_create',
              args: { title: 'ReopenPauseWork', taskBrief: 'TASK_2' },
            });
            return;
          }
          w2Id = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['c2']);
          return;
        }
        if (userText === 'CREATE_3') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'r3_c',
              name: 'session_create',
              args: { title: 'CancelledWork', taskBrief: 'TASK_3' },
            });
            return;
          }
          w3Id = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['c3']);
          return;
        }
        if (userText.startsWith('PAUSE:')) {
          const sid = userText.slice('PAUSE:'.length);
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: `p_${sid}`,
              name: 'session_control',
              args: { sessionId: sid, action: 'pause' },
            });
            return;
          }
          await sendWireText(ctx, api, ['paused']);
          return;
        }
        if (userText.startsWith('CANCEL:')) {
          const sid = userText.slice('CANCEL:'.length);
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: `x_${sid}`,
              name: 'session_control',
              args: { sessionId: sid, action: 'cancel' },
            });
            return;
          }
          await sendWireText(ctx, api, ['cancelled']);
          return;
        }
        if (userText.startsWith('RESUME:')) {
          const sid = userText.slice('RESUME:'.length);
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: `rs_${sid}`,
              name: 'session_control',
              args: { sessionId: sid, action: 'resume', reason: 'continue' },
            });
            return;
          }
          const raw = toolOutputs[0] ?? '';
          if (sid === w1Id) {
            resumeW1Dispatched = (JSON.parse(raw) as { result: { dispatchedPending?: boolean } })
              .result.dispatchedPending;
          }
          if (sid === w3Id && raw.includes('has been stopped')) {
            resumeW3Error = true;
          }
          await sendWireText(ctx, api, ['resumed']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          const match = /sessionId:\s*([A-Za-z0-9._-]+)/.exec(userText);
          const targetSid = match?.[1] ?? w1Id;
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: `rd_${targetSid}`,
              name: 'session_read',
              args: { sessionId: targetSid, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, [`DELIVERED:${targetSid}`]);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('TASK_1')) {
        w1Calls += 1;
        await sendWireText(ctx, api, ['RESULT_1']);
        return;
      }
      if (userText.includes('TASK_2')) {
        w2Calls += 1;
        if (w2Calls === 1) {
          w2Started.resolve();
          await w2Gate.promise;
          if (ctx.rawResponse.writableEnded || ctx.rawResponse.destroyed) return;
        }
        await sendWireText(ctx, api, ['RESULT_2']);
        return;
      }
      await sendWireText(ctx, api, ['RESULT_3']);
    });
    servers.push(server);

    const opts = {
      dataDir: env.dataDir,
      project: { projectId: 'proj-var3', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions' as const,
        modelId: 'sec-var',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions' as const,
        modelId: 'wrk-var',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
    };

    const app1 = await createSecretaryApp(opts);
    apps.push(app1);
    app1.subscribe((ev) => {
      if (ev.type === 'work_delivered') {
        deliveries.push(ev.delivery);
        if (ev.delivery.sessionId === w1Id) w1Delivered.resolve();
        if (ev.delivery.sessionId === w2Id) w2Delivered.resolve();
      }
    });

    await app1.send('CREATE_1');
    await withTimeout(w1Delivered.promise, 10_000, 'w1 delivered');
    await app1.send(`PAUSE:${w1Id}`);
    await app1.send(`RESUME:${w1Id}`);
    expect(resumeW1Dispatched).toBe(false);
    expect(w1Calls).toBe(1);

    await app1.send('CREATE_3');
    await app1.send(`CANCEL:${w3Id}`);
    await app1.send(`RESUME:${w3Id}`);
    expect(resumeW3Error).toBe(true);

    await app1.send('CREATE_2');
    await withTimeout(w2Started.promise, 10_000, 'w2 started');
    await app1.send(`PAUSE:${w2Id}`);
    await app1.close();
    w2Gate.resolve();

    const app2 = await openSecretaryApp(opts);
    apps.push(app2);
    app2.subscribe((ev) => {
      if (ev.type === 'work_delivered') {
        deliveries.push(ev.delivery);
        if (ev.delivery.sessionId === w2Id) w2Delivered.resolve();
      }
    });

    await app2.send(`RESUME:${w2Id}`);
    await withTimeout(w2Delivered.promise, 10_000, 'w2 delivered after reopen');
    expect(w2Calls).toBe(2);
  });

  it('Variant 4 (openai-responses): wait_for works symmetrically when #2 finishes before #1', async () => {
    const env = createIsolatedEnv('mb-sec-var-responses-');
    cleanups.push(() => env.cleanup());

    const w1Gate = createDeferred<void>();
    const w2Gate = createDeferred<void>();
    const deliveries: SecretaryDeliveryRecord[] = [];
    const delivered = createDeferred<void>();
    let w1Id = '';
    let w2Id = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-responses';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-var') {
        if (userText === 'C1') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'resp_c1',
              name: 'session_create',
              args: { title: 'Resp-1', taskBrief: 'R_1' },
            });
            return;
          }
          w1Id = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['c1']);
          return;
        }
        if (userText === 'C2') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'resp_c2',
              name: 'session_create',
              args: { title: 'Resp-2', taskBrief: 'R_2' },
            });
            return;
          }
          w2Id = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['c2']);
          return;
        }
        if (userText === 'WAIT_RESP') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'resp_wait',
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
            await sendWireToolCall(ctx, api, {
              id: 'resp_r1',
              name: 'session_read',
              args: { sessionId: w1Id, view: 'result' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            await sendWireToolCall(ctx, api, {
              id: 'resp_r2',
              name: 'session_read',
              args: { sessionId: w2Id, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['RESP_COMBINED: 1+2']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('R_1')) {
        await w1Gate.promise;
        await sendWireText(ctx, api, ['VAL_1']);
        return;
      }
      await w2Gate.promise;
      await sendWireText(ctx, api, ['VAL_2']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-var4', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-responses',
        modelId: 'sec-var',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-responses',
        modelId: 'wrk-var',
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

    await app.send('C1');
    await app.send('C2');
    await app.send('WAIT_RESP');

    // Finish #2 FIRST — symmetric bundle must still hold silently!
    w2Gate.resolve();
    await new Promise((r) => setTimeout(r, 350));
    expect(deliveries.length).toBe(0);

    // Finish #1 — emits ONE combined delivery!
    w1Gate.resolve();
    await withTimeout(delivered.promise, 10_000, 'responses combined delivery');
    expect(deliveries.length).toBe(1);
    expect(deliveries[0]?.kind).toBe('completed');
    expect(deliveries[0]?.inspected).toBe(true);
    expect(deliveries[0]?.sources?.length).toBe(2);
  });
});
