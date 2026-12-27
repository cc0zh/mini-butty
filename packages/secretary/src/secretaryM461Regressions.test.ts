import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  type SecretaryApp,
  type SecretaryUserDelivery,
  type WorkerProfileRegistry,
} from './index.js';
import { SECRETARY_STORE_FILENAME, writeJsonAtomically } from './storage.js';
import type { SecretaryStoreFile } from './types.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'sec-data');
  const workspace = join(root, 'workspace');
  const docsDir = join(workspace, 'docs');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  mkdirSync(docsDir, { recursive: true });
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
    docsDir,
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

function extractWirePayloadText(ctx: MockGatewayContext, api: MagpieApi): string {
  return JSON.stringify(
    api === 'openai-responses' ? ctx.request.body.input : ctx.request.body.messages
  );
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  label: string,
  timeoutMs = 15_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('[Contract / M4.6.1] Follow-up delivery stale tracking, stage identity isolation & deterministic wakeup barriers', () => {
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
    it(`(${api}) Bug A: marks unacknowledged follow-up delivery stale across listUserDeliveries and reopen replay when upstream is revised without mutating target worker`, async () => {
      const env = createIsolatedEnv(`mb-m461-bugA-${api}-`);
      cleanups.push(() => env.cleanup());

      let wAId = '';
      let fuBId = '';
      let downstreamDelivered: SecretaryUserDelivery | undefined;
      const deliveredReady = createDeferred<void>();

      const server = await startMockMagpieServer(async (ctx) => {
        const model = ctx.request.body.model;
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
        const wirePayload = extractWirePayloadText(ctx, api);

        if (model === 'sec-a') {
          if (wirePayload.includes('[TRUSTED HOST BACKGROUND WAKEUP — NOT USER INPUT]')) {
            const bgSlice = wirePayload.slice(
              wirePayload.lastIndexOf('[TRUSTED HOST BACKGROUND WAKEUP — NOT USER INPUT]')
            );
            if (bgSlice.includes('outcome=follow_up_completed')) {
              await sendWireText(ctx, api, ['下游B已基于上游Av1完成并可交付。']);
              return;
            }
            if (bgSlice.includes('dependency_revised')) {
              await sendWireText(ctx, api, ['上游A已修订，下游安排B已标记过期阻塞。']);
              return;
            }
            if (toolOutputs.length > 0) {
              await sendWireText(ctx, api, ['silenced']);
              return;
            }
            await sendWireToolCall(ctx, api, {
              id: 'a_bg_sil',
              name: 'silence_turn',
              args: { reason: 'No user-facing delta.' },
            });
            return;
          }

          if (userText === '启动A与B') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'a_del',
                name: 'delegate_work',
                args: { title: '上游A\r\n', taskBrief: 'UPSTREAM_A_V1' },
              });
              return;
            }
            if (toolOutputs.length === 1) {
              wAId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
              await sendWireToolCall(ctx, api, {
                id: 'b_fu',
                name: 'follow_up_create',
                args: {
                  title: '下游B',
                  action: 'delegate_worker',
                  taskBrief: 'DOWNSTREAM_B_TASK',
                  dependsOn: [{ kind: 'work', sessionId: wAId }],
                },
              });
              return;
            }
            fuBId = (JSON.parse(toolOutputs[1] ?? '{}') as { followUpId: string }).followUpId;
            await sendWireText(ctx, api, ['已启动A并登记B。']);
            return;
          }

          if (userText === '修订A到v2') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'a_list',
                name: 'list_works',
                args: {},
              });
              return;
            }
            if (toolOutputs.length === 1) {
              await sendWireToolCall(ctx, api, {
                id: 'a_rev',
                name: 'revise_work',
                args: {
                  sessionId: wAId,
                  mode: 'replace',
                  instruction: '修订上游A需求到v2',
                  updatedRequirement: 'UPSTREAM_A_V2',
                },
              });
              return;
            }
            expect(toolOutputs[1]).not.toContain('INVALID_ARGS');
            await sendWireText(ctx, api, ['已将上游A修订为v2。']);
            return;
          }

          await sendWireText(ctx, api, ['ok']);
          return;
        }

        if (userText.includes('UPSTREAM_A_V1')) {
          await sendWireText(ctx, api, ['上游Av1成果']);
          return;
        }
        if (userText.includes('UPSTREAM_A_V2')) {
          await sendWireText(ctx, api, ['上游Av2新成果']);
          return;
        }
        if (userText.includes('DOWNSTREAM_B_TASK')) {
          await sendWireText(ctx, api, ['下游B基于Av1的成果']);
          return;
        }
        await sendWireText(ctx, api, ['worker ok']);
      });
      servers.push(server);

      const profiles: WorkerProfileRegistry = {
        basic: {
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      };

      const app = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-bug-a', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-a', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'worker-a', apiKey: 'k' },
        workerProfiles: profiles,
        defaultWorkerProfileRef: 'basic',
        proactiveFeedback: true,
        followUps: true,
        onUserDelivery: (delivery) => {
          if (delivery.text.includes('下游B已基于上游Av1完成')) {
            downstreamDelivered = delivery;
            deliveredReady.resolve();
          }
        },
      });
      apps.push(app);

      await app.send('启动A与B');
      await withTimeout(deliveredReady.promise, 10_000, 'downstreamDelivered');
      expect(downstreamDelivered?.hasStaleSources).toBe(false);

      const fuCompleted = await app.getFollowUp(fuBId);
      expect(fuCompleted?.status).toBe('completed');
      const wBId = fuCompleted?.targetSessionId ?? '';
      expect(wBId).toBeTruthy();

      // Revise ONLY upstream A -> v2 without touching worker B!
      await app.send('修订A到v2');

      await waitUntil(async () => {
        const fu = await app.getFollowUp(fuBId);
        return fu?.status === 'blocked' && fu.stale === true;
      }, 'fuB blocked/stale after upstream revise');

      const fuBlocked = await app.getFollowUp(fuBId);
      expect(fuBlocked?.blockedReasonCode).toBe('dependency_revised');

      const unackedLive = await app.listUserDeliveries({ unacknowledgedOnly: true });
      const liveBDelivery = unackedLive.find(
        (d) => d.userDeliveryId === downstreamDelivered?.userDeliveryId
      );
      expect(liveBDelivery).toBeDefined();
      expect(liveBDelivery?.hasStaleSources).toBe(true);
      expect(liveBDelivery?.staleSourceSessionIds).toContain(wBId);

      // Close and reopen -> replayUnacknowledgedDeliveries must still flag stale source!
      await app.close();

      const replayed: SecretaryUserDelivery[] = [];
      const reopened = await openSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-bug-a', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-a', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'worker-a', apiKey: 'k' },
        workerProfiles: profiles,
        defaultWorkerProfileRef: 'basic',
        proactiveFeedback: true,
        followUps: true,
        onUserDelivery: (d) => {
          replayed.push(d);
        },
      });
      apps.push(reopened);

      await reopened.replayUnacknowledgedDeliveries();
      const replayedB = replayed.find(
        (d) => d.userDeliveryId === downstreamDelivered?.userDeliveryId
      );
      expect(replayedB).toBeDefined();
      expect(replayedB?.hasStaleSources).toBe(true);
      expect(replayedB?.staleSourceSessionIds).toContain(wBId);
    });

    it(`(${api}) Bug B: in-place follow_up_update v2 on continue_worker keeps worker requirementVersion=1 fresh, deduplicates ordinary report, and preserves valid sibling`, async () => {
      const env = createIsolatedEnv(`mb-m461-bugB-${api}-`);
      cleanups.push(() => env.cleanup());

      let uId = '';
      let wId = '';
      let sId = '';
      let fuId = '';
      let appB: SecretaryApp | undefined;
      const uRelease = createDeferred<void>();
      const sRelease = createDeferred<void>();
      const wInitialDelivered = createDeferred<SecretaryUserDelivery>();
      const finalComboDelivered = createDeferred<SecretaryUserDelivery>();

      const server = await startMockMagpieServer(async (ctx) => {
        const model = ctx.request.body.model;
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
        const wirePayload = extractWirePayloadText(ctx, api);

        if (model === 'sec-b') {
          if (wirePayload.includes('[TRUSTED HOST BACKGROUND WAKEUP — NOT USER INPUT]')) {
            const bgSlice = wirePayload.slice(
              wirePayload.lastIndexOf('[TRUSTED HOST BACKGROUND WAKEUP — NOT USER INPUT]')
            );
            if (bgSlice.includes('outcome=follow_up_completed')) {
              await sendWireText(ctx, api, ['续办安排与兄弟任务均已完成汇总。']);
              return;
            }
            if (bgSlice.includes('目标W阶段1') || bgSlice.includes('W_STAGE1_OUT')) {
              await sendWireText(ctx, api, ['目标W初版已完成。']);
              return;
            }
            await sendWireText(ctx, api, ['后台阶段汇报完成。']);
            return;
          }

          if (userText === '准备B场景') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'b_u',
                name: 'delegate_work',
                args: { title: '前置U', taskBrief: 'UPSTREAM_U_TASK' },
              });
              return;
            }
            if (toolOutputs.length === 1) {
              uId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
              await sendWireToolCall(ctx, api, {
                id: 'b_w',
                name: 'delegate_work',
                args: { title: '目标W', taskBrief: 'TARGET_W_STAGE1' },
              });
              return;
            }
            if (toolOutputs.length === 2) {
              wId = (JSON.parse(toolOutputs[1] ?? '{}') as { sessionId: string }).sessionId;
              await sendWireToolCall(ctx, api, {
                id: 'b_s',
                name: 'delegate_work',
                args: { title: '兄弟S', taskBrief: 'SIBLING_S_TASK' },
              });
              return;
            }
            if (toolOutputs.length === 3) {
              sId = (JSON.parse(toolOutputs[2] ?? '{}') as { sessionId: string }).sessionId;
              await sendWireToolCall(ctx, api, {
                id: 'b_fu',
                name: 'follow_up_create',
                args: {
                  title: '续办W安排',
                  action: 'continue_worker',
                  targetSessionId: wId,
                  taskBrief: 'CONTINUE_W_V1',
                  dependsOn: [{ kind: 'work', sessionId: uId }],
                },
              });
              return;
            }
            fuId = (JSON.parse(toolOutputs[3] ?? '{}') as { followUpId: string }).followUpId;
            await sendWireText(ctx, api, ['已就绪B场景。']);
            return;
          }

          if (userText === '原地更新安排到v2') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'b_fulist',
                name: 'follow_up_list',
                args: {},
              });
              return;
            }
            if (toolOutputs.length === 1) {
              await sendWireToolCall(ctx, api, {
                id: 'b_fuupd',
                name: 'follow_up_update',
                args: {
                  followUpId: fuId,
                  expectedVersion: 1,
                  taskBrief: 'CONTINUE_W_V2_中文\r\n继续收尾',
                },
              });
              return;
            }
            await sendWireText(ctx, api, ['安排已原地升级到v2。']);
            return;
          }

          if (userText === '合批屏障') {
            sRelease.resolve();
            uRelease.resolve();
            await waitUntil(async () => {
              if (!appB) return false;
              const ov = await appB.getFeedbackOverview();
              return (
                ov.pendingFeedbacks.some((f) => f.followUpId === fuId && f.status === 'pending') &&
                ov.pendingFeedbacks.some((f) => f.sourceSessionId === sId && f.status === 'pending')
              );
            }, 'both fu and sibling pending before wakeup');
            await sendWireText(ctx, api, ['已合批。']);
            return;
          }

          await sendWireText(ctx, api, ['ok']);
          return;
        }

        if (userText.includes('UPSTREAM_U_TASK')) {
          await withTimeout(uRelease.promise, 10_000, 'uRelease');
          await sendWireText(ctx, api, ['前置U完成']);
          return;
        }
        if (userText.includes('SIBLING_S_TASK')) {
          await withTimeout(sRelease.promise, 10_000, 'sRelease');
          await sendWireText(ctx, api, ['兄弟S完成']);
          return;
        }
        if (userText.includes('CONTINUE_W_V2_中文')) {
          await sendWireText(ctx, api, ['目标W阶段2续办完成']);
          return;
        }
        if (userText.includes('TARGET_W_STAGE1')) {
          await sendWireText(ctx, api, ['W_STAGE1_OUT']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
      });
      servers.push(server);

      const profiles: WorkerProfileRegistry = {
        basic: {
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      };

      const app = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-bug-b', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-b', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'worker-b', apiKey: 'k' },
        workerProfiles: profiles,
        defaultWorkerProfileRef: 'basic',
        proactiveFeedback: true,
        followUps: true,
        onUserDelivery: (delivery) => {
          if (delivery.text.includes('目标W初版已完成')) {
            wInitialDelivered.resolve(delivery);
          } else if (delivery.text.includes('续办安排与兄弟任务均已完成汇总')) {
            finalComboDelivered.resolve(delivery);
          }
        },
      });
      appB = app;
      apps.push(app);

      await app.send('准备B场景');
      const dInit = await withTimeout(wInitialDelivered.promise, 10_000, 'wInitialDelivered');
      await app.acknowledgeUserDelivery(dInit.userDeliveryId);

      // Update continue_worker follow-up in-place to version=2 (worker W stays at requirementVersion=1).
      await app.send('原地更新安排到v2');
      const fuV2 = await app.getFollowUp(fuId);
      expect(fuV2?.version).toBe(2);

      // Release upstream U and independent sibling S while foreground barrier holds background wakeup so both batch together!
      await app.send('合批屏障');

      const delivery = await withTimeout(
        finalComboDelivered.promise,
        10_000,
        'finalComboDelivered'
      );
      expect(delivery.hasStaleSources).toBe(false);
      expect(delivery.staleSourceSessionIds).toEqual([]);

      const wRefs = delivery.sourceRefs.filter((r) => r.sessionId === wId);
      expect(wRefs).toHaveLength(1);
      expect(wRefs[0]?.followUpId).toBe(fuId);
      expect(wRefs[0]?.followUpVersion).toBe(2);
      expect(wRefs[0]?.requirementVersion).toBe(1);
      expect(wRefs[0]?.stageVersion).toBe(2);
      expect(delivery.sourceRefs.some((r) => r.sessionId === sId)).toBe(true);

      // Also verify listUserDeliveries and reopen replay preserve hasStaleSources=false!
      const listed = await app.listUserDeliveries({ unacknowledgedOnly: true });
      const liveCombo = listed.find((d) => d.userDeliveryId === delivery.userDeliveryId);
      expect(liveCombo?.hasStaleSources).toBe(false);
      expect(liveCombo?.staleSourceSessionIds).toEqual([]);

      await app.close();

      const replayed: SecretaryUserDelivery[] = [];
      const reopened = await openSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-bug-b', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-b', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'worker-b', apiKey: 'k' },
        workerProfiles: profiles,
        defaultWorkerProfileRef: 'basic',
        proactiveFeedback: true,
        followUps: true,
        onUserDelivery: (d) => {
          replayed.push(d);
        },
      });
      apps.push(reopened);

      await reopened.replayUnacknowledgedDeliveries();
      const replayedCombo = replayed.find((d) => d.userDeliveryId === delivery.userDeliveryId);
      expect(replayedCombo?.hasStaleSources).toBe(false);
      expect(replayedCombo?.staleSourceSessionIds).toEqual([]);
    });

    it(`(${api}) Bug C (live): isolates in-flight stale follow-up stage across barrier settlement, rebind, cancel, dependency checks, while allowing later ordinary work`, {
      timeout: 25_000,
    }, async () => {
      const env = createIsolatedEnv(`mb-m461-bugC-live-${api}-`);
      cleanups.push(() => env.cleanup());

      let wAId = '';
      let wIndId = '';
      let fuBId = '';
      let fuChainCId = '';
      let fuTryOldBId = '';
      let fuRevCancelId = '';
      const aV2Release = createDeferred<void>();
      const bV1Entered = createDeferred<void>();
      const bV1Release = createDeferred<void>();
      const deliveredRecords: SecretaryUserDelivery[] = [];

      const server = await startMockMagpieServer(async (ctx) => {
        const model = ctx.request.body.model;
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
        const wirePayload = extractWirePayloadText(ctx, api);

        if (model === 'sec-c') {
          if (wirePayload.includes('[TRUSTED HOST BACKGROUND WAKEUP — NOT USER INPUT]')) {
            const bgSlice = wirePayload.slice(
              wirePayload.lastIndexOf('[TRUSTED HOST BACKGROUND WAKEUP — NOT USER INPUT]')
            );
            if (bgSlice.includes('STALE_WB_V1_OUTPUT_DO_NOT_USE')) {
              await sendWireText(ctx, api, ['错误交付：STALE_WB_V1_OUTPUT_DO_NOT_USE']);
              return;
            }
            if (bgSlice.includes('LEGIT_ORDINARY_OUTPUT')) {
              await sendWireText(ctx, api, ['合法后续普通工作完成：LEGIT_ORDINARY_OUTPUT']);
              return;
            }
            if (
              bgSlice.includes('FRESH_WB_V2_OUTPUT') ||
              bgSlice.includes('outcome=follow_up_completed')
            ) {
              await sendWireText(ctx, api, ['重绑v2后成果已正常完成：FRESH_WB_V2_OUTPUT']);
              return;
            }
            if (bgSlice.includes('dependency_revised')) {
              await sendWireText(ctx, api, ['通知：上游A已修订，旧下游安排已阻塞隔离。']);
              return;
            }
            if (bgSlice.includes('IND_VALID_OUT')) {
              await sendWireText(ctx, api, ['独立工作成果：IND_VALID_OUT']);
              return;
            }
            if (toolOutputs.length > 0) {
              await sendWireText(ctx, api, ['silenced']);
              return;
            }
            await sendWireToolCall(ctx, api, {
              id: 'c_sil',
              name: 'silence_turn',
              args: { reason: 'Intermediate state handled.' },
            });
            return;
          }

          if (userText === '启动C场景') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'c_da',
                name: 'delegate_work',
                args: { title: '上游A', taskBrief: 'TASK_A_V1' },
              });
              return;
            }
            if (toolOutputs.length === 1) {
              wAId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
              await sendWireToolCall(ctx, api, {
                id: 'c_dind',
                name: 'delegate_work',
                args: { title: '独立工作', taskBrief: 'IND_WORK_TASK' },
              });
              return;
            }
            if (toolOutputs.length === 2) {
              wIndId = (JSON.parse(toolOutputs[1] ?? '{}') as { sessionId: string }).sessionId;
              await sendWireToolCall(ctx, api, {
                id: 'c_fub',
                name: 'follow_up_create',
                args: {
                  title: '下游B\u200b',
                  action: 'delegate_worker',
                  useGoal: true,
                  taskBrief: 'DOWNSTREAM_B_TASK',
                  dependsOn: [{ kind: 'work', sessionId: wAId }],
                },
              });
              return;
            }
            if (toolOutputs.length === 3) {
              fuBId = (JSON.parse(toolOutputs[2] ?? '{}') as { followUpId: string }).followUpId;
              await sendWireToolCall(ctx, api, {
                id: 'c_fuc',
                name: 'follow_up_create',
                args: {
                  title: '后续C',
                  action: 'delegate_worker',
                  taskBrief: 'CHAIN_C_AFTER_B',
                  dependsOn: [{ kind: 'follow_up', followUpId: fuBId }],
                },
              });
              return;
            }
            fuChainCId = (JSON.parse(toolOutputs[3] ?? '{}') as { followUpId: string }).followUpId;
            await sendWireText(ctx, api, ['C场景已建立。']);
            return;
          }

          if (userText === '修订A到v2并等待') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'c_lw',
                name: 'list_works',
                args: {},
              });
              return;
            }
            if (toolOutputs.length === 1) {
              await sendWireToolCall(ctx, api, {
                id: 'c_reva',
                name: 'revise_work',
                args: {
                  sessionId: wAId,
                  mode: 'replace',
                  instruction: '修订上游A需求到v2',
                  updatedRequirement: 'TASK_A_V2',
                },
              });
              return;
            }
            expect(toolOutputs[1]).not.toContain('INVALID_ARGS');
            await sendWireText(ctx, api, ['已修订A到v2。']);
            return;
          }

          if (userText.startsWith('尝试依赖旧B:')) {
            const targetBId = userText.slice('尝试依赖旧B:'.length);
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'c_tryold',
                name: 'follow_up_create',
                args: {
                  title: '禁止消费旧B',
                  taskBrief: 'CONSUME_OLD_B',
                  dependsOn: [{ kind: 'work', sessionId: targetBId }],
                },
              });
              return;
            }
            fuTryOldBId = (JSON.parse(toolOutputs[0] ?? '{}') as { followUpId: string }).followUpId;
            await sendWireText(ctx, api, ['已登记尝试。']);
            return;
          }

          if (userText === '重绑B到v2') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'c_fl',
                name: 'follow_up_list',
                args: {},
              });
              return;
            }
            if (toolOutputs.length === 1) {
              await sendWireToolCall(ctx, api, {
                id: 'c_rebind',
                name: 'follow_up_update',
                args: {
                  followUpId: fuBId,
                  expectedVersion: 1,
                  rebindDependencies: true,
                  taskBrief: 'FRESH_B_V2_TASK',
                },
              });
              return;
            }
            await sendWireText(ctx, api, ['已重绑B到v2。']);
            return;
          }

          if (userText.startsWith('继续普通工作B:')) {
            const targetBId = userText.slice('继续普通工作B:'.length);
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'c_lw2',
                name: 'list_works',
                args: {},
              });
              return;
            }
            if (toolOutputs.length === 1) {
              await sendWireToolCall(ctx, api, {
                id: 'c_contb',
                name: 'continue_work',
                args: {
                  sessionId: targetBId,
                  instruction: 'LEGIT_ORDINARY_WORK',
                },
              });
              return;
            }
            await sendWireText(ctx, api, ['已继续普通工作B。']);
            return;
          }

          if (userText === '登记并取消复核独立工作') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'c_revfu',
                name: 'follow_up_create',
                args: {
                  title: '复核独立工作',
                  action: 'review_work',
                  targetSessionId: wIndId,
                  review: { reviewerProfileRef: 'basic', criteria: 'CHECK_IND' },
                },
              });
              return;
            }
            if (toolOutputs.length === 1) {
              fuRevCancelId = (JSON.parse(toolOutputs[0] ?? '{}') as { followUpId: string })
                .followUpId;
              await sendWireToolCall(ctx, api, {
                id: 'c_fl_rev',
                name: 'follow_up_list',
                args: {},
              });
              return;
            }
            if (toolOutputs.length === 2) {
              await sendWireToolCall(ctx, api, {
                id: 'c_can_rev',
                name: 'follow_up_cancel',
                args: { followUpId: fuRevCancelId, reason: '暂不复核' },
              });
              return;
            }
            await sendWireText(ctx, api, ['已取消复核安排。']);
            return;
          }

          await sendWireText(ctx, api, ['ok']);
          return;
        }

        // Workers
        if (userText.includes('TASK_A_V1')) {
          await sendWireText(ctx, api, ['A_V1_DONE']);
          return;
        }
        if (userText.includes('TASK_A_V2')) {
          await withTimeout(aV2Release.promise, 10_000, 'aV2Release');
          await sendWireText(ctx, api, ['A_V2_DONE']);
          return;
        }
        if (userText.includes('DOWNSTREAM_B_TASK')) {
          if (toolOutputs.length === 0) {
            bV1Entered.resolve();
            await withTimeout(bV1Release.promise, 10_000, 'bV1Release');
            await sendWireToolCall(ctx, api, {
              id: 'wb_goal_done',
              name: 'goal_complete',
              args: { summary: 'STALE_WB_V1_OUTPUT_DO_NOT_USE' },
            });
            return;
          }
          await sendWireText(ctx, api, ['STALE_WB_V1_OUTPUT_DO_NOT_USE']);
          return;
        }
        if (userText.includes('FRESH_B_V2_TASK')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'wb_v2_done',
              name: 'goal_complete',
              args: { summary: 'FRESH_WB_V2_OUTPUT' },
            });
            return;
          }
          await sendWireText(ctx, api, ['FRESH_WB_V2_OUTPUT']);
          return;
        }
        if (userText.includes('LEGIT_ORDINARY_WORK')) {
          await sendWireText(ctx, api, ['LEGIT_ORDINARY_OUTPUT']);
          return;
        }
        if (userText.includes('IND_WORK_TASK')) {
          await sendWireText(ctx, api, ['IND_VALID_OUT']);
          return;
        }
        await sendWireText(ctx, api, [`UNEXPECTED:${userText.slice(0, 30)}`]);
      });
      servers.push(server);

      const profiles: WorkerProfileRegistry = {
        basic: {
          goalDeclarationTools: true,
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      };

      const app = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-bug-c', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-c', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'worker-c', apiKey: 'k' },
        workerProfiles: profiles,
        defaultWorkerProfileRef: 'basic',
        proactiveFeedback: true,
        followUps: true,
        onUserDelivery: (d) => {
          deliveredRecords.push(d);
        },
      });
      apps.push(app);

      await app.send('启动C场景');
      await withTimeout(bV1Entered.promise, 10_000, 'bV1Entered');

      const fuBDispatched = await app.getFollowUp(fuBId);
      const wBId = fuBDispatched?.targetSessionId ?? '';
      expect(wBId).toBeTruthy();

      // Revise upstream A -> v2 WHILE downstream W_B is blocked at the gateway barrier!
      await app.send('修订A到v2并等待');
      await waitUntil(async () => {
        const fb = await app.getFollowUp(fuBId);
        const fc = await app.getFollowUp(fuChainCId);
        return fb?.status === 'blocked' && fb.stale === true && fc?.status === 'blocked';
      }, 'fuB and fuChainC marked blocked/stale');

      // Now release W_B stage 1 at the gateway barrier -> settles cleanly as stale v1 run!
      bV1Release.resolve();
      await waitUntil(async () => {
        const detail = await app.getWorkDetail(wBId);
        return detail.stages[0]?.settlement === 'settled';
      }, 'wB stage 1 settled');
      await app.triggerBackgroundProcessing();
      await waitUntil(async () => {
        const ov = await app.getFeedbackOverview();
        return ov.pendingFeedbacks.every(
          (f) => f.status !== 'pending' && f.status !== 'processing'
        );
      }, 'background queue settled after stale wB');

      // 1. Stale stage 1 MUST NOT trigger an ordinary completed delivery or masquerade as available!
      expect(deliveredRecords.some((d) => d.text.includes('STALE_WB_V1_OUTPUT_DO_NOT_USE'))).toBe(
        false
      );
      const staleDetail = await app.getWorkDetail(wBId);
      expect(staleDetail.result.available).toBe(false);
      expect(staleDetail.result.verificationStatus).toBe('stale_requirement');

      // 2. Controlled historical inspection via readWorkProcess MUST still preserve raw history!
      const processView = await app.readWorkProcess(wBId);
      expect(
        processView.page.items.some((m) => m.text.includes('STALE_WB_V1_OUTPUT_DO_NOT_USE'))
      ).toBe(true);

      // 3. New follow-up attempting to depend on stale W_B MUST NOT treat it as satisfied!
      await app.send(`尝试依赖旧B:${wBId}`);
      await waitUntil(async () => {
        const fu = await app.getFollowUp(fuTryOldBId);
        return fu?.status === 'waiting' || fu?.status === 'blocked';
      }, 'fuTryOldB remains unsatisfied');
      const fuTryOldB = await app.getFollowUp(fuTryOldBId);
      expect(fuTryOldB?.status).not.toBe('completed');
      expect(fuTryOldB?.status).not.toBe('dispatched');

      // 4. Rebind fuB -> v2 BEFORE releasing A_v2: old W_B stage 1 must NOT resurrect!
      await app.send('重绑B到v2');
      const staleAfterRebind = await app.getWorkDetail(wBId);
      expect(staleAfterRebind.result.available).toBe(false);
      expect(staleAfterRebind.result.verificationStatus).toBe('stale_requirement');

      aV2Release.resolve();
      await waitUntil(async () => {
        const fu = await app.getFollowUp(fuBId);
        return fu?.status === 'completed';
      }, 'rebound fuB completed on A v2');
      expect(deliveredRecords.some((d) => d.text.includes('STALE_WB_V1_OUTPUT_DO_NOT_USE'))).toBe(
        false
      );

      // 5. Subsequent legitimate ordinary work on W_B MUST NOT be swallowed!
      await app.send(`继续普通工作B:${wBId}`);
      await waitUntil(async () => {
        const d = await app.getWorkDetail(wBId);
        return d.stages.length >= 2 && d.stages[1]?.settlement === 'settled';
      }, 'wB ordinary stage 2 settled');
      const legitDetail = await app.getWorkDetail(wBId);
      expect(legitDetail.result.available).toBe(true);
      expect(
        legitDetail.result.messages.some((m) => m.text.includes('LEGIT_ORDINARY_OUTPUT'))
      ).toBe(true);
      await waitUntil(
        () => deliveredRecords.some((d) => d.text.includes('LEGIT_ORDINARY_OUTPUT')),
        'ordinary follow-on work delivered to user'
      );

      // 6. Cancelling review_work on independent worker MUST preserve independent deliverable!
      await app.send('登记并取消复核独立工作');
      const indDetail = await app.getWorkDetail(wIndId);
      expect(indDetail.result.available).toBe(true);
      expect(indDetail.result.messages.some((m) => m.text.includes('IND_VALID_OUT'))).toBe(true);
    });

    it(`(${api}) Bug C (reopen): preserves stale follow-up stage isolation across restart and un-stamped legacy records`, async () => {
      const env = createIsolatedEnv(`mb-m461-bugC-reopen-${api}-`);
      cleanups.push(() => env.cleanup());

      let wAId = '';
      let fuBId = '';
      const bBarrier = createDeferred<void>();
      const bSettledDone = createDeferred<void>();

      const server = await startMockMagpieServer(async (ctx) => {
        const model = ctx.request.body.model;
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
        const wirePayload = extractWirePayloadText(ctx, api);

        if (model === 'sec-cr') {
          if (wirePayload.includes('[TRUSTED HOST BACKGROUND WAKEUP — NOT USER INPUT]')) {
            await sendWireText(ctx, api, ['DELIVERY_TEXT_SHOULD_NOT_BE_OLD_WB']);
            return;
          }
          if (userText === '建立重启C场景') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'cr_da',
                name: 'delegate_work',
                args: { title: '上游A', taskBrief: 'CR_A_V1' },
              });
              return;
            }
            if (toolOutputs.length === 1) {
              wAId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
              await sendWireToolCall(ctx, api, {
                id: 'cr_fub',
                name: 'follow_up_create',
                args: {
                  title: '下游B',
                  action: 'delegate_worker',
                  taskBrief: 'CR_B_TASK',
                  dependsOn: [{ kind: 'work', sessionId: wAId }],
                },
              });
              return;
            }
            fuBId = (JSON.parse(toolOutputs[1] ?? '{}') as { followUpId: string }).followUpId;
            await sendWireText(ctx, api, ['ok']);
            return;
          }
          await sendWireText(ctx, api, ['ok']);
          return;
        }

        if (userText.includes('CR_A_V1')) {
          await sendWireText(ctx, api, ['RESULT_CR_ONE']);
          return;
        }
        if (userText.includes('CR_B_TASK')) {
          await withTimeout(bBarrier.promise, 10_000, 'bBarrier');
          await sendWireText(ctx, api, ['STALE_CR_B_OUTPUT']);
          bSettledDone.resolve();
          return;
        }
        await sendWireText(ctx, api, ['ok']);
      });
      servers.push(server);

      const profiles: WorkerProfileRegistry = {
        basic: {
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      };

      const app = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-bug-c-reopen', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-cr', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'worker-cr', apiKey: 'k' },
        workerProfiles: profiles,
        defaultWorkerProfileRef: 'basic',
        proactiveFeedback: true,
        followUps: true,
      });
      apps.push(app);

      await app.send('建立重启C场景');
      await waitUntil(async () => {
        const fu = await app.getFollowUp(fuBId);
        return fu?.status === 'dispatched';
      }, 'fuB dispatched');
      const wBId = (await app.getFollowUp(fuBId))?.targetSessionId ?? '';

      bBarrier.resolve();
      await withTimeout(bSettledDone.promise, 10_000, 'bSettledDone');
      await waitUntil(async () => {
        const d = await app.getWorkDetail(wBId);
        return d.stages[0]?.settlement === 'settled';
      }, 'wB settled before close');
      await app.close();

      // Simulate legacy on-disk store where fuB is blocked+stale(dependency_revised),
      // pendingFeedbacks is cleared (crash before report backfill), and wB stage 1 lacks invalidatedReasonCode.
      const storePath = join(env.dataDir, SECRETARY_STORE_FILENAME);
      const raw = JSON.parse(readFileSync(storePath, 'utf8')) as SecretaryStoreFile;
      const now = new Date().toISOString();
      const wBRecord = raw.workers[wBId];
      if (!wBRecord) {
        throw new Error(`Expected worker ${wBId} in secretary.json`);
      }
      const patchedStages = wBRecord.stages.map((s) => {
        const copy = { ...s };
        delete (copy as { invalidatedReasonCode?: string }).invalidatedReasonCode;
        delete (copy as { invalidatedReason?: string }).invalidatedReason;
        delete (copy as { invalidatedByFollowUpId?: string }).invalidatedByFollowUpId;
        delete (copy as { invalidatedByFollowUpVersion?: number }).invalidatedByFollowUpVersion;
        delete (copy as { invalidatedAt?: string }).invalidatedAt;
        return copy;
      });
      const updatedStore: SecretaryStoreFile = {
        ...raw,
        pendingFeedbacks: [],
        workers: {
          ...raw.workers,
          [wBId]: {
            ...wBRecord,
            stages: patchedStages,
          },
        },
        ...(raw.followUps !== undefined
          ? {
              followUps: raw.followUps.map((f) =>
                f.followUpId === fuBId
                  ? {
                      ...f,
                      status: 'blocked' as const,
                      stale: true,
                      blockedReasonCode: 'dependency_revised',
                      blockedReason: 'Upstream revised.',
                      updatedAt: now,
                    }
                  : f
              ),
            }
          : {}),
      };
      writeJsonAtomically(storePath, updatedStore);

      const reopenDeliveries: SecretaryUserDelivery[] = [];
      const reopened = await openSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-bug-c-reopen', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-cr', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'worker-cr', apiKey: 'k' },
        workerProfiles: profiles,
        defaultWorkerProfileRef: 'basic',
        proactiveFeedback: true,
        followUps: true,
        onUserDelivery: (d) => {
          reopenDeliveries.push(d);
        },
      });
      apps.push(reopened);

      await reopened.triggerBackgroundProcessing();
      const overview = await reopened.getFeedbackOverview();
      expect(
        overview.pendingFeedbacks.some((fb) => fb.kind === 'report' && fb.sourceSessionId === wBId)
      ).toBe(false);
      expect(
        reopenDeliveries.some((d) =>
          d.sourceRefs.some((r) => r.sessionId === wBId && !r.followUpId)
        )
      ).toBe(false);
      const detail = await reopened.getWorkDetail(wBId);
      expect(detail.result.available).toBe(false);
      expect(detail.result.verificationStatus).toBe('stale_requirement');
    });

    it(`(${api}) Bug D: deterministic early intermediate wakeup overlapping foreground chat never masquerades as final plan delivery`, async () => {
      const env = createIsolatedEnv(`mb-m461-bugD-${api}-`);
      cleanups.push(() => env.cleanup());

      let hzSessionId = '';
      let shSessionId = '';
      let gapFollowUpId = '';
      let planFollowUpId = '';
      let capturedGapBrief = '';
      let capturedPlanBrief = '';
      let capturedEarlyNegativeControlGapBrief = '';
      let earlyMockWouldLie = false;

      let app: SecretaryApp | undefined;
      const earlyWakeupFinished = createDeferred<void>();
      const hzRelease = createDeferred<void>();
      const finalDelivered = createDeferred<SecretaryUserDelivery>();

      const server = await startMockMagpieServer(async (ctx) => {
        const model = ctx.request.body.model;
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
        const wirePayload = extractWirePayloadText(ctx, api);

        if (model === 'sec-d') {
          if (wirePayload.includes('[TRUSTED HOST BACKGROUND WAKEUP — NOT USER INPUT]')) {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'd_bg_list',
                name: 'follow_up_list',
                args: {},
              });
              return;
            }
            const parsed = JSON.parse(toolOutputs[0] ?? '{}') as {
              items?: Array<{ followUpId: string; status: string; targetSessionId?: string }>;
            };
            const planItem = parsed.items?.find((i) => i.followUpId === planFollowUpId);
            if (planItem?.status === 'completed' && planItem.targetSessionId) {
              if (toolOutputs.length === 1) {
                await sendWireToolCall(ctx, api, {
                  id: 'd_bg_read',
                  name: 'read_work_result',
                  args: { sessionId: planItem.targetSessionId },
                });
                return;
              }
              await sendWireText(ctx, api, [
                '终态交付：已完成杭州与上海调研、差距分析及三个月学习计划。',
              ]);
              return;
            }

            // Record negative-control condition: old L175-186 skipped read_work_result & emitted final text when !planItem?.targetSessionId!
            if (!planItem?.targetSessionId) {
              earlyMockWouldLie = true;
              capturedEarlyNegativeControlGapBrief = capturedGapBrief;
            }
            // Fixed intermediate report overlaps keyword ("三个月学习计划") without claiming plan completion!
            earlyWakeupFinished.resolve();
            await sendWireText(ctx, api, [
              '阶段中间汇报：上海AI岗位调研已先完成，后续三个月学习计划仍在等待杭州调研汇聚。',
            ]);
            return;
          }

          if (userText.includes('调研杭州和上海的 AI 岗位')) {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'd_hz',
                name: 'delegate_work',
                args: { title: '杭州AI岗位', taskBrief: 'HZ_TASK' },
              });
              return;
            }
            if (toolOutputs.length === 1) {
              hzSessionId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
              await sendWireToolCall(ctx, api, {
                id: 'd_sh',
                name: 'delegate_work',
                args: { title: '上海AI岗位', taskBrief: 'SH_TASK' },
              });
              return;
            }
            if (toolOutputs.length === 2) {
              shSessionId = (JSON.parse(toolOutputs[1] ?? '{}') as { sessionId: string }).sessionId;
              // Deterministically force Shanghai to finish and enqueue report BEFORE follow_up_create(gap) runs!
              await waitUntil(async () => {
                if (!app) return false;
                const ov = await app.getFeedbackOverview();
                return ov.pendingFeedbacks.some(
                  (fb) => fb.kind === 'report' && fb.sourceSessionId === shSessionId
                );
              }, 'sh report feedback enqueued before gap follow_up_create');
              await sendWireToolCall(ctx, api, {
                id: 'd_gap',
                name: 'follow_up_create',
                args: {
                  title: '差距分析',
                  action: 'delegate_worker',
                  taskBrief: 'GAP_ANALYSIS_TASK',
                  dependsOn: [
                    { kind: 'work', sessionId: hzSessionId },
                    { kind: 'work', sessionId: shSessionId },
                  ],
                },
              });
              return;
            }
            if (toolOutputs.length === 3) {
              gapFollowUpId = (JSON.parse(toolOutputs[2] ?? '{}') as { followUpId: string })
                .followUpId;
              await sendWireToolCall(ctx, api, {
                id: 'd_plan',
                name: 'follow_up_create',
                args: {
                  title: '制定三个月学习计划',
                  action: 'delegate_worker',
                  taskBrief: 'STUDY_PLAN_TASK',
                  dependsOn: [{ kind: 'follow_up', followUpId: gapFollowUpId }],
                },
              });
              return;
            }
            planFollowUpId = (JSON.parse(toolOutputs[3] ?? '{}') as { followUpId: string })
              .followUpId;
            await sendWireText(ctx, api, ['已并行派发调研并登记后续计划。']);
            return;
          }

          if (userText.includes('先聊个问题')) {
            await sendWireText(ctx, api, ['计划包含岗位能力矩阵与三个月路线，仍在推进。']);
            return;
          }
          await sendWireText(ctx, api, ['ok']);
          return;
        }

        if (userText.includes('HZ_TASK')) {
          await withTimeout(hzRelease.promise, 10_000, 'hzRelease');
          await sendWireText(ctx, api, ['杭州AI岗位：Agent编排']);
          return;
        }
        if (userText.includes('SH_TASK')) {
          await sendWireText(ctx, api, ['上海AI岗位：流式网关']);
          return;
        }
        if (userText.includes('GAP_ANALYSIS_TASK')) {
          capturedGapBrief = userText;
          await sendWireText(ctx, api, ['差距分析：补齐RAG评估']);
          return;
        }
        if (userText.includes('STUDY_PLAN_TASK')) {
          capturedPlanBrief = userText;
          await sendWireText(ctx, api, ['三个月学习计划完成']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
      });
      servers.push(server);

      const profiles: WorkerProfileRegistry = {
        basic: {
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      };

      const deliveries: SecretaryUserDelivery[] = [];
      app = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-bug-d', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-d', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'worker-d', apiKey: 'k' },
        workerProfiles: profiles,
        defaultWorkerProfileRef: 'basic',
        proactiveFeedback: true,
        followUps: true,
        onUserDelivery: (delivery) => {
          deliveries.push(delivery);
          // Match strictly by exact followUpId + outcome + dispatched target sessionId, NEVER text keyword!
          if (
            delivery.sourceRefs.some(
              (r) =>
                r.followUpId === planFollowUpId &&
                r.followUpOutcome === 'follow_up_completed' &&
                r.sessionId !== undefined
            )
          ) {
            finalDelivered.resolve(delivery);
          }
        },
      });
      apps.push(app);

      await app.send('帮我调研杭州和上海的 AI 岗位');
      // Foreground chat right after res1 while sh's intermediate wakeup overlaps with pending chain!
      await app.send('先聊个问题：计划包含什么？');
      await withTimeout(earlyWakeupFinished.promise, 10_000, 'earlyWakeupFinished');

      // Confirm negative-control condition actually fired with empty capturedGapBrief!
      expect(earlyMockWouldLie).toBe(true);
      expect(capturedEarlyNegativeControlGapBrief).toBe('');

      // Now release slow Hangzhou -> Gap -> Plan completes deterministically!
      hzRelease.resolve();
      const delivery = await withTimeout(finalDelivered.promise, 10_000, 'finalDelivered');

      expect(capturedGapBrief).toContain('[FOLLOW-UP TASK INSTRUCTION (AUTHORITATIVE)]');
      expect(capturedPlanBrief).toContain('差距分析：补齐RAG评估');

      const finalPlan = await app.getFollowUp(planFollowUpId);
      expect(finalPlan?.status).toBe('completed');
      expect(delivery.hasStaleSources).toBe(false);
      expect(
        delivery.sourceRefs.some(
          (r) =>
            r.followUpId === planFollowUpId &&
            r.sessionId === finalPlan?.targetSessionId &&
            r.followUpOutcome === 'follow_up_completed'
        )
      ).toBe(true);
      expect(deliveries.length).toBeGreaterThanOrEqual(2);
    });

    it(`(${api}) [Contract / Reopen Reconciliation] preserves externalWaitRequested & invalidatedReasonCode in reconcilePendingStagesOnOpen and settles pendingDispatch worker/review follow-ups without losing reviewer verdict`, async () => {
      const env = createIsolatedEnv(`mb-sec-reconcile-${api}-`);
      cleanups.push(() => env.cleanup());

      let wWaitId = '';
      let wStaleId = '';
      let wPdWorkerId = '';
      let wRevTargetId = '';
      let fuPdReviewId = '';

      const server = await startMockMagpieServer(async (ctx) => {
        const model = ctx.request.body.model;
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        if (model === 'sec-rec') {
          if (userText === 'SETUP_RECONCILE_WORKS') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'rec_d_wait',
                name: 'delegate_work',
                args: { title: 'Wait Work', taskBrief: 'REC_WAIT_TASK' },
              });
              return;
            }
            if (toolOutputs.length === 1) {
              wWaitId = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
              await sendWireToolCall(ctx, api, {
                id: 'rec_d_stale',
                name: 'delegate_work',
                args: { title: 'Stale Work', taskBrief: 'REC_STALE_TASK' },
              });
              return;
            }
            if (toolOutputs.length === 2) {
              wStaleId = (JSON.parse(toolOutputs[1] ?? '{}') as { sessionId: string }).sessionId;
              await sendWireToolCall(ctx, api, {
                id: 'rec_d_pdw',
                name: 'delegate_work',
                args: { title: 'PD Worker Work', taskBrief: 'REC_PD_WORKER_TASK' },
              });
              return;
            }
            if (toolOutputs.length === 3) {
              wPdWorkerId = (JSON.parse(toolOutputs[2] ?? '{}') as { sessionId: string }).sessionId;
              await sendWireToolCall(ctx, api, {
                id: 'rec_d_revt',
                name: 'delegate_work',
                args: { title: 'Review Target Work', taskBrief: 'REC_REV_TARGET_TASK' },
              });
              return;
            }
            wRevTargetId = (JSON.parse(toolOutputs[3] ?? '{}') as { sessionId: string }).sessionId;
            await sendWireText(ctx, api, ['SETUP_WORKS_OK']);
            return;
          }

          if (userText === 'CREATE_REVIEW_FU') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'rec_fu_rev',
                name: 'follow_up_create',
                args: {
                  title: 'Review Target Output',
                  action: 'review_work',
                  targetSessionId: wRevTargetId,
                  dependsOn: [{ kind: 'work', sessionId: wRevTargetId }],
                  review: { reviewerProfileRef: 'basic', criteria: 'Verify target output' },
                },
              });
              return;
            }
            fuPdReviewId = (JSON.parse(toolOutputs[0] ?? '{}') as { followUpId: string })
              .followUpId;
            await sendWireText(ctx, api, ['REVIEW_FU_CREATED']);
            return;
          }

          await sendWireText(ctx, api, ['OK']);
          return;
        }

        // Workers & reviewers
        if (userText.includes('REC_WAIT_TASK')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'rec_ask_1',
              name: 'ask_user',
              args: { question: 'Need confirmation before finishing?' },
            });
            return;
          }
          await sendWireText(ctx, api, ['WAITING_FOR_ANSWER']);
          return;
        }

        if (userText.includes('REC_STALE_TASK')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'rec_stale_done',
              name: 'goal_complete',
              args: { summary: 'Stale output that must remain invalidated.' },
            });
            return;
          }
          await sendWireText(ctx, api, ['STALE_OUTPUT_TEXT']);
          return;
        }

        if (userText.includes('REC_PD_WORKER_TASK')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'rec_pdw_done',
              name: 'goal_complete',
              args: { summary: 'PD worker output completed in runtime.' },
            });
            return;
          }
          await sendWireText(ctx, api, ['PD_WORKER_DONE']);
          return;
        }

        if (userText.includes('REC_REV_TARGET_TASK')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'rec_revt_done',
              name: 'goal_complete',
              args: { summary: 'Target deliverable ready for review.' },
            });
            return;
          }
          await sendWireText(ctx, api, ['REV_TARGET_DONE']);
          return;
        }

        // Reviewer session (identified by submit_review_verdict prompt)
        if (userText.includes('Verify target output')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'rec_rev_pass',
              name: 'submit_review_verdict',
              args: { verdict: 'pass', summary: 'Verified cleanly by reviewer.' },
            });
            return;
          }
          await sendWireText(ctx, api, ['REVIEW_PASS_DONE']);
          return;
        }

        await sendWireText(ctx, api, ['OK']);
      });
      servers.push(server);

      const profiles: WorkerProfileRegistry = {
        basic: {
          goalDeclarationTools: true,
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      };

      const app1 = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-reconcile', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-rec', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'worker-rec', apiKey: 'k' },
        workerProfiles: profiles,
        defaultWorkerProfileRef: 'basic',
        questionRouting: true,
        proactiveFeedback: false,
        followUps: true,
      });
      apps.push(app1);

      await app1.send('SETUP_RECONCILE_WORKS');
      await waitUntil(async () => {
        const dWait = await app1.getWorkDetail(wWaitId);
        const dStale = await app1.getWorkDetail(wStaleId);
        const dPdW = await app1.getWorkDetail(wPdWorkerId);
        const dRevT = await app1.getWorkDetail(wRevTargetId);
        return (
          dWait.stages[0]?.settlement === 'settled' &&
          dStale.stages[0]?.settlement === 'settled' &&
          dPdW.stages[0]?.settlement === 'settled' &&
          dRevT.stages[0]?.settlement === 'settled'
        );
      }, 'all four worker stages settled');

      await app1.send('CREATE_REVIEW_FU');
      await waitUntil(async () => {
        const fu = await app1.getFollowUp(fuPdReviewId);
        return fu?.status === 'completed' && fu.reviewState?.status === 'passed';
      }, 'review follow-up completed with pass verdict');

      await app1.close();

      // Mutate secretary.json to simulate all 4 crash windows right before reopen!
      const storePath = join(env.dataDir, SECRETARY_STORE_FILENAME);
      const rawStore = JSON.parse(readFileSync(storePath, 'utf8')) as SecretaryStoreFile;
      const nowIso = new Date().toISOString();

      // 2A-1: wWait stage 1 crashed while pending (even without externalWaitRequested on stage, runtime trace has it!)
      const waitWork = rawStore.workers[wWaitId];
      const waitStage0 = waitWork?.stages[0];
      if (!waitWork || !waitStage0) {
        throw new Error('Expected waitWork stage 0 to exist');
      }
      const {
        settledAt: _wSettledAt,
        resultId: _wResultId,
        externalWaitRequested: _wExternalWaitRequested,
        ...waitStageBase
      } = waitStage0;
      const crashedWaitStage = {
        ...waitStageBase,
        settlement: 'pending' as const,
        assistantEntryIds: [] as string[],
        toolFailures: [],
      };

      // 2A-2: wStale stage 1 crashed while pending with invalidatedReasonCode already stamped
      const staleWork = rawStore.workers[wStaleId];
      const staleStage0 = staleWork?.stages[0];
      if (!staleWork || !staleStage0) {
        throw new Error('Expected staleWork stage 0 to exist');
      }
      const { settledAt: _sSettledAt, resultId: _sResultId, ...staleStageBase } = staleStage0;
      const crashedStaleStage = {
        ...staleStageBase,
        settlement: 'pending' as const,
        assistantEntryIds: [] as string[],
        toolFailures: [],
        invalidatedReasonCode: 'upstream_revised' as const,
        invalidatedReason: 'Upstream revised to v2 while running',
        invalidatedByFollowUpId: 'fu_upstream_inv',
        invalidatedByFollowUpVersion: 2,
        invalidatedAt: nowIso,
      };

      // 2B-1: wPdWorker stage 1 completed in Runtime, but secretary.json crashed right after writing pendingDispatch
      const pdWorkerWork = rawStore.workers[wPdWorkerId];
      const pdWorkerStage0 = pdWorkerWork?.stages[0];
      if (!pdWorkerWork || !pdWorkerStage0) {
        throw new Error('Expected pdWorkerWork stage 0 to exist');
      }
      const fuPdWorkerId = 'fu_pd_worker_reconcile';
      const crashedFuPdWorker = {
        followUpId: fuPdWorkerId,
        seq: 99,
        version: 1,
        title: 'Pending Dispatch Worker FollowUp',
        action: 'delegate_worker' as const,
        status: 'waiting' as const,
        useGoal: true,
        sourceUserRequest: 'SETUP_RECONCILE_WORKS',
        dependsOn: [{ kind: 'work' as const, sessionId: wRevTargetId, boundRequirementVersion: 1 }],
        taskBrief: 'REC_PD_WORKER_TASK',
        workerProfileRef: 'basic',
        targetSessionId: wPdWorkerId,
        pendingDispatch: {
          kind: 'worker' as const,
          sessionId: wPdWorkerId,
          ...(pdWorkerStage0.executionId !== undefined
            ? { executionId: pdWorkerStage0.executionId }
            : {}),
          stageVersion: 1,
          deliveryId: pdWorkerStage0.deliveryId,
          createdAt: nowIso,
        },
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      // 2B-2: fuPdReview crashed with pendingDispatch(kind:'review') after reviewer ran & recorded pass verdict
      const existingFollowUps = rawStore.followUps ?? [];
      const origReviewFu = existingFollowUps.find((f) => f.followUpId === fuPdReviewId);
      const origReviewState = origReviewFu?.reviewState;
      const origAttempt0 = origReviewState?.attempts[0];
      const activeRevSessionId = origReviewState?.activeReviewerSessionId;
      const activeRevExecId = origReviewState?.activeReviewerExecutionId;
      const activeRevDeliveryId = origReviewState?.activeReviewerDeliveryId;
      if (
        !origReviewFu ||
        !origReviewState ||
        !origAttempt0 ||
        !activeRevSessionId ||
        !activeRevExecId ||
        !activeRevDeliveryId
      ) {
        throw new Error('Expected origReviewFu with completed reviewState and attempt');
      }
      const { completedAt: _origCompletedAt, ...origReviewFuBase } = origReviewFu;
      const {
        activeReviewerSessionId: _rsId,
        activeReviewerExecutionId: _reId,
        activeReviewerDeliveryId: _rdId,
        ...origReviewStateBase
      } = origReviewState;
      const crashedReviewFu = {
        ...origReviewFuBase,
        status: 'dispatched' as const,
        pendingDispatch: {
          kind: 'review' as const,
          sessionId: activeRevSessionId,
          executionId: activeRevExecId,
          deliveryId: activeRevDeliveryId,
          createdAt: nowIso,
        },
        reviewState: {
          ...origReviewStateBase,
          status: 'reviewing' as const,
          pendingVerdict: {
            reviewerSessionId: activeRevSessionId,
            reviewerExecutionId: activeRevExecId,
            candidateId: origAttempt0.candidateId,
            candidateFingerprint: origAttempt0.candidateFingerprint,
            verdict: 'pass' as const,
            summary: 'Verified cleanly by reviewer.',
            recordedAt: nowIso,
          },
          attempts: [],
        },
      };

      const mutatedStore: SecretaryStoreFile = {
        ...rawStore,
        nextFollowUpSeq: 100,
        workers: {
          ...rawStore.workers,
          [wWaitId]: { ...waitWork, stages: [crashedWaitStage] },
          [wStaleId]: { ...staleWork, stages: [crashedStaleStage] },
          // Remove wPdWorker stage 1 so reconcileFollowUpsOnOpen must promote from pendingDispatch & resolve from Runtime!
          [wPdWorkerId]: { ...pdWorkerWork, currentStageVersion: 0, stages: [] },
        },
        followUps: [
          ...existingFollowUps.filter((f) => f.followUpId !== fuPdReviewId),
          crashedFuPdWorker,
          crashedReviewFu,
        ],
      };
      writeJsonAtomically(storePath, mutatedStore);

      // Reopen SecretaryApp -> triggers reconcilePendingStagesOnOpen & reconcileFollowUpsOnOpen!
      const app2 = await openSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-reconcile', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-rec', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'worker-rec', apiKey: 'k' },
        workerProfiles: profiles,
        defaultWorkerProfileRef: 'basic',
        questionRouting: true,
        proactiveFeedback: false,
        followUps: true,
      });
      apps.push(app2);

      // Verify 2A-1: wWait preserved externalWaitRequested and did NOT reopen as completed deliverable!
      const reopenedWait = await app2.getWorkDetail(wWaitId);
      expect(reopenedWait.stages[0]?.settlement).toBe('settled');
      expect(reopenedWait.stages[0]?.externalWaitRequested).toBe(true);
      expect(reopenedWait.result.verificationStatus).toBe('waiting_answer');
      expect(reopenedWait.result.available).toBe(false);

      // Verify 2A-2: wStale preserved invalidatedReasonCode and stayed stale_requirement!
      const reopenedStale = await app2.getWorkDetail(wStaleId);
      expect(reopenedStale.stages[0]?.settlement).toBe('settled');
      expect(reopenedStale.stages[0]?.invalidatedReasonCode).toBe('upstream_revised');
      expect(reopenedStale.stages[0]?.invalidatedByFollowUpId).toBe('fu_upstream_inv');
      expect(reopenedStale.result.verificationStatus).toBe('stale_requirement');
      expect(reopenedStale.result.available).toBe(false);

      // Verify 2B-1: pendingDispatch worker stage settled from Runtime trace (not stranded in pending) & follow-up completed!
      const reopenedPdWork = await app2.getWorkDetail(wPdWorkerId);
      expect(reopenedPdWork.stages[0]?.settlement).toBe('settled');
      expect(reopenedPdWork.stages[0]?.assistantEntryIds.length).toBeGreaterThan(0);
      expect(reopenedPdWork.result.available).toBe(true);
      const reopenedFuPdWorker = await app2.getFollowUp(fuPdWorkerId);
      expect(reopenedFuPdWorker?.status).toBe('completed');
      expect(reopenedFuPdWorker?.pendingDispatch).toBeUndefined();

      // Verify 2B-2: pendingDispatch review promoted & completed with pass verdict (NOT reconciled_reviewer_lost)!
      const reopenedFuReview = await app2.getFollowUp(fuPdReviewId);
      expect(reopenedFuReview?.status).toBe('completed');
      expect(reopenedFuReview?.reviewState?.status).toBe('passed');
      expect(reopenedFuReview?.blockedReason).toBeUndefined();
      expect(reopenedFuReview?.pendingDispatch).toBeUndefined();
    });
  }
});
