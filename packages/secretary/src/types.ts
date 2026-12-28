import type {
  ContextBudgetTruncationRecord,
  EngineCompactionConfig,
  EngineRunOutcome,
  GoalAutoContinuationConfig,
  GoalDeclarationToolName,
  GoalResult,
  GoalSettlementRejectionReason,
  GoalSettlementStatus,
  HostPromptConfig,
  HostRedactionOptions,
  HostToolOutputOptions,
  HostToolPolicy,
  InterruptionResolutionStrategy,
  MagpieConfig,
  PersistedInterruptionInfo,
  PersistedSessionSummary,
  RuntimeApprovalConfig,
  RuntimeCredentialStore,
  RuntimeDeliveryReceipt,
  RuntimeEntryAssociationStatus,
  RuntimeExecutionTrace,
  RuntimeProjectContext,
  RuntimeSendOptions,
  RuntimeSendResult,
  RuntimeSessionMessageItem,
  RuntimeSessionMessagesPage,
  RuntimeStopExecutionResult,
  RuntimeToolsInput,
  SessionGoal,
  SessionQueueConfig,
} from '@mini-butty/runtime';

import type { SecretaryMemoryConfig, SecretaryMemoryHandle } from './memory/types.js';
import type {
  ScheduleOccurrenceRecord,
  SecretarySchedulesConfig,
  SecretarySchedulesHandle,
} from './schedules/types.js';
import type {
  SecretaryTodosConfig,
  SecretaryTodosHandle,
  TodoReminderRecord,
} from './todos/types.js';
import type {
  SecretaryTriggersConfig,
  SecretaryTriggersHandle,
  TriggerEventRecord,
} from './triggers/types.js';

export type SecretaryToolName =
  | 'session_create'
  | 'session_send'
  | 'session_list'
  | 'session_read'
  | 'session_search'
  | 'session_control'
  | 'session_answer';

export type SecretaryMemoryToolName = 'memory_search' | 'memory_read' | 'memory_write';

export type SecretarySkillToolName = 'skill_read';

export type SecretaryTodoToolName = 'todo_create' | 'todo_list' | 'todo_update';

export type SecretaryScheduleToolName = 'schedule_create' | 'schedule_list' | 'schedule_update';

export type SecretaryTriggerToolName = 'trigger_create' | 'trigger_list' | 'trigger_update';

export interface SecretarySkillDefinition {
  readonly name: string;
  readonly description: string;
  readonly content: string;
}

export interface SecretarySkillCatalogBudget {
  readonly maxItems?: number;
  readonly maxChars?: number;
}

export interface SecretarySkillsConfig {
  readonly enabled?: boolean;
  readonly items?: readonly SecretarySkillDefinition[];
  readonly catalogBudget?: SecretarySkillCatalogBudget;
}

export interface SecretarySkillSummary {
  readonly name: string;
  readonly description: string;
  readonly contentCodePoints: number;
  readonly contentBytes: number;
}

export interface SecretarySkillReadSegment {
  readonly offset: number;
  readonly limit: number;
  readonly totalCodePoints: number;
  readonly returnedCodePoints: number;
  readonly hasMore: boolean;
  readonly nextOffset?: number;
}

export interface SecretarySkillReadResult {
  readonly name: string;
  readonly description: string;
  readonly content: string;
  readonly contentCodePoints: number;
  readonly contentBytes: number;
  readonly segment: SecretarySkillReadSegment;
}

export type SecretaryStageSettlementStatus =
  'pending' | 'settled' | 'cancelled_pre_exec' | 'interrupted' | 'unsettled_unknown' | 'stopped';

import type { SecretaryVerificationStatus } from './verificationTypes.js';

export type { SecretaryVerificationStatus };

export type SecretaryWorkStatus = 'active' | 'paused' | 'stopped';

export type SecretarySendMode = 'followup' | 'supplement' | 'revise';

export interface PersistedWorkerQuestion {
  readonly questionId: string;
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly stageVersion: number;
  readonly requirementRevision: number;
  readonly executionId?: string;
  readonly question: string;
  readonly options?: readonly string[];
  readonly reason?: string;
  readonly status: 'open' | 'answered' | 'expired';
  readonly answerText?: string;
  readonly answerSource?: 'secretary' | 'user_relayed';
  readonly answeredAt?: string;
  readonly expiredReason?: string;
  readonly askedAt: string;
}

