import { validateHeaderName, validateHeaderValue } from 'node:http';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Agent, fetch as undiciFetch } from 'undici';
import { registerToolApprovalInspector } from '../host/approvalInspector.js';
import type { HostToolTargetInspection } from '../host/types.js';
import { createMagpieRegistration } from '../magpie.js';
import type { MagpieConfig } from '../types.js';
import {
  isAbortOrTimeoutError,
  isPlainObjectRecord,
  readResponseBytesCapped,
  sanitizeNetworkErrorMessage,
  scrubSecretsFromText,
  UNTRUSTED_WEB_NOTICE,
  validatePositiveIntOption,
  validatePublicWebUrl,
} from './webCommon.js';

export const WEB_SEARCH_TOOL_NAME = 'web_search';
export const DEFAULT_WEB_SEARCH_TIMEOUT_MS = 30_000;
export const DEFAULT_WEB_SEARCH_MAX_RESULTS = 20;
export const DEFAULT_WEB_SEARCH_MAX_SUMMARY_CHARS = 8_000;
export const DEFAULT_WEB_SEARCH_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

const MAX_QUERY_CODE_POINTS = 1_000;
const MAX_ERROR_BODY_BYTES = 4_096;
const ALLOWED_ARG_KEYS = new Set(['query']);

export type WebSearchOutcomeStatus = 'ok' | 'no_results';

export interface WebSearchParams {
  readonly query: string;
}

export interface WebSearchSource {
  readonly title: string;
  readonly url: string;
}

export interface WebSearchDetails {
  readonly status: WebSearchOutcomeStatus;
  readonly api: 'openai-responses';
  readonly providerId: string;
  readonly modelId: string;
  readonly sources: readonly WebSearchSource[];
  readonly summaryTruncated: boolean;
}

export interface CreateWebSearchToolOptions {
  /**
   * Explicit host switch enabling native Magpie web search.
   * Default: `true` (still restricted to verified `openai-responses` endpoints and explicit
   * host policy `allowedTools`). Set `false` to explicitly disable search with zero requests.
   */
  readonly nativeSearch?: boolean;
  /**
   * Optional explicit Magpie configuration used only when the tool is executed standalone
   * without a Pi session `ctx.model` / `ctx.modelRegistry`.
   * Inside `ExecutionHostSession`, the active session's Magpie model and credentials are reused.
   */
  readonly magpie?: MagpieConfig;
  /** Per-request timeout in ms. Default: 30000. */
  readonly timeoutMs?: number;
  /** Maximum verified source entries retained. Default: 20. */
  readonly maxResults?: number;
  /** Maximum summary code points returned. Default: 8000. */
  readonly maxSummaryChars?: number;
  /** Maximum HTTP response bytes accepted from the gateway. Default: 2 MiB. */
  readonly maxResponseBytes?: number;
}

interface NormalizedWebSearchOptions {
  readonly nativeSearch: boolean;
  readonly magpie?: MagpieConfig;
  readonly timeoutMs: number;
  readonly maxResults: number;
  readonly maxSummaryChars: number;
  readonly maxResponseBytes: number;
}

interface ResolvedSearchBackend {
  readonly api: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

function normalizeOptions(options: CreateWebSearchToolOptions): NormalizedWebSearchOptions {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new Error('createWebSearchTool options must be an object when provided.');
  }
  const nativeSearch = options.nativeSearch ?? true;
  if (typeof nativeSearch !== 'boolean') {
    throw new Error('createWebSearchTool nativeSearch must be a boolean.');
  }
  const timeoutMs =
    options.timeoutMs !== undefined
      ? validatePositiveIntOption(options.timeoutMs, 'timeoutMs')
      : DEFAULT_WEB_SEARCH_TIMEOUT_MS;
  const maxResults =
    options.maxResults !== undefined
      ? validatePositiveIntOption(options.maxResults, 'maxResults')
      : DEFAULT_WEB_SEARCH_MAX_RESULTS;
  const maxSummaryChars =
    options.maxSummaryChars !== undefined
      ? validatePositiveIntOption(options.maxSummaryChars, 'maxSummaryChars')
      : DEFAULT_WEB_SEARCH_MAX_SUMMARY_CHARS;
  const maxResponseBytes =
    options.maxResponseBytes !== undefined
      ? validatePositiveIntOption(options.maxResponseBytes, 'maxResponseBytes')
      : DEFAULT_WEB_SEARCH_MAX_RESPONSE_BYTES;

