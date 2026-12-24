import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  type AgentMessage,
  createExecutionHostSession,
  type EngineCompactOptions,
  type EngineCompactResult,
  type EngineContextUsage,
  type EngineEvent,
  type EngineSessionPersistenceConfig,
  type EngineStartupMetrics,
  type ExecutionHostSession,
  type HostDisposeResult,
  type HostRedactionOptions,
  type HostToolInput,
  resolveInterruptedTranscript,
} from '@mini-butty/engine';
import { RuntimeError } from './errors.js';
import { buildInterruptionInfo, mapEnginePersistenceError, toSessionSummary } from './reconcile.js';
import { resolveAndVerifySessionPaths, type SerializedIndexStore } from './storage.js';
import type {
  PersistedInterruptionInfo,
  PersistedSessionRecord,
  PersistedSessionStatus,
  PersistedSessionSummary,
  QueueCancellationReason,
  ResolveInterruptionOptions,
  RuntimeAbortResult,
  RuntimeHostSessionOptions,
  RuntimeSendOptions,
  RuntimeSendResult,
  RuntimeSession,
  SessionBusyPolicy,
  SessionQueueConfig,
} from './types.js';

const DEFAULT_MAX_QUEUE_SIZE = 32;

export interface ResolvedQueueConfig {
  readonly busyPolicy: SessionBusyPolicy;
  readonly maxQueueSize: number;
}

export function resolveQueueConfig(
  sessionQueue?: SessionQueueConfig,
  defaultQueue?: SessionQueueConfig
): ResolvedQueueConfig {
  const busyPolicy = sessionQueue?.busyPolicy ?? defaultQueue?.busyPolicy ?? 'queue';
  if (busyPolicy !== 'queue' && busyPolicy !== 'reject') {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Invalid queue.busyPolicy "${String(busyPolicy)}": expected "queue" or "reject".`
    );
  }
  const maxQueueSize =
    sessionQueue?.maxQueueSize ?? defaultQueue?.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
  if (!Number.isSafeInteger(maxQueueSize) || maxQueueSize < 1) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Invalid queue.maxQueueSize "${String(maxQueueSize)}": expected a positive safe integer.`
    );
  }
  return { busyPolicy, maxQueueSize };
}

function buildCombinedSecretValues(
  options: RuntimeHostSessionOptions
): (() => Iterable<string>) | undefined {
  const extraSecrets = options.redaction?.secretValues;
  const credStore = options.credentials;
  if (!extraSecrets && !credStore) {
    return undefined;
  }
  return () => {
    const out = new Set<string>();
    if (credStore) {
      for (const value of credStore.getSecretValues()) {
        out.add(value);
      }
    }
    if (extraSecrets) {
      const values = typeof extraSecrets === 'function' ? extraSecrets() : extraSecrets;
      for (const value of values) {
        out.add(value);
      }
    }
    return out;
  };
}

export async function createHostForRuntime(params: {
  readonly sessionId: string;
  readonly options: RuntimeHostSessionOptions;
  readonly persistence: EngineSessionPersistenceConfig;
}): Promise<ExecutionHostSession> {
  const { sessionId, options, persistence } = params;
  const resolvedTools: readonly HostToolInput[] =
    typeof options.tools === 'function'
      ? options.tools({
          ...(options.credentials !== undefined ? { credentials: options.credentials } : {}),
        })
      : (options.tools ?? []);

  const combinedSecretValues = buildCombinedSecretValues(options);
  const redaction: HostRedactionOptions | undefined =
    options.redaction !== undefined || combinedSecretValues !== undefined
      ? {
          ...options.redaction,
          ...(combinedSecretValues !== undefined ? { secretValues: combinedSecretValues } : {}),
        }
      : undefined;

  try {
    return await createExecutionHostSession({
      magpie: options.magpie,
      sessionId,
      cwd: options.project.workspace,
      ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
      ...(options.appendSystemPrompt !== undefined
        ? { appendSystemPrompt: options.appendSystemPrompt }
        : {}),
      ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
      ...(resolvedTools.length > 0 ? { tools: resolvedTools } : {}),
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      ...(redaction !== undefined ? { redaction } : {}),
      ...(options.toolOutput !== undefined ? { toolOutput: options.toolOutput } : {}),
      ...(options.compaction !== undefined ? { compaction: options.compaction } : {}),
      ...(options.disposeGracePeriodMs !== undefined
        ? { disposeGracePeriodMs: options.disposeGracePeriodMs }
        : {}),
      persistence,
    });
  } catch (error) {
    mapEnginePersistenceError(error);
  }
}

