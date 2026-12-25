import { existsSync, constants as fsConstants, realpathSync, statSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, resolve, sep, win32 } from 'node:path';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { registerToolApprovalInspector } from '../host/approvalInspector.js';
import type { HostApprovalScopeOption, HostToolTargetInspection } from '../host/types.js';

export const READ_TEXT_FILE_TOOL_NAME = 'read_text_file';
export const DEFAULT_READ_TEXT_FILE_MAX_BYTES = 1024 * 1024;
const READ_CHUNK_SIZE = 64 * 1024;
const ALLOWED_ARG_KEYS = new Set(['path', 'offset', 'limit']);

export interface ReadResourceScopeOptions {
  /** Explicit readable absolute file paths. Default: none (default-deny). */
  readonly files?: readonly string[];
  /** Explicit readable absolute directory paths. Default: none (default-deny). */
  readonly directories?: readonly string[];
}

export interface ReadResourceScopeSnapshot {
  readonly files: readonly string[];
  readonly directories: readonly string[];
}

export interface ReadResourceScope {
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

interface ResourceGrantEntry {
  readonly lexicalPath: string;
  readonly lexicalKey: string;
  readonly canonicalPath: string;
  readonly canonicalKey: string;
}

interface InternalReadScope {
  readonly fileGrants: Map<string, ResourceGrantEntry>;
  readonly dirGrants: Map<string, ResourceGrantEntry>;
  readonly changeListeners: Set<() => void>;
  isCanonicalAuthorized(canonicalPath: string): boolean;
  isLexicalCandidateAuthorized(lexicalPath: string): boolean;
}

const INTERNAL_SCOPES = new WeakMap<ReadResourceScope, InternalReadScope>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function hasUnsafePathPrefix(rawPath: string): boolean {
  if (rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return true;
  }
  if (/^file:/iu.test(rawPath) || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(rawPath)) {
    return true;
  }
  if (/^\\\\[?.][\\/]/u.test(rawPath)) {
    return true;
  }
  return false;
}

function isFullyQualifiedAbsolutePath(rawPath: string): boolean {
  if (hasUnsafePathPrefix(rawPath)) {
    return false;
  }
  if (process.platform === 'win32') {
    return /^[A-Za-z]:[\\/]/u.test(rawPath) || /^\\\\[^\\/]+[\\/][^\\/]+/u.test(rawPath);
  }
  return posix.isAbsolute(rawPath);
}

function isDriveRelativeOrRootRelativeOnWin32(rawPath: string): boolean {
  if (process.platform !== 'win32') {
    return false;
  }
  if (
    (rawPath.startsWith('/') || rawPath.startsWith('\\')) &&
    !/^\\\\[^\\/]+[\\/][^\\/]+/u.test(rawPath)
  ) {
    return true;
  }
  if (/^[A-Za-z]:(?![\\/])/u.test(rawPath)) {
    return true;
  }
  return false;
}

function normalizeComparisonKey(targetPath: string): string {
  const resolved = process.platform === 'win32' ? win32.resolve(targetPath) : resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function canonicalizeBestEffort(targetPath: string): string {
  const resolved = resolve(targetPath);
  if (existsSync(resolved)) {
    try {
      return realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
  const missingSegments: string[] = [];
  let current = resolved;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) {
      return resolved;
    }
    missingSegments.unshift(current.slice(parent.length).replace(/^[/\\]+/, ''));
    current = parent;
  }
  try {
    return join(realpathSync(current), ...missingSegments);
  } catch {
    return resolved;
  }
}

function isStrictlyInsideKey(dirKey: string, candidateKey: string): boolean {
  if (dirKey === candidateKey) {
    return false;
  }
  const prefix = dirKey.endsWith(sep) ? dirKey : `${dirKey}${sep}`;
  return candidateKey.startsWith(prefix);
}

function parseExplicitResourcePath(kind: 'file' | 'directory', raw: unknown): string {
  if (typeof raw !== 'string' || raw.includes('\0')) {
    throw new Error(`Invalid authorized ${kind} path: expected a valid string without NUL bytes.`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || !isFullyQualifiedAbsolutePath(trimmed)) {
    throw new Error(
      `Invalid authorized ${kind} path: must be an explicit non-empty fully-qualified absolute path without "~" or URL prefixes.`
    );
  }
  return resolve(trimmed);
}

function buildGrantEntry(kind: 'file' | 'directory', raw: unknown): ResourceGrantEntry {
  const lexicalPath = parseExplicitResourcePath(kind, raw);
  const lexicalKey = normalizeComparisonKey(lexicalPath);
  const canonicalPath = canonicalizeBestEffort(lexicalPath);
  const canonicalKey = normalizeComparisonKey(canonicalPath);

  if (existsSync(canonicalPath)) {
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(canonicalPath);
    } catch {
      throw new Error(`Unable to inspect authorized ${kind} metadata.`);
    }
    if (kind === 'file' && stats.isDirectory()) {
      throw new Error('Authorized file path cannot point to a directory.');
    }
    if (kind === 'directory' && !stats.isDirectory()) {
      throw new Error('Authorized directory path must point to a directory.');
    }
  }

  return {
    lexicalPath,
    lexicalKey,
    canonicalPath,
    canonicalKey,
  };
}

function matchGrantByPath(
  grants: Map<string, ResourceGrantEntry>,
  rawPath: unknown
): string | undefined {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
    return undefined;
  }
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || !isFullyQualifiedAbsolutePath(trimmed)) {
    return undefined;
  }
  const lexicalKey = normalizeComparisonKey(trimmed);
  if (grants.has(lexicalKey)) {
    return lexicalKey;
  }
  const canonicalKey = normalizeComparisonKey(canonicalizeBestEffort(trimmed));
  if (grants.has(canonicalKey)) {
    return canonicalKey;
  }
  for (const [key, entry] of grants.entries()) {
    if (entry.lexicalKey === lexicalKey || entry.canonicalKey === canonicalKey) {
      return key;
    }
  }
  return undefined;
}

