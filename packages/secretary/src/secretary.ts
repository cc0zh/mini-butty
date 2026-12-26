import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type {
  EngineCompactOptions,
  EngineCompactResult,
  EngineEvent,
  HostToolInput,
  HostToolRegistration,
  MagpieConfig,
  ToolExecutionPolicyContext,
  ToolPolicyDecision,
  TransientContextItem,
} from '@mini-butty/engine';
import {
  createSessionRuntime,
  type PersistedSessionSummary,
  type RuntimeDeliveryReceipt,
  type RuntimeEvent,
  type RuntimeEventCallback,
  type RuntimeRunOrigin,
  type RuntimeSendOptions,
  type RuntimeSendResult,
  type RuntimeSession,
  type RuntimeStopExecutionResult,
  type RuntimeToolContext,
  type RuntimeTransientContextResolveContext,
  type RuntimeWithdrawResult,
  type SessionGoal,
  type SessionRuntime,
} from '@mini-butty/runtime';
import { SecretaryError } from './errors.js';
import {
  buildBackgroundWakeupTransientContext,
  buildDeliverySourceRefFromFeedback,
  buildQuestionFeedbackDedupeKey,
  buildReportFeedbackDedupeKey,
  buildUserDeliveryWithLiveVerification,
  deriveTriggerOutcomeFromStage,
  type ResolvedProactiveFeedbackConfig,
  reconcileFeedbackAndQuestionsOnOpen,
  resolveProactiveFeedbackConfig,
  shouldSuppressOrdinaryReportFeedback,
  summarizeStageVerificationForFeedback,
  validateFeedbackForCurrentStore,
} from './feedback.js';
import {
  createFollowUpTools,
  createSubmitReviewVerdictTool,
  type FollowUpHostAdapter,
  FollowUpManager,
  type FollowUpToolCoordinator,
  type ResolvedFollowUpConfig,
  reconcileFollowUpsOnOpen,
  resolveFollowUpConfig,
  type TurnObservedFollowUpSnapshot,
  toTurnObservedFollowUpSnapshot,
} from './followUps.js';
import { deepFreezeClone, toNoteSummary } from './memory/shared.js';
import { MemoryStore, type ResolvedMemoryConfig, resolveMemoryConfig } from './memory/store.js';
import {
  createSecretaryMemoryTools,
  type MemoryToolCoordinator,
  type MemoryToolReadParams,
  type MemoryToolSearchOutcome,
  type MemoryToolSearchParams,
  type MemoryToolWriteOutcome,
  type MemoryToolWriteParams,
} from './memory/tools.js';
import {
  MAX_MEMORY_EVIDENCE_REFS,
  type MemoryCreateInput,
  type MemoryEditPatch,
  type MemoryEvidenceRef,
  type MemoryForgetInput,
  type MemoryReadResult,
  type MemoryUpdateInput,
  type MemoryUserWriteApprovalRequest,
  type MemoryWriteAuthority,
  type SecretaryMemoryHandle,
} from './memory/types.js';
import {
  buildSecretaryHostPrompt,
  buildWorkerRuntimeHostOptions,
  SECRETARY_M45_TOOL_NAMES,
  SECRETARY_MEMORY_TOOL_NAMES,
  SECRETARY_SKILL_TOOL_NAMES,
  SECRETARY_TOOL_NAMES,
} from './prompts.js';
import {
  buildBoundedPendingQuestionsContext,
  createListQuestionsTool,
  createSessionAnswerTool,
  createSharedAskUserTool,
  createSilenceTurnTool,
  evaluateQuestionActionability,
  type QuestionToolCoordinator,
  type ResolvedQuestionRoutingConfig,
  resolveQuestionRoutingConfig,
} from './questions.js';
import {
  buildStageFromBuffer,
  getCurrentStage,
  mergeStageWithBuffer,
  mergeToolFailures,
  type PendingDeliveryBuffer,
  reconcilePendingStagesOnOpen,
  resolveWorkResult,
} from './reconcile.js';
import {
  appendBoundedRequirementHistory,
  assertWorkerVersionAndTurnObservation,
  buildResumeDispatchBrief,
  buildRetryDispatchBrief,
  buildRevisionDispatchBrief,
  computeAppendedRequirement,
  computeReplacedRequirement,
  deriveVerificationStatus,
  getStageRequirementVersion,
  getWorkerEffectiveRequirement,
  getWorkerLifecycleStatus,
  getWorkerOriginalRequirement,
  getWorkerOriginalUserRequest,
  getWorkerRequirementHistory,
  getWorkerRequirementVersion,
  getWorkerStageInvalidation,
  type TurnObservedWorkerSnapshot,
  toTurnObservedSnapshot,
} from './requirements.js';
import {
  buildBoundedSkillsCatalogContext,
  createSecretarySkillTools,
  type ResolvedSkillsConfig,
  readSkillSegment,
  resolveSkillsConfig,
  type SkillReadToolParams,
  type SkillToolCoordinator,
} from './skills.js';
import {
  acquireSecretaryLock,
  appendBoundedFeedback,
  appendBoundedQuestion,
  appendBoundedStage,
  appendBoundedUserDelivery,
  isPlainObject,
  SECRETARY_RUNTIME_SUBDIR,
  type SecretaryLockHandle,
  SerializedSecretaryStore,
  validateSafeId,
  validateSecretaryDataDir,
  validateWorkspacePath,
  workspacesEqual,
} from './storage.js';
import {
  type ContinueWorkToolParams,
  type ContinueWorkToolResult,
  createSecretaryTools,
  type DelegateWorkToolParams,
  type DelegateWorkToolResult,
  type ListWorksToolParams,
  type ListWorksToolResult,
  type RetryWorkToolParams,
  type RetryWorkToolResult,
  type ReviseWorkToolParams,
  type ReviseWorkToolResult,
  type SecretaryToolCoordinator,
} from './tools.js';
import type {
  AnswerQuestionOptions,
  AnswerQuestionResult,
  CancelFollowUpOptions,
  CancelFollowUpResult,
  CancelWorkOptions,
  CancelWorkResult,
  CreateSecretaryAppOptions,
  ListFollowUpsOptions,
  ListPendingQuestionsOptions,
  ListUserDeliveriesOptions,
  OpenSecretaryAppOptions,
  PauseWorkOptions,
  PauseWorkResult,
  PersistedFeedbackItem,
  PersistedManagedWorkerRecord,
  PersistedQuestionRecord,
  PersistedRequirementRevision,
  PersistedUserDeliveryRecord,
  PersistedWorkerStageRecord,
  ReadWorkProcessOptions,
  ReadWorkResultOptions,
  ResumeWorkOptions,
  ResumeWorkResult,
  SecretaryApp,
  SecretaryAppOptionsBase,
  SecretaryCloseResult,
  SecretaryFeedbackOverview,
  SecretaryFollowUpSummary,
  SecretaryQuestionSummary,
  SecretarySkillReadResult,
  SecretarySkillSummary,
  SecretaryToolFailureSummary,
  SecretaryUserDelivery,
  SecretaryUserDeliveryListener,
  SecretaryUserDeliverySourceRef,
  SecretaryWorkDetail,
  SecretaryWorkerSummary,
  SecretaryWorkOverview,
  SecretaryWorkProcessView,
  SecretaryWorkResultView,
  SetWorkFocusResult,
  WithdrawWorkDeliveryResult,
  WorkerCapabilityProfile,
  WorkerProfileRegistry,
} from './types.js';
import { buildBoundedWorkIndexWithIncluded, sortWorkerSummaries } from './workIndex.js';

const BACKGROUND_FORBIDDEN_TOOLS = new Set<string>([
  'delegate_work',
  'continue_work',
  'revise_work',
  'retry_work',
  'pause_work',
  'resume_work',
  'cancel_work',
  'withdraw_work_delivery',
  'stop_worker_execution',
  'set_work_focus',
  'follow_up_create',
  'follow_up_update',
  'follow_up_cancel',
  ...SECRETARY_MEMORY_TOOL_NAMES,
  ...SECRETARY_SKILL_TOOL_NAMES,
]);

const SECRETARY_MEMORY_TOOL_SET = new Set<string>(SECRETARY_MEMORY_TOOL_NAMES);
const SECRETARY_SKILL_TOOL_SET = new Set<string>(SECRETARY_SKILL_TOOL_NAMES);

interface ActiveBackgroundTurn {
  readonly executionId?: string;
  readonly deliveryId: string;
  readonly runId: string;
  readonly observedWorkers: Map<string, TurnObservedWorkerSnapshot>;
  readonly observedFollowUps: Map<string, TurnObservedFollowUpSnapshot>;
  readonly batchFeedbackIds: string[];
  readonly askedQuestionIds: string[];
  readonly answeredQuestionIds: string[];
  silenced: boolean;
}

interface DelegationOrderSlot {
  readonly orderIndex: number;
  readonly toolCallId?: string;
  settled: boolean;
  readonly done: Promise<void>;
  resolveDone: () => void;
}

interface ActiveMainTurn {
  readonly deliveryId: string;
  readonly executionId?: string;
  readonly runId: string;
  readonly originalUserRequest: string;
  readonly observedWorkers: Map<string, TurnObservedWorkerSnapshot>;
  readonly observedFollowUps: Map<string, TurnObservedFollowUpSnapshot>;
  readonly delegatedSessionIds: string[];
  readonly delegationSlots: DelegationOrderSlot[];
  readonly delegationSlotByToolCallId: Map<string, DelegationOrderSlot>;
  hadExplicitFocusBeforeTurn: boolean;
  focusUpdatedByTurn: boolean;
  seenMemoryStoreVersion?: number | undefined;
  readonly seenMemoryNotes: Map<string, number>;
  stagedMemoryStoreVersion?: number | undefined;
  readonly stagedMemoryNotes: Map<string, number>;
  sawUntrustedWorkerContent: boolean;
  readonly activeMemoryApprovalControllers: Set<AbortController>;
}

function validateWorkerProfiles(raw: unknown): WorkerProfileRegistry {
  if (!isPlainObject(raw)) {
    throw new SecretaryError('INVALID_CONFIG', 'workerProfiles must be a non-null plain object.');
  }
  const validated: Record<string, WorkerCapabilityProfile> = {};
  for (const [key, profile] of Object.entries(raw)) {
    const safeRef = validateSafeId('capabilityProfileRef', key);
    if (!isPlainObject(profile) || typeof profile.buildSessionCapabilities !== 'function') {
      throw new SecretaryError(
        'INVALID_CONFIG',
        `workerProfiles["${safeRef}"] must define a buildSessionCapabilities(context) function.`
      );
    }
    validated[safeRef] = profile as unknown as WorkerCapabilityProfile;
  }
  return Object.freeze(validated);
}

function collectConfiguredSecrets(params: {
  readonly magpie: MagpieConfig;
  readonly workerMagpie?: MagpieConfig;
  readonly workerProfiles: WorkerProfileRegistry;
  readonly projectId: string;
  readonly workspace: string;
}): string[] {
  const secrets = new Set<string>();
  const addSecret = (val: string | undefined) => {
    if (typeof val === 'string' && val.length >= 5) {
      secrets.add(val);
    }
  };
  addSecret(params.magpie.apiKey);
  addSecret(params.workerMagpie?.apiKey);
  for (const profile of Object.values(params.workerProfiles)) {
    try {
      const caps = profile.buildSessionCapabilities({
        projectId: params.projectId,
        workspace: params.workspace,
        sessionId: 'secret-inspect',
        mode: 'open',
      });
      if (caps.credentials) {
        for (const val of caps.credentials.getSecretValues()) {
          addSecret(val);
        }
      }
      if (caps.redaction?.secretValues) {
        const vals =
          typeof caps.redaction.secretValues === 'function'
            ? caps.redaction.secretValues()
            : caps.redaction.secretValues;
        for (const val of vals) {
          addSecret(val);
        }
      }
    } catch {
      // Ignore profile inspection errors here; worker authorization enforces profile validity separately.
    }
  }
  return [...secrets];
}

function validateBaseOptions(options: SecretaryAppOptionsBase): {
  readonly dataDir: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly workerProfiles: WorkerProfileRegistry;
  readonly defaultWorkerProfileRef?: string;
  readonly proactiveConfig: ResolvedProactiveFeedbackConfig;
  readonly questionConfig: ResolvedQuestionRoutingConfig;
  readonly followUpsConfig: ResolvedFollowUpConfig;
  readonly memoryConfig: ResolvedMemoryConfig;
  readonly skillsConfig: ResolvedSkillsConfig;
} {
  if (!isPlainObject(options)) {
    throw new SecretaryError('INVALID_CONFIG', 'Secretary app options object is required.');
  }
  const dataDir = validateSecretaryDataDir(options.dataDir);
  if (!isPlainObject(options.project)) {
    throw new SecretaryError('INVALID_CONFIG', 'project context is required.');
  }
  const projectId = validateSafeId('projectId', options.project.projectId);
  const workspace = validateWorkspacePath(options.project.workspace);
  if (!isPlainObject(options.magpie)) {
    throw new SecretaryError('INVALID_CONFIG', 'magpie configuration is required.');
  }
  const workerProfiles = validateWorkerProfiles(options.workerProfiles);
  let defaultWorkerProfileRef: string | undefined;
  if (options.defaultWorkerProfileRef !== undefined) {
    defaultWorkerProfileRef = validateSafeId(
      'capabilityProfileRef',
      options.defaultWorkerProfileRef
    );
    if (!Object.hasOwn(workerProfiles, defaultWorkerProfileRef)) {
      throw new SecretaryError(
        'INVALID_CONFIG',
        `defaultWorkerProfileRef "${defaultWorkerProfileRef}" is not present in workerProfiles.`
      );
    }
  }
  if (options.onUserDelivery !== undefined && typeof options.onUserDelivery !== 'function') {
    throw new SecretaryError('INVALID_CONFIG', 'onUserDelivery must be a function when provided.');
  }
  const proactiveConfig = resolveProactiveFeedbackConfig(options.proactiveFeedback);
  const questionConfig = resolveQuestionRoutingConfig(options.questionRouting);
  const followUpsConfig = resolveFollowUpConfig(options.followUps);
  const memoryConfig = resolveMemoryConfig(options.memory);
  const secrets = collectConfiguredSecrets({
    magpie: options.magpie,
    ...(options.workerMagpie !== undefined ? { workerMagpie: options.workerMagpie } : {}),
    workerProfiles,
    projectId,
    workspace,
  });
  const skillsConfig = resolveSkillsConfig(options.skills, secrets);
  return {
    dataDir,
    projectId,
    workspace,
    workerProfiles,
    proactiveConfig,
    questionConfig,
    followUpsConfig,
    memoryConfig,
    skillsConfig,
    ...(defaultWorkerProfileRef !== undefined ? { defaultWorkerProfileRef } : {}),
  };
}

function isTerminalGoal(status: SessionGoal['status']): boolean {
  return status === 'completed' || status === 'cancelled';
}

function collectWorkerKnownDeliveryIds(worker: PersistedManagedWorkerRecord): string[] {
  const ids = new Set<string>();
  for (const stage of worker.stages) {
    ids.add(stage.deliveryId);
    if (stage.latestDeliveryId) {
      ids.add(stage.latestDeliveryId);
    }
  }
  return [...ids];
}

function hasUntrustedWorkerResultPayload(result: SecretaryWorkResultView): boolean {
  return result.messages.length > 0 || result.goalResult !== undefined;
}

function hasUntrustedQuestionPayload(items: readonly SecretaryQuestionSummary[]): boolean {
  return items.some(
    (q) =>
      q.askerRole === 'worker' &&
      (q.question.trim().length > 0 ||
        (q.context !== undefined && q.context.trim().length > 0) ||
        (q.options !== undefined && q.options.length > 0))
  );
}

function hasUntrustedFollowUpPayload(items: readonly SecretaryFollowUpSummary[]): boolean {
  return items.some((fu) => {
    if (fu.reviewState?.pendingVerdict !== undefined) {
      return true;
    }
    if (
      fu.reviewState?.attempts.some(
        (a) =>
          a.verdict !== undefined &&
          ((a.summary?.trim().length ?? 0) > 0 || (a.issues?.length ?? 0) > 0)
      )
    ) {
      return true;
    }
    if (
      (fu.blockedReasonCode === 'review_blocked' || fu.blockedReasonCode === 'review_exhausted') &&
      (fu.blockedReason?.trim().length ?? 0) > 0
    ) {
      return true;
    }
    return fu.dependencyStatuses.some(
      (dep) =>
        dep.kind === 'follow_up' &&
        (dep.reasonCode === 'review_blocked' || dep.reasonCode === 'review_exhausted') &&
        dep.reason.trim().length > 0
    );
  });
}

class SecretaryAppImpl implements SecretaryApp {
  readonly #dataDir: string;
  readonly #projectId: string;
  readonly #workspace: string;
  readonly #secretarySessionId: string;
  readonly #lock: SecretaryLockHandle;
  readonly #store: SerializedSecretaryStore;
  readonly #runtime: SessionRuntime;
  readonly #options: SecretaryAppOptionsBase;
  readonly #workerProfiles: WorkerProfileRegistry;
  readonly #defaultWorkerProfileRef?: string;
  readonly #proactiveConfig: ResolvedProactiveFeedbackConfig;
  readonly #questionConfig: ResolvedQuestionRoutingConfig;
  readonly #followUpsConfig: ResolvedFollowUpConfig;
  readonly #followUpManager: FollowUpManager;
  readonly #memoryConfig: ResolvedMemoryConfig;
  readonly #memoryStore: MemoryStore;
  readonly #memoryHandle: SecretaryMemoryHandle;
  readonly #skillsConfig: ResolvedSkillsConfig;
  readonly #pendingMemoryApprovals = new Set<AbortController>();

  #mainSession: RuntimeSession;
  readonly #openWorkers = new Map<string, RuntimeSession>();
  readonly #openingWorkers = new Map<string, Promise<RuntimeSession>>();
  readonly #workerOpLocks = new Map<string, Promise<void>>();

  readonly #trustedMainTurns = new Map<string, string>();
  #activeMainTurn: ActiveMainTurn | undefined;
  #activeBackgroundTurn: ActiveBackgroundTurn | undefined;
  #activeMainOrigin: RuntimeRunOrigin | undefined;

  readonly #pendingDeliveries = new Map<string, PendingDeliveryBuffer>();
  readonly #executionToDelivery = new Map<string, string>();
  readonly #pendingAutoContinuation = new Map<
    string,
    {
      readonly stageDeliveryId: string;
      readonly goalId: string;
      readonly goalRevision: number;
    }
  >();
  readonly #continuationToStageDelivery = new Map<string, string>();
  readonly #pendingResultPromises = new Set<Promise<void>>();
  readonly #enqueuedFeedbackKeys = new Set<string>();
  readonly #silencedExecutions = new Map<string, string>();
  readonly #userDeliveryListeners = new Set<SecretaryUserDeliveryListener>();
  #wakeupTimer: ReturnType<typeof setImmediate> | undefined;
  #backgroundDispatchInFlight = false;
  #consecutiveBackgroundFailures = 0;
  readonly #unreconciledStageErrors = new Map<
    string,
    { readonly deliveryId: string; readonly stageVersion: number; readonly reason: string }
  >();

  readonly #unsubscribe: () => void;
  #closed = false;
  #closePromise: Promise<SecretaryCloseResult> | undefined;

