import { describe, expect, it } from 'vitest';
import {
  buildGoalResult,
  cloneAndFreezeGoalResult,
  findGoalResultForLookup,
  MAX_GOAL_RESULT_CLAIM_UTF8_BYTES,
  validateAndScrubGoalCompleteClaim,
  validateGoalCompleteClaimArgs,
  validatePersistedGoalResultRecord,
} from './goalResults.js';
import { readAndValidateGoalsFile } from './goals.js';
import type { GoalResult, RuntimeGoalsFileV2, RuntimeIndexFile, SessionGoal } from './types.js';

const COMPLETED_GOAL: SessionGoal = {
  goalId: 'g-unit-done',
  sessionId: 's-unit-1',
  projectId: 'p-unit-1',
  workspace: '/virtual/unit',
  text: 'Deliver unit result',
  status: 'completed',
  revision: 2,
  createdAt: '2026-12-25T10:00:00.000Z',
  updatedAt: '2026-12-25T10:05:00.000Z',
  completedAt: '2026-12-25T10:05:00.000Z',
  completionSummary: 'All unit deliverables complete',
  resultId: 'res-unit-1',
};

const INDEX_FIXTURE: RuntimeIndexFile = {
  schemaVersion: 1,
  updatedAt: '2026-12-25T10:05:00.000Z',
  sessions: {
    's-unit-1': {
      sessionId: 's-unit-1',
      projectId: 'p-unit-1',
      workspace: '/virtual/unit',
      projectDirKey: 'p-unit-1_000000000000',
      sessionDir: 'projects/p-unit-1_000000000000/sessions',
      sessionFile: 'projects/p-unit-1_000000000000/sessions/s-unit-1.jsonl',
      transcriptCreated: false,
      status: 'idle',
      createdAt: '2026-12-25T10:00:00.000Z',
      updatedAt: '2026-12-25T10:05:00.000Z',
    },
  },
};

