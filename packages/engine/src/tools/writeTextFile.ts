import fsPromises from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { registerToolApprovalInspector } from '../host/approvalInspector.js';
import type { HostToolTargetInspection } from '../host/types.js';
import {
  accessDeniedError,
  assertAllowedArgKeys,
  assertNotAborted,
  buildFileAndDirAllowAlwaysScopes,
  createInternalResourceScope,
  DEFAULT_FILE_TOOL_MAX_BYTES,
  fsConstants,
  type InternalResourceScope,
  isAllowAlwaysScopeCurrentlyValid,
  isErrnoWithCode,
  isFullyQualifiedAbsolutePath,
  isSameOrInsideKey,
  isStrictlyInsideKey,
  normalizeComparisonKey,
  type ResourceGrantEntry,
  type ResourceScopeOptions,
  type ResourceScopeSnapshot,
  validatePositiveToolOption,
  validateToolPathValue,
} from './fileScope.js';

export const WRITE_TEXT_FILE_TOOL_NAME = 'write_text_file';
export const DEFAULT_WRITE_TEXT_FILE_MAX_BYTES = DEFAULT_FILE_TOOL_MAX_BYTES;
const ALLOWED_ARG_KEYS = new Set(['path', 'content']);

export type WriteResourceScopeOptions = ResourceScopeOptions;
export type WriteResourceScopeSnapshot = ResourceScopeSnapshot;

export interface WriteResourceScope {
  readonly scopeKind: 'write';
  /** Returns an immutable snapshot of currently active authorized output files and directories. */
  getAuthorizedResources(): WriteResourceScopeSnapshot;
  /** Checks whether `targetPath` is currently within authorized write scope without touching file contents. */
  isAuthorizedPath(targetPath: string): boolean;
  /** Revokes an explicit file grant without affecting other authorized files or directories. */
  revokeFile(filePath: string): boolean;
  /** Revokes an explicit directory grant without affecting other authorized directories or files. */
  revokeDirectory(dirPath: string): boolean;
  /** Revokes all file and directory grants in this scope. */
  revokeAll(): void;
}

export interface CreateWriteTextFileToolOptions {
  /** Per-session explicit write resource scope (default-deny; separate from read/edit scopes). */
  readonly scope: WriteResourceScope;
  /** Maximum UTF-8 byte length allowed for created file content. Default: 1 MiB. */
  readonly maxFileBytes?: number;
}

export interface WriteTextFileParams {
  readonly path: string;
  readonly content: string;
}

export interface WriteTextFileDetails {
  readonly path: string;
  readonly byteLength: number;
  readonly created: true;
}

const INTERNAL_WRITE_SCOPES = new WeakMap<WriteResourceScope, InternalResourceScope>();

function getInternalWriteScope(
  scope: WriteResourceScope,
  callerName: string
): InternalResourceScope {
  const internalScope = INTERNAL_WRITE_SCOPES.get(scope);
  if (!internalScope) {
    throw new Error(
      `${callerName} requires a WriteResourceScope created by createWriteResourceScope().`
    );
  }
  return internalScope;
}

/**
 * Creates an explicit, per-session default-deny write (create-only) resource scope
 * authorizing only explicitly listed output files and/or directories.
 * Does NOT grant read or edit permissions on existing files.
 */
export function createWriteResourceScope(
  options: WriteResourceScopeOptions = {}
): WriteResourceScope {
  const store = createInternalResourceScope('write', 'WriteResourceScope', options);
  const scope: WriteResourceScope = {
    scopeKind: 'write',
    getAuthorizedResources: store.getAuthorizedResources,
    isAuthorizedPath: (targetPath) => store.isAuthorizedPath(targetPath, false),
    revokeFile: store.revokeFile,
    revokeDirectory: store.revokeDirectory,
    revokeAll: store.revokeAll,
  };
  INTERNAL_WRITE_SCOPES.set(scope, store.internal);
  return scope;
}

const WriteTextFileParameters = Type.Object(
  {
    path: Type.String({
      description:
        'Path for the new UTF-8 text file within explicitly authorized write scope. Create-only; existing files are rejected.',
    }),
    content: Type.String({
      description: 'Full UTF-8 text content for the newly created file (NUL bytes are rejected).',
    }),
  },
  { additionalProperties: false }
);

