import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createIsolatedComputeTool,
  type HostToolDefinition,
  ISOLATED_COMPUTE_TOOL_NAME,
  type MagpieApi,
} from '@mini-butty/engine';
import {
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

describe('[Runtime Contract] isolated_compute M3.2 approval denial (zero execution) and approval execution', () => {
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
    it(`enforces approval denial (0 sandbox executions) and allow_once execution with real Pi (${api})`, async () => {
      const env = createIsolatedEnv(`mb-ic-rt-${api}-`);
      cleanups.push(() => env.cleanup());

      const baseTool = createIsolatedComputeTool();
      let realExecutions = 0;
      const observedTool: HostToolDefinition = {
        ...baseTool,
        async execute(toolCallId, params, signal, onUpdate, ctx) {
          realExecutions += 1;
          return baseTool.execute(toolCallId, params, signal, onUpdate, ctx);
        },
      };

      const wireOutputsSeen: string[] = [];
      let turnIndex = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        turnIndex += 1;
        if (turnIndex === 1) {
          expect(getWireToolNames(ctx.request)).toEqual([ISOLATED_COMPUTE_TOOL_NAME]);
          await sendWireToolCall(ctx, api, {
            id: 'ic_deny_call',
            name: ISOLATED_COMPUTE_TOOL_NAME,
            args: { code: 'return 999;' },
          });
          return;
        }
        if (turnIndex === 2) {
          const outputs = getWireToolOutputsSinceLastUser(ctx, api);
          wireOutputsSeen.push(outputs.at(-1) ?? '');
          await sendWireText(ctx, api, ['Denied by user.']);
          return;
        }
        if (turnIndex === 3) {
          await sendWireToolCall(ctx, api, {
            id: 'ic_allow_call',
            name: ISOLATED_COMPUTE_TOOL_NAME,
            args: {
              code: 'return input.items.reduce((acc, x) => acc + x.qty * x.price, 0);',
              input: {
                items: [
                  { qty: 2, price: 15 },
                  { qty: 3, price: 10 },
                ],
              },
            },
          });
          return;
        }
        const outputs = getWireToolOutputsSinceLastUser(ctx, api);
        wireOutputsSeen.push(outputs.at(-1) ?? '');
        await sendWireText(ctx, api, ['Approved total=60.']);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const session = await rt.createSession({
        sessionId: `sess-ic-${api}`,
        project: { projectId: 'proj-ic', workspace: '/virtual/ic-ws' },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [observedTool],
        policy: { allowedTools: [ISOLATED_COMPUTE_TOOL_NAME] },
        approval: {
          defaultMode: 'none',
          tools: {
            [ISOLATED_COMPUTE_TOOL_NAME]: {
              mode: 'prompt',
              allowAlways: true,
              impact: 'Execute pure JavaScript calculation in QuickJS WASM sandbox.',
            },
          },
        },
      });

      const approvalEvents: RuntimeEvent[] = [];
      const unsubscribe = rt.subscribe({ sessionId: session.sessionId }, (ev) => {
        if (ev.type === 'approval_requested' || ev.type === 'approval_resolved') {
          approvalEvents.push(ev);
        }
      });

      try {
        // Phase 1: Deny -> 0 actual executions
        const denySend = session.send('Run first computation');
        const req1 = await withTimeout(
          new Promise<Extract<RuntimeEvent, { type: 'approval_requested' }>>((resolve) => {
            const check = (): void => {
              const found = approvalEvents.find(
                (e): e is Extract<RuntimeEvent, { type: 'approval_requested' }> =>
                  e.type === 'approval_requested'
              );
              if (found) resolve(found);
              else setTimeout(check, 5);
            };
            check();
          }),
          5000,
          'first approval_requested'
        );

        expect(req1.toolName).toBe(ISOLATED_COMPUTE_TOOL_NAME);
        expect(req1.allowedDecisions).toEqual(['allow_once', 'deny', 'cancel']);
        expect(req1.allowAlwaysOptions).toEqual([]);

        const resolvedDeny = await session.resolveApproval({
          approvalId: req1.approvalId,
          decision: 'deny',
        });
        expect(resolvedDeny.resolved).toBe(true);

        const res1 = await denySend;
        expect(res1.outcome).toBe('completed');
        expect(realExecutions).toBe(0);
        expect(wireOutputsSeen[0]).toContain('APPROVAL_DENIED');

        // Phase 2: Allow once -> prompts again and executes once in QuickJS-WASM
        const allowSend = session.send('Run second computation');
        const req2 = await withTimeout(
          new Promise<Extract<RuntimeEvent, { type: 'approval_requested' }>>((resolve) => {
            const check = (): void => {
              const all = approvalEvents.filter(
                (e): e is Extract<RuntimeEvent, { type: 'approval_requested' }> =>
                  e.type === 'approval_requested'
              );
              if (all.length >= 2 && all[1]) resolve(all[1]);
              else setTimeout(check, 5);
            };
            check();
          }),
          5000,
          'second approval_requested'
        );

        const resolvedAllow = await session.resolveApproval({
          approvalId: req2.approvalId,
          decision: 'allow_once',
        });
        expect(resolvedAllow.resolved).toBe(true);

        const res2 = await allowSend;
        expect(res2.outcome).toBe('completed');
        expect(realExecutions).toBe(1);
        expect(JSON.parse(wireOutputsSeen[1] ?? '{}')).toEqual({ ok: true, value: 60 });
        expect(session.getPendingApprovals()).toEqual([]);
      } finally {
        unsubscribe();
      }
    });
  }
});
