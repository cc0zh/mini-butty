import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Type } from 'typebox';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createExecutionHostSession,
  type HostToolDefinition,
  INTERNAL_CONTINUATION_CUSTOM_TYPE,
  INTERNAL_CONTINUATION_SIGNAL,
  type MagpieApi,
  readSanitizedPersistedMessages,
  readSanitizedPersistedVisibleMessages,
} from './index.js';
import {
  createDeferred,
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  isPiSummarizationRequest,
  type MockGatewayContext,
  type MockMagpieServer,
  type RecordedGatewayRequest,
  sendWireOverflowError,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  withTimeout,
} from './testing/index.js';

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

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) {
    return 0;
  }
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) {
      break;
    }
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

describe('[Contract / HTTP Behavior] Controlled single-shot internal continuation, transientContext, and compaction across protocols', () => {
  const servers: MockMagpieServer[] = [];
  const tempRoots: string[] = [];

  function createTempRoot(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close();
      }
    }
    while (tempRoots.length > 0) {
      const root = tempRoots.pop();
      if (root) {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  for (const api of ['openai-completions', 'openai-responses'] as const) {
    it(`(${api}): places transientContext before custom continuation on initial & backfill requests, keeps persisted history clean, and captures summarization request bodies`, async () => {
      const root = createTempRoot(`mini-butty-cont-${api}-`);
      const sessionDir = join(root, 'sessions');
      const capturedMainRequests: RecordedGatewayRequest[] = [];
      const capturedSummaryRequests: RecordedGatewayRequest[] = [];
      let toolCallCount = 0;

      const server = await startMockMagpieServer(async (ctx: MockGatewayContext) => {
        if (isPiSummarizationRequest(ctx.request)) {
          capturedSummaryRequests.push(ctx.request);
          await sendWireText(
            ctx,
            api,
            ['## Goal\nContinue goal check safely.\n\n## Critical Context\nSummarized.'],
            {
              usage: {
                prompt_tokens: 180,
                completion_tokens: 30,
                total_tokens: 210,
                cached_tokens: 0,
              },
            }
          );
          return;
        }

        capturedMainRequests.push(ctx.request);
        const bodyText = JSON.stringify(ctx.request.body);
        const lastUserText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        // Request 1: initial user prompt (long enough so threshold compaction summarizes prior turns including custom continuation)
        if (lastUserText === 'USER_SEED_Q1' && toolOutputs.length === 0) {
          await sendWireText(ctx, api, [`USER_SEED_A1:${'S'.repeat(600)}`], {
            usage: {
              prompt_tokens: 200,
              completion_tokens: 160,
              total_tokens: 360,
              cached_tokens: 0,
            },
          });
          return;
        }

        // Request 2 & 3: internal continuation with tool call + backfill (assistant includes a controlled echo snippet)
        if (
          bodyText.includes('TRANSIENT_GOAL_CONT_1') &&
          toolOutputs.length === 0 &&
          !bodyText.includes('USER_POST_TURN')
        ) {
          await sendWireToolCall(ctx, api, {
            id: 'call_cont_1',
            name: 'read_status',
            args: { item: 'alpha' },
            usage: {
              prompt_tokens: 220,
              completion_tokens: 25,
              total_tokens: 245,
              cached_tokens: 50,
            },
          });
          return;
        }
        if (
          bodyText.includes('TRANSIENT_GOAL_CONT_1') &&
          toolOutputs.length === 1 &&
          !bodyText.includes('USER_POST_TURN')
        ) {
          await sendWireText(ctx, api, ['CONTINUATION_REPLY_1 MODEL_PROACTIVE_ECHO_TAG'], {
            usage: {
              prompt_tokens: 280,
              completion_tokens: 30,
              total_tokens: 310,
              cached_tokens: 100,
            },
          });
          return;
        }

        // Request 4: later ordinary user turn (large usage triggers threshold compaction after turn)
        if (lastUserText === 'USER_POST_TURN') {
          await sendWireText(ctx, api, [`USER_POST_A2:${'P'.repeat(1200)}`], {
            usage: {
              prompt_tokens: 3400,
              completion_tokens: 500,
              total_tokens: 3900,
              cached_tokens: 0,
            },
          });
          return;
        }

        await sendWireText(ctx, api, ['FINAL_AFTER_COMPACT'], {
          usage: {
            prompt_tokens: 400,
            completion_tokens: 20,
            total_tokens: 420,
            cached_tokens: 200,
          },
        });
      });
      servers.push(server);

      const statusTool: HostToolDefinition = {
        name: 'read_status',
        label: 'Read Status',
        description: 'Reads synthetic status',
        parameters: Type.Object({ item: Type.String() }),
        async execute(_id, params) {
          toolCallCount += 1;
          return {
            content: [{ type: 'text', text: `status:${(params as { item: string }).item}` }],
            details: {},
          };
        },
      };

      const host = await createExecutionHostSession({
        sessionId: `cont-sess-${api}`,
        cwd: '/virtual/cont',
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
          contextWindow: 4096,
        },
        prompt: {
          roleBaseline: 'STABLE_BASE_PROMPT',
        },
        tools: [statusTool],
        policy: { allowedTools: ['read_status'] },
        compaction: {
          enabled: true,
          reserveTokens: 512,
          keepRecentTokens: 200,
        },
        persistence: {
          mode: 'create',
          sessionDir,
        },
      });

      const r1 = await host.prompt('USER_SEED_Q1');
      expect(r1.outcome).toBe('completed');
      expect(r1.text).toBe(`USER_SEED_A1:${'S'.repeat(600)}`);

      const r2 = await host.continueInternal({
        transientContext: [
          { label: 'active-session-goal', content: 'TRANSIENT_GOAL_CONT_1' },
          { label: 'goal-declaration-rules', content: 'TRANSIENT_RULES_CONT_1' },
        ],
      });
      expect(r2.outcome).toBe('completed');
      expect(r2.text).toBe('CONTINUATION_REPLY_1 MODEL_PROACTIVE_ECHO_TAG');
      expect(toolCallCount).toBe(1);
      expect(r2.usage?.totalTokens).toBe(555);
      expect(r2.inputCache?.hitRate).toBeCloseTo(150 / 500, 5);
      // Before compaction, active host projection includes the custom continuation message (role: 'custom')
      expect(host.getMessages().some((m) => m.role === 'custom')).toBe(true);

      // Verify initial + tool backfill requests of continueInternal:
      // - transientContext appears ONCE per request, immediately BEFORE INTERNAL_CONTINUATION_SIGNAL
      // - system prompt stays stable
      const contInitial = capturedMainRequests[1];
      const contBackfill = capturedMainRequests[2];
      expect(contInitial).toBeDefined();
      expect(contBackfill).toBeDefined();
      if (!contInitial || !contBackfill) {
        throw new Error('Missing expected continuation requests');
      }
      for (const req of [contInitial, contBackfill]) {
        const bodyStr = JSON.stringify(req.body);
        expect(countOccurrences(bodyStr, 'TRANSIENT_GOAL_CONT_1')).toBe(1);
        expect(countOccurrences(bodyStr, 'TRANSIENT_RULES_CONT_1')).toBe(1);
        expect(countOccurrences(bodyStr, INTERNAL_CONTINUATION_SIGNAL)).toBe(1);

        const ordered = getOrderedWireEntries(req, api);
        const transientIdx = ordered.findIndex((e) => e.text.includes('TRANSIENT_GOAL_CONT_1'));
        const signalIdx = ordered.findIndex((e) => e.text.includes(INTERNAL_CONTINUATION_SIGNAL));
        const seedReplyIdx = ordered.findIndex((e) => e.text.includes('USER_SEED_A1'));
        expect(transientIdx).toBeGreaterThan(seedReplyIdx);
        expect(signalIdx).toBe(transientIdx + 1);
      }

      // Subsequent ordinary user turn must NOT leak prior transientContext and must trigger threshold compaction
      const r3 = await host.prompt('USER_POST_TURN');
      expect(r3.outcome).toBe('completed');
      expect(
        r3.compactions?.some((c) => c.reason === 'threshold' && c.outcome === 'completed')
      ).toBe(true);
      const r3Body = JSON.stringify(capturedMainRequests[3]?.body);
      expect(r3Body).not.toContain('TRANSIENT_GOAL_CONT_1');
      expect(r3Body).not.toContain('TRANSIENT_RULES_CONT_1');

      // Inspect ACTUAL captured summarization request body, distinguishing:
      // 1) Host transient injections -> MUST NOT appear
      // 2) Pi's convertToLlm + serializeConversation -> serializes custom_message ONLY as fixed
      //    non-authorizing signal (`[User]: <INTERNAL_CONTINUATION_SIGNAL>`) with no business body
      // 3) Model proactive echo -> appears strictly under `[Assistant]: ...`
      expect(capturedSummaryRequests.length).toBeGreaterThanOrEqual(1);
      const summaryBody = JSON.stringify(capturedSummaryRequests[0]?.body);
      expect(summaryBody).not.toContain('TRANSIENT_GOAL_CONT_1');
      expect(summaryBody).not.toContain('TRANSIENT_RULES_CONT_1');
      expect(summaryBody).not.toContain('<host_transient_context>');
      expect(summaryBody).toContain(`[User]: ${INTERNAL_CONTINUATION_SIGNAL}`);
      expect(summaryBody).toContain(`[Assistant]: CONTINUATION_REPLY_1 MODEL_PROACTIVE_ECHO_TAG`);

      // Next turn after threshold compaction works cleanly
      const r4 = await host.prompt('AFTER_COMPACT_Q');
      expect(r4.outcome).toBe('completed');
      expect(r4.text).toBe('FINAL_AFTER_COMPACT');

      // Real user typing identical INTERNAL_CONTINUATION_SIGNAL remains a normal visible user message!
      const rSameText = await host.prompt(INTERNAL_CONTINUATION_SIGNAL);
      expect(rSameText.outcome).toBe('completed');

      const sessionFile = host.persistenceInfo.sessionFile;
      if (!sessionFile) {
        throw new Error('Expected persisted sessionFile');
      }
      await host.dispose();

      // Persisted JSONL stores custom_message with display:false and NEVER stores transientContext or '继续'
      const rawJsonl = readFileSync(sessionFile, 'utf8');
      expect(rawJsonl).not.toContain('TRANSIENT_GOAL_CONT_1');
      expect(rawJsonl).not.toContain('TRANSIENT_RULES_CONT_1');
      expect(rawJsonl).toContain(`"type":"custom_message"`);
      expect(rawJsonl).toContain(`"customType":"${INTERNAL_CONTINUATION_CUSTOM_TYPE}"`);
      expect(rawJsonl).toContain(`"display":false`);

      // User-readable history excludes internal continuation custom_message, keeps assistant reply
      // AND keeps the real user message even when its text equals INTERNAL_CONTINUATION_SIGNAL!
      const visible = readSanitizedPersistedVisibleMessages({
        sessionDir,
        sessionFile,
        expectedSessionId: `cont-sess-${api}`,
        expectedCwd: '/virtual/cont',
      });
      expect(visible.map((m) => ({ role: m.role, text: m.text }))).toEqual([
        { role: 'user', text: 'USER_SEED_Q1' },
        { role: 'assistant', text: `USER_SEED_A1:${'S'.repeat(600)}` },
        { role: 'assistant', text: 'CONTINUATION_REPLY_1 MODEL_PROACTIVE_ECHO_TAG' },
        { role: 'user', text: 'USER_POST_TURN' },
        { role: 'assistant', text: `USER_POST_A2:${'P'.repeat(1200)}` },
        { role: 'user', text: 'AFTER_COMPACT_Q' },
        { role: 'assistant', text: 'FINAL_AFTER_COMPACT' },
        { role: 'user', text: INTERNAL_CONTINUATION_SIGNAL },
        { role: 'assistant', text: 'FINAL_AFTER_COMPACT' },
      ]);

      // Full sanitized projection after compaction includes compactionSummary while raw JSONL retains custom_message
      const history = readSanitizedPersistedMessages({
        sessionDir,
        sessionFile,
        expectedSessionId: `cont-sess-${api}`,
        cwd: '/virtual/cont',
      });
      expect(history.some((m) => m.role === 'compactionSummary')).toBe(true);
    });

    it(`(${api}): handles mid-tool split-turn overflow compaction during internal continuation without duplicating transientContext or re-running tools`, async () => {
      const capturedMainRequests: RecordedGatewayRequest[] = [];
      const capturedSummaryRequests: RecordedGatewayRequest[] = [];
      const executedSteps: string[] = [];
      let mainIdx = 0;

      const server = await startMockMagpieServer(async (ctx: MockGatewayContext) => {
        if (isPiSummarizationRequest(ctx.request)) {
          capturedSummaryRequests.push(ctx.request);
          await sendWireText(ctx, api, ['Split turn summary checkpoint.']);
          return;
        }

        capturedMainRequests.push(ctx.request);
        mainIdx += 1;
        if (mainIdx === 1) {
          await sendWireToolCall(ctx, api, {
            id: 'call_split_1',
            name: 'step_tool',
            args: { step: 'ONE', payload: 'A'.repeat(600) },
          });
          return;
        }
        if (mainIdx === 2) {
          await sendWireToolCall(ctx, api, {
            id: 'call_split_2',
            name: 'step_tool',
            args: { step: 'TWO', payload: 'B'.repeat(600) },
          });
          return;
        }
        if (mainIdx === 3) {
          await sendWireOverflowError(ctx, api);
          return;
        }
        await sendWireText(ctx, api, ['SPLIT_CONTINUATION_RECOVERED']);
      });
      servers.push(server);

      const stepTool: HostToolDefinition = {
        name: 'step_tool',
        label: 'Step Tool',
        description: 'Records split-turn steps',
        parameters: Type.Object({ step: Type.String(), payload: Type.String() }),
        async execute(_id, params) {
          const typed = params as { step: string; payload: string };
          executedSteps.push(typed.step);
          return {
            content: [{ type: 'text', text: `STEP_${typed.step}:${'X'.repeat(500)}` }],
            details: {},
          };
        },
      };

      const host = await createExecutionHostSession({
        sessionId: `cont-split-${api}`,
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
          contextWindow: 1500,
        },
        tools: [stepTool],
        policy: { allowedTools: ['step_tool'] },
        compaction: {
          enabled: true,
          reserveTokens: 300,
          keepRecentTokens: 250,
        },
      });

      const res = await host.continueInternal({
        transientContext: { label: 'active-session-goal', content: 'SPLIT_TRANSIENT_GOAL' },
      });
      expect(res.outcome).toBe('completed');
      expect(res.text).toBe('SPLIT_CONTINUATION_RECOVERED');
      expect(executedSteps).toEqual(['ONE', 'TWO']);
      expect(
        res.compactions?.some((c) => c.reason === 'overflow' && c.outcome === 'completed')
      ).toBe(true);

      // Summary request(s) must NEVER contain transientContext
      expect(capturedSummaryRequests.length).toBeGreaterThanOrEqual(1);
      for (const sumReq of capturedSummaryRequests) {
        const sumBody = JSON.stringify(sumReq.body);
        expect(sumBody).not.toContain('SPLIT_TRANSIENT_GOAL');
        expect(sumBody).not.toContain('<host_transient_context>');
      }

      // Post-split recovery request (#4) must place transientContext ONCE immediately AFTER compactionSummary
      // and BEFORE retained toolCall/toolResult (never after the final toolResult).
      const retryReq = capturedMainRequests[3];
      if (!retryReq) {
        throw new Error('Missing post-split retry request');
      }
      expect(countOccurrences(JSON.stringify(retryReq.body), 'SPLIT_TRANSIENT_GOAL')).toBe(1);
      const ordered = getOrderedWireEntries(retryReq, api);
      const summaryIdx = ordered.findIndex((e) =>
        e.text.includes('Split turn summary checkpoint.')
      );
      const transientIdx = ordered.findIndex((e) => e.text.includes('SPLIT_TRANSIENT_GOAL'));
      const lastEntry = ordered[ordered.length - 1];
      expect(summaryIdx).toBeGreaterThanOrEqual(0);
      expect(transientIdx).toBe(summaryIdx + 1);
      expect(lastEntry?.text).not.toContain('SPLIT_TRANSIENT_GOAL');

      await host.dispose();
    });
  }

  it('enforces async authorize, mid-auth revokeTool, abort, and redaction on ExecutionHostSession.continueInternal', async () => {
    const authEntered = createDeferred<void>();
    const releaseAuth = createDeferred<void>();
    let toolExecuted = 0;

    const server = await startMockMagpieServer(async (ctx) => {
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');
      if (toolOutputs.length === 0) {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_auth_cont',
          name: 'guarded_op',
          args: { token: 'SECRET_ARG_99', query: 'check' },
        });
        return;
      }
      await sendWireText(ctx, 'openai-completions', [`done:${toolOutputs[0]}`]);
    });
    servers.push(server);

    const guardedTool: HostToolDefinition = {
      name: 'guarded_op',
      label: 'Guarded Op',
      description: 'Guarded operation',
      parameters: Type.Object({ token: Type.String(), query: Type.String() }),
      async execute() {
        toolExecuted += 1;
        return { content: [{ type: 'text', text: 'executed' }], details: {} };
      },
    };

    const host = await createExecutionHostSession({
      sessionId: 'cont-host-guard',
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      tools: [guardedTool],
      policy: {
        allowedTools: ['guarded_op'],
        async authorize() {
          authEntered.resolve();
          await releaseAuth.promise;
          return { allowed: true };
        },
      },
    });

    const pRun = host.continueInternal({
      transientContext: { label: 'active-session-goal', content: 'GUARD_TEST_GOAL' },
    });
    await withTimeout(authEntered.promise, 5000, 'authEntered');
    expect(host.revokeTool('guarded_op')).toBe(true);
    releaseAuth.resolve();

    const res = await pRun;
    expect(res.outcome).toBe('completed');
    expect(toolExecuted).toBe(0);
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0]?.isError).toBe(true);
    expect(res.toolCalls[0]?.resultText).toContain('TOOL_REVOKED');
    expect(JSON.stringify(res)).not.toContain('SECRET_ARG_99');

    await host.dispose();
  });
});