/**
 * Creates an explicit, per-session default-deny read resource scope authorizing only
 * explicitly listed files and/or directories, with independent per-resource revocation.
 */
export function createReadResourceScope(options: ReadResourceScopeOptions = {}): ReadResourceScope {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new Error('ReadResourceScope options must be an object when provided.');
  }
  if (options.files !== undefined && !Array.isArray(options.files)) {
    throw new Error('ReadResourceScope.files must be an array of file paths.');
  }
  if (options.directories !== undefined && !Array.isArray(options.directories)) {
    throw new Error('ReadResourceScope.directories must be an array of directory paths.');
  }

  const fileGrants = new Map<string, ResourceGrantEntry>();
  for (const rawFile of options.files ?? []) {
    const entry = buildGrantEntry('file', rawFile);
    fileGrants.set(entry.canonicalKey, entry);
  }

  const dirGrants = new Map<string, ResourceGrantEntry>();
  for (const rawDir of options.directories ?? []) {
    const entry = buildGrantEntry('directory', rawDir);
    dirGrants.set(entry.canonicalKey, entry);
  }
  const changeListeners = new Set<() => void>();
  const notifyChange = (): void => {
    for (const listener of [...changeListeners]) {
      try {
        listener();
      } catch {
        // Isolate scope-change listener errors from scope mutations.
      }
    }
  };

  const isCanonicalAuthorized = (canonicalPath: string): boolean => {
    const key = normalizeComparisonKey(canonicalPath);
    if (fileGrants.has(key)) {
      return true;
    }
    for (const dirEntry of dirGrants.values()) {
      if (isStrictlyInsideKey(dirEntry.canonicalKey, key)) {
        return true;
      }
    }
    return false;
  };

  const isLexicalCandidateAuthorized = (lexicalPath: string): boolean => {
    const key = normalizeComparisonKey(lexicalPath);
    for (const fileEntry of fileGrants.values()) {
      if (fileEntry.lexicalKey === key || fileEntry.canonicalKey === key) {
        return true;
      }
    }
    for (const dirEntry of dirGrants.values()) {
      if (
        isStrictlyInsideKey(dirEntry.lexicalKey, key) ||
        isStrictlyInsideKey(dirEntry.canonicalKey, key)
      ) {
        return true;
      }
    }
    return false;
  };

  const scope: ReadResourceScope = {
    getAuthorizedResources(): ReadResourceScopeSnapshot {
      return Object.freeze({
        files: Object.freeze([...fileGrants.values()].map((entry) => entry.canonicalPath)),
        directories: Object.freeze([...dirGrants.values()].map((entry) => entry.canonicalPath)),
      });
    },

    isAuthorizedPath(targetPath: string): boolean {
      if (
        typeof targetPath !== 'string' ||
        targetPath.includes('\0') ||
        hasUnsafePathPrefix(targetPath.trim()) ||
        isDriveRelativeOrRootRelativeOnWin32(targetPath.trim())
      ) {
        return false;
      }
      const trimmed = targetPath.trim();
      if (trimmed.length === 0) {
        return false;
      }
      if (isFullyQualifiedAbsolutePath(trimmed)) {
        const lexical = resolve(trimmed);
        if (!isLexicalCandidateAuthorized(lexical)) {
          return false;
        }
        return isCanonicalAuthorized(canonicalizeBestEffort(lexical));
      }
      if (dirGrants.size === 0 || isAbsolute(trimmed)) {
        return false;
      }
      if (dirGrants.size === 1) {
        const onlyDir = [...dirGrants.values()][0];
        if (!onlyDir) {
          return false;
        }
        const candidate = resolve(onlyDir.canonicalPath, trimmed);
        if (!isStrictlyInsideKey(onlyDir.canonicalKey, normalizeComparisonKey(candidate))) {
          return false;
        }
        const canonical = canonicalizeBestEffort(candidate);
        return isStrictlyInsideKey(onlyDir.canonicalKey, normalizeComparisonKey(canonical));
      }
      let matched = 0;
      for (const dirEntry of dirGrants.values()) {
        const candidate = resolve(dirEntry.canonicalPath, trimmed);
        const candidateKey = normalizeComparisonKey(candidate);
        if (!isStrictlyInsideKey(dirEntry.canonicalKey, candidateKey)) {
          continue;
        }
        if (existsSync(candidate)) {
          const canonical = canonicalizeBestEffort(candidate);
          if (isStrictlyInsideKey(dirEntry.canonicalKey, normalizeComparisonKey(canonical))) {
            matched += 1;
          }
        }
      }
      return matched === 1;
    },

    revokeFile(filePath: string): boolean {
      const key = matchGrantByPath(fileGrants, filePath);
      if (!key) {
        return false;
      }
      const deleted = fileGrants.delete(key);
      if (deleted) {
        notifyChange();
      }
      return deleted;
    },

    revokeDirectory(dirPath: string): boolean {
      const key = matchGrantByPath(dirGrants, dirPath);
      if (!key) {
        return false;
      }
      const deleted = dirGrants.delete(key);
      if (deleted) {
        notifyChange();
      }
      return deleted;
    },

    revokeAll(): void {
      const hadEntries = fileGrants.size > 0 || dirGrants.size > 0;
      fileGrants.clear();
      dirGrants.clear();
      if (hadEntries) {
        notifyChange();
      }
    },
  };

  INTERNAL_SCOPES.set(scope, {
    fileGrants,
    dirGrants,
    changeListeners,
    isCanonicalAuthorized,
    isLexicalCandidateAuthorized,
  });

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
  if (!isPlainRecord(rawArgs)) {
    throw new Error(
      'Invalid read_text_file arguments: expected a plain object [INVALID_ARGUMENTS].'
    );
  }
  for (const key of Object.keys(rawArgs)) {
    if (!ALLOWED_ARG_KEYS.has(key)) {
      throw new Error(
        `Invalid read_text_file arguments: unsupported field "${key}" [INVALID_ARGUMENTS].`
      );
    }
  }
  const rawPath = rawArgs.path;
  if (typeof rawPath !== 'string' || rawPath.includes('\0') || rawPath.trim().length === 0) {
    throw new Error(
      'Invalid read_text_file arguments: path must be a non-empty string without NUL bytes [INVALID_PATH].'
    );
  }
  const trimmedPath = rawPath.trim();
  if (hasUnsafePathPrefix(trimmedPath) || isDriveRelativeOrRootRelativeOnWin32(trimmedPath)) {
    throw new Error(
      'Invalid read_text_file arguments: unsafe or drive-relative path format is not allowed [INVALID_PATH].'
    );
  }

  const offset = rawArgs.offset;
  if (
    offset !== undefined &&
    (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 1)
  ) {
    throw new Error(
      'Invalid read_text_file arguments: offset must be a positive integer >= 1 [INVALID_ARGUMENTS].'
    );
  }

  const limit = rawArgs.limit;
  if (
    limit !== undefined &&
    (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)
  ) {
    throw new Error(
      'Invalid read_text_file arguments: limit must be a positive integer >= 1 [INVALID_ARGUMENTS].'
    );
  }

  return {
    path: trimmedPath,
    ...(offset !== undefined ? { offset } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error('Tool "read_text_file" execution aborted [EXECUTION_ABORTED].');
  }
}

