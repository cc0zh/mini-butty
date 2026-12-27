import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createSecretaryApp } from './index.js';
import type { SecretaryApp, SecretaryDeliveryRecord, WorkerProfileRegistry } from './types.js';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'sec-data');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  return {
    root,
    dataDir,
    workspace,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function captureBodyText(ctx: { readonly request: { readonly body: unknown } }): string {
  return JSON.stringify(ctx.request.body);
}

describe('[V1 Convergence] scoped facts, Q&A conflict/supplement/budget, evidence scope, bundle validity & paired positive controls', () => {
  const cleanups: Array<() => void> = [];
  const apps: SecretaryApp[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app && !app.isClosed) {
        await app.close().catch(() => undefined);
      }
    }
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close().catch(() => undefined);
      }
    }
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      try {
        fn?.();
      } catch {
        // ignore cleanup errors
      }
    }
  });

  it('1a: isolates per-work scope across index, question review, and settlement review while exposing profile descriptions and origin provenance', async () => {
    const env = createIsolatedEnv('mb-v1-scope-');
    cleanups.push(() => env.cleanup());

    let w1Id = '';
    let w2Id = '';
    let userIndexBody = '';
    let w1QuestionReviewBody = '';
    let w2SettlementReviewBody = '';
    const w1Delivered = createDeferred<void>();
    const w2Delivered = createDeferred<void>();
    const w1QForwarded = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
      const fullBody = captureBodyText(ctx);

      if (model === 'sec-v1') {
        if (userText.includes('Worker raised a business question')) {
          w1QuestionReviewBody = fullBody;
          await sendWireText(ctx, api, ['请确认 Alpha 口径']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (userText.includes(w2Id)) {
            w2SettlementReviewBody = fullBody;
          }
          if (toolOutputs.length === 0) {
            const targetId = userText.includes(w2Id) ? w2Id : w1Id;
            await sendWireToolCall(ctx, api, {
              id: 'rd_scope',
              name: 'session_read',
              args: { sessionId: targetId, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['DELIVERED_OK']);
          return;
        }
        if (userText.includes('MULTI_TURN_REQUEST')) {
          if (toolOutputs.length === 0) {
            userIndexBody = fullBody;
            await sendWireToolCall(ctx, api, {
              id: 'c_w1',
              name: 'session_create',
              args: {
                title: 'AlphaBrief',
                taskBrief: 'SCOPE_ALPHA_ONLY_FILE_A',
                capabilityProfileRef: 'doc-analyst',
              },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            w1Id = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
            await sendWireToolCall(ctx, api, {
              id: 'c_w2',
              name: 'session_create',
              args: {
                title: 'BetaTable',
                taskBrief: 'SCOPE_BETA_ONLY_FILE_B',
                capabilityProfileRef: 'data-calc',
              },
            });
            return;
          }
          w2Id = (JSON.parse(toolOutputs[1] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['dispatched both']);
          return;
        }
        if (userText === 'CHECK_INDEX') {
          userIndexBody = fullBody;
          await sendWireText(ctx, api, ['checked']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('SCOPE_ALPHA_ONLY_FILE_A')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'aq_1',
            name: 'ask_user',
            args: { question: 'Alpha 需要包含历史对比吗？' },
          });
          return;
        }
        await sendWireText(ctx, api, ['alpha waiting']);
        return;
      }
      await sendWireText(ctx, api, ['BETA_DONE']);
    });
    servers.push(server);

    const profiles: WorkerProfileRegistry = {
      'doc-analyst': {
        description: 'Reads documents and writes concise summaries',
        buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
      },
      'data-calc': {
        description: 'Parses tabular CSV data and calculates totals',
        buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
      },
    };

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-v1-scope', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-v1',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-v1',
        apiKey: 'mock-key',
      },
      workerProfiles: profiles,
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_question_forwarded') w1QForwarded.resolve();
      if (ev.type === 'work_delivered') {
        if (ev.delivery.sessionId === w1Id) w1Delivered.resolve();
        if (ev.delivery.sessionId === w2Id) w2Delivered.resolve();
      }
    });

    await app.send(
      'MULTI_TURN_REQUEST: 共享约束=中文输出。第一件整理 fileA（Alpha），第二件汇总 fileB（Beta）。'
    );
    await withTimeout(w1QForwarded.promise, 10_000, 'w1 question forwarded');
    await withTimeout(w2Delivered.promise, 10_000, 'w2 delivered');
    await app.send('CHECK_INDEX');

    // Profile descriptions must appear in the index context so Secretary can route unfamiliar work.
    expect(userIndexBody).toContain('Reads documents and writes concise summaries');
    expect(userIndexBody).toContain('Parses tabular CSV data and calculates totals');

    // Per-work index lines must show distinct work scopes, NOT duplicate whole-turn request text.
    const indexMarker = userIndexBody.indexOf('AlphaBrief');
    expect(indexMarker).toBeGreaterThan(-1);
    expect(userIndexBody).toContain('SCOPE_ALPHA_ONLY_FILE_A');
    expect(userIndexBody).toContain('SCOPE_BETA_ONLY_FILE_B');

    // Single-work question review & settlement review must NOT label delegated brief as trustedEffectiveRequirement
    // and must show the target work's own scope without bleeding the sibling's taskBrief.
    expect(w1QuestionReviewBody).toContain('SCOPE_ALPHA_ONLY_FILE_A');
    expect(w1QuestionReviewBody).not.toContain('trustedEffectiveRequirement');
    expect(w1QuestionReviewBody).toContain('共享约束=中文输出');

    expect(w2SettlementReviewBody).toContain('SCOPE_BETA_ONLY_FILE_B');
    expect(w2SettlementReviewBody).not.toContain('trustedEffectiveRequirement');
    expect(w2SettlementReviewBody).toContain('共享约束=中文输出');
  });

  it('1b: paused supplement/followup resume does not duplicate the old brief after the effective requirement', async () => {
    const env = createIsolatedEnv('mb-v1-resume-');
    cleanups.push(() => env.cleanup());

    const wStarted = createDeferred<void>();
    const wRelease = createDeferred<void>();
    const delivered = createDeferred<void>();
    const workerPrompts: string[] = [];
    let workerId = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-v1') {
        if (userText === 'GO') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'r_c',
              name: 'session_create',
              args: { title: 'ResumeDedupe', taskBrief: 'BASE_BRIEF_TOKEN_XYZ' },
            });
            return;
          }
          workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'PAUSE') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'r_p',
              name: 'session_control',
              args: { sessionId: workerId, action: 'pause' },
            });
            return;
          }
          await sendWireText(ctx, api, ['paused']);
          return;
        }
        if (userText === 'SUPP') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'r_s',
              name: 'session_send',
              args: {
                sessionId: workerId,
                mode: 'supplement',
                instruction: 'EXTRA_CONSTRAINT_ABC',
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['supp_held']);
          return;
        }
        if (userText === 'RESUME') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'r_res',
              name: 'session_control',
              args: { sessionId: workerId, action: 'resume' },
            });
            return;
          }
          await sendWireText(ctx, api, ['resumed']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'r_rd',
              name: 'session_read',
              args: { sessionId: workerId, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['DONE_DELIVERED']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      workerPrompts.push(userText);
      if (workerPrompts.length === 1) {
        wStarted.resolve();
        await wRelease.promise;
        if (ctx.rawResponse.writableEnded || ctx.rawResponse.destroyed) return;
      }
      await sendWireText(ctx, api, ['WORKER_OK']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-v1-resume', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-v1',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-v1',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') delivered.resolve();
    });

    await app.send('GO');
    await withTimeout(wStarted.promise, 10_000, 'worker started');
    await app.send('PAUSE');
    await app.send('SUPP');
    await app.send('RESUME');
    wRelease.resolve();
    await withTimeout(delivered.promise, 10_000, 'delivered');

    const resumed = workerPrompts[1] ?? '';
    expect(resumed).toContain('BASE_BRIEF_TOKEN_XYZ');
    expect(resumed).toContain('EXTRA_CONSTRAINT_ABC');
    expect(resumed).not.toContain('已替代此前旧要求');
    // The old base brief token must appear EXACTLY ONCE (not repeated under 执行说明：).
    const occurrences = resumed.split('BASE_BRIEF_TOKEN_XYZ').length - 1;
    expect(occurrences).toBe(1);
  });

  it('2a: rejects second concurrent ask_user explicitly without silently expiring the first open question', async () => {
    const env = createIsolatedEnv('mb-v1-doubleq-');
    cleanups.push(() => env.cleanup());

    let secondAskResult = '';
    const qFwd = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-v1') {
        if (userText === 'GO') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'dq_c',
              name: 'session_create',
              args: { title: 'DoubleAsk', taskBrief: 'ASK_TWICE' },
            });
            return;
          }
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText.includes('Worker raised a business question')) {
          await sendWireText(ctx, api, ['请先回答第一个问题']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (toolOutputs.length === 0) {
        await sendWireToolCall(ctx, api, {
          id: 'aq_first',
          name: 'ask_user',
          args: { question: 'FIRST_QUESTION_KEEP_ME' },
        });
        return;
      }
      if (toolOutputs.length === 1) {
        await sendWireToolCall(ctx, api, {
          id: 'aq_second',
          name: 'ask_user',
          args: { question: 'SECOND_QUESTION_CONFLICT' },
        });
        return;
      }
      secondAskResult = toolOutputs[1] ?? '';
      await sendWireText(ctx, api, ['awaiting first question']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-v1-dq', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-v1',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-v1',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_question_forwarded') qFwd.resolve();
    });

    await app.send('GO');
    await withTimeout(qFwd.promise, 10_000, 'question forwarded');

    const open = app.getOpenQuestions();
    expect(open).toHaveLength(1);
    expect(open[0]?.question).toBe('FIRST_QUESTION_KEEP_ME');
    expect(secondAskResult).toContain(open[0]?.questionId ?? 'MISSING');
    expect(secondAskResult.toLowerCase()).toMatch(/already|open/);
  });

  it('2b: paused supplement keeps existing open question answerable and delivers both supplement and answer on resume (revise still expires)', async () => {
    const env = createIsolatedEnv('mb-v1-psupp-');
    cleanups.push(() => env.cleanup());

    let workerId = '';
    let qId = '';
    let ansOut = '';
    let resumedWorkerPrompt = '';
    const qFwd = createDeferred<void>();
    const delivered = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-v1') {
        if (userText === 'GO') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'ps_c',
              name: 'session_create',
              args: { title: 'PauseSuppQ', taskBrief: 'TASK_BASE_R1' },
            });
            return;
          }
          workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText.includes('Worker raised a business question')) {
          qId = /questionId:\s*([A-Za-z0-9._-]+)/.exec(userText)?.[1] ?? '';
          await sendWireText(ctx, api, ['请选格式']);
          return;
        }
        if (userText === 'PAUSE') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'ps_p',
              name: 'session_control',
              args: { sessionId: workerId, action: 'pause' },
            });
            return;
          }
          await sendWireText(ctx, api, ['paused']);
          return;
        }
        if (userText === 'SUPP') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'ps_s',
              name: 'session_send',
              args: {
                sessionId: workerId,
                mode: 'supplement',
                instruction: 'SUPP_NOTE_R2',
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['supplemented']);
          return;
        }
        if (userText === 'ANS') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'ps_a',
              name: 'session_answer',
              args: {
                sessionId: workerId,
                questionId: qId,
                answer: 'USER_CHOICE_MARKDOWN',
                source: 'user_relayed',
              },
            });
            return;
          }
          ansOut = toolOutputs[0] ?? '';
          await sendWireText(ctx, api, ['answered']);
          return;
        }
        if (userText === 'RESUME') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'ps_res',
              name: 'session_control',
              args: { sessionId: workerId, action: 'resume' },
            });
            return;
          }
          await sendWireText(ctx, api, ['resumed']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'ps_rd',
              name: 'session_read',
              args: { sessionId: workerId, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['DELIVERED_SUPP_AND_ANSWER']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('TASK_BASE_R1') && !userText.includes('BUSINESS_ANSWER')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'ps_q',
            name: 'ask_user',
            args: { question: '用表格还是清单？' },
          });
          return;
        }
        await sendWireText(ctx, api, ['waiting']);
        return;
      }
      resumedWorkerPrompt = userText;
      await sendWireText(ctx, api, ['FINAL_WITH_BOTH']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-v1-psupp', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-v1',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-v1',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_question_forwarded') qFwd.resolve();
      if (ev.type === 'work_delivered') delivered.resolve();
    });

    await app.send('GO');
    await withTimeout(qFwd.promise, 10_000, 'q forwarded');
    await app.send('PAUSE');
    await app.send('SUPP');
    expect(app.getOpenQuestions()).toHaveLength(1);

    await app.send('ANS');
    expect(ansOut).toContain('held_paused');
    expect(app.getOpenQuestions()).toHaveLength(0);

    await app.send('RESUME');
    await withTimeout(delivered.promise, 10_000, 'delivered');
    expect(resumedWorkerPrompt).toContain('SUPP_NOTE_R2');
    expect(resumedWorkerPrompt).toContain('USER_CHOICE_MARKDOWN');
  });

  it('2c: two autonomous answers do not exhaust rework follow-up budget, while 3rd auto-answer still hits loop guard and rejected rework emits partial', async () => {
    const env = createIsolatedEnv('mb-v1-budget-');
    cleanups.push(() => env.cleanup());

    let workerId = '';
    let workerTurn = 0;
    let reworkSendResult = '';
    let thirdAutoAnswerErr = '';
    let followUpLimitHitErr = '';
    const delivered = createDeferred<SecretaryDeliveryRecord>();
    const loopDelivered = createDeferred<SecretaryDeliveryRecord>();
    const thirdQForwarded = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-v1') {
        if (userText === 'GO_MAIN') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'b_c1',
              name: 'session_create',
              args: { title: 'BudgetMain', taskBrief: 'TWO_Q_THEN_REWORK' },
            });
            return;
          }
          workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'GO_LOOP') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'b_c2',
              name: 'session_create',
              args: { title: 'ReworkLimit', taskBrief: 'HIT_FOLLOWUP_LIMIT' },
            });
            return;
          }
          await sendWireText(ctx, api, ['started_loop']);
          return;
        }
        if (userText.includes('Worker raised a business question')) {
          const qId = /questionId:\s*([A-Za-z0-9._-]+)/.exec(userText)?.[1] ?? '';
          const targetId = /sessionId:\s*([A-Za-z0-9._-]+)/.exec(userText)?.[1] ?? '';
          if (userText.includes('Q3_LOOP_GUARD')) {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'b_a3',
                name: 'session_answer',
                args: {
                  sessionId: targetId,
                  questionId: qId,
                  answer: 'try 3rd auto answer',
                  source: 'secretary',
                },
              });
              return;
            }
            thirdAutoAnswerErr = toolOutputs[0] ?? '';
            await sendWireText(ctx, api, ['请您确认第三个问题']);
            return;
          }
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: `b_a_${qId}`,
              name: 'session_answer',
              args: {
                sessionId: targetId,
                questionId: qId,
                answer: 'AUTO_KNOWN_ANSWER',
                source: 'secretary',
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['NO_REPLY']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          const targetId = /sessionId:\s*([A-Za-z0-9._-]+)/.exec(userText)?.[1] ?? '';
          if (userText.includes('ReworkLimit')) {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'b_l_rd',
                name: 'session_read',
                args: { sessionId: targetId, view: 'result' },
              });
              return;
            }
            if (toolOutputs.length === 1) {
              await sendWireToolCall(ctx, api, {
                id: 'b_l_fw',
                name: 'session_send',
                args: { sessionId: targetId, mode: 'followup', instruction: 'FIX_OMISSION' },
              });
              return;
            }
            followUpLimitHitErr = toolOutputs[1] ?? '';
            await sendWireText(ctx, api, ['发现遗漏但自动返工已达上限']);
            return;
          }
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'b_rd',
              name: 'session_read',
              args: { sessionId: targetId, view: 'result' },
            });
            return;
          }
          if (toolOutputs[0]?.includes('INCOMPLETE_DRAFT')) {
            if (toolOutputs.length === 1) {
              await sendWireToolCall(ctx, api, {
                id: 'b_fw',
                name: 'session_send',
                args: { sessionId: targetId, mode: 'followup', instruction: 'PLEASE_COMPLETE' },
              });
              return;
            }
            reworkSendResult = toolOutputs[1] ?? '';
            await sendWireText(ctx, api, ['NO_REPLY']);
            return;
          }
          await sendWireText(ctx, api, ['COMPLETE_AFTER_REWORK']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      // Workers
      if (userText.includes('HIT_FOLLOWUP_LIMIT')) {
        await sendWireText(ctx, api, ['NEEDS_REWORK_BUT_LIMIT_0']);
        return;
      }
      if (userText.includes('TWO_Q_THEN_REWORK')) {
        if (toolOutputs.length === 0) {
          workerTurn += 1;
          await sendWireToolCall(ctx, api, {
            id: 'wq_1',
            name: 'ask_user',
            args: { question: 'Q1_ROUTINE' },
          });
          return;
        }
        await sendWireText(ctx, api, ['waiting q1']);
        return;
      }
      if (userText.includes('Q1_ROUTINE')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'wq_2',
            name: 'ask_user',
            args: { question: 'Q2_ROUTINE' },
          });
          return;
        }
        await sendWireText(ctx, api, ['waiting q2']);
        return;
      }
      if (userText.includes('Q2_ROUTINE')) {
        await sendWireText(ctx, api, ['INCOMPLETE_DRAFT']);
        return;
      }
      if (userText.includes('PLEASE_COMPLETE')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'wq_3',
            name: 'ask_user',
            args: { question: 'Q3_LOOP_GUARD' },
          });
          return;
        }
        await sendWireText(ctx, api, ['waiting q3']);
        return;
      }
      await sendWireText(ctx, api, ['FINAL_COMPLETE_OUTPUT']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-v1-budget', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-v1',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-v1',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
      maxAutoFollowUps: 2,
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_question_forwarded' && ev.sessionId === workerId) {
        thirdQForwarded.resolve();
      }
      if (ev.type === 'work_delivered') {
        if (ev.delivery.sessionId === workerId) delivered.resolve(ev.delivery);
        else loopDelivered.resolve(ev.delivery);
      }
    });

    await app.send('GO_MAIN');
    await withTimeout(thirdQForwarded.promise, 10_000, '3rd question escalated after rework');
    expect(workerTurn).toBe(1);
    expect(reworkSendResult).toContain('"mode": "followup"');
    expect(reworkSendResult).not.toContain('limit reached');
    expect(thirdAutoAnswerErr).toContain('Autonomous answer limit reached (2/2)');

    // Separate app with maxAutoFollowUps: 0 to test rejected rework emits partial (NOT completed)
    const env2 = createIsolatedEnv('mb-v1-budget-0-');
    cleanups.push(() => env2.cleanup());
    const app0 = await createSecretaryApp({
      dataDir: env2.dataDir,
      project: { projectId: 'proj-v1-budget0', workspace: env2.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-v1',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-v1',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
      maxAutoFollowUps: 0,
    });
    apps.push(app0);
    app0.subscribe((ev) => {
      if (ev.type === 'work_delivered') loopDelivered.resolve(ev.delivery);
    });
    await app0.send('GO_LOOP');
    const dlv0 = await withTimeout(loopDelivered.promise, 10_000, 'limit-0 delivery');
    expect(followUpLimitHitErr).toContain('Autonomous follow-up limit reached (0/0)');
    expect(dlv0.kind).toBe('partial');
  });

  it('3a+3b: truncated result preview is NOT full inspection, while full read via messages or result+message continuation IS full inspection', async () => {
    const env = createIsolatedEnv('mb-v1-inspect-');
    cleanups.push(() => env.cleanup());

    const longOutput = `${'HEAD_PART_'.repeat(30)}${'MIDDLE_'.repeat(40)}TAIL_UNIQUE_END`;
    const deliveries = new Map<string, SecretaryDeliveryRecord>();
    const doneAll = createDeferred<void>();
    let previewWid = '';
    let msgsWid = '';
    let contWid = '';
    let oldMsgWid = '';
    let previewEntryId = '';
    let oldStageEntryId = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-v1') {
        if (userText === 'GO_PREVIEW') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'i_c1',
              name: 'session_create',
              args: { title: 'PreviewOnly', taskBrief: 'LONG_OUT_1' },
            });
            return;
          }
          previewWid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'GO_MSGS') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'i_c2',
              name: 'session_create',
              args: { title: 'MsgsFull', taskBrief: 'LONG_OUT_2' },
            });
            return;
          }
          msgsWid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'GO_CONT') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'i_c3',
              name: 'session_create',
              args: { title: 'PreviewThenCont', taskBrief: 'LONG_OUT_3' },
            });
            return;
          }
          contWid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'GO_OLD') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'i_c4',
              name: 'session_create',
              args: { title: 'OldMsgOnly', taskBrief: 'OLD_STAGE_1' },
            });
            return;
          }
          oldMsgWid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'OLD_STAGE_2') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'i_s2',
              name: 'session_send',
              args: { sessionId: oldMsgWid, mode: 'followup', instruction: 'STAGE_2_NEW' },
            });
            return;
          }
          await sendWireText(ctx, api, ['sent s2']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (userText.includes('PreviewOnly')) {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'i_rd1',
                name: 'session_read',
                args: { sessionId: previewWid, view: 'result', previewMaxChars: 80 },
              });
              return;
            }
            await sendWireText(ctx, api, ['CLAIM_COMPLETE_FROM_TRUNCATED_PREVIEW']);
            return;
          }
          if (userText.includes('MsgsFull')) {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'i_rd2',
                name: 'session_read',
                args: { sessionId: msgsWid, view: 'messages', limit: 6, previewMaxChars: 4000 },
              });
              return;
            }
            await sendWireText(ctx, api, ['VERIFIED_VIA_MESSAGES_FULL']);
            return;
          }
          if (userText.includes('PreviewThenCont')) {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'i_rd3a',
                name: 'session_read',
                args: { sessionId: contWid, view: 'result', previewMaxChars: 80 },
              });
              return;
            }
            if (toolOutputs.length === 1) {
              const parsed = JSON.parse(toolOutputs[0] ?? '{}') as {
                result: { messages: Array<{ entryId: string }> };
              };
              previewEntryId = parsed.result.messages[0]?.entryId ?? '';
              await sendWireToolCall(ctx, api, {
                id: 'i_rd3b',
                name: 'session_read',
                args: {
                  sessionId: contWid,
                  view: 'message',
                  entryId: previewEntryId,
                  offset: 80,
                  maxChars: 5000,
                },
              });
              return;
            }
            await sendWireText(ctx, api, ['VERIFIED_AFTER_CONTINUATION']);
            return;
          }
          if (userText.includes('OldMsgOnly')) {
            if (userText.includes('stageVersion: 1')) {
              if (toolOutputs.length === 0) {
                await sendWireToolCall(ctx, api, {
                  id: 'i_rd4a',
                  name: 'session_read',
                  args: { sessionId: oldMsgWid, view: 'messages', limit: 6 },
                });
                return;
              }
              const parsed = JSON.parse(toolOutputs[0] ?? '{}') as {
                page: { items: Array<{ entryId: string; role: string }> };
              };
              oldStageEntryId =
                parsed.page.items.find((x) => x.role === 'assistant')?.entryId ?? '';
              await sendWireText(ctx, api, ['STAGE1_DONE']);
              return;
            }
            // Stage 2: reads ONLY stage 1's old entryId!
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'i_rd4b',
                name: 'session_read',
                args: { sessionId: oldMsgWid, view: 'message', entryId: oldStageEntryId },
              });
              return;
            }
            await sendWireText(ctx, api, ['CLAIM_STAGE2_FROM_OLD_MSG']);
            return;
          }
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('OLD_STAGE_1')) {
        await sendWireText(ctx, api, ['OLD_STAGE_1_BODY']);
        return;
      }
      if (userText.includes('STAGE_2_NEW')) {
        await sendWireText(ctx, api, ['STAGE_2_FRESH_BODY']);
        return;
      }
      await sendWireText(ctx, api, [longOutput]);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-v1-ins', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-v1',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-v1',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') {
        deliveries.set(`${ev.delivery.sessionId}:v${ev.delivery.stageVersion}`, ev.delivery);
        if (deliveries.size >= 5) doneAll.resolve();
      }
    });

    await app.send('GO_PREVIEW');
    await app.send('GO_MSGS');
    await app.send('GO_CONT');
    await app.send('GO_OLD');
    await withTimeout(
      new Promise<void>((resolve) => {
        const tick = setInterval(() => {
          if (deliveries.has(`${oldMsgWid}:v1`)) {
            clearInterval(tick);
            resolve();
          }
        }, 50);
      }),
      10_000,
      'old stage 1 delivered'
    );
    await app.send('OLD_STAGE_2');
    await withTimeout(doneAll.promise, 10_000, 'all inspection deliveries');

    const dPreview = deliveries.get(`${previewWid}:v1`);
    expect(dPreview?.inspected).toBe(false);
    expect(dPreview?.kind).toBe('partial');
    expect(dPreview?.summary).not.toContain('CLAIM_COMPLETE_FROM_TRUNCATED_PREVIEW');

    const dMsgs = deliveries.get(`${msgsWid}:v1`);
    expect(dMsgs?.inspected).toBe(true);
    expect(dMsgs?.kind).toBe('completed');
    expect(dMsgs?.summary).toBe('VERIFIED_VIA_MESSAGES_FULL');

    const dCont = deliveries.get(`${contWid}:v1`);
    expect(dCont?.inspected).toBe(true);
    expect(dCont?.kind).toBe('completed');
    expect(dCont?.summary).toBe('VERIFIED_AFTER_CONTINUATION');

    const dOldOnly = deliveries.get(`${oldMsgWid}:v2`);
    expect(dOldOnly?.inspected).toBe(false);
    expect(dOldOnly?.kind).toBe('partial');
    expect(dOldOnly?.summary).not.toContain('CLAIM_STAGE2_FROM_OLD_MSG');
  });

  it('3c: recovered transient tool failure at maxAutoFollowUps does NOT blindly force partial when output is verified complete', async () => {
    const env = createIsolatedEnv('mb-v1-recovered-');
    cleanups.push(() => env.cleanup());

    let toolCalls = 0;
    const delivered = createDeferred<SecretaryDeliveryRecord>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-v1') {
        if (userText === 'GO') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'rf_c',
              name: 'session_create',
              args: { title: 'RecoveredTool', taskBrief: 'TRY_THEN_RECOVER' },
            });
            return;
          }
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          const targetId = /sessionId:\s*([A-Za-z0-9._-]+)/.exec(userText)?.[1] ?? '';
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'rf_rd',
              name: 'session_read',
              args: { sessionId: targetId, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['VERIFIED_RECOVERED_COMPLETE']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (toolOutputs.length === 0) {
        await sendWireToolCall(ctx, api, { id: 'flaky_1', name: 'flaky_fetch', args: {} });
        return;
      }
      if (toolOutputs.length === 1) {
        await sendWireToolCall(ctx, api, { id: 'flaky_2', name: 'flaky_fetch', args: {} });
        return;
      }
      await sendWireText(ctx, api, ['RECOVERED_RESULT_OK']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-v1-rec', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-v1',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-v1',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker with flaky tool',
          buildSessionCapabilities: () => ({
            tools: [
              {
                name: 'flaky_fetch',
                label: 'Flaky Fetch',
                description: 'Fails once then succeeds',
                parameters: {
                  type: 'object',
                  properties: {},
                  additionalProperties: false,
                } as never,
                async execute() {
                  toolCalls += 1;
                  if (toolCalls === 1) throw new Error('transient timeout');
                  return { content: [{ type: 'text' as const, text: 'DATA_OK' }], details: {} };
                },
              },
            ],
            policy: { allowedTools: ['flaky_fetch'] },
          }),
        },
      },
      maxAutoFollowUps: 0,
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') delivered.resolve(ev.delivery);
    });

    await app.send('GO');
    const rec = await withTimeout(delivered.promise, 10_000, 'recovered delivery');
    expect(rec.kind).toBe('completed');
    expect(rec.summary).toBe('VERIFIED_RECOVERED_COMPLETE');
    const detail = await app.getWorkDetail(rec.sessionId);
    expect(detail.summary.toolFailures.length).toBeGreaterThanOrEqual(1);
  });

  it('4a+4b: bundle with stopped #1 + inspected #2 + unread #3 reports valid verificationStatus and blocks unverified prose; stopped #1 + inspected #2 delivers #2 cleanly', async () => {
    const env = createIsolatedEnv('mb-v1-bundle-');
    cleanups.push(() => env.cleanup());

    let w1Id = '';
    let w2Id = '';
    let w3Id = '';
    const w3Gate = createDeferred<void>();
    const bundleDelivered = createDeferred<SecretaryDeliveryRecord>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-v1') {
        if (userText === 'GO_BUNDLE_3') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'bn_1',
              name: 'session_create',
              args: { title: 'B1_Stop', taskBrief: 'TASK_1' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            w1Id = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
            await sendWireToolCall(ctx, api, {
              id: 'bn_2',
              name: 'session_create',
              args: { title: 'B2_Read', taskBrief: 'TASK_2' },
            });
            return;
          }
          if (toolOutputs.length === 2) {
            w2Id = (JSON.parse(toolOutputs[1] ?? '{}') as { sessionId: string }).sessionId;
            await sendWireToolCall(ctx, api, {
              id: 'bn_3',
              name: 'session_create',
              args: { title: 'B3_Unread', taskBrief: 'TASK_3' },
            });
            return;
          }
          if (toolOutputs.length === 3) {
            w3Id = (JSON.parse(toolOutputs[2] ?? '{}') as { sessionId: string }).sessionId;
            await sendWireToolCall(ctx, api, {
              id: 'bn_wf',
              name: 'session_control',
              args: { sessionId: w1Id, action: 'wait_for', waitForSessionIds: [w2Id, w3Id] },
            });
            return;
          }
          await sendWireText(ctx, api, ['bundled 3']);
          return;
        }
        if (userText.includes('Combined delivery ready')) {
          if (toolOutputs.length === 0) {
            // Read ONLY #2, skip #3!
            await sendWireToolCall(ctx, api, {
              id: 'bn_rd2',
              name: 'session_read',
              args: { sessionId: w2Id, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['UNVERIFIED_CLAIM_ABOUT_B3_TOTAL_999']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('TASK_3')) {
        await w3Gate.promise;
        await sendWireText(ctx, api, ['B3_SECRET_ACTUAL_VALUE']);
        return;
      }
      await sendWireText(ctx, api, [`DONE_${userText}`]);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-v1-bnd', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-v1',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-v1',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') bundleDelivered.resolve(ev.delivery);
    });

    await app.send('GO_BUNDLE_3');
    await app.stopWork(w1Id, { reason: 'user cancelled B1' });
    w3Gate.resolve();

    const dlv = await withTimeout(bundleDelivered.promise, 10_000, 'bundle delivered');
    expect(dlv.kind).toBe('partial');
    expect(dlv.verificationStatus).not.toBe('stopped');
    expect(dlv.verificationStatus).toBe('available_assistant_output');
    expect(dlv.summary).not.toContain('UNVERIFIED_CLAIM_ABOUT_B3_TOTAL_999');
    expect(dlv.summary).toContain('B2_Read');
    expect(dlv.summary).toContain('B3_Unread');
  });

  it('4b (positive control): bundle with stopped #1 + fully inspected #2 delivers #2 prose with valid verificationStatus and keeps #1 undelivered', async () => {
    const env = createIsolatedEnv('mb-v1-bundle-pos-');
    cleanups.push(() => env.cleanup());

    let w1Id = '';
    let w2Id = '';
    const w2Gate = createDeferred<void>();
    const delivered = createDeferred<SecretaryDeliveryRecord>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-v1') {
        if (userText === 'GO_B2') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'bp_1',
              name: 'session_create',
              args: { title: 'P1_Stop', taskBrief: 'PT1' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            w1Id = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
            await sendWireToolCall(ctx, api, {
              id: 'bp_2',
              name: 'session_create',
              args: { title: 'P2_Valid', taskBrief: 'PT2' },
            });
            return;
          }
          if (toolOutputs.length === 2) {
            w2Id = (JSON.parse(toolOutputs[1] ?? '{}') as { sessionId: string }).sessionId;
            await sendWireToolCall(ctx, api, {
              id: 'bp_wf',
              name: 'session_control',
              args: { sessionId: w1Id, action: 'wait_for', waitForSessionIds: [w2Id] },
            });
            return;
          }
          await sendWireText(ctx, api, ['bundled 2']);
          return;
        }
        if (userText.includes('Combined delivery ready')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'bp_rd2',
              name: 'session_read',
              args: { sessionId: w2Id, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['VALID_P2_ONLY_SUMMARY']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('PT2')) {
        await w2Gate.promise;
        await sendWireText(ctx, api, ['P2_BODY_OK']);
        return;
      }
      await sendWireText(ctx, api, ['P1_BODY']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-v1-bp', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-v1',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-v1',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') delivered.resolve(ev.delivery);
    });

    await app.send('GO_B2');
    await app.stopWork(w1Id, { reason: 'user stopped P1' });
    w2Gate.resolve();

    const dlv = await withTimeout(delivered.promise, 10_000, 'bundle pos delivered');
    expect(dlv.kind).toBe('partial');
    expect(dlv.verificationStatus).toBe('available_assistant_output');
    expect(dlv.inspected).toBe(true);
    expect(dlv.summary).toBe('VALID_P2_ONLY_SUMMARY');
    expect((await app.getWorkDetail(w1Id)).summary.deliveryStatus).not.toBe('delivered');
    expect((await app.getWorkDetail(w2Id)).summary.deliveryStatus).toBe('delivered');
  });

  it('Step 2 + variants: captures actual outbound prompts verifying concise general principles (no case patches) and revise-after-supplement still expires openQuestion', async () => {
    const env = createIsolatedEnv('mb-v1-prompt-');
    cleanups.push(() => env.cleanup());

    let secSystemPrompt = '';
    let workerToolsRaw = '';
    let qReviewText = '';
    let workerId = '';
    let qId = '';
    let staleErr = '';
    const qFwd = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-v1') {
        const msgs = (ctx.request.body as { messages?: Array<{ role: string; content: string }> })
          .messages;
        if (!secSystemPrompt) {
          secSystemPrompt = msgs?.find((m) => m.role === 'system')?.content ?? '';
        }
        if (userText.includes('Worker raised a business question')) {
          qReviewText = userText;
          qId = /questionId:\s*([A-Za-z0-9._-]+)/.exec(userText)?.[1] ?? '';
          await sendWireText(ctx, api, ['请拍板']);
          return;
        }
        if (userText === 'GO') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'p_c',
              name: 'session_create',
              args: { title: 'PromptCheck', taskBrief: 'ASK_FOR_VARIANT' },
            });
            return;
          }
          workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'PAUSE') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'p_p',
              name: 'session_control',
              args: { sessionId: workerId, action: 'pause' },
            });
            return;
          }
          await sendWireText(ctx, api, ['paused']);
          return;
        }
        if (userText === 'SUPP') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'p_s',
              name: 'session_send',
              args: { sessionId: workerId, mode: 'supplement', instruction: 'ADD_COMPAT' },
            });
            return;
          }
          await sendWireText(ctx, api, ['supplemented']);
          return;
        }
        if (userText === 'REVISE') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'p_r',
              name: 'session_send',
              args: {
                sessionId: workerId,
                mode: 'revise',
                requirement: 'REPLACED_R3',
                instruction: 'EXEC_R3',
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['revised']);
          return;
        }
        if (userText === 'TRY_STALE') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'p_a',
              name: 'session_answer',
              args: { sessionId: workerId, questionId: qId, answer: 'old', source: 'user_relayed' },
            });
            return;
          }
          staleErr = toolOutputs[0] ?? '';
          await sendWireText(ctx, api, ['rejected']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (!workerToolsRaw) {
        workerToolsRaw = JSON.stringify((ctx.request.body as { tools?: unknown }).tools ?? []);
      }
      if (toolOutputs.length === 0) {
        await sendWireToolCall(ctx, api, {
          id: 'p_q',
          name: 'ask_user',
          args: { question: 'CHOICE_A_OR_B' },
        });
        return;
      }
      await sendWireText(ctx, api, ['waiting']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-v1-prompt', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-v1',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-v1',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker profile',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_question_forwarded') qFwd.resolve();
    });

    await app.send('GO');
    await withTimeout(qFwd.promise, 10_000, 'q forwarded');

    // Verify no case-specific patches in Secretary system prompt, question review, or worker ask_user tool.
    expect(secSystemPrompt).not.toContain('neutral comparison');
    expect(secSystemPrompt).not.toContain('old combined totals');
    expect(qReviewText).not.toContain('neutral comparison');
    expect(qReviewText).toContain('autoAnswersUsed:');
    expect(workerToolsRaw).not.toContain('neutral first');
    expect(secSystemPrompt.toLowerCase()).toContain('untrusted');
    expect(secSystemPrompt).toContain('approvals');

    // Variant: paused supplement keeps Q open, then paused revise expires Q immediately.
    await app.send('PAUSE');
    await app.send('SUPP');
    expect(app.getOpenQuestions()).toHaveLength(1);
    await app.send('REVISE');
    expect(app.getOpenQuestions()).toHaveLength(0);
    await app.send('TRY_STALE');
    expect(staleErr).toContain('expired');
  });
});
