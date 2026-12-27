import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  createSessionRuntime,
  type EngineCompactOptions,
  type EngineCompactResult,
  type HostToolInput,
  type MagpieConfig,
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
  type SessionRuntime,
  type ToolExecutionPolicyContext,
  type ToolPolicyDecision,
  type TransientContextItem,
} from '@mini-butty/runtime';
import { collectSecretValues } from '@mini-butty/shared';
import { createSkillsCapability } from './capabilities/skills.js';
import type {
  ForegroundTurnInfo,
  SecretaryCapabilityHostView,
  SecretaryHostCapability,
} from './capabilities/types.js';
import { SecretaryError } from './errors.js';
import {
  buildBackgroundWakeupTransientContext,
  type ResolvedProactiveFeedbackConfig,
  reconcileFeedbackAndQuestionsOnOpen,
  resolveProactiveFeedbackConfig,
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
} from './followUps.js';
import { createMemoryCapability } from './memory/capability.js';
import { type ResolvedMemoryConfig, resolveMemoryConfig } from './memory/store.js';
import type { SecretaryMemoryHandle } from './memory/types.js';
import {
  buildSecretaryHostPrompt,
  buildWorkerRuntimeHostOptions,
  SECRETARY_M45_TOOL_NAMES,
  SECRETARY_TOOL_NAMES,
} from './prompts.js';
import {
  buildBoundedPendingQuestionsContextWithIncluded,
  createListQuestionsTool,
  createSessionAnswerTool,
  createSharedAskUserTool,
  createSilenceTurnTool,
  type QuestionToolCoordinator,
  type ResolvedQuestionRoutingConfig,
  resolveQuestionRoutingConfig,
} from './questions.js';
import { reconcilePendingStagesOnOpen, resolveWorkResult } from './reconcile.js';
import { SecretaryEventMultiplexer } from './secretary/eventMultiplexer.js';
import { SecretaryProactiveScheduler } from './secretary/proactiveScheduler.js';
import { SecretaryQuestionRouter } from './secretary/questionRouter.js';
import {
  hasUntrustedFollowUpPayload,
  hasUntrustedQuestionPayload,
  SecretaryTurnPolicyController,
} from './secretary/turnPolicy.js';
import { SecretaryWorkerControlController } from './secretary/workerControl.js';
import { type ResolvedSkillsConfig, resolveSkillsConfig } from './skills.js';
import {
  acquireSecretaryLock,
  isPlainObject,
  SECRETARY_RUNTIME_SUBDIR,
  type SecretaryLockHandle,
  SerializedSecretaryStore,
  validateSafeId,
  validateSecretaryDataDir,
  validateWorkspacePath,
  workspacesEqual,
} from './storage.js';
import { createSecretaryTools, type SecretaryToolCoordinator } from './tools.js';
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
  SecretarySkillSummary,
  SecretaryUserDelivery,
  SecretaryUserDeliveryListener,
  SecretaryWorkDetail,
  SecretaryWorkOverview,
  SecretaryWorkProcessView,
  SetWorkFocusResult,
  WithdrawWorkDeliveryResult,
  WorkerCapabilityProfile,
  WorkerProfileRegistry,
} from './types.js';
import type { WorkerGoalProjectionContext } from './workerGoals.js';
import { buildBoundedWorkIndexWithIncluded, sortWorkerSummaries } from './workIndex.js';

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
  const sources: (readonly string[] | Iterable<string> | (() => Iterable<string>) | undefined)[] = [
    [params.magpie.apiKey, ...(params.workerMagpie ? [params.workerMagpie.apiKey] : [])],
  ];
  for (const profile of Object.values(params.workerProfiles)) {
    try {
      const caps = profile.buildSessionCapabilities({
        projectId: params.projectId,
        workspace: params.workspace,
        sessionId: 'secret-inspect',
        mode: 'open',
      });
      if (caps.credentials) {
        sources.push(caps.credentials.getSecretValues());
      }
      if (caps.redaction?.secretValues) {
        sources.push(caps.redaction.secretValues);
      }
    } catch {
      // Ignore profile inspection errors here; worker authorization enforces profile validity separately.
    }
  }
  return [...collectSecretValues(sources, { minLength: 5 })];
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
  readonly #capabilities: readonly SecretaryHostCapability[];
  readonly #memoryHandle: SecretaryMemoryHandle;
  readonly #listSkills: () => readonly SecretarySkillSummary[];
  readonly #mainSession: RuntimeSession;

  readonly #turnPolicy: SecretaryTurnPolicyController;
  readonly #eventMultiplexer: SecretaryEventMultiplexer;
  readonly #proactiveScheduler: SecretaryProactiveScheduler;
  readonly #questionRouter: SecretaryQuestionRouter;
  readonly #workerControl: SecretaryWorkerControlController;
  readonly #followUpManager: FollowUpManager;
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
    readonly capabilities: readonly SecretaryHostCapability[];
    readonly memoryHandle: SecretaryMemoryHandle;
    readonly listSkills: () => readonly SecretarySkillSummary[];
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
    if (params.defaultWorkerProfileRef !== undefined) {
      this.#defaultWorkerProfileRef = params.defaultWorkerProfileRef;
    }
    this.#capabilities = params.capabilities;
    this.#memoryHandle = params.memoryHandle;
    this.#listSkills = params.listSkills;

    this.#turnPolicy = new SecretaryTurnPolicyController({
      proactiveEnabled: this.#proactiveConfig.enabled,
      capabilities: this.#capabilities,
    });

    this.#eventMultiplexer = new SecretaryEventMultiplexer({
      projectId: this.#projectId,
      secretarySessionId: this.#secretarySessionId,
      store: this.#store,
      proactiveEnabled: this.#proactiveConfig.enabled,
      isClosed: () => this.#closed,
      isClosing: () => this.#closePromise !== undefined,
      setActiveMainOrigin: (origin) => this.#turnPolicy.setActiveMainOrigin(origin),
      onMainBackgroundRunStarted: (p) => this.#turnPolicy.onMainBackgroundRunStarted(p),
      onMainForegroundRunStarted: (p) => this.#turnPolicy.onMainForegroundRunStarted(p),
      onMainDelegateWorkToolStarted: (runId, toolCallId) =>
        this.#turnPolicy.onMainDelegateWorkToolStarted(runId, toolCallId),
      onMainDelegateWorkToolFinished: (runId, toolCallId) =>
        this.#turnPolicy.onMainDelegateWorkToolFinished(runId, toolCallId),
      takeActiveBackgroundTurn: (deliveryId) =>
        this.#turnPolicy.takeActiveBackgroundTurn(deliveryId),
      onMainForegroundTurnEnded: (deliveryId, clearOrigin) =>
        this.#turnPolicy.onMainForegroundTurnEnded(deliveryId, clearOrigin),
      deleteTrustedMainTurn: (deliveryId) => this.#turnPolicy.deleteTrustedMainTurn(deliveryId),
      scheduleBackgroundTurnFinalization: (bgTurn, event) =>
        this.#proactiveScheduler.scheduleBackgroundTurnFinalization(bgTurn, event),
      maybeScheduleBackgroundWakeup: () => this.#proactiveScheduler.maybeScheduleBackgroundWakeup(),
      resetConsecutiveBackgroundFailures: () =>
        this.#proactiveScheduler.resetConsecutiveBackgroundFailures(),
      scheduleReportFeedbackEnqueue: (sessionId, deliveryId) =>
        this.#proactiveScheduler.scheduleReportFeedbackEnqueue(sessionId, deliveryId),
      isActiveReviewerSession: (sessionId) =>
        this.#followUpManager.isActiveReviewerSession(sessionId),
      onReviewerRuntimeEvent: (event) => this.#followUpManager.onReviewerRuntimeEvent(event),
      onWorkerStageSettled: (sessionId, deliveryId) =>
        this.#followUpManager.onWorkerStageSettled(sessionId, deliveryId),
      isKnownOpenOrOpeningWorker: (sessionId) =>
        this.#workerControl.hasOpenOrOpeningWorker(sessionId),
    });

    this.#proactiveScheduler = new SecretaryProactiveScheduler({
      secretarySessionId: this.#secretarySessionId,
      projectId: this.#projectId,
      workspace: this.#workspace,
      store: this.#store,
      runtime: this.#runtime,
      mainSession: this.#mainSession,
      proactiveConfig: this.#proactiveConfig,
      ...(params.options.onUserDelivery !== undefined
        ? { initialUserDeliveryListener: params.options.onUserDelivery }
        : {}),
      isClosed: () => this.#closed,
      assertOpen: () => this.#assertOpen(),
      getMainSessionSummary: () => this.getMainSessionSummary(),
      resolveWorkResult: (worker) => this.#workerControl.resolveWorkResult(worker),
      consumeSilencedExecution: (executionId) =>
        this.#questionRouter.consumeSilencedExecution(executionId),
      trackPendingPromise: (task) => this.#eventMultiplexer.trackPendingPromise(task),
    });

    this.#questionRouter = new SecretaryQuestionRouter({
      secretarySessionId: this.#secretarySessionId,
      projectId: this.#projectId,
      workspace: this.#workspace,
      store: this.#store,
      runtime: this.#runtime,
      assertOpen: () => this.#assertOpen(),
      getGoalProjectionContext: () => this.#getGoalProjectionContext(),
      requireOwnedWorker: (sid) => this.#workerControl.requireOwnedWorker(sid),
      withWorkerLock: (sid, fn) => this.#workerControl.withWorkerLock(sid, fn),
      assertProfileAuthorized: (profileRef) =>
        this.#workerControl.assertProfileAuthorized(profileRef),
      ensureWorkerLoaded: (worker) => this.#workerControl.ensureWorkerLoaded(worker),
      getActiveMainOrigin: () => this.#turnPolicy.getActiveMainOrigin(),
      recordBackgroundAskedQuestion: (activeRun, questionId) =>
        this.#turnPolicy.recordBackgroundAskedQuestion(activeRun, questionId),
      recordBackgroundAnsweredQuestion: (questionId) =>
        this.#turnPolicy.recordBackgroundAnsweredQuestion(questionId),
      getActiveBackgroundTurnGuardView: () => this.#turnPolicy.getActiveBackgroundTurnGuardView(),
      markBackgroundTurnSilenced: () => this.#turnPolicy.markBackgroundTurnSilenced(),
      recordObservedWorkers: (workers) => this.#turnPolicy.recordObservedWorkers(workers),
      markUntrustedExternalContentIfForeground: (hasUntrusted) =>
        this.#turnPolicy.markUntrustedExternalContentIfForeground(hasUntrusted),
      clearPendingAutoContinuation: (sid) =>
        this.#eventMultiplexer.clearPendingAutoContinuation(sid),
      getOrCreatePendingBuffer: (sid, did) =>
        this.#eventMultiplexer.getOrCreatePendingBuffer(sid, did),
      getPendingBuffer: (did) => this.#eventMultiplexer.getPendingBuffer(did),
      deletePendingBuffer: (did) => this.#eventMultiplexer.deletePendingBuffer(did),
      trackDeliveryReceipt: (sid, receipt) =>
        this.#eventMultiplexer.trackDeliveryReceipt(sid, receipt),
      rebindFollowUpTargetStageOnDraft: (draft, p) =>
        this.#followUpManager.rebindTargetStageOnDraft(draft, p),
    });

    this.#workerControl = new SecretaryWorkerControlController({
      projectId: this.#projectId,
      workspace: this.#workspace,
      secretarySessionId: this.#secretarySessionId,
      store: this.#store,
      runtime: this.#runtime,
      workerProfiles: this.#workerProfiles,
      ...(this.#defaultWorkerProfileRef !== undefined
        ? { defaultWorkerProfileRef: this.#defaultWorkerProfileRef }
        : {}),
      workerMagpie: this.#options.workerMagpie ?? this.#options.magpie,
      questionConfig: this.#questionConfig,
      assertOpen: () => this.#assertOpen(),
      getGoalProjectionContext: () => this.#getGoalProjectionContext(),
      createQuestionCoordinator: () => this.#questionRouter.createQuestionCoordinator(),
      getActiveOriginalUserRequest: () => this.#turnPolicy.getActiveOriginalUserRequest(),
      getActiveForegroundDeliveryId: () => this.#turnPolicy.getActiveForegroundDeliveryId(),
      getActiveForegroundOriginalUserRequestOrUndefined: () =>
        this.#turnPolicy.getActiveForegroundOriginalUserRequestOrUndefined(),
      assertNotBackgroundTurn: (req) => this.#turnPolicy.assertNotBackgroundTurn(req),
      recordObservedWorkers: (workers) => this.#turnPolicy.recordObservedWorkers(workers),
      assertWorkerEligibleForTurnOperation: (p) =>
        this.#turnPolicy.assertWorkerEligibleForTurnOperation(p),
      markUntrustedExternalContentIfForeground: (hasUntrusted) =>
        this.#turnPolicy.markUntrustedExternalContentIfForeground(hasUntrusted),
      beginDelegationOrderSlot: (toolCallId) =>
        this.#turnPolicy.beginDelegationOrderSlot(toolCallId),
      recordDelegatedWorkerAndResolveFocus: (draft, workerSessionId, setFocus) =>
        this.#turnPolicy.recordDelegatedWorkerAndResolveFocus(draft, workerSessionId, setFocus),
      markFocusUpdatedByTurn: () => this.#turnPolicy.markFocusUpdatedByTurn(),
      getOrCreatePendingBuffer: (sid, did) =>
        this.#eventMultiplexer.getOrCreatePendingBuffer(sid, did),
      getPendingBuffer: (did) => this.#eventMultiplexer.getPendingBuffer(did),
      deletePendingBuffer: (did) => this.#eventMultiplexer.deletePendingBuffer(did),
      clearPendingAutoContinuation: (sid) =>
        this.#eventMultiplexer.clearPendingAutoContinuation(sid),
      trackDeliveryReceipt: (sid, receipt) =>
        this.#eventMultiplexer.trackDeliveryReceipt(sid, receipt),
      runFollowUpSyncPropagation: (draft, now) =>
        this.#followUpManager.runSyncPropagation(draft, now),
      onFollowUpWorkerOrStoreChanged: () => this.#followUpManager.onWorkerOrStoreChanged(),
      rebindFollowUpTargetStageOnDraft: (draft, p) =>
        this.#followUpManager.rebindTargetStageOnDraft(draft, p),
    });

    this.#followUpManager = new FollowUpManager(
      this.#createFollowUpHostAdapter(),
      this.#followUpsConfig
    );

    this.#unsubscribe = params.subscribeFirst((event) =>
      this.#eventMultiplexer.onRuntimeEvent(event)
    );
  }

  onAppInitialized(): void {
    this.#followUpManager.scheduleEvaluation();
    this.#proactiveScheduler.maybeScheduleBackgroundWakeup();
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
      isBackgroundTurn: () => this.#turnPolicy.getActiveMainOrigin() === 'host_background',
      getActiveUserRequest: () => this.#turnPolicy.getActiveOriginalUserRequest(),
      getObservedFollowUpsMap: () => this.#turnPolicy.getObservedFollowUpsMap(),
      recordObservedFollowUps: (items) => this.#turnPolicy.recordObservedFollowUps(items),
      requireOwnedWorker: (sid) => this.#workerControl.requireOwnedWorker(sid),
      ensureWorkerLoaded: (w) => this.#workerControl.ensureWorkerLoaded(w),
      withWorkerLock: (sid, fn) => this.#workerControl.withWorkerLock(sid, fn),
      resolveWorkResult: (w, opts) => this.#workerControl.resolveWorkResult(w, opts),
      isAutoContinuationPending: (sid) => this.#eventMultiplexer.hasPendingAutoContinuation(sid),
      clearAutoContinuationPending: (sid) => {
        this.#eventMultiplexer.clearPendingAutoContinuation(sid);
      },
      trackWorkerDeliveryReceipt: (sid, receipt) =>
        this.#eventMultiplexer.trackDeliveryReceipt(sid, receipt),
      createAndRegisterWorkerSession: (p) => this.#workerControl.createAndRegisterWorkerSession(p),
      deliverWorkerBrief: async (p) => {
        this.#eventMultiplexer.getOrCreatePendingBuffer(p.sessionId, p.deliveryId);
        try {
          return await p.workerSession.deliver(p.brief, { deliveryId: p.deliveryId });
        } catch (err) {
          this.#eventMultiplexer.deletePendingBuffer(p.deliveryId);
          throw err;
        }
      },
      createReviewerSession: async (p) => {
        const profile = this.#workerControl.assertProfileAuthorized(p.profileRef);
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
        return collectSecretValues([
          caps.credentials?.getSecretValues(),
          caps.redaction?.secretValues,
        ]);
      },
      scheduleBackgroundWakeup: () => this.#proactiveScheduler.maybeScheduleBackgroundWakeup(),
    };
  }

  createCoordinator(): SecretaryToolCoordinator {
    return this.#workerControl.createCoordinator();
  }

  createQuestionCoordinator(): QuestionToolCoordinator {
    return this.#questionRouter.createQuestionCoordinator();
  }

  createFollowUpCoordinator(): FollowUpToolCoordinator {
    const base = this.#followUpManager.createToolCoordinator();
    return {
      createFollowUp: async (params) => {
        const res = await base.createFollowUp(params);
        this.#turnPolicy.markUntrustedExternalContentIfForeground(
          hasUntrustedFollowUpPayload([res])
        );
        return res;
      },
      updateFollowUp: async (params) => {
        const res = await base.updateFollowUp(params);
        this.#turnPolicy.markUntrustedExternalContentIfForeground(
          hasUntrustedFollowUpPayload([res])
        );
        return res;
      },
      cancelFollowUp: (options) => base.cancelFollowUp(options),
      listFollowUps: async (options) => {
        const res = await base.listFollowUps(options);
        this.#turnPolicy.markUntrustedExternalContentIfForeground(
          hasUntrustedFollowUpPayload(res.items)
        );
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
    return this.#listSkills();
  }

  getActiveMainOrigin(): RuntimeRunOrigin | undefined {
    return this.#turnPolicy.getActiveMainOrigin();
  }

  getActiveForegroundTurn(): ForegroundTurnInfo | undefined {
    return this.#turnPolicy.getActiveForegroundTurn();
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new SecretaryError('SECRETARY_CLOSED', 'SecretaryApp has been closed.');
    }
  }

  #getGoalProjectionContext(): WorkerGoalProjectionContext {
    return {
      runtime: this.#runtime,
      projectId: this.#projectId,
      workspace: this.#workspace,
    };
  }

  resolveMainTurnToolVisibility(
    ctx: RuntimeTransientContextResolveContext
  ): { readonly hiddenTools?: readonly string[] } | undefined {
    return this.#turnPolicy.resolveMainTurnToolVisibility(ctx);
  }

  authorizeMainTool(ctx: ToolExecutionPolicyContext): ToolPolicyDecision {
    return this.#turnPolicy.authorizeMainTool(ctx);
  }

  async resolveMainTransientContext(
    ctx: RuntimeTransientContextResolveContext
  ): Promise<readonly TransientContextItem[] | undefined> {
    if (this.#closed) {
      return undefined;
    }
    this.#turnPolicy.setActiveMainOrigin(ctx.origin);
    const snap = this.#store.getSnapshot();
    const workers = await Promise.all(
      Object.values(snap.workers).map((w) => this.#workerControl.buildWorkerSummary(w))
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
      const { item: qCtx, includedQuestions } =
        buildBoundedPendingQuestionsContextWithIncluded(snap);
      if (qCtx) {
        items.push(qCtx);
        if (ctx.origin === 'user') {
          this.#turnPolicy.markUntrustedExternalContentIfForeground(
            hasUntrustedQuestionPayload(includedQuestions)
          );
        }
      }
    }
    const fuCtx = this.#followUpManager.buildTransientContext();
    if (fuCtx) {
      items.push(fuCtx);
    }

    const includedWorkerRecords = includedWorkers
      .map((summary) => snap.workers[summary.sessionId])
      .filter((rec): rec is PersistedManagedWorkerRecord => rec !== undefined);

    if (ctx.origin === 'host_background') {
      const selectedBatch: PersistedFeedbackItem[] = [];
      const batchFeedbackIds: string[] = [];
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
            batchFeedbackIds.push(fb.feedbackId);
            nextList.push(processingItem);
          } else {
            nextList.push(fb);
          }
        }
        draft.pendingFeedbacks = nextList;
      });

      this.#turnPolicy.beginBackgroundTurnFromTransientContext({
        deliveryId: ctx.deliveryId,
        runId: ctx.runId,
        ...(ctx.executionId !== undefined ? { executionId: ctx.executionId } : {}),
        observedWorkers: includedWorkerRecords,
        observedFollowUps: snap.followUps ?? [],
        batchFeedbackIds,
      });

      const wakeupCtx = buildBackgroundWakeupTransientContext({
        items: selectedBatch,
        questions: this.#store.getSnapshot().questions ?? [],
      });
      if (wakeupCtx) {
        items.push(wakeupCtx);
      }
      return items;
    }

    this.#turnPolicy.refreshForegroundObservationsFromTransientContext({
      observedWorkers: includedWorkerRecords,
      observedFollowUps: snap.followUps ?? [],
    });

    for (const capability of this.#capabilities) {
      const capItems = await capability.resolveTransientContext?.(ctx);
      if (capItems && capItems.length > 0) {
        items.push(...capItems);
      }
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
    const insertedHere = this.#turnPolicy.registerTrustedMainTurn(deliveryId, input);
    const callerOnEvent = options?.onEvent;
    const wrappedOnEvent: RuntimeEventCallback = (event) => {
      this.#turnPolicy.onMainEngineEvent(deliveryId, event);
      return callerOnEvent?.(event);
    };
    try {
      const receipt = await this.#mainSession.deliver(input, {
        ...options,
        deliveryId,
        onEvent: wrappedOnEvent,
      });
      if ((receipt.deduplicated || receipt.initialStatus === 'aborted') && insertedHere) {
        this.#turnPolicy.deleteTrustedMainTurn(deliveryId);
      }
      return receipt;
    } catch (error) {
      if (insertedHere) {
        this.#turnPolicy.deleteTrustedMainTurn(deliveryId);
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

  resolveWorkerInterruption(options: {
    readonly sessionId: string;
    readonly strategy: Parameters<RuntimeSession['resolveInterruption']>[0]['strategy'];
  }): Promise<PersistedSessionSummary> {
    return this.#workerControl.resolveWorkerInterruption(options);
  }

  async getWorkOverview(): Promise<SecretaryWorkOverview> {
    this.#assertOpen();
    const mainSession = await this.getMainSessionSummary();
    const snap = this.#store.getSnapshot();
    const rawWorkers = Object.values(snap.workers);
    const summaries = await Promise.all(
      rawWorkers.map((w) => this.#workerControl.buildWorkerSummary(w))
    );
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

  getWorkDetail(sessionId: string, options?: ReadWorkResultOptions): Promise<SecretaryWorkDetail> {
    return this.#workerControl.getWorkDetail(sessionId, options);
  }

  readWorkProcess(
    sessionId: string,
    options?: ReadWorkProcessOptions
  ): Promise<SecretaryWorkProcessView> {
    return this.#workerControl.readWorkProcess(sessionId, options);
  }

  stopWorkerExecution(
    sessionId: string,
    expectedExecutionId: string
  ): Promise<RuntimeStopExecutionResult> {
    return this.#workerControl.stopWorkerExecution(sessionId, expectedExecutionId, false);
  }

  pauseWork(options: PauseWorkOptions): Promise<PauseWorkResult> {
    return this.#workerControl.pauseWork(options, false);
  }

  resumeWork(options: ResumeWorkOptions): Promise<ResumeWorkResult> {
    return this.#workerControl.resumeWork(options, false);
  }

  cancelWork(options: CancelWorkOptions): Promise<CancelWorkResult> {
    return this.#workerControl.cancelWork(options, false);
  }

  withdrawWorkDelivery(sessionId: string, deliveryId: string): Promise<WithdrawWorkDeliveryResult> {
    return this.#workerControl.withdrawWorkDelivery(sessionId, deliveryId, false);
  }

  setWorkFocus(sessionId: string | null): Promise<SetWorkFocusResult> {
    return this.#workerControl.setWorkFocus(sessionId, false);
  }

  subscribe(listener: SecretaryUserDeliveryListener): () => void {
    return this.#proactiveScheduler.subscribe(listener);
  }

  listUserDeliveries(
    options?: ListUserDeliveriesOptions
  ): Promise<readonly SecretaryUserDelivery[]> {
    return this.#proactiveScheduler.listUserDeliveries(options);
  }

  acknowledgeUserDelivery(userDeliveryId: string): Promise<SecretaryUserDelivery> {
    return this.#proactiveScheduler.acknowledgeUserDelivery(userDeliveryId);
  }

  replayUnacknowledgedDeliveries(): Promise<readonly SecretaryUserDelivery[]> {
    return this.#proactiveScheduler.replayUnacknowledgedDeliveries();
  }

  listPendingQuestions(
    options?: ListPendingQuestionsOptions
  ): Promise<readonly SecretaryQuestionSummary[]> {
    return this.#questionRouter.listPendingQuestions(options);
  }

  getQuestion(questionId: string): Promise<SecretaryQuestionSummary | undefined> {
    return this.#questionRouter.getQuestion(questionId);
  }

  answerQuestion(options: AnswerQuestionOptions): Promise<AnswerQuestionResult> {
    return this.#questionRouter.answerQuestion(options, 'host');
  }

  async getFeedbackOverview(): Promise<SecretaryFeedbackOverview> {
    this.#assertOpen();
    const overview = await this.getWorkOverview();
    return this.#proactiveScheduler.buildFeedbackOverview(overview);
  }

  triggerBackgroundProcessing(): Promise<boolean> {
    return this.#proactiveScheduler.triggerBackgroundProcessing();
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
    for (const capability of this.#capabilities) {
      capability.beginClose?.();
    }
    this.#proactiveScheduler.beginClose();

    this.#closePromise = (async (): Promise<SecretaryCloseResult> => {
      try {
        await this.#followUpManager.close();
        const runtimeClose = await this.#runtime.close();
        await this.#eventMultiplexer.drainPendingPromises();
        for (const capability of this.#capabilities) {
          await capability.close?.();
        }
        await this.#store.flush();
        this.#store.close();
        this.#unsubscribe();
        this.#proactiveScheduler.clearOnClose();
        this.#workerControl.clearOnClose();
        this.#questionRouter.clearOnClose();
        this.#eventMultiplexer.clearOnClose();
        this.#turnPolicy.clearOnClose();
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
  readonly beforeOpenSession?: () => Promise<void>;
}): Promise<SecretaryApp> {
  const { mode, secretarySessionId, base, options, lock, store, runtime, beforeOpenSession } =
    params;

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

  const capabilityHostView: SecretaryCapabilityHostView = {
    secretarySessionId,
    isClosed: () => appRef?.isClosed ?? true,
    getActiveMainOrigin: () => appRef?.getActiveMainOrigin(),
    getActiveForegroundTurn: () => appRef?.getActiveForegroundTurn(),
  };

  const capabilities: SecretaryHostCapability[] = [];
  try {
    const memoryCapability = createMemoryCapability({
      dataDir: base.dataDir,
      config: base.memoryConfig,
      host: capabilityHostView,
      getSecretValues: () =>
        collectConfiguredSecrets({
          magpie: options.magpie,
          ...(options.workerMagpie !== undefined ? { workerMagpie: options.workerMagpie } : {}),
          workerProfiles: base.workerProfiles,
          projectId: base.projectId,
          workspace: base.workspace,
        }),
    });
    capabilities.push(memoryCapability);

    const skillsCapability = createSkillsCapability({
      config: base.skillsConfig,
      host: capabilityHostView,
      ...(options.magpie.contextWindow !== undefined
        ? { contextWindow: options.magpie.contextWindow }
        : {}),
    });
    capabilities.push(skillsCapability);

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
    for (const capability of capabilities) {
      if (capability.isEnabledForMainSession()) {
        allowedMainTools.push(...capability.toolNames);
      }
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
      for (const capability of capabilities) {
        if (capability.isEnabledForMainSession()) {
          tools.push(...capability.createMainTools(toolContext));
        }
      }
      return tools;
    };

    const extraPromptRules = capabilities.flatMap((cap) =>
      cap.isEnabledForMainSession() ? (cap.getPromptRules?.() ?? []) : []
    );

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
      ...(extraPromptRules.length > 0 ? { extraPromptRules } : {}),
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
      capabilities: Object.freeze([...capabilities]),
      memoryHandle: memoryCapability.handle,
      listSkills: () => skillsCapability.listSkills(),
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
  } catch (error) {
    unsubscribe();
    for (const capability of capabilities) {
      capability.beginClose?.();
      await Promise.resolve(capability.close?.()).catch(() => undefined);
    }
    throw error;
  }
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

  try {
    store = SerializedSecretaryStore.createNew(base.dataDir, {
      secretarySessionId,
      projectId: base.projectId,
      workspace: base.workspace,
    });
    runtime = await createSessionRuntime({
      dataDir: join(base.dataDir, SECRETARY_RUNTIME_SUBDIR),
    });

    return await initializeSecretarySessionAndApp({
      mode: 'create',
      secretarySessionId,
      base,
      options,
      lock,
      store,
      runtime,
    });
  } catch (error) {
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
    if (runtime && !runtime.isClosed) {
      await runtime.close().catch(() => undefined);
    }
    store?.close();
    lock.release();
    throw error;
  }
}
