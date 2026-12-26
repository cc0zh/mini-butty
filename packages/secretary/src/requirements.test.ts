import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PersistedSessionSummary } from '@mini-butty/runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { SecretaryError } from './errors.js';
import {
  assertWorkerVersionAndTurnObservation,
  computeAppendedRequirement,
  computeReplacedRequirement,
  deriveVerificationStatus,
  getWorkerEffectiveRequirement,
  getWorkerLifecycleStatus,
  getWorkerOriginalRequirement,
  getWorkerRequirementHistory,
  getWorkerRequirementVersion,
  toTurnObservedSnapshot,
} from './requirements.js';
import { SerializedSecretaryStore } from './storage.js';
import type {
  PersistedManagedWorkerRecord,
  PersistedWorkerStageRecord,
  SecretaryWorkerSummary,
} from './types.js';
import { buildBoundedWorkIndexWithIncluded, sortWorkerSummaries } from './workIndex.js';

function makeRuntimeSummary(
  overrides: Partial<PersistedSessionSummary> = {}
): PersistedSessionSummary {
  return {
    sessionId: 'w-1',
    projectId: 'p-1',
    workspace: '/virtual/ws',
    status: 'idle',
    transcriptCreated: true,
    isLoaded: false,
    phase: 'unloaded',
    isBusy: false,
    queueLength: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeStage(
  overrides: Partial<PersistedWorkerStageRecord> = {}
): PersistedWorkerStageRecord {
  return {
    stageVersion: 1,
    requirementVersion: 1,
    stageKind: 'delegate',
    deliveryId: 'del-1',
    executionId: 'exec-1',
    runId: 'run-1',
    originalUserRequest: '调研杭州岗位',
    taskBrief: '调研杭州 Java 岗位',
    acceptedAt: '2026-01-01T00:00:00.000Z',
    settlement: 'settled',
    executed: true,
    outcome: 'completed',
    assistantEntryIds: ['entry-1'],
    entryAssociation: 'associated',
    toolFailures: [],
    settledAt: '2026-01-01T00:01:00.000Z',
    ...overrides,
  };
}

function makeWorker(
  overrides: Partial<PersistedManagedWorkerRecord> = {}
): PersistedManagedWorkerRecord {
  const stage = makeStage();
  return {
    sessionId: 'w-1',
    assignmentSeq: 1,
    title: '杭州Java后端🚀',
    capabilityProfileRef: 'analyst',
    goalMode: 'none',
    lifecycleStatus: 'active',
    requirementVersion: 1,
    originalRequirement: '调研杭州 Java 岗位',
    originalUserRequest: '调研杭州岗位',
    effectiveRequirement: '调研杭州 Java 岗位',
    deferredExecution: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
    currentStageVersion: 1,
    stages: [stage],
    ...overrides,
  };
}

describe('[Module Unit] M4.3 requirements, stale-ref guards, M4.2 compat storage, and workIndex', () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves existing constraints on append and validates non-empty replace', () => {
    const base = '杭州 Java 后端，薪资 25k+，3年经验';
    const v2 = computeAppendedRequirement(base, '  双休且不接受外包  ');
    expect(v2).toBe('杭州 Java 后端，薪资 25k+，3年经验\n[追加约束] 双休且不接受外包');
    const v3 = computeAppendedRequirement(v2, '优先大厂🚀');
    expect(v3).toContain('薪资 25k+');
    expect(v3).toContain('双休且不接受外包');
    expect(v3).toContain('优先大厂🚀');

    expect(computeReplacedRequirement('  杭州 Java 后端，薪资 30k+  ')).toBe(
      '杭州 Java 后端，薪资 30k+'
    );
    expect(() => computeReplacedRequirement('   \n\t ')).toThrowError(SecretaryError);
  });

  it('derives verification status across stale_requirement, paused, cancelled, empty, failed, and available', () => {
    const settledStage = makeStage();
    const baseWorker = makeWorker({ stages: [settledStage] });

    expect(deriveVerificationStatus(baseWorker, settledStage, makeRuntimeSummary())).toBe(
      'available_assistant_output'
    );

    // Immediately invalidates when requirementVersion advances before new stage settles
    const revisedWorker = makeWorker({ requirementVersion: 2, stages: [settledStage] });
    expect(deriveVerificationStatus(revisedWorker, settledStage, makeRuntimeSummary())).toBe(
      'stale_requirement'
    );

    // Paused with deferredExecution
    const pausedDeferred = makeWorker({
      lifecycleStatus: 'paused',
      deferredExecution: true,
      stages: [settledStage],
    });
    expect(deriveVerificationStatus(pausedDeferred, settledStage, makeRuntimeSummary())).toBe(
      'paused'
    );

    // Cancelled always yields cancelled even if stage had completed earlier
    const cancelled = makeWorker({ lifecycleStatus: 'cancelled', stages: [settledStage] });
    expect(deriveVerificationStatus(cancelled, settledStage, makeRuntimeSummary())).toBe(
      'cancelled'
    );

    // Empty reply yields unverified_no_result
    const emptyStage = makeStage({ assistantEntryIds: [], entryAssociation: 'none' });
    expect(
      deriveVerificationStatus(
        makeWorker({ stages: [emptyStage] }),
        emptyStage,
        makeRuntimeSummary()
      )
    ).toBe('unverified_no_result');
  });

  it('enforces turn-observation, drift, and version guards against delayed/unseen references', () => {
    const w1 = makeWorker({
      sessionId: 'w-1',
      requirementVersion: 2,
      currentStageVersion: 3,
      lifecycleStatus: 'active',
    });
    const observed = new Map([['w-1', toTurnObservedSnapshot(w1)]]);

    // Passes when observed and versions match
    expect(() =>
      assertWorkerVersionAndTurnObservation({
        worker: w1,
        observedInTurn: observed,
        requireTurnObservation: true,
        expectedRequirementVersion: 2,
        expectedStageVersion: 3,
      })
    ).not.toThrow();

    // Rejects valid owned worker NOT observed in current turn
    const wUnseen = makeWorker({ sessionId: 'w-unseen' });
    expect(() =>
      assertWorkerVersionAndTurnObservation({
        worker: wUnseen,
        observedInTurn: observed,
        requireTurnObservation: true,
      })
    ).toThrowError(SecretaryError);
    try {
      assertWorkerVersionAndTurnObservation({
        worker: wUnseen,
        observedInTurn: observed,
        requireTurnObservation: true,
      });
    } catch (err) {
      expect((err as SecretaryError).code).toBe('STALE_REFERENCE');
    }

    // Rejects version mismatches
    try {
      assertWorkerVersionAndTurnObservation({
        worker: w1,
        observedInTurn: observed,
        requireTurnObservation: true,
        expectedRequirementVersion: 1,
      });
      throw new Error('Expected REQUIREMENT_CONFLICT');
    } catch (err) {
      expect((err as SecretaryError).code).toBe('REQUIREMENT_CONFLICT');
    }

    try {
      assertWorkerVersionAndTurnObservation({
        worker: w1,
        observedInTurn: observed,
        requireTurnObservation: true,
        expectedStageVersion: 2,
      });
    } catch (err) {
      expect((err as SecretaryError).code).toBe('STAGE_CONFLICT');
    }

    // Rejects when live state drifted after turn observation even without explicit version params
    const wDrifted = makeWorker({
      sessionId: 'w-1',
      requirementVersion: 3,
      currentStageVersion: 3,
      lifecycleStatus: 'active',
    });
    try {
      assertWorkerVersionAndTurnObservation({
        worker: wDrifted,
        observedInTurn: observed,
        requireTurnObservation: true,
      });
      throw new Error('Expected STALE_REFERENCE');
    } catch (err) {
      expect((err as SecretaryError).code).toBe('STALE_REFERENCE');
    }
  });

  it('opens valid M4.2 secretary.json cleanly and rejects corrupt M4.3 fields', () => {
    const root = mkdtempSync(join(tmpdir(), 'mb-sec-m42-compat-'));
    tempRoots.push(root);
    const dataDir = join(root, 'sec');
    mkdirSync(dataDir, { recursive: true });

    // Pure M4.2 store without any M4.3 fields
    const legacyStore = {
      schemaVersion: 1,
      secretarySessionId: 'sec-legacy',
      projectId: 'proj-legacy',
      workspace: '/virtual/legacy',
      nextAssignmentSeq: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      workers: {
        'wrk-legacy': {
          sessionId: 'wrk-legacy',
          assignmentSeq: 1,
          title: 'LegacyTask',
          capabilityProfileRef: 'simple',
          goalMode: 'none',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          currentStageVersion: 1,
          stages: [
            {
              stageVersion: 1,
              deliveryId: 'd-leg-1',
              originalUserRequest: 'legacy user prompt',
              taskBrief: 'legacy task brief',
              acceptedAt: '2026-01-01T00:00:00.000Z',
              settlement: 'settled',
              executed: true,
              outcome: 'completed',
              assistantEntryIds: ['e1'],
              entryAssociation: 'associated',
              toolFailures: [],
            },
          ],
        },
      },
    };
    writeFileSync(join(dataDir, 'secretary.json'), JSON.stringify(legacyStore), 'utf8');

    const store = SerializedSecretaryStore.openExisting(dataDir);
    const w = store.getSnapshot().workers['wrk-legacy'];
    expect(w).toBeDefined();
    if (!w) throw new Error('missing legacy worker');
    expect(getWorkerLifecycleStatus(w)).toBe('active');
    expect(getWorkerRequirementVersion(w)).toBe(1);
    expect(getWorkerOriginalRequirement(w)).toBe('legacy task brief');
    expect(getWorkerEffectiveRequirement(w)).toBe('legacy task brief');
    expect(getWorkerRequirementHistory(w)).toHaveLength(1);
    store.close();

    // Corrupt focusedSessionId pointing to cancelled worker is rejected
    const corrupt = {
      ...legacyStore,
      focusedSessionId: 'wrk-legacy',
      workers: {
        'wrk-legacy': {
          ...legacyStore.workers['wrk-legacy'],
          lifecycleStatus: 'cancelled',
        },
      },
    };
    writeFileSync(join(dataDir, 'secretary.json'), JSON.stringify(corrupt), 'utf8');
    expect(() => SerializedSecretaryStore.openExisting(dataDir)).toThrowError(SecretaryError);
  });

  it('distinguishes assignment_asc, recent_completed, and priority in workIndex & list sorting', () => {
    const makeSummary = (
      seq: number,
      opts: Partial<SecretaryWorkerSummary> = {}
    ): SecretaryWorkerSummary => ({
      sessionId: `s-${seq}`,
      assignmentSeq: seq,
      title: `Work-${seq}`,
      capabilityProfileRef: 'p',
      profileAuthorized: true,
      lifecycleStatus: 'active',
      isFocused: false,
      isLastCompleted: false,
      requirementVersion: 1,
      originalRequirement: `orig-${seq}`,
      effectiveRequirement: `curr-${seq}`,
      deferredExecution: false,
      stageVersion: 1,
      originalUserRequest: `user-${seq}`,
      taskBrief: `curr-${seq}`,
      goalMode: 'none',
      queuedCount: 0,
      queuedDeliveryIds: [],
      settlement: 'settled',
      toolFailures: [],
      verificationStatus: 'available_assistant_output',
      resultAvailable: true,
      assistantEntryIds: ['e1'],
      runtimeStatus: makeRuntimeSummary({ sessionId: `s-${seq}` }),
      lastSettledAt: `2026-01-01T00:0${seq}:00.000Z`,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      ...opts,
    });

    const w1 = makeSummary(1, { isFocused: true, lastSettledAt: '2026-01-01T00:01:00.000Z' });
    const w2 = makeSummary(2, {
      lifecycleStatus: 'cancelled',
      resultAvailable: false,
      verificationStatus: 'cancelled',
      lastSettledAt: '2026-01-01T00:02:00.000Z',
    });
    const w3 = makeSummary(3, { isLastCompleted: true, lastSettledAt: '2026-01-01T00:05:00.000Z' });

    expect(sortWorkerSummaries([w3, w2, w1], 'assignment_asc').map((w) => w.assignmentSeq)).toEqual(
      [1, 2, 3]
    );
    expect(
      sortWorkerSummaries([w1, w2, w3], 'recent_completed').map((w) => w.assignmentSeq)
    ).toEqual([3, 2, 1]);
    expect(sortWorkerSummaries([w2, w3, w1], 'priority').map((w) => w.assignmentSeq)).toEqual([
      1, 3, 2,
    ]);

    const { item, includedWorkers } = buildBoundedWorkIndexWithIncluded({
      workers: [w1, w2, w3],
      availableProfileRefs: ['p'],
      focusedSessionId: 's-1',
      lastCompletedSessionId: 's-3',
    });
    expect(includedWorkers.map((w) => w.sessionId)).toEqual(['s-1', 's-3', 's-2']);
    expect(item.content).toContain('Explicit user focus: [#1]');
    expect(item.content).toContain('Recently completed: [#3]');
    expect(item.content).toContain('[FOCUSED]');
    expect(item.content).toContain('[LAST_COMPLETED]');
  });
});
