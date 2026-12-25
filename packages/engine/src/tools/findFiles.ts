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
  type InternalResourceScope,
  isAllowAlwaysScopeCurrentlyValid,
  matchSimpleGlob,
  normalizeComparisonKey,
  resolveAndVerifyExistingTarget,
  resolveMaxResultsArg,
  validatePositiveLimitArg,
  validatePositiveToolOption,
  validateToolPathValue,
  walkAuthorizedScopedFiles,
} from './fileScope.js';
import { getInternalReadScope, type ReadResourceScope } from './readTextFile.js';

export const FIND_FILES_TOOL_NAME = 'find_files';
export const DEFAULT_FIND_FILES_MAX_RESULTS = 200;
export const DEFAULT_FIND_FILES_MAX_DEPTH = 20;
export const DEFAULT_FIND_FILES_MAX_VISITED = 10_000;
const MAX_PATTERN_LENGTH = 256;
const ALLOWED_ARG_KEYS = new Set(['pattern', 'path', 'maxResults']);

export interface CreateFindFilesToolOptions {
  /** Per-session explicit read resource scope (must be explicitly configured; default-deny). */
  readonly scope: ReadResourceScope;
  /** Maximum number of matching file paths returned. Default: 200. */
  readonly maxResults?: number;
  /** Maximum directory recursion depth. Default: 20. */
  readonly maxDepth?: number;
  /** Maximum directory entries visited per call. Default: 10000. */
  readonly maxVisitedEntries?: number;
}

export interface FindFilesParams {
  readonly pattern?: string;
  readonly path?: string;
  readonly maxResults?: number;
}

export interface FindFilesDetails {
  readonly files: readonly string[];
  readonly totalReturned: number;
  readonly truncated: boolean;
  readonly truncationReason?: 'max_results' | 'max_visited' | 'max_depth';
  readonly skippedUnsafeLinks: number;
}

const FindFilesParameters = Type.Object(
  {
    pattern: Type.Optional(
      Type.String({
        description:
          'Simple glob pattern supporting `*`, `?`, and `**` (defaults to `*` matching all files). Matches filename when no `/` is present, or relative path otherwise.',
      })
    ),
    path: Type.Optional(
      Type.String({
        description:
          'Optional authorized directory or file to search within. Omit to search across all authorized read resources.',
      })
    ),
    maxResults: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: 'Optional maximum number of matching files to return.',
      })
    ),
  },
  { additionalProperties: false }
);

function validatePatternArg(rawPattern: unknown): string {
  if (rawPattern === undefined) {
    return '*';
  }
  if (
    typeof rawPattern !== 'string' ||
    rawPattern.includes('\0') ||
    rawPattern.trim().length === 0 ||
    rawPattern.length > MAX_PATTERN_LENGTH
  ) {
    throw new Error(
      `Invalid ${FIND_FILES_TOOL_NAME} arguments: pattern must be a non-empty string <= ${MAX_PATTERN_LENGTH} chars without NUL bytes [INVALID_ARGUMENTS].`
    );
  }
  return rawPattern.trim();
}

