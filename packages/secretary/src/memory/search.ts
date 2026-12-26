import { SecretaryError } from '../errors.js';
import { isPlainObject } from '../storage.js';
import {
  assertAllowedKeys,
  compareNotesNewestFirst,
  deepFreezeClone,
  matchesMemoryFilters,
  type ParsedMemoryFilterAndPage,
  parseMemoryFilterAndPageOptions,
  toNoteSummary,
  validateBoundedTrimmedText,
} from './shared.js';
import {
  DEFAULT_MEMORY_SEARCH_LIMIT,
  MAX_MEMORY_SEARCH_LIMIT,
  MAX_MEMORY_SEARCH_QUERY_CODE_POINTS,
  MEMORY_BM25_B,
  MEMORY_BM25_K1,
  type MemorySearchHit,
  type MemorySearchOptions,
  type MemorySearchResult,
  type MemoryStoreFile,
  type PersistedMemoryNote,
} from './types.js';

const UNICODE_WORD_CHAR_RE = /^[\p{L}\p{N}]$/u;
const UNICODE_UPPER_RE = /^\p{Lu}$/u;
const UNICODE_LOWER_RE = /^\p{Ll}$/u;
const UNICODE_DIGIT_RE = /^\p{Nd}$/u;

const ALLOWED_SEARCH_KEYS = new Set([
  'query',
  'category',
  'scopeKind',
  'topic',
  'status',
  'source',
  'limit',
  'offset',
]);

function isCjkIdeographOrKana(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x3040 && cp <= 0x309f) ||
    (cp >= 0x30a0 && cp <= 0x30ff) ||
    (cp >= 0x20000 && cp <= 0x323af)
  );
}

function isAsciiUpper(cp: number): boolean {
  return cp >= 65 && cp <= 90;
}

function isAsciiLower(cp: number): boolean {
  return cp >= 97 && cp <= 122;
}

function isAsciiDigit(cp: number): boolean {
  return cp >= 48 && cp <= 57;
}

function isAsciiAlnum(cp: number): boolean {
  return isAsciiUpper(cp) || isAsciiLower(cp) || isAsciiDigit(cp);
}

function isWordChar(ch: string, cp: number): boolean {
  if (isCjkIdeographOrKana(cp)) {
    return false;
  }
  if (isAsciiAlnum(cp)) {
    return true;
  }
  return cp > 127 && UNICODE_WORD_CHAR_RE.test(ch);
}

function isConnector(cp: number): boolean {
  return cp === 95 || cp === 45 || cp === 46 || cp === 47; // _ - . /
}

function isUpperChar(ch: string, cp: number): boolean {
  if (isAsciiUpper(cp)) {
    return true;
  }
  return cp > 127 && UNICODE_UPPER_RE.test(ch);
}

function isLowerChar(ch: string, cp: number): boolean {
  if (isAsciiLower(cp)) {
    return true;
  }
  return cp > 127 && UNICODE_LOWER_RE.test(ch);
}

function isDigitChar(ch: string, cp: number): boolean {
  if (isAsciiDigit(cp)) {
    return true;
  }
  return cp > 127 && UNICODE_DIGIT_RE.test(ch);
}

function splitCamelCaseSegments(
  chars: readonly string[],
  cps: readonly number[],
  start: number,
  end: number
): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let segStart = start;
  for (let i = start + 1; i < end; i += 1) {
    const prevCh = chars[i - 1] ?? '';
    const prevCp = cps[i - 1] ?? 0;
    const currCh = chars[i] ?? '';
    const currCp = cps[i] ?? 0;
    const nextCh = i + 1 < end ? (chars[i + 1] ?? '') : '';
    const nextCp = i + 1 < end ? (cps[i + 1] ?? 0) : 0;

    const lowerToUpper = isLowerChar(prevCh, prevCp) && isUpperChar(currCh, currCp);
    const upperRunToTitle =
      isUpperChar(prevCh, prevCp) &&
      isUpperChar(currCh, currCp) &&
      i + 1 < end &&
      isLowerChar(nextCh, nextCp);

    if (lowerToUpper || upperRunToTitle) {
      ranges.push([segStart, i]);
      segStart = i;
    }
  }
  ranges.push([segStart, end]);
  return ranges;
}

