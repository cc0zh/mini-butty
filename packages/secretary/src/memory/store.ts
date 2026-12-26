import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SecretaryError } from '../errors.js';
import { isPlainObject, writeJsonAtomically } from '../storage.js';
import {
  DEFAULT_MEMORY_QUERY_LIMIT,
  MAX_MEMORY_ALIAS_CODE_POINTS,
  MAX_MEMORY_ALIASES,
  MAX_MEMORY_APPLICABILITY_CODE_POINTS,
  MAX_MEMORY_CONTENT_CODE_POINTS,
  MAX_MEMORY_DEPRECATION_REASON_CODE_POINTS,
  MAX_MEMORY_EVIDENCE_ID_CODE_POINTS,
  MAX_MEMORY_EVIDENCE_LABEL_CODE_POINTS,
  MAX_MEMORY_EVIDENCE_REFS,
  MAX_MEMORY_NOTES,
  MAX_MEMORY_QUERY_LIMIT,
  MAX_MEMORY_SUMMARY_CODE_POINTS,
  MAX_MEMORY_TITLE_CODE_POINTS,
  MAX_MEMORY_TOPIC_CODE_POINTS,
  MEMORY_STORE_FILENAME,
  MEMORY_STORE_FORMAT_VERSION,
  type MemoryCreateInput,
  type MemoryEvidenceKind,
  type MemoryEvidenceRef,
  type MemoryForgetInput,
  type MemoryForgetResult,
  type MemoryNote,
  type MemoryNoteCategory,
  type MemoryNoteSource,
  type MemoryNoteStatus,
  type MemoryNoteSummary,
  type MemoryQueryOptions,
  type MemoryQueryResult,
  type MemoryReadOptions,
  type MemoryReadResult,
  type MemoryScope,
  type MemoryStatus,
  type MemoryStoreFile,
  type MemoryUnavailableCause,
  type MemoryUpdateInput,
  type MemoryWriteAuthority,
  type MemoryWriteOptions,
  type PersistedMemoryNote,
  type SecretaryMemoryConfig,
  type SecretaryMemoryHandle,
} from './types.js';

export interface ResolvedMemoryConfig {
  readonly enabled: boolean;
}

export interface MemoryStoreOptions {
  readonly writeJson?: (targetPath: string, data: unknown) => void;
}

const VALID_CATEGORIES = new Set<MemoryNoteCategory>([
  'profile',
  'preference',
  'rule',
  'decision',
  'experience',
]);
const VALID_STATUSES = new Set<MemoryNoteStatus>(['active', 'deprecated']);
const VALID_SOURCES = new Set<MemoryNoteSource>(['user_explicit', 'observed']);
const VALID_AUTHORITIES = new Set<MemoryWriteAuthority>(['host_user', 'observed']);
const VALID_EVIDENCE_KINDS = new Set<MemoryEvidenceKind>([
  'session_message',
  'work_result',
  'user_input',
  'external_ref',
]);

const ALLOWED_MEMORY_CONFIG_KEYS = new Set(['enabled']);
const ALLOWED_CREATE_KEYS = new Set([
  'title',
  'summary',
  'content',
  'category',
  'scope',
  'source',
  'applicability',
  'aliases',
  'evidence',
  'expectedStoreVersion',
]);
const ALLOWED_EDIT_INPUT_KEYS = new Set(['kind', 'memoryId', 'expectedRevision', 'patch']);
const ALLOWED_DEPRECATE_INPUT_KEYS = new Set(['kind', 'memoryId', 'expectedRevision', 'reason']);
const ALLOWED_REACTIVATE_INPUT_KEYS = new Set(['kind', 'memoryId', 'expectedRevision']);
const ALLOWED_PATCH_KEYS = new Set([
  'title',
  'summary',
  'content',
  'category',
  'scope',
  'applicability',
  'aliases',
  'evidence',
  'source',
]);
const ALLOWED_FORGET_KEYS = new Set(['memoryId', 'expectedRevision']);
const ALLOWED_QUERY_KEYS = new Set([
  'category',
  'scopeKind',
  'topic',
  'status',
  'source',
  'limit',
  'offset',
]);
const ALLOWED_READ_KEYS = new Set(['expectedRevision', 'offset', 'limit']);
const ALLOWED_WRITE_OPTIONS_KEYS = new Set(['authority']);
const ALLOWED_EVIDENCE_KEYS = new Set(['kind', 'refId', 'label']);
const ALLOWED_STORE_FILE_KEYS = new Set([
  'formatVersion',
  'storeVersion',
  'createdAt',
  'updatedAt',
  'notes',
]);
const ALLOWED_PERSISTED_NOTE_KEYS = new Set([
  'memoryId',
  'revision',
  'status',
  'title',
  'summary',
  'content',
  'category',
  'scope',
  'applicability',
  'aliases',
  'source',
  'evidence',
  'createdAt',
  'updatedAt',
  'deprecatedAt',
  'deprecationReason',
]);

const MEMORY_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/u;

export function resolveMemoryConfig(
  raw: boolean | SecretaryMemoryConfig | undefined
): ResolvedMemoryConfig {
  if (raw === undefined || raw === false) {
    return { enabled: false };
  }
  if (raw === true) {
    return { enabled: true };
  }
  if (!isPlainObject(raw)) {
    throw new SecretaryError(
      'INVALID_CONFIG',
      'memory must be a boolean or a plain configuration object.'
    );
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_MEMORY_CONFIG_KEYS.has(key)) {
      throw new SecretaryError(
        'INVALID_CONFIG',
        `Unknown memory option "${key}". Allowed keys: enabled.`
      );
    }
  }
  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== 'boolean') {
    throw new SecretaryError('INVALID_CONFIG', 'memory.enabled must be a boolean.');
  }
  return { enabled };
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
  errorCode: 'MEMORY_INVALID_INPUT' | 'STORE_CORRUPT' = 'MEMORY_INVALID_INPUT'
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new SecretaryError(errorCode, `Unexpected field "${key}" in ${label}.`);
    }
  }
}

function countCodePoints(text: string): number {
  let count = 0;
  for (const _cp of text) {
    count += 1;
  }
  return count;
}

