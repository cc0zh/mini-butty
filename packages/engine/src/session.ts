import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  type AssistantMessage,
  InMemoryCredentialStore,
  type StopReason,
  type Usage,
} from '@earendil-works/pi-ai';
import {
  type AgentSessionEvent,
  createAgentSession,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { formatTransientContext } from './host/promptAssembly.js';
import {
  cloneRunInputCacheStats,
  cloneTurnInputCacheStats,
  computeTurnInputCacheStats,
  inspectProviderStreamUsage,
  summarizeRunInputCacheStats,
  type TurnInputCacheStats,
} from './inputCache.js';
import { createMagpieRegistration } from './magpie.js';
import { HeadlessResourceLoader } from './resourceLoader.js';
import type {
  CreateEngineSessionOptions,
  EngineEvent,
  EnginePromptOptions,
  EngineRunOutcome,
  EngineRunResult,
  EngineSession,
  EngineStartupMetrics,
  ObservedToolCall,
} from './types.js';

function isAssistantMessage(message: AgentMessage): message is AssistantMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'role' in message &&
    message.role === 'assistant'
  );
}

function extractTextFromAssistantMessage(message: AssistantMessage | undefined): string {
  if (!message) {
    return '';
  }
  return message.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

function extractToolResultText(result: unknown): string {
  if (typeof result === 'string') {
    return result;
  }
  if (typeof result !== 'object' || result === null || !('content' in result)) {
    return '';
  }
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .filter(
      (block): block is { type: 'text'; text: string } =>
        typeof block === 'object' &&
        block !== null &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string'
    )
    .map((block) => block.text)
    .join('\n');
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function fallbackClone<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const existing = seen.get(value as object);
  if (existing !== undefined) {
    return existing as T;
  }
  if (value instanceof Date) {
    return new Date(value.getTime()) as T;
  }
  if (value instanceof RegExp) {
    return new RegExp(value.source, value.flags) as T;
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (let i = 0; i < value.length; i += 1) {
      copy[i] = fallbackClone(value[i], seen);
    }
    return copy as T;
  }
  const copy: Record<string, unknown> = {};
  seen.set(value as object, copy);
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    copy[key] = fallbackClone(entry, seen);
  }
  return copy as T;
}

function cloneValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  try {
    return structuredClone(value);
  } catch {
    return fallbackClone(value);
  }
}

function cloneUsage(usage: Usage): Usage {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    ...(usage.cacheWrite1h !== undefined ? { cacheWrite1h: usage.cacheWrite1h } : {}),
    ...(usage.reasoning !== undefined ? { reasoning: usage.reasoning } : {}),
    ...(usage.imageOutput !== undefined ? { imageOutput: usage.imageOutput } : {}),
    totalTokens: usage.totalTokens,
    cost: {
      input: usage.cost.input,
      output: usage.cost.output,
      cacheRead: usage.cost.cacheRead,
      cacheWrite: usage.cost.cacheWrite,
      total: usage.cost.total,
      ...(usage.cost.totalFromProvider !== undefined
        ? { totalFromProvider: usage.cost.totalFromProvider }
        : {}),
    },
  };
}

/**
 * Distinguishes upstream-reported usage from Pi SDK's unpopulated all-zero placeholder
 * (`EMPTY_USAGE`), where all counters are 0 and no optional split/billing flags are present.
 */
function isReportedUsage(usage: Usage | undefined): usage is Usage {
  if (!usage) {
    return false;
  }
  return (
    usage.input > 0 ||
    usage.output > 0 ||
    usage.cacheRead > 0 ||
    usage.cacheWrite > 0 ||
    usage.totalTokens > 0 ||
    usage.cacheWrite1h !== undefined ||
    usage.reasoning !== undefined ||
    usage.imageOutput !== undefined ||
    usage.cost.input > 0 ||
    usage.cost.output > 0 ||
    usage.cost.cacheRead > 0 ||
    usage.cost.cacheWrite > 0 ||
    usage.cost.total > 0 ||
    usage.cost.totalFromProvider === true
  );
}

