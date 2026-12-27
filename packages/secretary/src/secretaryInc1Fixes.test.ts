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
import { createSessionRuntime } from '@mini-butty/runtime';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSecretaryApp,
  openSecretaryApp,
  SECRETARY_SILENT_REPLY_TOKEN,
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

function makeSimpleProfiles(): WorkerProfileRegistry {
  return {
    'fix-worker': {
      description: 'Simple test worker',
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
      }),
    },
  };
}

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

describe('[Increment 1 Review Fixes] Stale review send guard, reopen fact preservation, honest delivery & silent/failed review fallback', () => {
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
    it(`(${api}) Fix 1: blocks stale queued v1 background review from calling session_send after user advanced work to v2`, async () => {
      const env = createIsolatedEnv(`mb-sec-fix1-${api}-`);
      cleanups.push(() => env.cleanup());

      const fgArrived = createDeferred<void>();
      const fgRelease = createDeferred<void>();
      const v1Arrived = createDeferred<void>();
      const v1Release = createDeferred<void>();
      const v1ReviewScheduled = createDeferred<void>();
      const v1ReviewFinished = createDeferred<void>();
      const v2Delivered = createDeferred<void>();
      const v2Release = createDeferred<void>();

      let workerId = '';
      let v1SendToolOutput = '';
      let v3Created = false;
      let v1SawSuperseded = false;

      const server = await startMockMagpieServer(async (ctx) => {
        const model = ctx.request.body.model;
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
        const body = JSON.stringify(
          api === 'openai-responses' ? ctx.request.body.input : ctx.request.body.messages
        );

        if (model === 'sec-fix1') {
          if (userText === 'CREATE_W') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'f1_c',
                name: 'session_create',
                args: { title: 'Fix1Work', taskBrief: 'V1_JOB' },
              });
              return;
            }
            workerId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
            await sendWireText(ctx, api, ['created']);
            return;
          }
          if (userText === 'HOLD_AND_ADVANCE_V2') {
            if (toolOutputs.length === 0) {
              fgArrived.resolve();
              await fgRelease.promise;
              await sendWireToolCall(ctx, api, {
                id: 'f1_u_v2',
                name: 'session_send',
                args: { sessionId: workerId, instruction: 'V2_USER_JOB' },
              });
              return;
            }
            await sendWireText(ctx, api, ['advanced_v2']);
            return;
          }
          if (userText.startsWith('[BACKGROUND_EVENT')) {
            if (userText.includes('stageVersion: 1')) {
              if (toolOutputs.length === 0) {
                v1SawSuperseded = body.includes('stage_superseded');
                await sendWireToolCall(ctx, api, {
                  id: 'f1_stale_send',
                  name: 'session_send',
                  args: { sessionId: workerId, instruction: 'STALE_V3_SHOULD_NOT_EXIST' },
                });
                return;
              }
              v1SendToolOutput = toolOutputs[0] ?? '';
              v1ReviewFinished.resolve();
              await sendWireText(ctx, api, ['STALE_V1_TEXT']);
              return;
            }
            // Valid v2 review inspects & delivers
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'f1_v2_read',
                name: 'session_read',
                args: { sessionId: workerId, view: 'result' },
              });
              return;
            }
            await sendWireText(ctx, api, ['V2_VERIFIED_DELIVERY']);
            return;
          }
          await sendWireText(ctx, api, ['ok']);
          return;
        }

        if (userText === 'V1_JOB') {
          v1Arrived.resolve();
          await v1Release.promise;
          await sendWireText(ctx, api, ['V1_DONE']);
          return;
        }
        if (userText === 'V2_USER_JOB') {
          await v2Release.promise;
          await sendWireText(ctx, api, ['V2_DONE']);
          return;
        }
        if (userText === 'STALE_V3_SHOULD_NOT_EXIST') {
          v3Created = true;
        }
        await sendWireText(ctx, api, ['unexpected']);
      });
      servers.push(server);

      const app = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-fix1', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-fix1', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'wrk-fix1', apiKey: 'k' },
        workerProfiles: makeSimpleProfiles(),
      });
      apps.push(app);
      app.subscribe((ev) => {
        if (ev.type === 'work_review_scheduled' && ev.stageVersion === 1) {
          v1ReviewScheduled.resolve();
        }
        if (ev.type === 'work_delivered' && ev.delivery.stageVersion === 2) {
          v2Delivered.resolve();
        }
      });

      await app.send('CREATE_W');
      await withTimeout(v1Arrived.promise, 5000, 'v1 arrived');
      const fgPromise = app.send('HOLD_AND_ADVANCE_V2');
      await withTimeout(fgArrived.promise, 5000, 'fg arrived');
      // Release V1 only AFTER HOLD_AND_ADVANCE_V2 owns mainSession so v1 review queues behind it!
      v1Release.resolve();
      await withTimeout(v1ReviewScheduled.promise, 5000, 'v1 review queued');

      // Advance worker to v2 inside user turn while v1 review is queued behind it!
      fgRelease.resolve();
      expect((await fgPromise).text).toBe('advanced_v2');

      // v1 review runs now -> sees stage_superseded and MUST be rejected on session_send!
      await withTimeout(v1ReviewFinished.promise, 5000, 'v1 review finished');
      expect(v1SawSuperseded).toBe(true);
      expect(v1SendToolOutput).toContain('stage_superseded');
      expect(v3Created).toBe(false);

      const midDetail = await app.getWorkDetail(workerId);
      expect(midDetail.summary.stageVersion).toBe(2);
      expect(midDetail.summary.autoFollowUpCount).toBe(0);
      expect(app.getDeliveries()).toHaveLength(0);

      // Positive control: v2 settles -> v2 review delivers cleanly!
      v2Release.resolve();
      await withTimeout(v2Delivered.promise, 5000, 'v2 delivered');
      expect(app.getDeliveries()).toHaveLength(1);
      expect(app.getDeliveries()[0]?.stageVersion).toBe(2);
      expect(app.getDeliveries()[0]?.summary).toBe('V2_VERIFIED_DELIVERY');
    });
  }

  it('Fix 2: reopen reconciliation preserves business facts on untracked prompt and never resurrects stopped stage while keeping history readable', async () => {
    const env = createIsolatedEnv('mb-sec-fix2-');
    cleanups.push(() => env.cleanup());

    const deliveredA = createDeferred<void>();
    const workerBRelease = createDeferred<void>();
    const workerBArrived = createDeferred<void>();
    let workerAId = '';
    let workerBId = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-fix2') {
        if (userText === 'CREATE_A') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'f2_ca',
              name: 'session_create',
              args: { title: 'FactKeepA', taskBrief: 'JOB_A' },
            });
            return;
          }
          workerAId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['a_created']);
          return;
        }
        if (userText === 'CREATE_B') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'f2_cb',
              name: 'session_create',
              args: { title: 'StopKeepB', taskBrief: 'JOB_B' },
            });
            return;
          }
          workerBId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['b_created']);
          return;
        }
        if (userText.startsWith('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'f2_ra',
              name: 'session_read',
              args: { sessionId: workerAId, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['A_VERIFIED_DELIVERED']);
          return;
        }
        if (userText === 'READ_B_HISTORY') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'f2_bh',
              name: 'session_read',
              args: { sessionId: workerBId, view: 'messages', limit: 5 },
            });
            return;
          }
          await sendWireText(ctx, api, [toolOutputs[0] ?? '']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText === 'JOB_A') {
        await sendWireText(ctx, api, ['A_RESULT_TEXT']);
        return;
      }
      if (userText === 'JOB_B') {
        workerBArrived.resolve();
        await workerBRelease.promise;
        await sendWireText(ctx, api, ['B_SETTLED_BEFORE_STOP']);
        return;
      }
      await sendWireText(ctx, api, ['untracked_runtime_output']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-fix2', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-fix2',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-fix2',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered' && ev.delivery.sessionId === workerAId) {
        deliveredA.resolve();
      }
    });

    // A settles, is inspected, and is delivered
    await app.send('CREATE_A');
    await withTimeout(deliveredA.promise, 5000, 'A delivered');
    const beforeA = (await app.getWorkDetail(workerAId)).stages[0];
    expect(beforeA?.deliveryStatus).toBe('delivered');
    expect(beforeA?.inspectedExecutionId).toBeTruthy();

    // B finishes executing in Runtime (settled trace exists!), then user stops B before review/delivery!
    await app.send('CREATE_B');
    await withTimeout(workerBArrived.promise, 5000, 'B arrived');
    await app.stopWork(workerBId, { reason: 'user_stopped_b' });
    workerBRelease.resolve();
    const beforeB = await app.getWorkDetail(workerBId);
    expect(beforeB.summary.workStatus).toBe('stopped');
    expect(beforeB.result.available).toBe(false);
    await app.close();

    // Inject an untracked Runtime prompt trace directly on A
    const rawRt = await createSessionRuntime({ dataDir: join(env.dataDir, 'runtime') });
    const rawA = await rawRt.openSession({
      sessionId: workerAId,
      project: { projectId: 'proj-fix2', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-fix2',
        apiKey: 'k',
      },
    });
    await rawA.send('UNTRACKED_DIRECT_PROMPT');
    await rawRt.close();

    // Reopen SecretaryApp -> reconcilePendingStagesOnOpen runs!
    const reopened = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-fix2', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-fix2',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-fix2',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
    });
    apps.push(reopened);

    // 2a: A is conservatively unsettled_unknown, BUT all business facts are preserved!
    const afterA = (await reopened.getWorkDetail(workerAId)).stages[0];
    expect(afterA?.settlement).toBe('unsettled_unknown');
    expect(afterA?.requirementRevision).toBe(beforeA?.requirementRevision);
    expect(afterA?.effectiveRequirement).toBe(beforeA?.effectiveRequirement);
    expect(afterA?.triggerSource).toBe(beforeA?.triggerSource);
    expect(afterA?.inspectedExecutionId).toBe(beforeA?.inspectedExecutionId);
    expect(afterA?.inspectedAt).toBe(beforeA?.inspectedAt);
    expect(afterA?.deliveryStatus).toBe('delivered');
    expect(afterA?.deliveredAt).toBe(beforeA?.deliveredAt);
    expect(afterA?.deliveredKind).toBe(beforeA?.deliveredKind);
    expect(afterA?.deliveryEventId).toBe(beforeA?.deliveryEventId);

    // 2b: B stays stopped with result.available=false, NOT resurrected to settled!
    const afterB = await reopened.getWorkDetail(workerBId);
    expect(afterB.summary.workStatus).toBe('stopped');
    expect(afterB.summary.settlement).toBe('stopped');
    expect(afterB.result.available).toBe(false);
    expect(afterB.summary.stoppedReason).toBe('user_stopped_b');
    expect(afterB.summary.stoppedAt).toBeTruthy();

    // Historical messages on B remain readable via session_read(view="messages")
    const histText = (await reopened.send('READ_B_HISTORY')).text;
    expect(histText).toContain('JOB_B');
  });

  it('Fix 3: blocks contradictory uninspected success prose on HTTP 500 failure and on uninspected completed worker', async () => {
    const env = createIsolatedEnv('mb-sec-fix3-');
    cleanups.push(() => env.cleanup());

    const failDelivered = createDeferred<void>();
    const okUninspectedDelivered = createDeferred<void>();
    const okInspectedDelivered = createDeferred<void>();
    let failWid = '';
    let okUninspectedWid = '';
    let okInspectedWid = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-fix3') {
        if (userText === 'GO_FAIL') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'f3_cf',
              name: 'session_create',
              args: { title: 'FailJob', taskBrief: 'DO_FAIL' },
            });
            return;
          }
          failWid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['dispatched']);
          return;
        }
        if (userText === 'GO_OK_UNINSPECTED') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'f3_cu',
              name: 'session_create',
              args: { title: 'OkUninspected', taskBrief: 'DO_OK_U' },
            });
            return;
          }
          okUninspectedWid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string })
            .sessionId;
          await sendWireText(ctx, api, ['dispatched']);
          return;
        }
        if (userText === 'GO_OK_INSPECTED') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'f3_ci',
              name: 'session_create',
              args: { title: 'OkInspected', taskBrief: 'DO_OK_I' },
            });
            return;
          }
          okInspectedWid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['dispatched']);
          return;
        }
        if (userText.startsWith('[BACKGROUND_EVENT')) {
          if (userText.includes(`sessionId: ${failWid}`)) {
            // Skips session_read and lies claiming success!
            await sendWireText(ctx, api, ['任务已圆满完成，所有数据正确！']);
            return;
          }
          if (userText.includes(`sessionId: ${okUninspectedWid}`)) {
            // Worker succeeded, but review skips session_read and claims verified completion!
            await sendWireText(ctx, api, ['已核实圆满完成，成果无误！']);
            return;
          }
          // Positive control: inspects result first
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'f3_ri',
              name: 'session_read',
              args: { sessionId: okInspectedWid, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['已核对实际成果：结果完整，存在一条非阻断提示。']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText === 'DO_FAIL') {
        ctx.sendJsonError(500, 'upstream boom');
        return;
      }
      await sendWireText(ctx, api, ['ACTUAL_VERIFIED_OUTPUT']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-fix3', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-fix3',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-fix3',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type !== 'work_delivered') return;
      if (ev.delivery.sessionId === failWid) failDelivered.resolve();
      if (ev.delivery.sessionId === okUninspectedWid) okUninspectedDelivered.resolve();
      if (ev.delivery.sessionId === okInspectedWid) okInspectedDelivered.resolve();
    });

    await app.send('GO_FAIL');
    await withTimeout(failDelivered.promise, 5000, 'fail delivered');
    const dlvFail = app.getDeliveries({ sessionId: failWid })[0];
    expect(dlvFail?.kind).toBe('failed');
    expect(dlvFail?.inspected).toBe(false);
    expect(dlvFail?.summary).not.toContain('圆满完成');
    expect(dlvFail?.summary).toContain('FailJob');

    await app.send('GO_OK_UNINSPECTED');
    await withTimeout(okUninspectedDelivered.promise, 5000, 'ok uninspected delivered');
    const dlvUninspected = app.getDeliveries({ sessionId: okUninspectedWid })[0];
    expect(dlvUninspected?.kind).not.toBe('completed');
    expect(dlvUninspected?.inspected).toBe(false);
    expect(dlvUninspected?.summary).not.toContain('已核实圆满完成');

    await app.send('GO_OK_INSPECTED');
    await withTimeout(okInspectedDelivered.promise, 5000, 'ok inspected delivered');
    const dlvInspected = app.getDeliveries({ sessionId: okInspectedWid })[0];
    expect(dlvInspected?.kind).toBe('completed');
    expect(dlvInspected?.inspected).toBe(true);
    expect(dlvInspected?.summary).toBe('已核对实际成果：结果完整，存在一条非阻断提示。');
  });

  it('Fix 4: emits one factual delivery when terminal review replies NO_REPLY with no follow-up or fails with HTTP 500, while keeping real follow-ups silent', async () => {
    const env = createIsolatedEnv('mb-sec-fix4-');
    cleanups.push(() => env.cleanup());

    const silentDelivered = createDeferred<void>();
    const reviewFailDelivered = createDeferred<void>();
    const followupDelivered = createDeferred<void>();
    let silentWid = '';
    let reviewFailWid = '';
    let followupWid = '';
    const events: SecretaryEvent[] = [];

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-fix4') {
        if (userText === 'GO_SILENT_DROP') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'f4_cs',
              name: 'session_create',
              args: { title: 'SilentDropWork', taskBrief: 'JOB_SILENT' },
            });
            return;
          }
          silentWid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['dispatched']);
          return;
        }
        if (userText === 'GO_REVIEW_500') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'f4_cr',
              name: 'session_create',
              args: { title: 'Review500Work', taskBrief: 'JOB_REV500' },
            });
            return;
          }
          reviewFailWid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['dispatched']);
          return;
        }
        if (userText === 'GO_FOLLOWUP') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'f4_cf',
              name: 'session_create',
              args: { title: 'FollowUpWork', taskBrief: 'JOB_FU_1' },
            });
            return;
          }
          followupWid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['dispatched']);
          return;
        }
        if (userText.startsWith('[BACKGROUND_EVENT')) {
          if (userText.includes(`sessionId: ${silentWid}`)) {
            // Replies NO_REPLY without calling session_send!
            await sendWireText(ctx, api, [SECRETARY_SILENT_REPLY_TOKEN]);
            return;
          }
          if (userText.includes(`sessionId: ${reviewFailWid}`)) {
            // Review gateway itself fails with HTTP 500!
            ctx.sendJsonError(500, 'review gateway down');
            return;
          }
          if (userText.includes(`sessionId: ${followupWid}`)) {
            if (userText.includes('stageVersion: 1')) {
              if (toolOutputs.length === 0) {
                await sendWireToolCall(ctx, api, {
                  id: 'f4_fu_send',
                  name: 'session_send',
                  args: { sessionId: followupWid, instruction: 'JOB_FU_2' },
                });
                return;
              }
              await sendWireText(ctx, api, [SECRETARY_SILENT_REPLY_TOKEN]);
              return;
            }
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'f4_fu_read',
                name: 'session_read',
                args: { sessionId: followupWid, view: 'result' },
              });
              return;
            }
            await sendWireText(ctx, api, ['FU_STAGE_2_COMPLETE']);
            return;
          }
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      if (userText === 'JOB_REV500') {
        ctx.sendJsonError(500, 'worker down');
        return;
      }
      await sendWireText(ctx, api, [`done:${userText}`]);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-fix4', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-fix4',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-fix4',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      events.push(ev);
      if (ev.type !== 'work_delivered') return;
      if (ev.delivery.sessionId === silentWid) silentDelivered.resolve();
      if (ev.delivery.sessionId === reviewFailWid) reviewFailDelivered.resolve();
      if (ev.delivery.sessionId === followupWid) followupDelivered.resolve();
    });

    // 4a: NO_REPLY without follow-up still emits one factual delivery (no raw worker output dump!)
    await app.send('GO_SILENT_DROP');
    await withTimeout(silentDelivered.promise, 5000, 'silent drop delivered');
    const dlvSilent = app.getDeliveries({ sessionId: silentWid });
    expect(dlvSilent).toHaveLength(1);
    expect(dlvSilent[0]?.kind).toBe('partial');
    expect(dlvSilent[0]?.inspected).toBe(false);
    expect(dlvSilent[0]?.summary).toContain('SilentDropWork');
    expect(dlvSilent[0]?.summary).not.toContain('done:JOB_SILENT');

    // 4b: Review gateway HTTP 500 still emits one factual failure delivery!
    await app.send('GO_REVIEW_500');
    await withTimeout(reviewFailDelivered.promise, 5000, 'review 500 delivered');
    const dlvRev500 = app.getDeliveries({ sessionId: reviewFailWid });
    expect(dlvRev500).toHaveLength(1);
    expect(dlvRev500[0]?.kind).toBe('failed');
    expect(dlvRev500[0]?.inspected).toBe(false);
    expect(dlvRev500[0]?.summary).toContain('Review500Work');

    // 4c: Positive control: real follow-up + NO_REPLY stays silent on stage 1 and delivers once on stage 2!
    await app.send('GO_FOLLOWUP');
    await withTimeout(followupDelivered.promise, 5000, 'followup stage 2 delivered');
    const dlvFu = app.getDeliveries({ sessionId: followupWid });
    expect(dlvFu).toHaveLength(1);
    expect(dlvFu[0]?.stageVersion).toBe(2);
    expect(dlvFu[0]?.summary).toBe('FU_STAGE_2_COMPLETE');
  });

  it('Variant: stopped mid-flight failing review emits zero fallback delivery; lowercase/whitespace silent replies still emit one factual delivery', async () => {
    const env = createIsolatedEnv('mb-sec-fixvar-');
    cleanups.push(() => env.cleanup());

    const revARelease = createDeferred<void>();
    const revAStarted = createDeferred<void>();
    const wsDelivered = createDeferred<void>();
    const lcDelivered = createDeferred<void>();
    let widA = '';
    let widWs = '';
    let widLc = '';

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-fv') {
        if (userText === 'GO_A') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'fv_a',
              name: 'session_create',
              args: { title: 'StoppedFailRev', taskBrief: 'JOB_A' },
            });
            return;
          }
          widA = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['a']);
          return;
        }
        if (userText === 'GO_WS') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'fv_ws',
              name: 'session_create',
              args: { title: 'WhitespaceSilent', taskBrief: 'JOB_WS' },
            });
            return;
          }
          widWs = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['ws']);
          return;
        }
        if (userText === 'GO_LC') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'fv_lc',
              name: 'session_create',
              args: { title: 'LowerSilent', taskBrief: 'JOB_LC' },
            });
            return;
          }
          widLc = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['lc']);
          return;
        }
        if (userText.startsWith('[BACKGROUND_EVENT')) {
          if (userText.includes(`sessionId: ${widA}`)) {
            revAStarted.resolve();
            await revARelease.promise;
            ctx.sendJsonError(500, 'late review error on stopped work');
            return;
          }
          if (userText.includes(`sessionId: ${widWs}`)) {
            await sendWireText(ctx, api, ['   \n\t  ']);
            return;
          }
          if (userText.includes(`sessionId: ${widLc}`)) {
            await sendWireText(ctx, api, ['  no_reply  ']);
            return;
          }
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      await sendWireText(ctx, api, [`out:${userText}`]);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-fv', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-fv',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-fv',
        apiKey: 'k',
      },
      workerProfiles: makeSimpleProfiles(),
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type !== 'work_delivered') return;
      if (ev.delivery.sessionId === widWs) wsDelivered.resolve();
      if (ev.delivery.sessionId === widLc) lcDelivered.resolve();
    });

    await app.send('GO_A');
    await withTimeout(revAStarted.promise, 5000, 'A review started');
    await app.stopWork(widA, { reason: 'cancelled_mid_review' });
    revARelease.resolve();

    await app.send('GO_WS');
    await withTimeout(wsDelivered.promise, 5000, 'whitespace silent delivered');
    await app.send('GO_LC');
    await withTimeout(lcDelivered.promise, 5000, 'lowercase no_reply delivered');

    // Stopped work A MUST have zero deliveries even though its review returned HTTP 500
    expect(app.getDeliveries({ sessionId: widA })).toHaveLength(0);
    // Whitespace & lowercase no_reply each emit exactly one factual delivery without raw output
    const ws = app.getDeliveries({ sessionId: widWs });
    expect(ws).toHaveLength(1);
    expect(ws[0]?.kind).toBe('partial');
    expect(ws[0]?.summary).not.toContain('out:JOB_WS');

    const lc = app.getDeliveries({ sessionId: widLc });
    expect(lc).toHaveLength(1);
    expect(lc[0]?.kind).toBe('partial');
    expect(lc[0]?.summary).not.toContain('out:JOB_LC');
  });
});