  return {
    nativeSearch,
    ...(options.magpie !== undefined ? { magpie: options.magpie } : {}),
    timeoutMs,
    maxResults,
    maxSummaryChars,
    maxResponseBytes,
  };
}

function validateSearchArgs(rawArgs: unknown): WebSearchParams {
  if (!isPlainObjectRecord(rawArgs)) {
    throw new Error(
      `Invalid ${WEB_SEARCH_TOOL_NAME} arguments: expected a plain object [INVALID_ARGUMENTS].`
    );
  }
  for (const key of Object.keys(rawArgs)) {
    if (!ALLOWED_ARG_KEYS.has(key)) {
      throw new Error(
        `Invalid ${WEB_SEARCH_TOOL_NAME} arguments: unsupported field "${key}" [INVALID_ARGUMENTS].`
      );
    }
  }
  const rawQuery = rawArgs.query;
  if (typeof rawQuery !== 'string' || rawQuery.includes('\0') || rawQuery.trim().length === 0) {
    throw new Error(
      `Invalid ${WEB_SEARCH_TOOL_NAME} arguments: query must be a non-empty string without NUL bytes [INVALID_ARGUMENTS].`
    );
  }
  const trimmed = rawQuery.trim();
  if (Array.from(trimmed).length > MAX_QUERY_CODE_POINTS) {
    throw new Error(
      `Invalid ${WEB_SEARCH_TOOL_NAME} arguments: query exceeds ${MAX_QUERY_CODE_POINTS} characters [INVALID_ARGUMENTS].`
    );
  }
  return { query: trimmed };
}

function validateTrustedGatewayUrl(rawBaseUrl: string): URL {
  const trimmed = rawBaseUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid Magpie baseUrl configuration [WEB_SEARCH_UNCONFIGURED].');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Magpie baseUrl must use http: or https: [WEB_SEARCH_UNCONFIGURED].');
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      'Magpie baseUrl must not contain embedded credentials [WEB_SEARCH_UNCONFIGURED].'
    );
  }
  return parsed;
}

function sanitizeHeaderRecord(
  raw: Readonly<Record<string, unknown>> | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) {
    return out;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') {
      continue;
    }
    const trimmedKey = key.trim();
    if (!trimmedKey) {
      continue;
    }
    validateHeaderName(trimmedKey);
    validateHeaderValue(trimmedKey, value);
    out[trimmedKey.toLowerCase()] = value;
  }
  return out;
}

interface PiModelLike {
  readonly api?: unknown;
  readonly provider?: unknown;
  readonly id?: unknown;
  readonly baseUrl?: unknown;
  readonly headers?: Readonly<Record<string, unknown>>;
}

interface PiModelRegistryLike {
  getApiKeyAndHeaders?(model: unknown): Promise<
    | {
        readonly ok: true;
        readonly apiKey?: string;
        readonly headers?: Readonly<Record<string, unknown>>;
        readonly baseUrl?: string;
      }
    | {
        readonly ok: false;
        readonly error: string;
      }
  >;
}

interface PiToolContextLike {
  readonly model?: PiModelLike;
  readonly modelRegistry?: PiModelRegistryLike;
}