function validateWriteArgs(rawArgs: unknown, maxFileBytes: number): WriteTextFileParams {
  const args = assertAllowedArgKeys(rawArgs, ALLOWED_ARG_KEYS, WRITE_TEXT_FILE_TOOL_NAME);
  const path = validateToolPathValue(args.path, WRITE_TEXT_FILE_TOOL_NAME);

  const content = args.content;
  if (typeof content !== 'string') {
    throw new Error(
      `Invalid ${WRITE_TEXT_FILE_TOOL_NAME} arguments: content must be a UTF-8 string [INVALID_ARGUMENTS].`
    );
  }
  if (content.includes('\0')) {
    throw new Error(
      `Invalid ${WRITE_TEXT_FILE_TOOL_NAME} arguments: NUL bytes are not allowed in UTF-8 text content [INVALID_TEXT_CONTENT].`
    );
  }
  if (Buffer.byteLength(content, 'utf8') > maxFileBytes) {
    throw new Error(
      `Content byte length exceeds authorized write limit (${maxFileBytes} bytes) [FILE_TOO_LARGE].`
    );
  }

  return { path, content };
}

interface VerifiedWriteDestination {
  readonly canonicalTargetPath: string;
  readonly existingAnchorDir: string;
  readonly missingSubdirs: readonly string[];
  readonly allowCreateParents: boolean;
}

function findMatchingWriteGrant(
  lexicalTarget: string,
  internalScope: InternalResourceScope
):
  | { readonly kind: 'file'; readonly grant: ResourceGrantEntry }
  | { readonly kind: 'directory'; readonly grant: ResourceGrantEntry }
  | undefined {
  const targetKey = normalizeComparisonKey(lexicalTarget);
  for (const fileEntry of internalScope.fileGrants.values()) {
    if (fileEntry.lexicalKey === targetKey || fileEntry.canonicalKey === targetKey) {
      return { kind: 'file', grant: fileEntry };
    }
  }
  // Prefer most specific (longest) authorized directory when nested.
  let bestDir: ResourceGrantEntry | undefined;
  for (const dirEntry of internalScope.dirGrants.values()) {
    if (
      isStrictlyInsideKey(dirEntry.lexicalKey, targetKey) ||
      isStrictlyInsideKey(dirEntry.canonicalKey, targetKey)
    ) {
      if (!bestDir || dirEntry.canonicalKey.length > bestDir.canonicalKey.length) {
        bestDir = dirEntry;
      }
    }
  }
  if (bestDir) {
    return { kind: 'directory', grant: bestDir };
  }
  return undefined;
}

