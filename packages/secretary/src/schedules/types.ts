import type { TodoClock } from '../todos/types.js';
import type { SecretaryVerificationStatus } from '../verificationTypes.js';

export const SCHEDULE_STORE_FILENAME = 'schedules.json';
export const SCHEDULE_STORE_FORMAT_VERSION = 1 as const;

export const DEFAULT_SCHEDULE_GRACE_WINDOW_MS = 60_000;
export const MAX_SCHEDULE_GRACE_WINDOW_MS = 3_600_000;

export const MAX_SCHEDULE_TITLE_CODE_POINTS = 200;
export const MAX_SCHEDULE_DESCRIPTION_CODE_POINTS = 1_000;
export const MAX_SCHEDULE_MESSAGE_CODE_POINTS = 2_000;
export const MAX_SCHEDULE_TASK_BRIEF_CODE_POINTS = 16_000;
export const MAX_SCHEDULE_GOAL_TEXT_CODE_POINTS = 4_000;
export const MAX_RETAINED_SCHEDULE_OCCURRENCES = 1_000;

export const DEFAULT_SCHEDULE_LIST_LIMIT = 20;
export const MAX_SCHEDULE_LIST_LIMIT = 100;
export const DEFAULT_OCCURRENCE_LIST_LIMIT = 50;
export const MAX_OCCURRENCE_LIST_LIMIT = 200;

export const SCHEDULE_CONTEXT_LABEL = 'secretary-schedule-context' as const;
export const DEFAULT_SCHEDULE_CONTEXT_ITEMS = 12;
export const MAX_SCHEDULE_CONTEXT_ITEMS = 24;
export const DEFAULT_SCHEDULE_CONTEXT_CHARS = 2_400;
export const MAX_SCHEDULE_CONTEXT_CHARS = 4_800;

export type SchedulePlanStatus = 'active' | 'paused' | 'completed' | 'cancelled';

/**
 * Simple, explainable local calendar recurrence rules (no generic cron engine).
 * For `weekly`, `daysOfWeek` uses ISO weekday numbering: 1=Monday .. 7=Sunday.
 * `weekdays` is explicitly Monday through Friday (1..5).
 */
export type ScheduleRule =
  | {
      readonly kind: 'once';
      readonly at: string;
      readonly timeZone?: string;
    }
  | {
      readonly kind: 'daily';
      readonly hour: number;
      readonly minute: number;
      readonly timeZone: string;
    }
  | {
      readonly kind: 'weekdays';
      readonly hour: number;
      readonly minute: number;
      readonly timeZone: string;
    }
  | {
      readonly kind: 'weekly';
      readonly daysOfWeek: readonly number[];
      readonly hour: number;
      readonly minute: number;
      readonly timeZone: string;
    };

export type NormalizedScheduleRule =
  | {
      readonly kind: 'once';
      readonly at: string;
      readonly atMs: number;
      readonly atLocal: string;
      readonly timeZone: string;
    }
  | {
      readonly kind: 'daily';
      readonly hour: number;
      readonly minute: number;
      readonly timeZone: string;
    }
  | {
      readonly kind: 'weekdays';
      readonly hour: number;
      readonly minute: number;
      readonly timeZone: string;
    }
  | {
      readonly kind: 'weekly';
      readonly daysOfWeek: readonly number[];
      readonly hour: number;
      readonly minute: number;
      readonly timeZone: string;
    };

export type ScheduleAction =
  | {
      readonly kind: 'reminder';
      readonly message?: string;
    }
  | {
      readonly kind: 'run_work';
      readonly capabilityProfileRef: string;
      readonly workTitle: string;
      readonly taskBrief: string;
      readonly useGoal?: boolean;
      readonly goalText?: string;
      /** Optional existing managed sessionId to continue instead of creating a new session per run. */
      readonly targetSessionId?: string;
    };