function splitSafeLetterDigitRuns(
  chars: readonly string[],
  cps: readonly number[],
  start: number,
  end: number
): string[] {
  const runs: Array<{ readonly text: string; readonly isDigit: boolean; readonly len: number }> =
    [];
  let runStart = start;
  let runIsDigit = isDigitChar(chars[start] ?? '', cps[start] ?? 0);

  for (let i = start + 1; i < end; i += 1) {
    const currIsDigit = isDigitChar(chars[i] ?? '', cps[i] ?? 0);
    if (currIsDigit !== runIsDigit) {
      runs.push({
        text: chars.slice(runStart, i).join('').toLowerCase(),
        isDigit: runIsDigit,
        len: i - runStart,
      });
      runStart = i;
      runIsDigit = currIsDigit;
    }
  }
  runs.push({
    text: chars.slice(runStart, end).join('').toLowerCase(),
    isDigit: runIsDigit,
    len: end - runStart,
  });

  if (runs.length <= 1) {
    return [runs[0]?.text ?? ''];
  }
  // Avoid noisy single-letter splits such as v1 -> ["v", "1"] or c2 -> ["c", "2"].
  const hasShortLetterRun = runs.some((run) => !run.isDigit && run.len < 2);
  if (hasShortLetterRun) {
    return [chars.slice(start, end).join('').toLowerCase()];
  }
  return runs.map((run) => run.text);
}

function emitIdentifierTokens(
  chars: readonly string[],
  cps: readonly number[],
  start: number,
  end: number,
  out: string[]
): void {
  const whole = chars.slice(start, end).join('').toLowerCase();
  out.push(whole);

  const leafParts: string[] = [];
  let segStart = start;
  for (let i = start; i <= end; i += 1) {
    if (i === end || isConnector(cps[i] ?? 0)) {
      if (i > segStart) {
        const camelRanges = splitCamelCaseSegments(chars, cps, segStart, i);
        for (const [cStart, cEnd] of camelRanges) {
          const subParts = splitSafeLetterDigitRuns(chars, cps, cStart, cEnd);
          for (const part of subParts) {
            if (part.length > 0) {
              leafParts.push(part);
            }
          }
        }
      }
      segStart = i + 1;
    }
  }

  if (leafParts.length > 1 || (leafParts.length === 1 && leafParts[0] !== whole)) {
    for (const part of leafParts) {
      out.push(part);
    }
  }
}

/**
 * Normalizes (`NFKC`, lowercasing) and tokenizes text in a single linear pass with zero
 * catastrophic regex risk:
 * - CJK / Kana runs: bigrams for length >= 2, plus unigrams on index (and single-char query boundaries).
 * - Latin / digits / code identifiers: keeps the whole identifier (`mini-butty`, `memory.json`,
 *   `camelCase`) and emits connector/camelCase/safe letter-digit sub-tokens without filtering short words.
 */
export function tokenizeMemoryText(text: string, mode: 'index' | 'query'): string[] {
  const normalized = text.normalize('NFKC');
  if (normalized.length === 0) {
    return [];
  }

  const chars: string[] = [];
  const cps: number[] = [];
  for (const ch of normalized) {
    chars.push(ch);
    cps.push(ch.codePointAt(0) ?? 0);
  }

  const tokens: string[] = [];
  const n = chars.length;
  let i = 0;

  while (i < n) {
    const ch = chars[i] ?? '';
    const cp = cps[i] ?? 0;

    if (isCjkIdeographOrKana(cp)) {
      const start = i;
      i += 1;
      while (i < n && isCjkIdeographOrKana(cps[i] ?? 0)) {
        i += 1;
      }
      const len = i - start;
      if (len === 1) {
        tokens.push(chars[start] ?? '');
      } else {
        for (let k = start; k < i - 1; k += 1) {
          tokens.push(`${chars[k] ?? ''}${chars[k + 1] ?? ''}`);
        }
        if (mode === 'index') {
          for (let k = start; k < i; k += 1) {
            tokens.push(chars[k] ?? '');
          }
        }
      }
      continue;
    }

    if (isWordChar(ch, cp)) {
      const start = i;
      i += 1;
      while (i < n) {
        const currCh = chars[i] ?? '';
        const currCp = cps[i] ?? 0;
        if (isWordChar(currCh, currCp)) {
          i += 1;
          continue;
        }
        if (isConnector(currCp) && i + 1 < n && isWordChar(chars[i + 1] ?? '', cps[i + 1] ?? 0)) {
          i += 1;
          continue;
        }
        break;
      }
      emitIdentifierTokens(chars, cps, start, i, tokens);
      continue;
    }

    i += 1;
  }

  return tokens;
}

