import type {
  AgentMessage,
  CompactionOutcome,
  CompactionReason,
  CompactionSummaryRecord,
  EngineCompactionConfig,
  EngineCompactOptions,
  EngineCompactResult,
  EngineContextUsage,
  EngineEvent,
  EnginePromptOptions,
  EngineRunOutcome,
  EngineRunResult,
  EngineStartupMetrics,
  EntryAssociationStatus,
  HostDisposeResult,
  HostPromptConfig,
  HostRedactionOptions,
  HostToolDefinition,
  HostToolInput,
  HostToolOutputOptions,
  HostToolPolicy,
  HostToolRegistration,
  MagpieConfig,
  PersistedTurnBaseline,
  RunInputCacheStats,
  ToolExecutionPolicyContext,
  ToolExecutionStage,
  ToolPolicyDecision,
  TransientContextInput,
  TransientContextItem,
  UnpairedToolCallInfo,
} from '@mini-butty/engine';
import type { RuntimeErrorCode } from './errors.js';

export type {
  AgentMessage,
  EngineCompactionConfig,
  EngineCompactOptions,
  EngineCompactResult,
  EngineEvent,
  EngineRunOutcome,
  HostPromptConfig,
  HostRedactionOptions,
  HostToolDefinition,
  HostToolInput,
  HostToolOutputOptions,
  HostToolPolicy,
  HostToolRegistration,
  MagpieConfig,
  ToolExecutionPolicyContext,
  ToolPolicyDecision,
  TransientContextItem,
};

export type RuntimeRunStage =
  | 'pre_host'
  | 'run_started'
  | 'in_host'
  | 'host_finished'
  | 'post_host_settlement'
  | 'unload_timeout';

export type RuntimeEntryAssociationStatus = EntryAssociationStatus | 'unknown';

export type PersistedSessionStatus = 'idle' | 'in_flight' | 'interrupted';

/**
 * Read-only runtime lifecycle phase reported by live session queries:
 * - `'unloaded'`: no live session instance is loaded (`isLoaded: false`; inspect `status`/`interruption` for persisted state)
 * - `'opening'`: `createSession()` or `openSession()` is in flight (`isLoaded: false`)
 * - `'idle'`: loaded and ready (`isLoaded: true`)
 * - `'running'`: loaded and actively executing a prompt or manual compaction (`isLoaded: true`, `activeRun` set)
 * - `'aborting'`: loaded and `abort()` is settling the active run (`isLoaded: true`, `activeRun` set)
 * - `'interrupted'`: loaded and halted awaiting `resolveInterruption()` (`isLoaded: true`)
 * - `'resolving'`: loaded and executing `resolveInterruption()` (`isLoaded: true`)
 * - `'unloading'`: `unload()` / `unloadSession()` / `close()` is tearing down the instance (`isLoaded: false`)
 * - `'unknown'`: defensive fallback when live state cannot be determined without a loaded instance
 */
export type RuntimeSessionPhase =
  | 'unloaded'
  | 'opening'
  | 'idle'
  | 'running'
  | 'aborting'
  | 'interrupted'
  | 'resolving'
  | 'unloading'
  | 'unknown';

export type InterruptionReason =
  'unpaired_tool_call' | 'unsettled_run' | 'unsettled_goal' | 'unknown_state';

export type SessionBusyPolicy = 'queue' | 'reject';

export type QueueCancellationReason =
  | 'session_aborted'
  | 'execution_stopped'
  | 'caller_signal_aborted'
  | 'session_unloaded'
  | 'runtime_closed'
  | 'session_interrupted'
  | 'delivery_withdrawn'
  | 'goal_stale'
  | 'user_preempted';

export interface SessionQueueConfig {
  /** Behavior when session is busy (active run, active compaction, or draining). Default: `'queue'`. */
  readonly busyPolicy?: SessionBusyPolicy;
  /** Maximum pending items allowed in the per-session in-memory FIFO queue. Default: `32`. */
  readonly maxQueueSize?: number;
}

export interface RuntimeProjectContext {
  /** Stable logical project identifier (`[A-Za-z0-9][A-Za-z0-9._-]*`). */
  readonly projectId: string;
  /** Explicit trusted workspace path bound to this project. */
  readonly workspace: string;
}

export interface RuntimeSessionIdentity extends RuntimeProjectContext {
  /** Stable logical session identifier. */
  readonly sessionId: string;
}

export interface RuntimeSessionLookup {
  readonly projectId: string;
  readonly sessionId: string;
  /** When provided, also verifies workspace ownership matches the persisted session. */
  readonly workspace?: string;
}

export interface ListRuntimeSessionsFilter {
  readonly projectId?: string;
  readonly workspace?: string;
}

export type MessageOffsetUnit = 'codePoint';

export interface ReadSessionMessagesOptions extends RuntimeSessionLookup {
  /** Maximum visible messages to return in chronological order. Default: `6`, hard max: `20`. */
  readonly limit?: number;
  /** Exclusive backward-pagination anchor (`SessionEntry.id`); strictly excludes the anchor itself. */
  readonly beforeEntryId?: string;
  /** Maximum Unicode code points per message preview. Default: `2000`, hard max: `20000`. */
  readonly previewMaxChars?: number;
  /** Total Unicode code-point budget across previews in one page. Default: `16000`, hard max: `64000`. */
  readonly pageMaxChars?: number;
}

export interface RuntimeSessionMessageItem {
  readonly entryId: string;
  readonly role: 'user' | 'assistant';
  readonly timestamp?: string;
  readonly text: string;
  readonly totalChars: number;
  readonly truncated: boolean;
  readonly contentHash: string;
}

export interface RuntimeSessionMessagesPage {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly offsetUnit: MessageOffsetUnit;
  readonly items: readonly RuntimeSessionMessageItem[];
  readonly hasMore: boolean;
  readonly nextBeforeEntryId?: string;
}

export interface ReadSessionMessageOptions extends RuntimeSessionLookup {
  /** Stable Pi `SessionEntry.id` of a visible `user` or `assistant` message on the active branch. */
  readonly entryId: string;
  /** 0-based Unicode code-point offset into the visible message text. Default: `0`. */
  readonly offset?: number;
  /** Maximum Unicode code points to return in this segment. Default: `20000`, hard max: `30000`. */
  readonly maxChars?: number;
}