function accessDeniedError(): Error {
  return new Error(
    'Resource access denied: requested path is not within authorized read scope [RESOURCE_ACCESS_DENIED].'
  );
}

function notFoundError(): Error {
  return new Error('Resource not found within authorized read scope [RESOURCE_NOT_FOUND].');
}

function isErrnoWithCode(error: unknown, codes: readonly string[]): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { readonly code?: unknown }).code === 'string' &&
    codes.includes((error as { readonly code: string }).code)
  );
}

async function resolveAndVerifyAuthorizedTarget(
  rawPath: string,
  internalScope: InternalReadScope,
  signal: AbortSignal | undefined
): Promise<string> {
  assertNotAborted(signal);
  if (internalScope.fileGrants.size === 0 && internalScope.dirGrants.size === 0) {
    throw accessDeniedError();
  }

  const candidates: Array<{ readonly path: string; readonly dirKey?: string }> = [];

  if (isFullyQualifiedAbsolutePath(rawPath)) {
    const lexicalCandidate = resolve(rawPath);
    if (!internalScope.isLexicalCandidateAuthorized(lexicalCandidate)) {
      throw accessDeniedError();
    }
    candidates.push({ path: lexicalCandidate });
  } else {
    if (isAbsolute(rawPath) || internalScope.dirGrants.size === 0) {
      throw accessDeniedError();
    }
    for (const dirEntry of internalScope.dirGrants.values()) {
      const lexicalCandidate = resolve(dirEntry.canonicalPath, rawPath);
      const candidateKey = normalizeComparisonKey(lexicalCandidate);
      if (isStrictlyInsideKey(dirEntry.canonicalKey, candidateKey)) {
        candidates.push({ path: lexicalCandidate, dirKey: dirEntry.canonicalKey });
      }
    }
    if (candidates.length === 0) {
      throw accessDeniedError();
    }
  }

  if (candidates.length === 1) {
    const single = candidates[0];
    if (!single) {
      throw accessDeniedError();
    }
    return await verifySingleCandidateMetadata(single.path, internalScope, signal, single.dirKey);
  }

  const validTargets: string[] = [];
  for (const candidate of candidates) {
    try {
      const verified = await verifySingleCandidateMetadata(
        candidate.path,
        internalScope,
        signal,
        candidate.dirKey
      );
      validTargets.push(verified);
    } catch (error) {
      if (error instanceof Error && error.message.includes('[RESOURCE_NOT_FOUND]')) {
        continue;
      }
      throw error;
    }
  }

  if (validTargets.length === 0) {
    throw notFoundError();
  }
  if (validTargets.length > 1) {
    throw new Error(
      'Resource path is ambiguous across multiple authorized directories [RESOURCE_AMBIGUOUS].'
    );
  }
  const resolved = validTargets[0];
  if (!resolved) {
    throw notFoundError();
  }
  return resolved;
}

