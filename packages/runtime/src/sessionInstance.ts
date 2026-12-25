import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  type AgentMessage,
  createExecutionHostSession,
  type EngineCompactOptions,
  type EngineCompactResult,
  type EngineContextUsage,
  type EngineEvent,
  type EngineRunResult,
  type EngineSessionPersistenceConfig,
  type EngineStartupMetrics,
  type ExecutionHostSession,
  type HostDisposeResult,
  type HostRedactionOptions,
  type HostToolInput,
  resolveInterruptedTranscript,
} from '@mini-butty/engine';
import {
  buildQueueSnapshot,
  computeDeliveryPayloadDigest,
  DeliveryLedger,
  deriveIsolatedResultPromise,
  guardResultPromise,
  normalizeDeliveryId,
  requireDeliveryId,
  snapshotTransientContext,
  type TerminalDeliveryStatus,
} from './delivery.js';
import { RuntimeError } from './errors.js';
import {
  type ActiveRunHandle,
  createDeferredSignal,
  extractActiveRunInfo,
  makeCancelledSendResult,
  type QueuedSendItem,
  type ResolvedQueueConfig,
  type ResolvingHandle,
  type SessionLifecycleState,
} from './lifecycle.js';
import {
  buildIdleSessionRecord,
  buildInterruptedSessionRecord,
  buildInterruptionInfo,
  type LiveSessionSummaryOverlay,
  mapEnginePersistenceError,
  refreshInterruptionFromTranscript,
  toSessionSummary,
} from './reconcile.js';
import {
  resolveAndVerifySessionPaths,
  type SerializedIndexStore,
  toRelativeDataPath,
} from './storage.js';
import type {
  InterruptionReason,
  PersistedInterruptionInfo,
  PersistedSessionRecord,
  PersistedSessionStatus,
  PersistedSessionSummary,
  QueueCancellationReason,
  ResolveInterruptionOptions,
  RuntimeAbortResult,
  RuntimeDeliveryReceipt,
  RuntimeDeliveryStatus,
  RuntimeHostSessionOptions,
  RuntimeQueuedDelivery,
  RuntimeSendOptions,
  RuntimeSendResult,
  RuntimeSession,
  RuntimeWithdrawResult,
} from './types.js';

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

export class RuntimeSessionImpl implements RuntimeSession {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;

  readonly #dataDir: string;
  readonly #indexStore: SerializedIndexStore;
  readonly #hostOptions: RuntimeHostSessionOptions;
  readonly #queueConfig: ResolvedQueueConfig;
  readonly #isRuntimeClosed: () => boolean;
  readonly #onUnloading: (promise: Promise<HostDisposeResult>) => void;
  readonly #onUnloaded: () => void;

  #hostSession: ExecutionHostSession;
  #record: PersistedSessionRecord;
  #state: SessionLifecycleState;
  readonly #queue: QueuedSendItem[] = [];
  readonly #deliveryLedger = new DeliveryLedger();

  constructor(params: {
    readonly dataDir: string;
    readonly indexStore: SerializedIndexStore;
    readonly initialRecord: PersistedSessionRecord;
    readonly hostSession: ExecutionHostSession;
    readonly hostOptions: RuntimeHostSessionOptions;
    readonly queueConfig: ResolvedQueueConfig;
    readonly isRuntimeClosed: () => boolean;
    readonly onUnloading: (promise: Promise<HostDisposeResult>) => void;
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
    this.#onUnloading = params.onUnloading;
    this.#onUnloaded = params.onUnloaded;

    this.#state =
      params.initialRecord.status === 'interrupted'
        ? {
            phase: 'interrupted',
            info:
              params.initialRecord.interruption ??
              buildInterruptionInfo({ reason: 'unknown_state', unpairedToolCalls: [] }),
          }
        : { phase: 'idle' };
  }

  #phase(): SessionLifecycleState['phase'] {
    return this.#state.phase;
  }

  get status(): PersistedSessionStatus {
    const phase = this.#phase();
    return phase === 'interrupted' || phase === 'resolving' ? 'interrupted' : this.#record.status;
  }

  get isBusy(): boolean {
    const phase = this.#phase();
    return (
      phase === 'running' || phase === 'aborting' || phase === 'resolving' || this.#queue.length > 0
    );
  }