describe('[Module Unit] Stage 3.3.2-C goalResults validation, scrubbing, freezing & store integrity', () => {
  it('validates UTF-16 code-unit bounds, array counts, 24 KiB UTF-8 claim limit, and empty optional arrays', () => {
    // Summary-only minimal & explicit empty arrays
    expect(validateGoalCompleteClaimArgs({ summary: 'x' })).toEqual({ summary: 'x' });
    expect(validateGoalCompleteClaimArgs({ summary: 'x', artifacts: [], checks: [] })).toEqual({
      summary: 'x',
      artifacts: [],
      checks: [],
    });

    // Exact UTF-16 boundaries (surrogate pair = 2 UTF-16 code units)
    const exactClaim = validateGoalCompleteClaimArgs({
      summary: '🎯'.repeat(2000),
      artifacts: Array.from({ length: 8 }, (_, idx) => ({
        kind: (['file', 'url', 'note', 'commit', 'other'] as const)[idx % 5] ?? 'other',
        ref: 'r'.repeat(512),
        label: 'l'.repeat(200),
      })),
      checks: Array.from({ length: 8 }, (_, idx) => ({
        name: 'n'.repeat(200),
        outcome: (['passed', 'failed', 'skipped'] as const)[idx % 3] ?? 'passed',
        detail: 'd'.repeat(500),
      })),
    });
    expect(exactClaim.summary.length).toBe(4000);
    expect(exactClaim.artifacts).toHaveLength(8);
    expect(exactClaim.checks).toHaveLength(8);

    // Individual field overflows (UTF-16)
    expect(() => validateGoalCompleteClaimArgs({ summary: `${'🎯'.repeat(2000)}a` })).toThrow();
    expect(() =>
      validateGoalCompleteClaimArgs({
        summary: 'ok',
        artifacts: [{ kind: 'file', ref: 'r'.repeat(513) }],
      })
    ).toThrow();
    expect(() =>
      validateGoalCompleteClaimArgs({
        summary: 'ok',
        artifacts: [{ kind: 'file', ref: 'a', label: 'l'.repeat(201) }],
      })
    ).toThrow();
    expect(() =>
      validateGoalCompleteClaimArgs({
        summary: 'ok',
        artifacts: Array.from({ length: 9 }, () => ({ kind: 'note', ref: 'n' })),
      })
    ).toThrow();
    expect(() =>
      validateGoalCompleteClaimArgs({
        summary: 'ok',
        checks: [{ name: 'n'.repeat(201), outcome: 'passed' }],
      })
    ).toThrow();
    expect(() =>
      validateGoalCompleteClaimArgs({
        summary: 'ok',
        checks: [{ name: 'c', outcome: 'passed', detail: 'd'.repeat(501) }],
      })
    ).toThrow();
    expect(() =>
      validateGoalCompleteClaimArgs({
        summary: 'ok',
        checks: Array.from({ length: 9 }, () => ({ name: 'c', outcome: 'passed' })),
      })
    ).toThrow();

    // Combined 24 KiB UTF-8 byte boundary (each individual field well under its UTF-16 cap)
    const multiByteArtifacts = Array.from({ length: 8 }, () => ({
      kind: 'note' as const,
      ref: '中'.repeat(512), // 1536 UTF-8 bytes
      label: '文'.repeat(200), // 600 UTF-8 bytes
    }));
    const multiByteChecks = Array.from({ length: 8 }, () => ({
      name: '测'.repeat(200), // 600 UTF-8 bytes
      outcome: 'passed' as const,
      detail: '试'.repeat(500), // 1500 UTF-8 bytes
    }));
    const hugeValidFieldsClaim = {
      summary: '摘'.repeat(3000), // 9000 UTF-8 bytes -> total > 24 KiB
      artifacts: multiByteArtifacts,
      checks: multiByteChecks,
    };
    expect(Buffer.byteLength(JSON.stringify(hugeValidFieldsClaim), 'utf8')).toBeGreaterThan(
      MAX_GOAL_RESULT_CLAIM_UTF8_BYTES
    );
    expect(() => validateGoalCompleteClaimArgs(hugeValidFieldsClaim)).toThrow(/24576 UTF-8 bytes/);
  });

  it('rejects null optional properties, coercion shapes, unknown keys, forged system fields, whitespace & NUL before Pi coercion', () => {
    const badInputs: unknown[] = [
      null,
      'string',
      [],
      new Date(),
      {},
      { summary: 123 },
      { summary: '   \n\t ' },
      { summary: 'ok\0bad' },
      { summary: 'ok', resultId: 'forged' },
      { summary: 'ok', goalId: 'forged' },
      { summary: 'ok', revision: 2 },
      { summary: 'ok', provenance: {} },
      { summary: 'ok', verification: { status: 'verified' } },
      { summary: 'ok', artifacts: null },
      { summary: 'ok', checks: null },
      { summary: 'ok', artifacts: { kind: 'file', ref: 'a.ts' } },
      { summary: 'ok', checks: { name: 't', outcome: 'passed' } },
      { summary: 'ok', artifacts: [{ kind: 'file', ref: 'a.ts', label: null }] },
      { summary: 'ok', artifacts: [{ kind: 'FILE', ref: 'a.ts' }] },
      { summary: 'ok', artifacts: [{ kind: 'file', ref: 'a.ts', verified: true }] },
      { summary: 'ok', artifacts: [{ kind: 'file', ref: '   ' }] },
      { summary: 'ok', artifacts: [{ kind: 'file', ref: 'a\0b' }] },
      { summary: 'ok', artifacts: [{ kind: 'file', ref: 'a', label: '   ' }] },
      { summary: 'ok', checks: [{ name: 't', outcome: 'passed', detail: null }] },
      { summary: 'ok', checks: [{ name: 't', outcome: 'PASSED' }] },
      { summary: 'ok', checks: [{ name: 't', outcome: 'passed', extra: 1 }] },
      { summary: 'ok', checks: [{ name: '   ', outcome: 'passed' }] },
      { summary: 'ok', checks: [{ name: 't', outcome: 'passed', detail: 'x\0y' }] },
      // Sparse array
      (() => {
        const sparse: unknown[] = [];
        sparse.length = 1;
        return { summary: 'ok', artifacts: sparse };
      })(),
    ];

    for (const bad of badInputs) {
      expect(() => validateGoalCompleteClaimArgs(bad)).toThrow();
    }
  });

  it('recursively scrubs all free-text fields without touching closed enums, enforces post-scrub limits, and never echoes secrets', () => {
    const secrets = () => ['k12', 'url']; // Note: 'url' matches artifact.kind enum! Must NOT corrupt enum.
    const clean = validateAndScrubGoalCompleteClaim(
      {
        summary: 'Summary with k12 token',
        artifacts: [{ kind: 'url', ref: 'https://example.com/?t=k12', label: 'link k12' }],
        checks: [{ name: 'check k12', outcome: 'passed', detail: 'detail k12' }],
      },
      secrets
    );

    expect(clean).toEqual({
      summary: 'Summary with [REDACTED] token',
      artifacts: [
        {
          kind: 'url',
          ref: 'https://example.com/?t=[REDACTED]',
          label: 'link [REDACTED]',
        },
      ],
      checks: [
        {
          name: 'check [REDACTED]',
          outcome: 'passed',
          detail: 'detail [REDACTED]',
        },
      ],
    });

    // Post-scrub field expansion (> 200 UTF-16 on artifact.label) rejects cleanly without echoing secret
    let errLabel: unknown;
    try {
      validateAndScrubGoalCompleteClaim(
        {
          summary: 'ok',
          artifacts: [{ kind: 'file', ref: 'f.ts', label: 'k12'.repeat(21) }], // 63 -> 210 > 200
        },
        secrets
      );
    } catch (error) {
      errLabel = error;
    }
    expect(errLabel).toBeInstanceOf(Error);
    expect((errLabel as Error).message).toContain('artifacts[0].label');
    expect((errLabel as Error).message).not.toContain('k12');

    // Post-scrub 24 KiB UTF-8 total expansion rejects cleanly
    // Create claim under 24 KiB raw, where expanding 'k12' (3B) -> '[REDACTED]' (10B) pushes total > 24 KiB
    const baseClaim = {
      summary: `${'k12'.repeat(400)}${'a'.repeat(2800)}`, // 4000 raw -> post-scrub: invalid summary OR test via checks/artifacts
    };
    expect(() => validateAndScrubGoalCompleteClaim(baseClaim, secrets)).toThrow(/summary/);

    const multiFieldScrubExpansion = {
      summary: 'a'.repeat(4000),
      artifacts: Array.from({ length: 8 }, () => ({
        kind: 'note' as const,
        ref: 'r'.repeat(480),
        label: 'k12'.repeat(20), // 60 -> 200 (fits field cap)
      })),
      checks: Array.from({ length: 8 }, () => ({
        name: 'k12'.repeat(20), // 60 -> 200 (fits field cap)
        outcome: 'passed' as const,
        detail: `${'k12'.repeat(40)}${'z'.repeat(100)}`, // 220 -> 500 (fits field cap)
      })),
    };
    expect(() =>
      validateAndScrubGoalCompleteClaim(multiFieldScrubExpansion, secrets)
    ).not.toThrow();

    // Push combined UTF-8 bytes past 24576 via 3-byte UTF-8 chars + secret expansion while keeping every field <= its UTF-16 cap
    const exactBytesExpansion = {
      summary: '中'.repeat(4000), // 12000 UTF-8 bytes
      artifacts: Array.from({ length: 6 }, () => ({
        kind: 'note' as const,
        ref: '文'.repeat(512), // 1536 UTF-8 bytes * 6 = 9216 bytes
        label: 'k12'.repeat(20), // 60 raw -> 200 scrubbed (* 6 = 1200 bytes)
      })),
      checks: Array.from({ length: 4 }, () => ({
        name: '测'.repeat(200), // 600 UTF-8 bytes * 4 = 2400 bytes -> raw <= 24576, scrubbed > 24576
        outcome: 'passed' as const,
      })),
    };
    // Raw size is <= 24576 (check exact raw byte count first)
    const rawBytes = Buffer.byteLength(JSON.stringify(exactBytesExpansion), 'utf8');
    expect(rawBytes).toBeLessThanOrEqual(MAX_GOAL_RESULT_CLAIM_UTF8_BYTES);
    expect(() => validateAndScrubGoalCompleteClaim(exactBytesExpansion, secrets)).toThrow(
      /after sanitization exceeds 24576 UTF-8 bytes/
    );
  });

  it('deep-freezes GoalResult and enforces strict lookup isolation', () => {
    const claim = validateAndScrubGoalCompleteClaim({
      summary: 'All done',
      artifacts: [{ kind: 'file', ref: 'src/a.ts', label: 'A' }],
      checks: [{ name: 'vitest', outcome: 'passed', detail: 'ok' }],
    });
    const built = buildGoalResult({
      resultId: 'res-unit-1',
      goal: COMPLETED_GOAL,
      nextRevision: 2,
      claim,
      runId: 'run-1',
      deliveryId: 'del-1',
      toolCallId: 'call_1|fc_1',
      recordedAt: COMPLETED_GOAL.completedAt ?? '',
    });

    const v2File: RuntimeGoalsFileV2 = {
      schemaVersion: 2,
      updatedAt: '2026-12-25T10:05:00.000Z',
      sessions: { 's-unit-1': [COMPLETED_GOAL] },
      results: { 'res-unit-1': built },
    };

    const byGoal = findGoalResultForLookup({
      goalsFile: v2File,
      projectId: 'p-unit-1',
      sessionId: 's-unit-1',
      goalId: 'g-unit-done',
    });
    const byResult = findGoalResultForLookup({
      goalsFile: v2File,
      projectId: 'p-unit-1',
      sessionId: 's-unit-1',
      resultId: 'res-unit-1',
    });
    expect(byGoal).toEqual(built);
    expect(byResult).toEqual(built);
    expect(byGoal).not.toBe(byResult);

    // Deep freeze at every level
    expect(Object.isFrozen(byGoal)).toBe(true);
    expect(Object.isFrozen(byGoal?.claim)).toBe(true);
    expect(Object.isFrozen(byGoal?.claim.artifacts)).toBe(true);
    expect(Object.isFrozen(byGoal?.claim.artifacts?.[0])).toBe(true);
    expect(Object.isFrozen(byGoal?.claim.checks)).toBe(true);
    expect(Object.isFrozen(byGoal?.claim.checks?.[0])).toBe(true);
    expect(Object.isFrozen(byGoal?.provenance)).toBe(true);
    expect(Object.isFrozen(byGoal?.verification)).toBe(true);

    // Mismatched or cross-session lookups return undefined (no fallback to latest)
    expect(
      findGoalResultForLookup({
        goalsFile: v2File,
        projectId: 'p-unit-1',
        sessionId: 's-unit-1',
        goalId: 'g-other',
        resultId: 'res-unit-1',
      })
    ).toBeUndefined();
    expect(
      findGoalResultForLookup({
        goalsFile: v2File,
        projectId: 'p-unit-1',
        sessionId: 's-other',
        resultId: 'res-unit-1',
      })
    ).toBeUndefined();

    // Cloned freeze produces independent instances
    const cloned = cloneAndFreezeGoalResult(built as GoalResult);
    expect(cloned).toEqual(built);
    expect(cloned).not.toBe(built);
  });

  it('rejects corrupt v1/v2 result-goal integrity variants without modifying state', () => {
    const validClaim = validateAndScrubGoalCompleteClaim({
      summary: COMPLETED_GOAL.completionSummary ?? '',
    });
    const validResult = buildGoalResult({
      resultId: 'res-unit-1',
      goal: COMPLETED_GOAL,
      nextRevision: 2,
      claim: validClaim,
      runId: 'run-1',
      deliveryId: 'del-1',
      toolCallId: 'call_1',
      recordedAt: COMPLETED_GOAL.completedAt ?? '',
    });

    const goalsById = new Map<string, SessionGoal>([[COMPLETED_GOAL.goalId, COMPLETED_GOAL]]);

    // 1. Key / ID mismatch
    expect(() =>
      validatePersistedGoalResultRecord({
        resultIdKey: 'res-other',
        value: validResult,
        goalsById,
        indexSnapshot: INDEX_FIXTURE,
      })
    ).toThrow(/does not match map key/);

    // 2. Orphan goalId
    expect(() =>
      validatePersistedGoalResultRecord({
        resultIdKey: 'res-unit-1',
        value: { ...validResult, goalId: 'g-missing' },
        goalsById,
        indexSnapshot: INDEX_FIXTURE,
      })
    ).toThrow(/missing goal/);

    // 3. Revision mismatch
    expect(() =>
      validatePersistedGoalResultRecord({
        resultIdKey: 'res-unit-1',
        value: { ...validResult, goalRevision: 3 },
        goalsById,
        indexSnapshot: INDEX_FIXTURE,
      })
    ).toThrow(/goalRevision/);

    // 4. recordedAt mismatch
    expect(() =>
      validatePersistedGoalResultRecord({
        resultIdKey: 'res-unit-1',
        value: {
          ...validResult,
          provenance: { ...validResult.provenance, recordedAt: '2026-12-25T10:06:00.000Z' },
        },
        goalsById,
        indexSnapshot: INDEX_FIXTURE,
      })
    ).toThrow(/recordedAt/);

    // 5. summary mismatch
    expect(() =>
      validatePersistedGoalResultRecord({
        resultIdKey: 'res-unit-1',
        value: { ...validResult, claim: { summary: 'tampered' } },
        goalsById,
        indexSnapshot: INDEX_FIXTURE,
      })
    ).toThrow(/completionSummary/);

    // 6. verification status invalid
    expect(() =>
      validatePersistedGoalResultRecord({
        resultIdKey: 'res-unit-1',
        value: { ...validResult, verification: { status: 'verified' } },
        goalsById,
        indexSnapshot: INDEX_FIXTURE,
      })
    ).toThrow(/verification status/);

    // Also verify readAndValidateGoalsFile returns v1 empty when absent
    expect(readAndValidateGoalsFile('/nonexistent-goals-dir', INDEX_FIXTURE).schemaVersion).toBe(1);
  });
});
