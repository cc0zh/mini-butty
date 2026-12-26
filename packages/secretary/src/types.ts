import type {
  EngineCompactionConfig,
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
  SessionGoal,
  SessionQueueConfig,
} from '@mini-butty/runtime';

export type SecretaryToolName =
  | 'delegate_work'
  | 'list_works'
  | 'get_work_status'
  | 'read_work_result'
  | 'continue_work'
  | 'stop_worker_execution';

export type SecretaryStageSettlementStatus =
  'pending' | 'settled' | 'cancelled_pre_exec' | 'interrupted' | 'unsettled_unknown';

export type SecretaryVerificationStatus =
  | 'available_goal_result'
  | 'available_assistant_output'
  | 'pending'
  | 'aborted'
  | 'failed'
  | 'interrupted'
  | 'unsettled_unknown'
  | 'cancelled_pre_exec'
  | 'unverified_no_result'
  | 'not_dispatched';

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

export interface SecretaryApp {
  readonly dataDir: string;
  readonly secretarySessionId: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly isClosed: boolean;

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
