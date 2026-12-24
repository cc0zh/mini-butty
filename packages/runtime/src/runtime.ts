import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import {
  type AgentMessage,
  type EngineSessionPersistenceConfig,
  readSanitizedPersistedMessages,
} from '@mini-butty/engine';
import { RuntimeError } from './errors.js';
import {
  mapEnginePersistenceError,
  reconcileSessionRecord,
  toSessionSummary,
} from './reconcile.js';
import { createHostForRuntime, RuntimeSessionImpl, resolveQueueConfig } from './sessionInstance.js';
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
  const loadedSessions = new Map<string, RuntimeSessionImpl>();

  const assertOpen = (): void => {
    if (closed) {
      throw new RuntimeError('RUNTIME_CLOSED', 'SessionRuntime has been closed.');
    }
  };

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
      if (loadedSessions.has(sessionId)) {
        throw new RuntimeError(
          'SESSION_ALREADY_LOADED',
          `Session "${sessionId}" is already loaded.`
        );
      }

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
        onUnloaded: () => {
          loadedSessions.delete(sessionId);
        },
      });
      loadedSessions.set(sessionId, instance);
      return instance;
    },

    async openSession(openOptions: OpenRuntimeSessionOptions): Promise<RuntimeSession> {
      assertOpen();
      const projectId = validateIdentifier('projectId', openOptions.project?.projectId);
      const workspace = validateWorkspace(openOptions.project?.workspace);
      const sessionId = validateIdentifier('sessionId', openOptions.sessionId);
      const queueConfig = resolveQueueConfig(openOptions.queue, defaultQueue);

      if (loadedSessions.has(sessionId)) {
        throw new RuntimeError(
          'SESSION_ALREADY_LOADED',
          `Session "${sessionId}" is already loaded in memory.`
        );
      }

      const snapshot = indexStore.getSnapshot();
      const initial = snapshot.sessions[sessionId];
      if (!initial) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      }
      verifyRecordOwnership(initial, projectId, workspace);

      const reconciled = await reconcileSessionRecord({
        dataDir,
        indexStore,
        sessionId,
        isLoaded: false,
      });
      verifyRecordOwnership(reconciled, projectId, workspace);

      const { resolvedDir, resolvedFile } = resolveAndVerifySessionPaths(dataDir, reconciled);
      const fileExists = existsSync(resolvedFile);

      // Empty session before first user/assistant message: Pi has not created the JSONL file yet.
      // Use mode: 'create' with the same sessionId rather than SessionManager.open() (which would mint a new ID).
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

      // Re-point sessionFile in index only if reopening an empty un-flushed session generated a new timestamp filename.
      const activeSessionFile = hostSession.persistenceInfo.sessionFile;
      let finalRecord = reconciled;
      if (!fileExists && activeSessionFile) {
        const nextRelFile = toRelativeDataPath(dataDir, activeSessionFile);
        if (nextRelFile !== reconciled.sessionFile) {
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
        onUnloaded: () => {
          loadedSessions.delete(sessionId);
        },
      });
      loadedSessions.set(sessionId, instance);
      return instance;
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
        const isLoaded = loadedSessions.has(rec.sessionId);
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

      const snapshot = indexStore.getSnapshot();
      const existing = snapshot.sessions[sessionId];
      if (!existing) {
        return undefined;
      }
      verifyRecordOwnership(existing, projectId, workspace);

      const isLoaded = loadedSessions.has(sessionId);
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

      const snapshot = indexStore.getSnapshot();
      const existing = snapshot.sessions[sessionId];
      if (!existing) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      }
      verifyRecordOwnership(existing, projectId, workspace);

      const isLoaded = loadedSessions.has(sessionId);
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

      const snapshot = indexStore.getSnapshot();
      const existing = snapshot.sessions[sessionId];
      if (!existing) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
      }
      verifyRecordOwnership(existing, projectId, workspace);

      const loaded = loadedSessions.get(sessionId);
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

      const loaded = loadedSessions.get(sessionId);
      if (!loaded) {
        return false;
      }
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
        const instances = [...loadedSessions.values()];
        const cleanupErrors: Array<{
          readonly sessionId: string;
          readonly toolName: string;
          readonly message: string;
        }> = [];

        const results = await Promise.allSettled(
          instances.map(async (inst) => {
            const disposeResult = await inst.unload({ fromRuntimeClose: true });
            return { sessionId: inst.sessionId, disposeResult };
          })
        );

        for (const item of results) {
          if (item.status === 'fulfilled') {
            for (const err of item.value.disposeResult.cleanupErrors) {
              cleanupErrors.push({
                sessionId: item.value.sessionId,
                toolName: err.toolName,
                message: err.message,
              });
            }
          }
        }

        await indexStore.flush();
        lock.release();
        return {
          unloadedSessions: instances.length,
          cleanupErrors,
        };
      })();

      return closePromise;
    },
  };
}
