import { createHash } from 'node:crypto';
import fsPromises from 'node:fs/promises';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { registerToolApprovalInspector } from '../host/approvalInspector.js';
import type { HostApprovalScopeOption, HostToolTargetInspection } from '../host/types.js';
import {
  accessDeniedError,
  assertAllowedArgKeys,
  assertNotAborted,
  buildFileAndDirAllowAlwaysScopes,
  buildScopeFingerprint,
  DEFAULT_FILE_TOOL_MAX_BYTES,
  type InternalResourceScope,
  isAllowAlwaysScopeCurrentlyValid,
  matchSimpleGlob,
  normalizeComparisonKey,
  readUtf8TextBufferAndDecode,
  resolveAndVerifyExistingTarget,
  resolveMaxResultsArg,
  validatePositiveLimitArg,
  validatePositiveToolOption,
  validateToolPathValue,
  walkAuthorizedScopedFiles,
} from './fileScope.js';
import { getInternalReadScope, type ReadResourceScope } from './readTextFile.js';

export const GREP_TEXT_TOOL_NAME = 'grep_text';
export const DEFAULT_GREP_TEXT_MAX_RESULTS = 100;
export const DEFAULT_GREP_TEXT_MAX_LINE_PREVIEW_CHARS = 240;
export const DEFAULT_GREP_TEXT_MAX_DEPTH = 20;
export const DEFAULT_GREP_TEXT_MAX_VISITED = 10_000;
const MAX_QUERY_LENGTH = 1000;
const MAX_FILE_PATTERN_LENGTH = 256;
const ALLOWED_ARG_KEYS = new Set(['query', 'path', 'filePattern', 'caseSensitive', 'maxResults']);

export interface CreateGrepTextToolOptions {
  /** Per-session explicit read resource scope (must be explicitly configured; default-deny). */
  readonly scope: ReadResourceScope;
  /** Maximum readable file size in bytes per file. Default: 1 MiB. */
  readonly maxFileBytes?: number;
  /** Maximum total matching lines returned. Default: 100. */
  readonly maxResults?: number;
  /** Maximum directory recursion depth. Default: 20. */
  readonly maxDepth?: number;
  /** Maximum directory entries visited per call. Default: 10000. */
  readonly maxVisitedEntries?: number;
  /** Maximum Unicode code points in a single line preview snippet. Default: 240. */
  readonly maxLinePreviewChars?: number;
}

export interface GrepTextParams {
  readonly query: string;
  readonly path?: string;
  readonly filePattern?: string;
  readonly caseSensitive?: boolean;
  readonly maxResults?: number;
}

export interface GrepTextMatch {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly preview: string;
}

export interface GrepTextDetails {
  readonly matches: readonly GrepTextMatch[];
  readonly totalMatches: number;
  readonly truncated: boolean;
  readonly truncationReason?: 'max_results' | 'max_visited' | 'max_depth';
  readonly skippedBinaryFiles: number;
  readonly skippedLargeFiles: number;
  readonly skippedUnsafeLinks: number;
}

const GrepTextParameters = Type.Object(
  {
    query: Type.String({
      description:
        'Non-empty literal substring to search for (literal text matching only; regex is not evaluated).',
    }),
    path: Type.Optional(
      Type.String({
        description:
          'Optional authorized file or directory to search. Omit to search across all authorized read resources.',
      })
    ),
    filePattern: Type.Optional(
      Type.String({
        description: 'Optional simple glob filter (`*`, `?`, `**`) applied to candidate filenames.',
      })
    ),
    caseSensitive: Type.Optional(
      Type.Boolean({
        description: 'Whether literal matching is case-sensitive. Default: true.',
      })
    ),
    maxResults: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: 'Optional maximum number of matching lines to return.',
      })
    ),
  },
  { additionalProperties: false }
);