  constructor(params: {
    readonly dataDir: string;
    readonly projectId: string;
    readonly workspace: string;
    readonly secretarySessionId: string;
    readonly lock: SecretaryLockHandle;
    readonly store: SerializedSecretaryStore;
    readonly runtime: SessionRuntime;
    readonly mainSession: RuntimeSession;
    readonly options: SecretaryAppOptionsBase;
    readonly workerProfiles: WorkerProfileRegistry;
    readonly defaultWorkerProfileRef?: string;
    readonly proactiveConfig: ResolvedProactiveFeedbackConfig;
    readonly questionConfig: ResolvedQuestionRoutingConfig;
    readonly followUpsConfig: ResolvedFollowUpConfig;
    readonly memoryConfig: ResolvedMemoryConfig;
    readonly memoryStore: MemoryStore;
    readonly skillsConfig: ResolvedSkillsConfig;
    readonly subscribeFirst: (handler: (event: RuntimeEvent) => void) => () => void;
  }) {
    this.#dataDir = params.dataDir;
    this.#projectId = params.projectId;
    this.#workspace = params.workspace;
    this.#secretarySessionId = params.secretarySessionId;
    this.#lock = params.lock;
    this.#store = params.store;
    this.#runtime = params.runtime;
    this.#mainSession = params.mainSession;
    this.#options = params.options;
    this.#workerProfiles = params.workerProfiles;
    this.#proactiveConfig = params.proactiveConfig;
    this.#questionConfig = params.questionConfig;
    this.#followUpsConfig = params.followUpsConfig;
    if (params.options.onUserDelivery) {
      this.#userDeliveryListeners.add(params.options.onUserDelivery);
    }
    if (params.defaultWorkerProfileRef !== undefined) {
      this.#defaultWorkerProfileRef = params.defaultWorkerProfileRef;
    }
    this.#followUpManager = new FollowUpManager(
      this.#createFollowUpHostAdapter(),
      this.#followUpsConfig
    );
    this.#memoryConfig = params.memoryConfig;
    this.#memoryStore = params.memoryStore;
    this.#memoryHandle = params.memoryStore.createHostHandle();
    this.#skillsConfig = params.skillsConfig;
    this.#unsubscribe = params.subscribeFirst((event) => this.#onRuntimeEvent(event));
  }

  onAppInitialized(): void {
    this.#followUpManager.scheduleEvaluation();
    this.#maybeScheduleBackgroundWakeup();
  }

  #createFollowUpHostAdapter(): FollowUpHostAdapter {
    return {
      projectId: this.#projectId,
      workspace: this.#workspace,
      store: this.#store,
      runtime: this.#runtime,
      workerProfiles: this.#workerProfiles,
      ...(this.#defaultWorkerProfileRef !== undefined
        ? { defaultWorkerProfileRef: this.#defaultWorkerProfileRef }
        : {}),
      proactiveEnabled: this.#proactiveConfig.enabled,
      isClosed: () => this.#closed,
      isBackgroundTurn: () => this.#activeMainOrigin === 'host_background',
      getActiveUserRequest: () => this.#getActiveOriginalUserRequest(),
      getObservedFollowUpsMap: () =>
        this.#activeMainTurn?.observedFollowUps ?? this.#activeBackgroundTurn?.observedFollowUps,
      recordObservedFollowUps: (items) => {
        const targetMap =
          this.#activeMainTurn?.observedFollowUps ?? this.#activeBackgroundTurn?.observedFollowUps;
        if (!targetMap) return;
        for (const item of items) {
          targetMap.set(item.followUpId, toTurnObservedFollowUpSnapshot(item));
        }
      },
      requireOwnedWorker: (sid) => this.#requireOwnedWorker(sid),
      ensureWorkerLoaded: (w) => this.#ensureWorkerLoaded(w),
      withWorkerLock: (sid, fn) => this.#withWorkerLock(sid, fn),
      resolveWorkResult: (w, opts) => this.#resolveWorkResult(w, opts),
      isAutoContinuationPending: (sid) => this.#pendingAutoContinuation.has(sid),
      clearAutoContinuationPending: (sid) => {
        this.#pendingAutoContinuation.delete(sid);
      },
      trackWorkerDeliveryReceipt: (sid, receipt) => this.#trackDeliveryReceipt(sid, receipt),
      createAndRegisterWorkerSession: async (p) => {
        const profile = this.#assertProfileAuthorized(p.profileRef);
        const enableAskUser =
          this.#questionConfig.enabled &&
          this.#questionConfig.enableForWorkers &&
          profile.allowAskUser !== false;
        const hostOpts = buildWorkerRuntimeHostOptions({
          profileRef: p.profileRef,
          profile,
          context: {
            projectId: this.#projectId,
            workspace: this.#workspace,
            sessionId: p.workerSessionId,
            mode: 'create',
          },
          magpie: this.#options.workerMagpie ?? this.#options.magpie,
          ...(enableAskUser
            ? { askUserToolFactory: this.#createWorkerAskUserFactory(p.workerSessionId) }
            : {}),
        });
        const session = await this.#runtime.createSession({
          sessionId: p.workerSessionId,
          project: { projectId: this.#projectId, workspace: this.#workspace },
          ...hostOpts,
        });
        this.#openWorkers.set(p.workerSessionId, session);
        if (p.useGoal) {
          const goal = await this.#runtime.createGoal({
            projectId: this.#projectId,
            sessionId: p.workerSessionId,
            workspace: this.#workspace,
            text: p.goalText ?? 'Complete follow-up task',
          });
          return { session, goalId: goal.goalId };
        }
        return { session };
      },
      deliverWorkerBrief: async (p) => {
        this.#getOrCreatePendingBuffer(p.sessionId, p.deliveryId);
        try {
          return await p.workerSession.deliver(p.brief, { deliveryId: p.deliveryId });
        } catch (err) {
          this.#pendingDeliveries.delete(p.deliveryId);
          throw err;
        }
      },
      createReviewerSession: async (p) => {
        const profile = this.#assertProfileAuthorized(p.profileRef);
        const hostOpts = buildWorkerRuntimeHostOptions({
          profileRef: p.profileRef,
          profile,
          context: {
            projectId: this.#projectId,
            workspace: this.#workspace,
            sessionId: p.reviewerSessionId,
            mode: 'create',
          },
          magpie: this.#options.workerMagpie ?? this.#options.magpie,
          reviewerVerdictToolFactory: (toolCtx, getSecretValues) =>
            createSubmitReviewVerdictTool({
              followUpId: p.followUpId,
              reviewerSessionId: p.reviewerSessionId,
              expectedCandidateId: p.candidateId,
              expectedCandidateFingerprint: p.candidateFingerprint,
              toolContext: toolCtx,
              onRecordVerdict: (verdict) => this.#followUpManager.recordReviewerVerdict(verdict),
              ...(getSecretValues !== undefined ? { getSecretValues } : {}),
            }),
        });
        return this.#runtime.createSession({
          sessionId: p.reviewerSessionId,
          project: { projectId: this.#projectId, workspace: this.#workspace },
          ...hostOpts,
        });
      },
      getProfileSecretValues: (profileRef) => {
        const profile = this.#workerProfiles[profileRef];
        if (!profile) return [];
        const caps = profile.buildSessionCapabilities({
          projectId: this.#projectId,
          workspace: this.#workspace,
          sessionId: 'secret-inspect',
          mode: 'open',
        });
        const out = new Set<string>();
        if (caps.credentials) {
          for (const v of caps.credentials.getSecretValues()) out.add(v);
        }
        if (caps.redaction?.secretValues) {
          const vals =
            typeof caps.redaction.secretValues === 'function'
              ? caps.redaction.secretValues()
              : caps.redaction.secretValues;
          for (const v of vals) out.add(v);
        }
        return out;
      },
      scheduleBackgroundWakeup: () => this.#maybeScheduleBackgroundWakeup(),
    };
  }

  createFollowUpCoordinator(): FollowUpToolCoordinator {
    const base = this.#followUpManager.createToolCoordinator();
    return {
      createFollowUp: async (params) => {
        const res = await base.createFollowUp(params);
        this.#markUntrustedExternalContentIfForeground(hasUntrustedFollowUpPayload([res]));
        return res;
      },
      updateFollowUp: async (params) => {
        const res = await base.updateFollowUp(params);
        this.#markUntrustedExternalContentIfForeground(hasUntrustedFollowUpPayload([res]));
        return res;
      },
      cancelFollowUp: (options) => base.cancelFollowUp(options),
      listFollowUps: async (options) => {
        const res = await base.listFollowUps(options);
        this.#markUntrustedExternalContentIfForeground(hasUntrustedFollowUpPayload(res.items));
        return res;
      },
    };
  }

  get dataDir(): string {
    return this.#dataDir;
  }

  get secretarySessionId(): string {
    return this.#secretarySessionId;
  }

  get projectId(): string {
    return this.#projectId;
  }

  get workspace(): string {
    return this.#workspace;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  get memory(): SecretaryMemoryHandle {
    return this.#memoryHandle;
  }

  listSkills(): readonly SecretarySkillSummary[] {
    this.#assertOpen();
    return this.#skillsConfig.summaries;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new SecretaryError('SECRETARY_CLOSED', 'SecretaryApp has been closed.');
    }
  }

  async #withWorkerLock<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#workerOpLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => gate,
      () => gate
    );
    this.#workerOpLocks.set(sessionId, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.#workerOpLocks.get(sessionId) === tail) {
        this.#workerOpLocks.delete(sessionId);
      }
    }
  }

  #getOrCreatePendingBuffer(sessionId: string, deliveryId: string): PendingDeliveryBuffer {
    let buffer = this.#pendingDeliveries.get(deliveryId);
    if (!buffer) {
      buffer = {
        sessionId,
        deliveryId,
        settlement: 'pending',
        assistantEntryIds: [],
        toolFailures: [],
      };
      this.#pendingDeliveries.set(deliveryId, buffer);
    }
    return buffer;
  }

  #findStageDeliveryIdByExecutionId(sessionId: string, executionId: string): string | undefined {
    const mapped = this.#executionToDelivery.get(executionId);
    if (mapped) {
      return mapped;
    }
    const worker = this.#store.getSnapshot().workers[sessionId];
    if (!worker) {
      return undefined;
    }
    const stage = worker.stages.find((s) => s.executionId === executionId);
    return stage?.deliveryId;
  }

  #invalidateWorkerOpenItemsInDraft(
    draft: {
      pendingFeedbacks?: PersistedFeedbackItem[];
      questions?: PersistedQuestionRecord[];
    },
    sessionId: string,
    reason: string,
    now: string
  ): void {
    if (draft.pendingFeedbacks) {
      draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) => {
        if (fb.sourceSessionId === sessionId && fb.status === 'pending') {
          return {
            ...fb,
            status: 'superseded' as const,
            invalidationReason: reason,
            updatedAt: now,
            resolvedAt: now,
          };
        }
        return fb;
      });
    }
    if (draft.questions) {
      draft.questions = draft.questions.map((q) => {
        const matchesWorker =
          (q.askerRole === 'worker' && q.sourceSessionId === sessionId) ||
          (q.askerRole === 'secretary' && q.targetSessionId === sessionId);
        if (
          matchesWorker &&
          (q.status === 'pending_secretary' ||
            q.status === 'escalated_to_user' ||
            q.status === 'pending_user')
        ) {
          return {
            ...q,
            status: 'superseded' as const,
            invalidationReason: reason,
            updatedAt: now,
          };
        }
        return q;
      });
    }
  }

  #emitUserDelivery(record: PersistedUserDeliveryRecord): boolean {
    const view = buildUserDeliveryWithLiveVerification(record, this.#store.getSnapshot());
    let presented = false;
    for (const listener of [...this.#userDeliveryListeners]) {
      try {
        const res = listener(view);
        if (res && typeof (res as PromiseLike<void>).then === 'function') {
          void (res as Promise<void>).catch(() => undefined);
        }
        presented = true;
      } catch {
        // Isolate subscriber throw from host execution and sibling subscribers.
      }
    }
    return presented;
  }

  #maybeScheduleBackgroundWakeup(): void {
    if (
      this.#closed ||
      !this.#proactiveConfig.enabled ||
      this.#wakeupTimer !== undefined ||
      this.#backgroundDispatchInFlight ||
      this.#consecutiveBackgroundFailures >= this.#proactiveConfig.maxBackgroundRetries
    ) {
      return;
    }
    if (
      this.#mainSession.isUnloaded ||
      this.#mainSession.status !== 'idle' ||
      this.#mainSession.isBusy ||
      this.#mainSession.queueLength > 0
    ) {
      return;
    }
    const snap = this.#store.getSnapshot();
    const hasPending = (snap.pendingFeedbacks ?? []).some((fb) => fb.status === 'pending');
    if (!hasPending) {
      return;
    }

    this.#wakeupTimer = setImmediate(() => {
      this.#wakeupTimer = undefined;
      void this.#runScheduledBackgroundWakeup();
    });
  }

  async #runScheduledBackgroundWakeup(): Promise<void> {
    if (
      this.#closed ||
      !this.#proactiveConfig.enabled ||
      this.#backgroundDispatchInFlight ||
      this.#consecutiveBackgroundFailures >= this.#proactiveConfig.maxBackgroundRetries
    ) {
      return;
    }
    if (
      this.#mainSession.isUnloaded ||
      this.#mainSession.status !== 'idle' ||
      this.#mainSession.isBusy ||
      this.#mainSession.queueLength > 0
    ) {
      return;
    }

    this.#backgroundDispatchInFlight = true;
    try {
      const mainSummary = await this.getMainSessionSummary().catch(() => undefined);
      if (
        mainSummary?.status !== 'idle' ||
        mainSummary.isBusy ||
        mainSummary.queueLength > 0 ||
        this.#closed
      ) {
        return;
      }

      // Re-validate pending feedbacks and prune any superseded ones before waking the LLM.
      let validPendingCount = 0;
      await this.#store.mutate((draft) => {
        if (!draft.pendingFeedbacks || draft.pendingFeedbacks.length === 0) {
          return;
        }
        const now = new Date().toISOString();
        let changed = false;
        draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) => {
          if (fb.status !== 'pending') {
            return fb;
          }
          const check = validateFeedbackForCurrentStore(fb, draft);
          if (!check.valid) {
            changed = true;
            return {
              ...fb,
              status: 'superseded' as const,
              invalidationReason: check.reason,
              updatedAt: now,
              resolvedAt: now,
            };
          }
          validPendingCount += 1;
          return fb;
        });
        if (!changed && validPendingCount === 0) {
          return;
        }
      });

      if (
        validPendingCount === 0 ||
        this.#closed ||
        this.#mainSession.isBusy ||
        this.#mainSession.queueLength > 0 ||
        this.#mainSession.status !== 'idle'
      ) {
        return;
      }

      await this.#mainSession.deliverBackground();
    } catch {
      // Session busy/interrupted/closed — will re-evaluate on next idle/event.
    } finally {
      this.#backgroundDispatchInFlight = false;
    }
  }

  #scheduleReportFeedbackEnqueue(sessionId: string, deliveryId: string): void {
    if (this.#closed || !this.#proactiveConfig.enabled) {
      return;
    }
    const task = (async () => {
      const snap = this.#store.getSnapshot();
      const worker = snap.workers[sessionId];
      if (!worker || getWorkerLifecycleStatus(worker) === 'cancelled') {
        return;
      }
      const stage = getCurrentStage(worker);
      if (!stage || stage.deliveryId !== deliveryId || stage.settlement === 'pending') {
        return;
      }
      const reqVer = getWorkerRequirementVersion(worker);
      if (getStageRequirementVersion(stage) !== reqVer) {
        return;
      }

      if (stage.externalWaitRequested === true && stage.outcome === 'completed') {
        this.#maybeScheduleBackgroundWakeup();
        return;
      }

      if (
        stage.settlement === 'cancelled_pre_exec' &&
        (getWorkerLifecycleStatus(worker) === 'paused' ||
          stage.reasonCode === 'delivery_withdrawn' ||
          stage.reasonCode === 'EXECUTION_STOPPED')
      ) {
        return;
      }
      if (stage.outcome === 'aborted' && stage.reasonCode === 'EXECUTION_STOPPED') {
        return;
      }

      const triggerOutcome = deriveTriggerOutcomeFromStage(worker);
      if (!triggerOutcome || triggerOutcome === 'question') {
        return;
      }
      if (shouldSuppressOrdinaryReportFeedback(snap, worker, stage, triggerOutcome)) {
        return;
      }

      const dedupeKey = buildReportFeedbackDedupeKey({
        sessionId: worker.sessionId,
        requirementVersion: reqVer,
        stageVersion: stage.stageVersion,
        ...(stage.executionId !== undefined ? { executionId: stage.executionId } : {}),
        deliveryId: stage.deliveryId,
      });
      if (this.#enqueuedFeedbackKeys.has(dedupeKey)) {
        return;
      }
      this.#enqueuedFeedbackKeys.add(dedupeKey);

      const resultView = await this.#resolveWorkResult(worker).catch(() => undefined);
      if (this.#closed) {
        return;
      }

      const previewText =
        resultView?.goalResult?.claim.summary ??
        (resultView && resultView.messages.length > 0
          ? resultView.messages.map((m) => m.text).join(' ')
          : resultView?.reason);

      const verificationStatus = resultView?.verificationStatus ?? 'unverified_no_result';
      const now = new Date().toISOString();

      const inserted = await this.#store.mutate((draft) => {
        const latestWorker = draft.workers[sessionId];
        if (!latestWorker || getWorkerLifecycleStatus(latestWorker) === 'cancelled') {
          return false;
        }
        const latestStage = getCurrentStage(latestWorker);
        if (!latestStage || latestStage.stageVersion !== stage.stageVersion) {
          return false;
        }
        if (getWorkerRequirementVersion(latestWorker) !== reqVer) {
          return false;
        }
        if (
          shouldSuppressOrdinaryReportFeedback(draft, latestWorker, latestStage, triggerOutcome)
        ) {
          return false;
        }
        if ((draft.pendingFeedbacks ?? []).some((f) => f.dedupeKey === dedupeKey)) {
          return false;
        }
        const summaryPreview = summarizeStageVerificationForFeedback({
          worker: latestWorker,
          verificationStatus,
          ...(previewText !== undefined ? { previewText } : {}),
        });
        const item: PersistedFeedbackItem = {
          feedbackId: `fb-${randomUUID()}`,
          dedupeKey,
          kind: 'report',
          sourceSessionId: latestWorker.sessionId,
          assignmentSeq: latestWorker.assignmentSeq,
          title: latestWorker.title,
          requirementVersion: reqVer,
          stageVersion: latestStage.stageVersion,
          deliveryId: latestStage.deliveryId,
          ...(latestStage.executionId !== undefined
            ? { executionId: latestStage.executionId }
            : {}),
          triggerOutcome,
          verificationStatus,
          summaryPreview,
          toolFailures: mergeToolFailures([], latestStage.toolFailures),
          status: 'pending',
          attempts: 0,
          createdAt: now,
          updatedAt: now,
        };
        draft.pendingFeedbacks = appendBoundedFeedback(draft.pendingFeedbacks, item);
        return true;
      });

      if (inserted) {
        this.#consecutiveBackgroundFailures = 0;
        this.#maybeScheduleBackgroundWakeup();
      }
    })()
      .catch(() => {
        // Non-fatal; startup reconciliation catches unrecorded stages.
      })
      .finally(() => {
        this.#pendingResultPromises.delete(task);
      });

    this.#pendingResultPromises.add(task);
  }

  #scheduleBackgroundTurnFinalization(
    bgTurn: ActiveBackgroundTurn,
    event: Extract<RuntimeEvent, { type: 'run_settled' }>
  ): void {
    const task = (async () => {
      const execId = event.executionId ?? bgTurn.executionId;
      const now = new Date().toISOString();

      if (event.executed === false) {
        await this.#store.mutate((draft) => {
          if (!draft.pendingFeedbacks) return;
          const batchSet = new Set(bgTurn.batchFeedbackIds);
          draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) => {
            if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
              return fb;
            }
            const copy = { ...fb, status: 'pending' as const, updatedAt: now };
            delete copy.processingExecutionId;
            return copy;
          });
        });
        this.#maybeScheduleBackgroundWakeup();
        return;
      }

      const silencedReason = execId ? this.#silencedExecutions.get(execId) : undefined;
      if (execId) {
        this.#silencedExecutions.delete(execId);
      }
      if (silencedReason !== undefined && bgTurn.askedQuestionIds.length === 0) {
        await this.#store.mutate((draft) => {
          if (!draft.pendingFeedbacks) return;
          const batchSet = new Set(bgTurn.batchFeedbackIds);
          const qById = new Map((draft.questions ?? []).map((q) => [q.questionId, q]));
          draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) => {
            if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
              return fb;
            }
            const q = fb.questionId ? qById.get(fb.questionId) : undefined;
            const resolved = q?.status === 'answered';
            const copy = {
              ...fb,
              status: resolved ? ('resolved_by_secretary' as const) : ('silenced' as const),
              updatedAt: now,
              resolvedAt: now,
            };
            delete copy.processingExecutionId;
            return copy;
          });
        });
        this.#consecutiveBackgroundFailures = 0;
        this.#maybeScheduleBackgroundWakeup();
        return;
      }

      if (event.settled && !event.interrupted && event.outcome === 'completed' && execId) {
        let execText = '';
        const execMsgs = await this.#runtime
          .readExecutionMessages({
            projectId: this.#projectId,
            sessionId: this.#secretarySessionId,
            workspace: this.#workspace,
            executionId: execId,
            ...(event.deliveryId !== undefined ? { deliveryId: event.deliveryId } : {}),
            previewMaxChars: 4_000,
            pageMaxChars: 24_000,
          })
          .catch(() => undefined);
        if (execMsgs?.status === 'resolved' && execMsgs.items.length > 0) {
          execText = execMsgs.items
            .map((m) => m.text)
            .join('\n\n')
            .trim();
        }

        let createdDelivery: PersistedUserDeliveryRecord | undefined;
        let retryNeeded = false;

        await this.#store.mutate((draft) => {
          const batchSet = new Set(bgTurn.batchFeedbackIds);
          const qById = new Map((draft.questions ?? []).map((q) => [q.questionId, q]));
          const validReports: PersistedFeedbackItem[] = [];
          const validEscalated: PersistedFeedbackItem[] = [];
          const answeredBySecIds = new Set<string>();
          const invalidatedInfos: string[] = [];
          const invalidatedSessionIds = new Set<string>();

          for (const fb of draft.pendingFeedbacks ?? []) {
            if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
              continue;
            }
            if (fb.kind === 'question' && fb.questionId) {
              const q = qById.get(fb.questionId);
              if (q?.status === 'answered') {
                answeredBySecIds.add(fb.feedbackId);
                continue;
              }
            }
            const check = validateFeedbackForCurrentStore(fb, draft);
            if (!check.valid) {
              invalidatedInfos.push(`[#${fb.assignmentSeq} ${fb.title}: ${check.reason}]`);
              invalidatedSessionIds.add(fb.sourceSessionId);
              continue;
            }
            if (fb.kind === 'question') {
              validEscalated.push(fb);
            } else {
              validReports.push(fb);
            }
          }

          const askedQs = (draft.questions ?? []).filter(
            (q) => bgTurn.askedQuestionIds.includes(q.questionId) && q.status === 'pending_user'
          );

          const hasUserVisibleItems = validReports.length > 0 || askedQs.length > 0;

          if (!hasUserVisibleItems) {
            // Either all items were answered by secretary directly or became superseded mid-turn.
            draft.pendingFeedbacks = (draft.pendingFeedbacks ?? []).map((fb) => {
              if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
                return fb;
              }
              if (answeredBySecIds.has(fb.feedbackId)) {
                const copy = {
                  ...fb,
                  status: 'resolved_by_secretary' as const,
                  updatedAt: now,
                  resolvedAt: now,
                };
                delete copy.processingExecutionId;
                return copy;
              }
              const check = validateFeedbackForCurrentStore(fb, draft);
              if (!check.valid) {
                const copy = {
                  ...fb,
                  status: 'superseded' as const,
                  invalidationReason: check.reason,
                  updatedAt: now,
                  resolvedAt: now,
                };
                delete copy.processingExecutionId;
                return copy;
              }
              // Otherwise a still-valid question wasn't answered or escalated; keep pending cleanly.
              const nextAttempts = fb.attempts + 1;
              retryNeeded = nextAttempts <= this.#proactiveConfig.maxBackgroundRetries;
              const copy = {
                ...fb,
                attempts: nextAttempts,
                status:
                  nextAttempts > this.#proactiveConfig.maxBackgroundRetries
                    ? ('failed_exhausted' as const)
                    : ('pending' as const),
                updatedAt: now,
              };
              delete copy.processingExecutionId;
              return copy;
            });
            return;
          }

          if (execText.length === 0 && askedQs.length === 0) {
            // Model completed empty turn without silence_turn or ask_user -> keep pending up to retry limit.
            draft.pendingFeedbacks = (draft.pendingFeedbacks ?? []).map((fb) => {
              if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
                return fb;
              }
              if (answeredBySecIds.has(fb.feedbackId)) {
                const copy = {
                  ...fb,
                  status: 'resolved_by_secretary' as const,
                  updatedAt: now,
                  resolvedAt: now,
                };
                delete copy.processingExecutionId;
                return copy;
              }
              const nextAttempts = fb.attempts + 1;
              retryNeeded = nextAttempts <= this.#proactiveConfig.maxBackgroundRetries;
              const copy = {
                ...fb,
                attempts: nextAttempts,
                status:
                  nextAttempts > this.#proactiveConfig.maxBackgroundRetries
                    ? ('failed_exhausted' as const)
                    : ('pending' as const),
                updatedAt: now,
              };
              delete copy.processingExecutionId;
              return copy;
            });
            return;
          }

          const finalText =
            execText.length > 0
              ? execText
              : askedQs
                  .map((q) =>
                    q.assignmentSeq !== undefined
                      ? `[#${q.assignmentSeq} ${q.workTitle ?? ''}] ${q.question}`
                      : q.question
                  )
                  .join('\n');

          const sourceRefs: SecretaryUserDeliverySourceRef[] = [
            ...validReports,
            ...validEscalated,
          ].map((fb) => buildDeliverySourceRefFromFeedback(fb, this.#secretarySessionId));
          for (const q of askedQs) {
            if (!sourceRefs.some((r) => r.questionId === q.questionId)) {
              sourceRefs.push({
                questionId: q.questionId,
                ...(q.targetSessionId !== undefined ? { sessionId: q.targetSessionId } : {}),
                ...(q.assignmentSeq !== undefined ? { assignmentSeq: q.assignmentSeq } : {}),
                ...(q.requirementVersion !== undefined
                  ? { requirementVersion: q.requirementVersion }
                  : {}),
                ...(q.stageVersion !== undefined ? { stageVersion: q.stageVersion } : {}),
              });
            }
          }

          const userDeliveryId = `udel-${randomUUID()}`;
          const kind =
            askedQs.length > 0 && validReports.length > 0
              ? 'mixed'
              : askedQs.length > 0
                ? 'user_question'
                : 'proactive_report';

          createdDelivery = {
            userDeliveryId,
            executionId: execId,
            origin: 'host_background',
            kind,
            text: finalText,
            sourceRefs,
            questionIds: askedQs.map((q) => q.questionId),
            deliveryState: 'pending_display',
            createdAt: now,
            ...(invalidatedInfos.length > 0
              ? { supersededNotice: `Superseded during processing: ${invalidatedInfos.join('; ')}` }
              : {}),
            ...(invalidatedSessionIds.size > 0
              ? { supersededSourceSessionIds: [...invalidatedSessionIds] }
              : {}),
          };
          draft.userDeliveries = appendBoundedUserDelivery(draft.userDeliveries, createdDelivery);

          const deliveredSet = new Set([
            ...validReports.map((f) => f.feedbackId),
            ...validEscalated.map((f) => f.feedbackId),
          ]);
          draft.pendingFeedbacks = (draft.pendingFeedbacks ?? []).map((fb) => {
            if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
              return fb;
            }
            if (answeredBySecIds.has(fb.feedbackId)) {
              const copy = {
                ...fb,
                status: 'resolved_by_secretary' as const,
                updatedAt: now,
                resolvedAt: now,
              };
              delete copy.processingExecutionId;
              return copy;
            }
            if (deliveredSet.has(fb.feedbackId)) {
              const copy = {
                ...fb,
                status: 'delivered_to_user' as const,
                userDeliveryId,
                updatedAt: now,
                resolvedAt: now,
              };
              delete copy.processingExecutionId;
              return copy;
            }
            const check = validateFeedbackForCurrentStore(fb, draft);
            const copy = {
              ...fb,
              status: 'superseded' as const,
              invalidationReason: check.valid ? 'unmatched_in_batch' : check.reason,
              updatedAt: now,
              resolvedAt: now,
            };
            delete copy.processingExecutionId;
            return copy;
          });
        });

        if (createdDelivery) {
          this.#consecutiveBackgroundFailures = 0;
          const presented = this.#emitUserDelivery(createdDelivery);
          if (presented) {
            const presentedAt = new Date().toISOString();
            await this.#store
              .mutate((draft) => {
                if (!draft.userDeliveries) return;
                draft.userDeliveries = draft.userDeliveries.map((d) =>
                  d.userDeliveryId === createdDelivery?.userDeliveryId &&
                  d.deliveryState === 'pending_display'
                    ? { ...d, deliveryState: 'presented' as const, presentedAt }
                    : d
                );
              })
              .catch(() => undefined);
          }
        } else if (retryNeeded) {
          this.#consecutiveBackgroundFailures += 1;
        } else {
          this.#consecutiveBackgroundFailures = 0;
        }
        this.#maybeScheduleBackgroundWakeup();
        return;
      }

      // Background run failed, aborted, or interrupted: preserve pending feedback responsibly.
      this.#consecutiveBackgroundFailures += 1;
      await this.#store.mutate((draft) => {
        if (!draft.pendingFeedbacks) return;
        const batchSet = new Set(bgTurn.batchFeedbackIds);
        draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) => {
          if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
            return fb;
          }
          const nextAttempts = event.interrupted ? fb.attempts : fb.attempts + 1;
          const exhausted =
            !event.interrupted && nextAttempts > this.#proactiveConfig.maxBackgroundRetries;
          const copy = {
            ...fb,
            attempts: nextAttempts,
            status: exhausted ? ('failed_exhausted' as const) : ('pending' as const),
            updatedAt: now,
          };
          delete copy.processingExecutionId;
          return copy;
        });
      });
      if (!event.interrupted) {
        this.#maybeScheduleBackgroundWakeup();
      }
    })()
      .catch(() => {
        // Non-fatal; startup reconciliation catches unfinalized items.
      })
      .finally(() => {
        this.#pendingResultPromises.delete(task);
      });

    this.#pendingResultPromises.add(task);
  }

  #scheduleBufferSyncToStore(sessionId: string, deliveryId: string): void {
    if (this.#closed && this.#closePromise === undefined) {
      return;
    }
    const buffer = this.#pendingDeliveries.get(deliveryId);
    if (!buffer) {
      return;
    }
    void this.#store
      .mutate((draft) => {
        const worker = draft.workers[sessionId];
        if (!worker) {
          return;
        }
        const idx = worker.stages.findIndex((s) => s.deliveryId === deliveryId);
        if (idx < 0) {
          return;
        }
        const current = worker.stages[idx];
        if (!current) {
          return;
        }
        const updated = mergeStageWithBuffer(current, buffer);
        const nextStages = [...worker.stages];
        nextStages[idx] = updated;

        const isCurrentStage = updated.stageVersion === worker.currentStageVersion;
        const reqMatches =
          getStageRequirementVersion(updated) === getWorkerRequirementVersion(worker);
        const hasVerifiedDeliverable =
          updated.resultId !== undefined ||
          (updated.assistantEntryIds.length > 0 && updated.entryAssociation === 'associated');

        const completedCurrentStage =
          isCurrentStage &&
          reqMatches &&
          getWorkerLifecycleStatus(worker) !== 'cancelled' &&
          updated.settlement === 'settled' &&
          updated.executed === true &&
          updated.outcome === 'completed' &&
          updated.externalWaitRequested !== true &&
          hasVerifiedDeliverable &&
          getWorkerStageInvalidation(worker, updated, draft.followUps) === undefined;

        if (completedCurrentStage) {
          draft.lastCompletedSessionId = sessionId;
          draft.lastCompletedAt = updated.settledAt ?? new Date().toISOString();
        }

        // Mark matching worker questions as stageSettled once the asking run completes cleanly.
        if (
          updated.settlement === 'settled' &&
          updated.outcome === 'completed' &&
          updated.externalWaitRequested === true &&
          draft.questions
        ) {
          const nowIso = new Date().toISOString();
          const stageInvalidated = getWorkerStageInvalidation(worker, updated, draft.followUps);
          let settledQuestion: PersistedQuestionRecord | undefined;
          draft.questions = draft.questions.map((q) => {
            if (
              q.askerRole === 'worker' &&
              q.sourceSessionId === sessionId &&
              !q.stageSettled &&
              (q.deliveryId === updated.deliveryId ||
                (updated.executionId !== undefined && q.executionId === updated.executionId))
            ) {
              if (stageInvalidated) {
                return {
                  ...q,
                  status: 'superseded' as const,
                  invalidationReason: stageInvalidated.reasonCode,
                  updatedAt: nowIso,
                };
              }
              const nextQ = { ...q, stageSettled: true, updatedAt: nowIso };
              settledQuestion = nextQ;
              return nextQ;
            }
            return q;
          });
          if (settledQuestion && this.#proactiveConfig.enabled) {
            const dedupeKey = buildQuestionFeedbackDedupeKey(settledQuestion.questionId);
            if (!(draft.pendingFeedbacks ?? []).some((f) => f.dedupeKey === dedupeKey)) {
              draft.pendingFeedbacks = appendBoundedFeedback(draft.pendingFeedbacks, {
                feedbackId: `fb-q-${settledQuestion.questionId}`,
                dedupeKey,
                kind: 'question',
                sourceSessionId: worker.sessionId,
                assignmentSeq: worker.assignmentSeq,
                title: worker.title,
                requirementVersion: getWorkerRequirementVersion(worker),
                stageVersion: updated.stageVersion,
                deliveryId: updated.deliveryId,
                ...(updated.executionId !== undefined ? { executionId: updated.executionId } : {}),
                questionId: settledQuestion.questionId,
                triggerOutcome: 'question',
                verificationStatus: 'question_pending',
                summaryPreview: settledQuestion.question,
                toolFailures: mergeToolFailures([], updated.toolFailures),
                status: 'pending',
                attempts: 0,
                createdAt: nowIso,
                updatedAt: nowIso,
              });
            }
          }
        }

        // Background settlement MUST NEVER mutate draft.focusedSessionId!
        draft.workers[sessionId] = {
          ...worker,
          updatedAt: new Date().toISOString(),
          stages: nextStages,
        };
        return {
          settledNow: updated.settlement !== 'pending',
          autoContinuationScheduled: buffer.autoContinuationScheduled === true,
          externalWaitRequested: updated.externalWaitRequested === true,
        };
      })
      .then((res) => {
        if (!res?.settledNow || res.autoContinuationScheduled) {
          return;
        }
        if (res.externalWaitRequested) {
          this.#consecutiveBackgroundFailures = 0;
          this.#maybeScheduleBackgroundWakeup();
          return;
        }
        void this.#followUpManager.onWorkerStageSettled(sessionId, deliveryId).finally(() => {
          this.#scheduleReportFeedbackEnqueue(sessionId, deliveryId);
        });
      })
      .catch(() => {
        // Store closed or write error; surfaces on flush/query via reconciliation.
      });
  }

  #onRuntimeEvent(event: RuntimeEvent): void {
    if (event.projectId !== this.#projectId) {
      return;
    }

    if (event.sessionId === this.#secretarySessionId) {
      if (event.type === 'run_started' && event.kind === 'prompt' && event.deliveryId) {
        this.#activeMainOrigin = event.origin ?? 'user';
        if (event.origin === 'host_background') {
          if (
            !this.#activeBackgroundTurn ||
            this.#activeBackgroundTurn.deliveryId !== event.deliveryId
          ) {
            this.#activeBackgroundTurn = {
              ...(event.executionId !== undefined ? { executionId: event.executionId } : {}),
              deliveryId: event.deliveryId,
              runId: event.runId,
              observedWorkers: new Map<string, TurnObservedWorkerSnapshot>(),
              observedFollowUps: new Map<string, TurnObservedFollowUpSnapshot>(),
              batchFeedbackIds: [],
              askedQuestionIds: [],
              answeredQuestionIds: [],
              silenced: false,
            };
          }
          return;
        }
        const originalUserRequest = this.#trustedMainTurns.get(event.deliveryId);
        if (originalUserRequest !== undefined) {
          this.#activeMainTurn = {
            deliveryId: event.deliveryId,
            ...(event.executionId !== undefined ? { executionId: event.executionId } : {}),
            runId: event.runId,
            originalUserRequest,
            observedWorkers: new Map<string, TurnObservedWorkerSnapshot>(),
            observedFollowUps: new Map<string, TurnObservedFollowUpSnapshot>(),
            delegatedSessionIds: [],
            delegationSlots: [],
            delegationSlotByToolCallId: new Map<string, DelegationOrderSlot>(),
            hadExplicitFocusBeforeTurn: Boolean(this.#store.getSnapshot().focusedSessionId),
            focusUpdatedByTurn: false,
            seenMemoryNotes: new Map<string, number>(),
            stagedMemoryNotes: new Map<string, number>(),
            sawUntrustedWorkerContent: false,
            activeMemoryApprovalControllers: new Set<AbortController>(),
          };
        }
      } else if (
        event.type === 'tool_started' &&
        event.toolName === 'delegate_work' &&
        this.#activeMainTurn &&
        event.runId === this.#activeMainTurn.runId
      ) {
        this.#allocateDelegationSlot(this.#activeMainTurn, event.toolCallId);
      } else if (
        event.type === 'tool_finished' &&
        event.toolName === 'delegate_work' &&
        this.#activeMainTurn &&
        event.runId === this.#activeMainTurn.runId
      ) {
        const slot = this.#activeMainTurn.delegationSlotByToolCallId.get(event.toolCallId);
        if (slot && !slot.settled) {
          slot.settled = true;
          slot.resolveDone();
        }
      } else if (event.type === 'run_settled') {
        this.#activeMainOrigin = undefined;
        if (event.kind === 'prompt' && event.origin === 'host_background') {
          const bgTurn = this.#activeBackgroundTurn;
          if (bgTurn && bgTurn.deliveryId === event.deliveryId) {
            this.#activeBackgroundTurn = undefined;
            this.#scheduleBackgroundTurnFinalization(bgTurn, event);
          } else {
            this.#maybeScheduleBackgroundWakeup();
          }
          return;
        }
        if (event.kind === 'prompt' && event.deliveryId) {
          if (this.#activeMainTurn?.deliveryId === event.deliveryId) {
            this.#abortTurnMemoryApprovals(this.#activeMainTurn);
            this.#settleTurnDelegationSlots(this.#activeMainTurn);
            this.#activeMainTurn = undefined;
          }
          this.#trustedMainTurns.delete(event.deliveryId);
          if (event.settled && !event.interrupted) {
            this.#consecutiveBackgroundFailures = 0;
          }
        }
        if (!event.interrupted) {
          this.#maybeScheduleBackgroundWakeup();
        }
      } else if (event.type === 'session_interruption_resolved') {
        this.#consecutiveBackgroundFailures = 0;
        this.#maybeScheduleBackgroundWakeup();
      } else if (
        (event.type === 'delivery_cancelled' || event.type === 'delivery_withdrawn') &&
        event.deliveryId
      ) {
        if (this.#activeBackgroundTurn?.deliveryId === event.deliveryId) {
          const bgTurn = this.#activeBackgroundTurn;
          this.#activeBackgroundTurn = undefined;
          void this.#store
            .mutate((draft) => {
              if (!draft.pendingFeedbacks) return;
              const batchSet = new Set(bgTurn.batchFeedbackIds);
              const now = new Date().toISOString();
              draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) => {
                if (!batchSet.has(fb.feedbackId) || fb.status !== 'processing') {
                  return fb;
                }
                const copy = { ...fb, status: 'pending' as const, updatedAt: now };
                delete copy.processingExecutionId;
                return copy;
              });
            })
            .catch(() => undefined);
          this.#activeMainOrigin = undefined;
        }
        if (this.#activeMainTurn?.deliveryId === event.deliveryId) {
          this.#abortTurnMemoryApprovals(this.#activeMainTurn);
          this.#settleTurnDelegationSlots(this.#activeMainTurn);
          this.#activeMainTurn = undefined;
          this.#activeMainOrigin = undefined;
        }
        this.#trustedMainTurns.delete(event.deliveryId);
        this.#maybeScheduleBackgroundWakeup();
      }
      return;
    }

    if (this.#followUpManager.isActiveReviewerSession(event.sessionId)) {
      this.#followUpManager.onReviewerRuntimeEvent(event);
      return;
    }

    const isKnownWorker =
      this.#store.getSnapshot().workers[event.sessionId] !== undefined ||
      this.#openWorkers.has(event.sessionId) ||
      this.#openingWorkers.has(event.sessionId);
    if (!isKnownWorker) {
      return;
    }

    if (event.type === 'run_started' && event.kind === 'prompt' && event.deliveryId) {
      if (event.origin === 'internal_continuation') {
        const armed = this.#pendingAutoContinuation.get(event.sessionId);
        const worker = this.#store.getSnapshot().workers[event.sessionId];
        const currentStage = worker ? getCurrentStage(worker) : undefined;
        const expectedGoalId =
          currentStage?.goalId ?? (worker?.goalMode === 'goal' ? worker.goalId : undefined);
        if (
          armed &&
          expectedGoalId !== undefined &&
          armed.goalId === expectedGoalId &&
          currentStage?.deliveryId === armed.stageDeliveryId
        ) {
          this.#continuationToStageDelivery.set(event.deliveryId, armed.stageDeliveryId);
          const buffer = this.#getOrCreatePendingBuffer(event.sessionId, armed.stageDeliveryId);
          if (buffer.originExecutionId === undefined && buffer.executionId !== undefined) {
            buffer.originExecutionId = buffer.executionId;
          }
          buffer.latestDeliveryId = event.deliveryId;
          if (event.executionId !== undefined) {
            buffer.executionId = event.executionId;
            this.#executionToDelivery.set(event.executionId, armed.stageDeliveryId);
          }
          buffer.runId = event.runId;
          buffer.settlement = 'pending';
          delete buffer.executed;
          delete buffer.outcome;
          delete buffer.stopReason;
          delete buffer.errorCode;
          delete buffer.reasonCode;
          buffer.assistantEntryIds = [];
          delete buffer.entryAssociation;
          delete buffer.resultId;
          delete buffer.goalSettlementStatus;
          delete buffer.goalSettlementReason;
          delete buffer.settledAt;
          this.#scheduleBufferSyncToStore(event.sessionId, armed.stageDeliveryId);
        }
        return;
      }

      this.#pendingAutoContinuation.delete(event.sessionId);
      const buffer = this.#getOrCreatePendingBuffer(event.sessionId, event.deliveryId);
      if (buffer.originExecutionId === undefined && event.executionId !== undefined) {
        buffer.originExecutionId = event.executionId;
      }
      if (event.executionId !== undefined) {
        buffer.executionId = event.executionId;
        this.#executionToDelivery.set(event.executionId, event.deliveryId);
      }
      buffer.runId = event.runId;
      this.#scheduleBufferSyncToStore(event.sessionId, event.deliveryId);
      return;
    }

    if (event.type === 'goal_auto_continuation_stopped') {
      this.#pendingAutoContinuation.delete(event.sessionId);
      return;
    }

    if (event.type === 'tool_finished' && event.isError && event.executionId) {
      const deliveryId =
        event.deliveryId ??
        this.#findStageDeliveryIdByExecutionId(event.sessionId, event.executionId);
      if (!deliveryId) {
        return;
      }
      const buffer = this.#getOrCreatePendingBuffer(event.sessionId, deliveryId);
      buffer.toolFailures = mergeToolFailures(buffer.toolFailures, [
        {
          toolName: event.toolName,
          stage: event.stage ?? 'execution',
          ...(event.reasonCode !== undefined ? { reasonCode: event.reasonCode } : {}),
        },
      ]);
      this.#scheduleBufferSyncToStore(event.sessionId, deliveryId);
      return;
    }

    if (event.type === 'delivery_withdrawn') {
      const buffer = this.#getOrCreatePendingBuffer(event.sessionId, event.deliveryId);
      buffer.runId = event.runId;
      buffer.settlement = 'cancelled_pre_exec';
      buffer.executed = false;
      buffer.outcome = 'aborted';
      buffer.reasonCode = 'delivery_withdrawn';
      buffer.settledAt = event.timestamp;
      this.#scheduleBufferSyncToStore(event.sessionId, event.deliveryId);
      return;
    }

    if (event.type === 'delivery_cancelled') {
      const buffer = this.#getOrCreatePendingBuffer(event.sessionId, event.deliveryId);
      buffer.runId = event.runId;
      buffer.settlement = 'cancelled_pre_exec';
      buffer.executed = false;
      buffer.outcome = event.outcome;
      buffer.reasonCode = event.reason;
      if (event.errorCode !== undefined) {
        buffer.errorCode = event.errorCode;
      }
      buffer.settledAt = event.timestamp;
      this.#scheduleBufferSyncToStore(event.sessionId, event.deliveryId);
      return;
    }

    if (event.type === 'run_settled' && event.kind === 'prompt' && event.deliveryId) {
      const stageDeliveryId =
        this.#continuationToStageDelivery.get(event.deliveryId) ?? event.deliveryId;
      if (
        event.origin === 'internal_continuation' &&
        !this.#continuationToStageDelivery.has(event.deliveryId)
      ) {
        return;
      }
      const buffer = this.#getOrCreatePendingBuffer(event.sessionId, stageDeliveryId);
      const candidateOrigin = buffer.executionId ?? event.executionId;
      if (buffer.originExecutionId === undefined && candidateOrigin !== undefined) {
        buffer.originExecutionId = candidateOrigin;
      }
      if (stageDeliveryId !== event.deliveryId) {
        buffer.latestDeliveryId = event.deliveryId;
      }
      if (event.executionId !== undefined) {
        buffer.executionId = event.executionId;
        this.#executionToDelivery.set(event.executionId, stageDeliveryId);
      }
      buffer.runId = event.runId;
      if (event.executed !== undefined) {
        buffer.executed = event.executed;
      }
      buffer.outcome = event.outcome;
      if (event.stopReason !== undefined) {
        buffer.stopReason = event.stopReason;
      } else {
        delete buffer.stopReason;
      }
      if (event.errorCode !== undefined) {
        buffer.errorCode = event.errorCode;
      } else {
        delete buffer.errorCode;
      }
      if (event.reasonCode !== undefined) {
        buffer.reasonCode = event.reasonCode;
      } else {
        delete buffer.reasonCode;
      }
      if (event.assistantEntryIds !== undefined) {
        buffer.assistantEntryIds = [...event.assistantEntryIds];
      }
      if (event.entryAssociation !== undefined) {
        buffer.entryAssociation = event.entryAssociation;
      }
      if (event.goalSettlement !== undefined) {
        buffer.goalSettlementStatus = event.goalSettlement.status;
        if (event.goalSettlement.goalId !== undefined) {
          buffer.goalId = event.goalSettlement.goalId;
        }
        if (event.goalSettlement.revision !== undefined) {
          buffer.goalRevision = event.goalSettlement.revision;
        }
        if (event.goalSettlement.resultId !== undefined) {
          buffer.resultId = event.goalSettlement.resultId;
        } else {
          delete buffer.resultId;
        }
        if (event.goalSettlement.reason !== undefined) {
          buffer.goalSettlementReason = event.goalSettlement.reason;
        } else {
          delete buffer.goalSettlementReason;
        }
      } else {
        delete buffer.resultId;
        delete buffer.goalSettlementStatus;
        delete buffer.goalSettlementReason;
      }
      if (event.interrupted) {
        buffer.settlement = 'interrupted';
      } else if (!event.settled) {
        buffer.settlement = 'unsettled_unknown';
      } else if (event.executed === false) {
        buffer.settlement = 'cancelled_pre_exec';
      } else {
        buffer.settlement = 'settled';
      }
      if (event.externalWaitRequested === true) {
        buffer.externalWaitRequested = true;
      } else {
        delete buffer.externalWaitRequested;
      }
      buffer.autoContinuationScheduled = event.autoContinuation?.status === 'scheduled';
      buffer.settledAt = event.timestamp;

      if (
        event.autoContinuation?.status === 'scheduled' &&
        event.autoContinuation.goalId !== undefined &&
        event.autoContinuation.goalRevision !== undefined
      ) {
        this.#pendingAutoContinuation.set(event.sessionId, {
          stageDeliveryId,
          goalId: event.autoContinuation.goalId,
          goalRevision: event.autoContinuation.goalRevision,
        });
      } else {
        this.#pendingAutoContinuation.delete(event.sessionId);
      }

      this.#scheduleBufferSyncToStore(event.sessionId, stageDeliveryId);
      return;
    }

    if (event.type === 'session_interrupted') {
      const deliveryId =
        event.deliveryId ??
        (event.executionId
          ? this.#findStageDeliveryIdByExecutionId(event.sessionId, event.executionId)
          : undefined);
      if (deliveryId) {
        const buffer = this.#getOrCreatePendingBuffer(event.sessionId, deliveryId);
        if (buffer.settlement === 'pending') {
          buffer.settlement = 'interrupted';
          buffer.settledAt = event.timestamp;
          this.#scheduleBufferSyncToStore(event.sessionId, deliveryId);
        }
      }
    }
  }

  #trackDeliveryReceipt(sessionId: string, receipt: RuntimeDeliveryReceipt): void {
    const buffer = this.#getOrCreatePendingBuffer(sessionId, receipt.deliveryId);
    if (buffer.latestDeliveryId === undefined) {
      buffer.runId = receipt.runId;
      if (receipt.executionId !== undefined) {
        if (buffer.originExecutionId === undefined) {
          buffer.originExecutionId = receipt.executionId;
        }
        buffer.executionId = receipt.executionId;
        this.#executionToDelivery.set(receipt.executionId, receipt.deliveryId);
      }
    }

    const tracked = receipt.result
      .then((res) => {
        const currentBuf = this.#getOrCreatePendingBuffer(sessionId, receipt.deliveryId);
        if (res.executed) {
          const failedTools: SecretaryToolFailureSummary[] = res.toolCalls
            .filter((tc) => tc.isError)
            .map((tc) => ({
              toolName: tc.toolName,
              stage: tc.executionStage ?? 'execution',
              ...(tc.reasonCode !== undefined ? { reasonCode: tc.reasonCode } : {}),
            }));
          if (failedTools.length > 0) {
            currentBuf.toolFailures = mergeToolFailures(currentBuf.toolFailures, failedTools);
          }
        }
        if (
          currentBuf.latestDeliveryId !== undefined &&
          currentBuf.latestDeliveryId !== receipt.deliveryId
        ) {
          this.#scheduleBufferSyncToStore(sessionId, receipt.deliveryId);
          return;
        }
        if (res.executionId !== undefined) {
          if (currentBuf.originExecutionId === undefined) {
            currentBuf.originExecutionId = res.executionId;
          }
          currentBuf.executionId = res.executionId;
          this.#executionToDelivery.set(res.executionId, receipt.deliveryId);
        }
        currentBuf.runId = res.runId;
        currentBuf.executed = res.executed;
        currentBuf.outcome = res.outcome;
        if (res.executed) {
          if (res.stopReason !== undefined) {
            currentBuf.stopReason = res.stopReason;
          }
          if (res.assistantEntryIds !== undefined) {
            currentBuf.assistantEntryIds = [...res.assistantEntryIds];
          }
          if (res.entryAssociation !== undefined) {
            currentBuf.entryAssociation = res.entryAssociation;
          }
          if (res.goalSettlement !== undefined) {
            currentBuf.goalSettlementStatus = res.goalSettlement.status;
            if (res.goalSettlement.goalId !== undefined) {
              currentBuf.goalId = res.goalSettlement.goalId;
            }
            if (res.goalSettlement.revision !== undefined) {
              currentBuf.goalRevision = res.goalSettlement.revision;
            }
            if (res.goalSettlement.resultId !== undefined) {
              currentBuf.resultId = res.goalSettlement.resultId;
            }
            if (res.goalSettlement.reason !== undefined) {
              currentBuf.goalSettlementReason = res.goalSettlement.reason;
            }
          }
          if (res.externalWaitRequested === true) {
            currentBuf.externalWaitRequested = true;
          }
          currentBuf.settlement = res.settled ? 'settled' : 'unsettled_unknown';
        } else {
          currentBuf.settlement = 'cancelled_pre_exec';
          currentBuf.reasonCode = res.cancellationReason;
        }
        currentBuf.settledAt = currentBuf.settledAt ?? new Date().toISOString();
        this.#scheduleBufferSyncToStore(sessionId, receipt.deliveryId);
      })
      .catch(() => {
        const currentBuf = this.#getOrCreatePendingBuffer(sessionId, receipt.deliveryId);
        if (
          currentBuf.latestDeliveryId !== undefined &&
          currentBuf.latestDeliveryId !== receipt.deliveryId
        ) {
          return;
        }
        if (currentBuf.settlement === 'pending') {
          currentBuf.settlement = 'unsettled_unknown';
          currentBuf.outcome = 'unknown';
          currentBuf.settledAt = new Date().toISOString();
          this.#scheduleBufferSyncToStore(sessionId, receipt.deliveryId);
        }
      })
      .finally(() => {
        this.#pendingResultPromises.delete(tracked);
      });

    this.#pendingResultPromises.add(tracked);
  }

  async #requireOwnedWorker(rawSessionId: string): Promise<PersistedManagedWorkerRecord> {
    const sessionId = validateSafeId('sessionId', rawSessionId);
    if (sessionId === this.#secretarySessionId) {
      throw new SecretaryError(
        'FORBIDDEN_MAIN_SESSION',
        `Session "${sessionId}" is the main secretary session and cannot be targeted as a worker.`
      );
    }
    const worker = this.#store.getSnapshot().workers[sessionId];
    if (worker) {
      return worker;
    }
    const runtimeSession = await this.#runtime
      .getSession({ projectId: this.#projectId, sessionId, workspace: this.#workspace })
      .catch(() => undefined);
    if (runtimeSession) {
      throw new SecretaryError(
        'SESSION_NOT_OWNED',
        `Session "${sessionId}" exists in Runtime but is not owned by this secretary.`
      );
    }
    const anyProjectMatch = (await this.#runtime.listSessions()).some(
      (s) => s.sessionId === sessionId
    );
    if (anyProjectMatch) {
      throw new SecretaryError(
        'SESSION_NOT_OWNED',
        `Session "${sessionId}" exists in another project/workspace and is not owned by this secretary.`
      );
    }
    throw new SecretaryError(
      'SESSION_NOT_FOUND',
      `Managed worker session "${sessionId}" was not found.`
    );
  }

  #allocateDelegationSlot(turn: ActiveMainTurn, toolCallId?: string): DelegationOrderSlot {
    if (toolCallId !== undefined) {
      const existing = turn.delegationSlotByToolCallId.get(toolCallId);
      if (existing) {
        return existing;
      }
    }
    let resolveDone = (): void => {};
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const slot: DelegationOrderSlot = {
      orderIndex: turn.delegationSlots.length,
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      settled: false,
      done,
      resolveDone,
    };
    turn.delegationSlots.push(slot);
    if (toolCallId !== undefined) {
      turn.delegationSlotByToolCallId.set(toolCallId, slot);
    }
    return slot;
  }

  #settleTurnDelegationSlots(turn: ActiveMainTurn): void {
    for (const slot of turn.delegationSlots) {
      if (!slot.settled) {
        slot.settled = true;
        slot.resolveDone();
      }
    }
  }

  #assertProfileAuthorized(profileRef: string): WorkerCapabilityProfile {
    const profile = this.#workerProfiles[profileRef];
    if (!profile) {
      throw new SecretaryError(
        'PROFILE_NOT_AUTHORIZED',
        `Worker capability profile "${profileRef}" is no longer registered or authorized by host.`
      );
    }
    return profile;
  }

  #createWorkerAskUserFactory(
    workerSessionId: string
  ): (
    toolContext: RuntimeToolContext,
    getSecretValues?: () => Iterable<string>
  ) => HostToolRegistration {
    return (toolContext: RuntimeToolContext, getSecretValues?: () => Iterable<string>) =>
      createSharedAskUserTool({
        role: 'worker',
        workerSessionId,
        toolContext,
        coordinator: this.createQuestionCoordinator(),
        ...(getSecretValues !== undefined ? { getSecretValues } : {}),
      });
  }

  async #ensureWorkerLoaded(worker: PersistedManagedWorkerRecord): Promise<RuntimeSession> {
    const existing = this.#openWorkers.get(worker.sessionId);
    if (existing && !existing.isUnloaded) {
      return existing;
    }
    const inflight = this.#openingWorkers.get(worker.sessionId);
    if (inflight) {
      return inflight;
    }

    const profile = this.#assertProfileAuthorized(worker.capabilityProfileRef);

    const opening = (async () => {
      const enableAskUser =
        this.#questionConfig.enabled &&
        this.#questionConfig.enableForWorkers &&
        profile.allowAskUser !== false;
      const hostOpts = buildWorkerRuntimeHostOptions({
        profileRef: worker.capabilityProfileRef,
        profile,
        context: {
          projectId: this.#projectId,
          workspace: this.#workspace,
          sessionId: worker.sessionId,
          mode: 'open',
        },
        magpie: this.#options.workerMagpie ?? this.#options.magpie,
        ...(enableAskUser
          ? {
              askUserToolFactory: (toolCtx: RuntimeToolContext) =>
                createSharedAskUserTool({
                  role: 'worker',
                  workerSessionId: worker.sessionId,
                  toolContext: toolCtx,
                  coordinator: this.createQuestionCoordinator(),
                }),
            }
          : {}),
      });
      const session = await this.#runtime.openSession({
        sessionId: worker.sessionId,
        project: { projectId: this.#projectId, workspace: this.#workspace },
        ...hostOpts,
      });
      this.#openWorkers.set(worker.sessionId, session);
      return session;
    })();

    this.#openingWorkers.set(worker.sessionId, opening);
    try {
      return await opening;
    } finally {
      this.#openingWorkers.delete(worker.sessionId);
    }
  }

  async #buildWorkerSummary(worker: PersistedManagedWorkerRecord): Promise<SecretaryWorkerSummary> {
    const runtimeStatus = await this.#runtime.getSession({
      projectId: this.#projectId,
      sessionId: worker.sessionId,
      workspace: this.#workspace,
    });
    if (!runtimeStatus) {
      throw new SecretaryError(
        'STORE_CORRUPT',
        `Runtime record missing for managed worker "${worker.sessionId}".`
      );
    }

    const storeSnap = this.#store.getSnapshot();
    const currentStage = getCurrentStage(worker);
    let goal: SessionGoal | undefined;
    if (worker.goalMode === 'goal' && worker.goalId) {
      goal = await this.#runtime.getGoal({
        projectId: this.#projectId,
        sessionId: worker.sessionId,
        workspace: this.#workspace,
        goalId: worker.goalId,
        includeTerminal: true,
      });
    }

    const loadedSession = this.#openWorkers.get(worker.sessionId);
    const queuedSnap =
      loadedSession && !loadedSession.isUnloaded ? loadedSession.getQueueSnapshot() : [];
    const queuedDeliveryIds = queuedSnap.map((q) => q.deliveryId);

    const hasUnreconciledError = this.#unreconciledStageErrors.has(worker.sessionId);
    const verificationStatus = deriveVerificationStatus(
      worker,
      currentStage,
      runtimeStatus,
      hasUnreconciledError
    );
    const resultAvailable =
      !hasUnreconciledError &&
      (verificationStatus === 'available_goal_result' ||
        verificationStatus === 'available_assistant_output');

    const activeDeliveryId =
      currentStage?.settlement === 'pending'
        ? currentStage.deliveryId
        : runtimeStatus.activeRun?.deliveryId;
    const activeExecutionId =
      currentStage?.settlement === 'pending'
        ? (currentStage.executionId ?? runtimeStatus.activeRun?.executionId)
        : runtimeStatus.activeRun?.executionId;

    const lifecycleStatus = getWorkerLifecycleStatus(worker);
    const requirementVersion = getWorkerRequirementVersion(worker);
    const originalRequirement = getWorkerOriginalRequirement(worker);
    const originalUserRequest =
      currentStage?.originalUserRequest ?? getWorkerOriginalUserRequest(worker);
    const effectiveRequirement = getWorkerEffectiveRequirement(worker);

    return Object.freeze({
      sessionId: worker.sessionId,
      assignmentSeq: worker.assignmentSeq,
      title: worker.title,
      capabilityProfileRef: worker.capabilityProfileRef,
      profileAuthorized: Object.hasOwn(this.#workerProfiles, worker.capabilityProfileRef),
      lifecycleStatus,
      isFocused: storeSnap.focusedSessionId === worker.sessionId,
      isLastCompleted: storeSnap.lastCompletedSessionId === worker.sessionId,
      requirementVersion,
      originalRequirement,
      effectiveRequirement,
      deferredExecution: worker.deferredExecution === true,
      stageVersion: worker.currentStageVersion,
      originalUserRequest,
      taskBrief: currentStage?.taskBrief ?? effectiveRequirement,
      goalMode: worker.goalMode,
      ...(worker.goalId !== undefined ? { goalId: worker.goalId } : {}),
      ...(goal !== undefined ? { goalStatus: goal.status, goalRevision: goal.revision } : {}),
      ...(activeDeliveryId !== undefined ? { activeDeliveryId } : {}),
      ...(activeExecutionId !== undefined ? { activeExecutionId } : {}),
      ...(currentStage?.settlement === 'settled' &&
      !hasUnreconciledError &&
      runtimeStatus.status !== 'interrupted' &&
      currentStage.executionId !== undefined
        ? { settledExecutionId: currentStage.executionId }
        : {}),
      queuedCount: queuedDeliveryIds.length,
      queuedDeliveryIds: Object.freeze(queuedDeliveryIds),
      settlement: hasUnreconciledError
        ? 'unsettled_unknown'
        : runtimeStatus.status === 'interrupted'
          ? 'interrupted'
          : (currentStage?.settlement ?? 'not_dispatched'),
      ...(currentStage?.outcome !== undefined ? { outcome: currentStage.outcome } : {}),
      ...(currentStage?.stopReason !== undefined ? { stopReason: currentStage.stopReason } : {}),
      ...(currentStage?.errorCode !== undefined ? { errorCode: currentStage.errorCode } : {}),
      ...(currentStage?.reasonCode !== undefined ? { reasonCode: currentStage.reasonCode } : {}),
      toolFailures: Object.freeze([...(currentStage?.toolFailures ?? [])]),
      verificationStatus,
      resultAvailable,
      ...(resultAvailable && currentStage?.resultId !== undefined
        ? { resultId: currentStage.resultId }
        : {}),
      assistantEntryIds: Object.freeze(
        resultAvailable && currentStage ? [...currentStage.assistantEntryIds] : []
      ),
      runtimeStatus,
      ...(worker.pausedAt !== undefined ? { pausedAt: worker.pausedAt } : {}),
      ...(worker.pauseReason !== undefined ? { pauseReason: worker.pauseReason } : {}),
      ...(worker.cancelledAt !== undefined ? { cancelledAt: worker.cancelledAt } : {}),
      ...(worker.cancelReason !== undefined ? { cancelReason: worker.cancelReason } : {}),
      ...(currentStage?.settledAt !== undefined ? { lastSettledAt: currentStage.settledAt } : {}),
      createdAt: worker.createdAt,
      updatedAt: worker.updatedAt,
    });
  }

  async #resolveWorkResult(
    worker: PersistedManagedWorkerRecord,
    options?: ReadWorkResultOptions
  ): Promise<SecretaryWorkResultView> {
    const unreconciledError = this.#unreconciledStageErrors.get(worker.sessionId);
    const followUps = this.#store.getSnapshot().followUps;
    return resolveWorkResult({
      runtime: this.#runtime,
      projectId: this.#projectId,
      workspace: this.#workspace,
      worker,
      ...(followUps !== undefined ? { followUps } : {}),
      ...(unreconciledError !== undefined ? { unreconciledError } : {}),
      ...(options !== undefined ? { options } : {}),
    });
  }

  #getActiveOriginalUserRequest(): string {
    if (this.#activeMainOrigin === 'host_background') {
      throw new SecretaryError(
        'BACKGROUND_FORBIDDEN',
        'Background processing turns cannot invoke user-directed delegation or mutations.'
      );
    }
    if (!this.#activeMainTurn) {
      throw new SecretaryError(
        'DISPATCH_FAILED',
        'Trusted active user turn context is missing; cannot bind originalUserRequest.'
      );
    }
    return this.#activeMainTurn.originalUserRequest;
  }

  #assertNotBackgroundTurn(requireTurnObservation: boolean): void {
    if (requireTurnObservation && this.#activeMainOrigin === 'host_background') {
      throw new SecretaryError(
        'BACKGROUND_FORBIDDEN',
        'Background processing turns cannot invoke work-mutating or focus-changing tools.'
      );
    }
  }

  #recordObservedWorkers(workers: readonly PersistedManagedWorkerRecord[]): void {
    const targetMap =
      this.#activeMainTurn?.observedWorkers ?? this.#activeBackgroundTurn?.observedWorkers;
    if (!targetMap) {
      return;
    }
    for (const w of workers) {
      targetMap.set(w.sessionId, toTurnObservedSnapshot(w));
    }
  }

  #assertWorkerEligibleForTurnOperation(params: {
    readonly worker: PersistedManagedWorkerRecord;
    readonly requireTurnObservation: boolean;
    readonly expectedRequirementVersion?: number;
    readonly expectedStageVersion?: number;
  }): void {
    const observedMap =
      this.#activeMainTurn?.observedWorkers ?? this.#activeBackgroundTurn?.observedWorkers;
    assertWorkerVersionAndTurnObservation({
      worker: params.worker,
      ...(observedMap !== undefined ? { observedInTurn: observedMap } : {}),
      requireTurnObservation: params.requireTurnObservation,
      ...(params.expectedRequirementVersion !== undefined
        ? { expectedRequirementVersion: params.expectedRequirementVersion }
        : {}),
      ...(params.expectedStageVersion !== undefined
        ? { expectedStageVersion: params.expectedStageVersion }
        : {}),
    });
  }

  async #stopAndWithdrawOldWorkerWork(worker: PersistedManagedWorkerRecord): Promise<{
    readonly stopResult?: RuntimeStopExecutionResult;
    readonly withdrawnDeliveryIds: string[];
  }> {
    const loaded = this.#openWorkers.get(worker.sessionId);
    if (!loaded || loaded.isUnloaded) {
      return { withdrawnDeliveryIds: [] };
    }

    const oldDeliveryIds = collectWorkerKnownDeliveryIds(worker);
    const currentStage = getCurrentStage(worker);
    const pendingBuf = currentStage
      ? this.#pendingDeliveries.get(currentStage.deliveryId)
      : undefined;
    const activeExecId = pendingBuf?.executionId ?? currentStage?.executionId;

    this.#pendingAutoContinuation.delete(worker.sessionId);
    const swRes = await loaded.stopExecutionAndWithdraw({
      ...(activeExecId !== undefined ? { expectedExecutionId: activeExecId } : {}),
      withdrawDeliveryIds: oldDeliveryIds,
      stopMatchingActiveDeliveries: true,
      cancelPendingAutoContinuation: true,
      ...(worker.goalMode === 'goal' && worker.goalId !== undefined
        ? { stopActiveInternalContinuationForGoalId: worker.goalId }
        : {}),
    });

    const withdrawnDeliveryIds: string[] = [];
    const now = new Date().toISOString();
    for (const wr of swRes.withdrawnResults) {
      if (wr.withdrawn) {
        withdrawnDeliveryIds.push(wr.deliveryId);
        const buf = this.#getOrCreatePendingBuffer(worker.sessionId, wr.deliveryId);
        buf.settlement = 'cancelled_pre_exec';
        buf.executed = false;
        buf.outcome = 'aborted';
        buf.reasonCode = 'delivery_withdrawn';
        buf.settledAt = now;
      }
    }

    return {
      ...(swRes.stopResult !== undefined ? { stopResult: swRes.stopResult } : {}),
      withdrawnDeliveryIds,
    };
  }

  #markWithdrawnStagesOnWorker(
    worker: PersistedManagedWorkerRecord,
    withdrawnIds: readonly string[],
    now: string
  ): PersistedManagedWorkerRecord {
    if (withdrawnIds.length === 0) {
      return worker;
    }
    const withdrawnSet = new Set(withdrawnIds);
    let changed = false;
    const nextStages = worker.stages.map((s) => {
      if (
        s.settlement === 'pending' &&
        (withdrawnSet.has(s.deliveryId) ||
          (s.latestDeliveryId !== undefined && withdrawnSet.has(s.latestDeliveryId)))
      ) {
        changed = true;
        return {
          ...s,
          settlement: 'cancelled_pre_exec' as const,
          executed: false,
          outcome: 'aborted' as const,
          reasonCode: 'delivery_withdrawn',
          settledAt: s.settledAt ?? now,
        };
      }
      return s;
    });
    return changed ? { ...worker, stages: nextStages } : worker;
  }

  async #pauseWorkInternal(
    options: PauseWorkOptions,
    requireTurnObservation: boolean
  ): Promise<PauseWorkResult> {
    this.#assertOpen();
    this.#assertNotBackgroundTurn(requireTurnObservation);
    const initialWorker = await this.#requireOwnedWorker(options.sessionId);

    return this.#withWorkerLock(initialWorker.sessionId, async () => {
      const worker = await this.#requireOwnedWorker(initialWorker.sessionId);
      this.#assertWorkerEligibleForTurnOperation({
        worker,
        requireTurnObservation,
        ...(options.expectedRequirementVersion !== undefined
          ? { expectedRequirementVersion: options.expectedRequirementVersion }
          : {}),
        ...(options.expectedStageVersion !== undefined
          ? { expectedStageVersion: options.expectedStageVersion }
          : {}),
      });

      const lifecycle = getWorkerLifecycleStatus(worker);
      if (lifecycle === 'cancelled') {
        throw new SecretaryError(
          'WORK_CANCELLED',
          `Work "${worker.sessionId}" has already been cancelled and cannot be paused.`
        );
      }

      const runtimeSummary = await this.#runtime.getSession({
        projectId: this.#projectId,
        sessionId: worker.sessionId,
        workspace: this.#workspace,
      });
      if (runtimeSummary?.status === 'interrupted') {
        throw new SecretaryError(
          'SESSION_INTERRUPTED',
          `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution.`
        );
      }

      const reqVer = getWorkerRequirementVersion(worker);
      if (lifecycle === 'paused') {
        return Object.freeze({
          sessionId: worker.sessionId,
          assignmentSeq: worker.assignmentSeq,
          title: worker.title,
          lifecycleStatus: 'paused' as const,
          alreadyPaused: true,
          requirementVersion: reqVer,
          stageVersion: worker.currentStageVersion,
          stoppedExecution: false,
          alreadyEnteredHostPossible: false,
          withdrawnDeliveryIds: Object.freeze([]),
          pausedAt: worker.pausedAt ?? worker.updatedAt,
        });
      }

      // Pause active Goal FIRST so failed Goal transitions abort safely before stopping/mutating.
      let goalStatus: SessionGoal['status'] | undefined;
      if (worker.goalMode === 'goal' && worker.goalId) {
        const goal = await this.#runtime.getGoal({
          projectId: this.#projectId,
          sessionId: worker.sessionId,
          workspace: this.#workspace,
          goalId: worker.goalId,
          includeTerminal: true,
        });
        if (goal) {
          if (goal.status === 'active') {
            const pausedGoal = await this.#runtime.pauseGoal({
              projectId: this.#projectId,
              sessionId: worker.sessionId,
              workspace: this.#workspace,
              goalId: goal.goalId,
              expectedRevision: goal.revision,
            });
            goalStatus = pausedGoal.status;
          } else {
            goalStatus = goal.status;
          }
        }
      }

      const { stopResult, withdrawnDeliveryIds } = await this.#stopAndWithdrawOldWorkerWork(worker);
      const now = new Date().toISOString();

      await this.#store.mutate((draft) => {
        const latest = draft.workers[worker.sessionId];
        if (!latest) {
          throw new SecretaryError('STORE_CORRUPT', `Worker "${worker.sessionId}" missing.`);
        }
        const withWithdrawn = this.#markWithdrawnStagesOnWorker(latest, withdrawnDeliveryIds, now);
        draft.workers[worker.sessionId] = {
          ...withWithdrawn,
          lifecycleStatus: 'paused',
          pausedAt: now,
          ...(options.reason !== undefined ? { pauseReason: options.reason } : {}),
          updatedAt: now,
        };
      });

      const updated = this.#store.getSnapshot().workers[worker.sessionId];
      if (updated) {
        this.#recordObservedWorkers([updated]);
      }
      this.#followUpManager.onWorkerOrStoreChanged();

      const stoppedExecution = stopResult?.stopRequested === true;
      const alreadyEnteredHostPossible =
        stoppedExecution &&
        (stopResult.stage === 'in_host' || stopResult.stage === 'host_finished');

      return Object.freeze({
        sessionId: worker.sessionId,
        assignmentSeq: worker.assignmentSeq,
        title: worker.title,
        lifecycleStatus: 'paused' as const,
        alreadyPaused: false,
        requirementVersion: reqVer,
        stageVersion: worker.currentStageVersion,
        stoppedExecution,
        ...(stoppedExecution && stopResult.executionId
          ? { stoppedExecutionId: stopResult.executionId }
          : {}),
        ...(stopResult !== undefined ? { stopResult } : {}),
        alreadyEnteredHostPossible,
        withdrawnDeliveryIds: Object.freeze(withdrawnDeliveryIds),
        ...(goalStatus !== undefined ? { goalStatus } : {}),
        pausedAt: now,
      });
    });
  }

  async #resumeWorkInternal(
    options: ResumeWorkOptions & { readonly setFocus?: boolean },
    requireTurnObservation: boolean
  ): Promise<ResumeWorkResult> {
    this.#assertOpen();
    this.#assertNotBackgroundTurn(requireTurnObservation);
    const initialWorker = await this.#requireOwnedWorker(options.sessionId);

    return this.#withWorkerLock(initialWorker.sessionId, async () => {
      const worker = await this.#requireOwnedWorker(initialWorker.sessionId);
      this.#assertWorkerEligibleForTurnOperation({
        worker,
        requireTurnObservation,
        ...(options.expectedRequirementVersion !== undefined
          ? { expectedRequirementVersion: options.expectedRequirementVersion }
          : {}),
        ...(options.expectedStageVersion !== undefined
          ? { expectedStageVersion: options.expectedStageVersion }
          : {}),
      });

      const lifecycle = getWorkerLifecycleStatus(worker);
      if (lifecycle === 'cancelled') {
        throw new SecretaryError(
          'WORK_CANCELLED',
          `Work "${worker.sessionId}" is cancelled and cannot be resumed.`
        );
      }
      if (lifecycle !== 'paused') {
        throw new SecretaryError(
          'WORK_NOT_PAUSED',
          `Work "${worker.sessionId}" is not paused (current lifecycleStatus="${lifecycle}").`
        );
      }
      if (this.#unreconciledStageErrors.has(worker.sessionId)) {
        throw new SecretaryError(
          'STAGE_CONFLICT',
          `Worker "${worker.sessionId}" has an unreconciled persistence error; reopen before resuming.`
        );
      }

      this.#assertProfileAuthorized(worker.capabilityProfileRef);

      const runtimeSummary = await this.#runtime.getSession({
        projectId: this.#projectId,
        sessionId: worker.sessionId,
        workspace: this.#workspace,
      });
      if (runtimeSummary?.status === 'interrupted') {
        throw new SecretaryError(
          'SESSION_INTERRUPTED',
          `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution before resuming.`
        );
      }

      const reqVer = getWorkerRequirementVersion(worker);
      const effectiveRequirement = getWorkerEffectiveRequirement(worker);
      const currentStage = getCurrentStage(worker);
      const needsDispatch =
        worker.deferredExecution === true ||
        options.instruction !== undefined ||
        !currentStage ||
        getStageRequirementVersion(currentStage) !== reqVer ||
        currentStage.settlement !== 'settled' ||
        currentStage.executed !== true ||
        currentStage.outcome !== 'completed';

      const existingGoal =
        worker.goalMode === 'goal' && worker.goalId
          ? await this.#runtime.getGoal({
              projectId: this.#projectId,
              sessionId: worker.sessionId,
              workspace: this.#workspace,
              goalId: worker.goalId,
              includeTerminal: true,
            })
          : undefined;
      if (existingGoal?.status === 'cancelled') {
        throw new SecretaryError(
          'WORK_CANCELLED',
          `Goal "${existingGoal.goalId}" is cancelled; cannot resume.`
        );
      }

      // Verify worker session loadability and interruption state BEFORE any Goal mutation.
      let workerSession: RuntimeSession | undefined;
      if (needsDispatch) {
        workerSession = await this.#ensureWorkerLoaded(worker);
        if (workerSession.status === 'interrupted') {
          throw new SecretaryError(
            'SESSION_INTERRUPTED',
            `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution.`
          );
        }
      }

      let goalStatus: SessionGoal['status'] | undefined;
      let nextGoalId = worker.goalId;

      if (existingGoal) {
        if (
          existingGoal.status === 'paused' ||
          existingGoal.status === 'blocked' ||
          existingGoal.status === 'waiting'
        ) {
          const resumedGoal = await this.#runtime.resumeGoal({
            projectId: this.#projectId,
            sessionId: worker.sessionId,
            workspace: this.#workspace,
            goalId: existingGoal.goalId,
            expectedRevision: existingGoal.revision,
          });
          goalStatus = resumedGoal.status;
        } else if (existingGoal.status === 'completed' && needsDispatch) {
          const createdGoal = await this.#runtime.createGoal({
            projectId: this.#projectId,
            sessionId: worker.sessionId,
            workspace: this.#workspace,
            text: effectiveRequirement,
          });
          nextGoalId = createdGoal.goalId;
          goalStatus = createdGoal.status;
        } else {
          goalStatus = existingGoal.status;
        }
      }

      const now = new Date().toISOString();

      if (!needsDispatch) {
        await this.#store.mutate((draft) => {
          const latest = draft.workers[worker.sessionId];
          if (!latest) {
            throw new SecretaryError('STORE_CORRUPT', `Worker "${worker.sessionId}" missing.`);
          }
          const copy = { ...latest };
          delete copy.pausedAt;
          delete copy.pauseReason;
          if (options.setFocus !== false && requireTurnObservation) {
            draft.focusedSessionId = worker.sessionId;
            if (this.#activeMainTurn) {
              this.#activeMainTurn.focusUpdatedByTurn = true;
            }
          }
          draft.workers[worker.sessionId] = {
            ...copy,
            lifecycleStatus: 'active',
            deferredExecution: false,
            ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
            updatedAt: now,
          };
        });

        const updated = this.#store.getSnapshot().workers[worker.sessionId];
        if (updated) {
          this.#recordObservedWorkers([updated]);
        }
        this.#followUpManager.onWorkerOrStoreChanged();

        return Object.freeze({
          sessionId: worker.sessionId,
          assignmentSeq: worker.assignmentSeq,
          title: worker.title,
          lifecycleStatus: 'active' as const,
          requirementVersion: reqVer,
          stageVersion: worker.currentStageVersion,
          dispatched: false,
          ...(goalStatus !== undefined ? { goalStatus } : {}),
          resumedAt: now,
        });
      }

      if (!workerSession) {
        workerSession = await this.#ensureWorkerLoaded(worker);
      }

      const brief = buildResumeDispatchBrief({
        requirementVersion: reqVer,
        effectiveRequirement,
        ...(worker.pendingAnswerInstruction !== undefined
          ? { pendingAnswerInstruction: worker.pendingAnswerInstruction }
          : {}),
        ...(options.instruction !== undefined ? { instruction: options.instruction } : {}),
      });
      const sourceRequest =
        this.#activeMainTurn?.originalUserRequest ?? getWorkerOriginalUserRequest(worker);

      this.#pendingAutoContinuation.delete(worker.sessionId);
      const deliveryId = randomUUID();
      this.#getOrCreatePendingBuffer(worker.sessionId, deliveryId);
      let receipt: RuntimeDeliveryReceipt;
      try {
        receipt = await workerSession.deliver(brief, { deliveryId });
      } catch (error) {
        this.#pendingDeliveries.delete(deliveryId);
        throw error;
      }
      this.#trackDeliveryReceipt(worker.sessionId, receipt);

      let committedStage: PersistedWorkerStageRecord;
      try {
        committedStage = await this.#store.mutate((draft) => {
          const latest = draft.workers[worker.sessionId];
          if (!latest) {
            throw new SecretaryError('STORE_CORRUPT', `Worker "${worker.sessionId}" missing.`);
          }
          const stageVer = latest.currentStageVersion + 1;
          const buf = this.#pendingDeliveries.get(deliveryId);
          const builtStage = buildStageFromBuffer({
            stageVersion: stageVer,
            requirementVersion: reqVer,
            stageKind: 'resume',
            deliveryId,
            originalUserRequest: sourceRequest,
            taskBrief: brief,
            acceptedAt: receipt.acceptedAt,
            ...(receipt.executionId !== undefined
              ? { initialExecutionId: receipt.executionId }
              : {}),
            initialRunId: receipt.runId,
            ...(buf !== undefined ? { buffer: buf } : {}),
          });
          const copy = { ...latest };
          delete copy.pausedAt;
          delete copy.pauseReason;
          delete copy.pendingAnswerInstruction;
          if (options.setFocus !== false && requireTurnObservation) {
            draft.focusedSessionId = worker.sessionId;
            if (this.#activeMainTurn) {
              this.#activeMainTurn.focusUpdatedByTurn = true;
            }
          }
          this.#invalidateWorkerOpenItemsInDraft(draft, worker.sessionId, 'work_resumed', now);
          draft.workers[worker.sessionId] = {
            ...copy,
            lifecycleStatus: 'active',
            deferredExecution: false,
            ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
            updatedAt: now,
            currentStageVersion: stageVer,
            stages: appendBoundedStage(latest.stages, builtStage),
          };
          this.#followUpManager.rebindTargetStageOnDraft(draft, {
            sessionId: worker.sessionId,
            stageVersion: stageVer,
            deliveryId,
            ...(builtStage.executionId !== undefined
              ? { executionId: builtStage.executionId }
              : {}),
            now,
          });
          return builtStage;
        });
      } catch (storeError) {
        this.#unreconciledStageErrors.set(worker.sessionId, {
          deliveryId,
          stageVersion: worker.currentStageVersion + 1,
          reason:
            'Secretary persistence failed after Runtime accepted resume dispatch; reopen to reconcile.',
        });
        throw storeError;
      }
      this.#unreconciledStageErrors.delete(worker.sessionId);

      const updated = this.#store.getSnapshot().workers[worker.sessionId];
      if (updated) {
        this.#recordObservedWorkers([updated]);
      }

      return Object.freeze({
        sessionId: worker.sessionId,
        assignmentSeq: worker.assignmentSeq,
        title: worker.title,
        lifecycleStatus: 'active' as const,
        requirementVersion: reqVer,
        stageVersion: committedStage.stageVersion,
        dispatched: true,
        deliveryId,
        ...(committedStage.executionId !== undefined
          ? { executionId: committedStage.executionId }
          : {}),
        initialStatus: receipt.initialStatus,
        ...(goalStatus !== undefined ? { goalStatus } : {}),
        resumedAt: now,
      });
    });
  }

  async #cancelWorkInternal(
    options: CancelWorkOptions,
    requireTurnObservation: boolean
  ): Promise<CancelWorkResult> {
    this.#assertOpen();
    this.#assertNotBackgroundTurn(requireTurnObservation);
    const initialWorker = await this.#requireOwnedWorker(options.sessionId);

    return this.#withWorkerLock(initialWorker.sessionId, async () => {
      const worker = await this.#requireOwnedWorker(initialWorker.sessionId);
      this.#assertWorkerEligibleForTurnOperation({
        worker,
        requireTurnObservation,
        ...(options.expectedRequirementVersion !== undefined
          ? { expectedRequirementVersion: options.expectedRequirementVersion }
          : {}),
        ...(options.expectedStageVersion !== undefined
          ? { expectedStageVersion: options.expectedStageVersion }
          : {}),
      });

      const reqVer = getWorkerRequirementVersion(worker);
      const priorCompletedStage = [...worker.stages]
        .reverse()
        .find(
          (s) => s.settlement === 'settled' && s.executed === true && s.outcome === 'completed'
        );

      const lifecycle = getWorkerLifecycleStatus(worker);
      if (lifecycle === 'cancelled') {
        return Object.freeze({
          sessionId: worker.sessionId,
          assignmentSeq: worker.assignmentSeq,
          title: worker.title,
          lifecycleStatus: 'cancelled' as const,
          alreadyCancelled: true,
          requirementVersion: reqVer,
          stageVersion: worker.currentStageVersion,
          stoppedExecution: false,
          alreadyEnteredHostPossible: worker.stages.some((s) => s.executed === true),
          ...(priorCompletedStage !== undefined
            ? { priorCompletedStageVersion: priorCompletedStage.stageVersion }
            : {}),
          withdrawnDeliveryIds: Object.freeze([]),
          cancelledAt: worker.cancelledAt ?? worker.updatedAt,
        });
      }

      // Cancel non-terminal Goal FIRST; if Goal transition fails, leave execution & store intact.
      let goalStatus: SessionGoal['status'] | undefined;
      let goalAlreadyTerminal: boolean | undefined;
      if (worker.goalMode === 'goal' && worker.goalId) {
        const goal = await this.#runtime.getGoal({
          projectId: this.#projectId,
          sessionId: worker.sessionId,
          workspace: this.#workspace,
          goalId: worker.goalId,
          includeTerminal: true,
        });
        if (goal) {
          if (!isTerminalGoal(goal.status)) {
            const cancelledGoal = await this.#runtime.cancelGoal({
              projectId: this.#projectId,
              sessionId: worker.sessionId,
              workspace: this.#workspace,
              goalId: goal.goalId,
              expectedRevision: goal.revision,
            });
            goalStatus = cancelledGoal.status;
            goalAlreadyTerminal = false;
          } else {
            goalStatus = goal.status;
            goalAlreadyTerminal = true;
          }
        }
      }

      const { stopResult, withdrawnDeliveryIds } = await this.#stopAndWithdrawOldWorkerWork(worker);
      const now = new Date().toISOString();

      await this.#store.mutate((draft) => {
        const latest = draft.workers[worker.sessionId];
        if (!latest) {
          throw new SecretaryError('STORE_CORRUPT', `Worker "${worker.sessionId}" missing.`);
        }
        const withWithdrawn = this.#markWithdrawnStagesOnWorker(latest, withdrawnDeliveryIds, now);
        if (draft.focusedSessionId === worker.sessionId) {
          delete draft.focusedSessionId;
        }
        this.#invalidateWorkerOpenItemsInDraft(draft, worker.sessionId, 'work_cancelled', now);
        const copy = { ...withWithdrawn };
        delete copy.pendingAnswerInstruction;
        draft.workers[worker.sessionId] = {
          ...copy,
          lifecycleStatus: 'cancelled',
          deferredExecution: false,
          cancelledAt: now,
          ...(options.reason !== undefined ? { cancelReason: options.reason } : {}),
          updatedAt: now,
        };
        this.#followUpManager.runSyncPropagation(draft, now);
      });
      this.#followUpManager.onWorkerOrStoreChanged();

      const updated = this.#store.getSnapshot().workers[worker.sessionId];
      if (updated) {
        this.#recordObservedWorkers([updated]);
      }

      const stoppedExecution = stopResult?.stopRequested === true;
      const alreadyEnteredHostPossible =
        (stoppedExecution &&
          (stopResult.stage === 'in_host' || stopResult.stage === 'host_finished')) ||
        worker.stages.some((s) => s.executed === true);

      return Object.freeze({
        sessionId: worker.sessionId,
        assignmentSeq: worker.assignmentSeq,
        title: worker.title,
        lifecycleStatus: 'cancelled' as const,
        alreadyCancelled: false,
        requirementVersion: reqVer,
        stageVersion: worker.currentStageVersion,
        stoppedExecution,
        ...(stoppedExecution && stopResult.executionId
          ? { stoppedExecutionId: stopResult.executionId }
          : {}),
        ...(stopResult !== undefined ? { stopResult } : {}),
        alreadyEnteredHostPossible,
        ...(priorCompletedStage !== undefined
          ? { priorCompletedStageVersion: priorCompletedStage.stageVersion }
          : {}),
        withdrawnDeliveryIds: Object.freeze(withdrawnDeliveryIds),
        ...(goalStatus !== undefined ? { goalStatus } : {}),
        ...(goalAlreadyTerminal !== undefined ? { goalAlreadyTerminal } : {}),
        cancelledAt: now,
      });
    });
  }

  async #withdrawWorkDeliveryInternal(
    sessionId: string,
    deliveryId: string,
    requireTurnObservation: boolean
  ): Promise<WithdrawWorkDeliveryResult> {
    this.#assertOpen();
    this.#assertNotBackgroundTurn(requireTurnObservation);
    const initialWorker = await this.#requireOwnedWorker(sessionId);
    const trimmedDeliveryId = deliveryId.trim();
    if (
      typeof deliveryId !== 'string' ||
      deliveryId.includes('\0') ||
      trimmedDeliveryId.length === 0
    ) {
      throw new SecretaryError(
        'INVALID_CONFIG',
        'deliveryId must be a non-empty string without NUL bytes.'
      );
    }

    return this.#withWorkerLock(initialWorker.sessionId, async () => {
      const worker = await this.#requireOwnedWorker(initialWorker.sessionId);
      this.#assertWorkerEligibleForTurnOperation({
        worker,
        requireTurnObservation,
      });

      const loaded = this.#openWorkers.get(worker.sessionId);
      if (!loaded || loaded.isUnloaded) {
        const withdrawResult: RuntimeWithdrawResult = {
          deliveryId: trimmedDeliveryId,
          withdrawn: false,
          status: 'not_found',
          reason: 'session_unloaded',
        };
        return Object.freeze({
          sessionId: worker.sessionId,
          deliveryId: trimmedDeliveryId,
          withdrawResult,
        });
      }

      const withdrawResult = loaded.withdrawDelivery(trimmedDeliveryId);
      let matchedStageVersion: number | undefined;
      if (withdrawResult.withdrawn) {
        const now = new Date().toISOString();
        const buf = this.#getOrCreatePendingBuffer(worker.sessionId, trimmedDeliveryId);
        buf.settlement = 'cancelled_pre_exec';
        buf.executed = false;
        buf.outcome = 'aborted';
        buf.reasonCode = 'delivery_withdrawn';
        buf.settledAt = now;

        await this.#store.mutate((draft) => {
          const latest = draft.workers[worker.sessionId];
          if (!latest) return;
          const stage = latest.stages.find(
            (s) => s.deliveryId === trimmedDeliveryId || s.latestDeliveryId === trimmedDeliveryId
          );
          if (stage) {
            matchedStageVersion = stage.stageVersion;
          }
          draft.workers[worker.sessionId] = {
            ...this.#markWithdrawnStagesOnWorker(latest, [trimmedDeliveryId], now),
            updatedAt: now,
          };
        });
      }

      const updated = this.#store.getSnapshot().workers[worker.sessionId];
      if (updated) {
        this.#recordObservedWorkers([updated]);
      }

      return Object.freeze({
        sessionId: worker.sessionId,
        deliveryId: trimmedDeliveryId,
        withdrawResult,
        ...(matchedStageVersion !== undefined ? { stageVersion: matchedStageVersion } : {}),
      });
    });
  }

  async #setWorkFocusInternal(
    sessionId: string | null,
    requireTurnObservation: boolean
  ): Promise<SetWorkFocusResult> {
    this.#assertOpen();
    this.#assertNotBackgroundTurn(requireTurnObservation);
    if (sessionId === null) {
      await this.#store.mutate((draft) => {
        delete draft.focusedSessionId;
      });
      if (this.#activeMainTurn) {
        this.#activeMainTurn.focusUpdatedByTurn = true;
      }
      return Object.freeze({ focusedSessionId: null });
    }

    const worker = await this.#requireOwnedWorker(sessionId);
    this.#assertWorkerEligibleForTurnOperation({
      worker,
      requireTurnObservation,
    });
    if (getWorkerLifecycleStatus(worker) === 'cancelled') {
      throw new SecretaryError(
        'WORK_CANCELLED',
        `Cannot focus cancelled work "${worker.sessionId}".`
      );
    }

    await this.#store.mutate((draft) => {
      draft.focusedSessionId = worker.sessionId;
    });
    if (this.#activeMainTurn) {
      this.#activeMainTurn.focusUpdatedByTurn = true;
    }

    return Object.freeze({
      focusedSessionId: worker.sessionId,
      assignmentSeq: worker.assignmentSeq,
      title: worker.title,
    });
  }

  async #stopWorkerExecutionInternal(
    sessionId: string,
    expectedExecutionId: string,
    requireTurnObservation: boolean,
    guards?: {
      readonly expectedStageVersion?: number;
      readonly expectedRequirementVersion?: number;
    }
  ): Promise<RuntimeStopExecutionResult> {
    this.#assertOpen();
    this.#assertNotBackgroundTurn(requireTurnObservation);
    const worker = await this.#requireOwnedWorker(sessionId);
    this.#assertWorkerEligibleForTurnOperation({
      worker,
      requireTurnObservation,
      ...(guards?.expectedRequirementVersion !== undefined
        ? { expectedRequirementVersion: guards.expectedRequirementVersion }
        : {}),
      ...(guards?.expectedStageVersion !== undefined
        ? { expectedStageVersion: guards.expectedStageVersion }
        : {}),
    });

    const trimmedExecId = expectedExecutionId.trim();
    if (
      typeof expectedExecutionId !== 'string' ||
      expectedExecutionId.includes('\0') ||
      trimmedExecId.length === 0
    ) {
      throw new SecretaryError(
        'INVALID_CONFIG',
        'expectedExecutionId must be a non-empty string without NUL bytes.'
      );
    }

    // Refuse weak IDs explicitly.
    const isKnownWeakId =
      trimmedExecId === worker.sessionId ||
      worker.stages.some(
        (s) =>
          s.deliveryId === trimmedExecId ||
          s.latestDeliveryId === trimmedExecId ||
          s.runId === trimmedExecId
      );
    if (isKnownWeakId) {
      return Object.freeze({
        executionId: trimmedExecId,
        stopRequested: false,
        alreadyStopping: false,
        reason: 'execution_mismatch',
      });
    }

    const loaded = this.#openWorkers.get(worker.sessionId);
    if (!loaded || loaded.isUnloaded) {
      return Object.freeze({
        executionId: trimmedExecId,
        stopRequested: false,
        alreadyStopping: false,
        reason: 'session_unloaded',
      });
    }

    return loaded.stopExecution(trimmedExecId);
  }

  createCoordinator(): SecretaryToolCoordinator {
    return {
      delegateWork: async (
        params: DelegateWorkToolParams,
        toolCallId?: string
      ): Promise<DelegateWorkToolResult> => {
        this.#assertOpen();
        const originalUserRequest = this.#getActiveOriginalUserRequest();
        const turn = this.#activeMainTurn;
        const slot = turn ? this.#allocateDelegationSlot(turn, toolCallId) : undefined;

        try {
          const availableRefs = Object.keys(this.#workerProfiles);
          const profileRef = params.capabilityProfileRef
            ? validateSafeId('capabilityProfileRef', params.capabilityProfileRef)
            : (this.#defaultWorkerProfileRef ??
              (availableRefs.length === 1 ? availableRefs[0] : undefined));

          if (!profileRef) {
            throw new SecretaryError(
              'PROFILE_NOT_FOUND',
              `capabilityProfileRef is required because ${availableRefs.length} profiles are configured (${availableRefs.join(', ') || 'none'}).`
            );
          }
          const profile = this.#workerProfiles[profileRef];
          if (!profile) {
            throw new SecretaryError(
              'PROFILE_NOT_AUTHORIZED',
              `Unknown or unauthorized worker capability profile "${profileRef}".`
            );
          }

          const workerSessionId = randomUUID();
          const deliveryId = randomUUID();
          const enableAskUser =
            this.#questionConfig.enabled &&
            this.#questionConfig.enableForWorkers &&
            profile.allowAskUser !== false;
          const hostOpts = buildWorkerRuntimeHostOptions({
            profileRef,
            profile,
            context: {
              projectId: this.#projectId,
              workspace: this.#workspace,
              sessionId: workerSessionId,
              mode: 'create',
            },
            magpie: this.#options.workerMagpie ?? this.#options.magpie,
            ...(enableAskUser
              ? { askUserToolFactory: this.#createWorkerAskUserFactory(workerSessionId) }
              : {}),
          });

          const workerSession = await this.#runtime.createSession({
            sessionId: workerSessionId,
            project: { projectId: this.#projectId, workspace: this.#workspace },
            ...hostOpts,
          });
          this.#openWorkers.set(workerSessionId, workerSession);

          let goal: SessionGoal | undefined;
          const goalMode: 'none' | 'goal' = params.useGoal === true ? 'goal' : 'none';
          try {
            if (goalMode === 'goal') {
              goal = await this.#runtime.createGoal({
                projectId: this.#projectId,
                sessionId: workerSessionId,
                workspace: this.#workspace,
                text: params.goalText ?? params.taskBrief,
              });
            }

            // Preserve trusted in-turn tool call order for assignmentSeq without serializing worker execution.
            if (turn && slot) {
              for (let i = 0; i < slot.orderIndex; i++) {
                const prev = turn.delegationSlots[i];
                if (prev) {
                  await prev.done;
                }
              }
            }

            this.#getOrCreatePendingBuffer(workerSessionId, deliveryId);
            let receipt: RuntimeDeliveryReceipt;
            try {
              receipt = await workerSession.deliver(params.taskBrief, { deliveryId });
            } catch (error) {
              this.#pendingDeliveries.delete(deliveryId);
              throw error;
            }

            this.#trackDeliveryReceipt(workerSessionId, receipt);

            const now = new Date().toISOString();
            const initialHistory: PersistedRequirementRevision = {
              requirementVersion: 1,
              mode: 'initial',
              changeSummary: params.taskBrief,
              effectiveRequirement: params.taskBrief,
              sourceUserRequest: originalUserRequest,
              ...(turn?.deliveryId !== undefined ? { sourceDeliveryId: turn.deliveryId } : {}),
              recordedAt: now,
            };

            const { assignmentSeq, stage } = await this.#store.mutate((draft) => {
              const seq = draft.nextAssignmentSeq;
              draft.nextAssignmentSeq = seq + 1;

              const buf = this.#pendingDeliveries.get(deliveryId);
              const builtStage = buildStageFromBuffer({
                stageVersion: 1,
                requirementVersion: 1,
                stageKind: 'delegate',
                deliveryId,
                originalUserRequest,
                taskBrief: params.taskBrief,
                acceptedAt: receipt.acceptedAt,
                ...(receipt.executionId !== undefined
                  ? { initialExecutionId: receipt.executionId }
                  : {}),
                initialRunId: receipt.runId,
                ...(buf !== undefined ? { buffer: buf } : {}),
              });

              const activeTurn = this.#activeMainTurn;
              if (activeTurn) {
                activeTurn.delegatedSessionIds.push(workerSessionId);
                if (params.setFocus === true) {
                  draft.focusedSessionId = workerSessionId;
                  activeTurn.focusUpdatedByTurn = true;
                } else if (params.setFocus !== false) {
                  if (
                    activeTurn.delegatedSessionIds.length === 1 &&
                    !activeTurn.hadExplicitFocusBeforeTurn
                  ) {
                    draft.focusedSessionId = workerSessionId;
                  } else if (
                    activeTurn.delegatedSessionIds.length > 1 &&
                    !activeTurn.focusUpdatedByTurn &&
                    !activeTurn.hadExplicitFocusBeforeTurn
                  ) {
                    delete draft.focusedSessionId;
                  }
                }
              }

              const hasVerifiedDeliverable =
                builtStage.resultId !== undefined ||
                (builtStage.assistantEntryIds.length > 0 &&
                  builtStage.entryAssociation === 'associated');
              if (
                builtStage.settlement === 'settled' &&
                builtStage.executed === true &&
                builtStage.outcome === 'completed' &&
                hasVerifiedDeliverable
              ) {
                draft.lastCompletedSessionId = workerSessionId;
                draft.lastCompletedAt = builtStage.settledAt ?? now;
              }

              draft.workers[workerSessionId] = {
                sessionId: workerSessionId,
                assignmentSeq: seq,
                title: params.title,
                capabilityProfileRef: profileRef,
                goalMode,
                ...(goal !== undefined ? { goalId: goal.goalId } : {}),
                lifecycleStatus: 'active',
                requirementVersion: 1,
                originalRequirement: params.taskBrief,
                originalUserRequest,
                effectiveRequirement: params.taskBrief,
                deferredExecution: false,
                requirementHistory: [initialHistory],
                createdAt: now,
                updatedAt: now,
                currentStageVersion: 1,
                stages: [builtStage],
              };

              return { assignmentSeq: seq, stage: builtStage };
            });

            const committedWorker = this.#store.getSnapshot().workers[workerSessionId];
            if (committedWorker) {
              this.#recordObservedWorkers([committedWorker]);
            }

            return {
              sessionId: workerSessionId,
              assignmentSeq,
              title: params.title,
              capabilityProfileRef: profileRef,
              requirementVersion: 1,
              stageVersion: 1,
              deliveryId,
              ...(stage.executionId !== undefined ? { executionId: stage.executionId } : {}),
              initialStatus: receipt.initialStatus,
              goalMode,
              ...(goal !== undefined ? { goalId: goal.goalId } : {}),
              acceptedAt: receipt.acceptedAt,
            };
          } catch (error) {
            await workerSession.unload().catch(() => undefined);
            this.#openWorkers.delete(workerSessionId);
            throw error;
          }
        } finally {
          if (slot && !slot.settled) {
            slot.settled = true;
            slot.resolveDone();
          }
        }
      },

      listWorks: async (params: ListWorksToolParams): Promise<ListWorksToolResult> => {
        this.#assertOpen();
        const limit = params.limit ?? 10;
        const listOrder = params.sortBy ?? 'priority';
        const includeCancelled = params.includeCancelled ?? true;

        const storeSnap = this.#store.getSnapshot();
        const rawWorkers = Object.values(storeSnap.workers);
        const summaries = await Promise.all(rawWorkers.map((w) => this.#buildWorkerSummary(w)));

        let filtered = summaries;
        if (!includeCancelled) {
          filtered = filtered.filter((item) => item.lifecycleStatus !== 'cancelled');
        }
        if (params.lifecycleStatus !== undefined) {
          filtered = filtered.filter((item) => item.lifecycleStatus === params.lifecycleStatus);
        }
        const sorted = sortWorkerSummaries(filtered, listOrder);
        const q = params.query?.toLowerCase();
        const matched = q
          ? sorted.filter(
              (item) =>
                item.title.toLowerCase().includes(q) ||
                item.originalRequirement.toLowerCase().includes(q) ||
                item.effectiveRequirement.toLowerCase().includes(q) ||
                item.originalUserRequest.toLowerCase().includes(q) ||
                item.sessionId.toLowerCase().includes(q) ||
                String(item.assignmentSeq) === q ||
                `#${item.assignmentSeq}` === q
            )
          : sorted;

        const returnedItems = matched.slice(0, limit);
        const returnedRecords = returnedItems
          .map((item) => storeSnap.workers[item.sessionId])
          .filter((w): w is PersistedManagedWorkerRecord => w !== undefined);
        this.#recordObservedWorkers(returnedRecords);

        return {
          totalManaged: summaries.length,
          ...(storeSnap.focusedSessionId !== undefined
            ? { focusedSessionId: storeSnap.focusedSessionId }
            : {}),
          ...(storeSnap.lastCompletedSessionId !== undefined
            ? { lastCompletedSessionId: storeSnap.lastCompletedSessionId }
            : {}),
          ...(storeSnap.lastCompletedAt !== undefined
            ? { lastCompletedAt: storeSnap.lastCompletedAt }
            : {}),
          listOrder,
          availableProfileRefs: Object.keys(this.#workerProfiles),
          items: returnedItems,
        };
      },

      getWorkStatus: async (sessionId: string): Promise<SecretaryWorkerSummary> => {
        this.#assertOpen();
        const worker = await this.#requireOwnedWorker(sessionId);
        this.#recordObservedWorkers([worker]);
        return this.#buildWorkerSummary(worker);
      },

      readWorkResult: async (
        sessionId: string,
        options?: ReadWorkResultOptions
      ): Promise<SecretaryWorkResultView> => {
        this.#assertOpen();
        const worker = await this.#requireOwnedWorker(sessionId);
        this.#recordObservedWorkers([worker]);
        const result = await this.#resolveWorkResult(worker, options);
        this.#markUntrustedExternalContentIfForeground(hasUntrustedWorkerResultPayload(result));
        return result;
      },

      continueWork: async (params: ContinueWorkToolParams): Promise<ContinueWorkToolResult> => {
        this.#assertOpen();
        const originalUserRequest = this.#getActiveOriginalUserRequest();
        const initialWorker = await this.#requireOwnedWorker(params.sessionId);

        return this.#withWorkerLock(initialWorker.sessionId, async () => {
          const worker = await this.#requireOwnedWorker(initialWorker.sessionId);
          this.#assertWorkerEligibleForTurnOperation({
            worker,
            requireTurnObservation: true,
            ...(params.expectedRequirementVersion !== undefined
              ? { expectedRequirementVersion: params.expectedRequirementVersion }
              : {}),
            ...(params.expectedStageVersion !== undefined
              ? { expectedStageVersion: params.expectedStageVersion }
              : {}),
          });

          const lifecycle = getWorkerLifecycleStatus(worker);
          if (lifecycle === 'cancelled') {
            throw new SecretaryError(
              'WORK_CANCELLED',
              `Worker "${worker.sessionId}" is cancelled and cannot be continued.`
            );
          }
          if (lifecycle === 'paused') {
            throw new SecretaryError(
              'WORK_PAUSED',
              `Worker "${worker.sessionId}" is paused; resume it with resume_work before continuing.`
            );
          }

          if (this.#unreconciledStageErrors.has(worker.sessionId)) {
            throw new SecretaryError(
              'STAGE_CONFLICT',
              `Worker "${worker.sessionId}" has an unreconciled persistence failure after Runtime acceptance; close and reopen to reconcile before continuing.`
            );
          }

          const runtimeSummary = await this.#runtime.getSession({
            projectId: this.#projectId,
            sessionId: worker.sessionId,
            workspace: this.#workspace,
          });
          if (runtimeSummary?.status === 'interrupted') {
            throw new SecretaryError(
              'SESSION_INTERRUPTED',
              `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution before continuing.`
            );
          }

          const workerSession = await this.#ensureWorkerLoaded(worker);
          if (workerSession.status === 'interrupted') {
            throw new SecretaryError(
              'SESSION_INTERRUPTED',
              `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution before continuing.`
            );
          }

          let createdGoal: SessionGoal | undefined;
          let nextGoalMode = worker.goalMode;
          let nextGoalId = worker.goalId;
          if (params.useGoal === true) {
            const existingGoal = await this.#runtime.getGoal({
              projectId: this.#projectId,
              sessionId: worker.sessionId,
              workspace: this.#workspace,
              includeTerminal: false,
            });
            if (!existingGoal) {
              createdGoal = await this.#runtime.createGoal({
                projectId: this.#projectId,
                sessionId: worker.sessionId,
                workspace: this.#workspace,
                text: params.goalText ?? params.instruction,
              });
              nextGoalMode = 'goal';
              nextGoalId = createdGoal.goalId;
            }
          }

          const phaseMode = params.phaseMode ?? 'new_stage';
          const reqVer = getWorkerRequirementVersion(worker);
          const continuesStageVersion =
            phaseMode === 'existing_stage' && worker.currentStageVersion > 0
              ? worker.currentStageVersion
              : undefined;

          this.#pendingAutoContinuation.delete(worker.sessionId);
          const deliveryId = randomUUID();
          this.#getOrCreatePendingBuffer(worker.sessionId, deliveryId);
          let receipt: RuntimeDeliveryReceipt;
          try {
            receipt = await workerSession.deliver(params.instruction, { deliveryId });
          } catch (error) {
            this.#pendingDeliveries.delete(deliveryId);
            throw error;
          }

          this.#trackDeliveryReceipt(worker.sessionId, receipt);

          let stage: PersistedWorkerStageRecord;
          try {
            stage = await this.#store.mutate((draft) => {
              const latestWorker = draft.workers[worker.sessionId];
              if (!latestWorker) {
                throw new SecretaryError(
                  'STORE_CORRUPT',
                  `Worker "${worker.sessionId}" missing during continueWork commit.`
                );
              }
              const stageVer = latestWorker.currentStageVersion + 1;
              const buf = this.#pendingDeliveries.get(deliveryId);
              const builtStage = buildStageFromBuffer({
                stageVersion: stageVer,
                requirementVersion: reqVer,
                stageKind: 'continue',
                ...(continuesStageVersion !== undefined ? { continuesStageVersion } : {}),
                deliveryId,
                originalUserRequest,
                taskBrief: params.instruction,
                acceptedAt: receipt.acceptedAt,
                ...(receipt.executionId !== undefined
                  ? { initialExecutionId: receipt.executionId }
                  : {}),
                initialRunId: receipt.runId,
                ...(buf !== undefined ? { buffer: buf } : {}),
              });
              if (params.setFocus !== false) {
                draft.focusedSessionId = worker.sessionId;
                if (this.#activeMainTurn) {
                  this.#activeMainTurn.focusUpdatedByTurn = true;
                }
              }
              const nowIso = new Date().toISOString();
              this.#invalidateWorkerOpenItemsInDraft(
                draft,
                worker.sessionId,
                'work_continued',
                nowIso
              );
              const copy = { ...latestWorker };
              delete copy.pendingAnswerInstruction;
              draft.workers[worker.sessionId] = {
                ...copy,
                goalMode: nextGoalMode,
                ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
                updatedAt: nowIso,
                currentStageVersion: stageVer,
                stages: appendBoundedStage(latestWorker.stages, builtStage),
              };
              return builtStage;
            });
          } catch (storeError) {
            this.#unreconciledStageErrors.set(worker.sessionId, {
              deliveryId,
              stageVersion: worker.currentStageVersion + 1,
              reason:
                'Secretary persistence failed after Runtime accepted continuation; outcome cannot be verified without reopening.',
            });
            throw storeError;
          }
          this.#unreconciledStageErrors.delete(worker.sessionId);

          const updated = this.#store.getSnapshot().workers[worker.sessionId];
          if (updated) {
            this.#recordObservedWorkers([updated]);
          }

          return {
            sessionId: worker.sessionId,
            assignmentSeq: worker.assignmentSeq,
            title: worker.title,
            capabilityProfileRef: worker.capabilityProfileRef,
            requirementVersion: reqVer,
            stageVersion: stage.stageVersion,
            phaseMode,
            deliveryId,
            ...(stage.executionId !== undefined ? { executionId: stage.executionId } : {}),
            initialStatus: receipt.initialStatus,
            ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
            acceptedAt: receipt.acceptedAt,
          };
        });
      },

      reviseWork: async (params: ReviseWorkToolParams): Promise<ReviseWorkToolResult> => {
        this.#assertOpen();
        const originalUserRequest = this.#getActiveOriginalUserRequest();
        const initialWorker = await this.#requireOwnedWorker(params.sessionId);

        return this.#withWorkerLock(initialWorker.sessionId, async () => {
          const worker = await this.#requireOwnedWorker(initialWorker.sessionId);
          this.#assertWorkerEligibleForTurnOperation({
            worker,
            requireTurnObservation: true,
            ...(params.expectedRequirementVersion !== undefined
              ? { expectedRequirementVersion: params.expectedRequirementVersion }
              : {}),
            ...(params.expectedStageVersion !== undefined
              ? { expectedStageVersion: params.expectedStageVersion }
              : {}),
          });

          const lifecycle = getWorkerLifecycleStatus(worker);
          if (lifecycle === 'cancelled') {
            throw new SecretaryError(
              'WORK_CANCELLED',
              `Worker "${worker.sessionId}" is cancelled and cannot be revised.`
            );
          }
          if (lifecycle === 'paused' && params.dispatch === true) {
            throw new SecretaryError(
              'WORK_PAUSED',
              `Worker "${worker.sessionId}" is paused; omit dispatch or set dispatch=false to record revision without waking, or call resume_work.`
            );
          }
          if (this.#unreconciledStageErrors.has(worker.sessionId)) {
            throw new SecretaryError(
              'STAGE_CONFLICT',
              `Worker "${worker.sessionId}" has an unreconciled persistence failure; reopen before revising.`
            );
          }

          this.#assertProfileAuthorized(worker.capabilityProfileRef);

          const runtimeSummary = await this.#runtime.getSession({
            projectId: this.#projectId,
            sessionId: worker.sessionId,
            workspace: this.#workspace,
          });
          if (runtimeSummary?.status === 'interrupted') {
            throw new SecretaryError(
              'SESSION_INTERRUPTED',
              `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution before revising.`
            );
          }

          const prevReqVer = getWorkerRequirementVersion(worker);
          const nextReqVer = prevReqVer + 1;
          const prevEffective = getWorkerEffectiveRequirement(worker);
          const nextEffective =
            params.mode === 'append'
              ? computeAppendedRequirement(prevEffective, params.instruction)
              : computeReplacedRequirement(params.updatedRequirement ?? '');

          const shouldDispatch = lifecycle === 'active' && params.dispatch !== false;

          const existingGoal =
            worker.goalMode === 'goal' && worker.goalId
              ? await this.#runtime.getGoal({
                  projectId: this.#projectId,
                  sessionId: worker.sessionId,
                  workspace: this.#workspace,
                  goalId: worker.goalId,
                  includeTerminal: true,
                })
              : undefined;
          if (existingGoal?.status === 'cancelled') {
            throw new SecretaryError(
              'WORK_CANCELLED',
              `Goal "${existingGoal.goalId}" is cancelled; cannot revise.`
            );
          }

          // When dispatching, load worker session and check interruption BEFORE any Goal mutation or stop/withdraw.
          let workerSession: RuntimeSession | undefined;
          if (shouldDispatch) {
            workerSession = await this.#ensureWorkerLoaded(worker);
            if (workerSession.status === 'interrupted') {
              throw new SecretaryError(
                'SESSION_INTERRUPTED',
                `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution.`
              );
            }
          }

          // Update or create Goal BEFORE stopping old execution so Goal failures never damage running state.
          let nextGoalId = worker.goalId;
          let updatedGoalRevision: number | undefined;
          if (existingGoal) {
            const targetGoalText = params.goalText ?? nextEffective;
            if (!isTerminalGoal(existingGoal.status)) {
              const updatedGoal = await this.#runtime.updateGoal({
                projectId: this.#projectId,
                sessionId: worker.sessionId,
                workspace: this.#workspace,
                goalId: existingGoal.goalId,
                expectedRevision: existingGoal.revision,
                text: targetGoalText,
              });
              updatedGoalRevision = updatedGoal.revision;
            } else if (shouldDispatch) {
              const newGoal = await this.#runtime.createGoal({
                projectId: this.#projectId,
                sessionId: worker.sessionId,
                workspace: this.#workspace,
                text: targetGoalText,
              });
              nextGoalId = newGoal.goalId;
              updatedGoalRevision = newGoal.revision;
            }
          }

          const { stopResult, withdrawnDeliveryIds } =
            await this.#stopAndWithdrawOldWorkerWork(worker);

          const now = new Date().toISOString();
          const revRecord: PersistedRequirementRevision = {
            requirementVersion: nextReqVer,
            mode: params.mode,
            changeSummary: params.instruction,
            effectiveRequirement: nextEffective,
            sourceUserRequest: originalUserRequest,
            ...(this.#activeMainTurn?.deliveryId !== undefined
              ? { sourceDeliveryId: this.#activeMainTurn.deliveryId }
              : {}),
            recordedAt: now,
          };

          if (!shouldDispatch) {
            await this.#store.mutate((draft) => {
              const latest = draft.workers[worker.sessionId];
              if (!latest) {
                throw new SecretaryError('STORE_CORRUPT', `Worker "${worker.sessionId}" missing.`);
              }
              const withWithdrawn = this.#markWithdrawnStagesOnWorker(
                latest,
                withdrawnDeliveryIds,
                now
              );
              const existingHistory = getWorkerRequirementHistory(withWithdrawn);
              if (params.setFocus !== false) {
                draft.focusedSessionId = worker.sessionId;
                if (this.#activeMainTurn) {
                  this.#activeMainTurn.focusUpdatedByTurn = true;
                }
              }
              this.#invalidateWorkerOpenItemsInDraft(
                draft,
                worker.sessionId,
                'requirement_revised_deferred',
                now
              );
              const copy = { ...withWithdrawn };
              delete copy.pendingAnswerInstruction;
              draft.workers[worker.sessionId] = {
                ...copy,
                ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
                requirementVersion: nextReqVer,
                originalRequirement: getWorkerOriginalRequirement(withWithdrawn),
                originalUserRequest: getWorkerOriginalUserRequest(withWithdrawn),
                effectiveRequirement: nextEffective,
                deferredExecution: true,
                requirementHistory: appendBoundedRequirementHistory(existingHistory, revRecord),
                updatedAt: now,
              };
              this.#followUpManager.runSyncPropagation(draft, now);
            });
            this.#followUpManager.onWorkerOrStoreChanged();

            const updated = this.#store.getSnapshot().workers[worker.sessionId];
            if (updated) {
              this.#recordObservedWorkers([updated]);
            }

            return {
              sessionId: worker.sessionId,
              assignmentSeq: worker.assignmentSeq,
              title: worker.title,
              mode: params.mode,
              lifecycleStatus: lifecycle,
              requirementVersion: nextReqVer,
              effectiveRequirement: nextEffective,
              stageVersion: worker.currentStageVersion,
              dispatched: false,
              deferredExecution: true,
              ...(stopResult?.stopRequested && stopResult.executionId
                ? { stoppedPriorExecutionId: stopResult.executionId }
                : {}),
              withdrawnDeliveryIds: Object.freeze(withdrawnDeliveryIds),
              ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
              ...(updatedGoalRevision !== undefined ? { goalRevision: updatedGoalRevision } : {}),
              acceptedAt: now,
            };
          }

          if (!workerSession) {
            workerSession = await this.#ensureWorkerLoaded(worker);
          }

          const dispatchBrief = buildRevisionDispatchBrief({
            requirementVersion: nextReqVer,
            mode: params.mode,
            instruction: params.instruction,
            effectiveRequirement: nextEffective,
          });

          const deliveryId = randomUUID();
          this.#getOrCreatePendingBuffer(worker.sessionId, deliveryId);
          let receipt: RuntimeDeliveryReceipt;
          try {
            receipt = await workerSession.deliver(dispatchBrief, { deliveryId });
          } catch (error) {
            this.#pendingDeliveries.delete(deliveryId);
            throw error;
          }
          this.#trackDeliveryReceipt(worker.sessionId, receipt);

          let committedStage: PersistedWorkerStageRecord;
          try {
            committedStage = await this.#store.mutate((draft) => {
              const latest = draft.workers[worker.sessionId];
              if (!latest) {
                throw new SecretaryError('STORE_CORRUPT', `Worker "${worker.sessionId}" missing.`);
              }
              const withWithdrawn = this.#markWithdrawnStagesOnWorker(
                latest,
                withdrawnDeliveryIds,
                now
              );
              const existingHistory = getWorkerRequirementHistory(withWithdrawn);
              const stageVer = withWithdrawn.currentStageVersion + 1;
              const buf = this.#pendingDeliveries.get(deliveryId);
              const builtStage = buildStageFromBuffer({
                stageVersion: stageVer,
                requirementVersion: nextReqVer,
                stageKind: 'revise',
                deliveryId,
                originalUserRequest,
                taskBrief: dispatchBrief,
                acceptedAt: receipt.acceptedAt,
                ...(receipt.executionId !== undefined
                  ? { initialExecutionId: receipt.executionId }
                  : {}),
                initialRunId: receipt.runId,
                ...(buf !== undefined ? { buffer: buf } : {}),
              });
              if (params.setFocus !== false) {
                draft.focusedSessionId = worker.sessionId;
                if (this.#activeMainTurn) {
                  this.#activeMainTurn.focusUpdatedByTurn = true;
                }
              }
              this.#invalidateWorkerOpenItemsInDraft(
                draft,
                worker.sessionId,
                'requirement_revised',
                now
              );
              const copy = { ...withWithdrawn };
              delete copy.pendingAnswerInstruction;
              draft.workers[worker.sessionId] = {
                ...copy,
                ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
                requirementVersion: nextReqVer,
                originalRequirement: getWorkerOriginalRequirement(withWithdrawn),
                originalUserRequest: getWorkerOriginalUserRequest(withWithdrawn),
                effectiveRequirement: nextEffective,
                deferredExecution: false,
                requirementHistory: appendBoundedRequirementHistory(existingHistory, revRecord),
                updatedAt: now,
                currentStageVersion: stageVer,
                stages: appendBoundedStage(withWithdrawn.stages, builtStage),
              };
              this.#followUpManager.runSyncPropagation(draft, now);
              return builtStage;
            });
            this.#followUpManager.onWorkerOrStoreChanged();
          } catch (storeError) {
            this.#unreconciledStageErrors.set(worker.sessionId, {
              deliveryId,
              stageVersion: worker.currentStageVersion + 1,
              reason:
                'Secretary persistence failed after Runtime accepted revision dispatch; reopen to reconcile.',
            });
            throw storeError;
          }
          this.#unreconciledStageErrors.delete(worker.sessionId);

          const updated = this.#store.getSnapshot().workers[worker.sessionId];
          if (updated) {
            this.#recordObservedWorkers([updated]);
          }

          return {
            sessionId: worker.sessionId,
            assignmentSeq: worker.assignmentSeq,
            title: worker.title,
            mode: params.mode,
            lifecycleStatus: 'active',
            requirementVersion: nextReqVer,
            effectiveRequirement: nextEffective,
            stageVersion: committedStage.stageVersion,
            dispatched: true,
            deferredExecution: false,
            deliveryId,
            ...(committedStage.executionId !== undefined
              ? { executionId: committedStage.executionId }
              : {}),
            initialStatus: receipt.initialStatus,
            ...(stopResult?.stopRequested && stopResult.executionId
              ? { stoppedPriorExecutionId: stopResult.executionId }
              : {}),
            withdrawnDeliveryIds: Object.freeze(withdrawnDeliveryIds),
            ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
            ...(updatedGoalRevision !== undefined ? { goalRevision: updatedGoalRevision } : {}),
            acceptedAt: receipt.acceptedAt,
          };
        });
      },

      retryWork: async (params: RetryWorkToolParams): Promise<RetryWorkToolResult> => {
        this.#assertOpen();
        const originalUserRequest = this.#getActiveOriginalUserRequest();
        const initialWorker = await this.#requireOwnedWorker(params.sessionId);

        return this.#withWorkerLock(initialWorker.sessionId, async () => {
          const worker = await this.#requireOwnedWorker(initialWorker.sessionId);
          this.#assertWorkerEligibleForTurnOperation({
            worker,
            requireTurnObservation: true,
            ...(params.expectedRequirementVersion !== undefined
              ? { expectedRequirementVersion: params.expectedRequirementVersion }
              : {}),
            ...(params.expectedStageVersion !== undefined
              ? { expectedStageVersion: params.expectedStageVersion }
              : {}),
          });

          const lifecycle = getWorkerLifecycleStatus(worker);
          if (lifecycle === 'cancelled') {
            throw new SecretaryError(
              'WORK_CANCELLED',
              `Worker "${worker.sessionId}" is cancelled and cannot be retried.`
            );
          }
          if (lifecycle === 'paused') {
            throw new SecretaryError(
              'WORK_PAUSED',
              `Worker "${worker.sessionId}" is paused; resume it with resume_work before retrying.`
            );
          }
          if (this.#unreconciledStageErrors.has(worker.sessionId)) {
            throw new SecretaryError(
              'STAGE_CONFLICT',
              `Worker "${worker.sessionId}" has an unreconciled persistence error; reopen before retrying.`
            );
          }

          this.#assertProfileAuthorized(worker.capabilityProfileRef);

          const runtimeSummary = await this.#runtime.getSession({
            projectId: this.#projectId,
            sessionId: worker.sessionId,
            workspace: this.#workspace,
          });
          if (runtimeSummary?.status === 'interrupted') {
            throw new SecretaryError(
              'SESSION_INTERRUPTED',
              `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution before retrying.`
            );
          }

          const currentStage = getCurrentStage(worker);
          if (currentStage?.settlement === 'pending' && params.replaceActive !== true) {
            throw new SecretaryError(
              'STAGE_CONFLICT',
              `Worker "${worker.sessionId}" currently has pending stage v${currentStage.stageVersion}; stop it first or pass replaceActive=true.`
            );
          }

          const existingGoal =
            worker.goalMode === 'goal' && worker.goalId
              ? await this.#runtime.getGoal({
                  projectId: this.#projectId,
                  sessionId: worker.sessionId,
                  workspace: this.#workspace,
                  goalId: worker.goalId,
                  includeTerminal: true,
                })
              : undefined;
          if (existingGoal?.status === 'cancelled') {
            throw new SecretaryError(
              'WORK_CANCELLED',
              `Goal "${existingGoal.goalId}" is cancelled; cannot retry.`
            );
          }

          // Load and verify worker session BEFORE any Goal transition or stop/withdraw side effect.
          const workerSession = await this.#ensureWorkerLoaded(worker);
          if (workerSession.status === 'interrupted') {
            throw new SecretaryError(
              'SESSION_INTERRUPTED',
              `Worker "${worker.sessionId}" is interrupted and requires explicit interruption resolution.`
            );
          }

          const reqVer = getWorkerRequirementVersion(worker);
          const effectiveRequirement = getWorkerEffectiveRequirement(worker);

          let nextGoalId = worker.goalId;
          if (existingGoal) {
            if (existingGoal.status === 'blocked' || existingGoal.status === 'waiting') {
              await this.#runtime.resumeGoal({
                projectId: this.#projectId,
                sessionId: worker.sessionId,
                workspace: this.#workspace,
                goalId: existingGoal.goalId,
                expectedRevision: existingGoal.revision,
              });
            } else if (existingGoal.status === 'completed') {
              const newGoal = await this.#runtime.createGoal({
                projectId: this.#projectId,
                sessionId: worker.sessionId,
                workspace: this.#workspace,
                text: effectiveRequirement,
              });
              nextGoalId = newGoal.goalId;
            }
          }

          let withdrawnDeliveryIds: string[] = [];
          if (params.replaceActive === true) {
            const stopped = await this.#stopAndWithdrawOldWorkerWork(worker);
            withdrawnDeliveryIds = stopped.withdrawnDeliveryIds;
          }

          const retryBrief = buildRetryDispatchBrief({
            requirementVersion: reqVer,
            effectiveRequirement,
            ...(params.note !== undefined ? { note: params.note } : {}),
          });

          const deliveryId = randomUUID();
          this.#getOrCreatePendingBuffer(worker.sessionId, deliveryId);
          let receipt: RuntimeDeliveryReceipt;
          try {
            receipt = await workerSession.deliver(retryBrief, { deliveryId });
          } catch (error) {
            this.#pendingDeliveries.delete(deliveryId);
            throw error;
          }
          this.#trackDeliveryReceipt(worker.sessionId, receipt);

          const now = new Date().toISOString();
          let committedStage: PersistedWorkerStageRecord;
          try {
            committedStage = await this.#store.mutate((draft) => {
              const latest = draft.workers[worker.sessionId];
              if (!latest) {
                throw new SecretaryError('STORE_CORRUPT', `Worker "${worker.sessionId}" missing.`);
              }
              const withWithdrawn = this.#markWithdrawnStagesOnWorker(
                latest,
                withdrawnDeliveryIds,
                now
              );
              const stageVer = withWithdrawn.currentStageVersion + 1;
              const buf = this.#pendingDeliveries.get(deliveryId);
              const builtStage = buildStageFromBuffer({
                stageVersion: stageVer,
                requirementVersion: reqVer,
                stageKind: 'retry',
                deliveryId,
                originalUserRequest,
                taskBrief: retryBrief,
                acceptedAt: receipt.acceptedAt,
                ...(receipt.executionId !== undefined
                  ? { initialExecutionId: receipt.executionId }
                  : {}),
                initialRunId: receipt.runId,
                ...(buf !== undefined ? { buffer: buf } : {}),
              });
              if (params.setFocus !== false) {
                draft.focusedSessionId = worker.sessionId;
                if (this.#activeMainTurn) {
                  this.#activeMainTurn.focusUpdatedByTurn = true;
                }
              }
              this.#invalidateWorkerOpenItemsInDraft(draft, worker.sessionId, 'work_retried', now);
              const copy = { ...withWithdrawn };
              delete copy.pendingAnswerInstruction;
              draft.workers[worker.sessionId] = {
                ...copy,
                ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
                deferredExecution: false,
                updatedAt: now,
                currentStageVersion: stageVer,
                stages: appendBoundedStage(withWithdrawn.stages, builtStage),
              };
              this.#followUpManager.runSyncPropagation(draft, now);
              return builtStage;
            });
            this.#followUpManager.onWorkerOrStoreChanged();
          } catch (storeError) {
            this.#unreconciledStageErrors.set(worker.sessionId, {
              deliveryId,
              stageVersion: worker.currentStageVersion + 1,
              reason:
                'Secretary persistence failed after Runtime accepted retry dispatch; reopen to reconcile.',
            });
            throw storeError;
          }
          this.#unreconciledStageErrors.delete(worker.sessionId);

          const updated = this.#store.getSnapshot().workers[worker.sessionId];
          if (updated) {
            this.#recordObservedWorkers([updated]);
          }

          return {
            sessionId: worker.sessionId,
            assignmentSeq: worker.assignmentSeq,
            title: worker.title,
            requirementVersion: reqVer,
            effectiveRequirement,
            stageVersion: committedStage.stageVersion,
            deliveryId,
            ...(committedStage.executionId !== undefined
              ? { executionId: committedStage.executionId }
              : {}),
            initialStatus: receipt.initialStatus,
            withdrawnDeliveryIds: Object.freeze(withdrawnDeliveryIds),
            ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
            acceptedAt: receipt.acceptedAt,
          };
        });
      },

      pauseWork: (options) => this.#pauseWorkInternal(options, true),
      resumeWork: (options) => this.#resumeWorkInternal(options, true),
      cancelWork: (options) => this.#cancelWorkInternal(options, true),
      withdrawWorkDelivery: (sessionId, deliveryId) =>
        this.#withdrawWorkDeliveryInternal(sessionId, deliveryId, true),
      stopWorkerExecution: (sessionId, expectedExecutionId, guards) =>
        this.#stopWorkerExecutionInternal(sessionId, expectedExecutionId, true, guards),
      setWorkFocus: (sessionId) => this.#setWorkFocusInternal(sessionId, true),
    };
  }

  createQuestionCoordinator(): QuestionToolCoordinator {
    return {
      recordWorkerQuestion: async (params) => {
        this.#assertOpen();
        const worker = await this.#requireOwnedWorker(params.workerSessionId);
        const now = new Date().toISOString();
        const questionId = `q-${randomUUID()}`;
        const stage = getCurrentStage(worker);
        const stageVer = stage?.stageVersion ?? worker.currentStageVersion;

        let goalId = worker.goalId;
        let goalRevision: number | undefined;
        if (worker.goalMode === 'goal' && worker.goalId) {
          const goal = await this.#runtime
            .getGoal({
              projectId: this.#projectId,
              sessionId: worker.sessionId,
              workspace: this.#workspace,
              goalId: worker.goalId,
              includeTerminal: true,
            })
            .catch(() => undefined);
          if (goal) {
            goalId = goal.goalId;
            goalRevision = goal.revision;
          }
        }

        await this.#store.mutate((draft) => {
          const latestWorker = draft.workers[worker.sessionId];
          if (!latestWorker || getWorkerLifecycleStatus(latestWorker) === 'cancelled') {
            throw new SecretaryError(
              'WORK_CANCELLED',
              `Worker "${worker.sessionId}" is cancelled and cannot ask questions.`
            );
          }
          const dup = (draft.questions ?? []).some(
            (q) =>
              q.askerRole === 'worker' &&
              q.sourceSessionId === worker.sessionId &&
              ((params.activeRun.executionId !== undefined &&
                q.executionId === params.activeRun.executionId) ||
                (params.activeRun.deliveryId !== undefined &&
                  q.deliveryId === params.activeRun.deliveryId)) &&
              q.status !== 'superseded' &&
              q.status !== 'cancelled'
          );
          if (dup) {
            throw new SecretaryError(
              'QUESTION_CONFLICT',
              `Worker "${worker.sessionId}" already recorded a question for this execution.`
            );
          }
          const record: PersistedQuestionRecord = {
            questionId,
            askerRole: 'worker',
            sourceSessionId: worker.sessionId,
            assignmentSeq: latestWorker.assignmentSeq,
            workTitle: latestWorker.title,
            requirementVersion: getWorkerRequirementVersion(latestWorker),
            stageVersion: stageVer,
            ...(params.activeRun.executionId !== undefined
              ? { executionId: params.activeRun.executionId }
              : {}),
            ...(params.activeRun.deliveryId !== undefined
              ? { deliveryId: params.activeRun.deliveryId }
              : {}),
            toolCallId: params.toolCallId,
            ...(goalId !== undefined ? { goalId } : {}),
            ...(goalRevision !== undefined ? { goalRevision } : {}),
            question: params.question,
            ...(params.context !== undefined ? { context: params.context } : {}),
            ...(params.options !== undefined ? { options: [...params.options] } : {}),
            status: 'pending_secretary',
            stageSettled: false,
            createdAt: now,
            updatedAt: now,
          };
          draft.questions = appendBoundedQuestion(draft.questions, record);
        });

        return {
          recorded: true,
          questionId,
          status: 'pending_secretary',
          routedTo: 'secretary',
          instruction:
            'Question recorded asynchronously. Do not call goal_complete or duplicate ask_user; stop now and await the answer.',
        };
      },

      recordSecretaryQuestion: async (params) => {
        this.#assertOpen();
        const now = new Date().toISOString();
        const questionId = `q-${randomUUID()}`;
        const relatedKey = params.relatedQuestionId ?? '__direct__';

        const created = await this.#store.mutate((draft) => {
          const dupInRun = (draft.questions ?? []).some(
            (q) =>
              q.askerRole === 'secretary' &&
              params.activeRun.executionId !== undefined &&
              q.executionId === params.activeRun.executionId &&
              (q.linkedWorkerQuestionId ?? '__direct__') === relatedKey &&
              q.status === 'pending_user'
          );
          if (dupInRun) {
            throw new SecretaryError(
              'QUESTION_CONFLICT',
              'A matching user question was already recorded in this turn.'
            );
          }

          let targetSessionId: string | undefined;
          let assignmentSeq: number | undefined;
          let workTitle: string | undefined;
          let requirementVersion: number | undefined;
          let stageVersion: number | undefined;

          if (params.relatedQuestionId !== undefined) {
            const existingQuestions = draft.questions ?? [];
            const idx = existingQuestions.findIndex(
              (q) => q.questionId === params.relatedQuestionId
            );
            if (idx < 0) {
              throw new SecretaryError(
                'QUESTION_NOT_FOUND',
                `Related question "${params.relatedQuestionId}" was not found.`
              );
            }
            const workerQ = existingQuestions[idx];
            if (workerQ?.askerRole !== 'worker') {
              throw new SecretaryError(
                'QUESTION_MISMATCH',
                `Related question "${params.relatedQuestionId}" is not a worker question.`
              );
            }
            if (workerQ.status !== 'pending_secretary' || !workerQ.stageSettled) {
              throw new SecretaryError(
                'QUESTION_NOT_PENDING',
                `Related question "${params.relatedQuestionId}" is not pending secretary escalation (status=${workerQ.status}).`
              );
            }
            const worker = draft.workers[workerQ.sourceSessionId];
            if (!worker || getWorkerLifecycleStatus(worker) === 'cancelled') {
              throw new SecretaryError(
                'WORK_CANCELLED',
                `Worker "${workerQ.sourceSessionId}" is cancelled or missing.`
              );
            }
            if (
              workerQ.requirementVersion !== undefined &&
              getWorkerRequirementVersion(worker) !== workerQ.requirementVersion
            ) {
              throw new SecretaryError(
                'REQUIREMENT_CONFLICT',
                `Worker "${worker.sessionId}" requirementVersion changed since question was asked.`
              );
            }
            if (
              workerQ.stageVersion !== undefined &&
              worker.currentStageVersion !== workerQ.stageVersion
            ) {
              throw new SecretaryError(
                'STAGE_CONFLICT',
                `Worker "${worker.sessionId}" stageVersion changed since question was asked.`
              );
            }

            targetSessionId = worker.sessionId;
            assignmentSeq = worker.assignmentSeq;
            workTitle = worker.title;
            requirementVersion = workerQ.requirementVersion;
            stageVersion = workerQ.stageVersion;

            const updatedWorkerQ: PersistedQuestionRecord = {
              ...workerQ,
              status: 'escalated_to_user',
              escalatedToQuestionId: questionId,
              updatedAt: now,
            };
            const nextQs = [...existingQuestions];
            nextQs[idx] = updatedWorkerQ;
            draft.questions = nextQs;
          }

          const userQuestion: PersistedQuestionRecord = {
            questionId,
            askerRole: 'secretary',
            sourceSessionId: this.#secretarySessionId,
            ...(targetSessionId !== undefined ? { targetSessionId } : {}),
            ...(params.relatedQuestionId !== undefined
              ? { linkedWorkerQuestionId: params.relatedQuestionId }
              : {}),
            ...(assignmentSeq !== undefined ? { assignmentSeq } : {}),
            ...(workTitle !== undefined ? { workTitle } : {}),
            ...(requirementVersion !== undefined ? { requirementVersion } : {}),
            ...(stageVersion !== undefined ? { stageVersion } : {}),
            ...(params.activeRun.executionId !== undefined
              ? { executionId: params.activeRun.executionId }
              : {}),
            ...(params.activeRun.deliveryId !== undefined
              ? { deliveryId: params.activeRun.deliveryId }
              : {}),
            toolCallId: params.toolCallId,
            question: params.question,
            ...(params.context !== undefined ? { context: params.context } : {}),
            ...(params.options !== undefined ? { options: [...params.options] } : {}),
            status: 'pending_user',
            stageSettled: true,
            createdAt: now,
            updatedAt: now,
          };
          draft.questions = appendBoundedQuestion(draft.questions, userQuestion);
          return userQuestion;
        });

        if (
          this.#activeBackgroundTurn &&
          ((params.activeRun.executionId !== undefined &&
            this.#activeBackgroundTurn.executionId === params.activeRun.executionId) ||
            (params.activeRun.deliveryId !== undefined &&
              this.#activeBackgroundTurn.deliveryId === params.activeRun.deliveryId))
        ) {
          this.#activeBackgroundTurn.askedQuestionIds.push(created.questionId);
        }

        return {
          recorded: true,
          questionId: created.questionId,
          status: 'pending_user',
          routedTo: 'user',
          ...(created.linkedWorkerQuestionId !== undefined
            ? { linkedWorkerQuestionId: created.linkedWorkerQuestionId }
            : {}),
          instruction:
            'Question recorded for user decision. Do not assume an answer or proceed as completed; wait for the user reply.',
        };
      },

      answerQuestionFromTool: async (options) => {
        const snap = this.#store.getSnapshot();
        const existing = (snap.questions ?? []).find((q) => q.questionId === options.questionId);
        const answeredBy: 'secretary' | 'user' =
          this.#activeMainOrigin === 'host_background'
            ? 'secretary'
            : existing?.status === 'pending_user'
              ? 'user'
              : 'secretary';
        const res = await this.#answerQuestionInternal(
          options,
          answeredBy,
          options.activeRun?.executionId
        );
        if (this.#activeBackgroundTurn) {
          this.#activeBackgroundTurn.answeredQuestionIds.push(res.questionId);
        }
        return res;
      },

      listQuestionsFromTool: async (options) => {
        this.#assertOpen();
        const snap = this.#store.getSnapshot();
        const all = (snap.questions ?? []).map((q) => evaluateQuestionActionability(q, snap));
        const filtered = all.filter((q) => {
          if (options.status !== undefined) {
            if (q.status !== options.status) return false;
          } else if (options.includeResolved !== true) {
            if (q.status !== 'pending_secretary' && q.status !== 'pending_user') {
              return false;
            }
          }
          if (options.sessionId !== undefined) {
            if (
              q.sourceSessionId !== options.sessionId &&
              q.targetSessionId !== options.sessionId
            ) {
              return false;
            }
          }
          return true;
        });
        const limit = options.limit ?? 20;
        const items = filtered.slice(0, limit);
        const workersToRecord = items
          .map((q) => {
            const wid = q.askerRole === 'worker' ? q.sourceSessionId : q.targetSessionId;
            return wid ? snap.workers[wid] : undefined;
          })
          .filter((w): w is PersistedManagedWorkerRecord => w !== undefined);
        this.#recordObservedWorkers(workersToRecord);
        this.#markUntrustedExternalContentIfForeground(hasUntrustedQuestionPayload(items));
        return {
          total: filtered.length,
          items,
        };
      },

      silenceCurrentTurn: async (params) => {
        this.#assertOpen();
        if (
          this.#activeMainOrigin !== 'host_background' ||
          params.activeRun?.origin !== 'host_background' ||
          !params.activeRun.executionId
        ) {
          throw new SecretaryError(
            'SILENCE_FORBIDDEN',
            'silence_turn is only allowed during host_background turns and can never silence foreground user replies.'
          );
        }
        const execId = params.activeRun.executionId;
        if (this.#activeBackgroundTurn && this.#activeBackgroundTurn.askedQuestionIds.length > 0) {
          throw new SecretaryError(
            'SILENCE_FORBIDDEN',
            'Cannot silence a turn that raised a user question via ask_user.'
          );
        }
        const snap = this.#store.getSnapshot();
        if (
          (snap.questions ?? []).some(
            (q) => q.executionId === execId && q.status === 'pending_user'
          )
        ) {
          throw new SecretaryError(
            'SILENCE_FORBIDDEN',
            'Cannot silence a turn with an active pending_user question.'
          );
        }
        if (this.#activeBackgroundTurn) {
          const batchIds = new Set(this.#activeBackgroundTurn.batchFeedbackIds);
          const qById = new Map((snap.questions ?? []).map((q) => [q.questionId, q]));
          for (const fb of snap.pendingFeedbacks ?? []) {
            if (!batchIds.has(fb.feedbackId) || fb.kind !== 'question' || !fb.questionId) {
              continue;
            }
            const q = qById.get(fb.questionId);
            if (q && q.status === 'pending_secretary') {
              throw new SecretaryError(
                'SILENCE_FORBIDDEN',
                `Cannot silence turn while worker question "${q.questionId}" remains unresolved; answer via session_answer or escalate via ask_user.`
              );
            }
          }
          this.#activeBackgroundTurn.silenced = true;
        }
        this.#silencedExecutions.set(execId, params.reason);
        return {
          silenced: true,
          executionId: execId,
          reason: params.reason,
        };
      },
    };
  }

  async #answerQuestionInternal(
    options: AnswerQuestionOptions,
    answeredBy: 'secretary' | 'user' | 'host',
    answerSourceExecutionId?: string
  ): Promise<AnswerQuestionResult> {
    this.#assertOpen();
    if (
      typeof options.questionId !== 'string' ||
      options.questionId.includes('\0') ||
      options.questionId.trim().length === 0
    ) {
      throw new SecretaryError('INVALID_CONFIG', 'questionId must be a non-empty string.');
    }
    if (
      typeof options.answer !== 'string' ||
      options.answer.includes('\0') ||
      options.answer.trim().length === 0
    ) {
      throw new SecretaryError('INVALID_CONFIG', 'answer must be a non-empty string.');
    }
    const questionId = options.questionId.trim();
    const answerText = options.answer.trim();

    const snap0 = this.#store.getSnapshot();
    const rawQ0 = (snap0.questions ?? []).find((q) => q.questionId === questionId);
    if (!rawQ0) {
      throw new SecretaryError('QUESTION_NOT_FOUND', `Question "${questionId}" was not found.`);
    }
    if (
      rawQ0.status !== 'pending_secretary' &&
      rawQ0.status !== 'escalated_to_user' &&
      rawQ0.status !== 'pending_user'
    ) {
      throw new SecretaryError(
        'QUESTION_NOT_PENDING',
        `Question "${questionId}" is no longer pending (status="${rawQ0.status}").`
      );
    }

    // Direct Secretary->User question (no linked worker question)
    if (rawQ0.askerRole === 'secretary' && !rawQ0.linkedWorkerQuestionId) {
      if (
        options.expectedSessionId !== undefined &&
        options.expectedSessionId !== this.#secretarySessionId
      ) {
        throw new SecretaryError(
          'QUESTION_MISMATCH',
          `Question "${questionId}" belongs to main secretary "${this.#secretarySessionId}", not "${options.expectedSessionId}".`
        );
      }
      if (
        options.expectedRequirementVersion !== undefined ||
        options.expectedStageVersion !== undefined
      ) {
        throw new SecretaryError(
          'QUESTION_MISMATCH',
          `Question "${questionId}" is a direct secretary question without worker requirement/stage versions.`
        );
      }
      const now = new Date().toISOString();
      await this.#store.mutate((draft) => {
        const list = draft.questions ?? [];
        const idx = list.findIndex((q) => q.questionId === questionId);
        if (idx < 0) {
          throw new SecretaryError('QUESTION_NOT_FOUND', `Question "${questionId}" missing.`);
        }
        const cur = list[idx];
        if (cur?.status !== 'pending_user') {
          throw new SecretaryError(
            'QUESTION_NOT_PENDING',
            `Question "${questionId}" is no longer pending (status="${cur?.status ?? 'missing'}").`
          );
        }
        const nextList = [...list];
        nextList[idx] = {
          ...cur,
          status: 'answered',
          answer: answerText,
          answeredBy,
          answeredAt: now,
          ...(answerSourceExecutionId !== undefined ? { answerSourceExecutionId } : {}),
          updatedAt: now,
        };
        draft.questions = nextList;
      });
      return Object.freeze({
        questionId,
        targetSessionId: this.#secretarySessionId,
        askerRole: 'secretary' as const,
        status: 'answered' as const,
        answeredBy,
        dispatched: false,
        deferredWhilePaused: false,
        answeredAt: now,
      });
    }

    const workerQuestionId = rawQ0.linkedWorkerQuestionId ?? rawQ0.questionId;
    const workerSessionId =
      rawQ0.askerRole === 'worker' ? rawQ0.sourceSessionId : rawQ0.targetSessionId;
    if (!workerSessionId) {
      throw new SecretaryError(
        'STORE_CORRUPT',
        `Question "${questionId}" missing target worker sessionId.`
      );
    }
    if (options.expectedSessionId !== undefined && options.expectedSessionId !== workerSessionId) {
      throw new SecretaryError(
        'QUESTION_MISMATCH',
        `Question "${questionId}" targets worker "${workerSessionId}", not "${options.expectedSessionId}".`
      );
    }

    return this.#withWorkerLock(workerSessionId, async () => {
      const worker = await this.#requireOwnedWorker(workerSessionId);
      const snap = this.#store.getSnapshot();
      const qs = snap.questions ?? [];
      const currentQ = qs.find((q) => q.questionId === questionId);
      const workerQ = qs.find((q) => q.questionId === workerQuestionId);
      if (!currentQ || !workerQ) {
        throw new SecretaryError(
          'QUESTION_NOT_FOUND',
          `Question "${questionId}" no longer exists.`
        );
      }
      if (
        (currentQ.status !== 'pending_secretary' &&
          currentQ.status !== 'escalated_to_user' &&
          currentQ.status !== 'pending_user') ||
        (workerQ.status !== 'pending_secretary' && workerQ.status !== 'escalated_to_user')
      ) {
        throw new SecretaryError(
          'QUESTION_NOT_PENDING',
          `Question "${questionId}" has already been resolved or superseded (status="${currentQ.status}").`
        );
      }
      if (!workerQ.stageSettled) {
        throw new SecretaryError(
          'QUESTION_CONFLICT',
          `Worker "${workerSessionId}" asking stage has not settled yet; wait before answering.`
        );
      }

      const now = new Date().toISOString();
      const lifecycle = getWorkerLifecycleStatus(worker);
      if (lifecycle === 'cancelled') {
        await this.#store.mutate((draft) => {
          this.#invalidateWorkerOpenItemsInDraft(draft, workerSessionId, 'work_cancelled', now);
        });
        throw new SecretaryError(
          'WORK_CANCELLED',
          `Work "${workerSessionId}" has been cancelled; late answer rejected without restarting.`
        );
      }

      const liveReqVer = getWorkerRequirementVersion(worker);
      if (
        options.expectedRequirementVersion !== undefined &&
        options.expectedRequirementVersion !== liveReqVer
      ) {
        throw new SecretaryError(
          'REQUIREMENT_CONFLICT',
          `Worker "${workerSessionId}" is at requirementVersion ${liveReqVer}, expected ${options.expectedRequirementVersion}.`
        );
      }
      if (workerQ.requirementVersion !== undefined && workerQ.requirementVersion !== liveReqVer) {
        await this.#store.mutate((draft) => {
          this.#invalidateWorkerOpenItemsInDraft(draft, workerSessionId, 'stale_requirement', now);
        });
        throw new SecretaryError(
          'REQUIREMENT_CONFLICT',
          `Question "${questionId}" was asked under requirementVersion v${workerQ.requirementVersion}, but work is now at v${liveReqVer}; late answer rejected without restarting.`
        );
      }

      const liveStageVer = worker.currentStageVersion;
      if (
        options.expectedStageVersion !== undefined &&
        options.expectedStageVersion !== liveStageVer
      ) {
        throw new SecretaryError(
          'STAGE_CONFLICT',
          `Worker "${workerSessionId}" is at stageVersion ${liveStageVer}, expected ${options.expectedStageVersion}.`
        );
      }
      if (workerQ.stageVersion !== undefined && workerQ.stageVersion !== liveStageVer) {
        await this.#store.mutate((draft) => {
          this.#invalidateWorkerOpenItemsInDraft(draft, workerSessionId, 'stale_stage', now);
        });
        throw new SecretaryError(
          'STAGE_CONFLICT',
          `Question "${questionId}" was asked under stageVersion v${workerQ.stageVersion}, but work is now at v${liveStageVer}; late answer rejected without stopping current execution.`
        );
      }

      const answerBrief = [
        `[Answer to Question ${workerQ.questionId} (Requirement v${liveReqVer}, Stage v${liveStageVer})]`,
        `Question: ${workerQ.question}`,
        `Answer (${answeredBy}): ${answerText}`,
        'Resume and complete the current effective requirement:',
        getWorkerEffectiveRequirement(worker),
      ].join('\n');

      const relatedIds = new Set<string>([
        currentQ.questionId,
        workerQ.questionId,
        ...(workerQ.escalatedToQuestionId ? [workerQ.escalatedToQuestionId] : []),
      ]);

      // Paused state obeys pause semantics: store answer + deferred resume without waking worker.
      if (lifecycle === 'paused') {
        await this.#store.mutate((draft) => {
          const latestWorker = draft.workers[workerSessionId];
          if (!latestWorker) {
            throw new SecretaryError('STORE_CORRUPT', `Worker "${workerSessionId}" missing.`);
          }
          if (draft.questions) {
            draft.questions = draft.questions.map((q) =>
              relatedIds.has(q.questionId)
                ? {
                    ...q,
                    status: 'answered' as const,
                    answer: answerText,
                    answeredBy,
                    answeredAt: now,
                    ...(answerSourceExecutionId !== undefined ? { answerSourceExecutionId } : {}),
                    deferredWhilePaused: true,
                    updatedAt: now,
                  }
                : q
            );
          }
          if (draft.pendingFeedbacks) {
            draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) =>
              fb.questionId === workerQ.questionId &&
              (fb.status === 'pending' || fb.status === 'processing')
                ? {
                    ...fb,
                    status: 'resolved_by_secretary' as const,
                    updatedAt: now,
                    resolvedAt: now,
                  }
                : fb
            );
          }
          draft.workers[workerSessionId] = {
            ...latestWorker,
            deferredExecution: true,
            pendingAnswerInstruction: answerBrief,
            updatedAt: now,
          };
        });

        return Object.freeze({
          questionId: currentQ.questionId,
          ...(currentQ.linkedWorkerQuestionId !== undefined
            ? { linkedWorkerQuestionId: currentQ.linkedWorkerQuestionId }
            : {}),
          targetSessionId: workerSessionId,
          askerRole: currentQ.askerRole,
          status: 'answered' as const,
          answeredBy,
          dispatched: false,
          deferredWhilePaused: true,
          stageVersion: liveStageVer,
          requirementVersion: liveReqVer,
          answeredAt: now,
        });
      }

      // Active worker: re-check permissions & interruption BEFORE Goal mutation or dispatch!
      this.#assertProfileAuthorized(worker.capabilityProfileRef);
      const runtimeSummary = await this.#runtime.getSession({
        projectId: this.#projectId,
        sessionId: workerSessionId,
        workspace: this.#workspace,
      });
      if (runtimeSummary?.status === 'interrupted') {
        throw new SecretaryError(
          'SESSION_INTERRUPTED',
          `Worker "${workerSessionId}" is interrupted and requires explicit interruption resolution before resuming.`
        );
      }

      const workerSession = await this.#ensureWorkerLoaded(worker);
      if (workerSession.status === 'interrupted') {
        throw new SecretaryError(
          'SESSION_INTERRUPTED',
          `Worker "${workerSessionId}" is interrupted and requires explicit interruption resolution before resuming.`
        );
      }

      if (worker.goalMode === 'goal' && worker.goalId) {
        const goal = await this.#runtime.getGoal({
          projectId: this.#projectId,
          sessionId: workerSessionId,
          workspace: this.#workspace,
          goalId: worker.goalId,
          includeTerminal: true,
        });
        if (goal) {
          if (goal.status === 'cancelled') {
            throw new SecretaryError('WORK_CANCELLED', `Goal "${goal.goalId}" is cancelled.`);
          }
          if (goal.status === 'waiting' || goal.status === 'paused' || goal.status === 'blocked') {
            await this.#runtime.resumeGoal({
              projectId: this.#projectId,
              sessionId: workerSessionId,
              workspace: this.#workspace,
              goalId: goal.goalId,
              expectedRevision: goal.revision,
            });
          }
        }
      }

      this.#pendingAutoContinuation.delete(workerSessionId);
      const deliveryId = randomUUID();
      this.#getOrCreatePendingBuffer(workerSessionId, deliveryId);
      let receipt: RuntimeDeliveryReceipt;
      try {
        receipt = await workerSession.deliver(answerBrief, { deliveryId });
      } catch (error) {
        this.#pendingDeliveries.delete(deliveryId);
        throw error;
      }
      this.#trackDeliveryReceipt(workerSessionId, receipt);

      const sourceRequest = getWorkerOriginalUserRequest(worker);
      const committedStage = await this.#store.mutate((draft) => {
        const latestWorker = draft.workers[workerSessionId];
        if (!latestWorker) {
          throw new SecretaryError('STORE_CORRUPT', `Worker "${workerSessionId}" missing.`);
        }
        const stageVer = latestWorker.currentStageVersion + 1;
        const buf = this.#pendingDeliveries.get(deliveryId);
        const builtStage = buildStageFromBuffer({
          stageVersion: stageVer,
          requirementVersion: liveReqVer,
          stageKind: 'answer_resume',
          continuesStageVersion: liveStageVer,
          deliveryId,
          originalUserRequest: sourceRequest,
          taskBrief: answerBrief,
          acceptedAt: receipt.acceptedAt,
          ...(receipt.executionId !== undefined ? { initialExecutionId: receipt.executionId } : {}),
          initialRunId: receipt.runId,
          ...(buf !== undefined ? { buffer: buf } : {}),
        });
        if (draft.questions) {
          draft.questions = draft.questions.map((q) =>
            relatedIds.has(q.questionId)
              ? {
                  ...q,
                  status: 'answered' as const,
                  answer: answerText,
                  answeredBy,
                  answeredAt: now,
                  ...(answerSourceExecutionId !== undefined ? { answerSourceExecutionId } : {}),
                  resumedDeliveryId: deliveryId,
                  ...(builtStage.executionId !== undefined
                    ? { resumedExecutionId: builtStage.executionId }
                    : {}),
                  resumedStageVersion: stageVer,
                  deferredWhilePaused: false,
                  updatedAt: now,
                }
              : q
          );
        }
        if (draft.pendingFeedbacks) {
          draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) =>
            fb.questionId === workerQ.questionId &&
            (fb.status === 'pending' || fb.status === 'processing')
              ? {
                  ...fb,
                  status: 'resolved_by_secretary' as const,
                  updatedAt: now,
                  resolvedAt: now,
                }
              : fb
          );
        }
        const copy = { ...latestWorker };
        delete copy.pendingAnswerInstruction;
        draft.workers[workerSessionId] = {
          ...copy,
          deferredExecution: false,
          updatedAt: now,
          currentStageVersion: stageVer,
          stages: appendBoundedStage(latestWorker.stages, builtStage),
        };
        this.#followUpManager.rebindTargetStageOnDraft(draft, {
          sessionId: workerSessionId,
          stageVersion: stageVer,
          deliveryId,
          ...(builtStage.executionId !== undefined ? { executionId: builtStage.executionId } : {}),
          now,
        });
        return builtStage;
      });

      const updated = this.#store.getSnapshot().workers[workerSessionId];
      if (updated) {
        this.#recordObservedWorkers([updated]);
      }

      return Object.freeze({
        questionId: currentQ.questionId,
        ...(currentQ.linkedWorkerQuestionId !== undefined
          ? { linkedWorkerQuestionId: currentQ.linkedWorkerQuestionId }
          : {}),
        targetSessionId: workerSessionId,
        askerRole: currentQ.askerRole,
        status: 'answered' as const,
        answeredBy,
        dispatched: true,
        deferredWhilePaused: false,
        deliveryId,
        ...(committedStage.executionId !== undefined
          ? { executionId: committedStage.executionId }
          : {}),
        stageVersion: committedStage.stageVersion,
        requirementVersion: liveReqVer,
        answeredAt: now,
      });
    });
  }

  #markUntrustedExternalContentIfForeground(hasUntrustedPayload: boolean): void {
    if (hasUntrustedPayload && this.#activeMainTurn && this.#activeMainOrigin === 'user') {
      this.#activeMainTurn.sawUntrustedWorkerContent = true;
    }
  }

  #isForegroundMemoryActiveForOrigin(origin: RuntimeRunOrigin | undefined): boolean {
    return (
      origin === 'user' &&
      this.#memoryConfig.enabled &&
      this.#memoryConfig.foregroundModel?.enabled === true &&
      this.#memoryStore.isAvailable()
    );
  }

  #abortTurnMemoryApprovals(turn: ActiveMainTurn): void {
    for (const controller of turn.activeMemoryApprovalControllers) {
      if (!controller.signal.aborted) {
        controller.abort();
      }
      this.#pendingMemoryApprovals.delete(controller);
    }
    turn.activeMemoryApprovalControllers.clear();
  }

  #onMainEngineEvent(deliveryId: string, event: EngineEvent): void {
    const turn = this.#activeMainTurn;
    if (!turn || turn.deliveryId !== deliveryId) {
      return;
    }
    if (event.type === 'turn_end') {
      if (turn.stagedMemoryStoreVersion !== undefined) {
        turn.seenMemoryStoreVersion = turn.stagedMemoryStoreVersion;
        turn.stagedMemoryStoreVersion = undefined;
      }
      for (const [memoryId, revision] of turn.stagedMemoryNotes.entries()) {
        turn.seenMemoryNotes.set(memoryId, revision);
      }
      turn.stagedMemoryNotes.clear();
    }
  }

  #getMemorySecretValues(): string[] {
    return collectConfiguredSecrets({
      magpie: this.#options.magpie,
      ...(this.#options.workerMagpie !== undefined
        ? { workerMagpie: this.#options.workerMagpie }
        : {}),
      workerProfiles: this.#workerProfiles,
      projectId: this.#projectId,
      workspace: this.#workspace,
    });
  }

  #assertNoConfiguredSecrets(fields: readonly (string | undefined)[]): void {
    const secrets = this.#getMemorySecretValues();
    if (secrets.length === 0) {
      return;
    }
    for (const field of fields) {
      if (typeof field !== 'string' || field.length === 0) {
        continue;
      }
      for (const secret of secrets) {
        if (field.includes(secret)) {
          throw new SecretaryError(
            'MEMORY_INVALID_INPUT',
            'Memory fields must not contain configured credentials or secret values.'
          );
        }
      }
    }
  }

  #requireActiveForegroundMemoryTurn(
    activeRun?: Parameters<MemoryToolCoordinator['searchOrBrowse']>[0]['activeRun']
  ): ActiveMainTurn {
    this.#assertOpen();
    if (this.#activeMainOrigin === 'host_background' || activeRun?.origin === 'host_background') {
      throw new SecretaryError(
        'BACKGROUND_FORBIDDEN',
        'Background processing turns cannot access foreground memory tools.'
      );
    }
    if (!this.#memoryConfig.enabled || this.#memoryConfig.foregroundModel?.enabled !== true) {
      throw new SecretaryError('MEMORY_DISABLED', 'Foreground model memory access is disabled.');
    }
    if (!this.#memoryStore.isAvailable()) {
      throw new SecretaryError('MEMORY_UNAVAILABLE', 'Personal memory store is unavailable.');
    }
    const turn = this.#activeMainTurn;
    if (
      activeRun?.origin !== 'user' ||
      this.#activeMainOrigin !== 'user' ||
      !turn ||
      activeRun.deliveryId !== turn.deliveryId ||
      activeRun.runId !== turn.runId
    ) {
      throw new SecretaryError(
        'MEMORY_AUTHORITY_FORBIDDEN',
        'Memory tools require an active trusted foreground user turn.'
      );
    }
    return turn;
  }

  async #requestTrustedUserWriteApproval(params: {
    readonly turn: ActiveMainTurn;
    readonly request: MemoryUserWriteApprovalRequest;
    readonly signal?: AbortSignal;
  }): Promise<void> {
    const { turn, request, signal } = params;
    const authorizer = this.#memoryConfig.foregroundModel?.authorizeUserWrite;
    if (!authorizer) {
      throw new SecretaryError(
        'MEMORY_AUTHORITY_FORBIDDEN',
        'Model cannot grant host_user / user_explicit authority without a trusted host approval handler.'
      );
    }
    if (turn.sawUntrustedWorkerContent) {
      throw new SecretaryError(
        'MEMORY_AUTHORITY_FORBIDDEN',
        'Cannot elevate memory write to user_explicit after reading untrusted worker result content in the same foreground turn.'
      );
    }
    if (signal?.aborted) {
      throw new SecretaryError('MEMORY_AUTHORITY_FORBIDDEN', 'Memory write approval aborted.');
    }

    const approvalController = new AbortController();
    this.#pendingMemoryApprovals.add(approvalController);
    turn.activeMemoryApprovalControllers.add(approvalController);

    const onExternalAbort = () => {
      if (!approvalController.signal.aborted) {
        approvalController.abort();
      }
    };
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const decision = await new Promise<unknown>((resolve, reject) => {
        if (approvalController.signal.aborted) {
          reject(
            new SecretaryError('MEMORY_AUTHORITY_FORBIDDEN', 'Memory write approval cancelled.')
          );
          return;
        }
        let settled = false;
        const onAbort = () => {
          if (settled) {
            return;
          }
          settled = true;
          reject(
            new SecretaryError(
              this.#closed ? 'SECRETARY_CLOSED' : 'MEMORY_AUTHORITY_FORBIDDEN',
              this.#closed
                ? 'SecretaryApp closed while awaiting user-explicit memory approval.'
                : 'Memory write approval cancelled or superseded by turn settlement.'
            )
          );
        };
        approvalController.signal.addEventListener('abort', onAbort, { once: true });

        Promise.resolve()
          .then(() => authorizer(request, approvalController.signal))
          .then(
            (res) => {
              if (settled) {
                return;
              }
              settled = true;
              approvalController.signal.removeEventListener('abort', onAbort);
              resolve(res);
            },
            (err) => {
              if (settled) {
                return;
              }
              settled = true;
              approvalController.signal.removeEventListener('abort', onAbort);
              reject(
                new SecretaryError(
                  'MEMORY_AUTHORITY_FORBIDDEN',
                  `Trusted host memory approval failed: ${err instanceof Error ? err.message : String(err)}`,
                  { cause: err }
                )
              );
            }
          );
      });

      if (this.#closed) {
        throw new SecretaryError('SECRETARY_CLOSED', 'SecretaryApp has been closed.');
      }
      if (approvalController.signal.aborted || signal?.aborted) {
        throw new SecretaryError('MEMORY_AUTHORITY_FORBIDDEN', 'Memory write approval aborted.');
      }
      if (
        this.#activeMainOrigin !== 'user' ||
        this.#activeMainTurn !== turn ||
        turn.sawUntrustedWorkerContent
      ) {
        throw new SecretaryError(
          'MEMORY_AUTHORITY_FORBIDDEN',
          'Foreground turn state changed before memory approval completed; late approval rejected.'
        );
      }
      if (!isPlainObject(decision) || typeof decision.approved !== 'boolean') {
        throw new SecretaryError(
          'MEMORY_AUTHORITY_FORBIDDEN',
          'Trusted host memory approval returned an invalid decision.'
        );
      }
      if (decision.approved !== true) {
        const reason =
          typeof decision.reason === 'string' && decision.reason.trim().length > 0
            ? decision.reason.trim()
            : 'User-explicit memory write was denied by host approval.';
        throw new SecretaryError('MEMORY_AUTHORITY_FORBIDDEN', reason);
      }
    } finally {
      signal?.removeEventListener('abort', onExternalAbort);
      turn.activeMemoryApprovalControllers.delete(approvalController);
      this.#pendingMemoryApprovals.delete(approvalController);
    }
  }

  createMemoryToolCoordinator(): MemoryToolCoordinator {
    return {
      searchOrBrowse: async (params: MemoryToolSearchParams): Promise<MemoryToolSearchOutcome> => {
        const turn = this.#requireActiveForegroundMemoryTurn(params.activeRun);
        if (params.query !== undefined) {
          const result = await this.#memoryStore.search({
            query: params.query,
            ...(params.category !== undefined ? { category: params.category } : {}),
            ...(params.scopeKind !== undefined ? { scopeKind: params.scopeKind } : {}),
            ...(params.topic !== undefined ? { topic: params.topic } : {}),
            ...(params.status !== undefined ? { status: params.status } : {}),
            ...(params.source !== undefined ? { source: params.source } : {}),
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
            ...(params.offset !== undefined ? { offset: params.offset } : {}),
          });
          turn.stagedMemoryStoreVersion = result.storeVersion;
          for (const hit of result.items) {
            turn.stagedMemoryNotes.set(hit.note.memoryId, hit.note.revision);
          }
          return { mode: 'bm25_search', result };
        }
        const result = await this.#memoryStore.query({
          ...(params.category !== undefined ? { category: params.category } : {}),
          ...(params.scopeKind !== undefined ? { scopeKind: params.scopeKind } : {}),
          ...(params.topic !== undefined ? { topic: params.topic } : {}),
          ...(params.status !== undefined ? { status: params.status } : {}),
          ...(params.source !== undefined ? { source: params.source } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.offset !== undefined ? { offset: params.offset } : {}),
        });
        turn.stagedMemoryStoreVersion = result.storeVersion;
        for (const note of result.items) {
          turn.stagedMemoryNotes.set(note.memoryId, note.revision);
        }
        return { mode: 'catalog_browse', result };
      },

      readMemory: async (params: MemoryToolReadParams): Promise<MemoryReadResult> => {
        const turn = this.#requireActiveForegroundMemoryTurn(params.activeRun);
        const result = await this.#memoryStore.read(params.memoryId, {
          ...(params.expectedRevision !== undefined
            ? { expectedRevision: params.expectedRevision }
            : {}),
          ...(params.offset !== undefined ? { offset: params.offset } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        });
        if (!result) {
          throw new SecretaryError(
            'MEMORY_NOT_FOUND',
            `Memory note "${params.memoryId}" was not found.`
          );
        }
        turn.stagedMemoryStoreVersion = result.storeVersion;
        turn.stagedMemoryNotes.set(result.memoryId, result.revision);
        return result;
      },

      writeMemory: async (
        params: MemoryToolWriteParams,
        signal?: AbortSignal
      ): Promise<MemoryToolWriteOutcome> => {
        const turn = this.#requireActiveForegroundMemoryTurn(params.activeRun);
        const activeRun = params.activeRun;
        if (!activeRun) {
          throw new SecretaryError(
            'MEMORY_AUTHORITY_FORBIDDEN',
            'Active foreground run snapshot is required.'
          );
        }

        if (params.action === 'create') {
          this.#assertNoConfiguredSecrets([
            params.title,
            params.summary,
            params.content,
            params.scope.kind === 'topic' ? params.scope.topic : undefined,
            params.applicability,
            ...(params.aliases ?? []),
          ]);

          if (turn.seenMemoryStoreVersion === undefined) {
            throw new SecretaryError(
              'MEMORY_CONFLICT',
              'No observed storeVersion in current run; call memory_search before creating a note.'
            );
          }
          if (
            params.expectedStoreVersion !== undefined &&
            params.expectedStoreVersion !== turn.seenMemoryStoreVersion
          ) {
            throw new SecretaryError(
              'MEMORY_CONFLICT',
              `expectedStoreVersion ${params.expectedStoreVersion} does not match observed storeVersion ${turn.seenMemoryStoreVersion} in this run.`
            );
          }
          const boundStoreVersion = turn.seenMemoryStoreVersion;
          const liveStatus = await this.#memoryStore.status();
          if (liveStatus.storeVersion !== boundStoreVersion) {
            throw new SecretaryError(
              'MEMORY_CONFLICT',
              `Memory store is at storeVersion ${liveStatus.storeVersion}, expected ${boundStoreVersion}. Refresh via memory_search before creating.`
            );
          }

          const needsHostUser = params.source === 'user_explicit';
          let authority: MemoryWriteAuthority = 'observed';
          const trustedEvidence: MemoryEvidenceRef = {
            kind: needsHostUser ? 'user_input' : 'session_message',
            refId: activeRun.executionId ?? turn.executionId ?? turn.deliveryId,
          };
          const createInput: MemoryCreateInput = {
            title: params.title,
            summary: params.summary,
            content: params.content,
            category: params.category,
            scope: params.scope,
            source: needsHostUser ? 'user_explicit' : 'observed',
            ...(params.applicability !== undefined ? { applicability: params.applicability } : {}),
            ...(params.aliases !== undefined ? { aliases: [...params.aliases] } : {}),
            evidence: [trustedEvidence],
            expectedStoreVersion: boundStoreVersion,
          };

          if (needsHostUser) {
            await this.#requestTrustedUserWriteApproval({
              turn,
              ...(signal !== undefined ? { signal } : {}),
              request: deepFreezeClone({
                requestId: randomUUID(),
                action: 'create',
                targetAuthority: 'host_user',
                secretarySessionId: this.#secretarySessionId,
                deliveryId: turn.deliveryId,
                ...(activeRun.executionId !== undefined
                  ? { executionId: activeRun.executionId }
                  : {}),
                runId: turn.runId,
                originalUserRequest: turn.originalUserRequest,
                sawUntrustedWorkerContentInTurn: turn.sawUntrustedWorkerContent,
                expectedStoreVersion: boundStoreVersion,
                proposedCreate: createInput,
              }),
            });
            authority = 'host_user';
          }

          const note = await this.#memoryStore.createWithAuthority(authority, createInput);
          turn.stagedMemoryStoreVersion = note.storeVersion;
          turn.stagedMemoryNotes.set(note.memoryId, note.revision);
          return { action: 'create', authorityUsed: authority, note };
        }

        const seenRev = turn.seenMemoryNotes.get(params.memoryId);
        if (seenRev === undefined) {
          throw new SecretaryError(
            'MEMORY_CONFLICT',
            `Memory note "${params.memoryId}" and its revision must be observed in a prior completed turn or context of this run before mutating.`
          );
        }
        if (params.expectedRevision !== seenRev) {
          throw new SecretaryError(
            'MEMORY_CONFLICT',
            `expectedRevision ${params.expectedRevision} for "${params.memoryId}" does not match observed revision ${seenRev} in this run.`
          );
        }

        const existing = await this.#memoryStore.read(params.memoryId);
        if (!existing) {
          throw new SecretaryError(
            'MEMORY_NOT_FOUND',
            `Memory note "${params.memoryId}" was not found.`
          );
        }
        if (existing.revision !== params.expectedRevision) {
          throw new SecretaryError(
            'MEMORY_CONFLICT',
            `Memory note "${params.memoryId}" is at revision ${existing.revision}, expected ${params.expectedRevision}.`
          );
        }

        if (params.action === 'edit') {
          if (existing.status !== 'active') {
            throw new SecretaryError(
              'MEMORY_CONFLICT',
              `Memory note "${params.memoryId}" is deprecated; reactivate it before editing.`
            );
          }
          this.#assertNoConfiguredSecrets([
            params.title,
            params.summary,
            params.content,
            params.scope?.kind === 'topic' ? params.scope.topic : undefined,
            params.applicability === null ? undefined : params.applicability,
            ...(params.aliases === null || params.aliases === undefined ? [] : params.aliases),
          ]);
        } else if (params.action === 'deprecate') {
          if (existing.status === 'deprecated') {
            throw new SecretaryError(
              'MEMORY_CONFLICT',
              `Memory note "${params.memoryId}" is already deprecated.`
            );
          }
          this.#assertNoConfiguredSecrets([params.reason]);
        } else if (params.action === 'reactivate') {
          if (existing.status !== 'deprecated') {
            throw new SecretaryError(
              'MEMORY_CONFLICT',
              `Memory note "${params.memoryId}" is already active.`
            );
          }
        }

        const needsHostUser =
          existing.source === 'user_explicit' ||
          (params.action === 'edit' && params.source === 'user_explicit');
        let authority: MemoryWriteAuthority = 'observed';

        if (params.action === 'forget') {
          const forgetInput: MemoryForgetInput = {
            memoryId: params.memoryId,
            expectedRevision: params.expectedRevision,
          };
          if (needsHostUser) {
            await this.#requestTrustedUserWriteApproval({
              turn,
              ...(signal !== undefined ? { signal } : {}),
              request: deepFreezeClone({
                requestId: randomUUID(),
                action: 'forget',
                targetAuthority: 'host_user',
                secretarySessionId: this.#secretarySessionId,
                deliveryId: turn.deliveryId,
                ...(activeRun.executionId !== undefined
                  ? { executionId: activeRun.executionId }
                  : {}),
                runId: turn.runId,
                originalUserRequest: turn.originalUserRequest,
                sawUntrustedWorkerContentInTurn: turn.sawUntrustedWorkerContent,
                memoryId: params.memoryId,
                expectedRevision: params.expectedRevision,
                existingNote: toNoteSummary(existing),
                proposedForget: forgetInput,
              }),
            });
            authority = 'host_user';
          }
          const result = await this.#memoryStore.forgetWithAuthority(authority, forgetInput);
          turn.seenMemoryNotes.delete(params.memoryId);
          turn.stagedMemoryNotes.delete(params.memoryId);
          turn.stagedMemoryStoreVersion = result.storeVersion;
          return { action: 'forget', authorityUsed: authority, result };
        }

        let updateInput: MemoryUpdateInput;
        if (params.action === 'edit') {
          const trustedEvidence: MemoryEvidenceRef = {
            kind: needsHostUser ? 'user_input' : 'session_message',
            refId: activeRun.executionId ?? turn.executionId ?? turn.deliveryId,
          };
          let nextEvidence: readonly MemoryEvidenceRef[] | null | undefined;
          if (params.clearEvidence === true) {
            nextEvidence = null;
          } else if (
            existing.evidence.length < MAX_MEMORY_EVIDENCE_REFS &&
            !existing.evidence.some(
              (ev) => ev.kind === trustedEvidence.kind && ev.refId === trustedEvidence.refId
            )
          ) {
            nextEvidence = [...existing.evidence, trustedEvidence];
          }
          const patch: MemoryEditPatch = {
            ...(params.title !== undefined ? { title: params.title } : {}),
            ...(params.summary !== undefined ? { summary: params.summary } : {}),
            ...(params.content !== undefined ? { content: params.content } : {}),
            ...(params.category !== undefined ? { category: params.category } : {}),
            ...(params.scope !== undefined ? { scope: params.scope } : {}),
            ...(params.applicability !== undefined ? { applicability: params.applicability } : {}),
            ...(params.aliases !== undefined ? { aliases: params.aliases } : {}),
            ...(nextEvidence !== undefined ? { evidence: nextEvidence } : {}),
            ...(params.source !== undefined ? { source: params.source } : {}),
          };
          updateInput = {
            kind: 'edit',
            memoryId: params.memoryId,
            expectedRevision: params.expectedRevision,
            patch,
          };
        } else if (params.action === 'deprecate') {
          updateInput = {
            kind: 'deprecate',
            memoryId: params.memoryId,
            expectedRevision: params.expectedRevision,
            ...(params.reason !== undefined ? { reason: params.reason } : {}),
          };
        } else {
          updateInput = {
            kind: 'reactivate',
            memoryId: params.memoryId,
            expectedRevision: params.expectedRevision,
          };
        }

        if (needsHostUser) {
          await this.#requestTrustedUserWriteApproval({
            turn,
            ...(signal !== undefined ? { signal } : {}),
            request: deepFreezeClone({
              requestId: randomUUID(),
              action: params.action,
              targetAuthority: 'host_user',
              secretarySessionId: this.#secretarySessionId,
              deliveryId: turn.deliveryId,
              ...(activeRun.executionId !== undefined
                ? { executionId: activeRun.executionId }
                : {}),
              runId: turn.runId,
              originalUserRequest: turn.originalUserRequest,
              sawUntrustedWorkerContentInTurn: turn.sawUntrustedWorkerContent,
              memoryId: params.memoryId,
              expectedRevision: params.expectedRevision,
              existingNote: toNoteSummary(existing),
              proposedUpdate: updateInput,
            }),
          });
          authority = 'host_user';
        }

        const note = await this.#memoryStore.updateWithAuthority(authority, updateInput);
        turn.stagedMemoryStoreVersion = note.storeVersion;
        turn.stagedMemoryNotes.set(note.memoryId, note.revision);
        return { action: params.action, authorityUsed: authority, note };
      },
    };
  }

  #isForegroundSkillsActiveForOrigin(origin: RuntimeRunOrigin | undefined): boolean {
    return origin === 'user' && this.#skillsConfig.active;
  }

  createSkillToolCoordinator(): SkillToolCoordinator {
    return {
      readSkill: async (params: SkillReadToolParams): Promise<SecretarySkillReadResult> => {
        this.#assertOpen();
        if (
          this.#activeMainOrigin === 'host_background' ||
          params.activeRun?.origin === 'host_background'
        ) {
          throw new SecretaryError(
            'BACKGROUND_FORBIDDEN',
            'Background processing turns cannot access skill_read.'
          );
        }
        if (!this.#skillsConfig.active) {
          throw new SecretaryError('SKILL_DISABLED', 'Foreground skills are not enabled.');
        }
        const turn = this.#activeMainTurn;
        if (
          params.activeRun?.origin !== 'user' ||
          this.#activeMainOrigin !== 'user' ||
          !turn ||
          params.activeRun.deliveryId !== turn.deliveryId ||
          params.activeRun.runId !== turn.runId
        ) {
          throw new SecretaryError(
            'SKILL_AUTHORITY_FORBIDDEN',
            'skill_read requires an active trusted foreground user turn.'
          );
        }
        const record = this.#skillsConfig.byName.get(params.name);
        if (!record) {
          throw new SecretaryError('SKILL_NOT_FOUND', `Skill "${params.name}" is not registered.`);
        }
        return readSkillSegment(record, {
          ...(params.offset !== undefined ? { offset: params.offset } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        });
      },
    };
  }

  resolveMainTurnToolVisibility(
    ctx: RuntimeTransientContextResolveContext
  ): { readonly hiddenTools?: readonly string[] } | undefined {
    this.#activeMainOrigin = ctx.origin;
    if (ctx.origin === 'host_background') {
      return { hiddenTools: [...BACKGROUND_FORBIDDEN_TOOLS] };
    }
    const hiddenTools: string[] = [];
    if (this.#proactiveConfig.enabled) {
      hiddenTools.push('silence_turn');
    }
    if (!this.#isForegroundMemoryActiveForOrigin(ctx.origin)) {
      hiddenTools.push(...SECRETARY_MEMORY_TOOL_NAMES);
    }
    if (!this.#isForegroundSkillsActiveForOrigin(ctx.origin)) {
      hiddenTools.push(...SECRETARY_SKILL_TOOL_NAMES);
    }
    return hiddenTools.length > 0 ? { hiddenTools } : undefined;
  }

  authorizeMainTool(ctx: ToolExecutionPolicyContext): ToolPolicyDecision {
    if (ctx.toolName === 'silence_turn' && this.#activeMainOrigin !== 'host_background') {
      return { allowed: false, code: 'SILENCE_FORBIDDEN' };
    }
    if (
      this.#activeMainOrigin === 'host_background' &&
      BACKGROUND_FORBIDDEN_TOOLS.has(ctx.toolName)
    ) {
      return { allowed: false, code: 'BACKGROUND_FORBIDDEN' };
    }
    if (SECRETARY_MEMORY_TOOL_SET.has(ctx.toolName)) {
      if (this.#activeMainOrigin !== 'user' || !this.#activeMainTurn) {
        return { allowed: false, code: 'MEMORY_AUTHORITY_FORBIDDEN' };
      }
      if (!this.#memoryConfig.enabled || this.#memoryConfig.foregroundModel?.enabled !== true) {
        return { allowed: false, code: 'MEMORY_DISABLED' };
      }
      if (!this.#memoryStore.isAvailable()) {
        return { allowed: false, code: 'MEMORY_UNAVAILABLE' };
      }
    }
    if (SECRETARY_SKILL_TOOL_SET.has(ctx.toolName)) {
      if (this.#activeMainOrigin !== 'user' || !this.#activeMainTurn) {
        return { allowed: false, code: 'SKILL_AUTHORITY_FORBIDDEN' };
      }
      if (!this.#skillsConfig.active) {
        return { allowed: false, code: 'SKILL_DISABLED' };
      }
    }
    return { allowed: true };
  }

  async resolveMainTransientContext(
    ctx: RuntimeTransientContextResolveContext
  ): Promise<readonly TransientContextItem[] | undefined> {
    if (this.#closed) {
      return undefined;
    }
    this.#activeMainOrigin = ctx.origin;
    const snap = this.#store.getSnapshot();
    const workers = await Promise.all(
      Object.values(snap.workers).map((w) => this.#buildWorkerSummary(w))
    );
    const { item: indexItem, includedWorkers } = buildBoundedWorkIndexWithIncluded({
      workers,
      availableProfileRefs: Object.keys(this.#workerProfiles),
      ...(snap.focusedSessionId !== undefined ? { focusedSessionId: snap.focusedSessionId } : {}),
      ...(snap.lastCompletedSessionId !== undefined
        ? { lastCompletedSessionId: snap.lastCompletedSessionId }
        : {}),
    });

    const items: TransientContextItem[] = [indexItem];
    if (this.#questionConfig.enabled) {
      const qCtx = buildBoundedPendingQuestionsContext(snap);
      if (qCtx) {
        items.push(qCtx);
      }
    }
    const fuCtx = this.#followUpManager.buildTransientContext();
    if (fuCtx) {
      items.push(fuCtx);
    }

    if (ctx.origin === 'host_background') {
      const bgTurn: ActiveBackgroundTurn = {
        ...(ctx.executionId !== undefined ? { executionId: ctx.executionId } : {}),
        deliveryId: ctx.deliveryId,
        runId: ctx.runId,
        observedWorkers: new Map<string, TurnObservedWorkerSnapshot>(),
        observedFollowUps: new Map<string, TurnObservedFollowUpSnapshot>(),
        batchFeedbackIds: [],
        askedQuestionIds: [],
        answeredQuestionIds: [],
        silenced: false,
      };
      for (const summary of includedWorkers) {
        const rec = snap.workers[summary.sessionId];
        if (rec) {
          bgTurn.observedWorkers.set(summary.sessionId, toTurnObservedSnapshot(rec));
        }
      }
      for (const fu of snap.followUps ?? []) {
        bgTurn.observedFollowUps.set(fu.followUpId, toTurnObservedFollowUpSnapshot(fu));
      }

      const selectedBatch: PersistedFeedbackItem[] = [];
      const now = new Date().toISOString();
      await this.#store.mutate((draft) => {
        if (!draft.pendingFeedbacks || draft.pendingFeedbacks.length === 0) {
          return;
        }
        const nextList: PersistedFeedbackItem[] = [];
        for (const fb of draft.pendingFeedbacks) {
          if (fb.status !== 'pending') {
            nextList.push(fb);
            continue;
          }
          const check = validateFeedbackForCurrentStore(fb, draft);
          if (!check.valid) {
            nextList.push({
              ...fb,
              status: 'superseded',
              invalidationReason: check.reason,
              updatedAt: now,
              resolvedAt: now,
            });
            continue;
          }
          if (selectedBatch.length < this.#proactiveConfig.maxBatchSize) {
            const processingItem: PersistedFeedbackItem = {
              ...fb,
              status: 'processing',
              ...(ctx.executionId !== undefined ? { processingExecutionId: ctx.executionId } : {}),
              updatedAt: now,
            };
            selectedBatch.push(processingItem);
            bgTurn.batchFeedbackIds.push(fb.feedbackId);
            nextList.push(processingItem);
          } else {
            nextList.push(fb);
          }
        }
        draft.pendingFeedbacks = nextList;
      });

      this.#activeBackgroundTurn = bgTurn;
      const wakeupCtx = buildBackgroundWakeupTransientContext({
        items: selectedBatch,
        questions: this.#store.getSnapshot().questions ?? [],
      });
      if (wakeupCtx) {
        items.push(wakeupCtx);
      }
      return items;
    }

    if (this.#activeMainTurn) {
      this.#activeMainTurn.observedWorkers.clear();
      for (const summary of includedWorkers) {
        const rec = snap.workers[summary.sessionId];
        if (rec) {
          this.#activeMainTurn.observedWorkers.set(summary.sessionId, toTurnObservedSnapshot(rec));
        }
      }
      this.#activeMainTurn.observedFollowUps.clear();
      for (const fu of snap.followUps ?? []) {
        this.#activeMainTurn.observedFollowUps.set(
          fu.followUpId,
          toTurnObservedFollowUpSnapshot(fu)
        );
      }
    }

    if (this.#isForegroundMemoryActiveForOrigin(ctx.origin)) {
      try {
        const memSnap = await this.#memoryStore.buildContext(
          this.#memoryConfig.foregroundModel?.contextBudget
        );
        items.push({
          label: memSnap.label,
          content: memSnap.text,
        });
        if (this.#activeMainTurn && this.#activeMainTurn.deliveryId === ctx.deliveryId) {
          this.#activeMainTurn.seenMemoryStoreVersion = memSnap.storeVersion;
          this.#activeMainTurn.seenMemoryNotes.clear();
          for (const entry of memSnap.profileItems) {
            this.#activeMainTurn.seenMemoryNotes.set(entry.memoryId, entry.revision);
          }
          for (const entry of memSnap.catalogItems) {
            this.#activeMainTurn.seenMemoryNotes.set(entry.memoryId, entry.revision);
          }
        }
      } catch {
        // Isolate memory build/store faults: omit memory context only without disturbing M4 or foreground turns.
      }
    }

    if (this.#isForegroundSkillsActiveForOrigin(ctx.origin)) {
      items.push(buildBoundedSkillsCatalogContext(this.#skillsConfig));
    }

    return items;
  }

  async buildWorkIndexForExecution(): Promise<TransientContextItem | undefined> {
    if (this.#closed) {
      return undefined;
    }
    const items = await this.resolveMainTransientContext({
      sessionId: this.#secretarySessionId,
      projectId: this.#projectId,
      workspace: this.#workspace,
      runId: 'manual',
      deliveryId: 'manual',
      origin: 'user',
      signal: new AbortController().signal,
    });
    return items?.[0];
  }

  async send(input: string, options?: RuntimeSendOptions): Promise<RuntimeSendResult> {
    const receipt = await this.deliver(input, options);
    return receipt.result;
  }

  async deliver(input: string, options?: RuntimeSendOptions): Promise<RuntimeDeliveryReceipt> {
    this.#assertOpen();
    if (typeof input !== 'string' || input.includes('\0')) {
      throw new SecretaryError('INVALID_CONFIG', 'Secretary input must be a valid string.');
    }

    const rawDeliveryId = options?.deliveryId;
    if (
      rawDeliveryId !== undefined &&
      (typeof rawDeliveryId !== 'string' ||
        rawDeliveryId.includes('\0') ||
        rawDeliveryId.trim().length === 0)
    ) {
      return this.#mainSession.deliver(input, options);
    }

    const deliveryId = rawDeliveryId !== undefined ? rawDeliveryId.trim() : randomUUID();
    const insertedHere = !this.#trustedMainTurns.has(deliveryId);
    if (insertedHere) {
      this.#trustedMainTurns.set(deliveryId, input);
    }
    const callerOnEvent = options?.onEvent;
    const wrappedOnEvent: RuntimeEventCallback = (event) => {
      this.#onMainEngineEvent(deliveryId, event);
      return callerOnEvent?.(event);
    };
    try {
      const receipt = await this.#mainSession.deliver(input, {
        ...options,
        deliveryId,
        onEvent: wrappedOnEvent,
      });
      if ((receipt.deduplicated || receipt.initialStatus === 'aborted') && insertedHere) {
        this.#trustedMainTurns.delete(deliveryId);
      }
      return receipt;
    } catch (error) {
      if (insertedHere) {
        this.#trustedMainTurns.delete(deliveryId);
      }
      throw error;
    }
  }

  async getMainSessionSummary(): Promise<PersistedSessionSummary> {
    this.#assertOpen();
    const summary = await this.#runtime.getSession({
      projectId: this.#projectId,
      sessionId: this.#secretarySessionId,
      workspace: this.#workspace,
    });
    if (!summary) {
      throw new SecretaryError(
        'STORE_CORRUPT',
        `Main secretary session "${this.#secretarySessionId}" missing from Runtime.`
      );
    }
    return summary;
  }

  async compactMainSession(options?: EngineCompactOptions): Promise<EngineCompactResult> {
    this.#assertOpen();
    return this.#mainSession.compact(options);
  }

  async resolveMainInterruption(options: {
    readonly strategy: Parameters<RuntimeSession['resolveInterruption']>[0]['strategy'];
  }): Promise<PersistedSessionSummary> {
    this.#assertOpen();
    return this.#mainSession.resolveInterruption({ strategy: options.strategy });
  }

  async resolveWorkerInterruption(options: {
    readonly sessionId: string;
    readonly strategy: Parameters<RuntimeSession['resolveInterruption']>[0]['strategy'];
  }): Promise<PersistedSessionSummary> {
    this.#assertOpen();
    const initialWorker = await this.#requireOwnedWorker(options.sessionId);
    return this.#withWorkerLock(initialWorker.sessionId, async () => {
      const worker = await this.#requireOwnedWorker(initialWorker.sessionId);
      const workerSession = await this.#ensureWorkerLoaded(worker);
      const summary = await workerSession.resolveInterruption({ strategy: options.strategy });
      const stage = getCurrentStage(worker);
      const hasUnreconciled = this.#unreconciledStageErrors.has(worker.sessionId);
      if (
        stage &&
        (stage.settlement === 'interrupted' || stage.settlement === 'settled' || hasUnreconciled)
      ) {
        await this.#store.mutate((draft) => {
          const latest = draft.workers[worker.sessionId];
          if (!latest) return;
          const idx = latest.stages.findIndex((s) => s.stageVersion === stage.stageVersion);
          if (idx < 0) return;
          const cur = latest.stages[idx];
          if (!cur) return;
          if (cur.settlement === 'interrupted' || cur.settlement === 'settled') {
            const nextStages = [...latest.stages];
            nextStages[idx] = {
              ...cur,
              settlement: 'unsettled_unknown',
              reasonCode: `interruption_resolved:${options.strategy}`,
            };
            const nowIso = new Date().toISOString();
            this.#invalidateWorkerOpenItemsInDraft(
              draft,
              worker.sessionId,
              `interruption_resolved:${options.strategy}`,
              nowIso
            );
            draft.workers[worker.sessionId] = {
              ...latest,
              updatedAt: nowIso,
              stages: nextStages,
            };
            this.#followUpManager.runSyncPropagation(draft, nowIso);
          }
        });
        this.#unreconciledStageErrors.delete(worker.sessionId);
        this.#followUpManager.onWorkerOrStoreChanged();
      }
      return summary;
    });
  }

  async getWorkOverview(): Promise<SecretaryWorkOverview> {
    this.#assertOpen();
    const mainSession = await this.getMainSessionSummary();
    const snap = this.#store.getSnapshot();
    const rawWorkers = Object.values(snap.workers);
    const summaries = await Promise.all(rawWorkers.map((w) => this.#buildWorkerSummary(w)));
    const sorted = sortWorkerSummaries(summaries, 'priority');
    return Object.freeze({
      secretarySessionId: this.#secretarySessionId,
      projectId: this.#projectId,
      workspace: this.#workspace,
      mainSession,
      availableProfileRefs: Object.freeze(Object.keys(this.#workerProfiles)),
      ...(snap.focusedSessionId !== undefined ? { focusedSessionId: snap.focusedSessionId } : {}),
      ...(snap.lastCompletedSessionId !== undefined
        ? { lastCompletedSessionId: snap.lastCompletedSessionId }
        : {}),
      ...(snap.lastCompletedAt !== undefined ? { lastCompletedAt: snap.lastCompletedAt } : {}),
      workers: Object.freeze(sorted),
    });
  }

  async getWorkDetail(
    sessionId: string,
    options?: ReadWorkResultOptions
  ): Promise<SecretaryWorkDetail> {
    this.#assertOpen();
    const worker = await this.#requireOwnedWorker(sessionId);
    const summary = await this.#buildWorkerSummary(worker);
    const result = await this.#resolveWorkResult(worker, options);
    const goal =
      worker.goalMode === 'goal' && worker.goalId
        ? await this.#runtime.getGoal({
            projectId: this.#projectId,
            sessionId: worker.sessionId,
            workspace: this.#workspace,
            goalId: worker.goalId,
            includeTerminal: true,
          })
        : undefined;
    return Object.freeze({
      summary,
      result,
      ...(goal !== undefined ? { goal } : {}),
      requirementHistory: Object.freeze([...getWorkerRequirementHistory(worker)]),
      stages: Object.freeze([...worker.stages]),
    });
  }

  async readWorkProcess(
    sessionId: string,
    options?: ReadWorkProcessOptions
  ): Promise<SecretaryWorkProcessView> {
    this.#assertOpen();
    const worker = await this.#requireOwnedWorker(sessionId);
    const page = await this.#runtime.readSessionMessages({
      projectId: this.#projectId,
      sessionId: worker.sessionId,
      workspace: this.#workspace,
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      ...(options?.beforeEntryId !== undefined ? { beforeEntryId: options.beforeEntryId } : {}),
    });
    const tracesRes = await this.#runtime.listExecutionTraces({
      projectId: this.#projectId,
      sessionId: worker.sessionId,
      workspace: this.#workspace,
      ...(options?.traceLimit !== undefined ? { limit: options.traceLimit } : {}),
    });
    return Object.freeze({
      sessionId: worker.sessionId,
      projectId: this.#projectId,
      workspace: this.#workspace,
      page,
      traces: tracesRes.traces,
      ...(tracesRes.reason !== undefined ? { tracesUnavailableReason: tracesRes.reason } : {}),
    });
  }

  stopWorkerExecution(
    sessionId: string,
    expectedExecutionId: string
  ): Promise<RuntimeStopExecutionResult> {
    return this.#stopWorkerExecutionInternal(sessionId, expectedExecutionId, false);
  }

  pauseWork(options: PauseWorkOptions): Promise<PauseWorkResult> {
    return this.#pauseWorkInternal(options, false);
  }

  resumeWork(options: ResumeWorkOptions): Promise<ResumeWorkResult> {
    return this.#resumeWorkInternal(options, false);
  }

  cancelWork(options: CancelWorkOptions): Promise<CancelWorkResult> {
    return this.#cancelWorkInternal(options, false);
  }

  withdrawWorkDelivery(sessionId: string, deliveryId: string): Promise<WithdrawWorkDeliveryResult> {
    return this.#withdrawWorkDeliveryInternal(sessionId, deliveryId, false);
  }

  setWorkFocus(sessionId: string | null): Promise<SetWorkFocusResult> {
    return this.#setWorkFocusInternal(sessionId, false);
  }

  subscribe(listener: SecretaryUserDeliveryListener): () => void {
    this.#assertOpen();
    if (typeof listener !== 'function') {
      throw new SecretaryError('INVALID_CONFIG', 'User delivery listener must be a function.');
    }
    this.#userDeliveryListeners.add(listener);
    return () => {
      this.#userDeliveryListeners.delete(listener);
    };
  }

  async listUserDeliveries(
    options?: ListUserDeliveriesOptions
  ): Promise<readonly SecretaryUserDelivery[]> {
    this.#assertOpen();
    const snap = this.#store.getSnapshot();
    const all = (snap.userDeliveries ?? []).map((d) =>
      buildUserDeliveryWithLiveVerification(d, snap)
    );
    const filtered =
      options?.unacknowledgedOnly === true
        ? all.filter((d) => d.deliveryState !== 'acknowledged')
        : all;
    const limit = options?.limit ?? 64;
    return Object.freeze(filtered.slice(Math.max(0, filtered.length - limit)));
  }

  async acknowledgeUserDelivery(userDeliveryId: string): Promise<SecretaryUserDelivery> {
    this.#assertOpen();
    if (
      typeof userDeliveryId !== 'string' ||
      userDeliveryId.includes('\0') ||
      userDeliveryId.trim().length === 0
    ) {
      throw new SecretaryError('INVALID_CONFIG', 'userDeliveryId must be a non-empty string.');
    }
    const id = userDeliveryId.trim();
    const updated = await this.#store.mutate((draft) => {
      const list = draft.userDeliveries ?? [];
      const idx = list.findIndex((d) => d.userDeliveryId === id);
      if (idx < 0) {
        throw new SecretaryError('DELIVERY_NOT_FOUND', `User delivery "${id}" was not found.`);
      }
      const cur = list[idx];
      if (!cur) {
        throw new SecretaryError('DELIVERY_NOT_FOUND', `User delivery "${id}" was not found.`);
      }
      if (cur.deliveryState === 'acknowledged') {
        return cur;
      }
      const next: PersistedUserDeliveryRecord = {
        ...cur,
        deliveryState: 'acknowledged',
        acknowledgedAt: new Date().toISOString(),
      };
      const nextList = [...list];
      nextList[idx] = next;
      draft.userDeliveries = nextList;
      return next;
    });
    return buildUserDeliveryWithLiveVerification(updated, this.#store.getSnapshot());
  }

  async replayUnacknowledgedDeliveries(): Promise<readonly SecretaryUserDelivery[]> {
    this.#assertOpen();
    const snap = this.#store.getSnapshot();
    const pending = (snap.userDeliveries ?? []).filter((d) => d.deliveryState !== 'acknowledged');
    const replayed: SecretaryUserDelivery[] = [];
    const presentedIds: string[] = [];

    for (const rec of pending) {
      const liveView = buildUserDeliveryWithLiveVerification(rec, this.#store.getSnapshot());
      replayed.push(liveView);
      const presented = this.#emitUserDelivery(rec);
      if (presented && rec.deliveryState === 'pending_display') {
        presentedIds.push(rec.userDeliveryId);
      }
    }

    if (presentedIds.length > 0) {
      const idSet = new Set(presentedIds);
      const presentedAt = new Date().toISOString();
      await this.#store.mutate((draft) => {
        if (!draft.userDeliveries) return;
        draft.userDeliveries = draft.userDeliveries.map((d) =>
          idSet.has(d.userDeliveryId) && d.deliveryState === 'pending_display'
            ? { ...d, deliveryState: 'presented' as const, presentedAt }
            : d
        );
      });
    }

    return Object.freeze(replayed);
  }

  async listPendingQuestions(
    options?: ListPendingQuestionsOptions
  ): Promise<readonly SecretaryQuestionSummary[]> {
    this.#assertOpen();
    const snap = this.#store.getSnapshot();
    const all = (snap.questions ?? []).map((q) => evaluateQuestionActionability(q, snap));
    const filtered = all.filter((q) => {
      if (options?.status !== undefined) {
        if (q.status !== options.status) return false;
      } else if (options?.includeResolved !== true) {
        if (q.status !== 'pending_secretary' && q.status !== 'pending_user') {
          return false;
        }
      }
      if (options?.sessionId !== undefined) {
        if (q.sourceSessionId !== options.sessionId && q.targetSessionId !== options.sessionId) {
          return false;
        }
      }
      return true;
    });
    return Object.freeze(filtered);
  }

  async getQuestion(questionId: string): Promise<SecretaryQuestionSummary | undefined> {
    this.#assertOpen();
    const snap = this.#store.getSnapshot();
    const found = (snap.questions ?? []).find((q) => q.questionId === questionId);
    return found ? evaluateQuestionActionability(found, snap) : undefined;
  }

  answerQuestion(options: AnswerQuestionOptions): Promise<AnswerQuestionResult> {
    return this.#answerQuestionInternal(options, 'host');
  }

  async getFeedbackOverview(): Promise<SecretaryFeedbackOverview> {
    this.#assertOpen();
    const overview = await this.getWorkOverview();
    const snap = this.#store.getSnapshot();
    const feedbacks = snap.pendingFeedbacks ?? [];
    const questions = (snap.questions ?? []).map((q) => evaluateQuestionActionability(q, snap));
    const deliveries = (snap.userDeliveries ?? []).map((d) =>
      buildUserDeliveryWithLiveVerification(d, snap)
    );
    const uncertainWorkers = overview.workers.filter(
      (w) =>
        w.verificationStatus === 'interrupted' ||
        w.verificationStatus === 'unsettled_unknown' ||
        w.verificationStatus === 'unverified_no_result' ||
        w.verificationStatus === 'failed'
    );
    const completedWorkersCount = overview.workers.filter((w) => w.resultAvailable).length;
    const pendingFeedbacks = feedbacks.filter((f) => f.status === 'pending');
    const processingFeedbackCount = feedbacks.filter((f) => f.status === 'processing').length;
    const failedExhaustedCount = feedbacks.filter((f) => f.status === 'failed_exhausted').length;
    const pendingSecretaryQuestionsCount = questions.filter(
      (q) => q.status === 'pending_secretary' && q.isActionable
    ).length;
    const pendingUserQuestionsCount = questions.filter(
      (q) => q.status === 'pending_user' && q.isActionable
    ).length;
    const pendingDisplayDeliveriesCount = deliveries.filter(
      (d) => d.deliveryState === 'pending_display'
    ).length;
    const presentedUnacknowledgedDeliveriesCount = deliveries.filter(
      (d) => d.deliveryState === 'presented'
    ).length;
    const acknowledgedDeliveriesCount = deliveries.filter(
      (d) => d.deliveryState === 'acknowledged'
    ).length;

    return Object.freeze({
      completedWorkersCount,
      pendingFeedbackCount: pendingFeedbacks.length,
      processingFeedbackCount,
      pendingSecretaryQuestionsCount,
      pendingUserQuestionsCount,
      pendingDisplayDeliveriesCount,
      presentedUnacknowledgedDeliveriesCount,
      acknowledgedDeliveriesCount,
      uncertainCount: uncertainWorkers.length + failedExhaustedCount,
      pendingFeedbacks: Object.freeze(pendingFeedbacks),
      pendingQuestions: Object.freeze(
        questions.filter((q) => q.status === 'pending_secretary' || q.status === 'pending_user')
      ),
      unacknowledgedDeliveries: Object.freeze(
        deliveries.filter((d) => d.deliveryState !== 'acknowledged')
      ),
      uncertainWorkers: Object.freeze(uncertainWorkers),
    });
  }

  async triggerBackgroundProcessing(): Promise<boolean> {
    this.#assertOpen();
    if (!this.#proactiveConfig.enabled) {
      return false;
    }
    this.#consecutiveBackgroundFailures = 0;
    const snap = this.#store.getSnapshot();
    const hasPending = (snap.pendingFeedbacks ?? []).some((f) => f.status === 'pending');
    if (!hasPending) {
      return false;
    }
    this.#maybeScheduleBackgroundWakeup();
    return true;
  }

  async listFollowUps(
    options?: ListFollowUpsOptions
  ): Promise<readonly SecretaryFollowUpSummary[]> {
    this.#assertOpen();
    return this.#followUpManager.listFollowUps(options);
  }

  async getFollowUp(followUpId: string): Promise<SecretaryFollowUpSummary | undefined> {
    this.#assertOpen();
    return this.#followUpManager.getFollowUp(followUpId);
  }

  cancelFollowUp(options: CancelFollowUpOptions): Promise<CancelFollowUpResult> {
    this.#assertOpen();
    return this.#followUpManager.cancelFollowUp(options, false);
  }

  async readFollowUpReviewProcess(
    followUpId: string,
    options?: ReadWorkProcessOptions
  ): Promise<SecretaryWorkProcessView | undefined> {
    this.#assertOpen();
    const fu = (this.#store.getSnapshot().followUps ?? []).find((f) => f.followUpId === followUpId);
    const revSessionId =
      fu?.reviewState?.attempts.at(-1)?.reviewerSessionId ??
      fu?.reviewState?.activeReviewerSessionId;
    if (!revSessionId) {
      return undefined;
    }
    const page = await this.#runtime.readSessionMessages({
      projectId: this.#projectId,
      sessionId: revSessionId,
      workspace: this.#workspace,
      ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      ...(options?.beforeEntryId !== undefined ? { beforeEntryId: options.beforeEntryId } : {}),
    });
    const tracesRes = await this.#runtime.listExecutionTraces({
      projectId: this.#projectId,
      sessionId: revSessionId,
      workspace: this.#workspace,
      ...(options?.traceLimit !== undefined ? { limit: options.traceLimit } : {}),
    });
    return Object.freeze({
      sessionId: revSessionId,
      projectId: this.#projectId,
      workspace: this.#workspace,
      page,
      traces: tracesRes.traces,
      ...(tracesRes.reason !== undefined ? { tracesUnavailableReason: tracesRes.reason } : {}),
    });
  }

  async close(): Promise<SecretaryCloseResult> {
    if (this.#closePromise) {
      return this.#closePromise;
    }
    this.#closed = true;
    for (const controller of this.#pendingMemoryApprovals) {
      if (!controller.signal.aborted) {
        controller.abort();
      }
    }
    this.#pendingMemoryApprovals.clear();
    if (this.#activeMainTurn) {
      this.#abortTurnMemoryApprovals(this.#activeMainTurn);
    }
    this.#memoryStore.beginClose();
    if (this.#wakeupTimer !== undefined) {
      clearImmediate(this.#wakeupTimer);
      this.#wakeupTimer = undefined;
    }

    this.#closePromise = (async (): Promise<SecretaryCloseResult> => {
      try {
        await this.#followUpManager.close();
        const runtimeClose = await this.#runtime.close();
        if (this.#pendingResultPromises.size > 0) {
          await Promise.allSettled([...this.#pendingResultPromises]);
        }
        await this.#memoryStore.close();
        await this.#store.flush();
        this.#store.close();
        this.#unsubscribe();
        this.#userDeliveryListeners.clear();
        this.#openWorkers.clear();
        this.#openingWorkers.clear();
        this.#workerOpLocks.clear();
        this.#trustedMainTurns.clear();
        this.#activeMainTurn = undefined;
        this.#activeBackgroundTurn = undefined;
        this.#activeMainOrigin = undefined;
        return runtimeClose;
      } finally {
        this.#lock.release();
      }
    })();

    return this.#closePromise;
  }
}