function mergeUsage(accumulated: Usage | undefined, next: Usage): Usage {
  if (!accumulated) {
    return cloneUsage(next);
  }
  const hasProviderFlag =
    accumulated.cost.totalFromProvider !== undefined || next.cost.totalFromProvider !== undefined;
  return {
    input: accumulated.input + next.input,
    output: accumulated.output + next.output,
    cacheRead: accumulated.cacheRead + next.cacheRead,
    cacheWrite: accumulated.cacheWrite + next.cacheWrite,
    ...(accumulated.cacheWrite1h !== undefined || next.cacheWrite1h !== undefined
      ? { cacheWrite1h: (accumulated.cacheWrite1h ?? 0) + (next.cacheWrite1h ?? 0) }
      : {}),
    ...(accumulated.reasoning !== undefined || next.reasoning !== undefined
      ? { reasoning: (accumulated.reasoning ?? 0) + (next.reasoning ?? 0) }
      : {}),
    ...(accumulated.imageOutput !== undefined || next.imageOutput !== undefined
      ? { imageOutput: (accumulated.imageOutput ?? 0) + (next.imageOutput ?? 0) }
      : {}),
    totalTokens: accumulated.totalTokens + next.totalTokens,
    cost: {
      input: accumulated.cost.input + next.cost.input,
      output: accumulated.cost.output + next.cost.output,
      cacheRead: accumulated.cost.cacheRead + next.cost.cacheRead,
      cacheWrite: accumulated.cost.cacheWrite + next.cost.cacheWrite,
      total: accumulated.cost.total + next.cost.total,
      ...(hasProviderFlag
        ? {
            totalFromProvider:
              accumulated.cost.totalFromProvider === true && next.cost.totalFromProvider === true,
          }
        : {}),
    },
  };
}

