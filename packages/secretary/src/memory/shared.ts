import { SecretaryError } from '../errors.js';
import { isPlainObject } from '../storage.js';
import {
  MAX_MEMORY_TOPIC_CODE_POINTS,
  type MemoryNoteCategory,
  type MemoryNoteSource,
  type MemoryNoteStatus,
  type MemoryNoteSummary,
  type PersistedMemoryNote,
} from './types.js';

export const VALID_CATEGORIES = new Set<MemoryNoteCategory>([
  'profile',
  'preference',
  'rule',
  'decision',
  'experience',
]);
export const VALID_STATUSES = new Set<MemoryNoteStatus>(['active', 'deprecated']);
export const VALID_SOURCES = new Set<MemoryNoteSource>(['user_explicit', 'observed']);

export function assertAllowedKeys(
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

export function countCodePoints(text: string): number {
  let count = 0;
  for (const _cp of text) {
    count += 1;
  }
  return count;
}

export function truncateCodePoints(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) {
    return '';
  }
  const points = Array.from(text);
  if (points.length <= maxCodePoints) {
    return text;
  }
  if (maxCodePoints === 1) {
    return points[0] ?? '';
  }
  return `${points.slice(0, maxCodePoints - 1).join('')}…`;
}

export function validateBoundedTrimmedText(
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

export function validateCategory(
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

export function validateSource(
  raw: unknown,
  errorCode: 'MEMORY_INVALID_INPUT' | 'STORE_CORRUPT' = 'MEMORY_INVALID_INPUT'
): MemoryNoteSource {
  if (typeof raw !== 'string' || !VALID_SOURCES.has(raw as MemoryNoteSource)) {
    throw new SecretaryError(errorCode, 'source must be "user_explicit" or "observed".');
  }
  return raw as MemoryNoteSource;
}

export function validatePositiveSafeInt(
  raw: unknown,
  field: string,
  errorCode: 'MEMORY_INVALID_INPUT' | 'STORE_CORRUPT' = 'MEMORY_INVALID_INPUT'
): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw new SecretaryError(errorCode, `${field} must be a positive safe integer.`);
  }
  return raw;
}

export function validateNonNegativeSafeInt(
  raw: unknown,
  field: string,
  errorCode: 'MEMORY_INVALID_INPUT' | 'STORE_CORRUPT' = 'MEMORY_INVALID_INPUT'
): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
    throw new SecretaryError(errorCode, `${field} must be a non-negative safe integer.`);
  }
  return raw;
}

export function deepFreezeClone<T>(value: T): T {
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

export function toNoteSummary(note: PersistedMemoryNote): MemoryNoteSummary {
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

export function compareNotesNewestFirst(a: PersistedMemoryNote, b: PersistedMemoryNote): number {
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt > b.updatedAt ? -1 : 1;
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt > b.createdAt ? -1 : 1;
  }
  return a.memoryId < b.memoryId ? -1 : a.memoryId > b.memoryId ? 1 : 0;
}

export interface ParsedMemoryFilterAndPage {
  readonly category?: MemoryNoteCategory;
  readonly scopeKind?: 'general' | 'topic';
  readonly topic?: string;
  readonly status: MemoryNoteStatus | 'all';
  readonly source?: MemoryNoteSource;
  readonly limit: number;
  readonly offset: number;
}

export function parseMemoryFilterAndPageOptions(
  raw: Record<string, unknown>,
  label: string,
  defaults: { readonly defaultLimit: number; readonly maxLimit: number }
): ParsedMemoryFilterAndPage {
  let category: MemoryNoteCategory | undefined;
  let scopeKind: 'general' | 'topic' | undefined;
  let topic: string | undefined;
  let status: MemoryNoteStatus | 'all' = 'active';
  let source: MemoryNoteSource | undefined;
  let limit = defaults.defaultLimit;
  let offset = 0;

  if (raw.category !== undefined) {
    category = validateCategory(raw.category);
  }
  if (raw.scopeKind !== undefined) {
    if (raw.scopeKind !== 'general' && raw.scopeKind !== 'topic') {
      throw new SecretaryError(
        'MEMORY_INVALID_INPUT',
        `${label}.scopeKind must be "general" or "topic".`
      );
    }
    scopeKind = raw.scopeKind;
  }
  if (raw.topic !== undefined) {
    if (scopeKind === 'general') {
      throw new SecretaryError(
        'MEMORY_INVALID_INPUT',
        `${label}.topic cannot be combined with scopeKind "general".`
      );
    }
    topic = validateBoundedTrimmedText(raw.topic, `${label}.topic`, MAX_MEMORY_TOPIC_CODE_POINTS);
    scopeKind = 'topic';
  }
  if (raw.status !== undefined) {
    if (
      typeof raw.status !== 'string' ||
      (raw.status !== 'all' && !VALID_STATUSES.has(raw.status as MemoryNoteStatus))
    ) {
      throw new SecretaryError(
        'MEMORY_INVALID_INPUT',
        `${label}.status must be "active", "deprecated", or "all".`
      );
    }
    status = raw.status as MemoryNoteStatus | 'all';
  }
  if (raw.source !== undefined) {
    source = validateSource(raw.source);
  }
  if (raw.limit !== undefined) {
    limit = validatePositiveSafeInt(raw.limit, `${label}.limit`);
    if (limit > defaults.maxLimit) {
      throw new SecretaryError(
        'MEMORY_INVALID_INPUT',
        `${label}.limit must not exceed ${defaults.maxLimit}.`
      );
    }
  }
  if (raw.offset !== undefined) {
    offset = validateNonNegativeSafeInt(raw.offset, `${label}.offset`);
  }

  return {
    ...(category !== undefined ? { category } : {}),
    ...(scopeKind !== undefined ? { scopeKind } : {}),
    ...(topic !== undefined ? { topic } : {}),
    status,
    ...(source !== undefined ? { source } : {}),
    limit,
    offset,
  };
}

export function matchesMemoryFilters(
  note: PersistedMemoryNote,
  filters: ParsedMemoryFilterAndPage
): boolean {
  if (filters.status !== 'all' && note.status !== filters.status) {
    return false;
  }
  if (filters.category !== undefined && note.category !== filters.category) {
    return false;
  }
  if (filters.source !== undefined && note.source !== filters.source) {
    return false;
  }
  if (filters.scopeKind !== undefined && note.scope.kind !== filters.scopeKind) {
    return false;
  }
  if (filters.topic !== undefined) {
    if (note.scope.kind !== 'topic' || note.scope.topic !== filters.topic) {
      return false;
    }
  }
  return true;
}