export interface RuntimeSessionMessageChunk {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly entryId: string;
  readonly role: 'user' | 'assistant';
  readonly timestamp?: string;
  readonly offsetUnit: MessageOffsetUnit;
  readonly offset: number;
  readonly text: string;
  readonly returnedChars: number;
  readonly totalChars: number;
  readonly truncated: boolean;
  readonly hasMore: boolean;
  readonly nextOffset?: number;
  readonly contentHash: string;
}

export interface PersistedInterruptionInfo {
  readonly status: 'interrupted';
  readonly reason: InterruptionReason;
  readonly detectedAt: string;
  readonly executionId?: string;
  readonly runId?: string;
  readonly baseline?: PersistedTurnBaseline;
  readonly unpairedToolCalls: readonly UnpairedToolCallInfo[];
  readonly warning: string;
  readonly requiresExplicitHandling: true;
}

export interface PersistedActiveRunInfo {
  readonly executionId?: string;
  readonly runId: string;
  readonly kind: 'prompt' | 'compact';
  readonly startedAt: string;
  readonly baseline?: PersistedTurnBaseline;
}

export interface RuntimeActiveRunInfo {
  readonly executionId?: string;
  readonly runId: string;
  readonly kind: 'prompt' | 'compact';
  readonly origin?: RuntimeRunOrigin;
  readonly startedAt: string;
  /** Present only for message execution (`kind === 'prompt'`); omitted for manual compaction (`kind === 'compact'`). */
  readonly deliveryId?: string;
}

export interface PersistedSessionRecord {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly projectDirKey: string;
  /** Relative path from runtime `dataDir` to the project's isolated Pi sessions directory. */
  readonly sessionDir: string;
  /** Relative path from runtime `dataDir` to this session's Pi JSONL file. */
  readonly sessionFile: string;
  readonly transcriptCreated: boolean;
  readonly status: PersistedSessionStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastSettledAt?: string;
  /** Transcript leaf ID acknowledged during `resolveInterruption()` so reopen does not re-interrupt the same turn. */
  readonly acknowledgedTranscriptLeafId?: string;
  readonly activeRun?: PersistedActiveRunInfo;
  readonly interruption?: PersistedInterruptionInfo;
}

export interface RuntimeIndexFile {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly sessions: Record<string, PersistedSessionRecord>;
}

export interface PersistedSessionSummary {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly status: PersistedSessionStatus;
  readonly transcriptCreated: boolean;
  readonly isLoaded: boolean;
  readonly phase: RuntimeSessionPhase;
  readonly isBusy: boolean;
  readonly queueLength: number;
  readonly activeRun?: RuntimeActiveRunInfo;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastSettledAt?: string;
  readonly interruption?: PersistedInterruptionInfo;
}

export type RuntimeSessionSummary = PersistedSessionSummary;

export interface RuntimeCredentialStore {
  get(credentialRef: string): string | undefined;
  has(credentialRef: string): boolean;
  getSecretValues(): readonly string[];
}

export interface RuntimeRunWaitRequest {
  readonly toolCallId: string;
  readonly reason: string;
  readonly singlePerRun?: boolean;
}

export interface RuntimeRunWaitResult {
  readonly accepted: boolean;
  readonly reason?: 'not_in_host_run' | 'already_waiting_in_run' | 'invalid_reason';
}

export interface RuntimeActiveRunSnapshot {
  readonly executionId?: string;
  readonly runId: string;
  readonly deliveryId?: string;
  readonly origin?: RuntimeRunOrigin;
}

export interface RuntimeToolContext {
  readonly credentials?: RuntimeCredentialStore;
  readonly getActiveRun: () => RuntimeActiveRunSnapshot | undefined;
  readonly requestExternalWait: (request: RuntimeRunWaitRequest) => RuntimeRunWaitResult;
}

export type RuntimeToolsInput =
  readonly HostToolInput[] | ((context: RuntimeToolContext) => readonly HostToolInput[]);

export type GoalDeclarationToolName = 'goal_complete' | 'goal_blocked' | 'goal_wait';

export type GoalSettlementStatus = 'committed' | 'rejected' | 'no_proposal';

export type GoalSettlementRejectionReason =
  | 'conflicting_declarations'
  | 'tool_failed_in_batch'
  | 'tool_failed_after_declaration'
  | 'incomplete_evidence'
  | 'invalid_declaration_text'
  | 'run_not_completed'
  | 'goal_not_bound'
  | 'goal_not_active'
  | 'goal_conflict'
  | 'goal_not_found'
  | 'write_failed';

export interface RuntimeGoalSettlement {
  readonly status: GoalSettlementStatus;
  readonly goalId?: string;
  readonly revision?: number;
  readonly resultId?: string;
  readonly targetStatus?: 'completed' | 'blocked' | 'waiting';
  readonly toolName?: GoalDeclarationToolName;
  readonly reason?: GoalSettlementRejectionReason;
}

export interface GoalAutoContinuationConfig {
  /** Explicitly opt in to automatic Goal continuation after settled runs. Default: `false`. */
  readonly enabled?: boolean;
  /**
   * Maximum consecutive automatic continuation runs in a single chain (excluding the initiating
   * user run). Default: `25`. Must be a positive safe integer >= 1.
   */
  readonly maxConsecutiveRuns?: number;
  /**
   * Maximum model-issued tool calls (`tool_call_start`) allowed within a single automatic
   * continuation run before controlled abort stops the tool loop. Default: `25`.
   * Must be a positive safe integer >= 1.
   */
  readonly maxToolCallsPerRun?: number;
}

export type GoalAutoContinuationStopReason =
  | 'disabled'
  | 'runtime_closed'
  | 'session_unloaded'
  | 'not_prompt_run'
  | 'not_executed'
  | 'run_not_completed'
  | 'run_not_settled'
  | 'session_interrupted'
  | 'run_aborted'
  | 'max_tool_calls_per_run'
  | 'goal_not_bound'
  | 'goal_completed'
  | 'goal_blocked'
  | 'goal_waiting'
  | 'goal_paused'
  | 'goal_cancelled'
  | 'goal_not_active'
  | 'goal_changed'
  | 'declaration_rejected'
  | 'declaration_channel_unavailable'
  | 'declaration_denied'
  | 'approval_rejected'
  | 'no_progress'
  | 'max_consecutive_runs'
  | 'user_input_pending'
  | 'external_wait'
  | 'session_busy';

