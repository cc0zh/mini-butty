import { validateHeaderName, validateHeaderValue } from 'node:http';
import type { Model, OpenAICompletionsCompat, OpenAIResponsesCompat } from '@earendil-works/pi-ai';
import type { ProviderConfig } from '@earendil-works/pi-coding-agent';
import type { MagpieApi, MagpieConfig, MagpieEnvConfigResult } from './types.js';

export const DEFAULT_MAGPIE_API: MagpieApi = 'openai-completions';
export const SUPPORTED_MAGPIE_APIS: readonly MagpieApi[] = Object.freeze([
  'openai-completions',
  'openai-responses',
]);
export const DEFAULT_MAGPIE_PROVIDER_ID = 'magpie';
export const DEFAULT_MAGPIE_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAGPIE_MAX_TOKENS = 4_096;
export const DEFAULT_MAGPIE_TIMEOUT_MS = 60_000;

export const MAGPIE_ENV_VARS = {
  baseUrl: 'MAGPIE_BASE_URL',
  model: 'MAGPIE_MODEL',
  apiKey: 'MAGPIE_API_KEY',
  api: 'MAGPIE_API',
  providerId: 'MAGPIE_PROVIDER_ID',
  timeoutMs: 'MAGPIE_TIMEOUT_MS',
  maxTokens: 'MAGPIE_MAX_TOKENS',
  contextWindow: 'MAGPIE_CONTEXT_WINDOW',
  headersJson: 'MAGPIE_HEADERS_JSON',
} as const;

export interface ResolvedMagpieRegistration {
  readonly api: MagpieApi;
  readonly providerId: string;
  readonly modelId: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly timeoutMs: number;
  readonly providerConfig: ProviderConfig;
  /**
   * Retained for backward compatibility with the exported `ResolvedMagpieRegistration` interface.
   * `createEngineSession` resolves the registered model directly via `ModelRuntime.getModel()`.
   */
  readonly fallbackModel: Model<'openai-completions'> | Model<'openai-responses'>;
}

function normalizeMagpieApi(raw: string | undefined): MagpieApi {
  if (raw === undefined) {
    return DEFAULT_MAGPIE_API;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'openai-completions' || normalized === 'openai-responses') {
    return normalized;
  }
  throw new Error(
    `Magpie api must be one of: ${SUPPORTED_MAGPIE_APIS.join(', ')}, got "${raw.trim()}"`
  );
}

function normalizeHttpUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('Magpie baseUrl must be a non-empty HTTP(S) URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Magpie baseUrl is not a valid URL: "${trimmed}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Magpie baseUrl must use http: or https:, got "${parsed.protocol}"`);
  }
  return trimmed.replace(/\/+$/u, '');
}

function assertPositiveInteger(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Magpie ${name} must be a positive integer.`);
  }
  return value;
}

/**
 * Escapes literal header values for Pi SDK's `resolveHeadersOrThrow` syntax:
 * - `$$` produces literal `$` (prevents `$ENV` / `${ENV}` interpolation)
 * - leading `$!` produces literal `!` (prevents `!command` shell execution)
 */
function escapePiConfigLiteral(value: string): string {
  const escapedDollar = value.replace(/\$/gu, () => '$$');
  return escapedDollar.startsWith('!') ? `$${escapedDollar}` : escapedDollar;
}

function validateHttpHeader(name: string, value: string): void {
  try {
    validateHeaderName(name);
    validateHeaderValue(name, value);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid Magpie HTTP header "${name}": ${detail}`);
  }
}

function normalizeHeaders(
  headers: Readonly<Record<string, string>> | undefined
): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  const normalized: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(headers)) {
    const key = rawKey.trim();
    validateHttpHeader(key, value);
    normalized[key] = value;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function escapeHeadersForProviderConfig(
  headers: Readonly<Record<string, string>> | undefined
): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  const escaped: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    escaped[key] = escapePiConfigLiteral(value);
  }
  return escaped;
}

