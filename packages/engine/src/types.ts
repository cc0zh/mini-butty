import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type {
  OpenAICompletionsCompat,
  OpenAIResponsesCompat,
  StopReason,
  Usage,
} from '@earendil-works/pi-ai';
import type { CreateAgentSessionOptions } from '@earendil-works/pi-coding-agent';
import type { RunInputCacheStats, TurnInputCacheStats } from './inputCache.js';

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
  readonly durationMs: number;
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
}

export interface EngineSession {
  readonly sessionId: string;
  readonly activeTools: readonly string[];
  readonly startupMetrics: EngineStartupMetrics;
  readonly isIdle: boolean;
  /**
   * Monotonically deactivates an originally assembled custom tool for subsequent model requests
   * (including same-run tool-backfill follow-up requests) using Pi's public `setActiveToolsByName`.
   * Never enables built-in, unknown, or previously deactivated tools.
   */
  deactivateTool(toolName: string): boolean;
  /** Deactivates all active custom tool declarations for subsequent model requests. */
  deactivateAllTools(): void;
  prompt(input: string, options?: EnginePromptOptions): Promise<EngineRunResult>;
  abort(): Promise<void>;
  getMessages(): readonly AgentMessage[];
  dispose(): void;
}
