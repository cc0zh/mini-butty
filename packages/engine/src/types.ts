import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type {
  OpenAICompletionsCompat,
  OpenAIResponsesCompat,
  StopReason,
  Usage,
} from '@earendil-works/pi-ai';
import type { CreateAgentSessionOptions } from '@earendil-works/pi-coding-agent';
import type { RunInputCacheStats, TurnInputCacheStats } from './inputCache.js';

export type { AgentMessage };

export type MagpieApi = 'openai-completions' | 'openai-responses';

export interface TransientContextItem {
  /** Optional label distinguishing this host-attached reference item (e.g. 'runtime-note'). */
  readonly label?: string;
  /** Ephemeral host-attached reference text for this single prompt run only. */
  readonly content: string;
}

export type TransientContextInput =
  string | TransientContextItem | readonly (string | TransientContextItem)[];

export interface TraceIds {
  readonly sessionId: string;
  readonly runId: string;
}

export interface MagpieConfig {
  /** OpenAI-compatible gateway base URL (e.g. https://gateway.example.com/v1) */
  readonly baseUrl: string;
  /** Explicit model identifier on the Magpie gateway */
  readonly modelId: string;
  /** Explicit bearer API key (never read implicitly from user config files) */
  readonly apiKey: string;
  /** Explicit protocol API ("openai-completions" or "openai-responses"). Default: "openai-completions". Never auto-probed. */
  readonly api?: MagpieApi;
  /** Provider identifier inside the isolated ModelRuntime. Default: "magpie" */
  readonly providerId?: string;
  /** Optional display name for the model */
  readonly modelName?: string;
  /** Context window token limit. Default: 128000 */
  readonly contextWindow?: number;
  /** Max output tokens. Default: 4096 */
  readonly maxTokens?: number;
  /** Optional static HTTP headers merged into gateway requests */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional OpenAI-compatible protocol compat overrides matching the selected `api` */
  readonly compat?: Partial<OpenAICompletionsCompat> | Partial<OpenAIResponsesCompat>;
  /** Per-request HTTP idle timeout in milliseconds. Default: 60000 */
  readonly timeoutMs?: number;
}

export type MagpieEnvConfigResult =
  | {
      readonly ok: true;
      readonly config: MagpieConfig;
    }
  | {
      readonly ok: false;
      readonly missing: readonly string[];
      readonly invalid: readonly string[];
    };

export interface CatalogEntry {
  readonly id: string;
  readonly title: string;
  readonly category: string;
  readonly status: 'active' | 'draft' | 'archived';
  readonly summary: string;
  readonly tags: readonly string[];
}

export type EngineRunOutcome = 'completed' | 'aborted' | 'failed';

export type ToolExecutionStage =
  'preparation' | 'pre_check' | 'policy' | 'approval' | 'binding_check' | 'execution';

export type EntryAssociationStatus = 'associated' | 'none' | 'unprovable';

export type CompactionReason = 'manual' | 'threshold' | 'overflow';

export type CompactionOutcome = 'completed' | 'aborted' | 'failed';

export interface EngineCompactionConfig {
  /**
   * Enable Pi SDK's automatic threshold compaction and bounded single-attempt overflow recovery.
   * Default: `false` (preserves Stage 2.2 behavior when omitted).
   */
  readonly enabled?: boolean;
  /**
   * Reserve tokens below `contextWindow` before automatic threshold compaction triggers.
   * Default: Pi's 16384, automatically adapted for small context windows.
   */
  readonly reserveTokens?: number;
  /**
   * Approximate recent tokens kept uncompacted after the cut point.
   * Default: Pi's 20000, automatically adapted for small context windows.
   */
  readonly keepRecentTokens?: number;
}

export interface ResolvedCompactionConfig {
  readonly enabled: boolean;
  readonly reserveTokens: number;
  readonly keepRecentTokens: number;
  readonly thresholdTokens: number;
}

export interface CompactionSummaryRecord {
  readonly reason: CompactionReason;
  readonly outcome: CompactionOutcome;
  readonly aborted: boolean;
  readonly willRetry: boolean;
  readonly tokensBefore?: number;
  readonly estimatedTokensAfter?: number;
  /** Independent summary model usage reported for this compaction (never merged into main turn usage or inputCache). */
  readonly usage?: Usage;
  readonly errorMessage?: string;
}