async function resolveSearchBackend(
  ctx: unknown,
  options: NormalizedWebSearchOptions
): Promise<ResolvedSearchBackend> {
  const typedCtx = (typeof ctx === 'object' && ctx !== null ? ctx : undefined) as
    | PiToolContextLike
    | undefined;
  const sessionModel = typedCtx?.model;

  if (sessionModel && typeof sessionModel === 'object') {
    const api = typeof sessionModel.api === 'string' ? sessionModel.api : 'unknown';
    const providerId = typeof sessionModel.provider === 'string' ? sessionModel.provider : 'magpie';
    const modelId = typeof sessionModel.id === 'string' ? sessionModel.id : '';
    const modelBaseUrl = typeof sessionModel.baseUrl === 'string' ? sessionModel.baseUrl : '';

    if (api !== 'openai-responses') {
      throw new Error(
        `Native web_search is unavailable on channel "${api}": only verified "openai-responses" endpoints are supported [WEB_SEARCH_UNSUPPORTED].`
      );
    }
    if (!modelId || !modelBaseUrl) {
      throw new Error(
        'Session Magpie model is missing required modelId or baseUrl [WEB_SEARCH_UNCONFIGURED].'
      );
    }
    const registry = typedCtx?.modelRegistry;
    if (!registry || typeof registry.getApiKeyAndHeaders !== 'function') {
      throw new Error(
        'Session ModelRegistry is unavailable to resolve Magpie credentials [WEB_SEARCH_AUTH_ERROR].'
      );
    }
    const resolvedAuth = await registry.getApiKeyAndHeaders(sessionModel);
    if (!resolvedAuth.ok) {
      throw new Error(
        'Failed to resolve Magpie credentials for configured search channel [WEB_SEARCH_AUTH_ERROR].'
      );
    }
    const baseUrl = resolvedAuth.baseUrl ?? modelBaseUrl;
    validateTrustedGatewayUrl(baseUrl);
    const mergedHeaders = {
      ...sanitizeHeaderRecord(sessionModel.headers),
      ...sanitizeHeaderRecord(resolvedAuth.headers),
    };
    return {
      api,
      providerId,
      modelId,
      baseUrl,
      ...(resolvedAuth.apiKey ? { apiKey: resolvedAuth.apiKey } : {}),
      headers: mergedHeaders,
      timeoutMs: options.timeoutMs,
    };
  }

  if (options.magpie) {
    const reg = createMagpieRegistration(options.magpie);
    if (reg.api !== 'openai-responses') {
      throw new Error(
        `Native web_search is unavailable on channel "${reg.api}": only verified "openai-responses" endpoints are supported [WEB_SEARCH_UNSUPPORTED].`
      );
    }
    validateTrustedGatewayUrl(reg.baseUrl);
    return {
      api: reg.api,
      providerId: reg.providerId,
      modelId: reg.modelId,
      baseUrl: reg.baseUrl,
      apiKey: reg.apiKey,
      headers: sanitizeHeaderRecord(reg.fallbackModel.headers),
      timeoutMs: options.timeoutMs,
    };
  }

  throw new Error(
    'Web search backend is not configured; provide a Magpie "openai-responses" session or explicit magpie config [WEB_SEARCH_UNCONFIGURED].'
  );
}

function buildResponsesEndpointUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/u, '');
  return trimmed.endsWith('/responses') ? trimmed : `${trimmed}/responses`;
}

function collectSecretsForScrubbing(backend: ResolvedSearchBackend): string[] {
  const secrets: string[] = [];
  if (backend.apiKey) {
    secrets.push(backend.apiKey);
    secrets.push(`Bearer ${backend.apiKey}`);
  }
  for (const [k, v] of Object.entries(backend.headers)) {
    if (/auth|key|token|secret|cookie|cred/iu.test(k) && v.length >= 3) {
      secrets.push(v);
    }
  }
  return secrets;
}

function pushVerifiedSource(
  sources: WebSearchSource[],
  seenUrls: Set<string>,
  maxResults: number,
  rawUrl: unknown,
  rawTitle: unknown
): void {
  if (sources.length >= maxResults || typeof rawUrl !== 'string') {
    return;
  }
  let parsed: URL;
  try {
    parsed = validatePublicWebUrl(rawUrl, WEB_SEARCH_TOOL_NAME);
  } catch {
    return;
  }
  if (seenUrls.has(parsed.href)) {
    return;
  }
  seenUrls.add(parsed.href);
  const title =
    typeof rawTitle === 'string' && rawTitle.trim().length > 0
      ? rawTitle.replace(/[\r\n\0]+/gu, ' ').trim()
      : parsed.href;
  sources.push({ title, url: parsed.href });
}