function validateGrepArgs(rawArgs: unknown): GrepTextParams {
  const args = assertAllowedArgKeys(rawArgs, ALLOWED_ARG_KEYS, GREP_TEXT_TOOL_NAME);

  const query = args.query;
  if (
    typeof query !== 'string' ||
    query.includes('\0') ||
    query.length === 0 ||
    query.length > MAX_QUERY_LENGTH
  ) {
    throw new Error(
      `Invalid ${GREP_TEXT_TOOL_NAME} arguments: query must be a non-empty string <= ${MAX_QUERY_LENGTH} chars without NUL bytes [INVALID_ARGUMENTS].`
    );
  }

  const path =
    args.path !== undefined ? validateToolPathValue(args.path, GREP_TEXT_TOOL_NAME) : undefined;

  let filePattern: string | undefined;
  if (args.filePattern !== undefined) {
    if (
      typeof args.filePattern !== 'string' ||
      args.filePattern.includes('\0') ||
      args.filePattern.trim().length === 0 ||
      args.filePattern.length > MAX_FILE_PATTERN_LENGTH
    ) {
      throw new Error(
        `Invalid ${GREP_TEXT_TOOL_NAME} arguments: filePattern must be a non-empty string <= ${MAX_FILE_PATTERN_LENGTH} chars without NUL bytes [INVALID_ARGUMENTS].`
      );
    }
    filePattern = args.filePattern.trim();
  }

  let caseSensitive: boolean | undefined;
  if (args.caseSensitive !== undefined) {
    if (typeof args.caseSensitive !== 'boolean') {
      throw new Error(
        `Invalid ${GREP_TEXT_TOOL_NAME} arguments: caseSensitive must be a boolean [INVALID_ARGUMENTS].`
      );
    }
    caseSensitive = args.caseSensitive;
  }

  const maxResults = validatePositiveLimitArg(args.maxResults, 'maxResults', GREP_TEXT_TOOL_NAME);

  return {
    query,
    ...(path !== undefined ? { path } : {}),
    ...(filePattern !== undefined ? { filePattern } : {}),
    ...(caseSensitive !== undefined ? { caseSensitive } : {}),
    ...(maxResults !== undefined ? { maxResults } : {}),
  };
}

function buildBoundedLinePreview(
  lineText: string,
  matchUtf16Index: number,
  queryUtf16Length: number,
  maxCodePoints: number
): string {
  const linePoints = Array.from(lineText);
  if (linePoints.length <= maxCodePoints) {
    return lineText;
  }

  // Convert UTF-16 offset to code-point offset so we never split surrogate pairs.
  let cpMatchStart = 0;
  let utf16Pos = 0;
  while (cpMatchStart < linePoints.length && utf16Pos < matchUtf16Index) {
    utf16Pos += linePoints[cpMatchStart]?.length ?? 1;
    cpMatchStart += 1;
  }

  const cpQueryLen = Array.from(
    lineText.slice(matchUtf16Index, matchUtf16Index + queryUtf16Length)
  ).length;
  const contextBudget = Math.max(0, maxCodePoints - cpQueryLen);
  const beforeContext = Math.floor(contextBudget / 2);
  let startCp = Math.max(0, cpMatchStart - beforeContext);
  const endCp = Math.min(linePoints.length, startCp + maxCodePoints);
  if (endCp - startCp < maxCodePoints && startCp > 0) {
    startCp = Math.max(0, endCp - maxCodePoints);
  }

  const prefix = startCp > 0 ? '...' : '';
  const suffix = endCp < linePoints.length ? '...' : '';
  return `${prefix}${linePoints.slice(startCp, endCp).join('')}${suffix}`;
}