function validateBoundedTrimmedText(
  raw: unknown,
  field: string,
  maxCodePoints: number,
  errorCode: 'MEMORY_INVALID_INPUT' | 'STORE_CORRUPT' = 'MEMORY_INVALID_INPUT'
): string {
  if (typeof raw !== 'string' || raw.includes('\0')) {
    throw new SecretaryError(errorCode, `${field} must be a valid string without NUL bytes.`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new SecretaryError(errorCode, `${field} must be a non-empty string.`);
  }
  if (countCodePoints(trimmed) > maxCodePoints) {
    throw new SecretaryError(
      errorCode,
      `${field} exceeds maximum length of ${maxCodePoints} code points.`
    );
  }
  return trimmed;
}

function validateBoundedMarkdownContent(
  raw: unknown,
  field: string,
  maxCodePoints: number,
  errorCode: 'MEMORY_INVALID_INPUT' | 'STORE_CORRUPT' = 'MEMORY_INVALID_INPUT'
): string {
  if (typeof raw !== 'string' || raw.includes('\0')) {
    throw new SecretaryError(errorCode, `${field} must be a valid string without NUL bytes.`);
  }
  if (raw.trim().length === 0) {
    throw new SecretaryError(errorCode, `${field} must not be empty or whitespace-only.`);
  }
  if (countCodePoints(raw) > maxCodePoints) {
    throw new SecretaryError(
      errorCode,
      `${field} exceeds maximum length of ${maxCodePoints} code points.`
    );
  }
  return raw;
}

function validateMemoryId(
  raw: unknown,
  errorCode: 'MEMORY_INVALID_INPUT' | 'STORE_CORRUPT' = 'MEMORY_INVALID_INPUT'
): string {
  if (
    typeof raw !== 'string' ||
    raw.includes('\0') ||
    raw.trim() !== raw ||
    !MEMORY_ID_PATTERN.test(raw)
  ) {
    throw new SecretaryError(errorCode, 'memoryId must be a valid safe identifier.');
  }
  return raw;
}

function validateScope(
  raw: unknown,
  errorCode: 'MEMORY_INVALID_INPUT' | 'STORE_CORRUPT' = 'MEMORY_INVALID_INPUT'
): MemoryScope {
  if (!isPlainObject(raw)) {
    throw new SecretaryError(errorCode, 'scope must be a plain object.');
  }
  if (raw.kind === 'general') {
    for (const key of Object.keys(raw)) {
      if (key !== 'kind') {
        throw new SecretaryError(
          errorCode,
          `General scope must not include "${key}" (unexpected field).`
        );
      }
    }
    return { kind: 'general' };
  }
  if (raw.kind === 'topic') {
    for (const key of Object.keys(raw)) {
      if (key !== 'kind' && key !== 'topic') {
        throw new SecretaryError(errorCode, `Unexpected field "${key}" in topic scope.`);
      }
    }
    const topic = validateBoundedTrimmedText(
      raw.topic,
      'scope.topic',
      MAX_MEMORY_TOPIC_CODE_POINTS,
      errorCode
    );
    return { kind: 'topic', topic };
  }
  throw new SecretaryError(errorCode, 'scope.kind must be "general" or "topic".');
}

function validateCategory(
  raw: unknown,
  errorCode: 'MEMORY_INVALID_INPUT' | 'STORE_CORRUPT' = 'MEMORY_INVALID_INPUT'
): MemoryNoteCategory {
  if (typeof raw !== 'string' || !VALID_CATEGORIES.has(raw as MemoryNoteCategory)) {
    throw new SecretaryError(
      errorCode,
      'category must be one of profile, preference, rule, decision, experience.'
    );
  }
  return raw as MemoryNoteCategory;
}

function validateSource(
  raw: unknown,
  errorCode: 'MEMORY_INVALID_INPUT' | 'STORE_CORRUPT' = 'MEMORY_INVALID_INPUT'
): MemoryNoteSource {
  if (typeof raw !== 'string' || !VALID_SOURCES.has(raw as MemoryNoteSource)) {
    throw new SecretaryError(errorCode, 'source must be "user_explicit" or "observed".');
  }
  return raw as MemoryNoteSource;
}

function validateAliases(
  raw: unknown,
  errorCode: 'MEMORY_INVALID_INPUT' | 'STORE_CORRUPT' = 'MEMORY_INVALID_INPUT'
): string[] {
  if (!Array.isArray(raw)) {
    throw new SecretaryError(errorCode, 'aliases must be an array of strings.');
  }
  if (raw.length > MAX_MEMORY_ALIASES) {
    throw new SecretaryError(errorCode, `aliases exceeds maximum count of ${MAX_MEMORY_ALIASES}.`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const normalized = validateBoundedTrimmedText(
      raw[i],
      `aliases[${i}]`,
      MAX_MEMORY_ALIAS_CODE_POINTS,
      errorCode
    );
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function validateEvidence(
  raw: unknown,
  errorCode: 'MEMORY_INVALID_INPUT' | 'STORE_CORRUPT' = 'MEMORY_INVALID_INPUT'
): MemoryEvidenceRef[] {
  if (!Array.isArray(raw)) {
    throw new SecretaryError(errorCode, 'evidence must be an array.');
  }
  if (raw.length > MAX_MEMORY_EVIDENCE_REFS) {
    throw new SecretaryError(
      errorCode,
      `evidence exceeds maximum count of ${MAX_MEMORY_EVIDENCE_REFS}.`
    );
  }
  const out: MemoryEvidenceRef[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isPlainObject(item)) {
      throw new SecretaryError(errorCode, `evidence[${i}] must be a plain object.`);
    }
    assertAllowedKeys(item, ALLOWED_EVIDENCE_KEYS, `evidence[${i}]`, errorCode);
    if (
      typeof item.kind !== 'string' ||
      !VALID_EVIDENCE_KINDS.has(item.kind as MemoryEvidenceKind)
    ) {
      throw new SecretaryError(errorCode, `evidence[${i}].kind is invalid.`);
    }
    const refId = validateBoundedTrimmedText(
      item.refId,
      `evidence[${i}].refId`,
      MAX_MEMORY_EVIDENCE_ID_CODE_POINTS,
      errorCode
    );
    let label: string | undefined;
    if (item.label !== undefined) {
      label = validateBoundedTrimmedText(
        item.label,
        `evidence[${i}].label`,
        MAX_MEMORY_EVIDENCE_LABEL_CODE_POINTS,
        errorCode
      );
    }
    out.push({
      kind: item.kind as MemoryEvidenceKind,
      refId,
      ...(label !== undefined ? { label } : {}),
    });
  }
  return out;
}

function validateIsoTimestamp(raw: unknown, field: string): string {
  if (typeof raw !== 'string' || raw.includes('\0') || raw.trim().length === 0) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid timestamp "${field}" in memory.json.`);
  }
  if (Number.isNaN(Date.parse(raw))) {
    throw new SecretaryError('STORE_CORRUPT', `Unparseable timestamp "${field}" in memory.json.`);
  }
  return raw;
}

function validatePositiveSafeInt(
  raw: unknown,
  field: string,
  errorCode: 'MEMORY_INVALID_INPUT' | 'STORE_CORRUPT' = 'MEMORY_INVALID_INPUT'
): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw new SecretaryError(errorCode, `${field} must be a positive safe integer.`);
  }
  return raw;
}

function validateNonNegativeSafeInt(
  raw: unknown,
  field: string,
  errorCode: 'MEMORY_INVALID_INPUT' | 'STORE_CORRUPT' = 'MEMORY_INVALID_INPUT'
): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new SecretaryError(errorCode, `${field} must be a non-negative safe integer.`);
  }
  return raw;
}

function validatePersistedNote(raw: unknown, index: number): PersistedMemoryNote {
  const ctx = `notes[${index}]`;
  if (!isPlainObject(raw)) {
    throw new SecretaryError('STORE_CORRUPT', `Corrupt ${ctx} in memory.json.`);
  }
  assertAllowedKeys(raw, ALLOWED_PERSISTED_NOTE_KEYS, ctx, 'STORE_CORRUPT');

  const memoryId = validateMemoryId(raw.memoryId, 'STORE_CORRUPT');
  const revision = validatePositiveSafeInt(raw.revision, `${ctx}.revision`, 'STORE_CORRUPT');
  if (typeof raw.status !== 'string' || !VALID_STATUSES.has(raw.status as MemoryNoteStatus)) {
    throw new SecretaryError('STORE_CORRUPT', `Invalid ${ctx}.status in memory.json.`);
  }
  const status = raw.status as MemoryNoteStatus;
  const title = validateBoundedTrimmedText(
    raw.title,
    `${ctx}.title`,
    MAX_MEMORY_TITLE_CODE_POINTS,
    'STORE_CORRUPT'
  );
  const summary = validateBoundedTrimmedText(
    raw.summary,
    `${ctx}.summary`,
    MAX_MEMORY_SUMMARY_CODE_POINTS,
    'STORE_CORRUPT'
  );
  const content = validateBoundedMarkdownContent(
    raw.content,
    `${ctx}.content`,
    MAX_MEMORY_CONTENT_CODE_POINTS,
    'STORE_CORRUPT'
  );
  const category = validateCategory(raw.category, 'STORE_CORRUPT');
  const scope = validateScope(raw.scope, 'STORE_CORRUPT');
  const applicability =
    raw.applicability !== undefined
      ? validateBoundedTrimmedText(
          raw.applicability,
          `${ctx}.applicability`,
          MAX_MEMORY_APPLICABILITY_CODE_POINTS,
          'STORE_CORRUPT'
        )
      : undefined;
  const aliases = validateAliases(raw.aliases, 'STORE_CORRUPT');
  const source = validateSource(raw.source, 'STORE_CORRUPT');
  const evidence = validateEvidence(raw.evidence, 'STORE_CORRUPT');
  const createdAt = validateIsoTimestamp(raw.createdAt, `${ctx}.createdAt`);
  const updatedAt = validateIsoTimestamp(raw.updatedAt, `${ctx}.updatedAt`);

  let deprecatedAt: string | undefined;
  let deprecationReason: string | undefined;
  if (status === 'deprecated') {
    deprecatedAt = validateIsoTimestamp(raw.deprecatedAt, `${ctx}.deprecatedAt`);
    if (raw.deprecationReason !== undefined) {
      deprecationReason = validateBoundedTrimmedText(
        raw.deprecationReason,
        `${ctx}.deprecationReason`,
        MAX_MEMORY_DEPRECATION_REASON_CODE_POINTS,
        'STORE_CORRUPT'
      );
    }
  } else if (raw.deprecatedAt !== undefined || raw.deprecationReason !== undefined) {
    throw new SecretaryError(
      'STORE_CORRUPT',
      `Active note ${ctx} must not carry deprecatedAt or deprecationReason.`
    );
  }

  return {
    memoryId,
    revision,
    status,
    title,
    summary,
    content,
    category,
    scope,
    ...(applicability !== undefined ? { applicability } : {}),
    aliases,
    source,
    evidence,
    createdAt,
    updatedAt,
    ...(deprecatedAt !== undefined ? { deprecatedAt } : {}),
    ...(deprecationReason !== undefined ? { deprecationReason } : {}),
  };
}

function decodeStrictUtf8(rawBytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBytes);
  } catch (error) {
    throw new SecretaryError('STORE_CORRUPT', 'Invalid UTF-8 byte sequence in memory.json.', {
      cause: error,
    });
  }
}

class UnsupportedMemoryFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedMemoryFormatError';
  }
}

export function validateMemoryStoreFile(raw: unknown): MemoryStoreFile {
  if (!isPlainObject(raw)) {
    throw new SecretaryError('STORE_CORRUPT', 'memory.json root must be a plain JSON object.');
  }
  if (raw.formatVersion !== MEMORY_STORE_FORMAT_VERSION) {
    throw new UnsupportedMemoryFormatError(
      `Unsupported memory.json formatVersion "${String(raw.formatVersion)}". Expected ${MEMORY_STORE_FORMAT_VERSION}.`
    );
  }
  assertAllowedKeys(raw, ALLOWED_STORE_FILE_KEYS, 'memory.json', 'STORE_CORRUPT');

  const storeVersion = validateNonNegativeSafeInt(
    raw.storeVersion,
    'storeVersion',
    'STORE_CORRUPT'
  );
  const createdAt = validateIsoTimestamp(raw.createdAt, 'createdAt');
  const updatedAt = validateIsoTimestamp(raw.updatedAt, 'updatedAt');
  if (!Array.isArray(raw.notes)) {
    throw new SecretaryError('STORE_CORRUPT', 'memory.json notes must be an array.');
  }
  if (raw.notes.length > MAX_MEMORY_NOTES) {
    throw new SecretaryError(
      'STORE_CORRUPT',
      `memory.json notes exceed maximum count of ${MAX_MEMORY_NOTES}.`
    );
  }
  if (raw.notes.length > 0 && storeVersion < 1) {
    throw new SecretaryError(
      'STORE_CORRUPT',
      'memory.json with existing notes must have storeVersion >= 1.'
    );
  }

  const seenIds = new Set<string>();
  const notes: PersistedMemoryNote[] = [];
  for (let i = 0; i < raw.notes.length; i += 1) {
    const validated = validatePersistedNote(raw.notes[i], i);
    if (seenIds.has(validated.memoryId)) {
      throw new SecretaryError(
        'STORE_CORRUPT',
        `Duplicate memoryId "${validated.memoryId}" in memory.json.`
      );
    }
    seenIds.add(validated.memoryId);
    notes.push(validated);
  }

  return {
    formatVersion: MEMORY_STORE_FORMAT_VERSION,
    storeVersion,
    createdAt,
    updatedAt,
    notes,
  };
}

function deepFreezeClone<T>(value: T): T {
  if (Array.isArray(value)) {
    const cloned = value.map((item) => deepFreezeClone(item));
    return Object.freeze(cloned) as unknown as T;
  }
  if (isPlainObject(value)) {
    const cloned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        cloned[k] = deepFreezeClone(v);
      }
    }
    return Object.freeze(cloned) as T;
  }
  return value;
}

function toNoteSummary(note: PersistedMemoryNote): MemoryNoteSummary {
  return deepFreezeClone({
    memoryId: note.memoryId,
    revision: note.revision,
    status: note.status,
    title: note.title,
    summary: note.summary,
    category: note.category,
    scope: note.scope,
    ...(note.applicability !== undefined ? { applicability: note.applicability } : {}),
    aliases: note.aliases,
    source: note.source,
    evidence: note.evidence,
    contentCodePoints: countCodePoints(note.content),
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
    ...(note.deprecatedAt !== undefined ? { deprecatedAt: note.deprecatedAt } : {}),
    ...(note.deprecationReason !== undefined ? { deprecationReason: note.deprecationReason } : {}),
  });
}

function toMemoryNoteSnapshot(note: PersistedMemoryNote, storeVersion: number): MemoryNote {
  return deepFreezeClone({
    ...toNoteSummary(note),
    content: note.content,
    storeVersion,
  });
}

function validateWriteAuthority(options?: MemoryWriteOptions): MemoryWriteAuthority {
  if (options === undefined) {
    return 'host_user';
  }
  if (!isPlainObject(options)) {
    throw new SecretaryError(
      'MEMORY_INVALID_INPUT',
      'Memory write options must be a plain object.'
    );
  }
  assertAllowedKeys(options, ALLOWED_WRITE_OPTIONS_KEYS, 'writeOptions');
  const authority = options.authority ?? 'host_user';
  if (typeof authority !== 'string' || !VALID_AUTHORITIES.has(authority as MemoryWriteAuthority)) {
    throw new SecretaryError(
      'MEMORY_INVALID_INPUT',
      'authority must be "host_user" or "observed".'
    );
  }
  return authority as MemoryWriteAuthority;
}

interface NormalizedCreatePayload {
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly category: MemoryNoteCategory;
  readonly scope: MemoryScope;
  readonly source: MemoryNoteSource;
  readonly applicability?: string;
  readonly aliases: readonly string[];
  readonly evidence: readonly MemoryEvidenceRef[];
  readonly expectedStoreVersion?: number;
}

function validateAndFreezeCreateInput(
  raw: MemoryCreateInput,
  authority: MemoryWriteAuthority
): NormalizedCreatePayload {
  if (!isPlainObject(raw)) {
    throw new SecretaryError('MEMORY_INVALID_INPUT', 'create input must be a plain object.');
  }
  assertAllowedKeys(raw, ALLOWED_CREATE_KEYS, 'createInput');

  const title = validateBoundedTrimmedText(raw.title, 'title', MAX_MEMORY_TITLE_CODE_POINTS);
  const summary = validateBoundedTrimmedText(
    raw.summary,
    'summary',
    MAX_MEMORY_SUMMARY_CODE_POINTS
  );
  const content = validateBoundedMarkdownContent(
    raw.content,
    'content',
    MAX_MEMORY_CONTENT_CODE_POINTS
  );
  const category = validateCategory(raw.category);
  const scope = validateScope(raw.scope);
  const source = validateSource(raw.source);

  if (authority === 'observed' && source === 'user_explicit') {
    throw new SecretaryError(
      'MEMORY_AUTHORITY_FORBIDDEN',
      'Low-authority observed writes cannot create user_explicit memory notes.'
    );
  }

  const applicability =
    raw.applicability !== undefined
      ? validateBoundedTrimmedText(
          raw.applicability,
          'applicability',
          MAX_MEMORY_APPLICABILITY_CODE_POINTS
        )
      : undefined;
  const aliases = raw.aliases !== undefined ? validateAliases(raw.aliases) : [];
  const evidence = raw.evidence !== undefined ? validateEvidence(raw.evidence) : [];
  const expectedStoreVersion =
    raw.expectedStoreVersion !== undefined
      ? validateNonNegativeSafeInt(raw.expectedStoreVersion, 'expectedStoreVersion')
      : undefined;

  return deepFreezeClone({
    title,
    summary,
    content,
    category,
    scope,
    source,
    ...(applicability !== undefined ? { applicability } : {}),
    aliases,
    evidence,
    ...(expectedStoreVersion !== undefined ? { expectedStoreVersion } : {}),
  });
}

type NormalizedUpdatePayload =
  | {
      readonly kind: 'edit';
      readonly memoryId: string;
      readonly expectedRevision: number;
      readonly patch: {
        readonly title?: string;
        readonly summary?: string;
        readonly content?: string;
        readonly category?: MemoryNoteCategory;
        readonly scope?: MemoryScope;
        readonly applicability?: string | null;
        readonly aliases?: readonly string[] | null;
        readonly evidence?: readonly MemoryEvidenceRef[] | null;
        readonly source?: MemoryNoteSource;
      };
    }
  | {
      readonly kind: 'deprecate';
      readonly memoryId: string;
      readonly expectedRevision: number;
      readonly reason?: string;
    }
  | {
      readonly kind: 'reactivate';
      readonly memoryId: string;
      readonly expectedRevision: number;
    };

function validateAndFreezeUpdateInput(
  raw: MemoryUpdateInput,
  authority: MemoryWriteAuthority
): NormalizedUpdatePayload {
  if (!isPlainObject(raw)) {
    throw new SecretaryError('MEMORY_INVALID_INPUT', 'update input must be a plain object.');
  }
  const kind = raw.kind;
  if (kind === 'edit') {
    assertAllowedKeys(raw, ALLOWED_EDIT_INPUT_KEYS, 'update(edit)');
    const memoryId = validateMemoryId(raw.memoryId);
    const expectedRevision = validatePositiveSafeInt(raw.expectedRevision, 'expectedRevision');
    if (!isPlainObject(raw.patch)) {
      throw new SecretaryError(
        'MEMORY_INVALID_INPUT',
        'update(edit).patch must be a plain object.'
      );
    }
    assertAllowedKeys(raw.patch, ALLOWED_PATCH_KEYS, 'update(edit).patch');

    const rawPatch = raw.patch as Record<string, unknown>;
    const normalizedPatch: {
      title?: string;
      summary?: string;
      content?: string;
      category?: MemoryNoteCategory;
      scope?: MemoryScope;
      applicability?: string | null;
      aliases?: readonly string[] | null;
      evidence?: readonly MemoryEvidenceRef[] | null;
      source?: MemoryNoteSource;
    } = {};

    let hasMutationField = false;
    if (rawPatch.title !== undefined) {
      normalizedPatch.title = validateBoundedTrimmedText(
        rawPatch.title,
        'patch.title',
        MAX_MEMORY_TITLE_CODE_POINTS
      );
      hasMutationField = true;
    }
    if (rawPatch.summary !== undefined) {
      normalizedPatch.summary = validateBoundedTrimmedText(
        rawPatch.summary,
        'patch.summary',
        MAX_MEMORY_SUMMARY_CODE_POINTS
      );
      hasMutationField = true;
    }
    if (rawPatch.content !== undefined) {
      normalizedPatch.content = validateBoundedMarkdownContent(
        rawPatch.content,
        'patch.content',
        MAX_MEMORY_CONTENT_CODE_POINTS
      );
      hasMutationField = true;
    }
    if (rawPatch.category !== undefined) {
      normalizedPatch.category = validateCategory(rawPatch.category);
      hasMutationField = true;
    }
    if (rawPatch.scope !== undefined) {
      normalizedPatch.scope = validateScope(rawPatch.scope);
      hasMutationField = true;
    }
    if (rawPatch.applicability !== undefined) {
      normalizedPatch.applicability =
        rawPatch.applicability === null
          ? null
          : validateBoundedTrimmedText(
              rawPatch.applicability,
              'patch.applicability',
              MAX_MEMORY_APPLICABILITY_CODE_POINTS
            );
      hasMutationField = true;
    }
    if (rawPatch.aliases !== undefined) {
      normalizedPatch.aliases =
        rawPatch.aliases === null ? null : validateAliases(rawPatch.aliases);
      hasMutationField = true;
    }
    if (rawPatch.evidence !== undefined) {
      normalizedPatch.evidence =
        rawPatch.evidence === null ? null : validateEvidence(rawPatch.evidence);
      hasMutationField = true;
    }
    if (rawPatch.source !== undefined) {
      const nextSource = validateSource(rawPatch.source);
      if (authority === 'observed' && nextSource === 'user_explicit') {
        throw new SecretaryError(
          'MEMORY_AUTHORITY_FORBIDDEN',
          'Low-authority observed writes cannot promote a memory note to user_explicit.'
        );
      }
      normalizedPatch.source = nextSource;
      hasMutationField = true;
    }

    if (!hasMutationField) {
      throw new SecretaryError(
        'MEMORY_INVALID_INPUT',
        'update(edit).patch must specify at least one field to update.'
      );
    }

    return deepFreezeClone({
      kind: 'edit',
      memoryId,
      expectedRevision,
      patch: normalizedPatch,
    });
  }

  if (kind === 'deprecate') {
    assertAllowedKeys(raw, ALLOWED_DEPRECATE_INPUT_KEYS, 'update(deprecate)');
    const memoryId = validateMemoryId(raw.memoryId);
    const expectedRevision = validatePositiveSafeInt(raw.expectedRevision, 'expectedRevision');
    const reason =
      raw.reason !== undefined
        ? validateBoundedTrimmedText(
            raw.reason,
            'reason',
            MAX_MEMORY_DEPRECATION_REASON_CODE_POINTS
          )
        : undefined;
    return deepFreezeClone({
      kind: 'deprecate',
      memoryId,
      expectedRevision,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  if (kind === 'reactivate') {
    assertAllowedKeys(raw, ALLOWED_REACTIVATE_INPUT_KEYS, 'update(reactivate)');
    const memoryId = validateMemoryId(raw.memoryId);
    const expectedRevision = validatePositiveSafeInt(raw.expectedRevision, 'expectedRevision');
    return deepFreezeClone({
      kind: 'reactivate',
      memoryId,
      expectedRevision,
    });
  }

  throw new SecretaryError(
    'MEMORY_INVALID_INPUT',
    'update.kind must be "edit", "deprecate", or "reactivate".'
  );
}

function validateAndFreezeForgetInput(raw: MemoryForgetInput): MemoryForgetInput {
  if (!isPlainObject(raw)) {
    throw new SecretaryError('MEMORY_INVALID_INPUT', 'forget input must be a plain object.');
  }
  assertAllowedKeys(raw, ALLOWED_FORGET_KEYS, 'forgetInput');
  return deepFreezeClone({
    memoryId: validateMemoryId(raw.memoryId),
    expectedRevision: validatePositiveSafeInt(raw.expectedRevision, 'expectedRevision'),
  });
}

function compareNotesForQuery(a: PersistedMemoryNote, b: PersistedMemoryNote): number {
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt > b.updatedAt ? -1 : 1;
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt > b.createdAt ? -1 : 1;
  }
  return a.memoryId.localeCompare(b.memoryId);
}

export class MemoryStore {
  readonly #enabled: boolean;
  readonly #available: boolean;
  readonly #storePath: string;
  readonly #writeJson: (targetPath: string, data: unknown) => void;
  readonly #unavailableCause?: MemoryUnavailableCause;
  readonly #unavailableReason?: string;

  #storeExists: boolean;
  #snapshot: MemoryStoreFile;
  #tail: Promise<void> = Promise.resolve();
  #closing = false;
  #closed = false;

  private constructor(params: {
    readonly enabled: boolean;
    readonly available: boolean;
    readonly storePath: string;
    readonly storeExists: boolean;
    readonly snapshot: MemoryStoreFile;
    readonly writeJson: (targetPath: string, data: unknown) => void;
    readonly unavailableCause?: MemoryUnavailableCause;
    readonly unavailableReason?: string;
  }) {
    this.#enabled = params.enabled;
    this.#available = params.available;
    this.#storePath = params.storePath;
    this.#storeExists = params.storeExists;
    this.#snapshot = params.snapshot;
    this.#writeJson = params.writeJson;
    if (params.unavailableCause !== undefined) {
      this.#unavailableCause = params.unavailableCause;
    }
    if (params.unavailableReason !== undefined) {
      this.#unavailableReason = params.unavailableReason;
    }
  }

  static createDisabled(dataDir: string): MemoryStore {
    const now = new Date().toISOString();
    return new MemoryStore({
      enabled: false,
      available: false,
      storePath: join(dataDir, MEMORY_STORE_FILENAME),
      storeExists: false,
      snapshot: {
        formatVersion: MEMORY_STORE_FORMAT_VERSION,
        storeVersion: 0,
        createdAt: now,
        updatedAt: now,
        notes: [],
      },
      writeJson: writeJsonAtomically,
    });
  }

  static openOrCreate(
    dataDir: string,
    config: ResolvedMemoryConfig,
    options?: MemoryStoreOptions
  ): MemoryStore {
    if (!config.enabled) {
      return MemoryStore.createDisabled(dataDir);
    }
    const storePath = join(dataDir, MEMORY_STORE_FILENAME);
    const writeJson = options?.writeJson ?? writeJsonAtomically;
    const now = new Date().toISOString();
    const emptySnapshot: MemoryStoreFile = {
      formatVersion: MEMORY_STORE_FORMAT_VERSION,
      storeVersion: 0,
      createdAt: now,
      updatedAt: now,
      notes: [],
    };

    let exists = false;
    try {
      exists = existsSync(storePath);
    } catch (error) {
      return new MemoryStore({
        enabled: true,
        available: false,
        storePath,
        storeExists: false,
        snapshot: emptySnapshot,
        writeJson,
        unavailableCause: 'LOAD_FAILED',
        unavailableReason: `Failed to inspect memory.json: ${error instanceof Error ? error.message : String(error)}`,
      });
    }

    if (!exists) {
      return new MemoryStore({
        enabled: true,
        available: true,
        storePath,
        storeExists: false,
        snapshot: emptySnapshot,
        writeJson,
      });
    }

    try {
      const rawBytes = readFileSync(storePath);
      const rawText = decodeStrictUtf8(rawBytes);
      const parsed: unknown = JSON.parse(rawText);
      const validated = validateMemoryStoreFile(parsed);
      return new MemoryStore({
        enabled: true,
        available: true,
        storePath,
        storeExists: true,
        snapshot: validated,
        writeJson,
      });
    } catch (error) {
      let cause: MemoryUnavailableCause = 'LOAD_FAILED';
      if (error instanceof UnsupportedMemoryFormatError) {
        cause = 'VERSION_UNSUPPORTED';
      } else if (
        error instanceof SyntaxError ||
        (error instanceof SecretaryError && error.code === 'STORE_CORRUPT')
      ) {
        cause = 'STORE_CORRUPT';
      }
      return new MemoryStore({
        enabled: true,
        available: false,
        storePath,
        storeExists: true,
        snapshot: emptySnapshot,
        writeJson,
        unavailableCause: cause,
        unavailableReason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  createHostHandle(): SecretaryMemoryHandle {
    return Object.freeze({
      status: () => this.status(),
      query: (options?: MemoryQueryOptions) => this.query(options),
      read: (memoryId: string, options?: MemoryReadOptions) => this.read(memoryId, options),
      create: (input: MemoryCreateInput, options?: MemoryWriteOptions) =>
        this.createWithAuthority(validateWriteAuthority(options), input),
      update: (input: MemoryUpdateInput, options?: MemoryWriteOptions) =>
        this.updateWithAuthority(validateWriteAuthority(options), input),
      forget: (input: MemoryForgetInput, options?: MemoryWriteOptions) =>
        this.forgetWithAuthority(validateWriteAuthority(options), input),
    });
  }

  #assertOpenForCall(): void {
    if (this.#closing || this.#closed) {
      throw new SecretaryError('SECRETARY_CLOSED', 'SecretaryApp has been closed.');
    }
  }

  #assertAvailable(): void {
    if (!this.#enabled) {
      throw new SecretaryError(
        'MEMORY_DISABLED',
        'Personal memory is disabled on this SecretaryApp.'
      );
    }
    if (!this.#available) {
      throw new SecretaryError(
        'MEMORY_UNAVAILABLE',
        this.#unavailableReason ?? 'Personal memory store is unavailable due to load/format error.'
      );
    }
  }

  async status(): Promise<MemoryStatus> {
    this.#assertOpenForCall();
    if (!this.#enabled) {
      return deepFreezeClone({
        enabled: false,
        available: false,
        storeFormatVersion: MEMORY_STORE_FORMAT_VERSION,
        storeExists: false,
        storeVersion: 0,
        noteCount: 0,
        activeCount: 0,
        deprecatedCount: 0,
        unavailableReasonCode: 'MEMORY_DISABLED',
        unavailableReason: 'Personal memory is disabled.',
      });
    }
    if (!this.#available) {
      return deepFreezeClone({
        enabled: true,
        available: false,
        storeFormatVersion: MEMORY_STORE_FORMAT_VERSION,
        storeExists: this.#storeExists,
        storeVersion: 0,
        noteCount: 0,
        activeCount: 0,
        deprecatedCount: 0,
        unavailableReasonCode: 'MEMORY_UNAVAILABLE',
        ...(this.#unavailableCause !== undefined
          ? { unavailableCause: this.#unavailableCause }
          : {}),
        ...(this.#unavailableReason !== undefined
          ? { unavailableReason: this.#unavailableReason }
          : {}),
      });
    }
    const notes = this.#snapshot.notes;
    const activeCount = notes.filter((n) => n.status === 'active').length;
    return deepFreezeClone({
      enabled: true,
      available: true,
      storeFormatVersion: MEMORY_STORE_FORMAT_VERSION,
      storeExists: this.#storeExists,
      storeVersion: this.#snapshot.storeVersion,
      noteCount: notes.length,
      activeCount,
      deprecatedCount: notes.length - activeCount,
    });
  }

  async query(options?: MemoryQueryOptions): Promise<MemoryQueryResult> {
    this.#assertOpenForCall();
    this.#assertAvailable();

    let categoryFilter: MemoryNoteCategory | undefined;
    let scopeKindFilter: 'general' | 'topic' | undefined;
    let topicFilter: string | undefined;
    let statusFilter: MemoryNoteStatus | 'all' = 'active';
    let sourceFilter: MemoryNoteSource | undefined;
    let limit = DEFAULT_MEMORY_QUERY_LIMIT;
    let offset = 0;

    if (options !== undefined) {
      if (!isPlainObject(options)) {
        throw new SecretaryError('MEMORY_INVALID_INPUT', 'query options must be a plain object.');
      }
      assertAllowedKeys(options, ALLOWED_QUERY_KEYS, 'queryOptions');
      if (options.category !== undefined) {
        categoryFilter = validateCategory(options.category);
      }
      if (options.scopeKind !== undefined) {
        if (options.scopeKind !== 'general' && options.scopeKind !== 'topic') {
          throw new SecretaryError(
            'MEMORY_INVALID_INPUT',
            'query.scopeKind must be "general" or "topic".'
          );
        }
        scopeKindFilter = options.scopeKind;
      }
      if (options.topic !== undefined) {
        if (scopeKindFilter === 'general') {
          throw new SecretaryError(
            'MEMORY_INVALID_INPUT',
            'query.topic cannot be combined with scopeKind "general".'
          );
        }
        topicFilter = validateBoundedTrimmedText(
          options.topic,
          'query.topic',
          MAX_MEMORY_TOPIC_CODE_POINTS
        );
        scopeKindFilter = 'topic';
      }
      if (options.status !== undefined) {
        if (
          typeof options.status !== 'string' ||
          (options.status !== 'all' && !VALID_STATUSES.has(options.status as MemoryNoteStatus))
        ) {
          throw new SecretaryError(
            'MEMORY_INVALID_INPUT',
            'query.status must be "active", "deprecated", or "all".'
          );
        }
        statusFilter = options.status as MemoryNoteStatus | 'all';
      }
      if (options.source !== undefined) {
        sourceFilter = validateSource(options.source);
      }
      if (options.limit !== undefined) {
        limit = validatePositiveSafeInt(options.limit, 'query.limit');
        if (limit > MAX_MEMORY_QUERY_LIMIT) {
          throw new SecretaryError(
            'MEMORY_INVALID_INPUT',
            `query.limit must not exceed ${MAX_MEMORY_QUERY_LIMIT}.`
          );
        }
      }
      if (options.offset !== undefined) {
        offset = validateNonNegativeSafeInt(options.offset, 'query.offset');
      }
    }

    const snap = this.#snapshot;
    const matched = snap.notes
      .filter((note) => {
        if (statusFilter !== 'all' && note.status !== statusFilter) {
          return false;
        }
        if (categoryFilter !== undefined && note.category !== categoryFilter) {
          return false;
        }
        if (sourceFilter !== undefined && note.source !== sourceFilter) {
          return false;
        }
        if (scopeKindFilter !== undefined && note.scope.kind !== scopeKindFilter) {
          return false;
        }
        if (topicFilter !== undefined) {
          if (note.scope.kind !== 'topic' || note.scope.topic !== topicFilter) {
            return false;
          }
        }
        return true;
      })
      .sort(compareNotesForQuery);

    const page = matched.slice(offset, offset + limit).map(toNoteSummary);
    return deepFreezeClone({
      items: page,
      total: matched.length,
      limit,
      offset,
      hasMore: offset + page.length < matched.length,
      storeVersion: snap.storeVersion,
    });
  }

  async read(
    memoryIdRaw: string,
    options?: MemoryReadOptions
  ): Promise<MemoryReadResult | undefined> {
    this.#assertOpenForCall();
    this.#assertAvailable();

    const memoryId = validateMemoryId(memoryIdRaw);
    let expectedRevision: number | undefined;
    let offset = 0;
    let requestedLimit: number | undefined;

    if (options !== undefined) {
      if (!isPlainObject(options)) {
        throw new SecretaryError('MEMORY_INVALID_INPUT', 'read options must be a plain object.');
      }
      assertAllowedKeys(options, ALLOWED_READ_KEYS, 'readOptions');
      if (options.expectedRevision !== undefined) {
        expectedRevision = validatePositiveSafeInt(options.expectedRevision, 'expectedRevision');
      }
      if (options.offset !== undefined) {
        offset = validateNonNegativeSafeInt(options.offset, 'read.offset');
      }
      if (options.limit !== undefined) {
        requestedLimit = validatePositiveSafeInt(options.limit, 'read.limit');
      }
    }

    const snap = this.#snapshot;
    const note = snap.notes.find((n) => n.memoryId === memoryId);
    if (!note) {
      return undefined;
    }
    if (expectedRevision !== undefined && note.revision !== expectedRevision) {
      throw new SecretaryError(
        'MEMORY_CONFLICT',
        `Memory note "${memoryId}" is at revision ${note.revision}, expected ${expectedRevision}.`
      );
    }

    const codePoints = Array.from(note.content);
    const totalCodePoints = codePoints.length;
    const effectiveLimit = requestedLimit ?? Math.max(1, totalCodePoints);
    const sliced =
      offset >= totalCodePoints ? '' : codePoints.slice(offset, offset + effectiveLimit).join('');
    const returnedCodePoints = countCodePoints(sliced);
    const endOffset = Math.min(totalCodePoints, offset + returnedCodePoints);
    const hasMore = endOffset < totalCodePoints;

    return deepFreezeClone({
      ...toNoteSummary(note),
      content: sliced,
      storeVersion: snap.storeVersion,
      segment: {
        revision: note.revision,
        offset,
        limit: effectiveLimit,
        totalCodePoints,
        returnedCodePoints,
        hasMore,
        ...(hasMore ? { nextOffset: endOffset } : {}),
      },
    });
  }

  /**
   * Authoritative host/observed write entrypoints. Authority MUST be explicitly supplied by the
   * caller boundary and is NEVER inferred from `input.source`.
   */
  async createWithAuthority(
    authority: MemoryWriteAuthority,
    rawInput: MemoryCreateInput
  ): Promise<MemoryNote> {
    this.#assertOpenForCall();
    this.#assertAvailable();
    if (!VALID_AUTHORITIES.has(authority)) {
      throw new SecretaryError('MEMORY_INVALID_INPUT', 'Invalid memory write authority.');
    }

    const payload = validateAndFreezeCreateInput(rawInput, authority);
    return this.#enqueueWrite((draft) => {
      if (
        payload.expectedStoreVersion !== undefined &&
        draft.storeVersion !== payload.expectedStoreVersion
      ) {
        throw new SecretaryError(
          'MEMORY_CONFLICT',
          `Memory store is at storeVersion ${draft.storeVersion}, expected ${payload.expectedStoreVersion}.`
        );
      }
      if (draft.notes.length >= MAX_MEMORY_NOTES) {
        throw new SecretaryError(
          'MEMORY_INVALID_INPUT',
          `Memory store has reached the maximum capacity of ${MAX_MEMORY_NOTES} notes.`
        );
      }

      const now = new Date().toISOString();
      const note: PersistedMemoryNote = {
        memoryId: `mem-${randomUUID()}`,
        revision: 1,
        status: 'active',
        title: payload.title,
        summary: payload.summary,
        content: payload.content,
        category: payload.category,
        scope: payload.scope,
        ...(payload.applicability !== undefined ? { applicability: payload.applicability } : {}),
        aliases: [...payload.aliases],
        source: payload.source,
        evidence: [...payload.evidence],
        createdAt: now,
        updatedAt: now,
      };
      const nextStoreVersion = draft.storeVersion + 1;
      draft.notes.push(note);
      draft.storeVersion = nextStoreVersion;
      if (!this.#storeExists) {
        draft.createdAt = now;
      }
      draft.updatedAt = now;
      return {
        persist: true,
        result: toMemoryNoteSnapshot(note, nextStoreVersion),
      };
    });
  }

  async updateWithAuthority(
    authority: MemoryWriteAuthority,
    rawInput: MemoryUpdateInput
  ): Promise<MemoryNote> {
    this.#assertOpenForCall();
    this.#assertAvailable();
    if (!VALID_AUTHORITIES.has(authority)) {
      throw new SecretaryError('MEMORY_INVALID_INPUT', 'Invalid memory write authority.');
    }

    const payload = validateAndFreezeUpdateInput(rawInput, authority);
    return this.#enqueueWrite((draft) => {
      const idx = draft.notes.findIndex((n) => n.memoryId === payload.memoryId);
      const existing = idx >= 0 ? draft.notes[idx] : undefined;
      if (!existing) {
        throw new SecretaryError(
          'MEMORY_NOT_FOUND',
          `Memory note "${payload.memoryId}" was not found.`
        );
      }
      if (existing.revision !== payload.expectedRevision) {
        throw new SecretaryError(
          'MEMORY_CONFLICT',
          `Memory note "${payload.memoryId}" is at revision ${existing.revision}, expected ${payload.expectedRevision}.`
        );
      }
      if (authority === 'observed' && existing.source === 'user_explicit') {
        throw new SecretaryError(
          'MEMORY_AUTHORITY_FORBIDDEN',
          `Low-authority observed writes cannot modify, deprecate, or reactivate user_explicit note "${payload.memoryId}".`
        );
      }

      const now = new Date().toISOString();
      let updated: PersistedMemoryNote;

      if (payload.kind === 'edit') {
        if (existing.status !== 'active') {
          throw new SecretaryError(
            'MEMORY_CONFLICT',
            `Memory note "${payload.memoryId}" is deprecated; reactivate it before editing.`
          );
        }
        const patch = payload.patch;
        const nextApplicability =
          patch.applicability === null
            ? undefined
            : patch.applicability !== undefined
              ? patch.applicability
              : existing.applicability;
        const nextAliases =
          patch.aliases === null
            ? []
            : patch.aliases !== undefined
              ? [...patch.aliases]
              : [...existing.aliases];
        const nextEvidence =
          patch.evidence === null
            ? []
            : patch.evidence !== undefined
              ? [...patch.evidence]
              : [...existing.evidence];

        updated = {
          memoryId: existing.memoryId,
          revision: existing.revision + 1,
          status: 'active',
          title: patch.title ?? existing.title,
          summary: patch.summary ?? existing.summary,
          content: patch.content ?? existing.content,
          category: patch.category ?? existing.category,
          scope: patch.scope ?? existing.scope,
          ...(nextApplicability !== undefined ? { applicability: nextApplicability } : {}),
          aliases: nextAliases,
          source: patch.source ?? existing.source,
          evidence: nextEvidence,
          createdAt: existing.createdAt,
          updatedAt: now,
        };
      } else if (payload.kind === 'deprecate') {
        if (existing.status === 'deprecated') {
          throw new SecretaryError(
            'MEMORY_CONFLICT',
            `Memory note "${payload.memoryId}" is already deprecated.`
          );
        }
        updated = {
          memoryId: existing.memoryId,
          revision: existing.revision + 1,
          status: 'deprecated',
          title: existing.title,
          summary: existing.summary,
          content: existing.content,
          category: existing.category,
          scope: existing.scope,
          ...(existing.applicability !== undefined
            ? { applicability: existing.applicability }
            : {}),
          aliases: [...existing.aliases],
          source: existing.source,
          evidence: [...existing.evidence],
          createdAt: existing.createdAt,
          updatedAt: now,
          deprecatedAt: now,
          ...(payload.reason !== undefined ? { deprecationReason: payload.reason } : {}),
        };
      } else {
        if (existing.status !== 'deprecated') {
          throw new SecretaryError(
            'MEMORY_CONFLICT',
            `Memory note "${payload.memoryId}" is already active.`
          );
        }
        updated = {
          memoryId: existing.memoryId,
          revision: existing.revision + 1,
          status: 'active',
          title: existing.title,
          summary: existing.summary,
          content: existing.content,
          category: existing.category,
          scope: existing.scope,
          ...(existing.applicability !== undefined
            ? { applicability: existing.applicability }
            : {}),
          aliases: [...existing.aliases],
          source: existing.source,
          evidence: [...existing.evidence],
          createdAt: existing.createdAt,
          updatedAt: now,
        };
      }

      const nextStoreVersion = draft.storeVersion + 1;
      draft.notes[idx] = updated;
      draft.storeVersion = nextStoreVersion;
      draft.updatedAt = now;
      return {
        persist: true,
        result: toMemoryNoteSnapshot(updated, nextStoreVersion),
      };
    });
  }

  async forgetWithAuthority(
    authority: MemoryWriteAuthority,
    rawInput: MemoryForgetInput
  ): Promise<MemoryForgetResult> {
    this.#assertOpenForCall();
    this.#assertAvailable();
    if (!VALID_AUTHORITIES.has(authority)) {
      throw new SecretaryError('MEMORY_INVALID_INPUT', 'Invalid memory write authority.');
    }

    const payload = validateAndFreezeForgetInput(rawInput);
    return this.#enqueueWrite((draft) => {
      const idx = draft.notes.findIndex((n) => n.memoryId === payload.memoryId);
      const existing = idx >= 0 ? draft.notes[idx] : undefined;
      if (!existing) {
        throw new SecretaryError(
          'MEMORY_NOT_FOUND',
          `Memory note "${payload.memoryId}" was not found.`
        );
      }
      if (existing.revision !== payload.expectedRevision) {
        throw new SecretaryError(
          'MEMORY_CONFLICT',
          `Memory note "${payload.memoryId}" is at revision ${existing.revision}, expected ${payload.expectedRevision}.`
        );
      }
      if (authority === 'observed' && existing.source === 'user_explicit') {
        throw new SecretaryError(
          'MEMORY_AUTHORITY_FORBIDDEN',
          `Low-authority observed writes cannot forget user_explicit note "${payload.memoryId}".`
        );
      }

      const now = new Date().toISOString();
      const nextStoreVersion = draft.storeVersion + 1;
      draft.notes.splice(idx, 1);
      draft.storeVersion = nextStoreVersion;
      draft.updatedAt = now;
      return {
        persist: true,
        result: deepFreezeClone({
          memoryId: existing.memoryId,
          forgottenRevision: existing.revision,
          storeVersion: nextStoreVersion,
          forgottenAt: now,
        }),
      };
    });
  }

  #enqueueWrite<T>(
    mutator: (draft: {
      formatVersion: 1;
      storeVersion: number;
      createdAt: string;
      updatedAt: string;
      notes: PersistedMemoryNote[];
    }) => { readonly persist: boolean; readonly result: T }
  ): Promise<T> {
    const run = this.#tail.then(() => {
      if (this.#closed) {
        throw new SecretaryError('SECRETARY_CLOSED', 'SecretaryApp has been closed.');
      }
      const draft = structuredClone(this.#snapshot) as {
        formatVersion: 1;
        storeVersion: number;
        createdAt: string;
        updatedAt: string;
        notes: PersistedMemoryNote[];
      };
      const outcome = mutator(draft);
      if (outcome.persist) {
        const validated = validateMemoryStoreFile(draft);
        this.persistStoreFile(this.#storePath, validated);
        this.#snapshot = validated;
        this.#storeExists = true;
      }
      return outcome.result;
    });

    this.#tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  persistStoreFile(targetPath: string, data: MemoryStoreFile): void {
    this.#writeJson(targetPath, data);
  }

  beginClose(): void {
    this.#closing = true;
  }

  async close(): Promise<void> {
    this.#closing = true;
    await this.#tail;
    this.#closed = true;
  }
}