function isRateLimitSignal(code: string | undefined, message: string): boolean {
  const combined = `${code ?? ''} ${message}`.toLowerCase();
  return (
    combined.includes('rate_limit') ||
    combined.includes('rate limit') ||
    combined.includes('too many requests') ||
    combined.includes('429')
  );
}

function isUnsupportedSearchSignal(code: string | undefined, message: string): boolean {
  const combined = `${code ?? ''} ${message}`.toLowerCase();
  return (
    combined.includes('unsupported') ||
    combined.includes('not supported') ||
    combined.includes('unknown tool') ||
    combined.includes('invalid tool') ||
    (combined.includes('web_search') &&
      (combined.includes('not available') ||
        combined.includes('disabled') ||
        combined.includes('not allowed') ||
        combined.includes('invalid')))
  );
}

interface ParsedSearchAccumulator {
  sawWebSearchCall: boolean;
  webSearchCallFailed: boolean;
  sawTerminalEvent: boolean;
  answer: string;
  readonly sources: WebSearchSource[];
  readonly seenUrls: Set<string>;
}

function inspectResponsesOutputItem(
  item: unknown,
  acc: ParsedSearchAccumulator,
  maxResults: number,
  collectFallbackText: boolean
): void {
  if (!isPlainObjectRecord(item)) {
    return;
  }
  if (item.type === 'web_search_call') {
    acc.sawWebSearchCall = true;
    if (item.status === 'failed' || item.status === 'error') {
      acc.webSearchCallFailed = true;
      return;
    }
    const action = isPlainObjectRecord(item.action) ? item.action : undefined;
    const sources = Array.isArray(action?.sources) ? action.sources : [];
    for (const source of sources) {
      if (isPlainObjectRecord(source)) {
        pushVerifiedSource(acc.sources, acc.seenUrls, maxResults, source.url, source.title);
      }
    }
    return;
  }
  if (item.type === 'message' && Array.isArray(item.content)) {
    for (const part of item.content) {
      if (!isPlainObjectRecord(part)) {
        continue;
      }
      if (collectFallbackText && typeof part.text === 'string' && acc.answer.length === 0) {
        acc.answer += part.text;
      }
      if (acc.sawWebSearchCall && Array.isArray(part.annotations)) {
        for (const note of part.annotations) {
          if (isPlainObjectRecord(note) && note.type === 'url_citation') {
            pushVerifiedSource(acc.sources, acc.seenUrls, maxResults, note.url, note.title);
          }
        }
      }
    }
  }
}

