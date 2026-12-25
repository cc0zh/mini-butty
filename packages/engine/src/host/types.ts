import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type {
  EngineCompactionConfig,
  EngineCompactOptions,
  EngineCompactResult,
  EngineContextUsage,
  EngineInternalContinuationOptions,
  EnginePromptOptions,
  EngineRunResult,
  EngineSessionPersistenceConfig,
  EngineSessionPersistenceInfo,
  EngineStartupMetrics,
  MagpieConfig,
} from '../types.js';

// biome-ignore lint/suspicious/noExplicitAny: Pi SDK ToolDefinition uses erased generics in heterogeneous arrays.
export type HostToolDefinition = ToolDefinition<any, any, any>;

export type ToolArgRedactionMode = 'redact-all' | 'sensitive-only';

export type ToolPolicyDenyCode =
  | 'TOOL_NOT_GRANTED'
  | 'TOOL_REVOKED'
  | 'TOOL_HIDDEN'
  | 'POLICY_DENIED'
  | 'POLICY_ERROR'
  | 'APPROVAL_DENIED'
  | 'APPROVAL_CANCELLED'
  | 'APPROVAL_TIMED_OUT'
  | 'TARGET_BINDING_CHANGED'
  | 'SESSION_DISPOSED'
  | 'EXECUTION_ABORTED';

export type HostApprovalScopeKind = 'file' | 'directory' | 'resource';

export interface HostApprovalScopeOption {
  readonly scopeId: string;
  readonly kind: HostApprovalScopeKind;
  /** Trusted canonical resource identity key used for matching (never raw relative path). */
  readonly resourceKey: string;
  /** Safe bounded display target shown to the user before approval. */
  readonly displayTarget: string;
}

export interface HostToolTargetInspection {
  /** Trusted canonical target key for exact target binding and rule matching. */
  readonly targetKey: string;
  /** Safe target category (e.g. `'file'`, `'resource'`). */
  readonly targetKind: string;
  /** Safe bounded display target shown to the user before approval. */
  readonly displayTarget: string;
  /** Safe trusted action label. */
  readonly action?: string;
  /** Safe default impact hint when provided by the tool inspector. */
  readonly impact?: string;
  /** Concrete scopes eligible for `allow_always` (empty when no stable scope exists). */
  readonly allowAlwaysScopes: readonly HostApprovalScopeOption[];
  /** Verifies that an offered `allow_always` scope is still authorized right before saving. */
  readonly isScopeCurrentlyValid?: (scope: HostApprovalScopeOption) => boolean;
  /** Re-verifies target resolution and resource authorization (throws on mismatch or revocation). */
  readonly verifyBinding: (signal: AbortSignal) => Promise<void> | void;
  /** Optional per-inspection bound execution (allows tools like edit_text_file to bind pre-approval content hash). */
  readonly executeBound?: (
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
    expectedTargetKey: string
  ) => ReturnType<HostToolDefinition['execute']>;
  /** Subscribes to resource-scope invalidations while awaiting approval. */
  readonly subscribeInvalidation?: (listener: () => void) => () => void;
}

export interface HostToolApprovalInspector {
  inspect(
    params: unknown,
    signal: AbortSignal
  ): Promise<HostToolTargetInspection> | HostToolTargetInspection;
  /** Optional bound execution verifying `expectedTargetKey` matches inside `execute()`. */
  executeBound?: (
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
    expectedTargetKey: string
  ) => ReturnType<HostToolDefinition['execute']>;
}

export interface HostToolApprovalRequest {
  readonly sessionId: string;
  readonly runId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  /** Redacted, bounded safe argument preview produced by Host redaction. */
  readonly safeArgsPreview: unknown;
  /** Scrubs registered and extracted secret values from any display string. */
  readonly scrubText: (text: string) => string;
  /** Trusted target inspection when the tool supports target binding and scoping. */
  readonly inspection?: HostToolTargetInspection;
  /** Combined abort signal (aborts on run abort, dispose, tool revocation, or tool hiding). */
  readonly signal: AbortSignal;
  /** Returns the Host denial code corresponding to why `signal` aborted. */
  readonly getSignalDenialCode: () => ToolPolicyDenyCode;
}

export interface HostToolApprovalResult {
  readonly approved: boolean;
  /** `true` when the handler paused asynchronously for human decision (triggers post-wait policy re-check). */
  readonly waited?: boolean;
  /** Safe machine-readable denial/cancellation code when `approved !== true`. */
  readonly code?: string;
}

export type HostToolApprovalHandler = (
  request: HostToolApprovalRequest
) => HostToolApprovalResult | Promise<HostToolApprovalResult>;