async function executeGrepTextCore(params: {
  readonly rawParams: unknown;
  readonly internalScope: InternalResourceScope;
  readonly maxFileBytes: number;
  readonly maxResults: number;
  readonly maxDepth: number;
  readonly maxVisitedEntries: number;
  readonly maxLinePreviewChars: number;
  readonly signal: AbortSignal | undefined;
  readonly expectedTargetKey?: string;
}) {
  const {
    rawParams,
    internalScope,
    maxFileBytes,
    maxResults,
    maxDepth,
    maxVisitedEntries,
    maxLinePreviewChars,
    signal,
    expectedTargetKey,
  } = params;
  const validated = validateGrepArgs(rawParams);
  assertNotAborted(signal, GREP_TEXT_TOOL_NAME);

  if (internalScope.fileGrants.size === 0 && internalScope.dirGrants.size === 0) {
    throw accessDeniedError('read');
  }

  if (validated.path === undefined) {
    const scopeKey = `scope:${createHash('sha256').update(buildScopeFingerprint(internalScope)).digest('hex')}`;
    if (expectedTargetKey !== undefined && scopeKey !== expectedTargetKey) {
      throw new Error(
        'Resource target binding changed after approval inspection [TARGET_BINDING_CHANGED].'
      );
    }
  } else {
    const canonicalTarget = await resolveAndVerifyExistingTarget(
      validated.path,
      internalScope,
      signal,
      { toolName: GREP_TEXT_TOOL_NAME, verb: 'read', allowDirTarget: true }
    );
    if (
      expectedTargetKey !== undefined &&
      normalizeComparisonKey(canonicalTarget) !== expectedTargetKey
    ) {
      throw new Error(
        'Resource target binding changed after approval inspection [TARGET_BINDING_CHANGED].'
      );
    }
  }

  const caseSensitive = validated.caseSensitive ?? true;
  const effectiveMaxResults = resolveMaxResultsArg(validated.maxResults, maxResults);
  const needle = caseSensitive ? validated.query : validated.query.toLowerCase();

  const matches: GrepTextMatch[] = [];
  let skippedBinaryFiles = 0;
  let skippedLargeFiles = 0;
  let hitMaxResults = false;

  const walkResult = await walkAuthorizedScopedFiles(
    {
      internalScope,
      ...(validated.path !== undefined ? { targetPath: validated.path } : {}),
      maxDepth,
      maxVisitedEntries,
      signal,
      toolName: GREP_TEXT_TOOL_NAME,
    },
    async (candidate) => {
      if (
        validated.filePattern !== undefined &&
        !matchSimpleGlob(validated.filePattern, candidate.relativePath)
      ) {
        return 'continue';
      }

      let fileText: string;
      try {
        const decoded = await readUtf8TextBufferAndDecode(
          candidate.canonicalPath,
          internalScope,
          maxFileBytes,
          signal,
          { toolName: GREP_TEXT_TOOL_NAME, verb: 'read', ignoreBom: false }
        );
        fileText = decoded.text;
      } catch (error) {
        if (error instanceof Error) {
          if (error.message.includes('[UNSUPPORTED_BINARY_FILE]')) {
            skippedBinaryFiles += 1;
            return 'continue';
          }
          if (error.message.includes('[FILE_TOO_LARGE]')) {
            skippedLargeFiles += 1;
            return 'continue';
          }
          if (
            error.message.includes('[NOT_REGULAR_FILE]') ||
            error.message.includes('[RESOURCE_NOT_FOUND]')
          ) {
            return 'continue';
          }
        }
        throw error;
      }

      if (fileText.length === 0) {
        return 'continue';
      }

      const normalized = fileText.replace(/\r\n/g, '\n');
      const lines = (normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized).split('\n');

      for (let idx = 0; idx < lines.length; idx += 1) {
        const lineText = lines[idx] ?? '';
        const haystack = caseSensitive ? lineText : lineText.toLowerCase();
        const matchIndex = haystack.indexOf(needle);
        if (matchIndex === -1) {
          continue;
        }
        if (matches.length >= effectiveMaxResults) {
          hitMaxResults = true;
          return 'stop';
        }
        matches.push({
          path: candidate.canonicalPath,
          line: idx + 1,
          column: matchIndex + 1,
          preview: buildBoundedLinePreview(
            lineText,
            matchIndex,
            validated.query.length,
            maxLinePreviewChars
          ),
        });
      }

      return 'continue';
    }
  );

  const truncated = hitMaxResults || walkResult.truncated;
  const truncationReason: GrepTextDetails['truncationReason'] = hitMaxResults
    ? 'max_results'
    : walkResult.truncationReason;
  const text =
    matches.length === 0
      ? 'No matches found.'
      : [
          ...matches.map((m) => `${m.path}:${m.line}:${m.column}: ${m.preview}`),
          ...(truncated ? [`[truncated: ${truncationReason}]`] : []),
        ].join('\n');

  return {
    content: [{ type: 'text' as const, text }],
    details: {
      matches,
      totalMatches: matches.length,
      truncated,
      ...(truncationReason !== undefined ? { truncationReason } : {}),
      skippedBinaryFiles,
      skippedLargeFiles,
      skippedUnsafeLinks: walkResult.skippedUnsafeLinks,
    },
  };
}

/**
 * Creates a restricted read-only literal text search tool bound to `ReadResourceScope`.
 */