function cloneEventForObserver(event: EngineEvent): EngineEvent {
  switch (event.type) {
    case 'tool_call_start':
      return { ...event, args: cloneValue(event.args) };
    case 'turn_end':
      return {
        ...event,
        ...(event.usage !== undefined ? { usage: cloneUsage(event.usage) } : {}),
        ...(event.inputCache !== undefined
          ? { inputCache: cloneTurnInputCacheStats(event.inputCache) }
          : {}),
      };
    default:
      return { ...event };
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function notifyObserver(onEvent: (event: EngineEvent) => void, event: EngineEvent): void {
  try {
    const result: unknown = onEvent(event);
    if (isPromiseLike(result)) {
      result.then(undefined, () => {
        // Isolate observer async rejections without blocking execution or emitting unhandledRejection.
      });
    }
  } catch {
    // Isolate observer synchronous throws from Pi SDK execution, history, settlement, and locks.
  }
}

interface ActiveRunControl {
  settled: boolean;
  abortRequested: boolean;
  disposedWhileActive: boolean;
}

interface ActiveTransientContext {
  readonly text: string;
  readonly insertIndex: number;
  readonly timestamp: number;
}

const DEFAULT_VIRTUAL_CWD = '/virtual/mini-butty';
const DEFAULT_VIRTUAL_AGENT_DIR = '/virtual/mini-butty-agent';

function normalizeExplicitCwd(cwd: string | undefined): string | undefined {
  if (typeof cwd !== 'string') {
    return undefined;
  }
  const trimmed = cwd.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  return trimmed.replace(/\\/g, '/');
}

/**
 * Protects model requests and message snapshots from Windows drive-letter / host-path leakage
 * when Pi SDK resolves the default synthetic `/virtual/mini-butty` path (e.g. `D:/virtual/mini-butty`).
 * - When `explicitCwd` is omitted, removes the synthetic `cwd` section from system messages.
 * - When `explicitCwd` is explicitly provided, preserves its normalized form verbatim without
 *   injecting a Windows host drive letter onto POSIX-style paths.
 */
function projectSystemMessageCwd(
  messages: readonly AgentMessage[],
  explicitCwd: string | undefined
): AgentMessage[] {
  let changed = false;
  const projected = messages.map((message) => {
    if (
      typeof message !== 'object' ||
      message === null ||
      !('role' in message) ||
      message.role !== 'system' ||
      !('sections' in message) ||
      !message.sections ||
      typeof message.sections !== 'object' ||
      !('cwd' in message.sections)
    ) {
      return message;
    }

    const currentSections = message.sections as Record<string, string | null>;
    if (explicitCwd === undefined) {
      changed = true;
      const nextSections: Record<string, string | null> = {};
      for (const [key, value] of Object.entries(currentSections)) {
        if (key !== 'cwd') {
          nextSections[key] = value;
        }
      }
      return {
        ...message,
        sections: nextSections,
      };
    }

    if (currentSections.cwd === null) {
      return message;
    }

    const desiredCwdSection = `<cwd>\n${explicitCwd}\n</cwd>`;
    if (currentSections.cwd === desiredCwdSection) {
      return message;
    }

    changed = true;
    return {
      ...message,
      sections: {
        ...currentSections,
        cwd: desiredCwdSection,
      },
    };
  });

  return changed ? projected : [...messages];
}

function countNonSystemMessages(messages: readonly AgentMessage[]): number {
  let count = 0;
  for (const message of messages) {
    if (
      typeof message === 'object' &&
      message !== null &&
      'role' in message &&
      message.role !== 'system'
    ) {
      count += 1;
    }
  }
  return count;
}

/**
 * Creates an isolated, headless, in-memory execution session built on the official
 * `@earendil-works/pi-coding-agent` `createAgentSession` API.
 *
 * - Disables all built-in tools (no shell, file read/write, grep, find, ls)
 * - Disables user-directory discovery, settings files, auth files, models.json, and network catalog refresh
 * - Binds an explicit OpenAI-compatible Magpie model configuration and dynamic session ID
 */
export async function createEngineSession(
  options: CreateEngineSessionOptions
): Promise<EngineSession> {
  const totalStart = performance.now();
  const registration = createMagpieRegistration(options.magpie);
  const sessionId = (options.sessionId ?? randomUUID()).trim();
  if (!sessionId) {
    throw new Error('sessionId must be a non-empty string when provided.');
  }

  // Default to synthetic virtual paths so Pi SDK never reads host cwd, HOME, USERPROFILE, or PI_CODING_AGENT_DIR.
  const explicitCwd = normalizeExplicitCwd(options.cwd);
  const cwd = explicitCwd ?? DEFAULT_VIRTUAL_CWD;
  const virtualAgentDir = DEFAULT_VIRTUAL_AGENT_DIR;

  const runtimeStart = performance.now();
  const credentials = new InMemoryCredentialStore();
  const modelRuntime = await ModelRuntime.create({
    credentials,
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  modelRuntime.registerProvider(registration.providerId, registration.providerConfig);
  await modelRuntime.setRuntimeApiKey(registration.providerId, registration.apiKey);
  const modelRuntimeCreateMs = performance.now() - runtimeStart;

  const resolvedModel = modelRuntime.getModel(registration.providerId, registration.modelId);
  if (!resolvedModel) {
    throw new Error(
      `Registered Magpie model "${registration.providerId}/${registration.modelId}" could not be resolved from ModelRuntime.`
    );
  }

  const settingsManager = SettingsManager.inMemory({
    defaultProvider: registration.providerId,
    defaultModel: registration.modelId,
    defaultThinkingLevel: 'off',
    compaction: { enabled: false },
    retry: {
      enabled: false,
      maxRetries: 0,
      provider: {
        timeoutMs: registration.timeoutMs,
        maxRetries: 0,
        maxRetryDelayMs: 0,
      },
    },
    images: {
      autoResize: false,
      blockImages: true,
    },
    enableAnalytics: false,
    enableSkillCommands: false,
  });

  let activeTransientContext: ActiveTransientContext | undefined;
  let currentTurnSawRawUsage = false;
  let currentTurnCacheReadReported: boolean | undefined;

  const sessionManager = SessionManager.inMemory(cwd, { id: sessionId });
  const resourceLoader = new HeadlessResourceLoader({
    ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
    ...(options.appendSystemPrompt !== undefined
      ? { appendSystemPrompt: options.appendSystemPrompt }
      : {}),
    hooks: {
      onContext(event) {
        if (!activeTransientContext) {
          return undefined;
        }
        const visible = event.messages;
        // Place the host-attached transient context immediately before this run's user message
        // so it appears exactly once in the initial turn and in every tool-backfill follow-up
        // request within this same run, without mutating raw user input or tool results.
        let insertAt = Math.min(activeTransientContext.insertIndex, visible.length);
        for (let i = insertAt; i < visible.length; i += 1) {
          if (visible[i]?.role === 'user') {
            insertAt = i;
            break;
          }
        }
        const transientMessage: AgentMessage = {
          role: 'custom',
          customType: 'mini_butty_transient_context',
          content: activeTransientContext.text,
          display: false,
          timestamp: activeTransientContext.timestamp,
        };
        return {
          messages: [...visible.slice(0, insertAt), transientMessage, ...visible.slice(insertAt)],
        };
      },
      onContextWithSystem(event) {
        const projected = projectSystemMessageCwd(event.messages, explicitCwd);
        return { messages: projected };
      },
      onProviderStreamEvent(event) {
        const api =
          event.api === 'openai-completions'
            ? ('openai-completions' as const)
            : event.api === 'openai-responses'
              ? ('openai-responses' as const)
              : undefined;
        if (!api) {
          return;
        }
        const observed = inspectProviderStreamUsage(api, event.data);
        if (observed.sawUsage) {
          currentTurnSawRawUsage = true;
          currentTurnCacheReadReported = observed.cacheReadReported;
        }
      },
    },
  });

  const customTools = options.customTools ? [...options.customTools] : [];
  const customToolNames = customTools.map((tool) => tool.name);
  const remainingActiveTools = new Set<string>(customToolNames);

  const sessionStart = performance.now();
  const { session } = await createAgentSession({
    cwd,
    agentDir: virtualAgentDir,
    modelRuntime,
    model: resolvedModel,
    thinkingLevel: 'off',
    noTools: customTools.length > 0 ? 'builtin' : 'all',
    tools: customToolNames,
    ...(customTools.length > 0 ? { customTools } : {}),
    resourceLoader,
    sessionManager,
    settingsManager,
  });
  const sessionCreateMs = performance.now() - sessionStart;
  const totalCreateMs = performance.now() - totalStart;

  const startupMetrics: EngineStartupMetrics = {
    discoveryMode: 'headless-in-memory',
    modelRuntimeCreateMs,
    sessionCreateMs,
    totalCreateMs,
  };

  let disposed = false;
  let activeRun: ActiveRunControl | undefined;

  return {
    get sessionId(): string {
      return session.sessionId;
    },
    get activeTools(): readonly string[] {
      return session.getActiveToolNames();
    },
    get startupMetrics(): EngineStartupMetrics {
      return { ...startupMetrics };
    },
    get isIdle(): boolean {
      return session.isIdle;
    },
    deactivateTool(toolName: string): boolean {
      if (disposed || !remainingActiveTools.has(toolName)) {
        return false;
      }
      remainingActiveTools.delete(toolName);
      session.setActiveToolsByName([...remainingActiveTools]);
      return true;
    },
    deactivateAllTools(): void {
      if (disposed || remainingActiveTools.size === 0) {
        return;
      }
      remainingActiveTools.clear();
      session.setActiveToolsByName([]);
    },
    async prompt(input: string, promptOptions?: EnginePromptOptions): Promise<EngineRunResult> {
      if (disposed) {
        throw new Error(`EngineSession "${session.sessionId}" has already been disposed.`);
      }
      if (activeRun) {
        throw new Error(
          `EngineSession "${session.sessionId}" already has an active run in progress.`
        );
      }

      const runControl: ActiveRunControl = {
        settled: false,
        abortRequested: false,
        disposedWhileActive: false,
      };
      activeRun = runControl;
      const runId = (promptOptions?.runId ?? randomUUID()).trim() || randomUUID();
      const startedAt = performance.now();
      const events: EngineEvent[] = [];
      let seq = 0;

      const emit = (event: EngineEvent): void => {
        events.push(event);
        if (promptOptions?.onEvent) {
          notifyObserver(promptOptions.onEvent, cloneEventForObserver(event));
        }
      };

      const nextBase = () => ({
        sessionId: session.sessionId,
        runId,
        seq: ++seq,
        timestampMs: Date.now(),
      });

      let unsubscribe: (() => void) | undefined;
      let onAbortSignal: (() => void) | undefined;
      let sessionRunStarted = false;

      try {
        emit({
          ...nextBase(),
          type: 'run_start',
          inputLength: input.length,
        });

        if (
          promptOptions?.signal?.aborted ||
          runControl.abortRequested ||
          runControl.disposedWhileActive
        ) {
          runControl.settled = true;
          emit({
            ...nextBase(),
            type: 'session_settled',
            aborted: true,
          });
          const durationMs = performance.now() - startedAt;
          emit({
            ...nextBase(),
            type: 'run_end',
            outcome: 'aborted',
            settled: true,
            durationMs,
          });
          return {
            sessionId: session.sessionId,
            runId,
            outcome: 'aborted',
            settled: true,
            text: '',
            streamedText: '',
            toolCalls: [],
            events,
            inputCache: summarizeRunInputCacheStats([]),
            durationMs,
          };
        }

        const formattedTransient = formatTransientContext(promptOptions?.transientContext);
        if (formattedTransient !== undefined) {
          activeTransientContext = {
            text: formattedTransient,
            insertIndex: countNonSystemMessages(session.messages),
            timestamp: Date.now(),
          };
        }

        let turnIndex = 0;
        let streamedText = '';
        let currentTurnStreamedText = '';
        let lastAssistantMessage: AssistantMessage | undefined;
        let aggregatedUsage: Usage | undefined;
        let settledAborted = false;
        let externalAborted = false;
        let promptThrownError: string | undefined;
        const turnInputCacheStats: TurnInputCacheStats[] = [];

        const pendingTools = new Map<string, { toolName: string; args: unknown }>();
        const toolCalls: ObservedToolCall[] = [];

        unsubscribe = session.subscribe((event: AgentSessionEvent) => {
          switch (event.type) {
            case 'turn_start': {
              turnIndex += 1;
              currentTurnStreamedText = '';
              lastAssistantMessage = undefined;
              currentTurnSawRawUsage = false;
              currentTurnCacheReadReported = undefined;
              emit({
                ...nextBase(),
                type: 'turn_start',
                turnIndex,
              });
              break;
            }
            case 'message_update': {
              if (event.assistantMessageEvent.type === 'text_delta') {
                const delta = event.assistantMessageEvent.delta;
                streamedText += delta;
                currentTurnStreamedText += delta;
                emit({
                  ...nextBase(),
                  type: 'text_delta',
                  delta,
                });
              }
              break;
            }
            case 'tool_execution_start': {
              const argsForResult = cloneValue(event.args);
              const argsForEvent = cloneValue(event.args);
              pendingTools.set(event.toolCallId, {
                toolName: event.toolName,
                args: argsForResult,
              });
              emit({
                ...nextBase(),
                type: 'tool_call_start',
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                args: argsForEvent,
              });
              break;
            }
            case 'tool_execution_end': {
              const started = pendingTools.get(event.toolCallId);
              pendingTools.delete(event.toolCallId);
              const resultText = extractToolResultText(event.result);
              const observed: ObservedToolCall = {
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                args: started?.args,
                isError: event.isError,
                resultText,
                ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
              };
              toolCalls.push(observed);
              emit({
                ...nextBase(),
                type: 'tool_call_end',
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                isError: event.isError,
                resultText,
                ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
              });
              break;
            }
            case 'turn_end': {
              let stopReason: StopReason | undefined;
              let turnUsage: Usage | undefined;
              let turnUsageForCache: Usage | undefined;
              if (isAssistantMessage(event.message)) {
                lastAssistantMessage = event.message;
                stopReason = event.message.stopReason;
                if (isReportedUsage(event.message.usage)) {
                  turnUsage = cloneUsage(event.message.usage);
                  turnUsageForCache = turnUsage;
                  aggregatedUsage = mergeUsage(aggregatedUsage, turnUsage);
                } else if (currentTurnSawRawUsage) {
                  // Upstream explicitly emitted a usage object with all-zero counters (denominator 0).
                  turnUsageForCache = cloneUsage(event.message.usage);
                }
              }
              const turnInputCache = computeTurnInputCacheStats({
                ...(turnUsageForCache !== undefined ? { usage: turnUsageForCache } : {}),
                ...(currentTurnCacheReadReported !== undefined
                  ? { cacheReadReported: currentTurnCacheReadReported }
                  : {}),
              });
              turnInputCacheStats.push(turnInputCache);
              emit({
                ...nextBase(),
                type: 'turn_end',
                turnIndex,
                toolResultCount: event.toolResults.length,
                ...(stopReason !== undefined ? { stopReason } : {}),
                ...(turnUsage !== undefined ? { usage: turnUsage } : {}),
                inputCache: cloneTurnInputCacheStats(turnInputCache),
              });
              break;
            }
            case 'agent_end': {
              emit({
                ...nextBase(),
                type: 'agent_end',
                willRetry: event.willRetry,
                messageCount: event.messages.length,
              });
              break;
            }
            case 'agent_settled': {
              if (!runControl.settled) {
                runControl.settled = true;
                settledAborted = event.aborted;
                emit({
                  ...nextBase(),
                  type: 'session_settled',
                  aborted: event.aborted,
                });
              }
              break;
            }
            default:
              break;
          }
        });

        onAbortSignal = () => {
          externalAborted = true;
          runControl.abortRequested = true;
          void session.abort().catch(() => {
            // Abort errors are surfaced via session outcome rather than unhandled rejections.
          });
        };
        promptOptions?.signal?.addEventListener('abort', onAbortSignal, { once: true });

        sessionRunStarted = true;
        try {
          await session.prompt(input, { expandPromptTemplates: false });
        } catch (error) {
          promptThrownError = formatErrorMessage(error);
        } finally {
          await session.waitForIdle();
          if (onAbortSignal) {
            promptOptions?.signal?.removeEventListener('abort', onAbortSignal);
            onAbortSignal = undefined;
          }
          if (unsubscribe) {
            unsubscribe();
            unsubscribe = undefined;
          }
        }

        const stopReason = lastAssistantMessage?.stopReason;
        const assistantError = lastAssistantMessage?.errorMessage;
        const isAborted =
          externalAborted ||
          settledAborted ||
          runControl.abortRequested ||
          runControl.disposedWhileActive ||
          stopReason === 'aborted';
        const errorMessage = promptThrownError ?? assistantError;

        if (!runControl.settled && session.isIdle) {
          runControl.settled = true;
          emit({
            ...nextBase(),
            type: 'session_settled',
            aborted: isAborted,
          });
        }

        let outcome: EngineRunOutcome;
        if (isAborted) {
          outcome = 'aborted';
        } else if (promptThrownError !== undefined || stopReason === 'error') {
          outcome = 'failed';
        } else {
          outcome = 'completed';
        }

        // Only reflect the final turn's output; never fall back to earlier turns' preamble text
        // when the final turn returned empty text or failed.
        const finalText =
          outcome === 'failed'
            ? ''
            : lastAssistantMessage !== undefined
              ? extractTextFromAssistantMessage(lastAssistantMessage)
              : currentTurnStreamedText;
        const durationMs = performance.now() - startedAt;
        const usage: Usage | undefined =
          aggregatedUsage !== undefined ? cloneUsage(aggregatedUsage) : undefined;
        const inputCache = cloneRunInputCacheStats(
          summarizeRunInputCacheStats(turnInputCacheStats)
        );
        const isSettled = runControl.settled && session.isIdle;

        emit({
          ...nextBase(),
          type: 'run_end',
          outcome,
          settled: isSettled,
          durationMs,
          ...(errorMessage !== undefined ? { errorMessage } : {}),
        });

        return {
          sessionId: session.sessionId,
          runId,
          outcome,
          settled: isSettled,
          text: finalText,
          streamedText,
          toolCalls,
          events,
          inputCache,
          durationMs,
          ...(stopReason !== undefined ? { stopReason } : {}),
          ...(errorMessage !== undefined ? { errorMessage } : {}),
          ...(usage !== undefined ? { usage } : {}),
        };
      } finally {
        activeTransientContext = undefined;
        currentTurnSawRawUsage = false;
        currentTurnCacheReadReported = undefined;
        if (sessionRunStarted && !session.isIdle) {
          try {
            await session.waitForIdle();
          } catch {
            // Ensure activeRun is always released even if waitForIdle rejects during cleanup.
          }
        }
        if (onAbortSignal) {
          promptOptions?.signal?.removeEventListener('abort', onAbortSignal);
        }
        if (unsubscribe) {
          unsubscribe();
        }
        if (activeRun === runControl) {
          activeRun = undefined;
        }
      }
    },
    async abort(): Promise<void> {
      if (disposed) {
        return;
      }
      if (activeRun && !activeRun.settled) {
        activeRun.abortRequested = true;
      }
      await session.abort();
    },
    getMessages(): readonly AgentMessage[] {
      return projectSystemMessageCwd(cloneValue(session.messages), explicitCwd);
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      activeTransientContext = undefined;
      currentTurnSawRawUsage = false;
      currentTurnCacheReadReported = undefined;
      remainingActiveTools.clear();
      if (activeRun && !activeRun.settled) {
        activeRun.disposedWhileActive = true;
      }
      // Mark any active Pi SDK run as abort-requested before disconnecting listeners so
      // its post-run loop exits immediately and resolves waitForIdle().
      void session.abort().catch(() => {
        // Dispose must succeed even if abort rejects.
      });
      session.dispose();
    },
  };
}
