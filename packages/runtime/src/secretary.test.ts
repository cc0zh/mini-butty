import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createIsolatedComputeTool,
  createReadResourceScope,
  createReadTextFileTool,
  ISOLATED_COMPUTE_TOOL_NAME,
  type MagpieApi,
  READ_TEXT_FILE_TOOL_NAME,
} from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  getWireToolNames,
  getWireToolOutputsSinceLastUser,
  isPiSummarizationRequest,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSecretaryCoordinator,
  createSessionRuntime,
  RuntimeError,
  type RuntimeEvent,
  SECRETARY_TOOL_NAMES,
  type SecretaryCoordinator,
  type SecretaryOwnerIdentity,
  type SecretaryWorkNotification,
  type SessionRuntime,
} from './index.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'runtime-data');
  const docsDir = join(root, 'docs');
  const restrictedDir = join(root, 'restricted');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  mkdirSync(docsDir, { recursive: true });
  mkdirSync(restrictedDir, { recursive: true });
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.PI_CODING_AGENT_DIR = isolatedPiDir;
  return {
    root,
    dataDir,
    docsDir,
    restrictedDir,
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

function parseLastToolOutputJson(outputs: readonly string[]): Record<string, unknown> {
  const last = outputs[outputs.length - 1];
  if (!last) {
    throw new Error('Expected at least one tool output.');
  }
  return JSON.parse(last) as Record<string, unknown>;
}

describe('[Contract / M4.1 Secretary Delegation] Real Pi + Mock HTTP/SSE collaboration', () => {
  const cleanups: Array<() => void> = [];
  const coordinators: SecretaryCoordinator[] = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    for (const coord of coordinators.splice(0)) {
      if (!coord.isClosed) {
        await coord.close();
      }
    }
    for (const rt of runtimes.splice(0)) {
      if (!rt.isClosed) {
        await rt.close();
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
    it(`delegates 2 concurrent tasks via real Pi tools, keeps main session & 2nd worker unblocked while 1st waits on barrier, stops 1st, reads 2nd result, with zero approvals (${api})`, async () => {
      const env = createIsolatedEnv(`mb-m41-concurrent-${api}-`);
      cleanups.push(() => env.cleanup());

      const budgetFile = join(env.docsDir, 'budget-q4.txt');
      const notesFile = join(env.docsDir, 'meeting-notes.md');
      writeFileSync(budgetFile, 'travel:1200\ncloud:3400\n', 'utf8');
      writeFileSync(notesFile, '- 确定 M4.1 聚焦进程内协作\n- 常规只读任务零审批\n', 'utf8');

      const budgetGateEntered = createDeferred<void>();
      const budgetGateRelease = createDeferred<void>();
      let delegatedBudgetWorkId: string | undefined;
      let delegatedNotesWorkId: string | undefined;
      let stoppedStatusObserved: Record<string, unknown> | undefined;
      let notesReadResultObserved: Record<string, unknown> | undefined;
      let secretaryToolNamesSeenOnWire: string[] = [];

      const server = await startMockMagpieServer(async (ctx) => {
        if (isPiSummarizationRequest(ctx.request)) {
          await sendWireText(ctx, api, ['Summarized.']);
          return;
        }
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        // Worker 1: budget_extractor — waits at controlled barrier until aborted or released
        if (userText.includes('EXTRACT_BUDGET')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'call_w1_read',
              name: READ_TEXT_FILE_TOOL_NAME,
              args: { path: budgetFile },
            });
            return;
          }
          budgetGateEntered.resolve();
          await Promise.race([
            budgetGateRelease.promise,
            new Promise<void>((resolve) => {
              if (ctx.rawResponse.destroyed || ctx.rawResponse.writableEnded) {
                resolve();
                return;
              }
              ctx.rawResponse.once('close', resolve);
            }),
          ]);
          if (ctx.rawResponse.destroyed || ctx.rawResponse.writableEnded) {
            return;
          }
          await sendWireText(ctx, api, ['预算汇总：4600']);
          return;
        }

        // Worker 2: notes_summarizer — proceeds unblocked even while Worker 1 waits
        if (userText.includes('SUMMARIZE_NOTES')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'call_w2_read',
              name: READ_TEXT_FILE_TOOL_NAME,
              args: { path: notesFile },
            });
            return;
          }
          const readText = toolOutputs[0] ?? '';
          await sendWireText(
            ctx,
            api,
            readText.includes('常规只读任务零审批')
              ? ['要点整理：1) 聚焦进程内协作；2) 常规只读零审批 🚀']
              : ['MISSING_NOTES_CONTENT']
          );
          return;
        }

        // Secretary Turn 1: delegate both tasks in parallel
        if (userText.includes('请同时做预算提取和要点整理')) {
          secretaryToolNamesSeenOnWire = getWireToolNames(ctx.request);
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'call_sec_del_budget',
              name: 'secretary_delegate_work',
              args: {
                profile: 'budget_extractor',
                title: 'Q4预算提取',
                task: 'EXTRACT_BUDGET: read budget-q4.txt',
              },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            const first = parseLastToolOutputJson(toolOutputs);
            delegatedBudgetWorkId = String(first.workId);
            await sendWireToolCall(ctx, api, {
              id: 'call_sec_del_notes',
              name: 'secretary_delegate_work',
              args: {
                profile: 'notes_summarizer',
                title: '会议要点整理',
                task: 'SUMMARIZE_NOTES: read meeting-notes.md',
              },
            });
            return;
          }
          const second = parseLastToolOutputJson(toolOutputs);
          delegatedNotesWorkId = String(second.workId);
          await sendWireText(ctx, api, [
            `已派发两项工作：预算(${delegatedBudgetWorkId}) 与要点(${delegatedNotesWorkId})。`,
          ]);
          return;
        }

        // Secretary Turn 2: casual conversation while Worker 1 is still blocked on barrier
        if (userText === '顺便问下今天安排') {
          await sendWireText(ctx, api, ['主会话不受后台等待阻塞，可以正常继续对话。']);
          return;
        }

        // Secretary Turn 3: check status -> stop Worker 1 -> read Worker 2 result -> report
        if (userText.includes('停掉预算任务并把要点结果给我')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'call_sec_status',
              name: 'secretary_get_work_status',
              args: {},
            });
            return;
          }
          if (toolOutputs.length === 1) {
            await sendWireToolCall(ctx, api, {
              id: 'call_sec_stop_budget',
              name: 'secretary_stop_work',
              args: { workId: delegatedBudgetWorkId },
            });
            return;
          }
          if (toolOutputs.length === 2) {
            stoppedStatusObserved = parseLastToolOutputJson(toolOutputs);
            await sendWireToolCall(ctx, api, {
              id: 'call_sec_read_notes',
              name: 'secretary_read_work_result',
              args: { workId: delegatedNotesWorkId },
            });
            return;
          }
          notesReadResultObserved = parseLastToolOutputJson(toolOutputs);
          await sendWireText(ctx, api, [
            `已停止预算任务(${delegatedBudgetWorkId})；要点结果：${String(notesReadResultObserved.text)}`,
          ]);
          return;
        }

        await sendWireText(ctx, api, [`Ack:${userText}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const events: RuntimeEvent[] = [];
      rt.subscribe({ includeExecutionDetails: true }, (ev) => events.push(ev));

      const budgetScope = createReadResourceScope({ files: [budgetFile] });
      const notesScope = createReadResourceScope({ files: [notesFile] });
      const notifications: SecretaryWorkNotification[] = [];

      const coordinator = createSecretaryCoordinator({
        runtime: rt,
        workerProfiles: {
          budget_extractor: {
            description: 'Read authorized budget file and compute totals',
            createWorkerOptions: () => ({
              magpie: {
                baseUrl: server.baseUrl,
                api,
                modelId: 'mock-model',
                apiKey: 'mock-key-m41',
              },
              tools: [createReadTextFileTool({ scope: budgetScope }), createIsolatedComputeTool()],
              policy: {
                allowedTools: [READ_TEXT_FILE_TOOL_NAME, ISOLATED_COMPUTE_TOOL_NAME],
              },
            }),
          },
          notes_summarizer: {
            description: 'Read authorized meeting notes and summarize key points',
            createWorkerOptions: () => ({
              magpie: {
                baseUrl: server.baseUrl,
                api,
                modelId: 'mock-model',
                apiKey: 'mock-key-m41',
              },
              tools: [createReadTextFileTool({ scope: notesScope })],
              policy: {
                allowedTools: [READ_TEXT_FILE_TOOL_NAME],
              },
            }),
          },
        },
        onWorkSettled: (n) => notifications.push(n),
      });
      coordinators.push(coordinator);

      const owner: SecretaryOwnerIdentity = {
        projectId: 'proj-m41',
        sessionId: 'sec-main',
        workspace: env.root,
      };
      const secretaryTools = coordinator.createSecretaryTools(owner);
      const notesSettled = createDeferred<SecretaryWorkNotification>();
      const unsubOwner = coordinator.subscribe(owner, (n) => {
        if (n.profile === 'notes_summarizer' && n.status === 'completed') {
          notesSettled.resolve(n);
        }
      });

      const secretarySession = await rt.createSession({
        sessionId: owner.sessionId,
        project: { projectId: owner.projectId, workspace: owner.workspace },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key-m41',
        },
        tools: secretaryTools,
        policy: {
          allowedTools: [...SECRETARY_TOOL_NAMES],
        },
      });

      // Verify secretary has ONLY delegation tools and NO direct file/shell/approval tools
      expect([...secretarySession.getGrantedTools()].sort()).toEqual(
        [...SECRETARY_TOOL_NAMES].sort()
      );

      // 1. User delegates two concurrent tasks in one request
      const turn1 = await secretarySession.send('请同时做预算提取和要点整理');
      expect(turn1.executed && turn1.outcome).toBe('completed');
      expect(secretaryToolNamesSeenOnWire.sort()).toEqual([...SECRETARY_TOOL_NAMES].sort());
      expect(delegatedBudgetWorkId).toBeDefined();
      expect(delegatedNotesWorkId).toBeDefined();

      // 2. Wait for Worker 1 to reach the barrier AND Worker 2 to complete unblocked
      await withTimeout(budgetGateEntered.promise, 5000, 'budget worker barrier');
      const notesNotif = await withTimeout(notesSettled.promise, 5000, 'notes worker completed');
      expect(notesNotif.status).toBe('completed');
      expect(notesNotif.hasResult).toBe(true);
      expect(notesNotif.executionId).toBeTruthy();

      const budgetWorkId = delegatedBudgetWorkId ?? '';
      const notesWorkId = delegatedNotesWorkId ?? '';
      expect(budgetWorkId).not.toBe('');
      expect(notesWorkId).not.toBe('');

      // Confirm Worker 1 is still running while Worker 2 already completed & unloaded
      const w1StatusBeforeStop = coordinator.getWorkStatus(owner, budgetWorkId);
      const w2StatusBeforeStop = coordinator.getWorkStatus(owner, notesWorkId);
      expect(w1StatusBeforeStop?.status).toBe('running');
      expect(w2StatusBeforeStop?.status).toBe('completed');

      // 3. Main session remains responsive while Worker 1 is waiting at barrier
      const chatTurn = await secretarySession.send('顺便问下今天安排');
      expect(chatTurn.executed && chatTurn.text).toBe('主会话不受后台等待阻塞，可以正常继续对话。');

      // 4. Secretary checks status, stops Worker 1, and reads Worker 2 result
      const transientCtx = coordinator.buildTransientContext(owner);
      const turn3 = await secretarySession.send(
        '停掉预算任务并把要点结果给我',
        transientCtx ? { transientContext: [transientCtx] } : undefined
      );
      unsubOwner();

      expect(turn3.executed && turn3.outcome).toBe('completed');
      expect(stoppedStatusObserved).toMatchObject({
        found: true,
        workId: delegatedBudgetWorkId,
        stopped: true,
        status: 'stopped',
      });
      expect(notesReadResultObserved).toMatchObject({
        found: true,
        available: true,
        workId: delegatedNotesWorkId,
        status: 'completed',
        text: '要点整理：1) 聚焦进程内协作；2) 常规只读零审批 🚀',
      });
      if (turn3.executed) {
        expect(turn3.text).toContain('要点整理：1) 聚焦进程内协作；2) 常规只读零审批 🚀');
      }

      // 5. Verify zero approval events on happy path and all worker sessions unloaded
      expect(events.filter((e) => e.type === 'approval_requested')).toHaveLength(0);

      const w1Final = coordinator.getWorkStatus(owner, budgetWorkId);
      const w2Final = coordinator.getWorkStatus(owner, notesWorkId);
      expect(w1Final?.status).toBe('stopped');
      expect(w1Final?.hasResult).toBe(false);
      expect(w2Final?.status).toBe('completed');
      expect(w2Final?.entryIds.length).toBeGreaterThanOrEqual(1);

      const w1SessionSummary = await rt.getSession({
        projectId: owner.projectId,
        sessionId: w1Final?.workerSessionId ?? '',
        workspace: owner.workspace,
      });
      const w2SessionSummary = await rt.getSession({
        projectId: owner.projectId,
        sessionId: w2Final?.workerSessionId ?? '',
        workspace: owner.workspace,
      });
      expect(w1SessionSummary?.isLoaded).toBe(false);
      expect(w2SessionSummary?.isLoaded).toBe(false);

      // Stopped work cannot yield results
      const stoppedRead = await coordinator.readWorkResult(owner, {
        workId: budgetWorkId,
      });
      expect(stoppedRead).toMatchObject({
        found: true,
        available: false,
        status: 'stopped',
        reason: 'work_stopped',
      });

      // Completed work result remains readable via handle-free Runtime API after worker unload
      const reqsBeforeQueries = server.requests.length;
      const completedRead = await coordinator.readWorkResult(owner, {
        workId: notesWorkId,
      });
      expect(completedRead.available).toBe(true);
      expect(completedRead.text).toBe('要点整理：1) 聚焦进程内协作；2) 常规只读零审批 🚀');
      expect(coordinator.listWorks(owner).length).toBe(2);
      expect(coordinator.getWorkStatus(owner, notesWorkId)?.status).toBe('completed');
      expect(coordinator.peekNotifications(owner)).toBeDefined();
      // Programmatic query/control/read operations trigger zero extra model inference requests
      expect(server.requests.length).toBe(reqsBeforeQueries);
      expect(
        notifications.some((n) => n.workId === delegatedBudgetWorkId && n.status === 'stopped')
      ).toBe(true);
      expect(
        notifications.some((n) => n.workId === delegatedNotesWorkId && n.status === 'completed')
      ).toBe(true);

      budgetGateRelease.resolve();
    });
  }

  it('prevents cross-mixing when two works finish out of order even with identical runId', async () => {
    const env = createIsolatedEnv('mb-m41-outoforder-');
    cleanups.push(() => env.cleanup());

    const doc1 = join(env.docsDir, 'first.txt');
    const doc2 = join(env.docsDir, 'second.txt');
    writeFileSync(doc1, 'ALPHA-111', 'utf8');
    writeFileSync(doc2, 'BETA-222', 'utf8');

    const releaseFirst = createDeferred<void>();
    const firstEntered = createDeferred<void>();
    const secondDone = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const userText = getLastWireUserText(ctx, 'openai-completions');
      const outputs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');

      if (userText.startsWith('FIRST:')) {
        if (outputs.length === 0) {
          await sendWireToolCall(ctx, 'openai-completions', {
            id: 'call_first',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: doc1 },
          });
          return;
        }
        firstEntered.resolve();
        await releaseFirst.promise;
        await sendWireText(ctx, 'openai-completions', [`FIRST_RESULT:${outputs[0]}`]);
        return;
      }

      if (userText.startsWith('SECOND:')) {
        if (outputs.length === 0) {
          await sendWireToolCall(ctx, 'openai-completions', {
            id: 'call_second',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: doc2 },
          });
          return;
        }
        await sendWireText(ctx, 'openai-completions', [`SECOND_RESULT:${outputs[0]}`]);
        return;
      }

      await sendWireText(ctx, 'openai-completions', ['OK']);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    const scope = createReadResourceScope({ directories: [env.docsDir] });
    const coordinator = createSecretaryCoordinator({
      runtime: rt,
      workerProfiles: {
        reader: {
          createWorkerOptions: () => ({
            magpie: {
              baseUrl: server.baseUrl,
              api: 'openai-completions',
              modelId: 'mock-model',
              apiKey: 'mock-key',
            },
            tools: [createReadTextFileTool({ scope })],
            policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
          }),
        },
      },
    });
    coordinators.push(coordinator);

    const owner: SecretaryOwnerIdentity = {
      projectId: 'proj-ooo',
      sessionId: 'sec-ooo',
      workspace: env.root,
    };
    const secSession = await rt.createSession({
      sessionId: owner.sessionId,
      project: { projectId: owner.projectId, workspace: owner.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      tools: coordinator.createSecretaryTools(owner),
      policy: { allowedTools: [...SECRETARY_TOOL_NAMES] },
    });
    expect(secSession.isUnloaded).toBe(false);

    const settledOrder: string[] = [];
    const bothSettled = createDeferred<void>();
    coordinator.subscribe(owner, (n) => {
      if (n.status === 'completed') {
        settledOrder.push(n.workId);
        if (n.workId === work2.workId) {
          secondDone.resolve();
        }
        if (settledOrder.length === 2) {
          bothSettled.resolve();
        }
      }
    });

    // Intentionally pass the SAME runId to both works to prove coordinator never relies on runId uniqueness
    const work1 = await coordinator.delegateWork(owner, {
      profile: 'reader',
      task: 'FIRST: read first.txt',
      runId: 'shared-run-id',
    });
    const work2 = await coordinator.delegateWork(owner, {
      profile: 'reader',
      task: 'SECOND: read second.txt',
      runId: 'shared-run-id',
    });

    await withTimeout(firstEntered.promise, 5000, 'work1 entered');
    await withTimeout(secondDone.promise, 5000, 'work2 settled first');
    releaseFirst.resolve();
    await withTimeout(bothSettled.promise, 5000, 'both settled');

    expect(settledOrder).toEqual([work2.workId, work1.workId]);

    const res1 = await coordinator.readWorkResult(owner, { workId: work1.workId });
    const res2 = await coordinator.readWorkResult(owner, { workId: work2.workId });
    expect(res1.available && res1.text).toContain('ALPHA-111');
    expect(res1.text).not.toContain('BETA-222');
    expect(res2.available && res2.text).toContain('BETA-222');
    expect(res2.text).not.toContain('ALPHA-111');
    expect(res1.executionId).not.toBe(res2.executionId);
  });
});

describe('[Module Unit & Boundary / M4.1] Validation, Unicode pagination, Ownership, Approvals, Races & Cleanup', () => {
  const cleanups: Array<() => void> = [];
  const coordinators: SecretaryCoordinator[] = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    for (const coord of coordinators.splice(0)) {
      if (!coord.isClosed) {
        await coord.close();
      }
    }
    for (const rt of runtimes.splice(0)) {
      if (!rt.isClosed) {
        await rt.close();
      }
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  });

  it('validates minimal/boundary/Unicode inputs, code-point pagination, wrong IDs, and owner isolation', async () => {
    const env = createIsolatedEnv('mb-m41-boundary-');
    cleanups.push(() => env.cleanup());

    const unicodeReply = 'A中🚀B🎉C\n第二行';
    const server = await startMockMagpieServer(async (ctx) => {
      const userText = getLastWireUserText(ctx, 'openai-completions');
      if (userText === 'X') {
        await sendWireText(ctx, 'openai-completions', [unicodeReply]);
        return;
      }
      await sendWireText(ctx, 'openai-completions', [`Echo:${userText}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    const coordinator = createSecretaryCoordinator({
      runtime: rt,
      workerProfiles: {
        echo: {
          createWorkerOptions: () => ({
            magpie: {
              baseUrl: server.baseUrl,
              api: 'openai-completions',
              modelId: 'mock-model',
              apiKey: 'mock-key',
            },
          }),
        },
      },
    });
    coordinators.push(coordinator);

    const ownerA: SecretaryOwnerIdentity = {
      projectId: 'proj-1',
      sessionId: 'sec-a',
      workspace: join(env.root, 'ws-a'),
    };
    const ownerB: SecretaryOwnerIdentity = {
      projectId: 'proj-1',
      sessionId: 'sec-b',
      workspace: join(env.root, 'ws-a'),
    };
    const ownerC: SecretaryOwnerIdentity = {
      projectId: 'proj-2',
      sessionId: 'sec-a',
      workspace: join(env.root, 'ws-a'),
    };
    const ownerD: SecretaryOwnerIdentity = {
      projectId: 'proj-1',
      sessionId: 'sec-a',
      workspace: join(env.root, 'ws-other'),
    };

    await rt.createSession({
      sessionId: ownerA.sessionId,
      project: { projectId: ownerA.projectId, workspace: ownerA.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      tools: coordinator.createSecretaryTools(ownerA),
      policy: { allowedTools: [...SECRETARY_TOOL_NAMES] },
    });
    await rt.createSession({
      sessionId: ownerB.sessionId,
      project: { projectId: ownerB.projectId, workspace: ownerB.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
    });

    // Reject invalid/boundary inputs
    await expect(
      coordinator.delegateWork(ownerA, { profile: 'echo', task: '   \n\t ' })
    ).rejects.toBeInstanceOf(RuntimeError);
    await expect(
      coordinator.delegateWork(ownerA, { profile: 'echo', task: 'bad\0task' })
    ).rejects.toBeInstanceOf(RuntimeError);
    await expect(
      coordinator.delegateWork(ownerA, { profile: 'unknown-profile', task: 'ok' })
    ).rejects.toBeInstanceOf(RuntimeError);

    // Reject extra/forged arguments on model-callable tools
    const secTools = coordinator.createSecretaryTools(ownerA);
    const delegateTool = secTools.find((t) => t.tool.name === 'secretary_delegate_work')?.tool;
    expect(delegateTool?.prepareArguments).toBeDefined();
    expect(() =>
      delegateTool?.prepareArguments?.({
        profile: 'echo',
        task: 'ok',
        sessionId: 'forged',
      })
    ).toThrow();
    expect(() =>
      delegateTool?.prepareArguments?.({
        profile: 'echo',
        task: 'ok',
        projectId: 'forged',
      })
    ).toThrow();

    // Minimal 1-char task -> Unicode response -> code-point pagination
    const done = createDeferred<void>();
    coordinator.subscribe(ownerA, (n) => {
      if (n.status === 'completed') done.resolve();
    });
    const work = await coordinator.delegateWork(ownerA, {
      profile: 'echo',
      task: 'X',
      title: '边界测试🚀',
    });
    await withTimeout(done.promise, 5000, 'minimal task complete');

    // Reconstruct full Unicode text across small code-point pages without breaking surrogate pairs
    let offset = 0;
    let rebuilt = '';
    while (true) {
      const chunk = await coordinator.readWorkResult(ownerA, {
        workId: work.workId,
        offset,
        maxChars: 2,
      });
      expect(chunk.available).toBe(true);
      expect(chunk.offsetUnit).toBe('codePoint');
      rebuilt += chunk.text ?? '';
      if (!chunk.hasMore || chunk.nextOffset === undefined) {
        break;
      }
      offset = chunk.nextOffset;
    }
    expect(rebuilt).toBe(unicodeReply);

    // Wrong entryId & unknown workId
    const wrongEntry = await coordinator.readWorkResult(ownerA, {
      workId: work.workId,
      entryId: 'nonexistent-entry-id',
    });
    expect(wrongEntry).toMatchObject({
      found: true,
      available: false,
      reason: 'entry_not_in_work',
    });

    const missingStatus = coordinator.getWorkStatus(ownerA, 'unknown-work-id');
    expect(missingStatus).toBeUndefined();
    const missingStop = await coordinator.stopWork(ownerA, 'unknown-work-id');
    expect(missingStop).toEqual({
      found: false,
      workId: 'unknown-work-id',
      stopped: false,
      reason: 'not_found',
    });

    // Ownership isolation across sessionId, projectId, and workspace
    for (const intruder of [ownerB, ownerC, ownerD]) {
      expect(coordinator.getWorkStatus(intruder, work.workId)).toBeUndefined();
      expect(coordinator.listWorks(intruder)).toHaveLength(0);
      expect(await coordinator.stopWork(intruder, work.workId)).toMatchObject({
        found: false,
        stopped: false,
        reason: 'not_found',
      });
      expect(await coordinator.readWorkResult(intruder, { workId: work.workId })).toMatchObject({
        found: false,
        available: false,
        reason: 'not_found',
      });
      expect(coordinator.peekNotifications(intruder)).toHaveLength(0);
    }

    // Stop on already-completed work does NOT mark it stopped
    const stopAfterComplete = await coordinator.stopWork(ownerA, work.workId);
    expect(stopAfterComplete).toMatchObject({
      found: true,
      stopped: false,
      alreadyCompleted: true,
      status: 'completed',
      reason: 'already_completed',
    });
  });

  it('preserves M3 approval & revocation boundaries without bypass or auto-approve and allows stopping blocked work', async () => {
    const env = createIsolatedEnv('mb-m41-approval-');
    cleanups.push(() => env.cleanup());

    const gatedFile = join(env.docsDir, 'gated.txt');
    const secretFile = join(env.restrictedDir, 'forbidden.txt');
    writeFileSync(gatedFile, 'TOP_SECRET_BUDGET_999', 'utf8');
    writeFileSync(secretFile, 'OUTSIDE_SCOPE_DATA', 'utf8');

    const server = await startMockMagpieServer(async (ctx) => {
      const userText = getLastWireUserText(ctx, 'openai-completions');
      const outputs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');
      if (userText === 'READ_GATED' && outputs.length === 0) {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_gated_read',
          name: READ_TEXT_FILE_TOOL_NAME,
          args: { path: gatedFile },
        });
        return;
      }
      if (userText === 'READ_OUTSIDE' && outputs.length === 0) {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_outside_read',
          name: READ_TEXT_FILE_TOOL_NAME,
          args: { path: secretFile },
        });
        return;
      }
      await sendWireText(ctx, 'openai-completions', [`Done:${outputs[0] ?? 'none'}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    const events: RuntimeEvent[] = [];
    rt.subscribe({ includeExecutionDetails: true }, (ev) => events.push(ev));

    const readScope = createReadResourceScope({ files: [gatedFile] });
    const baseReadTool = createReadTextFileTool({ scope: readScope });

    const approvalWaiting = createDeferred<SecretaryWorkNotification>();
    const outsideCompleted = createDeferred<SecretaryWorkNotification>();

    const coordinator = createSecretaryCoordinator({
      runtime: rt,
      workerProfiles: {
        gated_reader: {
          createWorkerOptions: () => ({
            magpie: {
              baseUrl: server.baseUrl,
              api: 'openai-completions',
              modelId: 'mock-model',
              apiKey: 'mock-key',
            },
            tools: [baseReadTool],
            policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
            approval: {
              tools: {
                [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: false },
              },
            },
          }),
        },
        unguarded_reader: {
          createWorkerOptions: () => ({
            magpie: {
              baseUrl: server.baseUrl,
              api: 'openai-completions',
              modelId: 'mock-model',
              apiKey: 'mock-key',
            },
            tools: [baseReadTool],
            policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
          }),
        },
      },
    });
    coordinators.push(coordinator);

    const owner: SecretaryOwnerIdentity = {
      projectId: 'proj-app',
      sessionId: 'sec-app',
      workspace: env.root,
    };
    await rt.createSession({
      sessionId: owner.sessionId,
      project: { projectId: owner.projectId, workspace: owner.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      tools: coordinator.createSecretaryTools(owner),
      policy: { allowedTools: [...SECRETARY_TOOL_NAMES] },
    });

    coordinator.subscribe(owner, (n) => {
      if (n.profile === 'gated_reader' && n.status === 'waiting_approval') {
        approvalWaiting.resolve(n);
      }
      if (n.profile === 'unguarded_reader' && n.status === 'completed') {
        outsideCompleted.resolve(n);
      }
    });

    // 1. Approval-gated worker enters waiting_approval and CANNOT auto-approve or complete
    const gatedWork = await coordinator.delegateWork(owner, {
      profile: 'gated_reader',
      task: 'READ_GATED',
    });
    const waitingNotif = await withTimeout(approvalWaiting.promise, 5000, 'waiting approval');
    expect(waitingNotif.waitingReason).toBe('approval_required');
    expect(coordinator.getWorkStatus(owner, gatedWork.workId)).toMatchObject({
      status: 'waiting_approval',
      waitingReason: 'approval_required',
      pendingApprovalCount: 1,
      hasResult: false,
    });
    expect(
      events.filter(
        (e) =>
          e.type === 'tool_finished' &&
          e.sessionId === gatedWork.workerSessionId &&
          e.enteredExecution === true
      )
    ).toHaveLength(0);

    // 2. Concurrent unguarded worker trying to read outside ReadResourceScope is denied by M3 scope
    const outsideWork = await coordinator.delegateWork(owner, {
      profile: 'unguarded_reader',
      task: 'READ_OUTSIDE',
    });
    await withTimeout(outsideCompleted.promise, 5000, 'outside denied finish');
    const outsideRes = await coordinator.readWorkResult(owner, { workId: outsideWork.workId });
    expect(outsideRes.text).not.toContain('OUTSIDE_SCOPE_DATA');
    const outsideToolFinish = events.find(
      (e) => e.type === 'tool_finished' && e.sessionId === outsideWork.workerSessionId
    );
    expect(outsideToolFinish?.type === 'tool_finished' && outsideToolFinish.isError).toBe(true);

    // 3. Secretary can still stop the waiting_approval work cleanly
    const stopRes = await coordinator.stopWork(owner, gatedWork.workId);
    expect(stopRes).toMatchObject({
      found: true,
      stopped: true,
      status: 'stopped',
      reason: 'stopped',
    });
    expect(coordinator.getWorkStatus(owner, gatedWork.workId)?.pendingApprovalCount).toBe(0);
    // Repeated stop is idempotent
    expect(await coordinator.stopWork(owner, gatedWork.workId)).toMatchObject({
      found: true,
      stopped: false,
      alreadyStopped: true,
      status: 'stopped',
      reason: 'already_stopped',
    });

    // 4. M3 resource scope revocation boundary: revoking file denies subsequent worker reads
    expect(readScope.revokeFile(gatedFile)).toBe(true);
    const revokedCompleted = createDeferred<SecretaryWorkNotification>();
    const unsubRevoke = coordinator.subscribe(owner, (n) => {
      if (n.profile === 'unguarded_reader' && n.status === 'completed') {
        revokedCompleted.resolve(n);
      }
    });
    const revokedWork = await coordinator.delegateWork(owner, {
      profile: 'unguarded_reader',
      task: 'READ_GATED',
    });
    await withTimeout(revokedCompleted.promise, 5000, 'revoked read finish');
    unsubRevoke();
    const revokedRes = await coordinator.readWorkResult(owner, { workId: revokedWork.workId });
    expect(revokedRes.text).not.toContain('TOP_SECRET_BUDGET_999');
    const revokedToolFinish = events.find(
      (e) => e.type === 'tool_finished' && e.sessionId === revokedWork.workerSessionId
    );
    expect(revokedToolFinish?.type === 'tool_finished' && revokedToolFinish.isError).toBe(true);
  });

  it('handles stop-vs-settlement race, starting-stage stop, worker failures, owner unload, and close cleanup', async () => {
    const env = createIsolatedEnv('mb-m41-races-');
    cleanups.push(() => env.cleanup());

    const raceDoc = join(env.docsDir, 'race.txt');
    writeFileSync(raceDoc, 'RACE_OK', 'utf8');

    const slowProfileEntered = createDeferred<void>();
    const slowProfileRelease = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const userText = getLastWireUserText(ctx, 'openai-completions');
      if (userText === 'FAIL_500') {
        ctx.rawResponse.writeHead(500, { 'content-type': 'application/json' });
        ctx.rawResponse.end(JSON.stringify({ error: { message: 'Mock 500' } }));
        return;
      }
      if (userText === 'LONG_WAIT') {
        await new Promise<void>((resolve) => {
          ctx.rawResponse.once('close', resolve);
        });
        return;
      }
      await sendWireText(ctx, 'openai-completions', ['SETTLED_FAST']);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    let receivedUnloadedCleanup = 0;
    const coordinator = createSecretaryCoordinator({
      runtime: rt,
      workerProfiles: {
        fast: {
          createWorkerOptions: () => ({
            magpie: {
              baseUrl: server.baseUrl,
              api: 'openai-completions',
              modelId: 'mock-model',
              apiKey: 'mock-key',
              timeoutMs: 2000,
            },
          }),
        },
        slow_init: {
          createWorkerOptions: async () => {
            slowProfileEntered.resolve();
            await slowProfileRelease.promise;
            return {
              magpie: {
                baseUrl: server.baseUrl,
                api: 'openai-completions',
                modelId: 'mock-model',
                apiKey: 'mock-key',
              },
            };
          },
        },
        broken: {
          createWorkerOptions: () => {
            throw new RuntimeError('INVALID_CONFIG', 'broken profile');
          },
        },
      },
      onWorkSettled: (n) => {
        if (n.status === 'stopped') {
          receivedUnloadedCleanup += 1;
        }
      },
    });
    coordinators.push(coordinator);

    const owner: SecretaryOwnerIdentity = {
      projectId: 'proj-race',
      sessionId: 'sec-race',
      workspace: env.root,
    };
    const secSession = await rt.createSession({
      sessionId: owner.sessionId,
      project: { projectId: owner.projectId, workspace: owner.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      tools: coordinator.createSecretaryTools(owner),
      policy: { allowedTools: [...SECRETARY_TOOL_NAMES] },
    });

    // 1. Stop during 'starting' before deliver() ever runs
    const slowDelegatePromise = coordinator.delegateWork(owner, {
      profile: 'slow_init',
      task: 'NEVER_RUN',
    });
    await withTimeout(slowProfileEntered.promise, 5000, 'slow_init entered');
    const startingList = coordinator.listWorks(owner);
    expect(startingList).toHaveLength(1);
    const slowWorkId = startingList[0]?.workId ?? '';
    expect(slowWorkId).not.toBe('');
    const stopStartingPromise = coordinator.stopWork(owner, slowWorkId);
    slowProfileRelease.resolve();
    const [slowSnapshot, stopStartingRes] = await Promise.all([
      slowDelegatePromise,
      stopStartingPromise,
    ]);
    expect(slowSnapshot.status).toBe('stopped');
    expect(stopStartingRes).toMatchObject({
      found: true,
      stopped: true,
      status: 'stopped',
    });

    // 2. Stop vs Settlement race:
    // (a) Stop after completion -> already_completed
    let raceWorkId = '';
    const raceCompleted = createDeferred<void>();
    const unsubRace = coordinator.subscribe(owner, (n) => {
      if (raceWorkId && n.workId === raceWorkId && n.status === 'completed') {
        raceCompleted.resolve();
      }
    });
    const raceWork = await coordinator.delegateWork(owner, {
      profile: 'fast',
      task: 'FAST',
    });
    raceWorkId = raceWork.workId;
    if (coordinator.getWorkStatus(owner, raceWorkId)?.status !== 'completed') {
      await withTimeout(raceCompleted.promise, 5000, 'race work completed');
    }
    unsubRace();
    const raceStop = await coordinator.stopWork(owner, raceWork.workId);
    expect(raceStop.stopped).toBe(false);
    expect(raceStop.alreadyCompleted).toBe(true);
    expect(raceStop.status).toBe('completed');
    expect(raceStop.reason).toBe('already_completed');
    const fastRead = await coordinator.readWorkResult(owner, { workId: raceWork.workId });
    expect(fastRead).toMatchObject({ available: true, text: 'SETTLED_FAST' });

    // (b) Deterministic in-flight race: stopWork called right at run_finished (before run_settled)
    // must observe settled_before_stop and preserve the completed result
    let race2WorkerSessionId = '';
    let race2WorkId = '';
    const stopDuringSettleStarted =
      createDeferred<
        Promise<ReturnType<SecretaryCoordinator['stopWork']> extends Promise<infer R> ? R : never>
      >();
    const unsubRtRace = rt.subscribe({}, (ev) => {
      if (ev.type === 'run_finished' && ev.sessionId === race2WorkerSessionId && race2WorkId) {
        stopDuringSettleStarted.resolve(coordinator.stopWork(owner, race2WorkId));
      }
    });
    const race2Work = await coordinator.delegateWork(owner, {
      profile: 'fast',
      task: 'RACE_INFLIGHT',
    });
    race2WorkerSessionId = race2Work.workerSessionId;
    race2WorkId = race2Work.workId;
    const stopDuringSettlePromise = await withTimeout(
      stopDuringSettleStarted.promise,
      5000,
      'run_finished race hook'
    );
    unsubRtRace();
    const inFlightStopRes = await stopDuringSettlePromise;
    expect(inFlightStopRes).toMatchObject({
      found: true,
      workId: race2WorkId,
      stopped: false,
      alreadyCompleted: true,
      status: 'completed',
      reason: 'settled_before_stop',
    });
    const race2Read = await coordinator.readWorkResult(owner, { workId: race2WorkId });
    expect(race2Read).toMatchObject({ available: true, text: 'SETTLED_FAST' });

    // 3. Broken profile throws and does not leak active works
    await expect(
      coordinator.delegateWork(owner, { profile: 'broken', task: 'WILL_FAIL' })
    ).rejects.toThrow();
    const brokenWork = coordinator.listWorks(owner).find((w) => w.profile === 'broken');
    expect(brokenWork?.status).toBe('failed');

    // 4. Worker HTTP 500 failure settles cleanly as 'failed'
    const failedSettled = createDeferred<SecretaryWorkNotification>();
    const unsubFail = coordinator.subscribe(owner, (n) => {
      if (n.profile === 'fast' && n.status === 'failed') {
        failedSettled.resolve(n);
      }
    });
    const failingWork = await coordinator.delegateWork(owner, {
      profile: 'fast',
      task: 'FAIL_500',
    });
    const failNotif = await withTimeout(failedSettled.promise, 10000, 'worker 500 failed');
    unsubFail();
    expect(failNotif.workId).toBe(failingWork.workId);
    expect(await coordinator.readWorkResult(owner, { workId: failingWork.workId })).toMatchObject({
      found: true,
      available: false,
      status: 'failed',
    });

    // 5. Long-running work is stopped automatically when owner session unloads
    const longWork = await coordinator.delegateWork(owner, {
      profile: 'fast',
      task: 'LONG_WAIT',
    });
    await secSession.unload();
    // Wait briefly for owner unload cleanup to settle the active worker
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    expect(receivedUnloadedCleanup).toBeGreaterThanOrEqual(2);
    const sessionsAfterUnload = await rt.listSessions({ projectId: owner.projectId });
    expect(sessionsAfterUnload.filter((s) => s.isLoaded)).toHaveLength(0);
    expect(
      ['stopped', 'stopping'].includes(
        coordinator.getWorkStatus(owner, longWork.workId)?.status ?? ''
      )
    ).toBe(true);

    // 6. Coordinator close rejects subsequent calls and leaves zero loaded sessions
    await coordinator.close();
    expect(coordinator.isClosed).toBe(true);
    expect(() => coordinator.listWorks(owner)).toThrowError(
      expect.objectContaining({ code: 'RUNTIME_CLOSED' })
    );
    const sessionsFinal = await rt.listSessions({ projectId: owner.projectId });
    expect(sessionsFinal.filter((s) => s.isLoaded)).toHaveLength(0);
    expect(existsSync(join(env.dataDir, 'runtime.lock'))).toBe(true);
  });

  it('surfaces verificationStatus=unverified and toolSummary failures across status, notifications, transientContext, and readWorkResult without falsely failing execution', async () => {
    const env = createIsolatedEnv('mb-m41-toolfail-');
    cleanups.push(() => env.cleanup());

    const allowedFile = join(env.docsDir, 'allowed-budget.txt');
    const forbiddenFile = join(env.restrictedDir, 'secret-doc.txt');
    const secretMarker = 'SENSITIVE_SECRET_TOKEN_98765';
    writeFileSync(allowedFile, 'recovered:2500\n', 'utf8');
    writeFileSync(forbiddenFile, `FORBIDDEN_${secretMarker}`, 'utf8');

    const server = await startMockMagpieServer(async (ctx) => {
      const userText = getLastWireUserText(ctx, 'openai-completions');
      const outputs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');

      // Case A: read_text_file is rejected by scope/policy, yet Worker sends a normal text reply
      if (userText.startsWith('DENIED_THEN_NORMAL_REPLY')) {
        if (outputs.length === 0) {
          await sendWireToolCall(ctx, 'openai-completions', {
            id: 'call_denied_read',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: forbiddenFile },
          });
          return;
        }
        await sendWireText(ctx, 'openai-completions', [
          '我已经处理完毕（未读取受限文件，按常规说明回复）。',
        ]);
        return;
      }

      // Case B: call 1 fails (policy denied on secret file), call 2 succeeds (authorized file) -> recovery
      if (userText.startsWith('FAIL_THEN_RECOVER')) {
        if (outputs.length === 0) {
          await sendWireToolCall(ctx, 'openai-completions', {
            id: 'call_policy_deny',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: forbiddenFile },
          });
          return;
        }
        if (outputs.length === 1) {
          await sendWireToolCall(ctx, 'openai-completions', {
            id: 'call_recover_ok',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: allowedFile },
          });
          return;
        }
        await sendWireText(ctx, 'openai-completions', [`补救读取成功：${outputs[1]}`]);
        return;
      }

      await sendWireText(ctx, 'openai-completions', ['Ack']);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    const readScope = createReadResourceScope({ files: [allowedFile] });
    const coordinator = createSecretaryCoordinator({
      runtime: rt,
      workerProfiles: {
        scope_denied_worker: {
          createWorkerOptions: () => ({
            magpie: {
              baseUrl: server.baseUrl,
              api: 'openai-completions',
              modelId: 'mock-model',
              apiKey: 'mock-key',
            },
            tools: [createReadTextFileTool({ scope: readScope })],
            policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
          }),
        },
        policy_recover_worker: {
          createWorkerOptions: () => ({
            magpie: {
              baseUrl: server.baseUrl,
              api: 'openai-completions',
              modelId: 'mock-model',
              apiKey: 'mock-key',
            },
            tools: [createReadTextFileTool({ scope: readScope })],
            policy: {
              allowedTools: [READ_TEXT_FILE_TOOL_NAME],
              authorize: (ctx) => {
                const rawPath = (ctx.args as { path?: unknown } | undefined)?.path;
                if (typeof rawPath === 'string' && rawPath.includes('secret-doc')) {
                  return { allowed: false, code: 'POLICY_DENIED' };
                }
                return { allowed: true };
              },
            },
            redaction: { secretValues: [secretMarker] },
          }),
        },
      },
    });
    coordinators.push(coordinator);

    const owner: SecretaryOwnerIdentity = {
      projectId: 'proj-tf',
      sessionId: 'sec-tf',
      workspace: env.root,
    };
    await rt.createSession({
      sessionId: owner.sessionId,
      project: { projectId: owner.projectId, workspace: owner.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      tools: coordinator.createSecretaryTools(owner),
      policy: { allowedTools: [...SECRETARY_TOOL_NAMES] },
    });

    // 1. Denied read_text_file + normal text reply -> settled 'completed', but unverified + tool failures visible
    const notifADeferred = createDeferred<SecretaryWorkNotification>();
    const unsubA = coordinator.subscribe(owner, (n) => {
      if (n.profile === 'scope_denied_worker' && n.status === 'completed') {
        notifADeferred.resolve(n);
      }
    });
    const workA = await coordinator.delegateWork(owner, {
      profile: 'scope_denied_worker',
      task: 'DENIED_THEN_NORMAL_REPLY',
      title: '读取受限文件对照',
    });
    const notifA = await withTimeout(notifADeferred.promise, 5000, 'workA settled');
    unsubA();

    // Status & Notification still reflect execution settled & readable, NEVER misrepresenting verified success
    expect(notifA.status).toBe('completed');
    expect(notifA.hasResult).toBe(true);
    expect(notifA.verificationStatus).toBe('unverified');
    expect(notifA.toolSummary).toMatchObject({
      totalCalls: 1,
      succeededCalls: 0,
      failedCalls: 1,
      hadToolFailures: true,
    });
    expect(notifA.toolSummary?.failures).toHaveLength(1);
    expect(notifA.toolSummary?.failures[0]?.toolName).toBe(READ_TEXT_FILE_TOOL_NAME);

    const statusA = coordinator.getWorkStatus(owner, workA.workId);
    expect(statusA).toMatchObject({
      status: 'completed',
      hasResult: true,
      verificationStatus: 'unverified',
      toolSummary: {
        totalCalls: 1,
        succeededCalls: 0,
        failedCalls: 1,
        hadToolFailures: true,
      },
    });

    const transientA = coordinator.buildTransientContext(owner);
    expect(transientA?.content).toContain('verificationStatus=unverified');
    expect(transientA?.content).toContain('failed=1');
    expect(transientA?.content).toContain(READ_TEXT_FILE_TOOL_NAME);
    expect(transientA?.content).not.toContain(secretMarker);

    const readA = await coordinator.readWorkResult(owner, { workId: workA.workId });
    expect(readA).toMatchObject({
      found: true,
      available: true,
      status: 'completed',
      verificationStatus: 'unverified',
      text: '我已经处理完毕（未读取受限文件，按常规说明回复）。',
      toolSummary: {
        totalCalls: 1,
        succeededCalls: 0,
        failedCalls: 1,
        hadToolFailures: true,
      },
    });

    // 2. Policy rejection on call 1 followed by successful recovery on call 2
    const notifBDeferred = createDeferred<SecretaryWorkNotification>();
    const unsubB = coordinator.subscribe(owner, (n) => {
      if (n.profile === 'policy_recover_worker' && n.status === 'completed') {
        notifBDeferred.resolve(n);
      }
    });
    const workB = await coordinator.delegateWork(owner, {
      profile: 'policy_recover_worker',
      task: 'FAIL_THEN_RECOVER',
      title: '失败后补救读取',
    });
    const notifB = await withTimeout(notifBDeferred.promise, 5000, 'workB settled');
    unsubB();

    expect(notifB.status).toBe('completed');
    expect(notifB.verificationStatus).toBe('unverified');
    expect(notifB.toolSummary).toMatchObject({
      totalCalls: 2,
      succeededCalls: 1,
      failedCalls: 1,
      rejectedBeforeExecutionCalls: 1,
      hadToolFailures: true,
      failures: [
        {
          toolName: READ_TEXT_FILE_TOOL_NAME,
          enteredExecution: false,
          stage: 'policy',
          reasonCode: 'POLICY_DENIED',
        },
      ],
    });

    const readB = await coordinator.readWorkResult(owner, { workId: workB.workId });
    expect(readB.available).toBe(true);
    expect(readB.verificationStatus).toBe('unverified');
    expect(readB.text).toContain('recovered:2500');
    expect(readB.toolSummary?.succeededCalls).toBe(1);
    expect(readB.toolSummary?.failedCalls).toBe(1);
    expect(JSON.stringify(notifB)).not.toContain(secretMarker);
    expect(JSON.stringify(readB)).not.toContain(secretMarker);
  });
});
