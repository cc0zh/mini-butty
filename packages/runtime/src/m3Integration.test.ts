import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEditResourceScope,
  createEditTextFileTool,
  createGrepTextTool,
  createIsolatedComputeTool,
  createListFilesTool,
  createReadResourceScope,
  createReadTextFileTool,
  createWebSearchTool,
  createWriteResourceScope,
  createWriteTextFileTool,
  EDIT_TEXT_FILE_TOOL_NAME,
  GREP_TEXT_TOOL_NAME,
  ISOLATED_COMPUTE_TOOL_NAME,
  LIST_FILES_TOOL_NAME,
  type MagpieApi,
  READ_TEXT_FILE_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  WRITE_TEXT_FILE_TOOL_NAME,
} from '@mini-butty/engine';
import {
  createControlledWebFetchTool,
  createDeferred,
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  isPiSummarizationRequest,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createSessionRuntime, type RuntimeEvent, type SessionRuntime } from './index.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'runtime-data');
  const docsDir = join(root, 'docs');
  const outDir = join(root, 'out');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  mkdirSync(docsDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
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
    outDir,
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

describe('[Contract / M3 Integration] End-to-end controlled tools, approvals, compute, web offline stubs, Goal & Trace', () => {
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
    it(`runs read -> compute -> offline web -> approved write/edit -> goal_complete -> objective disk & trace check (${api})`, async () => {
      const env = createIsolatedEnv(`mb-m3-e2e-${api}-`);
      cleanups.push(() => env.cleanup());

      const sourceFile = join(env.docsDir, 'ledger.txt');
      const reportFile = join(env.outDir, 'summary-report.md');
      const deniedFile = join(env.outDir, 'denied-report.md');
      const secretMarker = `SECRET_M3_MARKER_${api}_7711`;
      const apiKey = `MAGPIE_M3_KEY_${api}_9922`;

      writeFileSync(sourceFile, 'item:apples price:12\nitem:oranges price:30\n', 'utf8');

      let searchHttpCalls = 0;
      let fetchTransportCalls = 0;
      let stepIndex = 0;

      const server = await startMockMagpieServer(async (ctx) => {
        if (isPiSummarizationRequest(ctx.request)) {
          await sendWireText(ctx, api, ['Summarized M3 integration session.']);
          return;
        }
        const body = ctx.request.body;
        const isServerSearchCall =
          Array.isArray(body.tools) && body.tools.some((t) => t.type === 'web_search');
        if (isServerSearchCall) {
          searchHttpCalls += 1;
          ctx.sendSseHeaders();
          await ctx.sendSseJson(
            { type: 'response.created', response: { id: 'resp_m3_ws', status: 'in_progress' } },
            { event: 'response.created' }
          );
          await ctx.sendSseJson(
            {
              type: 'response.output_item.done',
              output_index: 0,
              item: {
                id: 'ws_m3_1',
                type: 'web_search_call',
                status: 'completed',
                action: {
                  type: 'search',
                  sources: [{ title: 'Tax Bulletin', url: 'https://tax.example/rate' }],
                },
              },
            },
            { event: 'response.output_item.done' }
          );
          await ctx.sendSseJson(
            {
              type: 'response.output_text.delta',
              item_id: 'msg_m3_ws',
              output_index: 1,
              content_index: 0,
              delta: 'Standard rate note: 10%.',
            },
            { event: 'response.output_text.delta' }
          );
          await ctx.sendSseJson(
            {
              type: 'response.completed',
              response: {
                id: 'resp_m3_ws',
                status: 'completed',
                output: [
                  {
                    id: 'ws_m3_1',
                    type: 'web_search_call',
                    status: 'completed',
                    action: {
                      type: 'search',
                      sources: [{ title: 'Tax Bulletin', url: 'https://tax.example/rate' }],
                    },
                  },
                  {
                    id: 'msg_m3_ws',
                    type: 'message',
                    role: 'assistant',
                    content: [
                      {
                        type: 'output_text',
                        text: 'Standard rate note: 10%.',
                        annotations: [],
                      },
                    ],
                  },
                ],
              },
            },
            { event: 'response.completed' }
          );
          ctx.rawResponse.end();
          return;
        }

        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        if (userText.startsWith('RUN_WORKFLOW:')) {
          stepIndex = toolOutputs.length;
          if (stepIndex === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'call_m3_read',
              name: READ_TEXT_FILE_TOOL_NAME,
              args: { path: sourceFile },
            });
            return;
          }
          if (stepIndex === 1) {
            await sendWireToolCall(ctx, api, {
              id: 'call_m3_compute',
              name: ISOLATED_COMPUTE_TOOL_NAME,
              args: {
                code: 'export default function(input) { return { subtotal: input.a + input.b, withTax: (input.a + input.b) * 1.1 }; }',
                input: { a: 12, b: 30 },
              },
            });
            return;
          }
          if (stepIndex === 2) {
            await sendWireToolCall(ctx, api, {
              id: 'call_m3_search',
              name: WEB_SEARCH_TOOL_NAME,
              args: { query: 'tax bulletin' },
            });
            return;
          }
          if (stepIndex === 3) {
            await sendWireToolCall(ctx, api, {
              id: 'call_m3_fetch',
              name: WEB_FETCH_TOOL_NAME,
              args: { url: `https://tax.example/rate?token=${secretMarker}` },
            });
            return;
          }
          if (stepIndex === 4) {
            await sendWireToolCall(ctx, api, {
              id: 'call_m3_write',
              name: WRITE_TEXT_FILE_TOOL_NAME,
              args: {
                path: reportFile,
                content: 'Subtotal: 42\nTotalDraft: 46.2\n',
              },
            });
            return;
          }
          if (stepIndex === 5) {
            await sendWireToolCall(ctx, api, {
              id: 'call_m3_edit',
              name: EDIT_TEXT_FILE_TOOL_NAME,
              args: {
                path: reportFile,
                oldText: 'TotalDraft: 46.2',
                newText: 'TotalVerified: 46.2',
              },
            });
            return;
          }
          if (stepIndex === 6) {
            await sendWireToolCall(ctx, api, {
              id: 'call_m3_goal',
              name: 'goal_complete',
              args: {
                summary: 'Generated summary-report.md with subtotal 42 and total 46.2.',
                artifacts: [{ kind: 'file', ref: reportFile, label: 'Report' }],
                checks: [{ name: 'arithmetic', outcome: 'passed', detail: '42 * 1.1 = 46.2' }],
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['Workflow completed and summary-report.md created.']);
          return;
        }

        if (userText === 'DENY_WRITE' && toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'call_m3_deny_write',
            name: WRITE_TEXT_FILE_TOOL_NAME,
            args: { path: deniedFile, content: 'should-never-exist' },
          });
          return;
        }

        if (userText === 'REVOKE_WAIT_EDIT' && toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'call_m3_revoke_edit',
            name: EDIT_TEXT_FILE_TOOL_NAME,
            args: {
              path: reportFile,
              oldText: 'TotalVerified: 46.2',
              newText: 'Tampered: 0',
            },
          });
          return;
        }

        await sendWireText(ctx, api, [`Ack:${userText}`]);
      });
      servers.push(server);

      const readScope = createReadResourceScope({ directories: [env.docsDir] });
      const writeScope = createWriteResourceScope({ directories: [env.outDir] });
      const editScope = createEditResourceScope({ files: [reportFile] });

      const controlledWebFetch = createControlledWebFetchTool(
        { maxPageChars: 400 },
        {
          lookup: async () => ['93.184.216.34'],
          fetch: async () => {
            fetchTransportCalls += 1;
            return new Response(
              '<html><head><title>Tax Rate</title></head><body><main><p>Official rate: 10%</p></main></body></html>',
              { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }
            );
          },
        }
      );

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const events: RuntimeEvent[] = [];
      rt.subscribe({ includeExecutionDetails: true }, (ev) => events.push(ev));

      const session = await rt.createSession({
        sessionId: 'sess-m3',
        project: { projectId: 'proj-m3', workspace: env.root },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey,
        },
        tools: [
          createListFilesTool({ scope: readScope }),
          createGrepTextTool({ scope: readScope }),
          createReadTextFileTool({ scope: readScope }),
          createIsolatedComputeTool(),
          createWebSearchTool(),
          controlledWebFetch,
          createWriteTextFileTool({ scope: writeScope }),
          createEditTextFileTool({ scope: editScope }),
        ],
        policy: {
          allowedTools: [
            LIST_FILES_TOOL_NAME,
            GREP_TEXT_TOOL_NAME,
            READ_TEXT_FILE_TOOL_NAME,
            ISOLATED_COMPUTE_TOOL_NAME,
            WEB_SEARCH_TOOL_NAME,
            WEB_FETCH_TOOL_NAME,
            WRITE_TEXT_FILE_TOOL_NAME,
            EDIT_TEXT_FILE_TOOL_NAME,
          ],
        },
        goalDeclarationTools: true,
        approval: {
          tools: {
            [WRITE_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true },
            [EDIT_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: false },
          },
        },
        compaction: { enabled: true, reserveTokens: 200, keepRecentTokens: 10 },
      });

      const goal = await rt.createGoal({
        projectId: 'proj-m3',
        sessionId: 'sess-m3',
        text: 'Compute total from ledger and write verified summary-report.md',
      });

      // Approve write (allow_always on directory) and edit (allow_once) during workflow
      let writeApprovalRuleId: string | undefined;
      const unsubApprove = rt.subscribe({}, (ev) => {
        if (ev.type !== 'approval_requested') return;
        if (ev.toolName === WRITE_TEXT_FILE_TOOL_NAME) {
          const dirOpt = ev.allowAlwaysOptions.find((o) => o.kind === 'directory');
          void session
            .resolveApproval({
              approvalId: ev.approvalId,
              decision: 'allow_always',
              ...(dirOpt ? { scopeId: dirOpt.scopeId } : {}),
            })
            .then((r) => {
              writeApprovalRuleId = r.ruleId;
            });
        } else if (ev.toolName === EDIT_TEXT_FILE_TOOL_NAME) {
          void session.resolveApproval({
            approvalId: ev.approvalId,
            decision: 'allow_once',
          });
        }
      });

      const wfRes = await session.send(`RUN_WORKFLOW:${secretMarker}`, {
        runId: 'run-m3-wf',
        deliveryId: 'deliv-m3-wf',
      });
      unsubApprove();

      expect(wfRes.executed).toBe(true);
      if (wfRes.executed) {
        expect(wfRes.outcome).toBe('completed');
        expect(wfRes.goalSettlement).toMatchObject({
          status: 'committed',
          goalId: goal.goalId,
          targetStatus: 'completed',
        });
        expect(wfRes.assistantEntryIds?.length).toBe(1);

        // Verify web_search honest protocol boundary
        const wsCall = wfRes.toolCalls.find((c) => c.toolName === WEB_SEARCH_TOOL_NAME);
        expect(wsCall?.enteredExecution).toBe(true);
        if (api === 'openai-responses') {
          expect(wsCall?.isError).toBe(false);
          expect(searchHttpCalls).toBe(1);
        } else {
          expect(wsCall?.isError).toBe(true);
          expect(wsCall?.resultText).toContain('WEB_SEARCH_UNSUPPORTED');
          expect(searchHttpCalls).toBe(0);
        }
        expect(fetchTransportCalls).toBe(1);
      }

      // Objective disk verification (independent of model claim / GoalResult)
      expect(existsSync(reportFile)).toBe(true);
      const reportBody = readFileSync(reportFile, 'utf8');
      expect(reportBody).toBe('Subtotal: 42\nTotalVerified: 46.2\n');

      // Verify GoalResult persisted with unverified status + provenance
      const goalResult = await rt.getGoalResult({
        projectId: 'proj-m3',
        sessionId: 'sess-m3',
        goalId: goal.goalId,
      });
      expect(goalResult?.verification.status).toBe('unverified');
      expect(goalResult?.provenance.executionId).toBe(wfRes.executed ? wfRes.executionId : '');

      // Revoke allow_always rule -> next write MUST prompt again -> deny write counterexample
      expect(writeApprovalRuleId).toBeDefined();
      const revoked = await rt.revokeApprovalRule({
        projectId: 'proj-m3',
        sessionId: 'sess-m3',
        ruleId: writeApprovalRuleId ?? '',
      });
      expect(revoked).toBe(true);

      const denyReq = createDeferred<string>();
      const unsubDeny = rt.subscribe({}, (ev) => {
        if (ev.type === 'approval_requested' && ev.toolCallId.startsWith('call_m3_deny_write')) {
          denyReq.resolve(ev.approvalId);
        }
      });
      const pDeny = session.send('DENY_WRITE', { runId: 'run-m3-deny' });
      const denyAppId = await withTimeout(denyReq.promise, 5000, 'deny write approval');
      await session.resolveApproval({ approvalId: denyAppId, decision: 'deny' });
      unsubDeny();
      const denyRes = await pDeny;
      expect(existsSync(deniedFile)).toBe(false);
      expect(denyRes.executed && denyRes.toolCalls[0]?.enteredExecution).toBe(false);
      expect(denyRes.executed && denyRes.toolCalls[0]?.executionStage).toBe('approval');
      expect(denyRes.executed && denyRes.toolCalls[0]?.reasonCode).toBe('APPROVAL_DENIED');

      // Revoke edit_text_file while waiting for approval -> file untouched on disk
      const waitEditReq = createDeferred<string>();
      const unsubRevokeWait = rt.subscribe({}, (ev) => {
        if (ev.type === 'approval_requested' && ev.toolCallId.startsWith('call_m3_revoke_edit')) {
          waitEditReq.resolve(ev.approvalId);
        }
      });
      const pRevokeEdit = session.send('REVOKE_WAIT_EDIT', { runId: 'run-m3-revoke' });
      await withTimeout(waitEditReq.promise, 5000, 'revoke wait edit approval');
      expect(session.revokeTool(EDIT_TEXT_FILE_TOOL_NAME)).toBe(true);
      unsubRevokeWait();
      const revokeRes = await pRevokeEdit;
      expect(readFileSync(reportFile, 'utf8')).toBe('Subtotal: 42\nTotalVerified: 46.2\n');
      expect(revokeRes.executed && revokeRes.toolCalls[0]?.enteredExecution).toBe(false);
      expect(revokeRes.executed && revokeRes.toolCalls[0]?.reasonCode).toBe('TOOL_REVOKED');

      // Compact, close, reopen in new Runtime, verify trace + entryId association + zero secret leakage
      await session.compact({ runId: 'run-m3-compact' });
      await rt.close();

      const rt2 = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt2);
      if (wfRes.executed && wfRes.executionId) {
        const execMsgs = await rt2.readExecutionMessages({
          projectId: 'proj-m3',
          sessionId: 'sess-m3',
          executionId: wfRes.executionId,
        });
        expect(execMsgs.status).toBe('resolved');
        if (execMsgs.status === 'resolved') {
          expect(execMsgs.items.map((i) => i.text)).toEqual([
            'Workflow completed and summary-report.md created.',
          ]);
        }
      }

      const persistedTraceRaw = readFileSync(join(env.dataDir, 'traces.json'), 'utf8');
      const persistedApprovalsRaw = readFileSync(join(env.dataDir, 'approvals.json'), 'utf8');
      const eventsSerialized = JSON.stringify(events);
      for (const secret of [secretMarker, apiKey]) {
        expect(persistedTraceRaw).not.toContain(secret);
        expect(persistedApprovalsRaw).not.toContain(secret);
        expect(eventsSerialized).not.toContain(secret);
      }
    });
  }
});
