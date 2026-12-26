export const MEMORY_STORE_FILENAME = 'memory.json';
export const MEMORY_STORE_FORMAT_VERSION = 1 as const;

export const MAX_MEMORY_NOTES = 1_000;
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

export interface SecretaryMemoryConfig {
  readonly enabled?: boolean;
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

export interface SecretaryMemoryHandle {
  status(): Promise<MemoryStatus>;
  query(options?: MemoryQueryOptions): Promise<MemoryQueryResult>;
  read(memoryId: string, options?: MemoryReadOptions): Promise<MemoryReadResult | undefined>;
  create(input: MemoryCreateInput, options?: MemoryWriteOptions): Promise<MemoryNote>;
  update(input: MemoryUpdateInput, options?: MemoryWriteOptions): Promise<MemoryNote>;
  forget(input: MemoryForgetInput, options?: MemoryWriteOptions): Promise<MemoryForgetResult>;
}
