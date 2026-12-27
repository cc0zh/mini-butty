import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecutionHostSession } from '@mini-butty/engine';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuntimeError } from '../errors.js';
import type { RuntimeEventPayload } from '../events.js';
import {
  type ActiveRunHandle,
  createDeferredSignal,
  type SessionLifecycleState,
} from '../lifecycle.js';
import { buildInterruptionInfo } from '../reconcile.js';
import {
  computeProjectDirKey,
  getExpectedProjectSessionsRelativeDir,
  SerializedIndexStore,
} from '../storage.js';
import type { PersistedSessionRecord, RuntimeHostSessionOptions, SessionGoal } from '../types.js';
import { SessionDeliveryQueue } from './deliveryQueue.js';
import { SessionExecutionRunner } from './executionRunner.js';
import { GoalContinuationController } from './goalContinuation.js';
import { SessionHostManager } from './hostManager.js';
import { SessionLifecycleRecoveryController } from './lifecycleRecovery.js';

function createMockHost(granted: readonly string[]): ExecutionHostSession & {
  readonly revokedTools: string[];
  readonly visibilityChanges: Array<{ readonly toolName: string; readonly visible: boolean }>;
  revokedAllCount: number;
  abortCount: number;
  disposeCount: number;
} {
  const grantedSet = new Set(granted);
  const visibleSet = new Set(granted);
  const revokedTools: string[] = [];
  const visibilityChanges: Array<{ readonly toolName: string; readonly visible: boolean }> = [];
  let revokedAllCount = 0;
  let abortCount = 0;
  let disposeCount = 0;

  return {
    get isDisposed() {
      return disposeCount > 0;
    },
    assembledTools: [...granted],
    startupMetrics: { totalMs: 1, sessionCreateMs: 1, toolSetupMs: 0 },
    persistenceInfo: { mode: 'create', sessionDir: '/tmp/mock', sessionFile: undefined },
    getGrantedTools: () => [...grantedSet],
    getVisibleTools: () => [...visibleSet],
    isToolGranted: (name: string) => grantedSet.has(name),
    revokeTool: (name: string) => {
      revokedTools.push(name);
      const existed = grantedSet.delete(name);
      visibleSet.delete(name);
      return existed;
    },
    revokeAllTools: () => {
      revokedAllCount += 1;
      grantedSet.clear();
      visibleSet.clear();
    },
    setToolVisibility: (toolName: string, visible: boolean) => {
      visibilityChanges.push({ toolName, visible });
      if (visible && grantedSet.has(toolName)) {
        visibleSet.add(toolName);
      } else {
        visibleSet.delete(toolName);
      }
    },
    getContextUsage: () => ({ tokens: 0, contextWindow: 1000, percent: 0 }),
    getMessages: () => [],
    prompt: vi.fn(),
    continueInternal: vi.fn(),
    compact: vi.fn(),
    abort: vi.fn(async () => {
      abortCount += 1;
    }),
    dispose: vi.fn(async () => {
      disposeCount += 1;
      return { cleanupErrors: [] };
    }),
    revokedTools,
    visibilityChanges,
    get revokedAllCount() {
      return revokedAllCount;
    },
    get abortCount() {
      return abortCount;
    },
    get disposeCount() {
      return disposeCount;
    },
  } as unknown as ExecutionHostSession & {
    readonly revokedTools: string[];
    readonly visibilityChanges: Array<{ readonly toolName: string; readonly visible: boolean }>;
    revokedAllCount: number;
    abortCount: number;
    disposeCount: number;
  };
}

const DUMMY_HOST_OPTIONS: RuntimeHostSessionOptions = {
  project: { projectId: 'proj-1', workspace: '/virtual/ws' },
  magpie: {
    baseUrl: 'http://127.0.0.1:1/v1',
    api: 'openai-completions',
    modelId: 'mock-model',
    apiKey: 'dummy-key',
  },
};