async function resolveAndVerifyWriteDestination(
  rawPath: string,
  internalScope: InternalResourceScope,
  signal: AbortSignal | undefined
): Promise<VerifiedWriteDestination> {
  assertNotAborted(signal, WRITE_TEXT_FILE_TOOL_NAME);
  if (internalScope.fileGrants.size === 0 && internalScope.dirGrants.size === 0) {
    throw accessDeniedError('write');
  }

  let lexicalTarget: string;
  if (isFullyQualifiedAbsolutePath(rawPath)) {
    lexicalTarget = resolve(rawPath);
  } else {
    if (isAbsolute(rawPath) || internalScope.dirGrants.size === 0) {
      throw accessDeniedError('write');
    }
    if (internalScope.dirGrants.size > 1) {
      throw new Error(
        'Relative write path is ambiguous across multiple authorized output directories [RESOURCE_AMBIGUOUS].'
      );
    }
    const onlyDir = [...internalScope.dirGrants.values()][0];
    if (!onlyDir) {
      throw accessDeniedError('write');
    }
    lexicalTarget = resolve(onlyDir.canonicalPath, rawPath);
    if (!isStrictlyInsideKey(onlyDir.canonicalKey, normalizeComparisonKey(lexicalTarget))) {
      throw accessDeniedError('write');
    }
  }

  const matched = findMatchingWriteGrant(lexicalTarget, internalScope);
  if (!matched) {
    throw accessDeniedError('write');
  }

  const targetName = basename(lexicalTarget);
  if (!targetName || targetName === '.' || targetName === '..') {
    throw accessDeniedError('write');
  }

  assertNotAborted(signal, WRITE_TEXT_FILE_TOOL_NAME);

  let verifiedDestination: VerifiedWriteDestination;

  if (matched.kind === 'file') {
    const parentLexical = dirname(lexicalTarget);
    const expectedParentKey = normalizeComparisonKey(dirname(matched.grant.canonicalPath));
    let parentLstat: Awaited<ReturnType<typeof fsPromises.lstat>>;
    let parentReal: string;
    try {
      parentLstat = await fsPromises.lstat(parentLexical);
      parentReal = await fsPromises.realpath(parentLexical);
    } catch (error) {
      if (isErrnoWithCode(error, ['ENOENT', 'ENOTDIR'])) {
        throw new Error(
          'Parent directory does not exist for authorized write file [RESOURCE_NOT_FOUND].'
        );
      }
      throw accessDeniedError('write');
    }
    if (!parentLstat.isDirectory() && !parentLstat.isSymbolicLink()) {
      throw new Error('Parent path is not a directory [NOT_A_DIRECTORY].');
    }
    if (normalizeComparisonKey(parentReal) !== expectedParentKey) {
      throw accessDeniedError('write');
    }
    const parentStat = await fsPromises.stat(parentReal);
    if (!parentStat.isDirectory()) {
      throw new Error('Parent path is not a directory [NOT_A_DIRECTORY].');
    }
    const canonicalTargetPath = join(parentReal, targetName);
    if (!internalScope.isCanonicalFileAuthorized(canonicalTargetPath)) {
      throw accessDeniedError('write');
    }
    verifiedDestination = {
      canonicalTargetPath,
      existingAnchorDir: parentReal,
      missingSubdirs: [],
      allowCreateParents: false,
    };
  } else {
    // Directory grant: walk existing segments from dirGrant down to target's parent BEFORE probing target.
    const dirGrant = matched.grant;
    let rootReal: string;
    try {
      const rootLstat = await fsPromises.lstat(dirGrant.canonicalPath);
      if (rootLstat.isSymbolicLink()) {
        rootReal = await fsPromises.realpath(dirGrant.canonicalPath);
      } else {
        rootReal = dirGrant.canonicalPath;
      }
      if (normalizeComparisonKey(rootReal) !== dirGrant.canonicalKey) {
        throw accessDeniedError('write');
      }
      const rootStat = await fsPromises.stat(rootReal);
      if (!rootStat.isDirectory()) {
        throw accessDeniedError('write');
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('[RESOURCE_ACCESS_DENIED]')) {
        throw error;
      }
      throw accessDeniedError('write');
    }

    const parentDir = dirname(lexicalTarget);
    const relFromDir = relative(
      normalizeComparisonKey(parentDir).startsWith(dirGrant.canonicalKey)
        ? dirGrant.canonicalPath
        : dirGrant.lexicalPath,
      parentDir
    );
    const segments =
      relFromDir.length === 0 || relFromDir === '.'
        ? []
        : relFromDir.split(sep).filter((s) => s.length > 0 && s !== '.');

    let currentDir = rootReal;
    const missingSubdirs: string[] = [];

    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      if (!seg || seg === '..') {
        throw accessDeniedError('write');
      }
      assertNotAborted(signal, WRITE_TEXT_FILE_TOOL_NAME);

      if (missingSubdirs.length > 0) {
        missingSubdirs.push(seg);
        continue;
      }

      const nextCandidate = join(currentDir, seg);
      let segLstat: Awaited<ReturnType<typeof fsPromises.lstat>>;
      try {
        segLstat = await fsPromises.lstat(nextCandidate);
      } catch (error) {
        if (isErrnoWithCode(error, ['ENOENT'])) {
          missingSubdirs.push(seg);
          continue;
        }
        if (isErrnoWithCode(error, ['ENOTDIR'])) {
          throw new Error('Ancestor path is not a directory [NOT_A_DIRECTORY].');
        }
        throw accessDeniedError('write');
      }

      let segReal: string;
      try {
        segReal = await fsPromises.realpath(nextCandidate);
      } catch {
        if (segLstat.isSymbolicLink()) {
          throw accessDeniedError('write');
        }
        throw accessDeniedError('write');
      }

      if (!isSameOrInsideKey(dirGrant.canonicalKey, normalizeComparisonKey(segReal))) {
        throw accessDeniedError('write');
      }
      const segStat = await fsPromises.stat(segReal);
      if (!segStat.isDirectory()) {
        throw new Error('Ancestor path is not a directory [NOT_A_DIRECTORY].');
      }
      currentDir = segReal;
    }

    const canonicalTargetPath = join(currentDir, ...missingSubdirs, targetName);
    if (!internalScope.isCanonicalFileAuthorized(canonicalTargetPath)) {
      throw accessDeniedError('write');
    }

    verifiedDestination = {
      canonicalTargetPath,
      existingAnchorDir: currentDir,
      missingSubdirs,
      allowCreateParents: true,
    };
  }

  // Only check target existence AFTER ancestor segments are verified inside scope.
  if (verifiedDestination.missingSubdirs.length === 0) {
    let targetExists = false;
    let existingLstat: Awaited<ReturnType<typeof fsPromises.lstat>> | undefined;
    try {
      existingLstat = await fsPromises.lstat(verifiedDestination.canonicalTargetPath);
      targetExists = true;
    } catch (error) {
      if (!isErrnoWithCode(error, ['ENOENT'])) {
        throw accessDeniedError('write');
      }
    }
    if (targetExists && existingLstat) {
      if (existingLstat.isSymbolicLink()) {
        try {
          const real = await fsPromises.realpath(verifiedDestination.canonicalTargetPath);
          if (!internalScope.isCanonicalFileAuthorized(real)) {
            throw accessDeniedError('write');
          }
        } catch (error) {
          if (error instanceof Error && error.message.includes('[RESOURCE_ACCESS_DENIED]')) {
            throw error;
          }
          throw new Error('File or link already exists at target path [FILE_ALREADY_EXISTS].');
        }
      }
      throw new Error('File already exists at target path [FILE_ALREADY_EXISTS].');
    }
  }

  return verifiedDestination;
}