export type RuntimeRunOrigin = 'user' | 'internal_continuation' | 'host_background';

export interface RuntimeRunAutoContinuationStatus {
  readonly origin: RuntimeRunOrigin;
  readonly status: 'scheduled' | 'stopped';
  readonly reason?: GoalAutoContinuationStopReason;
  readonly goalId?: string;
  readonly goalRevision?: number;
  readonly consecutiveRuns: number;
  /**
   * Present when `reason === 'no_progress'`: `true` when the active Goal was atomically
   * persisted as `'paused'`; `false` when pause persistence failed or was skipped.
   */
  readonly goalPaused?: boolean;
  /** Present when auto-pause failed during `no_progress` handling (e.g. `'WRITE_FAILED'`). */
  readonly errorCode?: RuntimeErrorCode;
  /** `true` when the next scheduled automatic run will carry a transient no-progress guidance item. */
  readonly noProgressCorrectionScheduled?: boolean;
}

export type ApprovalDecisionChoice = 'allow_once' | 'allow_always' | 'deny' | 'cancel';

export type ApprovalResolutionStatus =
  | 'approved_once'
  | 'approved_always'
  | 'denied'
  | 'cancelled'
  | 'timed_out'
  | 'revoked'
  | 'aborted'
  | 'unloaded';

export type ApprovalScopeKind = 'file' | 'directory' | 'resource';

export type ToolApprovalRequirement = 'none' | 'prompt' | 'always_confirm';

export interface RuntimeApprovalScopeOption {
  readonly scopeId: string;
  readonly kind: ApprovalScopeKind;
  readonly displayTarget: string;
}

export interface RuntimeApprovalTargetInfo {
  readonly kind: string;
  readonly displayTarget: string;
}

export interface RuntimePendingApproval {
  readonly approvalId: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly executionId?: string;
  readonly runId: string;
  readonly deliveryId?: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly action: string;
  readonly target: RuntimeApprovalTargetInfo;
  readonly impact: string;
  readonly argsPreview: unknown;
  readonly allowedDecisions: readonly ApprovalDecisionChoice[];
  readonly allowAlwaysOptions: readonly RuntimeApprovalScopeOption[];
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly timeoutMs: number;
}

export interface ResolveToolApprovalOptions {
  readonly approvalId: string;
  readonly decision: ApprovalDecisionChoice;
  /**
   * Explicit offered `scopeId` when `decision === 'allow_always'`.
   * When omitted, defaults to the narrowest offered scope (never expands a file to a parent directory).
   */
  readonly scopeId?: string;
}

export type ApprovalResolveFailureReason = 'not_found' | 'already_resolved' | 'session_unloaded';

export interface RuntimeResolveApprovalResult {
  readonly approvalId: string;
  readonly resolved: boolean;
  readonly outcome?: 'approved_once' | 'approved_always' | 'denied' | 'cancelled';
  readonly reason: 'resolved' | ApprovalResolveFailureReason;
  readonly ruleId?: string;
}

export interface ToolApprovalRuleConfig {
  readonly mode?: ToolApprovalRequirement;
  /**
   * Explicitly allows remembering `allow_always` when a safe, bounded resource scope can be
   * determined. Ignored/forbidden when `mode === 'always_confirm'` or `highRisk === true`.
   */
  readonly allowAlways?: boolean;
  /** Marks operation high-risk; forces per-call confirmation and forbids `allow_always`. */
  readonly highRisk?: boolean;
  /** Optional pending timeout in milliseconds for this tool. */
  readonly timeoutMs?: number;
  /** Optional safe human-readable impact description (never raw args or secrets). */
  readonly impact?: string;
}

export interface ToolApprovalClassifyContext {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly runId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly safeArgsPreview: unknown;
  readonly target?: RuntimeApprovalTargetInfo;
  readonly allowAlwaysOptions: readonly RuntimeApprovalScopeOption[];
}

export interface ToolApprovalClassification {
  readonly mode?: ToolApprovalRequirement;
  readonly allowAlways?: boolean;
  readonly highRisk?: boolean;
  readonly timeoutMs?: number;
  readonly impact?: string;
}

export interface RuntimeApprovalConfig {
  /** Default approval requirement for tools not listed in `tools` (default `'none'`). */
  readonly defaultMode?: ToolApprovalRequirement;
  /** Default pending timeout in milliseconds (default `60000`). */
  readonly defaultTimeoutMs?: number;
  /** Per-tool approval rules keyed by valid host tool name. */
  readonly tools?: Readonly<Record<string, boolean | ToolApprovalRuleConfig>>;
  /**
   * Optional trusted per-call classifier invoked after `policy.authorize`.
   * Fail-closed: throwing/rejecting or returning an invalid result denies execution.
   */
  readonly classify?: (
    context: ToolApprovalClassifyContext
  ) => ToolApprovalClassification | Promise<ToolApprovalClassification>;
}

export interface PersistedApprovalRule {
  readonly ruleId: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly toolName: string;
  readonly scopeKind: ApprovalScopeKind;
  readonly resourceKey: string;
  readonly displayTarget: string;
  readonly createdAt: string;
}

export interface RuntimeApprovalsFile {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly rules: readonly PersistedApprovalRule[];
}

export interface ListApprovalRulesFilter {
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly workspace?: string;
  readonly toolName?: string;
}

export interface RevokeApprovalRuleOptions extends RuntimeSessionLookup {
  readonly ruleId: string;
}

export interface RuntimeTransientContextResolveContext {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly runId: string;
  readonly executionId?: string;
  readonly deliveryId: string;
  readonly origin: RuntimeRunOrigin;
  readonly signal: AbortSignal;
}

