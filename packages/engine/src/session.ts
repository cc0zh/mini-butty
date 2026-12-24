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
  const cwd = options.cwd ?? '/virtual/mini-butty';
  const virtualAgentDir = '/virtual/mini-butty-agent';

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

  const resolvedModel =
    modelRuntime.getModel(registration.providerId, registration.modelId) ??
    registration.fallbackModel;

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

  const sessionManager = SessionManager.inMemory(cwd, { id: sessionId });
  const resourceLoader = new HeadlessResourceLoader({
    ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
    ...(options.appendSystemPrompt !== undefined
      ? { appendSystemPrompt: options.appendSystemPrompt }
      : {}),
  });

  const customTools = options.customTools ? [...options.customTools] : [];
  const customToolNames = customTools.map((tool) => tool.name);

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
  let activeRun = false;

  return {
    get sessionId(): string {
      return session.sessionId;
    },
    get activeTools(): readonly string[] {
      return session.getActiveToolNames();
    },
    startupMetrics,
    get isIdle(): boolean {
      return session.isIdle;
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

      activeRun = true;
      const runId = (promptOptions?.runId ?? randomUUID()).trim() || randomUUID();
      const startedAt = performance.now();
      const events: EngineEvent[] = [];
      let seq = 0;

      const emit = (event: EngineEvent): void => {
        events.push(event);
        promptOptions?.onEvent?.(event);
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

        if (promptOptions?.signal?.aborted) {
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
            durationMs,
          };
        }

        let turnIndex = 0;
        let streamedText = '';
        let currentTurnStreamedText = '';
        let lastAssistantMessage: AssistantMessage | undefined;
        let settled = false;
        let settledAborted = false;
        let externalAborted = false;
        let promptThrownError: string | undefined;

        const pendingTools = new Map<string, { toolName: string; args: unknown }>();
        const toolCalls: ObservedToolCall[] = [];

        unsubscribe = session.subscribe((event: AgentSessionEvent) => {
          switch (event.type) {
            case 'turn_start': {
              turnIndex += 1;
              currentTurnStreamedText = '';
              lastAssistantMessage = undefined;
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
              pendingTools.set(event.toolCallId, {
                toolName: event.toolName,
                args: event.args,
              });
              emit({
                ...nextBase(),
                type: 'tool_call_start',
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                args: event.args,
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
              if (isAssistantMessage(event.message)) {
                lastAssistantMessage = event.message;
                stopReason = event.message.stopReason;
              }
              emit({
                ...nextBase(),
                type: 'turn_end',
                turnIndex,
                toolResultCount: event.toolResults.length,
                ...(stopReason !== undefined ? { stopReason } : {}),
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
              settled = true;
              settledAborted = event.aborted;
              emit({
                ...nextBase(),
                type: 'session_settled',
                aborted: event.aborted,
              });
              break;
            }
            default:
              break;
          }
        });

        onAbortSignal = () => {
          externalAborted = true;
          void session.abort();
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

        if (!settled && session.isIdle) {
          settled = true;
          emit({
            ...nextBase(),
            type: 'session_settled',
            aborted: externalAborted,
          });
        }

        const stopReason = lastAssistantMessage?.stopReason;
        const assistantError = lastAssistantMessage?.errorMessage;
        const isAborted = externalAborted || settledAborted || stopReason === 'aborted';
        const errorMessage = promptThrownError ?? assistantError;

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
        const usage: Usage | undefined = lastAssistantMessage?.usage;

        emit({
          ...nextBase(),
          type: 'run_end',
          outcome,
          settled: settled && session.isIdle,
          durationMs,
          ...(errorMessage !== undefined ? { errorMessage } : {}),
        });

        return {
          sessionId: session.sessionId,
          runId,
          outcome,
          settled: settled && session.isIdle,
          text: finalText,
          streamedText,
          toolCalls,
          events,
          durationMs,
          ...(stopReason !== undefined ? { stopReason } : {}),
          ...(errorMessage !== undefined ? { errorMessage } : {}),
          ...(usage !== undefined ? { usage } : {}),
        };
      } finally {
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
        activeRun = false;
      }
    },
    async abort(): Promise<void> {
      if (disposed) {
        return;
      }
      await session.abort();
    },
    getMessages(): readonly AgentMessage[] {
      return [...session.messages];
    },
    dispose(): void {
      if (disposed) {
        return;
      }
      disposed = true;
      session.dispose();
    },
  };
}