function makeSessionRecord(overrides?: Partial<PersistedSessionRecord>): PersistedSessionRecord {
  const now = '2026-12-26T00:00:00.000Z';
  const projectDirKey = computeProjectDirKey('proj-1');
  const sessionDir = getExpectedProjectSessionsRelativeDir(projectDirKey);
  return {
    sessionId: 'sess-1',
    projectId: 'proj-1',
    workspace: '/virtual/ws',
    projectDirKey,
    sessionDir,
    sessionFile: `${sessionDir}/sess-1.jsonl`,
    transcriptCreated: false,
    status: 'idle',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('[Controller Unit] SessionHostManager monotonic revocation', () => {
  it('propagates revokeTool and revokeAllTools to active host and resolving.candidateHost, and reapplies on rebuilt host', () => {
    const activeHost = createMockHost(['read_file', 'goal_complete', 'web_search']);
    const candidateHost = createMockHost(['read_file', 'goal_complete', 'web_search']);
    const onDeclarationChannelRevoked = vi.fn();
    let phase: SessionLifecycleState['phase'] = 'resolving';

    const manager = new SessionHostManager({
      sessionId: 'sess-1',
      hostSession: activeHost,
      hostOptions: DUMMY_HOST_OPTIONS,
      goalTools: new Set(['goal_complete']),
      goalToolGuard: {},
      enabledDeclarationTools: new Set(['goal_complete']),
      goalDeclarationSink: {},
      getPhase: () => phase,
      getResolvingCandidateHost: () => (phase === 'resolving' ? candidateHost : undefined),
      getActiveGoal: () => undefined,
      onDeclarationChannelRevoked,
    });

    expect(manager.revokeTool('read_file')).toBe(true);
    expect(manager.revokeTool('read_file')).toBe(false);
    expect(activeHost.revokedTools).toEqual(['read_file']);
    expect(candidateHost.revokedTools).toEqual(['read_file']);
    expect(onDeclarationChannelRevoked).not.toHaveBeenCalled();

    expect(manager.revokeTool('goal_complete')).toBe(true);
    expect(activeHost.revokedTools).toEqual(['read_file', 'goal_complete']);
    expect(candidateHost.revokedTools).toEqual(['read_file', 'goal_complete']);
    expect(onDeclarationChannelRevoked).toHaveBeenCalledTimes(1);

    // Syncing revocations onto a freshly rebuilt host must permanently revoke read_file and goal_complete
    const rebuiltHost = createMockHost(['read_file', 'goal_complete', 'web_search']);
    manager.syncHostPermanentRevocations(rebuiltHost);
    expect(rebuiltHost.getGrantedTools()).toEqual(['web_search']);

    // revokeAllTools clears remaining grants across both active and candidate hosts
    manager.revokeAllTools();
    expect(manager.getGrantedTools()).toEqual([]);
    expect(activeHost.revokedAllCount).toBe(1);
    expect(candidateHost.revokedAllCount).toBe(1);
    expect(onDeclarationChannelRevoked).toHaveBeenCalledTimes(2);

    const rebuiltAfterAll = createMockHost(['read_file', 'web_search']);
    manager.syncHostPermanentRevocations(rebuiltAfterAll);
    expect(rebuiltAfterAll.revokedAllCount).toBe(1);
    expect(rebuiltAfterAll.getGrantedTools()).toEqual([]);

    // Once unloaded, revokeTool is a no-op
    phase = 'unloaded';
    expect(manager.getGrantedTools()).toEqual([]);
    expect(manager.revokeTool('web_search')).toBe(false);
  });
});

describe('[Controller Unit] SessionDeliveryQueue user preemption & FIFO', () => {
  it('preempts queued host_background items when user input arrives and preserves deduplication', async () => {
    const host = createMockHost([]);
    const activeHandle: ActiveRunHandle = {
      executionId: 'exec-active',
      runId: 'run-active',
      deliveryId: 'del-active',
      kind: 'prompt',
      origin: 'user',
      startedAt: new Date().toISOString(),
      hostInstance: host,
      abortController: new AbortController(),
      executionStage: 'in_host',
      done: createDeferredSignal<void>(),
    };
    const state: SessionLifecycleState = { phase: 'running', active: activeHandle };
    const emitted: RuntimeEventPayload[] = [];
    const onUserDeliveryAccepted = vi.fn();

    const queue = new SessionDeliveryQueue({
      sessionId: 'sess-1',
      projectId: 'proj-1',
      queueConfig: { busyPolicy: 'queue', maxQueueSize: 1 },
      assertUsableForMutation: () => undefined,
      isRuntimeClosed: () => false,
      getLifecycleState: () => state,
      isBusy: () => true,
      emit: (payload) => emitted.push(payload),
      getActiveDispatchAutoContinuation: () => ({ depth: undefined, noProgressCorrection: false }),
      onUserDeliveryAccepted,
      matchesContinuationTarget: () => false,
      dispatchPromptItem: vi.fn(),
    });

    // Queue a host_background turn (fills maxQueueSize=1)
    const bgReceipt = queue.acceptDeliveryInternal(
      { kind: 'host_background' },
      { deliveryId: 'bg-1' }
    );
    expect(bgReceipt.initialStatus).toBe('queued');
    expect(queue.queueLength).toBe(1);

    // User delivery preempts queued host_background so maxQueueSize=1 still accepts the user turn
    const userReceipt = queue.acceptDelivery('hello user', { deliveryId: 'user-1' });
    expect(userReceipt.initialStatus).toBe('queued');
    expect(queue.queueLength).toBe(1);
    expect(onUserDeliveryAccepted).toHaveBeenCalledTimes(1);

    const bgResult = await bgReceipt.result;
    expect(bgResult.executed).toBe(false);
    if (!bgResult.executed) {
      expect(bgResult.cancellationReason).toBe('user_preempted');
    }

    // Duplicate deliveryId returns deduplicated receipt without adding to queue
    const dedup = queue.acceptDelivery('hello user', { deliveryId: 'user-1' });
    expect(dedup.deduplicated).toBe(true);
    expect(queue.queueLength).toBe(1);

    // Withdrawing queued user delivery settles it as delivery_withdrawn
    const withdraw = queue.withdrawDelivery('user-1');
    expect(withdraw.withdrawn).toBe(true);
    expect(queue.queueLength).toBe(0);
    const userResult = await userReceipt.result;
    expect(userResult.executed).toBe(false);
    if (!userResult.executed) {
      expect(userResult.cancellationReason).toBe('delivery_withdrawn');
    }
  });
});

describe('[Controller Unit] GoalContinuationController bounds & goal-revision isolation', () => {
  it('enforces exact (goalId, revision) validity and scrubs/bounds requestExternalWait before hiding declaration tools', () => {
    const host = createMockHost(['goal_complete', 'goal_blocked']);
    const boundGoal: SessionGoal = {
      goalId: 'g-1',
      sessionId: 'sess-1',
      projectId: 'proj-1',
      workspace: '/virtual/ws',
      text: 'finish task',
      status: 'active',
      revision: 2,
      createdAt: '2026-12-26T00:00:00.000Z',
      updatedAt: '2026-12-26T00:00:00.000Z',
    };
    let currentGoal: SessionGoal | undefined = boundGoal;
    const active: ActiveRunHandle = {
      executionId: 'exec-1',
      runId: 'run-1',
      deliveryId: 'del-1',
      kind: 'prompt',
      origin: 'user',
      startedAt: '2026-12-26T00:00:00.000Z',
      hostInstance: host,
      abortController: new AbortController(),
      executionStage: 'in_host',
      goalBound: true,
      boundGoal,
      goalInvalidated: false,
      done: createDeferredSignal<void>(),
    };
    const state: SessionLifecycleState = { phase: 'running', active };

    const controller = new GoalContinuationController({
      sessionId: 'sess-1',
      projectId: 'proj-1',
      hostOptions: {
        ...DUMMY_HOST_OPTIONS,
        redaction: { secretValues: ['SUPER_SECRET_TOKEN_XYZ'] },
      },
      goalTools: new Set(['goal_complete', 'goal_blocked']),
      enabledDeclarationTools: new Set(['goal_complete', 'goal_blocked']),
      autoContinuationConfig: { enabled: false, maxConsecutiveRuns: 5, maxToolCallsPerRun: 5 },
      assertUsableForMutation: () => undefined,
      getLifecycleState: () => state,
      getSessionStatus: () => 'in_flight',
      getAbortEpoch: () => 0,
      isEventsClosed: () => false,
      isRuntimeClosed: () => false,
      getQueueLength: () => 0,
      getActiveGoal: () => currentGoal,
      getGoalById: (id) => (id === currentGoal?.goalId ? currentGoal : undefined),
      pauseGoalIfMatch: async () => ({ status: 'skipped', reason: 'goal_not_found' }),
      isDeclarationChannelAvailable: () => true,
      syncHostGoalToolsVisibility: (h, visible) => {
        h.setToolVisibility('goal_complete', visible);
        h.setToolVisibility('goal_blocked', visible);
      },
      getCurrentHostSession: () => host,
      emit: () => undefined,
      acceptContinuationDelivery: () => {
        throw new Error('not expected');
      },
    });

    // Exact (goalId, revision) check passes when matching, fails on revision bump
    expect(controller.isGoalToolValidForRun('goal_complete', 'run-1')).toBe(true);
    expect(controller.isGoalToolValidForRun('goal_complete', 'other-run')).toBe(false);
    currentGoal = { ...boundGoal, revision: 3 };
    expect(controller.isGoalToolValidForRun('goal_complete', 'run-1')).toBe(false);
    currentGoal = boundGoal;

    // Oversized reason (> 4000 chars) rejected BEFORE hiding declaration tools
    const oversized = controller.requestExternalWait({
      toolCallId: 'tc-1',
      reason: 'a'.repeat(4001),
    });
    expect(oversized).toEqual({ accepted: false, reason: 'invalid_reason' });
    expect(host.getVisibleTools()).toContain('goal_complete');

    // Valid reason scrubs secrets and hides enabled declaration tools
    const ok = controller.requestExternalWait({
      toolCallId: 'tc-2',
      reason: 'waiting on SUPER_SECRET_TOKEN_XYZ approval',
    });
    expect(ok).toEqual({ accepted: true });
    expect(active.externalWaitReason).not.toContain('SUPER_SECRET_TOKEN_XYZ');
    expect(host.getVisibleTools()).not.toContain('goal_complete');
    expect(host.getVisibleTools()).not.toContain('goal_blocked');
  });
});

describe('[Controller Unit] SessionExecutionRunner in_flight fail-closed recovery', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes in_flight baseline before host entry and enters fail-closed interrupted state on settlement failure', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'mini-butty-exec-runner-'));
    tempDirs.push(dataDir);

    const host = createMockHost([]);
    const observedStatuses: string[] = [];
    let record = makeSessionRecord();
    let state: SessionLifecycleState = { phase: 'idle' };
    let mutateCount = 0;
    const emitted: RuntimeEventPayload[] = [];

    host.compact = vi.fn(async () => {
      // Verify in_flight was already persisted before host execution entered
      expect(record.status).toBe('in_flight');
      expect(record.activeRun?.baseline).toEqual({ kind: 'empty' });
      return {
        sessionId: 'sess-1',
        runId: 'compact-1',
        reason: 'manual' as const,
        outcome: 'completed' as const,
        settled: true,
        compacted: true,
        events: [],
        durationMs: 5,
      };
    });

    const runner = new SessionExecutionRunner({
      sessionId: 'sess-1',
      projectId: 'proj-1',
      workspace: '/virtual/ws',
      dataDir,
      hostOptions: DUMMY_HOST_OPTIONS,
      goalTools: new Set(),
      enabledDeclarationTools: new Set(),
      assertUsableForMutation: () => undefined,
      isRuntimeClosed: () => false,
      isBusy: () => state.phase !== 'idle',
      getLifecycleState: () => state,
      getAbortEpoch: () => 0,
      isEventsClosed: () => false,
      hasDetailSubscribers: () => false,
      getRecord: () => record,
      setRecord: (next) => {
        record = next;
      },
      mutateRecord: async (updater) => {
        mutateCount += 1;
        if (mutateCount === 2) {
          throw new RuntimeError('WRITE_FAILED', 'Simulated post-host index write failure');
        }
        record = updater(record);
        observedStatuses.push(record.status);
        return record;
      },
      transitionToRunning: (active) => {
        state = { phase: 'running', active };
      },
      transitionToIdleIfRunningOrAborting: () => {
        if (state.phase === 'running' || state.phase === 'aborting') {
          state = { phase: 'idle' };
          return true;
        }
        return false;
      },
      enterInterruptedInMemory: (executionId, runId, reason, baseline) => {
        const info = buildInterruptionInfo({
          reason,
          ...(executionId !== undefined ? { executionId } : {}),
          runId,
          ...(baseline !== undefined ? { baseline } : {}),
          unpairedToolCalls: [],
        });
        state = { phase: 'interrupted', info };
        return info;
      },
      emit: (payload) => emitted.push(payload),
      getCurrentHostSession: () => host,
      syncHostGoalToolsVisibility: () => undefined,
      syncIdleGoalToolVisibility: () => undefined,
      getInstanceGrantedToolsSnapshot: () => [],
      hasInstanceGrantedTool: () => false,
      isDeclarationChannelAvailable: () => false,
      getQueueLength: () => 0,
      hasUserWaiting: () => false,
      markDeliverySettledResolved: () => undefined,
      markDeliverySettledRejected: () => undefined,
      scheduleNext: () => undefined,
      getActiveGoal: () => undefined,
      settleGoal: async () => ({ status: 'no_proposal' }),
      matchesContinuationTarget: () => false,
      getAutoContinuationConfig: () => ({
        enabled: false,
        maxConsecutiveRuns: 5,
        maxToolCallsPerRun: 5,
      }),
      clearNoProgressChain: () => undefined,
      cancelPendingAutoContinuation: () => undefined,
      armAutoContinuation: () => undefined,
      prepareAutoContinuationOnSettled: () => undefined,
      buildStoppedAutoContinuation: () => undefined,
      buildPreHostStoppedAutoContinuation: () => undefined,
      onPreHostCancelledStoppedAutoContinuation: () => undefined,
    });

    await expect(runner.compact({ runId: 'compact-1' })).rejects.toMatchObject({
      code: 'WRITE_FAILED',
    });

    expect(observedStatuses).toEqual(['in_flight']);
    expect(state.phase).toBe('interrupted');
    expect(record.status).toBe('interrupted');
    expect(emitted.some((e) => e.type === 'session_interrupted')).toBe(true);
  });
});

