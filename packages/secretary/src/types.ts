import type {
  EngineCompactionConfig,
  EngineCompactOptions,
  EngineCompactResult,
  EngineRunOutcome,
  HostPromptConfig,
  HostRedactionOptions,
  HostToolOutputOptions,
  HostToolPolicy,
  MagpieConfig,
} from '@mini-butty/engine';
import type {
  GoalAutoContinuationConfig,
  GoalDeclarationToolName,
  GoalResult,
  GoalSettlementRejectionReason,
  GoalSettlementStatus,
  InterruptionResolutionStrategy,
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
  RuntimeWithdrawResult,
  SessionGoal,
  SessionQueueConfig,
} from '@mini-butty/runtime';
import type { SecretaryMemoryConfig, SecretaryMemoryHandle } from './memory/types.js';

export type SecretaryToolName =
  | 'delegate_work'
  | 'list_works'
  | 'get_work_status'
  | 'read_work_result'
  | 'continue_work'
  | 'revise_work'
  | 'retry_work'
  | 'pause_work'
  | 'resume_work'
  | 'cancel_work'
  | 'withdraw_work_delivery'
  | 'stop_worker_execution'
  | 'set_work_focus';

export type SharedAskUserToolName = 'ask_user';

export type SecretaryM44ToolName =
  SharedAskUserToolName | 'session_answer' | 'list_questions' | 'silence_turn';

export type SecretaryM45ToolName =
  'follow_up_create' | 'follow_up_update' | 'follow_up_cancel' | 'follow_up_list';

export type SecretaryMemoryToolName = 'memory_search' | 'memory_read' | 'memory_write';

export type SecretarySkillToolName = 'skill_read';

export type ReviewerInternalToolName = 'submit_review_verdict';

export type SecretaryAllToolName =
  | SecretaryToolName
  | SecretaryM44ToolName
  | SecretaryM45ToolName
  | SecretaryMemoryToolName
  | SecretarySkillToolName;

export type SecretaryStageSettlementStatus =
  'pending' | 'settled' | 'cancelled_pre_exec' | 'interrupted' | 'unsettled_unknown';

export type SecretaryWorkLifecycleStatus = 'active' | 'paused' | 'cancelled';

export type SecretaryRequirementRevisionMode = 'initial' | 'append' | 'replace';

export type SecretaryStageKind =
  | 'delegate'
  | 'revise'
  | 'retry'
  | 'continue'
  | 'resume'
  | 'answer_resume'
  | 'follow_up'
  | 'rework';

export type SecretaryWorkListSortOrder =
  'priority' | 'assignment_asc' | 'assignment_desc' | 'recent_completed';

export type SecretaryVerificationStatus =
  | 'available_goal_result'
  | 'available_assistant_output'
  | 'waiting_answer'
  | 'pending'
  | 'aborted'
  | 'failed'
  | 'interrupted'
  | 'unsettled_unknown'
  | 'cancelled_pre_exec'
  | 'stale_requirement'
  | 'paused'
  | 'cancelled'
  | 'unverified_no_result'
  | 'not_dispatched';

export interface SecretaryToolFailureSummary {
  readonly toolName: string;
  readonly stage: string;
  readonly reasonCode?: string;
}

export interface PersistedRequirementRevision {
  readonly requirementVersion: number;
  readonly mode: SecretaryRequirementRevisionMode;
  readonly changeSummary: string;
  readonly effectiveRequirement: string;
  readonly sourceUserRequest: string;
  readonly sourceDeliveryId?: string;
  readonly recordedAt: string;
}

export interface PersistedWorkerStageRecord {
  readonly stageVersion: number;
  readonly requirementVersion?: number;
  readonly stageKind?: SecretaryStageKind;
  readonly continuesStageVersion?: number;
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
  readonly externalWaitRequested?: boolean;
  readonly invalidatedReasonCode?: string;
  readonly invalidatedReason?: string;
  readonly invalidatedByFollowUpId?: string;
  readonly invalidatedByFollowUpVersion?: number;
  readonly invalidatedAt?: string;
  readonly toolFailures: readonly SecretaryToolFailureSummary[];
  readonly settledAt?: string;
}

