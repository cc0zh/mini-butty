import type { MagpieConfig, RuntimeSession, SessionRuntime } from '@mini-butty/runtime';
import { describe, expect, it, vi } from 'vitest';
import type { SecretaryHostCapability } from '../capabilities/types.js';
import { SecretaryError } from '../errors.js';
import type { ResolvedProactiveFeedbackConfig } from '../feedback.js';
import type { ResolvedQuestionRoutingConfig } from '../questions.js';
import type { SerializedSecretaryStore } from '../storage.js';
import type {
  PersistedFeedbackItem,
  PersistedQuestionRecord,
  PersistedUserDeliveryRecord,
  SecretaryFollowUpSummary,
  SecretaryQuestionSummary,
  SecretaryStoreFile,
  SecretaryUserDelivery,
  SecretaryWorkResultView,
} from '../types.js';
import { type ProactiveSchedulerHost, SecretaryProactiveScheduler } from './proactiveScheduler.js';
import { type QuestionRouterHost, SecretaryQuestionRouter } from './questionRouter.js';
import {
  BACKGROUND_FORBIDDEN_TOOLS,
  hasUntrustedFollowUpPayload,
  hasUntrustedQuestionPayload,
  hasUntrustedWorkerResultPayload,
  invalidateWorkerOpenItemsInDraft,
  SecretaryTurnPolicyController,
} from './turnPolicy.js';
import { SecretaryWorkerControlController, type WorkerControlHost } from './workerControl.js';

function makeStoreSnapshot(overrides: Partial<SecretaryStoreFile> = {}): SecretaryStoreFile {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    schemaVersion: 1,
    secretarySessionId: 'sec-main',
    projectId: 'proj-1',
    workspace: '/tmp/ws',
    nextAssignmentSeq: 1,
    createdAt: now,
    updatedAt: now,
    workers: {},
    ...overrides,
  };
}

function makeFakeStore(initial: SecretaryStoreFile): SerializedSecretaryStore {
  let snap = initial;
  return {
    getSnapshot: () => snap,
    mutate: async <T>(mutator: (draft: SecretaryStoreFile) => T): Promise<T> => {
      const draft = structuredClone(snap);
      const res = mutator(draft);
      snap = draft;
      return res;
    },
  } as unknown as SerializedSecretaryStore;
}

