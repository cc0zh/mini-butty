import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { basename, join } from 'node:path';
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
  isErrnoWithCode,
  normalizeComparisonKey,
  resolveAndVerifyExistingTarget,
  resolveMaxResultsArg,
  validatePositiveLimitArg,
  validatePositiveToolOption,
  validateToolPathValue,
  verifySingleCandidateMetadata,
} from './fileScope.js';
import { getInternalReadScope, type ReadResourceScope } from './readTextFile.js';

export const LIST_FILES_TOOL_NAME = 'list_files';
export const DEFAULT_LIST_FILES_MAX_ENTRIES = 200;
const ALLOWED_ARG_KEYS = new Set(['path', 'limit']);

export interface CreateListFilesToolOptions {
  /** Per-session explicit read resource scope (must be explicitly configured; default-deny). */
  readonly scope: ReadResourceScope;
  /** Maximum number of entries returned in one listing. Default: 200. */
  readonly maxEntries?: number;
}

export interface ListFilesParams {
  readonly path?: string;
  readonly limit?: number;
}

export interface ListFilesEntry {
  readonly name: string;
  readonly path: string;
  readonly kind: 'file' | 'directory';
  readonly sizeBytes?: number;
}

export interface ListFilesDetails {
  readonly entries: readonly ListFilesEntry[];
  readonly totalReturned: number;
  readonly truncated: boolean;
  readonly skippedUnsafeLinks: number;
}

const ListFilesParameters = Type.Object(
  {
    path: Type.Optional(
      Type.String({
        description:
          'Optional path to an authorized directory or file. Omit to list the explicitly authorized root entries in scope.',
      })
    ),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: 'Optional maximum number of entries to return.',
      })
    ),
  },
  { additionalProperties: false }
);