export function createMagpieRegistration(config: MagpieConfig): ResolvedMagpieRegistration {
  const api = normalizeMagpieApi(config.api);
  const baseUrl = normalizeHttpUrl(config.baseUrl);
  const modelId = config.modelId.trim();
  if (!modelId) {
    throw new Error('Magpie modelId must be a non-empty string.');
  }
  const apiKey = config.apiKey.trim();
  if (!apiKey) {
    throw new Error('Magpie apiKey must be explicitly provided and non-empty.');
  }

  const providerId = (config.providerId ?? DEFAULT_MAGPIE_PROVIDER_ID).trim();
  if (!providerId) {
    throw new Error('Magpie providerId must be a non-empty string.');
  }

  const contextWindow = assertPositiveInteger(
    'contextWindow',
    config.contextWindow,
    DEFAULT_MAGPIE_CONTEXT_WINDOW
  );
  const maxTokens = assertPositiveInteger('maxTokens', config.maxTokens, DEFAULT_MAGPIE_MAX_TOKENS);
  const timeoutMs = assertPositiveInteger('timeoutMs', config.timeoutMs, DEFAULT_MAGPIE_TIMEOUT_MS);

  const modelName = config.modelName?.trim() || modelId;
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const headers = normalizeHeaders(config.headers);
  const providerHeaders = escapeHeadersForProviderConfig(headers);

  if (api === 'openai-responses') {
    const compat: OpenAIResponsesCompat = {
      supportsDeveloperRole: false,
      sessionAffinityFormat: 'openai',
      promptCacheKeyMode: 'enabled',
      supportsMaxOutputTokens: true,
      ...(config.compat as Partial<OpenAIResponsesCompat> | undefined),
    };

    const providerConfig: ProviderConfig = {
      baseUrl,
      api: 'openai-responses',
      authHeader: true,
      ...(providerHeaders ? { headers: providerHeaders } : {}),
      models: [
        {
          id: modelId,
          name: modelName,
          api: 'openai-responses',
          reasoning: false,
          input: ['text'],
          cost,
          contextWindow,
          maxTokens,
          compat,
        },
      ],
    };

    const fallbackModel: Model<'openai-responses'> = {
      id: modelId,
      name: modelName,
      api: 'openai-responses',
      provider: providerId,
      baseUrl,
      reasoning: false,
      input: ['text'],
      cost,
      contextWindow,
      maxTokens,
      compat,
      ...(headers ? { headers } : {}),
    };

    return {
      api,
      providerId,
      modelId,
      baseUrl,
      apiKey,
      timeoutMs,
      providerConfig,
      fallbackModel,
    };
  }

  // Standard Pi SDK OpenAI-compatible session/cache hints (overridable via `config.compat`).
  // Do NOT assume `x-session-affinity` or `prompt_cache_key` equals Magpie-proprietary routing;
  // pass any gateway-specific session routing headers explicitly via `config.headers` / `MAGPIE_HEADERS_JSON`.
  const compat: OpenAICompletionsCompat = {
    supportsStore: false,
    supportsDeveloperRole: false,
    supportsUsageInStreaming: true,
    maxTokensField: 'max_tokens',
    sendSessionAffinityHeaders: true,
    sessionAffinityFormat: 'openai',
    promptCacheKeyMode: 'enabled',
    ...(config.compat as Partial<OpenAICompletionsCompat> | undefined),
  };

  const providerConfig: ProviderConfig = {
    baseUrl,
    api: 'openai-completions',
    authHeader: true,
    ...(providerHeaders ? { headers: providerHeaders } : {}),
    models: [
      {
        id: modelId,
        name: modelName,
        api: 'openai-completions',
        reasoning: false,
        input: ['text'],
        cost,
        contextWindow,
        maxTokens,
        compat,
      },
    ],
  };

  const fallbackModel: Model<'openai-completions'> = {
    id: modelId,
    name: modelName,
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    reasoning: false,
    input: ['text'],
    cost,
    contextWindow,
    maxTokens,
    compat,
    ...(headers ? { headers } : {}),
  };

  return {
    api,
    providerId,
    modelId,
    baseUrl,
    apiKey,
    timeoutMs,
    providerConfig,
    fallbackModel,
  };
}