  get isUnloaded(): boolean {
    return this.#phase() === 'unloaded';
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
    const phase = this.#phase();
    if (phase === 'unloading' || phase === 'unloaded') {
      return [];
    }
    return this.#hostSession.getGrantedTools();
  }

  isToolGranted(toolName: string): boolean {
    const phase = this.#phase();
    return (
      phase !== 'unloading' && phase !== 'unloaded' && this.#hostSession.isToolGranted(toolName)
    );
  }

  revokeTool(toolName: string): boolean {
    const phase = this.#phase();
    if (phase === 'unloading' || phase === 'unloaded') {
      return false;
    }
    return this.#hostSession.revokeTool(toolName);
  }

  revokeAllTools(): void {
    const phase = this.#phase();
    if (phase === 'unloading' || phase === 'unloaded') {
      return;
    }
    this.#hostSession.revokeAllTools();
  }

  getInterruption(): PersistedInterruptionInfo | undefined {
    if (this.#state.phase === 'interrupted') {
      return this.#state.info;
    }
    if (this.#state.phase === 'resolving') {
      return this.#state.resolving.previousInfo;
    }
    return this.#record.interruption;
  }

  getLiveSnapshot(): {
    readonly record: PersistedSessionRecord;
    readonly overlay: LiveSessionSummaryOverlay;
  } {
    const phase = this.#phase();
    const activeRun = extractActiveRunInfo(this.#state);
    const interruption = this.getInterruption();
    return {
      record: this.#record,
      overlay: {
        status: this.status,
        phase,
        isLoaded: phase !== 'unloading' && phase !== 'unloaded',
        isBusy: this.isBusy,
        queueLength: this.#queue.length,
        ...(activeRun !== undefined ? { activeRun } : {}),
        ...(interruption !== undefined ? { interruption } : {}),
      },
    };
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
    const phase = this.#phase();
    if (phase === 'unloading' || phase === 'unloaded') {
      throw new RuntimeError(
        'SESSION_UNLOADED',
        `RuntimeSession "${this.sessionId}" has already been unloaded.`
      );
    }
  }

  #settleCancelledQueueItem(
    item: QueuedSendItem,
    reason: QueueCancellationReason,
    status: TerminalDeliveryStatus = 'aborted'
  ): void {
    item.cancelled = true;
    item.cleanupAbortListener();
    if (item.settled) {
      return;
    }
    item.settled = true;
    const cancelled = makeCancelledSendResult(this.sessionId, item.deliveryId, item.id, reason);
    const phase = this.#phase();
    if (phase !== 'unloading' && phase !== 'unloaded') {
      this.#deliveryLedger.markSettledResolved(item.deliveryId, status, cancelled);
    }
    item.resolve(cancelled);
  }