export interface QuestionAnswerResult {
  readonly questionId: string;
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly status: 'answered_dispatched' | 'held_paused';
  readonly source: 'secretary' | 'user_relayed';
  readonly stageVersion: number;
  readonly requirementRevision: number;
  readonly deliveryId?: string;
  readonly executionId?: string;
  readonly acceptedAt: string;
}

export interface GetOpenQuestionsOptions {
  readonly sessionId?: string;
}

export interface PersistedRequirementHistoryEntry {
  readonly revision: number;
  readonly mode: 'create' | 'supplement' | 'revise';
  readonly requirement: string;
  readonly originalUserRequest: string;
  readonly updatedAt: string;
}

export interface PersistedPendingDispatch {
  readonly mode: SecretarySendMode;
  readonly instruction: string;
  readonly requirementRevision: number;
  readonly effectiveRequirement: string;
  readonly workerRequirement?: string;
  readonly originalUserRequest: string;
  readonly useGoal?: boolean;
  readonly goalText?: string;
  readonly updatedAt: string;
}

export type SecretaryDeliveryKind =
  'completed' | 'partial' | 'failed' | 'blocked' | 'interrupted' | 'aborted';

export type SecretaryDeliveryStatus = 'undelivered' | 'delivered';

export type SecretaryInspectionScope = 'none' | 'preview' | 'full';

export interface SecretaryDeliverySource {
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly stageVersion: number;
  readonly requirementRevision: number;
  readonly executionId?: string;
  readonly resultId?: string;
  readonly verificationStatus: SecretaryVerificationStatus;
  readonly inspected: boolean;
  readonly inspectionScope?: SecretaryInspectionScope;
}

