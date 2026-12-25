import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createReadResourceScope,
  createReadTextFileTool,
  createWebSearchTool,
  type MagpieApi,
  READ_TEXT_FILE_TOOL_NAME,
  UNTRUSTED_WEB_NOTICE,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
} from '@mini-butty/engine';
import {
  createControlledWebFetchTool,
  createDeferred,
  getWireToolNames,
  getWireToolOutputsSinceLastUser,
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

describe('[Runtime Contract] M3.3 web_search and web_fetch approvals, revocation, redaction, and restart persistence', () => {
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
    it(`enforces zero outbound fetch on deny/cancel, redacts URL query values in approval events/store, and preserves allow_always across reopen (${api})`, async () => {
      const env = createIsolatedEnv(`mb-web-rt-${api}-`);
      cleanups.push(() => env.cleanup());

      let outboundFetchCalls = 0;
      const secretQueryVal = 'SECRET_QUERY_TOKEN_98765';
      const secretUrl = `https://docs.example/report?api_key=${secretQueryVal}&page=1`;
      const otherUrl = 'https://docs.example/other?x=1';

      const makeControlledFetch = () =>
        createControlledWebFetchTool(
          { maxPageChars: 40 },
          {
            lookup: async () => ['93.184.216.34'],
            fetch: async (url) => {
              outboundFetchCalls += 1;
              if (url.pathname === '/report') {
                return new Response(
                  '<html><head><title>Public Report</title></head><body><main><p>Part 1 content for public report and Part 2 continuation.</p></main></body></html>',
                  { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }
                );
              }
              return new Response('Other page content', {
                status: 200,
                headers: { 'content-type': 'text/plain; charset=utf-8' },
              });
            },
          }
        );

      let turn = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        turn += 1;
        // Turn 1-2: deny -> 0 outbound fetch
        if (turn === 1) {
          expect(getWireToolNames(ctx.request)).toEqual([
            WEB_FETCH_TOOL_NAME,
            READ_TEXT_FILE_TOOL_NAME,
          ]);
          await sendWireToolCall(ctx, api, {
            id: 'call_wf_deny',
            name: WEB_FETCH_TOOL_NAME,
            args: { url: secretUrl },
          });
          return;
        }
        if (turn === 2) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain('APPROVAL_DENIED');
          await sendWireText(ctx, api, ['Denied fetch.']);
          return;
        }
        // Turn 3-4: cancel -> 0 outbound fetch
        if (turn === 3) {
          await sendWireToolCall(ctx, api, {
            id: 'call_wf_cancel',
            name: WEB_FETCH_TOOL_NAME,
            args: { url: secretUrl },
          });
          return;
        }
        if (turn === 4) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain('APPROVAL_CANCELLED');
          await sendWireText(ctx, api, ['Cancelled fetch.']);
          return;
        }
        // Turn 5-6: allow_always on secretUrl -> executes once, returns page 1
        if (turn === 5) {
          await sendWireToolCall(ctx, api, {
            id: 'call_wf_allow_always',
            name: WEB_FETCH_TOOL_NAME,
            args: { url: secretUrl },
          });
          return;
        }
        if (turn === 6) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain(UNTRUSTED_WEB_NOTICE);
          expect(out).toContain('Title: Public Report');
          await sendWireText(ctx, api, ['Fetched page 1.']);
          return;
        }
        // Turn 7-8 (after reopen!): pagination offset=40 on same secretUrl skips approval; otherUrl still prompts!
        if (turn === 7) {
          await sendWireToolCall(ctx, api, {
            id: 'call_wf_page2',
            name: WEB_FETCH_TOOL_NAME,
            args: { url: secretUrl, offset: 40 },
          });
          return;
        }
        if (turn === 8) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain('continuation.');
          await sendWireToolCall(ctx, api, {
            id: 'call_wf_other',
            name: WEB_FETCH_TOOL_NAME,
            args: { url: otherUrl },
          });
          return;
        }
        const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
        expect(out).toContain('Other page content');
        await sendWireText(ctx, api, ['Fetched page 2 and other page.']);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const events: RuntimeEvent[] = [];
      rt.subscribe({}, (ev) => {
        events.push(ev);
      });

      const approvalRequests: Array<{
        readonly approvalId: string;
        readonly displayTarget: string;
        readonly argsPreview: unknown;
      }> = [];
      const approvalRequested = createDeferred<void>();
      let pendingSignal = approvalRequested;
      rt.subscribe({}, (ev) => {
        if (ev.type === 'approval_requested') {
          approvalRequests.push({
            approvalId: ev.approvalId,
            displayTarget: ev.target.displayTarget,
            argsPreview: ev.argsPreview,
          });
          pendingSignal.resolve();
        }
      });

      const readScope = createReadResourceScope();
      const session = await rt.createSession({
        sessionId: `sess-web-${api}`,
        project: { projectId: 'proj-web', workspace: '/virtual/web-ws' },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'm', apiKey: 'sk-rt-secret-key' },
        tools: [makeControlledFetch(), createReadTextFileTool({ scope: readScope })],
        policy: { allowedTools: [WEB_FETCH_TOOL_NAME, READ_TEXT_FILE_TOOL_NAME] },
        approval: {
          defaultMode: 'none',
          tools: {
            [WEB_FETCH_TOOL_NAME]: {
              mode: 'prompt',
              allowAlways: true,
            },
          },
        },
      });

      // 1. Deny -> zero outbound HTTP requests and NO raw query value in approval event.
      const denyPromise = session.send('fetch report');
      await withTimeout(pendingSignal.promise, 5_000, 'deny approval requested');
      const req1 = approvalRequests[0];
      expect(req1?.displayTarget).toContain('https://docs.example/report?api_key=[REDACTED]');
      expect(req1?.displayTarget).not.toContain(secretQueryVal);
      expect(JSON.stringify(req1?.argsPreview)).not.toContain(secretQueryVal);
      await session.resolveApproval({
        approvalId: req1?.approvalId ?? '',
        decision: 'deny',
      });
      const denyRes = await denyPromise;
      expect(denyRes.outcome).toBe('completed');
      expect(outboundFetchCalls).toBe(0);

      // 2. Cancel -> zero outbound HTTP requests.
      pendingSignal = createDeferred<void>();
      const cancelPromise = session.send('fetch report again');
      await withTimeout(pendingSignal.promise, 5_000, 'cancel approval requested');
      const req2 = approvalRequests[1];
      await session.resolveApproval({
        approvalId: req2?.approvalId ?? '',
        decision: 'cancel',
      });
      const cancelRes = await cancelPromise;
      expect(cancelRes.outcome).toBe('completed');
      expect(outboundFetchCalls).toBe(0);

      // 3. allow_always -> executes once and persists safe rule without raw query value.
      pendingSignal = createDeferred<void>();
      const allowPromise = session.send('fetch report allow_always');
      await withTimeout(pendingSignal.promise, 5_000, 'allow_always approval requested');
      const req3 = approvalRequests[2];
      await session.resolveApproval({
        approvalId: req3?.approvalId ?? '',
        decision: 'allow_always',
        scopeId: 'web_fetch:exact',
      });
      const allowRes = await allowPromise;
      expect(allowRes.outcome).toBe('completed');
      expect(outboundFetchCalls).toBe(1);

      const approvalsRaw = readFileSync(join(env.dataDir, 'approvals.json'), 'utf8');
      expect(approvalsRaw).not.toContain(secretQueryVal);
      expect(JSON.stringify(events)).not.toContain(secretQueryVal);
      expect(JSON.stringify(session.getMessages())).not.toContain(secretQueryVal);

      // 4. Reopen session: pagination on secretUrl skips approval, otherUrl still prompts!
      await rt.unloadSession({ projectId: 'proj-web', sessionId: session.sessionId });
      const reopened = await rt.openSession({
        project: { projectId: 'proj-web', workspace: '/virtual/web-ws' },
        sessionId: session.sessionId,
        magpie: { baseUrl: server.baseUrl, api, modelId: 'm', apiKey: 'sk-rt-secret-key' },
        tools: [makeControlledFetch(), createReadTextFileTool({ scope: readScope })],
        policy: { allowedTools: [WEB_FETCH_TOOL_NAME, READ_TEXT_FILE_TOOL_NAME] },
        approval: {
          defaultMode: 'none',
          tools: {
            [WEB_FETCH_TOOL_NAME]: {
              mode: 'prompt',
              allowAlways: true,
            },
          },
        },
      });

      pendingSignal = createDeferred<void>();
      const page2Promise = reopened.send('continue report and check other');
      await withTimeout(pendingSignal.promise, 5_000, 'otherUrl approval requested');
      const req4 = approvalRequests[3];
      expect(req4?.displayTarget).toContain('https://docs.example/other');
      await reopened.resolveApproval({
        approvalId: req4?.approvalId ?? '',
        decision: 'allow_once',
      });
      const page2Res = await page2Promise;
      expect(page2Res.outcome).toBe('completed');
      expect(outboundFetchCalls).toBe(3);

      // 5. Revoking web_fetch on reopened session blocks further calls and allow_always never granted read_text_file.
      expect(reopened.revokeTool(WEB_FETCH_TOOL_NAME)).toBe(true);
      const rules = await rt.listApprovalRules({
        projectId: 'proj-web',
        sessionId: reopened.sessionId,
      });
      expect(rules.every((r) => r.toolName === WEB_FETCH_TOOL_NAME)).toBe(true);
    });
  }

  it('aborts pending web_search approval cleanly on session abort and recovers on next send', async () => {
    const env = createIsolatedEnv('mb-ws-abort-rt-');
    cleanups.push(() => env.cleanup());

    let searchRequests = 0;
    let turn = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      const body = ctx.request.body;
      if (Array.isArray(body.tools) && body.tools.some((t) => t.type === 'web_search')) {
        searchRequests += 1;
        ctx.sendSseHeaders();
        await ctx.sendSseJson({
          type: 'response.output_item.done',
          item: {
            type: 'web_search_call',
            status: 'completed',
            action: {
              type: 'search',
              sources: [{ title: 'Recovered Doc', url: 'https://example.com/recovered' }],
            },
          },
        });
        await ctx.sendSseJson({
          type: 'response.completed',
          response: { id: 'resp_ok', status: 'completed', output: [] },
        });
        await ctx.sendDone();
        ctx.request.finishedNormally = true;
        ctx.rawResponse.end();
        return;
      }

      turn += 1;
      if (turn === 1) {
        await sendWireToolCall(ctx, 'openai-responses', {
          id: 'call_ws_abort',
          name: WEB_SEARCH_TOOL_NAME,
          args: { query: 'aborted query' },
        });
        return;
      }
      if (turn === 2) {
        await sendWireToolCall(ctx, 'openai-responses', {
          id: 'call_ws_recover',
          name: WEB_SEARCH_TOOL_NAME,
          args: { query: 'recovered query' },
        });
        return;
      }
      const out = getWireToolOutputsSinceLastUser(ctx, 'openai-responses').at(-1) ?? '';
      expect(out).toContain('https://example.com/recovered');
      await sendWireText(ctx, 'openai-responses', ['Recovered search succeeded.']);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    let sessionRef: Awaited<ReturnType<typeof rt.createSession>> | undefined;
    const approvalReady = createDeferred<string>();
    let autoApproveNext = false;
    rt.subscribe({}, (ev) => {
      if (ev.type === 'approval_requested') {
        if (autoApproveNext) {
          void sessionRef?.resolveApproval({
            approvalId: ev.approvalId,
            decision: 'allow_once',
          });
        } else {
          approvalReady.resolve(ev.approvalId);
        }
      }
    });

    const session = await rt.createSession({
      sessionId: 'sess-ws-abort',
      project: { projectId: 'proj-ws', workspace: '/virtual/ws-abort' },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-responses',
        modelId: 'm',
        apiKey: 'sk-ws-key',
      },
      tools: [createWebSearchTool()],
      policy: { allowedTools: [WEB_SEARCH_TOOL_NAME] },
      approval: {
        defaultMode: 'none',
        tools: {
          [WEB_SEARCH_TOOL_NAME]: { mode: 'prompt', allowAlways: false },
        },
      },
    });
    sessionRef = session;

    const firstSend = session.send('search something');
    await withTimeout(approvalReady.promise, 5_000, 'approvalReady');
    await session.abort();
    const firstResult = await firstSend;
    expect(firstResult.outcome).toBe('aborted');
    expect(searchRequests).toBe(0);

    autoApproveNext = true;
    const secondResult = await session.send('search again');
    expect(secondResult.outcome).toBe('completed');
    expect(secondResult.text).toContain('Recovered search succeeded');
    expect(searchRequests).toBe(1);
  });
});
