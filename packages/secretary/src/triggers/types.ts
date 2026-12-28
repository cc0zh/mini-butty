import type { TodoClock } from '../todos/types.js';
import type { SecretaryVerificationStatus } from '../verificationTypes.js';

export const TRIGGER_STORE_FILENAME = 'triggers.json';
export const TRIGGER_STORE_FORMAT_VERSION = 1 as const;

export const MAX_TRIGGER_TITLE_CODE_POINTS = 200;
export const MAX_TRIGGER_MESSAGE_CODE_POINTS = 2_000;
export const MAX_TRIGGER_TASK_BRIEF_CODE_POINTS = 16_000;
export const MAX_TRIGGER_UPSTREAM_PREVIEW_CHARS = 8_000;
export const DEFAULT_TRIGGER_UPSTREAM_PREVIEW_CHARS = 4_000;
export const MAX_RETAINED_TRIGGER_RECORDS = 500;

export const TRIGGER_CONTEXT_LABEL = 'secretary-trigger-context' as const;
export const DEFAULT_TRIGGER_CONTEXT_ITEMS = 12;
export const MAX_TRIGGER_CONTEXT_ITEMS = 24;
export const DEFAULT_TRIGGER_CONTEXT_CHARS = 2_400;
export const MAX_TRIGGER_CONTEXT_CHARS = 4_800;

export type TriggerStatus =
  | 'watching'
  | 'dispatched'
  | 'triggered'
  | 'completed'
  | 'failed'
  | 'suppressed_condition_met'
  | 'blocked'
  | 'cancelled';

export type TriggerCondition =
  | {
      readonly kind: 'todo_still_open_at';
      readonly todoId: string;
      readonly at: string;
      readonly timeZone?: string;
    }
  | {
      readonly kind: 'work_outcome_ready';
      readonly sourceSessionId: string;
      readonly minStageVersion?: number;
    };

export type NormalizedTriggerCondition =
  | {
      readonly kind: 'todo_still_open_at';
      readonly todoId: string;
      readonly at: string;
      readonly atMs: number;
      readonly atLocal: string;
      readonly timeZone: string;
    }
  | {
      readonly kind: 'work_outcome_ready';
      readonly sourceSessionId: string;
      readonly minStageVersion?: number;
    };

export type TriggerAction =
  | {
      readonly kind: 'notify';
      readonly message?: string;
    }
  | {
      readonly kind: 'continue_work';
      readonly capabilityProfileRef: string;
      readonly workTitle: string;
      readonly taskBrief: string;
      readonly targetSessionId?: string;
      readonly useGoal?: boolean;
      readonly goalText?: string;
      readonly maxUpstreamPreviewChars?: number;
    };

export type PersistedTriggerAction =
  | {
      readonly kind: 'notify';
      readonly message?: string;
    }
  | {
      readonly kind: 'continue_work';
      readonly capabilityProfileRef: string;
      readonly workTitle: string;
      readonly taskBrief: string;
      readonly originalUserRequest: string;
      readonly targetSessionId?: string;
      readonly useGoal?: boolean;
      readonly goalText?: string;
      readonly maxUpstreamPreviewChars: number;
    };

export interface PersistedTriggerRule {
  readonly triggerId: string;
  readonly revision: number;
  readonly status: TriggerStatus;
  readonly title: string;
  readonly condition: NormalizedTriggerCondition;
  readonly action: PersistedTriggerAction;
  readonly lastNotifiedQuestionId?: string;
  readonly sourceStageVersion?: number;
  readonly sourceExecutionId?: string;
  readonly sourceResultId?: string;
  readonly sourceVerificationStatus?: SecretaryVerificationStatus;
  readonly downstreamSessionId?: string;
  readonly downstreamStageVersion?: number;
  readonly downstreamDeliveryId?: string;
  readonly downstreamExecutionId?: string;
  readonly downstreamVerificationStatus?: SecretaryVerificationStatus;
  readonly reason?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly evaluatedAt?: string;
  readonly cancelledAt?: string;
}

export type TriggerRecordKind =
  | 'triggered'
  | 'dispatched'
  | 'completed'
  | 'failed'
  | 'suppressed_condition_met'
  | 'blocked'
  | 'waiting_user';