async function verifySingleCandidateMetadata(
  lexicalCandidate: string,
  internalScope: InternalReadScope,
  signal: AbortSignal | undefined,
  requiredDirKey?: string
): Promise<string> {
  assertNotAborted(signal);
  if (!internalScope.isLexicalCandidateAuthorized(lexicalCandidate)) {
    throw accessDeniedError();
  }

  let lstatEntry: Awaited<ReturnType<typeof fsPromises.lstat>>;
  try {
    lstatEntry = await fsPromises.lstat(lexicalCandidate);
  } catch (error) {
    if (isErrnoWithCode(error, ['ENOENT', 'ENOTDIR'])) {
      throw notFoundError();
    }
    throw accessDeniedError();
  }

  assertNotAborted(signal);

  let canonicalTarget: string;
  try {
    canonicalTarget = await fsPromises.realpath(lexicalCandidate);
  } catch (error) {
    // Fail closed if a symlink's target cannot be verified inside scope.
    if (lstatEntry.isSymbolicLink()) {
      throw accessDeniedError();
    }
    if (isErrnoWithCode(error, ['ENOENT', 'ENOTDIR'])) {
      throw notFoundError();
    }
    throw accessDeniedError();
  }

  assertNotAborted(signal);
  if (!internalScope.isCanonicalAuthorized(canonicalTarget)) {
    throw accessDeniedError();
  }
  if (
    requiredDirKey !== undefined &&
    !isStrictlyInsideKey(requiredDirKey, normalizeComparisonKey(canonicalTarget))
  ) {
    throw accessDeniedError();
  }

  return canonicalTarget;
}