function processResponsesSseEvent(
  event: Record<string, unknown>,
  acc: ParsedSearchAccumulator,
  maxResults: number,
  secrets: readonly string[]
): void {
  const eventType = event.type;
  if (eventType === 'error' || eventType === 'response.failed') {
    const errObj = isPlainObjectRecord(event.error)
      ? event.error
      : isPlainObjectRecord(event.response) && isPlainObjectRecord(event.response.error)
        ? event.response.error
        : undefined;
    const code = typeof errObj?.code === 'string' ? errObj.code : undefined;
    const rawMsg =
      typeof errObj?.message === 'string'
        ? errObj.message
        : typeof event.message === 'string'
          ? event.message
          : 'Magpie search response failed.';
    const safeMsg = scrubSecretsFromText(rawMsg, secrets).slice(0, 300);
    if (isRateLimitSignal(code, safeMsg)) {
      throw new Error(`Magpie web_search rate limited: ${safeMsg} [WEB_SEARCH_RATE_LIMITED].`);
    }
    if (isUnsupportedSearchSignal(code, safeMsg)) {
      throw new Error(`Magpie web_search unsupported: ${safeMsg} [WEB_SEARCH_UNSUPPORTED].`);
    }
    throw new Error(`Magpie web_search failed: ${safeMsg} [WEB_SEARCH_ERROR].`);
  }

  if (eventType === 'response.output_text.delta') {
    if (typeof event.delta === 'string') {
      acc.answer += event.delta;
    }
    return;
  }

  if (eventType === 'response.output_item.added' || eventType === 'response.output_item.done') {
    inspectResponsesOutputItem(event.item, acc, maxResults, false);
    return;
  }

  if (eventType === 'response.output_text.annotation.added') {
    if (
      acc.sawWebSearchCall &&
      isPlainObjectRecord(event.annotation) &&
      event.annotation.type === 'url_citation'
    ) {
      pushVerifiedSource(
        acc.sources,
        acc.seenUrls,
        maxResults,
        event.annotation.url,
        event.annotation.title
      );
    }
    return;
  }

  if (eventType === 'response.completed' || eventType === 'response.incomplete') {
    acc.sawTerminalEvent = true;
    const responseObj = isPlainObjectRecord(event.response) ? event.response : undefined;
    const output = Array.isArray(responseObj?.output) ? responseObj.output : [];
    const hadDelta = acc.answer.length > 0;
    for (const item of output) {
      inspectResponsesOutputItem(item, acc, maxResults, !hadDelta);
    }
  }
}

async function readResponsesSseStream(
  response: Response,
  maxBytes: number,
  maxResults: number,
  secrets: readonly string[],
  signal: AbortSignal
): Promise<ParsedSearchAccumulator> {
  const acc: ParsedSearchAccumulator = {
    sawWebSearchCall: false,
    webSearchCallFailed: false,
    sawTerminalEvent: false,
    answer: '',
    sources: [],
    seenUrls: new Set<string>(),
  };

  if (!response.body) {
    throw new Error('Magpie web_search returned an empty stream [WEB_SEARCH_ERROR].');
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let bytesRead = 0;
  let lineBuffer = '';

  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  if (signal.aborted) {
    await reader.cancel().catch(() => undefined);
    throw new Error('Aborted');
  }
  signal.addEventListener('abort', onAbort, { once: true });

  const handleLine = (rawLine: string): void => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith('data:')) {
      return;
    }
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    if (isPlainObjectRecord(parsed)) {
      processResponsesSseEvent(parsed, acc, maxResults, secrets);
    }
  };

  let streamCompleted = false;
  try {
    for (;;) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Aborted');
      }
      const { done, value } = await reader.read();
      if (done) {
        streamCompleted = true;
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      bytesRead += value.byteLength;
      if (bytesRead > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(
          `Magpie web_search response exceeded maxResponseBytes (${maxBytes}) [WEB_SEARCH_ERROR].`
        );
      }
      lineBuffer += decoder.decode(value, { stream: true });
      let newlineIdx = lineBuffer.indexOf('\n');
      while (newlineIdx >= 0) {
        handleLine(lineBuffer.slice(0, newlineIdx));
        lineBuffer = lineBuffer.slice(newlineIdx + 1);
        newlineIdx = lineBuffer.indexOf('\n');
      }
    }
    lineBuffer += decoder.decode();
    if (lineBuffer.trim().length > 0) {
      handleLine(lineBuffer);
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!streamCompleted) {
      await reader.cancel().catch(() => undefined);
    }
  }

  return acc;
}

function truncateCodePointsWithFlag(
  text: string,
  maxCodePoints: number
): { readonly text: string; readonly truncated: boolean } {
  const points = Array.from(text);
  if (points.length <= maxCodePoints) {
    return { text, truncated: false };
  }
  return {
    text: `${points.slice(0, maxCodePoints).join('')}\n...[summary truncated]`,
    truncated: true,
  };
}