export interface EngineCompactOptions {
  /** Optional explicit correlation ID for this manual compaction run. */
  readonly runId?: string;
  /** Optional custom instructions forwarded to Pi's summarization prompt. */
  readonly customInstructions?: string;
  /** Optional AbortSignal to cancel the in-progress compaction. */
  readonly signal?: AbortSignal;
  /** Optional observer invoked with isolated compaction lifecycle events (`compaction_start`, `compaction_end`). */
  readonly onEvent?: (event: EngineEvent) => void;
}

export interface EngineCompactResult extends TraceIds {
  readonly reason: 'manual';
  readonly outcome: CompactionOutcome;
  readonly settled: boolean;
  readonly compacted: boolean;
  readonly summary?: string;
  readonly firstKeptEntryId?: string;
  readonly tokensBefore?: number;
  readonly estimatedTokensAfter?: number;
  /** Independent summary model usage reported by provider, if available. */
  readonly usage?: Usage;
  readonly errorMessage?: string;
  readonly events: readonly EngineEvent[];
  readonly durationMs: number;
}

export interface EngineEventBase extends TraceIds {
  readonly seq: number;
  readonly timestampMs: number;
}

export type EngineEvent =
  | (EngineEventBase & {
      readonly type: 'run_start';
      readonly inputLength: number;
    })
  | (EngineEventBase & {
      readonly type: 'turn_start';
      readonly turnIndex: number;
    })
  | (EngineEventBase & {
      readonly type: 'text_delta';
      readonly delta: string;
    })
  | (EngineEventBase & {
      readonly type: 'tool_call_start';
      readonly toolCallId: string;
      readonly toolName: string;
      readonly args: unknown;
    })
  | (EngineEventBase & {
      readonly type: 'tool_call_end';
      readonly toolCallId: string;
      readonly toolName: string;
      readonly isError: boolean;
      readonly resultText: string;
      readonly durationMs?: number;
      /** True only when the underlying tool execute implementation was actually entered. */
      readonly enteredExecution?: boolean;
      /** Furthest host/SDK gate stage reached or failed at for this tool call. */
      readonly executionStage?: ToolExecutionStage;
      /** Safe machine-readable reason code (never parsed from scrubbed error text). */
      readonly reasonCode?: string;
    })
  | (EngineEventBase & {
      readonly type: 'turn_end';
      readonly turnIndex: number;
      readonly stopReason?: StopReason;
      readonly toolResultCount: number;
      /** Independent per-turn usage snapshot when the upstream gateway reported usage for this turn. */
      readonly usage?: Usage;
      /** Lightweight per-turn input token cache hit rate observation (read-only). */
      readonly inputCache?: TurnInputCacheStats;
    })
  | (EngineEventBase & {
      /** Partial/loop end emitted by Pi SDK before post-run settlement finishes. */
      readonly type: 'agent_end';
      readonly willRetry: boolean;
      readonly messageCount: number;
    })
  | (EngineEventBase & {
      readonly type: 'compaction_start';
      readonly reason: CompactionReason;
    })
  | (EngineEventBase & {
      readonly type: 'compaction_end';
      readonly reason: CompactionReason;
      readonly outcome: CompactionOutcome;
      readonly aborted: boolean;
      readonly willRetry: boolean;
      readonly tokensBefore?: number;
      readonly estimatedTokensAfter?: number;
      /** Independent summary model usage (never merged into main prompt `usage` or `inputCache`). */
      readonly usage?: Usage;
      readonly errorMessage?: string;
    })
  | (EngineEventBase & {
      /** Session stability marker emitted once Pi SDK finishes settling and returns to idle. */
      readonly type: 'session_settled';
      readonly aborted: boolean;
    })
  | (EngineEventBase & {
      readonly type: 'run_end';
      readonly outcome: EngineRunOutcome;
      readonly settled: boolean;
      readonly durationMs: number;
      readonly errorMessage?: string;
    });