export interface RuntimeHostSessionOptions {
  readonly project: RuntimeProjectContext;
  readonly magpie: MagpieConfig;
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: readonly string[];
  readonly prompt?: HostPromptConfig;
  /** Tools compiled with fresh policy and optional background credentials (never persisted). */
  readonly tools?: RuntimeToolsInput;
  /** Fresh default-deny tool policy applied to this host instance (never restored from history). */
  readonly policy?: HostToolPolicy;
  /**
   * Optional human approval configuration (default disabled; preserves pre-M3.2 behavior).
   * Only prompts when trusted configuration explicitly requires approval.
   */
  readonly approval?: RuntimeApprovalConfig;
  /**
   * Optional names of granted tools that require an active Goal bound to the current Run to be
   * visible and executable. Tools not listed here remain ordinary tools unaffected by Goal changes.
   * Never grants tools omitted from `tools` or `policy.allowedTools`.
   */
  readonly goalTools?: readonly string[];
  /**
   * Explicit opt-in for Runtime's built-in Goal declaration tools (`goal_complete`,
   * `goal_blocked`, `goal_wait`). Default: disabled (`false`).
   * Enabled built-in declaration tools are automatically added to the session's allowed tools
   * and `goalTools` visibility set without expanding user tool allowlists.
   */
  readonly goalDeclarationTools?: boolean | readonly GoalDeclarationToolName[];
  /**
   * Explicit opt-in for automatic Goal continuation after settled runs. Default: disabled (`false`).
   * Requires `goalDeclarationTools` to enable at least `'goal_complete'` (never auto-grants tools).
   */
  readonly goalAutoContinuation?: boolean | GoalAutoContinuationConfig;
  /** Optional background credentials injected strictly on host tool execution side. */
  readonly credentials?: RuntimeCredentialStore;
  readonly redaction?: HostRedactionOptions;
  readonly toolOutput?: HostToolOutputOptions;
  readonly compaction?: EngineCompactionConfig;
  readonly queue?: SessionQueueConfig;
  readonly disposeGracePeriodMs?: number;
  /**
   * Optional trusted host callback invoked right before an accepted prompt run enters Host
   * execution (after prior queued runs settle and `in_flight` state is persisted).
   * Returned items are appended only to this run's transient in-memory request view without
   * entering `DeliveryLedger` payload digests or persisted session history.
   */
  readonly resolveTransientContext?: (
    context: RuntimeTransientContextResolveContext
  ) => TransientContextInput | undefined | Promise<TransientContextInput | undefined>;
  /**
   * Optional trusted host callback invoked right before an accepted prompt run enters Host
   * execution to hide non-goal tools for the current turn (for example by `context.origin`).
   * Never grants ungranted or revoked tools and never overrides Goal tool gating.
   */
  readonly resolveTurnToolVisibility?: (
    context: RuntimeTransientContextResolveContext
  ) =>
    | { readonly hiddenTools?: readonly string[] }
    | undefined
    | Promise<{ readonly hiddenTools?: readonly string[] } | undefined>;
}

export interface CreateRuntimeSessionOptions extends RuntimeHostSessionOptions {
  readonly sessionId?: string;
}

export interface OpenRuntimeSessionOptions extends RuntimeHostSessionOptions {
  readonly sessionId: string;
}

export type RuntimeDeliveryStatus =
  'queued' | 'running' | 'completed' | 'aborted' | 'failed' | 'withdrawn';

export interface RuntimeQueuedDelivery {
  readonly deliveryId: string;
  readonly runId: string;
  /** 0-based FIFO queue position (`0` is the next item to dequeue). */
  readonly position: number;
  readonly enqueuedAt: string;
}

export type RuntimeWithdrawOutcome =
  | 'withdrawn'
  | 'already_running'
  | 'already_settled'
  | 'already_withdrawn'
  | 'not_found'
  | 'session_unloaded';

export interface RuntimeWithdrawResult {
  readonly deliveryId: string;
  readonly withdrawn: boolean;
  readonly status: RuntimeDeliveryStatus | 'not_found';
  readonly reason: RuntimeWithdrawOutcome;
}

export interface RuntimeSendOptions extends EnginePromptOptions {
  /** Optional caller-provided idempotency/delivery identifier (auto-generated when omitted). */
  readonly deliveryId?: string;
  /** Optional per-send override of the session's default `busyPolicy`. */
  readonly busyPolicy?: SessionBusyPolicy;
}

export type RuntimeBackgroundTurnOptions = RuntimeSendOptions;

export interface RuntimeDeliveryReceipt {
  readonly sessionId: string;
  readonly deliveryId: string;
  readonly runId: string;
  readonly executionId?: string;
  readonly acceptedAt: string;
  readonly initialStatus: RuntimeDeliveryStatus;
  readonly deduplicated: boolean;
  /** 0-based FIFO queue index when `initialStatus === 'queued'`. */
  readonly queuePosition?: number;
  readonly result: Promise<RuntimeSendResult>;
}

export type RuntimeSendResult =
  | (EngineRunResult & {
      readonly executionId?: string;
      readonly deliveryId: string;
      readonly origin?: RuntimeRunOrigin;
      readonly executed: true;
      readonly assistantEntryIds?: readonly string[];
      readonly entryAssociation?: EntryAssociationStatus;
      readonly goalSettlement?: RuntimeGoalSettlement;
      readonly externalWaitRequested?: boolean;
    })
  | {
      readonly sessionId: string;
      readonly deliveryId: string;
      readonly runId: string;
      readonly executionId?: string;
      readonly origin?: RuntimeRunOrigin;
      readonly executed: false;
      readonly outcome: 'aborted';
      readonly settled: true;
      readonly cancellationReason: QueueCancellationReason;
      readonly text: '';
      readonly streamedText: '';
      readonly toolCalls: readonly [];
      readonly events: readonly [];
      readonly durationMs: 0;
    };

export interface RuntimeAbortResult {
  readonly clearedQueueCount: number;
  readonly abortedActiveRun: boolean;
}

export type RuntimeStopExecutionReason =
  | 'stop_requested'
  | 'already_stopping'
  | 'already_finished'
  | 'not_active'
  | 'execution_mismatch'
  | 'session_unloaded';

export interface RuntimeStopExecutionResult {
  readonly executionId: string;
  readonly stopRequested: boolean;
  readonly alreadyStopping: boolean;
  readonly reason: RuntimeStopExecutionReason;
  readonly kind?: 'prompt' | 'compact';
  readonly stage?: RuntimeRunStage;
}