async function ensureMissingSubdirsSafely(
  destination: VerifiedWriteDestination,
  internalScope: InternalResourceScope,
  signal: AbortSignal | undefined
): Promise<void> {
  if (destination.missingSubdirs.length === 0) {
    return;
  }
  if (!destination.allowCreateParents) {
    throw new Error(
      'Parent directory does not exist for authorized write file [RESOURCE_NOT_FOUND].'
    );
  }
  let current = destination.existingAnchorDir;
  for (const seg of destination.missingSubdirs) {
    assertNotAborted(signal, WRITE_TEXT_FILE_TOOL_NAME);
    if (!internalScope.isCanonicalPathOrDirAuthorized(current)) {
      throw accessDeniedError('write');
    }
    const nextDir = join(current, seg);
    try {
      await fsPromises.mkdir(nextDir);
    } catch (error) {
      if (!isErrnoWithCode(error, ['EEXIST'])) {
        throw error;
      }
    }
    const lstatSeg = await fsPromises.lstat(nextDir);
    const realSeg = await fsPromises.realpath(nextDir);
    if (lstatSeg.isSymbolicLink() && !internalScope.isCanonicalPathOrDirAuthorized(realSeg)) {
      throw accessDeniedError('write');
    }
    if (!internalScope.isCanonicalPathOrDirAuthorized(realSeg)) {
      throw accessDeniedError('write');
    }
    const statSeg = await fsPromises.stat(realSeg);
    if (!statSeg.isDirectory()) {
      throw new Error('Ancestor path is not a directory [NOT_A_DIRECTORY].');
    }
    current = realSeg;
  }
}

async function writeAllUtf8(
  handle: Awaited<ReturnType<typeof fsPromises.open>>,
  buffer: Buffer
): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, offset);
    if (bytesWritten <= 0) {
      throw new Error('Short write while writing file content [WRITE_FAILED].');
    }
    offset += bytesWritten;
  }
}