function formatSearchOutput(params: {
  readonly query: string;
  readonly status: WebSearchOutcomeStatus;
  readonly providerId: string;
  readonly modelId: string;
  readonly summary: string;
  readonly sources: readonly WebSearchSource[];
}): string {
  if (params.status === 'no_results') {
    const lines = [
      `Web search executed for "${params.query}" via ${params.providerId}/${params.modelId}, but returned 0 verified sources.`,
      UNTRUSTED_WEB_NOTICE,
    ];
    if (params.summary) {
      lines.push('', params.summary);
    }
    return lines.join('\n');
  }

  const lines = [
    `Web search results for "${params.query}" (${params.providerId}/${params.modelId}, ${params.sources.length} verified source(s))`,
    UNTRUSTED_WEB_NOTICE,
  ];
  if (params.summary) {
    lines.push('', params.summary);
  }
  lines.push('', 'Sources:');
  params.sources.forEach((source, index) => {
    lines.push(`${index + 1}. [${source.title}](${source.url})`);
  });
  return lines.join('\n');
}

function buildSearchPrompt(query: string): string {
  return `Search the web for the query below and provide a concise factual summary with citations.\n\nQuery: ${query}`;
}

async function executeWebSearchCore(params: {
  readonly rawParams: unknown;
  readonly options: NormalizedWebSearchOptions;
  readonly signal: AbortSignal | undefined;
  readonly ctx: unknown;
}) {
  const { rawParams, options, signal, ctx } = params;
  if (signal?.aborted) {
    throw new Error(`Tool "${WEB_SEARCH_TOOL_NAME}" execution aborted [EXECUTION_ABORTED].`);
  }
  const validated = validateSearchArgs(rawParams);

  if (!options.nativeSearch) {
    throw new Error('Native web_search is disabled by host configuration [WEB_SEARCH_DISABLED].');
  }

  const backend = await resolveSearchBackend(ctx, options);
  if (signal?.aborted) {
    throw new Error(`Tool "${WEB_SEARCH_TOOL_NAME}" execution aborted [EXECUTION_ABORTED].`);
  }

  const secrets = collectSecretsForScrubbing(backend);
  const endpointUrl = buildResponsesEndpointUrl(backend.baseUrl);
  const timeoutSignal = AbortSignal.timeout(backend.timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  // Direct undici Agent: never reads HTTP_PROXY/HTTPS_PROXY environment proxies.
  const dispatcher = new Agent();
  const headers: Record<string, string> = {
    ...backend.headers,
    'content-type': 'application/json',
    accept: 'text/event-stream, application/json',
    ...(backend.apiKey ? { authorization: `Bearer ${backend.apiKey}` } : {}),
  };

  let response: Response;
  try {
    try {
      response = (await undiciFetch(endpointUrl, {
        method: 'POST',
        redirect: 'manual',
        signal: combinedSignal,
        dispatcher,
        headers,
        body: JSON.stringify({
          model: backend.modelId,
          input: [
            {
              role: 'user',
              content: [{ type: 'input_text', text: buildSearchPrompt(validated.query) }],
            },
          ],
          tools: [{ type: 'web_search' }],
          include: ['web_search_call.action.sources'],
          stream: true,
          store: false,
        }),
      })) as unknown as Response;
    } catch (error) {
      if (signal?.aborted) {
        throw new Error(`Tool "${WEB_SEARCH_TOOL_NAME}" execution aborted [EXECUTION_ABORTED].`);
      }
      const abortState = isAbortOrTimeoutError(error);
      if (timeoutSignal.aborted || abortState.timedOut) {
        throw new Error(
          `Magpie web_search request timed out after ${backend.timeoutMs} ms [WEB_SEARCH_TIMEOUT].`
        );
      }
      if (abortState.aborted) {
        throw new Error(`Tool "${WEB_SEARCH_TOOL_NAME}" execution aborted [EXECUTION_ABORTED].`);
      }
      throw new Error(
        sanitizeNetworkErrorMessage(error, 'Magpie web_search request', 'WEB_SEARCH_ERROR')
      );
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(
        `Magpie web_search refused HTTP redirect (${response.status}) to prevent forwarding credentials [WEB_SEARCH_REDIRECT_BLOCKED].`
      );
    }

    if (!response.ok) {
      let errorText = '';
      try {
        const capped = await readResponseBytesCapped(
          response,
          MAX_ERROR_BODY_BYTES,
          combinedSignal
        );
        errorText = scrubSecretsFromText(
          new TextDecoder('utf-8').decode(capped.bytes),
          secrets
        ).trim();
      } catch {
        errorText = '';
      }
      if (response.status === 429 || isRateLimitSignal(undefined, errorText)) {
        throw new Error(
          `Magpie web_search rate limited (HTTP ${response.status}) [WEB_SEARCH_RATE_LIMITED].`
        );
      }
      if (response.status === 401 || response.status === 403) {
        throw new Error(
          `Magpie web_search authentication failed (HTTP ${response.status}) [WEB_SEARCH_AUTH_ERROR].`
        );
      }
      if (
        response.status === 404 ||
        response.status === 405 ||
        response.status === 501 ||
        ((response.status === 400 || response.status === 422) &&
          isUnsupportedSearchSignal(undefined, errorText))
      ) {
        throw new Error(
          `Magpie web_search is unsupported by endpoint (HTTP ${response.status}) [WEB_SEARCH_UNSUPPORTED].`
        );
      }
      const detail = errorText ? `: ${errorText.slice(0, 240)}` : '';
      throw new Error(
        `Magpie web_search failed (HTTP ${response.status})${detail} [WEB_SEARCH_ERROR].`
      );
    }

    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    let acc: ParsedSearchAccumulator;

    if (contentType.includes('application/json')) {
      const capped = await readResponseBytesCapped(
        response,
        options.maxResponseBytes,
        combinedSignal
      );
      if (capped.cut) {
        throw new Error(
          `Magpie web_search response exceeded maxResponseBytes (${options.maxResponseBytes}) [WEB_SEARCH_ERROR].`
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder('utf-8').decode(capped.bytes));
      } catch {
        throw new Error('Magpie web_search returned malformed JSON response [WEB_SEARCH_ERROR].');
      }
      if (!isPlainObjectRecord(parsed)) {
        throw new Error('Magpie web_search returned invalid JSON payload [WEB_SEARCH_ERROR].');
      }
      acc = {
        sawWebSearchCall: false,
        webSearchCallFailed: false,
        sawTerminalEvent: true,
        answer: '',
        sources: [],
        seenUrls: new Set<string>(),
      };
      if (isPlainObjectRecord(parsed.error)) {
        processResponsesSseEvent(
          { type: 'error', error: parsed.error },
          acc,
          options.maxResults,
          secrets
        );
      }
      const output = Array.isArray(parsed.output) ? parsed.output : [];
      for (const item of output) {
        inspectResponsesOutputItem(item, acc, options.maxResults, true);
      }
    } else {
      acc = await readResponsesSseStream(
        response,
        options.maxResponseBytes,
        options.maxResults,
        secrets,
        combinedSignal
      );
      if (!acc.sawTerminalEvent) {
        throw new Error(
          'Magpie web_search SSE stream ended without completion event [WEB_SEARCH_ERROR].'
        );
      }
    }

    if (acc.webSearchCallFailed) {
      throw new Error('Magpie web_search server tool call failed [WEB_SEARCH_ERROR].');
    }
    if (!acc.sawWebSearchCall) {
      throw new Error(
        'Magpie endpoint completed without executing server-side web_search [WEB_SEARCH_NOT_PERFORMED].'
      );
    }

    const scrubbedSummary = scrubSecretsFromText(acc.answer.trim(), secrets);
    const boundedSummary = truncateCodePointsWithFlag(scrubbedSummary, options.maxSummaryChars);
    const status: WebSearchOutcomeStatus = acc.sources.length > 0 ? 'ok' : 'no_results';

    return {
      content: [
        {
          type: 'text' as const,
          text: formatSearchOutput({
            query: validated.query,
            status,
            providerId: backend.providerId,
            modelId: backend.modelId,
            summary: boundedSummary.text,
            sources: acc.sources,
          }),
        },
      ],
      details: {
        status,
        api: 'openai-responses' as const,
        providerId: backend.providerId,
        modelId: backend.modelId,
        sources: acc.sources,
        summaryTruncated: boundedSummary.truncated,
      },
    };
  } catch (error) {
    if (signal?.aborted) {
      throw new Error(`Tool "${WEB_SEARCH_TOOL_NAME}" execution aborted [EXECUTION_ABORTED].`);
    }
    const abortState = isAbortOrTimeoutError(error);
    if (timeoutSignal.aborted || abortState.timedOut) {
      throw new Error(
        `Magpie web_search request timed out after ${backend.timeoutMs} ms [WEB_SEARCH_TIMEOUT].`
      );
    }
    if (abortState.aborted) {
      throw new Error(`Tool "${WEB_SEARCH_TOOL_NAME}" execution aborted [EXECUTION_ABORTED].`);
    }
    throw error;
  } finally {
    await dispatcher.destroy().catch(() => undefined);
  }
}

const WebSearchParameters = Type.Object(
  {
    query: Type.String({
      description: 'Focused search query sent through the host-configured Magpie backend.',
    }),
  },
  { additionalProperties: false }
);

/**
 * Creates an opt-in controlled web search tool reusing the session's registered Magpie
 * `openai-responses` channel and credentials without exposing backend URLs, keys, or
 * headers to the model. Refuses `openai-completions` and non-searching responses.
 */
export function createWebSearchTool(options: CreateWebSearchToolOptions = {}) {
  const normalized = normalizeOptions(options);

  const tool = defineTool<typeof WebSearchParameters, WebSearchDetails>({
    name: WEB_SEARCH_TOOL_NAME,
    label: 'Web Search',
    description:
      'Search the public web via the host-configured Magpie Responses web_search channel. Returns a bounded untrusted summary and verified source URLs; use web_fetch to read a source page.',
    promptSnippet:
      'Search the public web through the host-configured Magpie Responses channel and return verified source URLs.',
    parameters: WebSearchParameters,
    executionMode: 'parallel',
    prepareArguments(rawArgs: unknown): WebSearchParams {
      return validateSearchArgs(rawArgs);
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      return executeWebSearchCore({
        rawParams: params,
        options: normalized,
        signal,
        ctx,
      });
    },
  });

  let backendTargetDisplay = 'configured Magpie endpoint (web_search)';
  if (normalized.magpie !== undefined) {
    const reg = createMagpieRegistration(normalized.magpie);
    const parsedBase = validateTrustedGatewayUrl(reg.baseUrl);
    backendTargetDisplay = `${parsedBase.origin} (web_search)`;
  }

  registerToolApprovalInspector(tool, {
    inspect(rawParams): HostToolTargetInspection {
      const validated = validateSearchArgs(rawParams);
      const queryChars = Array.from(validated.query).length;
      const targetKey = 'web_search:magpie';

      return {
        targetKey,
        targetKind: 'resource',
        displayTarget: `${backendTargetDisplay} [query: ${queryChars} chars]`,
        action: WEB_SEARCH_TOOL_NAME,
        impact:
          'Send a search query to the trusted Magpie backend (returns untrusted web search summaries and source URLs).',
        allowAlwaysScopes: [
          {
            scopeId: 'web_search:magpie',
            kind: 'resource',
            resourceKey: targetKey,
            displayTarget: backendTargetDisplay,
          },
        ],
        verifyBinding() {
          validateSearchArgs(rawParams);
          if (!normalized.nativeSearch) {
            throw new Error(
              'Native web_search is disabled by host configuration [WEB_SEARCH_DISABLED].'
            );
          }
        },
      };
    },
    executeBound(_toolCallId, params, signal, _onUpdate, ctx) {
      return executeWebSearchCore({
        rawParams: params,
        options: normalized,
        signal,
        ctx,
      });
    },
  });

  return tool;
}