export interface RuntimeStopExecutionAndWithdrawOptions {
  /** Optional exact active executionId to stop (same guard semantics as `stopExecution`). */
  readonly expectedExecutionId?: string;
  /** Optional specific queued deliveryIds to withdraw atomically alongside the stop check. */
  readonly withdrawDeliveryIds?: readonly string[];
  /**
   * When true, if any delivery in `withdrawDeliveryIds` has just transitioned from queued to
   * active (e.g. in `pre_host` before `run_started`), atomically stop that active execution too.
   * Unrelated active deliveries are never stopped.
   */
  readonly stopMatchingActiveDeliveries?: boolean;
  /**
   * Optional Goal ID: if the currently active execution is an `internal_continuation` for this
   * exact Goal ID, stop it atomically without affecting unrelated user deliveries.
   */
  readonly stopActiveInternalContinuationForGoalId?: string;
  /**
   * When true, synchronously cancels any armed pending Goal auto-continuation timer on this
   * session so it cannot start after pause/cancel/revision.
   */
  readonly cancelPendingAutoContinuation?: boolean;
}

export interface RuntimeStopExecutionAndWithdrawResult {
  readonly withdrawnResults: readonly RuntimeWithdrawResult[];
  readonly cancelledPendingAutoContinuation: boolean;
  readonly stopResult?: RuntimeStopExecutionResult;
}

export type InterruptionResolutionStrategy =
  'acknowledge' | 'close-unpaired-tool-calls' | 'discard-unsettled-turn';

export interface ResolveInterruptionOptions {
  readonly strategy: InterruptionResolutionStrategy;
}

export interface CreateSessionRuntimeOptions {
  /**
   * Explicit mini-butty isolated storage root directory.
   * Required; missing, blank, or `~/.pi` paths are strictly rejected without fallback.
   */
  readonly dataDir: string;
  /** Default queue behavior for sessions managed by this runtime. */
  readonly defaultQueue?: SessionQueueConfig;
  /**
   * Maximum number of terminal goals retained per session in hot `goals.json` before older
   * terminal goals and their linked `GoalResult` records are archived to per-session JSONL files.
   * Defaults to `64`.
   */
  readonly maxTerminalGoalsPerSession?: number;
}

export interface RuntimeCloseResult {
  readonly unloadedSessions: number;
  readonly cleanupErrors: readonly {
    readonly sessionId: string;
    readonly toolName: string;
    readonly message: string;
  }[];
}

export interface RuntimeSession {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly status: PersistedSessionStatus;
  readonly isBusy: boolean;
  readonly isUnloaded: boolean;
  readonly queueLength: number;
  readonly assembledTools: readonly string[];
  readonly startupMetrics: EngineStartupMetrics;

  getGrantedTools(): readonly string[];
  /** Snapshot of granted tools currently visible to the model (empty when unloading/unloaded). */
  getVisibleTools(): readonly string[];
  isToolGranted(toolName: string): boolean;
  revokeTool(toolName: string): boolean;
  revokeAllTools(): void;

  getInterruption(): PersistedInterruptionInfo | undefined;
  resolveInterruption(options: ResolveInterruptionOptions): Promise<PersistedSessionSummary>;

  send(input: string, options?: RuntimeSendOptions): Promise<RuntimeSendResult>;
  deliver(input: string, options?: RuntimeSendOptions): Promise<RuntimeDeliveryReceipt>;
  deliverBackground(options?: RuntimeBackgroundTurnOptions): Promise<RuntimeDeliveryReceipt>;
  getQueueSnapshot(): readonly RuntimeQueuedDelivery[];
  withdrawDelivery(deliveryId: string): RuntimeWithdrawResult;
  compact(options?: EngineCompactOptions): Promise<EngineCompactResult>;
  abort(): Promise<RuntimeAbortResult>;
  stopExecution(expectedExecutionId: string): Promise<RuntimeStopExecutionResult>;
  stopExecutionAndWithdraw(
    options: RuntimeStopExecutionAndWithdrawOptions
  ): Promise<RuntimeStopExecutionAndWithdrawResult>;

  getPendingApprovals(): readonly RuntimePendingApproval[];
  resolveApproval(options: ResolveToolApprovalOptions): Promise<RuntimeResolveApprovalResult>;
  getContextUsage(): EngineContextUsage;
  getMessages(): readonly AgentMessage[];
  unload(): Promise<HostDisposeResult>;
}

export type RuntimeStatusEventType =
  | 'session_opened'
  | 'session_unloading'
  | 'session_unloaded'
  | 'session_interrupted'
  | 'session_interruption_resolved'
  | 'delivery_queued'
  | 'delivery_withdrawn'
  | 'delivery_cancelled'
  | 'run_started'
  | 'run_finished'
  | 'run_settled'
  | 'goal_auto_continuation_stopped'
  | 'approval_requested'
  | 'approval_resolved';

export type RuntimeExecutionDetailEventType =
  'tool_started' | 'tool_finished' | 'compaction_started' | 'compaction_finished';

export type RuntimeEventType = RuntimeStatusEventType | RuntimeExecutionDetailEventType;

export interface RuntimeSubscribeOptions {
  /** Optional project scope filter; when omitted, matches all projects. */
  readonly projectId?: string;
  /** Optional session scope filter; when omitted, matches all sessions. */
  readonly sessionId?: string;
  /**
   * Include optional execution-activity detail events (`tool_started`, `tool_finished`,
   * `compaction_started`, `compaction_finished`) carrying metadata only. Default: `false`.
   */
  readonly includeExecutionDetails?: boolean;
}

export interface RuntimeEventBase {
  /** Strictly increasing sequence number within this SessionRuntime instance (filtered streams may have gaps). */
  readonly seq: number;
  readonly timestamp: string;
  readonly type: RuntimeEventType;
  readonly projectId: string;
  readonly sessionId: string;
}

