import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createCatalogLookupTool,
  createExecutionHostSession,
  createReadResourceScope,
  createReadTextFileTool,
  type ExecutionHostSession,
  type MagpieApi,
  READ_TEXT_FILE_TOOL_NAME,
} from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  isPiSummarizationRequest,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  Type,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCredentialBoundTool,
  createInMemoryCredentialStore,
  createSessionRuntime,
  type RuntimeEvent,
  type RuntimeExecutionTrace,
  type SessionRuntime,
} from './index.js';
import { MAX_TRACE_RECORDS_PER_SESSION, TRACES_FILENAME } from './trace.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'runtime-data');
  const docsDir = join(root, 'docs');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  mkdirSync(docsDir, { recursive: true });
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

describe('[Contract / Host & Runtime] M3.4 Lightweight Trace & Entry Association', () => {
  const cleanups: Array<() => void> = [];
  const hosts: ExecutionHostSession[] = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    for (const host of hosts.splice(0)) {
      await host.dispose();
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
    it(`(${api}) distinguishes tool request (tool_started) from policy/approval/binding gates vs real execute in Host & Runtime events`, async () => {
      const env = createIsolatedEnv('mb-trace-tool-gate-');
      cleanups.push(() => env.cleanup());

      const allowedFile = join(env.docsDir, 'alpha.txt');
      const secondFile = join(env.docsDir, 'beta.txt');
      writeFileSync(allowedFile, 'alpha-content', 'utf8');
      writeFileSync(secondFile, 'beta-content', 'utf8');

      let rawExecuteCount = 0;
      const countedProbe = {
        name: 'counted_probe',
        label: 'Counted Probe',
        description: 'Counts genuine execute calls',
        parameters: Type.Object({ action: Type.String() }),
        async execute(_id: string, params: { readonly action: string }) {
          rawExecuteCount += 1;
          return { content: [{ type: 'text' as const, text: `ok:${params.action}` }], details: {} };
        },
      };

      const server = await startMockMagpieServer(async (ctx) => {
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
        if (toolOutputs.length === 0) {
          if (userText === 'policy-deny') {
            await sendWireToolCall(ctx, api, {
              id: 'tc_policy_deny',
              name: 'counted_probe',
              args: { action: 'blocked-by-policy' },
            });
            return;
          }
          if (userText === 'approval-deny') {
            await sendWireToolCall(ctx, api, {
              id: 'tc_approval_deny',
              name: READ_TEXT_FILE_TOOL_NAME,
              args: { path: allowedFile },
            });
            return;
          }
          if (userText === 'revoke-while-waiting') {
            await sendWireToolCall(ctx, api, {
              id: 'tc_wait_revoke',
              name: READ_TEXT_FILE_TOOL_NAME,
              args: { path: secondFile },
            });
            return;
          }
          if (userText === 'approved-exec') {
            await sendWireToolCall(ctx, api, {
              id: 'tc_approved_exec',
              name: 'counted_probe',
              args: { action: 'run-real' },
            });
            return;
          }
        }
        await sendWireText(ctx, api, [`done:${userText}`]);
      });
      servers.push(server);

      const scope = createReadResourceScope({ files: [allowedFile, secondFile] });
      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const events: RuntimeEvent[] = [];
      rt.subscribe({ includeExecutionDetails: true }, (ev) => events.push(ev));

      let denyProbeByPolicy = true;
      const session = await rt.createSession({
        sessionId: 'sess-gates',
        project: { projectId: 'proj-gates', workspace: env.root },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key-gates',
        },
        tools: [countedProbe, createReadTextFileTool({ scope })],
        policy: {
          allowedTools: ['counted_probe', READ_TEXT_FILE_TOOL_NAME],
          authorize: ({ toolName }) =>
            toolName === 'counted_probe' && denyProbeByPolicy
              ? { allowed: false, code: 'POLICY_DENIED' }
              : { allowed: true },
        },
        approval: {
          tools: {
            [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: false },
            counted_probe: { mode: 'prompt', allowAlways: false },
          },
        },
      });

      // 1. Denied by policy.authorize -> tool_started fires, but enteredExecution=false, stage='policy', reasonCode='POLICY_DENIED'
      const res1 = await session.send('policy-deny');
      expect(res1.executed && res1.toolCalls[0]?.enteredExecution).toBe(false);
      expect(res1.executed && res1.toolCalls[0]?.executionStage).toBe('policy');
      expect(res1.executed && res1.toolCalls[0]?.reasonCode).toBe('POLICY_DENIED');
      expect(rawExecuteCount).toBe(0);

      const tf1 = events.find(
        (e): e is Extract<RuntimeEvent, { type: 'tool_finished' }> =>
          e.type === 'tool_finished' &&
          (e.toolCallId === 'tc_policy_deny' || e.toolCallId.startsWith('tc_policy_deny|'))
      );
      expect(tf1).toMatchObject({
        enteredExecution: false,
        stage: 'policy',
        reasonCode: 'POLICY_DENIED',
        isError: true,
        outcome: 'failed',
      });

      // 2. Denied at human approval -> enteredExecution=false, stage='approval', reasonCode='APPROVAL_DENIED'
      const approvalReq1 = createDeferred<string>();
      const unsub1 = rt.subscribe({}, (ev) => {
        if (
          ev.type === 'approval_requested' &&
          (ev.toolCallId === 'tc_approval_deny' || ev.toolCallId.startsWith('tc_approval_deny|'))
        ) {
          approvalReq1.resolve(ev.approvalId);
        }
      });
      const p2 = session.send('approval-deny');
      const approvalId1 = await withTimeout(approvalReq1.promise, 5000, 'approval 1');
      await session.resolveApproval({ approvalId: approvalId1, decision: 'deny' });
      unsub1();
      const res2 = await p2;
      expect(res2.executed && res2.toolCalls[0]?.enteredExecution).toBe(false);
      expect(res2.executed && res2.toolCalls[0]?.executionStage).toBe('approval');
      expect(res2.executed && res2.toolCalls[0]?.reasonCode).toBe('APPROVAL_DENIED');

      // 3. Revoked while waiting for approval -> enteredExecution=false, stage='approval', reasonCode='RESOURCE_ACCESS_DENIED'
      const approvalReq2 = createDeferred<string>();
      const unsub2 = rt.subscribe({}, (ev) => {
        if (
          ev.type === 'approval_requested' &&
          (ev.toolCallId === 'tc_wait_revoke' || ev.toolCallId.startsWith('tc_wait_revoke|'))
        ) {
          approvalReq2.resolve(ev.approvalId);
        }
      });
      const p3 = session.send('revoke-while-waiting');
      await withTimeout(approvalReq2.promise, 5000, 'approval 2');
      scope.revokeFile(secondFile);
      unsub2();
      const res3 = await p3;
      expect(res3.executed && res3.toolCalls[0]?.enteredExecution).toBe(false);
      expect(res3.executed && res3.toolCalls[0]?.executionStage).toBe('approval');
      expect(res3.executed && res3.toolCalls[0]?.reasonCode).toBe('RESOURCE_ACCESS_DENIED');

      // 4. Allowed & approved -> enteredExecution=true, stage='execution', real execute runs once
      denyProbeByPolicy = false;
      const approvalReq3 = createDeferred<string>();
      const unsub3 = rt.subscribe({}, (ev) => {
        if (
          ev.type === 'approval_requested' &&
          (ev.toolCallId === 'tc_approved_exec' || ev.toolCallId.startsWith('tc_approved_exec|'))
        ) {
          approvalReq3.resolve(ev.approvalId);
        }
      });
      const p4 = session.send('approved-exec');
      const approvalId3 = await withTimeout(approvalReq3.promise, 5000, 'approval 3');
      await session.resolveApproval({ approvalId: approvalId3, decision: 'allow_once' });
      unsub3();
      const res4 = await p4;
      expect(res4.executed && res4.toolCalls[0]?.enteredExecution).toBe(true);
      expect(res4.executed && res4.toolCalls[0]?.executionStage).toBe('execution');
      expect(res4.executed && res4.toolCalls[0]?.isError).toBe(false);
      expect(rawExecuteCount).toBe(1);

      // Check Host-level direct usage also preserves boundary telemetry without Runtime
      const host = await createExecutionHostSession({
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key-host',
        },
        tools: [countedProbe],
        policy: {
          allowedTools: ['counted_probe'],
          authorize: () => ({ allowed: false, code: 'HOST_DENY' }),
        },
      });
      hosts.push(host);
      const hostRes = await host.prompt('policy-deny');
      expect(hostRes.toolCalls[0]?.enteredExecution).toBe(false);
      expect(hostRes.toolCalls[0]?.executionStage).toBe('policy');
      expect(hostRes.toolCalls[0]?.reasonCode).toBe('HOST_DENY');
    });
  }

  for (const api of PROTOCOLS) {
    it(`disambiguates reused runId, reused deliveryId across reopen, identical replies, 0/1/N assistant entries, compaction, and reopen (${api})`, async () => {
      const env = createIsolatedEnv(`mb-trace-assoc-${api}-`);
      cleanups.push(() => env.cleanup());

      let turn = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        if (isPiSummarizationRequest(ctx.request)) {
          await sendWireText(ctx, api, ['Compacted summary of earlier turns.']);
          return;
        }
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
        turn += 1;

        if (userText === 'zero-reply') {
          await sendWireText(ctx, api, ['   ']);
          return;
        }
        if (userText === 'multi-reply') {
          if (toolOutputs.length === 0) {
            ctx.sendSseHeaders();
            if (api === 'openai-completions') {
              await ctx.sendSseJson({
                id: `chatcmpl_multi_${turn}`,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: 'mock-model',
                choices: [
                  {
                    index: 0,
                    delta: { role: 'assistant', content: 'Step 1 preamble before tool.' },
                    finish_reason: null,
                  },
                ],
              });
              await ctx.sendSseJson({
                id: `chatcmpl_multi_${turn}`,
                object: 'chat.completion.chunk',
                created: Math.floor(Date.now() / 1000),
                model: 'mock-model',
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: `call_cat_${turn}`,
                          type: 'function',
                          function: {
                            name: 'lookup_catalog_entry',
                            arguments: JSON.stringify({ id: 'MB-001' }),
                          },
                        },
                      ],
                    },
                    finish_reason: 'tool_calls',
                  },
                ],
              });
              await ctx.sendDone();
              ctx.rawResponse.end();
              return;
            }
            // openai-responses: output message + function_call in same response
            const msgItem = {
              type: 'message',
              id: `msg_m_${turn}`,
              role: 'assistant',
              status: 'completed',
              content: [
                {
                  type: 'output_text',
                  text: 'Step 1 preamble before tool.',
                  annotations: [],
                },
              ],
            };
            const fnArgs = JSON.stringify({ id: 'MB-001' });
            const fnItem = {
              type: 'function_call',
              id: `fc_m_${turn}`,
              call_id: `call_cat_${turn}`,
              name: 'lookup_catalog_entry',
              arguments: fnArgs,
              status: 'completed',
            };
            await ctx.sendSseJson(
              {
                type: 'response.created',
                response: { id: `resp_m_${turn}`, status: 'in_progress' },
              },
              { event: 'response.created' }
            );
            await ctx.sendSseJson(
              {
                type: 'response.output_item.added',
                output_index: 0,
                item: {
                  type: 'message',
                  id: `msg_m_${turn}`,
                  role: 'assistant',
                  status: 'in_progress',
                  content: [],
                },
              },
              { event: 'response.output_item.added' }
            );
            await ctx.sendSseJson(
              {
                type: 'response.output_text.delta',
                item_id: `msg_m_${turn}`,
                output_index: 0,
                content_index: 0,
                delta: 'Step 1 preamble before tool.',
              },
              { event: 'response.output_text.delta' }
            );
            await ctx.sendSseJson(
              {
                type: 'response.output_item.done',
                output_index: 0,
                item: msgItem,
              },
              { event: 'response.output_item.done' }
            );
            await ctx.sendSseJson(
              {
                type: 'response.output_item.added',
                output_index: 1,
                item: {
                  type: 'function_call',
                  id: `fc_m_${turn}`,
                  call_id: `call_cat_${turn}`,
                  name: 'lookup_catalog_entry',
                  arguments: '',
                  status: 'in_progress',
                },
              },
              { event: 'response.output_item.added' }
            );
            await ctx.sendSseJson(
              {
                type: 'response.function_call_arguments.delta',
                item_id: `fc_m_${turn}`,
                output_index: 1,
                delta: fnArgs,
              },
              { event: 'response.function_call_arguments.delta' }
            );
            await ctx.sendSseJson(
              {
                type: 'response.output_item.done',
                output_index: 1,
                item: fnItem,
              },
              { event: 'response.output_item.done' }
            );
            await ctx.sendSseJson(
              {
                type: 'response.completed',
                response: {
                  id: `resp_m_${turn}`,
                  status: 'completed',
                  output: [msgItem, fnItem],
                },
              },
              { event: 'response.completed' }
            );
            ctx.rawResponse.end();
            return;
          }
          await sendWireText(ctx, api, ['Step 2 final answer after tool.']);
          return;
        }
        // Identical text across two different executions!
        await sendWireText(ctx, api, ['EXACT_IDENTICAL_REPLY']);
      });
      servers.push(server);

      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: 'mock-key-assoc',
      };
      const project = { projectId: 'proj-assoc', workspace: env.root };

      const rt1 = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt1);

      const settledEvents: Array<Extract<RuntimeEvent, { type: 'run_settled' }>> = [];
      rt1.subscribe({}, (ev) => {
        if (ev.type === 'run_settled') {
          settledEvents.push(ev);
        }
      });

      const s1 = await rt1.createSession({
        sessionId: 'sess-assoc',
        project,
        magpie,
        tools: [createCatalogLookupTool()],
        policy: { allowedTools: ['lookup_catalog_entry'] },
        compaction: { enabled: true, reserveTokens: 200, keepRecentTokens: 10 },
      });

      // A. Zero visible assistant reply
      const rZero = await s1.send('zero-reply', {
        deliveryId: 'd-zero',
        runId: 'shared-run',
      });
      expect(rZero.executed).toBe(true);
      if (rZero.executed) {
        expect(rZero.assistantEntryIds).toEqual([]);
        expect(rZero.entryAssociation).toBe('none');
      }

      // B. Single reply with same runId!
      const rOneA = await s1.send('prompt-A', {
        deliveryId: 'd-one-a',
        runId: 'shared-run',
      });
      expect(rOneA.executed).toBe(true);
      expect(rOneA.executed && rOneA.assistantEntryIds?.length).toBe(1);

      // C. Multiple visible assistant replies in one execution!
      const rMulti = await s1.send('multi-reply', {
        deliveryId: 'd-multi',
        runId: 'run-multi',
      });
      expect(rMulti.executed).toBe(true);
      expect(rMulti.executed && rMulti.assistantEntryIds?.length).toBe(2);

      // D. Compact BEFORE unload/reopen, then unload and reopen with SAME deliveryId & SAME runId!
      const compactRes = await s1.compact({ runId: 'run-compact-1' });
      expect(compactRes.outcome).toBe('completed');
      await s1.unload();

      const s2 = await rt1.openSession({
        sessionId: 'sess-assoc',
        project,
        magpie,
        tools: [createCatalogLookupTool()],
        policy: { allowedTools: ['lookup_catalog_entry'] },
      });

      // Reused deliveryId AND reused runId after reopen, producing identical text!
      const rOneB = await s2.send('prompt-B', {
        deliveryId: 'd-one-a',
        runId: 'shared-run',
      });
      expect(rOneB.executed).toBe(true);
      expect(rOneB.executed && rOneB.assistantEntryIds?.length).toBe(1);
      if (rOneA.executed && rOneB.executed) {
        expect(rOneA.executionId).not.toBe(rOneB.executionId);
        expect(rOneA.assistantEntryIds?.[0]).not.toBe(rOneB.assistantEntryIds?.[0]);
      }

      // Verify run_settled events carried missing usage honestly (undefined, not fabricated 0) & inputCache missing
      const settledA = settledEvents.find(
        (e) => rOneA.executed && e.executionId === rOneA.executionId
      );
      expect(settledA?.usage).toBeUndefined();
      expect(settledA?.inputCache?.status).toBe('missing');

      await rt1.close();

      // Reopen in brand new SessionRuntime process/instance!
      const rt2 = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt2);

      // Weak keys (runId / deliveryId) are window-filter candidates only; exact APIs require executionId!
      const listSharedRun = await rt2.listExecutionTraces({
        projectId: project.projectId,
        sessionId: 'sess-assoc',
        runId: 'shared-run',
      });
      expect(listSharedRun.status).toBe('ok');
      expect(listSharedRun.traces).toHaveLength(3);

      const listReusedDelivery = await rt2.listExecutionTraces({
        projectId: project.projectId,
        sessionId: 'sess-assoc',
        deliveryId: 'd-one-a',
      });
      expect(listReusedDelivery.status).toBe('ok');
      expect(listReusedDelivery.traces).toHaveLength(2);

      await expect(
        rt2.getExecutionTrace({
          projectId: project.projectId,
          sessionId: 'sess-assoc',
          runId: 'shared-run',
        } as unknown as Parameters<typeof rt2.getExecutionTrace>[0])
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

      const missingExecMsgs = await rt2.readExecutionMessages({
        projectId: project.projectId,
        sessionId: 'sess-assoc',
        runId: 'shared-run',
      } as unknown as Parameters<typeof rt2.readExecutionMessages>[0]);
      expect(missingExecMsgs).toMatchObject({
        status: 'unassociated',
        reason: 'missing_execution_id',
        items: [],
      });

      await expect(
        rt2.getExecutionTrace({
          projectId: project.projectId,
          sessionId: 'sess-assoc',
          deliveryId: 'd-one-a',
        } as unknown as Parameters<typeof rt2.getExecutionTrace>[0])
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

      // Cross-check mismatch never falls back even when executionId itself is valid
      if (rZero.executed && rZero.executionId) {
        expect(
          await rt2.getExecutionTrace({
            projectId: project.projectId,
            sessionId: 'sess-assoc',
            executionId: rZero.executionId,
            runId: 'wrong-run',
          })
        ).toEqual({ status: 'not_found' });
        expect(
          await rt2.readExecutionMessages({
            projectId: project.projectId,
            sessionId: 'sess-assoc',
            executionId: rZero.executionId,
            deliveryId: 'wrong-delivery',
          })
        ).toMatchObject({
          status: 'unassociated',
          reason: 'execution_not_found',
          items: [],
        });
      }

      // Disambiguating by executionId works across compaction & restart for 0, 1, and N replies!
      if (rZero.executed && rZero.executionId) {
        const zMsgs = await rt2.readExecutionMessages({
          projectId: project.projectId,
          sessionId: 'sess-assoc',
          executionId: rZero.executionId,
        });
        expect(zMsgs.status).toBe('resolved');
        if (zMsgs.status === 'resolved') {
          expect(zMsgs.items).toEqual([]);
          expect(zMsgs.trace.entryAssociation).toBe('none');
        }
      }
      if (rOneA.executed && rOneA.executionId && rOneB.executed && rOneB.executionId) {
        const aMsgs = await rt2.readExecutionMessages({
          projectId: project.projectId,
          sessionId: 'sess-assoc',
          executionId: rOneA.executionId,
        });
        const bMsgs = await rt2.readExecutionMessages({
          projectId: project.projectId,
          sessionId: 'sess-assoc',
          executionId: rOneB.executionId,
        });
        expect(aMsgs.status).toBe('resolved');
        expect(bMsgs.status).toBe('resolved');
        if (aMsgs.status === 'resolved' && bMsgs.status === 'resolved') {
          expect(aMsgs.items.map((i) => i.entryId)).toEqual(rOneA.assistantEntryIds);
          expect(bMsgs.items.map((i) => i.entryId)).toEqual(rOneB.assistantEntryIds);
          expect(aMsgs.items[0]?.text).toBe('EXACT_IDENTICAL_REPLY');
          expect(bMsgs.items[0]?.text).toBe('EXACT_IDENTICAL_REPLY');
        }
      }
      if (rMulti.executed && rMulti.executionId) {
        const mMsgs = await rt2.readExecutionMessages({
          projectId: project.projectId,
          sessionId: 'sess-assoc',
          executionId: rMulti.executionId,
        });
        expect(mMsgs.status).toBe('resolved');
        if (mMsgs.status === 'resolved') {
          expect(mMsgs.items.map((i) => i.text)).toEqual([
            'Step 1 preamble before tool.',
            'Step 2 final answer after tool.',
          ]);
        }
      }

      const listed = await rt2.listExecutionTraces({
        projectId: project.projectId,
        sessionId: 'sess-assoc',
      });
      expect(listed.status).toBe('ok');
      expect(listed.traces.length).toBe(5);
    });
  }

  for (const api of PROTOCOLS) {
    it(`(${api}) handles discarded entries, side branches, legacy missing traces.json, corrupt traces.json, trace write failure, bounded retention, and secret non-leakage`, async () => {
      const env = createIsolatedEnv('mb-trace-faults-');
      cleanups.push(() => env.cleanup());

      const secretCred = 'SECRET_CRED_TRACE_9988';
      const secretArg = 'SECRET_ARG_TRACE_7766';
      const secretPrompt = 'SECRET_PROMPT_TRACE_5544';
      const secretTransient = 'SECRET_TRANSIENT_TRACE_3322';
      const secretApiKey = 'SECRET_APIKEY_TRACE_1100';

      const creds = createInMemoryCredentialStore({ k1: secretCred });
      const credTool = createCredentialBoundTool<{ readonly note: string }>({
        name: 'cred_echo',
        label: 'Cred Echo',
        description: 'Uses secret arg and credential',
        parameters: Type.Object({ note: Type.String() }),
        defaultBindingRef: 'k1',
        credentials: creds,
        async execute({ params, injectedCredential }) {
          return {
            content: [{ type: 'text', text: `echo:${params.note}:${injectedCredential}` }],
            details: {},
          };
        },
      });

      const server = await startMockMagpieServer(async (ctx) => {
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
        if (userText.startsWith('USE_CRED:') && toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'call_cred_1',
            name: 'cred_echo',
            args: { note: secretArg },
          });
          return;
        }
        await sendWireText(ctx, api, [`reply:${userText}`]);
      });
      servers.push(server);

      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: secretApiKey,
      };
      const project = { projectId: 'proj-faults', workspace: env.root };

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      const observedEvents: RuntimeEvent[] = [];
      rt.subscribe({ includeExecutionDetails: true }, (ev) => observedEvents.push(ev));

      const s1 = await rt.createSession({
        sessionId: 'sess-faults',
        project,
        magpie,
        credentials: creds,
        tools: [credTool],
        policy: { allowedTools: ['cred_echo'] },
      });

      const rCred = await s1.send(`USE_CRED:${secretPrompt}`, {
        runId: 'run-cred',
        transientContext: secretTransient,
      });
      expect(rCred.executed).toBe(true);
      const credExecId = rCred.executed ? (rCred.executionId ?? '') : '';
      const credEntryId = rCred.executed ? (rCred.assistantEntryIds?.[0] ?? '') : '';
      expect(credEntryId.length).toBeGreaterThan(0);

      // 1. Verify NO secrets/prompts/args/results/transientContext leaked into traces.json or RuntimeEvents!
      const tracesJsonRaw = readFileSync(join(env.dataDir, TRACES_FILENAME), 'utf8');
      const eventsJsonRaw = JSON.stringify(observedEvents);
      for (const sensitive of [
        secretCred,
        secretArg,
        secretPrompt,
        secretTransient,
        secretApiKey,
      ]) {
        expect(tracesJsonRaw).not.toContain(sensitive);
        expect(eventsJsonRaw).not.toContain(sensitive);
      }

      // 2. Append context_edit(null) + a side-branch simulation in JSONL after closing runtime
      const sBranch = await s1.send('branch-turn', { runId: 'run-branch' });
      expect(sBranch.executed).toBe(true);
      const branchExecId = sBranch.executed ? (sBranch.executionId ?? '') : '';
      const branchEntryId = sBranch.executed ? (sBranch.assistantEntryIds?.[0] ?? '') : '';

      await rt.close();

      // Find session JSONL path from index.json
      const indexObj = JSON.parse(readFileSync(join(env.dataDir, 'index.json'), 'utf8')) as {
        sessions: Record<string, { sessionFile: string }>;
      };
      const sessionFileRel = indexObj.sessions['sess-faults']?.sessionFile ?? '';
      const jsonlPath = join(env.dataDir, sessionFileRel);
      const lines = readFileSync(jsonlPath, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as { type: string; id?: string; parentId?: string | null });
      const leafBeforeEdit = lines.at(-1)?.id ?? '';
      // Append a context_edit omitting credEntryId, AND append a new message branching from credEntryId (putting branchEntryId onto a side branch!)
      const editEntry = {
        type: 'context_edit',
        id: 'edit_omit_cred',
        parentId: leafBeforeEdit,
        timestamp: new Date().toISOString(),
        targetId: credEntryId,
        replacement: null,
      };
      const sideSwitchEntry = {
        type: 'message',
        id: 'msg_new_branch_tip',
        parentId: credEntryId,
        timestamp: new Date().toISOString(),
        message: {
          role: 'user',
          content: 'switched branch',
          timestamp: Date.now(),
        },
      };
      // Make msg_new_branch_tip branch off credEntryId, while edit_omit_cred sits on old branch -> wait:
      // If msg_new_branch_tip is the last entry with parentId: credEntryId, then credEntryId IS on activePath,
      // while branchEntryId (which came after credEntryId) is on a SIDE BRANCH!
      // Let's also place edit_omit_cred BEFORE msg_new_branch_tip on the active branch (parentId: credEntryId -> edit_omit_cred -> msg_new_branch_tip)!
      const editOnNewBranch = {
        ...editEntry,
        parentId: credEntryId,
      };
      const tipOnNewBranch = {
        ...sideSwitchEntry,
        parentId: editOnNewBranch.id,
      };
      writeFileSync(
        jsonlPath,
        `${[...lines, editOnNewBranch, tipOnNewBranch].map((l) => JSON.stringify(l)).join('\n')}\n`,
        'utf8'
      );

      const rtCheck = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rtCheck);

      const resOmitted = await rtCheck.readExecutionMessages({
        projectId: project.projectId,
        sessionId: 'sess-faults',
        executionId: credExecId,
      });
      expect(resOmitted.status).toBe('resolved');
      if (resOmitted.status === 'resolved') {
        expect(resOmitted.items).toEqual([]);
        expect(resOmitted.unavailableEntries).toEqual([
          { entryId: credEntryId, reason: 'discarded_or_omitted' },
        ]);
      }

      const resSideBranch = await rtCheck.readExecutionMessages({
        projectId: project.projectId,
        sessionId: 'sess-faults',
        executionId: branchExecId,
      });
      expect(resSideBranch.status).toBe('resolved');
      if (resSideBranch.status === 'resolved') {
        expect(resSideBranch.items).toEqual([]);
        expect(resSideBranch.unavailableEntries).toEqual([
          { entryId: branchEntryId, reason: 'side_branch' },
        ]);
      }
      await rtCheck.close();

      // 3. Corrupt traces.json -> runtime still starts, business send() works, trace queries report corrupt without overwriting file!
      const corruptContent = '{"schemaVersion":1,"corrupt":true';
      writeFileSync(join(env.dataDir, TRACES_FILENAME), corruptContent, 'utf8');
      const rtCorrupt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rtCorrupt);

      const sCorrupt = await rtCorrupt.openSession({
        sessionId: 'sess-faults',
        project,
        magpie,
      });
      const sendUnderCorrupt = await sCorrupt.send('business-continues');
      expect(sendUnderCorrupt.executed && sendUnderCorrupt.outcome === 'completed').toBe(true);
      expect(sCorrupt.status).toBe('idle');
      expect(
        await rtCorrupt.getExecutionTrace({
          projectId: project.projectId,
          sessionId: 'sess-faults',
          executionId: credExecId,
        })
      ).toEqual({ status: 'unavailable', reason: 'trace_store_corrupt' });
      expect(
        await rtCorrupt.readExecutionMessages({
          projectId: project.projectId,
          sessionId: 'sess-faults',
          executionId: credExecId,
        })
      ).toMatchObject({ status: 'unassociated', reason: 'trace_store_corrupt', items: [] });
      // Corrupt file preserved untouched
      expect(readFileSync(join(env.dataDir, TRACES_FILENAME), 'utf8')).toBe(corruptContent);
      await rtCorrupt.close();

      // 4. Legacy dataDir without traces.json + trace write failure isolation
      rmSync(join(env.dataDir, TRACES_FILENAME), { force: true });
      const rtLegacy = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rtLegacy);
      expect(
        await rtLegacy.listExecutionTraces({
          projectId: project.projectId,
          sessionId: 'sess-faults',
        })
      ).toEqual({ status: 'ok', traces: [], hasMore: false });
      expect(
        await rtLegacy.getExecutionTrace({
          projectId: project.projectId,
          sessionId: 'sess-faults',
          executionId: 'nonexistent-id',
        })
      ).toEqual({ status: 'not_found' });

      // Force traces.json write failure by creating a directory at traces.json path
      mkdirSync(join(env.dataDir, TRACES_FILENAME), { recursive: true });
      const sWriteFail = await rtLegacy.openSession({
        sessionId: 'sess-faults',
        project,
        magpie,
      });
      const settledOnWriteFail: RuntimeEvent[] = [];
      rtLegacy.subscribe({}, (ev) => {
        if (ev.type === 'run_settled') settledOnWriteFail.push(ev);
      });
      const resWriteFail = await sWriteFail.send('write-fail-nonfatal');
      expect(resWriteFail.executed && resWriteFail.outcome === 'completed').toBe(true);
      expect(sWriteFail.status).toBe('idle');
      expect(settledOnWriteFail.at(-1)).toMatchObject({
        type: 'run_settled',
        settled: true,
        interrupted: false,
        traceRecorded: false,
      });
      await rtLegacy.close();
      rmSync(join(env.dataDir, TRACES_FILENAME), { recursive: true, force: true });

      // 5. Bounded trace cache retention (MAX_TRACE_RECORDS_PER_SESSION = 64)
      const rtBounded = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rtBounded);
      const sBounded = await rtBounded.createSession({
        sessionId: 'sess-bounded',
        project,
        magpie,
      });
      let firstBoundExecId = '';
      let latestBoundExecId = '';
      for (let i = 0; i < MAX_TRACE_RECORDS_PER_SESSION + 6; i += 1) {
        const r = await sBounded.send(`msg-${i}`, { runId: `r-bound-${i}` });
        expect(r.executed).toBe(true);
        if (r.executed && r.executionId) {
          if (i === 0) {
            firstBoundExecId = r.executionId;
          }
          latestBoundExecId = r.executionId;
        }
      }
      const allListed = await rtBounded.listExecutionTraces({
        projectId: project.projectId,
        sessionId: 'sess-bounded',
        limit: MAX_TRACE_RECORDS_PER_SESSION,
      });
      expect(allListed.traces.length).toBe(MAX_TRACE_RECORDS_PER_SESSION);
      expect(allListed.hasMore).toBe(false);
      // Earliest 6 evicted; newest retained
      expect(
        await rtBounded.getExecutionTrace({
          projectId: project.projectId,
          sessionId: 'sess-bounded',
          executionId: firstBoundExecId,
          runId: 'r-bound-0',
        })
      ).toEqual({ status: 'not_found' });
      expect(
        (
          await rtBounded.listExecutionTraces({
            projectId: project.projectId,
            sessionId: 'sess-bounded',
            runId: 'r-bound-0',
          })
        ).traces
      ).toEqual([]);
      const latestTrace = await rtBounded.getExecutionTrace({
        projectId: project.projectId,
        sessionId: 'sess-bounded',
        executionId: latestBoundExecId,
        runId: `r-bound-${MAX_TRACE_RECORDS_PER_SESSION + 5}`,
      });
      expect(latestTrace.status).toBe('found');
      const persistedTraces = JSON.parse(
        readFileSync(join(env.dataDir, TRACES_FILENAME), 'utf8')
      ) as { sessions: Record<string, RuntimeExecutionTrace[]> };
      expect(persistedTraces.sessions['sess-bounded']?.length).toBe(MAX_TRACE_RECORDS_PER_SESSION);
    });

    it(`(${api}) tracks cross-session interleaving, user vs auto-continuation origins, reported usage, abort/failure, and late unload-timeout notifications`, async () => {
      const env = createIsolatedEnv('mb-trace-interleave-');
      cleanups.push(() => env.cleanup());

      const hungEntered = createDeferred<void>();
      const releaseHung = createDeferred<void>();
      const hungTool = {
        name: 'hung_trace_tool',
        label: 'Hung Trace Tool',
        description: 'Waits until released',
        parameters: Type.Object({ op: Type.String() }),
        async execute() {
          hungEntered.resolve();
          await releaseHung.promise;
          return { content: [{ type: 'text' as const, text: 'late-wakeup' }], details: {} };
        },
      };

      const autoDone = createDeferred<void>();
      let autoStep = 0;

      const server = await startMockMagpieServer(async (ctx) => {
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        if (userText === 'trigger-hung' && toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'call_hung_1',
            name: 'hung_trace_tool',
            args: { op: 'wait' },
          });
          return;
        }
        if (userText === 'fail-gateway') {
          ctx.sendJsonError(500, 'Simulated gateway failure');
          return;
        }
        if (userText === 'abort-midstream') {
          await sendWireText(ctx, api, ['part-1-', 'part-2'], {
            onAfterChunk: async (idx) => {
              if (idx === 0) {
                await new Promise((r) => setTimeout(r, 250));
              }
            },
          });
          return;
        }
        if (userText === 'start-auto') {
          await sendWireText(ctx, api, ['user-step-done'], {
            usage: {
              prompt_tokens: 20,
              completion_tokens: 5,
              total_tokens: 25,
              cached_tokens: 10,
            },
          });
          return;
        }
        if (userText.includes('user_authorized=false') && toolOutputs.length === 0) {
          autoStep += 1;
          await sendWireToolCall(ctx, api, {
            id: `call_auto_complete_${autoStep}`,
            name: 'goal_complete',
            args: { summary: 'Auto continuation completed goal.' },
          });
          return;
        }
        if (userText.includes('user_authorized=false') && toolOutputs.length > 0) {
          await sendWireText(ctx, api, ['auto-step-done'], {
            usage: {
              prompt_tokens: 15,
              completion_tokens: 8,
              total_tokens: 23,
              cached_tokens: 5,
            },
          });
          return;
        }
        await sendWireText(ctx, api, [`other:${userText}`], {
          usage: {
            prompt_tokens: 10,
            completion_tokens: 4,
            total_tokens: 14,
            cached_tokens: 0,
          },
        });
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const allEvents: RuntimeEvent[] = [];
      rt.subscribe({ includeExecutionDetails: true }, (ev) => {
        allEvents.push(ev);
        if (
          ev.type === 'run_settled' &&
          ev.sessionId === 'sess-auto' &&
          ev.origin === 'internal_continuation'
        ) {
          autoDone.resolve();
        }
      });

      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: 'mock-key-interleave',
      };

      const sAuto = await rt.createSession({
        sessionId: 'sess-auto',
        project: { projectId: 'proj-A', workspace: join(env.root, 'wsA') },
        magpie,
        goalDeclarationTools: true,
        goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 3 },
      });
      const sOther = await rt.createSession({
        sessionId: 'sess-other',
        project: { projectId: 'proj-B', workspace: join(env.root, 'wsB') },
        magpie,
        tools: [hungTool],
        policy: { allowedTools: ['hung_trace_tool'] },
        disposeGracePeriodMs: 30,
      });

      await rt.createGoal({
        projectId: 'proj-A',
        sessionId: 'sess-auto',
        text: 'Complete via auto continuation',
      });

      // Interleave auto-continuation on sAuto with failed & aborted runs on sOther
      const pAuto = sAuto.send('start-auto', { runId: 'shared-cross-run' });
      const pFail = sOther.send('fail-gateway', { runId: 'shared-cross-run' });

      const [rAuto, rFail] = await Promise.all([pAuto, pFail]);
      expect(rAuto.executed && rAuto.origin).toBe('user');
      expect(rFail.executed && rFail.outcome).toBe('failed');
      await withTimeout(autoDone.promise, 5000, 'auto continuation settled');

      // Verify traces on sess-auto distinguish user vs internal_continuation and capture usage + inputCache
      const autoTraces = await rt.listExecutionTraces({
        projectId: 'proj-A',
        sessionId: 'sess-auto',
      });
      expect(autoTraces.traces.length).toBe(2);
      const userTrace = autoTraces.traces.find((t) => t.origin === 'user');
      const contTrace = autoTraces.traces.find((t) => t.origin === 'internal_continuation');
      expect(userTrace).toMatchObject({
        origin: 'user',
        outcome: 'completed',
        stage: 'in_host',
        reasonCode: 'COMPLETED',
      });
      expect(userTrace?.usage?.input).toBe(10);
      expect(userTrace?.inputCache?.status).toBe('measured');
      expect(contTrace).toMatchObject({
        origin: 'internal_continuation',
        outcome: 'completed',
        stage: 'in_host',
        reasonCode: 'COMPLETED',
        goalSettlement: { status: 'committed', targetStatus: 'completed' },
      });

      // Abort mid-stream on sAuto -> settled aborted with SESSION_ABORTED / CALLER_SIGNAL_ABORTED
      const abortCtrl = new AbortController();
      const pAbort = sAuto.send('abort-midstream', {
        runId: 'r-abort',
        signal: abortCtrl.signal,
      });
      setTimeout(() => abortCtrl.abort(), 30);
      const rAbort = await pAbort;
      expect(rAbort.executed && rAbort.outcome).toBe('aborted');
      const abortExecId = rAbort.executed ? (rAbort.executionId ?? '') : '';
      const abortTrace = await rt.getExecutionTrace({
        projectId: 'proj-A',
        sessionId: 'sess-auto',
        executionId: abortExecId,
        runId: 'r-abort',
      });
      expect(abortTrace.status === 'found' && abortTrace.trace.reasonCode).toBe(
        'CALLER_SIGNAL_ABORTED'
      );

      // Explicit session.abort() -> SESSION_ABORTED
      const pSessionAbort = sAuto.send('abort-midstream', { runId: 'r-sess-abort' });
      setTimeout(() => {
        void sAuto.abort();
      }, 30);
      const rSessAbort = await pSessionAbort;
      expect(rSessAbort.executed && rSessAbort.outcome).toBe('aborted');
      const sessAbortExecId = rSessAbort.executed ? (rSessAbort.executionId ?? '') : '';
      const sessAbortTrace = await rt.getExecutionTrace({
        projectId: 'proj-A',
        sessionId: 'sess-auto',
        executionId: sessAbortExecId,
        runId: 'r-sess-abort',
      });
      expect(sessAbortTrace.status === 'found' && sessAbortTrace.trace.reasonCode).toBe(
        'SESSION_ABORTED'
      );

      // Ownership, query validation, and closed-runtime checks
      await expect(
        rt.getExecutionTrace({
          projectId: 'proj-A',
          sessionId: 'sess-auto',
        } as unknown as Parameters<typeof rt.getExecutionTrace>[0])
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
      await expect(
        rt.getExecutionTrace({
          projectId: 'proj-A',
          sessionId: 'sess-auto',
          executionId: '   ',
        })
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
      await expect(
        rt.getExecutionTrace({
          projectId: 'wrong-proj',
          sessionId: 'sess-auto',
          executionId: abortExecId,
        })
      ).rejects.toMatchObject({ code: 'PROJECT_MISMATCH' });
      await expect(
        rt.listExecutionTraces({
          projectId: 'proj-A',
          sessionId: 'sess-auto',
          limit: 0,
        })
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

      // Unload timeout on sOther -> outcome 'unknown', stage 'unload_timeout', late wakeup ignored!
      const pHung = sOther.send('trigger-hung', { runId: 'r-hung' });
      await withTimeout(hungEntered.promise, 5000, 'hung tool enter');
      await sOther.unload();
      releaseHung.resolve();
      await pHung.catch(() => undefined);

      const hungStarted = allEvents.find((e) => e.type === 'run_started' && e.runId === 'r-hung');
      const hungExecId =
        hungStarted && 'executionId' in hungStarted ? (hungStarted.executionId ?? '') : '';
      const hungTrace = await rt.getExecutionTrace({
        projectId: 'proj-B',
        sessionId: 'sess-other',
        executionId: hungExecId,
        runId: 'r-hung',
      });
      expect(hungTrace.status).toBe('found');
      if (hungTrace.status === 'found') {
        expect(hungTrace.trace).toMatchObject({
          outcome: 'unknown',
          settled: false,
          interrupted: true,
          stage: 'unload_timeout',
          reasonCode: 'UNLOAD_TIMEOUT',
          entryAssociation: 'unknown',
        });
      }
      const hungSettledCount = allEvents.filter(
        (e) => e.type === 'run_settled' && e.runId === 'r-hung'
      ).length;
      expect(hungSettledCount).toBe(1);
      const hungMsgs = await rt.readExecutionMessages({
        projectId: 'proj-B',
        sessionId: 'sess-other',
        executionId: hungExecId,
        runId: 'r-hung',
      });
      expect(hungMsgs).toMatchObject({
        status: 'unassociated',
        reason: 'execution_unsettled',
        items: [],
      });

      await rt.close();
      await expect(
        rt.getExecutionTrace({
          projectId: 'proj-A',
          sessionId: 'sess-auto',
          executionId: abortExecId,
        })
      ).rejects.toMatchObject({ code: 'RUNTIME_CLOSED' });
    });

    it(`(${api}) rejects weak-key readExecutionMessages/getExecutionTrace after window eviction and reopen instead of returning a newer execution`, async () => {
      const env = createIsolatedEnv('mb-trace-evict-weak-');
      cleanups.push(() => env.cleanup());

      let seqReply = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        const userText = getLastWireUserText(ctx, api);
        seqReply += 1;
        await sendWireText(ctx, api, [`REPLY_${userText}_${seqReply}`]);
      });
      servers.push(server);

      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: 'mock-key-evict',
      };
      const project = { projectId: 'proj-evict', workspace: env.root };

      const rt1 = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt1);
      const s1 = await rt1.createSession({ sessionId: 'sess-evict', project, magpie });

      // #1: shared weak keys runId + deliveryId
      const res1 = await s1.send('FIRST', {
        runId: 'shared-evict-run',
        deliveryId: 'shared-evict-deliv',
      });
      expect(res1.executed).toBe(true);
      const execId1 = res1.executed ? (res1.executionId ?? '') : '';
      const entryId1 = res1.executed ? (res1.assistantEntryIds?.[0] ?? '') : '';
      expect(execId1.length).toBeGreaterThan(0);
      expect(entryId1.length).toBeGreaterThan(0);

      // #2..#67: push #1 out of the 64-entry trace window
      for (let i = 2; i <= MAX_TRACE_RECORDS_PER_SESSION + 3; i += 1) {
        const filler = await s1.send(`FILLER_${i}`, { runId: `filler-${i}` });
        expect(filler.executed).toBe(true);
      }

      // Unload + reopen in new Runtime, then #68 reuses BOTH runId and deliveryId
      await rt1.close();
      const rt2 = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt2);
      const s2 = await rt2.openSession({ sessionId: 'sess-evict', project, magpie });
      const res68 = await s2.send('LATEST', {
        runId: 'shared-evict-run',
        deliveryId: 'shared-evict-deliv',
      });
      expect(res68.executed).toBe(true);
      const execId68 = res68.executed ? (res68.executionId ?? '') : '';
      const entryId68 = res68.executed ? (res68.assistantEntryIds?.[0] ?? '') : '';
      expect(execId68).not.toBe(execId1);

      // 1. Weak-key calls without executionId MUST NOT falsely resolve to #68!
      const weakRunOnly = await rt2.readExecutionMessages({
        projectId: project.projectId,
        sessionId: 'sess-evict',
        runId: 'shared-evict-run',
      } as never);
      expect(weakRunOnly).toMatchObject({
        status: 'unassociated',
        reason: 'missing_execution_id',
        items: [],
      });

      const weakCombo = await rt2.readExecutionMessages({
        projectId: project.projectId,
        sessionId: 'sess-evict',
        runId: 'shared-evict-run',
        deliveryId: 'shared-evict-deliv',
      } as never);
      expect(weakCombo).toMatchObject({
        status: 'unassociated',
        reason: 'missing_execution_id',
        items: [],
      });

      await expect(
        rt2.getExecutionTrace({
          projectId: project.projectId,
          sessionId: 'sess-evict',
          runId: 'shared-evict-run',
          deliveryId: 'shared-evict-deliv',
        } as never)
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

      // 2. Evicted old stable executionId -> explicitly unassociated / not_found (no fallback to #68)
      expect(
        await rt2.readExecutionMessages({
          projectId: project.projectId,
          sessionId: 'sess-evict',
          executionId: execId1,
        })
      ).toMatchObject({
        status: 'unassociated',
        reason: 'execution_not_found',
        items: [],
      });
      expect(
        await rt2.getExecutionTrace({
          projectId: project.projectId,
          sessionId: 'sess-evict',
          executionId: execId1,
        })
      ).toEqual({ status: 'not_found' });

      // 3. Mismatched combination (valid executionId + wrong runId / deliveryId) -> no fallback
      expect(
        await rt2.readExecutionMessages({
          projectId: project.projectId,
          sessionId: 'sess-evict',
          executionId: execId68,
          runId: 'wrong-run',
        })
      ).toMatchObject({
        status: 'unassociated',
        reason: 'execution_not_found',
        items: [],
      });
      expect(
        await rt2.getExecutionTrace({
          projectId: project.projectId,
          sessionId: 'sess-evict',
          executionId: execId68,
          deliveryId: 'wrong-deliv',
        })
      ).toEqual({ status: 'not_found' });

      // 4. Current stable executionId + matching combo -> resolves #68 exactly
      const exact68 = await rt2.readExecutionMessages({
        projectId: project.projectId,
        sessionId: 'sess-evict',
        executionId: execId68,
        runId: 'shared-evict-run',
        deliveryId: 'shared-evict-deliv',
      });
      expect(exact68.status).toBe('resolved');
      if (exact68.status === 'resolved') {
        expect(exact68.items.map((i) => ({ entryId: i.entryId, text: i.text }))).toEqual([
          { entryId: entryId68, text: 'REPLY_LATEST_68' },
        ]);
      }

      // 5. Saved entryId1 anchor still reads #1 from JSONL even after trace eviction + reopen
      const saved1 = await rt2.readSessionMessage({
        projectId: project.projectId,
        sessionId: 'sess-evict',
        entryId: entryId1,
      });
      expect(saved1.text).toBe('REPLY_FIRST_1');

      // 6. listExecutionTraces remains bounded window candidate filter
      const windowCandidates = await rt2.listExecutionTraces({
        projectId: project.projectId,
        sessionId: 'sess-evict',
        runId: 'shared-evict-run',
        deliveryId: 'shared-evict-deliv',
      });
      expect(windowCandidates.status).toBe('ok');
      expect(windowCandidates.traces.map((t) => t.executionId)).toEqual([execId68]);
    });

    it(`(${api}) resolves valid single-session internal_continuation chains and flags untracked/cross-goal prompts via resolveExecutionChain`, async () => {
      const env = createIsolatedEnv('mb-trace-chain-');
      cleanups.push(() => env.cleanup());

      const autoDone = createDeferred<void>();
      const server = await startMockMagpieServer(async (ctx) => {
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
        if (userText === 'begin-chain') {
          await sendWireText(ctx, api, ['Step 1 progress.']);
          return;
        }
        if (userText.includes('user_authorized=false') && toolOutputs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'gc_chain_1',
            name: 'goal_complete',
            args: { summary: 'CHAIN_GOAL_DONE' },
          });
          return;
        }
        await sendWireText(ctx, api, ['Finalized chain.']);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      rt.subscribe({}, (ev) => {
        if (ev.type === 'run_settled' && ev.origin === 'internal_continuation') {
          autoDone.resolve();
        }
      });

      const project = { projectId: 'proj-chain', workspace: join(env.root, 'ws') };
      const session = await rt.createSession({
        sessionId: 'sess-chain',
        project,
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-chain-key',
        },
        goalDeclarationTools: true,
        goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 2 },
      });

      const goal = await rt.createGoal({
        projectId: project.projectId,
        sessionId: 'sess-chain',
        text: 'Finish chained work',
      });

      const sendRes = await session.send('begin-chain', { deliveryId: 'del-anchor-1' });
      expect(sendRes.executed && sendRes.outcome).toBe('completed');
      await withTimeout(autoDone.promise, 5000, 'auto continuation done');

      // 1. Valid multi-hop internal_continuation chain resolves cleanly
      const resolved = await rt.resolveExecutionChain({
        projectId: project.projectId,
        sessionId: 'sess-chain',
        workspace: project.workspace,
        deliveryId: 'del-anchor-1',
        expectedGoalId: goal.goalId,
      });
      expect(resolved.status).toBe('resolved');
      if (resolved.status === 'resolved') {
        expect(resolved.chain).toHaveLength(2);
        expect(resolved.anchor.deliveryId).toBe('del-anchor-1');
        expect(resolved.finalTrace.origin).toBe('internal_continuation');
        expect(resolved.finalTrace.goalSettlement?.status).toBe('committed');
      }

      // 2. Wrong expectedGoalId flags the continuation hop as untracked_execution
      const wrongGoal = await rt.resolveExecutionChain({
        projectId: project.projectId,
        sessionId: 'sess-chain',
        workspace: project.workspace,
        deliveryId: 'del-anchor-1',
        expectedGoalId: 'other-goal-id',
      });
      expect(wrongGoal.status).toBe('untracked_execution');

      // 3. Missing anchor reports not_found and detects untracked prompts in window
      const missingUntracked = await rt.resolveExecutionChain({
        projectId: project.projectId,
        sessionId: 'sess-chain',
        workspace: project.workspace,
        deliveryId: 'del-evicted',
        acceptedAt: '2000-01-01T00:00:00.000Z',
      });
      expect(missingUntracked).toEqual({
        status: 'not_found',
        hasUntrackedPromptInWindow: true,
      });
    });
  }
});
