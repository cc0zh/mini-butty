import { spawn } from 'node:child_process';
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
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MagpieApi } from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createInMemoryCredentialStore,
  createSessionRuntime,
  type GoalResult,
  type RuntimeEvent,
  type SessionRuntime,
} from './index.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];
const WORKER_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  'testing',
  'subprocessCrashWorker.ts'
);

function createIsolatedEnv(prefix: string): {
  readonly root: string;
  readonly dataDir: string;
  readonly fakeHome: string;
  readonly isolatedPiDir: string;
  readonly cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'runtime-data');
  const fakeHome = join(root, 'fake-home');
  const isolatedPiDir = join(root, 'isolated-pi');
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
    cleanup() {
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

function spawnGoalResultWorker(params: {
  readonly dataDir: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly sessionId: string;
  readonly isolatedHome: string;
  readonly isolatedPiDir: string;
}): Promise<{ readonly goalId: string; readonly resultId: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        WORKER_PATH,
        JSON.stringify({
          mode: 'goal-result-subproc',
          dataDir: params.dataDir,
          projectId: params.projectId,
          workspace: params.workspace,
          sessionId: params.sessionId,
        }),
      ],
      {
        env: {
          ...process.env,
          HOME: params.isolatedHome,
          USERPROFILE: params.isolatedHome,
          PI_CODING_AGENT_DIR: params.isolatedPiDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code !== 0) {
        reject(new Error(`Worker exited code=${String(code)} signal=${String(signal)}: ${stderr}`));
        return;
      }
      const line = stdout.split(/\r?\n/).find((l) => l.startsWith('GOAL_RESULT_DONE:'));
      if (!line) {
        reject(new Error(`Missing GOAL_RESULT_DONE marker in stdout: ${stdout}`));
        return;
      }
      resolve(
        JSON.parse(line.slice('GOAL_RESULT_DONE:'.length)) as {
          goalId: string;
          resultId: string;
        }
      );
    });
  });
}

