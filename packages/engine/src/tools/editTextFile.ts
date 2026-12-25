import { createHash, randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { dirname, join } from 'node:path';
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
  normalizeComparisonKey,
  type ResourceScopeOptions,
  type ResourceScopeSnapshot,
  readUtf8TextBufferAndDecode,
  resolveAndVerifyExistingTarget,
  validatePositiveToolOption,
  validateToolPathValue,
} from './fileScope.js';

export const EDIT_TEXT_FILE_TOOL_NAME = 'edit_text_file';
export const DEFAULT_EDIT_TEXT_FILE_MAX_BYTES = DEFAULT_FILE_TOOL_MAX_BYTES;
const ALLOWED_ARG_KEYS = new Set(['path', 'oldText', 'newText']);

export type EditResourceScopeOptions = ResourceScopeOptions;
export type EditResourceScopeSnapshot = ResourceScopeSnapshot;

export interface EditResourceScope {
  readonly scopeKind: 'edit';
  /** Returns an immutable snapshot of currently active authorized editable files and directories. */
  getAuthorizedResources(): EditResourceScopeSnapshot;
  /** Checks whether `targetPath` is currently within authorized edit scope without reading contents. */
  isAuthorizedPath(targetPath: string): boolean;
  /** Revokes an explicit file grant without affecting other authorized files or directories. */
  revokeFile(filePath: string): boolean;
  /** Revokes an explicit directory grant without affecting other authorized directories or files. */
  revokeDirectory(dirPath: string): boolean;
  /** Revokes all file and directory grants in this scope. */
  revokeAll(): void;
}

export interface CreateEditTextFileToolOptions {
  /** Per-session explicit edit resource scope (default-deny; separate from read and write scopes). */
  readonly scope: EditResourceScope;
  /** Maximum file size in bytes for reading and writing edited UTF-8 files. Default: 1 MiB. */
  readonly maxFileBytes?: number;
}

export interface EditTextFileParams {
  readonly path: string;
  readonly oldText: string;
  readonly newText: string;
}

export interface EditTextFileDetails {
  readonly path: string;
  readonly previousBytes: number;
  readonly newBytes: number;
  readonly bomPreserved: boolean;
  readonly edited: true;
}

const INTERNAL_EDIT_SCOPES = new WeakMap<EditResourceScope, InternalResourceScope>();

function getInternalEditScope(scope: EditResourceScope, callerName: string): InternalResourceScope {
  const internalScope = INTERNAL_EDIT_SCOPES.get(scope);
  if (!internalScope) {
    throw new Error(
      `${callerName} requires an EditResourceScope created by createEditResourceScope().`
    );
  }
  return internalScope;
}

/**
 * Creates an explicit, per-session default-deny edit resource scope authorizing
 * targeted local replacement only on explicitly listed existing files/directories.
 * Neither ReadResourceScope nor WriteResourceScope grants edit permissions.
 */
export function createEditResourceScope(options: EditResourceScopeOptions = {}): EditResourceScope {
  const store = createInternalResourceScope('edit', 'EditResourceScope', options);
  const scope: EditResourceScope = {
    scopeKind: 'edit',
    getAuthorizedResources: store.getAuthorizedResources,
    isAuthorizedPath: (targetPath) => store.isAuthorizedPath(targetPath, false),
    revokeFile: store.revokeFile,
    revokeDirectory: store.revokeDirectory,
    revokeAll: store.revokeAll,
  };
  INTERNAL_EDIT_SCOPES.set(scope, store.internal);
  return scope;
}

const EditTextFileParameters = Type.Object(
  {
    path: Type.String({
      description: 'Path to an explicitly authorized existing UTF-8 text file to edit.',
    }),
    oldText: Type.String({
      description: 'Exact existing text to replace (must match uniquely within the file).',
    }),
    newText: Type.String({
      description: 'Replacement UTF-8 text (must differ from oldText; NUL bytes are rejected).',
    }),
  },
  { additionalProperties: false }
);

