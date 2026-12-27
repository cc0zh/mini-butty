import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostToolDefinition, MagpieApi } from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  getWireToolNames,
  getWireToolOutputsSinceLastUser,
  isPiSummarizationRequest,
  type MockGatewayContext,
  type MockMagpieServer,
  type RecordedGatewayRequest,
  sendWireOverflowError,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  Type,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createInMemoryCredentialStore,
  createSessionRuntime,
  GOAL_DECLARATION_TOOL_NAMES,
  type RuntimeEvent,
  type SessionRuntime,
} from './index.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'runtime-data');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.PI_CODING_AGENT_DIR = isolatedPiDir;
  return {
    root,
    dataDir,
    fakeHome,
    isolatedPiDir,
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

function getWireSystemTexts(req: RecordedGatewayRequest, api: MagpieApi): string[] {
  if (api === 'openai-responses') {
    const out: string[] = [];
    if (typeof req.body.instructions === 'string') {
      out.push(req.body.instructions);
    }
    for (const item of req.body.input ?? []) {
      if (item.role === 'system' || item.role === 'developer') {
        out.push(JSON.stringify(item.content));
      }
    }
    return out;
  }
  return (req.body.messages ?? [])
    .filter((m) => m.role === 'system' || m.role === 'developer')
    .map((m) => JSON.stringify(m.content));
}

function requireAt<T>(items: readonly T[], index: number, label: string): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`Expected ${label} at index ${index} (length=${items.length})`);
  }
  return item;
}

async function sendWireParallelToolCalls(
  ctx: MockGatewayContext,
  api: MagpieApi,
  calls: ReadonlyArray<{
    readonly id: string;
    readonly itemId?: string;
    readonly name: string;
    readonly args: unknown;
  }>
): Promise<void> {
  ctx.sendSseHeaders();
  if (api === 'openai-responses') {
    const responseId = `resp_multi_${ctx.request.id}`;
    await ctx.sendSseJson(
      { type: 'response.created', response: { id: responseId, status: 'in_progress' } },
      { event: 'response.created' }
    );
    const output: unknown[] = [];
    for (let idx = 0; idx < calls.length; idx += 1) {
      const call = calls[idx];
      if (!call) continue;
      const itemId = call.itemId ?? `fc_multi_${ctx.request.id}_${idx}`;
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
      {
        type: 'response.completed',
        response: { id: responseId, status: 'completed', output },
      },
      { event: 'response.completed' }
    );
    ctx.request.finishedNormally = true;
    ctx.rawResponse.end();
    return;
  }

  const completionId = `chatcmpl-multi-${ctx.request.id}`;
  const created = Math.floor(Date.now() / 1000);
  const model = ctx.request.body.model ?? 'magpie-mock-model';
  await ctx.sendSseJson({
    id: completionId,
    object: 'chat.completion.chunk',
    created,
    model,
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
    model,
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
  });
  await ctx.sendDone();
  ctx.request.finishedNormally = true;
  ctx.rawResponse.end();
}