export interface TriggerEventRecord {
  readonly recordId: string;
  readonly triggerId: string;
  readonly triggerRevision: number;
  readonly triggerTitle: string;
  readonly kind: TriggerRecordKind;
  readonly deliveryMode: 'online' | 'reopen_catchup' | 'immediate';
  readonly message?: string;
  readonly sourceTodoId?: string;
  readonly sourceSessionId?: string;
  readonly sourceStageVersion?: number;
  readonly sourceExecutionId?: string;
  readonly sourceResultId?: string;
  readonly sourceVerificationStatus?: SecretaryVerificationStatus;
  readonly sourcePreview?: string;
  readonly downstreamSessionId?: string;
  readonly downstreamStageVersion?: number;
  readonly downstreamVerificationStatus?: SecretaryVerificationStatus;
  readonly questionId?: string;
  readonly reason?: string;
  readonly createdAt: string;
  readonly readAt?: string;
}

export interface TriggerStoreFile {
  readonly formatVersion: 1;
  readonly storeVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly triggers: readonly PersistedTriggerRule[];
  readonly records: readonly TriggerEventRecord[];
}

export interface TriggerContextBudget {
  readonly maxItems?: number;
  readonly maxChars?: number;
}

export interface SecretaryForegroundTriggersConfig {
  readonly enabled?: boolean;
  readonly contextBudget?: TriggerContextBudget;
}

export interface SecretaryTriggersConfig {
  readonly enabled?: boolean;
  readonly foregroundModel?: boolean | SecretaryForegroundTriggersConfig;
  readonly defaultTimeZone?: string;
  readonly clock?: TodoClock;
}

export type TriggerUnavailableCause = 'STORE_CORRUPT' | 'VERSION_UNSUPPORTED' | 'LOAD_FAILED';

export interface TriggerStatusSummary {
  readonly enabled: boolean;
  readonly available: boolean;
  readonly storeFormatVersion: number;
  readonly storeExists: boolean;
  readonly storeVersion: number;
  readonly defaultTimeZone: string;
  readonly totalTriggers: number;
  readonly watchingCount: number;
  readonly triggeredCount: number;
  readonly suppressedCount: number;
  readonly blockedCount: number;
  readonly cancelledCount: number;
  readonly recordCount: number;
  readonly unreadRecordCount: number;
  readonly hasActiveTimer: boolean;
  readonly lastPersistError?: string;
  readonly unavailableReasonCode?: 'TRIGGER_DISABLED' | 'TRIGGER_UNAVAILABLE';
  readonly unavailableCause?: TriggerUnavailableCause;
  readonly unavailableReason?: string;
}

export interface TriggerRule extends PersistedTriggerRule {
  readonly storeVersion: number;
}

export interface TriggerCreateInput {
  readonly title: string;
  readonly condition: TriggerCondition;
  readonly action: TriggerAction;
  readonly originalUserRequest?: string;
}

export type TriggerUpdateInput =
  | {
      readonly kind: 'edit';
      readonly triggerId: string;
      readonly expectedRevision: number;
      readonly title?: string;
      readonly condition?: TriggerCondition;
      readonly action?: TriggerAction;
    }
  | {
      readonly kind: 'cancel';
      readonly triggerId: string;
      readonly expectedRevision: number;
    };

export interface TriggerListOptions {
  readonly status?: TriggerStatus | 'all';
  readonly conditionKind?: 'todo_still_open_at' | 'work_outcome_ready';
  readonly limit?: number;
  readonly offset?: number;
}

export interface TriggerListResult {
  readonly items: readonly TriggerRule[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
  readonly storeVersion: number;
}

export interface TriggerRecordListOptions {
  readonly triggerId?: string;
  readonly unreadOnly?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export interface TriggerRecordListResult {
  readonly items: readonly TriggerEventRecord[];
  readonly total: number;
  readonly unreadCount: number;
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
  readonly storeVersion: number;
}

export interface SecretaryTriggersHandle {
  status(): Promise<TriggerStatusSummary>;
  list(options?: TriggerListOptions): Promise<TriggerListResult>;
  get(triggerId: string): Promise<TriggerRule | undefined>;
  create(input: TriggerCreateInput): Promise<TriggerRule>;
  update(input: TriggerUpdateInput): Promise<TriggerRule>;
  listRecords(options?: TriggerRecordListOptions): Promise<TriggerRecordListResult>;
  markRecordRead(input: { readonly recordId: string }): Promise<TriggerEventRecord>;
}