function validateEditArgs(rawArgs: unknown): EditTextFileParams {
  const args = assertAllowedArgKeys(rawArgs, ALLOWED_ARG_KEYS, EDIT_TEXT_FILE_TOOL_NAME);
  const path = validateToolPathValue(args.path, EDIT_TEXT_FILE_TOOL_NAME);

  const oldText = args.oldText;
  if (typeof oldText !== 'string' || oldText.length === 0 || oldText.includes('\0')) {
    throw new Error(
      `Invalid ${EDIT_TEXT_FILE_TOOL_NAME} arguments: oldText must be a non-empty string without NUL bytes [INVALID_ARGUMENTS].`
    );
  }

  const newText = args.newText;
  if (typeof newText !== 'string' || newText.includes('\0')) {
    throw new Error(
      `Invalid ${EDIT_TEXT_FILE_TOOL_NAME} arguments: newText must be a string without NUL bytes [INVALID_TEXT_CONTENT].`
    );
  }

  if (oldText === newText) {
    throw new Error(
      `Invalid ${EDIT_TEXT_FILE_TOOL_NAME} arguments: newText must differ from oldText [EDIT_NO_OP].`
    );
  }

  return { path, oldText, newText };
}

function countOccurrences(haystack: string, needle: string): { count: number; firstIndex: number } {
  let count = 0;
  let firstIndex = -1;
  let searchFrom = 0;
  while (searchFrom <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, searchFrom);
    if (idx === -1) {
      break;
    }
    if (firstIndex === -1) {
      firstIndex = idx;
    }
    count += 1;
    if (count > 1) {
      return { count, firstIndex };
    }
    searchFrom = idx + Math.max(1, needle.length);
  }
  return { count, firstIndex };
}

/**
 * Normalizes CRLF -> LF while tracking a mapping from each normalized character index
 * to the original string's UTF-16 index so untouched sections preserve exact line endings.
 */
function normalizeCrlfWithIndexMap(text: string): {
  readonly normalized: string;
  readonly origStartAtNorm: number[];
} {
  let normalized = '';
  const origStartAtNorm: number[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\r' && text[i + 1] === '\n') {
      origStartAtNorm.push(i);
      normalized += '\n';
      i += 2;
      continue;
    }
    origStartAtNorm.push(i);
    normalized += text[i];
    i += 1;
  }
  origStartAtNorm.push(text.length);
  return { normalized, origStartAtNorm };
}

function applyUniqueTextReplacement(bodyText: string, oldText: string, newText: string): string {
  const exact = countOccurrences(bodyText, oldText);
  if (exact.count > 1) {
    throw new Error(
      'Target oldText matched multiple locations in file; provide more context for an unambiguous edit [EDIT_AMBIGUOUS].'
    );
  }
  if (exact.count === 1) {
    return `${bodyText.slice(0, exact.firstIndex)}${newText}${bodyText.slice(exact.firstIndex + oldText.length)}`;
  }

  const normalizedOld = oldText.replace(/\r\n/g, '\n');
  const { normalized: normalizedBody, origStartAtNorm } = normalizeCrlfWithIndexMap(bodyText);
  const normalizedMatch = countOccurrences(normalizedBody, normalizedOld);

  if (normalizedMatch.count === 0) {
    throw new Error('Target oldText was not found in authorized file [EDIT_NOT_FOUND].');
  }
  if (normalizedMatch.count > 1) {
    throw new Error(
      'Target oldText matched multiple locations in file; provide more context for an unambiguous edit [EDIT_AMBIGUOUS].'
    );
  }

  const origStart = origStartAtNorm[normalizedMatch.firstIndex] ?? 0;
  const origEnd =
    origStartAtNorm[normalizedMatch.firstIndex + normalizedOld.length] ?? bodyText.length;
  const matchedOrigSpan = bodyText.slice(origStart, origEnd);
  const usesCrlf =
    matchedOrigSpan.includes('\r\n') ||
    (!matchedOrigSpan.includes('\n') && bodyText.includes('\r\n'));

  const normalizedNew = newText.replace(/\r\n/g, '\n');
  const adaptedNew = usesCrlf ? normalizedNew.replace(/\n/g, '\r\n') : normalizedNew;
  return `${bodyText.slice(0, origStart)}${adaptedNew}${bodyText.slice(origEnd)}`;
}

