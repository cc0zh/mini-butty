export const MEMORY_STORE_FILENAME = 'memory.json';
export const MEMORY_STORE_FORMAT_VERSION = 1 as const;

export const MAX_MEMORY_TITLE_CODE_POINTS = 200;
export const MAX_MEMORY_SUMMARY_CODE_POINTS = 400;
export const MAX_MEMORY_CONTENT_CODE_POINTS = 65_536;
export const MAX_MEMORY_TOPIC_CODE_POINTS = 120;
export const MAX_MEMORY_APPLICABILITY_CODE_POINTS = 400;
export const MAX_MEMORY_DEPRECATION_REASON_CODE_POINTS = 400;
export const MAX_MEMORY_ALIASES = 16;
export const MAX_MEMORY_ALIAS_CODE_POINTS = 80;
export const MAX_MEMORY_EVIDENCE_REFS = 8;
export const MAX_MEMORY_EVIDENCE_ID_CODE_POINTS = 160;
export const MAX_MEMORY_EVIDENCE_LABEL_CODE_POINTS = 160;
export const DEFAULT_MEMORY_QUERY_LIMIT = 50;
export const MAX_MEMORY_QUERY_LIMIT = 100;

export const DEFAULT_MEMORY_SEARCH_LIMIT = 20;
export const MAX_MEMORY_SEARCH_LIMIT = 100;
export const MAX_MEMORY_SEARCH_QUERY_CODE_POINTS = 1_000;
export const MEMORY_BM25_K1 = 1.2;
export const MEMORY_BM25_B = 0.75;

export const MEMORY_CONTEXT_LABEL = 'secretary-memory-context' as const;
export const DEFAULT_MEMORY_CONTEXT_PROFILE_ITEMS = 6;
export const MAX_MEMORY_CONTEXT_PROFILE_ITEMS = 12;
export const DEFAULT_MEMORY_CONTEXT_PROFILE_CHARS = 1_600;
export const MAX_MEMORY_CONTEXT_PROFILE_CHARS = 3_200;
export const DEFAULT_MEMORY_CONTEXT_CATALOG_ITEMS = 16;
export const MAX_MEMORY_CONTEXT_CATALOG_ITEMS = 40;
export const DEFAULT_MEMORY_CONTEXT_CATALOG_CHARS = 2_400;
export const MAX_MEMORY_CONTEXT_CATALOG_CHARS = 4_800;

export type MemoryNoteStatus = 'active' | 'deprecated';

export type MemoryNoteCategory = 'profile' | 'preference' | 'rule' | 'decision' | 'experience';

export type MemoryNoteSource = 'user_explicit' | 'observed';

export type MemoryWriteAuthority = 'host_user' | 'observed';

export type MemoryEvidenceKind = 'session_message' | 'work_result' | 'user_input' | 'external_ref';

export type MemoryScope =
  | {
      readonly kind: 'general';
    }
  | {
      readonly kind: 'topic';
      readonly topic: string;
    };

export interface MemoryEvidenceRef {
  readonly kind: MemoryEvidenceKind;
  readonly refId: string;
  readonly label?: string;
}