export type PersistedScheduleAction =
  | {
      readonly kind: 'reminder';
      readonly message?: string;
    }
  | {
      readonly kind: 'run_work';
      readonly capabilityProfileRef: string;
      readonly workTitle: string;
      readonly taskBrief: string;
      readonly originalUserRequest: string;
      readonly useGoal?: boolean;
      readonly goalText?: string;
      readonly targetSessionId?: string;
    };

/**
 * Policy when a scheduled occurrence is missed while offline, paused, or asleep.
 * - `'skip'`: record `skipped_missed` and advance to next future time (default for `run_work`; never silently executes stale work).
 * - `'notify_missed_once'`: record at most ONE unread `missed` occurrence (default for `reminder`) and advance to next future time.
 */
export type ScheduleMissedPolicy = 'skip' | 'notify_missed_once';

export type ScheduleOccurrenceStatus =
  | 'reminded'
  | 'missed'
  | 'dispatched'
  | 'completed'
  | 'failed'
  | 'skipped_overlap'
  | 'skipped_missed'
  | 'skipped_unauthorized'
  | 'cancelled';

export interface PersistedSchedulePlan {
  readonly scheduleId: string;
  readonly revision: number;
  readonly status: SchedulePlanStatus;
  readonly title: string;
  readonly description?: string;
  readonly rule: NormalizedScheduleRule;
  readonly action: PersistedScheduleAction;
  readonly missedPolicy: ScheduleMissedPolicy;
  readonly graceWindowMs: number;
  readonly nextRunAt?: string;
  readonly nextRunAtMs?: number;
  readonly nextRunAtLocal?: string;
  readonly lastTriggeredAt?: string;
  readonly lastOccurrenceId?: string;
  readonly activeOccurrenceId?: string;
  readonly activeWorkerSessionId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly pausedAt?: string;
  readonly cancelledAt?: string;
  readonly completedAt?: string;
}

export interface ScheduleOccurrenceRecord {
  readonly occurrenceId: string;
  readonly scheduleId: string;
  readonly scheduleRevision: number;
  readonly scheduleTitle: string;
  readonly actionKind: 'reminder' | 'run_work';
  readonly scheduledForAt: string;
  readonly scheduledForMs: number;
  readonly scheduledForLocal: string;
  readonly timeZone: string;
  readonly status: ScheduleOccurrenceStatus;
  readonly message?: string;
  readonly workerSessionId?: string;
  readonly stageVersion?: number;
  readonly deliveryId?: string;
  readonly executionId?: string;
  readonly verificationStatus?: SecretaryVerificationStatus;
  readonly resultId?: string;
  readonly reason?: string;
  readonly missedCount?: number;
  readonly createdAt: string;
  readonly settledAt?: string;
  readonly readAt?: string;
}

export interface ScheduleStoreFile {
  readonly formatVersion: 1;
  readonly storeVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly plans: readonly PersistedSchedulePlan[];
  readonly occurrences: readonly ScheduleOccurrenceRecord[];
}

export interface SchedulePlanWriteApprovalRequest {
  readonly requestId: string;
  readonly action: 'create' | 'edit';
  readonly secretarySessionId: string;
  readonly deliveryId: string;
  readonly runId: string;
  readonly originalUserRequest: string;
  readonly scheduleId?: string;
  readonly expectedRevision?: number;
  readonly proposedTitle: string;
  readonly proposedRule: NormalizedScheduleRule;
  readonly proposedAction: PersistedScheduleAction;
}

export type SchedulePlanWriteApprovalDecision =
  { readonly approved: true } | { readonly approved: false; readonly reason?: string };

export type SchedulePlanWriteAuthorizer = (
  request: SchedulePlanWriteApprovalRequest,
  signal: AbortSignal
) => SchedulePlanWriteApprovalDecision | Promise<SchedulePlanWriteApprovalDecision>;

export interface ScheduleContextBudget {
  readonly maxItems?: number;
  readonly maxChars?: number;
}

export interface SecretaryForegroundSchedulesConfig {
  readonly enabled?: boolean;
  readonly contextBudget?: ScheduleContextBudget;
  readonly authorizePlanWrite?: SchedulePlanWriteAuthorizer;
}

