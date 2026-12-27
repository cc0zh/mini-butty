import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import {
  type AgentMessage,
  type EngineSessionPersistenceConfig,
  type PersistedVisibleMessageRecord,
  readSanitizedPersistedAssistantEntriesByIds,
  readSanitizedPersistedMessages,
  readSanitizedPersistedVisibleMessages,
} from '@mini-butty/engine';
import { normalizeRuntimeApprovalConfig, SerializedApprovalRuleStore } from './approvals.js';
import { RuntimeError } from './errors.js';
import { buildSessionInterruptedPayload, RuntimeEventDispatcher } from './events.js';
import { resolveGoalAutoContinuationConfig } from './goalAutoContinuation.js';
import { createGoalController, SerializedGoalStore } from './goals.js';
import { type GoalDeclarationSink, normalizeGoalDeclarationTools } from './goalTools.js';
import { resolveQueueConfig } from './lifecycle.js';
import {
  buildResolvedExecutionMessagesResult,
  buildSessionMessageChunk,
  buildSessionMessagesPage,
  parseReadExecutionMessagesQuery,
  parseReadSessionMessageQuery,
  parseReadSessionMessagesQuery,
} from './messageQuery.js';
import {
  buildOpeningSessionSummary,
  mapEnginePersistenceError,
  reconcileSessionRecord,
  toSessionSummary,
} from './reconcile.js';
import { type RegistrySlot, SessionRegistry } from './registry.js';
import {
  createHostForRuntime,
  type GoalToolAuthorizationGuard,
  normalizeGoalTools,
  type RuntimeApprovalGateSink,
  RuntimeSessionImpl,
  type RuntimeToolHostSink,
} from './sessionInstance.js';
import {
  acquireDataDirLock,
  computeProjectDirKey,
  getExpectedProjectSessionsAbsDir,
  getExpectedProjectSessionsRelativeDir,
  resolveAndVerifySessionPaths,
  SerializedIndexStore,
  toRelativeDataPath,
  validateIdentifier,
  validateRuntimeDataDir,
  validateWorkspace,
  verifySessionOwnership,
  workspacesEqual,
} from './storage.js';
import { SerializedTraceStore } from './trace.js';
import type {
  CreateRuntimeSessionOptions,
  CreateSessionRuntimeOptions,
  GetExecutionTraceOptions,
  GetExecutionTraceResult,
  ListExecutionTracesOptions,
  ListExecutionTracesResult,
  ListRuntimeSessionsFilter,
  OpenRuntimeSessionOptions,
  PersistedSessionRecord,
  PersistedSessionSummary,
  ReadExecutionMessagesOptions,
  ReadExecutionMessagesResult,
  ReadSessionMessageOptions,
  ReadSessionMessagesOptions,
  ResolveExecutionChainOptions,
  ResolveExecutionChainResult,
  RuntimeCloseResult,
  RuntimeEventListener,
  RuntimeQueuedDelivery,
  RuntimeSession,
  RuntimeSessionLookup,
  RuntimeSessionMessageChunk,
  RuntimeSessionMessagesPage,
  RuntimeSubscribeOptions,
  RuntimeUnsubscribe,
  SessionRuntime,
} from './types.js';

/**
 * Creates a stage 3.1 SessionRuntime backed by isolated Pi JSONL transcripts and an atomic
 * lightweight JSON catalog index (`index.json`), enforcing single-writer ownership, default-deny
 * permissions on reopen, FIFO busy queueing with abort queue clearing, and non-replaying crash
 * reconciliation.
 */