interface ReadFileSnapshot {
  readonly canonicalPath: string;
  readonly rawSha256: string;
  readonly previousBytes: number;
  readonly bodyText: string;
  readonly hasBom: boolean;
  readonly lstatSnapshot: BigIntStats;
}

interface PlannedEditSnapshot {
  readonly canonicalPath: string;
  readonly rawSha256: string;
  readonly previousBytes: number;
  readonly updatedBuffer: Buffer;
  readonly bomPreserved: boolean;
  readonly lstatSnapshot: BigIntStats;
}

async function readAuthorizedFileSnapshot(params: {
  readonly rawPath: string;
  readonly internalScope: InternalResourceScope;
  readonly maxFileBytes: number;
  readonly signal: AbortSignal | undefined;
}): Promise<ReadFileSnapshot> {
  const { rawPath, internalScope, maxFileBytes, signal } = params;
  const canonicalPath = await resolveAndVerifyExistingTarget(rawPath, internalScope, signal, {
    toolName: EDIT_TEXT_FILE_TOOL_NAME,
    verb: 'edit',
    allowDirTarget: false,
  });

  const lstatSnapshot = await fsPromises.lstat(canonicalPath, { bigint: true });
  if (lstatSnapshot.isSymbolicLink() || !lstatSnapshot.isFile()) {
    throw new Error('Resource is not a readable regular file [NOT_REGULAR_FILE].');
  }

  const { text, rawBuffer, byteLength } = await readUtf8TextBufferAndDecode(
    canonicalPath,
    internalScope,
    maxFileBytes,
    signal,
    { toolName: EDIT_TEXT_FILE_TOOL_NAME, verb: 'edit', ignoreBom: true }
  );

  const hasBom =
    rawBuffer.length >= 3 &&
    rawBuffer[0] === 0xef &&
    rawBuffer[1] === 0xbb &&
    rawBuffer[2] === 0xbf;
  const bodyText = hasBom && text.startsWith('\uFEFF') ? text.slice(1) : text;
  const rawSha256 = createHash('sha256').update(rawBuffer).digest('hex');

  return {
    canonicalPath,
    rawSha256,
    previousBytes: byteLength,
    bodyText,
    hasBom,
    lstatSnapshot,
  };
}

function planEditFromSnapshot(
  snapshot: ReadFileSnapshot,
  oldText: string,
  newText: string,
  maxFileBytes: number
): PlannedEditSnapshot {
  const updatedBody = applyUniqueTextReplacement(snapshot.bodyText, oldText, newText);
  const bodyBuffer = Buffer.from(updatedBody, 'utf8');
  const updatedBuffer = snapshot.hasBom
    ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bodyBuffer])
    : bodyBuffer;

  if (updatedBuffer.byteLength > maxFileBytes) {
    throw new Error(
      `Edited file size exceeds authorized limit (${maxFileBytes} bytes) [FILE_TOO_LARGE].`
    );
  }

  return {
    canonicalPath: snapshot.canonicalPath,
    rawSha256: snapshot.rawSha256,
    previousBytes: snapshot.previousBytes,
    updatedBuffer,
    bomPreserved: snapshot.hasBom,
    lstatSnapshot: snapshot.lstatSnapshot,
  };
}