export interface ToolPolicyDecision {
  /** Must be strictly `true` to allow execution; any other value denies (fail-closed). */
  readonly allowed: boolean;
  /** Optional safe machine-readable denial code (`/^[A-Za-z0-9_-]{1,48}$/`). Never include raw args. */
  readonly code?: string;
}

export interface ToolExecutionPolicyContext {
  readonly sessionId: string;
  readonly runId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  /** Isolated snapshot of validated arguments for policy inspection. */
  readonly args: unknown;
  /** Aborted when the active run is cancelled or the host session is disposed. */
  readonly signal: AbortSignal;
}

export interface HostToolPolicy {
  /**
   * Explicit allowlist of tool names initially granted for this host session.
   * Default-deny: omitting `allowedTools` (or passing an empty array) grants zero tools.
   */
  readonly allowedTools?: readonly string[];
  /**
   * Optional per-call authorization guard executed at tool invocation entry (sync or async).
   * Must explicitly return `{ allowed: true }`. Throwing/rejecting or returning any other value denies.
   */
  readonly authorize?: (
    context: ToolExecutionPolicyContext
  ) => ToolPolicyDecision | Promise<ToolPolicyDecision>;
}

export interface HostToolRegistration {
  /** Shared or local Pi SDK tool definition (never mutated by the host). */
  readonly tool: HostToolDefinition;
  /**
   * Parameter names explicitly marked sensitive for this tool.
   * Always redacted in outward events, run results, and sanitized history.
   */
  readonly sensitiveParams?: readonly string[];
  /**
   * Parameter names explicitly allowed in outward redacted observations when not sensitive.
   * Sensitive parameter markers and built-in sensitive key patterns always take precedence.
   */
  readonly observableArgs?: readonly string[];
  /**
   * Optional trusted approval target inspector for tools with scoped resources.
   */
  readonly approvalInspector?: HostToolApprovalInspector;
  /**
   * Optional host-session-owned cleanup callback.
   * Once passed to `createExecutionHostSession`, the host guarantees invoking it at most once
   * (on `dispose()` or on session creation failure), isolated from sibling cleanup failures.
   */
  readonly dispose?: () => void | Promise<void>;
}

export type HostToolInput = HostToolDefinition | HostToolRegistration;

export interface HostRedactionContext {
  readonly toolName: string;
  readonly toolCallId: string;
  readonly args: unknown;
}

export interface HostRedactionOptions {
  /**
   * Controls default outward tool-argument redaction:
   * - `'redact-all'` (default): redacts every parameter value unless explicitly allowlisted in
   *   `observableArgs` (and never exposes sensitive keys). Undeclared/hallucinated tools always use `'redact-all'`.
   * - `'sensitive-only'`: redacts built-in sensitive key patterns plus declared `sensitiveParams` for registered tools.
   */
  readonly mode?: ToolArgRedactionMode;
  /** Additional parameter names treated as sensitive across all tools in this session. */
  readonly sensitiveParams?: readonly string[];
  /**
   * Optional custom argument redactor. Executed fail-closed: throwing or returning an unsafe/unserializable
   * value falls back to a safe redacted placeholder and never returns raw arguments.
   */
  readonly redactArgs?: (context: HostRedactionContext) => unknown;
  /**
   * Optional out-of-band sensitive values (such as host-injected background credentials)
   * that must be scrubbed from normal tool results, error messages, details, and summaries.
   * Never persisted or exposed in events.
   */
  readonly secretValues?: readonly string[] | (() => Iterable<string>);
}

export interface HostPromptConfig {
  /**
   * Stable trusted role baseline. When omitted or blank, falls back to `options.systemPrompt`
   * (if non-blank) and then to `DEFAULT_HEADLESS_SYSTEM_PROMPT`.
   */
  readonly roleBaseline?: string;
  /**
   * Explicit trusted host rules (default empty; never auto-discovered).
   * Blank entries are ignored; duplicate trimmed rules are deduplicated in order.
   */
  readonly hostRules?: readonly string[];
  /**
   * Optional explicit trusted skill text snippets (default empty; never auto-discovered).
   * Never pass untrusted external content here; use per-prompt `transientContext` instead.
   */
  readonly skills?: readonly string[];
  /**
   * Optional explicit trusted memory text snippets (default empty; never auto-discovered).
   * Never pass untrusted external content here; use per-prompt `transientContext` instead.
   */
  readonly memory?: readonly string[];
}

export interface HostToolOutputOptions {
  /**
   * Maximum UTF-8 byte budget for the combined text content of a single custom tool result
   * before entering session history and model context. Default: 32768 (32 KiB).
   */
  readonly maxBytes?: number;
  /**
   * Automatically caps the effective byte budget on small context windows so a single tool output
   * does not immediately overwhelm the model window. Default: `true`.
   */
  readonly adaptToContextWindow?: boolean;
}