export async function createSessionRuntime(
  options: CreateSessionRuntimeOptions
): Promise<SessionRuntime> {
  if (!options || typeof options !== 'object') {
    throw new RuntimeError('INVALID_CONFIG', 'Runtime options object is required.');
  }

  const dataDir = validateRuntimeDataDir(options.dataDir);
  const defaultQueue = resolveQueueConfig(undefined, options.defaultQueue);
  const lock = acquireDataDirLock(dataDir);

  let indexStore: SerializedIndexStore;
  let goalStore: SerializedGoalStore;
  let approvalStore: SerializedApprovalRuleStore;
  let traceStore: SerializedTraceStore;
  try {
    indexStore = new SerializedIndexStore(dataDir);
    goalStore = new SerializedGoalStore(
      dataDir,
      () => indexStore.getSnapshot(),
      options.maxTerminalGoalsPerSession !== undefined
        ? { maxTerminalGoalsPerSession: options.maxTerminalGoalsPerSession }
        : undefined
    );
    approvalStore = new SerializedApprovalRuleStore(dataDir, () => indexStore.getSnapshot());
    traceStore = new SerializedTraceStore(dataDir, () => indexStore.getSnapshot());
  } catch (error) {
    lock.release();
    throw error;
  }

  let closed = false;
  let closePromise: Promise<RuntimeCloseResult> | undefined;
  const registry = new SessionRegistry();
  const eventDispatcher = new RuntimeEventDispatcher();

  const assertOpen = (): void => {
    if (closed) {
      throw new RuntimeError('RUNTIME_CLOSED', 'SessionRuntime has been closed.');
    }
  };

  const verifySessionSlotOwnership = (
    sessionId: string,
    projectId: string,
    workspace?: string
  ): { readonly isOpening: boolean } => {
    const slot = registry.getSlot(sessionId);
    if (slot) {
      registry.verifySlotOwnership(slot, sessionId, projectId, workspace);
    }
    return { isOpening: slot?.kind === 'opening' };
  };

  const goalController = createGoalController({
    goalStore,
    getIndexSnapshot: () => indexStore.getSnapshot(),
    verifySessionSlotOwnership,
    assertOpen,
    onSessionGoalCommitted: (sessionId, activeGoal) => {
      registry.getLoadedInstance(sessionId)?.onGoalCommitted(activeGoal);
    },
  });

  const emitReconciledInterruption = (record: PersistedSessionRecord): void => {
    if (!record.interruption) {
      return;
    }
    eventDispatcher.emit(
      buildSessionInterruptedPayload({
        projectId: record.projectId,
        sessionId: record.sessionId,
        reason: record.interruption.reason,
        ...(record.interruption.runId !== undefined ? { runId: record.interruption.runId } : {}),
        unpairedToolCallCount: record.interruption.unpairedToolCalls.length,
      })
    );
  };

  async function waitForSlotIdleIfInTransition(sessionId: string): Promise<void> {
    const slot = registry.getSlot(sessionId);
    if (!slot) {
      return;
    }
    if (slot.kind === 'opening' || slot.kind === 'unloading') {
      await slot.promise.catch(() => undefined);
    }
  }

  function summarizeActiveSlot(
    sessionId: string,
    slot: RegistrySlot,
    snapshotRecord?: PersistedSessionRecord
  ): PersistedSessionSummary | undefined {
    if (slot.kind === 'loaded') {
      const live = slot.instance.getLiveSnapshot();
      return toSessionSummary(live.record, live.overlay);
    }
    if (slot.kind === 'unloading') {
      if (slot.instance) {
        const live = slot.instance.getLiveSnapshot();
        return toSessionSummary(live.record, {
          ...live.overlay,
          phase: 'unloading',
          isLoaded: false,
          isBusy: false,
          queueLength: 0,
        });
      }
      if (!snapshotRecord) {
        return undefined;
      }
      return toSessionSummary(snapshotRecord, {
        phase: 'unloading',
        isLoaded: false,
        isBusy: false,
        queueLength: 0,
      });
    }
    if (snapshotRecord) {
      return toSessionSummary(snapshotRecord, {
        phase: 'opening',
        isLoaded: false,
        isBusy: false,
        queueLength: 0,
      });
    }
    return buildOpeningSessionSummary({
      sessionId,
      projectId: slot.projectId,
      workspace: slot.workspace,
      startedAt: slot.startedAt,
    });
  }

  async function resolveQuerySummary(
    sessionId: string
  ): Promise<PersistedSessionSummary | undefined> {
    const initialSlot = registry.getSlot(sessionId);
    if (initialSlot) {
      return summarizeActiveSlot(
        sessionId,
        initialSlot,
        indexStore.getSnapshot().sessions[sessionId]
      );
    }

    const existing = indexStore.getSnapshot().sessions[sessionId];
    if (!existing) {
      return undefined;
    }

    const reconciled = await reconcileSessionRecord({
      dataDir,
      indexStore,
      goalStore,
      sessionId,
      isLoaded: false,
      onInterrupted: emitReconciledInterruption,
    });

    // Re-check live registry after async reconciliation so a concurrent open/create
    // in a newer epoch is never spliced with or shadowed by an unloaded snapshot.
    const currentSlot = registry.getSlot(sessionId);
    if (currentSlot) {
      const latestRecord = indexStore.getSnapshot().sessions[sessionId] ?? reconciled;
      return summarizeActiveSlot(sessionId, currentSlot, latestRecord);
    }

    return toSessionSummary(reconciled, false);
  }

  async function loadVisibleSessionMessages(identity: RuntimeSessionLookup): Promise<{
    readonly sessionId: string;
    readonly projectId: string;
    readonly workspace: string;
    readonly messages: readonly PersistedVisibleMessageRecord[];
  }> {
    assertOpen();
    const projectId = validateIdentifier('projectId', identity.projectId);
    const sessionId = validateIdentifier('sessionId', identity.sessionId);
    const workspace =
      identity.workspace !== undefined ? validateWorkspace(identity.workspace) : undefined;

    const slot = registry.getSlot(sessionId);
    if (slot) {
      registry.verifySlotOwnership(slot, sessionId, projectId, workspace);
    }

    const record = indexStore.getSnapshot().sessions[sessionId];
    if (!record) {
      if (slot?.kind === 'opening') {
        return {
          sessionId,
          projectId: slot.projectId,
          workspace: slot.workspace,
          messages: [],
        };
      }
      throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
    }

    verifySessionOwnership(record, projectId, workspace);

    const { resolvedDir, resolvedFile } = resolveAndVerifySessionPaths(dataDir, record);
    const fileExists = existsSync(resolvedFile);
    if (!record.transcriptCreated && !fileExists) {
      return {
        sessionId: record.sessionId,
        projectId: record.projectId,
        workspace: record.workspace,
        messages: [],
      };
    }
    if (record.transcriptCreated && !fileExists) {
      throw new RuntimeError(
        'TRANSCRIPT_MISSING',
        `Transcript file missing for session "${record.sessionId}" at "${resolvedFile}". Refusing to silently create replacement history.`
      );
    }

    try {
      const messages = readSanitizedPersistedVisibleMessages({
        sessionDir: resolvedDir,
        sessionFile: resolvedFile,
        expectedSessionId: record.sessionId,
        expectedCwd: record.workspace,
      });
      return {
        sessionId: record.sessionId,
        projectId: record.projectId,
        workspace: record.workspace,
        messages,
      };
    } catch (error) {
      mapEnginePersistenceError(error);
    }
  }

  return {
    get dataDir(): string {
      return dataDir;
    },
    get isClosed(): boolean {
      return closed;
    },

    subscribe(
      subscribeOptions: RuntimeSubscribeOptions,
      listener: RuntimeEventListener
    ): RuntimeUnsubscribe {
      assertOpen();
      return eventDispatcher.subscribe(subscribeOptions, listener);
    },

    async createSession(createOptions: CreateRuntimeSessionOptions): Promise<RuntimeSession> {
      assertOpen();
      const projectId = validateIdentifier('projectId', createOptions.project?.projectId);
      const workspace = validateWorkspace(createOptions.project?.workspace);
      const sessionId =
        createOptions.sessionId !== undefined
          ? validateIdentifier('sessionId', createOptions.sessionId)
          : randomUUID();
      if (
        createOptions.resolveTransientContext !== undefined &&
        typeof createOptions.resolveTransientContext !== 'function'
      ) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          'resolveTransientContext must be a function when provided.'
        );
      }
      if (
        createOptions.resolveTurnToolVisibility !== undefined &&
        typeof createOptions.resolveTurnToolVisibility !== 'function'
      ) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          'resolveTurnToolVisibility must be a function when provided.'
        );
      }
      const queueConfig = resolveQueueConfig(createOptions.queue, defaultQueue);
      const userGoalTools = normalizeGoalTools(createOptions.goalTools);
      const enabledDeclarationTools = normalizeGoalDeclarationTools(
        createOptions.goalDeclarationTools
      );
      const autoContinuationConfig = resolveGoalAutoContinuationConfig(
        createOptions.goalAutoContinuation,
        enabledDeclarationTools
      );
      const approvalConfig = normalizeRuntimeApprovalConfig(createOptions.approval);
      const approvalGate: RuntimeApprovalGateSink | undefined =
        approvalConfig !== undefined ? {} : undefined;
      const goalTools = new Set<string>([...userGoalTools, ...enabledDeclarationTools]);
      const goalToolGuard: GoalToolAuthorizationGuard = {};
      const goalDeclarationSink: GoalDeclarationSink = {};
      const toolHostSink: RuntimeToolHostSink = {};

      const snapshot = indexStore.getSnapshot();
      if (snapshot.sessions[sessionId]) {
        throw new RuntimeError(
          'SESSION_ALREADY_EXISTS',
          `Session "${sessionId}" already exists in runtime index.`
        );
      }

      let resolveReservation!: (inst: RuntimeSessionImpl) => void;
      let rejectReservation!: (err: unknown) => void;
      const reservationPromise = new Promise<RuntimeSessionImpl>((resolve, reject) => {
        resolveReservation = resolve;
        rejectReservation = reject;
      });
      // Prevent unhandledRejection when caller observes rejection directly from createSession().
      reservationPromise.catch(() => undefined);

      // Synchronously claim single-flight ownership BEFORE any await.
      const token = registry.reserve(sessionId, 'create', projectId, workspace, reservationPromise);

      try {
        const projectDirKey = computeProjectDirKey(projectId);
        const relSessionsDir = getExpectedProjectSessionsRelativeDir(projectDirKey);
        const absSessionsDir = getExpectedProjectSessionsAbsDir(dataDir, projectDirKey);
        mkdirSync(absSessionsDir, { recursive: true });

        const hostSession = await createHostForRuntime({
          sessionId,
          options: {
            ...createOptions,
            project: { projectId, workspace },
          },
          persistence: {
            mode: 'create',
            sessionDir: absSessionsDir,
          },
          goalTools,
          goalToolGuard,
          enabledDeclarationTools,
          goalDeclarationSink,
          toolHostSink,
          ...(approvalGate !== undefined ? { approvalGate } : {}),
        });

        const plannedSessionFile = hostSession.persistenceInfo.sessionFile;
        if (!plannedSessionFile) {
          await hostSession.dispose();
          throw new RuntimeError(
            'INVALID_CONFIG',
            'Engine persistence did not return a sessionFile path.'
          );
        }

        let relSessionFile: string;
        try {
          relSessionFile = toRelativeDataPath(dataDir, plannedSessionFile);
        } catch (error) {
          await hostSession.dispose();
          throw error;
        }

        const now = new Date().toISOString();
        const newRecord: PersistedSessionRecord = {
          sessionId,
          projectId,
          workspace,
          projectDirKey,
          sessionDir: relSessionsDir,
          sessionFile: relSessionFile,
          transcriptCreated: existsSync(plannedSessionFile),
          status: 'idle',
          createdAt: now,
          updatedAt: now,
        };

        try {
          await indexStore.mutate((draft) => {
            if (draft.sessions[sessionId]) {
              throw new RuntimeError(
                'SESSION_ALREADY_EXISTS',
                `Session "${sessionId}" already exists in runtime index.`
              );
            }
            draft.sessions[sessionId] = newRecord;
          });
        } catch (error) {
          await hostSession.dispose();
          throw error;
        }

        const instance = new RuntimeSessionImpl({
          dataDir,
          indexStore,
          initialRecord: newRecord,
          hostSession,
          hostOptions: {
            ...createOptions,
            project: { projectId, workspace },
          },
          queueConfig,
          goalTools,
          goalToolGuard,
          enabledDeclarationTools,
          goalDeclarationSink,
          toolHostSink,
          autoContinuationConfig,
          ...(approvalConfig !== undefined && approvalGate !== undefined
            ? {
                approvalConfig,
                approvalRuleStore: approvalStore,
                approvalGate,
              }
            : {}),
          getActiveGoal: () => goalStore.getActiveGoalForSession(sessionId),
          getGoalById: (goalId) => goalStore.getGoalForSession(sessionId, goalId),
          settleGoal: goalController.settleGoal,
          pauseGoalIfMatch: goalController.pauseGoalIfMatch,
          recordTrace: (trace) => traceStore.tryRecordTrace(trace),
          isRuntimeClosed: () => closed,
          emitEvent: (payload) => eventDispatcher.emit(payload),
          hasDetailSubscribers: () => eventDispatcher.hasDetailSubscribers(),
          onUnloading: (promise) => {
            registry.markUnloading(sessionId, token, promise);
          },
          onUnloaded: () => {
            registry.releaseIfTokenMatches(sessionId, token);
          },
        });
        registry.promoteToLoaded(sessionId, token, instance);
        instance.syncIdleGoalToolVisibility();
        resolveReservation(instance);
        eventDispatcher.emit({
          type: 'session_opened',
          projectId,
          sessionId,
          mode: 'create',
          status: newRecord.status,
        });
        return instance;
      } catch (error) {
        registry.releaseIfTokenMatches(sessionId, token);
        rejectReservation(error);
        throw error;
      }
    },

    async openSession(openOptions: OpenRuntimeSessionOptions): Promise<RuntimeSession> {
      assertOpen();
      const projectId = validateIdentifier('projectId', openOptions.project?.projectId);
      const workspace = validateWorkspace(openOptions.project?.workspace);
      const sessionId = validateIdentifier('sessionId', openOptions.sessionId);
      if (
        openOptions.resolveTransientContext !== undefined &&
        typeof openOptions.resolveTransientContext !== 'function'
      ) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          'resolveTransientContext must be a function when provided.'
        );
      }
      if (
        openOptions.resolveTurnToolVisibility !== undefined &&
        typeof openOptions.resolveTurnToolVisibility !== 'function'
      ) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          'resolveTurnToolVisibility must be a function when provided.'
        );
      }
      const queueConfig = resolveQueueConfig(openOptions.queue, defaultQueue);
      const userGoalTools = normalizeGoalTools(openOptions.goalTools);
      const enabledDeclarationTools = normalizeGoalDeclarationTools(
        openOptions.goalDeclarationTools
      );
      const autoContinuationConfig = resolveGoalAutoContinuationConfig(
        openOptions.goalAutoContinuation,
        enabledDeclarationTools
      );
      const approvalConfig = normalizeRuntimeApprovalConfig(openOptions.approval);
      const approvalGate: RuntimeApprovalGateSink | undefined =
        approvalConfig !== undefined ? {} : undefined;
      const goalTools = new Set<string>([...userGoalTools, ...enabledDeclarationTools]);
      const goalToolGuard: GoalToolAuthorizationGuard = {};
      const goalDeclarationSink: GoalDeclarationSink = {};
      const toolHostSink: RuntimeToolHostSink = {};

      const snapshot = indexStore.getSnapshot();
      const initial = snapshot.sessions[sessionId];
      if (!initial) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      }
      verifySessionOwnership(initial, projectId, workspace);

      let resolveReservation!: (inst: RuntimeSessionImpl) => void;
      let rejectReservation!: (err: unknown) => void;
      const reservationPromise = new Promise<RuntimeSessionImpl>((resolve, reject) => {
        resolveReservation = resolve;
        rejectReservation = reject;
      });
      reservationPromise.catch(() => undefined);

      // Synchronously claim single-flight ownership BEFORE any await.
      const token = registry.reserve(sessionId, 'open', projectId, workspace, reservationPromise);

      try {
        const reconciled = await reconcileSessionRecord({
          dataDir,
          indexStore,
          goalStore,
          sessionId,
          isLoaded: false,
          onInterrupted: emitReconciledInterruption,
        });
        verifySessionOwnership(reconciled, projectId, workspace);

        const { resolvedDir, resolvedFile } = resolveAndVerifySessionPaths(dataDir, reconciled);
        const fileExists = existsSync(resolvedFile);

        const persistence: EngineSessionPersistenceConfig =
          !reconciled.transcriptCreated && !fileExists
            ? {
                mode: 'create',
                sessionDir: resolvedDir,
              }
            : {
                mode: 'open',
                sessionDir: resolvedDir,
                sessionFile: resolvedFile,
                expectedSessionId: sessionId,
              };

        const hostSession = await createHostForRuntime({
          sessionId,
          options: {
            ...openOptions,
            project: { projectId, workspace },
          },
          persistence,
          goalTools,
          goalToolGuard,
          enabledDeclarationTools,
          goalDeclarationSink,
          toolHostSink,
          ...(approvalGate !== undefined ? { approvalGate } : {}),
        });

        const activeSessionFile = hostSession.persistenceInfo.sessionFile;
        let finalRecord = reconciled;
        if (!fileExists && activeSessionFile) {
          const nextRelFile = toRelativeDataPath(dataDir, activeSessionFile);
          if (nextRelFile !== reconciled.sessionFile) {
            try {
              const { result } = await indexStore.mutate((draft) => {
                const target = draft.sessions[sessionId];
                if (!target) {
                  throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" not found.`);
                }
                const updated: PersistedSessionRecord = {
                  ...target,
                  sessionFile: nextRelFile,
                  updatedAt: new Date().toISOString(),
                };
                draft.sessions[sessionId] = updated;
                return updated;
              });
              finalRecord = result;
            } catch (error) {
              await hostSession.dispose();
              throw error;
            }
          }
        }

        const instance = new RuntimeSessionImpl({
          dataDir,
          indexStore,
          initialRecord: finalRecord,
          hostSession,
          hostOptions: {
            ...openOptions,
            project: { projectId, workspace },
          },
          queueConfig,
          goalTools,
          goalToolGuard,
          enabledDeclarationTools,
          goalDeclarationSink,
          toolHostSink,
          autoContinuationConfig,
          ...(approvalConfig !== undefined && approvalGate !== undefined
            ? {
                approvalConfig,
                approvalRuleStore: approvalStore,
                approvalGate,
              }
            : {}),
          getActiveGoal: () => goalStore.getActiveGoalForSession(sessionId),
          getGoalById: (goalId) => goalStore.getGoalForSession(sessionId, goalId),
          settleGoal: goalController.settleGoal,
          pauseGoalIfMatch: goalController.pauseGoalIfMatch,
          recordTrace: (trace) => traceStore.tryRecordTrace(trace),
          isRuntimeClosed: () => closed,
          emitEvent: (payload) => eventDispatcher.emit(payload),
          hasDetailSubscribers: () => eventDispatcher.hasDetailSubscribers(),
          onUnloading: (promise) => {
            registry.markUnloading(sessionId, token, promise);
          },
          onUnloaded: () => {
            registry.releaseIfTokenMatches(sessionId, token);
          },
        });
        registry.promoteToLoaded(sessionId, token, instance);
        instance.syncIdleGoalToolVisibility();
        resolveReservation(instance);
        eventDispatcher.emit({
          type: 'session_opened',
          projectId,
          sessionId,
          mode: 'open',
          status: finalRecord.status,
        });
        return instance;
      } catch (error) {
        registry.releaseIfTokenMatches(sessionId, token);
        rejectReservation(error);
        throw error;
      }
    },

    async listSessions(
      filter?: ListRuntimeSessionsFilter
    ): Promise<readonly PersistedSessionSummary[]> {
      assertOpen();
      const filterProjectId =
        filter?.projectId !== undefined
          ? validateIdentifier('projectId', filter.projectId)
          : undefined;
      const filterWorkspace =
        filter?.workspace !== undefined ? validateWorkspace(filter.workspace) : undefined;

      const snapshot = indexStore.getSnapshot();
      const candidateIds = new Set<string>();
      for (const rec of Object.values(snapshot.sessions)) {
        if (filterProjectId !== undefined && rec.projectId !== filterProjectId) {
          continue;
        }
        if (filterWorkspace !== undefined && !workspacesEqual(rec.workspace, filterWorkspace)) {
          continue;
        }
        candidateIds.add(rec.sessionId);
      }
      for (const opening of registry.listOpeningEntries()) {
        if (filterProjectId !== undefined && opening.projectId !== filterProjectId) {
          continue;
        }
        if (filterWorkspace !== undefined && !workspacesEqual(opening.workspace, filterWorkspace)) {
          continue;
        }
        candidateIds.add(opening.sessionId);
      }

      const summaries: PersistedSessionSummary[] = [];
      for (const sessionId of candidateIds) {
        const summary = await resolveQuerySummary(sessionId);
        if (!summary) {
          continue;
        }
        if (filterProjectId !== undefined && summary.projectId !== filterProjectId) {
          continue;
        }
        if (filterWorkspace !== undefined && !workspacesEqual(summary.workspace, filterWorkspace)) {
          continue;
        }
        summaries.push(summary);
      }
      return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },

    async getSession(identity: RuntimeSessionLookup): Promise<PersistedSessionSummary | undefined> {
      assertOpen();
      const projectId = validateIdentifier('projectId', identity.projectId);
      const sessionId = validateIdentifier('sessionId', identity.sessionId);
      const workspace =
        identity.workspace !== undefined ? validateWorkspace(identity.workspace) : undefined;

      const slot = registry.getSlot(sessionId);
      if (slot) {
        registry.verifySlotOwnership(slot, sessionId, projectId, workspace);
        return summarizeActiveSlot(sessionId, slot, indexStore.getSnapshot().sessions[sessionId]);
      }

      const snapshot = indexStore.getSnapshot();
      const existing = snapshot.sessions[sessionId];
      if (!existing) {
        return undefined;
      }
      verifySessionOwnership(existing, projectId, workspace);

      return resolveQuerySummary(sessionId);
    },

    async getSessionQueue(
      identity: RuntimeSessionLookup
    ): Promise<readonly RuntimeQueuedDelivery[]> {
      assertOpen();
      const projectId = validateIdentifier('projectId', identity.projectId);
      const sessionId = validateIdentifier('sessionId', identity.sessionId);
      const workspace =
        identity.workspace !== undefined ? validateWorkspace(identity.workspace) : undefined;

      const slot = registry.getSlot(sessionId);
      if (slot) {
        registry.verifySlotOwnership(slot, sessionId, projectId, workspace);
        if (slot.kind === 'loaded') {
          return slot.instance.getQueueSnapshot();
        }
        return Object.freeze([]);
      }

      const existing = indexStore.getSnapshot().sessions[sessionId];
      if (!existing) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      }
      verifySessionOwnership(existing, projectId, workspace);
      return Object.freeze([]);
    },

    async reconcileSession(identity: RuntimeSessionLookup): Promise<PersistedSessionSummary> {
      assertOpen();
      const projectId = validateIdentifier('projectId', identity.projectId);
      const sessionId = validateIdentifier('sessionId', identity.sessionId);
      const workspace =
        identity.workspace !== undefined ? validateWorkspace(identity.workspace) : undefined;

      await waitForSlotIdleIfInTransition(sessionId);

      const snapshot = indexStore.getSnapshot();
      const existing = snapshot.sessions[sessionId];
      if (!existing) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      }
      verifySessionOwnership(existing, projectId, workspace);

      const summary = await resolveQuerySummary(sessionId);
      if (!summary) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      }
      return summary;
    },

    async readSessionHistory(identity): Promise<readonly AgentMessage[]> {
      assertOpen();
      const projectId = validateIdentifier('projectId', identity.projectId);
      const sessionId = validateIdentifier('sessionId', identity.sessionId);
      const workspace =
        identity.workspace !== undefined ? validateWorkspace(identity.workspace) : undefined;

      await waitForSlotIdleIfInTransition(sessionId);

      const snapshot = indexStore.getSnapshot();
      const existing = snapshot.sessions[sessionId];
      if (!existing) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      }
      verifySessionOwnership(existing, projectId, workspace);

      const loaded = registry.getLoadedInstance(sessionId);
      if (loaded) {
        return loaded.getMessages();
      }

      const reconciled = await reconcileSessionRecord({
        dataDir,
        indexStore,
        goalStore,
        sessionId,
        isLoaded: false,
        onInterrupted: emitReconciledInterruption,
      });
      const { resolvedDir, resolvedFile } = resolveAndVerifySessionPaths(dataDir, reconciled);
      if (!reconciled.transcriptCreated && !existsSync(resolvedFile)) {
        return [];
      }

      try {
        return readSanitizedPersistedMessages({
          sessionDir: resolvedDir,
          sessionFile: resolvedFile,
          expectedSessionId: sessionId,
          cwd: reconciled.workspace,
          ...(identity.tools !== undefined ? { tools: identity.tools } : {}),
          ...(identity.redaction !== undefined ? { redaction: identity.redaction } : {}),
        });
      } catch (error) {
        mapEnginePersistenceError(error);
      }
    },

    async readSessionMessages(
      options: ReadSessionMessagesOptions
    ): Promise<RuntimeSessionMessagesPage> {
      assertOpen();
      const query = parseReadSessionMessagesQuery(options);
      const loaded = await loadVisibleSessionMessages(options);
      return buildSessionMessagesPage({
        sessionId: loaded.sessionId,
        projectId: loaded.projectId,
        workspace: loaded.workspace,
        records: loaded.messages,
        query,
      });
    },

    async readSessionMessage(
      options: ReadSessionMessageOptions
    ): Promise<RuntimeSessionMessageChunk> {
      assertOpen();
      const query = parseReadSessionMessageQuery(options);
      const loaded = await loadVisibleSessionMessages(options);
      return buildSessionMessageChunk({
        sessionId: loaded.sessionId,
        projectId: loaded.projectId,
        workspace: loaded.workspace,
        records: loaded.messages,
        query,
      });
    },

    async getExecutionTrace(options: GetExecutionTraceOptions): Promise<GetExecutionTraceResult> {
      assertOpen();
      return traceStore.getExecutionTrace(options);
    },

    async listExecutionTraces(
      options: ListExecutionTracesOptions
    ): Promise<ListExecutionTracesResult> {
      assertOpen();
      return traceStore.listExecutionTraces(options);
    },

    async resolveExecutionChain(
      options: ResolveExecutionChainOptions
    ): Promise<ResolveExecutionChainResult> {
      assertOpen();
      return traceStore.resolveExecutionChain(options);
    },

    async readExecutionMessages(
      options: ReadExecutionMessagesOptions
    ): Promise<ReadExecutionMessagesResult> {
      assertOpen();
      const query = parseReadExecutionMessagesQuery(options);
      const projectId = validateIdentifier('projectId', options.projectId);
      const sessionId = validateIdentifier('sessionId', options.sessionId);
      const workspace =
        options.workspace !== undefined ? validateWorkspace(options.workspace) : undefined;
      const record = indexStore.getSnapshot().sessions[sessionId];
      if (!record) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      }
      verifySessionOwnership(record, projectId, workspace);

      if (options.executionId === undefined) {
        return Object.freeze({
          status: 'unassociated' as const,
          sessionId: record.sessionId,
          projectId: record.projectId,
          workspace: record.workspace,
          offsetUnit: 'codePoint' as const,
          reason: 'missing_execution_id' as const,
          items: Object.freeze([] as const),
          unavailableEntries: Object.freeze([] as const),
        });
      }

      const lookup = traceStore.getExecutionTrace(options);

      if (lookup.status === 'unavailable') {
        return Object.freeze({
          status: 'unassociated' as const,
          sessionId: record.sessionId,
          projectId: record.projectId,
          workspace: record.workspace,
          offsetUnit: 'codePoint' as const,
          reason: 'trace_store_corrupt' as const,
          items: Object.freeze([] as const),
          unavailableEntries: Object.freeze([] as const),
        });
      }
      if (lookup.status === 'not_found') {
        return Object.freeze({
          status: 'unassociated' as const,
          sessionId: record.sessionId,
          projectId: record.projectId,
          workspace: record.workspace,
          offsetUnit: 'codePoint' as const,
          reason: 'execution_not_found' as const,
          items: Object.freeze([] as const),
          unavailableEntries: Object.freeze([] as const),
        });
      }
      if (lookup.status === 'ambiguous') {
        return Object.freeze({
          status: 'ambiguous' as const,
          sessionId: record.sessionId,
          projectId: record.projectId,
          workspace: record.workspace,
          offsetUnit: 'codePoint' as const,
          matchingExecutionIds: lookup.matchingExecutionIds,
          items: Object.freeze([] as const),
          unavailableEntries: Object.freeze([] as const),
        });
      }

      const { trace } = lookup;
      if (trace.entryAssociation === 'unprovable') {
        return Object.freeze({
          status: 'unassociated' as const,
          sessionId: record.sessionId,
          projectId: record.projectId,
          workspace: record.workspace,
          offsetUnit: 'codePoint' as const,
          reason: 'boundary_unprovable' as const,
          trace,
          items: Object.freeze([] as const),
          unavailableEntries: Object.freeze([] as const),
        });
      }
      if (trace.entryAssociation === 'unknown') {
        return Object.freeze({
          status: 'unassociated' as const,
          sessionId: record.sessionId,
          projectId: record.projectId,
          workspace: record.workspace,
          offsetUnit: 'codePoint' as const,
          reason: 'execution_unsettled' as const,
          trace,
          items: Object.freeze([] as const),
          unavailableEntries: Object.freeze([] as const),
        });
      }
      if (trace.assistantEntryIds.length === 0) {
        return Object.freeze({
          status: 'resolved' as const,
          sessionId: record.sessionId,
          projectId: record.projectId,
          workspace: record.workspace,
          offsetUnit: 'codePoint' as const,
          trace,
          items: Object.freeze([] as const),
          unavailableEntries: Object.freeze([] as const),
        });
      }

      const { resolvedDir, resolvedFile } = resolveAndVerifySessionPaths(dataDir, record);
      const fileExists = existsSync(resolvedFile);
      if (!record.transcriptCreated && !fileExists) {
        return Object.freeze({
          status: 'resolved' as const,
          sessionId: record.sessionId,
          projectId: record.projectId,
          workspace: record.workspace,
          offsetUnit: 'codePoint' as const,
          trace,
          items: Object.freeze([]),
          unavailableEntries: Object.freeze(
            trace.assistantEntryIds.map((entryId) =>
              Object.freeze({ entryId, reason: 'missing_in_transcript' as const })
            )
          ),
        });
      }
      if (record.transcriptCreated && !fileExists) {
        throw new RuntimeError(
          'TRANSCRIPT_MISSING',
          `Transcript file missing for session "${record.sessionId}" at "${resolvedFile}". Refusing to silently create replacement history.`
        );
      }

      try {
        const lookups = readSanitizedPersistedAssistantEntriesByIds({
          sessionDir: resolvedDir,
          sessionFile: resolvedFile,
          entryIds: trace.assistantEntryIds,
          expectedSessionId: record.sessionId,
          expectedCwd: record.workspace,
        });
        return buildResolvedExecutionMessagesResult({
          sessionId: record.sessionId,
          projectId: record.projectId,
          workspace: record.workspace,
          trace,
          lookups,
          query,
        });
      } catch (error) {
        mapEnginePersistenceError(error);
      }
    },

    createGoal: goalController.createGoal,
    getGoal: goalController.getGoal,
    getGoalResult: goalController.getGoalResult,
    listGoals: goalController.listGoals,
    updateGoal: goalController.updateGoal,
    pauseGoal: goalController.pauseGoal,
    resumeGoal: goalController.resumeGoal,
    cancelGoal: goalController.cancelGoal,

    async listApprovalRules(filter) {
      assertOpen();
      return approvalStore.listRules(filter, { verifySessionSlotOwnership });
    },

    async revokeApprovalRule(revokeOptions) {
      assertOpen();
      return approvalStore.revokeRule(revokeOptions);
    },

    async unloadSession(identity: RuntimeSessionLookup): Promise<boolean> {
      assertOpen();
      const projectId = validateIdentifier('projectId', identity.projectId);
      const sessionId = validateIdentifier('sessionId', identity.sessionId);
      const workspace =
        identity.workspace !== undefined ? validateWorkspace(identity.workspace) : undefined;

      const snapshot = indexStore.getSnapshot();
      const existing = snapshot.sessions[sessionId];
      if (existing) {
        verifySessionOwnership(existing, projectId, workspace);
      }

      const slot = registry.getSlot(sessionId);
      if (!slot) {
        return false;
      }
      registry.verifySlotOwnership(slot, sessionId, projectId, workspace);
      if (slot.kind === 'unloading') {
        await slot.promise.catch(() => undefined);
        return false;
      }
      if (slot.kind === 'opening') {
        try {
          const opened = await slot.promise;
          verifySessionOwnership(opened, projectId, workspace);
          await opened.unload();
          return true;
        } catch (error) {
          if (
            error instanceof RuntimeError &&
            (error.code === 'PROJECT_MISMATCH' || error.code === 'WORKSPACE_MISMATCH')
          ) {
            throw error;
          }
          return false;
        }
      }

      await slot.instance.unload();
      return true;
    },

    close(): Promise<RuntimeCloseResult> {
      if (closePromise) {
        return closePromise;
      }
      closed = true;

      closePromise = (async (): Promise<RuntimeCloseResult> => {
        const drained = await registry.drainAllForClose();
        await indexStore.flush();
        await goalStore.flush();
        goalStore.close();
        await approvalStore.flush();
        approvalStore.close();
        await traceStore.flush();
        traceStore.close();
        eventDispatcher.close();
        lock.release();
        return drained;
      })();

      return closePromise;
    },
  };
}
