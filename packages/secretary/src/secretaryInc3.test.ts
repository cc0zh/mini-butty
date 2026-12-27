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

function makeProfiles(): WorkerProfileRegistry {
  return {
    'inc3-worker': {
      description: 'Increment 3 test worker',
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
    id: 'chatcmpl-inc3-par',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'sec-inc3',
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
    id: 'chatcmpl-inc3-par',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'sec-inc3',
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
  });
  await ctx.sendDone();
}

describe('[Increment 3] zero wasted reviews on all-stop, worker ask_user & secretary session_answer', () => {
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

  it('Fix (red-before-fix on dee4b1e): schedules ZERO extra review turns after both A and B in a waiting bundle are stopWork-ed mid-review', async () => {
    const env = createIsolatedEnv('mb-sec-inc3-allstop-');
    cleanups.push(() => env.cleanup());

    const w1Gate = createDeferred<void>();
    const w2Gate = createDeferred<void>();
    const firstReviewStarted = createDeferred<void>();
    const releaseFirstReview = createDeferred<void>();
    const deliveries: SecretaryDeliveryRecord[] = [];
    let w1Id = '';
    let w2Id = '';
    let reviewTurnCount = 0;

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-inc3') {
        if (userText === 'START') {
          if (toolOutputs.length === 0) {
            await sendTwoCompletionsToolCalls(ctx, [
              { id: 'as_a', name: 'session_create', args: { title: 'A', taskBrief: 'A_JOB' } },
              { id: 'as_b', name: 'session_create', args: { title: 'B', taskBrief: 'B_JOB' } },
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
              id: 'as_w',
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
            reviewTurnCount += 1;
            if (reviewTurnCount === 1) {
              firstReviewStarted.resolve();
              await releaseFirstReview.promise;
            }
            await sendWireText(ctx, api, ['STALE_OR_EXTRA_REVIEW']);
            return;
          }
          await sendWireText(ctx, api, ['done']);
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
      project: { projectId: 'proj-inc3-allstop', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-inc3',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-inc3',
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

    await withTimeout(firstReviewStarted.promise, 10_000, 'first review started');
    await app.stopWork(w1Id, { reason: 'stop A' });
    await app.stopWork(w2Id, { reason: 'stop B' });
    releaseFirstReview.resolve();
    await new Promise((r) => setTimeout(r, 450));

    expect(deliveries.length).toBe(0);
    expect(reviewTurnCount).toBe(1);
  });

  it('Secretary answers known/authorized Worker question silently (NO_REPLY), Worker continues once and delivers proactively', async () => {
    const env = createIsolatedEnv('mb-sec-inc3-autoanswer-');
    cleanups.push(() => env.cleanup());

    let workerId = '';
    const forwarded: SecretaryEvent[] = [];
    const delivered = createDeferred<SecretaryDeliveryRecord>();
    let answerMessageSeen = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-inc3') {
        if (userText.includes('Worker raised a business question')) {
          if (toolOutputs.length === 0) {
            const qMatch = /questionId:\s*([A-Za-z0-9._-]+)/.exec(userText);
            await sendWireToolCall(ctx, api, {
              id: 'aa_ans',
              name: 'session_answer',
              args: {
                sessionId: workerId,
                questionId: qMatch?.[1] ?? '',
                answer: '人民币元（CNY）',
                source: 'secretary',
              },
            });
            return;
          }
          await sendWireText(ctx, api, [SECRETARY_SILENT_REPLY_TOKEN]);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'aa_rd',
              name: 'session_read',
              args: { sessionId: workerId, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['DELIVERED_IN_CNY: 500 CNY']);
          return;
        }
        if (userText.includes('一律按人民币元')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'aa_c',
              name: 'session_create',
              args: { title: 'CurrencyReport', taskBrief: 'MAKE_CURRENCY_REPORT' },
            });
            return;
          }
          workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('MAKE_CURRENCY_REPORT')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'w_ask',
            name: 'ask_user',
            args: {
              question: '币种用 CNY 还是 USD？',
              options: ['CNY', 'USD'],
              reason: '数据未标注币种',
            },
          });
          return;
        }
        await sendWireText(ctx, api, ['WAITING_FOR_CURRENCY']);
        return;
      }
      answerMessageSeen = userText;
      await sendWireText(ctx, api, ['REPORT_500_CNY']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-inc3-aa', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-inc3',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-inc3',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_question_forwarded') forwarded.push(ev);
      if (ev.type === 'work_delivered') delivered.resolve(ev.delivery);
    });

    await app.send('整理本月费用汇总，一律按人民币元（CNY）输出。');
    const rec = await withTimeout(delivered.promise, 10_000, 'auto-answered delivery');

    expect(forwarded.length).toBe(0);
    expect(rec.kind).toBe('completed');
    expect(rec.inspected).toBe(true);
    expect(rec.summary).toContain('500 CNY');
    expect(answerMessageSeen).toContain('BUSINESS_ANSWER');
    expect(answerMessageSeen).toContain('grants NO new approvals or permissions');
    expect(app.getOpenQuestions()).toHaveLength(0);
  });

  it('forwards genuine user decision, keeps chat & sibling running, enforces at-most-once answer, and delivers after reply', async () => {
    const env = createIsolatedEnv('mb-sec-inc3-escalate-');
    cleanups.push(() => env.cleanup());

    let wAId = '';
    let wBId = '';
    let askedQuestionId = '';
    let dupAnswerError = '';
    const qForwarded = createDeferred<SecretaryEvent>();
    const bDelivered = createDeferred<SecretaryDeliveryRecord>();
    const aDelivered = createDeferred<SecretaryDeliveryRecord>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-inc3') {
        if (userText === 'START_BOTH') {
          if (toolOutputs.length === 0) {
            await sendTwoCompletionsToolCalls(ctx, [
              {
                id: 'es_a',
                name: 'session_create',
                args: { title: 'ExecDeck', taskBrief: 'DO_DECK' },
              },
              {
                id: 'es_b',
                name: 'session_create',
                args: { title: 'SideNote', taskBrief: 'DO_SIDE' },
              },
            ]);
            return;
          }
          for (const raw of toolOutputs) {
            const p = JSON.parse(raw) as { title: string; sessionId: string };
            if (p.title === 'ExecDeck') wAId = p.sessionId;
            if (p.title === 'SideNote') wBId = p.sessionId;
          }
          await sendWireText(ctx, api, ['both_started']);
          return;
        }
        if (userText === '简洁版') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'es_ans1',
              name: 'session_answer',
              args: {
                sessionId: wAId,
                questionId: askedQuestionId,
                answer: '简洁版',
                source: 'user_relayed',
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['已按简洁版继续处理']);
          return;
        }
        if (userText === 'DUP_ANSWER') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'es_ans2',
              name: 'session_answer',
              args: {
                sessionId: wAId,
                questionId: askedQuestionId,
                answer: '明细版',
                source: 'user_relayed',
              },
            });
            return;
          }
          dupAnswerError = toolOutputs[0] ?? '';
          await sendWireText(ctx, api, ['dup_rejected']);
          return;
        }
        if (userText.includes('Worker raised a business question')) {
          const qMatch = /questionId:\s*([A-Za-z0-9._-]+)/.exec(userText);
          askedQuestionId = qMatch?.[1] ?? '';
          await sendWireText(ctx, api, ['ExecDeck 需要您确认：用简洁版还是明细版？']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          const sMatch = /sessionId:\s*([A-Za-z0-9._-]+)/.exec(userText);
          const sid = sMatch?.[1] ?? '';
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: `es_rd_${sid}`,
              name: 'session_read',
              args: { sessionId: sid, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, [`DONE:${sid}`]);
          return;
        }
        await sendWireText(ctx, api, [`CHAT:${userText}`]);
        return;
      }

      if (userText.includes('DO_DECK')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'deck_q',
            name: 'ask_user',
            args: { question: '简洁版还是明细版？', options: ['简洁版', '明细版'] },
          });
          return;
        }
        await sendWireText(ctx, api, ['AWAITING_USER_PREF']);
        return;
      }
      if (userText.includes('BUSINESS_ANSWER')) {
        await sendWireText(ctx, api, ['DECK_CONCISE_DONE']);
        return;
      }
      await sendWireText(ctx, api, ['SIDE_DONE']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-inc3-es', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-inc3',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-inc3',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_question_forwarded') qForwarded.resolve(ev);
      if (ev.type === 'work_delivered') {
        if (ev.delivery.sessionId === wBId) bDelivered.resolve(ev.delivery);
        if (ev.delivery.sessionId === wAId) aDelivered.resolve(ev.delivery);
      }
    });

    await app.send('START_BOTH');
    const fwd = await withTimeout(qForwarded.promise, 10_000, 'question forwarded');
    expect(fwd.type).toBe('work_question_forwarded');
    expect(app.getOpenQuestions()).toHaveLength(1);
    expect((await app.getWorkDetail(wAId)).summary.deliveryStatus).toBe('undelivered');

    // Sibling B finishes and foreground chat responds while A waits on user!
    await withTimeout(bDelivered.promise, 10_000, 'sibling B delivered');
    const chat = await app.send('随便聊聊');
    expect(chat.text).toBe('CHAT:随便聊聊');

    // User answers naturally -> A continues once -> delivers!
    await app.send('简洁版');
    const recA = await withTimeout(aDelivered.promise, 10_000, 'A delivered after reply');
    expect(recA.kind).toBe('completed');
    expect(recA.inspected).toBe(true);
    expect(app.getOpenQuestions()).toHaveLength(0);

    // Duplicate answer to the same questionId MUST fail cleanly!
    await app.send('DUP_ANSWER');
    expect(dupAnswerError).toContain('already been answered');
  });

  it('guardrails: stopped/revised questions expire and reject answers; paused holds without waking; HTTP 500 question review falls back honestly', async () => {
    const env = createIsolatedEnv('mb-sec-inc3-guards-');
    cleanups.push(() => env.cleanup());

    let w1Id = '';
    let w2Id = '';
    let w1Qid = '';
    let w2Qid = '';
    let ansW1Err = '';
    let ansW2Status = '';
    let w2AnswerRuns = 0;
    const w1Fwd = createDeferred<SecretaryEvent>();
    const w2Fwd = createDeferred<SecretaryEvent>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-inc3') {
        if (userText === 'C1') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'g_c1',
              name: 'session_create',
              args: { title: 'StopQ', taskBrief: 'ASK_1' },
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
              id: 'g_c2',
              name: 'session_create',
              args: { title: 'PauseQ', taskBrief: 'ASK_2' },
            });
            return;
          }
          w2Id = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['c2']);
          return;
        }
        if (userText === 'PAUSE_W2') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'g_pw2',
              name: 'session_control',
              args: { sessionId: w2Id, action: 'pause' },
            });
            return;
          }
          await sendWireText(ctx, api, ['paused']);
          return;
        }
        if (userText === 'ANS_W1') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'g_aw1',
              name: 'session_answer',
              args: { sessionId: w1Id, questionId: w1Qid, answer: 'stale', source: 'user_relayed' },
            });
            return;
          }
          ansW1Err = toolOutputs[0] ?? '';
          await sendWireText(ctx, api, ['err']);
          return;
        }
        if (userText === 'ANS_W2') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'g_aw2',
              name: 'session_answer',
              args: {
                sessionId: w2Id,
                questionId: w2Qid,
                answer: 'held_opt',
                source: 'user_relayed',
              },
            });
            return;
          }
          ansW2Status = (JSON.parse(toolOutputs[0] ?? '{}') as { status?: string }).status ?? '';
          await sendWireText(ctx, api, ['held']);
          return;
        }
        if (userText.includes('Worker raised a business question')) {
          if (userText.includes('StopQ')) {
            w1Qid = /questionId:\s*([A-Za-z0-9._-]+)/.exec(userText)?.[1] ?? '';
            // Simulate review gateway failure (HTTP 500) -> factual fallback must still fire!
            ctx.sendJsonError(500, 'synthetic review 500');
            return;
          }
          w2Qid = /questionId:\s*([A-Za-z0-9._-]+)/.exec(userText)?.[1] ?? '';
          await sendWireText(ctx, api, ['PauseQ 需要您确认选项']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('ASK_1')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'wq1',
            name: 'ask_user',
            args: { question: 'Q1_ON_500' },
          });
          return;
        }
        await sendWireText(ctx, api, ['wait1']);
        return;
      }
      if (userText.includes('ASK_2')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'wq2',
            name: 'ask_user',
            args: { question: 'Q2_WHILE_PAUSED' },
          });
          return;
        }
        await sendWireText(ctx, api, ['wait2']);
        return;
      }
      if (userText.includes('BUSINESS_ANSWER')) {
        w2AnswerRuns += 1;
        await sendWireText(ctx, api, ['W2_RESUMED_OK']);
        return;
      }
      await sendWireText(ctx, api, ['done']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-inc3-gd', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-inc3',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-inc3',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_question_forwarded') {
        if (ev.sessionId === w1Id) w1Fwd.resolve(ev);
        if (ev.sessionId === w2Id) w2Fwd.resolve(ev);
      }
    });

    await app.send('C1');
    const fwd1 = await withTimeout(w1Fwd.promise, 10_000, 'HTTP 500 question fallback');
    expect(fwd1.type).toBe('work_question_forwarded');
    if (fwd1.type === 'work_question_forwarded') {
      expect(fwd1.summary).toContain('Q1_ON_500');
      expect(fwd1.summary).not.toContain('session_answer');
    }

    await app.stopWork(w1Id, { reason: 'cancelled' });
    await app.send('ANS_W1');
    expect(ansW1Err).toContain('expired');

    await app.send('C2');
    await withTimeout(w2Fwd.promise, 10_000, 'w2 question forwarded');
    await app.send('PAUSE_W2');
    await app.send('ANS_W2');
    expect(ansW2Status).toBe('held_paused');
    await new Promise((r) => setTimeout(r, 200));
    expect(w2AnswerRuns).toBe(0);

    // Reopen preserves answered-held status without crashing
    await app.close();
    const reopened = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-inc3-gd', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-inc3',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-inc3',
        apiKey: 'mock-key',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(reopened);
    expect(reopened.getOpenQuestions()).toHaveLength(0);
  });

  it('wait_for + ask_user (openai-responses): question wakes immediately without waiting for sibling, then delivers ONE combined reply once both finish', async () => {
    const env = createIsolatedEnv('mb-sec-inc3-bundle-q-');
    cleanups.push(() => env.cleanup());

    const wBGate = createDeferred<void>();
    const deliveries: SecretaryDeliveryRecord[] = [];
    const delivered = createDeferred<void>();
    const autoAnswered = createDeferred<void>();
    let wAId = '';
    let wBId = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-responses';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-inc3') {
        if (userText === 'CA') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'bq_ca',
              name: 'session_create',
              args: { title: 'BQ-A', taskBrief: 'DO_A_Q' },
            });
            return;
          }
          wAId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['a']);
          return;
        }
        if (userText === 'CB') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'bq_cb',
              name: 'session_create',
              args: { title: 'BQ-B', taskBrief: 'DO_B_SLOW' },
            });
            return;
          }
          wBId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['b']);
          return;
        }
        if (userText === 'WAIT') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'bq_w',
              name: 'session_control',
              args: { sessionId: wAId, action: 'wait_for', waitForSessionIds: [wBId] },
            });
            return;
          }
          await sendWireText(ctx, api, ['w']);
          return;
        }
        if (userText.includes('Worker raised a business question')) {
          if (toolOutputs.length === 0) {
            const qid = /questionId:\s*([A-Za-z0-9._-]+)/.exec(userText)?.[1] ?? '';
            await sendWireToolCall(ctx, api, {
              id: 'bq_ans',
              name: 'session_answer',
              args: {
                sessionId: wAId,
                questionId: qid,
                answer: '含税金额',
                source: 'secretary',
              },
            });
            return;
          }
          autoAnswered.resolve();
          await sendWireText(ctx, api, [SECRETARY_SILENT_REPLY_TOKEN]);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'bq_ra',
              name: 'session_read',
              args: { sessionId: wAId, view: 'result' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            await sendWireToolCall(ctx, api, {
              id: 'bq_rb',
              name: 'session_read',
              args: { sessionId: wBId, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['COMBINED_AFTER_QUESTION: A+B']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText.includes('DO_A_Q')) {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'bqa_ask',
            name: 'ask_user',
            args: { question: '含税还是未税？' },
          });
          return;
        }
        await sendWireText(ctx, api, ['waiting_tax']);
        return;
      }
      if (userText.includes('BUSINESS_ANSWER')) {
        await sendWireText(ctx, api, ['A_TAX_DONE']);
        return;
      }
      await wBGate.promise;
      await sendWireText(ctx, api, ['B_SLOW_DONE']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-inc3-bq', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-responses',
        modelId: 'sec-inc3',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-responses',
        modelId: 'wrk-inc3',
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

    // A's question MUST be handled even while B is still blocked!
    await withTimeout(autoAnswered.promise, 10_000, 'question answered while B blocked');
    expect(deliveries.length).toBe(0);

    // Release B -> ONE combined delivery!
    wBGate.resolve();
    await withTimeout(delivered.promise, 10_000, 'combined delivery');
    expect(deliveries.length).toBe(1);
    expect(deliveries[0]?.kind).toBe('completed');
    expect(deliveries[0]?.sources?.length).toBe(2);
  });
});
