import { type Dirent, existsSync, constants as fsConstants, realpathSync, statSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, resolve, sep, win32 } from 'node:path';
import type { HostApprovalScopeOption } from '../host/types.js';

export const DEFAULT_FILE_TOOL_MAX_BYTES = 1024 * 1024;
const READ_CHUNK_SIZE = 64 * 1024;

export interface ResourceScopeOptions {
  /** Explicit authorized absolute file paths. Default: none (default-deny). */
  readonly files?: readonly string[];
  /** Explicit authorized absolute directory paths. Default: none (default-deny). */
  readonly directories?: readonly string[];
}

export interface ResourceScopeSnapshot {
  readonly files: readonly string[];
  readonly directories: readonly string[];
}

export interface ResourceGrantEntry {
  readonly lexicalPath: string;
  readonly lexicalKey: string;
  readonly canonicalPath: string;
  readonly canonicalKey: string;
}

export interface InternalResourceScope {
  readonly scopeKind: 'read' | 'write' | 'edit';
  readonly fileGrants: Map<string, ResourceGrantEntry>;
  readonly dirGrants: Map<string, ResourceGrantEntry>;
  readonly changeListeners: Set<() => void>;
  isCanonicalFileAuthorized(canonicalPath: string): boolean;
  isLexicalFileCandidateAuthorized(lexicalPath: string): boolean;
  isCanonicalPathOrDirAuthorized(canonicalPath: string): boolean;
  isLexicalPathOrDirCandidateAuthorized(lexicalPath: string): boolean;
  getSnapshot(): ResourceScopeSnapshot;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

export function hasUnsafePathPrefix(rawPath: string): boolean {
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

export function isFullyQualifiedAbsolutePath(rawPath: string): boolean {
  if (hasUnsafePathPrefix(rawPath)) {
    return false;
  }
  if (process.platform === 'win32') {
    return /^[A-Za-z]:[\\/]/u.test(rawPath) || /^\\\\[^\\/]+[\\/][^\\/]+/u.test(rawPath);
  }
  return posix.isAbsolute(rawPath);
}

export function isDriveRelativeOrRootRelativeOnWin32(rawPath: string): boolean {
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

export function normalizeComparisonKey(targetPath: string): string {
  const resolved = process.platform === 'win32' ? win32.resolve(targetPath) : resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function canonicalizeBestEffort(targetPath: string): string {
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

export function isStrictlyInsideKey(dirKey: string, candidateKey: string): boolean {
  if (dirKey === candidateKey) {
    return false;
  }
  const prefix = dirKey.endsWith(sep) ? dirKey : `${dirKey}${sep}`;
  return candidateKey.startsWith(prefix);
}

export function isSameOrInsideKey(dirKey: string, candidateKey: string): boolean {
  return dirKey === candidateKey || isStrictlyInsideKey(dirKey, candidateKey);
}

export function isErrnoWithCode(error: unknown, codes: readonly string[]): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { readonly code?: unknown }).code === 'string' &&
    codes.includes((error as { readonly code: string }).code)
  );
}

export function assertNotAborted(signal: AbortSignal | undefined, toolName: string): void {
  if (signal?.aborted) {
    throw new Error(`Tool "${toolName}" execution aborted [EXECUTION_ABORTED].`);
  }
}

export function accessDeniedError(verb: 'read' | 'write' | 'edit' = 'read'): Error {
  return new Error(
    `Resource access denied: requested path is not within authorized ${verb} scope [RESOURCE_ACCESS_DENIED].`
  );
}

export function notFoundError(verb: 'read' | 'write' | 'edit' = 'read'): Error {
  return new Error(`Resource not found within authorized ${verb} scope [RESOURCE_NOT_FOUND].`);
}

export function validateToolPathValue(rawPath: unknown, toolName: string): string {
  if (typeof rawPath !== 'string' || rawPath.includes('\0') || rawPath.trim().length === 0) {
    throw new Error(
      `Invalid ${toolName} arguments: path must be a non-empty string without NUL bytes [INVALID_PATH].`
    );
  }
  const trimmedPath = rawPath.trim();
  if (hasUnsafePathPrefix(trimmedPath) || isDriveRelativeOrRootRelativeOnWin32(trimmedPath)) {
    throw new Error(
      `Invalid ${toolName} arguments: unsafe or drive-relative path format is not allowed [INVALID_PATH].`
    );
  }
  return trimmedPath;
}

export function validatePositiveLimitArg(
  value: unknown,
  fieldName: string,
  toolName: string
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(
      `Invalid ${toolName} arguments: ${fieldName} must be a positive integer >= 1 [INVALID_ARGUMENTS].`
    );
  }
  return value;
}

export function assertAllowedArgKeys(
  rawArgs: unknown,
  allowedKeys: ReadonlySet<string>,
  toolName: string
): Record<string, unknown> {
  if (!isPlainRecord(rawArgs)) {
    throw new Error(`Invalid ${toolName} arguments: expected a plain object [INVALID_ARGUMENTS].`);
  }
  for (const key of Object.keys(rawArgs)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `Invalid ${toolName} arguments: unsupported field "${key}" [INVALID_ARGUMENTS].`
      );
    }
  }
  return rawArgs;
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

