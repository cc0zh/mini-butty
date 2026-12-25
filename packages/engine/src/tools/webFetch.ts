import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Agent, type Dispatcher, fetch as undiciFetch } from 'undici';
import { registerToolApprovalInspector } from '../host/approvalInspector.js';
import type { HostToolTargetInspection } from '../host/types.js';
import { decodeWebBytes, extractHtmlBriefing } from './htmlBriefing.js';
import {
  buildUrlTargetKey,
  formatSafeUrlForDisplay,
  isAbortOrTimeoutError,
  isPlainObjectRecord,
  isPublicIpAddress,
  isRestrictedHostname,
  normalizeUrlHostname,
  readResponseBytesCapped,
  sanitizeNetworkErrorMessage,
  UNTRUSTED_WEB_NOTICE,
  validateNonNegativeIntOption,
  validatePositiveIntOption,
  validatePublicWebUrl,
} from './webCommon.js';

export const WEB_FETCH_TOOL_NAME = 'web_fetch';
export const DEFAULT_WEB_FETCH_TIMEOUT_MS = 30_000;
export const DEFAULT_WEB_FETCH_MAX_REDIRECTS = 5;
export const DEFAULT_WEB_FETCH_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_WEB_FETCH_MAX_PAGE_CHARS = 12_000;
export const DEFAULT_WEB_FETCH_MAX_PAGE_BYTES = 16 * 1024;

const ALLOWED_ARG_KEYS = new Set(['url', 'offset']);
const SAFE_FETCH_HEADERS: Readonly<Record<string, string>> = {
  'user-agent': 'mini-butty-web-fetch/1.0',
  accept:
    'text/html,application/xhtml+xml,application/json;q=0.9,text/markdown;q=0.9,text/plain;q=0.8,*/*;q=0.1',
  'accept-language': 'en-US,en;q=0.9,zh-CN;q=0.8',
};

export interface WebFetchTargetAuthContext {
  readonly url: string;
  readonly hop: number;
  readonly initialUrl: string;
  readonly signal: AbortSignal;
}

export interface CreateWebFetchToolOptions {
  /** Per-fetch total timeout (covering redirects and body read) in ms. Default: 30000. */
  readonly timeoutMs?: number;
  /** Maximum HTTP 3xx redirects followed with per-hop re-validation. Default: 5. */
  readonly maxRedirects?: number;
  /** Maximum response body bytes read before cancelling the stream. Default: 2 MiB. */
  readonly maxResponseBytes?: number;
  /** Maximum Unicode code points returned per paginated page. Default: 12000. */
  readonly maxPageChars?: number;
  /** Maximum UTF-8 bytes of page content returned per page (fits Host 32 KiB cap). Default: 16 KiB. */
  readonly maxPageBytes?: number;
  /**
   * Optional host-side per-hop target authorization callback invoked on initial URL and every
   * redirect hop after public-address validation. Returning non-`true` or throwing denies.
   */
  readonly authorizeTarget?: (context: WebFetchTargetAuthContext) => boolean | Promise<boolean>;
}

/**
 * Package-internal testing transport overrides (exposed via `@mini-butty/engine/testing` only).
 * Production `createWebFetchTool()` NEVER accepts custom fetch/lookup bypasses or private-IP exemptions.
 */
export interface InternalWebFetchTransport {
  readonly lookup?: (hostname: string, signal: AbortSignal) => Promise<readonly string[]>;
  readonly fetch?: (
    url: URL,
    addresses: readonly string[],
    init: RequestInit,
    onDispatcher: (dispatcher: Dispatcher) => void
  ) => Promise<Response>;
}

export interface WebFetchParams {
  readonly url: string;
  readonly offset?: number;
}

export interface WebFetchDetails {
  readonly url: string;
  readonly status: number;
  readonly contentType: string;
  readonly title?: string;
  readonly offset: number;
  readonly totalChars: number;
  readonly returnedChars: number;
  readonly nextOffset?: number;
  readonly hasMore: boolean;
  readonly bodyCut: boolean;
}

interface NormalizedWebFetchOptions {
  readonly timeoutMs: number;
  readonly maxRedirects: number;
  readonly maxResponseBytes: number;
  readonly maxPageChars: number;
  readonly maxPageBytes: number;
  readonly authorizeTarget?: CreateWebFetchToolOptions['authorizeTarget'];
}

