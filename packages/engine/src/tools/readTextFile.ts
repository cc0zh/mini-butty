import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { registerToolApprovalInspector } from '../host/approvalInspector.js';
import type { HostToolTargetInspection } from '../host/types.js';
import {
  assertAllowedArgKeys,
  buildFileAndDirAllowAlwaysScopes,
  createInternalResourceScope,
  DEFAULT_FILE_TOOL_MAX_BYTES,
  type InternalResourceScope,
  isAllowAlwaysScopeCurrentlyValid,
  normalizeComparisonKey,
  type ResourceScopeOptions,
  type ResourceScopeSnapshot,
  readUtf8TextBufferAndDecode,
  resolveAndVerifyExistingTarget,
  validatePositiveLimitArg,
  validatePositiveToolOption,
  validateToolPathValue,
} from './fileScope.js';

export const READ_TEXT_FILE_TOOL_NAME = 'read_text_file';
export const DEFAULT_READ_TEXT_FILE_MAX_BYTES = DEFAULT_FILE_TOOL_MAX_BYTES;
const ALLOWED_ARG_KEYS = new Set(['path', 'offset', 'limit']);

export type ReadResourceScopeOptions = ResourceScopeOptions;
export type ReadResourceScopeSnapshot = ResourceScopeSnapshot;

export interface ReadResourceScope {
  readonly scopeKind?: 'read';
  /** Returns an immutable snapshot of currently active authorized files and directories. */
  getAuthorizedResources(): ReadResourceScopeSnapshot;
  /** Checks whether `targetPath` is currently authorized without reading file contents. */
  isAuthorizedPath(targetPath: string): boolean;
  /** Revokes an explicit file grant without affecting other authorized files or directories. */
  revokeFile(filePath: string): boolean;
  /** Revokes an explicit directory grant without affecting other authorized directories or files. */
  revokeDirectory(dirPath: string): boolean;
  /** Revokes all file and directory grants in this scope. */
  revokeAll(): void;
}

export interface CreateReadTextFileToolOptions {
  /** Per-session explicit read resource scope (must be explicitly configured; default-deny). */
  readonly scope: ReadResourceScope;
  /** Maximum readable file size in bytes checked at fstat metadata stage. Default: 1 MiB. */
  readonly maxFileBytes?: number;
}

export interface ReadTextFileParams {
  readonly path: string;
  readonly offset?: number;
  readonly limit?: number;
}

export interface ReadTextFileDetails {
  readonly byteLength: number;
  readonly totalLines: number;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly hasMoreLines?: boolean;
  readonly truncated: boolean;
}

const INTERNAL_READ_SCOPES = new WeakMap<ReadResourceScope, InternalResourceScope>();

export function getInternalReadScope(
  scope: ReadResourceScope,
  callerName: string
): InternalResourceScope {
  const internalScope = INTERNAL_READ_SCOPES.get(scope);
  if (!internalScope) {
    throw new Error(
      `${callerName} requires a ReadResourceScope created by createReadResourceScope().`
    );
  }
  return internalScope;
}

/**
 * Creates an explicit, per-session default-deny read resource scope authorizing only
 * explicitly listed files and/or directories, with independent per-resource revocation.
 */
export function createReadResourceScope(options: ReadResourceScopeOptions = {}): ReadResourceScope {
  const store = createInternalResourceScope('read', 'ReadResourceScope', options);
  const scope: ReadResourceScope = {
    scopeKind: 'read',
    getAuthorizedResources: store.getAuthorizedResources,
    isAuthorizedPath: (targetPath) => store.isAuthorizedPath(targetPath, false),
    revokeFile: store.revokeFile,
    revokeDirectory: store.revokeDirectory,
    revokeAll: store.revokeAll,
  };
  INTERNAL_READ_SCOPES.set(scope, store.internal);
  return scope;
}

const ReadTextFileParameters = Type.Object(
  {
    path: Type.String({
      description:
        'Path to an explicitly authorized UTF-8 text file (absolute path, or relative to an authorized input directory).',
    }),
    offset: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: 'Optional 1-indexed line number to start reading from.',
      })
    ),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: 'Optional maximum number of lines to read.',
      })
    ),
  },
  { additionalProperties: false }
);

