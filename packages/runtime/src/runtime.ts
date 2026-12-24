import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import {
  type AgentMessage,
  type EngineSessionPersistenceConfig,
  readSanitizedPersistedMessages,
} from '@mini-butty/engine';
import { RuntimeError } from './errors.js';
import { resolveQueueConfig } from './lifecycle.js';
import {
  mapEnginePersistenceError,
  reconcileSessionRecord,
  toSessionSummary,
} from './reconcile.js';
import { SessionRegistry } from './registry.js';
import { createHostForRuntime, RuntimeSessionImpl } from './sessionInstance.js';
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
  workspacesEqual,
} from './storage.js';
import type {
  CreateRuntimeSessionOptions,
  CreateSessionRuntimeOptions,
  ListRuntimeSessionsFilter,
  OpenRuntimeSessionOptions,
  PersistedSessionRecord,
  PersistedSessionSummary,
  RuntimeCloseResult,
  RuntimeSession,
  RuntimeSessionLookup,
  SessionRuntime,
} from './types.js';

function verifyRecordOwnership(
  record: PersistedSessionRecord,
  projectId: string,
  workspace?: string
): void {
  if (record.projectId !== projectId) {
    throw new RuntimeError(
      'PROJECT_MISMATCH',
      `Session "${record.sessionId}" does not belong to project "${projectId}".`
    );
  }
  if (workspace !== undefined && !workspacesEqual(record.workspace, workspace)) {
    throw new RuntimeError(
      'WORKSPACE_MISMATCH',
      `Session "${record.sessionId}" workspace mismatch for project "${projectId}".`
    );
  }
}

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
  try {
    indexStore = new SerializedIndexStore(dataDir);
  } catch (error) {
    lock.release();
    throw error;
  }

  let closed = false;
  let closePromise: Promise<RuntimeCloseResult> | undefined;
  const registry = new SessionRegistry();

  const assertOpen = (): void => {
    if (closed) {
      throw new RuntimeError('RUNTIME_CLOSED', 'SessionRuntime has been closed.');
    }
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

  return {
    get dataDir(): string {
      return dataDir;
    },
    get isClosed(): boolean {
      return closed;
    },

    async createSession(createOptions: CreateRuntimeSessionOptions): Promise<RuntimeSession> {
      assertOpen();
      const projectId = validateIdentifier('projectId', createOptions.project?.projectId);
      const workspace = validateWorkspace(createOptions.project?.workspace);
      const sessionId =
        createOptions.sessionId !== undefined
          ? validateIdentifier('sessionId', createOptions.sessionId)
          : randomUUID();
      const queueConfig = resolveQueueConfig(createOptions.queue, defaultQueue);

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
      const token = registry.reserve(sessionId, 'create', reservationPromise);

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
          isRuntimeClosed: () => closed,
          onUnloading: (promise) => {
            registry.markUnloading(sessionId, token, promise);
          },
          onUnloaded: () => {
            registry.releaseIfTokenMatches(sessionId, token);
          },
        });
        registry.promoteToLoaded(sessionId, token, instance);
        resolveReservation(instance);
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
      const queueConfig = resolveQueueConfig(openOptions.queue, defaultQueue);

      const snapshot = indexStore.getSnapshot();
      const initial = snapshot.sessions[sessionId];
      if (!initial) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      }
      verifyRecordOwnership(initial, projectId, workspace);

      let resolveReservation!: (inst: RuntimeSessionImpl) => void;
      let rejectReservation!: (err: unknown) => void;
      const reservationPromise = new Promise<RuntimeSessionImpl>((resolve, reject) => {
        resolveReservation = resolve;
        rejectReservation = reject;
      });
      reservationPromise.catch(() => undefined);

      // Synchronously claim single-flight ownership BEFORE any await.
      const token = registry.reserve(sessionId, 'open', reservationPromise);

      try {
        const reconciled = await reconcileSessionRecord({
          dataDir,
          indexStore,
          sessionId,
          isLoaded: false,
        });
        verifyRecordOwnership(reconciled, projectId, workspace);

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
          isRuntimeClosed: () => closed,
          onUnloading: (promise) => {
            registry.markUnloading(sessionId, token, promise);
          },
          onUnloaded: () => {
            registry.releaseIfTokenMatches(sessionId, token);
          },
        });
        registry.promoteToLoaded(sessionId, token, instance);
        resolveReservation(instance);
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
      const summaries: PersistedSessionSummary[] = [];
      for (const rec of Object.values(snapshot.sessions)) {
        if (filterProjectId !== undefined && rec.projectId !== filterProjectId) {
          continue;
        }
        if (filterWorkspace !== undefined && !workspacesEqual(rec.workspace, filterWorkspace)) {
          continue;
        }
        await waitForSlotIdleIfInTransition(rec.sessionId);
        const isLoaded = registry.isLoaded(rec.sessionId);
        const current = await reconcileSessionRecord({
          dataDir,
          indexStore,
          sessionId: rec.sessionId,
          isLoaded,
        });
        summaries.push(toSessionSummary(current, isLoaded));
      }
      return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },

    async getSession(identity: RuntimeSessionLookup): Promise<PersistedSessionSummary | undefined> {
      assertOpen();
      const projectId = validateIdentifier('projectId', identity.projectId);
      const sessionId = validateIdentifier('sessionId', identity.sessionId);
      const workspace =
        identity.workspace !== undefined ? validateWorkspace(identity.workspace) : undefined;

      await waitForSlotIdleIfInTransition(sessionId);

      const snapshot = indexStore.getSnapshot();
      const existing = snapshot.sessions[sessionId];
      if (!existing) {
        return undefined;
      }
      verifyRecordOwnership(existing, projectId, workspace);

      const isLoaded = registry.isLoaded(sessionId);
      const reconciled = await reconcileSessionRecord({
        dataDir,
        indexStore,
        sessionId,
        isLoaded,
      });
      return toSessionSummary(reconciled, isLoaded);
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
      verifyRecordOwnership(existing, projectId, workspace);

      const isLoaded = registry.isLoaded(sessionId);
      const reconciled = await reconcileSessionRecord({
        dataDir,
        indexStore,
        sessionId,
        isLoaded,
      });
      return toSessionSummary(reconciled, isLoaded);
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
      verifyRecordOwnership(existing, projectId, workspace);

      const loaded = registry.getLoadedInstance(sessionId);
      if (loaded) {
        return loaded.getMessages();
      }

      const reconciled = await reconcileSessionRecord({
        dataDir,
        indexStore,
        sessionId,
        isLoaded: false,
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

    async unloadSession(identity: RuntimeSessionLookup): Promise<boolean> {
      assertOpen();
      const projectId = validateIdentifier('projectId', identity.projectId);
      const sessionId = validateIdentifier('sessionId', identity.sessionId);
      const workspace =
        identity.workspace !== undefined ? validateWorkspace(identity.workspace) : undefined;

      const snapshot = indexStore.getSnapshot();
      const existing = snapshot.sessions[sessionId];
      if (existing) {
        verifyRecordOwnership(existing, projectId, workspace);
      }

      const slot = registry.getSlot(sessionId);
      if (!slot) {
        return false;
      }
      if (slot.kind === 'unloading') {
        await slot.promise.catch(() => undefined);
        return false;
      }
      if (slot.kind === 'opening') {
        try {
          const opened = await slot.promise;
          await opened.unload();
          return true;
        } catch {
          return false;
        }
      }

      const loaded = slot.instance;
      if (loaded.projectId !== projectId) {
        throw new RuntimeError(
          'PROJECT_MISMATCH',
          `Session "${sessionId}" does not belong to project "${projectId}".`
        );
      }
      if (workspace !== undefined && !workspacesEqual(loaded.workspace, workspace)) {
        throw new RuntimeError(
          'WORKSPACE_MISMATCH',
          `Session "${sessionId}" workspace mismatch for project "${projectId}".`
        );
      }

      await loaded.unload();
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
        lock.release();
        return drained;
      })();

      return closePromise;
    },
  };
}
