import {
  createReadResourceScope,
  createReadTextFileTool,
  READ_TEXT_FILE_TOOL_NAME,
} from '@mini-butty/engine';
import {
  getWireToolOutputsSinceLastUser,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
} from '@mini-butty/engine/testing';
import { createSessionRuntime, type RuntimeEvent } from '../index.js';

interface ApprovalWorkerPayload {
  readonly mode: 'seed-allow-always' | 'verify-after-restart';
  readonly dataDir: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly sessionId: string;
  readonly fileA: string;
  readonly fileB: string;
  readonly dirA: string;
  readonly dirB: string;
  readonly scopeChoice: 'file' | 'dir';
}

async function main(): Promise<void> {
  const rawPayload = process.argv[2];
  if (!rawPayload) {
    throw new Error('Missing worker payload.');
  }
  const payload = JSON.parse(rawPayload) as ApprovalWorkerPayload;

  let turn = 0;
  const server = await startMockMagpieServer(async (ctx) => {
    turn += 1;
    if (payload.mode === 'seed-allow-always') {
      if (turn === 1) {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_seed_1',
          name: READ_TEXT_FILE_TOOL_NAME,
          args: { path: payload.fileA },
        });
        return;
      }
      const outputs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');
      await sendWireText(ctx, 'openai-completions', [`SEED_OK:${outputs.at(-1) ?? ''}`]);
      return;
    }

    // verify-after-restart:
    // turn 1: read fileA (should auto-approve via persisted allow_always rule)
    // turn 2: if scopeChoice === 'dir', read fileB inside dirA (should auto-approve), else read fileB without rule -> expect prompt/deny
    if (turn === 1) {
      await sendWireToolCall(ctx, 'openai-responses', {
        id: 'call_restart_a',
        name: READ_TEXT_FILE_TOOL_NAME,
        args: { path: payload.fileA },
      });
      return;
    }
    if (turn === 2) {
      const outA = getWireToolOutputsSinceLastUser(ctx, 'openai-responses').at(-1) ?? '';
      await sendWireToolCall(ctx, 'openai-responses', {
        id: 'call_restart_b',
        name: READ_TEXT_FILE_TOOL_NAME,
        args: { path: payload.fileB },
      });
      if (!outA) {
        throw new Error('Missing fileA output');
      }
      return;
    }
    const outputs = getWireToolOutputsSinceLastUser(ctx, 'openai-responses');
    await sendWireText(ctx, 'openai-responses', [`RESTART_OK:${outputs.join('|')}`]);
  });

  const runtime = await createSessionRuntime({ dataDir: payload.dataDir });
  const observedEvents: RuntimeEvent[] = [];
  const unsubscribe = runtime.subscribe({}, (event) => {
    observedEvents.push(event);
  });

  try {
    const magpie = {
      baseUrl: server.baseUrl,
      api: (payload.mode === 'seed-allow-always' ? 'openai-completions' : 'openai-responses') as
        | 'openai-completions'
        | 'openai-responses',
      modelId: 'mock-model',
      apiKey: 'mock-worker-key',
    };

    if (payload.mode === 'seed-allow-always') {
      const scope = createReadResourceScope({
        directories: [payload.dirA],
      });
      const session = await runtime.createSession({
        sessionId: payload.sessionId,
        project: { projectId: payload.projectId, workspace: payload.workspace },
        magpie,
        tools: [createReadTextFileTool({ scope })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
        approval: {
          tools: {
            [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true },
          },
        },
      });

      let resolvePromise: Promise<unknown> | undefined;
      const subResolve = runtime.subscribe({}, (event) => {
        if (event.type === 'approval_requested') {
          const dirOption = event.allowAlwaysOptions.find((o) => o.kind === 'directory');
          const fileOption = event.allowAlwaysOptions.find((o) => o.kind === 'file');
          const chosen = payload.scopeChoice === 'dir' ? dirOption : fileOption;
          if (!chosen) {
            throw new Error(`Missing scope choice ${payload.scopeChoice}`);
          }
          resolvePromise = session.resolveApproval({
            approvalId: event.approvalId,
            decision: 'allow_always',
            scopeId: chosen.scopeId,
          });
        }
      });

      const res = await session.send('Read file A');
      await resolvePromise;
      subResolve();
      const rules = await runtime.listApprovalRules({
        projectId: payload.projectId,
        sessionId: payload.sessionId,
      });
      console.log(
        JSON.stringify({
          outcome: res.outcome,
          text: res.text,
          rules,
          approvalRequestedCount: observedEvents.filter((e) => e.type === 'approval_requested')
            .length,
        })
      );
      return;
    }

    // verify-after-restart
    const rulesBefore = await runtime.listApprovalRules({
      projectId: payload.projectId,
      sessionId: payload.sessionId,
    });

    // 1. Reopen WITHOUT ReadResourceScope permission -> allow_always must NOT bypass base resource check!
    const noScope = createReadResourceScope({});
    const sNoPerm = await runtime.openSession({
      sessionId: payload.sessionId,
      project: { projectId: payload.projectId, workspace: payload.workspace },
      magpie,
      tools: [createReadTextFileTool({ scope: noScope })],
      policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
      approval: {
        tools: {
          [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true },
        },
      },
    });
    expectPendingZero(sNoPerm.getPendingApprovals().length);
    const noPermRes = await sNoPerm.send('Try without resource grant');
    await sNoPerm.unload();

    // Reset turn counter for next run with real scope!
    turn = 0;
    const realScope = createReadResourceScope({
      directories: [payload.dirA, payload.dirB],
    });
    const sWithPerm = await runtime.openSession({
      sessionId: payload.sessionId,
      project: { projectId: payload.projectId, workspace: payload.workspace },
      magpie,
      tools: [createReadTextFileTool({ scope: realScope })],
      policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
      approval: {
        tools: {
          [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true },
        },
      },
    });

    const requestedIds: string[] = [];
    const subPrompt = runtime.subscribe({}, (event) => {
      if (event.type === 'approval_requested') {
        requestedIds.push(event.approvalId);
        void sWithPerm.resolveApproval({
          approvalId: event.approvalId,
          decision: 'deny',
        });
      }
    });

    const withPermRes = await sWithPerm.send('Read fileA then fileB');
    subPrompt();
    await sWithPerm.unload();

    // 3. Revoke rule, verify persisted removal
    const ruleId = rulesBefore[0]?.ruleId;
    const revoked =
      ruleId !== undefined
        ? await runtime.revokeApprovalRule({
            projectId: payload.projectId,
            sessionId: payload.sessionId,
            workspace: payload.workspace,
            ruleId,
          })
        : false;
    const rulesAfterRevoke = await runtime.listApprovalRules({
      projectId: payload.projectId,
      sessionId: payload.sessionId,
    });

    console.log(
      JSON.stringify({
        rulesBeforeCount: rulesBefore.length,
        noPermText: noPermRes.text,
        withPermText: withPermRes.text,
        requestedIdsCount: requestedIds.length,
        revoked,
        rulesAfterRevokeCount: rulesAfterRevoke.length,
      })
    );
  } finally {
    unsubscribe();
    await runtime.close();
    await server.close();
  }
}

function expectPendingZero(count: number): void {
  if (count !== 0) {
    throw new Error(`Expected 0 pending approvals after restart, got ${count}`);
  }
}

void main();