export interface ObservedToolCall {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args: unknown;
  readonly isError: boolean;
  readonly resultText: string;
  readonly durationMs?: number;
  readonly enteredExecution?: boolean;
  readonly executionStage?: ToolExecutionStage;
  readonly reasonCode?: string;
}

export interface EngineStartupMetrics {
  readonly discoveryMode: 'headless-in-memory';
  readonly modelRuntimeCreateMs: number;
  readonly sessionCreateMs: number;
  readonly totalCreateMs: number;
}

export interface EnginePromptOptions {
  /** Optional explicit correlation ID for this execution run */
  readonly runId?: string;
  /** Optional AbortSignal to cancel the active run and underlying HTTP request */
  readonly signal?: AbortSignal;
  /**
   * Optional observer invoked with isolated event snapshots as normalized engine events occur.
   * Synchronous throws and async rejections from the observer are isolated from run execution.
   */
  readonly onEvent?: (event: EngineEvent) => void;
  /**
   * Optional ephemeral host-attached context for this single prompt run only.
   * Projected into the request view (initial request and any tool-result follow-up requests
   * within this same run) via Pi's pure in-memory `context` extension hook without modifying
   * raw user input, tool results, or stored session history; automatically cleared once settled.
   */
  readonly transientContext?: TransientContextInput;
}

export interface EngineInternalTriggerDescriptor {
  readonly customType: string;
  readonly content: string;
  readonly details?: Record<string, unknown>;
}

export interface EngineInternalContinuationOptions extends EnginePromptOptions {
  readonly trigger?: EngineInternalTriggerDescriptor;
}

export interface EngineRunResult extends TraceIds {
  readonly outcome: EngineRunOutcome;
  readonly settled: boolean;
  readonly text: string;
  readonly streamedText: string;
  readonly stopReason?: StopReason;
  readonly errorMessage?: string;
  readonly toolCalls: readonly ObservedToolCall[];
  readonly events: readonly EngineEvent[];
  /** Aggregated usage across all turns in this run that reported usage; undefined when usage is unavailable. */
  readonly usage?: Usage;
  /** Lightweight total-weighted input token cache hit rate observation across turns in this run. */
  readonly inputCache?: RunInputCacheStats;
  /** Compaction lifecycle records observed during this prompt run (omitted when no compaction ran). */
  readonly compactions?: readonly CompactionSummaryRecord[];
  /** Aggregated usage across compaction summarization calls in this run alone (strictly separate from `usage` and `inputCache`). */
  readonly compactionUsage?: Usage;
  /** Visible assistant SessionEntry.id values created during this run on the active branch (0, 1, or N). */
  readonly assistantEntryIds?: readonly string[];
  /** Provenance status for `assistantEntryIds` association. */
  readonly entryAssociation?: EntryAssociationStatus;
  readonly durationMs: number;
}

export type EngineSessionPersistenceConfig =
  | {
      readonly mode: 'memory';
    }
  | {
      readonly mode: 'create';
      /** Explicit isolated session directory; never falls back to default ~/.pi directory. */
      readonly sessionDir: string;
    }
  | {
      readonly mode: 'open';
      /** Explicit isolated session directory; never falls back to default ~/.pi directory. */
      readonly sessionDir: string;
      /** Explicit JSONL transcript file inside `sessionDir`. */
      readonly sessionFile: string;
      /** Optional expected session ID verified against the JSONL header on open. */
      readonly expectedSessionId?: string;
    };

export interface EngineSessionPersistenceInfo {
  readonly mode: 'memory' | 'persisted';
  readonly sessionDir?: string;
  readonly sessionFile?: string;
}

export interface CreateEngineSessionOptions {
  readonly magpie: MagpieConfig;
  /** Optional explicit dynamic session identifier. Generated via randomUUID() when omitted. */
  readonly sessionId?: string;
  /** Explicit system prompt (no implicit AGENTS.md or user-dir prompt loading). */
  readonly systemPrompt?: string;
  /** Optional explicit append system prompt sections. */
  readonly appendSystemPrompt?: readonly string[];
  /** Controlled custom tools exposed to the model. Default: none (all built-in tools disabled). */
  readonly customTools?: Readonly<NonNullable<CreateAgentSessionOptions['customTools']>>;
  /** Virtual working directory metadata stored in memory only (never scanned). */
  readonly cwd?: string;
  /** Optional Pi native compaction configuration (default disabled to preserve Stage 2.2 behavior). */
  readonly compaction?: EngineCompactionConfig;
  /** Optional persistence mode (defaults to pure in-memory SessionManager). */
  readonly persistence?: EngineSessionPersistenceConfig;
}

