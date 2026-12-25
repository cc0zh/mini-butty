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
import { afterEach, describe, expect, it } from 'vitest';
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
    expect(allGoals[0]?.goalId).toBe(created.goalId);
    expect(allGoals[0]?.status).toBe('cancelled');
    expect(allGoals[1]?.goalId).toBe(secondGoal.goalId);
    expect(allGoals[1]?.status).toBe('active');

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
});
