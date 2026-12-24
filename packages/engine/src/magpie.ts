import type { Model, OpenAICompletionsCompat } from '@earendil-works/pi-ai';
import type { ProviderConfig } from '@earendil-works/pi-coding-agent';
import type { MagpieConfig, MagpieEnvConfigResult } from './types.js';

export const DEFAULT_MAGPIE_PROVIDER_ID = 'magpie';
export const DEFAULT_MAGPIE_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAGPIE_MAX_TOKENS = 4_096;
export const DEFAULT_MAGPIE_TIMEOUT_MS = 60_000;

export const MAGPIE_ENV_VARS = {
  baseUrl: 'MAGPIE_BASE_URL',
  model: 'MAGPIE_MODEL',
  apiKey: 'MAGPIE_API_KEY',
  providerId: 'MAGPIE_PROVIDER_ID',
  timeoutMs: 'MAGPIE_TIMEOUT_MS',
  maxTokens: 'MAGPIE_MAX_TOKENS',
  contextWindow: 'MAGPIE_CONTEXT_WINDOW',
  headersJson: 'MAGPIE_HEADERS_JSON',
} as const;

export interface ResolvedMagpieRegistration {
  readonly providerId: string;
  readonly modelId: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly timeoutMs: number;
  readonly providerConfig: ProviderConfig;
  readonly fallbackModel: Model<'openai-completions'>;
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

function normalizeHeaders(
  headers: Readonly<Record<string, string>> | undefined
): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  const normalized: Record<string, string> = {};
  for (const [rawKey, value] of Object.entries(headers)) {
    const key = rawKey.trim();
    if (!key) {
      throw new Error('Magpie header names must be non-empty strings.');
    }
    if (/[\r\n]/u.test(key) || /[\r\n]/u.test(value)) {
      throw new Error(`Magpie header "${key}" must not contain CR/LF characters.`);
    }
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
    ...config.compat,
  };

  const modelName = config.modelName?.trim() || modelId;
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const headers = normalizeHeaders(config.headers);
  const providerHeaders = escapeHeadersForProviderConfig(headers);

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

  const providerId = env[MAGPIE_ENV_VARS.providerId]?.trim() || undefined;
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
          if (!key) {
            invalid.push(`${MAGPIE_ENV_VARS.headersJson} header names must be non-empty strings`);
            break;
          }
          if (typeof value !== 'string') {
            invalid.push(`${MAGPIE_ENV_VARS.headersJson} values must all be strings`);
            break;
          }
          if (/[\r\n]/u.test(key) || /[\r\n]/u.test(value)) {
            invalid.push(
              `${MAGPIE_ENV_VARS.headersJson} headers must not contain CR/LF characters`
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
    ...(providerId ? { providerId } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(headers ? { headers } : {}),
  };

  return { ok: true, config };
}