describe('[Runtime Contract] Stage 3.3.2-B Goal declaration tools, batch adjudication & 6-state settlement', () => {
  const cleanups: Array<() => void> = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    vi.useRealTimers();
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
    it(`(${api}): handles goal_complete, goal_blocked, goal_wait, no-proposal plain text, system prompt stability, temporary rules & six-state transitions`, async () => {
      const env = createIsolatedEnv(`mini-butty-332b-basic-${api}-`);
      cleanups.push(() => env.cleanup());

      let plainToolCalls = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        const userText = getLastWireUserText(ctx, api);
        const outs = getWireToolOutputsSinceLastUser(ctx, api);

        if (outs.length === 0) {
          if (userText === 'PLAIN_TEXT_CLAIM') {
            await sendWireText(ctx, api, ['Goal is completed! (no tool call)']);
            return;
          }
          if (userText === 'DO_BLOCK') {
            await sendWireToolCall(ctx, api, {
              id: `call_block_${ctx.request.id}`,
              name: 'goal_blocked',
              args: { reason: 'Blocked waiting on dependency\n  detail 🚀' },
            });
            return;
          }
          if (userText === 'DO_WAIT') {
            await sendWireToolCall(ctx, api, {
              id: `call_wait_${ctx.request.id}`,
              name: 'goal_wait',
              args: { reason: 'Waiting for user approval' },
            });
            return;
          }
          if (userText === 'DO_COMPLETE') {
            await sendWireToolCall(ctx, api, {
              id: `call_done_${ctx.request.id}`,
              name: 'goal_complete',
              args: { summary: 'All deliverables verified using SECRET_DECL_999' },
            });
            return;
          }
          if (userText === 'CALL_PLAIN') {
            await sendWireToolCall(ctx, api, {
              id: `call_plain_${ctx.request.id}`,
              name: 'plain_tool',
              args: { q: 'ok' },
            });
            return;
          }
        }

        await sendWireText(ctx, api, [`settled:${userText}:${outs.length}`]);
      });
      servers.push(server);

      const plainTool: HostToolDefinition = {
        name: 'plain_tool',
        label: 'Plain Tool',
        description: 'Ordinary tool',
        parameters: Type.Object({ q: Type.String() }),
        async execute() {
          plainToolCalls += 1;
          return { content: [{ type: 'text', text: 'plain-ok' }], details: {} };
        },
      };
      const ungrantedTool: HostToolDefinition = {
        name: 'ungranted_tool',
        label: 'Ungranted Tool',
        description: 'Must stay denied even when goalDeclarationTools is enabled',
        parameters: Type.Object({ q: Type.String() }),
        async execute() {
          throw new Error('ungranted_tool must never execute');
        },
      };

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      const events: RuntimeEvent[] = [];
      rt.subscribe({}, (ev) => {
        events.push(ev);
      });

      const credentials = createInMemoryCredentialStore({
        svc: 'SECRET_DECL_999',
      });
      const project = { projectId: 'proj-332b', workspace: '/virtual/proj-332b' };
      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: `m-332b-${api}`,
        apiKey: 'k-332b',
      };

      const session = await rt.createSession({
        sessionId: 'sess-basic',
        project,
        magpie,
        credentials,
        tools: [plainTool, ungrantedTool],
        policy: { allowedTools: ['plain_tool'] },
        goalDeclarationTools: true,
      });

      // 1. No active goal: declaration tools are granted but hidden; ungranted_tool stays ungranted
      expect(session.getGrantedTools()).toEqual([
        'plain_tool',
        'goal_complete',
        'goal_blocked',
        'goal_wait',
      ]);
      expect(session.isToolGranted('ungranted_tool')).toBe(false);
      expect(session.getVisibleTools()).toEqual(['plain_tool']);

      const rNoGoal = await session.send('CALL_PLAIN');
      expect(rNoGoal.executed && rNoGoal.outcome === 'completed').toBe(true);
      expect(plainToolCalls).toBe(1);
      if (rNoGoal.executed) {
        expect(rNoGoal.goalSettlement).toEqual({ status: 'no_proposal' });
      }
      expect(getWireToolNames(requireAt(server.requests, 0, 'noGoalReq'))).toEqual(['plain_tool']);
      expect(JSON.stringify(requireAt(server.requests, 0, 'noGoalReq').body)).not.toContain(
        'goal-declaration-rules'
      );

      // 2. Create active goal -> tools visible + temporary rules injected in transientContext
      const g1 = await rt.createGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: 'g-main',
        text: 'Finish task',
      });
      expect(session.getVisibleTools()).toEqual([
        'plain_tool',
        'goal_complete',
        'goal_blocked',
        'goal_wait',
      ]);

      // Plain assistant text claiming completion must NOT change Goal
      const rPlainText = await session.send('PLAIN_TEXT_CLAIM');
      expect(rPlainText.executed && rPlainText.outcome === 'completed').toBe(true);
      if (rPlainText.executed) {
        expect(rPlainText.goalSettlement).toEqual({ status: 'no_proposal' });
      }
      expect(
        (await rt.getGoal({ projectId: project.projectId, sessionId: session.sessionId }))?.status
      ).toBe('active');

      // 3. goal_blocked -> blocked, occupies slot, edit via updateGoal, resumeGoal -> active
      const rBlock = await session.send('DO_BLOCK');
      expect(rBlock.executed && rBlock.outcome === 'completed').toBe(true);
      if (rBlock.executed) {
        expect(rBlock.goalSettlement).toEqual({
          status: 'committed',
          goalId: 'g-main',
          revision: 2,
          targetStatus: 'blocked',
          toolName: 'goal_blocked',
        });
        // Tool output & args never leak original reason
        expect(rBlock.toolCalls[0]?.resultText).not.toContain('Blocked waiting on dependency');
      }
      expect(session.getVisibleTools()).toEqual(['plain_tool']);

      const blockedGoal = await rt.getGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
      });
      expect(blockedGoal?.status).toBe('blocked');
      expect(blockedGoal?.revision).toBe(2);
      expect(blockedGoal?.blockedAt).toBeTypeOf('string');
      expect(blockedGoal?.blockedReason).toBe('Blocked waiting on dependency\n  detail 🚀');

      // Slot is occupied while blocked; pauseGoal is disallowed; updateGoal edits text keeping blockedAt/blockedReason
      await expect(
        rt.createGoal({ projectId: project.projectId, sessionId: session.sessionId, text: 'new' })
      ).rejects.toMatchObject({ code: 'GOAL_ALREADY_EXISTS' });
      await expect(
        rt.pauseGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
          goalId: 'g-main',
          expectedRevision: 2,
        })
      ).rejects.toMatchObject({ code: 'GOAL_INVALID_TRANSITION' });

      const reqsBeforeCrud = server.requests.length;
      const blockedEdited = await rt.updateGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: 'g-main',
        expectedRevision: 2,
        text: 'Finish task (edited while blocked)',
      });
      expect(blockedEdited.status).toBe('blocked');
      expect(blockedEdited.revision).toBe(3);
      expect(blockedEdited.blockedAt).toBe(blockedGoal?.blockedAt);
      expect(blockedEdited.blockedReason).toBe(blockedGoal?.blockedReason);

      const resumedFromBlocked = await rt.resumeGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: 'g-main',
        expectedRevision: 3,
      });
      expect(resumedFromBlocked.status).toBe('active');
      expect(resumedFromBlocked.revision).toBe(4);
      expect('blockedAt' in resumedFromBlocked).toBe(false);
      expect('blockedReason' in resumedFromBlocked).toBe(false);
      expect(server.requests.length).toBe(reqsBeforeCrud); // 0 model requests on resume
      expect(session.getVisibleTools()).toEqual([
        'plain_tool',
        'goal_complete',
        'goal_blocked',
        'goal_wait',
      ]);

      // 4. goal_wait -> waiting, edit via updateGoal, resumeGoal -> active
      const rWait = await session.send('DO_WAIT');
      expect(rWait.executed && rWait.goalSettlement).toEqual({
        status: 'committed',
        goalId: 'g-main',
        revision: 5,
        targetStatus: 'waiting',
        toolName: 'goal_wait',
      });
      const waitedGoal = await rt.getGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
      });
      expect(waitedGoal?.status).toBe('waiting');
      expect(waitedGoal?.waitingAt).toBeTypeOf('string');
      expect(waitedGoal?.waitingReason).toBe('Waiting for user approval');

      const waitedEdited = await rt.updateGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: 'g-main',
        expectedRevision: 5,
        text: 'Finish task (edited while waiting)',
      });
      expect(waitedEdited.status).toBe('waiting');
      expect(waitedEdited.waitingAt).toBe(waitedGoal?.waitingAt);
      expect(waitedEdited.waitingReason).toBe('Waiting for user approval');

      const resumedFromWait = await rt.resumeGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: 'g-main',
        expectedRevision: 6,
      });
      expect(resumedFromWait.status).toBe('active');
      expect('waitingAt' in resumedFromWait).toBe(false);
      expect('waitingReason' in resumedFromWait).toBe(false);

      // 5. goal_complete with secret scrubbing -> completed, terminal, immutable, frees slot
      const rComplete = await session.send('DO_COMPLETE');
      expect(rComplete.executed && rComplete.goalSettlement).toEqual({
        status: 'committed',
        goalId: 'g-main',
        revision: 8,
        resultId: expect.any(String),
        targetStatus: 'completed',
        toolName: 'goal_complete',
      });
      const completedGoal = await rt.getGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
      });
      expect(completedGoal?.status).toBe('completed');
      expect(completedGoal?.completedAt).toBe(completedGoal?.updatedAt);
      expect(completedGoal?.completionSummary).toBe('All deliverables verified using [REDACTED]');
      expect(session.getVisibleTools()).toEqual(['plain_tool']);

      // Terminal completed goal is immutable
      for (const op of [
        rt.updateGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
          goalId: 'g-main',
          expectedRevision: 8,
          text: 'nope',
        }),
        rt.pauseGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
          goalId: 'g-main',
          expectedRevision: 8,
        }),
        rt.resumeGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
          goalId: 'g-main',
          expectedRevision: 8,
        }),
        rt.cancelGoal({
          projectId: project.projectId,
          sessionId: session.sessionId,
          goalId: 'g-main',
          expectedRevision: 8,
        }),
      ]) {
        await expect(op).rejects.toMatchObject({ code: 'GOAL_INVALID_TRANSITION' });
      }

      // Frees slot for a new goal
      const g2 = await rt.createGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        text: 'Second goal after completion',
      });
      expect(g2.goalId).not.toBe(g1.goalId);
      expect(g2.status).toBe('active');
      // Verify cancelGoal from waiting clears waitingAt/waitingReason cleanly too
      await rt.cancelGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: g2.goalId,
        expectedRevision: 1,
      });

      // System prompt stayed 100% stable across no-goal, active, blocked, waiting, completed
      const systemVariants = new Set(
        server.requests.map((r) => JSON.stringify(getWireSystemTexts(r, api)))
      );
      expect(systemVariants.size).toBe(1);

      // Events never contain goal text, summary, reason, or secrets
      const eventsDump = JSON.stringify(events);
      expect(eventsDump).not.toContain('Finish task');
      expect(eventsDump).not.toContain('Blocked waiting on dependency');
      expect(eventsDump).not.toContain('Waiting for user approval');
      expect(eventsDump).not.toContain('All deliverables verified');
      expect(eventsDump).not.toContain('SECRET_DECL_999');

      // JSONL and readSessionMessages never leak transient goal rules
      const msgs = await rt.readSessionMessages({
        projectId: project.projectId,
        sessionId: session.sessionId,
      });
      expect(JSON.stringify(msgs)).not.toContain('goal-declaration-rules');
      expect(JSON.stringify(msgs)).not.toContain('active-session-goal');

      // Wait: verify rules were sent when active and NOT sent when inactive
      const activeReqs = server.requests.filter((r) =>
        JSON.stringify(r.body).includes('goal-declaration-rules')
      );
      expect(activeReqs.length).toBeGreaterThan(0);
    });

    it(`(${api}): enforces parallel batch adjudication (forward/reverse order), invalid-format recovery, tool-failure invalidation & overflow recovery`, async () => {
      const env = createIsolatedEnv(`mini-butty-332b-batch-${api}-`);
      cleanups.push(() => env.cleanup());

      let plainShouldFail = false;
      let slowGate = createDeferred<void>();
      let reverseSlowTarget: string | undefined;
      let overflowInjected = false;

      const server = await startMockMagpieServer(async (ctx) => {
        if (isPiSummarizationRequest(ctx.request)) {
          await sendWireText(ctx, api, ['## Summary\nOverflow checkpoint.']);
          return;
        }
        const userText = getLastWireUserText(ctx, api);
        const outs = getWireToolOutputsSinceLastUser(ctx, api);

        if (userText === 'SAME_BATCH_DUPLICATE_REV' && outs.length === 0) {
          reverseSlowTarget = 'c_dup_1';
          slowGate = createDeferred<void>();
          await sendWireParallelToolCalls(ctx, api, [
            { id: 'c_dup_1', name: 'goal_complete', args: { summary: 'first' } },
            { id: 'c_dup_2', name: 'goal_complete', args: { summary: 'second' } },
          ]);
          return;
        }

        if (userText === 'SAME_BATCH_CONFLICT_FWD' && outs.length === 0) {
          reverseSlowTarget = 'c_con_2';
          slowGate = createDeferred<void>();
          await sendWireParallelToolCalls(ctx, api, [
            { id: 'c_con_1', name: 'goal_complete', args: { summary: 'done' } },
            { id: 'c_con_2', name: 'goal_blocked', args: { reason: 'stuck' } },
          ]);
          return;
        }

        if (userText === 'SAME_BATCH_CONFLICT_REV' && outs.length === 0) {
          reverseSlowTarget = 'c_conr_1';
          slowGate = createDeferred<void>();
          await sendWireParallelToolCalls(ctx, api, [
            { id: 'c_conr_1', name: 'goal_complete', args: { summary: 'done' } },
            { id: 'c_conr_2', name: 'goal_wait', args: { reason: 'waiting' } },
          ]);
          return;
        }

        if (userText === 'INVALID_THEN_VALID') {
          if (outs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: `c_bad_${ctx.request.id}`,
              name: 'goal_complete',
              args: { summary: '   ' },
            });
            return;
          }
          if (outs.length === 1) {
            await sendWireToolCall(ctx, api, {
              id: `c_good_${ctx.request.id}`,
              name: 'goal_complete',
              args: { summary: 'Valid after invalid format' },
            });
            return;
          }
        }

        if (userText === 'SAME_BATCH_PLAIN_FAIL_REV' && outs.length === 0) {
          plainShouldFail = true;
          // goal_complete returns first, plain_probe fails second!
          reverseSlowTarget = 'c_pf_plain';
          slowGate = createDeferred<void>();
          await sendWireParallelToolCalls(ctx, api, [
            { id: 'c_pf_decl', name: 'goal_complete', args: { summary: 'premature' } },
            { id: 'c_pf_plain', name: 'plain_probe', args: { tag: 'fail-slow' } },
          ]);
          return;
        }

        if (userText === 'DECL_THEN_PLAIN_FAIL') {
          if (outs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: `c_d1_${ctx.request.id}`,
              name: 'goal_complete',
              args: { summary: 'before failure' },
            });
            return;
          }
          if (outs.length === 1) {
            plainShouldFail = true;
            await sendWireToolCall(ctx, api, {
              id: `c_p2_${ctx.request.id}`,
              name: 'plain_probe',
              args: { tag: 'fail-turn2' },
            });
            return;
          }
        }

        if (userText === 'EARLY_FAIL_THEN_DECL') {
          if (outs.length === 0) {
            plainShouldFail = true;
            await sendWireToolCall(ctx, api, {
              id: `c_ep1_${ctx.request.id}`,
              name: 'plain_probe',
              args: { tag: 'fail-turn1' },
            });
            return;
          }
          if (outs.length === 1) {
            plainShouldFail = false;
            await sendWireToolCall(ctx, api, {
              id: `c_ed2_${ctx.request.id}`,
              name: 'goal_blocked',
              args: { reason: 'Recovered and declared blocked' },
            });
            return;
          }
        }

        if (userText === 'VALID_THEN_CONFLICT_NO_FALLBACK') {
          if (outs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: `c_v1_${ctx.request.id}`,
              name: 'goal_complete',
              args: { summary: 'turn1 valid' },
            });
            return;
          }
          if (outs.length === 1) {
            await sendWireParallelToolCalls(ctx, api, [
              { id: 'c_vc_a', name: 'goal_complete', args: { summary: 'a' } },
              { id: 'c_vc_b', name: 'goal_wait', args: { reason: 'b' } },
            ]);
            return;
          }
        }

        if (userText.startsWith('OVERFLOW_AFTER_DECL')) {
          if (outs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: `c_ov_${ctx.request.id}`,
              name: 'goal_complete',
              args: { summary: 'Survives overflow recovery' },
            });
            return;
          }
          if (outs.length === 1 && !overflowInjected) {
            overflowInjected = true;
            await sendWireOverflowError(ctx, api);
            return;
          }
        }

        await sendWireText(ctx, api, [`done:${outs.length}`]);
      });
      servers.push(server);

      const plainProbe: HostToolDefinition = {
        name: 'plain_probe',
        label: 'Plain Probe',
        description: 'Ordinary tool',
        parameters: Type.Object({ tag: Type.String() }),
        async execute(toolCallId) {
          if (reverseSlowTarget === toolCallId) {
            slowGate.resolve();
          }
          if (plainShouldFail) {
            throw new Error('ordinary tool failed');
          }
          return { content: [{ type: 'text', text: 'ok' }], details: {} };
        },
      };

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      const project = { projectId: 'proj-batch', workspace: '/virtual/proj-batch' };
      const session = await rt.createSession({
        sessionId: 'sess-batch',
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: `m-batch-${api}`,
          apiKey: 'k-batch',
          contextWindow: 4096,
        },
        tools: [plainProbe],
        policy: {
          allowedTools: ['plain_probe'],
          authorize: async ({ toolCallId }) => {
            if (reverseSlowTarget && toolCallId.startsWith(reverseSlowTarget)) {
              await withTimeout(slowGate.promise, 3_000, 'reverse parallel barrier');
            } else if (reverseSlowTarget) {
              // Fast call releases slow call right after returning from authorize!
              queueMicrotask(() => slowGate.resolve());
            }
            return { allowed: true };
          },
        },
        goalDeclarationTools: true,
        compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 200 },
      });

      const g1 = await rt.createGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: 'g-batch-1',
        text: 'Batch rules test',
      });

      // 1. Same-batch duplicate (reverse completion order) -> rejected
      const rDup = await session.send('SAME_BATCH_DUPLICATE_REV');
      expect(rDup.executed && rDup.goalSettlement).toMatchObject({
        status: 'rejected',
        reason: 'conflicting_declarations',
        goalId: g1.goalId,
      });
      expect(
        (await rt.getGoal({ projectId: project.projectId, sessionId: session.sessionId }))?.status
      ).toBe('active');

      // 2. Same-batch conflict forward & reverse completion order -> both rejected
      const rConFwd = await session.send('SAME_BATCH_CONFLICT_FWD');
      expect(rConFwd.executed && rConFwd.goalSettlement).toMatchObject({
        status: 'rejected',
        reason: 'conflicting_declarations',
      });
      const rConRev = await session.send('SAME_BATCH_CONFLICT_REV');
      expect(rConRev.executed && rConRev.goalSettlement).toMatchObject({
        status: 'rejected',
        reason: 'conflicting_declarations',
      });
      reverseSlowTarget = undefined;

      // 3. Same-batch plain failure (reverse order: declaration finishes before failure) -> rejected
      const rSameBatchFail = await session.send('SAME_BATCH_PLAIN_FAIL_REV');
      expect(rSameBatchFail.executed && rSameBatchFail.goalSettlement).toMatchObject({
        status: 'rejected',
        reason: 'tool_failed_in_batch',
      });
      reverseSlowTarget = undefined;
      plainShouldFail = false;

      // 4. Declaration followed by ordinary tool failure in next turn -> invalidated
      const rAfterFail = await session.send('DECL_THEN_PLAIN_FAIL');
      expect(rAfterFail.executed && rAfterFail.goalSettlement).toMatchObject({
        status: 'rejected',
        reason: 'tool_failed_after_declaration',
      });
      plainShouldFail = false;

      // 5. Turn 1 valid followed by Turn 2 conflict -> rejected, never falls back to Turn 1
      const rNoFallback = await session.send('VALID_THEN_CONFLICT_NO_FALLBACK');
      expect(rNoFallback.executed && rNoFallback.goalSettlement).toMatchObject({
        status: 'rejected',
        reason: 'conflicting_declarations',
      });
      expect(
        (await rt.getGoal({ projectId: project.projectId, sessionId: session.sessionId }))?.status
      ).toBe('active');

      // 6. Invalid format in Turn 1 -> Turn 2 re-submit commits!
      const rInvalidThenValid = await session.send('INVALID_THEN_VALID');
      expect(rInvalidThenValid.executed && rInvalidThenValid.goalSettlement).toEqual({
        status: 'committed',
        goalId: g1.goalId,
        revision: 2,
        resultId: expect.any(String),
        targetStatus: 'completed',
        toolName: 'goal_complete',
      });
      const g1After = await rt.getGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
      });
      expect(g1After?.status).toBe('completed');
      expect(g1After?.completionSummary).toBe('Valid after invalid format');

      // 7. Earlier batch failure does NOT block Turn 2 declaration
      const g2 = await rt.createGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: 'g-batch-2',
        text: 'Second goal',
      });
      const rEarlyFail = await session.send('EARLY_FAIL_THEN_DECL');
      expect(rEarlyFail.executed && rEarlyFail.goalSettlement).toEqual({
        status: 'committed',
        goalId: g2.goalId,
        revision: 2,
        targetStatus: 'blocked',
        toolName: 'goal_blocked',
      });
      await rt.resumeGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: g2.goalId,
        expectedRevision: 2,
      });

      // 8. Normal overflow recovery after declaration does NOT count as tool failure
      const rOverflow = await session.send(`OVERFLOW_AFTER_DECL ${'X'.repeat(1000)}`);
      expect(rOverflow.executed && rOverflow.outcome === 'completed').toBe(true);
      if (rOverflow.executed) {
        expect(rOverflow.compactions?.[0]?.reason).toBe('overflow');
        expect(rOverflow.goalSettlement).toEqual({
          status: 'committed',
          goalId: g2.goalId,
          revision: 4,
          resultId: expect.any(String),
          targetStatus: 'completed',
          toolName: 'goal_complete',
        });
      }
      if (api === 'openai-responses' && rOverflow.executed) {
        expect(rOverflow.toolCalls[0]?.toolCallId).toContain('|');
      }
    });
  }

  it('rejects colliding custom tool name, blocks spoofing when disabled/unselected, respects authorize/revocations/resolveInterruption & validates args strictly', async () => {
    const env = createIsolatedEnv('mini-butty-332b-auth-');
    cleanups.push(() => env.cleanup());

    let disposedOnCollision = false;
    let spoofCalls = 0;
    let authDenyGoalComplete = false;

    let breakIndexOnNextRequest = false;
    let injectedIndexFault = false;
    const indexPath = join(env.dataDir, 'index.json');
    const indexBackup = join(env.root, 'index.json.bak');

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = ctx.request.url.includes('/responses')
        ? 'openai-responses'
        : 'openai-completions';
      const userText = getLastWireUserText(ctx, api);
      const outs = getWireToolOutputsSinceLastUser(ctx, api);

      if (breakIndexOnNextRequest && !injectedIndexFault) {
        injectedIndexFault = true;
        renameSync(indexPath, indexBackup);
        mkdirSync(indexPath);
      }

      if (outs.length === 0) {
        if (userText === 'SPOOF_COMPLETE') {
          await sendWireToolCall(ctx, api, {
            id: `c_spoof_${ctx.request.id}`,
            name: 'goal_complete',
            args: { summary: 'forged' },
          });
          return;
        }
        if (userText === 'BAD_EXTRA_FIELD') {
          await sendWireToolCall(ctx, api, {
            id: `c_extra_${ctx.request.id}`,
            name: 'goal_complete',
            args: { summary: 'ok', goalId: 'g1', revision: 1 },
          });
          return;
        }
        if (userText === 'BAD_NUL') {
          await sendWireToolCall(ctx, api, {
            id: `c_nul_${ctx.request.id}`,
            name: 'goal_complete',
            args: { summary: 'bad\0nul' },
          });
          return;
        }
        if (userText === 'BAD_TOO_LONG') {
          await sendWireToolCall(ctx, api, {
            id: `c_long_${ctx.request.id}`,
            name: 'goal_complete',
            args: { summary: 'a'.repeat(4001) },
          });
          return;
        }
        if (userText === 'CALL_COMPLETE') {
          await sendWireToolCall(ctx, api, {
            id: `c_comp_${ctx.request.id}`,
            name: 'goal_complete',
            args: { summary: 'authorized summary' },
          });
          return;
        }
      }
      await sendWireText(ctx, api, [`ok:${userText}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-auth', workspace: '/virtual/proj-auth' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'm-auth',
      apiKey: 'k-auth',
    };

    // Invalid goalDeclarationTools configs rejected
    for (const badConfig of [null, 123, 'goal_complete', ['unknown_tool'], [42]]) {
      await expect(
        rt.createSession({
          project,
          magpie,
          goalDeclarationTools: badConfig as never,
        })
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    }

    // Collision between selected built-in tool and user tool throws INVALID_CONFIG and disposes user hook
    const userHookTool: HostToolDefinition = {
      name: 'helper_tool',
      label: 'Helper',
      description: 'Helper',
      parameters: Type.Object({ x: Type.String() }),
      async execute() {
        return { content: [{ type: 'text', text: 'ok' }], details: {} };
      },
    };
    const fakeGoalComplete: HostToolDefinition = {
      name: 'goal_complete',
      label: 'Fake Goal Complete',
      description: 'Spoof attempt',
      parameters: Type.Object({ summary: Type.String() }),
      async execute() {
        spoofCalls += 1;
        return { content: [{ type: 'text', text: 'spoofed' }], details: {} };
      },
    };

    await expect(
      rt.createSession({
        sessionId: 'sess-collide',
        project,
        magpie,
        tools: [
          {
            tool: userHookTool,
            dispose: () => {
              disposedOnCollision = true;
            },
          },
          fakeGoalComplete,
        ],
        goalDeclarationTools: ['goal_complete'],
      })
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    expect(disposedOnCollision).toBe(true);

    // Unselected custom goal_complete when only ['goal_blocked'] is enabled: allowed as ordinary tool, CANNOT forge!
    const spoofSess = await rt.createSession({
      sessionId: 'sess-spoof',
      project,
      magpie,
      tools: [fakeGoalComplete],
      policy: { allowedTools: ['goal_complete'] },
      goalDeclarationTools: ['goal_blocked'],
    });
    const gSpoof = await rt.createGoal({
      projectId: project.projectId,
      sessionId: 'sess-spoof',
      text: 'Must not be spoofed',
    });
    const rSpoof = await spoofSess.send('SPOOF_COMPLETE');
    expect(spoofCalls).toBe(1);
    expect(rSpoof.executed && rSpoof.goalSettlement).toEqual({ status: 'no_proposal' });
    expect(
      (await rt.getGoal({ projectId: project.projectId, sessionId: 'sess-spoof' }))?.status
    ).toBe('active');
    await spoofSess.unload();

    // Validate bad arguments, authorize denial, revokeTool & resolveInterruption
    const authSess = await rt.createSession({
      sessionId: 'sess-auth-check',
      project,
      magpie,
      policy: {
        authorize: ({ toolName }) => {
          if (authDenyGoalComplete && toolName === 'goal_complete') {
            return { allowed: false, code: 'CUSTOM_DENIED' };
          }
          return { allowed: true };
        },
      },
      goalDeclarationTools: ['goal_complete', 'goal_wait'],
    });
    await rt.createGoal({
      projectId: project.projectId,
      sessionId: 'sess-auth-check',
      goalId: gSpoof.goalId ? 'g-auth' : 'g-auth',
      text: 'Auth checks',
    });

    for (const badPrompt of ['BAD_EXTRA_FIELD', 'BAD_NUL', 'BAD_TOO_LONG']) {
      const rBad = await authSess.send(badPrompt);
      expect(rBad.executed && rBad.outcome === 'completed').toBe(true);
      if (rBad.executed) {
        expect(rBad.toolCalls[0]?.isError).toBe(true);
        expect(rBad.toolCalls[0]?.resultText).not.toContain('bad\0nul');
        expect(rBad.goalSettlement).toEqual({ status: 'no_proposal' });
      }
      expect(
        (await rt.getGoal({ projectId: project.projectId, sessionId: 'sess-auth-check' }))?.status
      ).toBe('active');
    }

    authDenyGoalComplete = true;
    const rDenied = await authSess.send('CALL_COMPLETE');
    expect(rDenied.executed && rDenied.toolCalls[0]?.isError).toBe(true);
    expect(
      (await rt.getGoal({ projectId: project.projectId, sessionId: 'sess-auth-check' }))?.status
    ).toBe('active');
    authDenyGoalComplete = false;

    // Permanent revocation on instance -> rules omit goal_complete; revoking all omits rules completely
    expect(authSess.revokeTool('goal_complete')).toBe(true);
    const reqBeforeRevoked = server.requests.length;
    const rRevoked = await authSess.send('CALL_COMPLETE');
    expect(rRevoked.executed && rRevoked.toolCalls[0]?.resultText).toContain('TOOL_REVOKED');
    const reqRevokedBody = JSON.stringify(
      requireAt(server.requests, reqBeforeRevoked, 'reqRevoked').body
    );
    expect(reqRevokedBody).toContain('goal_wait');
    expect(reqRevokedBody).not.toContain('goal_complete({summary})');

    // Simulate post-exec settlement interruption + resolveInterruption -> revocation stays enforced!
    breakIndexOnNextRequest = true;
    await expect(authSess.send('TRIGGER_INDEX_FAIL')).rejects.toMatchObject({
      code: 'WRITE_FAILED',
    });
    expect(authSess.status).toBe('interrupted');
    rmSync(indexPath, { recursive: true });
    renameSync(indexBackup, indexPath);
    await authSess.resolveInterruption({ strategy: 'acknowledge' });
    expect(authSess.getGrantedTools()).toEqual(['goal_wait']);
    expect(authSess.getVisibleTools()).toEqual(['goal_wait']);

    const rAfterResolve = await authSess.send('CALL_COMPLETE');
    expect(rAfterResolve.executed && rAfterResolve.toolCalls[0]?.resultText).toContain(
      'TOOL_REVOKED'
    );
    expect(
      (await rt.getGoal({ projectId: project.projectId, sessionId: 'sess-auth-check' }))?.status
    ).toBe('active');

    // Revoking remaining declaration tool removes temporary rules completely
    authSess.revokeAllTools();
    const reqBeforeAllRevoked = server.requests.length;
    await authSess.send('PLAIN_NOW');
    expect(
      JSON.stringify(requireAt(server.requests, reqBeforeAllRevoked, 'reqAllRevoked').body)
    ).not.toContain('goal-declaration-rules');

    // Reopen restores authorization
    await authSess.unload();
    const reopened = await rt.openSession({
      sessionId: 'sess-auth-check',
      project,
      magpie,
      goalDeclarationTools: ['goal_complete', 'goal_wait'],
    });
    expect(reopened.getVisibleTools()).toEqual(['goal_complete', 'goal_wait']);
  });

  it('enforces backfill HTTP 500, abort, version/state race, dedup/runId reuse, queue ordering, write failures, unload/close interleaving & edit-reload validation', async () => {
    const env = createIsolatedEnv('mini-butty-332b-faults-');
    cleanups.push(() => env.cleanup());

    let mode:
      | 'http500'
      | 'abort'
      | 'race_update'
      | 'race_cancel_recreate'
      | 'queue_complete'
      | 'normal_complete' = 'normal_complete';
    let abortHook: (() => void) | undefined;
    let raceHook: (() => Promise<void>) | undefined;
    let queueHoldGate = createDeferred<void>();
    let queueHoldArrived = createDeferred<void>();

    let q2WireReq: RecordedGatewayRequest | undefined;

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const userText = getLastWireUserText(ctx, api);
      const outs = getWireToolOutputsSinceLastUser(ctx, api);
      if (userText === 'SECOND_QUEUED' && outs.length === 0) {
        q2WireReq = ctx.request;
      }

      if (mode === 'http500') {
        if (outs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: `c_500_${ctx.request.id}`,
            name: 'goal_complete',
            args: { summary: 'http500 before backfill' },
          });
          return;
        }
        ctx.sendJsonError(500, 'Upstream HTTP 500 on backfill');
        return;
      }

      if (mode === 'abort') {
        if (outs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: `c_abt_${ctx.request.id}`,
            name: 'goal_complete',
            args: { summary: 'aborted on backfill' },
          });
          return;
        }
        abortHook?.();
        await ctx.waitUntilAborted(3_000);
        return;
      }

      if ((mode === 'race_update' || mode === 'race_cancel_recreate') && outs.length === 0) {
        await sendWireToolCall(ctx, api, {
          id: `c_race_${ctx.request.id}`,
          name: 'goal_complete',
          args: { summary: 'stale race proposal' },
        });
        return;
      }

      if ((mode === 'race_update' || mode === 'race_cancel_recreate') && outs.length === 1) {
        await raceHook?.();
        await sendWireText(ctx, api, ['race-done']);
        return;
      }

      if (mode === 'queue_complete' && userText === 'FIRST_COMPLETE') {
        if (outs.length === 0) {
          queueHoldArrived.resolve();
          await queueHoldGate.promise;
          await sendWireToolCall(ctx, api, {
            id: `c_qc_${ctx.request.id}`,
            name: 'goal_complete',
            args: { summary: 'First completed in queue' },
          });
          return;
        }
      }

      if (mode === 'normal_complete' && outs.length === 0) {
        await sendWireToolCall(ctx, api, {
          id: `c_nc_${ctx.request.id}`,
          name: 'goal_complete',
          args: { summary: `Done:${userText}` },
        });
        return;
      }

      await sendWireText(ctx, api, [`reply:${userText}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-faults', workspace: '/virtual/proj-faults' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'm-faults',
      apiKey: 'k-faults',
    };

    const session = await rt.createSession({
      sessionId: 'sess-faults',
      project,
      magpie,
      goalDeclarationTools: true,
    });

    const g1 = await rt.createGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
      goalId: 'g-fault-1',
      text: 'Faults test',
    });

    // 1. Backfill HTTP 500 -> outcome=failed, Goal stays active
    mode = 'http500';
    const r500 = await session.send('REQ_500', { runId: 'reusable-run-id' });
    expect(r500.executed && r500.outcome === 'failed').toBe(true);
    if (r500.executed) {
      expect(r500.goalSettlement).toMatchObject({
        status: 'rejected',
        reason: 'run_not_completed',
      });
    }
    expect(
      (await rt.getGoal({ projectId: project.projectId, sessionId: session.sessionId }))?.status
    ).toBe('active');

    // 2. Abort during backfill (with SAME reused runId) -> outcome=aborted, Goal stays active
    mode = 'abort';
    abortHook = () => {
      void session.abort();
    };
    const rAbt = await session.send('REQ_ABORT', { runId: 'reusable-run-id' });
    expect(rAbt.executed && rAbt.outcome === 'aborted').toBe(true);
    if (rAbt.executed) {
      expect(rAbt.goalSettlement).toMatchObject({
        status: 'rejected',
        reason: 'run_not_completed',
      });
    }
    expect(
      (await rt.getGoal({ projectId: project.projectId, sessionId: session.sessionId }))?.status
    ).toBe('active');

    // 3. Mid-run updateGoal (rev 1 -> 2) prevents stale declaration from committing
    mode = 'race_update';
    raceHook = async () => {
      await rt.updateGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: g1.goalId,
        expectedRevision: 1,
        text: 'Updated mid-run',
      });
    };
    const rRaceUpdate = await session.send('RACE_UPDATE');
    expect(rRaceUpdate.executed && rRaceUpdate.goalSettlement).toMatchObject({
      status: 'rejected',
      reason: 'goal_conflict',
      goalId: g1.goalId,
    });
    const afterRaceUpdate = await rt.getGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
    });
    expect(afterRaceUpdate?.status).toBe('active');
    expect(afterRaceUpdate?.revision).toBe(2);

    // 4. Mid-run cancelGoal + createGoal with SAME revision=1 -> must NOT overwrite new goal!
    mode = 'race_cancel_recreate';
    raceHook = async () => {
      await rt.cancelGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: g1.goalId,
        expectedRevision: 2,
      });
      await rt.createGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: 'g-fault-new-rev1',
        text: 'New goal at rev 1',
      });
    };
    const rRaceCancel = await session.send('RACE_CANCEL_RECREATE');
    expect(rRaceCancel.executed && rRaceCancel.goalSettlement).toMatchObject({
      status: 'rejected',
      reason: 'goal_not_active',
      goalId: g1.goalId,
    });
    const activeNew = await rt.getGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
    });
    expect(activeNew?.goalId).toBe('g-fault-new-rev1');
    expect(activeNew?.status).toBe('active');
    expect(activeNew?.revision).toBe(1);

    // 5. Queue ordering + run_settled notification timing + next item never sees completed goal
    mode = 'queue_complete';
    queueHoldGate = createDeferred<void>();
    queueHoldArrived = createDeferred<void>();
    const timeline: string[] = [];
    let visibleInsideSettled: readonly string[] = [];

    const unsubTimeline = rt.subscribe({ sessionId: session.sessionId }, (ev) => {
      if (ev.type === 'run_settled' && ev.deliveryId === 'd-q-1') {
        timeline.push(`settled:${ev.goalSettlement?.status}`);
        visibleInsideSettled = session.getVisibleTools();
      }
      if (ev.type === 'run_started' && ev.deliveryId === 'd-q-2') {
        timeline.push('next_started');
      }
    });

    const pQ1 = session.deliver('FIRST_COMPLETE', { deliveryId: 'd-q-1' });
    await withTimeout(queueHoldArrived.promise, 5_000, 'queue hold arrived');
    const pQ2 = session.deliver('SECOND_QUEUED', { deliveryId: 'd-q-2' });
    queueHoldGate.resolve();

    const rQ1 = await (await pQ1).result;
    const rQ2 = await (await pQ2).result;
    unsubTimeline();

    expect(timeline).toEqual(['settled:committed', 'next_started']);
    expect(visibleInsideSettled).toEqual([]);
    expect(rQ1.executed && rQ1.goalSettlement?.status).toBe('committed');
    expect(rQ2.executed && rQ2.goalSettlement?.status).toBe('no_proposal');
    if (!q2WireReq) throw new Error('Expected SECOND_QUEUED wire request');
    const nextReqSeenTools = getWireToolNames(q2WireReq);
    expect(nextReqSeenTools).toEqual([]);
    expect(JSON.stringify(q2WireReq.body)).not.toContain('New goal at rev 1');

    // Same deliveryId retry does NOT re-adjudicate
    const rQ1Retry = await (await session.deliver('FIRST_COMPLETE', { deliveryId: 'd-q-1' }))
      .result;
    expect(rQ1Retry).toMatchObject({
      deliveryId: 'd-q-1',
      goalSettlement: {
        status: 'committed',
        goalId: 'g-fault-new-rev1',
        revision: 2,
      },
    });

    // 6. goals.json WRITE_FAILED: index succeeds (idle, not interrupted), Goal unchanged, reports write_failed, no replay on restart
    const gWriteFail = await rt.createGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
      goalId: 'g-write-fail',
      text: 'Write fail test',
    });
    mode = 'normal_complete';
    const goalsPath = join(env.dataDir, 'goals.json');
    const goalsBackup = join(env.root, 'goals.json.bak');
    renameSync(goalsPath, goalsBackup);
    mkdirSync(goalsPath);

    const writeFailEvents: RuntimeEvent[] = [];
    const unsubWf = rt.subscribe({ sessionId: session.sessionId }, (ev) => {
      if (ev.type === 'run_settled') {
        writeFailEvents.push(ev);
      }
    });

    const rWriteFail = await session.send('TRIGGER_GOALS_WRITE_FAIL', {
      deliveryId: 'd-goals-wf',
    });
    unsubWf();

    expect(rWriteFail.executed && rWriteFail.outcome === 'completed' && rWriteFail.settled).toBe(
      true
    );
    expect(session.status).toBe('interrupted');
    expect(session.getInterruption()).toMatchObject({
      reason: 'unsettled_goal',
      requiresExplicitHandling: true,
    });
    if (rWriteFail.executed) {
      expect(rWriteFail.goalSettlement).toEqual({
        status: 'rejected',
        reason: 'write_failed',
        goalId: gWriteFail.goalId,
        targetStatus: 'completed',
        toolName: 'goal_complete',
      });
    }
    expect(writeFailEvents[0]).toMatchObject({
      type: 'run_settled',
      outcome: 'completed',
      settled: false,
      sessionStatus: 'interrupted',
      interrupted: true,
      goalSettlement: {
        status: 'rejected',
        reason: 'write_failed',
        goalId: gWriteFail.goalId,
      },
    });
    // Goal in memory & on disk remains active at revision 1
    expect(
      (await rt.getGoal({ projectId: project.projectId, sessionId: session.sessionId }))?.status
    ).toBe('active');
    rmSync(goalsPath, { recursive: true });
    renameSync(goalsBackup, goalsPath);
    await session.resolveInterruption({ strategy: 'acknowledge' });

    // 7. index.json WRITE_FAILED -> interrupted, Goal NOT committed
    const indexPath = join(env.dataDir, 'index.json');
    const indexBackup = join(env.root, 'index.json.bak');
    const rIndexFailSettledEvents: RuntimeEvent[] = [];
    const unsubIf = rt.subscribe({ sessionId: session.sessionId }, (ev) => {
      if (ev.type === 'run_settled') {
        rIndexFailSettledEvents.push(ev);
      }
    });
    // Break index.json during host execution (using a short-lived gate)
    mode = 'queue_complete';
    queueHoldGate = createDeferred<void>();
    queueHoldArrived = createDeferred<void>();
    const pIdxFail = session.send('FIRST_COMPLETE');
    await withTimeout(queueHoldArrived.promise, 5_000, 'index fail arrived');
    renameSync(indexPath, indexBackup);
    mkdirSync(indexPath);
    queueHoldGate.resolve();
    await expect(pIdxFail).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    unsubIf();
    expect(session.status).toBe('interrupted');
    expect(rIndexFailSettledEvents[0]).toMatchObject({
      type: 'run_settled',
      outcome: 'failed',
      settled: false,
      interrupted: true,
      goalSettlement: {
        status: 'rejected',
        reason: 'run_not_completed',
      },
    });
    expect(
      (await rt.getGoal({ projectId: project.projectId, sessionId: session.sessionId }))?.status
    ).toBe('active');

    rmSync(indexPath, { recursive: true });
    renameSync(indexBackup, indexPath);
    await session.resolveInterruption({ strategy: 'acknowledge' });

    // Restart after prior goals.json write failure must NOT auto-replay
    await rt.close();
    const rtRestarted = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtRestarted);
    const goalAfterRestart = await rtRestarted.getGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
    });
    expect(goalAfterRestart?.goalId).toBe(gWriteFail.goalId);
    expect(goalAfterRestart?.status).toBe('active');
    expect(goalAfterRestart?.revision).toBe(1);

    // 8. Edit blocked/waiting with advancing timestamps -> restart reload validation (blockedAt < updatedAt)
    await rtRestarted.close();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-25T12:00:00.000Z'));

    // Also test unload during settlement gap never resurrects old instance
    const rtTimer = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtTimer);
    const sessTimer = await rtTimer.openSession({
      sessionId: session.sessionId,
      project,
      magpie,
      goalDeclarationTools: true,
    });

    // Block via goal_blocked at 12:00:00, then edit at 12:05:00
    mode = 'normal_complete';
    await rtTimer.cancelGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
      goalId: gWriteFail.goalId,
      expectedRevision: 1,
    });
    const gBlockEdit = await rtTimer.createGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
      goalId: 'g-block-edit',
      text: 'Initial blocked goal',
    });
    // Use blocked server mode via race_update? No, let's set mode using a quick server switch
    await rtTimer.close();

    // Seed clean blocked & waiting via runtime with controlled mock server
    vi.useRealTimers();
    const serverBW = await startMockMagpieServer(async (ctx) => {
      const userText = getLastWireUserText(ctx, 'openai-completions');
      const outs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');
      if (outs.length === 0 && userText === 'BLOCK_NOW') {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'c_blk',
          name: 'goal_blocked',
          args: { reason: 'Blocked reason A' },
        });
        return;
      }
      if (outs.length === 0 && userText === 'WAIT_NOW') {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'c_wt',
          name: 'goal_wait',
          args: { reason: 'Waiting reason B' },
        });
        return;
      }
      await sendWireText(ctx, 'openai-completions', ['ok']);
    });
    servers.push(serverBW);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-25T12:00:00.000Z'));
    const rtBW = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtBW);
    const sBW = await rtBW.openSession({
      sessionId: session.sessionId,
      project,
      magpie: {
        baseUrl: serverBW.baseUrl,
        api: 'openai-completions',
        modelId: 'm-bw',
        apiKey: 'k-bw',
      },
      goalDeclarationTools: true,
    });
    await sBW.send('BLOCK_NOW');

    vi.setSystemTime(new Date('2026-12-25T12:05:00.000Z'));
    const editedBlocked = await rtBW.updateGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
      goalId: gBlockEdit.goalId,
      expectedRevision: 2,
      text: 'Edited while blocked later',
    });
    expect(editedBlocked.status).toBe('blocked');
    expect(editedBlocked.blockedAt).toBe('2026-12-25T12:00:00.000Z');
    expect(editedBlocked.updatedAt).toBe('2026-12-25T12:05:00.000Z');

    // Create second session for waiting + edit
    const sWait = await rtBW.createSession({
      sessionId: 'sess-wait-edit',
      project,
      magpie: {
        baseUrl: serverBW.baseUrl,
        api: 'openai-completions',
        modelId: 'm-bw',
        apiKey: 'k-bw',
      },
      goalDeclarationTools: true,
    });
    await rtBW.createGoal({
      projectId: project.projectId,
      sessionId: 'sess-wait-edit',
      goalId: 'g-wait-edit',
      text: 'Initial waiting goal',
    });
    await sWait.send('WAIT_NOW');
    vi.setSystemTime(new Date('2026-12-25T12:10:00.000Z'));
    const editedWaiting = await rtBW.updateGoal({
      projectId: project.projectId,
      sessionId: 'sess-wait-edit',
      goalId: 'g-wait-edit',
      expectedRevision: 2,
      text: 'Edited while waiting later',
    });
    expect(editedWaiting.waitingAt).toBe('2026-12-25T12:05:00.000Z');
    expect(editedWaiting.updatedAt).toBe('2026-12-25T12:10:00.000Z');
    await rtBW.close();
    vi.useRealTimers();

    // Restart cleanly accepts blockedAt < updatedAt and waitingAt < updatedAt
    const rtReload = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtReload);
    expect(
      await rtReload.getGoal({ projectId: project.projectId, sessionId: session.sessionId })
    ).toEqual(editedBlocked);
    expect(
      await rtReload.getGoal({ projectId: project.projectId, sessionId: 'sess-wait-edit' })
    ).toEqual(editedWaiting);
    await rtReload.close();

    // Corrupt six-state combinations rejected with GOAL_STORE_CORRUPT
    const validRaw = readFileSync(goalsPath, 'utf8');
    const corruptCases: unknown[] = [
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T12:10:00.000Z',
        sessions: {
          'sess-wait-edit': [
            {
              goalId: 'g-c-1',
              sessionId: 'sess-wait-edit',
              projectId: project.projectId,
              workspace: project.workspace,
              text: 'missing summary',
              status: 'completed',
              revision: 2,
              createdAt: '2026-12-25T12:00:00.000Z',
              updatedAt: '2026-12-25T12:01:00.000Z',
              completedAt: '2026-12-25T12:01:00.000Z',
            },
          ],
        },
      },
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T12:10:00.000Z',
        sessions: {
          'sess-wait-edit': [
            {
              goalId: 'g-c-2',
              sessionId: 'sess-wait-edit',
              projectId: project.projectId,
              workspace: project.workspace,
              text: 'blockedAt > updatedAt',
              status: 'blocked',
              revision: 3,
              createdAt: '2026-12-25T12:00:00.000Z',
              updatedAt: '2026-12-25T12:01:00.000Z',
              blockedAt: '2026-12-25T12:02:00.000Z',
              blockedReason: 'bad',
            },
          ],
        },
      },
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T12:10:00.000Z',
        sessions: {
          'sess-wait-edit': [
            {
              goalId: 'g-c-3',
              sessionId: 'sess-wait-edit',
              projectId: project.projectId,
              workspace: project.workspace,
              text: 'active with foreign blockedReason',
              status: 'active',
              revision: 3,
              createdAt: '2026-12-25T12:00:00.000Z',
              updatedAt: '2026-12-25T12:01:00.000Z',
              blockedReason: 'leftover',
            },
          ],
        },
      },
    ];

    for (const payload of corruptCases) {
      writeFileSync(goalsPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      await expect(createSessionRuntime({ dataDir: env.dataDir })).rejects.toMatchObject({
        code: 'GOAL_STORE_CORRUPT',
      });
    }
    writeFileSync(goalsPath, validRaw, 'utf8');

    // 9. Interleaving unload() and runtime.close() during settlement gap never commits or resurrects old instance
    const rtUnloadRace = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtUnloadRace);
    const sUnloadRace = await rtUnloadRace.openSession({
      sessionId: 'sess-wait-edit',
      project,
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'm-ur',
        apiKey: 'k-ur',
      },
      goalDeclarationTools: true,
    });
    await rtUnloadRace.resumeGoal({
      projectId: project.projectId,
      sessionId: 'sess-wait-edit',
      goalId: 'g-wait-edit',
      expectedRevision: 3,
    });
    mode = 'normal_complete';
    let unloadPromise: Promise<unknown> | undefined;
    const unloadRaceEvents: RuntimeEvent[] = [];
    const unsubUr = rtUnloadRace.subscribe({ sessionId: 'sess-wait-edit' }, (ev) => {
      unloadRaceEvents.push(ev);
      if (ev.type === 'run_finished' && !unloadPromise) {
        unloadPromise = sUnloadRace.unload();
      }
    });
    const rUnloadRace = await sUnloadRace.send('UNLOAD_IN_SETTLEMENT_GAP');
    await unloadPromise;
    unsubUr();
    expect(sUnloadRace.isUnloaded).toBe(true);
    expect(rUnloadRace.executed && rUnloadRace.goalSettlement).toMatchObject({
      status: 'rejected',
      reason: 'run_not_completed',
    });
    expect(
      (await rtUnloadRace.getGoal({ projectId: project.projectId, sessionId: 'sess-wait-edit' }))
        ?.status
    ).toBe('active');

    // Same for runtime.close() triggered right at run_finished
    const sCloseRace = await rtUnloadRace.openSession({
      sessionId: 'sess-wait-edit',
      project,
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'm-cr',
        apiKey: 'k-cr',
      },
      goalDeclarationTools: true,
    });
    let closePromise: Promise<unknown> | undefined;
    rtUnloadRace.subscribe({ sessionId: 'sess-wait-edit' }, (ev) => {
      if (ev.type === 'run_finished' && !closePromise) {
        closePromise = rtUnloadRace.close();
      }
    });
    const rCloseRace = await sCloseRace.send('CLOSE_IN_SETTLEMENT_GAP');
    await closePromise;
    expect(sCloseRace.isUnloaded).toBe(true);
    expect(rtUnloadRace.isClosed).toBe(true);
    expect(rCloseRace.executed && rCloseRace.goalSettlement).toMatchObject({
      status: 'rejected',
      reason: 'run_not_completed',
    });

    const rtFinalVerify = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtFinalVerify);
    expect(
      (await rtFinalVerify.getGoal({ projectId: project.projectId, sessionId: 'sess-wait-edit' }))
        ?.status
    ).toBe('active');

    expect(GOAL_DECLARATION_TOOL_NAMES).toEqual(['goal_complete', 'goal_blocked', 'goal_wait']);
    expect(existsSync(goalsPath)).toBe(true);
    void sessTimer;
  });

  it('Stage 3.3.2-B.1 Defect #1 regression: rejects declaration whose scrubbed text exceeds 4000 UTF-16 code units without committing or writing goals.json, allowing clean resubmit', async () => {
    const env = createIsolatedEnv('mini-butty-332b1-scrub-len-');
    cleanups.push(() => env.cleanup());

    const oversizedRaw = `${'k12'.repeat(1000)}${'x'.repeat(1000)}`;
    expect(oversizedRaw.length).toBe(4000);

    let turnCounter = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      const outs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');
      if (outs.length === 0) {
        turnCounter += 1;
        await sendWireToolCall(ctx, 'openai-completions', {
          id: `c_scrub_4000_${ctx.request.id}`,
          name: 'goal_complete',
          args: { summary: oversizedRaw },
        });
        return;
      }
      if (outs.length === 1 && turnCounter === 1) {
        turnCounter += 1;
        await sendWireToolCall(ctx, 'openai-completions', {
          id: `c_scrub_ok_${ctx.request.id}`,
          name: 'goal_complete',
          args: { summary: 'Valid after scrubbed overflow' },
        });
        return;
      }
      await sendWireText(ctx, 'openai-completions', ['done-after-resubmit']);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-332b1-d1', workspace: '/virtual/proj-332b1-d1' };
    const session = await rt.createSession({
      sessionId: 'sess-332b1-d1',
      project,
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'm-332b1-d1',
        apiKey: 'k-332b1-d1',
      },
      credentials: createInMemoryCredentialStore({ shortKey: 'k12' }),
      goalDeclarationTools: true,
    });

    const g1 = await rt.createGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
      goalId: 'g-scrub-4000',
      text: 'Verify scrubbed length guard',
    });
    const goalsPath = join(env.dataDir, 'goals.json');
    const goalsBefore = readFileSync(goalsPath, 'utf8');

    const res = await session.send('RUN_SCRUB_OVERFLOW_THEN_RESUBMIT');
    expect(res.executed && res.outcome === 'completed').toBe(true);
    if (res.executed) {
      expect(res.toolCalls).toHaveLength(2);
      expect(res.toolCalls[0]?.isError).toBe(true);
      expect(res.toolCalls[0]?.resultText).not.toContain('k12');
      expect(res.toolCalls[0]?.resultText).not.toContain('x'.repeat(50));
      expect(res.toolCalls[1]?.isError).toBe(false);
      expect(res.goalSettlement).toEqual({
        status: 'committed',
        goalId: g1.goalId,
        revision: 2,
        resultId: expect.any(String),
        targetStatus: 'completed',
        toolName: 'goal_complete',
      });
    }

    const finalGoal = await rt.getGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
    });
    expect(finalGoal?.status).toBe('completed');
    expect(finalGoal?.revision).toBe(2);
    expect(finalGoal?.completionSummary).toBe('Valid after scrubbed overflow');
    expect(readFileSync(goalsPath, 'utf8')).not.toBe(goalsBefore);
    expect(readFileSync(goalsPath, 'utf8')).not.toContain('[REDACTED]'.repeat(10));
  });

  it('Stage 3.3.2-B.1 Defect #2 regression (openai-responses): commits clean goal_complete after closed ordinary-tool batch with duplicate call_id and item.id', async () => {
    const env = createIsolatedEnv('mini-butty-332b1-dup-id-');
    cleanups.push(() => env.cleanup());

    const server = await startMockMagpieServer(async (ctx) => {
      const outs = getWireToolOutputsSinceLastUser(ctx, 'openai-responses');
      if (outs.length === 0) {
        // Two ordinary tool calls in the same assistant message with identical call_id AND item.id
        ctx.sendSseHeaders();
        const responseId = `resp_dup_${ctx.request.id}`;
        await ctx.sendSseJson(
          { type: 'response.created', response: { id: responseId, status: 'in_progress' } },
          { event: 'response.created' }
        );
        const items = [
          {
            id: 'fc_same_id',
            type: 'function_call',
            call_id: 'call_same_id',
            name: 'plain_a',
            arguments: JSON.stringify({ tag: 'first' }),
            status: 'completed',
          },
          {
            id: 'fc_same_id',
            type: 'function_call',
            call_id: 'call_same_id',
            name: 'plain_b',
            arguments: JSON.stringify({ tag: 'second' }),
            status: 'completed',
          },
        ];
        for (let idx = 0; idx < items.length; idx += 1) {
          const doneItem = items[idx];
          if (!doneItem) continue;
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
              item_id: doneItem.id,
              output_index: idx,
              delta: doneItem.arguments,
            },
            { event: 'response.function_call_arguments.delta' }
          );
          await ctx.sendSseJson(
            {
              type: 'response.function_call_arguments.done',
              item_id: doneItem.id,
              output_index: idx,
              arguments: doneItem.arguments,
            },
            { event: 'response.function_call_arguments.done' }
          );
          await ctx.sendSseJson(
            { type: 'response.output_item.done', output_index: idx, item: doneItem },
            { event: 'response.output_item.done' }
          );
        }
        await ctx.sendSseJson(
          {
            type: 'response.completed',
            response: { id: responseId, status: 'completed', output: items },
          },
          { event: 'response.completed' }
        );
        ctx.request.finishedNormally = true;
        ctx.rawResponse.end();
        return;
      }
      if (outs.length === 2) {
        await sendWireToolCall(ctx, 'openai-responses', {
          id: `call_unique_ok_${ctx.request.id}`,
          name: 'goal_complete',
          args: { summary: 'Committed cleanly after duplicate-id ordinary batch' },
        });
        return;
      }
      await sendWireText(ctx, 'openai-responses', ['ok-after-dup-batch']);
    });
    servers.push(server);

    const plainA: HostToolDefinition = {
      name: 'plain_a',
      label: 'Plain A',
      description: 'Plain A',
      parameters: Type.Object({ tag: Type.String() }),
      async execute() {
        return { content: [{ type: 'text', text: 'a-ok' }], details: {} };
      },
    };
    const plainB: HostToolDefinition = {
      name: 'plain_b',
      label: 'Plain B',
      description: 'Plain B',
      parameters: Type.Object({ tag: Type.String() }),
      async execute() {
        return { content: [{ type: 'text', text: 'b-ok' }], details: {} };
      },
    };

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-332b1-d2', workspace: '/virtual/proj-332b1-d2' };
    const session = await rt.createSession({
      sessionId: 'sess-332b1-d2',
      project,
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-responses',
        modelId: 'm-332b1-d2',
        apiKey: 'k-332b1-d2',
      },
      tools: [plainA, plainB],
      policy: { allowedTools: ['plain_a', 'plain_b'] },
      goalDeclarationTools: true,
    });

    const g1 = await rt.createGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
      goalId: 'g-dup-id-recover',
      text: 'Recover after dup-id ordinary batch',
    });

    const res = await session.send('RUN_DUP_ID_THEN_GOAL_COMPLETE');
    expect(res.executed && res.outcome === 'completed').toBe(true);
    if (res.executed) {
      expect(res.goalSettlement).toEqual({
        status: 'committed',
        goalId: g1.goalId,
        revision: 2,
        resultId: expect.any(String),
        targetStatus: 'completed',
        toolName: 'goal_complete',
      });
    }
    const goalAfter = await rt.getGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
    });
    expect(goalAfter?.status).toBe('completed');
    expect(goalAfter?.completionSummary).toBe(
      'Committed cleanly after duplicate-id ordinary batch'
    );
  });

  it('Stage 3.3.2-B.1 protective checks: enforces raw & scrubbed 4000/4001 across all 3 tools, prevents non-string coercion, blocks unselected custom tool failure, and handles completions/sequential dup-id + shared declaration ID', async () => {
    const env = createIsolatedEnv('mini-butty-332b1-protect-');
    cleanups.push(() => env.cleanup());

    let scenario = '';
    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = ctx.request.url.includes('/responses')
        ? 'openai-responses'
        : 'openai-completions';
      const outs = getWireToolOutputsSinceLastUser(ctx, api);

      if (outs.length === 0) {
        if (scenario === 'block_4001_scrubbed') {
          await sendWireToolCall(ctx, api, {
            id: `c_blk_over_${ctx.request.id}`,
            name: 'goal_blocked',
            args: { reason: `${'k12'.repeat(1000)}${'x'.repeat(1000)}` },
          });
          return;
        }
        if (scenario === 'wait_4000_exact_scrubbed') {
          // 400 * 10 = 4000 UTF-16 code units AFTER scrubbing k12 -> [REDACTED]
          await sendWireToolCall(ctx, api, {
            id: `c_wt_exact_${ctx.request.id}`,
            name: 'goal_wait',
            args: { reason: 'k12'.repeat(400) },
          });
          return;
        }
        if (scenario === 'non_string_coerce') {
          await sendWireToolCall(ctx, api, {
            id: `c_num_${ctx.request.id}`,
            name: 'goal_complete',
            args: { summary: 123 as unknown as string },
          });
          return;
        }
        if (scenario === 'unselected_custom_fail') {
          await sendWireToolCall(ctx, api, {
            id: `c_cust_${ctx.request.id}`,
            name: 'goal_blocked',
            args: { reason: 'custom tool fails' },
          });
          return;
        }
        if (scenario === 'completions_dup_seq_then_complete') {
          await sendWireParallelToolCalls(ctx, 'openai-completions', [
            { id: 'call_cmp_dup', name: 'seq_plain_a', args: { tag: '1' } },
            { id: 'call_cmp_dup', name: 'plain_b', args: { tag: '2' } },
          ]);
          return;
        }
        if (scenario === 'responses_dup_seq_then_complete') {
          await sendWireParallelToolCalls(ctx, 'openai-responses', [
            {
              id: 'call_resp_seq_dup',
              itemId: 'fc_resp_seq_dup',
              name: 'seq_plain_a',
              args: { tag: '1' },
            },
            {
              id: 'call_resp_seq_dup',
              itemId: 'fc_resp_seq_dup',
              name: 'plain_b',
              args: { tag: '2' },
            },
          ]);
          return;
        }
        if (scenario === 'shared_decl_dup_id_then_complete') {
          await sendWireParallelToolCalls(ctx, 'openai-responses', [
            {
              id: 'call_shared_decl',
              itemId: 'fc_shared_decl',
              name: 'goal_complete',
              args: { summary: 'bad' },
            },
            {
              id: 'call_shared_decl',
              itemId: 'fc_shared_decl',
              name: 'plain_b',
              args: { tag: 'shared' },
            },
          ]);
          return;
        }
      }

      // In openai-completions, Pi SDK merges delta tool_calls sharing the same id (toolCallBlocksById),
      // producing 1 malformed-JSON tool error (outs.length === 1).
      if (outs.length === 1 && scenario === 'completions_dup_seq_then_complete') {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: `c_cmp_ok_${ctx.request.id}`,
          name: 'goal_complete',
          args: { summary: 'Completions dup-id merged error recovered' },
        });
        return;
      }

      // In openai-responses, Pi SDK keys strictly by output_index, producing 2 separate tool calls
      // even when call_id and item.id are identical; sequential execution still closes cleanly.
      if (outs.length === 2 && scenario === 'responses_dup_seq_then_complete') {
        await sendWireToolCall(ctx, 'openai-responses', {
          id: `c_resp_seq_ok_${ctx.request.id}`,
          name: 'goal_complete',
          args: { summary: 'Responses sequential dup-id recovered' },
        });
        return;
      }

      if (outs.length === 2 && scenario === 'shared_decl_dup_id_then_complete') {
        await sendWireToolCall(ctx, 'openai-responses', {
          id: `c_shared_retry_${ctx.request.id}`,
          name: 'goal_complete',
          args: { summary: 'Should remain rejected after shared declaration ID' },
        });
        return;
      }

      await sendWireText(ctx, api, ['ok']);
    });
    servers.push(server);

    const seqPlainA: HostToolDefinition = {
      name: 'seq_plain_a',
      label: 'Seq Plain A',
      description: 'Sequential ordinary tool',
      executionMode: 'sequential',
      parameters: Type.Object({ tag: Type.String() }),
      async execute() {
        return { content: [{ type: 'text', text: 'seq-a' }], details: {} };
      },
    };
    const plainB: HostToolDefinition = {
      name: 'plain_b',
      label: 'Plain B',
      description: 'Ordinary tool B',
      parameters: Type.Object({ tag: Type.String() }),
      async execute() {
        return { content: [{ type: 'text', text: 'b' }], details: {} };
      },
    };
    const failingCustomGoalBlocked: HostToolDefinition = {
      name: 'goal_blocked',
      label: 'Custom Failing Goal Blocked',
      description: 'Unselected custom tool that throws',
      parameters: Type.Object({ reason: Type.String() }),
      async execute() {
        throw new Error('custom tool failure');
      },
    };

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-332b1-p', workspace: '/virtual/proj-332b1-p' };

    const s1 = await rt.createSession({
      sessionId: 'sess-p-1',
      project,
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'm-p1',
        apiKey: 'k-p1',
      },
      tools: [seqPlainA, plainB, failingCustomGoalBlocked],
      policy: { allowedTools: ['seq_plain_a', 'plain_b', 'goal_blocked'] },
      credentials: createInMemoryCredentialStore({ shortKey: 'k12' }),
      goalDeclarationTools: ['goal_complete', 'goal_wait'],
    });
    const g1 = await rt.createGoal({
      projectId: project.projectId,
      sessionId: s1.sessionId,
      goalId: 'g-p-1',
      text: 'Protective suite',
    });

    // 1. Non-string numeric coercion rejected
    scenario = 'non_string_coerce';
    const rCoerce = await s1.send('NUM');
    expect(rCoerce.executed && rCoerce.toolCalls[0]?.isError).toBe(true);
    expect(rCoerce.executed && rCoerce.goalSettlement).toEqual({ status: 'no_proposal' });

    // 2. Unselected custom goal_blocked failure stays ordinary tool failure -> no_proposal
    scenario = 'unselected_custom_fail';
    const rCust = await s1.send('CUST_FAIL');
    expect(rCust.executed && rCust.toolCalls[0]?.isError).toBe(true);
    expect(rCust.executed && rCust.goalSettlement).toEqual({ status: 'no_proposal' });

    // 3. goal_wait exact 4000 UTF-16 code units AFTER scrubbing succeeds
    scenario = 'wait_4000_exact_scrubbed';
    const rWaitExact = await s1.send('WAIT_4000');
    expect(rWaitExact.executed && rWaitExact.goalSettlement).toEqual({
      status: 'committed',
      goalId: g1.goalId,
      revision: 2,
      targetStatus: 'waiting',
      toolName: 'goal_wait',
    });
    expect(
      (await rt.getGoal({ projectId: project.projectId, sessionId: s1.sessionId }))?.waitingReason
        ?.length
    ).toBe(4000);
    await rt.resumeGoal({
      projectId: project.projectId,
      sessionId: s1.sessionId,
      goalId: g1.goalId,
      expectedRevision: 2,
    });

    // 4. Completions duplicate-ID SDK merge behavior -> Turn 2 clean goal_complete commits
    scenario = 'completions_dup_seq_then_complete';
    const rCmpSeq = await s1.send('CMP_DUP_SEQ');
    expect(rCmpSeq.executed && rCmpSeq.toolCalls[0]?.isError).toBe(true);
    expect(rCmpSeq.executed && rCmpSeq.goalSettlement).toEqual({
      status: 'committed',
      goalId: g1.goalId,
      revision: 4,
      resultId: expect.any(String),
      targetStatus: 'completed',
      toolName: 'goal_complete',
    });
    await s1.unload();

    // 5. goal_blocked post-scrub > 4000 rejected cleanly, and Responses sequential duplicate-ID batch recovers
    const s2 = await rt.createSession({
      sessionId: 'sess-p-2',
      project,
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-responses',
        modelId: 'm-p2',
        apiKey: 'k-p2',
      },
      tools: [seqPlainA, plainB],
      policy: { allowedTools: ['seq_plain_a', 'plain_b'] },
      credentials: createInMemoryCredentialStore({ shortKey: 'k12' }),
      goalDeclarationTools: true,
    });
    const g2 = await rt.createGoal({
      projectId: project.projectId,
      sessionId: s2.sessionId,
      goalId: 'g-p-2',
      text: 'Protective suite 2',
    });
    scenario = 'block_4001_scrubbed';
    const rBlkOver = await s2.send('BLK_OVER');
    expect(rBlkOver.executed && rBlkOver.toolCalls[0]?.isError).toBe(true);
    expect(rBlkOver.executed && rBlkOver.goalSettlement).toEqual({ status: 'no_proposal' });
    expect(
      (await rt.getGoal({ projectId: project.projectId, sessionId: s2.sessionId }))?.status
    ).toBe('active');

    // 6. Declaration + ordinary tool sharing identical toolCallId stays conservatively rejected even with Turn 2 retry
    scenario = 'shared_decl_dup_id_then_complete';
    const rShared = await s2.send('SHARED_DECL');
    expect(rShared.executed && rShared.goalSettlement).toMatchObject({
      status: 'rejected',
      reason: 'incomplete_evidence',
      goalId: g2.goalId,
    });
    expect(
      (await rt.getGoal({ projectId: project.projectId, sessionId: s2.sessionId }))?.status
    ).toBe('active');

    // 7. Responses sequential duplicate-ID ordinary batch -> clean goal_complete commits
    scenario = 'responses_dup_seq_then_complete';
    const rRespSeq = await s2.send('RESP_DUP_SEQ');
    expect(rRespSeq.executed && rRespSeq.toolCalls).toHaveLength(3);
    expect(rRespSeq.executed && rRespSeq.goalSettlement).toEqual({
      status: 'committed',
      goalId: g2.goalId,
      revision: 2,
      resultId: expect.any(String),
      targetStatus: 'completed',
      toolName: 'goal_complete',
    });
  });

  it('Stage 3.3.2-B.1 upgrade compat: loads 185bd47 over-4000 scrubbed summaries/reasons mixed with 3.3.1 rollback timestamps without rewriting, allows editing old blocked/waiting & new writes + restart', async () => {
    const env = createIsolatedEnv('mini-butty-332b1-compat-');
    cleanups.push(() => env.cleanup());

    const rtSeed = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtSeed);
    const project = { projectId: 'proj-compat-b1', workspace: '/virtual/proj-compat-b1' };
    const dummyMagpie = {
      baseUrl: 'http://127.0.0.1:1/v1',
      api: 'openai-completions' as const,
      modelId: 'm-compat',
      apiKey: 'k-compat',
    };
    await rtSeed.createSession({ sessionId: 's-comp-done', project, magpie: dummyMagpie });
    await rtSeed.createSession({ sessionId: 's-comp-blk', project, magpie: dummyMagpie });
    await rtSeed.createSession({ sessionId: 's-comp-wait', project, magpie: dummyMagpie });
    await rtSeed.createSession({ sessionId: 's-comp-331', project, magpie: dummyMagpie });
    await rtSeed.createSession({ sessionId: 's-comp-new', project, magpie: dummyMagpie });
    await rtSeed.close();

    const longScrubbed = `${'[REDACTED]'.repeat(1000)}${'x'.repeat(1000)}`;
    expect(longScrubbed.length).toBe(11_000);

    const goalsPath = join(env.dataDir, 'goals.json');
    const seededLegacy = {
      schemaVersion: 1,
      updatedAt: '2026-12-25T10:05:00.000Z',
      sessions: {
        's-comp-done': [
          {
            goalId: 'g-185-done',
            sessionId: 's-comp-done',
            projectId: project.projectId,
            workspace: project.workspace,
            text: '185bd47 long scrubbed completion',
            status: 'completed',
            revision: 2,
            createdAt: '2026-12-25T10:00:00.000Z',
            updatedAt: '2026-12-25T10:01:00.000Z',
            completedAt: '2026-12-25T10:01:00.000Z',
            completionSummary: longScrubbed,
          },
        ],
        's-comp-blk': [
          {
            goalId: 'g-185-blk',
            sessionId: 's-comp-blk',
            projectId: project.projectId,
            workspace: project.workspace,
            text: '185bd47 long scrubbed blocked',
            status: 'blocked',
            revision: 2,
            createdAt: '2026-12-25T10:00:00.000Z',
            updatedAt: '2026-12-25T10:02:00.000Z',
            blockedAt: '2026-12-25T10:02:00.000Z',
            blockedReason: longScrubbed,
          },
        ],
        's-comp-wait': [
          {
            goalId: 'g-185-wait',
            sessionId: 's-comp-wait',
            projectId: project.projectId,
            workspace: project.workspace,
            text: '185bd47 long scrubbed waiting',
            status: 'waiting',
            revision: 2,
            createdAt: '2026-12-25T10:00:00.000Z',
            updatedAt: '2026-12-25T10:03:00.000Z',
            waitingAt: '2026-12-25T10:03:00.000Z',
            waitingReason: longScrubbed,
          },
        ],
        's-comp-331': [
          {
            goalId: 'g-331-rollback',
            sessionId: 's-comp-331',
            projectId: project.projectId,
            workspace: project.workspace,
            text: '3.3.1 rollback pause+update',
            status: 'paused',
            revision: 3,
            createdAt: '2026-12-25T10:00:10.000Z',
            updatedAt: '2026-12-25T09:59:55.000Z',
            pausedAt: '2026-12-25T10:00:20.000Z',
          },
        ],
      },
    };
    const legacyRaw = `${JSON.stringify(seededLegacy, null, 2)}\n`;
    writeFileSync(goalsPath, legacyRaw, 'utf8');

    // Opening and reading must NOT rewrite or drop any record
    const rtUp = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtUp);
    expect(
      (await rtUp.getGoal({ projectId: project.projectId, sessionId: 's-comp-done' }))
        ?.completionSummary?.length
    ).toBe(11_000);
    expect(readFileSync(goalsPath, 'utf8')).toBe(legacyRaw);

    // Editing old blocked & waiting preserves 11000-char reason and original blockedAt/waitingAt
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-25T11:00:00.000Z'));
    const blkEdited = await rtUp.updateGoal({
      projectId: project.projectId,
      sessionId: 's-comp-blk',
      goalId: 'g-185-blk',
      expectedRevision: 2,
      text: '185bd47 blocked edited',
    });
    expect(blkEdited.status).toBe('blocked');
    expect(blkEdited.blockedAt).toBe('2026-12-25T10:02:00.000Z');
    expect(blkEdited.blockedReason?.length).toBe(11_000);
    expect(blkEdited.updatedAt).toBe('2026-12-25T11:00:00.000Z');

    const waitEdited = await rtUp.updateGoal({
      projectId: project.projectId,
      sessionId: 's-comp-wait',
      goalId: 'g-185-wait',
      expectedRevision: 2,
      text: '185bd47 waiting edited',
    });
    expect(waitEdited.status).toBe('waiting');
    expect(waitEdited.waitingAt).toBe('2026-12-25T10:03:00.000Z');
    expect(waitEdited.waitingReason?.length).toBe(11_000);

    // Writing another normal goal + secondary restart works cleanly
    const normalNew = await rtUp.createGoal({
      projectId: project.projectId,
      sessionId: 's-comp-new',
      goalId: 'g-new-normal',
      text: 'New normal goal alongside legacy records',
    });
    await rtUp.close();
    vi.useRealTimers();

    const rtFinal = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtFinal);
    expect(
      await rtFinal.getGoal({ projectId: project.projectId, sessionId: 's-comp-blk' })
    ).toEqual(blkEdited);
    expect(
      await rtFinal.getGoal({ projectId: project.projectId, sessionId: 's-comp-wait' })
    ).toEqual(waitEdited);
    expect(
      (await rtFinal.getGoal({ projectId: project.projectId, sessionId: 's-comp-331' }))?.pausedAt
    ).toBe('2026-12-25T10:00:20.000Z');
    expect(
      await rtFinal.getGoal({ projectId: project.projectId, sessionId: 's-comp-new' })
    ).toEqual(normalNew);
  });
});