function parseOptionalPositiveIntEnv(
  env: Readonly<Record<string, string | undefined>>,
  varName: string,
  invalid: string[]
): number | undefined {
  const raw = env[varName]?.trim();
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    invalid.push(`${varName} must be a positive integer`);
    return undefined;
  }
  return parsed;
}

/**
 * Loads explicit Magpie gateway configuration strictly from MAGPIE_* environment variables.
 * Never falls back to implicit credentials, user config directories, or other providers.
 */
export function loadMagpieConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env
): MagpieEnvConfigResult {
  const missing: string[] = [];
  const invalid: string[] = [];

  const rawBaseUrl = env[MAGPIE_ENV_VARS.baseUrl]?.trim();
  const rawModel = env[MAGPIE_ENV_VARS.model]?.trim();
  const rawApiKey = env[MAGPIE_ENV_VARS.apiKey]?.trim();

  if (!rawBaseUrl) missing.push(MAGPIE_ENV_VARS.baseUrl);
  if (!rawModel) missing.push(MAGPIE_ENV_VARS.model);
  if (!rawApiKey) missing.push(MAGPIE_ENV_VARS.apiKey);

  let normalizedBaseUrl: string | undefined;
  if (rawBaseUrl) {
    try {
      normalizedBaseUrl = normalizeHttpUrl(rawBaseUrl);
    } catch {
      invalid.push(`${MAGPIE_ENV_VARS.baseUrl} must be a valid http(s) URL`);
    }
  }

  let api: MagpieApi | undefined;
  const rawApi = env[MAGPIE_ENV_VARS.api];
  if (rawApi !== undefined) {
    try {
      api = normalizeMagpieApi(rawApi);
    } catch {
      invalid.push(`${MAGPIE_ENV_VARS.api} must be one of: ${SUPPORTED_MAGPIE_APIS.join(', ')}`);
    }
  }

  let providerId: string | undefined;
  const rawProviderId = env[MAGPIE_ENV_VARS.providerId];
  if (rawProviderId !== undefined) {
    const trimmedProviderId = rawProviderId.trim();
    if (!trimmedProviderId) {
      invalid.push(`${MAGPIE_ENV_VARS.providerId} must be a non-empty string`);
    } else {
      providerId = trimmedProviderId;
    }
  }
  const timeoutMs = parseOptionalPositiveIntEnv(env, MAGPIE_ENV_VARS.timeoutMs, invalid);
  const maxTokens = parseOptionalPositiveIntEnv(env, MAGPIE_ENV_VARS.maxTokens, invalid);
  const contextWindow = parseOptionalPositiveIntEnv(env, MAGPIE_ENV_VARS.contextWindow, invalid);

  let headers: Record<string, string> | undefined;
  const rawHeaders = env[MAGPIE_ENV_VARS.headersJson]?.trim();
  if (rawHeaders) {
    try {
      const parsed: unknown = JSON.parse(rawHeaders);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        invalid.push(`${MAGPIE_ENV_VARS.headersJson} must be a JSON object of string values`);
      } else {
        const record: Record<string, string> = {};
        for (const [rawKey, value] of Object.entries(parsed)) {
          const key = rawKey.trim();
          if (typeof value !== 'string') {
            invalid.push(`${MAGPIE_ENV_VARS.headersJson} values must all be strings`);
            break;
          }
          try {
            validateHttpHeader(key, value);
          } catch {
            invalid.push(
              `${MAGPIE_ENV_VARS.headersJson} contains an invalid HTTP header name or value`
            );
            break;
          }
          record[key] = value;
        }
        if (invalid.length === 0 && Object.keys(record).length > 0) {
          headers = record;
        }
      }
    } catch {
      invalid.push(`${MAGPIE_ENV_VARS.headersJson} is not valid JSON`);
    }
  }

  if (missing.length > 0 || invalid.length > 0 || !normalizedBaseUrl || !rawModel || !rawApiKey) {
    return { ok: false, missing, invalid };
  }

  const config: MagpieConfig = {
    baseUrl: normalizedBaseUrl,
    modelId: rawModel,
    apiKey: rawApiKey,
    ...(api ? { api } : {}),
    ...(providerId ? { providerId } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(headers ? { headers } : {}),
  };

  return { ok: true, config };
}