interface QueuedSendItem {
  readonly id: string;
  readonly input: string;
  readonly options: RuntimeSendOptions | undefined;
  readonly epoch: number;
  cancelled: boolean;
  settled: boolean;
  cleanupAbortListener: () => void;
  resolve: (result: RuntimeSendResult) => void;
  reject: (error: unknown) => void;
}

interface ActiveExecutionState {
  readonly kind: 'prompt' | 'compact';
  readonly runId: string;
  readonly instanceToken: number;
  readonly abortController: AbortController;
  readonly done: Promise<void>;
  markCancelled: () => void;
}

function makeCancelledSendResult(
  sessionId: string,
  runId: string,
  cancellationReason: QueueCancellationReason
): RuntimeSendResult {
  return {
    sessionId,
    runId,
    executed: false,
    outcome: 'aborted',
    settled: true,
    cancellationReason,
    text: '',
    streamedText: '',
    toolCalls: [],
    events: [],
    durationMs: 0,
  };
}

export class RuntimeSessionImpl implements RuntimeSession {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;

  readonly #dataDir: string;
  readonly #indexStore: SerializedIndexStore;
  readonly #hostOptions: RuntimeHostSessionOptions;
  readonly #queueConfig: ResolvedQueueConfig;
  readonly #isRuntimeClosed: () => boolean;
  readonly #onUnloaded: () => void;

  #hostSession: ExecutionHostSession;
  #record: PersistedSessionRecord;
  #instanceToken = 1;

  readonly #queue: QueuedSendItem[] = [];
  #activeExecution: ActiveExecutionState | undefined;
  #isAborting = false;
  #abortEpoch = 0;
  #draining = false;
  #unloading = false;
  #unloaded = false;
  #abandonedByUnloadTimeout = false;
  #unloadPromise: Promise<HostDisposeResult> | undefined;

  constructor(params: {
    readonly dataDir: string;
    readonly indexStore: SerializedIndexStore;
    readonly initialRecord: PersistedSessionRecord;
    readonly hostSession: ExecutionHostSession;
    readonly hostOptions: RuntimeHostSessionOptions;
    readonly queueConfig: ResolvedQueueConfig;
    readonly isRuntimeClosed: () => boolean;
    readonly onUnloaded: () => void;
  }) {
    this.#dataDir = params.dataDir;
    this.#indexStore = params.indexStore;
    this.#record = params.initialRecord;
    this.sessionId = params.initialRecord.sessionId;
    this.projectId = params.initialRecord.projectId;
    this.workspace = params.initialRecord.workspace;
    this.#hostSession = params.hostSession;
    this.#hostOptions = params.hostOptions;
    this.#queueConfig = params.queueConfig;
    this.#isRuntimeClosed = params.isRuntimeClosed;
    this.#onUnloaded = params.onUnloaded;
  }

  get status(): PersistedSessionStatus {
    return this.#record.status;
  }

  get isBusy(): boolean {
    return this.#activeExecution !== undefined || this.#isAborting || this.#queue.length > 0;
  }

  get isUnloaded(): boolean {
    return this.#unloaded;
  }

  get queueLength(): number {
    return this.#queue.length;
  }

  get assembledTools(): readonly string[] {
    return this.#hostSession.assembledTools;
  }

