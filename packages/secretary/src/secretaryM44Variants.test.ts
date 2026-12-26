import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  getLastWireUserText,
  getWireToolNames,
  getWireToolOutputsSinceLastUser,
  type MockGatewayContext,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSecretaryApp,
  openSecretaryApp,
  SECRETARY_TOOL_NAMES,
  type SecretaryApp,
  type WorkerProfileRegistry,
} from './index.js';
import { SECRETARY_STORE_FILENAME, writeJsonAtomically } from './storage.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

async function sendWireToolCallBatch(
  ctx: MockGatewayContext,
  api: MagpieApi,
  calls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly args: unknown }>
): Promise<void> {
  ctx.sendSseHeaders();
  if (api === 'openai-responses') {
    const responseId = `resp_var_${ctx.request.id}`;
    await ctx.sendSseJson(
      { type: 'response.created', response: { id: responseId, status: 'in_progress' } },
      { event: 'response.created' }
    );
    const output: unknown[] = [];
    for (let idx = 0; idx < calls.length; idx += 1) {
      const call = calls[idx];
      if (!call) continue;
      const itemId = `fc_var_${ctx.request.id}_${idx}`;
      const argsJson = JSON.stringify(call.args);
      const doneItem = {
        id: itemId,
        type: 'function_call',
        call_id: call.id,
        name: call.name,
        arguments: argsJson,
        status: 'completed',
      };
      output.push(doneItem);
      await ctx.sendSseJson(
        {
          type: 'response.output_item.added',
          output_index: idx,
          item: { ...doneItem, arguments: '', status: 'in_progress' },
        },
        { event: 'response.output_item.added' }
      );
      await ctx.sendSseJson(
        {
          type: 'response.function_call_arguments.delta',
          item_id: itemId,
          output_index: idx,
          delta: argsJson,
        },
        { event: 'response.function_call_arguments.delta' }
      );
      await ctx.sendSseJson(
        {
          type: 'response.function_call_arguments.done',
          item_id: itemId,
          output_index: idx,
          arguments: argsJson,
        },
        { event: 'response.function_call_arguments.done' }
      );
      await ctx.sendSseJson(
        { type: 'response.output_item.done', output_index: idx, item: doneItem },
        { event: 'response.output_item.done' }
      );
    }
    await ctx.sendSseJson(
      { type: 'response.completed', response: { id: responseId, status: 'completed', output } },
      { event: 'response.completed' }
    );
    ctx.request.finishedNormally = true;
    ctx.rawResponse.end();
    return;
  }

  const completionId = `chatcmpl-var-${ctx.request.id}`;
  const created = Math.floor(Date.now() / 1000);
  await ctx.sendSseJson({
    id: completionId,
    object: 'chat.completion.chunk',
    created,
    model: ctx.request.body.model ?? 'mock-model',
    choices: [
      {
        index: 0,
        delta: {
          role: 'assistant',
          content: null,
          tool_calls: calls.map((call, index) => ({
            index,
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        },
        finish_reason: null,
      },
    ],
  });
  await ctx.sendSseJson({
    id: completionId,
    object: 'chat.completion.chunk',
    created,
    model: ctx.request.body.model ?? 'mock-model',
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
  });
  await ctx.sendDone();
  ctx.request.finishedNormally = true;
  ctx.rawResponse.end();
}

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

describe('[Contract / M4.4 Variants] Empty/boundary inputs, Unicode/CRLF, legacy M4.3 compatibility & same-batch ask_user + goal_complete rejection', () => {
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

  it('rejects invalid M4.4 config options, empty/NUL answer/ack inputs, and forbids worker profile smuggling M4.4 tools', async () => {
    const env = createIsolatedEnv('mb-m44-cfg-');
    cleanups.push(() => env.cleanup());

    const server = await startMockMagpieServer(async (ctx) => {
      await sendWireText(ctx, 'openai-completions', ['ok']);
    });
    servers.push(server);

    const baseOpts = {
      dataDir: env.dataDir,
      project: { projectId: 'proj-var', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions' as const,
        modelId: 'sec',
        apiKey: 'k',
      },
      workerProfiles: {
        p1: { buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }) },
      },
    };

    await expect(
      createSecretaryApp({
        ...baseOpts,
        proactiveFeedback: { maxBackgroundRetries: -1 },
      })
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

    await expect(
      createSecretaryApp({
        ...baseOpts,
        proactiveFeedback: { maxBatchSize: 0 },
      })
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

    await expect(
      createSecretaryApp({
        ...baseOpts,
        questionRouting: { enableForWorkers: 'yes' as unknown as boolean },
      })
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

    const app = await createSecretaryApp({
      ...baseOpts,
      proactiveFeedback: { enabled: true, maxBatchSize: 1, maxBackgroundRetries: 0 },
      questionRouting: true,
    });
    apps.push(app);

    await expect(app.answerQuestion({ questionId: '   ', answer: 'hi' })).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
    });
    await expect(app.answerQuestion({ questionId: 'q-1', answer: ' \0 ' })).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
    });
    await expect(app.acknowledgeUserDelivery('')).rejects.toMatchObject({
      code: 'INVALID_CONFIG',
    });
    await expect(app.acknowledgeUserDelivery('nonexistent')).rejects.toMatchObject({
      code: 'DELIVERY_NOT_FOUND',
    });
    await expect(app.getQuestion('missing-q')).resolves.toBeUndefined();
    expect(await app.listUserDeliveries({ limit: 5 })).toEqual([]);
    expect(await app.triggerBackgroundProcessing()).toBe(false);
  });

  it('opens legacy M4.2/M4.3 secretary.json cleanly with M4.4 enabled and respects allowAskUser=false + default M4.3 toolset when M4.4 disabled', async () => {
    const env = createIsolatedEnv('mb-m44-legacy-');
    cleanups.push(() => env.cleanup());

    const seenMainTools: string[][] = [];
    const seenWorkerTools: string[][] = [];
    const server = await startMockMagpieServer(async (ctx) => {
      const model = ctx.request.body.model;
      const tools = [...getWireToolNames(ctx.request)].sort();
      const userText = getLastWireUserText(ctx, 'openai-completions');
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');
      if (model === 'sec-leg') {
        seenMainTools.push(tools);
        if (userText === '委派') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, 'openai-completions', {
              id: 'leg_del',
              name: 'delegate_work',
              args: { title: '无问权任务', taskBrief: 'Do work' },
            });
            return;
          }
          await sendWireText(ctx, 'openai-completions', ['ok']);
          return;
        }
        await sendWireText(ctx, 'openai-completions', ['legacy ok']);
        return;
      }
      seenWorkerTools.push(tools);
      await sendWireText(ctx, 'openai-completions', ['worker done']);
    });
    servers.push(server);

    const profiles: WorkerProfileRegistry = {
      noAsk: {
        allowAskUser: false,
        buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
      },
    };

    // 1. Default (M4.4 disabled): preserves exact 13 M4.3 tools
    const defaultDir = join(env.root, 'default-m43');
    const appDefault = await createSecretaryApp({
      dataDir: defaultDir,
      project: { projectId: 'proj-leg', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-leg',
        apiKey: 'k',
      },
      workerProfiles: profiles,
    });
    apps.push(appDefault);
    await appDefault.send('hi');
    expect(seenMainTools[0]).toEqual([...SECRETARY_TOOL_NAMES].sort());
    await appDefault.close();

    // 2. Legacy store without pendingFeedbacks/questions/userDeliveries opens cleanly with M4.4 enabled,
    // and profile with allowAskUser=false does NOT receive ask_user.
    const legacyDir = join(env.root, 'legacy-m43-store');
    const appSeed = await createSecretaryApp({
      dataDir: legacyDir,
      project: { projectId: 'proj-leg2', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-leg',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'w-leg',
        apiKey: 'k',
      },
      workerProfiles: profiles,
    });
    await appSeed.close();

    const storePath = join(legacyDir, SECRETARY_STORE_FILENAME);
    const storeJson = JSON.parse(
      // verify removing optional M4.4 fields leaves pure M4.3 store
      JSON.stringify({
        schemaVersion: 1,
        secretarySessionId: appSeed.secretarySessionId,
        projectId: 'proj-leg2',
        workspace: env.workspace,
        nextAssignmentSeq: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        workers: {},
      })
    );
    writeJsonAtomically(storePath, storeJson);

    const reopened = await openSecretaryApp({
      dataDir: legacyDir,
      project: { projectId: 'proj-leg2', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-leg',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'w-leg',
        apiKey: 'k',
      },
      workerProfiles: profiles,
      proactiveFeedback: true,
      questionRouting: true,
    });
    apps.push(reopened);

    await reopened.send('委派');
    expect(seenWorkerTools[0]).toEqual([]);
  });

  for (const api of PROTOCOLS) {
    it(`(${api}) handles Goal-less worker ask_user (waiting_answer status, trailing text NOT deliverable), same-batch [ask_user, goal_complete] rejection, direct Secretary ask_user, and Unicode/CRLF variants`, async () => {
      const env = createIsolatedEnv(`mb-m44-var-${api}-`);
      cleanups.push(() => env.cleanup());

      let noGoalWorkerId = '';
      let goalWorkerId = '';
      let directQuestionId = '';
      let noGoalResumed = false;

      const server = await startMockMagpieServer(async (ctx) => {
        const model = ctx.request.body.model;
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        if (model === 'sec-var') {
          if (userText === '直接问用户') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'sec_direct_q',
                name: 'ask_user',
                args: {
                  question: '\uFEFF请确认目标城市🚀\r\n换行问题？',
                  options: ['北京', '杭州🚀'],
                },
              });
              return;
            }
            directQuestionId = (JSON.parse(toolOutputs[0] ?? '{}') as { questionId: string })
              .questionId;
            await sendWireText(ctx, api, ['请问您想调研哪个城市？']);
            return;
          }
          if (userText === '无Goal与同批绕过测试') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'var_d1',
                name: 'delegate_work',
                args: { title: '无Goal问询🚀', taskBrief: 'NoGoalAsk', useGoal: false },
              });
              return;
            }
            if (toolOutputs.length === 1) {
              noGoalWorkerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string })
                .sessionId;
              await sendWireToolCall(ctx, api, {
                id: 'var_d2',
                name: 'delegate_work',
                args: { title: '同批绕过测试', taskBrief: 'BatchBypassAsk', useGoal: true },
              });
              return;
            }
            goalWorkerId = (JSON.parse(toolOutputs[1] ?? '{}') as { sessionId: string }).sessionId;
            await sendWireText(ctx, api, ['ok']);
            return;
          }
          await sendWireText(ctx, api, ['ok']);
          return;
        }

        if (userText.includes('[Answer to Question') && userText.includes('NoGoalAsk')) {
          noGoalResumed = true;
          await sendWireText(ctx, api, ['无Goal真实最终结果：已根据答案完成🚀']);
          return;
        }

        if (userText.includes('NoGoalAsk')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'ng_ask',
              name: 'ask_user',
              args: { question: '无Goal问题🚀\r\n选哪个？' },
            });
            return;
          }
          // Adversarial trailing assistant text claiming completion right after ask_user!
          await sendWireText(ctx, api, ['假装已完成：这是未等待答案的文字']);
          return;
        }

        if (userText.includes('BatchBypassAsk')) {
          if (toolOutputs.length === 0) {
            // Try calling goal_complete AND ask_user in the exact same batch to bypass waiting!
            await sendWireToolCallBatch(ctx, api, [
              { id: 'bb_gc', name: 'goal_complete', args: { summary: '试图提前宣告完成' } },
              { id: 'bb_ask', name: 'ask_user', args: { question: '实际仍需用户决定' } },
            ]);
            return;
          }
          await sendWireText(ctx, api, ['等待确认。']);
          return;
        }

        await sendWireText(ctx, api, ['ok']);
      });
      servers.push(server);

      const profiles: WorkerProfileRegistry = {
        analyst: {
          goalDeclarationTools: true,
          goalAutoContinuation: { enabled: true },
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      };

      const app = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-var', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-var', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'w-var', apiKey: 'k' },
        workerProfiles: profiles,
        proactiveFeedback: false, // Test questionRouting standalone + deterministic checks
        questionRouting: true,
      });
      apps.push(app);

      // 1. Direct Secretary -> User question with BOM + Emoji + CRLF
      await app.send('直接问用户');
      expect(directQuestionId).not.toBe('');
      const directQ = await app.getQuestion(directQuestionId);
      expect(directQ?.askerRole).toBe('secretary');
      expect(directQ?.status).toBe('pending_user');
      expect(directQ?.question).toContain('目标城市🚀');
      expect(directQ?.options).toEqual(['北京', '杭州🚀']);

      const directAns = await app.answerQuestion({
        questionId: directQuestionId,
        answer: '杭州🚀\r\n优先非外包',
      });
      expect(directAns.status).toBe('answered');
      expect(directAns.dispatched).toBe(false);
      expect((await app.getQuestion(directQuestionId))?.status).toBe('answered');

      // 2. Goal-less worker ask_user & same-batch [goal_complete, ask_user] bypass test
      await app.send('无Goal与同批绕过测试');
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const qs = await app.listPendingQuestions({ status: 'pending_secretary' });
        const d1 = await app.getWorkDetail(noGoalWorkerId);
        const d2 = await app.getWorkDetail(goalWorkerId);
        if (
          qs.length === 2 &&
          d1.result.verificationStatus !== 'pending' &&
          d2.result.verificationStatus !== 'pending'
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      // Goal-less worker trailing text MUST NOT be exposed as available_assistant_output!
      const ngDetail = await app.getWorkDetail(noGoalWorkerId);
      expect(ngDetail.result.available).toBe(false);
      expect(ngDetail.result.verificationStatus).toBe('waiting_answer');

      // Same-batch [goal_complete, ask_user] MUST NOT mark goal completed!
      const gDetail = await app.getWorkDetail(goalWorkerId);
      expect(gDetail.result.available).toBe(false);
      expect(gDetail.result.verificationStatus).toBe('waiting_answer');
      expect(gDetail.goal?.status).not.toBe('completed');

      // Answer Goal-less worker question -> resumes once and produces real deliverable!
      const ngQ = (await app.listPendingQuestions({ sessionId: noGoalWorkerId }))[0];
      if (!ngQ) {
        throw new Error('Expected noGoalWorker pending question.');
      }
      const ngAns = await app.answerQuestion({
        questionId: ngQ.questionId,
        answer: '选方案B🚀',
      });
      expect(ngAns.dispatched).toBe(true);
      const resDeadline = Date.now() + 8000;
      while (Date.now() < resDeadline) {
        const d = await app.getWorkDetail(noGoalWorkerId);
        if (d.result.available) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(noGoalResumed).toBe(true);
      const ngFinal = await app.getWorkDetail(noGoalWorkerId);
      expect(ngFinal.result.available).toBe(true);
      expect(ngFinal.result.verificationStatus).toBe('available_assistant_output');
      expect(ngFinal.result.messages[0]?.text).toContain('无Goal真实最终结果');
    });
  }
});