describe('[Controller Unit] SecretaryTurnPolicyController & payload taint helpers', () => {
  it('detects untrusted worker results, worker questions, and review-bearing follow-ups accurately', () => {
    const emptyResult: SecretaryWorkResultView = {
      sessionId: 'w-1',
      lifecycleStatus: 'active',
      stageVersion: 1,
      requirementVersion: 1,
      available: false,
      reason: 'in_flight',
      verificationStatus: 'pending',
      usedTraceFallback: false,
      unavailableEntryIds: [],
      messages: [],
      toolFailures: [],
    };
    expect(hasUntrustedWorkerResultPayload(emptyResult)).toBe(false);
    expect(
      hasUntrustedWorkerResultPayload({
        ...emptyResult,
        messages: [
          {
            entryId: 'e-1',
            role: 'assistant',
            text: 'worker output',
            totalChars: 13,
            truncated: false,
            contentHash: 'hash-1',
            timestamp: '2026-01-01T00:00:00.000Z',
          },
        ],
      })
    ).toBe(true);

    const secQuestion: SecretaryQuestionSummary = {
      questionId: 'q-sec',
      askerRole: 'secretary',
      sourceSessionId: 'sec-main',
      toolCallId: 'tc-sec',
      stageSettled: false,
      question: 'Need clarification?',
      status: 'pending_user',
      isActionable: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const workerQuestion: SecretaryQuestionSummary = {
      ...secQuestion,
      questionId: 'q-w',
      askerRole: 'worker',
      sourceSessionId: 'w-1',
    };
    expect(hasUntrustedQuestionPayload([secQuestion])).toBe(false);
    expect(hasUntrustedQuestionPayload([secQuestion, workerQuestion])).toBe(true);

    const cleanFollowUp: SecretaryFollowUpSummary = {
      followUpId: 'fu-1',
      seq: 1,
      version: 1,
      title: 'Clean',
      status: 'waiting',
      action: 'delegate_worker',
      useGoal: false,
      sourceUserRequest: 'Do clean task',
      dependsOn: [],
      dependencyStatuses: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(hasUntrustedFollowUpPayload([cleanFollowUp])).toBe(false);
    expect(
      hasUntrustedFollowUpPayload([
        {
          ...cleanFollowUp,
          blockedReasonCode: 'review_blocked',
          blockedReason: 'Reviewer found issue',
        },
      ])
    ).toBe(true);
  });

  it('invalidates only matching open worker feedbacks and questions in draft', () => {
    const now = '2026-01-02T00:00:00.000Z';
    const fbMatch: PersistedFeedbackItem = {
      feedbackId: 'fb-1',
      kind: 'report',
      sourceSessionId: 'w-1',
      assignmentSeq: 1,
      title: 'Task 1',
      requirementVersion: 1,
      stageVersion: 1,
      deliveryId: 'del-fb1',
      triggerOutcome: 'completed',
      verificationStatus: 'available_assistant_output',
      summaryPreview: 'done',
      toolFailures: [],
      attempts: 0,
      dedupeKey: 'k1',
      status: 'pending',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const fbOther: PersistedFeedbackItem = {
      ...fbMatch,
      feedbackId: 'fb-2',
      sourceSessionId: 'w-2',
      dedupeKey: 'k2',
    };
    const qMatch: PersistedQuestionRecord = {
      questionId: 'q-1',
      askerRole: 'worker',
      sourceSessionId: 'w-1',
      toolCallId: 'tc-q1',
      stageSettled: false,
      question: 'Which format?',
      status: 'pending_secretary',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const qAnswered: PersistedQuestionRecord = {
      ...qMatch,
      questionId: 'q-2',
      status: 'answered',
    };

    const draft = {
      pendingFeedbacks: [fbMatch, fbOther],
      questions: [qMatch, qAnswered],
    };
    invalidateWorkerOpenItemsInDraft(draft, 'w-1', 'revised', now);
    expect(draft.pendingFeedbacks[0]?.status).toBe('superseded');
    expect(draft.pendingFeedbacks[1]?.status).toBe('pending');
    expect(draft.questions[0]?.status).toBe('superseded');
    expect(draft.questions[1]?.status).toBe('answered');
  });

  it('enforces foreground-only taint notifications, tool visibility, and authorization policies', () => {
    const taintedDeliveries: string[] = [];
    const capability: SecretaryHostCapability = {
      id: 'test-cap',
      toolNames: ['cap_hidden_tool', 'cap_denied'],
      isEnabledForMainSession: () => true,
      createMainTools: () => [],
      onUntrustedExternalContent: (deliveryId) => {
        taintedDeliveries.push(deliveryId);
      },
      resolveHiddenTools: (ctx) => (ctx.origin === 'user' ? ['cap_hidden_tool'] : undefined),
      authorizeTool: (ctx) =>
        ctx.toolName === 'cap_denied' ? { allowed: false, code: 'CAP_DENIED' } : undefined,
    };

    const controller = new SecretaryTurnPolicyController({
      proactiveEnabled: true,
      capabilities: [capability],
    });

    // No active turn -> does not fire taint callback
    controller.markUntrustedExternalContentIfForeground(true);
    expect(taintedDeliveries).toEqual([]);

    // Start trusted foreground user turn
    controller.registerTrustedMainTurn('del-1', 'User request');
    controller.onMainForegroundRunStarted({
      deliveryId: 'del-1',
      runId: 'run-1',
      executionId: 'exec-1',
      hasExplicitFocusBeforeTurn: false,
    });

    // Foreground visibility hides silence_turn and capability hidden tools
    const fgVis = controller.resolveMainTurnToolVisibility({
      sessionId: 'sec-main',
      projectId: 'proj-1',
      workspace: '/tmp/ws',
      signal: new AbortController().signal,
      origin: 'user',
      deliveryId: 'del-1',
      runId: 'run-1',
      executionId: 'exec-1',
    });
    expect(fgVis?.hiddenTools).toContain('silence_turn');
    expect(fgVis?.hiddenTools).toContain('cap_hidden_tool');

    // Foreground authorization denies silence_turn and capability-denied tools
    expect(
      controller.authorizeMainTool({
        toolName: 'silence_turn',
        toolCallId: 'tc-1',
        args: {},
      } as never)
    ).toEqual({ allowed: false, code: 'SILENCE_FORBIDDEN' });
    expect(
      controller.authorizeMainTool({
        toolName: 'cap_denied',
        toolCallId: 'tc-2',
        args: {},
      } as never)
    ).toEqual({ allowed: false, code: 'CAP_DENIED' });
    expect(
      controller.authorizeMainTool({
        toolName: 'delegate_work',
        toolCallId: 'tc-3',
        args: {},
      } as never)
    ).toEqual({ allowed: true });

    // Taint fires only when payload is untrusted in foreground user origin
    controller.markUntrustedExternalContentIfForeground(false);
    expect(taintedDeliveries).toEqual([]);
    controller.markUntrustedExternalContentIfForeground(true);
    expect(taintedDeliveries).toEqual(['del-1']);

    // Background origin hides BACKGROUND_FORBIDDEN_TOOLS, allows silence_turn, denies delegate_work, and does not taint
    const bgVis = controller.resolveMainTurnToolVisibility({
      sessionId: 'sec-main',
      projectId: 'proj-1',
      workspace: '/tmp/ws',
      signal: new AbortController().signal,
      origin: 'host_background',
      deliveryId: 'del-bg',
      runId: 'run-bg',
      executionId: 'exec-bg',
    });
    for (const tool of BACKGROUND_FORBIDDEN_TOOLS) {
      expect(bgVis?.hiddenTools).toContain(tool);
    }
    expect(
      controller.authorizeMainTool({
        toolName: 'delegate_work',
        toolCallId: 'tc-4',
        args: {},
      } as never)
    ).toEqual({ allowed: false, code: 'BACKGROUND_FORBIDDEN' });
    expect(
      controller.authorizeMainTool({
        toolName: 'silence_turn',
        toolCallId: 'tc-5',
        args: {},
      } as never)
    ).toEqual({ allowed: true });

    controller.markUntrustedExternalContentIfForeground(true);
    expect(taintedDeliveries).toEqual(['del-1']);
  });

  it('orders concurrent delegation slots and resolves focus rules cleanly', async () => {
    const controller = new SecretaryTurnPolicyController({
      proactiveEnabled: false,
      capabilities: [],
    });
    controller.registerTrustedMainTurn('del-2', 'Run two tasks');
    controller.onMainForegroundRunStarted({
      deliveryId: 'del-2',
      runId: 'run-2',
      hasExplicitFocusBeforeTurn: false,
    });

    const slot1 = controller.beginDelegationOrderSlot('tc-a');
    const slot2 = controller.beginDelegationOrderSlot('tc-b');
    expect(slot1).toBeDefined();
    expect(slot2).toBeDefined();
    if (!slot1 || !slot2) {
      throw new Error('Expected delegation order slots to be created');
    }

    const order: string[] = [];
    const p2 = slot2.waitForPredecessors().then(() => {
      order.push('slot2');
      slot2.settle();
    });
    const p1 = slot1.waitForPredecessors().then(() => {
      order.push('slot1');
      slot1.settle();
    });
    await Promise.all([p1, p2]);
    expect(order).toEqual(['slot1', 'slot2']);

    // Single delegation sets focus when no prior explicit focus existed
    const draft: { focusedSessionId?: string } = {};
    controller.recordDelegatedWorkerAndResolveFocus(draft, 'w-1', undefined);
    expect(draft.focusedSessionId).toBe('w-1');

    // Second delegation in same turn clears ambiguous implicit focus
    controller.recordDelegatedWorkerAndResolveFocus(draft, 'w-2', undefined);
    expect(draft.focusedSessionId).toBeUndefined();

    // Explicit setFocus=true always sets focus
    controller.recordDelegatedWorkerAndResolveFocus(draft, 'w-2', true);
    expect(draft.focusedSessionId).toBe('w-2');
  });
});

describe('[Controller Unit] SecretaryQuestionRouter', () => {
  function createRouter(overrides: {
    store?: SerializedSecretaryStore;
    origin?: 'user' | 'host_background';
    guardView?: {
      readonly askedQuestionIds: readonly string[];
      readonly batchFeedbackIds: readonly string[];
    };
    onMarkUntrusted?: (flag: boolean) => void;
    onMarkSilenced?: () => void;
  }) {
    const store = overrides.store ?? makeFakeStore(makeStoreSnapshot());
    const host: QuestionRouterHost = {
      secretarySessionId: 'sec-main',
      projectId: 'proj-1',
      workspace: '/tmp/ws',
      store,
      runtime: {} as SessionRuntime,
      assertOpen: () => {},
      getGoalProjectionContext: () => ({}) as never,
      requireOwnedWorker: async () => {
        throw new SecretaryError('SESSION_NOT_FOUND', 'not found');
      },
      withWorkerLock: async (_id, fn) => fn(),
      assertProfileAuthorized: () => {
        throw new SecretaryError('PROFILE_NOT_AUTHORIZED', 'nope');
      },
      ensureWorkerLoaded: async () => ({}) as RuntimeSession,
      getActiveMainOrigin: () => overrides.origin,
      recordBackgroundAskedQuestion: () => {},
      recordBackgroundAnsweredQuestion: () => {},
      getActiveBackgroundTurnGuardView: () => overrides.guardView,
      markBackgroundTurnSilenced: () => overrides.onMarkSilenced?.(),
      recordObservedWorkers: () => {},
      markUntrustedExternalContentIfForeground: (flag) => overrides.onMarkUntrusted?.(flag),
      clearPendingAutoContinuation: () => {},
      getOrCreatePendingBuffer: () => ({}) as never,
      getPendingBuffer: () => undefined,
      deletePendingBuffer: () => {},
      trackDeliveryReceipt: () => {},
      rebindFollowUpTargetStageOnDraft: () => {},
    };
    return new SecretaryQuestionRouter(host);
  }

  it('enforces SILENCE_FORBIDDEN guards and consumes silenced execution once', async () => {
    // 1. Foreground turn cannot silence
    const fgRouter = createRouter({ origin: 'user' });
    await expect(
      fgRouter.createQuestionCoordinator().silenceCurrentTurn({
        reason: 'nothing to say',
        activeRun: { runId: 'r-1', executionId: 'exec-1', origin: 'user' },
      })
    ).rejects.toMatchObject({ code: 'SILENCE_FORBIDDEN' });

    // 2. Background turn that already asked a question cannot silence
    const askedRouter = createRouter({
      origin: 'host_background',
      guardView: { askedQuestionIds: ['q-1'], batchFeedbackIds: [] },
    });
    await expect(
      askedRouter.createQuestionCoordinator().silenceCurrentTurn({
        reason: 'skip',
        activeRun: { runId: 'r-2', executionId: 'exec-2', origin: 'host_background' },
      })
    ).rejects.toMatchObject({ code: 'SILENCE_FORBIDDEN' });

    // 3. Background turn with unresolved pending_secretary worker question in batch cannot silence
    const pendingQ: PersistedQuestionRecord = {
      questionId: 'q-pending',
      askerRole: 'worker',
      sourceSessionId: 'w-1',
      toolCallId: 'tc-qp',
      stageSettled: false,
      question: 'Need input',
      status: 'pending_secretary',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const pendingFb: PersistedFeedbackItem = {
      feedbackId: 'fb-q',
      kind: 'question',
      sourceSessionId: 'w-1',
      assignmentSeq: 1,
      title: 'Task',
      requirementVersion: 1,
      stageVersion: 1,
      deliveryId: 'del-fbq',
      questionId: 'q-pending',
      triggerOutcome: 'question',
      verificationStatus: 'question_pending',
      summaryPreview: 'Need input',
      toolFailures: [],
      attempts: 0,
      dedupeKey: 'dq',
      status: 'pending',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const blockedRouter = createRouter({
      origin: 'host_background',
      store: makeFakeStore(
        makeStoreSnapshot({
          questions: [pendingQ],
          pendingFeedbacks: [pendingFb],
        })
      ),
      guardView: { askedQuestionIds: [], batchFeedbackIds: ['fb-q'] },
    });
    await expect(
      blockedRouter.createQuestionCoordinator().silenceCurrentTurn({
        reason: 'skip',
        activeRun: { runId: 'r-3', executionId: 'exec-3', origin: 'host_background' },
      })
    ).rejects.toMatchObject({ code: 'SILENCE_FORBIDDEN' });

    // 4. Clean background turn succeeds and consumeSilencedExecution consumes once
    const onMarkSilenced = vi.fn();
    const okRouter = createRouter({
      origin: 'host_background',
      guardView: { askedQuestionIds: [], batchFeedbackIds: [] },
      onMarkSilenced,
    });
    const res = await okRouter.createQuestionCoordinator().silenceCurrentTurn({
      reason: 'already reported',
      activeRun: { runId: 'r-4', executionId: 'exec-4', origin: 'host_background' },
    });
    expect(res).toEqual({
      silenced: true,
      executionId: 'exec-4',
      reason: 'already reported',
    });
    expect(onMarkSilenced).toHaveBeenCalledTimes(1);
    expect(okRouter.consumeSilencedExecution('exec-4')).toBe('already reported');
    expect(okRouter.consumeSilencedExecution('exec-4')).toBeUndefined();
  });

  it('marks foreground untrusted taint only when listQuestionsFromTool returns worker questions', async () => {
    const taintFlags: boolean[] = [];
    const workerQ: PersistedQuestionRecord = {
      questionId: 'q-w1',
      askerRole: 'worker',
      sourceSessionId: 'w-1',
      toolCallId: 'tc-w1',
      stageSettled: false,
      question: 'Worker asks something',
      status: 'pending_secretary',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const secQ: PersistedQuestionRecord = {
      questionId: 'q-s1',
      askerRole: 'secretary',
      sourceSessionId: 'sec-main',
      toolCallId: 'tc-s1',
      stageSettled: false,
      question: 'Secretary asks user',
      status: 'pending_user',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    const router = createRouter({
      store: makeFakeStore(makeStoreSnapshot({ questions: [workerQ, secQ] })),
      onMarkUntrusted: (flag) => taintFlags.push(flag),
    });

    await router.createQuestionCoordinator().listQuestionsFromTool({ status: 'pending_user' });
    expect(taintFlags).toEqual([false]);

    await router.createQuestionCoordinator().listQuestionsFromTool({ status: 'pending_secretary' });
    expect(taintFlags).toEqual([false, true]);
  });
});

describe('[Controller Unit] SecretaryProactiveScheduler', () => {
  function createScheduler(overrides: Partial<ProactiveSchedulerHost> = {}) {
    const store = makeFakeStore(makeStoreSnapshot());
    const proactiveConfig: ResolvedProactiveFeedbackConfig = {
      enabled: true,
      maxBackgroundRetries: 3,
      maxBatchSize: 10,
    };
    const host: ProactiveSchedulerHost = {
      secretarySessionId: 'sec-main',
      projectId: 'proj-1',
      workspace: '/tmp/ws',
      store,
      runtime: {} as SessionRuntime,
      mainSession: {} as RuntimeSession,
      proactiveConfig,
      isClosed: () => false,
      assertOpen: () => {},
      getMainSessionSummary: async () => ({ isBusy: false, queueLength: 0 }) as never,
      resolveWorkResult: async () => ({}) as never,
      consumeSilencedExecution: () => undefined,
      trackPendingPromise: () => {},
      ...overrides,
    };
    return new SecretaryProactiveScheduler(host);
  }

  it('isolates subscriber throws and supports unsubscribe', () => {
    const scheduler = createScheduler();
    const received: string[] = [];

    const unsubBad = scheduler.subscribe(() => {
      throw new Error('subscriber boom');
    });
    const unsubGood = scheduler.subscribe((delivery: SecretaryUserDelivery) => {
      received.push(delivery.userDeliveryId);
    });

    const record: PersistedUserDeliveryRecord = {
      userDeliveryId: 'ud-1',
      executionId: 'exec-ud1',
      origin: 'host_background',
      kind: 'proactive_report',
      text: 'Done',
      deliveryState: 'pending_display',
      sourceRefs: [],
      questionIds: [],
      createdAt: '2026-01-01T00:00:00.000Z',
    };

    expect(scheduler.emitUserDelivery(record)).toBe(true);
    expect(received).toEqual(['ud-1']);

    unsubBad();
    unsubGood();
    expect(scheduler.emitUserDelivery(record)).toBe(false);
    expect(received).toEqual(['ud-1']);
  });

  it('cancels scheduled wakeup timers when beginClose is called', async () => {
    const getMainSessionSummary = vi.fn(async () => ({ isBusy: false, queueLength: 0 }) as never);
    const scheduler = createScheduler({ getMainSessionSummary });

    scheduler.maybeScheduleBackgroundWakeup();
    scheduler.beginClose();

    await new Promise((resolve) => setImmediate(resolve));
    expect(getMainSessionSummary).not.toHaveBeenCalled();
  });
});

describe('[Controller Unit] SecretaryWorkerControlController', () => {
  function createWorkerController() {
    const store = makeFakeStore(makeStoreSnapshot());
    const questionConfig: ResolvedQuestionRoutingConfig = {
      enabled: false,
      enableForWorkers: false,
    };
    const host: WorkerControlHost = {
      projectId: 'proj-1',
      workspace: '/tmp/ws',
      secretarySessionId: 'sec-main',
      store,
      runtime: {
        getSession: async (id: string) =>
          id === 'foreign-session' ? ({ sessionId: id } as never) : undefined,
        listSessions: async () => [{ sessionId: 'foreign-session' }],
      } as unknown as SessionRuntime,
      workerProfiles: {
        'authorized-profile': {
          description: 'Allowed profile',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
      workerMagpie: {
        baseUrl: 'http://127.0.0.1:1/v1',
        api: 'openai-completions',
        modelId: 'mock',
        apiKey: 'dummy',
      } as MagpieConfig,
      questionConfig,
      assertOpen: () => {},
      getGoalProjectionContext: () => ({}) as never,
      createQuestionCoordinator: () => ({}) as never,
      getActiveOriginalUserRequest: () => 'req',
      getActiveForegroundDeliveryId: () => undefined,
      getActiveForegroundOriginalUserRequestOrUndefined: () => undefined,
      assertNotBackgroundTurn: () => {},
      recordObservedWorkers: () => {},
      assertWorkerEligibleForTurnOperation: () => {},
      markUntrustedExternalContentIfForeground: () => {},
      beginDelegationOrderSlot: () => undefined,
      recordDelegatedWorkerAndResolveFocus: () => {},
      markFocusUpdatedByTurn: () => {},
      getOrCreatePendingBuffer: () => ({}) as never,
      getPendingBuffer: () => undefined,
      deletePendingBuffer: () => {},
      clearPendingAutoContinuation: () => {},
      trackDeliveryReceipt: () => {},
      runFollowUpSyncPropagation: () => {},
      onFollowUpWorkerOrStoreChanged: () => {},
      rebindFollowUpTargetStageOnDraft: () => {},
    };
    return new SecretaryWorkerControlController(host);
  }

  it('enforces fail-closed profile authorization and owned worker checks', async () => {
    const controller = createWorkerController();

    expect(controller.assertProfileAuthorized('authorized-profile').description).toBe(
      'Allowed profile'
    );
    expect(() => controller.assertProfileAuthorized('missing-profile')).toThrowError(
      SecretaryError
    );
    try {
      controller.assertProfileAuthorized('missing-profile');
    } catch (err) {
      expect(err).toMatchObject({ code: 'PROFILE_NOT_AUTHORIZED' });
    }

    await expect(controller.requireOwnedWorker('sec-main')).rejects.toMatchObject({
      code: 'FORBIDDEN_MAIN_SESSION',
    });
    await expect(controller.requireOwnedWorker('unknown-worker')).rejects.toMatchObject({
      code: 'SESSION_NOT_FOUND',
    });
    await expect(controller.requireOwnedWorker('foreign-session')).rejects.toMatchObject({
      code: 'SESSION_NOT_OWNED',
    });
  });

  it('serializes concurrent operations for the same worker session via withWorkerLock', async () => {
    const controller = createWorkerController();
    const events: string[] = [];

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const op1 = controller.withWorkerLock('w-1', async () => {
      events.push('op1:start');
      await firstGate;
      events.push('op1:end');
      return 1;
    });

    const op2 = controller.withWorkerLock('w-1', async () => {
      events.push('op2:start');
      events.push('op2:end');
      return 2;
    });

    // Different worker runs independently without waiting for w-1
    const opOther = controller.withWorkerLock('w-2', async () => {
      events.push('w2:run');
      return 3;
    });

    await opOther;
    expect(events).toEqual(['op1:start', 'w2:run']);

    releaseFirst();
    const results = await Promise.all([op1, op2]);
    expect(results).toEqual([1, 2]);
    expect(events).toEqual(['op1:start', 'w2:run', 'op1:end', 'op2:start', 'op2:end']);
  });
});