export interface SecretarySchedulesConfig {
  readonly enabled?: boolean;
  readonly foregroundModel?: boolean | SecretaryForegroundSchedulesConfig;
  readonly defaultTimeZone?: string;
  readonly graceWindowMs?: number;
  readonly clock?: TodoClock;
}

export type ScheduleUnavailableCause = 'STORE_CORRUPT' | 'VERSION_UNSUPPORTED' | 'LOAD_FAILED';

export interface ScheduleStatus {
  readonly enabled: boolean;
  readonly available: boolean;
  readonly storeFormatVersion: number;
  readonly storeExists: boolean;
  readonly storeVersion: number;
  readonly defaultTimeZone: string;
  readonly totalPlans: number;
  readonly activePlans: number;
  readonly pausedPlans: number;
  readonly completedPlans: number;
  readonly cancelledPlans: number;
  readonly activeInFlightCount: number;
  readonly occurrenceCount: number;
  readonly unreadOccurrenceCount: number;
  readonly nextRunAt?: string;
  readonly nextRunAtMs?: number;
  readonly hasActiveTimer: boolean;
  readonly lastPersistError?: string;
  readonly unavailableReasonCode?: 'SCHEDULE_DISABLED' | 'SCHEDULE_UNAVAILABLE';
  readonly unavailableCause?: ScheduleUnavailableCause;
  readonly unavailableReason?: string;
}

export interface SchedulePlan extends PersistedSchedulePlan {
  readonly storeVersion: number;
}

export interface ScheduleListOptions {
  readonly status?: SchedulePlanStatus | 'all';
  readonly actionKind?: 'reminder' | 'run_work';
  readonly query?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ScheduleListResult {
  readonly items: readonly SchedulePlan[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
  readonly storeVersion: number;
}

export interface ScheduleOccurrenceListOptions {
  readonly scheduleId?: string;
  readonly status?: ScheduleOccurrenceStatus;
  readonly unreadOnly?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ScheduleOccurrenceListResult {
  readonly items: readonly ScheduleOccurrenceRecord[];
  readonly total: number;
  readonly unreadCount: number;
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
  readonly storeVersion: number;
}

export interface ScheduleCreateInput {
  readonly title: string;
  readonly description?: string;
  readonly rule: ScheduleRule;
  readonly action: ScheduleAction;
  readonly missedPolicy?: ScheduleMissedPolicy;
  readonly graceWindowMs?: number;
  /** Trusted host provenance description when registered via host API. */
  readonly originalUserRequest?: string;
}

export type ScheduleUpdateInput =
  | {
      readonly kind: 'edit';
      readonly scheduleId: string;
      readonly expectedRevision: number;
      readonly title?: string;
      readonly description?: string | null;
      readonly rule?: ScheduleRule;
      readonly action?: ScheduleAction;
      readonly missedPolicy?: ScheduleMissedPolicy;
      readonly graceWindowMs?: number;
    }
  | {
      readonly kind: 'pause';
      readonly scheduleId: string;
      readonly expectedRevision: number;
    }
  | {
      readonly kind: 'resume';
      readonly scheduleId: string;
      readonly expectedRevision: number;
    }
  | {
      readonly kind: 'cancel';
      readonly scheduleId: string;
      readonly expectedRevision: number;
      /** Default false: stops future runs only; existing in-flight worker stays inspectable/controllable via app.stopWork(). */
      readonly stopActiveWork?: boolean;
    };

export interface SecretarySchedulesHandle {
  status(): Promise<ScheduleStatus>;
  list(options?: ScheduleListOptions): Promise<ScheduleListResult>;
  get(scheduleId: string): Promise<SchedulePlan | undefined>;
  create(input: ScheduleCreateInput): Promise<SchedulePlan>;
  update(input: ScheduleUpdateInput): Promise<SchedulePlan>;
  listOccurrences(options?: ScheduleOccurrenceListOptions): Promise<ScheduleOccurrenceListResult>;
  markOccurrenceRead(input: { readonly occurrenceId: string }): Promise<ScheduleOccurrenceRecord>;
}
