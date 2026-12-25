import { describe, expect, it } from 'vitest';
import { RuntimeError } from './errors.js';
import {
  computeComparableReplyDigest,
  DEFAULT_MAX_CONSECUTIVE_AUTO_CONTINUATION_RUNS,
  DEFAULT_MAX_TOOL_CALLS_PER_AUTO_RUN,
  evaluateNoProgressTurn,
  evaluatePendingAutoContinuationGate,
  evaluatePostRunAutoContinuation,
  hasSuccessfulToolActivityInRun,
  isDeclarationToolDeniedInRun,
  mapCancellationReasonToStopReason,
  NO_PROGRESS_CORRECTION_THRESHOLD,
  NO_PROGRESS_STOP_THRESHOLD,
  normalizeComparableReplyText,
  type PostRunAutoContinuationInput,
  resolveGoalAutoContinuationConfig,
} from './goalAutoContinuation.js';
import { GOAL_DECLARATION_TOOL_NAMES } from './goalTools.js';
import type { GoalDeclarationToolName, SessionGoal } from './types.js';

function makeGoal(overrides: Partial<SessionGoal> = {}): SessionGoal {
  return {
    goalId: 'goal-1',
    sessionId: 'sess-1',
    projectId: 'proj-1',
    workspace: '/virtual/ws-1',
    text: 'Finish the task cleanly',
    status: 'active',
    revision: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('[Module Unit] 3.3.3-B Goal auto-continuation config & pure rules', () => {
  it('defaults to disabled and requires explicit opt-in with valid goal_complete declaration channel', () => {
    const emptyDecls = new Set<GoalDeclarationToolName>();
    const blockedOnly = new Set<GoalDeclarationToolName>(['goal_blocked', 'goal_wait']);
    const withComplete = new Set<GoalDeclarationToolName>(['goal_complete']);
    const allDecls = new Set<GoalDeclarationToolName>(GOAL_DECLARATION_TOOL_NAMES);

    expect(resolveGoalAutoContinuationConfig(undefined, emptyDecls)).toEqual({
      enabled: false,
      maxConsecutiveRuns: DEFAULT_MAX_CONSECUTIVE_AUTO_CONTINUATION_RUNS,
      maxToolCallsPerRun: DEFAULT_MAX_TOOL_CALLS_PER_AUTO_RUN,
    });
    expect(resolveGoalAutoContinuationConfig(false, emptyDecls).enabled).toBe(false);
    expect(resolveGoalAutoContinuationConfig({ enabled: false }, emptyDecls).enabled).toBe(false);
    expect(resolveGoalAutoContinuationConfig({ maxConsecutiveRuns: 3 }, emptyDecls).enabled).toBe(
      false
    );

    expect(resolveGoalAutoContinuationConfig(true, withComplete)).toEqual({
      enabled: true,
      maxConsecutiveRuns: 25,
      maxToolCallsPerRun: 25,
    });
    expect(
      resolveGoalAutoContinuationConfig(
        { enabled: true, maxConsecutiveRuns: 4, maxToolCallsPerRun: 2 },
        allDecls
      )
    ).toEqual({
      enabled: true,
      maxConsecutiveRuns: 4,
      maxToolCallsPerRun: 2,
    });

    // Never auto-grants goal_complete when missing
    expect(() => resolveGoalAutoContinuationConfig(true, emptyDecls)).toThrowError(RuntimeError);
    expect(() => resolveGoalAutoContinuationConfig(true, blockedOnly)).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG' })
    );
    expect(() => resolveGoalAutoContinuationConfig({ enabled: true }, blockedOnly)).toThrowError(
      expect.objectContaining({ code: 'INVALID_CONFIG' })
    );

    const invalidConfigs: unknown[] = [
      null,
      'true',
      1,
      [],
      { enabled: 'true' },
      { enabled: null },
      { enabled: true, extra: 1 },
      { enabled: true, maxConsecutiveRuns: 0 },
      { enabled: true, maxConsecutiveRuns: -1 },
      { enabled: true, maxConsecutiveRuns: 1.5 },
      { enabled: true, maxConsecutiveRuns: Number.NaN },
      { enabled: true, maxToolCallsPerRun: 0 },
      { enabled: true, maxToolCallsPerRun: -3 },
      { enabled: true, maxToolCallsPerRun: Number.POSITIVE_INFINITY },
      { enabled: false, maxConsecutiveRuns: 0 },
    ];
    for (const bad of invalidConfigs) {
      expect(() => resolveGoalAutoContinuationConfig(bad as never, allDecls)).toThrowError(
        expect.objectContaining({ code: 'INVALID_CONFIG' })
      );
    }
  });

  it('allows post-run continuation only when all safety invariants hold and stops conservatively otherwise', () => {
    const goal = makeGoal();
    const baseInput: PostRunAutoContinuationInput = {
      enabled: true,
      maxConsecutiveRuns: 3,
      currentConsecutiveRuns: 0,
      runtimeClosed: false,
      sessionUnloaded: false,
      runKind: 'prompt',
      executed: true,
      outcome: 'completed',
      settled: true,
      aborted: false,
      userAborted: false,
      toolCallLimitReached: false,
      sessionStatus: 'idle',
      interrupted: false,
      boundGoal: { goalId: goal.goalId, revision: goal.revision },
      latestGoal: goal,
      goalSettlement: { status: 'no_proposal' },
      declarationToolDeniedInRun: false,
      declarationChannelAvailable: true,
      userQueueLength: 0,
    };

    expect(evaluatePostRunAutoContinuation(baseInput)).toEqual({
      shouldContinue: true,
      target: { goalId: 'goal-1', revision: 1 },
      nextConsecutiveRuns: 1,
    });
    expect(evaluatePostRunAutoContinuation({ ...baseInput, currentConsecutiveRuns: 2 })).toEqual({
      shouldContinue: true,
      target: { goalId: 'goal-1', revision: 1 },
      nextConsecutiveRuns: 3,
    });

    const stopCases: Array<[Partial<PostRunAutoContinuationInput>, string]> = [
      [{ enabled: false }, 'disabled'],
      [{ runtimeClosed: true }, 'runtime_closed'],
      [{ sessionUnloaded: true }, 'session_unloaded'],
      [{ runKind: 'compact' }, 'not_prompt_run'],
      [{ executed: false }, 'not_executed'],
      [{ userAborted: true, toolCallLimitReached: true }, 'run_aborted'],
      [{ toolCallLimitReached: true, aborted: true }, 'max_tool_calls_per_run'],
      [{ aborted: true }, 'run_aborted'],
      [{ interrupted: true, sessionStatus: 'interrupted' }, 'session_interrupted'],
      [{ sessionStatus: 'in_flight' }, 'session_interrupted'],
      [{ settled: false }, 'run_not_settled'],
      [{ outcome: 'failed' }, 'run_not_completed'],
      [{ outcome: 'aborted' }, 'run_not_completed'],
      [{ boundGoal: undefined }, 'goal_not_bound'],
      [
        { goalSettlement: { status: 'committed', targetStatus: 'completed', goalId: 'goal-1' } },
        'goal_completed',
      ],
      [
        { goalSettlement: { status: 'committed', targetStatus: 'blocked', goalId: 'goal-1' } },
        'goal_blocked',
      ],
      [
        { goalSettlement: { status: 'committed', targetStatus: 'waiting', goalId: 'goal-1' } },
        'goal_waiting',
      ],
      [
        { goalSettlement: { status: 'rejected', reason: 'conflicting_declarations' } },
        'declaration_rejected',
      ],
      [{ goalSettlement: { status: 'rejected', reason: 'write_failed' } }, 'declaration_rejected'],
      [{ goalSettlement: undefined }, 'declaration_rejected'],
      [{ declarationToolDeniedInRun: true }, 'declaration_denied'],
      [{ latestGoal: undefined }, 'goal_changed'],
      [{ latestGoal: makeGoal({ goalId: 'goal-2' }) }, 'goal_changed'],
      [{ latestGoal: makeGoal({ revision: 2 }) }, 'goal_changed'],
      [{ latestGoal: makeGoal({ status: 'paused', revision: 2 }) }, 'goal_paused'],
      [{ latestGoal: makeGoal({ status: 'cancelled', revision: 2 }) }, 'goal_cancelled'],
      [{ latestGoal: makeGoal({ status: 'completed', revision: 2 }) }, 'goal_completed'],
      [{ latestGoal: makeGoal({ status: 'blocked', revision: 2 }) }, 'goal_blocked'],
      [{ latestGoal: makeGoal({ status: 'waiting', revision: 2 }) }, 'goal_waiting'],
      [{ declarationChannelAvailable: false }, 'declaration_channel_unavailable'],
      [{ userQueueLength: 1 }, 'user_input_pending'],
      [{ currentConsecutiveRuns: 3 }, 'max_consecutive_runs'],
    ];

    for (const [override, expectedReason] of stopCases) {
      expect(evaluatePostRunAutoContinuation({ ...baseInput, ...override })).toEqual({
        shouldContinue: false,
        reason: expectedReason,
      });
    }
  });

  it('re-verifies pre-dispatch / pre-host gate conditions and host declaration denials accurately', () => {
    const goal = makeGoal();
    const gateBase = {
      enabled: true,
      maxConsecutiveRuns: 5,
      nextConsecutiveRuns: 1,
      target: { goalId: goal.goalId, revision: goal.revision },
      runtimeClosed: false,
      sessionUnloaded: false,
      aborted: false,
      sessionPhase: 'idle' as const,
      userQueueLength: 0,
      latestGoal: goal,
      declarationChannelAvailable: true,
    };

    expect(evaluatePendingAutoContinuationGate(gateBase)).toEqual({ shouldStart: true });
    expect(evaluatePendingAutoContinuationGate({ ...gateBase, userQueueLength: 1 })).toEqual({
      shouldStart: false,
      reason: 'user_input_pending',
    });
    expect(evaluatePendingAutoContinuationGate({ ...gateBase, sessionPhase: 'running' })).toEqual({
      shouldStart: false,
      reason: 'session_busy',
    });
    expect(evaluatePendingAutoContinuationGate({ ...gateBase, aborted: true })).toEqual({
      shouldStart: false,
      reason: 'run_aborted',
    });
    expect(
      evaluatePendingAutoContinuationGate({
        ...gateBase,
        latestGoal: makeGoal({ status: 'paused' }),
      })
    ).toEqual({
      shouldStart: false,
      reason: 'goal_paused',
    });
    expect(
      evaluatePendingAutoContinuationGate({ ...gateBase, declarationChannelAvailable: false })
    ).toEqual({
      shouldStart: false,
      reason: 'declaration_channel_unavailable',
    });
    expect(evaluatePendingAutoContinuationGate({ ...gateBase, nextConsecutiveRuns: 6 })).toEqual({
      shouldStart: false,
      reason: 'max_consecutive_runs',
    });

    expect(
      isDeclarationToolDeniedInRun([
        {
          toolName: 'goal_complete',
          isError: true,
          resultText: 'Tool "goal_complete" execution denied by host policy [POLICY_DENIED].',
        },
      ])
    ).toBe(true);
    expect(
      isDeclarationToolDeniedInRun([
        {
          toolName: 'goal_complete',
          isError: true,
          resultText: 'Invalid goal_complete arguments: missing summary',
        },
      ])
    ).toBe(false);
    expect(
      isDeclarationToolDeniedInRun([
        {
          toolName: 'other_tool',
          isError: true,
          resultText: 'Tool "other_tool" execution denied by host policy [POLICY_DENIED].',
        },
      ])
    ).toBe(false);

    expect(mapCancellationReasonToStopReason('user_preempted', gateBase.target, goal)).toBe(
      'user_input_pending'
    );
    expect(
      mapCancellationReasonToStopReason(
        'goal_stale',
        gateBase.target,
        makeGoal({ status: 'cancelled' })
      )
    ).toBe('goal_cancelled');
  });

  it('evaluates reply normalization, tool activity, no-progress thresholds, and termination priority purely', () => {
    expect(NO_PROGRESS_CORRECTION_THRESHOLD).toBe(2);
    expect(NO_PROGRESS_STOP_THRESHOLD).toBe(3);

    expect(normalizeComparableReplyText('  line1\r\nline2\t ')).toBe('line1\nline2');
    expect(computeComparableReplyDigest('')).toBeUndefined();
    expect(computeComparableReplyDigest('   \r\n\t  ')).toBeUndefined();

    // Conservative normalization: outer whitespace + CRLF equal, meaningful diffs distinct
    expect(computeComparableReplyDigest('  Step 1\r\nDone  ')).toBe(
      computeComparableReplyDigest('Step 1\nDone')
    );
    expect(computeComparableReplyDigest('Step 1')).not.toBe(computeComparableReplyDigest('Step 2'));
    expect(computeComparableReplyDigest('Status: OK')).not.toBe(
      computeComparableReplyDigest('Status: ok')
    );
    expect(computeComparableReplyDigest('a  b')).not.toBe(computeComparableReplyDigest('a b'));
    expect(computeComparableReplyDigest('进度 1/2')).not.toBe(
      computeComparableReplyDigest('进度 2/2')
    );

    expect(hasSuccessfulToolActivityInRun([])).toBe(false);
    expect(hasSuccessfulToolActivityInRun([{ toolName: 't1', isError: true }])).toBe(false);
    expect(
      hasSuccessfulToolActivityInRun([
        { toolName: 't1', isError: true },
        { toolName: 't2', isError: false },
      ])
    ).toBe(true);

    // User initial turn never counts as no-progress and only establishes baseline if non-empty
    const uEmpty = evaluateNoProgressTurn({
      origin: 'user',
      previousConsecutiveNoProgressRuns: 2,
      previousComparableReplyDigest: computeComparableReplyDigest('old'),
      assistantText: '   ',
      toolCalls: [],
    });
    expect(uEmpty).toEqual({
      isNoProgress: false,
      nextConsecutiveNoProgressRuns: 0,
      nextComparableReplyDigest: undefined,
      shouldInjectCorrectionOnNextRun: false,
      shouldStopForNoProgress: false,
    });

    const uNonEmpty = evaluateNoProgressTurn({
      origin: 'user',
      previousConsecutiveNoProgressRuns: 0,
      previousComparableReplyDigest: undefined,
      assistantText: 'Working on it\r\n',
      toolCalls: [],
    });
    expect(uNonEmpty.nextConsecutiveNoProgressRuns).toBe(0);
    expect(uNonEmpty.nextComparableReplyDigest).toBe(computeComparableReplyDigest('Working on it'));

    // First new non-empty auto reply when no baseline yet is not treated as duplicate
    const firstAuto = evaluateNoProgressTurn({
      origin: 'internal_continuation',
      previousConsecutiveNoProgressRuns: 0,
      previousComparableReplyDigest: undefined,
      assistantText: 'First auto step',
      toolCalls: [],
    });
    expect(firstAuto).toEqual({
      isNoProgress: false,
      nextConsecutiveNoProgressRuns: 0,
      nextComparableReplyDigest: computeComparableReplyDigest('First auto step'),
      shouldInjectCorrectionOnNextRun: false,
      shouldStopForNoProgress: false,
    });

    // Consecutive no-progress escalation: 1 -> 2 (correction) -> 3 (stop)
    const np1 = evaluateNoProgressTurn({
      origin: 'internal_continuation',
      previousConsecutiveNoProgressRuns: 0,
      previousComparableReplyDigest: firstAuto.nextComparableReplyDigest,
      assistantText: '  First auto step\r\n',
      toolCalls: [],
    });
    expect(np1).toMatchObject({
      isNoProgress: true,
      nextConsecutiveNoProgressRuns: 1,
      shouldInjectCorrectionOnNextRun: false,
      shouldStopForNoProgress: false,
    });

    const np2 = evaluateNoProgressTurn({
      origin: 'internal_continuation',
      previousConsecutiveNoProgressRuns: np1.nextConsecutiveNoProgressRuns,
      previousComparableReplyDigest: np1.nextComparableReplyDigest,
      assistantText: '\t\r\n ',
      toolCalls: [{ toolName: 'bad_tool', isError: true }],
    });
    expect(np2).toMatchObject({
      isNoProgress: true,
      nextConsecutiveNoProgressRuns: 2,
      nextComparableReplyDigest: firstAuto.nextComparableReplyDigest,
      shouldInjectCorrectionOnNextRun: true,
      shouldStopForNoProgress: false,
    });

    const np3 = evaluateNoProgressTurn({
      origin: 'internal_continuation',
      previousConsecutiveNoProgressRuns: np2.nextConsecutiveNoProgressRuns,
      previousComparableReplyDigest: np2.nextComparableReplyDigest,
      assistantText: 'First auto step',
      toolCalls: [],
    });
    expect(np3).toMatchObject({
      isNoProgress: true,
      nextConsecutiveNoProgressRuns: 3,
      shouldInjectCorrectionOnNextRun: false,
      shouldStopForNoProgress: true,
    });

    // Successful tool with empty tail or repeated status text clears counter
    const toolEmptyReset = evaluateNoProgressTurn({
      origin: 'internal_continuation',
      previousConsecutiveNoProgressRuns: 2,
      previousComparableReplyDigest: firstAuto.nextComparableReplyDigest,
      assistantText: '',
      toolCalls: [{ toolName: 'work_step', isError: false }],
    });
    expect(toolEmptyReset).toEqual({
      isNoProgress: false,
      nextConsecutiveNoProgressRuns: 0,
      nextComparableReplyDigest: undefined,
      shouldInjectCorrectionOnNextRun: false,
      shouldStopForNoProgress: false,
    });

    const toolSameTextReset = evaluateNoProgressTurn({
      origin: 'internal_continuation',
      previousConsecutiveNoProgressRuns: 2,
      previousComparableReplyDigest: firstAuto.nextComparableReplyDigest,
      assistantText: 'First auto step',
      toolCalls: [{ toolName: 'work_step', isError: false }],
    });
    expect(toolSameTextReset.nextConsecutiveNoProgressRuns).toBe(0);
    expect(toolSameTextReset.isNoProgress).toBe(false);

    // Substantive reply change clears counter
    const replyChangedReset = evaluateNoProgressTurn({
      origin: 'internal_continuation',
      previousConsecutiveNoProgressRuns: 2,
      previousComparableReplyDigest: firstAuto.nextComparableReplyDigest,
      assistantText: 'Second auto step',
      toolCalls: [],
    });
    expect(replyChangedReset.nextConsecutiveNoProgressRuns).toBe(0);
    expect(replyChangedReset.nextComparableReplyDigest).toBe(
      computeComparableReplyDigest('Second auto step')
    );

    // Priority in evaluatePostRunAutoContinuation: safety/goal/user checks beat no_progress;
    // no_progress beats max_consecutive_runs when reached on the 3rd run.
    const goal = makeGoal();
    const basePost: PostRunAutoContinuationInput = {
      enabled: true,
      maxConsecutiveRuns: 3,
      currentConsecutiveRuns: 3,
      runtimeClosed: false,
      sessionUnloaded: false,
      runKind: 'prompt',
      executed: true,
      outcome: 'completed',
      settled: true,
      aborted: false,
      userAborted: false,
      toolCallLimitReached: false,
      sessionStatus: 'idle',
      interrupted: false,
      boundGoal: { goalId: goal.goalId, revision: goal.revision },
      latestGoal: goal,
      goalSettlement: { status: 'no_proposal' },
      declarationToolDeniedInRun: false,
      declarationChannelAvailable: true,
      userQueueLength: 0,
      noProgressReached: true,
    };

    expect(evaluatePostRunAutoContinuation(basePost)).toEqual({
      shouldContinue: false,
      reason: 'no_progress',
    });
    expect(evaluatePostRunAutoContinuation({ ...basePost, userQueueLength: 1 })).toEqual({
      shouldContinue: false,
      reason: 'user_input_pending',
    });
    expect(
      evaluatePostRunAutoContinuation({
        ...basePost,
        goalSettlement: { status: 'committed', targetStatus: 'completed', goalId: goal.goalId },
      })
    ).toEqual({
      shouldContinue: false,
      reason: 'goal_completed',
    });
    expect(
      evaluatePostRunAutoContinuation({
        ...basePost,
        latestGoal: makeGoal({ revision: 2 }),
      })
    ).toEqual({
      shouldContinue: false,
      reason: 'goal_changed',
    });
    expect(evaluatePostRunAutoContinuation({ ...basePost, aborted: true })).toEqual({
      shouldContinue: false,
      reason: 'run_aborted',
    });
  });
});