async function readAndPlanEdit(params: {
  readonly rawPath: string;
  readonly oldText: string;
  readonly newText: string;
  readonly internalScope: InternalResourceScope;
  readonly maxFileBytes: number;
  readonly signal: AbortSignal | undefined;
  readonly expectedTargetKey?: string;
  readonly expectedContentSha256?: string;
}): Promise<PlannedEditSnapshot> {
  const snapshot = await readAuthorizedFileSnapshot(params);
  if (
    params.expectedTargetKey !== undefined &&
    normalizeComparisonKey(snapshot.canonicalPath) !== params.expectedTargetKey
  ) {
    throw new Error(
      'Resource target binding changed after approval inspection [TARGET_BINDING_CHANGED].'
    );
  }
  if (
    params.expectedContentSha256 !== undefined &&
    snapshot.rawSha256 !== params.expectedContentSha256
  ) {
    throw new Error(
      'Target file content changed after approval inspection [TARGET_BINDING_CHANGED].'
    );
  }
  return planEditFromSnapshot(snapshot, params.oldText, params.newText, params.maxFileBytes);
}

async function writeAllBuffer(
  handle: Awaited<ReturnType<typeof fsPromises.open>>,
  buffer: Buffer
): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, offset);
    if (bytesWritten <= 0) {
      throw new Error('Short write while writing edited temp file [WRITE_FAILED].');
    }
    offset += bytesWritten;
  }
}

async function executeEditTextFileCore(params: {
  readonly rawParams: unknown;
  readonly internalScope: InternalResourceScope;
  readonly maxFileBytes: number;
  readonly signal: AbortSignal | undefined;
  readonly expectedTargetKey?: string;
  readonly expectedContentSha256?: string;
}) {
  const {
    rawParams,
    internalScope,
    maxFileBytes,
    signal,
    expectedTargetKey,
    expectedContentSha256,
  } = params;
  const validated = validateEditArgs(rawParams);
  const plan = await readAndPlanEdit({
    rawPath: validated.path,
    oldText: validated.oldText,
    newText: validated.newText,
    internalScope,
    maxFileBytes,
    signal,
    ...(expectedTargetKey !== undefined ? { expectedTargetKey } : {}),
    ...(expectedContentSha256 !== undefined ? { expectedContentSha256 } : {}),
  });

  const parentDir = dirname(plan.canonicalPath);
  const tempPath = join(parentDir, `.mb-edit-${randomUUID()}.tmp`);
  const tempFlags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);

  let committed = false;
  let tempCreated = false;

  try {
    const tempHandle = await fsPromises.open(
      tempPath,
      tempFlags,
      Number(plan.lstatSnapshot.mode & 0o777n) || 0o666
    );
    tempCreated = true;

    try {
      await writeAllBuffer(tempHandle, plan.updatedBuffer);
      await tempHandle.sync();
    } finally {
      await tempHandle.close().catch(() => undefined);
    }

    assertNotAborted(signal, EDIT_TEXT_FILE_TOOL_NAME);
    if (!internalScope.isCanonicalFileAuthorized(plan.canonicalPath)) {
      throw accessDeniedError('edit');
    }

    // Re-verify target metadata immediately before atomic rename commit.
    let currentLstat: BigIntStats;
    try {
      currentLstat = await fsPromises.lstat(plan.canonicalPath, { bigint: true });
    } catch (error) {
      if (isErrnoWithCode(error, ['ENOENT'])) {
        throw new Error(
          'Target file disappeared before edit commit [TARGET_CONCURRENTLY_MODIFIED].'
        );
      }
      throw accessDeniedError('edit');
    }

    if (currentLstat.isSymbolicLink() || !currentLstat.isFile()) {
      throw new Error(
        'Target file type changed before edit commit [TARGET_CONCURRENTLY_MODIFIED].'
      );
    }
    if (
      currentLstat.ino !== plan.lstatSnapshot.ino ||
      currentLstat.dev !== plan.lstatSnapshot.dev ||
      currentLstat.size !== plan.lstatSnapshot.size ||
      currentLstat.mtimeNs !== plan.lstatSnapshot.mtimeNs
    ) {
      throw new Error(
        'Target file was modified concurrently before edit commit [TARGET_CONCURRENTLY_MODIFIED].'
      );
    }

    await fsPromises.rename(tempPath, plan.canonicalPath);
    committed = true;
  } finally {
    if (tempCreated && !committed) {
      await fsPromises.unlink(tempPath).catch(() => undefined);
    }
  }

  return {
    content: [
      {
        type: 'text' as const,
        text: `Edited UTF-8 text file "${plan.canonicalPath}" (${plan.previousBytes} -> ${plan.updatedBuffer.byteLength} bytes).`,
      },
    ],
    details: {
      path: plan.canonicalPath,
      previousBytes: plan.previousBytes,
      newBytes: plan.updatedBuffer.byteLength,
      bomPreserved: plan.bomPreserved,
      edited: true as const,
    },
  };
}