export interface PersistedManagedWorkerRecord {
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly capabilityProfileRef: string;
  readonly goalMode: 'none' | 'goal';
  readonly goalId?: string;
  readonly lifecycleStatus?: SecretaryWorkLifecycleStatus;
  readonly pausedAt?: string;
  readonly pauseReason?: string;
  readonly cancelledAt?: string;
  readonly cancelReason?: string;
  readonly requirementVersion?: number;
  readonly originalRequirement?: string;
  readonly originalUserRequest?: string;
  readonly effectiveRequirement?: string;
  readonly deferredExecution?: boolean;
  readonly pendingAnswerInstruction?: string;
  readonly requirementHistory?: readonly PersistedRequirementRevision[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly currentStageVersion: number;
  readonly stages: readonly PersistedWorkerStageRecord[];
}

export type SecretaryFeedbackKind = 'report' | 'question' | 'follow_up';

export type SecretaryFeedbackStatus =
  | 'pending'
  | 'processing'
  | 'delivered_to_user'
  | 'resolved_by_secretary'
  | 'silenced'
  | 'superseded'
  | 'failed_exhausted';

export type SecretaryFeedbackTriggerOutcome =
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'interrupted'
  | 'unsettled_unknown'
  | 'cancelled_pre_exec'
  | 'question'
  | 'follow_up_completed'
  | 'follow_up_blocked';

export interface PersistedFeedbackItem {
  readonly feedbackId: string;
  readonly dedupeKey: string;
  readonly kind: SecretaryFeedbackKind;
  readonly sourceSessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly requirementVersion: number;
  readonly stageVersion: number;
  readonly deliveryId: string;
  readonly executionId?: string;
  readonly questionId?: string;
  readonly followUpId?: string;
  readonly followUpVersion?: number;
  readonly followUpStatus?: SecretaryFollowUpStatus;
  readonly triggerOutcome: SecretaryFeedbackTriggerOutcome;
  readonly verificationStatus: SecretaryVerificationStatus | 'question_pending';
  readonly summaryPreview: string;
  readonly toolFailures: readonly SecretaryToolFailureSummary[];
  readonly status: SecretaryFeedbackStatus;
  readonly attempts: number;
  readonly processingExecutionId?: string;
  readonly userDeliveryId?: string;
  readonly invalidationReason?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly resolvedAt?: string;
}

export type SecretaryQuestionAskerRole = 'worker' | 'secretary';

export type SecretaryQuestionStatus =
  | 'pending_secretary'
  | 'escalated_to_user'
  | 'pending_user'
  | 'answered'
  | 'superseded'
  | 'cancelled';

export interface PersistedQuestionRecord {
  readonly questionId: string;
  readonly askerRole: SecretaryQuestionAskerRole;
  readonly sourceSessionId: string;
  readonly targetSessionId?: string;
  readonly linkedWorkerQuestionId?: string;
  readonly escalatedToQuestionId?: string;
  readonly assignmentSeq?: number;
  readonly workTitle?: string;
  readonly requirementVersion?: number;
  readonly stageVersion?: number;
  readonly executionId?: string;
  readonly deliveryId?: string;
  readonly toolCallId: string;
  readonly goalId?: string;
  readonly goalRevision?: number;
  readonly question: string;
  readonly context?: string;
  readonly options?: readonly string[];
  readonly status: SecretaryQuestionStatus;
  readonly stageSettled: boolean;
  readonly answer?: string;
  readonly answeredBy?: 'secretary' | 'user' | 'host';
  readonly answeredAt?: string;
  readonly answerSourceExecutionId?: string;
  readonly resumedDeliveryId?: string;
  readonly resumedExecutionId?: string;
  readonly resumedStageVersion?: number;
  readonly deferredWhilePaused?: boolean;
  readonly invalidationReason?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type SecretaryUserDeliveryKind = 'proactive_report' | 'user_question' | 'mixed';

export type SecretaryUserDeliveryState = 'pending_display' | 'presented' | 'acknowledged';

export interface SecretaryUserDeliverySourceRef {
  readonly feedbackId?: string;
  readonly questionId?: string;
  readonly followUpId?: string;
  readonly followUpVersion?: number;
  readonly followUpOutcome?: 'follow_up_completed' | 'follow_up_blocked';
  readonly sessionId?: string;
  readonly assignmentSeq?: number;
  readonly requirementVersion?: number;
  readonly stageVersion?: number;
}

export interface PersistedUserDeliveryRecord {
  readonly userDeliveryId: string;
  readonly executionId: string;
  readonly origin: 'host_background';
  readonly kind: SecretaryUserDeliveryKind;
  readonly text: string;
  readonly sourceRefs: readonly SecretaryUserDeliverySourceRef[];
  readonly questionIds: readonly string[];
  readonly deliveryState: SecretaryUserDeliveryState;
  readonly createdAt: string;
  readonly presentedAt?: string;
  readonly acknowledgedAt?: string;
  readonly supersededNotice?: string;
  readonly supersededSourceSessionIds?: readonly string[];
}

export type SecretaryFollowUpAction = 'delegate_worker' | 'continue_worker' | 'review_work';

export type SecretaryFollowUpStatus =
  | 'waiting'
  | 'ready'
  | 'dispatched'
  | 'reviewing'
  | 'rework_dispatched'
  | 'completed'
  | 'blocked'
  | 'cancelled';

export type SecretaryFollowUpReviewVerdict = 'pass' | 'revise' | 'blocked';

export interface PersistedFollowUpDependency {
  readonly kind: 'work' | 'follow_up';
  readonly sessionId?: string;
  readonly followUpId?: string;
  readonly pinnedRequirementVersion?: number;
  readonly pinnedFollowUpVersion?: number;
}

export interface PersistedFollowUpSourceSnapshot {
  readonly kind: 'work' | 'follow_up';
  readonly sourceId: string;
  readonly sessionId: string;
  readonly assignmentSeq?: number;
  readonly title: string;
  readonly requirementVersion: number;
  readonly stageVersion: number;
  readonly executionId?: string;
  readonly deliveryId: string;
  readonly resultId?: string;
  readonly assistantEntryIds: readonly string[];
  readonly contentFingerprint: string;
  readonly reviewPassed?: boolean;
}

export interface PersistedFollowUpReviewPolicy {
  readonly reviewerProfileRef: string;
  readonly criteria: string;
  readonly maxReworkRounds: number;
  readonly useGoal?: boolean;
}

export interface PersistedFollowUpCandidateRef {
  readonly sessionId: string;
  readonly requirementVersion: number;
  readonly stageVersion: number;
  readonly executionId?: string;
  readonly deliveryId: string;
  readonly resultId?: string;
  readonly assistantEntryIds: readonly string[];
  readonly contentFingerprint: string;
  readonly candidateId: string;
}

export interface PersistedFollowUpReviewAttempt {
  readonly round: number;
  readonly candidateId: string;
  readonly candidateFingerprint: string;
  readonly candidateStageVersion: number;
  readonly candidateRequirementVersion: number;
  readonly reviewerSessionId: string;
  readonly reviewerDeliveryId: string;
  readonly reviewerExecutionId?: string;
  readonly status: 'pending' | 'passed' | 'revise' | 'blocked' | 'failed' | 'stale';
  readonly verdict?: SecretaryFollowUpReviewVerdict;
  readonly summary?: string;
  readonly issues?: readonly string[];
  readonly startedAt: string;
  readonly settledAt?: string;
}

export interface PersistedFollowUpPendingVerdict {
  readonly reviewerSessionId: string;
  readonly reviewerExecutionId?: string;
  readonly reviewerDeliveryId?: string;
  readonly candidateId: string;
  readonly candidateFingerprint: string;
  readonly verdict: SecretaryFollowUpReviewVerdict;
  readonly summary: string;
  readonly issues?: readonly string[];
  readonly recordedAt: string;
}

export interface PersistedFollowUpReviewState {
  readonly status:
    | 'not_started'
    | 'reviewing'
    | 'reworking'
    | 'passed'
    | 'blocked'
    | 'exhausted'
    | 'no_progress'
    | 'failed';
  readonly reworkCount: number;
  readonly totalReworkCount: number;
  readonly currentRound: number;
  readonly activeCandidate?: PersistedFollowUpCandidateRef;
  readonly activeReviewerSessionId?: string;
  readonly activeReviewerDeliveryId?: string;
  readonly activeReviewerExecutionId?: string;
  readonly pendingVerdict?: PersistedFollowUpPendingVerdict;
  readonly rejectedFingerprints: readonly string[];
  readonly lastIssueSignature?: string;
  readonly attempts: readonly PersistedFollowUpReviewAttempt[];
}

export interface PersistedFollowUpPendingDispatch {
  readonly kind: 'worker' | 'rework' | 'review';
  readonly sessionId: string;
  readonly deliveryId: string;
  readonly stageVersion?: number;
  readonly candidateId?: string;
  readonly createdAt: string;
}

export interface PersistedFollowUpRecord {
  readonly followUpId: string;
  readonly seq: number;
  readonly version: number;
  readonly title: string;
  readonly action: SecretaryFollowUpAction;
  readonly status: SecretaryFollowUpStatus;
  readonly taskBrief?: string;
  readonly capabilityProfileRef?: string;
  readonly targetSessionId?: string;
  readonly useGoal: boolean;
  readonly goalText?: string;
  readonly setFocus?: boolean;
  readonly sourceUserRequest: string;
  readonly dependsOn: readonly PersistedFollowUpDependency[];
  readonly targetStageVersion?: number;
  readonly targetDeliveryId?: string;
  readonly targetExecutionId?: string;
  readonly sourceSnapshots?: readonly PersistedFollowUpSourceSnapshot[];
  readonly pendingDispatch?: PersistedFollowUpPendingDispatch;
  readonly reviewPolicy?: PersistedFollowUpReviewPolicy;
  readonly reviewState?: PersistedFollowUpReviewState;
  readonly completedCandidate?: PersistedFollowUpCandidateRef;
  readonly stale?: boolean;
  readonly blockedReasonCode?: string;
  readonly blockedReason?: string;
  readonly cancelReason?: string;
  readonly readyAt?: string;
  readonly dispatchedAt?: string;
  readonly completedAt?: string;
  readonly cancelledAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SecretaryStoreFile {
  readonly schemaVersion: 1;
  readonly secretarySessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly nextAssignmentSeq: number;
  readonly nextFollowUpSeq?: number;
  readonly focusedSessionId?: string;
  readonly lastCompletedSessionId?: string;
  readonly lastCompletedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly workers: Record<string, PersistedManagedWorkerRecord>;
  readonly pendingFeedbacks?: readonly PersistedFeedbackItem[];
  readonly questions?: readonly PersistedQuestionRecord[];
  readonly userDeliveries?: readonly PersistedUserDeliveryRecord[];
  readonly followUps?: readonly PersistedFollowUpRecord[];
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
  /**
   * Optional per-profile toggle for shared `ask_user` when `questionRouting` is enabled on the
   * SecretaryApp. Default: `true` when `questionRouting.enableForWorkers` is enabled.
   */
  readonly allowAskUser?: boolean;
  readonly disposeGracePeriodMs?: number;
}

export type WorkerProfileRegistry = Readonly<Record<string, WorkerCapabilityProfile>>;

export interface SecretaryProactiveFeedbackConfig {
  /**
   * Enable proactive idle wakeup on the main Secretary session when workers complete, fail, or
   * submit questions. Default: `false` (preserves M4.3 contract).
   */
  readonly enabled?: boolean;
  /** Maximum consecutive background retries on gateway/model failure before backing off. Default: `2`. */
  readonly maxBackgroundRetries?: number;
  /** Maximum pending feedback items bundled per background wakeup turn. Default: `8`. */
  readonly maxBatchSize?: number;
}

export interface SecretaryQuestionRoutingConfig {
  /**
   * Enable shared role-assembled `ask_user`, `session_answer`, and `list_questions` routing.
   * Default: `false` (preserves M4.3 toolset).
   */
  readonly enabled?: boolean;
  /** Whether authorized worker profiles receive `ask_user` by default. Default: `true`. */
  readonly enableForWorkers?: boolean;
}

export interface SecretaryFollowUpConfig {
  /**
   * Enable M4.5 authorized follow-up orchestration, dependency convergence, and bounded
   * independent review. Default: `false` (preserves M4.3/M4.4 toolset and behavior).
   */
  readonly enabled?: boolean;
  /** Default max rework rounds for reviewed follow-ups when omitted. Default: `2`. */
  readonly defaultMaxReworkRounds?: number;
  /** Maximum active non-terminal follow-up commitments retained at once. Default: `32`. */
  readonly maxActiveFollowUps?: number;
}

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

export interface SecretaryUserDelivery extends PersistedUserDeliveryRecord {
  readonly staleSourceSessionIds: readonly string[];
  readonly hasStaleSources: boolean;
}

export type SecretaryUserDeliveryListener = (
  delivery: SecretaryUserDelivery
) => void | Promise<void>;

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
  /** Optional opt-in for M4.4 proactive background feedback wakeup and `silence_turn`. */
  readonly proactiveFeedback?: boolean | SecretaryProactiveFeedbackConfig;
  /** Optional opt-in for M4.4 shared `ask_user` / `session_answer` / `list_questions` routing. */
  readonly questionRouting?: boolean | SecretaryQuestionRoutingConfig;
  /** Optional opt-in for M4.5 authorized follow-ups, convergence, and bounded independent review. */
  readonly followUps?: boolean | SecretaryFollowUpConfig;
  /** Optional opt-in for M5.1 host-managed personal long-term memory (`<dataDir>/memory.json`). */
  readonly memory?: boolean | SecretaryMemoryConfig;
  /** Optional explicit opt-in providing trusted read-only Markdown skills for foreground Secretary turns. */
  readonly skills?: false | readonly SecretarySkillDefinition[] | SecretarySkillsConfig;
  /** Optional initial live host listener for user-visible proactive deliveries. */
  readonly onUserDelivery?: SecretaryUserDeliveryListener;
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
  readonly lifecycleStatus: SecretaryWorkLifecycleStatus;
  readonly isFocused: boolean;
  readonly isLastCompleted: boolean;
  readonly requirementVersion: number;
  readonly originalRequirement: string;
  readonly effectiveRequirement: string;
  readonly deferredExecution: boolean;
  readonly stageVersion: number;
  readonly originalUserRequest: string;
  readonly taskBrief: string;
  readonly goalMode: 'none' | 'goal';
  readonly goalId?: string;
  readonly goalStatus?: SessionGoal['status'];
  readonly goalRevision?: number;
  readonly activeDeliveryId?: string;
  readonly activeExecutionId?: string;
  readonly settledExecutionId?: string;
  readonly queuedCount: number;
  readonly queuedDeliveryIds: readonly string[];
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
  readonly pausedAt?: string;
  readonly pauseReason?: string;
  readonly cancelledAt?: string;
  readonly cancelReason?: string;
  readonly lastSettledAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SecretaryWorkOverview {
  readonly secretarySessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly mainSession: PersistedSessionSummary;
  readonly availableProfileRefs: readonly string[];
  readonly focusedSessionId?: string;
  readonly lastCompletedSessionId?: string;
  readonly lastCompletedAt?: string;
  readonly workers: readonly SecretaryWorkerSummary[];
}

export interface SecretaryWorkResultView {
  readonly sessionId: string;
  readonly stageVersion: number;
  readonly requirementVersion: number;
  readonly lifecycleStatus: SecretaryWorkLifecycleStatus;
  readonly available: boolean;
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
  readonly requirementHistory: readonly PersistedRequirementRevision[];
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
  readonly expectedRequirementVersion?: number;
  readonly previewMaxChars?: number;
  readonly pageMaxChars?: number;
}

export interface PauseWorkOptions {
  readonly sessionId: string;
  readonly reason?: string;
  readonly expectedRequirementVersion?: number;
  readonly expectedStageVersion?: number;
}

export interface PauseWorkResult {
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly lifecycleStatus: 'paused';
  readonly alreadyPaused: boolean;
  readonly requirementVersion: number;
  readonly stageVersion: number;
  readonly stoppedExecution: boolean;
  readonly stoppedExecutionId?: string;
  readonly stopResult?: RuntimeStopExecutionResult;
  readonly alreadyEnteredHostPossible: boolean;
  readonly withdrawnDeliveryIds: readonly string[];
  readonly goalStatus?: SessionGoal['status'];
  readonly pausedAt: string;
}

export interface ResumeWorkOptions {
  readonly sessionId: string;
  readonly instruction?: string;
  readonly expectedRequirementVersion?: number;
  readonly expectedStageVersion?: number;
}

export interface ResumeWorkResult {
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly lifecycleStatus: 'active';
  readonly requirementVersion: number;
  readonly stageVersion: number;
  readonly dispatched: boolean;
  readonly deliveryId?: string;
  readonly executionId?: string;
  readonly initialStatus?: string;
  readonly goalStatus?: SessionGoal['status'];
  readonly resumedAt: string;
}

export interface CancelWorkOptions {
  readonly sessionId: string;
  readonly reason?: string;
  readonly expectedRequirementVersion?: number;
  readonly expectedStageVersion?: number;
}

export interface CancelWorkResult {
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly lifecycleStatus: 'cancelled';
  readonly alreadyCancelled: boolean;
  readonly requirementVersion: number;
  readonly stageVersion: number;
  readonly stoppedExecution: boolean;
  readonly stoppedExecutionId?: string;
  readonly stopResult?: RuntimeStopExecutionResult;
  readonly alreadyEnteredHostPossible: boolean;
  readonly priorCompletedStageVersion?: number;
  readonly withdrawnDeliveryIds: readonly string[];
  readonly goalStatus?: SessionGoal['status'];
  readonly goalAlreadyTerminal?: boolean;
  readonly cancelledAt: string;
}

export interface WithdrawWorkDeliveryResult {
  readonly sessionId: string;
  readonly deliveryId: string;
  readonly withdrawResult: RuntimeWithdrawResult;
  readonly stageVersion?: number;
}

export interface SetWorkFocusResult {
  readonly focusedSessionId: string | null;
  readonly assignmentSeq?: number;
  readonly title?: string;
}

export interface SecretaryQuestionSummary extends PersistedQuestionRecord {
  readonly isActionable: boolean;
  readonly targetLifecycleStatus?: SecretaryWorkLifecycleStatus;
  readonly targetCurrentRequirementVersion?: number;
  readonly targetCurrentStageVersion?: number;
  readonly invalidationHint?: string;
}

export interface ListPendingQuestionsOptions {
  readonly status?: SecretaryQuestionStatus;
  readonly sessionId?: string;
  readonly includeResolved?: boolean;
}

export interface AnswerQuestionOptions {
  readonly questionId: string;
  readonly answer: string;
  readonly expectedSessionId?: string;
  readonly expectedRequirementVersion?: number;
  readonly expectedStageVersion?: number;
}

export interface AnswerQuestionResult {
  readonly questionId: string;
  readonly linkedWorkerQuestionId?: string;
  readonly targetSessionId: string;
  readonly askerRole: SecretaryQuestionAskerRole;
  readonly status: 'answered';
  readonly answeredBy: 'secretary' | 'user' | 'host';
  readonly dispatched: boolean;
  readonly deferredWhilePaused: boolean;
  readonly deliveryId?: string;
  readonly executionId?: string;
  readonly stageVersion?: number;
  readonly requirementVersion?: number;
  readonly answeredAt: string;
}

export interface ListUserDeliveriesOptions {
  readonly unacknowledgedOnly?: boolean;
  readonly limit?: number;
}

export interface SecretaryFeedbackOverview {
  readonly completedWorkersCount: number;
  readonly pendingFeedbackCount: number;
  readonly processingFeedbackCount: number;
  readonly pendingSecretaryQuestionsCount: number;
  readonly pendingUserQuestionsCount: number;
  readonly pendingDisplayDeliveriesCount: number;
  readonly presentedUnacknowledgedDeliveriesCount: number;
  readonly acknowledgedDeliveriesCount: number;
  readonly uncertainCount: number;
  readonly pendingFeedbacks: readonly PersistedFeedbackItem[];
  readonly pendingQuestions: readonly SecretaryQuestionSummary[];
  readonly unacknowledgedDeliveries: readonly SecretaryUserDelivery[];
  readonly uncertainWorkers: readonly SecretaryWorkerSummary[];
}

export interface SecretaryFollowUpDependencyStatus {
  readonly kind: 'work' | 'follow_up';
  readonly sourceId: string;
  readonly satisfied: boolean;
  readonly terminalFailure: boolean;
  readonly reasonCode: string;
  readonly reason: string;
  readonly requirementVersion?: number;
  readonly stageVersion?: number;
  readonly executionId?: string;
}

export interface SecretaryFollowUpSummary extends PersistedFollowUpRecord {
  readonly dependencyStatuses: readonly SecretaryFollowUpDependencyStatus[];
}

export interface ListFollowUpsOptions {
  readonly status?: SecretaryFollowUpStatus;
  readonly includeTerminal?: boolean;
  readonly limit?: number;
}

export interface CancelFollowUpOptions {
  readonly followUpId: string;
  readonly reason?: string;
  readonly expectedVersion?: number;
}

export interface CancelFollowUpResult {
  readonly followUpId: string;
  readonly version: number;
  readonly status: 'cancelled';
  readonly alreadyCancelled: boolean;
  readonly stoppedExecution: boolean;
  readonly withdrawnDeliveryIds: readonly string[];
  readonly cancelledAt: string;
}

export interface SecretaryApp {
  readonly dataDir: string;
  readonly secretarySessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly isClosed: boolean;
  readonly memory: SecretaryMemoryHandle;

