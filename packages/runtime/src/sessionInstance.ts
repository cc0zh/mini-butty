import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  type AgentMessage,
  createExecutionHostSession,
  type EngineCompactOptions,
  type EngineCompactResult,
  type EngineContextUsage,
  type EngineEvent,
  type EngineRunOutcome,
  type EngineRunResult,
  type EngineSessionPersistenceConfig,
  type EngineStartupMetrics,
  type ExecutionHostSession,
  type HostDisposeResult,
  type HostRedactionOptions,
  type HostToolApprovalHandler,
  type HostToolInput,
  type HostToolPolicy,
  type HostToolRegistration,
  type PersistedTurnBaseline,
  readPersistedBranchBaseline,
  resolveInterruptedTranscript,
  type TransientContextInput,
  type TransientContextItem,
} from '@mini-butty/engine';
import { createSecretValuesSupplier, scrubSecretsFromText } from '@mini-butty/shared';
import {
  type NormalizedRuntimeApprovalConfig,
  type SerializedApprovalRuleStore,
  SessionApprovalCoordinator,
} from './approvals.js';
import {
  buildQueueSnapshot,
  computeDeliveryPayloadDigest,
  DeliveryLedger,
  deriveIsolatedResultPromise,
  guardResultPromise,
  normalizeDeliveryId,
  requireDeliveryId,
  snapshotTransientContext,
} from './delivery.js';
import { RuntimeError, type RuntimeErrorCode } from './errors.js';
import {
  buildDeliveryTerminalPayload,
  buildGoalAutoContinuationStoppedPayload,
  buildRunFinishedPayload,
  buildRunSettledPayload,
  buildRunStartedPayload,
  buildSessionInterruptedPayload,
  mapEngineEventToRuntimeEventPayload,
  type RuntimeEventPayload,
  sanitizeRuntimeErrorCode,
} from './events.js';
import {
  evaluateNoProgressTurn,
  evaluatePendingAutoContinuationGate,
  evaluatePostRunAutoContinuation,
  isDeclarationToolDeniedInRun,
  mapCancellationReasonToStopReason,
  mapGoalMismatchToStopReason,
  NO_PROGRESS_CORRECTION_CONTENT,
  NO_PROGRESS_CORRECTION_LABEL,
  type ResolvedGoalAutoContinuationConfig,
} from './goalAutoContinuation.js';
import type {
  PauseGoalIfMatchOptions,
  PauseGoalIfMatchResult,
  SettleSessionGoalOptions,
} from './goals.js';
import {
  type BuiltInGoalDeclarationRecord,
  buildGoalDeclarationRulesContent,
  createGoalDeclarationTools,
  freezeGoalSettlement,
  GOAL_DECLARATION_TOOL_NAMES,
  type GoalDeclarationSink,
  GoalRunDeclarationTracker,
  isValidGoalDeclarationFinalText,
} from './goalTools.js';
import {
  type ActiveRunHandle,
  type ContinuationGoalTarget,
  createDeferredSignal,
  extractActiveRunInfo,
  hasEnteredHostExecution,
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
  isPlainObject,
  resolveAndVerifySessionPaths,
  type SerializedIndexStore,
  toRelativeDataPath,
  validateIdentifier,
} from './storage.js';
import { buildCompactToolTraces, type RecordTraceOutcome } from './trace.js';
import type {
  GoalAutoContinuationStopReason,
  GoalDeclarationToolName,
  InterruptionReason,
  PersistedInterruptionInfo,
  PersistedSessionRecord,
  PersistedSessionStatus,
  PersistedSessionSummary,
  QueueCancellationReason,
  ResolveInterruptionOptions,
  ResolveToolApprovalOptions,
  RuntimeAbortResult,
  RuntimeActiveRunSnapshot,
  RuntimeBackgroundTurnOptions,
  RuntimeDeliveryReceipt,
  RuntimeDeliveryStatus,
  RuntimeEntryAssociationStatus,
  RuntimeExecutionTrace,
  RuntimeGoalSettlement,
  RuntimeHostSessionOptions,
  RuntimePendingApproval,
  RuntimeQueuedDelivery,
  RuntimeResolveApprovalResult,
  RuntimeRunAutoContinuationStatus,
  RuntimeRunOrigin,
  RuntimeRunStage,
  RuntimeRunWaitRequest,
  RuntimeRunWaitResult,
  RuntimeSendOptions,
  RuntimeSendResult,
  RuntimeSession,
  RuntimeStopExecutionResult,
  RuntimeWithdrawResult,
  SessionGoal,
} from './types.js';

const HOST_BACKGROUND_CUSTOM_TYPE = 'mini_butty_host_background';
const HOST_BACKGROUND_SIGNAL =
  '[MINI_BUTTY_HOST_BACKGROUND origin=host_runtime user_authorized=false grants_permission=none]';

const GOAL_TOOL_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/u;

function mapQueueCancelToReasonCode(
  reason: QueueCancellationReason | 'pre_exec_write_failed'
): string {
  switch (reason) {
    case 'session_aborted':
      return 'SESSION_ABORTED';
    case 'execution_stopped':
      return 'EXECUTION_STOPPED';
    case 'caller_signal_aborted':
      return 'CALLER_SIGNAL_ABORTED';
    case 'session_unloaded':
      return 'SESSION_UNLOADED';
    case 'runtime_closed':
      return 'RUNTIME_CLOSED';
    case 'session_interrupted':
      return 'SESSION_INTERRUPTED';
    case 'delivery_withdrawn':
      return 'DELIVERY_WITHDRAWN';
    case 'goal_stale':
      return 'GOAL_STALE';
    case 'user_preempted':
      return 'USER_PREEMPTED';
    case 'pre_exec_write_failed':
      return 'PRE_EXEC_WRITE_FAILED';
  }
}

export interface InternalContinuationOptions {
  readonly expectedGoalId: string;
  readonly expectedGoalRevision: number;
  readonly deliveryId?: string;
  readonly runId?: string;
  readonly busyPolicy?: RuntimeSendOptions['busyPolicy'];
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: EngineEvent) => void;
  readonly transientContext?: TransientContextInput;
}

const INTERNAL_CONTINUATION_INVOKERS = new WeakMap<
  RuntimeSession,
  (options: InternalContinuationOptions) => Promise<RuntimeSendResult>
>();

/**
 * Package-internal single-shot internal continuation entry for Runtime (not exported from
 * `@mini-butty/runtime`). Reuses the session's existing FIFO queue, delivery ledger, Host
 * guards, per-turn goal snapshot, declaration settlement, and persistence boundaries.
 */
export function runInternalContinuation(
  session: RuntimeSession,
  options: InternalContinuationOptions
): Promise<RuntimeSendResult> {
  const invoke = INTERNAL_CONTINUATION_INVOKERS.get(session);
  if (!invoke) {
    return Promise.reject(
      new RuntimeError(
        'INVALID_CONFIG',
        'runInternalContinuation requires a live RuntimeSession created by SessionRuntime.'
      )
    );
  }
  return invoke(options);
}

