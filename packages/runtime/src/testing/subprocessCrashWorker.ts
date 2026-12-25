import { writeFileSync } from 'node:fs';
import { createCatalogLookupTool, type HostToolDefinition } from '@mini-butty/engine';
import {
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  Type,
} from '@mini-butty/engine/testing';
import { createSessionRuntime } from '../index.js';
import { runInternalContinuation } from '../sessionInstance.js';

interface WorkerPayload {
  readonly mode:
    | 'normal-turn'
    | 'goal-lifecycle'
    | 'goal-result-subproc'
    | 'crash-during-tool'
    | 'seed-then-crash-during-tool'
    | 'seed-then-crash-during-continuation-tool'
    | 'crash-mid-stream';
  readonly dataDir: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly sessionId: string;
  readonly sideEffectMarkerFile?: string;
}

async function main(): Promise<void> {
  const rawPayload = process.argv[2];
  if (!rawPayload) {
    throw new Error('Missing worker JSON payload argument.');
  }
  const payload = JSON.parse(rawPayload) as WorkerPayload;

  let turn = 0;
  const server = await startMockMagpieServer(async (ctx) => {
    turn += 1;
    if (payload.mode === 'goal-result-subproc') {
      const bodyStr = JSON.stringify(ctx.request.body);
      const hasToolOut = bodyStr.includes('function_call_output');
      if (!hasToolOut) {
        await sendWireToolCall(ctx, 'openai-responses', {
          id: 'call_sub_a',
          name: 'goal_complete',
          args: {
            summary: 'Subprocess goal A completed',
            artifacts: [
              { kind: 'file', ref: 'src/a.ts', label: 'Primary artifact' },
              { kind: 'commit', ref: 'abc1234' },
            ],
            checks: [{ name: 'unit', outcome: 'passed', detail: '12 passed' }],
          },
        });
        return;
      }
      await sendWireText(ctx, 'openai-responses', ['Subprocess A settled']);
      return;
    }

    if (payload.mode === 'goal-lifecycle') {
      await sendWireText(ctx, 'openai-completions', ['子进程对话保留']);
      return;
    }

    if (payload.mode === 'normal-turn') {
      if (turn === 1) {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_subproc_cat_1',
          name: 'lookup_catalog_entry',
          args: { id: 'MB-001' },
        });
        return;
      }
      await sendWireText(ctx, 'openai-completions', ['子进程首轮完成']);
      return;
    }

    if (payload.mode === 'seed-then-crash-during-tool') {
      if (turn === 1) {
        await sendWireText(ctx, 'openai-completions', ['SEED_TURN_1_COMPLETED']);
        return;
      }
      await sendWireToolCall(ctx, 'openai-completions', {
        id: 'call_crash_tool_2',
        name: 'side_effect_op',
        args: { targetRef: 'ORDER-99', secretRef: 'SHOULD_NOT_REPLAY_2' },
      });
      return;
    }

    if (payload.mode === 'seed-then-crash-during-continuation-tool') {
      if (turn === 1) {
        await sendWireText(ctx, 'openai-completions', ['SEED_CONT_TURN_1_COMPLETED']);
        return;
      }
      await sendWireToolCall(ctx, 'openai-completions', {
        id: 'call_crash_cont_2',
        name: 'side_effect_op',
        args: { targetRef: 'CONT-ORDER-88', secretRef: 'SHOULD_NOT_REPLAY_CONT' },
      });
      return;
    }

    if (payload.mode === 'crash-during-tool') {
      await sendWireToolCall(ctx, 'openai-completions', {
        id: 'call_crash_tool_1',
        name: 'side_effect_op',
        args: { targetRef: 'ORDER-42', secretRef: 'SHOULD_NOT_REPLAY' },
      });
      return;
    }

    // crash-mid-stream: hold stream open after recording request so parent SIGKILLs mid-flight
    process.stdout.write('STREAM_IN_FLIGHT\n');
    await ctx.wait(30_000);
  });

  const sideEffectTool: HostToolDefinition = {
    name: 'side_effect_op',
    label: 'Side Effect Op',
    description: 'Synthetic side-effect tool for crash recovery testing',
    parameters: Type.Object({
      targetRef: Type.String(),
      secretRef: Type.String(),
    }),
    async execute(_id, params) {
      if (payload.sideEffectMarkerFile) {
        writeFileSync(payload.sideEffectMarkerFile, `executed:${JSON.stringify(params)}`, 'utf8');
      }
      process.stdout.write('TOOL_STARTED\n');
      // Intentionally block until killed by parent SIGKILL
      await new Promise<never>(() => undefined);
      return { content: [{ type: 'text', text: 'unreachable' }], details: {} };
    },
  };

  const catalogTool = createCatalogLookupTool();
  const runtime = await createSessionRuntime({ dataDir: payload.dataDir });

  const session = await runtime.createSession({
    sessionId: payload.sessionId,
    project: { projectId: payload.projectId, workspace: payload.workspace },
    magpie: {
      baseUrl: server.baseUrl,
      api: payload.mode === 'goal-result-subproc' ? 'openai-responses' : 'openai-completions',
      modelId: 'mock-model',
      apiKey: 'mock-subproc-key',
    },
    tools: [catalogTool, sideEffectTool],
    policy: {
      allowedTools: payload.mode === 'normal-turn' ? [catalogTool.name] : ['side_effect_op'],
    },
    ...(payload.mode === 'goal-result-subproc' ? { goalDeclarationTools: true } : {}),
  });

  if (payload.mode === 'goal-result-subproc') {
    const goalA = await runtime.createGoal({
      projectId: payload.projectId,
      sessionId: payload.sessionId,
      goalId: 'goal-subproc-a',
      text: 'Complete goal A in child process',
    });
    const res = await session.send('Finish A now', {
      runId: 'shared-reusable-run-id',
      deliveryId: 'subproc-delivery-a',
    });
    if (
      !res.executed ||
      res.goalSettlement?.status !== 'committed' ||
      !res.goalSettlement.resultId
    ) {
      throw new Error(
        `Expected committed goalSettlement with resultId, got ${JSON.stringify(res)}`
      );
    }
    const resultIdA = res.goalSettlement.resultId;
    await runtime.close();
    await server.close();
    process.stdout.write(
      `GOAL_RESULT_DONE:${JSON.stringify({ goalId: goalA.goalId, resultId: resultIdA })}\n`
    );
    return;
  }

  if (payload.mode === 'goal-lifecycle') {
    const chatRes = await session.send('子进程伴随对话');
    if (!chatRes.executed || chatRes.outcome !== 'completed') {
      throw new Error(`Unexpected goal-lifecycle chat outcome: ${chatRes.outcome}`);
    }
    const g1 = await runtime.createGoal({
      projectId: payload.projectId,
      sessionId: payload.sessionId,
      workspace: payload.workspace,
      text: '子进程初版目标\n  保持独立 🚀',
    });
    const g1Updated = await runtime.updateGoal({
      projectId: payload.projectId,
      sessionId: payload.sessionId,
      goalId: g1.goalId,
      expectedRevision: g1.revision,
      text: '子进程修订目标\n  多行保留 🎯',
    });
    const g1Paused = await runtime.pauseGoal({
      projectId: payload.projectId,
      sessionId: payload.sessionId,
      goalId: g1Updated.goalId,
      expectedRevision: g1Updated.revision,
    });
    const g1Cancelled = await runtime.cancelGoal({
      projectId: payload.projectId,
      sessionId: payload.sessionId,
      goalId: g1Paused.goalId,
      expectedRevision: g1Paused.revision,
    });
    const g2 = await runtime.createGoal({
      projectId: payload.projectId,
      sessionId: payload.sessionId,
      workspace: `${payload.workspace}/`,
      text: '取消后新目标 ✅',
    });
    const g2Paused = await runtime.pauseGoal({
      projectId: payload.projectId,
      sessionId: payload.sessionId,
      goalId: g2.goalId,
      expectedRevision: g2.revision,
    });
    await runtime.close();
    await server.close();
    process.stdout.write(
      `GOAL_DONE:${JSON.stringify({ g1Id: g1Cancelled.goalId, g2Id: g2Paused.goalId })}\n`
    );
    return;
  }

  if (payload.mode === 'normal-turn') {
    const res = await session.send('子进程查询 MB-001');
    if (!res.executed || res.outcome !== 'completed') {
      throw new Error(`Unexpected normal-turn outcome: ${res.outcome}`);
    }
    await runtime.close();
    await server.close();
    process.stdout.write('NORMAL_DONE\n');
    return;
  }

  if (payload.mode === 'seed-then-crash-during-tool') {
    const seedRes = await session.send('已完成第一轮');
    if (!seedRes.executed || seedRes.outcome !== 'completed') {
      throw new Error(`Unexpected seed outcome: ${seedRes.outcome}`);
    }
    await session.send('执行第二轮副作用工具');
    return;
  }

  if (payload.mode === 'seed-then-crash-during-continuation-tool') {
    const seedRes = await session.send('已完成第一轮');
    if (!seedRes.executed || seedRes.outcome !== 'completed') {
      throw new Error(`Unexpected seed outcome: ${seedRes.outcome}`);
    }
    const goal = await runtime.createGoal({
      projectId: payload.projectId,
      sessionId: payload.sessionId,
      text: 'Subprocess continuation crash test goal',
    });
    await runInternalContinuation(session, {
      expectedGoalId: goal.goalId,
      expectedGoalRevision: goal.revision,
    });
    return;
  }

  await session.send(payload.mode === 'crash-during-tool' ? '执行副作用工具' : '触发流式中断');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