function validateReadArgs(rawArgs: unknown): ReadTextFileParams {
  const args = assertAllowedArgKeys(rawArgs, ALLOWED_ARG_KEYS, READ_TEXT_FILE_TOOL_NAME);
  const trimmedPath = validateToolPathValue(args.path, READ_TEXT_FILE_TOOL_NAME);
  const offset = validatePositiveLimitArg(args.offset, 'offset', READ_TEXT_FILE_TOOL_NAME);
  const limit = validatePositiveLimitArg(args.limit, 'limit', READ_TEXT_FILE_TOOL_NAME);

  return {
    path: trimmedPath,
    ...(offset !== undefined ? { offset } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function splitTextLines(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const normalized = text.replace(/\r\n/g, '\n');
  const withoutTrailingNewline = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return withoutTrailingNewline.split('\n');
}

async function executeReadTextFileCore(params: {
  readonly rawParams: unknown;
  readonly internalScope: InternalResourceScope;
  readonly maxFileBytes: number;
  readonly signal: AbortSignal | undefined;
  readonly expectedTargetKey?: string;
}) {
  const { rawParams, internalScope, maxFileBytes, signal, expectedTargetKey } = params;
  const validated = validateReadArgs(rawParams);
  const canonicalPath = await resolveAndVerifyExistingTarget(
    validated.path,
    internalScope,
    signal,
    { toolName: READ_TEXT_FILE_TOOL_NAME, verb: 'read', allowDirTarget: false }
  );
  if (
    expectedTargetKey !== undefined &&
    normalizeComparisonKey(canonicalPath) !== expectedTargetKey
  ) {
    throw new Error(
      'Resource target binding changed after approval inspection [TARGET_BINDING_CHANGED].'
    );
  }
  const { text: fullText, byteLength } = await readUtf8TextBufferAndDecode(
    canonicalPath,
    internalScope,
    maxFileBytes,
    signal,
    { toolName: READ_TEXT_FILE_TOOL_NAME, verb: 'read', ignoreBom: false }
  );

  const lines = splitTextLines(fullText);
  const totalLines = lines.length;

  if (validated.offset === undefined && validated.limit === undefined) {
    return {
      content: [{ type: 'text' as const, text: fullText }],
      details: {
        byteLength,
        totalLines,
        truncated: false,
      },
    };
  }

  const startLine = validated.offset ?? 1;
  if (totalLines === 0) {
    if (startLine > 1) {
      throw new Error('Requested line offset exceeds file line count [OFFSET_OUT_OF_RANGE].');
    }
    return {
      content: [{ type: 'text' as const, text: '' }],
      details: {
        byteLength: 0,
        totalLines: 0,
        startLine: 1,
        endLine: 0,
        hasMoreLines: false,
        truncated: false,
      },
    };
  }

  const startIndex = startLine - 1;
  if (startIndex >= totalLines) {
    throw new Error('Requested line offset exceeds file line count [OFFSET_OUT_OF_RANGE].');
  }

  const endIndex =
    validated.limit !== undefined ? Math.min(totalLines, startIndex + validated.limit) : totalLines;
  const selectedText = lines.slice(startIndex, endIndex).join('\n');
  const hasMoreLines = endIndex < totalLines;

  return {
    content: [{ type: 'text' as const, text: selectedText }],
    details: {
      byteLength: Buffer.byteLength(selectedText, 'utf8'),
      totalLines,
      startLine,
      endLine: endIndex,
      hasMoreLines,
      truncated: hasMoreLines,
    },
  };
}

/**
 * Creates a single, restricted read-only UTF-8 text file tool bound to an explicit
 * `ReadResourceScope`. Default-deny: never reads outside authorized files/directories,
 * never falls back to `process.cwd()`, `~`, or logical `workspace`, and never echoes
 * unrelated host paths or contents on rejection.
 */
export function createReadTextFileTool(options: CreateReadTextFileToolOptions) {
  if (typeof options !== 'object' || options === null) {
    throw new Error('createReadTextFileTool options object with scope is required.');
  }
  const internalScope = getInternalReadScope(options.scope, 'createReadTextFileTool');
  const maxFileBytes =
    options.maxFileBytes !== undefined
      ? validatePositiveToolOption(options.maxFileBytes, 'maxFileBytes')
      : DEFAULT_READ_TEXT_FILE_MAX_BYTES;

  const tool = defineTool<typeof ReadTextFileParameters, ReadTextFileDetails>({
    name: READ_TEXT_FILE_TOOL_NAME,
    label: 'Read Text File',
    description:
      'Read UTF-8 text content from an explicitly authorized file or directory. Read-only; unauthorized paths and binary files are rejected.',
    promptSnippet: 'Read UTF-8 text from explicitly authorized files or directories only.',
    parameters: ReadTextFileParameters,
    executionMode: 'parallel',
    prepareArguments(rawArgs: unknown) {
      return validateReadArgs(rawArgs);
    },
    async execute(_toolCallId, params, signal) {
      return executeReadTextFileCore({
        rawParams: params,
        internalScope,
        maxFileBytes,
        signal,
      });
    },
  });

  registerToolApprovalInspector(tool, {
    async inspect(rawParams, signal): Promise<HostToolTargetInspection> {
      const validated = validateReadArgs(rawParams);
      const canonicalPath = await resolveAndVerifyExistingTarget(
        validated.path,
        internalScope,
        signal,
        { toolName: READ_TEXT_FILE_TOOL_NAME, verb: 'read', allowDirTarget: false }
      );
      const targetKey = normalizeComparisonKey(canonicalPath);
      const allowAlwaysScopes = buildFileAndDirAllowAlwaysScopes(
        internalScope,
        canonicalPath,
        'file'
      );

      return {
        targetKey,
        targetKind: 'file',
        displayTarget: canonicalPath,
        action: READ_TEXT_FILE_TOOL_NAME,
        impact: 'Read UTF-8 text content from the authorized target file.',
        allowAlwaysScopes,
        isScopeCurrentlyValid(scopeOption) {
          return isAllowAlwaysScopeCurrentlyValid(
            internalScope,
            scopeOption,
            canonicalPath,
            'file'
          );
        },
        async verifyBinding(verifySignal) {
          const reResolved = await resolveAndVerifyExistingTarget(
            validated.path,
            internalScope,
            verifySignal,
            { toolName: READ_TEXT_FILE_TOOL_NAME, verb: 'read', allowDirTarget: false }
          );
          if (normalizeComparisonKey(reResolved) !== targetKey) {
            throw new Error(
              'Resource target binding changed after approval inspection [TARGET_BINDING_CHANGED].'
            );
          }
        },
        subscribeInvalidation(listener) {
          internalScope.changeListeners.add(listener);
          return () => {
            internalScope.changeListeners.delete(listener);
          };
        },
      };
    },
    executeBound(_toolCallId, params, signal, _onUpdate, _ctx, expectedTargetKey) {
      return executeReadTextFileCore({
        rawParams: params,
        internalScope,
        maxFileBytes,
        signal,
        expectedTargetKey,
      });
    },
  });

  return tool;
}