async function readUtf8TextFileContent(
  canonicalPath: string,
  internalScope: InternalReadScope,
  maxFileBytes: number,
  signal: AbortSignal | undefined
): Promise<{ readonly text: string; readonly byteLength: number }> {
  assertNotAborted(signal);
  if (!internalScope.isCanonicalAuthorized(canonicalPath)) {
    throw accessDeniedError();
  }

  let handle: Awaited<ReturnType<typeof fsPromises.open>>;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    handle = await fsPromises.open(canonicalPath, flags);
  } catch (error) {
    if (isErrnoWithCode(error, ['ENOENT', 'ENOTDIR'])) {
      throw notFoundError();
    }
    throw accessDeniedError();
  }

  try {
    const stats = await handle.stat();
    assertNotAborted(signal);
    if (!internalScope.isCanonicalAuthorized(canonicalPath)) {
      throw accessDeniedError();
    }
    if (!stats.isFile()) {
      throw new Error('Resource is not a readable regular file [NOT_REGULAR_FILE].');
    }
    if (stats.size > maxFileBytes) {
      throw new Error('File size exceeds authorized read limit [FILE_TOO_LARGE].');
    }

    const decoder = new TextDecoder('utf-8', { fatal: true });
    const chunkBuffer = Buffer.allocUnsafe(READ_CHUNK_SIZE);
    const decodedChunks: string[] = [];
    let totalBytesRead = 0;

    while (true) {
      assertNotAborted(signal);
      if (!internalScope.isCanonicalAuthorized(canonicalPath)) {
        throw accessDeniedError();
      }

      const { bytesRead } = await handle.read(chunkBuffer, 0, READ_CHUNK_SIZE, totalBytesRead);
      if (bytesRead === 0) {
        break;
      }

      totalBytesRead += bytesRead;
      if (totalBytesRead > maxFileBytes) {
        throw new Error('File size exceeds authorized read limit [FILE_TOO_LARGE].');
      }

      const slice = chunkBuffer.subarray(0, bytesRead);
      if (slice.includes(0)) {
        throw new Error('Unsupported non-text binary file content [UNSUPPORTED_BINARY_FILE].');
      }

      try {
        decodedChunks.push(decoder.decode(slice, { stream: true }));
      } catch {
        throw new Error('Unsupported non-UTF-8 text file content [UNSUPPORTED_BINARY_FILE].');
      }
    }

    try {
      decodedChunks.push(decoder.decode());
    } catch {
      throw new Error('Unsupported non-UTF-8 text file content [UNSUPPORTED_BINARY_FILE].');
    }

    assertNotAborted(signal);
    if (!internalScope.isCanonicalAuthorized(canonicalPath)) {
      throw accessDeniedError();
    }

    return {
      text: decodedChunks.join(''),
      byteLength: totalBytesRead,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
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
  readonly internalScope: InternalReadScope;
  readonly maxFileBytes: number;
  readonly signal: AbortSignal | undefined;
  readonly expectedTargetKey?: string;
}) {
  const { rawParams, internalScope, maxFileBytes, signal, expectedTargetKey } = params;
  const validated = validateReadArgs(rawParams);
  const canonicalPath = await resolveAndVerifyAuthorizedTarget(
    validated.path,
    internalScope,
    signal
  );
  if (
    expectedTargetKey !== undefined &&
    normalizeComparisonKey(canonicalPath) !== expectedTargetKey
  ) {
    throw new Error(
      'Resource target binding changed after approval inspection [TARGET_BINDING_CHANGED].'
    );
  }
  const { text: fullText, byteLength } = await readUtf8TextFileContent(
    canonicalPath,
    internalScope,
    maxFileBytes,
    signal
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
  const internalScope = INTERNAL_SCOPES.get(options.scope);
  if (!internalScope) {
    throw new Error(
      'createReadTextFileTool requires a ReadResourceScope created by createReadResourceScope().'
    );
  }
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_READ_TEXT_FILE_MAX_BYTES;
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) {
    throw new Error(
      `Invalid maxFileBytes "${String(options.maxFileBytes)}": expected a positive safe integer.`
    );
  }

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
      const canonicalPath = await resolveAndVerifyAuthorizedTarget(
        validated.path,
        internalScope,
        signal
      );
      const targetKey = normalizeComparisonKey(canonicalPath);

      const allowAlwaysScopes: HostApprovalScopeOption[] = [
        {
          scopeId: 'file',
          kind: 'file',
          resourceKey: targetKey,
          displayTarget: canonicalPath,
        },
      ];
      let dirIdx = 0;
      for (const dirEntry of internalScope.dirGrants.values()) {
        if (isStrictlyInsideKey(dirEntry.canonicalKey, targetKey)) {
          allowAlwaysScopes.push({
            scopeId: `dir:${dirIdx}`,
            kind: 'directory',
            resourceKey: dirEntry.canonicalKey,
            displayTarget: dirEntry.canonicalPath,
          });
          dirIdx += 1;
        }
      }

      return {
        targetKey,
        targetKind: 'file',
        displayTarget: canonicalPath,
        action: READ_TEXT_FILE_TOOL_NAME,
        impact: 'Read UTF-8 text content from the authorized target file.',
        allowAlwaysScopes,
        isScopeCurrentlyValid(scopeOption) {
          if (scopeOption.kind === 'file') {
            return internalScope.isCanonicalAuthorized(canonicalPath);
          }
          if (scopeOption.kind === 'directory') {
            return (
              internalScope.dirGrants.has(scopeOption.resourceKey) &&
              isStrictlyInsideKey(scopeOption.resourceKey, targetKey)
            );
          }
          return false;
        },
        async verifyBinding(verifySignal) {
          const reResolved = await resolveAndVerifyAuthorizedTarget(
            validated.path,
            internalScope,
            verifySignal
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