/**
 * Creates a restricted UTF-8 text file editor bound to an explicit `EditResourceScope`.
 * Performs unique local replacement, preserves untouched content, line endings, and BOM,
 * writes via temp-file + fsync + atomic rename, and aborts on target/content drift.
 */
export function createEditTextFileTool(options: CreateEditTextFileToolOptions) {
  if (typeof options !== 'object' || options === null) {
    throw new Error('createEditTextFileTool options object with scope is required.');
  }
  const internalScope = getInternalEditScope(options.scope, 'createEditTextFileTool');
  const maxFileBytes =
    options.maxFileBytes !== undefined
      ? validatePositiveToolOption(options.maxFileBytes, 'maxFileBytes')
      : DEFAULT_EDIT_TEXT_FILE_MAX_BYTES;

  const tool = defineTool<typeof EditTextFileParameters, EditTextFileDetails>({
    name: EDIT_TEXT_FILE_TOOL_NAME,
    label: 'Edit Text File',
    description:
      'Perform a unique targeted text replacement inside an explicitly authorized existing UTF-8 text file. Fails if oldText is missing or ambiguous.',
    promptSnippet: 'Replace a unique exact text span inside an explicitly authorized UTF-8 file.',
    parameters: EditTextFileParameters,
    executionMode: 'sequential',
    prepareArguments(rawArgs: unknown) {
      return validateEditArgs(rawArgs);
    },
    async execute(_toolCallId, params, signal) {
      return executeEditTextFileCore({
        rawParams: params,
        internalScope,
        maxFileBytes,
        signal,
      });
    },
  });

  registerToolApprovalInspector(tool, {
    async inspect(rawParams, signal): Promise<HostToolTargetInspection> {
      const validated = validateEditArgs(rawParams);
      const plan = await readAndPlanEdit({
        rawPath: validated.path,
        oldText: validated.oldText,
        newText: validated.newText,
        internalScope,
        maxFileBytes,
        signal,
      });
      const targetKey = normalizeComparisonKey(plan.canonicalPath);
      const expectedSha256 = plan.rawSha256;
      const allowAlwaysScopes = buildFileAndDirAllowAlwaysScopes(
        internalScope,
        plan.canonicalPath,
        'file'
      );

      return {
        targetKey,
        targetKind: 'file',
        displayTarget: plan.canonicalPath,
        action: EDIT_TEXT_FILE_TOOL_NAME,
        impact: 'Apply a targeted UTF-8 text replacement to the authorized existing file.',
        allowAlwaysScopes,
        isScopeCurrentlyValid(scopeOption) {
          return isAllowAlwaysScopeCurrentlyValid(
            internalScope,
            scopeOption,
            plan.canonicalPath,
            'file'
          );
        },
        async verifyBinding(verifySignal) {
          await readAndPlanEdit({
            rawPath: validated.path,
            oldText: validated.oldText,
            newText: validated.newText,
            internalScope,
            maxFileBytes,
            signal: verifySignal,
            expectedTargetKey: targetKey,
            expectedContentSha256: expectedSha256,
          });
        },
        executeBound(_toolCallId, params, execSignal, _onUpdate, _ctx, expectedTargetKey) {
          return executeEditTextFileCore({
            rawParams: params,
            internalScope,
            maxFileBytes,
            signal: execSignal,
            expectedTargetKey,
            expectedContentSha256: expectedSha256,
          });
        },
        subscribeInvalidation(listener) {
          internalScope.changeListeners.add(listener);
          return () => {
            internalScope.changeListeners.delete(listener);
          };
        },
      };
    },
  });

  return tool;
}
