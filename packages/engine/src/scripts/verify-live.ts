import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  CATALOG_LOOKUP_TOOL_NAME,
  createCatalogLookupTool,
  createEngineSession,
  DEFAULT_MAGPIE_API,
  type EngineRunOutcome,
  type EngineRunResult,
  formatInputCacheHitRate,
  loadMagpieConfigFromEnv,
  MAGPIE_ENV_VARS,
  type MagpieApi,
  type RunInputCacheStats,
} from '../index.js';

export type LiveVerificationStatus =
  'PASS' | 'FAIL' | 'FAILED' | 'ABORTED' | 'NOT_RUN_UNCONFIGURED';

export interface CheckEvaluation {
  readonly passed: boolean;
  readonly reasons: readonly string[];
}

export interface ToolRoundTripEvaluation extends CheckEvaluation {
  readonly pairedToolCallId?: string;
}

export interface RunLiveVerificationOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
}

export interface LiveVerificationReport {
  readonly status: LiveVerificationStatus;
  readonly liveGatewayVerified: boolean;
  readonly missingEnvVars?: readonly string[];
  readonly invalidEnvVars?: readonly string[];
  readonly note?: string;
  readonly reproduce?: {
    readonly powershell: string;
    readonly bash: string;
  };
  readonly target?: {
    readonly api: MagpieApi;
    readonly baseUrl: string;
    readonly modelId: string;
    readonly apiKey: '[REDACTED]';
    readonly explicitHeaderNames: readonly string[];
  };
  readonly sessionId?: string;
  readonly activeTools?: readonly string[];
  readonly startupMetrics?: {
    readonly discoveryMode: 'headless-in-memory';
    readonly modelRuntimeCreateMs: number;
    readonly sessionCreateMs: number;
    readonly totalCreateMs: number;
  };
  readonly streamCheck?: {
    readonly outcome: EngineRunOutcome;
    readonly settled: boolean;
    readonly stopReason?: string;
    readonly durationMs: number;
    readonly textDeltaCount: number;
    readonly textPreview: string;
    readonly errorMessage?: string;
    readonly usage?: unknown;
    readonly inputCache?: RunInputCacheStats;
    readonly inputCacheSummary?: string;
    readonly evaluation: CheckEvaluation;
  };
  readonly toolCheck?:
    | {
        readonly skipped: true;
        readonly reason: string;
      }
    | {
        readonly skipped: false;
        readonly outcome: EngineRunOutcome;
        readonly settled: boolean;
        readonly stopReason?: string;
        readonly durationMs: number;
        readonly turnCount: number;
        readonly pairedToolCallId?: string;
        readonly toolCalls: ReadonlyArray<{
          readonly toolCallId: string;
          readonly toolName: string;
          readonly isError: boolean;
        }>;
        readonly textPreview: string;
        readonly errorMessage?: string;
        readonly usage?: unknown;
        readonly inputCache?: RunInputCacheStats;
        readonly inputCacheSummary?: string;
        readonly evaluation: ToolRoundTripEvaluation;
      };
  readonly failures?: readonly string[];
}

export interface RunLiveVerificationResult {
  readonly exitCode: 0 | 1 | 2;
  readonly report: LiveVerificationReport;
}

const VIRTUAL_LIVE_CWD = '/virtual/mini-butty-live';
const EXPECTED_CATALOG_ID = 'MB-001';

export function sanitizeBaseUrlForDisplay(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '<invalid-url>';
  }
}