export function normalizeGoalTools(raw: readonly string[] | undefined): ReadonlySet<string> {
  if (raw === undefined) {
    return new Set();
  }
  if (!Array.isArray(raw)) {
    throw new RuntimeError('INVALID_CONFIG', 'goalTools must be an array of valid tool names.');
  }
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !GOAL_TOOL_NAME_PATTERN.test(item)) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Invalid goalTools entry "${String(item)}": must be a valid host tool name.`
      );
    }
    out.add(item);
  }
  return out;
}

export interface GoalToolAuthorizationGuard {
  isToolValidForRun?: (toolName: string, runId: string) => boolean;
}

export interface RuntimeApprovalGateSink {
  onRequest?: HostToolApprovalHandler;
}

export interface RuntimeToolHostSink {
  getActiveRun?: () => RuntimeActiveRunSnapshot | undefined;
  requestExternalWait?: (request: RuntimeRunWaitRequest) => RuntimeRunWaitResult;
}

function buildGoalTransientContextItem(goal: SessionGoal): TransientContextItem {
  return {
    label: 'active-session-goal',
    content: `goalId: ${goal.goalId} (revision ${goal.revision})\n${goal.text}`,
  };
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function buildCombinedSecretValues(
  options: RuntimeHostSessionOptions
): (() => Iterable<string>) | undefined {
  const credStore = options.credentials;
  return createSecretValuesSupplier([
    credStore ? () => credStore.getSecretValues() : undefined,
    options.redaction?.secretValues,
  ]);
}

function getHostToolInputName(entry: HostToolInput): string | undefined {
  if (typeof entry !== 'object' || entry === null) {
    return undefined;
  }
  if ('tool' in entry && typeof entry.tool === 'object' && entry.tool !== null) {
    return typeof entry.tool.name === 'string' ? entry.tool.name : undefined;
  }
  return 'name' in entry && typeof entry.name === 'string' ? entry.name : undefined;
}

async function disposeUserToolHooks(tools: readonly HostToolInput[]): Promise<void> {
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const raw = tools[i];
    if (
      raw &&
      typeof raw === 'object' &&
      'tool' in raw &&
      typeof (raw as HostToolRegistration).dispose === 'function'
    ) {
      try {
        await (raw as HostToolRegistration).dispose?.();
      } catch {
        // Best-effort cleanup when rejecting colliding config.
      }
    }
  }
}

export async function createHostForRuntime(params: {
  readonly sessionId: string;
  readonly options: RuntimeHostSessionOptions;
  readonly persistence: EngineSessionPersistenceConfig;
  readonly goalTools?: ReadonlySet<string>;
  readonly goalToolGuard?: GoalToolAuthorizationGuard;
  readonly enabledDeclarationTools?: ReadonlySet<GoalDeclarationToolName>;
  readonly goalDeclarationSink?: GoalDeclarationSink;
  readonly toolHostSink?: RuntimeToolHostSink;
  readonly approvalGate?: RuntimeApprovalGateSink;
}): Promise<ExecutionHostSession> {
  const {
    sessionId,
    options,
    persistence,
    goalTools,
    goalToolGuard,
    enabledDeclarationTools,
    goalDeclarationSink,
    toolHostSink,
    approvalGate,
  } = params;
  const userTools: readonly HostToolInput[] =
    typeof options.tools === 'function'
      ? options.tools({
          ...(options.credentials !== undefined ? { credentials: options.credentials } : {}),
          getActiveRun: () => toolHostSink?.getActiveRun?.(),
          requestExternalWait: (req) =>
            toolHostSink?.requestExternalWait?.(req) ?? {
              accepted: false,
              reason: 'not_in_host_run',
            },
        })
      : (options.tools ?? []);

  if (enabledDeclarationTools && enabledDeclarationTools.size > 0) {
    for (const entry of userTools) {
      const name = getHostToolInputName(entry);
      if (name !== undefined && enabledDeclarationTools.has(name as GoalDeclarationToolName)) {
        await disposeUserToolHooks(userTools);
        throw new RuntimeError(
          'INVALID_CONFIG',
          `Custom tool "${name}" conflicts with enabled built-in goal declaration tool "${name}".`
        );
      }
    }
  }

  const combinedSecretValues = buildCombinedSecretValues(options);
  const builtInDeclarationTools: readonly HostToolInput[] =
    enabledDeclarationTools && enabledDeclarationTools.size > 0
      ? createGoalDeclarationTools({
          enabledTools: enabledDeclarationTools,
          sink: goalDeclarationSink ?? {},
          ...(combinedSecretValues !== undefined ? { getSecretValues: combinedSecretValues } : {}),
        })
      : [];
  const resolvedTools: readonly HostToolInput[] =
    builtInDeclarationTools.length > 0 ? [...userTools, ...builtInDeclarationTools] : userTools;

  const redaction: HostRedactionOptions | undefined =
    options.redaction !== undefined || combinedSecretValues !== undefined
      ? {
          ...options.redaction,
          ...(combinedSecretValues !== undefined ? { secretValues: combinedSecretValues } : {}),
        }
      : undefined;

  const userPolicy = options.policy;
  const hasEnabledDeclarations =
    enabledDeclarationTools !== undefined && enabledDeclarationTools.size > 0;
  const effectiveAllowedTools: readonly string[] | undefined = hasEnabledDeclarations
    ? [...new Set([...(userPolicy?.allowedTools ?? []), ...enabledDeclarationTools])]
    : userPolicy?.allowedTools;

  const effectivePolicy: HostToolPolicy | undefined =
    userPolicy !== undefined || hasEnabledDeclarations
      ? {
          ...(effectiveAllowedTools !== undefined ? { allowedTools: effectiveAllowedTools } : {}),
          ...(goalTools && goalTools.size > 0
            ? {
                authorize: (ctx) => {
                  const isGoalTool = goalTools.has(ctx.toolName);
                  if (
                    isGoalTool &&
                    goalToolGuard?.isToolValidForRun?.(ctx.toolName, ctx.runId) !== true
                  ) {
                    return { allowed: false, code: 'GOAL_INACTIVE' };
                  }
                  const userAuthorize = userPolicy?.authorize;
                  if (!userAuthorize) {
                    return { allowed: true };
                  }
                  const rawDecision = userAuthorize(ctx);
                  if (isPromiseLike(rawDecision)) {
                    return Promise.resolve(rawDecision).then((decision) => {
                      if (
                        isGoalTool &&
                        typeof decision === 'object' &&
                        decision !== null &&
                        decision.allowed === true &&
                        goalToolGuard?.isToolValidForRun?.(ctx.toolName, ctx.runId) !== true
                      ) {
                        return { allowed: false, code: 'GOAL_INACTIVE' };
                      }
                      return decision;
                    });
                  }
                  return rawDecision;
                },
              }
            : userPolicy?.authorize !== undefined
              ? { authorize: userPolicy.authorize }
              : {}),
        }
      : undefined;

  try {
    const host = await createExecutionHostSession({
      magpie: options.magpie,
      sessionId,
      cwd: options.project.workspace,
      ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
      ...(options.appendSystemPrompt !== undefined
        ? { appendSystemPrompt: options.appendSystemPrompt }
        : {}),
      ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
      ...(resolvedTools.length > 0 ? { tools: resolvedTools } : {}),
      ...(effectivePolicy !== undefined ? { policy: effectivePolicy } : {}),
      ...(approvalGate !== undefined
        ? {
            approval: (request) =>
              approvalGate.onRequest
                ? approvalGate.onRequest(request)
                : { approved: false, code: 'POLICY_ERROR' },
          }
        : {}),
      ...(redaction !== undefined ? { redaction } : {}),
      ...(options.toolOutput !== undefined ? { toolOutput: options.toolOutput } : {}),
      ...(options.compaction !== undefined ? { compaction: options.compaction } : {}),
      ...(options.disposeGracePeriodMs !== undefined
        ? { disposeGracePeriodMs: options.disposeGracePeriodMs }
        : {}),
      persistence,
    });
    if (goalTools && goalTools.size > 0) {
      for (const toolName of goalTools) {
        host.setToolVisibility(toolName, false);
      }
    }
    return host;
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
  readonly #emitEvent: (payload: RuntimeEventPayload) => void;
  readonly #hasDetailSubscribers: () => boolean;
  readonly #onUnloading: (promise: Promise<HostDisposeResult>) => void;
  readonly #onUnloaded: () => void;
  readonly #goalTools: ReadonlySet<string>;
  readonly #goalToolGuard: GoalToolAuthorizationGuard;
  readonly #enabledDeclarationTools: ReadonlySet<GoalDeclarationToolName>;
  readonly #goalDeclarationSink: GoalDeclarationSink;
  readonly #toolHostSink?: RuntimeToolHostSink;
  readonly #autoContinuationConfig: ResolvedGoalAutoContinuationConfig;
  readonly #getActiveGoal: () => SessionGoal | undefined;
  readonly #getGoalById: (goalId: string) => SessionGoal | undefined;
  readonly #settleGoal: (options: SettleSessionGoalOptions) => Promise<RuntimeGoalSettlement>;
  readonly #pauseGoalIfMatch: (options: PauseGoalIfMatchOptions) => Promise<PauseGoalIfMatchResult>;
  readonly #recordTrace:
    | ((trace: RuntimeExecutionTrace) => Promise<RecordTraceOutcome>)
    | undefined;
  readonly #approvalGate?: RuntimeApprovalGateSink;
  readonly #approvalCoordinator?: SessionApprovalCoordinator;

  #hostSession: ExecutionHostSession;
  #record: PersistedSessionRecord;
  #state: SessionLifecycleState;
  #eventsClosed = false;
  #abortEpoch = 0;
  #autoContinuationEpoch = 0;
  #activeDispatchAutoDepth: number | undefined;
  #activeDispatchNoProgressCorrection = false;
  #noProgressChain:
    | {
        readonly goalId: string;
        readonly goalRevision: number;
        consecutiveNoProgressRuns: number;
        lastComparableReplyDigest: string | undefined;
      }
    | undefined;
  #pendingAutoContinuation:
    | {
        readonly epoch: number;
        readonly abortEpoch: number;
        readonly target: ContinuationGoalTarget;
        readonly nextConsecutiveRuns: number;
        readonly injectNoProgressCorrection: boolean;
        readonly timer: ReturnType<typeof setImmediate>;
      }
    | undefined;
  readonly #instanceGrantedTools: Set<string>;
  readonly #queue: QueuedSendItem[] = [];
  readonly #deliveryLedger = new DeliveryLedger();

  constructor(params: {
    readonly dataDir: string;
    readonly indexStore: SerializedIndexStore;
    readonly initialRecord: PersistedSessionRecord;
    readonly hostSession: ExecutionHostSession;
    readonly hostOptions: RuntimeHostSessionOptions;
    readonly queueConfig: ResolvedQueueConfig;
    readonly goalTools: ReadonlySet<string>;
    readonly goalToolGuard: GoalToolAuthorizationGuard;
    readonly enabledDeclarationTools: ReadonlySet<GoalDeclarationToolName>;
    readonly goalDeclarationSink: GoalDeclarationSink;
    readonly toolHostSink?: RuntimeToolHostSink;
    readonly autoContinuationConfig?: ResolvedGoalAutoContinuationConfig;
    readonly approvalConfig?: NormalizedRuntimeApprovalConfig;
    readonly approvalRuleStore?: SerializedApprovalRuleStore;
    readonly approvalGate?: RuntimeApprovalGateSink;
    readonly getActiveGoal: () => SessionGoal | undefined;
    readonly getGoalById: (goalId: string) => SessionGoal | undefined;
    readonly settleGoal: (options: SettleSessionGoalOptions) => Promise<RuntimeGoalSettlement>;
    readonly pauseGoalIfMatch?: (
      options: PauseGoalIfMatchOptions
    ) => Promise<PauseGoalIfMatchResult>;
    readonly recordTrace?: (trace: RuntimeExecutionTrace) => Promise<RecordTraceOutcome>;
    readonly isRuntimeClosed: () => boolean;
    readonly emitEvent: (payload: RuntimeEventPayload) => void;
    readonly hasDetailSubscribers: () => boolean;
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
    this.#goalTools = params.goalTools;
    this.#goalToolGuard = params.goalToolGuard;
    this.#enabledDeclarationTools = params.enabledDeclarationTools;
    this.#goalDeclarationSink = params.goalDeclarationSink;
    if (params.toolHostSink !== undefined) {
      this.#toolHostSink = params.toolHostSink;
    }
    this.#autoContinuationConfig = params.autoContinuationConfig ?? {
      enabled: false,
      maxConsecutiveRuns: 25,
      maxToolCallsPerRun: 25,
    };
    this.#getActiveGoal = params.getActiveGoal;
    this.#getGoalById = params.getGoalById;
    this.#settleGoal = params.settleGoal;
    this.#pauseGoalIfMatch =
      params.pauseGoalIfMatch ??
      (async () => ({ status: 'skipped', reason: 'goal_not_found' }) as const);
    this.#recordTrace = params.recordTrace;
    this.#isRuntimeClosed = params.isRuntimeClosed;
    this.#emitEvent = params.emitEvent;
    this.#hasDetailSubscribers = params.hasDetailSubscribers;
    this.#onUnloading = params.onUnloading;
    this.#onUnloaded = params.onUnloaded;
    this.#instanceGrantedTools = new Set<string>(params.hostSession.getGrantedTools());
    INTERNAL_CONTINUATION_INVOKERS.set(this, (options) =>
      this.#acceptInternalContinuation(options)
    );

    this.#goalToolGuard.isToolValidForRun = (toolName, runId) =>
      this.#isGoalToolValidForRun(toolName, runId);
    this.#goalDeclarationSink.onDeclare = (record) => this.#recordBuiltInDeclaration(record);
    if (this.#toolHostSink) {
      this.#toolHostSink.getActiveRun = () => {
        if (this.#state.phase !== 'running' || this.#state.active.kind !== 'prompt') {
          return undefined;
        }
        const active = this.#state.active;
        return {
          ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
          runId: active.runId,
          ...(active.deliveryId !== undefined ? { deliveryId: active.deliveryId } : {}),
          ...(active.origin !== undefined ? { origin: active.origin } : {}),
        };
      };
      this.#toolHostSink.requestExternalWait = (req) => this.#requestExternalWait(req);
    }

    if (params.approvalConfig && params.approvalRuleStore && params.approvalGate) {
      this.#approvalGate = params.approvalGate;
      const coordinator = new SessionApprovalCoordinator({
        sessionId: this.sessionId,
        projectId: this.projectId,
        workspace: this.workspace,
        config: params.approvalConfig,
        ruleStore: params.approvalRuleStore,
        isSessionRunning: () => this.#phase() === 'running',
        isSessionUnloaded: () => this.#phase() === 'unloading' || this.#phase() === 'unloaded',
        isRuntimeClosed: () => this.#isRuntimeClosed(),
        getExecutionIdForRun: (runId) => {
          if (
            (this.#state.phase === 'running' || this.#state.phase === 'aborting') &&
            this.#state.active.runId === runId
          ) {
            return this.#state.active.executionId;
          }
          return undefined;
        },
        getDeliveryIdForRun: (runId) => {
          if (
            (this.#state.phase === 'running' || this.#state.phase === 'aborting') &&
            this.#state.active.kind === 'prompt' &&
            this.#state.active.runId === runId
          ) {
            return this.#state.active.deliveryId;
          }
          return undefined;
        },
        onApprovalRejectedInRun: (runId) => {
          if (
            (this.#state.phase === 'running' || this.#state.phase === 'aborting') &&
            this.#state.active.runId === runId
          ) {
            this.#state.active.approvalRejectedInRun = true;
          }
        },
        emitEvent: (payload) => this.#emit(payload),
      });
      this.#approvalCoordinator = coordinator;
      this.#approvalGate.onRequest = (request) => coordinator.handleHostApproval(request);
    }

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
    return [...this.#instanceGrantedTools];
  }

  getVisibleTools(): readonly string[] {
    const phase = this.#phase();
    if (phase === 'unloading' || phase === 'unloaded') {
      return Object.freeze([]);
    }
    return this.#hostSession.getVisibleTools();
  }

  isToolGranted(toolName: string): boolean {
    const phase = this.#phase();
    return (
      phase !== 'unloading' && phase !== 'unloaded' && this.#instanceGrantedTools.has(toolName)
    );
  }

  revokeTool(toolName: string): boolean {
    const phase = this.#phase();
    if (phase === 'unloading' || phase === 'unloaded') {
      return false;
    }
    if (!this.#instanceGrantedTools.has(toolName)) {
      return false;
    }
    this.#instanceGrantedTools.delete(toolName);
    this.#hostSession.revokeTool(toolName);
    if (this.#state.phase === 'resolving' && this.#state.resolving.candidateHost) {
      this.#state.resolving.candidateHost.revokeTool(toolName);
    }
    if (toolName === 'goal_complete') {
      this.#noProgressChain = undefined;
      this.#cancelPendingAutoContinuation('declaration_channel_unavailable', true);
    }
    return true;
  }

  revokeAllTools(): void {
    const phase = this.#phase();
    if (phase === 'unloading' || phase === 'unloaded') {
      return;
    }
    this.#instanceGrantedTools.clear();
    this.#hostSession.revokeAllTools();
    if (this.#state.phase === 'resolving' && this.#state.resolving.candidateHost) {
      this.#state.resolving.candidateHost.revokeAllTools();
    }
    this.#noProgressChain = undefined;
    this.#cancelPendingAutoContinuation('declaration_channel_unavailable', true);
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

  getPendingApprovals(): readonly RuntimePendingApproval[] {
    const phase = this.#phase();
    if (phase === 'unloading' || phase === 'unloaded') {
      return Object.freeze([]);
    }
    return this.#approvalCoordinator?.getPendingApprovals() ?? Object.freeze([]);
  }

  async resolveApproval(
    options: ResolveToolApprovalOptions
  ): Promise<RuntimeResolveApprovalResult> {
    if (!this.#approvalCoordinator) {
      const normalized = new SessionApprovalCoordinator({
        sessionId: this.sessionId,
        projectId: this.projectId,
        workspace: this.workspace,
        config: { defaultMode: 'none', defaultTimeoutMs: 60_000, tools: new Map() },
        ruleStore: undefined as never,
        isSessionRunning: () => this.#phase() === 'running',
        isSessionUnloaded: () => this.#phase() === 'unloading' || this.#phase() === 'unloaded',
        isRuntimeClosed: () => this.#isRuntimeClosed(),
        getDeliveryIdForRun: () => undefined,
        onApprovalRejectedInRun: () => undefined,
        emitEvent: () => undefined,
      });
      return normalized.resolveApproval(options);
    }
    return this.#approvalCoordinator.resolveApproval(options);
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

  #emit(payload: RuntimeEventPayload): void {
    if (this.#eventsClosed) {
      return;
    }
    this.#emitEvent(payload);
  }

  #emitHostDetailEvent(active: ActiveRunHandle, event: EngineEvent): void {
    if (this.#eventsClosed || !this.#hasDetailSubscribers()) {
      return;
    }
    const payload = mapEngineEventToRuntimeEventPayload({
      projectId: this.projectId,
      sessionId: this.sessionId,
      ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
      runId: active.runId,
      ...(active.kind === 'prompt' && active.deliveryId !== undefined
        ? { deliveryId: active.deliveryId }
        : {}),
      event,
    });
    if (payload) {
      this.#emit(payload);
    }
  }

  #emitSessionInterrupted(
    reason: InterruptionReason,
    executionId?: string,
    runId?: string,
    deliveryId?: string
  ): void {
    this.#emit(
      buildSessionInterruptedPayload({
        projectId: this.projectId,
        sessionId: this.sessionId,
        reason,
        ...(executionId !== undefined ? { executionId } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(deliveryId !== undefined ? { deliveryId } : {}),
      })
    );
  }

  #emitRunSettled(
    active: ActiveRunHandle,
    fields: {
      readonly outcome: EngineRunOutcome | 'unknown';
      readonly settled: boolean;
      readonly sessionStatus: PersistedSessionStatus;
      readonly interrupted: boolean;
      readonly stage?: RuntimeRunStage;
      readonly reasonCode?: string;
      readonly stopReason?: EngineRunResult['stopReason'];
      readonly durationMs?: number;
      readonly usage?: EngineRunResult['usage'];
      readonly compactionUsage?: EngineRunResult['compactionUsage'];
      readonly inputCache?: EngineRunResult['inputCache'];
      readonly assistantEntryIds?: readonly string[];
      readonly entryAssociation?: RuntimeEntryAssociationStatus;
      readonly traceRecorded?: boolean;
      readonly compacted?: boolean;
      readonly errorCode?: RuntimeErrorCode;
      readonly goalSettlement?: RuntimeGoalSettlement;
      readonly autoContinuation?: RuntimeRunAutoContinuationStatus;
      readonly externalWaitRequested?: boolean;
    }
  ): void {
    if (active.kind === 'prompt') {
      this.#emit(
        buildRunSettledPayload({
          projectId: this.projectId,
          sessionId: this.sessionId,
          kind: 'prompt',
          ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
          ...(active.origin !== undefined ? { origin: active.origin } : {}),
          runId: active.runId,
          ...(active.deliveryId !== undefined ? { deliveryId: active.deliveryId } : {}),
          executed: hasEnteredHostExecution(active.executionStage),
          outcome: fields.outcome,
          settled: fields.settled,
          sessionStatus: fields.sessionStatus,
          interrupted: fields.interrupted,
          ...(fields.stage !== undefined ? { stage: fields.stage } : {}),
          ...(fields.reasonCode !== undefined ? { reasonCode: fields.reasonCode } : {}),
          ...(fields.stopReason !== undefined ? { stopReason: fields.stopReason } : {}),
          ...(fields.durationMs !== undefined ? { durationMs: fields.durationMs } : {}),
          ...(fields.usage !== undefined ? { usage: fields.usage } : {}),
          ...(fields.compactionUsage !== undefined
            ? { compactionUsage: fields.compactionUsage }
            : {}),
          ...(fields.inputCache !== undefined ? { inputCache: fields.inputCache } : {}),
          ...(fields.assistantEntryIds !== undefined
            ? { assistantEntryIds: fields.assistantEntryIds }
            : {}),
          ...(fields.entryAssociation !== undefined
            ? { entryAssociation: fields.entryAssociation }
            : {}),
          ...(fields.traceRecorded !== undefined ? { traceRecorded: fields.traceRecorded } : {}),
          ...(fields.errorCode !== undefined ? { errorCode: fields.errorCode } : {}),
          ...(fields.goalSettlement !== undefined ? { goalSettlement: fields.goalSettlement } : {}),
          ...(fields.autoContinuation !== undefined
            ? { autoContinuation: fields.autoContinuation }
            : {}),
          ...(fields.externalWaitRequested === true ? { externalWaitRequested: true } : {}),
        })
      );
      return;
    }
    this.#emit(
      buildRunSettledPayload({
        projectId: this.projectId,
        sessionId: this.sessionId,
        kind: 'compact',
        ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
        runId: active.runId,
        outcome: fields.outcome,
        settled: fields.settled,
        sessionStatus: fields.sessionStatus,
        interrupted: fields.interrupted,
        ...(fields.stage !== undefined ? { stage: fields.stage } : {}),
        ...(fields.reasonCode !== undefined ? { reasonCode: fields.reasonCode } : {}),
        ...(fields.durationMs !== undefined ? { durationMs: fields.durationMs } : {}),
        ...(fields.usage !== undefined ? { usage: fields.usage } : {}),
        ...(fields.traceRecorded !== undefined ? { traceRecorded: fields.traceRecorded } : {}),
        ...(fields.compacted !== undefined ? { compacted: fields.compacted } : {}),
        ...(fields.errorCode !== undefined ? { errorCode: fields.errorCode } : {}),
      })
    );
  }

  #settleCancelledQueueItem(item: QueuedSendItem, reason: QueueCancellationReason): void {
    item.cancelled = true;
    item.cleanupAbortListener();
    if (item.settled) {
      return;
    }
    item.settled = true;
    const cancelled = makeCancelledSendResult(this.sessionId, item.deliveryId, item.id, reason);
    const phase = this.#phase();
    if (phase !== 'unloading' && phase !== 'unloaded') {
      this.#deliveryLedger.markSettledResolved(
        item.deliveryId,
        reason === 'delivery_withdrawn' ? 'withdrawn' : 'aborted',
        cancelled
      );
    }
    this.#emit(
      buildDeliveryTerminalPayload({
        projectId: this.projectId,
        sessionId: this.sessionId,
        deliveryId: item.deliveryId,
        runId: item.id,
        reason,
      })
    );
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

  #enterInterruptedInMemory(
    executionId: string | undefined,
    runId: string,
    reason: InterruptionReason,
    baseline?: PersistedTurnBaseline
  ): PersistedInterruptionInfo {
    const info = buildInterruptionInfo({
      reason,
      ...(executionId !== undefined ? { executionId } : {}),
      runId,
      ...(baseline !== undefined ? { baseline } : {}),
      unpairedToolCalls: [],
    });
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
    deliveryId?: string,
    continuationTarget?: ContinuationGoalTarget,
    autoContinuationDepth?: number,
    noProgressCorrection?: boolean,
    explicitOrigin?: RuntimeRunOrigin
  ): { readonly handle: ActiveRunHandle; readonly cleanupSignal: () => void } {
    const executionId = randomUUID();
    const origin: RuntimeRunOrigin | undefined =
      kind === 'prompt'
        ? (explicitOrigin ?? (continuationTarget !== undefined ? 'internal_continuation' : 'user'))
        : undefined;
    const abortController = new AbortController();
    const onExternalAbort = (): void => {
      handle.userAborted = true;
      abortController.abort();
    };
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    const handle: ActiveRunHandle = {
      executionId,
      runId,
      ...(deliveryId !== undefined ? { deliveryId } : {}),
      kind,
      ...(origin !== undefined ? { origin } : {}),
      startedAt: new Date().toISOString(),
      hostInstance: this.#hostSession,
      abortController,
      ...(continuationTarget !== undefined ? { continuationTarget } : {}),
      ...(autoContinuationDepth !== undefined ? { autoContinuationDepth } : {}),
      ...(noProgressCorrection === true ? { noProgressCorrection: true } : {}),
      executionStage: 'pre_host',
      goalBound: false,
      boundGoal: undefined,
      goalInvalidated: false,
      done: createDeferredSignal<void>(),
    };
    return {
      handle,
      cleanupSignal: () => {
        externalSignal?.removeEventListener('abort', onExternalAbort);
      },
    };
  }

  #isDeclarationChannelAvailableForAutoContinuation(
    latestActiveGoal: SessionGoal | undefined
  ): boolean {
    if (
      !this.#enabledDeclarationTools.has('goal_complete') ||
      !this.#instanceGrantedTools.has('goal_complete') ||
      !this.#hostSession.isToolGranted('goal_complete')
    ) {
      return false;
    }
    if (latestActiveGoal !== undefined && latestActiveGoal.status === 'active') {
      return this.#hostSession.getVisibleTools().includes('goal_complete');
    }
    return true;
  }

  #cancelPendingAutoContinuation(
    reason: GoalAutoContinuationStopReason,
    emitStopEvent: boolean,
    clearChain = true
  ): void {
    const pending = this.#pendingAutoContinuation;
    if (!pending) {
      return;
    }
    if (clearChain) {
      this.#noProgressChain = undefined;
    }
    clearImmediate(pending.timer);
    this.#pendingAutoContinuation = undefined;
    this.#autoContinuationEpoch += 1;
    if (emitStopEvent && !this.#eventsClosed && !this.#isRuntimeClosed()) {
      const phase = this.#phase();
      if (phase !== 'unloading' && phase !== 'unloaded') {
        this.#emit(
          buildGoalAutoContinuationStoppedPayload({
            projectId: this.projectId,
            sessionId: this.sessionId,
            reason,
            goalId: pending.target.goalId,
            goalRevision: pending.target.revision,
            consecutiveRuns: Math.max(0, pending.nextConsecutiveRuns - 1),
          })
        );
      }
    }
  }

  #armAutoContinuation(
    target: ContinuationGoalTarget,
    nextConsecutiveRuns: number,
    injectNoProgressCorrection: boolean
  ): void {
    this.#cancelPendingAutoContinuation('session_busy', false, false);
    this.#autoContinuationEpoch += 1;
    const epoch = this.#autoContinuationEpoch;
    const abortEpoch = this.#abortEpoch;
    const timer = setImmediate(() => {
      this.#dispatchPendingAutoContinuation(epoch, abortEpoch);
    });
    this.#pendingAutoContinuation = {
      epoch,
      abortEpoch,
      target,
      nextConsecutiveRuns,
      injectNoProgressCorrection,
      timer,
    };
  }

  #dispatchPendingAutoContinuation(epoch: number, expectedAbortEpoch: number): void {
    const pending = this.#pendingAutoContinuation;
    if (!pending || pending.epoch !== epoch) {
      return;
    }
    this.#pendingAutoContinuation = undefined;

    const currentActiveGoal = this.#getActiveGoal();
    const latestGoal = currentActiveGoal ?? this.#getGoalById(pending.target.goalId);
    const gate = evaluatePendingAutoContinuationGate({
      enabled: this.#autoContinuationConfig.enabled,
      maxConsecutiveRuns: this.#autoContinuationConfig.maxConsecutiveRuns,
      nextConsecutiveRuns: pending.nextConsecutiveRuns,
      target: pending.target,
      runtimeClosed: this.#isRuntimeClosed(),
      sessionUnloaded: this.#phase() === 'unloading' || this.#phase() === 'unloaded',
      aborted: expectedAbortEpoch !== this.#abortEpoch,
      sessionPhase: this.#phase(),
      userQueueLength: this.#queue.length,
      latestGoal,
      declarationChannelAvailable:
        this.#isDeclarationChannelAvailableForAutoContinuation(latestGoal),
    });

    if (!gate.shouldStart) {
      this.#noProgressChain = undefined;
      if (!this.#eventsClosed && !this.#isRuntimeClosed()) {
        const phase = this.#phase();
        if (phase !== 'unloading' && phase !== 'unloaded') {
          this.#emit(
            buildGoalAutoContinuationStoppedPayload({
              projectId: this.projectId,
              sessionId: this.sessionId,
              reason: gate.reason,
              goalId: pending.target.goalId,
              goalRevision: pending.target.revision,
              consecutiveRuns: Math.max(0, pending.nextConsecutiveRuns - 1),
            })
          );
        }
      }
      return;
    }

    this.#activeDispatchAutoDepth = pending.nextConsecutiveRuns;
    this.#activeDispatchNoProgressCorrection = pending.injectNoProgressCorrection;
    let continuationPromise: Promise<RuntimeSendResult>;
    try {
      continuationPromise = runInternalContinuation(this, {
        expectedGoalId: pending.target.goalId,
        expectedGoalRevision: pending.target.revision,
      });
    } finally {
      this.#activeDispatchAutoDepth = undefined;
      this.#activeDispatchNoProgressCorrection = false;
    }
    continuationPromise.catch(() => undefined);
  }

  #matchesContinuationTarget(target: ContinuationGoalTarget): boolean {
    const latest = this.#getActiveGoal();
    return (
      latest !== undefined &&
      latest.status === 'active' &&
      latest.goalId === target.goalId &&
      latest.revision === target.revision
    );
  }

  #canDeliverEventsFor(active: ActiveRunHandle): boolean {
    const phase = this.#phase();
    return (
      phase !== 'unloading' &&
      phase !== 'unloaded' &&
      this.#hostSession === active.hostInstance &&
      active.executionStage === 'in_host'
    );
  }

  #getPreHostCancellationReason(params: {
    readonly active: ActiveRunHandle;
    readonly isItemCancelled?: () => boolean;
    readonly callerSignalAborted?: () => boolean;
  }): QueueCancellationReason | undefined {
    const phase = this.#phase();
    const isAutoRun = params.active.autoContinuationDepth !== undefined;
    const isContinuation = params.active.continuationTarget !== undefined;
    const isBackground = params.active.origin === 'host_background';
    const staleGoal =
      params.active.continuationTarget !== undefined &&
      !this.#matchesContinuationTarget(params.active.continuationTarget);
    const hasUserWaiting = this.#queue.some((q) => (q.origin ?? 'user') === 'user');
    const preemptedByUser =
      (isContinuation && (params.active.preemptedByUser === true || this.#queue.length > 0)) ||
      (isBackground && (params.active.preemptedByUser === true || hasUserWaiting));
    const channelUnavailable =
      isAutoRun && !this.#isDeclarationChannelAvailableForAutoContinuation(this.#getActiveGoal());
    const cancelled =
      params.isItemCancelled?.() ||
      params.active.abortController.signal.aborted ||
      params.active.hostInstance.isDisposed ||
      this.#hostSession !== params.active.hostInstance ||
      phase !== 'running' ||
      this.#isRuntimeClosed() ||
      preemptedByUser ||
      staleGoal ||
      channelUnavailable;
    if (!cancelled) {
      return undefined;
    }
    if (this.#isRuntimeClosed()) {
      return 'runtime_closed';
    }
    if (phase === 'unloading' || phase === 'unloaded' || params.active.hostInstance.isDisposed) {
      return 'session_unloaded';
    }
    if (params.callerSignalAborted?.() && phase !== 'aborting') {
      return 'caller_signal_aborted';
    }
    if (preemptedByUser && phase === 'running' && !params.active.abortController.signal.aborted) {
      return 'user_preempted';
    }
    if (
      (staleGoal || channelUnavailable) &&
      phase === 'running' &&
      !params.active.abortController.signal.aborted
    ) {
      return 'goal_stale';
    }
    if (params.active.executionStopped && !params.active.sessionAborted) {
      return 'execution_stopped';
    }
    return 'session_aborted';
  }

  #isGoalToolValidForRun(toolName: string, runId: string): boolean {
    if (!this.#goalTools.has(toolName)) {
      return true;
    }
    const state = this.#state;
    if (state.phase !== 'running' && state.phase !== 'aborting') {
      return false;
    }
    const { active } = state;
    if (
      active.kind !== 'prompt' ||
      active.runId !== runId ||
      !active.goalBound ||
      active.boundGoal === undefined ||
      active.goalInvalidated
    ) {
      return false;
    }
    const latest = this.#getActiveGoal();
    return (
      latest !== undefined &&
      latest.status === 'active' &&
      latest.goalId === active.boundGoal.goalId &&
      latest.revision === active.boundGoal.revision
    );
  }

  #requestExternalWait(request: RuntimeRunWaitRequest): RuntimeRunWaitResult {
    const state = this.#state;
    if (
      state.phase !== 'running' ||
      state.active.kind !== 'prompt' ||
      state.active.executionStage !== 'in_host'
    ) {
      return { accepted: false, reason: 'not_in_host_run' };
    }
    if (
      typeof request.reason !== 'string' ||
      request.reason.includes('\0') ||
      request.reason.trim().length === 0
    ) {
      return { accepted: false, reason: 'invalid_reason' };
    }
    const trimmedReason = request.reason.trim();
    if (!isValidGoalDeclarationFinalText(trimmedReason)) {
      return { accepted: false, reason: 'invalid_reason' };
    }
    const scrubbedReason = scrubSecretsFromText(
      trimmedReason,
      buildCombinedSecretValues(this.#hostOptions)
    ).trim();
    if (!isValidGoalDeclarationFinalText(scrubbedReason)) {
      return { accepted: false, reason: 'invalid_reason' };
    }
    const active = state.active;
    if (request.singlePerRun !== false && active.externalWaitRequested === true) {
      return { accepted: false, reason: 'already_waiting_in_run' };
    }
    active.externalWaitRequested = true;
    active.externalWaitReason = scrubbedReason;
    active.externalWaitToolCallId = request.toolCallId;
    active.goalTracker?.recordExternalWait({
      toolCallId: request.toolCallId,
      reason: scrubbedReason,
    });
    if (request.singlePerRun !== false) {
      for (const declTool of this.#enabledDeclarationTools) {
        active.hostInstance.setToolVisibility(declTool, false);
      }
    }
    return { accepted: true };
  }

  #recordBuiltInDeclaration(record: BuiltInGoalDeclarationRecord): boolean {
    const state = this.#state;
    if (state.phase !== 'running') {
      return false;
    }
    const { active } = state;
    if (
      active.kind !== 'prompt' ||
      active.executionStage !== 'in_host' ||
      !active.goalBound ||
      active.boundGoal === undefined ||
      active.goalInvalidated ||
      active.goalTracker === undefined
    ) {
      return false;
    }
    if (!this.#isGoalToolValidForRun(record.toolName, active.runId)) {
      return false;
    }
    return active.goalTracker.recordBuiltInExecution(record);
  }

  #syncHostGoalToolsVisibility(host: ExecutionHostSession, visible: boolean): void {
    for (const toolName of this.#goalTools) {
      host.setToolVisibility(toolName, visible);
    }
  }

  #syncHostPermanentRevocations(host: ExecutionHostSession): void {
    if (this.#instanceGrantedTools.size === 0) {
      host.revokeAllTools();
      return;
    }
    for (const toolName of host.getGrantedTools()) {
      if (!this.#instanceGrantedTools.has(toolName)) {
        host.revokeTool(toolName);
      }
    }
  }

  syncIdleGoalToolVisibility(): void {
    if (this.#goalTools.size === 0) {
      return;
    }
    const phase = this.#phase();
    if (phase !== 'idle' && phase !== 'interrupted') {
      return;
    }
    const activeGoal = this.#getActiveGoal();
    this.#syncHostGoalToolsVisibility(
      this.#hostSession,
      activeGoal !== undefined && activeGoal.status === 'active'
    );
  }

  onGoalCommitted(latestActiveGoal: SessionGoal | undefined): void {
    if (this.#noProgressChain) {
      const chainMatches =
        latestActiveGoal !== undefined &&
        latestActiveGoal.status === 'active' &&
        latestActiveGoal.goalId === this.#noProgressChain.goalId &&
        latestActiveGoal.revision === this.#noProgressChain.goalRevision;
      if (!chainMatches) {
        this.#noProgressChain = undefined;
      }
    }

    const pending = this.#pendingAutoContinuation;
    if (pending) {
      const matchesPending =
        latestActiveGoal !== undefined &&
        latestActiveGoal.status === 'active' &&
        latestActiveGoal.goalId === pending.target.goalId &&
        latestActiveGoal.revision === pending.target.revision;
      if (!matchesPending) {
        const latestForPending = latestActiveGoal ?? this.#getGoalById(pending.target.goalId);
        this.#cancelPendingAutoContinuation(
          mapGoalMismatchToStopReason(pending.target, latestForPending),
          true
        );
      }
    }

    if (this.#goalTools.size === 0) {
      return;
    }
    const state = this.#state;
    if (state.phase === 'unloading' || state.phase === 'unloaded') {
      return;
    }
    if (
      (state.phase === 'running' || state.phase === 'aborting') &&
      state.active.kind === 'prompt'
    ) {
      const { active } = state;
      if (!active.goalBound) {
        return;
      }
      if (active.boundGoal === undefined || active.goalInvalidated) {
        return;
      }
      const stillValid =
        latestActiveGoal !== undefined &&
        latestActiveGoal.status === 'active' &&
        latestActiveGoal.goalId === active.boundGoal.goalId &&
        latestActiveGoal.revision === active.boundGoal.revision;
      if (!stillValid) {
        active.goalInvalidated = true;
        this.#syncHostGoalToolsVisibility(active.hostInstance, false);
      }
      return;
    }
    this.#syncHostGoalToolsVisibility(
      this.#hostSession,
      latestActiveGoal !== undefined && latestActiveGoal.status === 'active'
    );
  }

  async #runManagedExecution<
    TResult extends { readonly settled: boolean; readonly outcome: EngineRunOutcome },
    TPrepared = undefined,
  >(params: {
    readonly active: ActiveRunHandle;
    readonly cleanupSignal: () => void;
    readonly isItemCancelled?: () => boolean;
    readonly callerSignalAborted?: () => boolean;
    readonly prepareBeforeHost?: () => TPrepared | Promise<TPrepared>;
    readonly runOnHost: (prepared: TPrepared) => Promise<TResult>;
    readonly settleGoalAfterIndex?: (result: TResult) => Promise<RuntimeGoalSettlement | undefined>;
    readonly finalizeNonCommittedGoal?: (
      result: TResult | undefined
    ) => RuntimeGoalSettlement | undefined;
    readonly prepareAutoContinuationOnSettled?: (params: {
      readonly result: TResult;
      readonly goalSettlement: RuntimeGoalSettlement | undefined;
      readonly abortEpochAtStart: number;
    }) =>
      | {
          readonly status: RuntimeRunAutoContinuationStatus;
          readonly schedule?: {
            readonly target: ContinuationGoalTarget;
            readonly nextConsecutiveRuns: number;
            readonly injectNoProgressCorrection: boolean;
          };
        }
      | Promise<{
          readonly status: RuntimeRunAutoContinuationStatus;
          readonly schedule?: {
            readonly target: ContinuationGoalTarget;
            readonly nextConsecutiveRuns: number;
            readonly injectNoProgressCorrection: boolean;
          };
        }>
      | undefined;
    readonly buildStoppedAutoContinuation?: (
      reason: GoalAutoContinuationStopReason
    ) => RuntimeRunAutoContinuationStatus | undefined;
    readonly buildPreHostStoppedAutoContinuation?: (
      reason: QueueCancellationReason | 'pre_exec_write_failed'
    ) => RuntimeRunAutoContinuationStatus | undefined;
    readonly onPreHostCancelledStoppedAutoContinuation?: (
      reason: QueueCancellationReason | 'pre_exec_write_failed'
    ) => void;
    readonly onPreExecCancelled: (reason: QueueCancellationReason) => TResult;
    readonly onDeliverySettled?: (
      outcome:
        | {
            readonly kind: 'resolved';
            readonly status: 'completed' | 'aborted' | 'failed';
            readonly result: TResult;
          }
        | { readonly kind: 'rejected'; readonly error: unknown }
    ) => void;
  }): Promise<TResult> {
    const { active, cleanupSignal, runOnHost, onPreExecCancelled, onDeliverySettled } = params;
    const abortEpochAtStart = this.#abortEpoch;
    const { resolvedDir, resolvedFile } = resolveAndVerifySessionPaths(this.#dataDir, this.#record);
    const deliveryId = active.kind === 'prompt' ? active.deliveryId : undefined;
    const baseRun = {
      projectId: this.projectId,
      sessionId: this.sessionId,
      kind: active.kind,
      ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
      ...(active.kind === 'prompt' && active.origin !== undefined ? { origin: active.origin } : {}),
      runId: active.runId,
      ...(deliveryId !== undefined ? { deliveryId } : {}),
    } as const;
    const compactFallbackFlag = active.kind === 'compact' ? { compacted: false } : {};

    const persistRunTrace = async (traceParams: {
      readonly executed: boolean;
      readonly outcome: EngineRunOutcome | 'unknown';
      readonly settled: boolean;
      readonly interrupted: boolean;
      readonly stage: RuntimeRunStage;
      readonly reasonCode: string;
      readonly durationMs?: number;
      readonly compacted?: boolean;
      readonly errorCode?: RuntimeErrorCode;
      readonly rawResult?: TResult;
      readonly goalSettlement?: RuntimeGoalSettlement;
      readonly autoContinuation?: RuntimeRunAutoContinuationStatus;
    }): Promise<{
      readonly stopReason?: EngineRunResult['stopReason'];
      readonly durationMs?: number;
      readonly usage?: EngineRunResult['usage'];
      readonly compactionUsage?: EngineRunResult['compactionUsage'];
      readonly inputCache?: EngineRunResult['inputCache'];
      readonly assistantEntryIds: readonly string[];
      readonly entryAssociation: RuntimeEntryAssociationStatus;
      readonly traceRecorded: boolean;
    }> => {
      const promptResult =
        active.kind === 'prompt'
          ? (traceParams.rawResult as unknown as EngineRunResult | undefined)
          : undefined;
      const compactResult =
        active.kind === 'compact'
          ? (traceParams.rawResult as unknown as EngineCompactResult | undefined)
          : undefined;
      const stopReason = promptResult?.stopReason;
      const durationMs =
        traceParams.durationMs ?? promptResult?.durationMs ?? compactResult?.durationMs;
      const usage = promptResult?.usage ?? compactResult?.usage;
      const compactionUsage = promptResult?.compactionUsage;
      const inputCache = promptResult?.inputCache;
      const compactions = promptResult?.compactions;
      const toolTraces = promptResult?.toolCalls
        ? buildCompactToolTraces(promptResult.toolCalls)
        : {};
      const assistantEntryIds: readonly string[] =
        active.kind === 'compact' || !traceParams.executed
          ? []
          : promptResult?.assistantEntryIds !== undefined
            ? promptResult.assistantEntryIds
            : [];
      const entryAssociation: RuntimeEntryAssociationStatus =
        active.kind === 'compact' || !traceParams.executed
          ? 'none'
          : promptResult?.entryAssociation !== undefined
            ? promptResult.entryAssociation
            : 'unknown';

      let traceRecorded = true;
      if (this.#recordTrace && active.executionId !== undefined) {
        const traceRecord: RuntimeExecutionTrace = {
          executionId: active.executionId,
          sessionId: this.sessionId,
          projectId: this.projectId,
          workspace: this.workspace,
          kind: active.kind,
          ...(active.kind === 'prompt' && active.origin !== undefined
            ? { origin: active.origin }
            : {}),
          runId: active.runId,
          ...(deliveryId !== undefined ? { deliveryId } : {}),
          executed: traceParams.executed,
          outcome: traceParams.outcome,
          settled: traceParams.settled,
          interrupted: traceParams.interrupted,
          stage: traceParams.stage,
          reasonCode: traceParams.reasonCode,
          ...(stopReason !== undefined ? { stopReason } : {}),
          ...(traceParams.errorCode !== undefined ? { errorCode: traceParams.errorCode } : {}),
          startedAt: active.startedAt,
          settledAt: new Date().toISOString(),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(traceParams.compacted !== undefined ? { compacted: traceParams.compacted } : {}),
          ...(usage !== undefined ? { usage: structuredClone(usage) } : {}),
          ...(compactionUsage !== undefined
            ? { compactionUsage: structuredClone(compactionUsage) }
            : {}),
          ...(inputCache !== undefined ? { inputCache: structuredClone(inputCache) } : {}),
          ...(compactions !== undefined && compactions.length > 0
            ? { compactions: structuredClone(compactions) }
            : {}),
          ...toolTraces,
          assistantEntryIds: Object.freeze([...assistantEntryIds]),
          entryAssociation,
          ...(active.boundGoal !== undefined
            ? { goalId: active.boundGoal.goalId, goalRevision: active.boundGoal.revision }
            : active.continuationTarget !== undefined
              ? {
                  goalId: active.continuationTarget.goalId,
                  goalRevision: active.continuationTarget.revision,
                }
              : {}),
          ...(traceParams.goalSettlement !== undefined
            ? { goalSettlement: Object.freeze({ ...traceParams.goalSettlement }) }
            : {}),
          ...(traceParams.autoContinuation !== undefined
            ? { autoContinuation: Object.freeze({ ...traceParams.autoContinuation }) }
            : {}),
          ...(active.kind === 'prompt' && active.externalWaitRequested === true
            ? { externalWaitRequested: true }
            : {}),
        };
        const recordOutcome = await this.#recordTrace(traceRecord);
        traceRecorded = recordOutcome.recorded;
      }

      return {
        ...(stopReason !== undefined ? { stopReason } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(compactionUsage !== undefined ? { compactionUsage } : {}),
        ...(inputCache !== undefined ? { inputCache } : {}),
        assistantEntryIds,
        entryAssociation,
        traceRecorded,
      };
    };

    const settlePreHostCancelled = async (reason: QueueCancellationReason): Promise<TResult> => {
      if (this.#phase() === 'unloaded' || this.#eventsClosed) {
        return onPreExecCancelled(reason);
      }
      const hadEmittedRunStarted = active.executionStage === 'run_started';
      const cancelStage: RuntimeRunStage = hadEmittedRunStarted ? 'run_started' : 'pre_host';
      if (hadEmittedRunStarted) {
        this.#emit(
          buildRunFinishedPayload({
            ...baseRun,
            outcome: 'aborted',
            hostSettled: true,
            durationMs: 0,
            ...compactFallbackFlag,
          })
        );
      }
      const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
      try {
        await this.#mutateRecord((current) => buildIdleSessionRecord(current, transcriptCreated));
        const phaseNow = this.#phase();
        if (phaseNow === 'running' || phaseNow === 'aborting') {
          this.#state = { phase: 'idle' };
          this.syncIdleGoalToolVisibility();
        }
      } catch (revertError) {
        const info = this.#enterInterruptedInMemory(
          active.executionId,
          active.runId,
          'unknown_state',
          active.baseline
        );
        this.#record = buildInterruptedSessionRecord(this.#record, transcriptCreated, info);
        const errorCode = sanitizeRuntimeErrorCode(revertError) ?? 'WRITE_FAILED';
        const autoContinuation = hadEmittedRunStarted
          ? params.buildPreHostStoppedAutoContinuation?.('pre_exec_write_failed')
          : undefined;
        const traceInfo = await persistRunTrace({
          executed: false,
          outcome: 'failed',
          settled: false,
          interrupted: true,
          stage: cancelStage,
          reasonCode: errorCode,
          durationMs: 0,
          ...compactFallbackFlag,
          errorCode,
          ...(autoContinuation !== undefined ? { autoContinuation } : {}),
        });
        onDeliverySettled?.({ kind: 'rejected', error: revertError });
        if (hadEmittedRunStarted) {
          this.#emitRunSettled(active, {
            outcome: 'failed',
            settled: false,
            sessionStatus: 'interrupted',
            interrupted: true,
            stage: cancelStage,
            reasonCode: errorCode,
            durationMs: 0,
            assistantEntryIds: traceInfo.assistantEntryIds,
            entryAssociation: traceInfo.entryAssociation,
            ...(traceInfo.traceRecorded === false ? { traceRecorded: false } : {}),
            ...compactFallbackFlag,
            errorCode,
            ...(autoContinuation !== undefined ? { autoContinuation } : {}),
          });
        } else {
          params.onPreHostCancelledStoppedAutoContinuation?.('pre_exec_write_failed');
          if (deliveryId !== undefined) {
            this.#emit(
              buildDeliveryTerminalPayload({
                projectId: this.projectId,
                sessionId: this.sessionId,
                deliveryId,
                runId: active.runId,
                reason: 'pre_exec_write_failed',
                errorCode,
              })
            );
          }
        }
        this.#emitSessionInterrupted('unknown_state', active.executionId, active.runId, deliveryId);
        throw revertError;
      }

      const cancelledResult = onPreExecCancelled(reason);
      const cancelReasonCode = mapQueueCancelToReasonCode(reason);
      const autoContinuation = hadEmittedRunStarted
        ? params.buildPreHostStoppedAutoContinuation?.(reason)
        : undefined;
      const traceInfo = await persistRunTrace({
        executed: false,
        outcome: 'aborted',
        settled: true,
        interrupted: false,
        stage: cancelStage,
        reasonCode: cancelReasonCode,
        durationMs: 0,
        ...compactFallbackFlag,
        ...(autoContinuation !== undefined ? { autoContinuation } : {}),
      });
      onDeliverySettled?.({ kind: 'resolved', status: 'aborted', result: cancelledResult });
      if (hadEmittedRunStarted) {
        this.#emitRunSettled(active, {
          outcome: 'aborted',
          settled: true,
          sessionStatus: 'idle',
          interrupted: false,
          stage: cancelStage,
          reasonCode: cancelReasonCode,
          durationMs: 0,
          assistantEntryIds: traceInfo.assistantEntryIds,
          entryAssociation: traceInfo.entryAssociation,
          ...(traceInfo.traceRecorded === false ? { traceRecorded: false } : {}),
          ...compactFallbackFlag,
          ...(autoContinuation !== undefined ? { autoContinuation } : {}),
        });
      } else {
        params.onPreHostCancelledStoppedAutoContinuation?.(reason);
        if (deliveryId !== undefined) {
          this.#emit(
            buildDeliveryTerminalPayload({
              projectId: this.projectId,
              sessionId: this.sessionId,
              deliveryId,
              runId: active.runId,
              reason,
            })
          );
        }
      }
      return cancelledResult;
    };

    const settlePreHostFailed = async (prepareError: unknown): Promise<TResult> => {
      if (this.#phase() === 'unloaded' || this.#eventsClosed) {
        throw prepareError;
      }
      const failErrorCode = sanitizeRuntimeErrorCode(prepareError);
      const failReasonCode = failErrorCode ?? 'TRANSIENT_CONTEXT_FAILED';
      this.#emit(
        buildRunFinishedPayload({
          ...baseRun,
          outcome: 'failed',
          hostSettled: true,
          durationMs: 0,
          ...compactFallbackFlag,
          ...(failErrorCode !== undefined ? { errorCode: failErrorCode } : {}),
        })
      );
      const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
      try {
        await this.#mutateRecord((current) => buildIdleSessionRecord(current, transcriptCreated));
        const phaseNow = this.#phase();
        if (phaseNow === 'running' || phaseNow === 'aborting') {
          this.#state = { phase: 'idle' };
          this.syncIdleGoalToolVisibility();
        }
      } catch (revertError) {
        const info = this.#enterInterruptedInMemory(
          active.executionId,
          active.runId,
          'unknown_state',
          active.baseline
        );
        this.#record = buildInterruptedSessionRecord(this.#record, transcriptCreated, info);
        const errorCode = sanitizeRuntimeErrorCode(revertError) ?? 'WRITE_FAILED';
        const autoContinuation =
          params.buildPreHostStoppedAutoContinuation?.('pre_exec_write_failed');
        const traceInfo = await persistRunTrace({
          executed: false,
          outcome: 'failed',
          settled: false,
          interrupted: true,
          stage: 'run_started',
          reasonCode: errorCode,
          durationMs: 0,
          ...compactFallbackFlag,
          errorCode,
          ...(autoContinuation !== undefined ? { autoContinuation } : {}),
        });
        onDeliverySettled?.({ kind: 'rejected', error: revertError });
        this.#emitRunSettled(active, {
          outcome: 'failed',
          settled: false,
          sessionStatus: 'interrupted',
          interrupted: true,
          stage: 'run_started',
          reasonCode: errorCode,
          durationMs: 0,
          assistantEntryIds: traceInfo.assistantEntryIds,
          entryAssociation: traceInfo.entryAssociation,
          ...(traceInfo.traceRecorded === false ? { traceRecorded: false } : {}),
          ...compactFallbackFlag,
          errorCode,
          ...(autoContinuation !== undefined ? { autoContinuation } : {}),
        });
        this.#emitSessionInterrupted('unknown_state', active.executionId, active.runId, deliveryId);
        throw revertError;
      }

      const traceInfo = await persistRunTrace({
        executed: false,
        outcome: 'failed',
        settled: true,
        interrupted: false,
        stage: 'run_started',
        reasonCode: failReasonCode,
        durationMs: 0,
        ...compactFallbackFlag,
        ...(failErrorCode !== undefined ? { errorCode: failErrorCode } : {}),
      });
      onDeliverySettled?.({ kind: 'rejected', error: prepareError });
      this.#emitRunSettled(active, {
        outcome: 'failed',
        settled: true,
        sessionStatus: 'idle',
        interrupted: false,
        stage: 'run_started',
        reasonCode: failReasonCode,
        durationMs: 0,
        assistantEntryIds: traceInfo.assistantEntryIds,
        entryAssociation: traceInfo.entryAssociation,
        ...(traceInfo.traceRecorded === false ? { traceRecorded: false } : {}),
        ...compactFallbackFlag,
        ...(failErrorCode !== undefined ? { errorCode: failErrorCode } : {}),
      });
      throw prepareError;
    };

    try {
      // 1. Capture pre-run persisted branch baseline and record in_flight before any Host execution.
      try {
        let baseline: PersistedTurnBaseline;
        try {
          baseline = existsSync(resolvedFile)
            ? readPersistedBranchBaseline({
                sessionDir: resolvedDir,
                sessionFile: resolvedFile,
                expectedSessionId: this.sessionId,
                expectedCwd: this.workspace,
              })
            : { kind: 'empty' };
        } catch (baselineError) {
          mapEnginePersistenceError(baselineError);
        }
        active.baseline = baseline;

        await this.#mutateRecord((current) => ({
          ...current,
          status: 'in_flight',
          activeRun: {
            ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
            runId: active.runId,
            kind: active.kind,
            startedAt: active.startedAt,
            baseline,
          },
          updatedAt: new Date().toISOString(),
        }));
      } catch (preExecWriteError) {
        const phase = this.#phase();
        if (phase === 'running' || phase === 'aborting') {
          this.#state = { phase: 'idle' };
        }
        const errorCode = sanitizeRuntimeErrorCode(preExecWriteError);
        await persistRunTrace({
          executed: false,
          outcome: 'failed',
          settled: false,
          interrupted: false,
          stage: 'pre_host',
          reasonCode: errorCode ?? 'PRE_EXEC_WRITE_FAILED',
          durationMs: 0,
          ...compactFallbackFlag,
          ...(errorCode !== undefined ? { errorCode } : {}),
        });
        onDeliverySettled?.({ kind: 'rejected', error: preExecWriteError });
        params.onPreHostCancelledStoppedAutoContinuation?.('pre_exec_write_failed');
        if (deliveryId !== undefined) {
          this.#emit(
            buildDeliveryTerminalPayload({
              projectId: this.projectId,
              sessionId: this.sessionId,
              deliveryId,
              runId: active.runId,
              reason: 'pre_exec_write_failed',
              ...(errorCode !== undefined ? { errorCode } : {}),
            })
          );
        }
        throw preExecWriteError;
      }

      // 2. Re-check ownership/cancellation right after in_flight write before emitting run_started.
      const preStartCancel = this.#getPreHostCancellationReason({
        active,
        ...(params.isItemCancelled ? { isItemCancelled: params.isItemCancelled } : {}),
        ...(params.callerSignalAborted ? { callerSignalAborted: params.callerSignalAborted } : {}),
      });
      if (preStartCancel !== undefined) {
        return await settlePreHostCancelled(preStartCancel);
      }

      // 3. Emit run_started, then re-verify ownership & cancellation BEFORE entering Host so a
      // synchronous unload/close/abort inside the run_started callback never invokes a disposed Host.
      active.executionStage = 'run_started';
      this.#emit(buildRunStartedPayload(baseRun));

      const postStartCancel = this.#getPreHostCancellationReason({
        active,
        ...(params.isItemCancelled ? { isItemCancelled: params.isItemCancelled } : {}),
        ...(params.callerSignalAborted ? { callerSignalAborted: params.callerSignalAborted } : {}),
      });
      if (postStartCancel !== undefined) {
        return await settlePreHostCancelled(postStartCancel);
      }

      // 4. Bind Goal snapshot / dynamic host transient context (if provided) and execute on Host.
      // Race async preparation against active.abortController.signal so abort/stopExecution/unload
      // never blocks on an uncooperative resolveTransientContext callback.
      let prepared: TPrepared;
      try {
        const preparedMaybe = params.prepareBeforeHost?.();
        if (isPromiseLike(preparedMaybe)) {
          preparedMaybe.then(undefined, () => undefined);
          let cleanupPrepareAbort: (() => void) | undefined;
          try {
            const abortRace = new Promise<never>((_resolve, reject) => {
              if (active.abortController.signal.aborted) {
                reject(new Error('PREPARATION_ABORTED'));
                return;
              }
              const onAbort = (): void => {
                reject(new Error('PREPARATION_ABORTED'));
              };
              active.abortController.signal.addEventListener('abort', onAbort, { once: true });
              cleanupPrepareAbort = () => {
                active.abortController.signal.removeEventListener('abort', onAbort);
              };
            });
            prepared = (await Promise.race([preparedMaybe, abortRace])) as TPrepared;
          } finally {
            cleanupPrepareAbort?.();
          }
        } else {
          prepared = preparedMaybe as TPrepared;
        }
      } catch (prepareError) {
        const prepareCancel = this.#getPreHostCancellationReason({
          active,
          ...(params.isItemCancelled ? { isItemCancelled: params.isItemCancelled } : {}),
          ...(params.callerSignalAborted
            ? { callerSignalAborted: params.callerSignalAborted }
            : {}),
        });
        if (prepareCancel !== undefined) {
          return await settlePreHostCancelled(prepareCancel);
        }
        return await settlePreHostFailed(prepareError);
      }

      const postPrepareCancel = this.#getPreHostCancellationReason({
        active,
        ...(params.isItemCancelled ? { isItemCancelled: params.isItemCancelled } : {}),
        ...(params.callerSignalAborted ? { callerSignalAborted: params.callerSignalAborted } : {}),
      });
      if (postPrepareCancel !== undefined) {
        return await settlePreHostCancelled(postPrepareCancel);
      }

      active.executionStage = 'in_host';
      let result: TResult | undefined;
      let hostError: unknown;
      let hasHostError = false;
      try {
        result = await runOnHost(prepared);
      } catch (err) {
        hasHostError = true;
        hostError = err;
      } finally {
        active.executionStage = 'host_finished';
      }

      // If unload() timed out past disposeGracePeriodMs, do not touch disk, state, or emit late events.
      if (this.#phase() === 'unloaded' || this.#eventsClosed) {
        if (hasHostError) {
          throw hostError;
        }
        return result as TResult;
      }

      const compacted =
        active.kind === 'compact' && !hasHostError && result && 'compacted' in result
          ? Boolean((result as unknown as EngineCompactResult).compacted)
          : undefined;
      const compactedField = compacted !== undefined ? { compacted } : {};
      const finishedDurationMs =
        !hasHostError &&
        result &&
        'durationMs' in result &&
        typeof (result as { readonly durationMs?: unknown }).durationMs === 'number'
          ? (result as { readonly durationMs: number }).durationMs
          : Math.max(0, Date.now() - Date.parse(active.startedAt));
      const hostErrorCode = hasHostError ? sanitizeRuntimeErrorCode(hostError) : undefined;
      const hostStopReason =
        active.kind === 'prompt' && !hasHostError && result
          ? (result as unknown as EngineRunResult).stopReason
          : undefined;

      this.#emit(
        buildRunFinishedPayload({
          ...baseRun,
          outcome: !hasHostError && result ? result.outcome : 'failed',
          hostSettled: !hasHostError && result ? result.settled : false,
          durationMs: finishedDurationMs,
          ...(hostStopReason !== undefined ? { stopReason: hostStopReason } : {}),
          ...compactedField,
          ...(hostErrorCode !== undefined ? { errorCode: hostErrorCode } : {}),
        })
      );

      const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);

      if (!hasHostError && result?.settled) {
        try {
          await this.#mutateRecord((current) => buildIdleSessionRecord(current, transcriptCreated));
          const goalSettlement = await params.settleGoalAfterIndex?.(result);
          const preparedMaybe = params.prepareAutoContinuationOnSettled?.({
            result,
            goalSettlement,
            abortEpochAtStart,
          });
          const preparedAuto = isPromiseLike(preparedMaybe) ? await preparedMaybe : preparedMaybe;
          const phaseNow = this.#phase();
          if (phaseNow === 'running' || phaseNow === 'aborting') {
            this.#state = { phase: 'idle' };
            this.syncIdleGoalToolVisibility();
          }
          const finalResult =
            goalSettlement !== undefined ? ({ ...result, goalSettlement } as TResult) : result;
          onDeliverySettled?.({ kind: 'resolved', status: result.outcome, result: finalResult });
          let autoContinuation = preparedAuto?.status;
          if (preparedAuto?.schedule) {
            if (
              this.#phase() === 'idle' &&
              this.#queue.length === 0 &&
              abortEpochAtStart === this.#abortEpoch &&
              !this.#isRuntimeClosed()
            ) {
              this.#armAutoContinuation(
                preparedAuto.schedule.target,
                preparedAuto.schedule.nextConsecutiveRuns,
                preparedAuto.schedule.injectNoProgressCorrection
              );
            } else {
              this.#noProgressChain = undefined;
              autoContinuation = {
                ...preparedAuto.status,
                status: 'stopped',
                reason: this.#isRuntimeClosed()
                  ? 'runtime_closed'
                  : this.#queue.length > 0
                    ? 'user_input_pending'
                    : abortEpochAtStart !== this.#abortEpoch
                      ? 'run_aborted'
                      : 'session_busy',
              };
            }
          }
          const settledReasonCode =
            result.outcome === 'completed'
              ? 'COMPLETED'
              : result.outcome === 'aborted'
                ? active.toolCallLimitExceeded
                  ? 'MAX_TOOL_CALLS_PER_RUN'
                  : active.sessionAborted
                    ? 'SESSION_ABORTED'
                    : active.executionStopped
                      ? 'EXECUTION_STOPPED'
                      : params.callerSignalAborted?.()
                        ? 'CALLER_SIGNAL_ABORTED'
                        : 'EXECUTION_ABORTED'
                : hostStopReason === 'error'
                  ? 'MODEL_OR_GATEWAY_ERROR'
                  : 'EXECUTION_FAILED';
          const traceInfo = await persistRunTrace({
            executed: true,
            outcome: result.outcome,
            settled: true,
            interrupted: false,
            stage: 'in_host',
            reasonCode: settledReasonCode,
            durationMs: finishedDurationMs,
            ...compactedField,
            rawResult: finalResult,
            ...(goalSettlement !== undefined ? { goalSettlement } : {}),
            ...(autoContinuation !== undefined ? { autoContinuation } : {}),
          });
          this.#emitRunSettled(active, {
            outcome: result.outcome,
            settled: true,
            sessionStatus: 'idle',
            interrupted: false,
            stage: 'in_host',
            reasonCode: settledReasonCode,
            ...(traceInfo.stopReason !== undefined ? { stopReason: traceInfo.stopReason } : {}),
            durationMs: finishedDurationMs,
            ...(traceInfo.usage !== undefined ? { usage: traceInfo.usage } : {}),
            ...(traceInfo.compactionUsage !== undefined
              ? { compactionUsage: traceInfo.compactionUsage }
              : {}),
            ...(traceInfo.inputCache !== undefined ? { inputCache: traceInfo.inputCache } : {}),
            assistantEntryIds: traceInfo.assistantEntryIds,
            entryAssociation: traceInfo.entryAssociation,
            ...(traceInfo.traceRecorded === false ? { traceRecorded: false } : {}),
            ...compactedField,
            ...(goalSettlement !== undefined ? { goalSettlement } : {}),
            ...(autoContinuation !== undefined ? { autoContinuation } : {}),
            ...(active.externalWaitRequested === true ? { externalWaitRequested: true } : {}),
          });
          return finalResult;
        } catch (settlementWriteError) {
          // Post-execution settlement failed while disk remains in_flight -> force blocking interrupted state.
          const info = this.#enterInterruptedInMemory(
            active.executionId,
            active.runId,
            'unknown_state',
            active.baseline
          );
          this.#record = buildInterruptedSessionRecord(this.#record, transcriptCreated, info);
          const goalSettlement = params.finalizeNonCommittedGoal?.(result);
          const autoContinuation = params.buildStoppedAutoContinuation?.('session_interrupted');
          const settleErrorCode = sanitizeRuntimeErrorCode(settlementWriteError) ?? 'WRITE_FAILED';
          const traceInfo = await persistRunTrace({
            executed: true,
            outcome: 'failed',
            settled: false,
            interrupted: true,
            stage: 'post_host_settlement',
            reasonCode: settleErrorCode,
            durationMs: finishedDurationMs,
            ...compactedField,
            errorCode: settleErrorCode,
            rawResult: result,
            ...(goalSettlement !== undefined ? { goalSettlement } : {}),
            ...(autoContinuation !== undefined ? { autoContinuation } : {}),
          });
          onDeliverySettled?.({ kind: 'rejected', error: settlementWriteError });
          this.#emitRunSettled(active, {
            outcome: 'failed',
            settled: false,
            sessionStatus: 'interrupted',
            interrupted: true,
            stage: 'post_host_settlement',
            reasonCode: settleErrorCode,
            ...(traceInfo.stopReason !== undefined ? { stopReason: traceInfo.stopReason } : {}),
            durationMs: finishedDurationMs,
            ...(traceInfo.usage !== undefined ? { usage: traceInfo.usage } : {}),
            ...(traceInfo.compactionUsage !== undefined
              ? { compactionUsage: traceInfo.compactionUsage }
              : {}),
            ...(traceInfo.inputCache !== undefined ? { inputCache: traceInfo.inputCache } : {}),
            assistantEntryIds: traceInfo.assistantEntryIds,
            entryAssociation: traceInfo.entryAssociation,
            ...(traceInfo.traceRecorded === false ? { traceRecorded: false } : {}),
            ...compactedField,
            errorCode: settleErrorCode,
            ...(goalSettlement !== undefined ? { goalSettlement } : {}),
            ...(autoContinuation !== undefined ? { autoContinuation } : {}),
          });
          this.#emitSessionInterrupted(
            'unknown_state',
            active.executionId,
            active.runId,
            deliveryId
          );
          throw settlementWriteError;
        }
      }

      const interruptReason: InterruptionReason = hasHostError ? 'unknown_state' : 'unsettled_run';
      const info = this.#enterInterruptedInMemory(
        active.executionId,
        active.runId,
        interruptReason,
        active.baseline
      );
      this.#record = buildInterruptedSessionRecord(this.#record, transcriptCreated, info);
      await this.#mutateRecord((current) =>
        buildInterruptedSessionRecord(current, transcriptCreated, info)
      ).catch(() => undefined);

      const nonCommittedGoal = params.finalizeNonCommittedGoal?.(hasHostError ? undefined : result);
      const autoContinuation = params.buildStoppedAutoContinuation?.(
        active.userAborted || abortEpochAtStart !== this.#abortEpoch
          ? 'run_aborted'
          : 'session_interrupted'
      );
      const finalUnsettledResult =
        !hasHostError && result && nonCommittedGoal !== undefined
          ? ({ ...result, goalSettlement: nonCommittedGoal } as TResult)
          : result;

      const unsettledReasonCode = hostErrorCode ?? 'UNSETTLED_RUN';
      const traceInfo = await persistRunTrace({
        executed: true,
        outcome: 'failed',
        settled: false,
        interrupted: true,
        stage: 'in_host',
        reasonCode: unsettledReasonCode,
        durationMs: finishedDurationMs,
        ...compactedField,
        ...(hostErrorCode !== undefined ? { errorCode: hostErrorCode } : {}),
        ...(hasHostError || finalUnsettledResult === undefined
          ? {}
          : { rawResult: finalUnsettledResult }),
        ...(nonCommittedGoal !== undefined ? { goalSettlement: nonCommittedGoal } : {}),
        ...(autoContinuation !== undefined ? { autoContinuation } : {}),
      });

      if (hasHostError) {
        onDeliverySettled?.({ kind: 'rejected', error: hostError });
      } else if (finalUnsettledResult) {
        onDeliverySettled?.({
          kind: 'resolved',
          status: finalUnsettledResult.outcome,
          result: finalUnsettledResult,
        });
      }
      this.#emitRunSettled(active, {
        outcome: 'failed',
        settled: false,
        sessionStatus: 'interrupted',
        interrupted: true,
        stage: 'in_host',
        reasonCode: unsettledReasonCode,
        ...(traceInfo.stopReason !== undefined ? { stopReason: traceInfo.stopReason } : {}),
        durationMs: finishedDurationMs,
        ...(traceInfo.usage !== undefined ? { usage: traceInfo.usage } : {}),
        ...(traceInfo.compactionUsage !== undefined
          ? { compactionUsage: traceInfo.compactionUsage }
          : {}),
        ...(traceInfo.inputCache !== undefined ? { inputCache: traceInfo.inputCache } : {}),
        assistantEntryIds: traceInfo.assistantEntryIds,
        entryAssociation: traceInfo.entryAssociation,
        ...(traceInfo.traceRecorded === false ? { traceRecorded: false } : {}),
        ...compactedField,
        ...(hostErrorCode !== undefined ? { errorCode: hostErrorCode } : {}),
        ...(nonCommittedGoal !== undefined ? { goalSettlement: nonCommittedGoal } : {}),
        ...(autoContinuation !== undefined ? { autoContinuation } : {}),
      });
      this.#emitSessionInterrupted(interruptReason, active.executionId, active.runId, deliveryId);

      if (hasHostError) {
        throw hostError;
      }
      return finalUnsettledResult as TResult;
    } finally {
      cleanupSignal();
      if (active.executionStage === 'in_host') {
        active.executionStage = 'host_finished';
      }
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
      if (
        next.continuationTarget !== undefined &&
        !this.#matchesContinuationTarget(next.continuationTarget)
      ) {
        this.#settleCancelledQueueItem(next, 'goal_stale');
        continue;
      }

      const { handle, cleanupSignal } = this.#createActiveHandle(
        next.id,
        'prompt',
        next.signal,
        next.deliveryId,
        next.continuationTarget,
        next.autoContinuationDepth,
        next.noProgressCorrection,
        next.origin
      );
      this.#deliveryLedger.markRunning(next.deliveryId, handle.executionId);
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
    let preExecCancellationReason: QueueCancellationReason | undefined;
    const toSendResult = (runResult: EngineRunResult): RuntimeSendResult =>
      hasEnteredHostExecution(active.executionStage)
        ? {
            ...runResult,
            executionId: active.executionId ?? randomUUID(),
            deliveryId: item.deliveryId,
            origin: active.origin ?? 'user',
            executed: true,
            assistantEntryIds: runResult.assistantEntryIds ?? [],
            entryAssociation: runResult.entryAssociation ?? 'none',
            ...(active.externalWaitRequested === true ? { externalWaitRequested: true } : {}),
          }
        : {
            ...makeCancelledSendResult(
              this.sessionId,
              item.deliveryId,
              active.runId,
              preExecCancellationReason ?? 'session_aborted'
            ),
            ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
            ...(active.origin !== undefined ? { origin: active.origin } : {}),
          };
    const commitDeliverySettlement = (
      outcome:
        | {
            readonly kind: 'resolved';
            readonly status: 'completed' | 'aborted' | 'failed';
            readonly result: RuntimeSendResult;
          }
        | { readonly kind: 'rejected'; readonly error: unknown }
    ): void => {
      if (item.settled) {
        return;
      }
      item.settled = true;
      if (this.#phase() !== 'unloading' && this.#phase() !== 'unloaded') {
        if (outcome.kind === 'resolved') {
          this.#deliveryLedger.markSettledResolved(item.deliveryId, outcome.status, outcome.result);
        } else {
          this.#deliveryLedger.markSettledRejected(item.deliveryId, outcome.error);
        }
      }
      settleItem =
        outcome.kind === 'resolved'
          ? () => item.resolve(outcome.result)
          : () => item.reject(outcome.error);
    };

    try {
      const observer = item.onEvent;
      const runResult = await this.#runManagedExecution<
        EngineRunResult,
        TransientContextInput | undefined
      >({
        active,
        cleanupSignal,
        isItemCancelled: () => item.cancelled,
        callerSignalAborted: () => item.signal?.aborted === true,
        prepareBeforeHost: async () => {
          const boundGoal = this.#getActiveGoal();
          active.boundGoal = boundGoal;
          active.goalInvalidated = false;
          active.goalBound = true;
          active.goalTracker = new GoalRunDeclarationTracker({
            boundGoal,
            enabledDeclarationToolsCount: this.#enabledDeclarationTools.size,
            enabledDeclarationTools: this.#enabledDeclarationTools,
          });

          this.#syncHostGoalToolsVisibility(
            active.hostInstance,
            boundGoal !== undefined && boundGoal.status === 'active'
          );

          for (const toolName of this.#instanceGrantedTools) {
            if (!this.#goalTools.has(toolName)) {
              active.hostInstance.setToolVisibility(toolName, true);
            }
          }
          if (this.#hostOptions.resolveTurnToolVisibility) {
            const vis = await this.#hostOptions.resolveTurnToolVisibility({
              sessionId: this.sessionId,
              projectId: this.projectId,
              workspace: this.workspace,
              runId: active.runId,
              ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
              deliveryId: item.deliveryId,
              origin: active.origin ?? 'user',
              signal: active.abortController.signal,
            });
            if (vis?.hiddenTools) {
              for (const hiddenName of vis.hiddenTools) {
                if (!this.#goalTools.has(hiddenName)) {
                  active.hostInstance.setToolVisibility(hiddenName, false);
                }
              }
            }
          }

          const resolvedDynamic = this.#hostOptions.resolveTransientContext
            ? snapshotTransientContext(
                await this.#hostOptions.resolveTransientContext({
                  sessionId: this.sessionId,
                  projectId: this.projectId,
                  workspace: this.workspace,
                  runId: active.runId,
                  ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
                  deliveryId: item.deliveryId,
                  origin: active.origin ?? 'user',
                  signal: active.abortController.signal,
                })
              )
            : undefined;

          const contextItems: TransientContextItem[] = [];
          if (boundGoal !== undefined) {
            contextItems.push(buildGoalTransientContextItem(boundGoal));
            const usableDeclarationTools = GOAL_DECLARATION_TOOL_NAMES.filter(
              (name) =>
                this.#enabledDeclarationTools.has(name) && this.#instanceGrantedTools.has(name)
            );
            if (usableDeclarationTools.length > 0) {
              contextItems.push({
                label: 'goal-declaration-rules',
                content: buildGoalDeclarationRulesContent(usableDeclarationTools),
              });
            }
            if (active.noProgressCorrection === true) {
              contextItems.push({
                label: NO_PROGRESS_CORRECTION_LABEL,
                content: NO_PROGRESS_CORRECTION_CONTENT,
              });
            }
          }
          if (resolvedDynamic !== undefined) {
            contextItems.push(...resolvedDynamic);
          }
          if (item.transientContext !== undefined) {
            contextItems.push(...item.transientContext);
          }
          return contextItems.length > 0 ? contextItems : undefined;
        },
        runOnHost: (transientContext) => {
          const runOptions = {
            runId: active.runId,
            signal: active.abortController.signal,
            ...(transientContext !== undefined ? { transientContext } : {}),
            onEvent: (event: EngineEvent) => {
              if (!item.settled && this.#canDeliverEventsFor(active)) {
                active.goalTracker?.onEngineEvent(event);
                if (
                  event.type === 'tool_call_start' &&
                  active.autoContinuationDepth !== undefined &&
                  this.#autoContinuationConfig.enabled
                ) {
                  const nextToolCount = (active.toolCallCount ?? 0) + 1;
                  active.toolCallCount = nextToolCount;
                  if (nextToolCount > this.#autoContinuationConfig.maxToolCallsPerRun) {
                    active.toolCallLimitExceeded = true;
                    active.abortController.abort();
                  }
                }
                this.#emitHostDetailEvent(active, event);
                if (observer) {
                  return observer(event);
                }
              }
              return undefined;
            },
          };
          if (active.continuationTarget !== undefined) {
            return active.hostInstance.continueInternal(runOptions);
          }
          if (active.origin === 'host_background') {
            return active.hostInstance.continueInternal({
              ...runOptions,
              trigger: {
                customType: HOST_BACKGROUND_CUSTOM_TYPE,
                content: HOST_BACKGROUND_SIGNAL,
                details: {
                  origin: 'host_background',
                  version: 1,
                },
              },
            });
          }
          return active.hostInstance.prompt(item.input, runOptions);
        },
        settleGoalAfterIndex: async (runResult) => {
          const tracker = active.goalTracker;
          if (!tracker?.shouldEmitGoalSettlement) {
            return undefined;
          }
          const decision = tracker.evaluateForSettlement({
            outcome: runResult.outcome,
            settled: runResult.settled,
            aborted: active.abortController.signal.aborted,
          });
          if (decision.action === 'none') {
            return freezeGoalSettlement({ status: 'no_proposal' });
          }
          const bound = tracker.boundGoal;
          if (decision.action === 'reject') {
            return freezeGoalSettlement({
              status: 'rejected',
              reason: decision.reason,
              ...(bound !== undefined ? { goalId: bound.goalId } : {}),
              ...(decision.proposal !== undefined
                ? {
                    targetStatus: decision.proposal.targetStatus,
                    toolName: decision.proposal.toolName,
                  }
                : {}),
            });
          }
          if (!bound) {
            return freezeGoalSettlement({
              status: 'rejected',
              reason: 'goal_not_bound',
              targetStatus: decision.proposal.targetStatus,
              toolName: decision.proposal.toolName,
            });
          }
          const canCommitRun = (): boolean =>
            !this.#isRuntimeClosed() &&
            this.#phase() === 'running' &&
            !active.abortController.signal.aborted;
          if (!canCommitRun()) {
            return freezeGoalSettlement({
              status: 'rejected',
              reason: 'run_not_completed',
              goalId: bound.goalId,
              targetStatus: decision.proposal.targetStatus,
              toolName: decision.proposal.toolName,
            });
          }
          return this.#settleGoal({
            sessionId: this.sessionId,
            expectedGoalId: bound.goalId,
            expectedRevision: bound.revision,
            targetStatus: decision.proposal.targetStatus,
            toolName: decision.proposal.toolName,
            text: decision.proposal.text,
            ...(decision.proposal.claim !== undefined ? { claim: decision.proposal.claim } : {}),
            ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
            runId: active.runId,
            ...(active.deliveryId !== undefined ? { deliveryId: active.deliveryId } : {}),
            toolCallId: decision.toolCallId,
            canCommit: canCommitRun,
            isInvalidated: () => active.goalInvalidated === true,
          });
        },
        finalizeNonCommittedGoal: (runResult) =>
          active.goalTracker?.buildNonCommittedSettlement({
            outcome: runResult?.outcome ?? 'failed',
            settled: runResult?.settled ?? false,
            aborted: active.abortController.signal.aborted,
          }),
        prepareAutoContinuationOnSettled: ({ result, goalSettlement, abortEpochAtStart }) => {
          if (!this.#autoContinuationConfig.enabled) {
            this.#noProgressChain = undefined;
            return undefined;
          }
          const origin: RuntimeRunOrigin =
            active.autoContinuationDepth !== undefined ? 'internal_continuation' : 'user';
          const consecutiveRuns = active.autoContinuationDepth ?? 0;
          const boundTarget = active.boundGoal
            ? { goalId: active.boundGoal.goalId, revision: active.boundGoal.revision }
            : active.continuationTarget;
          const currentActiveGoal = this.#getActiveGoal();
          const latestGoal =
            currentActiveGoal ??
            (boundTarget !== undefined ? this.#getGoalById(boundTarget.goalId) : undefined);

          const chainMatches =
            origin === 'internal_continuation' &&
            boundTarget !== undefined &&
            this.#noProgressChain !== undefined &&
            this.#noProgressChain.goalId === boundTarget.goalId &&
            this.#noProgressChain.goalRevision === boundTarget.revision;

          const noProgressTurn = evaluateNoProgressTurn({
            origin,
            previousConsecutiveNoProgressRuns: chainMatches
              ? (this.#noProgressChain?.consecutiveNoProgressRuns ?? 0)
              : 0,
            previousComparableReplyDigest: chainMatches
              ? this.#noProgressChain?.lastComparableReplyDigest
              : undefined,
            assistantText: result.text,
            toolCalls: result.toolCalls,
          });

          const decision = evaluatePostRunAutoContinuation({
            enabled: this.#autoContinuationConfig.enabled,
            maxConsecutiveRuns: this.#autoContinuationConfig.maxConsecutiveRuns,
            currentConsecutiveRuns: consecutiveRuns,
            runtimeClosed: this.#isRuntimeClosed(),
            sessionUnloaded: this.#phase() === 'unloading' || this.#phase() === 'unloaded',
            runKind: active.kind,
            executed: hasEnteredHostExecution(active.executionStage),
            outcome: result.outcome,
            settled: result.settled,
            aborted: active.abortController.signal.aborted,
            userAborted: active.userAborted === true || abortEpochAtStart !== this.#abortEpoch,
            toolCallLimitReached: active.toolCallLimitExceeded === true,
            sessionStatus: this.status,
            interrupted: this.status === 'interrupted',
            boundGoal: boundTarget,
            latestGoal,
            goalSettlement,
            declarationToolDeniedInRun: isDeclarationToolDeniedInRun(result.toolCalls),
            declarationChannelAvailable:
              this.#isDeclarationChannelAvailableForAutoContinuation(latestGoal),
            approvalRejectedInRun: active.approvalRejectedInRun === true,
            externalWaitRequested: active.externalWaitRequested === true,
            userQueueLength: this.#queue.length,
            noProgressReached: noProgressTurn.shouldStopForNoProgress,
          });

          if (decision.shouldContinue) {
            this.#noProgressChain = {
              goalId: decision.target.goalId,
              goalRevision: decision.target.revision,
              consecutiveNoProgressRuns: noProgressTurn.nextConsecutiveNoProgressRuns,
              lastComparableReplyDigest: noProgressTurn.nextComparableReplyDigest,
            };
            return {
              status: {
                origin,
                status: 'scheduled',
                goalId: decision.target.goalId,
                goalRevision: decision.target.revision,
                consecutiveRuns,
                ...(noProgressTurn.shouldInjectCorrectionOnNextRun
                  ? { noProgressCorrectionScheduled: true }
                  : {}),
              },
              schedule: {
                target: decision.target,
                nextConsecutiveRuns: decision.nextConsecutiveRuns,
                injectNoProgressCorrection: noProgressTurn.shouldInjectCorrectionOnNextRun,
              },
            };
          }

          this.#noProgressChain = undefined;
          if (decision.reason !== 'no_progress' || !boundTarget) {
            return {
              status: {
                origin,
                status: 'stopped',
                reason: decision.reason,
                ...(boundTarget !== undefined
                  ? { goalId: boundTarget.goalId, goalRevision: boundTarget.revision }
                  : {}),
                consecutiveRuns,
              },
            };
          }

          return (async () => {
            const pauseOutcome = await this.#pauseGoalIfMatch({
              sessionId: this.sessionId,
              expectedGoalId: boundTarget.goalId,
              expectedRevision: boundTarget.revision,
              canCommit: () =>
                !this.#isRuntimeClosed() &&
                this.#phase() === 'running' &&
                !active.abortController.signal.aborted &&
                !active.userAborted &&
                abortEpochAtStart === this.#abortEpoch &&
                this.#queue.length === 0,
              isInvalidated: () => active.goalInvalidated === true,
            });

            if (pauseOutcome.status === 'paused') {
              return {
                status: {
                  origin,
                  status: 'stopped' as const,
                  reason: 'no_progress' as const,
                  goalId: boundTarget.goalId,
                  goalRevision: boundTarget.revision,
                  consecutiveRuns,
                  goalPaused: true,
                },
              };
            }

            if (pauseOutcome.status === 'write_failed') {
              return {
                status: {
                  origin,
                  status: 'stopped' as const,
                  reason: 'no_progress' as const,
                  goalId: boundTarget.goalId,
                  goalRevision: boundTarget.revision,
                  consecutiveRuns,
                  goalPaused: false,
                  errorCode: pauseOutcome.errorCode,
                },
              };
            }

            let finalReason: GoalAutoContinuationStopReason = 'no_progress';
            if (this.#isRuntimeClosed()) {
              finalReason = 'runtime_closed';
            } else if (this.#phase() === 'unloading' || this.#phase() === 'unloaded') {
              finalReason = 'session_unloaded';
            } else if (
              active.userAborted === true ||
              active.abortController.signal.aborted ||
              abortEpochAtStart !== this.#abortEpoch
            ) {
              finalReason = 'run_aborted';
            } else if (this.#queue.length > 0) {
              finalReason = 'user_input_pending';
            } else {
              const latestAfterSkip =
                this.#getActiveGoal() ?? this.#getGoalById(boundTarget.goalId);
              if (
                latestAfterSkip === undefined ||
                latestAfterSkip.goalId !== boundTarget.goalId ||
                latestAfterSkip.revision !== boundTarget.revision ||
                latestAfterSkip.status !== 'active'
              ) {
                finalReason = mapGoalMismatchToStopReason(boundTarget, latestAfterSkip);
              }
            }

            return {
              status: {
                origin,
                status: 'stopped' as const,
                reason: finalReason,
                goalId: boundTarget.goalId,
                goalRevision: boundTarget.revision,
                consecutiveRuns,
                ...(finalReason === 'no_progress' ? { goalPaused: false } : {}),
              },
            };
          })();
        },
        buildStoppedAutoContinuation: (reason) => {
          this.#noProgressChain = undefined;
          if (!this.#autoContinuationConfig.enabled) {
            return undefined;
          }
          const origin: RuntimeRunOrigin =
            active.autoContinuationDepth !== undefined ? 'internal_continuation' : 'user';
          const consecutiveRuns = active.autoContinuationDepth ?? 0;
          const boundTarget = active.boundGoal
            ? { goalId: active.boundGoal.goalId, revision: active.boundGoal.revision }
            : active.continuationTarget;
          return {
            origin,
            status: 'stopped',
            reason,
            ...(boundTarget !== undefined
              ? { goalId: boundTarget.goalId, goalRevision: boundTarget.revision }
              : {}),
            consecutiveRuns,
          };
        },
        buildPreHostStoppedAutoContinuation: (cancelReason) => {
          this.#noProgressChain = undefined;
          if (!this.#autoContinuationConfig.enabled) {
            return undefined;
          }
          const origin: RuntimeRunOrigin =
            active.autoContinuationDepth !== undefined ? 'internal_continuation' : 'user';
          const consecutiveRuns =
            active.autoContinuationDepth !== undefined
              ? Math.max(0, active.autoContinuationDepth - 1)
              : 0;
          const boundTarget = active.continuationTarget;
          const currentActiveGoal = this.#getActiveGoal();
          const latestGoal =
            currentActiveGoal ??
            (boundTarget !== undefined ? this.#getGoalById(boundTarget.goalId) : undefined);
          let stopReason = mapCancellationReasonToStopReason(cancelReason, boundTarget, latestGoal);
          if (
            cancelReason === 'goal_stale' &&
            boundTarget !== undefined &&
            latestGoal !== undefined &&
            latestGoal.status === 'active' &&
            latestGoal.goalId === boundTarget.goalId &&
            latestGoal.revision === boundTarget.revision &&
            !this.#isDeclarationChannelAvailableForAutoContinuation(latestGoal)
          ) {
            stopReason = 'declaration_channel_unavailable';
          }
          return {
            origin,
            status: 'stopped',
            reason: stopReason,
            ...(boundTarget !== undefined
              ? { goalId: boundTarget.goalId, goalRevision: boundTarget.revision }
              : {}),
            consecutiveRuns,
          };
        },
        onPreHostCancelledStoppedAutoContinuation: (cancelReason) => {
          this.#noProgressChain = undefined;
          if (
            !this.#autoContinuationConfig.enabled ||
            active.autoContinuationDepth === undefined ||
            this.#eventsClosed ||
            this.#isRuntimeClosed()
          ) {
            return;
          }
          const phaseNow = this.#phase();
          if (phaseNow === 'unloading' || phaseNow === 'unloaded') {
            return;
          }
          const boundTarget = active.continuationTarget;
          const currentActiveGoal = this.#getActiveGoal();
          const latestGoal =
            currentActiveGoal ??
            (boundTarget !== undefined ? this.#getGoalById(boundTarget.goalId) : undefined);
          let stopReason = mapCancellationReasonToStopReason(cancelReason, boundTarget, latestGoal);
          if (
            cancelReason === 'goal_stale' &&
            boundTarget !== undefined &&
            latestGoal !== undefined &&
            latestGoal.status === 'active' &&
            latestGoal.goalId === boundTarget.goalId &&
            latestGoal.revision === boundTarget.revision &&
            !this.#isDeclarationChannelAvailableForAutoContinuation(latestGoal)
          ) {
            stopReason = 'declaration_channel_unavailable';
          }
          this.#emit(
            buildGoalAutoContinuationStoppedPayload({
              projectId: this.projectId,
              sessionId: this.sessionId,
              reason: stopReason,
              ...(boundTarget !== undefined
                ? { goalId: boundTarget.goalId, goalRevision: boundTarget.revision }
                : {}),
              consecutiveRuns: Math.max(0, active.autoContinuationDepth - 1),
            })
          );
        },
        onPreExecCancelled: (reason) => {
          preExecCancellationReason = reason;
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
        onDeliverySettled: (outcome) => {
          if (outcome.kind === 'rejected') {
            commitDeliverySettlement(outcome);
            return;
          }
          const sendResult = toSendResult(outcome.result);
          commitDeliverySettlement({
            kind: 'resolved',
            status: sendResult.executed ? outcome.status : 'aborted',
            result: sendResult,
          });
        },
      });

      const sendResult = toSendResult(runResult);
      commitDeliverySettlement({
        kind: 'resolved',
        status: sendResult.executed ? runResult.outcome : 'aborted',
        result: sendResult,
      });
    } catch (error) {
      commitDeliverySettlement({ kind: 'rejected', error });
    } finally {
      settleItem?.();
      if (this.#phase() === 'idle' && this.#queue.length > 0) {
        this.#scheduleNext();
      }
    }
  }

  #acceptInternalContinuation(options: InternalContinuationOptions): Promise<RuntimeSendResult> {
    try {
      if (!isPlainObject(options)) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          'Internal continuation options object is required.'
        );
      }
      const expectedGoalId = validateIdentifier('goalId', options.expectedGoalId);
      const expectedGoalRevision = options.expectedGoalRevision;
      if (
        typeof expectedGoalRevision !== 'number' ||
        !Number.isSafeInteger(expectedGoalRevision) ||
        expectedGoalRevision < 1
      ) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          `Invalid expectedGoalRevision "${String(expectedGoalRevision)}": expected a positive safe integer >= 1.`
        );
      }

      this.#assertUsableForMutation();

      const targetGoal = this.#getGoalById(expectedGoalId);
      if (!targetGoal) {
        throw new RuntimeError(
          'GOAL_NOT_FOUND',
          `Goal "${expectedGoalId}" was not found on session "${this.sessionId}".`
        );
      }
      if (targetGoal.status !== 'active') {
        throw new RuntimeError(
          'GOAL_INVALID_TRANSITION',
          `Cannot run internal continuation for goal "${expectedGoalId}" in status "${targetGoal.status}".`
        );
      }
      if (targetGoal.revision !== expectedGoalRevision) {
        throw new RuntimeError(
          'GOAL_CONFLICT',
          `Goal "${expectedGoalId}" revision conflict: expected ${expectedGoalRevision}, current is ${targetGoal.revision}.`
        );
      }

      return this.#acceptDeliveryInternal(
        {
          kind: 'internal_continuation',
          targetGoal: { goalId: expectedGoalId, revision: expectedGoalRevision },
        },
        {
          ...(options.deliveryId !== undefined ? { deliveryId: options.deliveryId } : {}),
          ...(options.runId !== undefined ? { runId: options.runId } : {}),
          ...(options.busyPolicy !== undefined ? { busyPolicy: options.busyPolicy } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          ...(options.onEvent !== undefined ? { onEvent: options.onEvent } : {}),
          ...(options.transientContext !== undefined
            ? { transientContext: options.transientContext }
            : {}),
        }
      ).result;
    } catch (error) {
      return Promise.reject(error);
    }
  }

  #acceptDelivery(input: string, options?: RuntimeSendOptions): RuntimeDeliveryReceipt {
    if (typeof input !== 'string') {
      throw new RuntimeError('INVALID_CONFIG', 'send() input must be a string.');
    }
    return this.#acceptDeliveryInternal({ kind: 'user', input }, options);
  }

  #acceptDeliveryInternal(
    origin:
      | { readonly kind: 'user'; readonly input: string }
      | { readonly kind: 'internal_continuation'; readonly targetGoal: ContinuationGoalTarget }
      | { readonly kind: 'host_background' },
    options?: RuntimeSendOptions
  ): RuntimeDeliveryReceipt {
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
    const inputText = origin.kind === 'user' ? origin.input : '';
    const payloadDigest = computeDeliveryPayloadDigest(
      inputText,
      explicitRunId,
      transientContextSnapshot,
      origin.kind === 'internal_continuation'
        ? {
            kind: 'internal_continuation',
            goalId: origin.targetGoal.goalId,
            goalRevision: origin.targetGoal.revision,
          }
        : origin.kind === 'host_background'
          ? { kind: 'host_background' }
          : undefined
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

    if (origin.kind === 'user') {
      // Cancel any queued host_background items first so user input always takes priority.
      for (let i = this.#queue.length - 1; i >= 0; i -= 1) {
        const queued = this.#queue[i];
        if (queued?.origin === 'host_background') {
          this.#queue.splice(i, 1);
          this.#settleCancelledQueueItem(queued, 'user_preempted');
        }
      }
    }

    const hasUnenteredAutoOrBg =
      this.#state.phase === 'running' &&
      (this.#state.active.continuationTarget !== undefined ||
        this.#state.active.origin === 'host_background') &&
      !hasEnteredHostExecution(this.#state.active.executionStage) &&
      !this.#state.active.userAborted &&
      !this.#state.active.abortController.signal.aborted;

    if (origin.kind === 'user' && hasUnenteredAutoOrBg) {
      if (this.#queue.length > 0) {
        if (busyPolicy === 'reject') {
          throw new RuntimeError(
            'SESSION_BUSY',
            `RuntimeSession "${this.sessionId}" is busy and busyPolicy is "reject".`
          );
        }
        const effectiveQueueLength = this.#queue.length - 1;
        if (effectiveQueueLength >= this.#queueConfig.maxQueueSize) {
          throw new RuntimeError(
            'QUEUE_FULL',
            `RuntimeSession "${this.sessionId}" queue is full (maxQueueSize=${this.#queueConfig.maxQueueSize}).`
          );
        }
      }
    } else if (this.isBusy) {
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
      this.#emit(
        buildDeliveryTerminalPayload({
          projectId: this.projectId,
          sessionId: this.sessionId,
          deliveryId,
          runId,
          reason: 'caller_signal_aborted',
        })
      );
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
    const autoContinuationDepth =
      origin.kind === 'internal_continuation' ? this.#activeDispatchAutoDepth : undefined;
    const noProgressCorrection =
      origin.kind === 'internal_continuation' && this.#activeDispatchNoProgressCorrection;
    const item: QueuedSendItem = {
      deliveryId,
      id: runId,
      input: inputText,
      origin:
        origin.kind === 'internal_continuation'
          ? 'internal_continuation'
          : origin.kind === 'host_background'
            ? 'host_background'
            : 'user',
      ...(origin.kind === 'internal_continuation' ? { continuationTarget: origin.targetGoal } : {}),
      ...(autoContinuationDepth !== undefined ? { autoContinuationDepth } : {}),
      ...(noProgressCorrection ? { noProgressCorrection: true } : {}),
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
    if (origin.kind === 'user') {
      this.#cancelPendingAutoContinuation('user_input_pending', true);
      if (
        this.#state.phase === 'running' &&
        (this.#state.active.continuationTarget !== undefined ||
          this.#state.active.origin === 'host_background') &&
        !hasEnteredHostExecution(this.#state.active.executionStage)
      ) {
        this.#state.active.preemptedByUser = true;
      }
    }
    this.#queue.push(item);

    if (this.#phase() === 'idle') {
      this.#scheduleNext();
    }

    const queueIndex = this.#queue.indexOf(item);
    const initialStatus: RuntimeDeliveryStatus = queueIndex >= 0 ? 'queued' : 'running';
    const runningExecutionId =
      initialStatus === 'running' &&
      this.#state.phase === 'running' &&
      this.#state.active.deliveryId === deliveryId
        ? this.#state.active.executionId
        : undefined;
    if (initialStatus === 'queued') {
      this.#emit({
        type: 'delivery_queued',
        projectId: this.projectId,
        sessionId: this.sessionId,
        deliveryId,
        runId,
        queuePosition: queueIndex,
      });
    }

    return {
      sessionId: this.sessionId,
      deliveryId,
      runId,
      ...(runningExecutionId !== undefined ? { executionId: runningExecutionId } : {}),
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

  deliverBackground(options?: RuntimeBackgroundTurnOptions): Promise<RuntimeDeliveryReceipt> {
    try {
      return Promise.resolve(this.#acceptDeliveryInternal({ kind: 'host_background' }, options));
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

  #withdrawQueuedOrLedger(normalizedId: string): RuntimeWithdrawResult {
    const idx = this.#queue.findIndex((item) => item.deliveryId === normalizedId);
    if (idx >= 0) {
      const [item] = this.#queue.splice(idx, 1);
      if (item) {
        this.#settleCancelledQueueItem(item, 'delivery_withdrawn');
      }
      return Object.freeze({
        deliveryId: normalizedId,
        withdrawn: true,
        status: 'withdrawn',
        reason: 'withdrawn',
      });
    }

    return Object.freeze(this.#deliveryLedger.resolveNonQueuedWithdraw(normalizedId));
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

    return this.#withdrawQueuedOrLedger(normalizedId);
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

    this.#noProgressChain = undefined;
    this.#cancelPendingAutoContinuation('session_busy', true);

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
            onEvent: (event: EngineEvent) => {
              if (this.#canDeliverEventsFor(active)) {
                this.#emitHostDetailEvent(active, event);
                if (observer) {
                  return observer(event);
                }
              }
              return undefined;
            },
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

    this.#abortEpoch += 1;
    this.#noProgressChain = undefined;
    this.#cancelPendingAutoContinuation('run_aborted', true);

    const clearedQueueCount = this.#cancelQueuedItems('session_aborted');

    if (state.phase === 'idle' || state.phase === 'interrupted' || state.phase === 'resolving') {
      return { clearedQueueCount, abortedActiveRun: false };
    }

    const active = state.active;
    active.userAborted = true;
    active.sessionAborted = true;
    if (state.phase === 'running') {
      this.#state = { phase: 'aborting', active };
    }
    active.abortController.abort();
    this.#approvalCoordinator?.cancelAllPending('session_aborted');

    await this.#hostSession.abort();
    await active.done.promise.catch(() => undefined);

    if (this.#phase() === 'idle' && this.#queue.length > 0) {
      this.#scheduleNext();
    }

    return { clearedQueueCount, abortedActiveRun: true };
  }

  #applyTargetedStopOnActive(
    phase: 'running' | 'aborting',
    active: ActiveRunHandle,
    executionId: string
  ): RuntimeStopExecutionResult {
    const stage = active.executionStage;
    if (
      stage === 'host_finished' &&
      phase === 'running' &&
      !active.abortController.signal.aborted
    ) {
      return Object.freeze({
        executionId,
        stopRequested: false,
        alreadyStopping: false,
        reason: 'already_finished',
        kind: active.kind,
        stage,
      });
    }

    if (phase === 'aborting' || active.abortController.signal.aborted) {
      return Object.freeze({
        executionId,
        stopRequested: false,
        alreadyStopping: true,
        reason: 'already_stopping',
        kind: active.kind,
        stage,
      });
    }

    // Atomic identity match + transition + cancel dispatch before any await:
    // preserves queued FIFO deliveries, DeliveryLedger, #abortEpoch, #pendingAutoContinuation, and Goal state.
    this.#state = { phase: 'aborting', active };
    active.executionStopped = true;
    this.#approvalCoordinator?.cancelAllPending('execution_stopped');
    active.abortController.abort();
    if (
      active.executionStage === 'in_host' &&
      !active.hostInstance.isDisposed &&
      this.#phase() === 'aborting'
    ) {
      void this.#hostSession.abort().catch(() => undefined);
    }

    return Object.freeze({
      executionId,
      stopRequested: true,
      alreadyStopping: false,
      reason: 'stop_requested',
      kind: active.kind,
      stage,
    });
  }

  async stopExecution(expectedExecutionId: string): Promise<RuntimeStopExecutionResult> {
    if (
      typeof expectedExecutionId !== 'string' ||
      expectedExecutionId.includes('\0') ||
      expectedExecutionId.trim().length === 0
    ) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        'expectedExecutionId must be a non-empty string without NUL bytes.'
      );
    }
    const executionId = expectedExecutionId.trim();

    const state = this.#state;
    if (this.#isRuntimeClosed() || state.phase === 'unloading' || state.phase === 'unloaded') {
      return Object.freeze({
        executionId,
        stopRequested: false,
        alreadyStopping: false,
        reason: 'session_unloaded',
      });
    }

    if (state.phase !== 'running' && state.phase !== 'aborting') {
      return Object.freeze({
        executionId,
        stopRequested: false,
        alreadyStopping: false,
        reason: 'not_active',
      });
    }

    const active = state.active;
    if (active.executionId !== executionId) {
      return Object.freeze({
        executionId,
        stopRequested: false,
        alreadyStopping: false,
        reason: 'execution_mismatch',
      });
    }

    return this.#applyTargetedStopOnActive(state.phase, active, executionId);
  }

  async stopExecutionAndWithdraw(
    options: import('./types.js').RuntimeStopExecutionAndWithdrawOptions
  ): Promise<import('./types.js').RuntimeStopExecutionAndWithdrawResult> {
    if (!isPlainObject(options)) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        'stopExecutionAndWithdraw options object is required.'
      );
    }

    let expectedExecutionId: string | undefined;
    if (options.expectedExecutionId !== undefined) {
      if (
        typeof options.expectedExecutionId !== 'string' ||
        options.expectedExecutionId.includes('\0') ||
        options.expectedExecutionId.trim().length === 0
      ) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          'expectedExecutionId must be a non-empty string without NUL bytes.'
        );
      }
      expectedExecutionId = options.expectedExecutionId.trim();
    }

    const withdrawIds: string[] = [];
    if (options.withdrawDeliveryIds !== undefined) {
      if (!Array.isArray(options.withdrawDeliveryIds)) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          'withdrawDeliveryIds must be an array of valid deliveryId strings.'
        );
      }
      const seen = new Set<string>();
      const rawList: readonly unknown[] = options.withdrawDeliveryIds;
      for (const rawId of rawList) {
        const normalized = requireDeliveryId(rawId as string);
        if (!seen.has(normalized)) {
          seen.add(normalized);
          withdrawIds.push(normalized);
        }
      }
    }

    if (
      options.stopMatchingActiveDeliveries !== undefined &&
      typeof options.stopMatchingActiveDeliveries !== 'boolean'
    ) {
      throw new RuntimeError('INVALID_CONFIG', 'stopMatchingActiveDeliveries must be a boolean.');
    }
    if (
      options.cancelPendingAutoContinuation !== undefined &&
      typeof options.cancelPendingAutoContinuation !== 'boolean'
    ) {
      throw new RuntimeError('INVALID_CONFIG', 'cancelPendingAutoContinuation must be a boolean.');
    }

    const stopGoalId =
      options.stopActiveInternalContinuationForGoalId !== undefined
        ? validateIdentifier('goalId', options.stopActiveInternalContinuationForGoalId as string)
        : undefined;

    const state = this.#state;
    if (this.#isRuntimeClosed() || state.phase === 'unloading' || state.phase === 'unloaded') {
      return Object.freeze({
        withdrawnResults: Object.freeze(
          withdrawIds.map((deliveryId) =>
            Object.freeze({
              deliveryId,
              withdrawn: false,
              status: 'not_found' as const,
              reason: 'session_unloaded' as const,
            })
          )
        ),
        cancelledPendingAutoContinuation: false,
        ...(expectedExecutionId !== undefined
          ? {
              stopResult: Object.freeze({
                executionId: expectedExecutionId,
                stopRequested: false,
                alreadyStopping: false,
                reason: 'session_unloaded' as const,
              }),
            }
          : {}),
      });
    }

    // 1. Synchronously withdraw specified queued deliveries BEFORE stopping active execution
    //    so withdrawn deliveries can never dequeue (no race), preserving unrelated deliveries.
    const withdrawnResults = Object.freeze(
      withdrawIds.map((deliveryId) => this.#withdrawQueuedOrLedger(deliveryId))
    );

    // 2. Synchronously cancel pending Goal auto-continuation timer if requested.
    let cancelledPendingAutoContinuation = false;
    if (options.cancelPendingAutoContinuation === true && this.#pendingAutoContinuation) {
      const pending = this.#pendingAutoContinuation;
      const latestGoal = this.#getActiveGoal() ?? this.#getGoalById(pending.target.goalId);
      const effectiveReason =
        latestGoal !== undefined &&
        latestGoal.status === 'active' &&
        latestGoal.revision === pending.target.revision
          ? 'run_aborted'
          : mapGoalMismatchToStopReason(pending.target, latestGoal);
      this.#cancelPendingAutoContinuation(effectiveReason, true);
      cancelledPendingAutoContinuation = true;
    }

    // 3. Synchronously stop matching active execution in the same turn.
    let stopResult: RuntimeStopExecutionResult | undefined;
    const withdrawSet = new Set(withdrawIds);
    const active =
      state.phase === 'running' || state.phase === 'aborting' ? state.active : undefined;

    const matchesExpectedExec =
      expectedExecutionId !== undefined && active?.executionId === expectedExecutionId;
    const matchesActiveDelivery =
      options.stopMatchingActiveDeliveries === true &&
      active?.kind === 'prompt' &&
      active.deliveryId !== undefined &&
      withdrawSet.has(active.deliveryId);
    const matchesActiveContinuation =
      stopGoalId !== undefined &&
      active?.kind === 'prompt' &&
      active.origin === 'internal_continuation' &&
      active.continuationTarget?.goalId === stopGoalId;

    if (
      active &&
      (state.phase === 'running' || state.phase === 'aborting') &&
      (matchesExpectedExec || matchesActiveDelivery || matchesActiveContinuation)
    ) {
      stopResult = this.#applyTargetedStopOnActive(
        state.phase,
        active,
        active.executionId ?? expectedExecutionId ?? ''
      );
    } else if (expectedExecutionId !== undefined) {
      stopResult = Object.freeze({
        executionId: expectedExecutionId,
        stopRequested: false,
        alreadyStopping: false,
        reason: active ? ('execution_mismatch' as const) : ('not_active' as const),
      });
    }

    return Object.freeze({
      withdrawnResults,
      cancelledPendingAutoContinuation,
      ...(stopResult !== undefined ? { stopResult } : {}),
    });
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
            ...(strategy === 'discard-unsettled-turn' && previousInfo.baseline !== undefined
              ? { turnBaseline: previousInfo.baseline }
              : {}),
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
          goalTools: this.#goalTools,
          goalToolGuard: this.#goalToolGuard,
          enabledDeclarationTools: this.#enabledDeclarationTools,
          goalDeclarationSink: this.#goalDeclarationSink,
          ...(this.#toolHostSink !== undefined ? { toolHostSink: this.#toolHostSink } : {}),
          ...(this.#approvalGate !== undefined ? { approvalGate: this.#approvalGate } : {}),
        });
      } catch (error) {
        mapEnginePersistenceError(error);
      }
      resolving.candidateHost = candidateHost;
      this.#syncHostPermanentRevocations(candidateHost);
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
      this.#syncHostPermanentRevocations(candidateHost);
      committed = true;
      this.#record = updated;
      this.#hostSession = candidateHost;
      this.#state = { phase: 'idle' };
      this.syncIdleGoalToolVisibility();

      this.#emit({
        type: 'session_interruption_resolved',
        projectId: this.projectId,
        sessionId: this.sessionId,
        strategy,
        previousReason: previousInfo.reason,
        ...(previousInfo.executionId !== undefined
          ? { executionId: previousInfo.executionId }
          : {}),
        ...(previousInfo.runId !== undefined ? { runId: previousInfo.runId } : {}),
      });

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

    const unloadReason: 'unload' | 'runtime_close' = internalOptions?.fromRuntimeClose
      ? 'runtime_close'
      : 'unload';
    const cancelReason: QueueCancellationReason = internalOptions?.fromRuntimeClose
      ? 'runtime_closed'
      : 'session_unloaded';

    const unloadDeferred = createDeferredSignal<HostDisposeResult>();
    this.#state = { phase: 'unloading', promise: unloadDeferred.promise };
    this.#onUnloading(unloadDeferred.promise);

    this.#emit({
      type: 'session_unloading',
      projectId: this.projectId,
      sessionId: this.sessionId,
      reason: unloadReason,
    });

    this.#abortEpoch += 1;
    this.#noProgressChain = undefined;
    this.#cancelPendingAutoContinuation(
      internalOptions?.fromRuntimeClose ? 'runtime_closed' : 'session_unloaded',
      false
    );
    this.#cancelQueuedItems(cancelReason);
    this.#deliveryLedger.clear();
    this.#instanceGrantedTools.clear();
    this.#approvalCoordinator?.cancelAllPending(
      internalOptions?.fromRuntimeClose ? 'runtime_closed' : 'session_unloaded'
    );

    if (activeBeforeUnload) {
      activeBeforeUnload.abortController.abort();
    }
    if (resolvingBeforeUnload) {
      resolvingBeforeUnload.abortController.abort();
    }

    void (async () => {
      let disposeResult: HostDisposeResult = { cleanupErrors: [] };
      try {
        disposeResult = await this.#hostSession.dispose();

        if (resolvingBeforeUnload) {
          await resolvingBeforeUnload.done.promise.catch(() => undefined);
        }

        if (activeBeforeUnload) {
          if (activeBeforeUnload.executionStage !== 'in_host') {
            // Never entered Host (awaiting pre-exec index write or cancelled in run_started) or
            // Host already finished within grace period; wait for deterministic settlement.
            await activeBeforeUnload.done.promise.catch(() => undefined);
          } else {
            // Non-cooperative tool hung past disposeGracePeriodMs: transition unloaded first so late
            // wakeups cannot reset disk to idle, then persist interrupted best-effort.
            this.#state = { phase: 'unloaded' };
            const { resolvedFile } = resolveAndVerifySessionPaths(this.#dataDir, this.#record);
            const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
            const info = buildInterruptionInfo({
              reason: 'unsettled_run',
              ...(activeBeforeUnload.executionId !== undefined
                ? { executionId: activeBeforeUnload.executionId }
                : {}),
              runId: activeBeforeUnload.runId,
              ...(activeBeforeUnload.baseline !== undefined
                ? { baseline: activeBeforeUnload.baseline }
                : {}),
              unpairedToolCalls: [],
            });
            await this.#mutateRecord((current) =>
              buildInterruptedSessionRecord(current, transcriptCreated, info)
            ).catch(() => undefined);
            this.#record = buildInterruptedSessionRecord(this.#record, transcriptCreated, info);

            const hungGoalSettlement = activeBeforeUnload.goalTracker?.buildNonCommittedSettlement({
              outcome: 'unknown',
              settled: false,
              aborted: true,
            });
            const hungAutoContinuation =
              this.#autoContinuationConfig.enabled && activeBeforeUnload.kind === 'prompt'
                ? {
                    origin: (activeBeforeUnload.autoContinuationDepth !== undefined
                      ? 'internal_continuation'
                      : 'user') as RuntimeRunOrigin,
                    status: 'stopped' as const,
                    reason: (internalOptions?.fromRuntimeClose
                      ? 'runtime_closed'
                      : 'session_unloaded') as GoalAutoContinuationStopReason,
                    ...(activeBeforeUnload.boundGoal !== undefined
                      ? {
                          goalId: activeBeforeUnload.boundGoal.goalId,
                          goalRevision: activeBeforeUnload.boundGoal.revision,
                        }
                      : activeBeforeUnload.continuationTarget !== undefined
                        ? {
                            goalId: activeBeforeUnload.continuationTarget.goalId,
                            goalRevision: activeBeforeUnload.continuationTarget.revision,
                          }
                        : {}),
                    consecutiveRuns: activeBeforeUnload.autoContinuationDepth ?? 0,
                  }
                : undefined;
            if (this.#recordTrace && activeBeforeUnload.executionId !== undefined) {
              void this.#recordTrace({
                executionId: activeBeforeUnload.executionId,
                sessionId: this.sessionId,
                projectId: this.projectId,
                workspace: this.workspace,
                kind: activeBeforeUnload.kind,
                ...(activeBeforeUnload.kind === 'prompt' && activeBeforeUnload.origin !== undefined
                  ? { origin: activeBeforeUnload.origin }
                  : {}),
                runId: activeBeforeUnload.runId,
                ...(activeBeforeUnload.kind === 'prompt' &&
                activeBeforeUnload.deliveryId !== undefined
                  ? { deliveryId: activeBeforeUnload.deliveryId }
                  : {}),
                executed: true,
                outcome: 'unknown',
                settled: false,
                interrupted: true,
                stage: 'unload_timeout',
                reasonCode: 'UNLOAD_TIMEOUT',
                startedAt: activeBeforeUnload.startedAt,
                settledAt: new Date().toISOString(),
                assistantEntryIds: Object.freeze([]),
                entryAssociation: 'unknown',
                ...(activeBeforeUnload.boundGoal !== undefined
                  ? {
                      goalId: activeBeforeUnload.boundGoal.goalId,
                      goalRevision: activeBeforeUnload.boundGoal.revision,
                    }
                  : activeBeforeUnload.continuationTarget !== undefined
                    ? {
                        goalId: activeBeforeUnload.continuationTarget.goalId,
                        goalRevision: activeBeforeUnload.continuationTarget.revision,
                      }
                    : {}),
                ...(hungGoalSettlement !== undefined
                  ? { goalSettlement: Object.freeze({ ...hungGoalSettlement }) }
                  : {}),
                ...(hungAutoContinuation !== undefined
                  ? { autoContinuation: Object.freeze({ ...hungAutoContinuation }) }
                  : {}),
              }).catch(() => undefined);
            }
            this.#emitRunSettled(activeBeforeUnload, {
              outcome: 'unknown',
              settled: false,
              sessionStatus: 'interrupted',
              interrupted: true,
              stage: 'unload_timeout',
              reasonCode: 'UNLOAD_TIMEOUT',
              assistantEntryIds: [],
              entryAssociation: 'unknown',
              ...(hungGoalSettlement !== undefined ? { goalSettlement: hungGoalSettlement } : {}),
              ...(hungAutoContinuation !== undefined
                ? { autoContinuation: hungAutoContinuation }
                : {}),
            });
            this.#emitSessionInterrupted(
              'unsettled_run',
              activeBeforeUnload.executionId,
              activeBeforeUnload.runId,
              activeBeforeUnload.kind === 'prompt' ? activeBeforeUnload.deliveryId : undefined
            );
          }
        } else {
          const interruptedToPersist =
            interruptedBeforeUnload ?? resolvingBeforeUnload?.previousInfo;
          if (interruptedToPersist) {
            const { resolvedFile } = resolveAndVerifySessionPaths(this.#dataDir, this.#record);
            const transcriptCreated = this.#record.transcriptCreated || existsSync(resolvedFile);
            await this.#mutateRecord((current) =>
              buildInterruptedSessionRecord(current, transcriptCreated, interruptedToPersist)
            ).catch(() => undefined);
          }
        }
      } finally {
        this.#state = { phase: 'unloaded' };
        this.#eventsClosed = true;
        this.#onUnloaded();
        this.#emitEvent({
          type: 'session_unloaded',
          projectId: this.projectId,
          sessionId: this.sessionId,
          reason: unloadReason,
          status: this.#record.status,
        });
        unloadDeferred.resolve(disposeResult);
      }
    })();

    return unloadDeferred.promise;
  }
}