function normalizeOptions(options: CreateWebFetchToolOptions): NormalizedWebFetchOptions {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new Error('createWebFetchTool options must be an object when provided.');
  }
  const timeoutMs =
    options.timeoutMs !== undefined
      ? validatePositiveIntOption(options.timeoutMs, 'timeoutMs')
      : DEFAULT_WEB_FETCH_TIMEOUT_MS;
  const maxRedirects =
    options.maxRedirects !== undefined
      ? validateNonNegativeIntOption(options.maxRedirects, 'maxRedirects')
      : DEFAULT_WEB_FETCH_MAX_REDIRECTS;
  const maxResponseBytes =
    options.maxResponseBytes !== undefined
      ? validatePositiveIntOption(options.maxResponseBytes, 'maxResponseBytes')
      : DEFAULT_WEB_FETCH_MAX_RESPONSE_BYTES;
  const maxPageChars =
    options.maxPageChars !== undefined
      ? validatePositiveIntOption(options.maxPageChars, 'maxPageChars')
      : DEFAULT_WEB_FETCH_MAX_PAGE_CHARS;
  const maxPageBytes =
    options.maxPageBytes !== undefined
      ? validatePositiveIntOption(options.maxPageBytes, 'maxPageBytes')
      : DEFAULT_WEB_FETCH_MAX_PAGE_BYTES;
  if (maxPageBytes < 64) {
    throw new Error('Invalid maxPageBytes: expected at least 64 UTF-8 bytes.');
  }
  if (options.authorizeTarget !== undefined && typeof options.authorizeTarget !== 'function') {
    throw new Error('createWebFetchTool authorizeTarget must be a function.');
  }

  return {
    timeoutMs,
    maxRedirects,
    maxResponseBytes,
    maxPageChars,
    maxPageBytes,
    ...(options.authorizeTarget !== undefined ? { authorizeTarget: options.authorizeTarget } : {}),
  };
}

function validateFetchArgs(rawArgs: unknown): {
  readonly parsedUrl: URL;
  readonly offset?: number;
} {
  if (!isPlainObjectRecord(rawArgs)) {
    throw new Error(
      `Invalid ${WEB_FETCH_TOOL_NAME} arguments: expected a plain object [INVALID_ARGUMENTS].`
    );
  }
  for (const key of Object.keys(rawArgs)) {
    if (!ALLOWED_ARG_KEYS.has(key)) {
      throw new Error(
        `Invalid ${WEB_FETCH_TOOL_NAME} arguments: unsupported field "${key}" [INVALID_ARGUMENTS].`
      );
    }
  }
  const parsedUrl = validatePublicWebUrl(rawArgs.url, WEB_FETCH_TOOL_NAME);

  let offset: number | undefined;
  if (rawArgs.offset !== undefined) {
    if (
      typeof rawArgs.offset !== 'number' ||
      !Number.isSafeInteger(rawArgs.offset) ||
      rawArgs.offset < 0
    ) {
      throw new Error(
        `Invalid ${WEB_FETCH_TOOL_NAME} arguments: offset must be a non-negative integer >= 0 [INVALID_ARGUMENTS].`
      );
    }
    offset = rawArgs.offset;
  }

  return {
    parsedUrl,
    ...(offset !== undefined ? { offset } : {}),
  };
}

async function systemPublicLookup(
  hostname: string,
  signal: AbortSignal
): Promise<readonly string[]> {
  if (signal.aborted) {
    throw new Error('Aborted');
  }
  const entries = await dnsLookup(hostname, { all: true, verbatim: true });
  return entries.map((entry) => entry.address);
}

async function assertPublicWebHost(
  url: URL,
  lookup: NonNullable<InternalWebFetchTransport['lookup']>,
  signal: AbortSignal
): Promise<readonly string[]> {
  const host = normalizeUrlHostname(url);
  if (isRestrictedHostname(host)) {
    throw new Error('Refusing to fetch non-public or restricted address [NON_PUBLIC_ADDRESS].');
  }
  if (isIP(host) !== 0) {
    if (!isPublicIpAddress(host)) {
      throw new Error('Refusing to fetch non-public or restricted address [NON_PUBLIC_ADDRESS].');
    }
    return [host];
  }

  let addresses: readonly string[];
  try {
    addresses = await lookup(host, signal);
  } catch (error) {
    if (signal.aborted) {
      throw error;
    }
    throw new Error('Failed to resolve target host address [DNS_RESOLUTION_FAILED].');
  }
  if (addresses.length === 0 || !addresses.every((ip) => isPublicIpAddress(ip))) {
    throw new Error('Refusing to fetch non-public or restricted address [NON_PUBLIC_ADDRESS].');
  }
  return addresses;
}