async function initializeSecretarySessionAndApp(params: {
  readonly mode: 'create' | 'open';
  readonly secretarySessionId: string;
  readonly base: ReturnType<typeof validateBaseOptions>;
  readonly options: SecretaryAppOptionsBase;
  readonly lock: SecretaryLockHandle;
  readonly store: SerializedSecretaryStore;
  readonly runtime: SessionRuntime;
  readonly memoryStore: MemoryStore;
  readonly beforeOpenSession?: () => Promise<void>;
}): Promise<SecretaryApp> {
  const {
    mode,
    secretarySessionId,
    base,
    options,
    lock,
    store,
    runtime,
    memoryStore,
    beforeOpenSession,
  } = params;

  // Subscribe BEFORE startup reconciliation / pull.
  let appRef: SecretaryAppImpl | undefined;
  let pendingHandler: ((event: RuntimeEvent) => void) | undefined;
  const bufferedPreInitEvents: RuntimeEvent[] = [];
  const unsubscribe = runtime.subscribe(
    { projectId: base.projectId, includeExecutionDetails: true },
    (event) => {
      if (pendingHandler) {
        pendingHandler(event);
      } else {
        bufferedPreInitEvents.push(event);
      }
    }
  );

  if (beforeOpenSession) {
    await beforeOpenSession();
  }

  const getCoordinator = (): SecretaryToolCoordinator => {
    if (!appRef) {
      throw new SecretaryError('SECRETARY_CLOSED', 'Secretary not initialized.');
    }
    return appRef.createCoordinator();
  };

  const coordinatorProxy: SecretaryToolCoordinator = {
    delegateWork: (p, toolCallId) => getCoordinator().delegateWork(p, toolCallId),
    listWorks: (p) => getCoordinator().listWorks(p),
    getWorkStatus: (id) => getCoordinator().getWorkStatus(id),
    readWorkResult: (id, opts) => getCoordinator().readWorkResult(id, opts),
    continueWork: (p) => getCoordinator().continueWork(p),
    reviseWork: (p) => getCoordinator().reviseWork(p),
    retryWork: (p) => getCoordinator().retryWork(p),
    pauseWork: (p) => getCoordinator().pauseWork(p),
    resumeWork: (p) => getCoordinator().resumeWork(p),
    cancelWork: (p) => getCoordinator().cancelWork(p),
    withdrawWorkDelivery: (id, dId) => getCoordinator().withdrawWorkDelivery(id, dId),
    stopWorkerExecution: (id, execId, guards) =>
      getCoordinator().stopWorkerExecution(id, execId, guards),
    setWorkFocus: (id) => getCoordinator().setWorkFocus(id),
  };

  const getQuestionCoordinator = (): QuestionToolCoordinator => {
    if (!appRef) {
      throw new SecretaryError('SECRETARY_CLOSED', 'Secretary not initialized.');
    }
    return appRef.createQuestionCoordinator();
  };

  const questionCoordinatorProxy: QuestionToolCoordinator = {
    recordWorkerQuestion: (p) => getQuestionCoordinator().recordWorkerQuestion(p),
    recordSecretaryQuestion: (p) => getQuestionCoordinator().recordSecretaryQuestion(p),
    answerQuestionFromTool: (opts) => getQuestionCoordinator().answerQuestionFromTool(opts),
    listQuestionsFromTool: (opts) => getQuestionCoordinator().listQuestionsFromTool(opts),
    silenceCurrentTurn: (p) => getQuestionCoordinator().silenceCurrentTurn(p),
  };

  const getFollowUpCoordinator = (): FollowUpToolCoordinator => {
    if (!appRef) {
      throw new SecretaryError('SECRETARY_CLOSED', 'Secretary not initialized.');
    }
    return appRef.createFollowUpCoordinator();
  };

  const followUpCoordinatorProxy: FollowUpToolCoordinator = {
    createFollowUp: (p) => getFollowUpCoordinator().createFollowUp(p),
    updateFollowUp: (p) => getFollowUpCoordinator().updateFollowUp(p),
    cancelFollowUp: (o) => getFollowUpCoordinator().cancelFollowUp(o),
    listFollowUps: (o) => getFollowUpCoordinator().listFollowUps(o),
  };

  const getMemoryCoordinator = (): MemoryToolCoordinator => {
    if (!appRef) {
      throw new SecretaryError('SECRETARY_CLOSED', 'Secretary not initialized.');
    }
    return appRef.createMemoryToolCoordinator();
  };

  const memoryCoordinatorProxy: MemoryToolCoordinator = {
    searchOrBrowse: (p) => getMemoryCoordinator().searchOrBrowse(p),
    readMemory: (p) => getMemoryCoordinator().readMemory(p),
    writeMemory: (p, signal) => getMemoryCoordinator().writeMemory(p, signal),
  };

  const getSkillCoordinator = (): SkillToolCoordinator => {
    if (!appRef) {
      throw new SecretaryError('SECRETARY_CLOSED', 'Secretary not initialized.');
    }
    return appRef.createSkillToolCoordinator();
  };

  const skillCoordinatorProxy: SkillToolCoordinator = {
    readSkill: (p) => getSkillCoordinator().readSkill(p),
  };

  const enableForegroundMemory =
    base.memoryConfig.enabled &&
    base.memoryConfig.foregroundModel?.enabled === true &&
    memoryStore.isAvailable();
  const enableForegroundSkills = base.skillsConfig.active;

  const secretaryTools = createSecretaryTools(coordinatorProxy);
  const followUpTools = base.followUpsConfig.enabled
    ? createFollowUpTools(followUpCoordinatorProxy)
    : [];
  const allowedMainTools: string[] = [...SECRETARY_TOOL_NAMES];
  if (base.questionConfig.enabled) {
    allowedMainTools.push('ask_user', 'session_answer', 'list_questions');
  }
  if (base.proactiveConfig.enabled) {
    allowedMainTools.push('silence_turn');
  }
  if (base.followUpsConfig.enabled) {
    allowedMainTools.push(...SECRETARY_M45_TOOL_NAMES);
  }
  if (enableForegroundMemory) {
    allowedMainTools.push(...SECRETARY_MEMORY_TOOL_NAMES);
  }
  if (enableForegroundSkills) {
    allowedMainTools.push(...SECRETARY_SKILL_TOOL_NAMES);
  }

  const buildMainTools = (toolContext: RuntimeToolContext): readonly HostToolInput[] => {
    const tools: HostToolInput[] = [...secretaryTools];
    if (base.questionConfig.enabled) {
      tools.push(
        createSharedAskUserTool({
          role: 'secretary',
          toolContext,
          coordinator: questionCoordinatorProxy,
        }),
        createSessionAnswerTool({
          toolContext,
          coordinator: questionCoordinatorProxy,
        }),
        createListQuestionsTool({
          coordinator: questionCoordinatorProxy,
        })
      );
    }
    if (base.proactiveConfig.enabled) {
      tools.push(
        createSilenceTurnTool({
          toolContext,
          coordinator: questionCoordinatorProxy,
        })
      );
    }
    if (base.followUpsConfig.enabled) {
      tools.push(...followUpTools);
    }
    if (enableForegroundMemory) {
      tools.push(
        ...createSecretaryMemoryTools({
          toolContext,
          coordinator: memoryCoordinatorProxy,
        })
      );
    }
    if (enableForegroundSkills) {
      tools.push(
        ...createSecretarySkillTools({
          toolContext,
          coordinator: skillCoordinatorProxy,
          ...(options.magpie.contextWindow !== undefined
            ? { contextWindow: options.magpie.contextWindow }
            : {}),
        })
      );
    }
    return tools;
  };

  const promptCfg = buildSecretaryHostPrompt({
    ...(options.secretaryPrompt !== undefined ? { prompt: options.secretaryPrompt } : {}),
    ...(options.secretarySystemPrompt !== undefined
      ? { systemPrompt: options.secretarySystemPrompt }
      : {}),
    ...(options.secretaryAppendSystemPrompt !== undefined
      ? { appendSystemPrompt: options.secretaryAppendSystemPrompt }
      : {}),
    enableProactiveFeedback: base.proactiveConfig.enabled,
    enableQuestionRouting: base.questionConfig.enabled,
    enableFollowUps: base.followUpsConfig.enabled,
    enableForegroundMemory,
  });

  const sessionOptions = {
    sessionId: secretarySessionId,
    project: { projectId: base.projectId, workspace: base.workspace },
    magpie: options.magpie,
    prompt: promptCfg.prompt,
    ...(promptCfg.appendSystemPrompt !== undefined
      ? { appendSystemPrompt: promptCfg.appendSystemPrompt }
      : {}),
    tools: buildMainTools,
    policy: {
      allowedTools: allowedMainTools,
      authorize: (ctx: ToolExecutionPolicyContext): ToolPolicyDecision =>
        appRef ? appRef.authorizeMainTool(ctx) : { allowed: true },
    },
    resolveTransientContext: (ctx: RuntimeTransientContextResolveContext) =>
      appRef?.resolveMainTransientContext(ctx),
    resolveTurnToolVisibility: (ctx: RuntimeTransientContextResolveContext) =>
      appRef?.resolveMainTurnToolVisibility(ctx),
    ...(options.secretaryCompaction !== undefined
      ? { compaction: options.secretaryCompaction }
      : {}),
    ...(options.secretaryQueue !== undefined ? { queue: options.secretaryQueue } : {}),
    ...(options.disposeGracePeriodMs !== undefined
      ? { disposeGracePeriodMs: options.disposeGracePeriodMs }
      : {}),
  };

  const mainSession =
    mode === 'create'
      ? await runtime.createSession(sessionOptions)
      : await runtime.openSession(sessionOptions);

  appRef = new SecretaryAppImpl({
    dataDir: base.dataDir,
    projectId: base.projectId,
    workspace: base.workspace,
    secretarySessionId,
    lock,
    store,
    runtime,
    mainSession,
    options,
    workerProfiles: base.workerProfiles,
    proactiveConfig: base.proactiveConfig,
    questionConfig: base.questionConfig,
    followUpsConfig: base.followUpsConfig,
    memoryConfig: base.memoryConfig,
    memoryStore,
    skillsConfig: base.skillsConfig,
    ...(base.defaultWorkerProfileRef !== undefined
      ? { defaultWorkerProfileRef: base.defaultWorkerProfileRef }
      : {}),
    subscribeFirst: (handler) => {
      pendingHandler = handler;
      for (const ev of bufferedPreInitEvents.splice(0)) {
        handler(ev);
      }
      return unsubscribe;
    },
  });

  appRef.onAppInitialized();
  return appRef;
}