function validateFindArgs(
  rawArgs: unknown
): FindFilesParams & { readonly resolvedPattern: string } {
  const args = assertAllowedArgKeys(rawArgs, ALLOWED_ARG_KEYS, FIND_FILES_TOOL_NAME);
  const resolvedPattern = validatePatternArg(args.pattern);
  const path =
    args.path !== undefined ? validateToolPathValue(args.path, FIND_FILES_TOOL_NAME) : undefined;
  const maxResults = validatePositiveLimitArg(args.maxResults, 'maxResults', FIND_FILES_TOOL_NAME);

  return {
    ...(args.pattern !== undefined ? { pattern: resolvedPattern } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(maxResults !== undefined ? { maxResults } : {}),
    resolvedPattern,
  };
}

async function executeFindFilesCore(params: {
  readonly rawParams: unknown;
  readonly internalScope: InternalResourceScope;
  readonly maxResults: number;
  readonly maxDepth: number;
  readonly maxVisitedEntries: number;
  readonly signal: AbortSignal | undefined;
  readonly expectedTargetKey?: string;
}) {
  const {
    rawParams,
    internalScope,
    maxResults,
    maxDepth,
    maxVisitedEntries,
    signal,
    expectedTargetKey,
  } = params;
  const validated = validateFindArgs(rawParams);
  assertNotAborted(signal, FIND_FILES_TOOL_NAME);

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
      { toolName: FIND_FILES_TOOL_NAME, verb: 'read', allowDirTarget: true }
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

  const effectiveMaxResults = resolveMaxResultsArg(validated.maxResults, maxResults);
  const matchedFiles: string[] = [];
  let hitMaxResults = false;

  const walkResult = await walkAuthorizedScopedFiles(
    {
      internalScope,
      ...(validated.path !== undefined ? { targetPath: validated.path } : {}),
      maxDepth,
      maxVisitedEntries,
      signal,
      toolName: FIND_FILES_TOOL_NAME,
    },
    (candidate) => {
      if (!matchSimpleGlob(validated.resolvedPattern, candidate.relativePath)) {
        return 'continue';
      }
      if (matchedFiles.length >= effectiveMaxResults) {
        hitMaxResults = true;
        return 'stop';
      }
      matchedFiles.push(candidate.canonicalPath);
      return 'continue';
    }
  );

  const truncated = hitMaxResults || walkResult.truncated;
  const truncationReason: FindFilesDetails['truncationReason'] = hitMaxResults
    ? 'max_results'
    : walkResult.truncationReason;
  const text =
    matchedFiles.length === 0
      ? 'No matching files found.'
      : truncated
        ? `${matchedFiles.join('\n')}\n[truncated: ${truncationReason}]`
        : matchedFiles.join('\n');

  return {
    content: [{ type: 'text' as const, text }],
    details: {
      files: matchedFiles,
      totalReturned: matchedFiles.length,
      truncated,
      ...(truncationReason !== undefined ? { truncationReason } : {}),
      skippedUnsafeLinks: walkResult.skippedUnsafeLinks,
    },
  };
}

/**
 * Creates a restricted read-only file finder bound to `ReadResourceScope`.
 */
export function createFindFilesTool(options: CreateFindFilesToolOptions) {
  if (typeof options !== 'object' || options === null) {
    throw new Error('createFindFilesTool options object with scope is required.');
  }
  const internalScope = getInternalReadScope(options.scope, 'createFindFilesTool');
  const maxResults =
    options.maxResults !== undefined
      ? validatePositiveToolOption(options.maxResults, 'maxResults')
      : DEFAULT_FIND_FILES_MAX_RESULTS;
  const maxDepth =
    options.maxDepth !== undefined
      ? validatePositiveToolOption(options.maxDepth, 'maxDepth')
      : DEFAULT_FIND_FILES_MAX_DEPTH;
  const maxVisitedEntries =
    options.maxVisitedEntries !== undefined
      ? validatePositiveToolOption(options.maxVisitedEntries, 'maxVisitedEntries')
      : DEFAULT_FIND_FILES_MAX_VISITED;

  const tool = defineTool<typeof FindFilesParameters, FindFilesDetails>({
    name: FIND_FILES_TOOL_NAME,
    label: 'Find Files',
    description:
      'Find files matching a simple glob pattern (`*`, `?`, `**`) within explicitly authorized read directories or files. Read-only; never follows links outside scope.',
    promptSnippet: 'Find files by simple glob pattern within explicitly authorized read scope.',
    parameters: FindFilesParameters,
    executionMode: 'parallel',
    prepareArguments(rawArgs: unknown) {
      const parsed = validateFindArgs(rawArgs);
      return {
        ...(parsed.pattern !== undefined ? { pattern: parsed.pattern } : {}),
        ...(parsed.path !== undefined ? { path: parsed.path } : {}),
        ...(parsed.maxResults !== undefined ? { maxResults: parsed.maxResults } : {}),
      };
    },
    async execute(_toolCallId, params, signal) {
      return executeFindFilesCore({
        rawParams: params,
        internalScope,
        maxResults,
        maxDepth,
        maxVisitedEntries,
        signal,
      });
    },
  });

  registerToolApprovalInspector(tool, {
    async inspect(rawParams, signal): Promise<HostToolTargetInspection> {
      const validated = validateFindArgs(rawParams);
      assertNotAborted(signal, FIND_FILES_TOOL_NAME);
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
          action: FIND_FILES_TOOL_NAME,
          impact: 'Search filenames within explicitly authorized read resources.',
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
            assertNotAborted(verifySignal, FIND_FILES_TOOL_NAME);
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
        { toolName: FIND_FILES_TOOL_NAME, verb: 'read', allowDirTarget: true }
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
        action: FIND_FILES_TOOL_NAME,
        impact: `Find matching files inside authorized ${targetKind}.`,
        allowAlwaysScopes,
        isScopeCurrentlyValid(opt) {
          return isAllowAlwaysScopeCurrentlyValid(internalScope, opt, canonicalPath, targetKind);
        },
        async verifyBinding(verifySignal) {
          const reResolved = await resolveAndVerifyExistingTarget(
            validated.path as string,
            internalScope,
            verifySignal,
            { toolName: FIND_FILES_TOOL_NAME, verb: 'read', allowDirTarget: true }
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
      return executeFindFilesCore({
        rawParams: params,
        internalScope,
        maxResults,
        maxDepth,
        maxVisitedEntries,
        signal,
        expectedTargetKey,
      });
    },
  });

  return tool;
}