interface TermPostingEntry {
  activeDf: number;
  deprecatedDf: number;
  /** Interleaved `[docIdx, tf, docIdx, tf, ...]` pairs for compact memory layout. */
  readonly postings: number[];
}

export interface MemorySearchIndex {
  readonly storeVersion: number;
  readonly docCount: number;
  readonly activeCount: number;
  readonly deprecatedCount: number;
  readonly activeTotalDl: number;
  readonly deprecatedTotalDl: number;
  readonly totalDl: number;
  readonly docLengths: Int32Array;
  readonly terms: ReadonlyMap<string, TermPostingEntry>;
}

function addFieldTokensToDocTf(text: string, docTf: Map<string, number>): number {
  const tokens = tokenizeMemoryText(text, 'index');
  for (const token of tokens) {
    docTf.set(token, (docTf.get(token) ?? 0) + 1);
  }
  return tokens.length;
}

export function buildMemorySearchIndex(snapshot: MemoryStoreFile): MemorySearchIndex {
  const notes = snapshot.notes;
  const docCount = notes.length;
  const docLengths = new Int32Array(docCount);
  const terms = new Map<string, TermPostingEntry>();

  let activeCount = 0;
  let deprecatedCount = 0;
  let activeTotalDl = 0;
  let deprecatedTotalDl = 0;

  for (let docIdx = 0; docIdx < docCount; docIdx += 1) {
    const note = notes[docIdx] as PersistedMemoryNote;
    const docTf = new Map<string, number>();
    let dl = 0;

    dl += addFieldTokensToDocTf(note.title, docTf);
    dl += addFieldTokensToDocTf(note.summary, docTf);
    dl += addFieldTokensToDocTf(note.content, docTf);
    for (const alias of note.aliases) {
      dl += addFieldTokensToDocTf(alias, docTf);
    }
    if (note.scope.kind === 'topic') {
      dl += addFieldTokensToDocTf(note.scope.topic, docTf);
    }
    if (note.applicability !== undefined) {
      dl += addFieldTokensToDocTf(note.applicability, docTf);
    }

    docLengths[docIdx] = dl;
    const isActive = note.status === 'active';
    if (isActive) {
      activeCount += 1;
      activeTotalDl += dl;
    } else {
      deprecatedCount += 1;
      deprecatedTotalDl += dl;
    }

    for (const [term, tf] of docTf.entries()) {
      let entry = terms.get(term);
      if (!entry) {
        entry = { activeDf: 0, deprecatedDf: 0, postings: [] };
        terms.set(term, entry);
      }
      if (isActive) {
        entry.activeDf += 1;
      } else {
        entry.deprecatedDf += 1;
      }
      entry.postings.push(docIdx, tf);
    }
  }

  return {
    storeVersion: snapshot.storeVersion,
    docCount,
    activeCount,
    deprecatedCount,
    activeTotalDl,
    deprecatedTotalDl,
    totalDl: activeTotalDl + deprecatedTotalDl,
    docLengths,
    terms,
  };
}

export interface ValidatedSearchOptions {
  readonly query: string;
  readonly filters: ParsedMemoryFilterAndPage;
}

export function validateMemorySearchOptions(raw: MemorySearchOptions): ValidatedSearchOptions {
  if (!isPlainObject(raw)) {
    throw new SecretaryError('MEMORY_INVALID_INPUT', 'search options must be a plain object.');
  }
  assertAllowedKeys(
    raw as unknown as Record<string, unknown>,
    ALLOWED_SEARCH_KEYS,
    'searchOptions'
  );

  const query = validateBoundedTrimmedText(
    raw.query,
    'search.query',
    MAX_MEMORY_SEARCH_QUERY_CODE_POINTS
  );
  const filters = parseMemoryFilterAndPageOptions(
    raw as unknown as Record<string, unknown>,
    'search',
    {
      defaultLimit: DEFAULT_MEMORY_SEARCH_LIMIT,
      maxLimit: MAX_MEMORY_SEARCH_LIMIT,
    }
  );
  return { query, filters };
}