export interface PersistedDeliveryBundle {
  readonly bundleId: string;
  readonly sessionIds: readonly string[];
  readonly deliveryNote?: string;
  readonly originalUserRequest: string;
  readonly status: 'waiting' | 'delivered' | 'cancelled';
  readonly deliveryEventId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DeliveryWaitResult {
  readonly bundleId: string;
  readonly sessionIds: readonly string[];
  readonly status: 'waiting' | 'ready';
  readonly withdrawnReviewCount: number;
  readonly deliveryNote?: string;
  readonly updatedAt: string;
}

export interface SecretaryDeliveryRecord {
  readonly deliveryEventId: string;
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly stageVersion: number;
  readonly requirementRevision: number;
  readonly executionId?: string;
  readonly resultId?: string;
  readonly bundleId?: string;
  readonly sources?: readonly SecretaryDeliverySource[];
  readonly kind: SecretaryDeliveryKind;
  readonly summary: string;
  readonly verificationStatus: SecretaryVerificationStatus;
  readonly inspected: boolean;
  readonly inspectionScope?: SecretaryInspectionScope;
  readonly deliveredAt: string;
}

export type SecretaryEvent =
  | {
      readonly type: 'work_delivered';
      readonly timestamp: string;
      readonly delivery: SecretaryDeliveryRecord;
    }
  | {
      readonly type: 'work_status_changed';
      readonly timestamp: string;
      readonly sessionId: string;
      readonly assignmentSeq: number;
      readonly title: string;
      readonly stageVersion: number;
      readonly requirementRevision: number;
      readonly workStatus: SecretaryWorkStatus;
      readonly settlement: SecretaryStageSettlementStatus | 'not_dispatched';
      readonly verificationStatus: SecretaryVerificationStatus;
    }
  | {
      readonly type: 'work_review_scheduled';
      readonly timestamp: string;
      readonly sessionId: string;
      readonly assignmentSeq: number;
      readonly stageVersion: number;
      readonly executionId?: string;
      readonly reviewDeliveryId: string;
    }
  | {
      readonly type: 'work_question_raised';
      readonly timestamp: string;
      readonly question: PersistedWorkerQuestion;
    }
  | {
      readonly type: 'work_question_forwarded';
      readonly timestamp: string;
      readonly sessionId: string;
      readonly assignmentSeq: number;
      readonly title: string;
      readonly questionId: string;
      readonly summary: string;
    }
  | {
      readonly type: 'todo_reminder_due';
      readonly timestamp: string;
      readonly reminder: TodoReminderRecord;
    }
  | {
      readonly type: 'schedule_occurrence_recorded';
      readonly timestamp: string;
      readonly occurrence: ScheduleOccurrenceRecord;
    }
  | {
      readonly type: 'trigger_event';
      readonly timestamp: string;
      readonly record: TriggerEventRecord;
    }
  | {
      readonly type: 'context_budget_truncated';
      readonly timestamp: string;
      readonly sessionId: string;
      readonly runId: string;
      readonly executionId?: string;
      readonly deliveryId?: string;
      readonly totalBudgetBytes: number;
      readonly estimatedTokenCeiling: number;
      readonly usedBytes: number;
      readonly truncations: readonly ContextBudgetTruncationRecord[];
    };

export type SecretaryEventListener = (event: SecretaryEvent) => void;

export interface SecretaryToolFailureSummary {
  readonly toolName: string;
  readonly stage: string;
  readonly reasonCode?: string;
}

export interface PersistedWorkerStageRecord {
  readonly stageVersion: number;
  readonly deliveryId: string;
  readonly latestDeliveryId?: string;
  readonly originExecutionId?: string;
  readonly executionId?: string;
  readonly runId?: string;
  readonly originalUserRequest: string;
  readonly taskBrief: string;
  readonly acceptedAt: string;
  readonly settlement: SecretaryStageSettlementStatus;
  readonly executed?: boolean;
  readonly outcome?: EngineRunOutcome | 'unknown';
  readonly stopReason?: string;
  readonly errorCode?: string;
  readonly reasonCode?: string;
  readonly assistantEntryIds: readonly string[];
  readonly entryAssociation?: RuntimeEntryAssociationStatus;
  readonly resultId?: string;
  readonly goalId?: string;
  readonly goalRevision?: number;
  readonly goalSettlementStatus?: GoalSettlementStatus;
  readonly goalSettlementReason?: GoalSettlementRejectionReason;
  readonly toolFailures: readonly SecretaryToolFailureSummary[];
  readonly settledAt?: string;
  readonly requirementRevision?: number;
  readonly effectiveRequirement?: string;
  readonly triggerSource?: 'user' | 'background_review';
  readonly sendMode?: SecretarySendMode;
  readonly supersededByRevision?: number;
  readonly pausedAt?: string;
  readonly stoppedAt?: string;
  readonly stoppedReason?: string;
  readonly inspectedExecutionId?: string;
  readonly inspectedAt?: string;
  readonly inspectedLevel?: 'preview' | 'full';
  readonly deliveryStatus?: SecretaryDeliveryStatus;
  readonly deliveredAt?: string;
  readonly deliveredKind?: SecretaryDeliveryKind;
  readonly deliveryEventId?: string;
}

export interface PersistedManagedWorkerRecord {
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly capabilityProfileRef: string;
  readonly goalMode: 'none' | 'goal';
  readonly goalId?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly currentStageVersion: number;
  readonly requirementRevision?: number;
  readonly effectiveRequirement?: string;
  readonly scopedRequirement?: string;
  readonly requirementHistory?: readonly PersistedRequirementHistoryEntry[];
  readonly questions?: readonly PersistedWorkerQuestion[];
  readonly pendingDispatch?: PersistedPendingDispatch;
  readonly workStatus?: SecretaryWorkStatus;
  readonly pausedAt?: string;
  readonly pausedReason?: string;
  readonly stoppedAt?: string;
  readonly stoppedReason?: string;
  readonly autoFollowUpCount?: number;
  readonly autoAnswerCount?: number;
  readonly lastDelivery?: SecretaryDeliveryRecord;
  readonly stages: readonly PersistedWorkerStageRecord[];
}

export interface SecretaryStoreFile {
  readonly schemaVersion: 1;
  readonly secretarySessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly nextAssignmentSeq: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly workers: Record<string, PersistedManagedWorkerRecord>;
  readonly deliveries?: readonly SecretaryDeliveryRecord[];
  readonly deliveryBundles?: readonly PersistedDeliveryBundle[];
}

export interface WorkerSessionBuildContext {
  readonly projectId: string;
  readonly workspace: string;
  readonly sessionId: string;
  readonly mode: 'create' | 'open';
}

export interface WorkerSessionCapabilities {
  readonly tools?: RuntimeToolsInput;
  readonly policy?: HostToolPolicy;
  readonly credentials?: RuntimeCredentialStore;
  readonly redaction?: HostRedactionOptions;
  readonly toolOutput?: HostToolOutputOptions;
  readonly goalTools?: readonly string[];
  readonly approval?: RuntimeApprovalConfig;
}

export interface WorkerCapabilityProfile {
  readonly description?: string;
  readonly prompt?: HostPromptConfig;
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: readonly string[];
  readonly buildSessionCapabilities: (
    context: WorkerSessionBuildContext
  ) => WorkerSessionCapabilities;
  readonly compaction?: EngineCompactionConfig;
  readonly queue?: SessionQueueConfig;
  readonly goalDeclarationTools?: boolean | readonly GoalDeclarationToolName[];
  readonly goalAutoContinuation?: boolean | GoalAutoContinuationConfig;
  readonly disposeGracePeriodMs?: number;
}

export type WorkerProfileRegistry = Readonly<Record<string, WorkerCapabilityProfile>>;

export interface SecretaryAppOptionsBase {
  readonly dataDir: string;
  readonly project: RuntimeProjectContext;
  readonly magpie: MagpieConfig;
  readonly workerProfiles: WorkerProfileRegistry;
  readonly defaultWorkerProfileRef?: string;
  readonly workerMagpie?: MagpieConfig;
  readonly secretaryPrompt?: HostPromptConfig;
  readonly secretarySystemPrompt?: string;
  readonly secretaryAppendSystemPrompt?: readonly string[];
  readonly secretaryCompaction?: EngineCompactionConfig;
  readonly secretaryQueue?: SessionQueueConfig;
  readonly disposeGracePeriodMs?: number;
  /** Automatically wake Secretary in the background when a worker finishes (default: true). */
  readonly autoReview?: boolean;
  /**
   * Maximum autonomous background rework follow-ups (`autoFollowUpCount`) per requirement revision
   * (default: 2). Also independently bounds autonomous question answers (`autoAnswerCount`), so
   * combined autonomous background actions per revision are capped at `2 * maxAutoFollowUps`.
   */
  readonly maxAutoFollowUps?: number;
  /**
   * Optional independent personal memory store (`<dataDir>/memory.json`).
   * Default disabled. `memory: true` enables host-only `app.memory` without exposing memory
   * context or tools to the model; set `foregroundModel: true` (or config object) to opt in.
   */
  readonly memory?: boolean | SecretaryMemoryConfig;
  /**
   * Optional explicit host-registered foreground skills (default disabled).
   * Pass `false` to disable, an array of definitions to enable with defaults, or a config object.
   */
  readonly skills?: false | readonly SecretarySkillDefinition[] | SecretarySkillsConfig;
  /**
   * Optional independent personal todos & one-shot reminders store (`<dataDir>/todos.json`).
   * Default disabled. `todos: true` enables host-only `app.todos`, single-timer scheduling, and
   * `app.subscribe()` `todo_reminder_due` events without exposing `todo_*` tools to the model;
   * set `foregroundModel: true` (or config object) to opt in to foreground `todo_*` tools.
   */
  readonly todos?: boolean | SecretaryTodosConfig;
  /**
   * Optional independent scheduled plans & recurring tasks store (`<dataDir>/schedules.json`).
   * Default disabled. `schedules: true` enables host-only `app.schedules` with single-timer
   * execution for pure reminders and bounded pre-authorized worker runs (never forging USER_TURN).
   */
  readonly schedules?: boolean | SecretarySchedulesConfig;
  /**
   * Optional independent conditional follow-up triggers store (`<dataDir>/triggers.json`).
   * Default disabled. Supports `todo_still_open_at` and `work_outcome_ready` internal conditions.
   */
  readonly triggers?: boolean | SecretaryTriggersConfig;
}

export interface CreateSecretaryAppOptions extends SecretaryAppOptionsBase {
  readonly secretarySessionId?: string;
}

export type OpenSecretaryAppOptions = SecretaryAppOptionsBase;

export interface SecretaryWorkerSummary {
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly capabilityProfileRef: string;
  readonly profileAuthorized: boolean;
  readonly stageVersion: number;
  readonly requirementRevision: number;
  readonly effectiveRequirement: string;
  readonly scopedRequirement?: string;
  readonly requirementHistory: readonly PersistedRequirementHistoryEntry[];
  readonly hasPendingDispatch: boolean;
  readonly pendingRequirementRevision?: number;
  readonly waitBundleId?: string;
  readonly openQuestion?: PersistedWorkerQuestion;
  readonly workStatus: SecretaryWorkStatus;
  readonly pausedAt?: string;
  readonly pausedReason?: string;
  readonly stoppedAt?: string;
  readonly stoppedReason?: string;
  readonly autoFollowUpCount: number;
  readonly maxAutoFollowUps: number;
  readonly autoAnswerCount?: number;
  readonly deliveryStatus: SecretaryDeliveryStatus;
  readonly lastDelivery?: SecretaryDeliveryRecord;
  readonly originalUserRequest: string;
  readonly taskBrief: string;
  readonly goalMode: 'none' | 'goal';
  readonly goalId?: string;
  readonly goalStatus?: SessionGoal['status'];
  readonly goalRevision?: number;
  readonly activeDeliveryId?: string;
  readonly activeExecutionId?: string;
  readonly settledExecutionId?: string;
  readonly settlement: SecretaryStageSettlementStatus | 'not_dispatched';
  readonly outcome?: EngineRunOutcome | 'unknown';
  readonly stopReason?: string;
  readonly errorCode?: string;
  readonly reasonCode?: string;
  readonly toolFailures: readonly SecretaryToolFailureSummary[];
  readonly verificationStatus: SecretaryVerificationStatus;
  readonly resultAvailable: boolean;
  readonly resultId?: string;
  readonly assistantEntryIds: readonly string[];
  readonly runtimeStatus: PersistedSessionSummary;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SecretaryWorkOverview {
  readonly secretarySessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly mainSession: PersistedSessionSummary;
  readonly availableProfileRefs: readonly string[];
  readonly workers: readonly SecretaryWorkerSummary[];
}

export interface SecretaryWorkResultView {
  readonly sessionId: string;
  readonly stageVersion: number;
  readonly requirementRevision: number;
  readonly effectiveRequirement: string;
  readonly workStatus: SecretaryWorkStatus;
  readonly deliveryStatus: SecretaryDeliveryStatus;
  readonly available: boolean;
  readonly trust: 'untrusted_worker_output';
  readonly verificationStatus: SecretaryVerificationStatus;
  readonly reason: string;
  readonly executionId?: string;
  readonly deliveryId?: string;
  readonly outcome?: EngineRunOutcome | 'unknown';
  readonly stopReason?: string;
  readonly errorCode?: string;
  readonly toolFailures: readonly SecretaryToolFailureSummary[];
  readonly usedTraceFallback: boolean;
  readonly goalResult?: GoalResult;
  readonly messages: readonly RuntimeSessionMessageItem[];
  readonly unavailableEntryIds: readonly string[];
  readonly interruption?: PersistedInterruptionInfo;
}

export interface SecretaryWorkDetail {
  readonly summary: SecretaryWorkerSummary;
  readonly result: SecretaryWorkResultView;
  readonly goal?: SessionGoal;
  readonly stages: readonly PersistedWorkerStageRecord[];
}

export interface SecretaryWorkProcessView {
  readonly sessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly page: RuntimeSessionMessagesPage;
  readonly traces: readonly RuntimeExecutionTrace[];
  readonly tracesUnavailableReason?: string;
}

export interface SecretaryCloseResult {
  readonly unloadedSessions: number;
  readonly cleanupErrors: readonly {
    readonly sessionId: string;
    readonly toolName: string;
    readonly message: string;
  }[];
}

export interface ReadWorkProcessOptions {
  readonly limit?: number;
  readonly beforeEntryId?: string;
  readonly traceLimit?: number;
}

export interface ReadWorkResultOptions {
  readonly expectedStageVersion?: number;
  readonly previewMaxChars?: number;
  readonly pageMaxChars?: number;
}

export interface StopWorkOptions {
  readonly reason?: string;
}

export interface StopWorkResult {
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly workStatus: 'stopped';
  readonly stageVersion: number;
  readonly requirementRevision: number;
  readonly alreadyFinished: boolean;
  readonly alreadyStopped: boolean;
  readonly abortedActiveRun: boolean;
  readonly clearedQueueCount: number;
  readonly cancelledReviewCount: number;
  readonly goalCancelled: boolean;
  readonly stoppedAt: string;
  readonly reason?: string;
}

export interface SessionSearchHit {
  readonly sessionId: string;
  readonly source: 'main_session' | 'worker_session' | 'background_event';
  readonly trust: 'untrusted_history' | 'untrusted_background_event';
  readonly assignmentSeq?: number;
  readonly title?: string;
  readonly workStatus?: SecretaryWorkStatus;
  readonly stageVersion?: number;
  readonly entryId: string;
  readonly role: 'user' | 'assistant';
  readonly timestamp?: string;
  readonly snippet: string;
  readonly totalChars: number;
  readonly truncated: boolean;
  readonly matchCount: number;
}

export interface SessionSearchResult {
  readonly query: string;
  readonly scope: 'all' | 'main' | 'workers' | 'session';
  readonly scannedSessions: number;
  readonly scannedMessages: number;
  readonly excludedSelfHit: boolean;
  readonly truncatedScan?: boolean;
  readonly totalHits: number;
  readonly truncated: boolean;
  readonly hits: readonly SessionSearchHit[];
}

export interface WorkControlResult {
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly workStatus: SecretaryWorkStatus;
  readonly stageVersion: number;
  readonly requirementRevision: number;
  readonly abortedActiveRun: boolean;
  readonly clearedQueueCount: number;
  readonly cancelledReviewCount: number;
  readonly goalUpdated: boolean;
  readonly dispatchedPending?: boolean;
  readonly dispatchStageVersion?: number;
  readonly dispatchDeliveryId?: string;
  readonly updatedAt: string;
  readonly reason?: string;
}

export interface GetDeliveriesOptions {
  readonly sessionId?: string;
  readonly limit?: number;
}

export interface SecretaryApp {
  readonly dataDir: string;
  readonly secretarySessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly isClosed: boolean;
  readonly memory: SecretaryMemoryHandle;
  readonly todos: SecretaryTodosHandle;
  readonly schedules: SecretarySchedulesHandle;
  readonly triggers: SecretaryTriggersHandle;

