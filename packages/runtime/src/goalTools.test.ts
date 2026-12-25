import type { EngineEvent } from '@mini-butty/engine';
import { describe, expect, it } from 'vitest';
import { GoalRunDeclarationTracker, isValidGoalDeclarationFinalText } from './goalTools.js';
import type { SessionGoal } from './types.js';

const ACTIVE_GOAL: SessionGoal = {
  goalId: 'g-unit-1',
  sessionId: 's-unit-1',
  projectId: 'p-unit-1',
  workspace: '/virtual/unit',
  text: 'Test goal',
  status: 'active',
  revision: 1,
  createdAt: '2026-12-25T10:00:00.000Z',
  updatedAt: '2026-12-25T10:00:00.000Z',
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

function makeEvent(
  seq: number,
  payload: DistributiveOmit<EngineEvent, 'sessionId' | 'runId' | 'seq' | 'timestampMs'>
): EngineEvent {
  return {
    sessionId: 's-unit-1',
    runId: 'r-unit-1',
    seq,
    timestampMs: 1_700_000_000_000 + seq,
    ...payload,
  } as EngineEvent;
}

function makeTracker() {
  return new GoalRunDeclarationTracker({
    boundGoal: ACTIVE_GOAL,
    enabledDeclarationToolsCount: 3,
    enabledDeclarationTools: new Set(['goal_complete', 'goal_blocked', 'goal_wait']),
  });
}

function emitCleanGoalCompleteBatch(
  tracker: GoalRunDeclarationTracker,
  startSeq: number,
  toolCallId: string,
  summary = 'done'
): number {
  let seq = startSeq;
  tracker.onEngineEvent(makeEvent(seq++, { type: 'turn_start', turnIndex: seq }));
  tracker.onEngineEvent(
    makeEvent(seq++, {
      type: 'tool_call_start',
      toolCallId,
      toolName: 'goal_complete',
      args: {},
    })
  );
  tracker.recordBuiltInExecution({
    toolCallId,
    toolName: 'goal_complete',
    proposal: { targetStatus: 'completed', toolName: 'goal_complete', text: summary },
  });
  tracker.onEngineEvent(
    makeEvent(seq++, {
      type: 'tool_call_end',
      toolCallId,
      toolName: 'goal_complete',
      isError: false,
      resultText: 'recorded',
    })
  );
  tracker.onEngineEvent(makeEvent(seq++, { type: 'turn_end', turnIndex: seq, toolResultCount: 1 }));
  return seq;
}

function emitDuplicateOrdinaryBatch(
  tracker: GoalRunDeclarationTracker,
  startSeq: number,
  options: { readonly sequential: boolean; readonly secondIsError: boolean }
): number {
  let seq = startSeq;
  tracker.onEngineEvent(makeEvent(seq++, { type: 'turn_start', turnIndex: seq }));
  tracker.onEngineEvent(
    makeEvent(seq++, {
      type: 'tool_call_start',
      toolCallId: 'call_dup|fc_dup',
      toolName: 'plain_a',
      args: {},
    })
  );
  if (options.sequential) {
    tracker.onEngineEvent(
      makeEvent(seq++, {
        type: 'tool_call_end',
        toolCallId: 'call_dup|fc_dup',
        toolName: 'plain_a',
        isError: false,
        resultText: 'a',
      })
    );
  }
  tracker.onEngineEvent(
    makeEvent(seq++, {
      type: 'tool_call_start',
      toolCallId: 'call_dup|fc_dup',
      toolName: 'plain_b',
      args: {},
    })
  );
  if (!options.sequential) {
    tracker.onEngineEvent(
      makeEvent(seq++, {
        type: 'tool_call_end',
        toolCallId: 'call_dup|fc_dup',
        toolName: 'plain_b',
        isError: options.secondIsError,
        resultText: 'b',
      })
    );
    tracker.onEngineEvent(
      makeEvent(seq++, {
        type: 'tool_call_end',
        toolCallId: 'call_dup|fc_dup',
        toolName: 'plain_a',
        isError: false,
        resultText: 'a',
      })
    );
  } else {
    tracker.onEngineEvent(
      makeEvent(seq++, {
        type: 'tool_call_end',
        toolCallId: 'call_dup|fc_dup',
        toolName: 'plain_b',
        isError: options.secondIsError,
        resultText: 'b',
      })
    );
  }
  tracker.onEngineEvent(makeEvent(seq++, { type: 'turn_end', turnIndex: seq, toolResultCount: 2 }));
  return seq;
}

describe('[Module Unit] Stage 3.3.2-B.1 GoalRunDeclarationTracker state transitions & counterexamples', () => {
  it('validates shared UTF-16 code-unit length boundary (4000 vs 4001)', () => {
    expect(isValidGoalDeclarationFinalText('x'.repeat(4000))).toBe(true);
    expect(isValidGoalDeclarationFinalText('🎯'.repeat(2000))).toBe(true);
    expect(isValidGoalDeclarationFinalText('x'.repeat(4001))).toBe(false);
    expect(isValidGoalDeclarationFinalText(`${'🎯'.repeat(2000)}a`)).toBe(false);
    expect(isValidGoalDeclarationFinalText('   \n\t ')).toBe(false);
    expect(isValidGoalDeclarationFinalText('ok\0bad')).toBe(false);
  });

  it.each([
    {
      name: 'parallel ordinary duplicate-ID batch -> clean goal_complete',
      sequential: false,
      secondIsError: false,
    },
    {
      name: 'sequential ordinary duplicate-ID batch -> clean goal_complete',
      sequential: true,
      secondIsError: false,
    },
    {
      name: 'parallel ordinary duplicate-ID batch with tool failure -> clean goal_complete',
      sequential: false,
      secondIsError: true,
    },
  ])(
    'commits clean goal_complete after closed ordinary-tool anomaly ($name)',
    ({ sequential, secondIsError }) => {
      const tracker = makeTracker();
      const seq = emitDuplicateOrdinaryBatch(tracker, 1, { sequential, secondIsError });
      emitCleanGoalCompleteBatch(tracker, seq, 'call_ok|fc_ok', 'done');

      expect(
        tracker.evaluateForSettlement({ outcome: 'completed', settled: true, aborted: false })
      ).toEqual({
        action: 'commit',
        proposal: { targetStatus: 'completed', toolName: 'goal_complete', text: 'done' },
        toolCallId: 'call_ok|fc_ok',
      });
    }
  );

  it('invalidates prior proposal on subsequent closed duplicate-ID ordinary batch without auto-resurrecting, and allows later explicit resubmit', () => {
    const trackerNoResubmit = makeTracker();
    let seq = emitCleanGoalCompleteBatch(trackerNoResubmit, 1, 'call_1|fc_1', 'early');
    emitDuplicateOrdinaryBatch(trackerNoResubmit, seq, { sequential: false, secondIsError: false });
    expect(
      trackerNoResubmit.evaluateForSettlement({
        outcome: 'completed',
        settled: true,
        aborted: false,
      })
    ).toMatchObject({
      action: 'reject',
      reason: 'incomplete_evidence',
    });

    const trackerWithResubmit = makeTracker();
    seq = emitCleanGoalCompleteBatch(trackerWithResubmit, 1, 'call_1|fc_1', 'early');
    seq = emitDuplicateOrdinaryBatch(trackerWithResubmit, seq, {
      sequential: false,
      secondIsError: false,
    });
    emitCleanGoalCompleteBatch(trackerWithResubmit, seq, 'call_2|fc_2', 'resubmitted');
    expect(
      trackerWithResubmit.evaluateForSettlement({
        outcome: 'completed',
        settled: true,
        aborted: false,
      })
    ).toEqual({
      action: 'commit',
      proposal: { targetStatus: 'completed', toolName: 'goal_complete', text: 'resubmitted' },
      toolCallId: 'call_2|fc_2',
    });
  });

  it('preserves valid proposal across normal overflow turn (toolResultCount: 0)', () => {
    const tracker = makeTracker();
    let seq = emitCleanGoalCompleteBatch(tracker, 1, 'call_ov|fc_ov', 'survives');
    tracker.onEngineEvent(makeEvent(seq++, { type: 'turn_start', turnIndex: 2 }));
    tracker.onEngineEvent(makeEvent(seq++, { type: 'turn_end', turnIndex: 2, toolResultCount: 0 }));
    expect(
      tracker.evaluateForSettlement({ outcome: 'completed', settled: true, aborted: false })
    ).toEqual({
      action: 'commit',
      proposal: { targetStatus: 'completed', toolName: 'goal_complete', text: 'survives' },
      toolCallId: 'call_ov|fc_ov',
    });
  });

  it.each<{
    readonly name: string;
    readonly expectedReason: 'incomplete_evidence' | 'conflicting_declarations';
    readonly run: (tracker: GoalRunDeclarationTracker) => void;
  }>([
    {
      name: 'declaration and ordinary tool share identical toolCallId even before clean batch 2',
      expectedReason: 'incomplete_evidence',
      run(tracker) {
        tracker.onEngineEvent(makeEvent(1, { type: 'turn_start', turnIndex: 1 }));
        tracker.onEngineEvent(
          makeEvent(2, {
            type: 'tool_call_start',
            toolCallId: 'shared|fc_shared',
            toolName: 'goal_complete',
            args: {},
          })
        );
        tracker.onEngineEvent(
          makeEvent(3, {
            type: 'tool_call_start',
            toolCallId: 'shared|fc_shared',
            toolName: 'plain_a',
            args: {},
          })
        );
        expect(
          tracker.recordBuiltInExecution({
            toolCallId: 'shared|fc_shared',
            toolName: 'goal_complete',
            proposal: { targetStatus: 'completed', toolName: 'goal_complete', text: 'bad' },
          })
        ).toBe(false);
        tracker.onEngineEvent(
          makeEvent(4, {
            type: 'tool_call_end',
            toolCallId: 'shared|fc_shared',
            toolName: 'plain_a',
            isError: false,
            resultText: 'a',
          })
        );
        tracker.onEngineEvent(
          makeEvent(5, {
            type: 'tool_call_end',
            toolCallId: 'shared|fc_shared',
            toolName: 'goal_complete',
            isError: false,
            resultText: 'g',
          })
        );
        tracker.onEngineEvent(makeEvent(6, { type: 'turn_end', turnIndex: 1, toolResultCount: 2 }));
        emitCleanGoalCompleteBatch(tracker, 7, 'call_clean|fc_clean', 'should-not-commit');
      },
    },
    {
      name: 'duplicate declaration with identical toolCallId',
      expectedReason: 'incomplete_evidence',
      run(tracker) {
        tracker.onEngineEvent(makeEvent(1, { type: 'turn_start', turnIndex: 1 }));
        tracker.onEngineEvent(
          makeEvent(2, {
            type: 'tool_call_start',
            toolCallId: 'dup_decl|fc_d',
            toolName: 'goal_complete',
            args: {},
          })
        );
        tracker.onEngineEvent(
          makeEvent(3, {
            type: 'tool_call_start',
            toolCallId: 'dup_decl|fc_d',
            toolName: 'goal_complete',
            args: {},
          })
        );
        tracker.recordBuiltInExecution({
          toolCallId: 'dup_decl|fc_d',
          toolName: 'goal_complete',
          proposal: { targetStatus: 'completed', toolName: 'goal_complete', text: 'd1' },
        });
        tracker.onEngineEvent(
          makeEvent(4, {
            type: 'tool_call_end',
            toolCallId: 'dup_decl|fc_d',
            toolName: 'goal_complete',
            isError: false,
            resultText: 'ok',
          })
        );
        tracker.onEngineEvent(
          makeEvent(5, {
            type: 'tool_call_end',
            toolCallId: 'dup_decl|fc_d',
            toolName: 'goal_complete',
            isError: false,
            resultText: 'ok',
          })
        );
        tracker.onEngineEvent(makeEvent(6, { type: 'turn_end', turnIndex: 1, toolResultCount: 2 }));
      },
    },
    {
      name: 'contradictory declarations in same batch',
      expectedReason: 'conflicting_declarations',
      run(tracker) {
        tracker.onEngineEvent(makeEvent(1, { type: 'turn_start', turnIndex: 1 }));
        tracker.onEngineEvent(
          makeEvent(2, {
            type: 'tool_call_start',
            toolCallId: 'c1|fc_1',
            toolName: 'goal_complete',
            args: {},
          })
        );
        tracker.onEngineEvent(
          makeEvent(3, {
            type: 'tool_call_start',
            toolCallId: 'c2|fc_2',
            toolName: 'goal_blocked',
            args: {},
          })
        );
        tracker.recordBuiltInExecution({
          toolCallId: 'c1|fc_1',
          toolName: 'goal_complete',
          proposal: { targetStatus: 'completed', toolName: 'goal_complete', text: 'done' },
        });
        tracker.recordBuiltInExecution({
          toolCallId: 'c2|fc_2',
          toolName: 'goal_blocked',
          proposal: { targetStatus: 'blocked', toolName: 'goal_blocked', text: 'blocked' },
        });
        tracker.onEngineEvent(
          makeEvent(4, {
            type: 'tool_call_end',
            toolCallId: 'c2|fc_2',
            toolName: 'goal_blocked',
            isError: false,
            resultText: 'ok',
          })
        );
        tracker.onEngineEvent(
          makeEvent(5, {
            type: 'tool_call_end',
            toolCallId: 'c1|fc_1',
            toolName: 'goal_complete',
            isError: false,
            resultText: 'ok',
          })
        );
        tracker.onEngineEvent(makeEvent(6, { type: 'turn_end', turnIndex: 1, toolResultCount: 2 }));
      },
    },
    {
      name: 'unattributable tool_call_start outside turn before clean batch',
      expectedReason: 'incomplete_evidence',
      run(tracker) {
        tracker.onEngineEvent(
          makeEvent(1, {
            type: 'tool_call_start',
            toolCallId: 'stray|fc_stray',
            toolName: 'plain_a',
            args: {},
          })
        );
        emitCleanGoalCompleteBatch(tracker, 2, 'call_clean|fc_clean', 'should-not-commit');
      },
    },
    {
      name: 'cross-batch disorder: nested turn_start without prior turn_end',
      expectedReason: 'incomplete_evidence',
      run(tracker) {
        tracker.onEngineEvent(makeEvent(1, { type: 'turn_start', turnIndex: 1 }));
        emitCleanGoalCompleteBatch(tracker, 2, 'call_clean|fc_clean', 'should-not-commit');
      },
    },
    {
      name: 'missing closure: batch 1 ends with toolResultCount mismatch before clean batch 2',
      expectedReason: 'incomplete_evidence',
      run(tracker) {
        tracker.onEngineEvent(makeEvent(1, { type: 'turn_start', turnIndex: 1 }));
        tracker.onEngineEvent(
          makeEvent(2, {
            type: 'tool_call_start',
            toolCallId: 'c_m|fc_m',
            toolName: 'plain_a',
            args: {},
          })
        );
        tracker.onEngineEvent(
          makeEvent(3, {
            type: 'tool_call_end',
            toolCallId: 'c_m|fc_m',
            toolName: 'plain_a',
            isError: false,
            resultText: 'ok',
          })
        );
        tracker.onEngineEvent(makeEvent(4, { type: 'turn_end', turnIndex: 1, toolResultCount: 0 }));
        emitCleanGoalCompleteBatch(tracker, 5, 'call_clean|fc_clean', 'should-not-commit');
      },
    },
    {
      name: 'missing turn_end at end of run after valid execution',
      expectedReason: 'incomplete_evidence',
      run(tracker) {
        tracker.onEngineEvent(makeEvent(1, { type: 'turn_start', turnIndex: 1 }));
        tracker.onEngineEvent(
          makeEvent(2, {
            type: 'tool_call_start',
            toolCallId: 'c_open|fc_open',
            toolName: 'goal_complete',
            args: {},
          })
        );
        tracker.recordBuiltInExecution({
          toolCallId: 'c_open|fc_open',
          toolName: 'goal_complete',
          proposal: { targetStatus: 'completed', toolName: 'goal_complete', text: 'unclosed' },
        });
        tracker.onEngineEvent(
          makeEvent(3, {
            type: 'tool_call_end',
            toolCallId: 'c_open|fc_open',
            toolName: 'goal_complete',
            isError: false,
            resultText: 'ok',
          })
        );
      },
    },
  ])('conservatively rejects counterexample: $name', ({ expectedReason, run }) => {
    const tracker = makeTracker();
    run(tracker);
    expect(
      tracker.evaluateForSettlement({ outcome: 'completed', settled: true, aborted: false })
    ).toMatchObject({
      action: 'reject',
      reason: expectedReason,
    });
  });
});
