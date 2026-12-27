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
  SECRETARY_SILENT_REPLY_TOKEN,
  type SecretaryApp,
  SecretaryError,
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
      else process.env.PI_CODING_AGENT_DIR = isolatedPiDir;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe('[Increment 3 Variants] allowedTools injection, forbidden session_answer on worker, revise expiry, background source guard & Unicode Q/A', () => {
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

  it('rejects worker capability profile attempting to allowlist session_answer', async () => {
    const env = createIsolatedEnv('mb-sec-inc3-forbid-');
    cleanups.push(() => env.cleanup());

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
      if (userText === 'TRY_CREATE') {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'fc_1',
            name: 'session_create',
            args: { title: 'BadWorker', taskBrief: 'SHOULD_FAIL' },
          });
          return;
        }
        await sendWireText(ctx, api, [toolOutputs[0] ?? '']);
        return;
      }
      await sendWireText(ctx, api, ['ok']);
    });
    servers.push(server);

    const profiles: WorkerProfileRegistry = {
      'bad-profile': {
        description: 'Forbidden session_answer allowlist',
        buildSessionCapabilities: () => ({
          tools: [],
          policy: { allowedTools: ['session_answer'] },
        }),
      },
    };

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-forbid', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-v',
        apiKey: 'mock-key',
      },
      workerProfiles: profiles,
    });
    apps.push(app);

    const res = await app.send('TRY_CREATE');
    expect(res.text).toContain('cannot allowlist secretary tool "session_answer"');
    expect((await app.getWorkOverview()).workers).toHaveLength(0);
    expect(SecretaryError).toBeDefined();
  });

  it('allows ask_user even with explicit allowedTools, handles Unicode/minimal question without options, rejects user_relayed in background, and expires question on revise', async () => {
    const env = createIsolatedEnv('mb-sec-inc3-var-');
    cleanups.push(() => env.cleanup());

    let workerId = '';
    let qId = '';
    let bgUserRelayedErr = '';
    let staleReviseErr = '';
    const qFwd = createDeferred<SecretaryEvent>();
    const delivered = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-v') {
        if (userText.includes('Worker raised a business question')) {
          qId = /questionId:\s*([A-Za-z0-9._-]+)/.exec(userText)?.[1] ?? '';
          if (toolOutputs.length === 0) {
            // Attempt forbidden source="user_relayed" during BACKGROUND_REVIEW!
            await sendWireToolCall(ctx, api, {
              id: 'bv_bad_src',
              name: 'session_answer',
              args: {
                sessionId: workerId,
                questionId: qId,
                answer: 'spoofed',
                source: 'user_relayed',
              },
            });
            return;
          }
          bgUserRelayedErr = toolOutputs[0] ?? '';
          await sendWireText(ctx, api, ['需要确认单位 📊']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'bv_rd',
              name: 'session_read',
              args: { sessionId: workerId, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['REVISED_DONE']);
          return;
        }
        if (userText === 'START') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'bv_c',
              name: 'session_create',
              args: { title: 'UnitWork', taskBrief: 'DO_UNIT' },
            });
            return;
          }
          workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'REVISE') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'bv_rev',
              name: 'session_send',
              args: {
                sessionId: workerId,
                mode: 'revise',
                requirement: '改用万元单位',
                instruction: 'NEW_UNIT_WAN',
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['revised']);
          return;
        }
        if (userText === 'TRY_STALE_ANSWER') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'bv_stale',
              name: 'session_answer',
              args: {
                sessionId: workerId,
                questionId: qId,
                answer: 'old',
                source: 'user_relayed',
              },
            });
            return;
          }
          staleReviseErr = toolOutputs[0] ?? '';
          await sendWireText(ctx, api, ['stale_rejected']);
          return;
        }
        await sendWireText(ctx, api, [SECRETARY_SILENT_REPLY_TOKEN]);
        return;
      }

      if (userText.includes('DO_UNIT')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'wu_ask',
            name: 'ask_user',
            args: { question: '  单位用元还是万元？📊  ' },
          });
          return;
        }
        await sendWireText(ctx, api, ['waiting']);
        return;
      }
      await sendWireText(ctx, api, ['WAN_RESULT']);
    });
    servers.push(server);

    const profiles: WorkerProfileRegistry = {
      'scoped-allowlist': {
        description: 'Explicit allowedTools list without ask_user',
        buildSessionCapabilities: () => ({
          tools: [
            {
              name: 'read_note',
              label: 'Read Note',
              description: 'Synthetic dummy tool',
              parameters: { type: 'object', properties: {}, additionalProperties: false } as never,
              async execute() {
                return { content: [{ type: 'text' as const, text: 'note' }], details: {} };
              },
            },
          ],
          policy: { allowedTools: ['read_note'] },
        }),
      },
    };

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-var', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-v',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-v',
        apiKey: 'mock-key',
      },
      workerProfiles: profiles,
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_question_forwarded') qFwd.resolve(ev);
      if (ev.type === 'work_delivered') delivered.resolve();
    });

    await app.send('START');
    await withTimeout(qFwd.promise, 10_000, 'question forwarded');
    expect(bgUserRelayedErr).toContain('source="secretary"');
    expect(app.getOpenQuestions()[0]?.question).toBe('单位用元还是万元？📊');

    // Revise expires the old open question!
    await app.send('REVISE');
    await withTimeout(delivered.promise, 10_000, 'revised delivered');
    expect(app.getOpenQuestions()).toHaveLength(0);

    await app.send('TRY_STALE_ANSWER');
    expect(staleReviseErr).toContain('expired');
  });

  it('supports delegating a second independent checker session to inspect the first worker output without re-running it', async () => {
    const env = createIsolatedEnv('mb-sec-inc3-checker-');
    cleanups.push(() => env.cleanup());

    let w1Id = '';
    let w1Calls = 0;
    let w2Id = '';
    const w1Delivered = createDeferred<void>();
    const w2Delivered = createDeferred<void>();
    let checkerReadText = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-v') {
        if (userText.includes('[BACKGROUND_EVENT')) {
          const sid = /sessionId:\s*([A-Za-z0-9._-]+)/.exec(userText)?.[1] ?? '';
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: `ck_rd_${sid}`,
              name: 'session_read',
              args: { sessionId: sid, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, [`VERIFIED_DELIVERY:${sid}`]);
          return;
        }
        if (userText === 'DRAFT') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'ck_c1',
              name: 'session_create',
              args: { title: 'DraftReport', taskBrief: 'MAKE_DRAFT' },
            });
            return;
          }
          w1Id = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['draft_started']);
          return;
        }
        if (userText === 'CHECK') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'ck_r1',
              name: 'session_read',
              args: { sessionId: w1Id, view: 'result' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            checkerReadText = toolOutputs[0] ?? '';
            await sendWireToolCall(ctx, api, {
              id: 'ck_c2',
              name: 'session_create',
              args: {
                title: 'IndependentCheck',
                taskBrief: `CHECK_THIS_DRAFT: ${checkerReadText.slice(0, 200)}`,
              },
            });
            return;
          }
          w2Id = (JSON.parse(toolOutputs[1] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['check_started']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('MAKE_DRAFT')) {
        w1Calls += 1;
        await sendWireText(ctx, api, ['DRAFT_TOTAL=420']);
        return;
      }
      await sendWireText(ctx, api, ['CHECK_PASS: 420']);
    });
    servers.push(server);

    const profiles: WorkerProfileRegistry = {
      'check-worker': {
        description: 'Draft and independent checker worker',
        buildSessionCapabilities: () => ({
          tools: [],
          policy: { allowedTools: [] },
        }),
      },
    };

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-ck', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-v',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-v',
        apiKey: 'mock-key',
      },
      workerProfiles: profiles,
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') {
        if (ev.delivery.sessionId === w1Id) w1Delivered.resolve();
        if (ev.delivery.sessionId === w2Id) w2Delivered.resolve();
      }
    });

    await app.send('DRAFT');
    await withTimeout(w1Delivered.promise, 10_000, 'draft delivered');
    await app.send('CHECK');
    await withTimeout(w2Delivered.promise, 10_000, 'checker delivered');

    expect(w1Calls).toBe(1);
    expect(checkerReadText).toContain('DRAFT_TOTAL=420');
    expect(app.getDeliveries()).toHaveLength(2);
  });
});
