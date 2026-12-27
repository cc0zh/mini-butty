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
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GOALS_FILENAME,
  MAX_TERMINAL_GOALS_PER_SESSION,
  readAndValidateGoalsFile,
  readSessionGoalsArchive,
} from './goals.js';
import {
  createSessionRuntime,
  type RuntimeEvent,
  type RuntimeGoalsFile,
  type SessionRuntime,
} from './index.js';
import {
  computeProjectDirKey,
  resolveAndVerifyGoalsArchivePath,
  SerializedIndexStore,
} from './storage.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

const DUMMY_MAGPIE = {
  baseUrl: 'http://127.0.0.1:1/v1',
  api: 'openai-completions' as const,
  modelId: 'mock-model',
  apiKey: 'dummy-runtime-test-key',
};

function createIsolatedEnv(prefix: string): {
  readonly root: string;
  readonly dataDir: string;
  readonly workspace: string;
  readonly cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'runtime-data');
  const workspace = join(root, 'workspace');
  const fakeHome = join(root, 'fake-home');
  const isolatedPiDir = join(root, 'isolated-pi');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });

  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.PI_CODING_AGENT_DIR = isolatedPiDir;

  return {
    root,
    dataDir,
    workspace,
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

describe('[Unit] Goals terminal archive/cap & storage boundary validation', () => {
  const cleanups: (() => void)[] = [];
  const runtimes: SessionRuntime[] = [];

  afterEach(async () => {
    for (const rt of runtimes.splice(0)) {
      if (!rt.isClosed) {
        await rt.close();
      }
    }
    for (const fn of cleanups.splice(0).reverse()) {
      fn();
    }
  });

  it('caps hot goals.json terminal entries, archives evicted goals to JSONL, rejects archived goalId reuse, and keeps hot listGoals clean', async () => {
    expect(MAX_TERMINAL_GOALS_PER_SESSION).toBe(64);
    const env = createIsolatedEnv('mb-goals-archive-unit-');
    cleanups.push(() => env.cleanup());

    const rt = await createSessionRuntime({
      dataDir: env.dataDir,
      maxTerminalGoalsPerSession: 2,
    });
    runtimes.push(rt);

    const project = { projectId: 'proj-archive', workspace: env.workspace };
    const session = await rt.createSession({
      project,
      sessionId: 'sess-archive-1',
      magpie: DUMMY_MAGPIE,
    });

    // Create and cancel 4 terminal goals + leave 1 active goal
    for (let i = 1; i <= 4; i += 1) {
      const g = await rt.createGoal({
        ...project,
        sessionId: session.sessionId,
        goalId: `g-term-${i}`,
        text: `Terminal goal ${i}`,
      });
      await rt.cancelGoal({
        ...project,
        sessionId: session.sessionId,
        goalId: g.goalId,
        expectedRevision: g.revision,
      });
    }
    const activeGoal = await rt.createGoal({
      ...project,
      sessionId: session.sessionId,
      goalId: 'g-active-5',
      text: 'Active goal 5',
    });

    // Hot goals.json must contain only 2 newest terminal goals + 1 active goal
    const rawGoals = JSON.parse(
      readFileSync(join(env.dataDir, GOALS_FILENAME), 'utf8')
    ) as RuntimeGoalsFile;
    const hotIds = (rawGoals.sessions[session.sessionId] ?? []).map((g) => g.goalId);
    expect(hotIds).toEqual(['g-term-3', 'g-term-4', 'g-active-5']);

    // Archive file must live under projects/<projectDirKey>/goals-archive/<sessionId>.jsonl
    const projectDirKey = computeProjectDirKey(project.projectId);
    const expectedArchiveFile = join(
      env.dataDir,
      'projects',
      projectDirKey,
      'goals-archive',
      `${session.sessionId}.jsonl`
    );
    expect(existsSync(expectedArchiveFile)).toBe(true);
    const indexStore = new SerializedIndexStore(env.dataDir);
    const indexSnapshot = indexStore.getSnapshot();
    const record = indexSnapshot.sessions[session.sessionId];
    if (!record) {
      throw new Error('Expected persisted session record');
    }
    const archivedEntries = readSessionGoalsArchive(env.dataDir, record, indexSnapshot);
    expect(archivedEntries.map((e) => e.goal.goalId)).toEqual(['g-term-1', 'g-term-2']);

    // readAndValidateGoalsFile passes cleanly with zero GOAL_STORE_CORRUPT errors
    const validated = readAndValidateGoalsFile(env.dataDir, indexSnapshot);
    expect(validated.sessions[session.sessionId]?.map((g) => g.goalId)).toEqual([
      'g-term-3',
      'g-term-4',
      'g-active-5',
    ]);

    // Explicit getGoal falls back to archive when includeTerminal is true (default), but respects includeTerminal: false
    const archived1 = await rt.getGoal({
      ...project,
      sessionId: session.sessionId,
      goalId: 'g-term-1',
    });
    expect(archived1?.goalId).toBe('g-term-1');
    expect(archived1?.status).toBe('cancelled');
    expect(
      await rt.getGoal({
        ...project,
        sessionId: session.sessionId,
        goalId: 'g-term-1',
        includeTerminal: false,
      })
    ).toBeUndefined();

    // listGoals({ includeTerminal: false }) reads only hot store and returns only active goal
    const nonTerminal = await rt.listGoals({
      ...project,
      sessionId: session.sessionId,
      includeTerminal: false,
    });
    expect(nonTerminal.map((g) => g.goalId)).toEqual([activeGoal.goalId]);

    // Cancel active goal, then verify createGoal rejects reuse of archived goalId both before and after reopen
    await rt.cancelGoal({
      ...project,
      sessionId: session.sessionId,
      goalId: activeGoal.goalId,
      expectedRevision: activeGoal.revision,
    });
    await expect(
      rt.createGoal({
        ...project,
        sessionId: session.sessionId,
        goalId: 'g-term-1',
        text: 'Attempt reuse of archived goalId',
      })
    ).rejects.toMatchObject({ code: 'GOAL_ALREADY_EXISTS' });

    await rt.close();

    // Reopen runtime: startup validation passes and archived goalId reuse is STILL rejected
    const rt2 = await createSessionRuntime({
      dataDir: env.dataDir,
      maxTerminalGoalsPerSession: 2,
    });
    runtimes.push(rt2);

    expect(
      (
        await rt2.getGoal({
          ...project,
          sessionId: session.sessionId,
          goalId: 'g-term-1',
        })
      )?.goalId
    ).toBe('g-term-1');
    await expect(
      rt2.createGoal({
        ...project,
        sessionId: session.sessionId,
        goalId: 'g-term-2',
        text: 'Attempt reuse after reopen',
      })
    ).rejects.toMatchObject({ code: 'GOAL_ALREADY_EXISTS' });

    // Storage boundary check rejects mismatched projectDirKey
    expect(() =>
      resolveAndVerifyGoalsArchivePath(env.dataDir, {
        sessionId: session.sessionId,
        projectId: project.projectId,
        projectDirKey: '../escape',
      })
    ).toThrowError(/mismatched projectDirKey|STORAGE_BOUNDARY_VIOLATION/i);
  });
});

describe('[Contract / Goals Archive & Crash Reconciliation] Dual-protocol wire verification', () => {
  const cleanups: (() => void)[] = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    for (const rt of runtimes.splice(0)) {
      if (!rt.isClosed) {
        await rt.close();
      }
    }
    for (const srv of servers.splice(0)) {
      await srv.close();
    }
    for (const fn of cleanups.splice(0).reverse()) {
      fn();
    }
  });

  for (const api of PROTOCOLS) {
    it(`(${api}) archives completed (Goal, GoalResult) pairs atomically, reconciles crash-unsettled goals on reopen without replay, and interrupts live session on WRITE_FAILED`, async () => {
      const env = createIsolatedEnv(`mb-goals-contract-${api}-`);
      cleanups.push(() => env.cleanup());

      let totalWireRequests = 0;
      let declarationTool: 'goal_complete' | 'goal_blocked' | 'goal_wait' = 'goal_complete';
      let callSeq = 0;

      const server = await startMockMagpieServer(async (ctx) => {
        totalWireRequests += 1;
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
        const lastUser = getLastWireUserText(ctx, api);
        if (toolOutputs.length > 0) {
          await sendWireText(ctx, api, [`FINAL_ACK:${lastUser}`]);
          return;
        }
        callSeq += 1;
        if (declarationTool === 'goal_complete') {
          await sendWireToolCall(ctx, api, {
            id: `call_gc_${callSeq}`,
            name: 'goal_complete',
            args: {
              summary: `Completed ${lastUser}`,
              artifacts: [{ kind: 'note', ref: `artifact-${callSeq}` }],
              checks: [{ name: `check-${callSeq}`, outcome: 'passed' }],
            },
          });
        } else if (declarationTool === 'goal_blocked') {
          await sendWireToolCall(ctx, api, {
            id: `call_gb_${callSeq}`,
            name: 'goal_blocked',
            args: {
              reason: `Blocked on ${lastUser}`,
            },
          });
        } else {
          await sendWireToolCall(ctx, api, {
            id: `call_gw_${callSeq}`,
            name: 'goal_wait',
            args: {
              reason: `Waiting on ${lastUser}`,
            },
          });
        }
      });
      servers.push(server);

      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: 'dummy-contract-key',
      };
      const project = { projectId: `proj-c-${api}`, workspace: env.workspace };

      // 1. Complete 4 goals over the wire with maxTerminalGoalsPerSession: 2
      const rt1 = await createSessionRuntime({
        dataDir: env.dataDir,
        maxTerminalGoalsPerSession: 2,
      });
      runtimes.push(rt1);

      const sess1 = await rt1.createSession({
        project,
        sessionId: 'sess-wire-1',
        magpie,
        goalDeclarationTools: true,
      });

      const recordedResultIds: Record<string, string> = {};
      for (let i = 1; i <= 4; i += 1) {
        const goalId = `g-wire-${i}`;
        await rt1.createGoal({
          ...project,
          sessionId: sess1.sessionId,
          goalId,
          text: `Wire goal ${i}`,
        });
        const res = await sess1.send(`FINISH_${i}`);
        expect(res.executed && res.goalSettlement?.status === 'committed').toBe(true);
        if (res.executed && res.goalSettlement?.resultId) {
          recordedResultIds[goalId] = res.goalSettlement.resultId;
        }
      }

      // Verify hot goals.json has at most 2 terminal goals and 2 matching GoalResults (1-to-1 invariant)
      const hotGoals = JSON.parse(
        readFileSync(join(env.dataDir, GOALS_FILENAME), 'utf8')
      ) as RuntimeGoalsFile;
      expect(hotGoals.schemaVersion).toBe(2);
      expect(hotGoals.sessions[sess1.sessionId]?.map((g) => g.goalId)).toEqual([
        'g-wire-3',
        'g-wire-4',
      ]);
      if (hotGoals.schemaVersion === 2) {
        expect(Object.keys(hotGoals.results).sort()).toEqual(
          [recordedResultIds['g-wire-3'], recordedResultIds['g-wire-4']].sort()
        );
      }

      // Archived goals and GoalResults remain queryable by explicit goalId or resultId
      const archivedGoal1 = await rt1.getGoal({
        ...project,
        sessionId: sess1.sessionId,
        goalId: 'g-wire-1',
      });
      expect(archivedGoal1?.status).toBe('completed');
      expect(archivedGoal1?.resultId).toBe(recordedResultIds['g-wire-1']);

      const archivedResultByGoal = await rt1.getGoalResult({
        ...project,
        sessionId: sess1.sessionId,
        goalId: 'g-wire-1',
      });
      expect(archivedResultByGoal?.resultId).toBe(recordedResultIds['g-wire-1']);
      expect(archivedResultByGoal?.claim.summary).toBe('Completed FINISH_1');

      const resId2 = recordedResultIds['g-wire-2'];
      if (!resId2) {
        throw new Error('Expected resultId for g-wire-2');
      }
      const archivedResultById = await rt1.getGoalResult({
        ...project,
        sessionId: sess1.sessionId,
        resultId: resId2,
      });
      expect(archivedResultById?.goalId).toBe('g-wire-2');

      // Archived goalId reuse rejected
      await expect(
        rt1.createGoal({
          ...project,
          sessionId: sess1.sessionId,
          goalId: 'g-wire-1',
          text: 'Reuse archived',
        })
      ).rejects.toMatchObject({ code: 'GOAL_ALREADY_EXISTS' });

      // Non-false-positive check: create a fresh active goal AFTER g-wire-4 completed, close & reopen -> stays idle!
      await rt1.createGoal({
        ...project,
        sessionId: sess1.sessionId,
        goalId: 'g-wire-5-fresh',
        text: 'Fresh active goal after completed turn',
      });
      await rt1.close();

      const rtAfterClean = await createSessionRuntime({
        dataDir: env.dataDir,
        maxTerminalGoalsPerSession: 2,
      });
      runtimes.push(rtAfterClean);
      const requestsBeforeCleanReopen = totalWireRequests;
      const cleanSummary = await rtAfterClean.getSession({
        ...project,
        sessionId: sess1.sessionId,
      });
      expect(cleanSummary?.status).toBe('idle');
      expect(totalWireRequests).toBe(requestsBeforeCleanReopen);

      // 2. Crash simulation: idle in index.json + goal_complete / goal_blocked / goal_wait in transcript + still active in goals.json
      const sessClean = await rtAfterClean.openSession({
        project,
        sessionId: sess1.sessionId,
        magpie,
        goalDeclarationTools: true,
      });
      for (const tool of ['goal_complete', 'goal_blocked', 'goal_wait'] as const) {
        declarationTool = tool;
        const currentGoal = await rtAfterClean.getGoal({
          ...project,
          sessionId: sess1.sessionId,
          includeTerminal: false,
        });
        if (!currentGoal) {
          await rtAfterClean.createGoal({
            ...project,
            sessionId: sess1.sessionId,
            goalId: `g-crash-${tool}`,
            text: `Crash test ${tool}`,
          });
        } else if (currentGoal.status !== 'active') {
          await rtAfterClean.resumeGoal({
            ...project,
            sessionId: sess1.sessionId,
            goalId: currentGoal.goalId,
            expectedRevision: currentGoal.revision,
          });
        }
        // Snapshot goals.json BEFORE the turn settles to simulate crash between buildIdleSessionRecord & settleGoalAfterIndex
        const preTurnGoalsRaw = readFileSync(join(env.dataDir, GOALS_FILENAME), 'utf8');
        const turnRes = await sessClean.send(`CRASH_SIM_${tool}`);
        expect(turnRes.executed && turnRes.goalSettlement?.status === 'committed').toBe(true);
        await rtAfterClean.unloadSession({ ...project, sessionId: sess1.sessionId });

        // Restore pre-settlement goals.json while index.json is 'idle' and transcript contains the tool call
        writeFileSync(join(env.dataDir, GOALS_FILENAME), preTurnGoalsRaw, 'utf8');
        await rtAfterClean.close();

        const rtCrashReopen = await createSessionRuntime({
          dataDir: env.dataDir,
          maxTerminalGoalsPerSession: 2,
        });
        runtimes.push(rtCrashReopen);

        const wireBeforeReopen = totalWireRequests;
        const reconciledSummary = await rtCrashReopen.getSession({
          ...project,
          sessionId: sess1.sessionId,
        });
        expect(reconciledSummary?.status).toBe('interrupted');
        expect(reconciledSummary?.interruption).toMatchObject({
          reason: 'unsettled_goal',
          requiresExplicitHandling: true,
        });

        const reopenedCrashSession = await rtCrashReopen.openSession({
          project,
          sessionId: sess1.sessionId,
          magpie,
          goalDeclarationTools: true,
        });
        expect(reopenedCrashSession.status).toBe('interrupted');
        expect(reopenedCrashSession.getInterruption()?.reason).toBe('unsettled_goal');
        // Zero model turns replayed on reopen!
        expect(totalWireRequests).toBe(wireBeforeReopen);
        await expect(reopenedCrashSession.send('BLOCKED_UNTIL_RESOLVED')).rejects.toMatchObject({
          code: 'SESSION_INTERRUPTED',
        });
        expect(totalWireRequests).toBe(wireBeforeReopen);

        await reopenedCrashSession.resolveInterruption({ strategy: 'acknowledge' });
        expect(reopenedCrashSession.status).toBe('idle');

        // Keep reference for next iteration or live WRITE_FAILED test
        if (tool !== 'goal_wait') {
          await rtCrashReopen.close();
          const rtNext = await createSessionRuntime({
            dataDir: env.dataDir,
            maxTerminalGoalsPerSession: 2,
          });
          runtimes.push(rtNext);
          // Rebind sessClean & rtAfterClean for next loop iteration? Simpler: break into separate helper below
          // Instead, reopen fresh in next iteration via a mutable reference:
          await rtNext.close();
          break;
        }
      }

      // Also verify goal_blocked and goal_wait crash reconciliation explicitly on fresh sessions
      for (const tool of ['goal_blocked', 'goal_wait'] as const) {
        declarationTool = tool;
        const rtSub = await createSessionRuntime({
          dataDir: env.dataDir,
          maxTerminalGoalsPerSession: 2,
        });
        runtimes.push(rtSub);
        const sid = `sess-crash-${tool}`;
        const sSub = await rtSub.createSession({
          project,
          sessionId: sid,
          magpie,
          goalDeclarationTools: true,
        });
        await rtSub.createGoal({
          ...project,
          sessionId: sid,
          goalId: `g-only-${tool}`,
          text: `Goal for ${tool}`,
        });
        const preGoals = readFileSync(join(env.dataDir, GOALS_FILENAME), 'utf8');
        const res = await sSub.send(`RUN_${tool}`);
        expect(res.executed && res.goalSettlement?.status === 'committed').toBe(true);
        await rtSub.close();

        writeFileSync(join(env.dataDir, GOALS_FILENAME), preGoals, 'utf8');
        const rtVerify = await createSessionRuntime({
          dataDir: env.dataDir,
          maxTerminalGoalsPerSession: 2,
        });
        runtimes.push(rtVerify);
        const beforeWire = totalWireRequests;
        const sum = await rtVerify.getSession({ ...project, sessionId: sid });
        expect(sum?.status).toBe('interrupted');
        expect(sum?.interruption).toMatchObject({
          reason: 'unsettled_goal',
          requiresExplicitHandling: true,
        });
        expect(totalWireRequests).toBe(beforeWire);
        await rtVerify.close();
      }

      // 3. Live WRITE_FAILED during settleGoal transitions session to interrupted with unsettled_goal and stops auto-continuation
      declarationTool = 'goal_complete';
      const rtLive = await createSessionRuntime({
        dataDir: env.dataDir,
        maxTerminalGoalsPerSession: 2,
      });
      runtimes.push(rtLive);
      const liveSess = await rtLive.createSession({
        project,
        sessionId: 'sess-live-wf',
        magpie,
        goalDeclarationTools: true,
        goalAutoContinuation: { enabled: true, maxConsecutiveRuns: 3 },
      });
      await rtLive.createGoal({
        ...project,
        sessionId: liveSess.sessionId,
        goalId: 'g-live-wf',
        text: 'Live write fail goal',
      });

      const goalsPath = join(env.dataDir, GOALS_FILENAME);
      const goalsBak = join(env.root, 'goals-live-wf.bak');
      renameSync(goalsPath, goalsBak);
      mkdirSync(goalsPath);

      const events: RuntimeEvent[] = [];
      const unsub = rtLive.subscribe({ sessionId: liveSess.sessionId }, (ev) => {
        events.push(ev);
      });
      const wireBeforeWf = totalWireRequests;
      const wfRes = await liveSess.send('LIVE_WRITE_FAIL');
      unsub();

      expect(wfRes.executed && wfRes.goalSettlement?.status === 'rejected').toBe(true);
      if (wfRes.executed) {
        expect(wfRes.goalSettlement?.reason).toBe('write_failed');
      }
      expect(liveSess.status).toBe('interrupted');
      expect(liveSess.getInterruption()).toMatchObject({
        reason: 'unsettled_goal',
        requiresExplicitHandling: true,
      });
      expect(
        events.some((e) => e.type === 'session_interrupted' && e.reason === 'unsettled_goal')
      ).toBe(true);

      // No silent auto-continuation runs fired after WRITE_FAILED
      await new Promise((r) => setTimeout(r, 100));
      expect(totalWireRequests).toBe(wireBeforeWf + 2); // 1 tool call + 1 final text, zero continuation turns

      rmSync(goalsPath, { recursive: true });
      renameSync(goalsBak, goalsPath);
      await rtLive.close();
    }, 30_000);
  }
});