async function executeWriteTextFileCore(params: {
  readonly rawParams: unknown;
  readonly internalScope: InternalResourceScope;
  readonly maxFileBytes: number;
  readonly signal: AbortSignal | undefined;
  readonly expectedTargetKey?: string;
}) {
  const { rawParams, internalScope, maxFileBytes, signal, expectedTargetKey } = params;
  const validated = validateWriteArgs(rawParams, maxFileBytes);
  const destination = await resolveAndVerifyWriteDestination(validated.path, internalScope, signal);

  if (
    expectedTargetKey !== undefined &&
    normalizeComparisonKey(destination.canonicalTargetPath) !== expectedTargetKey
  ) {
    throw new Error(
      'Resource target binding changed after approval inspection [TARGET_BINDING_CHANGED].'
    );
  }

  await ensureMissingSubdirsSafely(destination, internalScope, signal);

  assertNotAborted(signal, WRITE_TEXT_FILE_TOOL_NAME);
  if (!internalScope.isCanonicalFileAuthorized(destination.canonicalTargetPath)) {
    throw accessDeniedError('write');
  }

  const contentBuffer = Buffer.from(validated.content, 'utf8');
  if (contentBuffer.byteLength > maxFileBytes) {
    throw new Error(
      `Content byte length exceeds authorized write limit (${maxFileBytes} bytes) [FILE_TOO_LARGE].`
    );
  }

  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);

  let handle: Awaited<ReturnType<typeof fsPromises.open>>;
  try {
    handle = await fsPromises.open(destination.canonicalTargetPath, flags, 0o666);
  } catch (error) {
    if (isErrnoWithCode(error, ['EEXIST'])) {
      throw new Error('File already exists at target path [FILE_ALREADY_EXISTS].');
    }
    if (isErrnoWithCode(error, ['ELOOP'])) {
      throw accessDeniedError('write');
    }
    throw error;
  }

  let writeCompleted = false;
  try {
    await writeAllUtf8(handle, contentBuffer);
    await handle.sync();
    writeCompleted = true;
  } finally {
    await handle.close().catch(() => undefined);
    if (!writeCompleted) {
      await fsPromises.unlink(destination.canonicalTargetPath).catch(() => undefined);
    }
  }

  return {
    content: [
      {
        type: 'text' as const,
        text: `Created UTF-8 text file "${destination.canonicalTargetPath}" (${contentBuffer.byteLength} bytes).`,
      },
    ],
    details: {
      path: destination.canonicalTargetPath,
      byteLength: contentBuffer.byteLength,
      created: true as const,
    },
  };
}

/**
 * Creates a restricted create-only UTF-8 text file writer bound to an explicit
 * `WriteResourceScope`. Always uses atomic `O_CREAT | O_EXCL` semantics and rejects
 * existing targets; never overwrites or grants edit permissions.
 */
export function createWriteTextFileTool(options: CreateWriteTextFileToolOptions) {
  if (typeof options !== 'object' || options === null) {
    throw new Error('createWriteTextFileTool options object with scope is required.');
  }
  const internalScope = getInternalWriteScope(options.scope, 'createWriteTextFileTool');
  const maxFileBytes =
    options.maxFileBytes !== undefined
      ? validatePositiveToolOption(options.maxFileBytes, 'maxFileBytes')
      : DEFAULT_WRITE_TEXT_FILE_MAX_BYTES;

  const tool = defineTool<typeof WriteTextFileParameters, WriteTextFileDetails>({
    name: WRITE_TEXT_FILE_TOOL_NAME,
    label: 'Write Text File',
    description:
      'Create a new UTF-8 text file inside an explicitly authorized write scope. Create-only: existing files are never overwritten.',
    promptSnippet:
      'Create new UTF-8 text files in explicitly authorized write scope (no overwrite).',
    parameters: WriteTextFileParameters,
    executionMode: 'sequential',
    prepareArguments(rawArgs: unknown) {
      return validateWriteArgs(rawArgs, maxFileBytes);
    },
    async execute(_toolCallId, params, signal) {
      return executeWriteTextFileCore({
        rawParams: params,
        internalScope,
        maxFileBytes,
        signal,
      });
    },
  });

  registerToolApprovalInspector(tool, {
    async inspect(rawParams, signal): Promise<HostToolTargetInspection> {
      const validated = validateWriteArgs(rawParams, maxFileBytes);
      const destination = await resolveAndVerifyWriteDestination(
        validated.path,
        internalScope,
        signal
      );
      const targetKey = normalizeComparisonKey(destination.canonicalTargetPath);
      const allowAlwaysScopes = buildFileAndDirAllowAlwaysScopes(
        internalScope,
        destination.canonicalTargetPath,
        'file'
      );

      return {
        targetKey,
        targetKind: 'file',
        displayTarget: destination.canonicalTargetPath,
        action: WRITE_TEXT_FILE_TOOL_NAME,
        impact:
          'Create a new UTF-8 text file at the authorized target path (create-only; existing files will not be overwritten).',
        allowAlwaysScopes,
        isScopeCurrentlyValid(scopeOption) {
          return isAllowAlwaysScopeCurrentlyValid(
            internalScope,
            scopeOption,
            destination.canonicalTargetPath,
            'file'
          );
        },
        async verifyBinding(verifySignal) {
          const reVerified = await resolveAndVerifyWriteDestination(
            validated.path,
            internalScope,
            verifySignal
          );
          if (normalizeComparisonKey(reVerified.canonicalTargetPath) !== targetKey) {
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
      return executeWriteTextFileCore({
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