describe('[Runtime Contract] Stage 3.3.2-C structured GoalResult, v1/v2 atomic storage & lookup', () => {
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
    it(`(${api}): isolates Goal A -> ordinary chat -> Goal B (same summary & reused runId, distinct deliveryId), unloads, reopens & retrieves both accurately`, async () => {
      const env = createIsolatedEnv(`mini-butty-332c-ab-${api}-`);
      cleanups.push(() => env.cleanup());

      let phase: 'goal_a' | 'chat' | 'goal_b' = 'goal_a';
      const server = await startMockMagpieServer(async (ctx) => {
        const userText = getLastWireUserText(ctx, api);
        const outs = getWireToolOutputsSinceLastUser(ctx, api);
        if (outs.length === 0) {
          if (phase === 'goal_a') {
            await sendWireToolCall(ctx, api, {
              id: `call_goal_a_${ctx.request.id}`,
              name: 'goal_complete',
              args: {
                summary: 'Shared summary text using SECRET_RES_A',
                artifacts: [
                  { kind: 'file', ref: 'src/goalResults.ts', label: 'Module for SECRET_RES_A' },
                  { kind: 'url', ref: 'https://example.invalid/report' },
                ],
                checks: [
                  {
                    name: 'pnpm typecheck',
                    outcome: 'passed',
                    detail: '0 errors for SECRET_RES_A',
                  },
                  { name: 'live', outcome: 'skipped' },
                ],
              },
            });
            return;
          }
          if (phase === 'goal_b') {
            // Minimal { summary } ONLY, with exact same scrubbed summary text as Goal A
            await sendWireToolCall(ctx, api, {
              id: `call_goal_b_${ctx.request.id}`,
              name: 'goal_complete',
              args: {
                summary: 'Shared summary text using [REDACTED]',
              },
            });
            return;
          }
        }
        await sendWireText(ctx, api, [`reply:${userText}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      const events: RuntimeEvent[] = [];
      rt.subscribe({}, (ev) => {
        events.push(ev);
      });

      const project = { projectId: 'proj-332c', workspace: '/virtual/proj-332c' };
      const credentials = createInMemoryCredentialStore({ svc: 'SECRET_RES_A' });
      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: `m-332c-${api}`,
        apiKey: 'k-332c',
      };

      const session = await rt.createSession({
        sessionId: 'sess-ab',
        project,
        magpie,
        credentials,
        goalDeclarationTools: ['goal_complete'],
      });

      // Goal A with structured artifacts + checks
      const gA = await rt.createGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: 'goal-a',
        text: 'Complete Goal A',
      });
      // Uncompleted goal returns undefined from getGoalResult
      expect(
        await rt.getGoalResult({
          projectId: project.projectId,
          sessionId: session.sessionId,
          goalId: gA.goalId,
        })
      ).toBeUndefined();

      phase = 'goal_a';
      const rA = await session.send('FINISH_A', {
        runId: 'shared-run-id',
        deliveryId: 'delivery-a',
      });
      expect(rA.executed && rA.goalSettlement?.status === 'committed').toBe(true);
      const resultIdA = rA.executed ? rA.goalSettlement?.resultId : undefined;
      if (!resultIdA) {
        throw new Error('Expected resultIdA');
      }

      const goalA = await rt.getGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: gA.goalId,
      });
      expect(goalA?.status).toBe('completed');
      expect(goalA?.resultId).toBe(resultIdA);
      expect(goalA?.completionSummary).toBe('Shared summary text using [REDACTED]');

      // Ordinary chat between Goal A and Goal B
      phase = 'chat';
      const rChat = await session.send('ORDINARY_CHAT', { runId: 'chat-run' });
      expect(rChat.executed && rChat.text).toBe('reply:ORDINARY_CHAT');

      // Goal B with same summary & reused runId, different deliveryId, minimal {summary}
      const gB = await rt.createGoal({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: 'goal-b',
        text: 'Complete Goal B',
      });
      phase = 'goal_b';
      const rB = await session.send('FINISH_B', {
        runId: 'shared-run-id',
        deliveryId: 'delivery-b',
      });
      expect(rB.executed && rB.goalSettlement?.status === 'committed').toBe(true);
      const resultIdB = rB.executed ? rB.goalSettlement?.resultId : undefined;
      if (!resultIdB) {
        throw new Error('Expected resultIdB');
      }
      expect(resultIdB).not.toBe(resultIdA);

      // Unload and reopen in fresh runtime; verify zero model requests on getGoalResult
      const reqCountBeforeUnload = server.requests.length;
      await session.unload();
      await rt.close();

      const rtReopened = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rtReopened);

      // Discover via listGoals
      const discovered = await rtReopened.listGoals({
        projectId: project.projectId,
        sessionId: session.sessionId,
      });
      expect(discovered.map((g) => g.goalId)).toEqual(['goal-b', 'goal-a']);
      expect(discovered[0]?.resultId).toBe(resultIdB);
      expect(discovered[1]?.resultId).toBe(resultIdA);

      // Retrieve Goal A by goalId AND by resultId (and with workspace format variant)
      const resAByGoal = await rtReopened.getGoalResult({
        projectId: project.projectId,
        sessionId: session.sessionId,
        workspace: `${project.workspace}/`,
        goalId: gA.goalId,
      });
      const resAById = await rtReopened.getGoalResult({
        projectId: project.projectId,
        sessionId: session.sessionId,
        resultId: resultIdA,
      });
      const resABoth = await rtReopened.getGoalResult({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: gA.goalId,
        resultId: resultIdA,
      });
      expect(resAByGoal).toEqual(resAById);
      expect(resABoth).toEqual(resAByGoal);
      expect(resAByGoal?.goalId).toBe(gA.goalId);
      expect(resAByGoal?.goalRevision).toBe(2);
      expect(resAByGoal?.provenance.runId).toBe('shared-run-id');
      expect(resAByGoal?.provenance.deliveryId).toBe('delivery-a');
      expect(resAByGoal?.provenance.recordedAt).toBe(goalA?.completedAt);
      if (api === 'openai-responses') {
        expect(resAByGoal?.provenance.toolCallId).toMatch(/^call_goal_a_\d+\|fc_mock_\d+$/u);
      }
      expect(resAByGoal?.verification).toEqual({ status: 'unverified' });
      expect(resAByGoal?.claim).toEqual({
        summary: 'Shared summary text using [REDACTED]',
        artifacts: [
          { kind: 'file', ref: 'src/goalResults.ts', label: 'Module for [REDACTED]' },
          { kind: 'url', ref: 'https://example.invalid/report' },
        ],
        checks: [
          { name: 'pnpm typecheck', outcome: 'passed', detail: '0 errors for [REDACTED]' },
          { name: 'live', outcome: 'skipped' },
        ],
      });

      // Retrieve Goal B by goalId AND by resultId (minimal {summary} still generates GoalResult without artifacts/checks)
      const resBByGoal = await rtReopened.getGoalResult({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: gB.goalId,
      });
      const resBById = await rtReopened.getGoalResult({
        projectId: project.projectId,
        sessionId: session.sessionId,
        resultId: resultIdB,
      });
      expect(resBByGoal).toEqual(resBById);
      expect(resBByGoal?.resultId).toBe(resultIdB);
      expect(resBByGoal?.provenance.deliveryId).toBe('delivery-b');
      expect(resBByGoal?.claim).toEqual({ summary: 'Shared summary text using [REDACTED]' });
      expect('artifacts' in (resBByGoal?.claim ?? {})).toBe(false);
      expect('checks' in (resBByGoal?.claim ?? {})).toBe(false);

      // Mismatched pair returns undefined
      expect(
        await rtReopened.getGoalResult({
          projectId: project.projectId,
          sessionId: session.sessionId,
          goalId: gA.goalId,
          resultId: resultIdB,
        })
      ).toBeUndefined();

      // Deep freeze isolation on returned GoalResult
      if (!resAByGoal?.claim.artifacts) {
        throw new Error('Expected resAByGoal with artifacts');
      }
      expect(() => {
        (resAByGoal as { claim: { summary: string } }).claim.summary = 'mutated';
      }).toThrow();
      expect(() => {
        (resAByGoal.claim.artifacts as unknown as Array<unknown>).push({
          kind: 'note',
          ref: 'injected',
        });
      }).toThrow();
      expect(
        (
          await rtReopened.getGoalResult({
            projectId: project.projectId,
            sessionId: session.sessionId,
            resultId: resultIdA,
          })
        )?.claim.summary
      ).toBe('Shared summary text using [REDACTED]');

      // Error semantics matching getGoal & cross-session isolation
      await expect(
        rtReopened.getGoalResult({
          projectId: project.projectId,
          sessionId: session.sessionId,
        })
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
      await expect(
        rtReopened.getGoalResult({
          projectId: 'wrong-proj',
          sessionId: session.sessionId,
          goalId: gA.goalId,
        })
      ).rejects.toMatchObject({ code: 'PROJECT_MISMATCH' });
      await expect(
        rtReopened.getGoalResult({
          projectId: project.projectId,
          sessionId: session.sessionId,
          workspace: '/virtual/wrong-ws',
          goalId: gA.goalId,
        })
      ).rejects.toMatchObject({ code: 'WORKSPACE_MISMATCH' });
      await expect(
        rtReopened.getGoalResult({
          projectId: project.projectId,
          sessionId: 'missing-session',
          goalId: gA.goalId,
        })
      ).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });

      // Cross-session isolation: resultIdA cannot be queried from another session
      const otherSess = await rtReopened.createSession({
        sessionId: 'sess-other',
        project,
        magpie,
      });
      expect(
        await rtReopened.getGoalResult({
          projectId: project.projectId,
          sessionId: otherSess.sessionId,
          resultId: resultIdA,
        })
      ).toBeUndefined();

      // Privacy boundary: events, listSessions, listGoals, readSessionMessages never propagate claim/artifacts/checks/toolCallId/secrets
      const eventsDump = JSON.stringify(events);
      expect(eventsDump).not.toContain('src/goalResults.ts');
      expect(eventsDump).not.toContain('pnpm typecheck');
      expect(eventsDump).not.toContain('call_goal_a_');
      expect(eventsDump).not.toContain('SECRET_RES_A');
      expect(eventsDump).toContain(resultIdA ?? '');

      const visibleMsgs = await rtReopened.readSessionMessages({
        projectId: project.projectId,
        sessionId: session.sessionId,
      });
      expect(JSON.stringify(visibleMsgs)).not.toContain('src/goalResults.ts');
      expect(JSON.stringify(visibleMsgs)).not.toContain('SECRET_RES_A');
      expect(server.requests.length).toBe(reqCountBeforeUnload);
    });
  }

  it('persists GoalResult across real subprocess restart and isolates old A after parent Goal B completion', async () => {
    const env = createIsolatedEnv('mini-butty-332c-subproc-');
    cleanups.push(() => env.cleanup());

    const project = { projectId: 'proj-sub-332c', workspace: '/virtual/sub-332c' };
    const { goalId: goalAId, resultId: resultIdA } = await spawnGoalResultWorker({
      dataDir: env.dataDir,
      projectId: project.projectId,
      workspace: project.workspace,
      sessionId: 'sess-sub-332c',
      isolatedHome: env.fakeHome,
      isolatedPiDir: env.isolatedPiDir,
    });

    const server = await startMockMagpieServer(async (ctx) => {
      const outs = getWireToolOutputsSinceLastUser(ctx, 'openai-responses');
      if (outs.length === 0) {
        await sendWireToolCall(ctx, 'openai-responses', {
          id: 'call_parent_b',
          name: 'goal_complete',
          args: { summary: 'Parent goal B completed' },
        });
        return;
      }
      await sendWireText(ctx, 'openai-responses', ['Parent B settled']);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    // Retrieve child's GoalResult BEFORE loading Host in parent
    const resAFromChild = await rt.getGoalResult({
      projectId: project.projectId,
      sessionId: 'sess-sub-332c',
      goalId: goalAId,
    });
    expect(resAFromChild?.resultId).toBe(resultIdA);
    expect(resAFromChild?.provenance.toolCallId).toMatch(/^call_sub_a\|fc_mock_\d+$/u);
    expect(resAFromChild?.claim.artifacts).toHaveLength(2);

    // Reopen session in parent, complete Goal B with reused runId -> both A and B remain independently queryable
    const session = await rt.openSession({
      sessionId: 'sess-sub-332c',
      project,
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-responses',
        modelId: 'm-sub',
        apiKey: 'k-sub',
      },
      goalDeclarationTools: true,
    });
    const goalB = await rt.createGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
      goalId: 'goal-parent-b',
      text: 'Complete goal B in parent',
    });
    const rB = await session.send('Finish B', {
      runId: 'shared-reusable-run-id',
      deliveryId: 'parent-delivery-b',
    });
    const resultIdB = rB.executed ? rB.goalSettlement?.resultId : undefined;
    expect(resultIdB).toBeTypeOf('string');
    expect(resultIdB).not.toBe(resultIdA);

    const resAById = await rt.getGoalResult({
      projectId: project.projectId,
      sessionId: session.sessionId,
      resultId: resultIdA,
    });
    const resBByGoal = await rt.getGoalResult({
      projectId: project.projectId,
      sessionId: session.sessionId,
      goalId: goalB.goalId,
    });
    expect(resAById?.goalId).toBe(goalAId);
    expect(resAById?.claim.summary).toBe('Subprocess goal A completed');
    expect(resBByGoal?.resultId).toBe(resultIdB);
    expect(resBByGoal?.provenance.toolCallId).toMatch(/^call_parent_b\|fc_mock_\d+$/u);
    expect(existsSync(join(env.fakeHome, '.pi'))).toBe(false);
    expect(existsSync(env.isolatedPiDir)).toBe(false);
  });

  it('enforces prepareArguments pre-coercion/pre-null-drop, nested secret resubmit, dedup, queue/event ordering & write-failure atomicity', async () => {
    const env = createIsolatedEnv('mini-butty-332c-wire-');
    cleanups.push(() => env.cleanup());

    let mode:
      | 'wire_bad_then_good'
      | 'scrub_expand_then_good'
      | 'blocked_only'
      | 'queue_two'
      | 'write_fail' = 'wire_bad_then_good';
    let qGate = createDeferred<void>();
    let qArrived = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const userText = getLastWireUserText(ctx, api);
      const outs = getWireToolOutputsSinceLastUser(ctx, api);

      if (mode === 'wire_bad_then_good') {
        if (outs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'c_null_art',
            name: 'goal_complete',
            args: { summary: 'bad', artifacts: null as unknown as [] },
          });
          return;
        }
        if (outs.length === 1) {
          await sendWireToolCall(ctx, api, {
            id: 'c_coerce_obj',
            name: 'goal_complete',
            args: {
              summary: 'bad',
              artifacts: { kind: 'file', ref: 'x.ts' } as unknown as [],
            },
          });
          return;
        }
        if (outs.length === 2) {
          await sendWireToolCall(ctx, api, {
            id: 'c_null_label',
            name: 'goal_complete',
            args: {
              summary: 'bad',
              artifacts: [{ kind: 'file', ref: 'x.ts', label: null as unknown as string }],
            },
          });
          return;
        }
        if (outs.length === 3) {
          await sendWireToolCall(ctx, api, {
            id: 'c_forged_sys',
            name: 'goal_complete',
            args: {
              summary: 'bad',
              resultId: 'forged-id',
              provenance: { runId: 'fake' },
            } as unknown as { summary: string },
          });
          return;
        }
        if (outs.length === 4) {
          await sendWireToolCall(ctx, api, {
            id: 'c_good_after_bad',
            name: 'goal_complete',
            args: {
              summary: 'Valid after pre-coercion rejections',
              artifacts: [{ kind: 'commit', ref: 'deadbeef', label: 'fix' }],
            },
          });
          return;
        }
      }

      if (mode === 'scrub_expand_then_good') {
        if (outs.length === 0) {
          await sendWireToolCall(ctx, api, {
            id: 'c_scrub_nested_over',
            name: 'goal_complete',
            args: {
              summary: 'ok',
              checks: [{ name: 'c1', outcome: 'passed', detail: 'k12'.repeat(60) }], // 180 -> 600 > 500
            },
          });
          return;
        }
        if (outs.length === 1) {
          await sendWireToolCall(ctx, api, {
            id: 'c_scrub_nested_ok',
            name: 'goal_complete',
            args: {
              summary: 'Resubmitted after nested scrub overflow',
              checks: [{ name: 'c1', outcome: 'passed', detail: 'used k12 cleanly' }],
            },
          });
          return;
        }
      }

      if (mode === 'blocked_only' && outs.length === 0) {
        await sendWireToolCall(ctx, api, {
          id: 'c_blk_only',
          name: 'goal_blocked',
          args: { reason: 'Blocked cleanly' },
        });
        return;
      }

      if (mode === 'queue_two' && userText === 'Q1_COMPLETE' && outs.length === 0) {
        qArrived.resolve();
        await qGate.promise;
        await sendWireToolCall(ctx, api, {
          id: 'c_q1_done',
          name: 'goal_complete',
          args: { summary: 'Queued completion' },
        });
        return;
      }

      if (mode === 'write_fail' && outs.length === 0) {
        await sendWireToolCall(ctx, api, {
          id: 'c_wf',
          name: 'goal_complete',
          args: { summary: 'Write fail must publish nothing' },
        });
        return;
      }

      await sendWireText(ctx, api, [`done:${userText}`]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-wire', workspace: '/virtual/proj-wire' };
    const session = await rt.createSession({
      sessionId: 'sess-wire',
      project,
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'm-wire',
        apiKey: 'k-wire',
      },
      credentials: createInMemoryCredentialStore({ shortKey: 'k12' }),
      goalDeclarationTools: true,
    });

    // 1. goal_blocked produces no GoalResult and keeps goals.json at schemaVersion 1
    const g1 = await rt.createGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
      goalId: 'g-wire-1',
      text: 'Wire tests',
    });
    mode = 'blocked_only';
    const rBlk = await session.send('BLOCK');
    expect(rBlk.executed && rBlk.goalSettlement?.status).toBe('committed');
    expect(rBlk.executed && rBlk.goalSettlement?.resultId).toBeUndefined();
    const goalsPath = join(env.dataDir, 'goals.json');
    expect(
      (JSON.parse(readFileSync(goalsPath, 'utf8')) as { schemaVersion: number }).schemaVersion
    ).toBe(1);
    await rt.resumeGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
      goalId: g1.goalId,
      expectedRevision: 2,
    });

    // 2. prepareArguments catches null/coercion/forged fields before Pi schema, then allows valid resubmit
    mode = 'wire_bad_then_good';
    const rWire = await session.send('BAD_THEN_GOOD', { deliveryId: 'del-wire-1' });
    expect(rWire.executed && rWire.toolCalls).toHaveLength(5);
    if (rWire.executed) {
      expect(rWire.toolCalls.slice(0, 4).every((tc) => tc.isError)).toBe(true);
      expect(rWire.toolCalls[4]?.isError).toBe(false);
      expect(rWire.goalSettlement?.status).toBe('committed');
    }
    const res1Id = rWire.executed ? rWire.goalSettlement?.resultId : undefined;
    expect(res1Id).toBeTypeOf('string');
    expect(
      (JSON.parse(readFileSync(goalsPath, 'utf8')) as { schemaVersion: number }).schemaVersion
    ).toBe(2);

    // Dedup hit returns exact same resultId without re-settling
    const rWireDedup = await (await session.deliver('BAD_THEN_GOOD', { deliveryId: 'del-wire-1' }))
      .result;
    expect(rWireDedup.executed && rWireDedup.goalSettlement?.resultId).toBe(res1Id);

    // 3. Nested secret expansion in check.detail fails without secret echo, valid resubmit commits
    const g2 = await rt.createGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
      goalId: 'g-wire-2',
      text: 'Nested scrub test',
    });
    mode = 'scrub_expand_then_good';
    const rScrub = await session.send('SCRUB_NESTED');
    expect(rScrub.executed && rScrub.toolCalls).toHaveLength(2);
    if (rScrub.executed) {
      expect(rScrub.toolCalls[0]?.isError).toBe(true);
      expect(rScrub.toolCalls[0]?.resultText).not.toContain('k12');
      expect(rScrub.toolCalls[1]?.isError).toBe(false);
      expect(rScrub.goalSettlement?.status).toBe('committed');
      const res2 = await rt.getGoalResult({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: g2.goalId,
      });
      expect(res2?.claim.checks?.[0]?.detail).toBe('used [REDACTED] cleanly');
    }

    // 4. Write failure on goals.json publishes neither goal completion nor GoalResult
    const g3 = await rt.createGoal({
      projectId: project.projectId,
      sessionId: session.sessionId,
      goalId: 'g-wire-3',
      text: 'Write fail test',
    });
    mode = 'write_fail';
    const goalsBak = join(env.root, 'goals.bak.json');
    renameSync(goalsPath, goalsBak);
    mkdirSync(goalsPath);
    const rWf = await session.send('WF');
    expect(rWf.executed && rWf.goalSettlement?.reason).toBe('write_failed');
    expect(rWf.executed && rWf.goalSettlement?.resultId).toBeUndefined();
    expect(session.status).toBe('interrupted');
    expect(session.getInterruption()?.reason).toBe('unsettled_goal');
    rmSync(goalsPath, { recursive: true });
    renameSync(goalsBak, goalsPath);
    expect(
      await rt.getGoalResult({
        projectId: project.projectId,
        sessionId: session.sessionId,
        goalId: g3.goalId,
      })
    ).toBeUndefined();
    await session.resolveInterruption({ strategy: 'acknowledge' });

    // 5. run_settled sees committed GoalResult immediately, BEFORE next queued item starts
    mode = 'queue_two';
    qGate = createDeferred<void>();
    qArrived = createDeferred<void>();
    const timeline: string[] = [];
    let resultSeenInSettled: GoalResult | undefined;
    const unsub = rt.subscribe({ sessionId: session.sessionId }, (ev) => {
      if (ev.type === 'run_settled' && ev.deliveryId === 'd-q-c1') {
        timeline.push(`settled:${ev.goalSettlement?.resultId}`);
        void rt
          .getGoalResult({
            projectId: project.projectId,
            sessionId: session.sessionId,
            goalId: g3.goalId,
          })
          .then((found) => {
            resultSeenInSettled = found;
          });
      }
      if (ev.type === 'run_started' && ev.deliveryId === 'd-q-c2') {
        timeline.push('q2_started');
      }
    });
    const d1 = session.deliver('Q1_COMPLETE', { deliveryId: 'd-q-c1' });
    await qArrived.promise;
    const d2 = session.deliver('Q2_NEXT', { deliveryId: 'd-q-c2' });
    qGate.resolve();
    const resQ1 = await (await d1).result;
    await (await d2).result;
    unsub();

    const q1ResId = resQ1.executed ? resQ1.goalSettlement?.resultId : undefined;
    expect(timeline).toEqual([`settled:${q1ResId}`, 'q2_started']);
    expect(resultSeenInSettled?.resultId).toBe(q1ResId);
  });

  it('upgrades v1 -> v2 lazily without touching v1 on read-only/non-result writes, preserves v2 & legacy goals, and fails closed on corrupt v2 releasing lock', async () => {
    const env = createIsolatedEnv('mini-butty-332c-v1v2-');
    cleanups.push(() => env.cleanup());

    const server = await startMockMagpieServer(async (ctx) => {
      const outs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');
      if (outs.length === 0) {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: `c_upg_${ctx.request.id}`,
          name: 'goal_complete',
          args: {
            summary: 'First v2 structured result',
            artifacts: [{ kind: 'note', ref: 'upgraded-note' }],
          },
        });
        return;
      }
      await sendWireText(ctx, 'openai-completions', ['upgraded']);
    });
    servers.push(server);

    const project = { projectId: 'proj-v1v2', workspace: '/virtual/proj-v1v2' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'm-v1v2',
      apiKey: 'k-v1v2',
    };

    // Seed sessions
    const rtSeed = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtSeed);
    await rtSeed.createSession({ sessionId: 's-legacy-done', project, magpie });
    await rtSeed.createSession({ sessionId: 's-legacy-blk', project, magpie });
    await rtSeed.createSession({ sessionId: 's-new-v2', project, magpie });
    await rtSeed.close();

    const longLegacySummary = `${'[REDACTED]'.repeat(1000)}${'y'.repeat(1000)}`;
    const goalsPath = join(env.dataDir, 'goals.json');
    const v1Seed = {
      schemaVersion: 1,
      updatedAt: '2026-12-25T10:05:00.000Z',
      sessions: {
        's-legacy-done': [
          {
            goalId: 'g-legacy-done',
            sessionId: 's-legacy-done',
            projectId: project.projectId,
            workspace: project.workspace,
            text: 'Legacy completed goal',
            status: 'completed',
            revision: 2,
            createdAt: '2026-12-25T10:00:00.000Z',
            updatedAt: '2026-12-25T10:01:00.000Z',
            completedAt: '2026-12-25T10:01:00.000Z',
            completionSummary: longLegacySummary,
          },
        ],
        's-legacy-blk': [
          {
            goalId: 'g-legacy-blk',
            sessionId: 's-legacy-blk',
            projectId: project.projectId,
            workspace: project.workspace,
            text: 'Legacy blocked goal',
            status: 'blocked',
            revision: 2,
            createdAt: '2026-12-25T10:00:00.000Z',
            updatedAt: '2026-12-25T10:02:00.000Z',
            blockedAt: '2026-12-25T10:02:00.000Z',
            blockedReason: 'legacy reason',
          },
        ],
      },
    };
    const v1Raw = `${JSON.stringify(v1Seed, null, 2)}\n`;
    writeFileSync(goalsPath, v1Raw, 'utf8');

    // Read-only queries keep v1 file byte-for-byte unchanged
    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    expect(
      (await rt.getGoal({ projectId: project.projectId, sessionId: 's-legacy-done' }))
        ?.completionSummary?.length
    ).toBe(11_000);
    expect(
      await rt.getGoalResult({
        projectId: project.projectId,
        sessionId: 's-legacy-done',
        goalId: 'g-legacy-done',
      })
    ).toBeUndefined();
    expect(readFileSync(goalsPath, 'utf8')).toBe(v1Raw);

    // Non-result mutation stays at schemaVersion: 1
    await rt.updateGoal({
      projectId: project.projectId,
      sessionId: 's-legacy-blk',
      goalId: 'g-legacy-blk',
      expectedRevision: 2,
      text: 'Legacy blocked edited',
    });
    expect(
      (JSON.parse(readFileSync(goalsPath, 'utf8')) as { schemaVersion: number }).schemaVersion
    ).toBe(1);

    // First goal_complete upgrades atomically to schemaVersion: 2
    const sessV2 = await rt.openSession({
      sessionId: 's-new-v2',
      project,
      magpie,
      goalDeclarationTools: true,
    });
    const gNew = await rt.createGoal({
      projectId: project.projectId,
      sessionId: 's-new-v2',
      goalId: 'g-new-v2',
      text: 'Trigger upgrade',
    });
    const rNew = await sessV2.send('COMPLETE_UPGRADE');
    const newResultId = rNew.executed ? rNew.goalSettlement?.resultId : undefined;
    expect(newResultId).toBeTypeOf('string');
    const v2DiskAfterComplete = JSON.parse(readFileSync(goalsPath, 'utf8')) as {
      schemaVersion: number;
      results: Record<string, GoalResult>;
    };
    expect(v2DiskAfterComplete.schemaVersion).toBe(2);
    expect(Object.keys(v2DiskAfterComplete.results)).toEqual([newResultId]);

    // Subsequent non-result write keeps schemaVersion: 2 and preserves historical results
    await rt.resumeGoal({
      projectId: project.projectId,
      sessionId: 's-legacy-blk',
      goalId: 'g-legacy-blk',
      expectedRevision: 3,
    });
    const v2DiskAfterResume = JSON.parse(readFileSync(goalsPath, 'utf8')) as {
      schemaVersion: number;
      results: Record<string, GoalResult>;
    };
    expect(v2DiskAfterResume.schemaVersion).toBe(2);
    expect(Object.keys(v2DiskAfterResume.results)).toEqual([newResultId]);
    await rt.close();

    // Corrupt v2 fails closed, leaves bytes intact, AND releases runtime.lock
    const validV2Raw = readFileSync(goalsPath, 'utf8');
    const corruptV2 = JSON.parse(validV2Raw) as {
      schemaVersion: 2;
      updatedAt: string;
      sessions: Record<string, unknown[]>;
      results: Record<string, GoalResult>;
    };
    // Corrupt 1-to-1 integrity: add an orphan result
    const origResult = corruptV2.results[newResultId ?? ''];
    if (!origResult) throw new Error('expected origResult');
    corruptV2.results['orphan-id'] = { ...origResult, resultId: 'orphan-id' };
    const corruptRaw = `${JSON.stringify(corruptV2, null, 2)}\n`;
    writeFileSync(goalsPath, corruptRaw, 'utf8');

    await expect(createSessionRuntime({ dataDir: env.dataDir })).rejects.toMatchObject({
      code: 'GOAL_STORE_CORRUPT',
    });
    expect(readFileSync(goalsPath, 'utf8')).toBe(corruptRaw);
    expect(existsSync(join(env.dataDir, 'runtime.lock'))).toBe(false);

    // Restore valid v2 and confirm reopen succeeds and legacy goal still has undefined result
    writeFileSync(goalsPath, validV2Raw, 'utf8');
    const rtOk = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtOk);
    expect(
      (
        await rtOk.getGoalResult({
          projectId: project.projectId,
          sessionId: 's-new-v2',
          goalId: gNew.goalId,
        })
      )?.resultId
    ).toBe(newResultId);
    expect(
      await rtOk.getGoalResult({
        projectId: project.projectId,
        sessionId: 's-legacy-done',
        goalId: 'g-legacy-done',
      })
    ).toBeUndefined();
    expect(
      (await rtOk.getGoal({ projectId: project.projectId, sessionId: 's-legacy-done' }))
        ?.completionSummary?.length
    ).toBe(11_000);
  });
});