describe('[Controller Unit] SessionLifecycleRecoveryController approval cancellation', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createLifecycleHarness() {
    const dataDir = mkdtempSync(join(tmpdir(), 'mini-butty-lifecycle-'));
    tempDirs.push(dataDir);
    const indexStore = new SerializedIndexStore(dataDir);
    const host = createMockHost(['tool_a']);
    const cancelAllPendingApprovals = vi.fn();
    const cancelQueuedItems = vi.fn(() => 0);
    const clearDeliveryLedger = vi.fn();
    const clearGrantedToolsForUnload = vi.fn();
    const onUnloaded = vi.fn();

    const controller = new SessionLifecycleRecoveryController({
      sessionId: 'sess-1',
      projectId: 'proj-1',
      workspace: '/virtual/ws',
      dataDir,
      indexStore,
      initialRecord: makeSessionRecord(),
      isRuntimeClosed: () => false,
      emitEvent: () => undefined,
      onUnloading: () => undefined,
      onUnloaded,
      getQueueLength: () => 0,
      cancelQueuedItems,
      withdrawQueuedOrLedger: (id) => ({
        deliveryId: id,
        withdrawn: false,
        status: 'not_found',
        reason: 'not_found',
      }),
      clearDeliveryLedger,
      scheduleNext: () => undefined,
      getCurrentHostSession: () => host,
      createReplacementHost: async () => createMockHost(['tool_a']),
      syncHostPermanentRevocations: () => undefined,
      replaceHostSession: () => undefined,
      syncIdleGoalToolVisibility: () => undefined,
      clearGrantedToolsForUnload,
      clearNoProgressChain: () => undefined,
      cancelPendingAutoContinuation: () => undefined,
      cancelPendingAutoContinuationForStop: () => false,
      buildHungUnloadAutoContinuation: () => undefined,
      cancelAllPendingApprovals,
      emitRunSettled: () => undefined,
      emitSessionInterrupted: () => undefined,
    });

    return {
      controller,
      host,
      cancelAllPendingApprovals,
      cancelQueuedItems,
      clearDeliveryLedger,
      clearGrantedToolsForUnload,
      onUnloaded,
    };
  }

  it('cancels pending approvals on targeted stopExecution without incrementing abortEpoch', async () => {
    const { controller, host, cancelAllPendingApprovals, cancelQueuedItems } =
      createLifecycleHarness();
    const active: ActiveRunHandle = {
      executionId: 'exec-target',
      runId: 'run-target',
      deliveryId: 'del-target',
      kind: 'prompt',
      origin: 'user',
      startedAt: new Date().toISOString(),
      hostInstance: host,
      abortController: new AbortController(),
      executionStage: 'in_host',
      done: createDeferredSignal<void>(),
    };
    controller.transitionToRunning(active);

    const stopResult = await controller.stopExecution('exec-target');
    expect(stopResult.stopRequested).toBe(true);
    expect(controller.abortEpoch).toBe(0);
    expect(cancelAllPendingApprovals).toHaveBeenCalledWith('execution_stopped');
    expect(cancelQueuedItems).not.toHaveBeenCalled();
  });

  it('cancels pending approvals on abort and unload', async () => {
    const {
      controller,
      host,
      cancelAllPendingApprovals,
      clearDeliveryLedger,
      clearGrantedToolsForUnload,
      onUnloaded,
    } = createLifecycleHarness();

    const active: ActiveRunHandle = {
      executionId: 'exec-abort',
      runId: 'run-abort',
      deliveryId: 'del-abort',
      kind: 'prompt',
      origin: 'user',
      startedAt: new Date().toISOString(),
      hostInstance: host,
      abortController: new AbortController(),
      executionStage: 'in_host',
      done: createDeferredSignal<void>(),
    };
    active.done.resolve();
    controller.transitionToRunning(active);

    const abortRes = await controller.abort();
    expect(abortRes.abortedActiveRun).toBe(true);
    expect(controller.abortEpoch).toBe(1);
    expect(cancelAllPendingApprovals).toHaveBeenCalledWith('session_aborted');

    controller.transitionToIdleIfRunningOrAborting();
    await controller.unload();
    expect(cancelAllPendingApprovals).toHaveBeenCalledWith('session_unloaded');
    expect(clearDeliveryLedger).toHaveBeenCalledTimes(1);
    expect(clearGrantedToolsForUnload).toHaveBeenCalledTimes(1);
    expect(onUnloaded).toHaveBeenCalledTimes(1);
    expect(controller.isUnloaded).toBe(true);
  });
});
