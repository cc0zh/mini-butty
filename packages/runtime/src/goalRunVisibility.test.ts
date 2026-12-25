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
import { afterEach, describe, expect, it } from 'vitest';
import { createSessionRuntime, RuntimeError, type SessionRuntime } from './index.js';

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

function getOrderedWireEntries(
  req: RecordedGatewayRequest,
  api: MagpieApi
): Array<{ readonly roleOrType: string; readonly text: string }> {
  if (api === 'openai-responses') {
    return (req.body.input ?? []).map((item) => ({
      roleOrType: String(item.type ?? item.role ?? 'unknown'),
      text: JSON.stringify(item),
    }));
  }
  return (req.body.messages ?? []).map((msg) => ({
    roleOrType: msg.role,
    text: JSON.stringify(msg),
  }));
}

function requireAt<T>(items: readonly T[], index: number, label: string): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(`Expected ${label} at index ${index} (length=${items.length})`);
  }
  return item;
}

function getTransientWireTexts(req: RecordedGatewayRequest, api: MagpieApi): string[] {
  if (api === 'openai-responses') {
    return (req.body.input ?? [])
      .filter((item) => JSON.stringify(item).includes('<host_transient_context>'))
      .map((item) => JSON.stringify(item));
  }
  return (req.body.messages ?? [])
    .filter((msg) => JSON.stringify(msg).includes('<host_transient_context>'))
    .map((msg) => JSON.stringify(msg));
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function createSyntheticTools(counters: {
  plainExecs: number;
  goalExecs: number;
  ungrantedExecs: number;
  onPlainExec?: () => Promise<void> | void;
  onGoalExec?: () => Promise<void> | void;
}) {
  const plainTool: HostToolDefinition = {
    name: 'plain_probe',
    label: 'Plain Probe',
    description: 'Ordinary tool independent of Goal state',
    parameters: Type.Object({ tag: Type.String() }),
    async execute(_id, params) {
      counters.plainExecs += 1;
      await counters.onPlainExec?.();
      return {
        content: [{ type: 'text', text: `plain:${(params as { tag: string }).tag}` }],
        details: {},
      };
    },
  };

  const goalTool: HostToolDefinition = {
    name: 'goal_probe',
    label: 'Goal Probe',
    description: 'Goal-scoped controlled tool',
    parameters: Type.Object({ step: Type.String(), secretNote: Type.Optional(Type.String()) }),
    async execute(_id, params) {
      counters.goalExecs += 1;
      await counters.onGoalExec?.();
      return {
        content: [{ type: 'text', text: `goal:${(params as { step: string }).step}` }],
        details: {},
      };
    },
  };

  const ungrantedTool: HostToolDefinition = {
    name: 'ungranted_probe',
    label: 'Ungranted Probe',
    description: 'Tool never granted in policy.allowedTools',
    parameters: Type.Object({ q: Type.String() }),
    async execute() {
      counters.ungrantedExecs += 1;
      return { content: [{ type: 'text', text: 'ungranted' }], details: {} };
    },
  };

  return { plainTool, goalTool, ungrantedTool };
}

describe('[Runtime Contract] Stage 3.3.2-A Goal-aware run binding, isolation & controlled visibility', () => {
  const cleanups: Array<() => void> = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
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
    it(`(${api}): handles no-goal -> create -> pause -> resume -> cancel -> replace on same instance, keeps system prompt stable, blocks hidden calls & isolates history`, async () => {
      const env = createIsolatedEnv(`mini-butty-332a-life-${api}-`);
      cleanups.push(() => env.cleanup());

      const counters = { plainExecs: 0, goalExecs: 0, ungrantedExecs: 0 };
      const { plainTool, goalTool, ungrantedTool } = createSyntheticTools(counters);

      const server = await startMockMagpieServer(async (ctx: MockGatewayContext) => {
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        if (userText.includes('RUN_NO_GOAL_FORCE_HIDDEN') && toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: `call_hidden_${ctx.request.id}`,
            name: 'goal_probe',
            args: { step: 'hidden', secretNote: 'SECRET_FORCED_HIDDEN_901' },
          });
          return;
        }
        if (userText.includes('RUN_ACTIVE_WITH_TOOL') && toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: `call_active_${ctx.request.id}`,
            name: 'goal_probe',
            args: { step: 'with-goal' },
          });
          return;
        }
        if (userText.includes('RUN_ACTIVE_ECHO_GOAL')) {
          await sendWireText(ctx, api, ['assistant-voluntary-echo:GOAL_TEXT_V1']);
          return;
        }
        await sendWireText(ctx, api, [`ok:${userText}:${toolOutputs.length}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      const project = { projectId: 'proj-332a', workspace: '/virtual/proj-332a' };
      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: `m-332a-${api}`,
        apiKey: 'k-332a',
      };

      const session = await rt.createSession({
        sessionId: 'sess-life',
        project,
        magpie,
        tools: [plainTool, goalTool, ungrantedTool],
        policy: { allowedTools: ['plain_probe', 'goal_probe'] },
        goalTools: ['goal_probe', 'ungranted_probe', 'bash'],
      });

      // 1. No goal yet: ordinary tool visible, goalTool hidden, no goals.json created
      expect(session.getGrantedTools()).toEqual(['plain_probe', 'goal_probe']);
      expect(session.getVisibleTools()).toEqual(['plain_probe']);
      expect(existsSync(join(env.dataDir, 'goals.json'))).toBe(false);

      const rNoGoal = await session.send('RUN_NO_GOAL_FORCE_HIDDEN');
      expect(rNoGoal.executed && rNoGoal.outcome === 'completed').toBe(true);
      expect(counters.goalExecs).toBe(0);
      if (rNoGoal.executed) {
        expect(rNoGoal.toolCalls[0]?.isError).toBe(true);
        expect(rNoGoal.toolCalls[0]?.resultText).toContain('TOOL_HIDDEN');
        expect(rNoGoal.toolCalls[0]?.resultText).not.toContain('SECRET_FORCED_HIDDEN_901');
      }
      expect(getWireToolNames(requireAt(server.requests, 0, 'req0'))).toEqual(['plain_probe']);
      expect(getWireToolNames(requireAt(server.requests, 1, 'req1'))).toEqual(['plain_probe']);
      expect(JSON.stringify(server.requests[0])).not.toContain('active-session-goal');
      expect(existsSync(join(env.dataDir, 'goals.json'))).toBe(false);

      // 2. Create active goal -> CRUD sends 0 model requests, tool becomes visible on same instance
      const reqBeforeCrud = server.requests.length;
      const g1 = await rt.createGoal({
        projectId: project.projectId,
        sessionId: 'sess-life',
        text: 'GOAL_TEXT_V1',
      });
      expect(server.requests.length).toBe(reqBeforeCrud);
      expect(session.getVisibleTools()).toEqual(['plain_probe', 'goal_probe']);

      const rActive = await session.send('RUN_ACTIVE_WITH_TOOL', {
        transientContext: { label: 'user-ctx', content: 'USER_CTX_V1' },
      });
      expect(rActive.executed && rActive.outcome === 'completed').toBe(true);
      expect(counters.goalExecs).toBe(1);
      // Both initial request and tool-backfill request declare plain_probe + goal_probe (never ungranted/bash)
      const activeTurn1 = requireAt(server.requests, reqBeforeCrud, 'activeTurn1');
      const activeTurn2 = requireAt(server.requests, reqBeforeCrud + 1, 'activeTurn2');
      expect(getWireToolNames(activeTurn1)).toEqual(['plain_probe', 'goal_probe']);
      expect(getWireToolNames(activeTurn2)).toEqual(['plain_probe', 'goal_probe']);
      // Goal + user transientContext merged once in initial request and once in tool backfill
      for (const req of [activeTurn1, activeTurn2]) {
        const raw = JSON.stringify(req.body);
        expect(countOccurrences(raw, 'active-session-goal')).toBe(1);
        expect(countOccurrences(raw, 'GOAL_TEXT_V1')).toBe(1);
        expect(countOccurrences(raw, 'USER_CTX_V1')).toBe(1);
      }

      // Voluntary model echo stays as normal assistant text, while injection channel is never persisted
      await session.send('RUN_ACTIVE_ECHO_GOAL');

      // 3. Pause goal -> 0 model requests, goalTool hidden, next Run has no goal injection & no goalTool
      const reqBeforePause = server.requests.length;
      const g1Paused = await rt.pauseGoal({
        projectId: project.projectId,
        sessionId: 'sess-life',
        goalId: g1.goalId,
        expectedRevision: g1.revision,
      });
      expect(server.requests.length).toBe(reqBeforePause);
      expect(session.getVisibleTools()).toEqual(['plain_probe']);

      await session.send('RUN_WHILE_PAUSED');
      const pausedReq = requireAt(server.requests, reqBeforePause, 'pausedReq');
      expect(getWireToolNames(pausedReq)).toEqual(['plain_probe']);
      expect(JSON.stringify(pausedReq.body)).not.toContain('active-session-goal');
      expect(JSON.stringify(pausedReq.body)).not.toContain('USER_CTX_V1');

      // 4. Resume goal -> goalTool & injection restored on same instance without unload+open
      const g1Resumed = await rt.resumeGoal({
        projectId: project.projectId,
        sessionId: 'sess-life',
        goalId: g1Paused.goalId,
        expectedRevision: g1Paused.revision,
      });
      expect(session.getVisibleTools()).toEqual(['plain_probe', 'goal_probe']);
      const reqBeforeResumeRun = server.requests.length;
      await session.send('RUN_AFTER_RESUME');
      const resumedReq = requireAt(server.requests, reqBeforeResumeRun, 'resumedReq');
      expect(getWireToolNames(resumedReq)).toEqual(['plain_probe', 'goal_probe']);
      expect(JSON.stringify(resumedReq.body)).toContain('GOAL_TEXT_V1');
      expect(JSON.stringify(resumedReq.body)).toContain(`revision ${g1Resumed.revision}`);

      // 5. Cancel -> no goal injection; replace with new goal -> new goal text injected
      const g1Cancelled = await rt.cancelGoal({
        projectId: project.projectId,
        sessionId: 'sess-life',
        goalId: g1Resumed.goalId,
        expectedRevision: g1Resumed.revision,
      });
      expect(g1Cancelled.status).toBe('cancelled');
      expect(session.getVisibleTools()).toEqual(['plain_probe']);

      const reqBeforeCancelledRun = server.requests.length;
      await session.send('RUN_AFTER_CANCEL');
      const cancelledReq = requireAt(server.requests, reqBeforeCancelledRun, 'cancelledReq');
      expect(getWireToolNames(cancelledReq)).toEqual(['plain_probe']);
      expect(JSON.stringify(cancelledReq.body)).not.toContain('active-session-goal');

      await rt.createGoal({
        projectId: project.projectId,
        sessionId: 'sess-life',
        text: 'GOAL_TEXT_REPLACEMENT_V2',
      });
      const reqBeforeReplacedRun = server.requests.length;
      await session.send('RUN_AFTER_REPLACE');
      const replacedReq = requireAt(server.requests, reqBeforeReplacedRun, 'replacedReq');
      expect(getWireToolNames(replacedReq)).toEqual(['plain_probe', 'goal_probe']);
      const replacedTransient = getTransientWireTexts(replacedReq, api);
      expect(replacedTransient).toHaveLength(1);
      expect(replacedTransient[0]).toContain('GOAL_TEXT_REPLACEMENT_V2');
      expect(replacedTransient[0]).not.toContain('GOAL_TEXT_V1');

      // System prompt stayed 100% stable across all requests
      const systemVariants = new Set(
        server.requests.map((r) => JSON.stringify(getWireSystemTexts(r, api)))
      );
      expect(systemVariants.size).toBe(1);

      // History, readSessionHistory, readSessionMessages, and raw JSONL have ZERO injection channel
      expect(JSON.stringify(session.getMessages())).not.toContain('active-session-goal');
      expect(JSON.stringify(session.getMessages())).not.toContain('USER_CTX_V1');
      expect(JSON.stringify(session.getMessages())).not.toContain('GOAL_TEXT_REPLACEMENT_V2');
      const hist = await rt.readSessionHistory({
        projectId: project.projectId,
        sessionId: 'sess-life',
      });
      expect(JSON.stringify(hist)).not.toContain('active-session-goal');
      expect(JSON.stringify(hist)).not.toContain('USER_CTX_V1');

      const indexJson = JSON.parse(readFileSync(join(env.dataDir, 'index.json'), 'utf8')) as {
        sessions: Record<string, { sessionFile: string }>;
      };
      const sessionRec = indexJson.sessions['sess-life'];
      if (!sessionRec) throw new Error('Expected sess-life index record');
      const jsonlRaw = readFileSync(join(env.dataDir, sessionRec.sessionFile), 'utf8');
      expect(jsonlRaw).not.toContain('active-session-goal');
      expect(jsonlRaw).not.toContain('<host_transient_context>');
      expect(jsonlRaw).not.toContain('USER_CTX_V1');
      expect(jsonlRaw).toContain('assistant-voluntary-echo:GOAL_TEXT_V1');
      expect(counters.ungrantedExecs).toBe(0);
    });

    it(`(${api}): shrinks mid-run on same-ID revision bump, different-ID same-revision replacement, and async authorize changes without expanding mid-run`, async () => {
      const env = createIsolatedEnv(`mini-butty-332a-shrink-${api}-`);
      cleanups.push(() => env.cleanup());

      const counters = { plainExecs: 0, goalExecs: 0, ungrantedExecs: 0 };
      const { plainTool, goalTool } = createSyntheticTools(counters);

      let authEntered = createDeferred<void>();
      let releaseAuth = createDeferred<void>();
      let gateGoalAuth = false;

      const server = await startMockMagpieServer(async (ctx) => {
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        if (
          (userText.includes('RUN_SAME_ID_REV_BUMP') ||
            userText.includes('RUN_DIFF_ID_SAME_REV')) &&
          toolOutputs.length === 0
        ) {
          await sendWireToolCall(ctx, api, {
            id: `call_auth_${ctx.request.id}`,
            name: 'goal_probe',
            args: { step: 'gated' },
          });
          return;
        }
        if (userText.includes('RUN_NO_MID_EXPAND') && toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: `call_plain_mid_${ctx.request.id}`,
            name: 'plain_probe',
            args: { tag: 'create-goal-during-plain' },
          });
          return;
        }
        await sendWireText(ctx, api, [`done:${userText}:${toolOutputs.length}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      const project = { projectId: 'proj-shrink', workspace: '/virtual/proj-shrink' };

      let onMidPlainCreateGoal: (() => Promise<void>) | undefined;
      const gatedPlainTool: HostToolDefinition = {
        ...plainTool,
        async execute(id, params, signal, onUpdate, ctx) {
          const res = await plainTool.execute(id, params, signal, onUpdate, ctx);
          if (onMidPlainCreateGoal) {
            await onMidPlainCreateGoal();
          }
          return res;
        },
      };

      const session = await rt.createSession({
        sessionId: 'sess-shrink',
        project,
        magpie: { baseUrl: server.baseUrl, api, modelId: `m-shrink-${api}`, apiKey: 'k-shrink' },
        tools: [gatedPlainTool, goalTool],
        policy: {
          allowedTools: ['plain_probe', 'goal_probe'],
          authorize: async ({ toolName }) => {
            if (gateGoalAuth && toolName === 'goal_probe') {
              authEntered.resolve();
              await releaseAuth.promise;
            }
            return { allowed: true };
          },
        },
        goalTools: ['goal_probe'],
      });

      // Case 1: Start without goal; createGoal during plain_probe execution -> goal_probe stays hidden for entire Run 1, activates in Run 2
      const reqStart1 = server.requests.length;
      onMidPlainCreateGoal = async () => {
        await rt.createGoal({
          projectId: project.projectId,
          sessionId: 'sess-shrink',
          goalId: 'g-first',
          text: 'FIRST_MID_CREATED',
        });
      };
      await session.send('RUN_NO_MID_EXPAND');
      onMidPlainCreateGoal = undefined;
      expect(getWireToolNames(requireAt(server.requests, reqStart1, 'reqStart1'))).toEqual([
        'plain_probe',
      ]);
      expect(getWireToolNames(requireAt(server.requests, reqStart1 + 1, 'reqStart1+1'))).toEqual([
        'plain_probe',
      ]);
      expect(
        JSON.stringify(requireAt(server.requests, reqStart1 + 1, 'reqStart1+1').body)
      ).not.toContain('FIRST_MID_CREATED');
      expect(session.getVisibleTools()).toEqual(['plain_probe', 'goal_probe']);

      // Case 2: Same goalId, revision 1 -> 2 via updateGoal WHILE async authorize is awaiting!
      gateGoalAuth = true;
      authEntered = createDeferred<void>();
      releaseAuth = createDeferred<void>();
      const reqStart2 = server.requests.length;
      const p2 = session.send('RUN_SAME_ID_REV_BUMP');
      await withTimeout(authEntered.promise, 5_000, 'async authorize entry case 2');

      const gUpdated = await rt.updateGoal({
        projectId: project.projectId,
        sessionId: 'sess-shrink',
        goalId: 'g-first',
        expectedRevision: 1,
        text: 'UPDATED_TO_REV_2',
      });
      expect(gUpdated.status).toBe('active');
      expect(gUpdated.revision).toBe(2);
      // Even though status is still active, goal_probe was immediately hidden mid-run
      expect(session.getVisibleTools()).toEqual(['plain_probe']);
      releaseAuth.resolve();

      const r2 = await p2;
      expect(r2.executed && r2.outcome === 'completed').toBe(true);
      expect(counters.goalExecs).toBe(0);
      if (r2.executed) {
        expect(r2.toolCalls[0]?.isError).toBe(true);
        expect(r2.toolCalls[0]?.resultText).toMatch(/GOAL_INACTIVE|TOOL_HIDDEN/);
      }
      // Backfill request removed goal_probe immediately and kept Run 2's fixed snapshot (FIRST_MID_CREATED, NOT UPDATED_TO_REV_2)
      expect(getWireToolNames(requireAt(server.requests, reqStart2, 'reqStart2'))).toEqual([
        'plain_probe',
        'goal_probe',
      ]);
      const backfill2 = requireAt(server.requests, reqStart2 + 1, 'reqStart2+1');
      expect(getWireToolNames(backfill2)).toEqual(['plain_probe']);
      expect(JSON.stringify(backfill2.body)).toContain('FIRST_MID_CREATED');
      expect(JSON.stringify(backfill2.body)).not.toContain('UPDATED_TO_REV_2');

      // Next run picks up revision 2 and goal_probe succeeds
      gateGoalAuth = false;
      const reqStart3 = server.requests.length;
      const r3 = await session.send('RUN_SAME_ID_REV_BUMP');
      expect(r3.executed && r3.outcome === 'completed').toBe(true);
      expect(counters.goalExecs).toBe(1);
      const req3 = requireAt(server.requests, reqStart3, 'reqStart3');
      expect(getWireToolNames(req3)).toEqual(['plain_probe', 'goal_probe']);
      expect(JSON.stringify(req3.body)).toContain('UPDATED_TO_REV_2');

      // Case 3: Different goalId with SAME revision (cancel rev 2 -> create g-second rev 1, wait: test same revision=1 by starting from g-second rev 1 -> cancel -> create g-third rev 1!)
      await rt.cancelGoal({
        projectId: project.projectId,
        sessionId: 'sess-shrink',
        goalId: 'g-first',
        expectedRevision: 2,
      });
      await rt.createGoal({
        projectId: project.projectId,
        sessionId: 'sess-shrink',
        goalId: 'g-second',
        text: 'SECOND_GOAL_REV1',
      });

      gateGoalAuth = true;
      authEntered = createDeferred<void>();
      releaseAuth = createDeferred<void>();
      const reqStart4 = server.requests.length;
      const p4 = session.send('RUN_DIFF_ID_SAME_REV');
      await withTimeout(authEntered.promise, 5_000, 'async authorize entry case 3');

      await rt.cancelGoal({
        projectId: project.projectId,
        sessionId: 'sess-shrink',
        goalId: 'g-second',
        expectedRevision: 1,
      });
      const gThird = await rt.createGoal({
        projectId: project.projectId,
        sessionId: 'sess-shrink',
        goalId: 'g-third',
        text: 'THIRD_GOAL_REV1',
      });
      expect(gThird.status).toBe('active');
      expect(gThird.revision).toBe(1); // Same revision 1, different goalId!
      releaseAuth.resolve();

      const r4 = await p4;
      expect(r4.executed && r4.outcome === 'completed').toBe(true);
      expect(counters.goalExecs).toBe(1); // Still 1: expired call blocked!
      const backfill4 = requireAt(server.requests, reqStart4 + 1, 'reqStart4+1');
      expect(getWireToolNames(backfill4)).toEqual(['plain_probe']);
      expect(JSON.stringify(backfill4.body)).toContain('SECOND_GOAL_REV1');
      expect(JSON.stringify(backfill4.body)).not.toContain('THIRD_GOAL_REV1');

      // Case 4: Pause + Resume mid-run -> rev bumps (1 -> 3), stays shrunk for current run, recovers next run
      gateGoalAuth = true;
      authEntered = createDeferred<void>();
      releaseAuth = createDeferred<void>();
      const reqStart5 = server.requests.length;
      const p5 = session.send('RUN_SAME_ID_REV_BUMP');
      await withTimeout(authEntered.promise, 5_000, 'async authorize entry case 4');
      const gThirdPaused = await rt.pauseGoal({
        projectId: project.projectId,
        sessionId: 'sess-shrink',
        goalId: 'g-third',
        expectedRevision: 1,
      });
      await rt.resumeGoal({
        projectId: project.projectId,
        sessionId: 'sess-shrink',
        goalId: 'g-third',
        expectedRevision: gThirdPaused.revision,
      });
      releaseAuth.resolve();
      await p5;
      expect(counters.goalExecs).toBe(1);
      expect(getWireToolNames(requireAt(server.requests, reqStart5 + 1, 'reqStart5+1'))).toEqual([
        'plain_probe',
      ]);

      // Next run restores goal_probe
      gateGoalAuth = false;
      const reqStart6 = server.requests.length;
      await session.send('RUN_SAME_ID_REV_BUMP');
      expect(counters.goalExecs).toBe(2);
      expect(getWireToolNames(requireAt(server.requests, reqStart6, 'reqStart6'))).toEqual([
        'plain_probe',
        'goal_probe',
      ]);
    });

    it(`(${api}): preserves Goal + user transientContext ordering/count across split-turn overflow compaction, strips from summaries & never resurrects hidden/revoked tools`, async () => {
      const env = createIsolatedEnv(`mini-butty-332a-split-${api}-`);
      cleanups.push(() => env.cleanup());

      const GOAL_SPLIT = 'GOAL_SPLIT_MARKER_G8';
      const USER_SPLIT = 'USER_SPLIT_MARKER_U9';
      let activeSplitRun: 1 | 2 | undefined;
      let run1Overflowed = false;
      let run2Overflowed = false;
      let goalToolExecs = 0;
      let plainToolExecs = 0;
      let rtRef: SessionRuntime | undefined;
      let goalIdRef = '';
      let pauseDuringSecondSplit = false;

      const server = await startMockMagpieServer(async (ctx) => {
        if (isPiSummarizationRequest(ctx.request)) {
          await sendWireText(
            ctx,
            api,
            ['## Goal\nSplit-turn checkpoint without injected context.'],
            { usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 } }
          );
          return;
        }

        const bodyText = JSON.stringify(ctx.request.body);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        if (bodyText.includes('SPLIT_GOAL_RUN_1')) {
          activeSplitRun = 1;
        } else if (bodyText.includes('SPLIT_GOAL_PAUSE_RUN')) {
          activeSplitRun = 2;
        } else if (bodyText.includes('extra-turn-for-manual')) {
          activeSplitRun = undefined;
        }

        if (activeSplitRun === 1) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: `call_split_goal_${ctx.request.id}`,
              name: 'split_goal_tool',
              args: { step: 's1' },
            });
            return;
          }
          if (toolOutputs.length === 1 && !run1Overflowed) {
            run1Overflowed = true;
            await sendWireOverflowError(ctx, api);
            return;
          }
          await sendWireText(ctx, api, ['SPLIT_1_RECOVERED'], {
            usage: { prompt_tokens: 400, completion_tokens: 20, total_tokens: 420 },
          });
          return;
        }

        if (activeSplitRun === 2) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: `call_split_plain_${ctx.request.id}`,
              name: 'split_plain_tool',
              args: { step: 'p1' },
            });
            return;
          }
          if (toolOutputs.length === 1 && !run2Overflowed) {
            run2Overflowed = true;
            await sendWireOverflowError(ctx, api);
            return;
          }
          await sendWireText(ctx, api, ['SPLIT_2_RECOVERED'], {
            usage: { prompt_tokens: 350, completion_tokens: 20, total_tokens: 370 },
          });
          return;
        }

        await sendWireText(ctx, api, [`plain:${getLastWireUserText(ctx, api)}`]);
      });
      servers.push(server);

      const splitPlainTool: HostToolDefinition = {
        name: 'split_plain_tool',
        label: 'Split Plain Tool',
        description: 'Plain large tool',
        parameters: Type.Object({ step: Type.String() }),
        async execute() {
          plainToolExecs += 1;
          if (pauseDuringSecondSplit && rtRef) {
            pauseDuringSecondSplit = false;
            await rtRef.pauseGoal({
              projectId: 'proj-split',
              sessionId: 'sess-split',
              goalId: goalIdRef,
              expectedRevision: 1,
            });
          }
          return {
            content: [{ type: 'text', text: `plain-big-${'P'.repeat(1200)}` }],
            details: {},
          };
        },
      };

      const splitGoalTool: HostToolDefinition = {
        name: 'split_goal_tool',
        label: 'Split Goal Tool',
        description: 'Goal-scoped large tool',
        parameters: Type.Object({ step: Type.String() }),
        async execute() {
          goalToolExecs += 1;
          return { content: [{ type: 'text', text: `goal-big-${'G'.repeat(1200)}` }], details: {} };
        },
      };

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      rtRef = rt;
      runtimes.push(rt);
      const project = { projectId: 'proj-split', workspace: '/virtual/proj-split' };
      const session = await rt.createSession({
        sessionId: 'sess-split',
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: `m-split-${api}`,
          apiKey: 'k-split',
          contextWindow: 4096,
        },
        tools: [splitPlainTool, splitGoalTool],
        policy: { allowedTools: ['split_plain_tool', 'split_goal_tool'] },
        goalTools: ['split_goal_tool'],
        compaction: { enabled: true, reserveTokens: 1024, keepRecentTokens: 200 },
      });

      const goal = await rt.createGoal({
        projectId: project.projectId,
        sessionId: 'sess-split',
        text: GOAL_SPLIT,
      });
      goalIdRef = goal.goalId;

      // 1. Split-turn overflow compaction with active Goal + explicit user transientContext
      const r1 = await session.send(`SPLIT_GOAL_RUN_1 ${'U'.repeat(900)}`, {
        transientContext: { label: 'user-ctx', content: USER_SPLIT },
      });
      expect(r1.executed && r1.outcome === 'completed').toBe(true);
      if (r1.executed) {
        expect(r1.text).toBe('SPLIT_1_RECOVERED');
        expect(r1.compactions?.[0]?.reason).toBe('overflow');
      }
      expect(goalToolExecs).toBe(1);

      const sumReqs1 = server.requests.filter(isPiSummarizationRequest);
      expect(sumReqs1.length).toBeGreaterThanOrEqual(1);
      for (const req of sumReqs1) {
        const raw = JSON.stringify(req.body);
        expect(raw).not.toContain(GOAL_SPLIT);
        expect(raw).not.toContain(USER_SPLIT);
        expect(raw).not.toContain('active-session-goal');
      }

      // Inspect retry request after split-turn compaction:
      const retryReq1 = requireAt(server.requests, server.requests.length - 1, 'retryReq1');
      const retryRaw1 = JSON.stringify(retryReq1.body);
      expect(countOccurrences(retryRaw1, 'active-session-goal')).toBe(1);
      expect(countOccurrences(retryRaw1, GOAL_SPLIT)).toBe(1);
      expect(countOccurrences(retryRaw1, USER_SPLIT)).toBe(1);
      const entries1 = getOrderedWireEntries(retryReq1, api);
      const transientIdx = entries1.findIndex((e) => e.text.includes(GOAL_SPLIT));
      const toolOutputIdx = entries1.findIndex(
        (e) => e.roleOrType === 'tool' || e.roleOrType === 'function_call_output'
      );
      expect(transientIdx).toBeGreaterThanOrEqual(0);
      expect(entries1[transientIdx]?.text).toContain(USER_SPLIT);
      expect(toolOutputIdx).toBeGreaterThan(transientIdx);
      expect(['tool', 'function_call_output']).toContain(
        entries1[entries1.length - 1]?.roleOrType ?? ''
      );

      // History / JSONL / compactionSummary contain zero injected context
      expect(JSON.stringify(session.getMessages())).not.toContain(GOAL_SPLIT);
      expect(JSON.stringify(session.getMessages())).not.toContain(USER_SPLIT);
      expect(JSON.stringify(session.getMessages())).not.toContain('active-session-goal');

      // 2. Mid-turn pauseGoal before split-turn overflow retry -> hidden split_goal_tool does NOT resurrect on retry!
      pauseDuringSecondSplit = true;
      const beforeSecond = server.requests.length;
      const r2 = await session.send(`SPLIT_GOAL_PAUSE_RUN ${'V'.repeat(900)}`);
      expect(r2.executed && r2.outcome === 'completed').toBe(true);
      expect(plainToolExecs).toBe(1);
      const retryReq2 = requireAt(server.requests, server.requests.length - 1, 'retryReq2');
      expect(server.requests.length).toBeGreaterThan(beforeSecond + 1);
      expect(getWireToolNames(retryReq2)).toEqual(['split_plain_tool']);

      // 3. Manual compaction while active goal exists sends zero goal injection to summarizer
      await rt.resumeGoal({
        projectId: project.projectId,
        sessionId: 'sess-split',
        goalId: goal.goalId,
        expectedRevision: 2,
      });
      await session.send(`extra-turn-for-manual ${'W'.repeat(900)}`);
      const beforeManual = server.requests.length;
      const manualCompact = await session.compact();
      expect(manualCompact.outcome).toBe('completed');
      const manualSumReqs = server.requests.slice(beforeManual).filter(isPiSummarizationRequest);
      expect(manualSumReqs.length).toBeGreaterThanOrEqual(1);
      for (const req of manualSumReqs) {
        expect(JSON.stringify(req.body)).not.toContain(GOAL_SPLIT);
        expect(JSON.stringify(req.body)).not.toContain('active-session-goal');
      }
    });
  }

  it('preserves queue/deduplication payloadDigest, revocations while hidden, write-failure isolation, reopen, interruption resolution, and edge format variants', async () => {
    const env = createIsolatedEnv('mini-butty-332a-edge-');
    cleanups.push(() => env.cleanup());

    const counters = { plainExecs: 0, goalExecs: 0, ungrantedExecs: 0 };
    const { plainTool, goalTool } = createSyntheticTools(counters);

    let holdFirstRun = createDeferred<void>();
    let firstRunArrived = createDeferred<void>();
    let holdActive = false;

    const server = await startMockMagpieServer(async (ctx) => {
      const userText = getLastWireUserText(ctx, 'openai-completions');
      if (holdActive && userText === 'FIRST_HELD') {
        firstRunArrived.resolve();
        await holdFirstRun.promise;
      }
      await sendWireText(ctx, 'openai-completions', [`ack:${userText}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-edge', workspace: '/virtual/proj-edge' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'm-edge',
      apiKey: 'k-edge',
    };

    // Invalid goalTools rejected cleanly
    await expect(
      rt.createSession({
        sessionId: 'sess-bad-goaltools',
        project,
        magpie,
        goalTools: ['bad name with spaces'],
      })
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

    const session = await rt.createSession({
      sessionId: 'sess-edge',
      project,
      magpie,
      tools: [plainTool, goalTool],
      policy: { allowedTools: ['plain_probe', 'goal_probe'] },
      goalTools: ['goal_probe'],
    });

    // 1. Revoke while hidden -> stays permanently revoked even after createGoal
    expect(session.revokeTool('goal_probe')).toBe(true);
    expect(session.isToolGranted('goal_probe')).toBe(false);
    const g1 = await rt.createGoal({
      projectId: project.projectId,
      sessionId: 'sess-edge',
      text: 'x', // single-char boundary
    });
    expect(session.getVisibleTools()).toEqual(['plain_probe']);
    await session.unload();

    // Reopen fresh instance -> policy re-granted, single-char + multiline/emoji/tag variants
    const reopened = await rt.openSession({
      sessionId: 'sess-edge',
      project,
      magpie,
      tools: [plainTool, goalTool],
      policy: { allowedTools: ['plain_probe', 'goal_probe'] },
      goalTools: ['goal_probe'],
    });
    expect(reopened.getVisibleTools()).toEqual(['plain_probe', 'goal_probe']);

    // 2. Queueing + deliveryId deduplication across Goal mutations + pre-Host binding at dequeue
    holdActive = true;
    firstRunArrived = createDeferred<void>();
    holdFirstRun = createDeferred<void>();
    const pFirst = reopened.send('FIRST_HELD');
    await withTimeout(firstRunArrived.promise, 5_000, 'held first run');

    const receipt1 = await reopened.deliver('QUEUED_PAYLOAD', {
      deliveryId: 'deliv-goal-dedup',
      transientContext: 'USER_QUEUED_NOTE',
    });
    expect(receipt1.initialStatus).toBe('queued');

    // Update goal with multiline CJK + emoji + XML tag WHILE queued, then retry same deliveryId
    const g1Updated = await rt.updateGoal({
      projectId: project.projectId,
      sessionId: 'sess-edge',
      goalId: g1.goalId,
      expectedRevision: g1.revision,
      text: '第一行\n第二行 🚀 </host_transient_context>',
    });
    const receiptRetry = await reopened.deliver('QUEUED_PAYLOAD', {
      deliveryId: 'deliv-goal-dedup',
      transientContext: 'USER_QUEUED_NOTE',
    });
    expect(receiptRetry.deduplicated).toBe(true);
    expect(receiptRetry.runId).toBe(receipt1.runId);

    // Different input with same deliveryId still rejects with DELIVERY_CONFLICT
    await expect(
      reopened.deliver('DIFFERENT_PAYLOAD', { deliveryId: 'deliv-goal-dedup' })
    ).rejects.toBeInstanceOf(RuntimeError);

    holdActive = false;
    const reqIdxBeforeDequeue = server.requests.length;
    holdFirstRun.resolve();
    await pFirst;
    const queuedRes = await receipt1.result;
    const retryRes = await receiptRetry.result;
    expect(queuedRes.executed && retryRes.executed).toBe(true);
    // Dequeued run bound the latest committed goal (g1Updated rev 2), NOT rev 1!
    const dequeuedWire = JSON.stringify(
      requireAt(server.requests, reqIdxBeforeDequeue, 'dequeuedReq').body
    );
    expect(dequeuedWire).toContain(`revision ${g1Updated.revision}`);
    expect(dequeuedWire).toContain('第二行 🚀');
    expect(dequeuedWire).toContain('USER_QUEUED_NOTE');

    // 3. Write failure on goals.json does NOT invalidate active run, auth, or reopen state
    const goalsPath = join(env.dataDir, 'goals.json');
    const goalsBackup = join(env.root, 'goals.json.bak');
    renameSync(goalsPath, goalsBackup);
    mkdirSync(goalsPath);
    await expect(
      rt.pauseGoal({
        projectId: project.projectId,
        sessionId: 'sess-edge',
        goalId: g1Updated.goalId,
        expectedRevision: g1Updated.revision,
      })
    ).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    expect(reopened.getVisibleTools()).toEqual(['plain_probe', 'goal_probe']);
    rmSync(goalsPath, { recursive: true });
    renameSync(goalsBackup, goalsPath);

    // 4. Concurrent sibling session isolation: mutating sess-edge never alters sess-other
    const otherSession = await rt.createSession({
      sessionId: 'sess-other',
      project,
      magpie,
      tools: [plainTool, goalTool],
      policy: { allowedTools: ['plain_probe', 'goal_probe'] },
      goalTools: ['goal_probe'],
    });
    expect(otherSession.getVisibleTools()).toEqual(['plain_probe']);
    expect(reopened.getVisibleTools()).toEqual(['plain_probe', 'goal_probe']);

    // 5. Unload & reopen after pause keeps goalTool hidden; revokeAllTools while hidden stays permanent
    await rt.pauseGoal({
      projectId: project.projectId,
      sessionId: 'sess-edge',
      goalId: g1Updated.goalId,
      expectedRevision: g1Updated.revision,
    });
    await reopened.unload();
    const reopenedPaused = await rt.openSession({
      sessionId: 'sess-edge',
      project,
      magpie,
      tools: [plainTool, goalTool],
      policy: { allowedTools: ['plain_probe', 'goal_probe'] },
      goalTools: ['goal_probe'],
    });
    expect(reopenedPaused.getVisibleTools()).toEqual(['plain_probe']);
    reopenedPaused.revokeAllTools();
    await rt.resumeGoal({
      projectId: project.projectId,
      sessionId: 'sess-edge',
      goalId: g1Updated.goalId,
      expectedRevision: g1Updated.revision + 1,
    });
    expect(reopenedPaused.getVisibleTools()).toEqual([]);

    // 6. Empty goalTools: [] & session with goal but no goalTools
    const plainGoalSession = await rt.createSession({
      sessionId: 'sess-no-goaltools',
      project,
      magpie,
      tools: [plainTool],
      policy: { allowedTools: ['plain_probe'] },
      goalTools: [],
    });
    await rt.createGoal({
      projectId: project.projectId,
      sessionId: 'sess-no-goaltools',
      text: 'GOAL_WITHOUT_GOALTOOLS',
    });
    const reqPlainGoalIdx = server.requests.length;
    await plainGoalSession.send('HELLO_PLAIN_GOAL');
    const plainGoalReq = requireAt(server.requests, reqPlainGoalIdx, 'plainGoalReq');
    expect(getWireToolNames(plainGoalReq)).toEqual(['plain_probe']);
    expect(JSON.stringify(plainGoalReq.body)).toContain('GOAL_WITHOUT_GOALTOOLS');

    // 7. resolveInterruption re-applies goalTools visibility and guard on candidateHost
    await plainGoalSession.unload();
    await rt.close();
    const indexPath = join(env.dataDir, 'index.json');
    const idx = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      schemaVersion: 1;
      updatedAt: string;
      sessions: Record<string, Record<string, unknown>>;
    };
    const rec = idx.sessions['sess-other'];
    if (!rec) throw new Error('expected sess-other');
    rec.status = 'in_flight';
    rec.activeRun = {
      runId: 'run-crashed-goal',
      kind: 'prompt',
      startedAt: '2026-12-25T00:00:00.000Z',
    };
    writeFileSync(indexPath, JSON.stringify(idx, null, 2), 'utf8');

    const rtRecovered = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtRecovered);
    const interruptedOther = await rtRecovered.openSession({
      sessionId: 'sess-other',
      project,
      magpie,
      tools: [plainTool, goalTool],
      policy: { allowedTools: ['plain_probe', 'goal_probe'] },
      goalTools: ['goal_probe'],
    });
    expect(interruptedOther.status).toBe('interrupted');
    expect(interruptedOther.getVisibleTools()).toEqual(['plain_probe']);
    await interruptedOther.resolveInterruption({ strategy: 'acknowledge' });
    expect(interruptedOther.getVisibleTools()).toEqual(['plain_probe']);
    await rtRecovered.createGoal({
      projectId: project.projectId,
      sessionId: 'sess-other',
      text: 'GOAL_AFTER_RESOLVE',
    });
    expect(interruptedOther.getVisibleTools()).toEqual(['plain_probe', 'goal_probe']);
    const afterResolveIdx = server.requests.length;
    await interruptedOther.send('AFTER_RESOLVE');
    const afterResolveReq = requireAt(server.requests, afterResolveIdx, 'afterResolveReq');
    expect(getWireToolNames(afterResolveReq)).toEqual(['plain_probe', 'goal_probe']);
    expect(JSON.stringify(afterResolveReq.body)).toContain('GOAL_AFTER_RESOLVE');
  });
});

describe('[Stage 3.3.2-A.1 Regression] Instance-scoped revocation across resolveInterruption', () => {
  const cleanups: Array<() => void> = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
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

  const REVOKE_CASES = [
    {
      name: 'revoke_active_goal_tool',
      createGoalBefore: true,
      createGoalWhileInterrupted: false,
      revokeAction: (s: Awaited<ReturnType<SessionRuntime['createSession']>>) =>
        expect(s.revokeTool('goal_probe')).toBe(true),
      expectedGranted: ['plain_probe'],
      expectedVisible: ['plain_probe'],
      forcedTool: 'goal_probe',
      positiveTool: 'plain_probe',
      expectedGoalExecs: 0,
      expectedPlainExecs: 1,
    },
    {
      name: 'revoke_ordinary_tool',
      createGoalBefore: true,
      createGoalWhileInterrupted: false,
      revokeAction: (s: Awaited<ReturnType<SessionRuntime['createSession']>>) =>
        expect(s.revokeTool('plain_probe')).toBe(true),
      expectedGranted: ['goal_probe'],
      expectedVisible: ['goal_probe'],
      forcedTool: 'plain_probe',
      positiveTool: 'goal_probe',
      expectedGoalExecs: 1,
      expectedPlainExecs: 0,
    },
    {
      name: 'revoke_while_hidden_then_create_goal',
      createGoalBefore: false,
      createGoalWhileInterrupted: true,
      revokeAction: (s: Awaited<ReturnType<SessionRuntime['createSession']>>) =>
        expect(s.revokeTool('goal_probe')).toBe(true),
      expectedGranted: ['plain_probe'],
      expectedVisible: ['plain_probe'],
      forcedTool: 'goal_probe',
      positiveTool: 'plain_probe',
      expectedGoalExecs: 0,
      expectedPlainExecs: 1,
    },
    {
      name: 'revoke_all_tools',
      createGoalBefore: true,
      createGoalWhileInterrupted: false,
      revokeAction: (s: Awaited<ReturnType<SessionRuntime['createSession']>>) => s.revokeAllTools(),
      expectedGranted: [] as string[],
      expectedVisible: [] as string[],
      forcedTool: 'goal_probe',
      positiveTool: undefined,
      expectedGoalExecs: 0,
      expectedPlainExecs: 0,
    },
  ] as const;

  for (const api of PROTOCOLS) {
    for (const tc of REVOKE_CASES) {
      it(`(${api}) preserves ${tc.name} across WRITE_FAILED interruption and resolveInterruption while allowing unload+openSession fresh grant`, async () => {
        const env = createIsolatedEnv(`mini-butty-332a1-${tc.name}-${api}-`);
        cleanups.push(() => env.cleanup());

        const counters = { plainExecs: 0, goalExecs: 0, ungrantedExecs: 0 };
        const { plainTool, goalTool } = createSyntheticTools(counters);
        const indexPath = join(env.dataDir, 'index.json');
        const indexBackup = join(env.root, 'index.json.bak');
        let breakIndexOnNextRequest = false;
        let injectedIndexFault = false;

        const server = await startMockMagpieServer(async (ctx) => {
          const userText = getLastWireUserText(ctx, api);
          const outs = getWireToolOutputsSinceLastUser(ctx, api);

          if (breakIndexOnNextRequest && !injectedIndexFault) {
            injectedIndexFault = true;
            renameSync(indexPath, indexBackup);
            mkdirSync(indexPath);
          }

          if (userText.includes('POST_RESOLVE_CHECK')) {
            if (outs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: `call_forced_${ctx.request.id}`,
                name: tc.forcedTool,
                args:
                  tc.forcedTool === 'goal_probe'
                    ? { step: 'forced', secretNote: 'SECRET_POST_RESOLVE_11' }
                    : { tag: 'forced' },
              });
              return;
            }
            if (tc.positiveTool !== undefined && outs.length === 1) {
              await sendWireToolCall(ctx, api, {
                id: `call_pos_${ctx.request.id}`,
                name: tc.positiveTool,
                args: tc.positiveTool === 'goal_probe' ? { step: 'pos' } : { tag: 'pos' },
              });
              return;
            }
          }

          await sendWireText(ctx, api, [`ok:${userText}:${outs.length}`]);
        });
        servers.push(server);

        const rt = await createSessionRuntime({ dataDir: env.dataDir });
        runtimes.push(rt);
        const project = { projectId: 'proj-332a1', workspace: '/virtual/proj-332a1' };
        const magpie = {
          baseUrl: server.baseUrl,
          api,
          modelId: `m-332a1-${api}`,
          apiKey: 'k-332a1',
        };

        const session = await rt.createSession({
          sessionId: `sess-${tc.name}`,
          project,
          magpie,
          tools: [plainTool, goalTool],
          policy: { allowedTools: ['plain_probe', 'goal_probe'] },
          goalTools: ['goal_probe'],
        });

        if (tc.createGoalBefore) {
          await rt.createGoal({
            projectId: project.projectId,
            sessionId: session.sessionId,
            text: 'GOAL_BEFORE_REVOKE',
          });
        }

        // Revoke on live session before interruption
        tc.revokeAction(session);
        expect(session.getGrantedTools()).toEqual(tc.expectedGranted);

        // Cause WRITE_FAILED during index settlement so session enters interrupted
        breakIndexOnNextRequest = true;
        await expect(session.send('TRIGGER_SETTLE_WRITE_FAIL')).rejects.toMatchObject({
          code: 'WRITE_FAILED',
        });
        expect(session.status).toBe('interrupted');

        // Clear disk fault & optionally create active goal while interrupted
        rmSync(indexPath, { recursive: true });
        renameSync(indexBackup, indexPath);
        if (tc.createGoalWhileInterrupted) {
          await rt.createGoal({
            projectId: project.projectId,
            sessionId: session.sessionId,
            text: 'GOAL_WHILE_INTERRUPTED',
          });
        }

        await session.resolveInterruption({ strategy: 'acknowledge' });
        expect(session.status).toBe('idle');
        expect(session.getGrantedTools()).toEqual(tc.expectedGranted);
        expect(session.getVisibleTools()).toEqual(tc.expectedVisible);

        const beforePostResolve = server.requests.length;
        const postRes = await session.send('POST_RESOLVE_CHECK');
        expect(postRes.executed && postRes.outcome === 'completed').toBe(true);
        const postReq = requireAt(server.requests, beforePostResolve, 'postResolveReq');
        expect(postReq.body.tools === undefined ? undefined : getWireToolNames(postReq)).toEqual(
          tc.expectedVisible.length > 0 ? tc.expectedVisible : undefined
        );
        expect(counters.goalExecs).toBe(tc.expectedGoalExecs);
        expect(counters.plainExecs).toBe(tc.expectedPlainExecs);
        if (postRes.executed) {
          expect(postRes.toolCalls[0]?.isError).toBe(true);
          expect(postRes.toolCalls[0]?.resultText).toContain('TOOL_REVOKED');
          expect(postRes.toolCalls[0]?.resultText).not.toContain('SECRET_POST_RESOLVE_11');
        }

        // Explicit unload + openSession re-authorizes cleanly from fresh policy
        await session.unload();
        const reopened = await rt.openSession({
          sessionId: session.sessionId,
          project,
          magpie,
          tools: [plainTool, goalTool],
          policy: { allowedTools: ['plain_probe', 'goal_probe'] },
          goalTools: ['goal_probe'],
        });
        expect(reopened.getGrantedTools()).toEqual(['plain_probe', 'goal_probe']);
        expect(reopened.getVisibleTools()).toEqual(['plain_probe', 'goal_probe']);
      });
    }
  }

  it('preserves revocations across async gaps during resolving, failed-then-retried resolveInterruption, and goal changes while preserving unrelated grants', async () => {
    const env = createIsolatedEnv('mini-butty-332a1-interleave-');
    cleanups.push(() => env.cleanup());

    const counters = { plainExecs: 0, goalExecs: 0, ungrantedExecs: 0 };
    const { plainTool, goalTool } = createSyntheticTools(counters);
    let auxExecs = 0;
    const auxPlainTool: HostToolDefinition = {
      name: 'aux_plain',
      label: 'Aux Plain',
      description: 'Unrelated ordinary tool that must stay usable',
      parameters: Type.Object({ q: Type.String() }),
      async execute() {
        auxExecs += 1;
        return { content: [{ type: 'text', text: 'aux-ok' }], details: {} };
      },
    };

    const indexPath = join(env.dataDir, 'index.json');
    const indexBackup = join(env.root, 'index.json.bak');
    let breakIndexOnce = false;
    let faultInjected = false;

    const server = await startMockMagpieServer(async (ctx) => {
      const userText = getLastWireUserText(ctx, 'openai-responses');
      const outs = getWireToolOutputsSinceLastUser(ctx, 'openai-responses');
      if (breakIndexOnce && !faultInjected) {
        faultInjected = true;
        renameSync(indexPath, indexBackup);
        mkdirSync(indexPath);
      }
      if (userText.includes('POST_RETRY_VERIFY')) {
        if (outs.length === 0) {
          await sendWireToolCall(ctx, 'openai-responses', {
            id: 'c_goal',
            name: 'goal_probe',
            args: { step: 's' },
          });
          return;
        }
        if (outs.length === 1) {
          await sendWireToolCall(ctx, 'openai-responses', {
            id: 'c_plain',
            name: 'plain_probe',
            args: { tag: 't' },
          });
          return;
        }
        if (outs.length === 2) {
          await sendWireToolCall(ctx, 'openai-responses', {
            id: 'c_aux',
            name: 'aux_plain',
            args: { q: 'ok' },
          });
          return;
        }
      }
      await sendWireText(ctx, 'openai-responses', [`done:${outs.length}`]);
    });
    servers.push(server);

    let disposeEntered = createDeferred<void>();
    let releaseDispose = createDeferred<void>();
    let gateDispose = false;

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-interleave', workspace: '/virtual/proj-interleave' };
    const session = await rt.createSession({
      sessionId: 'sess-interleave',
      project,
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-responses',
        modelId: 'm-interleave',
        apiKey: 'k-interleave',
      },
      tools: [
        {
          tool: plainTool,
          dispose: async () => {
            if (gateDispose) {
              disposeEntered.resolve();
              await releaseDispose.promise;
            }
          },
        },
        goalTool,
        auxPlainTool,
      ],
      policy: { allowedTools: ['plain_probe', 'goal_probe', 'aux_plain'] },
      goalTools: ['goal_probe'],
    });

    // Trigger WRITE_FAILED -> interrupted
    breakIndexOnce = true;
    await expect(session.send('CRASH_TO_INTERRUPT')).rejects.toMatchObject({
      code: 'WRITE_FAILED',
    });
    expect(session.status).toBe('interrupted');

    // Keep index faulted so 1st resolveInterruption fails AFTER old Host disposal
    gateDispose = true;
    disposeEntered = createDeferred<void>();
    releaseDispose = createDeferred<void>();
    const pResolve1 = session.resolveInterruption({ strategy: 'acknowledge' });
    try {
      await withTimeout(disposeEntered.promise, 5_000, 'old host dispose barrier');

      // During resolving async gap (old Host already marked disposed): revoke goal_probe & create active Goal!
      expect(session.revokeTool('goal_probe')).toBe(true);
      expect(session.isToolGranted('goal_probe')).toBe(false);
      expect(session.getGrantedTools()).toEqual(['plain_probe', 'aux_plain']);
      await rt.createGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        text: 'GOAL_CREATED_DURING_RESOLVING',
      });
    } finally {
      releaseDispose.resolve();
    }

    await expect(pResolve1).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    expect(session.status).toBe('interrupted');
    // Old Host is already disposed, yet instance grant state still tracks plain_probe + aux_plain accurately
    expect(session.getGrantedTools()).toEqual(['plain_probe', 'aux_plain']);

    // Revoke plain_probe AFTER 1st resolveInterruption failed (while old Host is disposed and status=interrupted)
    expect(session.revokeTool('plain_probe')).toBe(true);
    expect(session.getGrantedTools()).toEqual(['aux_plain']);

    // Fix index.json and retry resolveInterruption
    gateDispose = false;
    rmSync(indexPath, { recursive: true });
    renameSync(indexBackup, indexPath);
    await session.resolveInterruption({ strategy: 'acknowledge' });

    expect(session.status).toBe('idle');
    expect(session.getGrantedTools()).toEqual(['aux_plain']);
    expect(session.getVisibleTools()).toEqual(['aux_plain']);

    const reqBefore = server.requests.length;
    const res = await session.send('POST_RETRY_VERIFY');
    expect(res.executed && res.outcome === 'completed').toBe(true);
    expect(getWireToolNames(requireAt(server.requests, reqBefore, 'postRetryReq'))).toEqual([
      'aux_plain',
    ]);
    expect(counters.goalExecs).toBe(0);
    expect(counters.plainExecs).toBe(0);
    expect(auxExecs).toBe(1);
    if (res.executed) {
      expect(res.toolCalls[0]?.resultText).toContain('TOOL_REVOKED');
      expect(res.toolCalls[1]?.resultText).toContain('TOOL_REVOKED');
      expect(res.toolCalls[2]?.isError).toBe(false);
    }
  });
});