  get startupMetrics(): EngineStartupMetrics {
    return this.#hostSession.startupMetrics;
  }

  getGrantedTools(): readonly string[] {
    if (this.#unloaded || this.#unloading) {
      return [];
    }
    return this.#hostSession.getGrantedTools();
  }

  isToolGranted(toolName: string): boolean {
    if (this.#unloaded || this.#unloading) {
      return false;
    }
    return this.#hostSession.isToolGranted(toolName);
  }

  revokeTool(toolName: string): boolean {
    if (this.#unloaded || this.#unloading) {
      return false;
    }
    return this.#hostSession.revokeTool(toolName);
  }

  revokeAllTools(): void {
    if (this.#unloaded || this.#unloading) {
      return;
    }
    this.#hostSession.revokeAllTools();
  }

  getInterruption(): PersistedInterruptionInfo | undefined {
    return this.#record.interruption;
  }

  getContextUsage(): EngineContextUsage {
    return this.#hostSession.getContextUsage();
  }

  getMessages(): readonly AgentMessage[] {
    return this.#hostSession.getMessages();
  }

  #assertUsableForMutation(): void {
    if (this.#isRuntimeClosed()) {
      throw new RuntimeError('RUNTIME_CLOSED', 'SessionRuntime has been closed.');
    }
    if (this.#unloaded || this.#unloading) {
      throw new RuntimeError(
        'SESSION_UNLOADED',
        `RuntimeSession "${this.sessionId}" has already been unloaded.`
      );
    }
  }

  #cancelQueuedItems(reason: QueueCancellationReason): number {
    if (this.#queue.length === 0) {
      return 0;
    }
    const items = this.#queue.splice(0, this.#queue.length);
    for (const item of items) {
      item.cancelled = true;
      item.cleanupAbortListener();
      if (!item.settled) {
        item.settled = true;
        item.resolve(makeCancelledSendResult(this.sessionId, item.id, reason));
      }
    }
    return items.length;
  }

  async #updateRecord(
    expectedToken: number,
    updater: (current: PersistedSessionRecord) => PersistedSessionRecord
  ): Promise<PersistedSessionRecord | undefined> {
    if (this.#abandonedByUnloadTimeout || expectedToken !== this.#instanceToken) {
      return undefined;
    }
    const { result } = await this.#indexStore.mutate((draft) => {
      if (this.#abandonedByUnloadTimeout || expectedToken !== this.#instanceToken) {
        return draft.sessions[this.sessionId];
      }
      const existing = draft.sessions[this.sessionId];
      if (!existing) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${this.sessionId}" not found.`);
      }
      const updated = updater(existing);
      draft.sessions[this.sessionId] = updated;
      return updated;
    });
    if (result && !this.#abandonedByUnloadTimeout && expectedToken === this.#instanceToken) {
      this.#record = result;
    }
    return result;
  }

  async #executeQueuedItem(item: QueuedSendItem): Promise<void> {
    if (item.settled) {
      return;
    }
    if (
      item.cancelled ||
      item.epoch < this.#abortEpoch ||
      this.#unloading ||
      this.#unloaded ||
      this.#isRuntimeClosed()
    ) {
      item.settled = true;
      item.resolve(
        makeCancelledSendResult(
          this.sessionId,
          item.id,
          this.#isRuntimeClosed()
            ? 'runtime_closed'
            : this.#unloading || this.#unloaded
              ? 'session_unloaded'
              : 'session_aborted'
        )
      );
      return;
    }

    if (item.options?.signal?.aborted) {
      item.settled = true;
      item.resolve(makeCancelledSendResult(this.sessionId, item.id, 'caller_signal_aborted'));
      return;
    }

    const token = this.#instanceToken;
    const runId = item.id;
    const abortController = new AbortController();
    const callerSignal = item.options?.signal;
    const onCallerAbort = (): void => {
      abortController.abort();
    };
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const activeState: ActiveExecutionState = {
      kind: 'prompt',
      runId,
      instanceToken: token,
      abortController,
      done,
      markCancelled: () => {
        item.cancelled = true;
        abortController.abort();
      },
    };
    this.#activeExecution = activeState;

    const { resolvedFile } = resolveAndVerifySessionPaths(this.#dataDir, this.#record);

    let settleCallback: (() => void) | undefined;
    try {
      // Record in-flight BEFORE starting any model/tool execution so crash recovery sees unsettled work.
      await this.#updateRecord(token, (current) => ({
        ...current,
        status: 'in_flight',
        activeRun: {
          runId,
          kind: 'prompt',
          startedAt: new Date().toISOString(),
        },
        updatedAt: new Date().toISOString(),
      }));

      // Re-check cancellation after awaiting index persistence: if aborted/unloaded before host.prompt()
      // started, settle index cleanly back to idle and never call model/tools.
      if (
        item.cancelled ||
        item.epoch < this.#abortEpoch ||
        abortController.signal.aborted ||
        this.#unloading ||
        this.#unloaded ||
        this.#isRuntimeClosed()
      ) {
        const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
        await this.#updateRecord(token, (current) => ({
          sessionId: current.sessionId,
          projectId: current.projectId,
          workspace: current.workspace,
          projectDirKey: current.projectDirKey,
          sessionDir: current.sessionDir,
          sessionFile: current.sessionFile,
          transcriptCreated,
          status: 'idle',
          createdAt: current.createdAt,
          updatedAt: new Date().toISOString(),
          lastSettledAt: new Date().toISOString(),
        }));
        if (!item.settled) {
          item.settled = true;
          const reason: QueueCancellationReason = this.#isRuntimeClosed()
            ? 'runtime_closed'
            : this.#unloading || this.#unloaded
              ? 'session_unloaded'
              : item.options?.signal?.aborted && !this.#isAborting
                ? 'caller_signal_aborted'
                : 'session_aborted';
          settleCallback = () =>
            item.resolve(makeCancelledSendResult(this.sessionId, runId, reason));
        }
        return;
      }

      const observer = item.options?.onEvent;
      const runResult = await this.#hostSession.prompt(item.input, {
        runId,
        signal: abortController.signal,
        ...(item.options?.transientContext !== undefined
          ? { transientContext: item.options.transientContext }
          : {}),
        ...(observer
          ? {
              onEvent: (event: EngineEvent) => {
                if (this.#unloaded || this.#abandonedByUnloadTimeout || item.settled) {
                  return;
                }
                observer(event);
              },
            }
          : {}),
      });

      const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
      if (runResult.settled) {
        await this.#updateRecord(token, (current) => ({
          sessionId: current.sessionId,
          projectId: current.projectId,
          workspace: current.workspace,
          projectDirKey: current.projectDirKey,
          sessionDir: current.sessionDir,
          sessionFile: current.sessionFile,
          transcriptCreated,
          status: 'idle',
          createdAt: current.createdAt,
          updatedAt: new Date().toISOString(),
          lastSettledAt: new Date().toISOString(),
        }));
      } else {
        await this.#updateRecord(token, (current) => ({
          sessionId: current.sessionId,
          projectId: current.projectId,
          workspace: current.workspace,
          projectDirKey: current.projectDirKey,
          sessionDir: current.sessionDir,
          sessionFile: current.sessionFile,
          transcriptCreated,
          status: 'interrupted',
          createdAt: current.createdAt,
          updatedAt: new Date().toISOString(),
          ...(current.lastSettledAt !== undefined ? { lastSettledAt: current.lastSettledAt } : {}),
          interruption: buildInterruptionInfo({
            reason: 'unsettled_run',
            runId,
            unpairedToolCalls: [],
          }),
        }));
      }

      if (!item.settled) {
        item.settled = true;
        settleCallback = () =>
          item.resolve({
            ...runResult,
            executed: true,
          });
      }
    } catch (error) {
      const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
      await this.#updateRecord(token, (current) => ({
        sessionId: current.sessionId,
        projectId: current.projectId,
        workspace: current.workspace,
        projectDirKey: current.projectDirKey,
        sessionDir: current.sessionDir,
        sessionFile: current.sessionFile,
        transcriptCreated,
        status: 'interrupted',
        createdAt: current.createdAt,
        updatedAt: new Date().toISOString(),
        ...(current.lastSettledAt !== undefined ? { lastSettledAt: current.lastSettledAt } : {}),
        interruption: buildInterruptionInfo({
          reason: 'unknown_state',
          runId,
          unpairedToolCalls: [],
        }),
      })).catch(() => undefined);

      if (!item.settled) {
        item.settled = true;
        settleCallback = () => item.reject(error);
      }
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
      if (this.#activeExecution === activeState) {
        this.#activeExecution = undefined;
      }
      resolveDone();
      settleCallback?.();
    }
  }

  async #drainQueue(): Promise<void> {
    if (
      this.#draining ||
      this.#activeExecution !== undefined ||
      this.#isAborting ||
      this.#unloading ||
      this.#unloaded
    ) {
      return;
    }

    this.#draining = true;
    try {
      while (
        !this.#unloading &&
        !this.#unloaded &&
        !this.#isRuntimeClosed() &&
        !this.#isAborting &&
        this.#activeExecution === undefined &&
        this.#queue.length > 0
      ) {
        if (this.#record.status === 'interrupted') {
          this.#cancelQueuedItems('session_interrupted');
          break;
        }
        const nextItem = this.#queue[0];
        if (!nextItem) {
          break;
        }
        if (nextItem.cancelled || nextItem.epoch < this.#abortEpoch) {
          this.#queue.shift();
          nextItem.cleanupAbortListener();
          if (!nextItem.settled) {
            nextItem.settled = true;
            nextItem.resolve(
              makeCancelledSendResult(this.sessionId, nextItem.id, 'session_aborted')
            );
          }
          continue;
        }
        this.#queue.shift();
        nextItem.cleanupAbortListener();
        await this.#executeQueuedItem(nextItem);
      }
    } finally {
      this.#draining = false;
      if (
        !this.#unloading &&
        !this.#unloaded &&
        !this.#isRuntimeClosed() &&
        !this.#isAborting &&
        this.#activeExecution === undefined &&
        this.#queue.length > 0
      ) {
        void this.#drainQueue();
      }
    }
  }

  send(input: string, options?: RuntimeSendOptions): Promise<RuntimeSendResult> {
    if (typeof input !== 'string') {
      return Promise.reject(new RuntimeError('INVALID_CONFIG', 'send() input must be a string.'));
    }

    try {
      this.#assertUsableForMutation();
    } catch (error) {
      return Promise.reject(error);
    }

    if (this.#record.status === 'interrupted') {
      return Promise.reject(
        new RuntimeError(
          'SESSION_INTERRUPTED',
          `RuntimeSession "${this.sessionId}" is in interrupted state; call resolveInterruption() before sending new messages.`
        )
      );
    }

    const busyPolicy = options?.busyPolicy ?? this.#queueConfig.busyPolicy;
    if (busyPolicy !== 'queue' && busyPolicy !== 'reject') {
      return Promise.reject(
        new RuntimeError(
          'INVALID_CONFIG',
          `Invalid busyPolicy "${String(busyPolicy)}": expected "queue" or "reject".`
        )
      );
    }

    const runId = (options?.runId ?? randomUUID()).trim() || randomUUID();
    if (options?.signal?.aborted) {
      return Promise.resolve(
        makeCancelledSendResult(this.sessionId, runId, 'caller_signal_aborted')
      );
    }

    const currentlyBusy =
      this.#activeExecution !== undefined ||
      this.#isAborting ||
      this.#queue.length > 0 ||
      this.#draining;
    if (currentlyBusy) {
      if (busyPolicy === 'reject') {
        return Promise.reject(
          new RuntimeError(
            'SESSION_BUSY',
            `RuntimeSession "${this.sessionId}" is busy and busyPolicy is "reject".`
          )
        );
      }
      if (this.#queue.length >= this.#queueConfig.maxQueueSize) {
        return Promise.reject(
          new RuntimeError(
            'QUEUE_FULL',
            `RuntimeSession "${this.sessionId}" queue is full (maxQueueSize=${this.#queueConfig.maxQueueSize}).`
          )
        );
      }
    }

    return new Promise<RuntimeSendResult>((resolve, reject) => {
      const item: QueuedSendItem = {
        id: runId,
        input,
        options,
        epoch: this.#abortEpoch,
        cancelled: false,
        settled: false,
        cleanupAbortListener: () => undefined,
        resolve,
        reject,
      };

      const signal = options?.signal;
      if (signal) {
        const onAbort = (): void => {
          item.cancelled = true;
          const idx = this.#queue.indexOf(item);
          if (idx >= 0) {
            this.#queue.splice(idx, 1);
            item.cleanupAbortListener();
            if (!item.settled) {
              item.settled = true;
              item.resolve(
                makeCancelledSendResult(this.sessionId, item.id, 'caller_signal_aborted')
              );
            }
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        item.cleanupAbortListener = () => {
          signal.removeEventListener('abort', onAbort);
        };
      }

      this.#queue.push(item);
      if (
        !this.#draining &&
        this.#activeExecution === undefined &&
        !this.#isAborting &&
        !this.#unloading &&
        !this.#unloaded
      ) {
        void this.#drainQueue();
      }
    });
  }

  async compact(options?: EngineCompactOptions): Promise<EngineCompactResult> {
    this.#assertUsableForMutation();
    if (this.#record.status === 'interrupted') {
      throw new RuntimeError(
        'SESSION_INTERRUPTED',
        `RuntimeSession "${this.sessionId}" is in interrupted state; call resolveInterruption() before compacting.`
      );
    }
    if (this.isBusy) {
      throw new RuntimeError(
        'SESSION_BUSY',
        `RuntimeSession "${this.sessionId}" is busy and cannot run manual compaction.`
      );
    }

    const token = this.#instanceToken;
    const runId = (options?.runId ?? randomUUID()).trim() || randomUUID();
    const abortController = new AbortController();
    const callerSignal = options?.signal;
    const onCallerAbort = (): void => {
      abortController.abort();
    };
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    let cancelled = false;
    const activeState: ActiveExecutionState = {
      kind: 'compact',
      runId,
      instanceToken: token,
      abortController,
      done,
      markCancelled: () => {
        cancelled = true;
        abortController.abort();
      },
    };
    this.#activeExecution = activeState;

    const { resolvedFile } = resolveAndVerifySessionPaths(this.#dataDir, this.#record);

    try {
      await this.#updateRecord(token, (current) => ({
        ...current,
        status: 'in_flight',
        activeRun: {
          runId,
          kind: 'compact',
          startedAt: new Date().toISOString(),
        },
        updatedAt: new Date().toISOString(),
      }));

      if (
        cancelled ||
        abortController.signal.aborted ||
        this.#unloading ||
        this.#unloaded ||
        this.#isRuntimeClosed()
      ) {
        const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
        await this.#updateRecord(token, (current) => ({
          sessionId: current.sessionId,
          projectId: current.projectId,
          workspace: current.workspace,
          projectDirKey: current.projectDirKey,
          sessionDir: current.sessionDir,
          sessionFile: current.sessionFile,
          transcriptCreated,
          status: 'idle',
          createdAt: current.createdAt,
          updatedAt: new Date().toISOString(),
          lastSettledAt: new Date().toISOString(),
        }));
        return {
          sessionId: this.sessionId,
          runId,
          reason: 'manual',
          outcome: 'aborted',
          settled: true,
          compacted: false,
          events: [],
          durationMs: 0,
        };
      }

      const observer = options?.onEvent;
      const result = await this.#hostSession.compact({
        runId,
        signal: abortController.signal,
        ...(options?.customInstructions !== undefined
          ? { customInstructions: options.customInstructions }
          : {}),
        ...(observer
          ? {
              onEvent: (event: EngineEvent) => {
                if (this.#unloaded || this.#abandonedByUnloadTimeout) {
                  return;
                }
                observer(event);
              },
            }
          : {}),
      });

      const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
      await this.#updateRecord(token, (current) => ({
        sessionId: current.sessionId,
        projectId: current.projectId,
        workspace: current.workspace,
        projectDirKey: current.projectDirKey,
        sessionDir: current.sessionDir,
        sessionFile: current.sessionFile,
        transcriptCreated,
        status: result.settled ? 'idle' : 'interrupted',
        createdAt: current.createdAt,
        updatedAt: new Date().toISOString(),
        ...(result.settled
          ? { lastSettledAt: new Date().toISOString() }
          : {
              ...(current.lastSettledAt !== undefined
                ? { lastSettledAt: current.lastSettledAt }
                : {}),
              interruption: buildInterruptionInfo({
                reason: 'unsettled_run',
                runId,
                unpairedToolCalls: [],
              }),
            }),
      }));

      return result;
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort);
      if (this.#activeExecution === activeState) {
        this.#activeExecution = undefined;
      }
      resolveDone();
      if (
        !this.#unloading &&
        !this.#unloaded &&
        !this.#isRuntimeClosed() &&
        !this.#isAborting &&
        this.#queue.length > 0
      ) {
        void this.#drainQueue();
      }
    }
  }

  async abort(): Promise<RuntimeAbortResult> {
    if (this.#unloaded || this.#unloading) {
      return { clearedQueueCount: 0, abortedActiveRun: false };
    }

    // Atomically block further dequeueing, bump epoch, and clear all currently waiting queued items.
    this.#isAborting = true;
    this.#abortEpoch += 1;
    const clearedQueueCount = this.#cancelQueuedItems('session_aborted');

    const pendingActive = this.#activeExecution;
    const abortedActiveRun = pendingActive !== undefined;
    if (pendingActive) {
      pendingActive.markCancelled();
    }

    try {
      await this.#hostSession.abort();
      if (pendingActive) {
        await pendingActive.done.catch(() => undefined);
      }
    } finally {
      this.#isAborting = false;
    }

    if (
      !this.#unloading &&
      !this.#unloaded &&
      !this.#isRuntimeClosed() &&
      this.#queue.length > 0 &&
      this.#record.status !== 'interrupted'
    ) {
      void this.#drainQueue();
    }

    return { clearedQueueCount, abortedActiveRun };
  }

  async resolveInterruption(options: ResolveInterruptionOptions): Promise<PersistedSessionSummary> {
    this.#assertUsableForMutation();
    if (this.isBusy) {
      throw new RuntimeError(
        'SESSION_BUSY',
        `Cannot resolve interruption while session "${this.sessionId}" is busy.`
      );
    }
    if (this.#record.status !== 'interrupted') {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `RuntimeSession "${this.sessionId}" is not in interrupted state (current status: "${this.#record.status}").`
      );
    }

    const strategy = options.strategy;
    if (
      strategy !== 'acknowledge' &&
      strategy !== 'close-unpaired-tool-calls' &&
      strategy !== 'discard-unsettled-turn'
    ) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Invalid interruption resolution strategy "${String(strategy)}".`
      );
    }

    const unpairedCount = this.#record.interruption?.unpairedToolCalls.length ?? 0;
    if (strategy === 'acknowledge' && unpairedCount > 0) {
      throw new RuntimeError(
        'SESSION_INTERRUPTED',
        `Session "${this.sessionId}" has ${unpairedCount} unpaired tool call(s); explicitly choose "close-unpaired-tool-calls" or "discard-unsettled-turn".`
      );
    }

    const { resolvedDir, resolvedFile } = resolveAndVerifySessionPaths(this.#dataDir, this.#record);
    const fileExists = existsSync(resolvedFile);

    if (strategy !== 'acknowledge' && fileExists) {
      try {
        resolveInterruptedTranscript({
          sessionDir: resolvedDir,
          sessionFile: resolvedFile,
          expectedSessionId: this.sessionId,
          expectedCwd: this.workspace,
          cwd: this.workspace,
          strategy,
        });
      } catch (error) {
        mapEnginePersistenceError(error);
      }

      // Reload the underlying host session cleanly so in-memory messages stay synchronized with JSONL.
      await this.#hostSession.dispose();
      this.#instanceToken += 1;
      const persistence: EngineSessionPersistenceConfig = {
        mode: 'open',
        sessionDir: resolvedDir,
        sessionFile: resolvedFile,
        expectedSessionId: this.sessionId,
      };
      this.#hostSession = await createHostForRuntime({
        sessionId: this.sessionId,
        options: this.#hostOptions,
        persistence,
      });
    }

    const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
    const updated = await this.#updateRecord(this.#instanceToken, (current) => ({
      sessionId: current.sessionId,
      projectId: current.projectId,
      workspace: current.workspace,
      projectDirKey: current.projectDirKey,
      sessionDir: current.sessionDir,
      sessionFile: current.sessionFile,
      transcriptCreated,
      status: 'idle',
      createdAt: current.createdAt,
      updatedAt: new Date().toISOString(),
      lastSettledAt: new Date().toISOString(),
    }));

    return toSessionSummary(updated ?? this.#record, true);
  }

  unload(internalOptions?: { readonly fromRuntimeClose?: boolean }): Promise<HostDisposeResult> {
    if (this.#unloadPromise) {
      return this.#unloadPromise;
    }

    this.#unloading = true;
    const cancelReason: QueueCancellationReason = internalOptions?.fromRuntimeClose
      ? 'runtime_closed'
      : 'session_unloaded';
    this.#abortEpoch += 1;
    this.#cancelQueuedItems(cancelReason);

    const pendingActive = this.#activeExecution;
    if (pendingActive) {
      pendingActive.markCancelled();
    }

    this.#unloadPromise = (async (): Promise<HostDisposeResult> => {
      const disposeResult = await this.#hostSession.dispose();

      // If the active run settled cleanly within disposeGracePeriodMs, wait a microtask for its
      // index settlement; otherwise mark abandoned & interrupted so late hung tools cannot reset to idle.
      if (pendingActive) {
        let settledBeforeUnload = false;
        await Promise.race([
          pendingActive.done.then(() => {
            settledBeforeUnload = true;
          }),
          Promise.resolve().then(() => undefined),
        ]);

        if (!settledBeforeUnload) {
          this.#abandonedByUnloadTimeout = true;
          const { resolvedFile } = resolveAndVerifySessionPaths(this.#dataDir, this.#record);
          const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
          await this.#indexStore
            .mutate((draft) => {
              const current = draft.sessions[this.sessionId];
              if (!current) {
                return;
              }
              draft.sessions[this.sessionId] = {
                sessionId: current.sessionId,
                projectId: current.projectId,
                workspace: current.workspace,
                projectDirKey: current.projectDirKey,
                sessionDir: current.sessionDir,
                sessionFile: current.sessionFile,
                transcriptCreated,
                status: 'interrupted',
                createdAt: current.createdAt,
                updatedAt: new Date().toISOString(),
                ...(current.lastSettledAt !== undefined
                  ? { lastSettledAt: current.lastSettledAt }
                  : {}),
                interruption: buildInterruptionInfo({
                  reason: 'unsettled_run',
                  runId: pendingActive.runId,
                  unpairedToolCalls: [],
                }),
              };
            })
            .catch(() => undefined);
        }
      }

      this.#unloaded = true;
      this.#onUnloaded();
      return disposeResult;
    })();

    return this.#unloadPromise;
  }
}