export function createGrepTextTool(options: CreateGrepTextToolOptions) {
  if (typeof options !== 'object' || options === null) {
    throw new Error('createGrepTextTool options object with scope is required.');
  }
  const internalScope = getInternalReadScope(options.scope, 'createGrepTextTool');
  const maxFileBytes =
    options.maxFileBytes !== undefined
      ? validatePositiveToolOption(options.maxFileBytes, 'maxFileBytes')
      : DEFAULT_FILE_TOOL_MAX_BYTES;
  const maxResults =
    options.maxResults !== undefined
      ? validatePositiveToolOption(options.maxResults, 'maxResults')
      : DEFAULT_GREP_TEXT_MAX_RESULTS;
  const maxDepth =
    options.maxDepth !== undefined
      ? validatePositiveToolOption(options.maxDepth, 'maxDepth')
      : DEFAULT_GREP_TEXT_MAX_DEPTH;
  const maxVisitedEntries =
    options.maxVisitedEntries !== undefined
      ? validatePositiveToolOption(options.maxVisitedEntries, 'maxVisitedEntries')
      : DEFAULT_GREP_TEXT_MAX_VISITED;
  const maxLinePreviewChars =
    options.maxLinePreviewChars !== undefined
      ? validatePositiveToolOption(options.maxLinePreviewChars, 'maxLinePreviewChars')
      : DEFAULT_GREP_TEXT_MAX_LINE_PREVIEW_CHARS;

  const tool = defineTool<typeof GrepTextParameters, GrepTextDetails>({
    name: GREP_TEXT_TOOL_NAME,
    label: 'Grep Text',
    description:
      'Search UTF-8 text files inside explicitly authorized read resources using literal substring matching (non-regex). Returns file paths, 1-indexed line/column numbers, and bounded line previews.',
    promptSnippet:
      'Search UTF-8 text in explicitly authorized read scope by literal substring match.',
    parameters: GrepTextParameters,
    executionMode: 'parallel',
    prepareArguments(rawArgs: unknown) {
      return validateGrepArgs(rawArgs);
    },
    async execute(_toolCallId, params, signal) {
      return executeGrepTextCore({
        rawParams: params,
        internalScope,
        maxFileBytes,
        maxResults,
        maxDepth,
        maxVisitedEntries,
        maxLinePreviewChars,
        signal,
      });
    },
  });

  registerToolApprovalInspector(tool, {
    async inspect(rawParams, signal): Promise<HostToolTargetInspection> {
      const validated = validateGrepArgs(rawParams);
      assertNotAborted(signal, GREP_TEXT_TOOL_NAME);
      if (internalScope.fileGrants.size === 0 && internalScope.dirGrants.size === 0) {
        throw accessDeniedError('read');
      }

      if (validated.path === undefined) {
        const targetKey = `scope:${createHash('sha256').update(buildScopeFingerprint(internalScope)).digest('hex')}`;
        const scopeOption: HostApprovalScopeOption = {
          scopeId: 'resource',
          kind: 'resource',
          resourceKey: targetKey,
          displayTarget: 'Authorized read scope roots',
        };
        return {
          targetKey,
          targetKind: 'resource',
          displayTarget: 'Authorized read scope roots',
          action: GREP_TEXT_TOOL_NAME,
          impact: 'Search literal text contents across authorized read resources.',
          allowAlwaysScopes: [scopeOption],
          isScopeCurrentlyValid(opt) {
            return (
              opt.kind === 'resource' &&
              opt.resourceKey ===
                `scope:${createHash('sha256').update(buildScopeFingerprint(internalScope)).digest('hex')}` &&
              (internalScope.fileGrants.size > 0 || internalScope.dirGrants.size > 0)
            );
          },
          verifyBinding(verifySignal) {
            assertNotAborted(verifySignal, GREP_TEXT_TOOL_NAME);
            if (internalScope.fileGrants.size === 0 && internalScope.dirGrants.size === 0) {
              throw accessDeniedError('read');
            }
            const currentKey = `scope:${createHash('sha256').update(buildScopeFingerprint(internalScope)).digest('hex')}`;
            if (currentKey !== targetKey) {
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
      }

      const canonicalPath = await resolveAndVerifyExistingTarget(
        validated.path,
        internalScope,
        signal,
        { toolName: GREP_TEXT_TOOL_NAME, verb: 'read', allowDirTarget: true }
      );
      const st = await fsPromises.lstat(canonicalPath);
      const targetKind: 'file' | 'directory' = st.isDirectory() ? 'directory' : 'file';
      const targetKey = normalizeComparisonKey(canonicalPath);
      const allowAlwaysScopes = buildFileAndDirAllowAlwaysScopes(
        internalScope,
        canonicalPath,
        targetKind
      );

      return {
        targetKey,
        targetKind,
        displayTarget: canonicalPath,
        action: GREP_TEXT_TOOL_NAME,
        impact: `Search literal text contents inside authorized ${targetKind}.`,
        allowAlwaysScopes,
        isScopeCurrentlyValid(opt) {
          return isAllowAlwaysScopeCurrentlyValid(internalScope, opt, canonicalPath, targetKind);
        },
        async verifyBinding(verifySignal) {
          const reResolved = await resolveAndVerifyExistingTarget(
            validated.path as string,
            internalScope,
            verifySignal,
            { toolName: GREP_TEXT_TOOL_NAME, verb: 'read', allowDirTarget: true }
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
      return executeGrepTextCore({
        rawParams: params,
        internalScope,
        maxFileBytes,
        maxResults,
        maxDepth,
        maxVisitedEntries,
        maxLinePreviewChars,
        signal,
        expectedTargetKey,
      });
    },
  });

  return tool;
}