export interface PersistedMemoryNote {
  readonly memoryId: string;
  readonly revision: number;
  readonly status: MemoryNoteStatus;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly category: MemoryNoteCategory;
  readonly scope: MemoryScope;
  readonly applicability?: string;
  readonly aliases: readonly string[];
  readonly source: MemoryNoteSource;
  readonly evidence: readonly MemoryEvidenceRef[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deprecatedAt?: string;
  readonly deprecationReason?: string;
}

export interface MemoryStoreFile {
  readonly formatVersion: 1;
  readonly storeVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly notes: readonly PersistedMemoryNote[];
}

export interface MemoryUserWriteApprovalRequest {
  readonly requestId: string;
  readonly action: 'create' | 'edit' | 'deprecate' | 'reactivate' | 'forget';
  readonly targetAuthority: 'host_user';
  readonly secretarySessionId: string;
  readonly deliveryId: string;
  readonly executionId?: string;
  readonly runId: string;
  readonly originalUserRequest: string;
  readonly sawUntrustedWorkerContentInTurn: boolean;
  readonly expectedStoreVersion?: number;
  readonly memoryId?: string;
  readonly expectedRevision?: number;
  readonly existingNote?: MemoryNoteSummary;
  readonly proposedCreate?: MemoryCreateInput;
  readonly proposedUpdate?: MemoryUpdateInput;
  readonly proposedForget?: MemoryForgetInput;
}

export type MemoryUserWriteApprovalDecision =
  { readonly approved: true } | { readonly approved: false; readonly reason?: string };

export type MemoryUserWriteAuthorizer = (
  request: MemoryUserWriteApprovalRequest,
  signal: AbortSignal
) => MemoryUserWriteApprovalDecision | Promise<MemoryUserWriteApprovalDecision>;

export interface SecretaryForegroundMemoryConfig {
  readonly enabled?: boolean;
  readonly contextBudget?: MemoryBuildContextOptions;
  readonly authorizeUserWrite?: MemoryUserWriteAuthorizer;
}

export interface SecretaryMemoryConfig {
  readonly enabled?: boolean;
  /**
   * Explicit opt-in for exposing bounded memory context and `memory_*` tools to trusted
   * foreground user turns on the primary Secretary session. Default: `false` (host-only).
   */
  readonly foregroundModel?: boolean | SecretaryForegroundMemoryConfig;
}

export type MemoryUnavailableCause = 'STORE_CORRUPT' | 'VERSION_UNSUPPORTED' | 'LOAD_FAILED';

export interface MemoryStatus {
  readonly enabled: boolean;
  readonly available: boolean;
  readonly storeFormatVersion: number;
  readonly storeExists: boolean;
  readonly storeVersion: number;
  readonly noteCount: number;
  readonly activeCount: number;
  readonly deprecatedCount: number;
  readonly unavailableReasonCode?: 'MEMORY_DISABLED' | 'MEMORY_UNAVAILABLE';
  readonly unavailableCause?: MemoryUnavailableCause;
  readonly unavailableReason?: string;
}

export interface MemoryNoteSummary {
  readonly memoryId: string;
  readonly revision: number;
  readonly status: MemoryNoteStatus;
  readonly title: string;
  readonly summary: string;
  readonly category: MemoryNoteCategory;
  readonly scope: MemoryScope;
  readonly applicability?: string;
  readonly aliases: readonly string[];
  readonly source: MemoryNoteSource;
  readonly evidence: readonly MemoryEvidenceRef[];
  readonly contentCodePoints: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deprecatedAt?: string;
  readonly deprecationReason?: string;
}

export interface MemoryNote extends MemoryNoteSummary {
  readonly content: string;
  readonly storeVersion: number;
}

export interface MemoryQueryOptions {
  readonly category?: MemoryNoteCategory;
  readonly scopeKind?: 'general' | 'topic';
  readonly topic?: string;
  readonly status?: MemoryNoteStatus | 'all';
  readonly source?: MemoryNoteSource;
  readonly limit?: number;
  readonly offset?: number;
}

export interface MemoryQueryResult {
  readonly items: readonly MemoryNoteSummary[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
  readonly storeVersion: number;
}

export interface MemoryReadOptions {
  readonly expectedRevision?: number;
  readonly offset?: number;
  readonly limit?: number;
}

export interface MemoryReadSegment {
  readonly revision: number;
  readonly offset: number;
  readonly limit: number;
  readonly totalCodePoints: number;
  readonly returnedCodePoints: number;
  readonly hasMore: boolean;
  readonly nextOffset?: number;
}

export interface MemoryReadResult extends MemoryNoteSummary {
  readonly content: string;
  readonly storeVersion: number;
  readonly segment: MemoryReadSegment;
}

export interface MemoryCreateInput {
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly category: MemoryNoteCategory;
  readonly scope: MemoryScope;
  readonly source: MemoryNoteSource;
  readonly applicability?: string;
  readonly aliases?: readonly string[];
  readonly evidence?: readonly MemoryEvidenceRef[];
  readonly expectedStoreVersion?: number;
}

export interface MemoryEditPatch {
  readonly title?: string;
  readonly summary?: string;
  readonly content?: string;
  readonly category?: MemoryNoteCategory;
  readonly scope?: MemoryScope;
  readonly applicability?: string | null;
  readonly aliases?: readonly string[] | null;
  readonly evidence?: readonly MemoryEvidenceRef[] | null;
  readonly source?: MemoryNoteSource;
}

export type MemoryUpdateInput =
  | {
      readonly kind: 'edit';
      readonly memoryId: string;
      readonly expectedRevision: number;
      readonly patch: MemoryEditPatch;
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

export interface MemoryForgetInput {
  readonly memoryId: string;
  readonly expectedRevision: number;
}

export interface MemoryForgetResult {
  readonly memoryId: string;
  readonly forgottenRevision: number;
  readonly storeVersion: number;
  readonly forgottenAt: string;
}

export interface MemoryWriteOptions {
  readonly authority?: MemoryWriteAuthority;
}

export interface MemorySearchOptions {
  readonly query: string;
  readonly category?: MemoryNoteCategory;
  readonly scopeKind?: 'general' | 'topic';
  readonly topic?: string;
  readonly status?: MemoryNoteStatus | 'all';
  readonly source?: MemoryNoteSource;
  readonly limit?: number;
  readonly offset?: number;
}

export interface MemorySearchHit {
  readonly note: MemoryNoteSummary;
  readonly score: number;
  readonly matchedTerms: readonly string[];
}

export interface MemorySearchResult {
  readonly query: string;
  readonly normalizedTerms: readonly string[];
  readonly items: readonly MemorySearchHit[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
  readonly storeVersion: number;
}

export interface MemoryBuildContextOptions {
  readonly maxProfileItems?: number;
  readonly maxProfileChars?: number;
  readonly maxCatalogItems?: number;
  readonly maxCatalogChars?: number;
}

export interface MemoryContextEntry {
  readonly memoryId: string;
  readonly revision: number;
  readonly category: MemoryNoteCategory;
  readonly scope: MemoryScope;
  readonly source: MemoryNoteSource;
  readonly applicability?: string;
  readonly title: string;
  readonly summary: string;
  readonly contentCodePoints: number;
  readonly updatedAt: string;
}

export interface MemoryContextSnapshot {
  readonly label: typeof MEMORY_CONTEXT_LABEL;
  readonly storeVersion: number;
  readonly totalActiveCount: number;
  readonly profileItems: readonly MemoryContextEntry[];
  readonly catalogItems: readonly MemoryContextEntry[];
  readonly profileOmittedCount: number;
  readonly catalogOmittedCount: number;
  readonly hasMoreCatalog: boolean;
  readonly text: string;
}

export interface SecretaryMemoryHandle {
  status(): Promise<MemoryStatus>;
  query(options?: MemoryQueryOptions): Promise<MemoryQueryResult>;
  search(options: MemorySearchOptions): Promise<MemorySearchResult>;
  buildContext(options?: MemoryBuildContextOptions): Promise<MemoryContextSnapshot>;
  read(memoryId: string, options?: MemoryReadOptions): Promise<MemoryReadResult | undefined>;
  create(input: MemoryCreateInput, options?: MemoryWriteOptions): Promise<MemoryNote>;
  update(input: MemoryUpdateInput, options?: MemoryWriteOptions): Promise<MemoryNote>;
  forget(input: MemoryForgetInput, options?: MemoryWriteOptions): Promise<MemoryForgetResult>;
}