export type RuntimeEvent =
  | (RuntimeEventBase & {
      readonly type: 'session_opened';
      readonly mode: 'create' | 'open';
      readonly status: PersistedSessionStatus;
    })
  | (RuntimeEventBase & {
      readonly type: 'session_unloading';
      readonly reason: 'unload' | 'runtime_close';
    })
  | (RuntimeEventBase & {
      readonly type: 'session_unloaded';
      readonly reason: 'unload' | 'runtime_close';
      readonly status: PersistedSessionStatus;
    })
  | (RuntimeEventBase & {
      readonly type: 'session_interrupted';
      readonly reason: InterruptionReason;
      readonly executionId?: string;
      readonly runId?: string;
      readonly deliveryId?: string;
      readonly unpairedToolCallCount: number;
    })
  | (RuntimeEventBase & {
      readonly type: 'session_interruption_resolved';
      readonly strategy: InterruptionResolutionStrategy;
      readonly previousReason: InterruptionReason;
      readonly executionId?: string;
      readonly runId?: string;
    })
  | (RuntimeEventBase & {
      readonly type: 'delivery_queued';
      readonly deliveryId: string;
      /** Reserved runId assigned at acceptance; does not imply the delivery has started executing. */
      readonly runId: string;
      readonly queuePosition: number;
    })
  | (RuntimeEventBase & {
      readonly type: 'delivery_withdrawn';
      readonly deliveryId: string;
      /** Reserved runId assigned at acceptance; withdrawn before execution. */
      readonly runId: string;
      readonly executed: false;
    })
  | (RuntimeEventBase & {
      readonly type: 'delivery_cancelled';
      readonly deliveryId: string;
      /** Reserved runId assigned at acceptance; cancelled before Host execution started. */
      readonly runId: string;
      readonly outcome: 'aborted' | 'failed';
      readonly reason: QueueCancellationReason | 'pre_exec_write_failed';
      readonly executed: false;
      readonly errorCode?: RuntimeErrorCode;
    })
  | (RuntimeEventBase & {
      readonly type: 'run_started';
      readonly kind: 'prompt' | 'compact';
      readonly executionId?: string;
      readonly origin?: RuntimeRunOrigin;
      readonly runId: string;
      /** Present only for message execution (`kind === 'prompt'`); omitted for manual compaction. */
      readonly deliveryId?: string;
    })
  | (RuntimeEventBase & {
      readonly type: 'run_finished';
      readonly kind: 'prompt' | 'compact';
      readonly executionId?: string;
      readonly origin?: RuntimeRunOrigin;
      readonly runId: string;
      /** Present only for message execution (`kind === 'prompt'`); omitted for manual compaction. */
      readonly deliveryId?: string;
      readonly outcome: EngineRunOutcome;
      readonly hostSettled: boolean;
      readonly durationMs: number;
      readonly stopReason?: EngineRunResult['stopReason'];
      readonly compacted?: boolean;
      readonly errorCode?: RuntimeErrorCode;
    })
  | (RuntimeEventBase & {
      readonly type: 'run_settled';
      readonly kind: 'prompt' | 'compact';
      readonly executionId?: string;
      readonly origin?: RuntimeRunOrigin;
      readonly runId: string;
      /** Present only for message execution (`kind === 'prompt'`); omitted for manual compaction. */
      readonly deliveryId?: string;
      /**
       * Single-source execution flag shared with `RuntimeSendResult.executed` (present only for
       * message execution `kind === 'prompt'`; omitted for manual compaction).
       * `true` only when execution actually entered Host; `false` when settled before Host.
       */
      readonly executed?: boolean;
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
      readonly inputCache?: RunInputCacheStats;
      readonly assistantEntryIds?: readonly string[];
      readonly entryAssociation?: RuntimeEntryAssociationStatus;
      readonly traceRecorded?: boolean;
      readonly compacted?: boolean;
      readonly errorCode?: RuntimeErrorCode;
      readonly goalSettlement?: RuntimeGoalSettlement;
      readonly autoContinuation?: RuntimeRunAutoContinuationStatus;
      readonly externalWaitRequested?: boolean;
    })
  | (RuntimeEventBase & {
      readonly type: 'goal_auto_continuation_stopped';
      readonly reason: GoalAutoContinuationStopReason;
      readonly goalId?: string;
      readonly goalRevision?: number;
      readonly consecutiveRuns: number;
    })
  | (RuntimeEventBase & {
      readonly type: 'approval_requested';
      readonly approvalId: string;
      readonly executionId?: string;
      readonly runId: string;
      readonly deliveryId?: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly action: string;
      readonly target: RuntimeApprovalTargetInfo;
      readonly impact: string;
      readonly argsPreview: unknown;
      readonly allowedDecisions: readonly ApprovalDecisionChoice[];
      readonly allowAlwaysOptions: readonly RuntimeApprovalScopeOption[];
      readonly requestedAt: string;
      readonly expiresAt: string;
      readonly timeoutMs: number;
    })
  | (RuntimeEventBase & {
      readonly type: 'approval_resolved';
      readonly approvalId: string;
      readonly executionId?: string;
      readonly runId: string;
      readonly deliveryId?: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly outcome: ApprovalResolutionStatus;
      readonly reason: string;
      readonly selectedScope?: RuntimeApprovalScopeOption;
      readonly ruleId?: string;
    })
  | (RuntimeEventBase & {
      readonly type: 'tool_started';
      readonly executionId?: string;
      readonly runId: string;
      readonly deliveryId?: string;
      readonly toolCallId: string;
      readonly toolName: string;
    })
  | (RuntimeEventBase & {
      readonly type: 'tool_finished';
      readonly executionId?: string;
      readonly runId: string;
      readonly deliveryId?: string;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly isError: boolean;
      readonly outcome: 'succeeded' | 'failed';
      readonly enteredExecution?: boolean;
      readonly stage?: ToolExecutionStage;
      readonly reasonCode?: string;
      readonly durationMs?: number;
    })
  | (RuntimeEventBase & {
      readonly type: 'compaction_started';
      readonly executionId?: string;
      readonly runId: string;
      readonly deliveryId?: string;
      readonly mode: 'auto' | 'manual';
      readonly reason: CompactionReason;
    })
  | (RuntimeEventBase & {
      readonly type: 'compaction_finished';
      readonly executionId?: string;
      readonly runId: string;
      readonly deliveryId?: string;
      readonly mode: 'auto' | 'manual';
      readonly reason: CompactionReason;
      readonly outcome: CompactionOutcome;
      readonly aborted: boolean;
      readonly willRetry: boolean;
      readonly tokensBefore?: number;
      readonly estimatedTokensAfter?: number;
    });

export type RuntimeEventListener = (event: RuntimeEvent) => void;
export type RuntimeUnsubscribe = () => void;

export type SessionGoalStatus =
  'active' | 'paused' | 'cancelled' | 'completed' | 'blocked' | 'waiting';

export type GoalResultArtifactKind = 'file' | 'url' | 'note' | 'commit' | 'other';

export interface GoalResultArtifact {
  readonly kind: GoalResultArtifactKind;
  readonly ref: string;
  readonly label?: string;
}