  #cancelQueuedItems(reason: QueueCancellationReason): number {
    if (this.#queue.length === 0) {
      return 0;
    }
    const items = this.#queue.splice(0, this.#queue.length);
    for (const item of items) {
      this.#settleCancelledQueueItem(item, reason);
    }
    return items.length;
  }

  async #mutateRecord(
    updater: (current: PersistedSessionRecord) => PersistedSessionRecord
  ): Promise<PersistedSessionRecord> {
    const { result } = await this.#indexStore.mutate((draft) => {
      const existing = draft.sessions[this.sessionId];
      if (!existing) {
        throw new RuntimeError('SESSION_NOT_FOUND', `Session "${this.sessionId}" not found.`);
      }
      const updated = updater(existing);
      draft.sessions[this.sessionId] = updated;
      return updated;
    });
    this.#record = result;
    return result;
  }

  #enterInterruptedInMemory(runId: string, reason: InterruptionReason): PersistedInterruptionInfo {
    const info = buildInterruptionInfo({ reason, runId, unpairedToolCalls: [] });
    const phase = this.#phase();
    if (phase !== 'unloading' && phase !== 'unloaded') {
      this.#state = { phase: 'interrupted', info };
    }
    this.#cancelQueuedItems('session_interrupted');
    return info;
  }

  #createActiveHandle(
    runId: string,
    kind: 'prompt' | 'compact',
    externalSignal: AbortSignal | undefined,
    deliveryId?: string
  ): { readonly handle: ActiveRunHandle; readonly cleanupSignal: () => void } {
    const abortController = new AbortController();
    const onExternalAbort = (): void => {
      abortController.abort();
    };
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    const handle: ActiveRunHandle = {
      runId,
      ...(deliveryId !== undefined ? { deliveryId } : {}),
      kind,
      startedAt: new Date().toISOString(),
      hostInstance: this.#hostSession,
      abortController,
      hostFinished: createDeferredSignal<void>(),
      done: createDeferredSignal<void>(),
    };
    return {
      handle,
      cleanupSignal: () => {
        externalSignal?.removeEventListener('abort', onExternalAbort);
      },
    };
  }

  #canDeliverEventsFor(active: ActiveRunHandle): boolean {
    const phase = this.#phase();
    return (
      phase !== 'unloading' &&
      phase !== 'unloaded' &&
      this.#hostSession === active.hostInstance &&
      !active.hostFinished.isSettled()
    );
  }

  async #runManagedExecution<TResult extends { readonly settled: boolean }>(params: {
    readonly active: ActiveRunHandle;
    readonly cleanupSignal: () => void;
    readonly isItemCancelled?: () => boolean;
    readonly callerSignalAborted?: () => boolean;
    readonly runOnHost: () => Promise<TResult>;
    readonly onPreExecCancelled: (reason: QueueCancellationReason) => TResult;
  }): Promise<TResult> {
    const { active, cleanupSignal, runOnHost, onPreExecCancelled } = params;
    const { resolvedFile } = resolveAndVerifySessionPaths(this.#dataDir, this.#record);

    try {
      // 1. Pre-execution in_flight persistence: write failures here mean zero model/tool execution occurred.
      try {
        await this.#mutateRecord((current) => ({
          ...current,
          status: 'in_flight',
          activeRun: {
            runId: active.runId,
            kind: active.kind,
            startedAt: active.startedAt,
          },
          updatedAt: new Date().toISOString(),
        }));
      } catch (preExecWriteError) {
        active.hostFinished.resolve();
        const phase = this.#phase();
        if (phase === 'running' || phase === 'aborting') {
          this.#state = { phase: 'idle' };
        }
        throw preExecWriteError;
      }

      // 2. Re-check cancellation right after in_flight write before calling Host.
      const phaseAfterWrite = this.#phase();
      if (
        params.isItemCancelled?.() ||
        active.abortController.signal.aborted ||
        phaseAfterWrite === 'aborting' ||
        phaseAfterWrite === 'unloading' ||
        phaseAfterWrite === 'unloaded' ||
        this.#isRuntimeClosed()
      ) {
        active.hostFinished.resolve();
        const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
        try {
          if (this.#phase() !== 'unloaded') {
            await this.#mutateRecord((current) =>
              buildIdleSessionRecord(current, transcriptCreated)
            );
          }
          const phaseNow = this.#phase();
          if (phaseNow === 'running' || phaseNow === 'aborting') {
            this.#state = { phase: 'idle' };
          }
        } catch {
          const info = this.#enterInterruptedInMemory(active.runId, 'unknown_state');
          this.#record = buildInterruptedSessionRecord(this.#record, transcriptCreated, info);
        }

        const currentPhase = this.#phase();
        const reason: QueueCancellationReason = this.#isRuntimeClosed()
          ? 'runtime_closed'
          : currentPhase === 'unloading' || currentPhase === 'unloaded'
            ? 'session_unloaded'
            : params.callerSignalAborted?.() && currentPhase !== 'aborting'
              ? 'caller_signal_aborted'
              : 'session_aborted';
        return onPreExecCancelled(reason);
      }

      // 3. Execute on Host and resolve `hostFinished` immediately when Host settles/throws.
      let result: TResult | undefined;
      let hostError: unknown;
      let hasHostError = false;
      try {
        result = await runOnHost();
      } catch (err) {
        hasHostError = true;
        hostError = err;
      } finally {
        active.hostFinished.resolve();
      }

      // If unload() timed out past disposeGracePeriodMs, do not touch disk or overwrite unloaded state.
      if (this.#phase() === 'unloaded') {
        if (hasHostError) {
          throw hostError;
        }
        return result as TResult;
      }

      const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);

      if (!hasHostError && result?.settled) {
        try {
          await this.#mutateRecord((current) => buildIdleSessionRecord(current, transcriptCreated));
          const phaseNow = this.#phase();
          if (phaseNow === 'running' || phaseNow === 'aborting') {
            this.#state = { phase: 'idle' };
          }
          return result;
        } catch (settlementWriteError) {
          // Post-execution settlement failed while disk remains in_flight -> force blocking interrupted state.
          const info = this.#enterInterruptedInMemory(active.runId, 'unknown_state');
          this.#record = buildInterruptedSessionRecord(this.#record, transcriptCreated, info);
          throw settlementWriteError;
        }
      }

      const info = this.#enterInterruptedInMemory(
        active.runId,
        hasHostError ? 'unknown_state' : 'unsettled_run'
      );
      this.#record = buildInterruptedSessionRecord(this.#record, transcriptCreated, info);
      await this.#mutateRecord((current) =>
        buildInterruptedSessionRecord(current, transcriptCreated, info)
      ).catch(() => undefined);

      if (hasHostError) {
        throw hostError;
      }
      return result as TResult;
    } finally {
      cleanupSignal();
      active.hostFinished.resolve();
      active.done.resolve();
    }
  }

  #scheduleNext(): void {
    while (this.#phase() === 'idle' && this.#queue.length > 0) {
      if (this.#isRuntimeClosed()) {
        this.#cancelQueuedItems('runtime_closed');
        return;
      }
      const next = this.#queue.shift();
      if (!next) {
        return;
      }
      next.cleanupAbortListener();
      if (next.cancelled || next.settled) {
        this.#settleCancelledQueueItem(next, 'session_aborted');
        continue;
      }
      if (next.signal?.aborted) {
        this.#settleCancelledQueueItem(next, 'caller_signal_aborted');
        continue;
      }

      const { handle, cleanupSignal } = this.#createActiveHandle(
        next.id,
        'prompt',
        next.signal,
        next.deliveryId
      );
      this.#deliveryLedger.markRunning(next.deliveryId);
      this.#state = { phase: 'running', active: handle };
      void this.#executePromptItem(next, handle, cleanupSignal);
      return;
    }
  }

  async #executePromptItem(
    item: QueuedSendItem,
    active: ActiveRunHandle,
    cleanupSignal: () => void
  ): Promise<void> {
    let settleItem: (() => void) | undefined;
    let settledOutcome:
      | {
          readonly kind: 'resolved';
          readonly status: 'completed' | 'aborted' | 'failed';
          readonly result: RuntimeSendResult;
        }
      | { readonly kind: 'rejected'; readonly error: unknown }
      | undefined;

    try {
      const observer = item.onEvent;
      let preExecCancelledResult: RuntimeSendResult | undefined;
      const runResult = await this.#runManagedExecution<EngineRunResult>({
        active,
        cleanupSignal,
        isItemCancelled: () => item.cancelled,
        callerSignalAborted: () => item.signal?.aborted === true,
        runOnHost: () =>
          active.hostInstance.prompt(item.input, {
            runId: active.runId,
            signal: active.abortController.signal,
            ...(item.transientContext !== undefined
              ? { transientContext: item.transientContext }
              : {}),
            ...(observer
              ? {
                  onEvent: (event: EngineEvent) => {
                    if (!item.settled && this.#canDeliverEventsFor(active)) {
                      return observer(event);
                    }
                    return undefined;
                  },
                }
              : {}),
          }),
        onPreExecCancelled: (reason) => {
          preExecCancelledResult = makeCancelledSendResult(
            this.sessionId,
            item.deliveryId,
            active.runId,
            reason
          );
          return {
            sessionId: this.sessionId,
            runId: active.runId,
            outcome: 'aborted',
            settled: true,
            text: '',
            streamedText: '',
            toolCalls: [],
            events: [],
            durationMs: 0,
          };
        },
      });

      if (!item.settled) {
        item.settled = true;
        const finalResult: RuntimeSendResult = preExecCancelledResult ?? {
          ...runResult,
          deliveryId: item.deliveryId,
          executed: true,
        };
        const status = preExecCancelledResult ? 'aborted' : runResult.outcome;
        settledOutcome = { kind: 'resolved', status, result: finalResult };
        settleItem = () => item.resolve(finalResult);
      }
    } catch (error) {
      if (!item.settled) {
        item.settled = true;
        settledOutcome = { kind: 'rejected', error };
        settleItem = () => item.reject(error);
      }
    } finally {
      if (settledOutcome && this.#phase() !== 'unloading' && this.#phase() !== 'unloaded') {
        if (settledOutcome.kind === 'resolved') {
          this.#deliveryLedger.markSettledResolved(
            item.deliveryId,
            settledOutcome.status,
            settledOutcome.result
          );
        } else {
          this.#deliveryLedger.markSettledRejected(item.deliveryId, settledOutcome.error);
        }
      }
      settleItem?.();
      if (this.#phase() === 'idle' && this.#queue.length > 0) {
        this.#scheduleNext();
      }
    }
  }

  #acceptDelivery(input: string, options?: RuntimeSendOptions): RuntimeDeliveryReceipt {
    if (typeof input !== 'string') {
      throw new RuntimeError('INVALID_CONFIG', 'send() input must be a string.');
    }

    this.#assertUsableForMutation();

    const deliveryId = normalizeDeliveryId(options?.deliveryId);
    const busyPolicy = options?.busyPolicy ?? this.#queueConfig.busyPolicy;
    if (busyPolicy !== 'queue' && busyPolicy !== 'reject') {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Invalid busyPolicy "${String(busyPolicy)}": expected "queue" or "reject".`
      );
    }

    const explicitRunId =
      typeof options?.runId === 'string' && options.runId.trim().length > 0
        ? options.runId.trim()
        : undefined;
    const transientContextSnapshot = snapshotTransientContext(options?.transientContext);
    const payloadDigest = computeDeliveryPayloadDigest(
      input,
      explicitRunId,
      transientContextSnapshot
    );

    const existing = this.#deliveryLedger.lookup(deliveryId);
    if (existing) {
      const queueIndex =
        existing.kind === 'active'
          ? this.#queue.findIndex((queued) => queued.deliveryId === deliveryId)
          : -1;
      return this.#deliveryLedger.buildDeduplicatedReceipt({
        sessionId: this.sessionId,
        deliveryId,
        payloadDigest,
        entry: existing,
        queueIndex,
      });
    }

    const phase = this.#phase();
    if (phase === 'interrupted' || phase === 'resolving') {
      throw new RuntimeError(
        'SESSION_INTERRUPTED',
        `RuntimeSession "${this.sessionId}" is in interrupted state; call resolveInterruption() before sending new messages.`
      );
    }

    if (this.isBusy) {
      if (busyPolicy === 'reject') {
        throw new RuntimeError(
          'SESSION_BUSY',
          `RuntimeSession "${this.sessionId}" is busy and busyPolicy is "reject".`
        );
      }
      if (this.#queue.length >= this.#queueConfig.maxQueueSize) {
        throw new RuntimeError(
          'QUEUE_FULL',
          `RuntimeSession "${this.sessionId}" queue is full (maxQueueSize=${this.#queueConfig.maxQueueSize}).`
        );
      }
    }

    const runId = explicitRunId ?? randomUUID();
    const acceptedAt = new Date().toISOString();

    if (options?.signal?.aborted) {
      const cancelled = makeCancelledSendResult(
        this.sessionId,
        deliveryId,
        runId,
        'caller_signal_aborted'
      );
      this.#deliveryLedger.recordPreSettled({
        deliveryId,
        runId,
        acceptedAt,
        payloadDigest,
        status: 'aborted',
        result: cancelled,
      });
      return {
        sessionId: this.sessionId,
        deliveryId,
        runId,
        acceptedAt,
        initialStatus: 'aborted',
        deduplicated: false,
        result: Promise.resolve(cancelled),
      };
    }

    let resolveItem!: (result: RuntimeSendResult) => void;
    let rejectItem!: (error: unknown) => void;
    const settlementPromise = guardResultPromise(
      new Promise<RuntimeSendResult>((resolve, reject) => {
        resolveItem = resolve;
        rejectItem = reject;
      })
    );

    const signal = options?.signal;
    const item: QueuedSendItem = {
      deliveryId,
      id: runId,
      input,
      transientContext: transientContextSnapshot,
      signal,
      onEvent: options?.onEvent,
      enqueuedAt: acceptedAt,
      settlement: settlementPromise,
      cancelled: false,
      settled: false,
      cleanupAbortListener: () => undefined,
      resolve: resolveItem,
      reject: rejectItem,
    };

    if (signal) {
      const onAbort = (): void => {
        item.cancelled = true;
        const idx = this.#queue.indexOf(item);
        if (idx >= 0) {
          this.#queue.splice(idx, 1);
          this.#settleCancelledQueueItem(item, 'caller_signal_aborted');
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      item.cleanupAbortListener = () => {
        signal.removeEventListener('abort', onAbort);
      };
    }

    this.#deliveryLedger.registerActive({
      deliveryId,
      runId,
      acceptedAt,
      payloadDigest,
      settlement: settlementPromise,
    });
    this.#queue.push(item);

    if (this.#phase() === 'idle') {
      this.#scheduleNext();
    }

    const queueIndex = this.#queue.indexOf(item);
    const initialStatus: RuntimeDeliveryStatus = queueIndex >= 0 ? 'queued' : 'running';

    return {
      sessionId: this.sessionId,
      deliveryId,
      runId,
      acceptedAt,
      initialStatus,
      deduplicated: false,
      ...(queueIndex >= 0 ? { queuePosition: queueIndex } : {}),
      result: deriveIsolatedResultPromise(settlementPromise),
    };
  }

  send(input: string, options?: RuntimeSendOptions): Promise<RuntimeSendResult> {
    try {
      return this.#acceptDelivery(input, options).result;
    } catch (error) {
      return Promise.reject(error);
    }
  }

  deliver(input: string, options?: RuntimeSendOptions): Promise<RuntimeDeliveryReceipt> {
    try {
      return Promise.resolve(this.#acceptDelivery(input, options));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  getQueueSnapshot(): readonly RuntimeQueuedDelivery[] {
    const phase = this.#phase();
    if (phase === 'unloading' || phase === 'unloaded') {
      return Object.freeze([]);
    }
    return buildQueueSnapshot(this.#queue);
  }

  withdrawDelivery(deliveryId: string): RuntimeWithdrawResult {
    const normalizedId = requireDeliveryId(deliveryId);
    const phase = this.#phase();
    if (this.#isRuntimeClosed() || phase === 'unloading' || phase === 'unloaded') {
      return {
        deliveryId: normalizedId,
        withdrawn: false,
        status: 'not_found',
        reason: 'session_unloaded',
      };
    }

    const idx = this.#queue.findIndex((item) => item.deliveryId === normalizedId);
    if (idx >= 0) {
      const [item] = this.#queue.splice(idx, 1);
      if (item) {
        this.#settleCancelledQueueItem(item, 'delivery_withdrawn', 'withdrawn');
      }
      return {
        deliveryId: normalizedId,
        withdrawn: true,
        status: 'withdrawn',
        reason: 'withdrawn',
      };
    }

    return this.#deliveryLedger.resolveNonQueuedWithdraw(normalizedId);
  }

  async compact(options?: EngineCompactOptions): Promise<EngineCompactResult> {
    this.#assertUsableForMutation();
    const phase = this.#phase();
    if (phase === 'interrupted' || phase === 'resolving') {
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

    const runId = (options?.runId ?? randomUUID()).trim() || randomUUID();
    const { handle: active, cleanupSignal } = this.#createActiveHandle(
      runId,
      'compact',
      options?.signal
    );
    this.#state = { phase: 'running', active };

    try {
      const observer = options?.onEvent;
      return await this.#runManagedExecution<EngineCompactResult>({
        active,
        cleanupSignal,
        callerSignalAborted: () => options?.signal?.aborted === true,
        runOnHost: () =>
          active.hostInstance.compact({
            runId,
            signal: active.abortController.signal,
            ...(options?.customInstructions !== undefined
              ? { customInstructions: options.customInstructions }
              : {}),
            ...(observer
              ? {
                  onEvent: (event: EngineEvent) => {
                    if (this.#canDeliverEventsFor(active)) {
                      return observer(event);
                    }
                    return undefined;
                  },
                }
              : {}),
          }),
        onPreExecCancelled: () => ({
          sessionId: this.sessionId,
          runId,
          reason: 'manual',
          outcome: 'aborted',
          settled: true,
          compacted: false,
          events: [],
          durationMs: 0,
        }),
      });
    } finally {
      if (this.#phase() === 'idle' && this.#queue.length > 0) {
        this.#scheduleNext();
      }
    }
  }

  async abort(): Promise<RuntimeAbortResult> {
    const state = this.#state;
    if (state.phase === 'unloading' || state.phase === 'unloaded') {
      return { clearedQueueCount: 0, abortedActiveRun: false };
    }

    const clearedQueueCount = this.#cancelQueuedItems('session_aborted');

    if (state.phase === 'idle' || state.phase === 'interrupted' || state.phase === 'resolving') {
      return { clearedQueueCount, abortedActiveRun: false };
    }

    const active = state.active;
    if (state.phase === 'running') {
      this.#state = { phase: 'aborting', active };
    }
    active.abortController.abort();

    await this.#hostSession.abort();
    await active.done.promise.catch(() => undefined);

    if (this.#phase() === 'idle' && this.#queue.length > 0) {
      this.#scheduleNext();
    }

    return { clearedQueueCount, abortedActiveRun: true };
  }

  async resolveInterruption(options: ResolveInterruptionOptions): Promise<PersistedSessionSummary> {
    this.#assertUsableForMutation();
    const phase = this.#phase();
    if (
      phase === 'running' ||
      phase === 'aborting' ||
      phase === 'resolving' ||
      this.#queue.length > 0
    ) {
      throw new RuntimeError(
        'SESSION_BUSY',
        `Cannot resolve interruption while session "${this.sessionId}" is busy.`
      );
    }
    if (this.#state.phase !== 'interrupted') {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `RuntimeSession "${this.sessionId}" is not in interrupted state (current status: "${this.status}").`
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

    const previousInfo = this.#state.info;
    if (strategy === 'acknowledge' && previousInfo.unpairedToolCalls.length > 0) {
      throw new RuntimeError(
        'SESSION_INTERRUPTED',
        `Session "${this.sessionId}" has ${previousInfo.unpairedToolCalls.length} unpaired tool call(s); explicitly choose "close-unpaired-tool-calls" or "discard-unsettled-turn".`
      );
    }

    // Claim exclusive resolution ownership synchronously BEFORE any await or JSONL edit.
    const resolving: ResolvingHandle = {
      strategy,
      previousInfo,
      abortController: new AbortController(),
      done: createDeferredSignal<void>(),
    };
    this.#state = { phase: 'resolving', resolving };

    const isOwned = (): boolean =>
      !this.#isRuntimeClosed() &&
      !resolving.abortController.signal.aborted &&
      this.#state.phase === 'resolving' &&
      this.#state.resolving === resolving;

    const assertOwned = (): void => {
      this.#assertUsableForMutation();
      if (!isOwned()) {
        throw new RuntimeError(
          'SESSION_UNLOADED',
          `RuntimeSession "${this.sessionId}" lost interruption resolution ownership.`
        );
      }
    };

    let candidateHost: ExecutionHostSession | undefined;
    let committed = false;

    try {
      const { resolvedDir, resolvedFile } = resolveAndVerifySessionPaths(
        this.#dataDir,
        this.#record
      );

      await this.#hostSession.dispose();
      assertOwned();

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
        assertOwned();
      }

      const persistence: EngineSessionPersistenceConfig =
        !this.#record.transcriptCreated && !fileExists
          ? { mode: 'create', sessionDir: resolvedDir }
          : {
              mode: 'open',
              sessionDir: resolvedDir,
              sessionFile: resolvedFile,
              expectedSessionId: this.sessionId,
            };

      try {
        candidateHost = await createHostForRuntime({
          sessionId: this.sessionId,
          options: this.#hostOptions,
          persistence,
        });
      } catch (error) {
        mapEnginePersistenceError(error);
      }
      assertOwned();

      const nextSessionFile =
        !fileExists && candidateHost.persistenceInfo.sessionFile
          ? toRelativeDataPath(this.#dataDir, candidateHost.persistenceInfo.sessionFile)
          : undefined;
      const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);

      const { result: updated } = await this.#indexStore.mutate((draft) => {
        assertOwned();
        const existing = draft.sessions[this.sessionId];
        if (!existing) {
          throw new RuntimeError('SESSION_NOT_FOUND', `Session "${this.sessionId}" not found.`);
        }
        const nextRecord = buildIdleSessionRecord(existing, transcriptCreated, nextSessionFile);
        draft.sessions[this.sessionId] = nextRecord;
        return nextRecord;
      });

      assertOwned();
      committed = true;
      this.#record = updated;
      this.#hostSession = candidateHost;
      this.#state = { phase: 'idle' };

      return toSessionSummary(updated, this.getLiveSnapshot().overlay);
    } catch (error) {
      if (isOwned()) {
        const nextInfo = refreshInterruptionFromTranscript({
          dataDir: this.#dataDir,
          record: this.#record,
          fallback: previousInfo,
        });
        if (isOwned()) {
          this.#state = { phase: 'interrupted', info: nextInfo };
        }
      }
      throw error;
    } finally {
      if (!committed && candidateHost) {
        await candidateHost.dispose().catch(() => undefined);
      }
      resolving.done.resolve();
    }
  }

  unload(internalOptions?: { readonly fromRuntimeClose?: boolean }): Promise<HostDisposeResult> {
    if (this.#state.phase === 'unloading') {
      return this.#state.promise;
    }
    if (this.#state.phase === 'unloaded') {
      return Promise.resolve({ cleanupErrors: [] });
    }

    const activeBeforeUnload =
      this.#state.phase === 'running' || this.#state.phase === 'aborting'
        ? this.#state.active
        : undefined;
    const interruptedBeforeUnload =
      this.#state.phase === 'interrupted' ? this.#state.info : undefined;
    const resolvingBeforeUnload =
      this.#state.phase === 'resolving' ? this.#state.resolving : undefined;

    const cancelReason: QueueCancellationReason = internalOptions?.fromRuntimeClose
      ? 'runtime_closed'
      : 'session_unloaded';
    this.#cancelQueuedItems(cancelReason);
    this.#deliveryLedger.clear();

    if (activeBeforeUnload) {
      activeBeforeUnload.abortController.abort();
    }
    if (resolvingBeforeUnload) {
      resolvingBeforeUnload.abortController.abort();
    }

    const promise = (async (): Promise<HostDisposeResult> => {
      const disposeResult = await this.#hostSession.dispose();

      if (resolvingBeforeUnload) {
        await resolvingBeforeUnload.done.promise.catch(() => undefined);
      }

      if (activeBeforeUnload) {
        if (activeBeforeUnload.hostFinished.isSettled()) {
          // Host execution finished within grace period; wait for deterministic index settlement.
          await activeBeforeUnload.done.promise.catch(() => undefined);
        } else {
          // Non-cooperative tool hung past disposeGracePeriodMs: transition unloaded first so late
          // wakeups cannot reset disk to idle, then persist interrupted best-effort.
          this.#state = { phase: 'unloaded' };
          const { resolvedFile } = resolveAndVerifySessionPaths(this.#dataDir, this.#record);
          const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
          const info = buildInterruptionInfo({
            reason: 'unsettled_run',
            runId: activeBeforeUnload.runId,
            unpairedToolCalls: [],
          });
          await this.#mutateRecord((current) =>
            buildInterruptedSessionRecord(current, transcriptCreated, info)
          ).catch(() => undefined);
        }
      } else {
        const interruptedToPersist = interruptedBeforeUnload ?? resolvingBeforeUnload?.previousInfo;
        if (interruptedToPersist) {
          const { resolvedFile } = resolveAndVerifySessionPaths(this.#dataDir, this.#record);
          const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
          await this.#mutateRecord((current) =>
            buildInterruptedSessionRecord(current, transcriptCreated, interruptedToPersist)
          ).catch(() => undefined);
        }
      }

      this.#state = { phase: 'unloaded' };
      this.#onUnloaded();
      return disposeResult;
    })();

    this.#state = { phase: 'unloading', promise };
    this.#onUnloading(promise);
    return promise;
  }
}