function validateListArgs(rawArgs: unknown): ListFilesParams {
  const args = assertAllowedArgKeys(rawArgs, ALLOWED_ARG_KEYS, LIST_FILES_TOOL_NAME);
  const path =
    args.path !== undefined ? validateToolPathValue(args.path, LIST_FILES_TOOL_NAME) : undefined;
  const limit = validatePositiveLimitArg(args.limit, 'limit', LIST_FILES_TOOL_NAME);
  return {
    ...(path !== undefined ? { path } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function compareEntries(a: ListFilesEntry, b: ListFilesEntry): number {
  if (a.name !== b.name) {
    return a.name < b.name ? -1 : 1;
  }
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

async function listRootGrants(
  internalScope: InternalResourceScope,
  effectiveLimit: number,
  signal: AbortSignal | undefined
): Promise<{
  readonly entries: readonly ListFilesEntry[];
  readonly truncated: boolean;
  readonly skippedUnsafeLinks: number;
}> {
  const collected: ListFilesEntry[] = [];
  let skippedUnsafeLinks = 0;

  for (const fileGrant of internalScope.fileGrants.values()) {
    assertNotAborted(signal, LIST_FILES_TOOL_NAME);
    try {
      const verified = await verifySingleCandidateMetadata(
        fileGrant.lexicalPath,
        internalScope,
        signal,
        { toolName: LIST_FILES_TOOL_NAME, verb: 'read', allowDirTarget: false }
      );
      const st = await fsPromises.lstat(verified);
      if (st.isFile()) {
        collected.push({
          name: basename(verified),
          path: verified,
          kind: 'file',
          sizeBytes: st.size,
        });
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('[EXECUTION_ABORTED]')) {
        throw error;
      }
      if (error instanceof Error && error.message.includes('[RESOURCE_NOT_FOUND]')) {
        continue;
      }
      skippedUnsafeLinks += 1;
    }
  }

  for (const dirGrant of internalScope.dirGrants.values()) {
    assertNotAborted(signal, LIST_FILES_TOOL_NAME);
    try {
      const verified = await verifySingleCandidateMetadata(
        dirGrant.lexicalPath,
        internalScope,
        signal,
        { toolName: LIST_FILES_TOOL_NAME, verb: 'read', allowDirTarget: true }
      );
      const st = await fsPromises.lstat(verified);
      if (st.isDirectory()) {
        collected.push({
          name: basename(verified) || verified,
          path: verified,
          kind: 'directory',
        });
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('[EXECUTION_ABORTED]')) {
        throw error;
      }
      if (error instanceof Error && error.message.includes('[RESOURCE_NOT_FOUND]')) {
        continue;
      }
      skippedUnsafeLinks += 1;
    }
  }

  collected.sort(compareEntries);
  const truncated = collected.length > effectiveLimit;
  return {
    entries: truncated ? collected.slice(0, effectiveLimit) : collected,
    truncated,
    skippedUnsafeLinks,
  };
}

async function listDirectoryEntries(
  canonicalDir: string,
  internalScope: InternalResourceScope,
  effectiveLimit: number,
  signal: AbortSignal | undefined
): Promise<{
  readonly entries: readonly ListFilesEntry[];
  readonly truncated: boolean;
  readonly skippedUnsafeLinks: number;
}> {
  assertNotAborted(signal, LIST_FILES_TOOL_NAME);
  if (!internalScope.isCanonicalPathOrDirAuthorized(canonicalDir)) {
    throw accessDeniedError('read');
  }

  let dirEntries: Dirent<string>[];
  try {
    dirEntries = await fsPromises.readdir(canonicalDir, { encoding: 'utf8', withFileTypes: true });
  } catch (error) {
    if (isErrnoWithCode(error, ['ENOENT', 'ENOTDIR'])) {
      throw new Error('Resource not found within authorized read scope [RESOURCE_NOT_FOUND].');
    }
    throw accessDeniedError('read');
  }

  dirEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const results: ListFilesEntry[] = [];
  let truncated = false;
  let skippedUnsafeLinks = 0;

  for (const dirent of dirEntries) {
    assertNotAborted(signal, LIST_FILES_TOOL_NAME);
    if (!internalScope.isCanonicalPathOrDirAuthorized(canonicalDir)) {
      throw accessDeniedError('read');
    }

    const fullEntry = join(canonicalDir, dirent.name);
    if (dirent.isSymbolicLink()) {
      let resolvedLink: string;
      try {
        resolvedLink = await fsPromises.realpath(fullEntry);
      } catch {
        skippedUnsafeLinks += 1;
        continue;
      }
      if (!internalScope.isCanonicalPathOrDirAuthorized(resolvedLink)) {
        skippedUnsafeLinks += 1;
        continue;
      }
      try {
        const targetStat = await fsPromises.stat(resolvedLink);
        if (results.length >= effectiveLimit) {
          truncated = true;
          break;
        }
        if (targetStat.isFile()) {
          results.push({
            name: dirent.name,
            path: resolvedLink,
            kind: 'file',
            sizeBytes: targetStat.size,
          });
        } else if (targetStat.isDirectory()) {
          results.push({
            name: dirent.name,
            path: resolvedLink,
            kind: 'directory',
          });
        } else {
          skippedUnsafeLinks += 1;
        }
      } catch {
        skippedUnsafeLinks += 1;
      }
      continue;
    }

    if (dirent.isFile()) {
      if (results.length >= effectiveLimit) {
        truncated = true;
        break;
      }
      try {
        const st = await fsPromises.lstat(fullEntry);
        if (st.isSymbolicLink() || !st.isFile()) {
          skippedUnsafeLinks += 1;
          continue;
        }
        results.push({
          name: dirent.name,
          path: fullEntry,
          kind: 'file',
          sizeBytes: st.size,
        });
      } catch {
        continue;
      }
      continue;
    }

    if (dirent.isDirectory()) {
      let lstatEntry: Awaited<ReturnType<typeof fsPromises.lstat>>;
      let realSubdir: string;
      try {
        lstatEntry = await fsPromises.lstat(fullEntry);
        if (lstatEntry.isSymbolicLink()) {
          // Verify whether symlinked/junctioned subdir resolves inside scope; skip escaping ones.
          realSubdir = await fsPromises.realpath(fullEntry);
          if (!internalScope.isCanonicalPathOrDirAuthorized(realSubdir)) {
            skippedUnsafeLinks += 1;
            continue;
          }
        } else {
          realSubdir = fullEntry;
        }
      } catch {
        skippedUnsafeLinks += 1;
        continue;
      }
      if (results.length >= effectiveLimit) {
        truncated = true;
        break;
      }
      results.push({
        name: dirent.name,
        path: realSubdir,
        kind: 'directory',
      });
    }
  }

  return {
    entries: results,
    truncated,
    skippedUnsafeLinks,
  };
}

function formatListText(
  entries: readonly ListFilesEntry[],
  truncated: boolean,
  effectiveLimit: number
): string {
  if (entries.length === 0) {
    return '(empty)';
  }
  const lines = entries.map((entry) =>
    entry.kind === 'directory'
      ? `[dir] ${entry.path}`
      : `[file] ${entry.path} (${entry.sizeBytes ?? 0} B)`
  );
  if (truncated) {
    lines.push(`[truncated at limit ${effectiveLimit}]`);
  }
  return lines.join('\n');
}

async function executeListFilesCore(params: {
  readonly rawParams: unknown;
  readonly internalScope: InternalResourceScope;
  readonly maxEntries: number;
  readonly signal: AbortSignal | undefined;
  readonly expectedTargetKey?: string;
}) {
  const { rawParams, internalScope, maxEntries, signal, expectedTargetKey } = params;
  const validated = validateListArgs(rawParams);
  assertNotAborted(signal, LIST_FILES_TOOL_NAME);

  if (internalScope.fileGrants.size === 0 && internalScope.dirGrants.size === 0) {
    throw accessDeniedError('read');
  }

  const effectiveLimit = resolveMaxResultsArg(validated.limit, maxEntries);

  if (validated.path === undefined) {
    const scopeKey = `scope:${createHash('sha256').update(buildScopeFingerprint(internalScope)).digest('hex')}`;
    if (expectedTargetKey !== undefined && scopeKey !== expectedTargetKey) {
      throw new Error(
        'Resource target binding changed after approval inspection [TARGET_BINDING_CHANGED].'
      );
    }
    const listed = await listRootGrants(internalScope, effectiveLimit, signal);
    return {
      content: [
        {
          type: 'text' as const,
          text: formatListText(listed.entries, listed.truncated, effectiveLimit),
        },
      ],
      details: {
        entries: listed.entries,
        totalReturned: listed.entries.length,
        truncated: listed.truncated,
        skippedUnsafeLinks: listed.skippedUnsafeLinks,
      },
    };
  }

  const canonicalPath = await resolveAndVerifyExistingTarget(
    validated.path,
    internalScope,
    signal,
    { toolName: LIST_FILES_TOOL_NAME, verb: 'read', allowDirTarget: true }
  );
  if (
    expectedTargetKey !== undefined &&
    normalizeComparisonKey(canonicalPath) !== expectedTargetKey
  ) {
    throw new Error(
      'Resource target binding changed after approval inspection [TARGET_BINDING_CHANGED].'
    );
  }

  const targetStat = await fsPromises.lstat(canonicalPath);
  if (targetStat.isFile()) {
    const singleEntry: ListFilesEntry = {
      name: basename(canonicalPath),
      path: canonicalPath,
      kind: 'file',
      sizeBytes: targetStat.size,
    };
    return {
      content: [
        { type: 'text' as const, text: formatListText([singleEntry], false, effectiveLimit) },
      ],
      details: {
        entries: [singleEntry],
        totalReturned: 1,
        truncated: false,
        skippedUnsafeLinks: 0,
      },
    };
  }
  if (!targetStat.isDirectory()) {
    throw new Error('Resource is not a readable regular file or directory [NOT_REGULAR_FILE].');
  }

  const listed = await listDirectoryEntries(canonicalPath, internalScope, effectiveLimit, signal);
  return {
    content: [
      {
        type: 'text' as const,
        text: formatListText(listed.entries, listed.truncated, effectiveLimit),
      },
    ],
    details: {
      entries: listed.entries,
      totalReturned: listed.entries.length,
      truncated: listed.truncated,
      skippedUnsafeLinks: listed.skippedUnsafeLinks,
    },
  };
}

/**
 * Creates a restricted read-only file/directory listing tool bound to `ReadResourceScope`.
 */
export function createListFilesTool(options: CreateListFilesToolOptions) {
  if (typeof options !== 'object' || options === null) {
    throw new Error('createListFilesTool options object with scope is required.');
  }
  const internalScope = getInternalReadScope(options.scope, 'createListFilesTool');
  const maxEntries =
    options.maxEntries !== undefined
      ? validatePositiveToolOption(options.maxEntries, 'maxEntries')
      : DEFAULT_LIST_FILES_MAX_ENTRIES;

  const tool = defineTool<typeof ListFilesParameters, ListFilesDetails>({
    name: LIST_FILES_TOOL_NAME,
    label: 'List Files',
    description:
      'List entries inside an explicitly authorized directory, inspect an authorized file, or omit path to list explicitly authorized root resources. Read-only.',
    promptSnippet: 'List explicitly authorized files and directories only.',
    parameters: ListFilesParameters,
    executionMode: 'parallel',
    prepareArguments(rawArgs: unknown) {
      return validateListArgs(rawArgs);
    },
    async execute(_toolCallId, params, signal) {
      return executeListFilesCore({
        rawParams: params,
        internalScope,
        maxEntries,
        signal,
      });
    },
  });

  registerToolApprovalInspector(tool, {
    async inspect(rawParams, signal): Promise<HostToolTargetInspection> {
      const validated = validateListArgs(rawParams);
      assertNotAborted(signal, LIST_FILES_TOOL_NAME);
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
          action: LIST_FILES_TOOL_NAME,
          impact: 'List explicitly authorized root files and directories in read scope.',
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
            assertNotAborted(verifySignal, LIST_FILES_TOOL_NAME);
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
        { toolName: LIST_FILES_TOOL_NAME, verb: 'read', allowDirTarget: true }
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
        action: LIST_FILES_TOOL_NAME,
        impact: `List authorized ${targetKind} metadata inside read scope.`,
        allowAlwaysScopes,
        isScopeCurrentlyValid(opt) {
          return isAllowAlwaysScopeCurrentlyValid(internalScope, opt, canonicalPath, targetKind);
        },
        async verifyBinding(verifySignal) {
          const reResolved = await resolveAndVerifyExistingTarget(
            validated.path as string,
            internalScope,
            verifySignal,
            { toolName: LIST_FILES_TOOL_NAME, verb: 'read', allowDirTarget: true }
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
      return executeListFilesCore({
        rawParams: params,
        internalScope,
        maxEntries,
        signal,
        expectedTargetKey,
      });
    },
  });

  return tool;
}