export type GoalResultCheckOutcome = 'passed' | 'failed' | 'skipped';

export interface GoalResultCheck {
  readonly name: string;
  readonly outcome: GoalResultCheckOutcome;
  readonly detail?: string;
}

export interface GoalResultClaim {
  readonly summary: string;
  readonly artifacts?: readonly GoalResultArtifact[];
  readonly checks?: readonly GoalResultCheck[];
}

export interface GoalResultProvenance {
  readonly executionId?: string;
  readonly runId: string;
  readonly deliveryId: string;
  readonly toolCallId: string;
  readonly recordedAt: string;
}

export type GoalResultVerificationStatus = 'unverified';

export interface GoalResultVerification {
  readonly status: GoalResultVerificationStatus;
}

export interface GoalResult {
  readonly resultId: string;
  readonly goalId: string;
  readonly goalRevision: number;
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly claim: GoalResultClaim;
  readonly provenance: GoalResultProvenance;
  readonly verification: GoalResultVerification;
}

export interface GetGoalResultOptions extends RuntimeSessionLookup {
  readonly goalId?: string;
  readonly resultId?: string;
}

export interface SessionGoal {
  readonly goalId: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly text: string;
  readonly status: SessionGoalStatus;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly pausedAt?: string;
  readonly cancelledAt?: string;
  readonly completedAt?: string;
  readonly completionSummary?: string;
  readonly resultId?: string;
  readonly blockedAt?: string;
  readonly blockedReason?: string;
  readonly waitingAt?: string;
  readonly waitingReason?: string;
}

export interface RuntimeGoalsFileV1 {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly sessions: Record<string, readonly SessionGoal[]>;
}

export interface RuntimeGoalsFileV2 {
  readonly schemaVersion: 2;
  readonly updatedAt: string;
  readonly sessions: Record<string, readonly SessionGoal[]>;
  readonly results: Record<string, GoalResult>;
}

export type RuntimeGoalsFile = RuntimeGoalsFileV1 | RuntimeGoalsFileV2;

export interface CreateSessionGoalOptions extends RuntimeSessionLookup {
  readonly text: string;
  readonly goalId?: string;
}

export interface GetSessionGoalOptions extends RuntimeSessionLookup {
  readonly goalId?: string;
  readonly includeTerminal?: boolean;
}

export interface ListSessionGoalsFilter {
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly workspace?: string;
  readonly status?: SessionGoalStatus;
  readonly includeTerminal?: boolean;
}

export interface UpdateSessionGoalOptions extends RuntimeSessionLookup {
  readonly goalId: string;
  readonly expectedRevision: number;
  readonly text: string;
}

export interface TransitionSessionGoalOptions extends RuntimeSessionLookup {
  readonly goalId: string;
  readonly expectedRevision: number;
}

export interface RuntimeExecutionToolTrace {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly enteredExecution: boolean;
  readonly stage: ToolExecutionStage;
  readonly isError: boolean;
  readonly outcome: 'succeeded' | 'failed';
  readonly reasonCode?: string;
  readonly durationMs?: number;
}

export interface RuntimeExecutionTrace {
  readonly executionId: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly kind: 'prompt' | 'compact';
  readonly origin?: RuntimeRunOrigin;
  readonly runId: string;
  readonly deliveryId?: string;
  readonly executed: boolean;
  readonly outcome: EngineRunOutcome | 'unknown';
  readonly settled: boolean;
  readonly interrupted: boolean;
  readonly stage: RuntimeRunStage;
  readonly reasonCode: string;
  readonly stopReason?: EngineRunResult['stopReason'];
  readonly errorCode?: RuntimeErrorCode;
  readonly startedAt: string;
  readonly settledAt: string;
  readonly durationMs?: number;
  readonly compacted?: boolean;
  readonly usage?: EngineRunResult['usage'];
  readonly compactionUsage?: EngineRunResult['compactionUsage'];
  readonly inputCache?: RunInputCacheStats;
  readonly compactions?: readonly CompactionSummaryRecord[];
  readonly tools?: readonly RuntimeExecutionToolTrace[];
  readonly toolsTruncated?: boolean;
  readonly assistantEntryIds: readonly string[];
  readonly entryAssociation: RuntimeEntryAssociationStatus;
  readonly goalId?: string;
  readonly goalRevision?: number;
  readonly goalSettlement?: RuntimeGoalSettlement;
  readonly autoContinuation?: RuntimeRunAutoContinuationStatus;
  readonly externalWaitRequested?: boolean;
}

export interface RuntimeTracesFile {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly sessions: Record<string, readonly RuntimeExecutionTrace[]>;
}

export interface GetExecutionTraceOptions extends RuntimeSessionLookup {
  /** Required stable execution identity from send/enqueue receipt or runtime event. */
  readonly executionId: string;
  /** Optional strict cross-check qualifier; never falls back if executionId does not match. */
  readonly runId?: string;
  /** Optional strict cross-check qualifier; never falls back if executionId does not match. */
  readonly deliveryId?: string;
}

export type GetExecutionTraceResult =
  | { readonly status: 'found'; readonly trace: RuntimeExecutionTrace }
  | { readonly status: 'not_found' }
  | { readonly status: 'ambiguous'; readonly matchingExecutionIds: readonly string[] }
  | { readonly status: 'unavailable'; readonly reason: 'trace_store_corrupt' };

export interface ListExecutionTracesOptions extends RuntimeSessionLookup {
  /** Maximum traces returned (newest first). Default: `20`, hard max: `64`. */
  readonly limit?: number;
  readonly runId?: string;
  readonly deliveryId?: string;
}

export interface ListExecutionTracesResult {
  readonly status: 'ok' | 'unavailable';
  readonly reason?: 'trace_store_corrupt';
  readonly traces: readonly RuntimeExecutionTrace[];
  readonly hasMore: boolean;
}

export interface ResolveExecutionChainOptions extends RuntimeSessionLookup {
  /** Primary anchor deliveryId for the execution chain. */
  readonly deliveryId?: string;
  /** Optional fallback anchor originExecutionId if deliveryId is absent from traces. */
  readonly originExecutionId?: string;
  /** Optional fallback anchor executionId if deliveryId and originExecutionId are absent. */
  readonly executionId?: string;
  /** Optional expected Goal ID required to validate internal_continuation hops. */
  readonly expectedGoalId?: string;
  /** Optional ISO timestamp lower bound used when anchor is absent and executionId is unset. */
  readonly acceptedAt?: string;
  /** Optional known deliveryIds to exclude when checking for untracked prompt executions. */
  readonly knownDeliveryIds?: readonly string[];
  /** Optional known executionIds to exclude when checking for untracked prompt executions. */
  readonly knownExecutionIds?: readonly string[];
}