  listSkills(): readonly SecretarySkillSummary[];
  send(input: string, options?: RuntimeSendOptions): Promise<RuntimeSendResult>;
  deliver(input: string, options?: RuntimeSendOptions): Promise<RuntimeDeliveryReceipt>;
  getMainSessionSummary(): Promise<PersistedSessionSummary>;
  compactMainSession(options?: EngineCompactOptions): Promise<EngineCompactResult>;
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
  pauseWork(options: PauseWorkOptions): Promise<PauseWorkResult>;
  resumeWork(options: ResumeWorkOptions): Promise<ResumeWorkResult>;
  cancelWork(options: CancelWorkOptions): Promise<CancelWorkResult>;
  withdrawWorkDelivery(sessionId: string, deliveryId: string): Promise<WithdrawWorkDeliveryResult>;
  setWorkFocus(sessionId: string | null): Promise<SetWorkFocusResult>;
  subscribe(listener: SecretaryUserDeliveryListener): () => void;
  listUserDeliveries(
    options?: ListUserDeliveriesOptions
  ): Promise<readonly SecretaryUserDelivery[]>;
  acknowledgeUserDelivery(userDeliveryId: string): Promise<SecretaryUserDelivery>;
  replayUnacknowledgedDeliveries(): Promise<readonly SecretaryUserDelivery[]>;
  listPendingQuestions(
    options?: ListPendingQuestionsOptions
  ): Promise<readonly SecretaryQuestionSummary[]>;
  getQuestion(questionId: string): Promise<SecretaryQuestionSummary | undefined>;
  answerQuestion(options: AnswerQuestionOptions): Promise<AnswerQuestionResult>;
  getFeedbackOverview(): Promise<SecretaryFeedbackOverview>;
  triggerBackgroundProcessing(): Promise<boolean>;
  listFollowUps(options?: ListFollowUpsOptions): Promise<readonly SecretaryFollowUpSummary[]>;
  getFollowUp(followUpId: string): Promise<SecretaryFollowUpSummary | undefined>;
  cancelFollowUp(options: CancelFollowUpOptions): Promise<CancelFollowUpResult>;
  readFollowUpReviewProcess(
    followUpId: string,
    options?: ReadWorkProcessOptions
  ): Promise<SecretaryWorkProcessView | undefined>;
  close(): Promise<SecretaryCloseResult>;
}