function orderConnectAddresses(addresses: readonly string[]): string[] {
  return addresses
    .map((address, index) => ({ address, index, v4: isIP(address) === 4 }))
    .sort((a, b) => Number(b.v4) - Number(a.v4) || a.index - b.index)
    .map((item) => item.address);
}

function createPinnedAgent(url: URL, pinnedAddress: string): Agent {
  const hostname = normalizeUrlHostname(url);
  const family = isIP(pinnedAddress) as 4 | 6;
  const lookup = ((
    _host: string,
    lookupOptions: { readonly all?: boolean },
    callback: (...args: unknown[]) => void
  ) => {
    if (lookupOptions.all) {
      callback(null, [{ address: pinnedAddress, family }]);
    } else {
      callback(null, pinnedAddress, family);
    }
  }) as never;

  return new Agent({
    connect: {
      lookup,
      ...(url.protocol === 'https:' && isIP(hostname) === 0 ? { servername: hostname } : {}),
    },
  });
}

async function fetchWithPinnedAddresses(
  url: URL,
  addresses: readonly string[],
  init: RequestInit,
  onDispatcher: (dispatcher: Dispatcher) => void
): Promise<Response> {
  const ordered = orderConnectAddresses(addresses).filter((ip) => isIP(ip) !== 0);
  if (ordered.length === 0) {
    throw new Error('No validated public IP address available [NON_PUBLIC_ADDRESS].');
  }

  let lastError: unknown;
  for (let i = 0; i < ordered.length; i += 1) {
    const ip = ordered[i];
    if (!ip) {
      continue;
    }
    const dispatcher = createPinnedAgent(url, ip);
    onDispatcher(dispatcher);
    try {
      return (await undiciFetch(url.href, {
        ...init,
        dispatcher,
      } as Parameters<typeof undiciFetch>[1])) as unknown as Response;
    } catch (error) {
      lastError = error;
      const abortState = isAbortOrTimeoutError(error);
      if (abortState.aborted || abortState.timedOut || i === ordered.length - 1) {
        throw error;
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('Failed to connect to validated address [WEB_FETCH_NETWORK_ERROR].');
}

type FetchBodyKind = 'html' | 'json' | 'text';

function classifyContentType(rawContentType: string): {
  readonly kind?: FetchBodyKind;
  readonly mime: string;
  readonly hadContentType: boolean;
} {
  const mime = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!mime) {
    return { kind: 'text', mime: 'text/plain', hadContentType: false };
  }
  if (mime === 'text/html' || mime === 'application/xhtml+xml') {
    return { kind: 'html', mime, hadContentType: true };
  }
  if (mime === 'application/json' || mime.endsWith('+json')) {
    return { kind: 'json', mime, hadContentType: true };
  }
  if (
    mime.startsWith('text/') ||
    mime === 'application/xml' ||
    mime.endsWith('+xml') ||
    mime === 'application/javascript' ||
    mime === 'application/x-ndjson'
  ) {
    return { kind: 'text', mime, hadContentType: true };
  }
  return { mime, hadContentType: true };
}

function utf8BytesOfCodePoint(cp: number): number {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function slicePageByCodePointsAndUtf8Bytes(
  fullText: string,
  offset: number,
  maxChars: number,
  maxBytes: number
): {
  readonly slice: string;
  readonly totalChars: number;
  readonly returnedChars: number;
  readonly nextOffset?: number;
} {
  const codePoints = Array.from(fullText);
  const totalChars = codePoints.length;

  if (totalChars === 0) {
    if (offset > 0) {
      throw new Error('Requested offset exceeds fetched content length [OFFSET_OUT_OF_RANGE].');
    }
    return { slice: '', totalChars: 0, returnedChars: 0 };
  }

  if (offset >= totalChars) {
    throw new Error('Requested offset exceeds fetched content length [OFFSET_OUT_OF_RANGE].');
  }

  let usedBytes = 0;
  let end = offset;
  while (end < totalChars && end - offset < maxChars) {
    const ch = codePoints[end] ?? '';
    const cp = ch.codePointAt(0) ?? 0;
    const cpBytes = utf8BytesOfCodePoint(cp);
    if (usedBytes + cpBytes > maxBytes) {
      break;
    }
    usedBytes += cpBytes;
    end += 1;
  }

  const slice = codePoints.slice(offset, end).join('');
  return {
    slice,
    totalChars,
    returnedChars: end - offset,
    ...(end < totalChars ? { nextOffset: end } : {}),
  };
}

function formatFetchOutput(params: {
  readonly url: string;
  readonly status: number;
  readonly contentType: string;
  readonly title?: string;
  readonly text: string;
  readonly offset: number;
  readonly returnedChars: number;
  readonly totalChars: number;
  readonly nextOffset?: number;
  readonly bodyCut: boolean;
}): string {
  const lines = [`Fetched ${params.url} (HTTP ${params.status}, ${params.contentType})`];
  if (params.title) {
    lines.push(`Title: ${params.title}`);
  }
  lines.push(UNTRUSTED_WEB_NOTICE);
  if (params.bodyCut) {
    lines.push('[Note: upstream response body exceeded byte cap and was truncated cleanly.]');
  }
  lines.push('', params.text || '(empty body)');
  if (params.nextOffset !== undefined) {
    lines.push(
      '',
      `[Showing characters ${params.offset}..${params.offset + params.returnedChars} of ${params.totalChars}. Call web_fetch with offset=${params.nextOffset} to continue.]`
    );
  }
  return lines.join('\n');
}

function stripUrlHash(url: URL): string {
  const copy = new URL(url.href);
  copy.hash = '';
  return copy.href;
}

async function executeWebFetchCore(params: {
  readonly rawParams: unknown;
  readonly options: NormalizedWebFetchOptions;
  readonly transport?: InternalWebFetchTransport;
  readonly signal: AbortSignal | undefined;
}) {
  const { rawParams, options, transport, signal } = params;
  if (signal?.aborted) {
    throw new Error(`Tool "${WEB_FETCH_TOOL_NAME}" execution aborted [EXECUTION_ABORTED].`);
  }

  const validated = validateFetchArgs(rawParams);
  const initialUrl = validated.parsedUrl;
  const requestedOffset = validated.offset ?? 0;

  const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const lookup = transport?.lookup ?? systemPublicLookup;
  const dispatchers: Dispatcher[] = [];

  const runTargetAuth = async (url: URL, hop: number): Promise<void> => {
    if (!options.authorizeTarget) {
      return;
    }
    let allowed = false;
    try {
      allowed = await options.authorizeTarget({
        url: stripUrlHash(url),
        hop,
        initialUrl: stripUrlHash(initialUrl),
        signal: combinedSignal,
      });
    } catch (error) {
      if (signal?.aborted || timeoutSignal.aborted) {
        throw error;
      }
      throw new Error(
        hop > 0
          ? 'Redirect target denied by host authorization policy [WEB_FETCH_REDIRECT_DENIED].'
          : 'Target URL denied by host authorization policy [WEB_FETCH_DENIED].'
      );
    }
    if (allowed !== true) {
      throw new Error(
        hop > 0
          ? 'Redirect target denied by host authorization policy [WEB_FETCH_REDIRECT_DENIED].'
          : 'Target URL denied by host authorization policy [WEB_FETCH_DENIED].'
      );
    }
  };

  let currentUrl = initialUrl;
  let response: Response | undefined;

  try {
    for (let hop = 0; ; hop += 1) {
      if (signal?.aborted) {
        throw new Error(`Tool "${WEB_FETCH_TOOL_NAME}" execution aborted [EXECUTION_ABORTED].`);
      }
      if (timeoutSignal.aborted) {
        throw new Error(`Web fetch timed out after ${options.timeoutMs} ms [WEB_FETCH_TIMEOUT].`);
      }

      const addresses = await assertPublicWebHost(currentUrl, lookup, combinedSignal);
      await runTargetAuth(currentUrl, hop);

      const requestInit: RequestInit = {
        method: 'GET',
        redirect: 'manual',
        signal: combinedSignal,
        headers: SAFE_FETCH_HEADERS,
      };

      try {
        response = transport?.fetch
          ? await transport.fetch(currentUrl, addresses, requestInit, (d) => {
              dispatchers.push(d);
            })
          : await fetchWithPinnedAddresses(currentUrl, addresses, requestInit, (d) => {
              dispatchers.push(d);
            });
      } catch (error) {
        if (signal?.aborted) {
          throw new Error(`Tool "${WEB_FETCH_TOOL_NAME}" execution aborted [EXECUTION_ABORTED].`);
        }
        const abortState = isAbortOrTimeoutError(error);
        if (timeoutSignal.aborted || abortState.timedOut) {
          throw new Error(`Web fetch timed out after ${options.timeoutMs} ms [WEB_FETCH_TIMEOUT].`);
        }
        if (abortState.aborted) {
          throw new Error(`Tool "${WEB_FETCH_TOOL_NAME}" execution aborted [EXECUTION_ABORTED].`);
        }
        throw new Error(
          sanitizeNetworkErrorMessage(error, 'Web fetch request', 'WEB_FETCH_NETWORK_ERROR')
        );
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => undefined);
        if (!location) {
          throw new Error(
            `Web fetch failed with redirect status ${response.status} and missing Location [HTTP_ERROR].`
          );
        }
        if (hop >= options.maxRedirects) {
          throw new Error(
            `Web fetch stopped after exceeding maxRedirects (${options.maxRedirects}) [TOO_MANY_REDIRECTS].`
          );
        }
        let resolvedLocation: string;
        try {
          resolvedLocation = new URL(location, currentUrl).href;
        } catch {
          throw new Error('Web fetch received malformed redirect Location [INVALID_URL].');
        }
        currentUrl = validatePublicWebUrl(resolvedLocation, WEB_FETCH_TOOL_NAME);
        continue;
      }

      break;
    }

    if (response.status < 200 || response.status >= 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Web fetch failed with HTTP ${response.status} [HTTP_ERROR].`);
    }

    const rawContentType = response.headers.get('content-type') ?? '';
    const classified = classifyContentType(rawContentType);
    if (!classified.kind) {
      await response.body?.cancel().catch(() => undefined);
      const safeMime = classified.mime.replace(/[\0\r\n]/gu, '').slice(0, 64) || 'unknown';
      throw new Error(`Unsupported content type "${safeMime}" [UNSUPPORTED_CONTENT_TYPE].`);
    }

    const { bytes, cut } = await readResponseBytesCapped(
      response,
      options.maxResponseBytes,
      combinedSignal
    );

    if (!classified.hadContentType && bytes.includes(0)) {
      throw new Error('Unsupported binary response content [UNSUPPORTED_CONTENT_TYPE].');
    }

    const decoded = decodeWebBytes(bytes, rawContentType, classified.kind === 'html');
    let title: string | undefined;
    let fullText: string;

    if (classified.kind === 'html') {
      const briefing = extractHtmlBriefing(decoded, stripUrlHash(currentUrl));
      title = briefing.title;
      fullText = briefing.markdown;
    } else if (classified.kind === 'json') {
      if (!cut) {
        try {
          const parsedJson: unknown = JSON.parse(decoded);
          fullText = JSON.stringify(parsedJson, null, 2);
        } catch {
          fullText = decoded;
        }
      } else {
        fullText = decoded;
      }
    } else {
      fullText = decoded;
    }

    const paged = slicePageByCodePointsAndUtf8Bytes(
      fullText,
      requestedOffset,
      options.maxPageChars,
      options.maxPageBytes
    );
    const safeFinalUrl = formatSafeUrlForDisplay(currentUrl);
    const formatted = formatFetchOutput({
      url: safeFinalUrl,
      status: response.status,
      contentType: classified.mime,
      ...(title ? { title } : {}),
      text: paged.slice,
      offset: requestedOffset,
      returnedChars: paged.returnedChars,
      totalChars: paged.totalChars,
      ...(paged.nextOffset !== undefined ? { nextOffset: paged.nextOffset } : {}),
      bodyCut: cut,
    });

    return {
      content: [{ type: 'text' as const, text: formatted }],
      details: {
        url: safeFinalUrl,
        status: response.status,
        contentType: classified.mime,
        ...(title ? { title } : {}),
        offset: requestedOffset,
        totalChars: paged.totalChars,
        returnedChars: paged.returnedChars,
        ...(paged.nextOffset !== undefined ? { nextOffset: paged.nextOffset } : {}),
        hasMore: paged.nextOffset !== undefined,
        bodyCut: cut,
      },
    };
  } catch (error) {
    if (signal?.aborted) {
      throw new Error(`Tool "${WEB_FETCH_TOOL_NAME}" execution aborted [EXECUTION_ABORTED].`);
    }
    const abortState = isAbortOrTimeoutError(error);
    if (timeoutSignal.aborted || abortState.timedOut) {
      throw new Error(`Web fetch timed out after ${options.timeoutMs} ms [WEB_FETCH_TIMEOUT].`);
    }
    if (abortState.aborted) {
      throw new Error(`Tool "${WEB_FETCH_TOOL_NAME}" execution aborted [EXECUTION_ABORTED].`);
    }
    throw error;
  } finally {
    await Promise.allSettled(dispatchers.map((dispatcher) => dispatcher.destroy()));
  }
}

const WebFetchParameters = Type.Object(
  {
    url: Type.String({
      description: 'Absolute public http(s) URL to fetch (no private/local hosts or credentials).',
    }),
    offset: Type.Optional(
      Type.Integer({
        minimum: 0,
        description: 'Optional 0-indexed Unicode character offset to continue reading a long page.',
      })
    ),
  },
  { additionalProperties: false }
);

/**
 * Package-internal factory allowing `@mini-butty/engine/testing` to attach a controlled test
 * transport/lookup while keeping all production validation, public-IP enforcement, redirect
 * re-checking, byte/time caps, pagination, and M3.2 approval inspection intact.
 */
export function createWebFetchToolWithTransport(
  options: CreateWebFetchToolOptions = {},
  transport?: InternalWebFetchTransport
) {
  const normalized = normalizeOptions(options);

  const tool = defineTool<typeof WebFetchParameters, WebFetchDetails>({
    name: WEB_FETCH_TOOL_NAME,
    label: 'Web Fetch',
    description:
      'Fetch a public http(s) page and return clean readable text/markdown briefing, title, final URL, and pagination offset. Private/local addresses and credentials are refused.',
    promptSnippet:
      'Fetch a public http(s) URL and read bounded text/markdown/JSON content with offset pagination.',
    parameters: WebFetchParameters,
    executionMode: 'parallel',
    prepareArguments(rawArgs: unknown): WebFetchParams {
      const validated = validateFetchArgs(rawArgs);
      return {
        url: validated.parsedUrl.href,
        ...(validated.offset !== undefined ? { offset: validated.offset } : {}),
      };
    },
    async execute(_toolCallId, params, signal) {
      return executeWebFetchCore({
        rawParams: params,
        options: normalized,
        ...(transport !== undefined ? { transport } : {}),
        signal,
      });
    },
  });

  registerToolApprovalInspector(tool, {
    inspect(rawParams): HostToolTargetInspection {
      const validated = validateFetchArgs(rawParams);
      const host = normalizeUrlHostname(validated.parsedUrl);
      if (isRestrictedHostname(host) || (isIP(host) !== 0 && !isPublicIpAddress(host))) {
        throw new Error('Refusing to fetch non-public or restricted address [NON_PUBLIC_ADDRESS].');
      }
      const targetKey = buildUrlTargetKey(validated.parsedUrl);
      const displayTarget = formatSafeUrlForDisplay(validated.parsedUrl);

      return {
        targetKey,
        targetKind: 'resource',
        displayTarget,
        action: WEB_FETCH_TOOL_NAME,
        impact:
          'Fetch a public HTTP(S) resource (outbound GET; returns untrusted web content without forwarding host credentials).',
        allowAlwaysScopes: [
          {
            scopeId: 'web_fetch:exact',
            kind: 'resource',
            resourceKey: targetKey,
            displayTarget,
          },
        ],
        verifyBinding() {
          const reValidated = validateFetchArgs(rawParams);
          if (buildUrlTargetKey(reValidated.parsedUrl) !== targetKey) {
            throw new Error(
              'Resource target binding changed after approval inspection [TARGET_BINDING_CHANGED].'
            );
          }
        },
      };
    },
    executeBound(_toolCallId, params, signal) {
      return executeWebFetchCore({
        rawParams: params,
        options: normalized,
        ...(transport !== undefined ? { transport } : {}),
        signal,
      });
    },
  });

  return tool;
}

/**
 * Creates an opt-in restricted `web_fetch` tool using Node DNS + pinned `undici` connections.
 * Strictly refuses loopback/private/link-local addresses, embedded credentials, env proxies,
 * unsupported binary content types, and unsafe redirects.
 */
export function createWebFetchTool(options: CreateWebFetchToolOptions = {}) {
  return createWebFetchToolWithTransport(options);
}