export type ResolveExecutionChainResult =
  | {
      readonly status: 'resolved';
      readonly anchor: RuntimeExecutionTrace;
      readonly finalTrace: RuntimeExecutionTrace;
      readonly chain: readonly RuntimeExecutionTrace[];
    }
  | {
      readonly status: 'untracked_execution';
      readonly anchor: RuntimeExecutionTrace;
      readonly chain: readonly RuntimeExecutionTrace[];
      readonly untrackedTrace: RuntimeExecutionTrace;
    }
  | {
      readonly status: 'not_found';
      readonly hasUntrackedPromptInWindow: boolean;
    }
  | {
      readonly status: 'unavailable';
      readonly reason: 'trace_store_corrupt';
    };

export interface ReadExecutionMessagesOptions extends RuntimeSessionLookup {
  /** Required stable execution identity from send/enqueue receipt or runtime event. */
  readonly executionId: string;
  /** Optional strict cross-check qualifier; never falls back if executionId does not match. */
  readonly runId?: string;
  /** Optional strict cross-check qualifier; never falls back if executionId does not match. */
  readonly deliveryId?: string;
  /** Maximum Unicode code points per message preview. Default: `2000`, hard max: `20000`. */
  readonly previewMaxChars?: number;
  /** Total Unicode code-point budget across previews. Default: `16000`, hard max: `64000`. */
  readonly pageMaxChars?: number;
}

export type ExecutionUnavailableEntryReason =
  'discarded_or_omitted' | 'side_branch' | 'not_visible_assistant' | 'missing_in_transcript';

export interface ExecutionUnavailableEntry {
  readonly entryId: string;
  readonly reason: ExecutionUnavailableEntryReason;
}

export type ReadExecutionMessagesResult =
  | {
      readonly status: 'resolved';
      readonly sessionId: string;
      readonly projectId: string;
      readonly workspace: string;
      readonly offsetUnit: MessageOffsetUnit;
      readonly trace: RuntimeExecutionTrace;
      readonly items: readonly RuntimeSessionMessageItem[];
      readonly unavailableEntries: readonly ExecutionUnavailableEntry[];
    }
  | {
      readonly status: 'ambiguous';
      readonly sessionId: string;
      readonly projectId: string;
      readonly workspace: string;
      readonly offsetUnit: MessageOffsetUnit;
      readonly matchingExecutionIds: readonly string[];
      readonly items: readonly [];
      readonly unavailableEntries: readonly [];
    }
  | {
      readonly status: 'unassociated';
      readonly sessionId: string;
      readonly projectId: string;
      readonly workspace: string;
      readonly offsetUnit: MessageOffsetUnit;
      readonly reason:
        | 'missing_execution_id'
        | 'execution_not_found'
        | 'boundary_unprovable'
        | 'execution_unsettled'
        | 'trace_store_corrupt';
      readonly trace?: RuntimeExecutionTrace;
      readonly items: readonly [];
      readonly unavailableEntries: readonly [];
    };

export interface SessionRuntime {
  readonly dataDir: string;
  readonly isClosed: boolean;

  subscribe(options: RuntimeSubscribeOptions, listener: RuntimeEventListener): RuntimeUnsubscribe;
  createSession(options: CreateRuntimeSessionOptions): Promise<RuntimeSession>;
  openSession(options: OpenRuntimeSessionOptions): Promise<RuntimeSession>;
  listSessions(filter?: ListRuntimeSessionsFilter): Promise<readonly PersistedSessionSummary[]>;
  getSession(identity: RuntimeSessionLookup): Promise<PersistedSessionSummary | undefined>;
  getSessionQueue(identity: RuntimeSessionLookup): Promise<readonly RuntimeQueuedDelivery[]>;
  reconcileSession(identity: RuntimeSessionLookup): Promise<PersistedSessionSummary>;
  readSessionHistory(
    identity: RuntimeSessionLookup & {
      readonly tools?: readonly HostToolInput[];
      readonly redaction?: HostRedactionOptions;
    }
  ): Promise<readonly AgentMessage[]>;
  readSessionMessages(options: ReadSessionMessagesOptions): Promise<RuntimeSessionMessagesPage>;
  readSessionMessage(options: ReadSessionMessageOptions): Promise<RuntimeSessionMessageChunk>;
  getExecutionTrace(options: GetExecutionTraceOptions): Promise<GetExecutionTraceResult>;
  listExecutionTraces(options: ListExecutionTracesOptions): Promise<ListExecutionTracesResult>;
  resolveExecutionChain(
    options: ResolveExecutionChainOptions
  ): Promise<ResolveExecutionChainResult>;
  readExecutionMessages(
    options: ReadExecutionMessagesOptions
  ): Promise<ReadExecutionMessagesResult>;
  createGoal(options: CreateSessionGoalOptions): Promise<SessionGoal>;
  getGoal(options: GetSessionGoalOptions): Promise<SessionGoal | undefined>;
  getGoalResult(options: GetGoalResultOptions): Promise<GoalResult | undefined>;
  listGoals(filter?: ListSessionGoalsFilter): Promise<readonly SessionGoal[]>;
  updateGoal(options: UpdateSessionGoalOptions): Promise<SessionGoal>;
  pauseGoal(options: TransitionSessionGoalOptions): Promise<SessionGoal>;
  resumeGoal(options: TransitionSessionGoalOptions): Promise<SessionGoal>;
  cancelGoal(options: TransitionSessionGoalOptions): Promise<SessionGoal>;
  listApprovalRules(filter?: ListApprovalRulesFilter): Promise<readonly PersistedApprovalRule[]>;
  revokeApprovalRule(options: RevokeApprovalRuleOptions): Promise<boolean>;
  unloadSession(identity: RuntimeSessionLookup): Promise<boolean>;
  close(): Promise<RuntimeCloseResult>;
}

export type RuntimeEventCallback = (event: EngineEvent) => void;