export function createInternalResourceScope(
  scopeKind: 'read' | 'write' | 'edit',
  label: string,
  options: ResourceScopeOptions = {}
): {
  readonly internal: InternalResourceScope;
  getAuthorizedResources(): ResourceScopeSnapshot;
  isAuthorizedPath(targetPath: string, allowDirExact?: boolean): boolean;
  revokeFile(filePath: string): boolean;
  revokeDirectory(dirPath: string): boolean;
  revokeAll(): void;
} {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new Error(`${label} options must be an object when provided.`);
  }
  if (options.files !== undefined && !Array.isArray(options.files)) {
    throw new Error(`${label}.files must be an array of file paths.`);
  }
  if (options.directories !== undefined && !Array.isArray(options.directories)) {
    throw new Error(`${label}.directories must be an array of directory paths.`);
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

  const isCanonicalFileAuthorized = (canonicalPath: string): boolean => {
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

  const isLexicalFileCandidateAuthorized = (lexicalPath: string): boolean => {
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

  const isCanonicalPathOrDirAuthorized = (canonicalPath: string): boolean => {
    const key = normalizeComparisonKey(canonicalPath);
    if (fileGrants.has(key)) {
      return true;
    }
    for (const dirEntry of dirGrants.values()) {
      if (isSameOrInsideKey(dirEntry.canonicalKey, key)) {
        return true;
      }
    }
    return false;
  };

  const isLexicalPathOrDirCandidateAuthorized = (lexicalPath: string): boolean => {
    const key = normalizeComparisonKey(lexicalPath);
    for (const fileEntry of fileGrants.values()) {
      if (fileEntry.lexicalKey === key || fileEntry.canonicalKey === key) {
        return true;
      }
    }
    for (const dirEntry of dirGrants.values()) {
      if (
        isSameOrInsideKey(dirEntry.lexicalKey, key) ||
        isSameOrInsideKey(dirEntry.canonicalKey, key)
      ) {
        return true;
      }
    }
    return false;
  };

  const getSnapshot = (): ResourceScopeSnapshot =>
    Object.freeze({
      files: Object.freeze([...fileGrants.values()].map((entry) => entry.canonicalPath)),
      directories: Object.freeze([...dirGrants.values()].map((entry) => entry.canonicalPath)),
    });

  const internal: InternalResourceScope = {
    scopeKind,
    fileGrants,
    dirGrants,
    changeListeners,
    isCanonicalFileAuthorized,
    isLexicalFileCandidateAuthorized,
    isCanonicalPathOrDirAuthorized,
    isLexicalPathOrDirCandidateAuthorized,
    getSnapshot,
  };

  return {
    internal,
    getAuthorizedResources: getSnapshot,
    isAuthorizedPath(targetPath: string, allowDirExact = false): boolean {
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
      const checkDir = allowDirExact ? isSameOrInsideKey : isStrictlyInsideKey;
      const checkLexical = allowDirExact
        ? isLexicalPathOrDirCandidateAuthorized
        : isLexicalFileCandidateAuthorized;
      const checkCanonical = allowDirExact
        ? isCanonicalPathOrDirAuthorized
        : isCanonicalFileAuthorized;

      if (isFullyQualifiedAbsolutePath(trimmed)) {
        const lexical = resolve(trimmed);
        if (!checkLexical(lexical)) {
          return false;
        }
        return checkCanonical(canonicalizeBestEffort(lexical));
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
        if (!checkDir(onlyDir.canonicalKey, normalizeComparisonKey(candidate))) {
          return false;
        }
        const canonical = canonicalizeBestEffort(candidate);
        return checkDir(onlyDir.canonicalKey, normalizeComparisonKey(canonical));
      }
      let matched = 0;
      for (const dirEntry of dirGrants.values()) {
        const candidate = resolve(dirEntry.canonicalPath, trimmed);
        const candidateKey = normalizeComparisonKey(candidate);
        if (!checkDir(dirEntry.canonicalKey, candidateKey)) {
          continue;
        }
        if (existsSync(candidate)) {
          const canonical = canonicalizeBestEffort(candidate);
          if (checkDir(dirEntry.canonicalKey, normalizeComparisonKey(canonical))) {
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
}

export async function verifySingleCandidateMetadata(
  lexicalCandidate: string,
  internalScope: InternalResourceScope,
  signal: AbortSignal | undefined,
  options: {
    readonly toolName: string;
    readonly verb: 'read' | 'write' | 'edit';
    readonly allowDirTarget?: boolean;
    readonly requiredDirKey?: string;
  }
): Promise<string> {
  const { toolName, verb, allowDirTarget = false, requiredDirKey } = options;
  assertNotAborted(signal, toolName);

  const checkLexical = allowDirTarget
    ? internalScope.isLexicalPathOrDirCandidateAuthorized
    : internalScope.isLexicalFileCandidateAuthorized;
  const checkCanonical = allowDirTarget
    ? internalScope.isCanonicalPathOrDirAuthorized
    : internalScope.isCanonicalFileAuthorized;
  const checkDir = allowDirTarget ? isSameOrInsideKey : isStrictlyInsideKey;

  if (!checkLexical(lexicalCandidate)) {
    throw accessDeniedError(verb);
  }

  let lstatEntry: Awaited<ReturnType<typeof fsPromises.lstat>>;
  try {
    lstatEntry = await fsPromises.lstat(lexicalCandidate);
  } catch (error) {
    if (isErrnoWithCode(error, ['ENOENT', 'ENOTDIR'])) {
      throw notFoundError(verb);
    }
    throw accessDeniedError(verb);
  }

  assertNotAborted(signal, toolName);

  let canonicalTarget: string;
  try {
    canonicalTarget = await fsPromises.realpath(lexicalCandidate);
  } catch (error) {
    if (lstatEntry.isSymbolicLink()) {
      throw accessDeniedError(verb);
    }
    if (isErrnoWithCode(error, ['ENOENT', 'ENOTDIR'])) {
      throw notFoundError(verb);
    }
    throw accessDeniedError(verb);
  }

  assertNotAborted(signal, toolName);
  if (!checkCanonical(canonicalTarget)) {
    throw accessDeniedError(verb);
  }
  if (
    requiredDirKey !== undefined &&
    !checkDir(requiredDirKey, normalizeComparisonKey(canonicalTarget))
  ) {
    throw accessDeniedError(verb);
  }

  return canonicalTarget;
}

export async function resolveAndVerifyExistingTarget(
  rawPath: string,
  internalScope: InternalResourceScope,
  signal: AbortSignal | undefined,
  options: {
    readonly toolName: string;
    readonly verb: 'read' | 'write' | 'edit';
    readonly allowDirTarget?: boolean;
  }
): Promise<string> {
  const { toolName, verb, allowDirTarget = false } = options;
  assertNotAborted(signal, toolName);
  if (internalScope.fileGrants.size === 0 && internalScope.dirGrants.size === 0) {
    throw accessDeniedError(verb);
  }

  const checkLexical = allowDirTarget
    ? internalScope.isLexicalPathOrDirCandidateAuthorized
    : internalScope.isLexicalFileCandidateAuthorized;
  const checkDir = allowDirTarget ? isSameOrInsideKey : isStrictlyInsideKey;

  const candidates: Array<{ readonly path: string; readonly dirKey?: string }> = [];

  if (isFullyQualifiedAbsolutePath(rawPath)) {
    const lexicalCandidate = resolve(rawPath);
    if (!checkLexical(lexicalCandidate)) {
      throw accessDeniedError(verb);
    }
    candidates.push({ path: lexicalCandidate });
  } else {
    if (isAbsolute(rawPath) || internalScope.dirGrants.size === 0) {
      throw accessDeniedError(verb);
    }
    for (const dirEntry of internalScope.dirGrants.values()) {
      const lexicalCandidate = resolve(dirEntry.canonicalPath, rawPath);
      const candidateKey = normalizeComparisonKey(lexicalCandidate);
      if (checkDir(dirEntry.canonicalKey, candidateKey)) {
        candidates.push({ path: lexicalCandidate, dirKey: dirEntry.canonicalKey });
      }
    }
    if (candidates.length === 0) {
      throw accessDeniedError(verb);
    }
  }

  if (candidates.length === 1) {
    const single = candidates[0];
    if (!single) {
      throw accessDeniedError(verb);
    }
    return await verifySingleCandidateMetadata(single.path, internalScope, signal, {
      toolName,
      verb,
      allowDirTarget,
      ...(single.dirKey !== undefined ? { requiredDirKey: single.dirKey } : {}),
    });
  }

  const validTargets: string[] = [];
  for (const candidate of candidates) {
    try {
      const verified = await verifySingleCandidateMetadata(candidate.path, internalScope, signal, {
        toolName,
        verb,
        allowDirTarget,
        ...(candidate.dirKey !== undefined ? { requiredDirKey: candidate.dirKey } : {}),
      });
      validTargets.push(verified);
    } catch (error) {
      if (error instanceof Error && error.message.includes('[RESOURCE_NOT_FOUND]')) {
        continue;
      }
      throw error;
    }
  }

  if (validTargets.length === 0) {
    throw notFoundError(verb);
  }
  if (validTargets.length > 1) {
    throw new Error(
      'Resource path is ambiguous across multiple authorized directories [RESOURCE_AMBIGUOUS].'
    );
  }
  const resolved = validTargets[0];
  if (!resolved) {
    throw notFoundError(verb);
  }
  return resolved;
}

export async function readUtf8TextBufferAndDecode(
  canonicalPath: string,
  internalScope: InternalResourceScope,
  maxFileBytes: number,
  signal: AbortSignal | undefined,
  options: {
    readonly toolName: string;
    readonly verb: 'read' | 'edit';
    readonly ignoreBom?: boolean;
  }
): Promise<{
  readonly text: string;
  readonly rawBuffer: Buffer;
  readonly byteLength: number;
  readonly stats: Awaited<ReturnType<Awaited<ReturnType<typeof fsPromises.open>>['stat']>>;
}> {
  const { toolName, verb, ignoreBom = false } = options;
  assertNotAborted(signal, toolName);
  if (!internalScope.isCanonicalFileAuthorized(canonicalPath)) {
    throw accessDeniedError(verb);
  }

  let handle: Awaited<ReturnType<typeof fsPromises.open>>;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    handle = await fsPromises.open(canonicalPath, flags);
  } catch (error) {
    if (isErrnoWithCode(error, ['ENOENT', 'ENOTDIR'])) {
      throw notFoundError(verb);
    }
    throw accessDeniedError(verb);
  }

  try {
    const stats = await handle.stat();
    assertNotAborted(signal, toolName);
    if (!internalScope.isCanonicalFileAuthorized(canonicalPath)) {
      throw accessDeniedError(verb);
    }
    if (!stats.isFile()) {
      throw new Error('Resource is not a readable regular file [NOT_REGULAR_FILE].');
    }
    if (stats.size > maxFileBytes) {
      throw new Error('File size exceeds authorized limit [FILE_TOO_LARGE].');
    }

    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: ignoreBom });
    const chunkBuffer = Buffer.allocUnsafe(READ_CHUNK_SIZE);
    const decodedChunks: string[] = [];
    const rawChunks: Buffer[] = [];
    let totalBytesRead = 0;

    while (true) {
      assertNotAborted(signal, toolName);
      if (!internalScope.isCanonicalFileAuthorized(canonicalPath)) {
        throw accessDeniedError(verb);
      }

      const { bytesRead } = await handle.read(chunkBuffer, 0, READ_CHUNK_SIZE, totalBytesRead);
      if (bytesRead === 0) {
        break;
      }

      totalBytesRead += bytesRead;
      if (totalBytesRead > maxFileBytes) {
        throw new Error('File size exceeds authorized limit [FILE_TOO_LARGE].');
      }

      const slice = chunkBuffer.subarray(0, bytesRead);
      if (slice.includes(0)) {
        throw new Error('Unsupported non-text binary file content [UNSUPPORTED_BINARY_FILE].');
      }

      rawChunks.push(Buffer.from(slice));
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

    assertNotAborted(signal, toolName);
    if (!internalScope.isCanonicalFileAuthorized(canonicalPath)) {
      throw accessDeniedError(verb);
    }

    return {
      text: decodedChunks.join(''),
      rawBuffer: Buffer.concat(rawChunks, totalBytesRead),
      byteLength: totalBytesRead,
      stats,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export function buildFileAndDirAllowAlwaysScopes(
  internalScope: InternalResourceScope,
  canonicalPath: string,
  targetKind: 'file' | 'directory'
): HostApprovalScopeOption[] {
  const targetKey = normalizeComparisonKey(canonicalPath);
  const scopes: HostApprovalScopeOption[] = [];

  if (targetKind === 'file') {
    scopes.push({
      scopeId: 'file',
      kind: 'file',
      resourceKey: targetKey,
      displayTarget: canonicalPath,
    });
  }

  let dirIdx = 0;
  for (const dirEntry of internalScope.dirGrants.values()) {
    const matches =
      targetKind === 'directory'
        ? isSameOrInsideKey(dirEntry.canonicalKey, targetKey)
        : isStrictlyInsideKey(dirEntry.canonicalKey, targetKey);
    if (matches) {
      scopes.push({
        scopeId: `dir:${dirIdx}`,
        kind: 'directory',
        resourceKey: dirEntry.canonicalKey,
        displayTarget: dirEntry.canonicalPath,
      });
      dirIdx += 1;
    }
  }

  return scopes;
}

export function isAllowAlwaysScopeCurrentlyValid(
  internalScope: InternalResourceScope,
  scopeOption: HostApprovalScopeOption,
  canonicalPath: string,
  targetKind: 'file' | 'directory'
): boolean {
  const targetKey = normalizeComparisonKey(canonicalPath);
  if (scopeOption.kind === 'file') {
    return (
      targetKind === 'file' &&
      scopeOption.resourceKey === targetKey &&
      internalScope.isCanonicalFileAuthorized(canonicalPath)
    );
  }
  if (scopeOption.kind === 'directory') {
    if (!internalScope.dirGrants.has(scopeOption.resourceKey)) {
      return false;
    }
    return targetKind === 'directory'
      ? isSameOrInsideKey(scopeOption.resourceKey, targetKey)
      : isStrictlyInsideKey(scopeOption.resourceKey, targetKey);
  }
  return false;
}

/**
 * Simple linear-time glob matcher supporting `*`, `?`, and `**` path segments (no regex).
 */
export function matchSimpleGlob(rawPattern: string, targetRelPath: string): boolean {
  const pattern = rawPattern.replace(/\\/g, '/').trim();
  const normalizedTarget = targetRelPath.replace(/\\/g, '/').replace(/^\/+/u, '');
  if (pattern.length === 0 || pattern === '*') {
    return true;
  }

  const matchSegment = (pat: string, seg: string): boolean => {
    let p = 0;
    let s = 0;
    let starIdx = -1;
    let matchIdx = 0;
    while (s < seg.length) {
      if (p < pat.length && (pat[p] === '?' || pat[p] === seg[s])) {
        p += 1;
        s += 1;
      } else if (p < pat.length && pat[p] === '*') {
        starIdx = p;
        matchIdx = s;
        p += 1;
      } else if (starIdx !== -1) {
        p = starIdx + 1;
        matchIdx += 1;
        s = matchIdx;
      } else {
        return false;
      }
    }
    while (p < pat.length && pat[p] === '*') {
      p += 1;
    }
    return p === pat.length;
  };

  if (!pattern.includes('/')) {
    const fileName = basename(normalizedTarget);
    return matchSegment(pattern, fileName);
  }

  const patSegs = pattern.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  const targetSegs = normalizedTarget.split('/').filter((seg) => seg.length > 0 && seg !== '.');

  let pi = 0;
  let ti = 0;
  let starSegIdx = -1;
  let matchSegIdx = 0;

  while (ti < targetSegs.length) {
    if (pi < patSegs.length && patSegs[pi] === '**') {
      starSegIdx = pi;
      matchSegIdx = ti;
      pi += 1;
    } else if (pi < patSegs.length && matchSegment(patSegs[pi] ?? '', targetSegs[ti] ?? '')) {
      pi += 1;
      ti += 1;
    } else if (starSegIdx !== -1) {
      pi = starSegIdx + 1;
      matchSegIdx += 1;
      ti = matchSegIdx;
    } else {
      return false;
    }
  }
  while (pi < patSegs.length && patSegs[pi] === '**') {
    pi += 1;
  }
  return pi === patSegs.length;
}

export interface WalkScopedFilesOptions {
  readonly internalScope: InternalResourceScope;
  readonly targetPath?: string;
  readonly maxDepth: number;
  readonly maxVisitedEntries: number;
  readonly signal: AbortSignal | undefined;
  readonly toolName: string;
}

export interface ScopedFileCandidate {
  readonly canonicalPath: string;
  readonly relativePath: string;
}

export interface WalkScopedFilesResult {
  readonly truncated: boolean;
  readonly truncationReason?: 'max_visited' | 'max_depth';
  readonly skippedUnsafeLinks: number;
}

export async function walkAuthorizedScopedFiles(
  options: WalkScopedFilesOptions,
  onFile: (candidate: ScopedFileCandidate) => Promise<'continue' | 'stop'> | 'continue' | 'stop'
): Promise<WalkScopedFilesResult> {
  const { internalScope, targetPath, maxDepth, maxVisitedEntries, signal, toolName } = options;

  assertNotAborted(signal, toolName);
  if (internalScope.fileGrants.size === 0 && internalScope.dirGrants.size === 0) {
    throw accessDeniedError('read');
  }

  const visitedFiles = new Set<string>();
  const visitedDirs = new Set<string>();
  let visitedEntries = 0;
  let skippedUnsafeLinks = 0;
  let truncated = false;
  let truncationReason: 'max_visited' | 'max_depth' | undefined;
  let stoppedEarly = false;

  const visitSingleFile = async (canonicalFile: string, relativePath: string): Promise<void> => {
    if (stoppedEarly) {
      return;
    }
    const key = normalizeComparisonKey(canonicalFile);
    if (visitedFiles.has(key)) {
      return;
    }
    visitedFiles.add(key);
    const decision = await onFile({ canonicalPath: canonicalFile, relativePath });
    if (decision === 'stop') {
      stoppedEarly = true;
    }
  };

  const walkDir = async (dirCanonical: string, relPrefix: string, depth: number): Promise<void> => {
    if (stoppedEarly || truncated) {
      return;
    }
    assertNotAborted(signal, toolName);
    if (!internalScope.isCanonicalPathOrDirAuthorized(dirCanonical)) {
      throw accessDeniedError('read');
    }

    const dirKey = normalizeComparisonKey(dirCanonical);
    if (visitedDirs.has(dirKey)) {
      return;
    }
    visitedDirs.add(dirKey);

    let dirEntries: Dirent<string>[];
    try {
      dirEntries = await fsPromises.readdir(dirCanonical, {
        encoding: 'utf8',
        withFileTypes: true,
      });
    } catch (error) {
      if (isErrnoWithCode(error, ['ENOENT', 'ENOTDIR'])) {
        return;
      }
      throw accessDeniedError('read');
    }

    dirEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const childDirs: Array<{ readonly path: string; readonly rel: string }> = [];

    for (const dirent of dirEntries) {
      if (stoppedEarly || truncated) {
        return;
      }
      assertNotAborted(signal, toolName);
      if (!internalScope.isCanonicalPathOrDirAuthorized(dirCanonical)) {
        throw accessDeniedError('read');
      }

      visitedEntries += 1;
      if (visitedEntries > maxVisitedEntries) {
        truncated = true;
        truncationReason = 'max_visited';
        return;
      }

      const fullEntry = join(dirCanonical, dirent.name);
      const relEntry = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;

      if (dirent.isSymbolicLink()) {
        // Never traverse into symlinked directories/junctions (prevents cycles & escapes).
        let resolvedLink: string;
        try {
          resolvedLink = await fsPromises.realpath(fullEntry);
        } catch {
          skippedUnsafeLinks += 1;
          continue;
        }
        if (!internalScope.isCanonicalFileAuthorized(resolvedLink)) {
          skippedUnsafeLinks += 1;
          continue;
        }
        try {
          const targetStat = await fsPromises.stat(resolvedLink);
          if (targetStat.isFile()) {
            await visitSingleFile(resolvedLink, relEntry);
          } else {
            skippedUnsafeLinks += 1;
          }
        } catch {
          skippedUnsafeLinks += 1;
        }
        continue;
      }

      if (dirent.isFile()) {
        await visitSingleFile(fullEntry, relEntry);
        continue;
      }

      if (dirent.isDirectory()) {
        // Extra junction/reparse safety check via lstat + realpath.
        let lstatEntry: Awaited<ReturnType<typeof fsPromises.lstat>>;
        let realSubdir: string;
        try {
          lstatEntry = await fsPromises.lstat(fullEntry);
          if (lstatEntry.isSymbolicLink()) {
            skippedUnsafeLinks += 1;
            continue;
          }
          realSubdir = await fsPromises.realpath(fullEntry);
        } catch {
          skippedUnsafeLinks += 1;
          continue;
        }
        if (!internalScope.isCanonicalPathOrDirAuthorized(realSubdir)) {
          skippedUnsafeLinks += 1;
          continue;
        }
        if (depth + 1 > maxDepth) {
          truncated = true;
          truncationReason = 'max_depth';
          continue;
        }
        childDirs.push({ path: realSubdir, rel: relEntry });
      }
    }

    for (const sub of childDirs) {
      if (stoppedEarly || truncated) {
        return;
      }
      await walkDir(sub.path, sub.rel, depth + 1);
    }
  };

  if (targetPath !== undefined) {
    const resolvedTarget = await resolveAndVerifyExistingTarget(targetPath, internalScope, signal, {
      toolName,
      verb: 'read',
      allowDirTarget: true,
    });
    const targetStat = await fsPromises.lstat(resolvedTarget);
    if (targetStat.isFile()) {
      await visitSingleFile(resolvedTarget, basename(resolvedTarget));
    } else if (targetStat.isDirectory()) {
      await walkDir(resolvedTarget, '', 0);
    } else {
      throw new Error('Resource is not a readable regular file or directory [NOT_REGULAR_FILE].');
    }
  } else {
    const sortedFiles = [...internalScope.fileGrants.values()].sort((a, b) =>
      a.canonicalPath < b.canonicalPath ? -1 : a.canonicalPath > b.canonicalPath ? 1 : 0
    );
    for (const fileGrant of sortedFiles) {
      if (stoppedEarly || truncated) {
        break;
      }
      try {
        const verified = await verifySingleCandidateMetadata(
          fileGrant.lexicalPath,
          internalScope,
          signal,
          { toolName, verb: 'read', allowDirTarget: false }
        );
        const st = await fsPromises.lstat(verified);
        if (st.isFile()) {
          await visitSingleFile(verified, basename(verified));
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

    const sortedDirs = [...internalScope.dirGrants.values()].sort((a, b) =>
      a.canonicalPath < b.canonicalPath ? -1 : a.canonicalPath > b.canonicalPath ? 1 : 0
    );
    for (const dirGrant of sortedDirs) {
      if (stoppedEarly || truncated) {
        break;
      }
      try {
        const verifiedDir = await verifySingleCandidateMetadata(
          dirGrant.lexicalPath,
          internalScope,
          signal,
          { toolName, verb: 'read', allowDirTarget: true }
        );
        const st = await fsPromises.lstat(verifiedDir);
        if (st.isDirectory()) {
          await walkDir(verifiedDir, '', 0);
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes('[EXECUTION_ABORTED]')) {
          throw error;
        }
        if (error instanceof Error && error.message.includes('[RESOURCE_NOT_FOUND]')) {
          continue;
        }
        throw error;
      }
    }
  }

  return {
    truncated,
    ...(truncationReason !== undefined ? { truncationReason } : {}),
    skippedUnsafeLinks,
  };
}

export function validatePositiveToolOption(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid ${label} "${String(value)}": expected a positive safe integer.`);
  }
  return value;
}

export function buildScopeFingerprint(internalScope: InternalResourceScope): string {
  const snap = internalScope.getSnapshot();
  return JSON.stringify({ files: snap.files, directories: snap.directories });
}

export function resolveMaxResultsArg(requested: number | undefined, configuredMax: number): number {
  if (requested === undefined) {
    return configuredMax;
  }
  return Math.min(requested, configuredMax);
}

export function clampFileTargetPathDisplay(targetPath: string): string {
  return targetPath;
}

export { fsConstants };
