import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
  type MockMagpieServer,
  sendWireText,
  startMockMagpieServer,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSessionRuntime,
  RuntimeError,
  type SessionGoal,
  type SessionRuntime,
} from './index.js';

const WORKER_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  'testing',
  'subprocessCrashWorker.ts'
);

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

function spawnGoalWorker(params: {
  readonly payload: Record<string, unknown>;
  readonly isolatedHome: string;
  readonly isolatedPiDir: string;
}): Promise<{
  readonly stdout: string;
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', WORKER_PATH, JSON.stringify(params.payload)],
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
        reject(
          new Error(`Worker exited with code=${String(code)} signal=${String(signal)}: ${stderr}`)
        );
        return;
      }
      resolve({ stdout, code, signal });
    });
  });
}

describe('[Runtime Contract] Stage 3.3.1 optional session goals lifecycle & persistence', () => {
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

  it('leaves ordinary sessions without goals untouched and avoids creating goals.json', async () => {
    const env = createIsolatedEnv('mini-butty-331-nogoal-');
    cleanups.push(() => env.cleanup());

    let modelCalls = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      modelCalls += 1;
      await sendWireText(ctx, 'openai-completions', [
        `reply:${getLastWireUserText(ctx, 'openai-completions')}`,
      ]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    const project = { projectId: 'proj-plain', workspace: '/virtual/plain' };
    const session = await rt.createSession({
      sessionId: 'sess-plain',
      project,
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'plain-key',
      },
    });

    expect(await rt.getGoal({ projectId: 'proj-plain', sessionId: 'sess-plain' })).toBeUndefined();
    expect(await rt.listGoals()).toEqual([]);
    expect(existsSync(join(env.dataDir, 'goals.json'))).toBe(false);

    const res = await session.send('hello without goal');
    expect(res.executed && res.outcome === 'completed').toBe(true);
    expect(modelCalls).toBe(1);
    expect(existsSync(join(env.dataDir, 'goals.json'))).toBe(false);
    expect(readdirSync(env.dataDir)).not.toContain('goals.json');

    await session.unload();
    const reopened = await rt.openSession({
      sessionId: 'sess-plain',
      project,
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'plain-key',
      },
    });
    const msgs = reopened.getMessages();
    expect(msgs.some((m) => m.role === 'user')).toBe(true);
    expect(msgs.some((m) => m.role === 'assistant')).toBe(true);
    const visiblePlain = await rt.readSessionMessages({
      projectId: 'proj-plain',
      sessionId: 'sess-plain',
    });
    expect(visiblePlain.items).toHaveLength(2);
    expect(await rt.getGoal({ projectId: 'proj-plain', sessionId: 'sess-plain' })).toBeUndefined();
    expect(existsSync(join(env.dataDir, 'goals.json'))).toBe(false);
  });

  it('executes full lifecycle (create, query, update, pause, resume, cancel, recreate) with zero model calls and session independence', async () => {
    const env = createIsolatedEnv('mini-butty-331-lifecycle-');
    cleanups.push(() => env.cleanup());

    let outboundCalls = 0;
    const heldGate = createDeferred<void>();
    const heldArrived = createDeferred<void>();
    const server = await startMockMagpieServer(async (ctx) => {
      outboundCalls += 1;
      const text = getLastWireUserText(ctx, 'openai-completions');
      if (text === 'HOLD_STREAM') {
        heldArrived.resolve();
        await heldGate.promise;
      }
      await sendWireText(ctx, 'openai-completions', [`ack:${text}`]);
    });
    servers.push(server);
    cleanups.push(() => {
      heldGate.resolve();
    });

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    const project = { projectId: 'proj-goal', workspace: '/virtual/proj-goal' };
    const session = await rt.createSession({
      sessionId: 'sess-goal-1',
      project,
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'goal-key',
      },
    });

    const indexPath = join(env.dataDir, 'index.json');
    const indexBefore = readFileSync(indexPath, 'utf8');

    // Start an active held prompt to prove Goal lifecycle does not depend on or disturb busy/running session
    const heldPromptPromise = session.send('HOLD_STREAM');
    await Promise.race([
      withTimeout(heldArrived.promise, 5_000, 'held stream arrival'),
      heldPromptPromise.then((res) => {
        throw new Error(`heldPromptPromise settled early: ${JSON.stringify(res)}`);
      }),
    ]);
    expect(session.isBusy).toBe(true);

    const created = await rt.createGoal({
      projectId: project.projectId,
      sessionId: 'sess-goal-1',
      workspace: `${project.workspace}/`,
      text: 'a',
    });
    expect(created.status).toBe('active');
    expect(created.revision).toBe(1);
    expect(created.text).toBe('a');
    expect(created.workspace).toBe(project.workspace);

    // Paused update, resume (must NOT start execution or send model requests), cancel (must NOT abort held prompt)
    const updated1 = await rt.updateGoal({
      projectId: project.projectId,
      sessionId: 'sess-goal-1',
      goalId: created.goalId,
      expectedRevision: created.revision,
      text: '第一行目标\n  第二行缩进 🚀\n第三行🎯',
    });
    expect(updated1.revision).toBe(2);
    expect(updated1.status).toBe('active');
    expect(updated1.text).toBe('第一行目标\n  第二行缩进 🚀\n第三行🎯');

    const paused = await rt.pauseGoal({
      projectId: project.projectId,
      sessionId: 'sess-goal-1',
      goalId: updated1.goalId,
      expectedRevision: updated1.revision,
    });
    expect(paused.status).toBe('paused');
    expect(paused.revision).toBe(3);
    expect(paused.pausedAt).toBeTypeOf('string');

    // Cannot silently overwrite paused goal via createGoal
    await expect(
      rt.createGoal({
        projectId: project.projectId,
        sessionId: 'sess-goal-1',
        text: 'overwrite attempt',
      })
    ).rejects.toMatchObject({ code: 'GOAL_ALREADY_EXISTS' });

    // Can update text while paused without activating
    const updatedPaused = await rt.updateGoal({
      projectId: project.projectId,
      sessionId: 'sess-goal-1',
      goalId: paused.goalId,
      expectedRevision: paused.revision,
      text: '暂停中修订目标 🚀',
    });
    expect(updatedPaused.status).toBe('paused');
    expect(updatedPaused.revision).toBe(4);

    const resumed = await rt.resumeGoal({
      projectId: project.projectId,
      sessionId: 'sess-goal-1',
      goalId: updatedPaused.goalId,
      expectedRevision: updatedPaused.revision,
    });
    expect(resumed.status).toBe('active');
    expect(resumed.revision).toBe(5);
    expect('pausedAt' in resumed).toBe(false);
    // Resume must NOT start extra execution or send model requests
    expect(outboundCalls).toBe(1);

    const cancelled = await rt.cancelGoal({
      projectId: project.projectId,
      sessionId: 'sess-goal-1',
      goalId: resumed.goalId,
      expectedRevision: resumed.revision,
    });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.revision).toBe(6);
    expect(cancelled.cancelledAt).toBeTypeOf('string');

    // Held prompt is still running unaffected by cancelGoal, and settles cleanly when released
    heldGate.resolve();
    const heldResult = await heldPromptPromise;
    expect(heldResult.executed && heldResult.outcome === 'completed').toBe(true);
    expect(outboundCalls).toBe(1);

    // index.json was not rewritten for goal operations (only changed by heldPromptPromise settlement)
    expect(indexBefore).not.toContain(created.goalId);
    expect(readFileSync(indexPath, 'utf8')).not.toContain(created.goalId);

    // Query after cancel still distinguishes cancelled record, while includeTerminal=false returns undefined
    const afterCancel = await rt.getGoal({
      projectId: project.projectId,
      sessionId: 'sess-goal-1',
    });
    expect(afterCancel?.goalId).toBe(created.goalId);
    expect(afterCancel?.status).toBe('cancelled');
    expect(
      await rt.getGoal({
        projectId: project.projectId,
        sessionId: 'sess-goal-1',
        includeTerminal: false,
      })
    ).toBeUndefined();

    // Create a new goal after cancellation -> receives a different stable goalId, cancelled record retained
    const secondGoal = await rt.createGoal({
      projectId: project.projectId,
      sessionId: 'sess-goal-1',
      text: '全新目标二号',
    });
    expect(secondGoal.goalId).not.toBe(created.goalId);
    expect(secondGoal.status).toBe('active');
    expect(secondGoal.revision).toBe(1);

    const allGoals = await rt.listGoals({
      projectId: project.projectId,
      sessionId: 'sess-goal-1',
    });
    expect(allGoals).toHaveLength(2);
    const byId = new Map(allGoals.map((g) => [g.goalId, g]));
    expect(byId.get(created.goalId)?.status).toBe('cancelled');
    expect(byId.get(secondGoal.goalId)?.status).toBe('active');

    // Late commands using old goalId (stale revision or terminal revision) are rejected and do not touch secondGoal
    await expect(
      rt.updateGoal({
        projectId: project.projectId,
        sessionId: 'sess-goal-1',
        goalId: created.goalId,
        expectedRevision: 2,
        text: 'late update',
      })
    ).rejects.toMatchObject({ code: 'GOAL_CONFLICT' });
    await expect(
      rt.resumeGoal({
        projectId: project.projectId,
        sessionId: 'sess-goal-1',
        goalId: created.goalId,
        expectedRevision: cancelled.revision,
      })
    ).rejects.toMatchObject({ code: 'GOAL_INVALID_TRANSITION' });
    await expect(
      rt.cancelGoal({
        projectId: project.projectId,
        sessionId: 'sess-goal-1',
        goalId: created.goalId,
        expectedRevision: cancelled.revision,
      })
    ).rejects.toMatchObject({ code: 'GOAL_INVALID_TRANSITION' });

    const activeNow = await rt.getGoal({
      projectId: project.projectId,
      sessionId: 'sess-goal-1',
    });
    expect(activeNow).toEqual(secondGoal);

    // Unload + read/mutate while unloaded does NOT load Host (0 model requests)
    await session.unload();
    const pausedUnloaded = await rt.pauseGoal({
      projectId: project.projectId,
      sessionId: 'sess-goal-1',
      goalId: secondGoal.goalId,
      expectedRevision: secondGoal.revision,
    });
    expect(pausedUnloaded.status).toBe('paused');
    const summaryWhileUnloaded = await rt.getSession({
      projectId: project.projectId,
      sessionId: 'sess-goal-1',
    });
    expect(summaryWhileUnloaded?.isLoaded).toBe(false);
    expect(outboundCalls).toBe(1);

    // Reopen session & close/reopen runtime preserves all records
    const reopenedSession = await rt.openSession({
      sessionId: 'sess-goal-1',
      project,
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'goal-key',
      },
    });
    expect(reopenedSession.status).toBe('idle');
    await rt.close();

    const rt2 = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt2);
    const restartedCurrent = await rt2.getGoal({
      projectId: project.projectId,
      sessionId: 'sess-goal-1',
    });
    expect(restartedCurrent).toEqual(pausedUnloaded);
    const restartedCancelled = await rt2.getGoal({
      projectId: project.projectId,
      sessionId: 'sess-goal-1',
      goalId: created.goalId,
    });
    expect(restartedCancelled).toEqual(cancelled);
    expect(outboundCalls).toBe(1);
  });

  it('rejects concurrent same-session creates, concurrent stale updates, duplicates, illegal transitions, blank text, and external mutations', async () => {
    const env = createIsolatedEnv('mini-butty-331-guards-');
    cleanups.push(() => env.cleanup());

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    const project = { projectId: 'proj-guard', workspace: '/virtual/guard' };
    await rt.createSession({
      sessionId: 'sess-guard',
      project,
      magpie: {
        baseUrl: 'http://127.0.0.1:1/v1',
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'k',
      },
    });

    // Blank / invalid text & invalid revision rejected
    for (const badText of ['', '   ', '\n\t  ', 'has\0nul']) {
      await expect(
        rt.createGoal({
          projectId: project.projectId,
          sessionId: 'sess-guard',
          text: badText,
        })
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    }

    // Concurrent createGoal on same session -> exactly 1 succeeds, 1 fails GOAL_ALREADY_EXISTS
    const createResults = await Promise.allSettled([
      rt.createGoal({
        projectId: project.projectId,
        sessionId: 'sess-guard',
        text: 'concurrent-A',
      }),
      rt.createGoal({
        projectId: project.projectId,
        sessionId: 'sess-guard',
        text: 'concurrent-B',
      }),
    ]);
    const fulfilledCreates = createResults.filter(
      (r): r is PromiseFulfilledResult<SessionGoal> => r.status === 'fulfilled'
    );
    const rejectedCreates = createResults.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected'
    );
    expect(fulfilledCreates).toHaveLength(1);
    expect(rejectedCreates).toHaveLength(1);
    expect(rejectedCreates[0]?.reason).toBeInstanceOf(RuntimeError);
    expect(rejectedCreates[0]?.reason).toMatchObject({ code: 'GOAL_ALREADY_EXISTS' });

    const activeGoal = fulfilledCreates[0]?.value;
    expect(activeGoal).toBeDefined();
    if (!activeGoal) throw new Error('expected activeGoal');

    // Returned snapshot is frozen and mutating input object after call does not affect internal state
    expect(Object.isFrozen(activeGoal)).toBe(true);
    expect(() => {
      (activeGoal as { text: string }).text = 'tampered-return';
    }).toThrow(TypeError);
    const listedGoals = await rt.listGoals({
      projectId: project.projectId,
      sessionId: 'sess-guard',
    });
    expect(Object.isFrozen(listedGoals)).toBe(true);
    expect(() => {
      (listedGoals as SessionGoal[]).push(activeGoal);
    }).toThrow(TypeError);

    const mutableUpdateOptions = {
      projectId: project.projectId,
      sessionId: 'sess-guard',
      goalId: activeGoal.goalId,
      expectedRevision: activeGoal.revision,
      text: 'clean-input',
    };
    const updatePromise = rt.updateGoal(mutableUpdateOptions);
    mutableUpdateOptions.text = 'mutated-after-call';
    const updatedGoal = await updatePromise;
    expect(updatedGoal.text).toBe('clean-input');

    // Duplicate resume while already active -> GOAL_INVALID_TRANSITION
    await expect(
      rt.resumeGoal({
        projectId: project.projectId,
        sessionId: 'sess-guard',
        goalId: updatedGoal.goalId,
        expectedRevision: updatedGoal.revision,
      })
    ).rejects.toMatchObject({ code: 'GOAL_INVALID_TRANSITION' });

    // Concurrent updates/pause with same expectedRevision -> 1 wins, rest get GOAL_CONFLICT
    const race = await Promise.allSettled([
      rt.updateGoal({
        projectId: project.projectId,
        sessionId: 'sess-guard',
        goalId: updatedGoal.goalId,
        expectedRevision: updatedGoal.revision,
        text: 'race-win-or-lose-1',
      }),
      rt.pauseGoal({
        projectId: project.projectId,
        sessionId: 'sess-guard',
        goalId: updatedGoal.goalId,
        expectedRevision: updatedGoal.revision,
      }),
    ]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const raceRejected = race.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(raceRejected).toHaveLength(1);
    expect(raceRejected[0]?.reason).toBeInstanceOf(RuntimeError);
    expect(raceRejected[0]?.reason).toMatchObject({ code: 'GOAL_CONFLICT' });

    // Duplicate pause if paused, or pause/resume on cancelled
    const current = await rt.getGoal({ projectId: project.projectId, sessionId: 'sess-guard' });
    if (!current) throw new Error('expected current goal');
    if (current.status === 'paused') {
      await expect(
        rt.pauseGoal({
          projectId: project.projectId,
          sessionId: 'sess-guard',
          goalId: current.goalId,
          expectedRevision: current.revision,
        })
      ).rejects.toMatchObject({ code: 'GOAL_INVALID_TRANSITION' });
    }
    const cancelled = await rt.cancelGoal({
      projectId: project.projectId,
      sessionId: 'sess-guard',
      goalId: current.goalId,
      expectedRevision: current.revision,
    });
    for (const op of [
      rt.updateGoal({
        projectId: project.projectId,
        sessionId: 'sess-guard',
        goalId: cancelled.goalId,
        expectedRevision: cancelled.revision,
        text: 'after cancel',
      }),
      rt.pauseGoal({
        projectId: project.projectId,
        sessionId: 'sess-guard',
        goalId: cancelled.goalId,
        expectedRevision: cancelled.revision,
      }),
      rt.resumeGoal({
        projectId: project.projectId,
        sessionId: 'sess-guard',
        goalId: cancelled.goalId,
        expectedRevision: cancelled.revision,
      }),
      rt.cancelGoal({
        projectId: project.projectId,
        sessionId: 'sess-guard',
        goalId: cancelled.goalId,
        expectedRevision: cancelled.revision,
      }),
    ]) {
      await expect(op).rejects.toMatchObject({ code: 'GOAL_INVALID_TRANSITION' });
    }

    // Cannot reuse cancelled goalId for new goal
    await expect(
      rt.createGoal({
        projectId: project.projectId,
        sessionId: 'sess-guard',
        goalId: cancelled.goalId,
        text: 'reuse cancelled id',
      })
    ).rejects.toMatchObject({ code: 'GOAL_ALREADY_EXISTS' });

    // Invalid revision values rejected
    for (const badRev of [0, -1, 1.5, Number.NaN]) {
      await expect(
        rt.cancelGoal({
          projectId: project.projectId,
          sessionId: 'sess-guard',
          goalId: cancelled.goalId,
          expectedRevision: badRev,
        })
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    }
  });

  it('enforces multi-project/session isolation, ownership checks, and rejects unknown sessions', async () => {
    const env = createIsolatedEnv('mini-butty-331-multi-');
    cleanups.push(() => env.cleanup());

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    const dummyMagpie = {
      baseUrl: 'http://127.0.0.1:1/v1',
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'k',
    };

    await rt.createSession({
      sessionId: 's-alpha-1',
      project: { projectId: 'proj-alpha', workspace: '/virtual/alpha' },
      magpie: dummyMagpie,
    });
    await rt.createSession({
      sessionId: 's-alpha-2',
      project: { projectId: 'proj-alpha', workspace: '/virtual/alpha' },
      magpie: dummyMagpie,
    });
    await rt.createSession({
      sessionId: 's-beta-1',
      project: { projectId: 'proj-beta', workspace: '/virtual/beta' },
      magpie: dummyMagpie,
    });

    // Unknown session cannot create orphan goals or be queried
    await expect(
      rt.createGoal({
        projectId: 'proj-alpha',
        sessionId: 'unknown-session',
        text: 'orphan',
      })
    ).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    await expect(
      rt.getGoal({ projectId: 'proj-alpha', sessionId: 'unknown-session' })
    ).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
    expect(existsSync(join(env.dataDir, 'goals.json'))).toBe(false);

    // Wrong project or wrong workspace rejected
    await expect(
      rt.createGoal({
        projectId: 'proj-beta',
        sessionId: 's-alpha-1',
        text: 'wrong project',
      })
    ).rejects.toMatchObject({ code: 'PROJECT_MISMATCH' });
    await expect(
      rt.createGoal({
        projectId: 'proj-alpha',
        sessionId: 's-alpha-1',
        workspace: '/virtual/wrong-ws',
        text: 'wrong ws',
      })
    ).rejects.toMatchObject({ code: 'WORKSPACE_MISMATCH' });

    // Create goals concurrently across projects & sessions
    const [gA1, gA2, gB1] = await Promise.all([
      rt.createGoal({
        projectId: 'proj-alpha',
        sessionId: 's-alpha-1',
        workspace: '/virtual/alpha/',
        text: 'Alpha Goal 1',
      }),
      rt.createGoal({
        projectId: 'proj-alpha',
        sessionId: 's-alpha-2',
        text: 'Alpha Goal 2',
      }),
      rt.createGoal({
        projectId: 'proj-beta',
        sessionId: 's-beta-1',
        text: 'Beta Goal 1',
      }),
    ]);

    expect(gA1.workspace).toBe('/virtual/alpha');
    expect(gA2.workspace).toBe('/virtual/alpha');
    expect(gB1.workspace).toBe('/virtual/beta');

    // Cross-session goalId rejected
    await expect(
      rt.pauseGoal({
        projectId: 'proj-alpha',
        sessionId: 's-alpha-2',
        goalId: gA1.goalId,
        expectedRevision: gA1.revision,
      })
    ).rejects.toMatchObject({ code: 'GOAL_NOT_FOUND' });

    // Filtering by projectId / workspace / sessionId isolated
    expect(await rt.listGoals({ projectId: 'proj-alpha' })).toHaveLength(2);
    expect(await rt.listGoals({ projectId: 'proj-beta' })).toHaveLength(1);
    expect(await rt.listGoals({ workspace: '/virtual/beta/' })).toEqual([gB1]);
    await expect(rt.listGoals({ sessionId: 's-alpha-1' })).rejects.toMatchObject({
      code: 'INVALID_IDENTITY',
    });
  });

  it('handles write failure without publishing uncommitted state and rejects corrupt goals.json without overwriting', async () => {
    const env = createIsolatedEnv('mini-butty-331-faults-');
    cleanups.push(() => env.cleanup());

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    await rt.createSession({
      sessionId: 'sess-fault',
      project: { projectId: 'proj-fault', workspace: '/virtual/fault' },
      magpie: {
        baseUrl: 'http://127.0.0.1:1/v1',
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'k',
      },
    });

    const goalsPath = join(env.dataDir, 'goals.json');
    const goalsBackup = join(env.root, 'goals.json.bak');

    // Write failure before any goals.json exists
    mkdirSync(goalsPath);
    await expect(
      rt.createGoal({
        projectId: 'proj-fault',
        sessionId: 'sess-fault',
        text: 'should fail before publish',
      })
    ).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    expect(await rt.getGoal({ projectId: 'proj-fault', sessionId: 'sess-fault' })).toBeUndefined();
    rmSync(goalsPath, { recursive: true });

    // Create real goal, then inject write failure on update
    const created = await rt.createGoal({
      projectId: 'proj-fault',
      sessionId: 'sess-fault',
      text: 'committed v1',
    });
    renameSync(goalsPath, goalsBackup);
    mkdirSync(goalsPath);

    await expect(
      rt.updateGoal({
        projectId: 'proj-fault',
        sessionId: 'sess-fault',
        goalId: created.goalId,
        expectedRevision: created.revision,
        text: 'uncommitted v2',
      })
    ).rejects.toMatchObject({ code: 'WRITE_FAILED' });

    // In-memory read MUST still report committed v1
    const afterFailedWrite = await rt.getGoal({
      projectId: 'proj-fault',
      sessionId: 'sess-fault',
    });
    expect(afterFailedWrite).toEqual(created);

    rmSync(goalsPath, { recursive: true });
    renameSync(goalsBackup, goalsPath);
    await rt.close();

    // Corrupt goals.json cases on startup must fail closed without overwriting file
    const originalGoalsBytes = readFileSync(goalsPath, 'utf8');
    const corruptPayloads = [
      '',
      '{corrupt json',
      JSON.stringify({ schemaVersion: 2, updatedAt: '2026-12-25T00:00:00.000Z', sessions: {} }),
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: '2026-12-25T00:00:00.000Z',
        sessions: {
          'orphan-session': [
            {
              goalId: 'g-orphan',
              sessionId: 'orphan-session',
              projectId: 'proj-fault',
              workspace: '/virtual/fault',
              text: 'orphan',
              status: 'active',
              revision: 1,
              createdAt: '2026-12-25T00:00:00.000Z',
              updatedAt: '2026-12-25T00:00:00.000Z',
            },
          ],
        },
      }),
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: '2026-12-25T00:00:00.000Z',
        sessions: {
          'sess-fault': [
            {
              goalId: 'g-1',
              sessionId: 'sess-fault',
              projectId: 'proj-fault',
              workspace: '/virtual/fault',
              text: 'one',
              status: 'active',
              revision: 1,
              createdAt: '2026-12-25T00:00:00.000Z',
              updatedAt: '2026-12-25T00:00:00.000Z',
            },
            {
              goalId: 'g-2',
              sessionId: 'sess-fault',
              projectId: 'proj-fault',
              workspace: '/virtual/fault',
              text: 'two',
              status: 'paused',
              revision: 1,
              createdAt: '2026-12-25T00:00:00.000Z',
              updatedAt: '2026-12-25T00:00:00.000Z',
            },
          ],
        },
      }),
    ];

    for (const badContent of corruptPayloads) {
      writeFileSync(goalsPath, badContent, 'utf8');
      await expect(createSessionRuntime({ dataDir: env.dataDir })).rejects.toMatchObject({
        code: 'GOAL_STORE_CORRUPT',
      });
      // Must NOT silently reset or overwrite corrupt file, and must release lock
      expect(readFileSync(goalsPath, 'utf8')).toBe(badContent);
    }

    // Restoring valid goals.json opens cleanly and preserves committed v1
    writeFileSync(goalsPath, originalGoalsBytes, 'utf8');
    const recovered = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(recovered);
    expect(await recovered.getGoal({ projectId: 'proj-fault', sessionId: 'sess-fault' })).toEqual(
      created
    );
  });

  it('flushes in-flight goal writes during close() and rejects post-close stale references', async () => {
    const env = createIsolatedEnv('mini-butty-331-close-');
    cleanups.push(() => env.cleanup());

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    await rt.createSession({
      sessionId: 'sess-close',
      project: { projectId: 'proj-close', workspace: '/virtual/close' },
      magpie: {
        baseUrl: 'http://127.0.0.1:1/v1',
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'k',
      },
    });

    // Enqueue createGoal + updateGoal before close(), then immediately call close() without awaiting writes
    const pCreate = rt.createGoal({
      projectId: 'proj-close',
      sessionId: 'sess-close',
      goalId: 'goal-before-close',
      text: 'v1 before close',
    });
    const pUpdate = rt.updateGoal({
      projectId: 'proj-close',
      sessionId: 'sess-close',
      goalId: 'goal-before-close',
      expectedRevision: 1,
      text: 'v2 flushed by close',
    });
    const pClose = rt.close();

    const [created, updated] = await Promise.all([pCreate, pUpdate, pClose]);
    expect(created.revision).toBe(1);
    expect(updated.revision).toBe(2);
    expect(updated.text).toBe('v2 flushed by close');

    const goalsDiskBefore = readFileSync(join(env.dataDir, 'goals.json'), 'utf8');

    // Old runtime reference cannot read or write after close()
    await expect(
      rt.createGoal({
        projectId: 'proj-close',
        sessionId: 'sess-close',
        text: 'post-close write',
      })
    ).rejects.toMatchObject({ code: 'RUNTIME_CLOSED' });
    await expect(
      rt.updateGoal({
        projectId: 'proj-close',
        sessionId: 'sess-close',
        goalId: 'goal-before-close',
        expectedRevision: 2,
        text: 'stale update after close',
      })
    ).rejects.toMatchObject({ code: 'RUNTIME_CLOSED' });
    await expect(
      rt.pauseGoal({
        projectId: 'proj-close',
        sessionId: 'sess-close',
        goalId: 'goal-before-close',
        expectedRevision: 2,
      })
    ).rejects.toMatchObject({ code: 'RUNTIME_CLOSED' });
    await expect(
      rt.getGoal({ projectId: 'proj-close', sessionId: 'sess-close' })
    ).rejects.toMatchObject({ code: 'RUNTIME_CLOSED' });
    await expect(rt.listGoals()).rejects.toMatchObject({ code: 'RUNTIME_CLOSED' });

    expect(readFileSync(join(env.dataDir, 'goals.json'), 'utf8')).toBe(goalsDiskBefore);

    // Reopening immediately succeeds and sees flushed state
    const rt2 = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt2);
    expect(await rt2.getGoal({ projectId: 'proj-close', sessionId: 'sess-close' })).toEqual(
      updated
    );
  });

  for (const api of PROTOCOLS) {
    it(`executes 3-5 step bounded goal + session interleavings (${api})`, async () => {
      const env = createIsolatedEnv(`mini-butty-331-interleave-${api}-`);
      cleanups.push(() => env.cleanup());

      let holdGate: ReturnType<typeof createDeferred<void>> | undefined;
      let holdArrived: ReturnType<typeof createDeferred<void>> | undefined;
      let outboundCount = 0;

      const server = await startMockMagpieServer(async (ctx) => {
        outboundCount += 1;
        const text = getLastWireUserText(ctx, api);
        if (text === 'HOLD') {
          holdArrived?.resolve();
          await holdGate?.promise;
        }
        await sendWireText(ctx, api, [`ok:${text}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      const project = { projectId: 'proj-seq', workspace: '/virtual/seq' };
      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: 'seq-key',
      };

      // Sequence 1 (5 steps): createGoal -> send(held) -> pauseGoal -> resumeGoal -> release held
      const s1 = await rt.createSession({ sessionId: 'seq-1', project, magpie });
      holdGate = createDeferred<void>();
      holdArrived = createDeferred<void>();
      const g1 = await rt.createGoal({
        projectId: project.projectId,
        sessionId: 'seq-1',
        text: 'S1',
      });
      const pSend = s1.send('HOLD');
      await withTimeout(holdArrived.promise, 5_000, 'interleave hold arrival');
      const g1Paused = await rt.pauseGoal({
        projectId: project.projectId,
        sessionId: 'seq-1',
        goalId: g1.goalId,
        expectedRevision: g1.revision,
      });
      const g1Resumed = await rt.resumeGoal({
        projectId: project.projectId,
        sessionId: 'seq-1',
        goalId: g1Paused.goalId,
        expectedRevision: g1Paused.revision,
      });
      holdGate.resolve();
      const sendRes = await pSend;
      expect(sendRes.executed && sendRes.outcome === 'completed').toBe(true);
      expect(g1Resumed.status).toBe('active');
      expect(g1Resumed.revision).toBe(3);
      expect(outboundCount).toBe(1);

      // Sequence 2 (4 steps): createGoal -> unload -> pauseGoal while unloaded -> openSession & verify
      const s2 = await rt.createSession({ sessionId: 'seq-2', project, magpie });
      const g2 = await rt.createGoal({
        projectId: project.projectId,
        sessionId: 'seq-2',
        text: 'S2',
      });
      await s2.unload();
      const g2Paused = await rt.pauseGoal({
        projectId: project.projectId,
        sessionId: 'seq-2',
        goalId: g2.goalId,
        expectedRevision: g2.revision,
      });
      const s2Reopened = await rt.openSession({ sessionId: 'seq-2', project, magpie });
      expect(s2Reopened.status).toBe('idle');
      expect(await rt.getGoal({ projectId: project.projectId, sessionId: 'seq-2' })).toEqual(
        g2Paused
      );
      expect(outboundCount).toBe(1);

      // Sequence 3 (5 steps): createGoal -> cancelGoal -> createGoal(new) -> late old update -> late old cancel
      await rt.createSession({ sessionId: 'seq-3', project, magpie });
      const g3a = await rt.createGoal({
        projectId: project.projectId,
        sessionId: 'seq-3',
        text: 'G3a',
      });
      const g3aCancelled = await rt.cancelGoal({
        projectId: project.projectId,
        sessionId: 'seq-3',
        goalId: g3a.goalId,
        expectedRevision: g3a.revision,
      });
      const g3b = await rt.createGoal({
        projectId: project.projectId,
        sessionId: 'seq-3',
        text: 'G3b',
      });
      await expect(
        rt.updateGoal({
          projectId: project.projectId,
          sessionId: 'seq-3',
          goalId: g3a.goalId,
          expectedRevision: 1,
          text: 'stale',
        })
      ).rejects.toMatchObject({ code: 'GOAL_CONFLICT' });
      await expect(
        rt.cancelGoal({
          projectId: project.projectId,
          sessionId: 'seq-3',
          goalId: g3a.goalId,
          expectedRevision: g3aCancelled.revision,
        })
      ).rejects.toMatchObject({ code: 'GOAL_INVALID_TRANSITION' });
      expect(await rt.getGoal({ projectId: project.projectId, sessionId: 'seq-3' })).toEqual(g3b);
    });
  }

  it('persists goals across real subprocess restart and resumes without extra model calls', async () => {
    const env = createIsolatedEnv('mini-butty-331-subproc-');
    cleanups.push(() => env.cleanup());

    const { stdout } = await spawnGoalWorker({
      payload: {
        mode: 'goal-lifecycle',
        dataDir: env.dataDir,
        projectId: 'proj-sub-goal',
        workspace: '/virtual/sub-goal',
        sessionId: 'sess-sub-goal',
      },
      isolatedHome: env.fakeHome,
      isolatedPiDir: env.isolatedPiDir,
    });

    const markerLine = stdout.split(/\r?\n/).find((line) => line.startsWith('GOAL_DONE:'));
    expect(markerLine).toBeDefined();
    const ids = JSON.parse((markerLine ?? '').slice('GOAL_DONE:'.length)) as {
      g1Id: string;
      g2Id: string;
    };

    let outboundCount = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      outboundCount += 1;
      await sendWireText(ctx, 'openai-completions', [
        `parent:${getLastWireUserText(ctx, 'openai-completions')}`,
      ]);
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    const g1 = await rt.getGoal({
      projectId: 'proj-sub-goal',
      sessionId: 'sess-sub-goal',
      goalId: ids.g1Id,
    });
    expect(g1?.status).toBe('cancelled');
    expect(g1?.revision).toBe(4);
    expect(g1?.text).toBe('子进程修订目标\n  多行保留 🎯');

    const g2 = await rt.getGoal({
      projectId: 'proj-sub-goal',
      sessionId: 'sess-sub-goal',
    });
    expect(g2?.goalId).toBe(ids.g2Id);
    expect(g2?.status).toBe('paused');
    expect(g2?.revision).toBe(2);
    expect(g2?.text).toBe('取消后新目标 ✅');
    expect(g2?.workspace).toBe('/virtual/sub-goal');

    // Resume in parent runtime must send zero model requests
    if (!g2) throw new Error('expected g2');
    const g2Resumed = await rt.resumeGoal({
      projectId: 'proj-sub-goal',
      sessionId: 'sess-sub-goal',
      goalId: g2.goalId,
      expectedRevision: g2.revision,
    });
    expect(g2Resumed.status).toBe('active');
    expect(g2Resumed.revision).toBe(3);
    expect(outboundCount).toBe(0);

    // Ordinary conversation on the reopened session still retains prior turn and sends normally
    const session = await rt.openSession({
      sessionId: 'sess-sub-goal',
      project: { projectId: 'proj-sub-goal', workspace: '/virtual/sub-goal' },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'parent-key',
      },
    });
    const reopenedMsgs = session.getMessages();
    expect(reopenedMsgs.some((m) => m.role === 'user')).toBe(true);
    expect(reopenedMsgs.some((m) => m.role === 'assistant')).toBe(true);
    const visibleSub = await rt.readSessionMessages({
      projectId: 'proj-sub-goal',
      sessionId: 'sess-sub-goal',
    });
    expect(visibleSub.items).toHaveLength(2);
    expect(outboundCount).toBe(0);

    const cont = await session.send('父进程继续普通对话');
    expect(cont.executed && cont.text).toBe('parent:父进程继续普通对话');
    expect(outboundCount).toBe(1);
    expect(existsSync(join(env.fakeHome, '.pi'))).toBe(false);
    expect(existsSync(env.isolatedPiDir)).toBe(false);
  });

  it('keeps goal operations independent of session interrupted state', async () => {
    const env = createIsolatedEnv('mini-butty-331-interrupted-');
    cleanups.push(() => env.cleanup());

    const rt1 = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt1);
    const project = { projectId: 'proj-int', workspace: '/virtual/int' };
    await rt1.createSession({
      sessionId: 'sess-int',
      project,
      magpie: {
        baseUrl: 'http://127.0.0.1:1/v1',
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'k',
      },
    });
    await rt1.close();

    // Mark index record in_flight to trigger interrupted state on reopen
    const indexPath = join(env.dataDir, 'index.json');
    const idx = JSON.parse(readFileSync(indexPath, 'utf8')) as {
      schemaVersion: 1;
      updatedAt: string;
      sessions: Record<string, Record<string, unknown>>;
    };
    const rec = idx.sessions['sess-int'];
    if (!rec) throw new Error('expected sess-int');
    rec.status = 'in_flight';
    rec.activeRun = {
      runId: 'run-crashed',
      kind: 'prompt',
      startedAt: '2026-12-25T00:00:00.000Z',
    };
    writeFileSync(indexPath, JSON.stringify(idx, null, 2), 'utf8');

    const rt2 = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt2);
    const interruptedSession = await rt2.openSession({
      sessionId: 'sess-int',
      project,
      magpie: {
        baseUrl: 'http://127.0.0.1:1/v1',
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'k',
      },
    });
    expect(interruptedSession.status).toBe('interrupted');

    const created = await rt2.createGoal({
      projectId: project.projectId,
      sessionId: 'sess-int',
      text: 'goal while interrupted',
    });
    const paused = await rt2.pauseGoal({
      projectId: project.projectId,
      sessionId: 'sess-int',
      goalId: created.goalId,
      expectedRevision: created.revision,
    });
    const resumed = await rt2.resumeGoal({
      projectId: project.projectId,
      sessionId: 'sess-int',
      goalId: paused.goalId,
      expectedRevision: paused.revision,
    });
    expect(resumed.status).toBe('active');
    expect(resumed.revision).toBe(3);
    // Session remains interrupted until explicitly resolved
    expect(interruptedSession.status).toBe('interrupted');
    expect(interruptedSession.getInterruption()?.reason).toBe('unsettled_run');
  });

  it('Stage 3.3.1.1: sorts listGoals deterministically (updatedAt desc, createdAt desc, goalId asc) without mutating disk or snapshots', async () => {
    const env = createIsolatedEnv('mini-butty-3311-sort-');
    cleanups.push(() => env.cleanup());

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-25T10:00:00.000Z'));
      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const dummyMagpie = {
        baseUrl: 'http://127.0.0.1:1/v1',
        api: 'openai-completions' as const,
        modelId: 'mock-model',
        apiKey: 'k',
      };
      const projectA = { projectId: 'proj-sort-a', workspace: '/virtual/sort-a' };
      const projectB = { projectId: 'proj-sort-b', workspace: '/virtual/sort-b' };

      await rt.createSession({ sessionId: 's-1', project: projectA, magpie: dummyMagpie });
      await rt.createSession({ sessionId: 's-2', project: projectA, magpie: dummyMagpie });
      await rt.createSession({ sessionId: 's-3', project: projectB, magpie: dummyMagpie });
      await rt.createSession({ sessionId: 's-4', project: projectB, magpie: dummyMagpie });
      await rt.createSession({ sessionId: 's-5', project: projectA, magpie: dummyMagpie });

      // 1) Created earliest (10:00:00), updated latest (10:00:10) -> should rank 1st
      vi.setSystemTime(new Date('2026-12-25T10:00:00.000Z'));
      const gUpdatedNewest = await rt.createGoal({
        projectId: projectA.projectId,
        sessionId: 's-1',
        goalId: 'goal-earliest-updated-latest',
        text: 'created first, updated last',
      });

      // 2 & 3) Same updatedAt (10:00:05), different createdAt (10:00:01 vs 10:00:03)
      // Despite 'goal-z' > 'goal-a', newer createdAt (10:00:03) must rank ahead of older createdAt (10:00:01).
      vi.setSystemTime(new Date('2026-12-25T10:00:01.000Z'));
      const gTieUpdatedOlderCreated = await rt.createGoal({
        projectId: projectA.projectId,
        sessionId: 's-2',
        goalId: 'goal-a-older-created',
        text: 'older created',
      });

      vi.setSystemTime(new Date('2026-12-25T10:00:02.000Z'));
      const gTieAllB = await rt.createGoal({
        projectId: projectB.projectId,
        sessionId: 's-3',
        goalId: 'goal-tie-b',
        text: 'same updated and created B',
      });
      const gTieAllA = await rt.createGoal({
        projectId: projectB.projectId,
        sessionId: 's-4',
        goalId: 'goal-tie-a',
        text: 'same updated and created A',
      });

      vi.setSystemTime(new Date('2026-12-25T10:00:03.000Z'));
      const gTieUpdatedNewerCreated = await rt.createGoal({
        projectId: projectA.projectId,
        sessionId: 's-5',
        goalId: 'goal-z-newer-created',
        text: 'newer created',
      });

      vi.setSystemTime(new Date('2026-12-25T10:00:05.000Z'));
      const gTieOlderAfter = await rt.updateGoal({
        projectId: projectA.projectId,
        sessionId: 's-2',
        goalId: gTieUpdatedOlderCreated.goalId,
        expectedRevision: gTieUpdatedOlderCreated.revision,
        text: 'older created, updated 10:00:05',
      });
      const gTieNewerAfter = await rt.pauseGoal({
        projectId: projectA.projectId,
        sessionId: 's-5',
        goalId: gTieUpdatedNewerCreated.goalId,
        expectedRevision: gTieUpdatedNewerCreated.revision,
      });

      vi.setSystemTime(new Date('2026-12-25T10:00:10.000Z'));
      const gNewestAfter = await rt.updateGoal({
        projectId: projectA.projectId,
        sessionId: 's-1',
        goalId: gUpdatedNewest.goalId,
        expectedRevision: gUpdatedNewest.revision,
        text: 'updated at 10:00:10',
      });

      // Also add a cancelled goal on s-3 and recreate to confirm includeTerminal + getGoal storage order stay intact
      vi.setSystemTime(new Date('2026-12-25T10:00:06.000Z'));
      const gTieBCancelled = await rt.cancelGoal({
        projectId: projectB.projectId,
        sessionId: 's-3',
        goalId: gTieAllB.goalId,
        expectedRevision: gTieAllB.revision,
      });
      vi.setSystemTime(new Date('2026-12-25T10:00:07.000Z'));
      const gS3Second = await rt.createGoal({
        projectId: projectB.projectId,
        sessionId: 's-3',
        goalId: 'goal-s3-second',
        text: 'second goal on s3',
      });

      const expectedAllOrder = [
        gNewestAfter.goalId, // updatedAt 10:00:10
        gS3Second.goalId, // updatedAt 10:00:07
        gTieBCancelled.goalId, // updatedAt 10:00:06
        gTieNewerAfter.goalId, // updatedAt 10:00:05, createdAt 10:00:03
        gTieOlderAfter.goalId, // updatedAt 10:00:05, createdAt 10:00:01
        gTieAllA.goalId, // updatedAt 10:00:02, createdAt 10:00:02
      ];

      const goalsPath = join(env.dataDir, 'goals.json');
      const diskBeforeQueries = readFileSync(goalsPath, 'utf8');

      // Repeated queries & filtered queries remain deterministic and trigger zero disk writes
      const firstQuery = await rt.listGoals();
      const secondQuery = await rt.listGoals();
      expect(firstQuery.map((g) => g.goalId)).toEqual(expectedAllOrder);
      expect(secondQuery.map((g) => g.goalId)).toEqual(expectedAllOrder);
      expect(Object.isFrozen(firstQuery)).toBe(true);
      expect(Object.isFrozen(firstQuery[0])).toBe(true);

      const activeOnly = await rt.listGoals({ includeTerminal: false });
      expect(activeOnly.map((g) => g.goalId)).toEqual([
        gNewestAfter.goalId,
        gS3Second.goalId,
        gTieNewerAfter.goalId,
        gTieOlderAfter.goalId,
        gTieAllA.goalId,
      ]);

      const projAOnly = await rt.listGoals({ projectId: projectA.projectId });
      expect(projAOnly.map((g) => g.goalId)).toEqual([
        gNewestAfter.goalId,
        gTieNewerAfter.goalId,
        gTieOlderAfter.goalId,
      ]);

      const s3Only = await rt.listGoals({ projectId: projectB.projectId, sessionId: 's-3' });
      expect(s3Only.map((g) => g.goalId)).toEqual([gS3Second.goalId, gTieBCancelled.goalId]);

      // Storage order and getGoal latest-goal semantics remain unchanged; zero disk writes from queries
      expect(readFileSync(goalsPath, 'utf8')).toBe(diskBeforeQueries);
      expect((await rt.getGoal({ projectId: projectB.projectId, sessionId: 's-3' }))?.goalId).toBe(
        gS3Second.goalId
      );

      // Same-createdAt tie-break (10:00:02): verify goalId ascending explicitly
      const atSameUpdated = await rt.listGoals({ projectId: projectB.projectId, status: 'active' });
      expect(atSameUpdated.map((g) => g.goalId)).toEqual([gS3Second.goalId, gTieAllA.goalId]);

      await rt.close();

      // Reopen preserves identical sort order and zero extra writes
      const rt2 = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt2);
      expect((await rt2.listGoals()).map((g) => g.goalId)).toEqual(expectedAllOrder);
      expect(readFileSync(goalsPath, 'utf8')).toBe(diskBeforeQueries);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Stage 3.3.1.1: enforces monotonic timestamp clamping on clock rollback, handles same-ms/legacy/offset records, and preserves cross-timezone sorting', async () => {
    const env = createIsolatedEnv('mini-butty-3311-compat-');
    cleanups.push(() => env.cleanup());

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const dummyMagpie = {
        baseUrl: 'http://127.0.0.1:1/v1',
        api: 'openai-completions' as const,
        modelId: 'mock-model',
        apiKey: 'k',
      };
      const project = { projectId: 'proj-time', workspace: '/virtual/time' };

      vi.setSystemTime(new Date('2026-12-25T10:00:00.000Z'));
      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      await rt.createSession({ sessionId: 's-time', project, magpie: dummyMagpie });

      // Same millisecond create + pause
      const g1 = await rt.createGoal({
        projectId: project.projectId,
        sessionId: 's-time',
        goalId: 'g-same-ms',
        text: 'created and paused in same ms',
      });
      const g1Paused = await rt.pauseGoal({
        projectId: project.projectId,
        sessionId: 's-time',
        goalId: g1.goalId,
        expectedRevision: g1.revision,
      });
      expect(g1Paused.pausedAt).toBe(g1Paused.createdAt);
      expect(g1Paused.updatedAt).toBe(g1Paused.createdAt);

      // Update while paused advances updatedAt while retaining pausedAt
      vi.setSystemTime(new Date('2026-12-25T10:00:05.000Z'));
      const g1PausedUpdated = await rt.updateGoal({
        projectId: project.projectId,
        sessionId: 's-time',
        goalId: g1Paused.goalId,
        expectedRevision: g1Paused.revision,
        text: 'updated while paused',
      });
      expect(g1PausedUpdated.pausedAt).toBe(g1Paused.pausedAt);
      expect(g1PausedUpdated.updatedAt).toBe('2026-12-25T10:00:05.000Z');

      // Resume -> re-pause -> wall-clock rollback before cancel must NOT write cancelledAt/updatedAt < prior updatedAt
      vi.setSystemTime(new Date('2026-12-25T10:00:10.000Z'));
      const g1Resumed = await rt.resumeGoal({
        projectId: project.projectId,
        sessionId: 's-time',
        goalId: g1PausedUpdated.goalId,
        expectedRevision: g1PausedUpdated.revision,
      });
      vi.setSystemTime(new Date('2026-12-25T10:00:20.000Z'));
      const g1Repaused = await rt.pauseGoal({
        projectId: project.projectId,
        sessionId: 's-time',
        goalId: g1Resumed.goalId,
        expectedRevision: g1Resumed.revision,
      });

      // Simulate local wall-clock step backward by 60s before cancelGoal
      vi.setSystemTime(new Date('2026-12-25T09:59:20.000Z'));
      const g1Cancelled = await rt.cancelGoal({
        projectId: project.projectId,
        sessionId: 's-time',
        goalId: g1Repaused.goalId,
        expectedRevision: g1Repaused.revision,
      });
      expect(Date.parse(g1Cancelled.updatedAt)).toBeGreaterThanOrEqual(
        Date.parse(g1Repaused.updatedAt)
      );
      expect(Date.parse(g1Cancelled.cancelledAt ?? '')).toBeGreaterThanOrEqual(
        Date.parse(g1Cancelled.createdAt)
      );
      await rt.close();

      // Reopen must accept the rollback-clamped file written by this runtime
      const rtReopened = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rtReopened);
      expect(
        await rtReopened.getGoal({ projectId: project.projectId, sessionId: 's-time' })
      ).toEqual(g1Cancelled);

      // Seed additional sessions to test legacy 897e209 records + cross-timezone ISO offsets
      await rtReopened.createSession({ sessionId: 's-tz-a', project, magpie: dummyMagpie });
      await rtReopened.createSession({ sessionId: 's-tz-b', project, magpie: dummyMagpie });
      await rtReopened.close();

      const goalsPath = join(env.dataDir, 'goals.json');
      const seededGoals = {
        schemaVersion: 1,
        updatedAt: '2026-12-25T18:05:00.000+08:00',
        sessions: {
          's-time': [g1Cancelled],
          's-tz-a': [
            // Legacy paused-then-cancelled (no pausedAt) + active goal with +08:00 offset (10:01:00Z)
            {
              goalId: 'g-legacy-cancelled',
              sessionId: 's-tz-a',
              projectId: project.projectId,
              workspace: project.workspace,
              text: 'legacy cancelled',
              status: 'cancelled',
              revision: 3,
              createdAt: '2026-12-25T09:00:00.000Z',
              updatedAt: '2026-12-25T09:10:00.000Z',
              cancelledAt: '2026-12-25T09:10:00.000Z',
            },
            {
              goalId: 'g-tz-plus8',
              sessionId: 's-tz-a',
              projectId: project.projectId,
              workspace: project.workspace,
              text: 'offset +08:00 equals 10:01:00Z',
              status: 'paused',
              revision: 3,
              createdAt: '2026-12-25T17:59:00.000+08:00',
              updatedAt: '2026-12-25T18:01:00.000+08:00',
              pausedAt: '2026-12-25T18:00:00.000+08:00',
            },
          ],
          's-tz-b': [
            {
              goalId: 'g-utc-newer',
              sessionId: 's-tz-b',
              projectId: project.projectId,
              workspace: project.workspace,
              text: 'utc 10:02:00Z is newer than 18:01:00+08:00',
              status: 'active',
              revision: 1,
              createdAt: '2026-12-25T10:02:00Z',
              updatedAt: '2026-12-25T10:02:00Z',
            },
          ],
        },
      };
      writeFileSync(goalsPath, `${JSON.stringify(seededGoals, null, 2)}\n`, 'utf8');

      const rtLegacy = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rtLegacy);
      const listed = await rtLegacy.listGoals();
      expect(listed.map((g) => g.goalId)).toEqual([
        'g-utc-newer', // 10:02:00Z
        'g-tz-plus8', // 10:01:00Z (18:01:00+08:00)
        'g-same-ms', // 10:00:20Z
        'g-legacy-cancelled', // 09:10:00Z
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('Stage 3.3.1.1: rejects invalid/normalized timestamps and state-timestamp contradictions with GOAL_STORE_CORRUPT without overwriting or leaking lock', async () => {
    const env = createIsolatedEnv('mini-butty-3311-corrupt-ts-');
    cleanups.push(() => env.cleanup());

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);
    const project = { projectId: 'proj-ts-bad', workspace: '/virtual/ts-bad' };
    await rt.createSession({
      sessionId: 's-bad-ts',
      project,
      magpie: {
        baseUrl: 'http://127.0.0.1:1/v1',
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'k',
      },
    });
    const validGoal = await rt.createGoal({
      projectId: project.projectId,
      sessionId: 's-bad-ts',
      goalId: 'g-valid-seed',
      text: 'valid baseline',
    });
    await rt.close();

    const goalsPath = join(env.dataDir, 'goals.json');
    const validRaw = readFileSync(goalsPath, 'utf8');
    const baseGoal = {
      goalId: 'g-bad',
      sessionId: 's-bad-ts',
      projectId: project.projectId,
      workspace: project.workspace,
      text: 'bad timestamp case',
      status: 'active' as const,
      revision: 1,
      createdAt: '2026-12-25T10:00:00.000Z',
      updatedAt: '2026-12-25T10:00:00.000Z',
    };

    const corruptVariants: unknown[] = [
      // Bad top-level updatedAt
      { schemaVersion: 1, updatedAt: 'not-a-date', sessions: { 's-bad-ts': [baseGoal] } },
      {
        schemaVersion: 1,
        updatedAt: '2026-02-30T00:00:00.000Z',
        sessions: { 's-bad-ts': [baseGoal] },
      },
      // Silent-normalization calendar traps (Feb 30, non-leap Feb 29, Apr 31, month 13)
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [
            {
              ...baseGoal,
              createdAt: '2026-02-30T00:00:00.000Z',
              updatedAt: '2026-12-25T10:00:00.000Z',
            },
          ],
        },
      },
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [
            {
              ...baseGoal,
              createdAt: '2025-02-29T00:00:00.000Z',
              updatedAt: '2026-12-25T10:00:00.000Z',
            },
          ],
        },
      },
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [
            {
              ...baseGoal,
              createdAt: '2026-04-31T00:00:00.000Z',
              updatedAt: '2026-12-25T10:00:00.000Z',
            },
          ],
        },
      },
      // Missing timezone / date-only / out-of-range time / non-ISO string
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [
            { ...baseGoal, createdAt: '2026-12-25', updatedAt: '2026-12-25T10:00:00.000Z' },
          ],
        },
      },
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [
            {
              ...baseGoal,
              createdAt: '2026-12-25T10:00:00',
              updatedAt: '2026-12-25T10:00:00.000Z',
            },
          ],
        },
      },
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [
            {
              ...baseGoal,
              createdAt: '2026-12-25T24:00:00Z',
              updatedAt: '2026-12-25T10:00:00.000Z',
            },
          ],
        },
      },
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [
            { ...baseGoal, createdAt: 'Dec 25 2026', updatedAt: '2026-12-25T10:00:00.000Z' },
          ],
        },
      },
      // Inverted updatedAt < createdAt
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [
            {
              ...baseGoal,
              createdAt: '2026-12-25T10:05:00.000Z',
              updatedAt: '2026-12-25T10:00:00.000Z',
            },
          ],
        },
      },
      // State/timestamp contradictions
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [{ ...baseGoal, status: 'active', pausedAt: '2026-12-25T10:00:00.000Z' }],
        },
      },
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [{ ...baseGoal, status: 'active', cancelledAt: '2026-12-25T10:00:00.000Z' }],
        },
      },
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [{ ...baseGoal, status: 'paused' }], // missing pausedAt
        },
      },
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [
            {
              ...baseGoal,
              status: 'paused',
              pausedAt: '2026-12-25T10:01:00.000Z',
              updatedAt: '2026-12-25T10:00:00.000Z', // pausedAt > updatedAt
            },
          ],
        },
      },
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [
            {
              ...baseGoal,
              status: 'paused',
              pausedAt: '2026-12-25T10:00:00.000Z',
              cancelledAt: '2026-12-25T10:00:00.000Z',
            },
          ],
        },
      },
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [{ ...baseGoal, status: 'cancelled' }], // missing cancelledAt
        },
      },
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [
            {
              ...baseGoal,
              status: 'cancelled',
              pausedAt: '2026-12-25T10:00:00.000Z',
              cancelledAt: '2026-12-25T10:00:00.000Z',
            },
          ],
        },
      },
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [
            {
              ...baseGoal,
              status: 'cancelled',
              createdAt: '2026-12-25T10:02:00.000Z',
              updatedAt: '2026-12-25T10:05:00.000Z',
              cancelledAt: '2026-12-25T10:01:00.000Z', // cancelledAt < createdAt
            },
          ],
        },
      },
      // Even at revision >= 2, paused at rev=2 cannot have pausedAt !== updatedAt, and cancelled cannot have cancelledAt !== updatedAt
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [
            {
              ...baseGoal,
              status: 'paused',
              revision: 2,
              createdAt: '2026-12-25T10:00:00.000Z',
              pausedAt: '2026-12-25T10:01:00.000Z',
              updatedAt: '2026-12-25T10:00:30.000Z',
            },
          ],
        },
      },
      {
        schemaVersion: 1,
        updatedAt: '2026-12-25T10:00:00.000Z',
        sessions: {
          's-bad-ts': [
            {
              ...baseGoal,
              status: 'cancelled',
              revision: 2,
              createdAt: '2026-12-25T10:02:00.000Z',
              updatedAt: '2026-12-25T10:05:00.000Z',
              cancelledAt: '2026-12-25T10:01:00.000Z',
            },
          ],
        },
      },
    ];

    for (const payload of corruptVariants) {
      const raw = `${JSON.stringify(payload, null, 2)}\n`;
      writeFileSync(goalsPath, raw, 'utf8');
      await expect(createSessionRuntime({ dataDir: env.dataDir })).rejects.toMatchObject({
        code: 'GOAL_STORE_CORRUPT',
      });
      expect(readFileSync(goalsPath, 'utf8')).toBe(raw);
    }

    // Lock was released after failures: restoring valid file opens cleanly
    writeFileSync(goalsPath, validRaw, 'utf8');
    const rtRecovered = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtRecovered);
    expect(
      await rtRecovered.getGoal({ projectId: project.projectId, sessionId: 's-bad-ts' })
    ).toEqual(validGoal);
  });

  it('Stage 3.3.1.1 upgrade compat: loads legacy 897e209 clock-rollback records without silent rewrite, keeps ordinary sessions usable, sorts by stored timestamps, and survives subsequent mutations & secondary restarts', async () => {
    const env = createIsolatedEnv('mini-butty-3311-legacy-rollback-');
    cleanups.push(() => env.cleanup());

    const server = await startMockMagpieServer(async (ctx) => {
      await sendWireText(ctx, 'openai-completions', [
        `ordinary:${getLastWireUserText(ctx, 'openai-completions')}`,
      ]);
    });
    servers.push(server);

    const project = { projectId: 'proj-legacy-up', workspace: '/virtual/legacy-up' };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'mock-model',
      apiKey: 'legacy-key',
    };

    const rtSeed = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtSeed);
    await rtSeed.createSession({ sessionId: 's-upd-inv', project, magpie });
    await rtSeed.createSession({ sessionId: 's-pause-inv', project, magpie });
    await rtSeed.createSession({ sessionId: 's-pause-upd-inv', project, magpie });
    await rtSeed.createSession({ sessionId: 's-cancel-inv', project, magpie });
    await rtSeed.createSession({ sessionId: 's-ordinary', project, magpie });
    await rtSeed.close();

    // Minimal fixed snapshot matching actual 897e209 public API output under wall-clock rollback
    const legacyGoalsPayload = {
      schemaVersion: 1,
      updatedAt: '2026-12-25T09:59:40.000Z',
      sessions: {
        's-upd-inv': [
          {
            goalId: 'g-legacy-upd',
            sessionId: 's-upd-inv',
            projectId: project.projectId,
            workspace: project.workspace,
            text: 'updated after rollback',
            status: 'active',
            revision: 2,
            createdAt: '2026-12-25T10:00:10.000Z',
            updatedAt: '2026-12-25T09:59:50.000Z',
          },
        ],
        's-pause-inv': [
          {
            goalId: 'g-legacy-pause',
            sessionId: 's-pause-inv',
            projectId: project.projectId,
            workspace: project.workspace,
            text: 'paused after rollback',
            status: 'paused',
            revision: 2,
            createdAt: '2026-12-25T10:00:10.000Z',
            updatedAt: '2026-12-25T09:59:50.000Z',
            pausedAt: '2026-12-25T09:59:50.000Z',
          },
        ],
        's-pause-upd-inv': [
          {
            goalId: 'g-legacy-pause-upd',
            sessionId: 's-pause-upd-inv',
            projectId: project.projectId,
            workspace: project.workspace,
            text: 'paused at 10:00:20, updated after rollback at 09:59:55',
            status: 'paused',
            revision: 3,
            createdAt: '2026-12-25T10:00:10.000Z',
            updatedAt: '2026-12-25T09:59:55.000Z',
            pausedAt: '2026-12-25T10:00:20.000Z',
          },
        ],
        's-cancel-inv': [
          {
            goalId: 'g-legacy-cancel',
            sessionId: 's-cancel-inv',
            projectId: project.projectId,
            workspace: project.workspace,
            text: 'cancelled after rollback',
            status: 'cancelled',
            revision: 2,
            createdAt: '2026-12-25T10:00:10.000Z',
            updatedAt: '2026-12-25T09:59:40.000Z',
            cancelledAt: '2026-12-25T09:59:40.000Z',
          },
        ],
      },
    };
    const goalsPath = join(env.dataDir, 'goals.json');
    const legacyRaw = `${JSON.stringify(legacyGoalsPayload, null, 2)}\n`;
    writeFileSync(goalsPath, legacyRaw, 'utf8');

    // 1. Upgraded runtime opens cleanly, ordinary session works, queries preserve stored timestamps without rewriting file
    const rtUp = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rtUp);

    expect(
      await rtUp.getGoal({ projectId: project.projectId, sessionId: 's-ordinary' })
    ).toBeUndefined();
    const ordSession = await rtUp.openSession({ sessionId: 's-ordinary', project, magpie });
    const ordRes = await ordSession.send('ordinary session unaffected');
    expect(ordRes.executed && ordRes.text).toBe('ordinary:ordinary session unaffected');
    await ordSession.unload();

    const gUpdRead = await rtUp.getGoal({ projectId: project.projectId, sessionId: 's-upd-inv' });
    expect(gUpdRead?.updatedAt).toBe('2026-12-25T09:59:50.000Z');
    expect(gUpdRead?.createdAt).toBe('2026-12-25T10:00:10.000Z');

    // Sorting uses actual stored timestamps (updatedAt desc, createdAt desc, goalId asc)
    const listedBeforeWrite = await rtUp.listGoals();
    expect(listedBeforeWrite.map((g) => g.goalId)).toEqual([
      'g-legacy-pause-upd', // updatedAt 09:59:55
      'g-legacy-pause', // updatedAt 09:59:50, createdAt 10:00:10, goalId 'g-legacy-pause'
      'g-legacy-upd', // updatedAt 09:59:50, createdAt 10:00:10, goalId 'g-legacy-upd'
      'g-legacy-cancel', // updatedAt 09:59:40
    ]);
    await rtUp.close();
    expect(readFileSync(goalsPath, 'utf8')).toBe(legacyRaw);

    // 2. Mutate ONLY an unrelated session, then restart -> untouched legacy inverted records remain readable
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-25T10:05:00.000Z'));
      const rtMutateOther = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rtMutateOther);

      const ordGoal = await rtMutateOther.createGoal({
        projectId: project.projectId,
        sessionId: 's-ordinary',
        goalId: 'g-unrelated-new',
        text: 'unrelated session goal',
      });
      expect(ordGoal.revision).toBe(1);
      await rtMutateOther.close();

      const rtAfterUnrelated = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rtAfterUnrelated);
      expect(
        (await rtAfterUnrelated.getGoal({ projectId: project.projectId, sessionId: 's-pause-inv' }))
          ?.pausedAt
      ).toBe('2026-12-25T09:59:50.000Z');
      expect(
        (
          await rtAfterUnrelated.getGoal({
            projectId: project.projectId,
            sessionId: 's-pause-upd-inv',
          })
        )?.pausedAt
      ).toBe('2026-12-25T10:00:20.000Z');

      // 3. Mutate legacy inverted records themselves (pausedAt < createdAt, pausedAt > updatedAt, cancel+recreate) and verify secondary restart
      vi.setSystemTime(new Date('2026-12-25T10:06:00.000Z'));
      const pauseInvUpdated = await rtAfterUnrelated.updateGoal({
        projectId: project.projectId,
        sessionId: 's-pause-inv',
        goalId: 'g-legacy-pause',
        expectedRevision: 2,
        text: 'paused < createdAt then updated',
      });
      expect(pauseInvUpdated.status).toBe('paused');
      expect(pauseInvUpdated.revision).toBe(3);

      const pauseUpdAfter = await rtAfterUnrelated.updateGoal({
        projectId: project.projectId,
        sessionId: 's-pause-upd-inv',
        goalId: 'g-legacy-pause-upd',
        expectedRevision: 3,
        text: 'paused > updatedAt then updated',
      });
      expect(pauseUpdAfter.updatedAt).toBe('2026-12-25T10:06:00.000Z');

      const updCancelled = await rtAfterUnrelated.cancelGoal({
        projectId: project.projectId,
        sessionId: 's-upd-inv',
        goalId: 'g-legacy-upd',
        expectedRevision: 2,
      });
      const updRecreated = await rtAfterUnrelated.createGoal({
        projectId: project.projectId,
        sessionId: 's-upd-inv',
        goalId: 'g-upd-recreated',
        text: 'recreated after legacy cancel',
      });
      const cancelRecreated = await rtAfterUnrelated.createGoal({
        projectId: project.projectId,
        sessionId: 's-cancel-inv',
        goalId: 'g-cancel-recreated',
        text: 'recreated after legacy cancelled',
      });
      expect(updCancelled.status).toBe('cancelled');
      expect(updRecreated.revision).toBe(1);
      expect(cancelRecreated.revision).toBe(1);
      await rtAfterUnrelated.close();

      // Secondary restart after mutating legacy records must reload cleanly
      const rtFinal = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rtFinal);
      expect(
        await rtFinal.getGoal({ projectId: project.projectId, sessionId: 's-pause-inv' })
      ).toEqual(pauseInvUpdated);
      expect(
        await rtFinal.getGoal({ projectId: project.projectId, sessionId: 's-pause-upd-inv' })
      ).toEqual(pauseUpdAfter);
      expect(
        await rtFinal.getGoal({ projectId: project.projectId, sessionId: 's-upd-inv' })
      ).toEqual(updRecreated);
      expect(
        await rtFinal.getGoal({
          projectId: project.projectId,
          sessionId: 's-upd-inv',
          goalId: 'g-legacy-upd',
        })
      ).toEqual(updCancelled);
      expect(
        await rtFinal.getGoal({ projectId: project.projectId, sessionId: 's-cancel-inv' })
      ).toEqual(cancelRecreated);
    } finally {
      vi.useRealTimers();
    }
  });
});
