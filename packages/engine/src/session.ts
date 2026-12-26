import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { AgentMessage, StreamFn } from '@earendil-works/pi-agent-core';
import {
  type AssistantMessage,
  InMemoryCredentialStore,
  type StopReason,
  type Usage,
} from '@earendil-works/pi-ai';
import {
  type AgentSessionEvent,
  type CompactionResult,
  calculateContextTokens,
  createAgentSession,
  DEFAULT_COMPACTION_SETTINGS,
  ModelRuntime,
  compact as piCompact,
  type SessionBeforeCompactEvent,
  type SessionEntry,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import {
  cloneRunInputCacheStats,
  cloneTurnInputCacheStats,
  computeTurnInputCacheStats,
  inspectProviderStreamUsage,
  summarizeRunInputCacheStats,
  type TurnInputCacheStats,
} from './inputCache.js';
import { createMagpieRegistration } from './magpie.js';
import {
  collectAssistantEntryIdsAfterLeaf,
  createConfiguredSessionManager,
} from './persistence.js';
import { HeadlessResourceLoader } from './resourceLoader.js';
import {
  formatTransientContext,
  INTERNAL_CONTINUATION_CUSTOM_TYPE,
  INTERNAL_CONTINUATION_SIGNAL,
  TRANSIENT_CONTEXT_CUSTOM_TYPE,
} from './transientContext.js';
import type {
  CompactionOutcome,
  CompactionReason,
  CompactionSummaryRecord,
  ContextUsageSource,
  CreateEngineSessionOptions,
  EngineCompactionConfig,
  EngineCompactOptions,
  EngineCompactResult,
  EngineContextUsage,
  EngineEvent,
  EngineInternalContinuationOptions,
  EngineInternalTriggerDescriptor,
  EnginePromptOptions,
  EngineRunOutcome,
  EngineRunResult,
  EngineSession,
  EngineSessionPersistenceInfo,
  EngineStartupMetrics,
  ObservedToolCall,
  ResolvedCompactionConfig,
  SessionCumulativeUsage,
} from './types.js';

export type PiCompactionPreparation = SessionBeforeCompactEvent['preparation'];

/**
 * Package-internal fail-closed compaction guard used by Execution Host.
 * Intentionally NOT re-exported from the public package entrypoint so raw Pi session objects
 * and arbitrary extension hooks are never exposed to callers.
 */
export interface InternalCompactionGuard {
  readonly sanitizePreparation: (
    preparation: PiCompactionPreparation,
    branchEntries: readonly SessionEntry[]
  ) => PiCompactionPreparation;
  readonly sanitizeResult: (
    result: CompactionResult,
    branchEntries: readonly SessionEntry[]
  ) => CompactionResult;
  readonly sanitizeErrorMessage: (message: string) => string;
}

export interface InternalToolResultGuard {
  readonly sanitizeToolResultMessage: (message: AgentMessage) => AgentMessage | undefined;
}

export interface InternalEngineSessionOptions {
  readonly compactionGuard?: InternalCompactionGuard;
  readonly toolResultGuard?: InternalToolResultGuard;
}

/**
 * Resolves effective Pi compaction settings with small-window adaptation.
 *
 * - Default `enabled` is `false` (preserves Stage 2.2 behavior when compaction is not configured).
 * - On standard windows (e.g. 128k), omitted `reserveTokens` / `keepRecentTokens` match Pi's
 *   defaults (`16384` / `20000`).
 * - On small windows where Pi's defaults would make `contextWindow - reserveTokens <= 0` or
 *   prevent cut-point selection, scales reserve (~25% of window) and keepRecent (~35% of active
 *   budget) automatically so both threshold and overflow compaction remain functional.
 *
 * @deprecated Compatibility/diagnostic export; callers should pass `compaction` to
 * `createEngineSession` or `createExecutionHostSession`.
 */
export function resolveEffectiveCompactionSettings(
  contextWindow: number,
  config?: EngineCompactionConfig
): ResolvedCompactionConfig {
  const enabled = config?.enabled ?? false;
  if (
    config?.reserveTokens !== undefined &&
    (!Number.isSafeInteger(config.reserveTokens) || config.reserveTokens < 0)
  ) {
    throw new Error(
      `Invalid compaction.reserveTokens "${String(config.reserveTokens)}": expected a non-negative safe integer.`
    );
  }
  if (
    config?.keepRecentTokens !== undefined &&
    (!Number.isSafeInteger(config.keepRecentTokens) || config.keepRecentTokens < 0)
  ) {
    throw new Error(
      `Invalid compaction.keepRecentTokens "${String(config.keepRecentTokens)}": expected a non-negative safe integer.`
    );
  }

  const safeWindow =
    Number.isFinite(contextWindow) && contextWindow > 0 ? Math.floor(contextWindow) : 1;
  const adaptiveReserveCap = Math.max(0, Math.min(safeWindow - 1, Math.floor(safeWindow * 0.25)));

  let reserveTokens: number;
  if (config?.reserveTokens !== undefined) {
    reserveTokens = config.reserveTokens < safeWindow ? config.reserveTokens : adaptiveReserveCap;
  } else {
    reserveTokens = Math.min(DEFAULT_COMPACTION_SETTINGS.reserveTokens, adaptiveReserveCap);
  }

  const activeBudget = Math.max(1, safeWindow - reserveTokens);
  const adaptiveKeepRecentCap = Math.max(1, Math.floor(activeBudget * 0.35));

  let keepRecentTokens: number;
  if (config?.keepRecentTokens !== undefined) {
    keepRecentTokens =
      config.keepRecentTokens < safeWindow ? config.keepRecentTokens : adaptiveKeepRecentCap;
  } else {
    keepRecentTokens = Math.min(
      DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
      adaptiveKeepRecentCap
    );
  }

  return {
    enabled,
    reserveTokens,
    keepRecentTokens,
    thresholdTokens: Math.max(0, safeWindow - reserveTokens),
  };
}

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

function isReadableAssistantMessage(message: AgentMessage): boolean {
  if (!isAssistantMessage(message) || !Array.isArray(message.content)) {
    return false;
  }
  return message.content.some(
    (block) =>
      block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0
  );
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
  if (value instanceof Set) {
    const copy = new Set<unknown>();
    seen.set(value, copy);
    for (const item of value) {
      copy.add(fallbackClone(item, seen));
    }
    return copy as T;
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
    case 'compaction_end':
      return {
        ...event,
        ...(event.usage !== undefined ? { usage: cloneUsage(event.usage) } : {}),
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

interface ActiveCompactionControl {
  settled: boolean;
  abortRequested: boolean;
  disposedWhileActive: boolean;
}

type RunTrigger =
  | { readonly kind: 'user'; readonly input: string }
  | {
      readonly kind: 'internal_continuation';
      readonly trigger?: EngineInternalTriggerDescriptor;
    };

interface ActiveTransientContext {
  readonly text: string;
  readonly runStartedAtMs: number;
  readonly timestamp: number;
  readonly triggerKind: RunTrigger['kind'];
  readonly expectedCustomType?: string;
  triggerMessageRef?: AgentMessage;
  triggerMessageTimestamp?: number;
}

interface PendingGuardFailure {
  readonly reason: CompactionReason;
  readonly message: string;
}

function matchesTriggerMessage(
  message: AgentMessage,
  triggerKind: RunTrigger['kind'],
  expectedCustomType?: string
): boolean {
  if (triggerKind === 'user') {
    return message.role === 'user';
  }
  return (
    message.role === 'custom' &&
    'customType' in message &&
    message.customType === (expectedCustomType ?? INTERNAL_CONTINUATION_CUSTOM_TYPE)
  );
}

/**
 * Computes the safe insertion index for the current run's transient context inside Pi's
 * transient request view:
 * 1. Immediately BEFORE this run's trigger message (`user` or internal continuation `custom`)
 *    when present (normal turns, tool backfill, pre-prompt compaction, and non-split-turn
 *    overflow compaction).
 * 2. Immediately AFTER the latest `compactionSummary` (and BEFORE any kept assistant/toolResult
 *    messages) when split-turn compaction has folded this run's original trigger message into
 *    the summary — ensuring transient context stays bound to this run and NEVER lands after
 *    the final `toolResult` masquerading as a new user message.
 */
function findTransientContextInsertIndex(
  visible: readonly AgentMessage[],
  ctx: ActiveTransientContext
): number {
  if (ctx.triggerMessageRef !== undefined) {
    for (let i = visible.length - 1; i >= 0; i -= 1) {
      if (visible[i] === ctx.triggerMessageRef) {
        return i;
      }
    }
  }

  if (ctx.triggerMessageTimestamp !== undefined) {
    for (let i = visible.length - 1; i >= 0; i -= 1) {
      const msg = visible[i];
      if (
        msg &&
        matchesTriggerMessage(msg, ctx.triggerKind, ctx.expectedCustomType) &&
        msg.timestamp === ctx.triggerMessageTimestamp
      ) {
        return i;
      }
    }
  }

  for (let i = visible.length - 1; i >= 0; i -= 1) {
    const msg = visible[i];
    if (
      msg &&
      matchesTriggerMessage(msg, ctx.triggerKind, ctx.expectedCustomType) &&
      msg.timestamp >= ctx.runStartedAtMs
    ) {
      return i;
    }
  }

  for (let i = visible.length - 1; i >= 0; i -= 1) {
    const msg = visible[i];
    if (msg && msg.role === 'compactionSummary') {
      return i + 1;
    }
  }

  let firstNonSystem = 0;
  while (firstNonSystem < visible.length && visible[firstNonSystem]?.role === 'system') {
    firstNonSystem += 1;
  }
  return firstNonSystem;
}

const DEFAULT_VIRTUAL_CWD = '/virtual/mini-butty';
const DEFAULT_VIRTUAL_AGENT_DIR = '/virtual/mini-butty-agent';

export function normalizeExplicitCwd(cwd: string | undefined): string | undefined {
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
export function projectSystemMessageCwd(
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
  return createEngineSessionInternal(options);
}

/** Package-internal factory allowing Execution Host to attach its fail-closed compaction guard. */
export async function createEngineSessionInternal(
  options: CreateEngineSessionOptions,
  internalOptions?: InternalEngineSessionOptions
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

  const effectiveCompaction = resolveEffectiveCompactionSettings(
    resolvedModel.contextWindow,
    options.compaction
  );

  const settingsManager = SettingsManager.inMemory({
    defaultProvider: registration.providerId,
    defaultModel: registration.modelId,
    defaultThinkingLevel: 'off',
    compaction: {
      enabled: effectiveCompaction.enabled,
      reserveTokens: effectiveCompaction.reserveTokens,
      keepRecentTokens: effectiveCompaction.keepRecentTokens,
    },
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

  const compactionGuard = internalOptions?.compactionGuard;
  const toolResultGuard = internalOptions?.toolResultGuard;
  const compactionStreamFn: StreamFn = (model, context, streamOptions) =>
    modelRuntime.streamSimple(model, context, {
      ...streamOptions,
      timeoutMs: registration.timeoutMs,
      maxRetries: 0,
      maxRetryDelayMs: 0,
    });

  let disposed = false;
  let activeRun: ActiveRunControl | undefined;
  let activeCompaction: ActiveCompactionControl | undefined;
  let activeTransientContext: ActiveTransientContext | undefined;
  let inMainTurn = false;
  let inCompaction = false;
  let currentTurnSawRawUsage = false;
  let currentTurnCacheReadReported: boolean | undefined;
  let pendingGuardFailure: PendingGuardFailure | undefined;

  const sessionManager = createConfiguredSessionManager(cwd, sessionId, options.persistence);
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
        const insertAt = findTransientContextInsertIndex(visible, activeTransientContext);
        const transientMessage: AgentMessage = {
          role: 'custom',
          customType: TRANSIENT_CONTEXT_CUSTOM_TYPE,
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
        // Never allow compaction summarization streams to pollute main-turn inputCache telemetry.
        if (!inMainTurn || inCompaction) {
          return;
        }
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
      ...(compactionGuard
        ? {
            async onSessionBeforeCompact(event) {
              // Fail-closed: NEVER let an exception escape to Pi's ExtensionRunner.emit(),
              // which catches errors and returns undefined — silently falling back to Pi's
              // unredacted _runDefaultCompaction(). Always catch and return { cancel: true }.
              try {
                if (event.signal.aborted || disposed) {
                  return { cancel: true };
                }
                const clonedPrep = cloneValue(event.preparation);
                const sanitizedPrep = compactionGuard.sanitizePreparation(
                  clonedPrep,
                  event.branchEntries
                );
                if (event.signal.aborted || disposed) {
                  return { cancel: true };
                }
                const rawResult = await piCompact(
                  sanitizedPrep,
                  resolvedModel,
                  undefined,
                  undefined,
                  event.customInstructions,
                  event.signal,
                  'off',
                  compactionStreamFn,
                  undefined,
                  settingsManager.getRetrySettings(),
                  undefined,
                  undefined
                );
                if (event.signal.aborted || disposed) {
                  return { cancel: true };
                }
                const sanitizedResult = compactionGuard.sanitizeResult(
                  rawResult,
                  event.branchEntries
                );
                const meaningfulSummary =
                  typeof sanitizedResult.summary === 'string'
                    ? sanitizedResult.summary
                        .replace(/^No prior history\.$/gm, '')
                        .replace(/\*\*Turn Context \(split turn\):\*\*/g, '')
                        .replace(/^---$/gm, '')
                        .trim()
                    : '';
                if (meaningfulSummary.length === 0) {
                  throw new Error('Compaction produced an empty summary.');
                }
                return { compaction: sanitizedResult };
              } catch (error) {
                if (event.signal.aborted || disposed) {
                  return { cancel: true };
                }
                pendingGuardFailure = {
                  reason: event.reason,
                  message: compactionGuard.sanitizeErrorMessage(formatErrorMessage(error)),
                };
                return { cancel: true };
              }
            },
          }
        : {}),
      ...(toolResultGuard
        ? {
            onMessageEnd(event) {
              if (event.message.role !== 'toolResult') {
                return undefined;
              }
              const replacement = toolResultGuard.sanitizeToolResultMessage(event.message);
              return replacement ? { message: replacement } : undefined;
            },
          }
        : {}),
    },
  });

  const customTools = options.customTools ? [...options.customTools] : [];
  const customToolNames = customTools.map((tool) => tool.name);
  const registeredCustomToolNames = new Set<string>(customToolNames);
  const activeCustomTools = new Set<string>(customToolNames);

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

  const sessionFile = sessionManager.getSessionFile();
  const persistenceInfo: EngineSessionPersistenceInfo = sessionManager.isPersisted()
    ? {
        mode: 'persisted',
        sessionDir: sessionManager.getSessionDir(),
        ...(sessionFile !== undefined ? { sessionFile } : {}),
      }
    : { mode: 'memory' };

  const syncPiActiveTools = (): void => {
    const orderedActive = customToolNames.filter((name) => activeCustomTools.has(name));
    session.setActiveToolsByName(orderedActive);
  };

  const executeRun = async (
    trigger: RunTrigger,
    promptOptions?: EnginePromptOptions
  ): Promise<EngineRunResult> => {
    if (disposed) {
      throw new Error(`EngineSession "${session.sessionId}" has already been disposed.`);
    }
    if (activeRun || activeCompaction) {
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
      const customTrigger = trigger.kind === 'internal_continuation' ? trigger.trigger : undefined;
      const expectedCustomType = customTrigger?.customType ?? INTERNAL_CONTINUATION_CUSTOM_TYPE;
      const internalSignalText = customTrigger?.content ?? INTERNAL_CONTINUATION_SIGNAL;
      const internalDetails = customTrigger?.details ?? {
        origin: 'host_internal_continuation',
        version: 1,
      };

      emit({
        ...nextBase(),
        type: 'run_start',
        inputLength: trigger.kind === 'user' ? trigger.input.length : internalSignalText.length,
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
          assistantEntryIds: [],
          entryAssociation: 'none',
          durationMs,
        };
      }

      const preRunLeafId = sessionManager.getLeafId();

      const formattedTransient = formatTransientContext(promptOptions?.transientContext);
      const runStartedAtMs = Date.now();
      if (formattedTransient !== undefined) {
        activeTransientContext = {
          text: formattedTransient,
          runStartedAtMs,
          timestamp: runStartedAtMs,
          triggerKind: trigger.kind,
          ...(trigger.kind === 'internal_continuation' ? { expectedCustomType } : {}),
        };
      }

      let turnIndex = 0;
      let streamedText = '';
      let currentTurnStreamedText = '';
      let lastAssistantMessage: AssistantMessage | undefined;
      let aggregatedUsage: Usage | undefined;
      let aggregatedCompactionUsage: Usage | undefined;
      let settledAborted = false;
      let externalAborted = false;
      let promptThrownError: string | undefined;
      let openCompactionReason: CompactionReason | undefined;
      const turnInputCacheStats: TurnInputCacheStats[] = [];
      const runCompactions: CompactionSummaryRecord[] = [];

      const pendingTools = new Map<string, { toolName: string; args: unknown }>();
      const toolCalls: ObservedToolCall[] = [];

      unsubscribe = session.subscribe((event: AgentSessionEvent) => {
        switch (event.type) {
          case 'message_start': {
            if (
              activeTransientContext &&
              activeTransientContext.triggerMessageRef === undefined &&
              matchesTriggerMessage(
                event.message,
                activeTransientContext.triggerKind,
                activeTransientContext.expectedCustomType
              )
            ) {
              activeTransientContext.triggerMessageRef = event.message;
              activeTransientContext.triggerMessageTimestamp = event.message.timestamp;
            }
            break;
          }
          case 'turn_start': {
            turnIndex += 1;
            inMainTurn = true;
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
            inMainTurn = false;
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
          case 'compaction_start': {
            inCompaction = true;
            openCompactionReason = event.reason;
            pendingGuardFailure = undefined;
            emit({
              ...nextBase(),
              type: 'compaction_start',
              reason: event.reason,
            });
            break;
          }
          case 'compaction_end': {
            inCompaction = false;
            openCompactionReason = undefined;
            const guardFailure = pendingGuardFailure;
            pendingGuardFailure = undefined;
            const genuinelyAborted =
              externalAborted || runControl.abortRequested || runControl.disposedWhileActive;
            const effectiveAborted = guardFailure ? genuinelyAborted : event.aborted;
            const rawErrorMessage =
              guardFailure && !genuinelyAborted ? guardFailure.message : event.errorMessage;
            const safeErrorMessage =
              rawErrorMessage !== undefined
                ? compactionGuard
                  ? compactionGuard.sanitizeErrorMessage(rawErrorMessage)
                  : rawErrorMessage
                : undefined;
            const compactionOutcome: CompactionOutcome = effectiveAborted
              ? 'aborted'
              : event.result !== undefined && safeErrorMessage === undefined
                ? 'completed'
                : 'failed';
            const summaryUsage =
              event.result?.usage && isReportedUsage(event.result.usage)
                ? cloneUsage(event.result.usage)
                : undefined;
            if (summaryUsage) {
              aggregatedCompactionUsage = mergeUsage(aggregatedCompactionUsage, summaryUsage);
            }
            const record: CompactionSummaryRecord = {
              reason: event.reason,
              outcome: compactionOutcome,
              aborted: effectiveAborted,
              willRetry: event.willRetry,
              ...(event.result?.tokensBefore !== undefined
                ? { tokensBefore: event.result.tokensBefore }
                : {}),
              ...(event.result?.estimatedTokensAfter !== undefined
                ? { estimatedTokensAfter: event.result.estimatedTokensAfter }
                : {}),
              ...(summaryUsage !== undefined ? { usage: cloneUsage(summaryUsage) } : {}),
              ...(safeErrorMessage !== undefined ? { errorMessage: safeErrorMessage } : {}),
            };
            runCompactions.push(record);
            emit({
              ...nextBase(),
              type: 'compaction_end',
              reason: event.reason,
              outcome: compactionOutcome,
              aborted: effectiveAborted,
              willRetry: event.willRetry,
              ...(record.tokensBefore !== undefined ? { tokensBefore: record.tokensBefore } : {}),
              ...(record.estimatedTokensAfter !== undefined
                ? { estimatedTokensAfter: record.estimatedTokensAfter }
                : {}),
              ...(summaryUsage !== undefined ? { usage: summaryUsage } : {}),
              ...(safeErrorMessage !== undefined ? { errorMessage: safeErrorMessage } : {}),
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
        if (trigger.kind === 'user') {
          await session.prompt(trigger.input, { expandPromptTemplates: false });
        } else {
          await session.sendCustomMessage(
            {
              customType: expectedCustomType,
              content: internalSignalText,
              display: false,
              details: internalDetails,
            },
            { triggerTurn: true }
          );
        }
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

      // If dispose() cleared Pi's listeners mid-compaction, close the open compaction event cleanly.
      if (openCompactionReason !== undefined) {
        const closingReason = openCompactionReason;
        openCompactionReason = undefined;
        inCompaction = false;
        const record: CompactionSummaryRecord = {
          reason: closingReason,
          outcome: 'aborted',
          aborted: true,
          willRetry: false,
        };
        runCompactions.push(record);
        emit({
          ...nextBase(),
          type: 'compaction_end',
          reason: closingReason,
          outcome: 'aborted',
          aborted: true,
          willRetry: false,
        });
      }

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
      const compactionUsage: Usage | undefined =
        aggregatedCompactionUsage !== undefined ? cloneUsage(aggregatedCompactionUsage) : undefined;
      const inputCache = cloneRunInputCacheStats(summarizeRunInputCacheStats(turnInputCacheStats));
      const isSettled = runControl.settled && session.isIdle;
      const { assistantEntryIds, entryAssociation } = collectAssistantEntryIdsAfterLeaf({
        branch: sessionManager.getBranch(),
        preRunLeafId,
        isReadableAssistantMessage,
      });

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
        assistantEntryIds,
        entryAssociation,
        durationMs,
        ...(stopReason !== undefined ? { stopReason } : {}),
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(runCompactions.length > 0 ? { compactions: runCompactions } : {}),
        ...(compactionUsage !== undefined ? { compactionUsage } : {}),
      };
    } finally {
      activeTransientContext = undefined;
      inMainTurn = false;
      inCompaction = false;
      pendingGuardFailure = undefined;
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
  };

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
    get persistenceInfo(): EngineSessionPersistenceInfo {
      return { ...persistenceInfo };
    },
    get isIdle(): boolean {
      return session.isIdle;
    },
    setActiveTools(toolNames: readonly string[]): readonly string[] {
      if (disposed) {
        return [];
      }
      const nextActive = new Set<string>();
      for (const name of toolNames) {
        if (registeredCustomToolNames.has(name)) {
          nextActive.add(name);
        }
      }
      const unchanged =
        nextActive.size === activeCustomTools.size &&
        [...nextActive].every((name) => activeCustomTools.has(name));
      if (!unchanged) {
        activeCustomTools.clear();
        for (const name of nextActive) {
          activeCustomTools.add(name);
        }
        syncPiActiveTools();
      }
      return session.getActiveToolNames();
    },
    deactivateTool(toolName: string): boolean {
      if (disposed || !activeCustomTools.has(toolName)) {
        return false;
      }
      activeCustomTools.delete(toolName);
      syncPiActiveTools();
      return true;
    },
    deactivateAllTools(): void {
      if (disposed || activeCustomTools.size === 0) {
        return;
      }
      activeCustomTools.clear();
      session.setActiveToolsByName([]);
    },
    prompt(input: string, promptOptions?: EnginePromptOptions): Promise<EngineRunResult> {
      return executeRun({ kind: 'user', input }, promptOptions);
    },
    continueInternal(options?: EngineInternalContinuationOptions): Promise<EngineRunResult> {
      if (options?.trigger !== undefined) {
        const { customType, content } = options.trigger;
        if (
          typeof customType !== 'string' ||
          customType.includes('\0') ||
          customType.trim().length === 0
        ) {
          throw new Error('trigger.customType must be a non-empty string without NUL bytes.');
        }
        if (typeof content !== 'string' || content.includes('\0') || content.trim().length === 0) {
          throw new Error('trigger.content must be a non-empty string without NUL bytes.');
        }
      }
      return executeRun(
        {
          kind: 'internal_continuation',
          ...(options?.trigger !== undefined ? { trigger: options.trigger } : {}),
        },
        options
      );
    },
    async compact(compactOptions?: EngineCompactOptions): Promise<EngineCompactResult> {
      if (disposed) {
        throw new Error(`EngineSession "${session.sessionId}" has already been disposed.`);
      }
      if (activeRun || activeCompaction) {
        throw new Error(
          `EngineSession "${session.sessionId}" already has an active run or compaction in progress.`
        );
      }

      const compactControl: ActiveCompactionControl = {
        settled: false,
        abortRequested: false,
        disposedWhileActive: false,
      };
      activeCompaction = compactControl;
      const runId = (compactOptions?.runId ?? randomUUID()).trim() || randomUUID();
      const startedAt = performance.now();
      const events: EngineEvent[] = [];
      let seq = 0;

      const emit = (event: EngineEvent): void => {
        events.push(event);
        if (compactOptions?.onEvent) {
          notifyObserver(compactOptions.onEvent, cloneEventForObserver(event));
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
      let started = false;

      try {
        if (
          compactOptions?.signal?.aborted ||
          compactControl.abortRequested ||
          compactControl.disposedWhileActive
        ) {
          compactControl.settled = true;
          return {
            sessionId: session.sessionId,
            runId,
            reason: 'manual',
            outcome: 'aborted',
            settled: true,
            compacted: false,
            events,
            durationMs: performance.now() - startedAt,
          };
        }

        let externalAborted = false;
        let sawCompactionStart = false;
        let sawCompactionEnd = false;
        let compactionResult: CompactionResult | undefined;
        let thrownErrorMessage: string | undefined;
        let capturedGuardFailure: PendingGuardFailure | undefined;

        unsubscribe = session.subscribe((event: AgentSessionEvent) => {
          if (event.type === 'compaction_start') {
            inCompaction = true;
            sawCompactionStart = true;
            pendingGuardFailure = undefined;
            emit({
              ...nextBase(),
              type: 'compaction_start',
              reason: event.reason,
            });
            return;
          }
          if (event.type === 'compaction_end') {
            inCompaction = false;
            sawCompactionEnd = true;
            const guardFailure = pendingGuardFailure;
            pendingGuardFailure = undefined;
            if (guardFailure) {
              capturedGuardFailure = guardFailure;
            }
            const genuinelyAborted =
              externalAborted ||
              compactControl.abortRequested ||
              compactControl.disposedWhileActive;
            const effectiveAborted = guardFailure ? genuinelyAborted : event.aborted;
            const rawErrorMessage =
              guardFailure && !genuinelyAborted ? guardFailure.message : event.errorMessage;
            const safeErrorMessage =
              rawErrorMessage !== undefined
                ? compactionGuard
                  ? compactionGuard.sanitizeErrorMessage(rawErrorMessage)
                  : rawErrorMessage
                : undefined;
            const outcome: CompactionOutcome = effectiveAborted
              ? 'aborted'
              : event.result !== undefined && safeErrorMessage === undefined
                ? 'completed'
                : 'failed';
            const summaryUsage =
              event.result?.usage && isReportedUsage(event.result.usage)
                ? cloneUsage(event.result.usage)
                : undefined;
            emit({
              ...nextBase(),
              type: 'compaction_end',
              reason: event.reason,
              outcome,
              aborted: effectiveAborted,
              willRetry: false,
              ...(event.result?.tokensBefore !== undefined
                ? { tokensBefore: event.result.tokensBefore }
                : {}),
              ...(event.result?.estimatedTokensAfter !== undefined
                ? { estimatedTokensAfter: event.result.estimatedTokensAfter }
                : {}),
              ...(summaryUsage !== undefined ? { usage: summaryUsage } : {}),
              ...(safeErrorMessage !== undefined ? { errorMessage: safeErrorMessage } : {}),
            });
          }
        });

        onAbortSignal = () => {
          externalAborted = true;
          compactControl.abortRequested = true;
          session.abortCompaction();
        };
        compactOptions?.signal?.addEventListener('abort', onAbortSignal, { once: true });

        started = true;
        try {
          compactionResult = await session.compact(compactOptions?.customInstructions);
        } catch (error) {
          thrownErrorMessage = formatErrorMessage(error);
        } finally {
          await session.waitForIdle();
          if (onAbortSignal) {
            compactOptions?.signal?.removeEventListener('abort', onAbortSignal);
            onAbortSignal = undefined;
          }
          if (unsubscribe) {
            unsubscribe();
            unsubscribe = undefined;
          }
        }

        if (pendingGuardFailure) {
          capturedGuardFailure = pendingGuardFailure;
          pendingGuardFailure = undefined;
        }

        const genuinelyAborted =
          externalAborted || compactControl.abortRequested || compactControl.disposedWhileActive;
        const guardFailure = !genuinelyAborted ? capturedGuardFailure : undefined;
        const isAborted =
          genuinelyAborted ||
          (!guardFailure &&
            compactionResult === undefined &&
            thrownErrorMessage === 'Compaction cancelled');

        const rawError = guardFailure?.message ?? (!isAborted ? thrownErrorMessage : undefined);
        const safeErrorMessage =
          rawError !== undefined
            ? compactionGuard
              ? compactionGuard.sanitizeErrorMessage(rawError)
              : rawError
            : undefined;

        if (sawCompactionStart && !sawCompactionEnd) {
          emit({
            ...nextBase(),
            type: 'compaction_end',
            reason: 'manual',
            outcome: isAborted ? 'aborted' : 'failed',
            aborted: isAborted,
            willRetry: false,
            ...(safeErrorMessage !== undefined ? { errorMessage: safeErrorMessage } : {}),
          });
        }

        const outcome: CompactionOutcome = isAborted
          ? 'aborted'
          : compactionResult !== undefined && safeErrorMessage === undefined
            ? 'completed'
            : 'failed';
        const settled = session.isIdle;
        compactControl.settled = settled;
        const summaryUsage =
          compactionResult?.usage && isReportedUsage(compactionResult.usage)
            ? cloneUsage(compactionResult.usage)
            : undefined;

        return {
          sessionId: session.sessionId,
          runId,
          reason: 'manual',
          outcome,
          settled,
          compacted: outcome === 'completed' && compactionResult !== undefined,
          ...(compactionResult !== undefined
            ? {
                summary: compactionResult.summary,
                firstKeptEntryId: compactionResult.firstKeptEntryId,
                tokensBefore: compactionResult.tokensBefore,
                ...(compactionResult.estimatedTokensAfter !== undefined
                  ? { estimatedTokensAfter: compactionResult.estimatedTokensAfter }
                  : {}),
              }
            : {}),
          ...(summaryUsage !== undefined ? { usage: summaryUsage } : {}),
          ...(safeErrorMessage !== undefined ? { errorMessage: safeErrorMessage } : {}),
          events,
          durationMs: performance.now() - startedAt,
        };
      } finally {
        inCompaction = false;
        pendingGuardFailure = undefined;
        if (started && !session.isIdle) {
          try {
            await session.waitForIdle();
          } catch {
            // Ensure activeCompaction lock is always released.
          }
        }
        if (onAbortSignal) {
          compactOptions?.signal?.removeEventListener('abort', onAbortSignal);
        }
        if (unsubscribe) {
          unsubscribe();
        }
        if (activeCompaction === compactControl) {
          activeCompaction = undefined;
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
      if (activeCompaction && !activeCompaction.settled) {
        activeCompaction.abortRequested = true;
      }
      session.abortCompaction();
      await session.abort();
    },
    getContextUsage(): EngineContextUsage {
      const stats = session.getSessionStats();
      const rawUsage = session.getContextUsage();
      const contextWindow = rawUsage?.contextWindow ?? resolvedModel.contextWindow;

      let compactionInput = 0;
      let compactionOutput = 0;
      let compactionTotalTokens = 0;
      for (const entry of sessionManager.getEntries()) {
        if (entry.type === 'compaction' && entry.usage) {
          compactionInput += entry.usage.input;
          compactionOutput += entry.usage.output;
          compactionTotalTokens += calculateContextTokens(entry.usage);
        }
      }

      const cumulativeUsage: SessionCumulativeUsage = {
        totalTokens: stats.tokens.total,
        input: stats.tokens.input,
        output: stats.tokens.output,
        cacheRead: stats.tokens.cacheRead,
        cacheWrite: stats.tokens.cacheWrite,
        costTotal: stats.cost,
        compactionTotalTokens,
        compactionInput,
        compactionOutput,
      };

      const compactionSettings = settingsManager.getCompactionSettings(resolvedModel);
      const compactionThresholdTokens = compactionSettings.enabled
        ? Math.max(0, contextWindow - compactionSettings.reserveTokens)
        : null;

      const messages = session.messages;
      const hasConversationMessages = countNonSystemMessages(messages) > 0;
      if (
        !rawUsage ||
        rawUsage.tokens === null ||
        rawUsage.percent === null ||
        contextWindow <= 0 ||
        !hasConversationMessages
      ) {
        return {
          source: 'unknown',
          tokens: null,
          contextWindow,
          remainingTokens: null,
          percent: null,
          ratio: null,
          compactionThresholdTokens,
          remainingBeforeCompactionTokens: null,
          cumulativeUsage,
        };
      }

      let source: ContextUsageSource = 'estimated';
      let lastNonSystem: AgentMessage | undefined;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const msg = messages[i];
        if (msg && msg.role !== 'system') {
          lastNonSystem = msg;
          break;
        }
      }
      if (
        lastNonSystem &&
        isAssistantMessage(lastNonSystem) &&
        lastNonSystem.stopReason !== 'aborted' &&
        lastNonSystem.stopReason !== 'error' &&
        lastNonSystem.usage &&
        calculateContextTokens(lastNonSystem.usage) > 0 &&
        calculateContextTokens(lastNonSystem.usage) === rawUsage.tokens
      ) {
        source = 'reported';
      }

      const tokens = rawUsage.tokens;
      const remainingTokens = Math.max(0, contextWindow - tokens);
      const ratio = tokens / contextWindow;
      const percent = rawUsage.percent;
      const remainingBeforeCompactionTokens =
        compactionThresholdTokens !== null ? Math.max(0, compactionThresholdTokens - tokens) : null;

      return {
        source,
        tokens,
        contextWindow,
        remainingTokens,
        percent,
        ratio,
        compactionThresholdTokens,
        remainingBeforeCompactionTokens,
        cumulativeUsage,
      };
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
      inMainTurn = false;
      inCompaction = false;
      pendingGuardFailure = undefined;
      currentTurnSawRawUsage = false;
      currentTurnCacheReadReported = undefined;
      activeCustomTools.clear();
      if (activeRun && !activeRun.settled) {
        activeRun.disposedWhileActive = true;
      }
      if (activeCompaction && !activeCompaction.settled) {
        activeCompaction.disposedWhileActive = true;
      }
      // Mark any active Pi SDK run or compaction as abort-requested before disconnecting listeners
      // so its post-run loop exits immediately and resolves waitForIdle().
      session.abortCompaction();
      void session.abort().catch(() => {
        // Dispose must succeed even if abort rejects.
      });
      session.dispose();
    },
  };
}