export async function createSecretaryApp(
  options: CreateSecretaryAppOptions
): Promise<SecretaryApp> {
  const base = validateBaseOptions(options);
  const secretarySessionId =
    options.secretarySessionId !== undefined
      ? validateSafeId('secretarySessionId', options.secretarySessionId)
      : `sec-${randomUUID()}`;

  const lock = acquireSecretaryLock(base.dataDir);
  let store: SerializedSecretaryStore | undefined;
  let runtime: SessionRuntime | undefined;
  let memoryStore: MemoryStore | undefined;

  try {
    store = SerializedSecretaryStore.createNew(base.dataDir, {
      secretarySessionId,
      projectId: base.projectId,
      workspace: base.workspace,
    });
    runtime = await createSessionRuntime({
      dataDir: join(base.dataDir, SECRETARY_RUNTIME_SUBDIR),
    });
    memoryStore = MemoryStore.openOrCreate(base.dataDir, base.memoryConfig);

    return await initializeSecretarySessionAndApp({
      mode: 'create',
      secretarySessionId,
      base,
      options,
      lock,
      store,
      runtime,
      memoryStore,
    });
  } catch (error) {
    if (memoryStore) {
      await memoryStore.close().catch(() => undefined);
    }
    if (runtime && !runtime.isClosed) {
      await runtime.close().catch(() => undefined);
    }
    store?.close();
    lock.release();
    throw error;
  }
}