  listSkills(): readonly SecretarySkillSummary[];
  subscribe(listener: SecretaryEventListener): () => void;
  getDeliveries(options?: GetDeliveriesOptions): readonly SecretaryDeliveryRecord[];
  getOpenQuestions(options?: GetOpenQuestionsOptions): readonly PersistedWorkerQuestion[];
  stopWork(sessionId: string, options?: StopWorkOptions): Promise<StopWorkResult>;
  send(input: string, options?: RuntimeSendOptions): Promise<RuntimeSendResult>;
  deliver(input: string, options?: RuntimeSendOptions): Promise<RuntimeDeliveryReceipt>;
  getMainSessionSummary(): Promise<PersistedSessionSummary>;
  resolveMainInterruption(options: {
    readonly strategy: InterruptionResolutionStrategy;
  }): Promise<PersistedSessionSummary>;
  resolveWorkerInterruption(options: {
    readonly sessionId: string;
    readonly strategy: InterruptionResolutionStrategy;
  }): Promise<PersistedSessionSummary>;
  getWorkOverview(): Promise<SecretaryWorkOverview>;
  getWorkDetail(sessionId: string, options?: ReadWorkResultOptions): Promise<SecretaryWorkDetail>;
  readWorkProcess(
    sessionId: string,
    options?: ReadWorkProcessOptions
  ): Promise<SecretaryWorkProcessView>;
  stopWorkerExecution(
    sessionId: string,
    expectedExecutionId: string
  ): Promise<RuntimeStopExecutionResult>;
  close(): Promise<SecretaryCloseResult>;
}