export interface CreateExecutionHostSessionOptions {
  readonly magpie: MagpieConfig;
  readonly sessionId?: string;
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: readonly string[];
  /**
   * Optional structured trusted prompt assembly (role baseline + host rules + explicit skills/memory).
   * Compatible with existing `systemPrompt` and `appendSystemPrompt` options.
   */
  readonly prompt?: HostPromptConfig;
  readonly cwd?: string;
  /** Candidate tools registered for validation and optional assembly (never mutated). */
  readonly tools?: readonly HostToolInput[];
  /** Per-instance tool grant and execution-time authorization policy (default-deny). */
  readonly policy?: HostToolPolicy;
  /** Optional trusted approval gate invoked after `policy.authorize` when configured. */
  readonly approval?: HostToolApprovalHandler;
  /** Outward tool-argument and error redaction settings (default: fail-closed `'redact-all'`). */
  readonly redaction?: HostRedactionOptions;
  /** Single-result UTF-8 byte limit for Host custom tool text outputs (default: 32 KiB, small-window aware). */
  readonly toolOutput?: HostToolOutputOptions;
  /**
   * Optional Pi native compaction configuration (default disabled to preserve Stage 2.2 behavior).
   * When enabled or when `compact()` is invoked manually, Host enforces fail-closed summary
   * redaction via Pi's `session_before_compact` hook and official `compact()` function.
   */
  readonly compaction?: EngineCompactionConfig;
  /**
   * Maximum milliseconds `dispose()` waits for an aborted active run / in-flight tool execution
   * to settle before releasing host-owned tool resources. Default: `5000`.
   */
  readonly disposeGracePeriodMs?: number;
  /** Optional persistence configuration (defaults to pure in-memory SessionManager). */
  readonly persistence?: EngineSessionPersistenceConfig;
}

export interface HostCleanupError {
  readonly toolName: string;
  readonly message: string;
}

export interface HostDisposeResult {
  readonly cleanupErrors: readonly HostCleanupError[];
}

export interface ExecutionHostSession {
  readonly sessionId: string;
  /** Tool names initially assembled and declared to the underlying Pi SDK session. */
  readonly assembledTools: readonly string[];
  readonly startupMetrics: EngineStartupMetrics;
  readonly persistenceInfo: EngineSessionPersistenceInfo;
  readonly isIdle: boolean;
  readonly isDisposed: boolean;
  /** Snapshot of tool names currently granted by host policy (empty once disposed). */
  getGrantedTools(): readonly string[];
  /** Snapshot of granted tool names currently visible/declared to the model (empty once disposed). */
  getVisibleTools(): readonly string[];
  /**
   * Temporarily shows or hides a policy-granted tool without altering permanent grants or revocations.
   * Returns `false` if disposed, never granted, or already revoked (never activates ungranted/built-in tools).
   */
  setToolVisibility(toolName: string, visible: boolean): boolean;
  /** Returns `true` iff `toolName` is currently granted and the host session is not disposed. */
  isToolGranted(toolName: string): boolean;
  /** Revokes a granted tool for future calls on this host session. */
  revokeTool(toolName: string): boolean;
  /** Revokes all granted tools for future calls on this host session. */
  revokeAllTools(): void;
  /** Executes a prompt through the host with policy enforcement and fail-closed redaction. */
  prompt(input: string, options?: EnginePromptOptions): Promise<EngineRunResult>;
  /**
   * Executes a single controlled internal continuation turn through the host, preserving
   * all policy, authorization, redaction, and lifecycle guards without exposing raw Pi.
   */
  continueInternal(options?: EngineInternalContinuationOptions): Promise<EngineRunResult>;
  /**
   * Manually compacts the host session using Pi's native summarization with fail-closed
   * argument/error redaction and sensitive-value protection.
   */
  compact(options?: EngineCompactOptions): Promise<EngineCompactResult>;
  /** Aborts the active run or compaction (including pending async policy checks). Session remains reusable. */
  abort(): Promise<void>;
  /** Queries current context window occupancy, remaining budget, ratio/percent, and cumulative billing. */
  getContextUsage(): EngineContextUsage;
  /** Returns deep-cloned, argument-redacted snapshot of the current active session view (never raw engine history). */
  getMessages(): readonly AgentMessage[];
  /**
   * Idempotently stops accepting new calls, aborts active execution, disposes the owned
   * EngineSession, and releases host-owned tool resources in reverse registration order.
   */
  dispose(): Promise<HostDisposeResult>;
}
