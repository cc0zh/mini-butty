/**
 * Restricted pure-computation tool built on `@earendil-works/pi-codemode@1.10.0` (MIT,
 * Earendil Works) and `quickjs-wasi@3.6.2` (MIT, Vercel, Inc.).
 *
 * Functionally aligned with EnsoCode's `isolated_sandbox` / codemode execution engine,
 * implemented directly against the upstream MIT package's public API (`CodemodeSandbox`,
 * `parseCodemodeSource`) without copying AGPL-3.0-only EnsoCode host glue.
 *
 * Security & isolation boundary:
 * - Executes inside QuickJS-NG compiled to WebAssembly (`quickjs-wasi`) inside a dedicated
 *   `node:worker_threads` Worker per invocation (`CodemodeSandbox` with zero tools and zero globals).
 * - Grants NO host filesystem, network, environment/credential, process execution, or tool-bridge
 *   capabilities, and never falls back to host `eval` / `Function` / `node:vm`.
 * - Enforces bounded code/input/output sizes, QuickJS heap `memoryLimitBytes`, clamped wall-clock
 *   `timeoutMs`, and `AbortSignal` termination + sandbox cleanup.
 */

import {
  CodemodeSandbox,
  CodemodeSourceError,
  parseCodemodeSource,
} from '@earendil-works/pi-codemode';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

export const ISOLATED_COMPUTE_TOOL_NAME = 'isolated_compute';
export const DEFAULT_ISOLATED_COMPUTE_TIMEOUT_MS = 10_000;
export const MAX_ISOLATED_COMPUTE_TIMEOUT_MS = 30_000;
export const DEFAULT_ISOLATED_COMPUTE_MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
export const DEFAULT_ISOLATED_COMPUTE_MAX_CODE_BYTES = 64 * 1024;
export const DEFAULT_ISOLATED_COMPUTE_MAX_INPUT_BYTES = 256 * 1024;
export const DEFAULT_ISOLATED_COMPUTE_MAX_OUTPUT_BYTES = 32 * 1024;
export const DEFAULT_ISOLATED_COMPUTE_MAX_LOG_ITEMS = 64;

const ALLOWED_ARG_KEYS = new Set(['code', 'input']);

export interface CreateIsolatedComputeToolOptions {
  /** Default per-call timeout in ms. Default: 10000. */
  readonly defaultTimeoutMs?: number;
  /** Hard ceiling for per-call timeout (including script `// @options:` overrides). Default: 30000. */
  readonly maxTimeoutMs?: number;
  /** QuickJS VM heap limit in bytes. Default: 64 MiB. */
  readonly memoryLimitBytes?: number;
  /** Maximum UTF-8 bytes of `code`. Default: 64 KiB. */
  readonly maxCodeBytes?: number;
  /** Maximum UTF-8 bytes of JSON-serialized `input`. Default: 256 KiB. */
  readonly maxInputBytes?: number;
  /** Maximum UTF-8 bytes of JSON-serialized structured output payload. Default: 32 KiB. */
  readonly maxOutputBytes?: number;
  /** Maximum number of `text()` / `console.*` log entries retained in output. Default: 64. */
  readonly maxLogItems?: number;
}

export interface IsolatedComputeParams {
  readonly code: string;
  readonly input?: unknown;
}

export interface IsolatedComputeResultPayload {
  readonly ok: true;
  readonly value: unknown;
  readonly logs?: readonly string[];
}

export interface IsolatedComputeDetails {
  readonly ok: true;
  readonly value: unknown;
  readonly logCount: number;
  readonly outputBytes: number;
}

interface NormalizedOptions {
  readonly defaultTimeoutMs: number;
  readonly maxTimeoutMs: number;
  readonly memoryLimitBytes: number;
  readonly maxCodeBytes: number;
  readonly maxInputBytes: number;
  readonly maxOutputBytes: number;
  readonly maxLogItems: number;
}

function assertPositiveSafeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${label} "${String(value)}": expected a positive safe integer.`);
  }
  return value;
}

function normalizeOptions(options: CreateIsolatedComputeToolOptions): NormalizedOptions {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new Error('createIsolatedComputeTool options must be an object when provided.');
  }
  const maxTimeoutMs =
    options.maxTimeoutMs !== undefined
      ? assertPositiveSafeInteger(options.maxTimeoutMs, 'maxTimeoutMs')
      : MAX_ISOLATED_COMPUTE_TIMEOUT_MS;
  const defaultTimeoutMs =
    options.defaultTimeoutMs !== undefined
      ? assertPositiveSafeInteger(options.defaultTimeoutMs, 'defaultTimeoutMs')
      : Math.min(DEFAULT_ISOLATED_COMPUTE_TIMEOUT_MS, maxTimeoutMs);
  if (defaultTimeoutMs > maxTimeoutMs) {
    throw new Error(
      `Invalid defaultTimeoutMs (${defaultTimeoutMs}): must be <= maxTimeoutMs (${maxTimeoutMs}).`
    );
  }

  return {
    defaultTimeoutMs,
    maxTimeoutMs,
    memoryLimitBytes:
      options.memoryLimitBytes !== undefined
        ? assertPositiveSafeInteger(options.memoryLimitBytes, 'memoryLimitBytes')
        : DEFAULT_ISOLATED_COMPUTE_MEMORY_LIMIT_BYTES,
    maxCodeBytes:
      options.maxCodeBytes !== undefined
        ? assertPositiveSafeInteger(options.maxCodeBytes, 'maxCodeBytes')
        : DEFAULT_ISOLATED_COMPUTE_MAX_CODE_BYTES,
    maxInputBytes:
      options.maxInputBytes !== undefined
        ? assertPositiveSafeInteger(options.maxInputBytes, 'maxInputBytes')
        : DEFAULT_ISOLATED_COMPUTE_MAX_INPUT_BYTES,
    maxOutputBytes:
      options.maxOutputBytes !== undefined
        ? assertPositiveSafeInteger(options.maxOutputBytes, 'maxOutputBytes')
        : DEFAULT_ISOLATED_COMPUTE_MAX_OUTPUT_BYTES,
    maxLogItems:
      options.maxLogItems !== undefined
        ? assertPositiveSafeInteger(options.maxLogItems, 'maxLogItems')
        : DEFAULT_ISOLATED_COMPUTE_MAX_LOG_ITEMS,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function validateJsonCompatibleValue(value: unknown, seen = new WeakSet<object>()): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(
        'Invalid isolated_compute input: non-finite numbers (NaN/Infinity) are not allowed [INVALID_INPUT].'
      );
    }
    return;
  }
  if (typeof value !== 'object') {
    throw new Error(
      `Invalid isolated_compute input: unsupported value type "${typeof value}" [INVALID_INPUT].`
    );
  }
  if (seen.has(value)) {
    throw new Error(
      'Invalid isolated_compute input: circular references are not allowed [INVALID_INPUT].'
    );
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item === undefined) {
          throw new Error(
            'Invalid isolated_compute input: undefined array elements are not allowed [INVALID_INPUT].'
          );
        }
        validateJsonCompatibleValue(item, seen);
      }
      return;
    }
    if (!isPlainRecord(value)) {
      throw new Error(
        'Invalid isolated_compute input: only plain objects and arrays are allowed [INVALID_INPUT].'
      );
    }
    for (const key of Object.keys(value)) {
      const child = value[key];
      if (child !== undefined) {
        validateJsonCompatibleValue(child, seen);
      }
    }
  } finally {
    seen.delete(value);
  }
}

interface ValidatedComputeCall {
  readonly scriptCode: string;
  readonly timeoutMs: number;
  readonly inputJson?: string;
}

function validateAndPrepareComputeCall(
  rawArgs: unknown,
  limits: NormalizedOptions
): ValidatedComputeCall {
  if (!isPlainRecord(rawArgs)) {
    throw new Error(
      'Invalid isolated_compute arguments: expected a plain object [INVALID_ARGUMENTS].'
    );
  }
  for (const key of Object.keys(rawArgs)) {
    if (!ALLOWED_ARG_KEYS.has(key)) {
      throw new Error(
        `Invalid isolated_compute arguments: unsupported field "${key}" [INVALID_ARGUMENTS].`
      );
    }
  }

  const rawCode = rawArgs.code;
  if (typeof rawCode !== 'string' || rawCode.trim().length === 0) {
    throw new Error(
      'Invalid isolated_compute arguments: code must be a non-empty string [INVALID_CODE].'
    );
  }
  if (Buffer.byteLength(rawCode, 'utf8') > limits.maxCodeBytes) {
    throw new Error(
      `Invalid isolated_compute arguments: code exceeds maxCodeBytes (${limits.maxCodeBytes}) [CODE_TOO_LARGE].`
    );
  }

  let parsedCode: string;
  let requestedTimeoutMs: number | undefined;
  try {
    const parsed = parseCodemodeSource(rawCode);
    parsedCode = parsed.code;
    requestedTimeoutMs = parsed.options.timeoutMs;
  } catch (error) {
    const detail = error instanceof CodemodeSourceError ? error.message : String(error);
    throw new Error(`Invalid isolated_compute code: ${detail} [INVALID_CODE].`);
  }

  const timeoutMs =
    requestedTimeoutMs !== undefined
      ? Math.min(requestedTimeoutMs, limits.maxTimeoutMs)
      : limits.defaultTimeoutMs;

  let inputJson: string | undefined;
  if ('input' in rawArgs && rawArgs.input !== undefined) {
    validateJsonCompatibleValue(rawArgs.input);
    try {
      inputJson = JSON.stringify(rawArgs.input);
    } catch {
      throw new Error('Invalid isolated_compute input: must be JSON-serializable [INVALID_INPUT].');
    }
    if (inputJson === undefined) {
      throw new Error('Invalid isolated_compute input: must be JSON-serializable [INVALID_INPUT].');
    }
    if (Buffer.byteLength(inputJson, 'utf8') > limits.maxInputBytes) {
      throw new Error(
        `Invalid isolated_compute input: serialized input exceeds maxInputBytes (${limits.maxInputBytes}) [INPUT_TOO_LARGE].`
      );
    }
  }

  return {
    scriptCode: parsedCode,
    timeoutMs,
    ...(inputJson !== undefined ? { inputJson } : {}),
  };
}

function buildInputDeclaration(inputJson: string | undefined): string {
  if (inputJson === undefined) {
    return '"use strict";const input = undefined;';
  }
  const jsonLiteral = JSON.stringify(inputJson)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  // Single-line strict-mode header + iterative deep-freeze keeps line numbers aligned with user code.
  return `"use strict";const input = (()=>{const r=JSON.parse(${jsonLiteral});const s=[r];while(s.length){const v=s.pop();if(v&&typeof v==="object"&&!Object.isFrozen(v)){Object.freeze(v);for(const k of Object.keys(v))s.push(v[k]);}}return r;})();`;
}

const IsolatedComputeParameters = Type.Object(
  {
    code: Type.String({
      description:
        'Pure JavaScript async function body executed inside an isolated QuickJS-NG WASM sandbox. Reads optional frozen `input` and uses `return` for the JSON-serializable result.',
    }),
    input: Type.Optional(
      Type.Unknown({
        description:
          'Optional bounded JSON-serializable data exposed inside the sandbox as frozen `input`.',
      })
    ),
  },
  { additionalProperties: false }
);

/**
 * Creates an explicitly opt-in, pure-computation custom tool backed by `@earendil-works/pi-codemode`
 * (`quickjs-wasi` inside a dedicated worker thread) with zero host tools, filesystem, network,
 * environment/credential, or process capabilities.
 */
export function createIsolatedComputeTool(options: CreateIsolatedComputeToolOptions = {}) {
  const limits = normalizeOptions(options);

  return defineTool<typeof IsolatedComputeParameters, IsolatedComputeDetails>({
    name: ISOLATED_COMPUTE_TOOL_NAME,
    label: 'Isolated Compute',
    description:
      'Execute pure JavaScript computation over optional bounded JSON input inside an isolated QuickJS-NG WASM sandbox (no filesystem, network, env, or tool access) and return bounded JSON.',
    promptSnippet:
      'Run pure, isolated JavaScript computation over bounded JSON input inside a QuickJS WASM sandbox.',
    parameters: IsolatedComputeParameters,
    executionMode: 'parallel',
    prepareArguments(rawArgs: unknown): IsolatedComputeParams {
      // Validate shape/bounds early; full source/input preparation runs on execute().
      validateAndPrepareComputeCall(rawArgs, limits);
      return rawArgs as IsolatedComputeParams;
    },
    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) {
        throw new Error('Isolated compute execution aborted [EXECUTION_ABORTED].');
      }

      const prepared = validateAndPrepareComputeCall(params, limits);
      const scriptWithInput = `${buildInputDeclaration(prepared.inputJson)}${prepared.scriptCode}`;

      const sandbox = new CodemodeSandbox({
        tools: [],
        globals: [],
        memoryLimitBytes: limits.memoryLimitBytes,
        timeoutMs: prepared.timeoutMs,
      });

      try {
        const result = await sandbox.execute(scriptWithInput, {
          timeoutMs: prepared.timeoutMs,
          ...(signal !== undefined ? { signal } : {}),
        });

        if (signal?.aborted) {
          throw new Error('Isolated compute execution aborted [EXECUTION_ABORTED].');
        }

        if (!result.ok) {
          if (result.error.kind === 'aborted') {
            throw new Error('Isolated compute execution aborted [EXECUTION_ABORTED].');
          }
          if (result.error.kind === 'timeout') {
            throw new Error(
              `Isolated compute execution timed out after ${prepared.timeoutMs} ms [COMPUTE_TIMEOUT].`
            );
          }
          if (result.error.kind === 'script') {
            const label = result.error.name ?? 'Error';
            throw new Error(
              `Isolated compute script error (${label}): ${result.error.message} [COMPUTE_SCRIPT_ERROR].`
            );
          }
          throw new Error(
            `Isolated compute sandbox error: ${result.error.message} [COMPUTE_SANDBOX_ERROR].`
          );
        }

        const logs: string[] = [];
        for (const item of result.output) {
          if (item.type !== 'text') {
            throw new Error(
              'Isolated compute does not support non-text output items [UNSUPPORTED_OUTPUT].'
            );
          }
          if (logs.length >= limits.maxLogItems) {
            throw new Error(
              `Isolated compute exceeded maxLogItems (${limits.maxLogItems}) [OUTPUT_TOO_LARGE].`
            );
          }
          logs.push(item.text);
        }

        const payload: IsolatedComputeResultPayload = {
          ok: true,
          value: result.value === undefined ? null : result.value,
          ...(logs.length > 0 ? { logs } : {}),
        };

        let json: string | undefined;
        try {
          json = JSON.stringify(payload);
        } catch {
          throw new Error(
            'Isolated compute produced non-JSON-serializable output [INVALID_OUTPUT].'
          );
        }
        if (json === undefined) {
          throw new Error(
            'Isolated compute produced non-JSON-serializable output [INVALID_OUTPUT].'
          );
        }

        const outputBytes = Buffer.byteLength(json, 'utf8');
        if (outputBytes > limits.maxOutputBytes) {
          throw new Error(
            `Isolated compute output (${outputBytes} bytes) exceeded maxOutputBytes (${limits.maxOutputBytes}) [OUTPUT_TOO_LARGE].`
          );
        }

        return {
          content: [{ type: 'text', text: json }],
          details: {
            ok: true,
            value: payload.value,
            logCount: logs.length,
            outputBytes,
          },
        };
      } finally {
        await sandbox.close();
      }
    },
  });
}
