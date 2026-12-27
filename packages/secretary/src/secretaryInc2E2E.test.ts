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

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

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
    'inc2-e2e': {
      description: 'Increment 2 E2E worker',
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
      }),
    },
  };
}

describe('[Contract / Increment 2 E2E] Parallel order, send modes, pause/resume/cancel, synthesis, delivery-only change & trace pagination', () => {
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

  for (const api of PROTOCOLS) {
    it(`(${api}) preserves original assignmentSeq under out-of-order completion, synthesizes without re-running workers, and handles delivery-only format change`, async () => {
      const env = createIsolatedEnv(`mb-sec-inc2-par-${api}-`);
      cleanups.push(() => env.cleanup());

      const w1Release = createDeferred<void>();
      const w2Delivered = createDeferred<void>();
      const w1Delivered = createDeferred<void>();
      let w1Id = '';
      let w2Id = '';
      let workerHttpCalls = 0;
      let listOrderJson = '';

      const server = await startMockMagpieServer(async (ctx) => {
        const model = ctx.request.body.model;
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        if (model === 'sec-par') {
          if (userText === 'CREATE_EAST') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'p_c1',
                name: 'session_create',
                args: { title: '华东季度简报', taskBrief: 'EAST_BRIEF' },
              });
              return;
            }
            w1Id = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
            await sendWireText(ctx, api, ['east_started']);
            return;
          }
          if (userText === 'CREATE_SOUTH') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'p_c2',
                name: 'session_create',
                args: { title: '华南季度简报', taskBrief: 'SOUTH_BRIEF' },
              });
              return;
            }
            w2Id = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
            await sendWireText(ctx, api, ['south_started']);
            return;
          }
          if (userText === 'LIST_ORDER') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'p_list',
                name: 'session_list',
                args: { orderBy: 'assignment' },
              });
              return;
            }
            listOrderJson = toolOutputs[0] ?? '';
            await sendWireText(ctx, api, ['listed']);
            return;
          }
          if (userText === 'SYNTHESIZE_TABLE' || userText === 'FORMAT_BULLETS_ONLY') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'p_r1',
                name: 'session_read',
                args: { sessionId: w1Id, view: 'result' },
              });
              return;
            }
            if (toolOutputs.length === 1) {
              await sendWireToolCall(ctx, api, {
                id: 'p_r2',
                name: 'session_read',
                args: { sessionId: w2Id, view: 'result' },
              });
              return;
            }
            const r1 = (
              JSON.parse(toolOutputs[0] ?? '{}') as {
                result: { messages: Array<{ text: string }> };
              }
            ).result.messages[0]?.text;
            const r2 = (
              JSON.parse(toolOutputs[1] ?? '{}') as {
                result: { messages: Array<{ text: string }> };
              }
            ).result.messages[0]?.text;
            await sendWireText(
              ctx,
              api,
              userText === 'SYNTHESIZE_TABLE'
                ? [`| #1 华东 | ${r1} |\n| #2 华南 | ${r2} |`]
                : [`- #1 华东: ${r1}\n- #2 华南: ${r2}`]
            );
            return;
          }
          if (userText.startsWith('[BACKGROUND_EVENT')) {
            const targetId = userText.includes(`sessionId: ${w1Id}`) ? w1Id : w2Id;
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'p_br',
                name: 'session_read',
                args: { sessionId: targetId, view: 'result' },
              });
              return;
            }
            const r = (
              JSON.parse(toolOutputs[0] ?? '{}') as {
                result: { messages: Array<{ text: string }> };
              }
            ).result.messages[0]?.text;
            await sendWireText(ctx, api, [`DELIVERED:${r}`]);
            return;
          }
          // Casual chat never changes requirements
          await sendWireText(ctx, api, ['casual_reply']);
          return;
        }

        workerHttpCalls += 1;
        if (userText === 'EAST_BRIEF') {
          await w1Release.promise;
          await sendWireText(ctx, api, ['EAST=100']);
          return;
        }
        await sendWireText(ctx, api, ['SOUTH=200']);
      });
      servers.push(server);

      const app = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-par', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-par', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'wrk-par', apiKey: 'k' },
        workerProfiles: makeProfiles(),
      });
      apps.push(app);
      app.subscribe((ev) => {
        if (ev.type !== 'work_delivered') return;
        if (ev.delivery.sessionId === w2Id) w2Delivered.resolve();
        if (ev.delivery.sessionId === w1Id) w1Delivered.resolve();
      });

      await app.send('CREATE_EAST');
      await app.send('CREATE_SOUTH');

      // #2 finishes BEFORE #1!
      await withTimeout(w2Delivered.promise, 5000, 'south delivered first');
      await app.send('聊聊天');
      w1Release.resolve();
      await withTimeout(w1Delivered.promise, 5000, 'east delivered second');

      // Original assignment order MUST stay [#1, #2] despite out-of-order completion!
      await app.send('LIST_ORDER');
      const listed = JSON.parse(listOrderJson) as {
        items: Array<{ assignmentSeq: number; title: string }>;
      };
      expect(listed.items.map((i) => i.assignmentSeq)).toEqual([1, 2]);
      expect(listed.items[0]?.title).toBe('华东季度简报');
      expect(listed.items[1]?.title).toBe('华南季度简报');

      // Casual chat did NOT mutate requirementRevision
      expect((await app.getWorkDetail(w1Id)).summary.requirementRevision).toBe(1);
      expect((await app.getWorkDetail(w2Id)).summary.requirementRevision).toBe(1);

      const workerCallsBeforeSynth = workerHttpCalls;
      const dlvCountBeforeSynth = app.getDeliveries().length;
      expect(dlvCountBeforeSynth).toBe(2);

      // Synthesize into table & then change delivery-only format to bullets -> ZERO worker re-runs, ZERO duplicate deliveries!
      const tableRes = await app.send('SYNTHESIZE_TABLE');
      expect(tableRes.text).toContain('| #1 华东 | EAST=100 |');
      expect(tableRes.text).toContain('| #2 华南 | SOUTH=200 |');

      const bulletRes = await app.send('FORMAT_BULLETS_ONLY');
      expect(bulletRes.text).toContain('- #1 华东: EAST=100');
      expect(bulletRes.text).toContain('- #2 华南: SOUTH=200');
      expect(workerHttpCalls).toBe(workerCallsBeforeSynth);
      expect(app.getDeliveries()).toHaveLength(dlvCountBeforeSynth);
    });
  }

  it('supports supplement/revise modes with requirementHistory, pause holding only latest requirement, resume executing once, cancel never resurrecting, and background mode restriction', async () => {
    const env = createIsolatedEnv('mb-sec-inc2-lifecycle-');
    cleanups.push(() => env.cleanup());

    const w1Arrived = createDeferred<void>();
    const w1Release = createDeferred<void>();
    const w2Delivered = createDeferred<void>();
    const bgModeErrCaptured = createDeferred<void>();
    const finalDelivered = createDeferred<void>();

    let w1Id = '';
    let w2Id = '';
    let bgModeErr = '';
    let workerCallsOnW1 = 0;
    const executedW1Instructions: string[] = [];

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-lc') {
        if (userText === 'CREATE_1') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'lc_c1',
              name: 'session_create',
              args: { title: '目标任务1', taskBrief: 'W1_INITIAL', useGoal: true },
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
              id: 'lc_c2',
              name: 'session_create',
              args: { title: '无关任务2', taskBrief: 'W2_INDEPENDENT' },
            });
            return;
          }
          w2Id = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['c2']);
          return;
        }
        if (userText === 'PAUSE_1') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'lc_p1',
              name: 'session_control',
              args: { sessionId: w1Id, action: 'pause', reason: 'user_hold' },
            });
            return;
          }
          await sendWireText(ctx, api, [toolOutputs[0] ?? '']);
          return;
        }
        if (userText === 'SUPP_PAUSED_R2') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'lc_s2',
              name: 'session_send',
              args: { sessionId: w1Id, mode: 'supplement', instruction: 'ADD_NOTE_R2_SKIPPED' },
            });
            return;
          }
          await sendWireText(ctx, api, [toolOutputs[0] ?? '']);
          return;
        }
        if (userText === 'REVISE_PAUSED_R3') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'lc_r3',
              name: 'session_send',
              args: {
                sessionId: w1Id,
                mode: 'revise',
                requirement: 'ONLY_LATEST_R3_EFFECTIVE',
                instruction: 'EXEC_LATEST_R3_ONCE',
              },
            });
            return;
          }
          await sendWireText(ctx, api, [toolOutputs[0] ?? '']);
          return;
        }
        if (userText === 'RESUME_1') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'lc_res',
              name: 'session_control',
              args: { sessionId: w1Id, action: 'resume' },
            });
            return;
          }
          await sendWireText(ctx, api, [toolOutputs[0] ?? '']);
          return;
        }
        if (userText === 'CANCEL_1') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'lc_can',
              name: 'session_control',
              args: { sessionId: w1Id, action: 'cancel', reason: 'done_forever' },
            });
            return;
          }
          await sendWireText(ctx, api, [toolOutputs[0] ?? '']);
          return;
        }
        if (userText.startsWith('[BACKGROUND_EVENT')) {
          if (userText.includes(`sessionId: ${w1Id}`)) {
            if (toolOutputs.length === 0) {
              // Probe: background review MUST NOT call mode="revise"
              await sendWireToolCall(ctx, api, {
                id: 'bg_rev_bad',
                name: 'session_send',
                args: { sessionId: w1Id, mode: 'revise', instruction: 'illegal' },
              });
              return;
            }
            bgModeErr = toolOutputs[0] ?? '';
            bgModeErrCaptured.resolve();
            if (toolOutputs.length === 1) {
              await sendWireToolCall(ctx, api, {
                id: 'bg_read_w1',
                name: 'session_read',
                args: { sessionId: w1Id, view: 'result' },
              });
              return;
            }
            await sendWireText(ctx, api, ['R3_FINAL_VERIFIED']);
            return;
          }
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'bg_read_w2',
              name: 'session_read',
              args: { sessionId: w2Id, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['W2_UNAFFECTED_OK']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText === 'W2_INDEPENDENT') {
        await sendWireText(ctx, api, ['W2_DONE']);
        return;
      }
      workerCallsOnW1 += 1;
      executedW1Instructions.push(userText);
      if (userText === 'W1_INITIAL') {
        w1Arrived.resolve();
        await w1Release.promise;
        await sendWireText(ctx, api, ['W1_INIT_DONE']);
        return;
      }
      await sendWireText(ctx, api, [`W1_DONE:${userText}`]);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-lc', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-lc',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-lc',
        apiKey: 'k',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type !== 'work_delivered') return;
      if (ev.delivery.sessionId === w2Id) w2Delivered.resolve();
      if (ev.delivery.sessionId === w1Id) finalDelivered.resolve();
    });

    await app.send('CREATE_1');
    await app.send('CREATE_2');
    await withTimeout(w1Arrived.promise, 5000, 'w1 arrived');
    await withTimeout(w2Delivered.promise, 5000, 'w2 unaffected delivered');

    // Pause #1 -> Goal paused, workStatus=paused
    const pauseOut = JSON.parse((await app.send('PAUSE_1')).text) as {
      result: { workStatus: string; goalUpdated: boolean };
    };
    expect(pauseOut.result.workStatus).toBe('paused');
    expect(pauseOut.result.goalUpdated).toBe(true);
    expect((await app.getWorkDetail(w1Id)).goal?.status).toBe('paused');
    w1Release.resolve();

    const callsWhilePaused = workerCallsOnW1;
    // Supplement (r2) and then Revise (r3) while paused -> held, zero worker wake-ups!
    const suppOut = JSON.parse((await app.send('SUPP_PAUSED_R2')).text) as {
      initialStatus: string;
      requirementRevision: number;
    };
    expect(suppOut.initialStatus).toBe('held_paused');
    expect(suppOut.requirementRevision).toBe(2);

    const revOut = JSON.parse((await app.send('REVISE_PAUSED_R3')).text) as {
      initialStatus: string;
      requirementRevision: number;
    };
    expect(revOut.initialStatus).toBe('held_paused');
    expect(revOut.requirementRevision).toBe(3);
    expect(workerCallsOnW1).toBe(callsWhilePaused);

    // Resume #1 -> Goal updated to r3 & resumed, ONLY latest r3 executes ONCE!
    const resOut = JSON.parse((await app.send('RESUME_1')).text) as {
      result: { workStatus: string; dispatchedPending: boolean };
    };
    expect(resOut.result.workStatus).toBe('active');
    expect(resOut.result.dispatchedPending).toBe(true);

    await withTimeout(bgModeErrCaptured.promise, 5000, 'bg mode error captured');
    expect(bgModeErr).toContain('mode="followup"');
    await withTimeout(finalDelivered.promise, 5000, 'r3 final delivered');

    expect(executedW1Instructions.some((x) => x.includes('EXEC_LATEST_R3_ONCE'))).toBe(true);
    expect(executedW1Instructions.some((x) => x.includes('ONLY_LATEST_R3_EFFECTIVE'))).toBe(true);
    expect(executedW1Instructions.some((x) => x.includes('ADD_NOTE_R2_SKIPPED'))).toBe(false);
    expect(executedW1Instructions.filter((x) => x.includes('EXEC_LATEST_R3_ONCE'))).toHaveLength(1);

    const detailAfterR3 = await app.getWorkDetail(w1Id);
    expect(detailAfterR3.summary.requirementRevision).toBe(3);
    expect(detailAfterR3.summary.effectiveRequirement).toBe('ONLY_LATEST_R3_EFFECTIVE');
    expect(detailAfterR3.summary.requirementHistory.map((h) => h.revision)).toEqual([1, 2, 3]);
    expect(detailAfterR3.summary.requirementHistory[0]?.mode).toBe('create');
    expect(detailAfterR3.summary.requirementHistory[1]?.mode).toBe('supplement');
    expect(detailAfterR3.summary.requirementHistory[2]?.mode).toBe('revise');

    // Cancel #1 -> never resurrects across reopen!
    const cancelOut = JSON.parse((await app.send('CANCEL_1')).text) as {
      result: { workStatus: string };
    };
    expect(cancelOut.result.workStatus).toBe('stopped');
    await app.close();

    const reopened = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-lc', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-lc',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-lc',
        apiKey: 'k',
      },
      workerProfiles: makeProfiles(),
    });
    apps.push(reopened);

    const reopenDetail = await reopened.getWorkDetail(w1Id);
    expect(reopenDetail.summary.workStatus).toBe('stopped');
    expect(reopenDetail.result.available).toBe(false);
    expect(reopenDetail.summary.requirementHistory).toHaveLength(3);
    const resumeStopped = await reopened.send('RESUME_1');
    expect(resumeStopped.text).toContain('stopped');
  });

  it('paginates session_read(view="traces") cleanly with small traceMaxBytes and handles >20k Chinese+emoji search', async () => {
    const env = createIsolatedEnv('mb-sec-inc2-trpage-');
    cleanups.push(() => env.cleanup());

    const needle = '末尾关键词_🚀_END';
    const bigChinese = `${'中文测试段落'.repeat(4_000)}_${needle}`;
    let wid = '';
    const pages: Array<{
      traces: unknown[];
      offset: number;
      totalAvailable: number;
      hasMore: boolean;
      nextTraceOffset?: number;
    }> = [];
    let searchResJson = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-tp') {
        if (userText === 'GO_BIG') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tp_c',
              name: 'session_create',
              args: { title: 'BigZh', taskBrief: 'EMIT_BIG' },
            });
            return;
          }
          wid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['ok']);
          return;
        }
        if (userText === 'SEARCH_BIG') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'tp_s',
              name: 'session_search',
              args: { query: needle, scope: 'workers' },
            });
            return;
          }
          searchResJson = toolOutputs[0] ?? '';
          await sendWireText(ctx, api, ['ok']);
          return;
        }
        if (userText.startsWith('PAGE_TRACES:')) {
          const offset = Number(userText.slice('PAGE_TRACES:'.length));
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: `tp_r_${offset}`,
              name: 'session_read',
              args: {
                sessionId: app.secretarySessionId,
                view: 'traces',
                traceOffset: offset,
                traceLimit: 20,
                traceMaxBytes: 1500,
              },
            });
            return;
          }
          pages.push(
            JSON.parse(toolOutputs[0] ?? '{}') as {
              traces: unknown[];
              offset: number;
              totalAvailable: number;
              hasMore: boolean;
              nextTraceOffset?: number;
            }
          );
          await sendWireText(ctx, api, ['paged']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      await sendWireText(ctx, api, [bigChinese]);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-tp', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-tp',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-tp',
        apiKey: 'k',
      },
      workerProfiles: makeProfiles(),
      autoReview: false,
    });
    apps.push(app);

    await app.send('GO_BIG');
    const dl = Date.now() + 5000;
    while (Date.now() < dl) {
      const d = await app.getWorkDetail(wid);
      if (d.summary.settlement === 'settled') break;
      await new Promise((r) => setTimeout(r, 15));
    }

    await app.send('SEARCH_BIG');
    const sParsed = JSON.parse(searchResJson) as {
      totalHits: number;
      hits: Array<{ snippet: string }>;
    };
    expect(sParsed.totalHits).toBe(1);
    expect(sParsed.hits[0]?.snippet).toContain(needle);

    // Create 6 more traces and page through them with tiny 1500-byte budget
    for (let i = 0; i < 6; i += 1) {
      await app.send(`msg-${i}`);
    }

    await app.send('PAGE_TRACES:0');
    expect(pages[0]?.hasMore).toBe(true);
    expect(pages[0]?.nextTraceOffset).toBeGreaterThan(0);
    await app.send(`PAGE_TRACES:${pages[0]?.nextTraceOffset ?? 1}`);
    expect(pages[1]?.offset).toBe(pages[0]?.nextTraceOffset);
    expect(pages[1]?.traces.length).toBeGreaterThanOrEqual(1);
    expect(SECRETARY_SILENT_REPLY_TOKEN).toBe('NO_REPLY');
  });
});