export type ContextUsageSource = 'unknown' | 'reported' | 'estimated';

export interface SessionCumulativeUsage {
  /** Cumulative billed tokens across all turns and compaction summaries (NOT current context occupancy). */
  readonly totalTokens: number;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly costTotal: number;
  /** Subset of cumulative tokens billed specifically by compaction summarization calls. */
  readonly compactionTotalTokens: number;
  readonly compactionInput: number;
  readonly compactionOutput: number;
}

export interface EngineContextUsage {
  /**
   * Provenance of current context window occupancy:
   * - `'reported'`: directly from the latest valid post-compaction provider usage
   * - `'estimated'`: uses Pi SDK's native `estimateTokens` (chars/4) heuristic
   * - `'unknown'`: cannot be determined yet (fresh empty session, right after compaction, or invalid window)
   */
  readonly source: ContextUsageSource;
  /** Current context window occupancy in tokens (strictly separate from cumulative billing), or `null` when unknown. */
  readonly tokens: number | null;
  /** Configured model context window size in tokens. */
  readonly contextWindow: number;
  /** Remaining tokens in the context window (`max(0, contextWindow - tokens)`), or `null` when unknown. */
  readonly remainingTokens: number | null;
  /** Occupancy percentage (`(tokens / contextWindow) * 100`, matching Pi `ContextUsage.percent`), or `null` when unknown. */
  readonly percent: number | null;
  /** Occupancy ratio (`tokens / contextWindow`), or `null` when unknown. */
  readonly ratio: number | null;
  /** Effective automatic compaction trigger threshold when auto-compaction is enabled, else `null`. */
  readonly compactionThresholdTokens: number | null;
  /** Remaining tokens before automatic compaction triggers, or `null` when unknown or disabled. */
  readonly remainingBeforeCompactionTokens: number | null;
  /** Cumulative session billing totals (main turns + compaction summaries), distinct from occupancy and input cache rate. */
  readonly cumulativeUsage: SessionCumulativeUsage;
}

export interface EngineSession {
  readonly sessionId: string;
  readonly activeTools: readonly string[];
  readonly startupMetrics: EngineStartupMetrics;
  readonly persistenceInfo: EngineSessionPersistenceInfo;
  readonly isIdle: boolean;
  /**
   * Synchronizes active custom tools to the subset of `toolNames` that was pre-registered in
   * `options.customTools` when creating this session, using Pi's public `setActiveToolsByName`.
   * Built-in, unknown, or unregistered tool names are strictly ignored (never activated).
   */
  setActiveTools(toolNames: readonly string[]): readonly string[];
  /**
   * Deactivates a currently active custom tool for subsequent model requests
   * (including same-run tool-backfill follow-up requests) using Pi's public `setActiveToolsByName`.
   * Never enables built-in, unknown, or unregistered tools.
   */
  deactivateTool(toolName: string): boolean;
  /** Deactivates all active custom tool declarations for subsequent model requests. */
  deactivateAllTools(): void;
  prompt(input: string, options?: EnginePromptOptions): Promise<EngineRunResult>;
  /**
   * Executes a single controlled internal continuation turn via Pi's `sendCustomMessage`
   * (`display: false`, fixed non-authorizing signal, no arbitrary business body).
   */
  continueInternal(options?: EngineInternalContinuationOptions): Promise<EngineRunResult>;
  /** Triggers manual Pi native compaction when idle; never commits partial/broken summaries on failure or abort. */
  compact(options?: EngineCompactOptions): Promise<EngineCompactResult>;
  abort(): Promise<void>;
  /** Queries current context window occupancy, remaining budget, ratio/percent, and cumulative billing via Pi SDK. */
  getContextUsage(): EngineContextUsage;
  /** Returns cloned snapshot of the current active session view (projected after any compaction). */
  getMessages(): readonly AgentMessage[];
  dispose(): void;
}