export function evaluateStreamCheck(result: EngineRunResult): CheckEvaluation {
  const reasons: string[] = [];

  if (result.outcome !== 'completed') {
    reasons.push(`streamCheck outcome is "${result.outcome}" (expected "completed")`);
  }
  if (!result.settled) {
    reasons.push('streamCheck session did not settle to idle');
  }
  if (result.errorMessage !== undefined) {
    reasons.push(`streamCheck returned errorMessage: ${result.errorMessage}`);
  }
  if (result.stopReason === 'error' || result.stopReason === 'aborted') {
    reasons.push(`streamCheck stopReason is "${result.stopReason}"`);
  }

  const nonEmptyDeltas = result.events.filter(
    (event) => event.type === 'text_delta' && event.delta.length > 0
  );
  if (nonEmptyDeltas.length === 0) {
    reasons.push('streamCheck received zero non-empty text_delta events');
  }
  if (result.text.trim().length === 0) {
    reasons.push('streamCheck produced empty final text');
  }

  return {
    passed: reasons.length === 0,
    reasons,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function hasToolCallBlock(message: unknown, toolCallId: string, toolName: string): boolean {
  if (!isRecord(message) || message.role !== 'assistant' || !Array.isArray(message.content)) {
    return false;
  }
  return message.content.some(
    (block) =>
      isRecord(block) &&
      block.type === 'toolCall' &&
      block.id === toolCallId &&
      block.name === toolName
  );
}

function isMatchingToolResultMessage(
  message: unknown,
  toolCallId: string,
  toolName: string
): boolean {
  return (
    isRecord(message) &&
    message.role === 'toolResult' &&
    message.toolCallId === toolCallId &&
    message.toolName === toolName &&
    message.isError === false
  );
}

function hasNonEmptyAssistantText(message: unknown): boolean {
  if (!isRecord(message) || message.role !== 'assistant' || !Array.isArray(message.content)) {
    return false;
  }
  const text = message.content
    .filter(
      (block): block is { type: 'text'; text: string } =>
        isRecord(block) && block.type === 'text' && typeof block.text === 'string'
    )
    .map((block) => block.text)
    .join('');
  return text.trim().length > 0;
}

function isExpectedCatalogPayload(resultText: string, expectedEntryId: string): boolean {
  try {
    const parsed: unknown = JSON.parse(resultText);
    if (!isRecord(parsed)) {
      return false;
    }
    return (
      parsed.found === true &&
      typeof parsed.normalizedId === 'string' &&
      parsed.normalizedId.toUpperCase() === expectedEntryId.toUpperCase()
    );
  } catch {
    return false;
  }
}

export function evaluateToolRoundTrip(
  result: EngineRunResult,
  messages: readonly AgentMessage[],
  expectedEntryId: string = EXPECTED_CATALOG_ID
): ToolRoundTripEvaluation {
  const reasons: string[] = [];

  if (result.outcome !== 'completed') {
    reasons.push(`toolCheck outcome is "${result.outcome}" (expected "completed")`);
  }
  if (!result.settled) {
    reasons.push('toolCheck session did not settle to idle');
  }
  if (result.errorMessage !== undefined) {
    reasons.push(`toolCheck returned errorMessage: ${result.errorMessage}`);
  }
  if (result.stopReason === 'error' || result.stopReason === 'aborted') {
    reasons.push(`toolCheck stopReason is "${result.stopReason}"`);
  }

  const matchingCall = result.toolCalls.find(
    (call) =>
      call.toolName === CATALOG_LOOKUP_TOOL_NAME &&
      !call.isError &&
      call.toolCallId.trim().length > 0 &&
      isExpectedCatalogPayload(call.resultText, expectedEntryId)
  );

  if (!matchingCall) {
    reasons.push(
      `toolCheck did not execute ${CATALOG_LOOKUP_TOOL_NAME} successfully for ${expectedEntryId}`
    );
  }

  let pairedToolCallId: string | undefined;

  if (matchingCall) {
    const id = matchingCall.toolCallId;
    const hasStartEvent = result.events.some(
      (event) =>
        event.type === 'tool_call_start' &&
        event.toolCallId === id &&
        event.toolName === CATALOG_LOOKUP_TOOL_NAME
    );
    const hasEndEvent = result.events.some(
      (event) =>
        event.type === 'tool_call_end' &&
        event.toolCallId === id &&
        event.toolName === CATALOG_LOOKUP_TOOL_NAME &&
        event.isError === false
    );
    if (!hasStartEvent || !hasEndEvent) {
      reasons.push(`toolCheck missing paired tool_call_start/tool_call_end events for id "${id}"`);
    }

    const assistantCallIdx = messages.findIndex((msg) =>
      hasToolCallBlock(msg, id, CATALOG_LOOKUP_TOOL_NAME)
    );
    const toolResultIdx =
      assistantCallIdx >= 0
        ? messages.findIndex(
            (msg, index) =>
              index > assistantCallIdx &&
              isMatchingToolResultMessage(msg, id, CATALOG_LOOKUP_TOOL_NAME)
          )
        : -1;
    const finalAssistantAfterTool =
      toolResultIdx >= 0
        ? messages.slice(toolResultIdx + 1).some((msg) => hasNonEmptyAssistantText(msg))
        : false;

    if (assistantCallIdx < 0) {
      reasons.push(`transcript missing assistant toolCall block for id "${id}"`);
    }
    if (toolResultIdx < 0) {
      reasons.push(`transcript missing paired toolResult message for id "${id}"`);
    }
    if (!finalAssistantAfterTool) {
      reasons.push(`transcript missing non-empty final assistant reply after toolResult "${id}"`);
    }

    if (hasStartEvent && hasEndEvent && assistantCallIdx >= 0 && toolResultIdx >= 0) {
      pairedToolCallId = id;
    }
  }

  const turnStarts = result.events.filter((event) => event.type === 'turn_start').length;
  if (turnStarts < 2) {
    reasons.push(
      `toolCheck completed in ${turnStarts} turn(s); expected >= 2 turns for tool round-trip`
    );
  }

  if (result.text.trim().length === 0) {
    reasons.push('toolCheck produced empty final assistant text');
  }

  return {
    passed: reasons.length === 0,
    ...(pairedToolCallId !== undefined ? { pairedToolCallId } : {}),
    reasons,
  };
}

export async function runLiveVerification(
  options: RunLiveVerificationOptions = {}
): Promise<RunLiveVerificationResult> {
  const env = options.env ?? process.env;
  const loaded = loadMagpieConfigFromEnv(env);

  if (!loaded.ok) {
    return {
      exitCode: 2,
      report: {
        status: 'NOT_RUN_UNCONFIGURED',
        liveGatewayVerified: false,
        missingEnvVars: loaded.missing,
        invalidEnvVars: loaded.invalid,
        note: 'Offline mock verification is separate; live Magpie gateway verification did NOT run because required MAGPIE_* environment variables are absent or invalid. Configure secrets only in your local shell environment—never paste keys into chat.',
        reproduce: {
          powershell: `$env:${MAGPIE_ENV_VARS.baseUrl}="http://127.0.0.1:<port>/v1"; $env:${MAGPIE_ENV_VARS.api}="openai-responses"; $env:${MAGPIE_ENV_VARS.model}="<model-id>"; $env:${MAGPIE_ENV_VARS.apiKey}="<your-key>"; pnpm verify:live`,
          bash: `${MAGPIE_ENV_VARS.baseUrl}="http://127.0.0.1:<port>/v1" ${MAGPIE_ENV_VARS.api}="openai-responses" ${MAGPIE_ENV_VARS.model}="<model-id>" ${MAGPIE_ENV_VARS.apiKey}="<your-key>" pnpm verify:live`,
        },
      },
    };
  }

  const config = {
    ...loaded.config,
    // Keep live verification strictly minimal & low-usage unless caller set an even lower limit.
    maxTokens: Math.min(loaded.config.maxTokens ?? 128, 128),
    timeoutMs: loaded.config.timeoutMs ?? 30_000,
  };

  const session = await createEngineSession({
    cwd: VIRTUAL_LIVE_CWD,
    systemPrompt:
      '你是最小联调助手。请严格简短作答；若要求查询目录条目，必须调用 lookup_catalog_entry 工具后回答。',
    customTools: [createCatalogLookupTool()],
    magpie: config,
  });

  try {
    const activeTools = [...session.activeTools];
    const target = {
      api: config.api ?? DEFAULT_MAGPIE_API,
      baseUrl: sanitizeBaseUrlForDisplay(config.baseUrl),
      modelId: config.modelId,
      apiKey: '[REDACTED]' as const,
      explicitHeaderNames: Object.keys(config.headers ?? {}),
    };

    const streamCheck = await session.prompt('请仅用中文简短回复：联调正常', {
      runId: 'live-stream-check',
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const streamEval = evaluateStreamCheck(streamCheck);
    const streamDeltaCount = streamCheck.events.filter(
      (event) => event.type === 'text_delta' && event.delta.length > 0
    ).length;

    const streamReport = {
      outcome: streamCheck.outcome,
      settled: streamCheck.settled,
      ...(streamCheck.stopReason !== undefined ? { stopReason: streamCheck.stopReason } : {}),
      durationMs: Number(streamCheck.durationMs.toFixed(2)),
      textDeltaCount: streamDeltaCount,
      textPreview: streamCheck.text.slice(0, 120),
      ...(streamCheck.errorMessage !== undefined ? { errorMessage: streamCheck.errorMessage } : {}),
      ...(streamCheck.usage !== undefined ? { usage: streamCheck.usage } : {}),
      ...(streamCheck.inputCache !== undefined
        ? {
            inputCache: streamCheck.inputCache,
            inputCacheSummary: formatInputCacheHitRate(streamCheck.inputCache),
          }
        : {}),
      evaluation: streamEval,
    };

    // Short-circuit toolCheck on stream abort or transport/gateway failure so we do not waste requests.
    if (streamCheck.outcome === 'aborted' || streamCheck.outcome === 'failed') {
      const status: LiveVerificationStatus =
        streamCheck.outcome === 'aborted' ? 'ABORTED' : 'FAILED';
      return {
        exitCode: 1,
        report: {
          status,
          liveGatewayVerified: false,
          target,
          sessionId: session.sessionId,
          activeTools,
          startupMetrics: session.startupMetrics,
          streamCheck: streamReport,
          toolCheck: {
            skipped: true,
            reason: `skipped because streamCheck ended with outcome "${streamCheck.outcome}"`,
          },
          failures: [...streamEval.reasons],
        },
      };
    }

    const toolCheck = await session.prompt(
      `请调用 ${CATALOG_LOOKUP_TOOL_NAME} 查询 ID 为 ${EXPECTED_CATALOG_ID} 的合成目录条目，并用一句话说明标题。`,
      {
        runId: 'live-tool-check',
        ...(options.signal ? { signal: options.signal } : {}),
      }
    );
    const toolEval = evaluateToolRoundTrip(toolCheck, session.getMessages(), EXPECTED_CATALOG_ID);
    const toolTurnCount = toolCheck.events.filter((event) => event.type === 'turn_start').length;

    const toolReport = {
      skipped: false as const,
      outcome: toolCheck.outcome,
      settled: toolCheck.settled,
      ...(toolCheck.stopReason !== undefined ? { stopReason: toolCheck.stopReason } : {}),
      durationMs: Number(toolCheck.durationMs.toFixed(2)),
      turnCount: toolTurnCount,
      ...(toolEval.pairedToolCallId !== undefined
        ? { pairedToolCallId: toolEval.pairedToolCallId }
        : {}),
      toolCalls: toolCheck.toolCalls.map((call) => ({
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        isError: call.isError,
      })),
      textPreview: toolCheck.text.slice(0, 160),
      ...(toolCheck.errorMessage !== undefined ? { errorMessage: toolCheck.errorMessage } : {}),
      ...(toolCheck.usage !== undefined ? { usage: toolCheck.usage } : {}),
      ...(toolCheck.inputCache !== undefined
        ? {
            inputCache: toolCheck.inputCache,
            inputCacheSummary: formatInputCacheHitRate(toolCheck.inputCache),
          }
        : {}),
      evaluation: toolEval,
    };

    const failures: string[] = [];
    if (activeTools.length !== 1 || activeTools[0] !== CATALOG_LOOKUP_TOOL_NAME) {
      failures.push(
        `unexpected activeTools [${activeTools.join(', ')}]; expected only [${CATALOG_LOOKUP_TOOL_NAME}]`
      );
    }
    failures.push(...streamEval.reasons, ...toolEval.reasons);

    let status: LiveVerificationStatus;
    if (toolCheck.outcome === 'aborted') {
      status = 'ABORTED';
    } else if (toolCheck.outcome === 'failed') {
      status = 'FAILED';
    } else if (failures.length === 0) {
      status = 'PASS';
    } else {
      status = 'FAIL';
    }

    const passed = status === 'PASS';
    return {
      exitCode: passed ? 0 : 1,
      report: {
        status,
        liveGatewayVerified: passed,
        target,
        sessionId: session.sessionId,
        activeTools,
        startupMetrics: session.startupMetrics,
        streamCheck: streamReport,
        toolCheck: toolReport,
        ...(failures.length > 0 ? { failures } : {}),
      },
    };
  } finally {
    session.dispose();
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return resolve(entry) === resolve(fileURLToPath(import.meta.url));
}

if (isDirectExecution()) {
  const controller = new AbortController();
  const handleSignal = () => {
    controller.abort();
  };
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  try {
    const { exitCode, report } = await runLiveVerification({ signal: controller.signal });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = exitCode;
  } finally {
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);
  }
}