export async function openSecretaryApp(options: OpenSecretaryAppOptions): Promise<SecretaryApp> {
  const base = validateBaseOptions(options);
  const lock = acquireSecretaryLock(base.dataDir);
  let store: SerializedSecretaryStore | undefined;
  let runtime: SessionRuntime | undefined;
  let memoryStore: MemoryStore | undefined;

  try {
    store = SerializedSecretaryStore.openExisting(base.dataDir);
    const snapshot = store.getSnapshot();
    if (snapshot.projectId !== base.projectId) {
      throw new SecretaryError(
        'PROJECT_MISMATCH',
        `Secretary store belongs to project "${snapshot.projectId}", not "${base.projectId}".`
      );
    }
    if (!workspacesEqual(snapshot.workspace, base.workspace)) {
      throw new SecretaryError(
        'WORKSPACE_MISMATCH',
        `Secretary store belongs to workspace "${snapshot.workspace}", not "${base.workspace}".`
      );
    }

    runtime = await createSessionRuntime({
      dataDir: join(base.dataDir, SECRETARY_RUNTIME_SUBDIR),
    });
    memoryStore = MemoryStore.openOrCreate(base.dataDir, base.memoryConfig);
    const activeRuntime = runtime;
    const activeStore = store;

    return await initializeSecretarySessionAndApp({
      mode: 'open',
      secretarySessionId: snapshot.secretarySessionId,
      base,
      options,
      lock,
      store: activeStore,
      runtime: activeRuntime,
      memoryStore,
      beforeOpenSession: async () => {
        await reconcilePendingStagesOnOpen({
          runtime: activeRuntime,
          store: activeStore,
          projectId: base.projectId,
          workspace: base.workspace,
        });
        await reconcileFollowUpsOnOpen({
          runtime: activeRuntime,
          store: activeStore,
          projectId: base.projectId,
          workspace: base.workspace,
          workerProfiles: base.workerProfiles,
          ...(base.defaultWorkerProfileRef !== undefined
            ? { defaultWorkerProfileRef: base.defaultWorkerProfileRef }
            : {}),
          proactiveEnabled: base.proactiveConfig.enabled,
          followUpsConfig: base.followUpsConfig,
          resolveWorkResult: (worker, opts) => {
            const followUps = activeStore.getSnapshot().followUps;
            return resolveWorkResult({
              runtime: activeRuntime,
              projectId: base.projectId,
              workspace: base.workspace,
              worker,
              ...(followUps !== undefined ? { followUps } : {}),
              ...(opts !== undefined ? { options: opts } : {}),
            });
          },
        });
        await reconcileFeedbackAndQuestionsOnOpen({
          runtime: activeRuntime,
          store: activeStore,
          projectId: base.projectId,
          workspace: base.workspace,
          proactiveEnabled: base.proactiveConfig.enabled,
        });
      },
    });
  } catch (error) {
    if (memoryStore) {
      await memoryStore.close().catch(() => undefined);
    }
    if (runtime && !runtime.isClosed) {
      await runtime.close().catch(() => undefined);
    }
    store?.close();
    lock.release();
    throw error;
  }
}