export function executeMemorySearch(
  snapshot: MemoryStoreFile,
  index: MemorySearchIndex,
  validated: ValidatedSearchOptions
): MemorySearchResult {
  const { query, filters } = validated;
  const rawQueryTokens = tokenizeMemoryText(query, 'query');
  const normalizedTerms: string[] = [];
  const seenQueryTerms = new Set<string>();
  for (const token of rawQueryTokens) {
    if (!seenQueryTerms.has(token)) {
      seenQueryTerms.add(token);
      normalizedTerms.push(token);
    }
  }

  if (normalizedTerms.length === 0 || index.docCount === 0) {
    return deepFreezeClone({
      query,
      normalizedTerms,
      items: [],
      total: 0,
      limit: filters.limit,
      offset: filters.offset,
      hasMore: false,
      storeVersion: snapshot.storeVersion,
    });
  }

  const corpusN =
    filters.status === 'active'
      ? index.activeCount
      : filters.status === 'deprecated'
        ? index.deprecatedCount
        : index.docCount;
  const corpusTotalDl =
    filters.status === 'active'
      ? index.activeTotalDl
      : filters.status === 'deprecated'
        ? index.deprecatedTotalDl
        : index.totalDl;

  if (corpusN === 0) {
    return deepFreezeClone({
      query,
      normalizedTerms,
      items: [],
      total: 0,
      limit: filters.limit,
      offset: filters.offset,
      hasMore: false,
      storeVersion: snapshot.storeVersion,
    });
  }

  const avgdl = corpusTotalDl > 0 ? corpusTotalDl / corpusN : 1;
  const scores = new Float64Array(index.docCount);
  const filterCache = new Int8Array(index.docCount);
  filterCache.fill(-1);
  const matchedTermsByDoc = new Map<number, string[]>();
  const touchedDocs: number[] = [];

  for (const term of normalizedTerms) {
    const entry = index.terms.get(term);
    if (!entry) {
      continue;
    }
    const df =
      filters.status === 'active'
        ? entry.activeDf
        : filters.status === 'deprecated'
          ? entry.deprecatedDf
          : entry.activeDf + entry.deprecatedDf;
    if (df <= 0) {
      continue;
    }

    const idf = Math.log(1 + (corpusN - df + 0.5) / (df + 0.5));
    const postings = entry.postings;

    for (let p = 0; p < postings.length; p += 2) {
      const docIdx = postings[p] ?? 0;
      const tf = postings[p + 1] ?? 0;

      let eligible = filterCache[docIdx] ?? -1;
      if (eligible === -1) {
        const note = snapshot.notes[docIdx];
        eligible = note !== undefined && matchesMemoryFilters(note, filters) ? 1 : 0;
        filterCache[docIdx] = eligible;
      }
      if (eligible === 0) {
        continue;
      }

      const dl = index.docLengths[docIdx] ?? 0;
      const denom = tf + MEMORY_BM25_K1 * (1 - MEMORY_BM25_B + MEMORY_BM25_B * (dl / avgdl));
      const termScore = denom > 0 ? idf * ((tf * (MEMORY_BM25_K1 + 1)) / denom) : 0;
      if (termScore <= 0) {
        continue;
      }

      let matchedList = matchedTermsByDoc.get(docIdx);
      if (!matchedList) {
        matchedList = [];
        matchedTermsByDoc.set(docIdx, matchedList);
        touchedDocs.push(docIdx);
      }
      matchedList.push(term);
      scores[docIdx] = (scores[docIdx] ?? 0) + termScore;
    }
  }

  touchedDocs.sort((aIdx, bIdx) => {
    const scoreDiff = (scores[bIdx] ?? 0) - (scores[aIdx] ?? 0);
    if (scoreDiff !== 0) {
      return scoreDiff;
    }
    const noteA = snapshot.notes[aIdx] as PersistedMemoryNote;
    const noteB = snapshot.notes[bIdx] as PersistedMemoryNote;
    return compareNotesNewestFirst(noteA, noteB);
  });

  const pageIndices = touchedDocs.slice(filters.offset, filters.offset + filters.limit);
  const items: MemorySearchHit[] = pageIndices.map((docIdx) => {
    const note = snapshot.notes[docIdx] as PersistedMemoryNote;
    return {
      note: toNoteSummary(note),
      score: scores[docIdx] ?? 0,
      matchedTerms: matchedTermsByDoc.get(docIdx) ?? [],
    };
  });

  return deepFreezeClone({
    query,
    normalizedTerms,
    items,
    total: touchedDocs.length,
    limit: filters.limit,
    offset: filters.offset,
    hasMore: filters.offset + items.length < touchedDocs.length,
    storeVersion: snapshot.storeVersion,
  });
}
