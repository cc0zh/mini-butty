import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { TransientContextItem } from '@mini-butty/engine';
import {
  createSessionRuntime,
  type GoalResult,
  type PersistedSessionSummary,
  type RuntimeDeliveryReceipt,
  type RuntimeEntryAssociationStatus,
  type RuntimeEvent,
  type RuntimeExecutionTrace,
  type RuntimeSendOptions,
  type RuntimeSendResult,
  type RuntimeSession,
  type RuntimeSessionMessageItem,
  type RuntimeStopExecutionResult,
  type SessionGoal,
  type SessionRuntime,
} from '@mini-butty/runtime';
import { SecretaryError } from './errors.js';
import {
  buildSecretaryHostPrompt,
  buildWorkerRuntimeHostOptions,
  SECRETARY_TOOL_NAMES,
} from './prompts.js';
import {
  acquireSecretaryLock,
  appendBoundedStage,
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
  type SecretaryToolCoordinator,
} from './tools.js';
import type {
  CreateSecretaryAppOptions,
  OpenSecretaryAppOptions,
  PersistedManagedWorkerRecord,
  PersistedWorkerStageRecord,
  ReadWorkProcessOptions,
  ReadWorkResultOptions,
  SecretaryApp,
  SecretaryAppOptionsBase,
  SecretaryCloseResult,
  SecretaryStageSettlementStatus,
  SecretaryToolFailureSummary,
  SecretaryVerificationStatus,
  SecretaryWorkDetail,
  SecretaryWorkerSummary,
  SecretaryWorkOverview,
  SecretaryWorkProcessView,
  SecretaryWorkResultView,
  WorkerCapabilityProfile,
  WorkerProfileRegistry,
} from './types.js';
import { buildBoundedWorkIndexContext, sortWorkerSummariesForIndex } from './workIndex.js';

const MAX_TOOL_FAILURES_PER_STAGE = 32;

interface PendingDeliveryBuffer {
  readonly sessionId: string;
  readonly deliveryId: string;
  latestDeliveryId?: string;
  originExecutionId?: string;
  executionId?: string;
  runId?: string;
  settlement: SecretaryStageSettlementStatus;
  executed?: boolean;
  outcome?: PersistedWorkerStageRecord['outcome'];
  stopReason?: string;
  errorCode?: string;
  reasonCode?: string;
  assistantEntryIds: string[];
  entryAssociation?: RuntimeEntryAssociationStatus;
  resultId?: string;
  goalId?: string;
  goalRevision?: number;
  goalSettlementStatus?: PersistedWorkerStageRecord['goalSettlementStatus'];
  goalSettlementReason?: PersistedWorkerStageRecord['goalSettlementReason'];
  toolFailures: SecretaryToolFailureSummary[];
  settledAt?: string;
}

interface ActiveMainTurn {
  readonly deliveryId: string;
  readonly executionId?: string;
  readonly runId: string;
  readonly originalUserRequest: string;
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

function validateBaseOptions(options: SecretaryAppOptionsBase): {
  readonly dataDir: string;
  readonly projectId: string;
  readonly workspace: string;
  readonly workerProfiles: WorkerProfileRegistry;
  readonly defaultWorkerProfileRef?: string;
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
  return {
    dataDir,
    projectId,
    workspace,
    workerProfiles,
    ...(defaultWorkerProfileRef !== undefined ? { defaultWorkerProfileRef } : {}),
  };
}

function mergeToolFailures(
  existing: readonly SecretaryToolFailureSummary[],
  incoming: readonly SecretaryToolFailureSummary[]
): SecretaryToolFailureSummary[] {
  const seen = new Set(
    existing.map((item) => `${item.toolName}\0${item.stage}\0${item.reasonCode ?? ''}`)
  );
  const merged = [...existing];
  for (const item of incoming) {
    if (merged.length >= MAX_TOOL_FAILURES_PER_STAGE) {
      break;
    }
    const key = `${item.toolName}\0${item.stage}\0${item.reasonCode ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

function buildStageFromBuffer(params: {
  readonly stageVersion: number;
  readonly deliveryId: string;
  readonly originalUserRequest: string;
  readonly taskBrief: string;
  readonly acceptedAt: string;
  readonly initialExecutionId?: string;
  readonly initialRunId?: string;
  readonly buffer?: PendingDeliveryBuffer;
}): PersistedWorkerStageRecord {
  const {
    stageVersion,
    deliveryId,
    originalUserRequest,
    taskBrief,
    acceptedAt,
    initialExecutionId,
    initialRunId,
    buffer,
  } = params;

  const originExecutionId = buffer?.originExecutionId ?? buffer?.executionId ?? initialExecutionId;
  const executionId = buffer?.executionId ?? initialExecutionId;
  const runId = buffer?.runId ?? initialRunId;
  const settlement = buffer?.settlement ?? 'pending';

  return {
    stageVersion,
    deliveryId,
    ...(buffer?.latestDeliveryId !== undefined
      ? { latestDeliveryId: buffer.latestDeliveryId }
      : {}),
    ...(originExecutionId !== undefined ? { originExecutionId } : {}),
    ...(executionId !== undefined ? { executionId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    originalUserRequest,
    taskBrief,
    acceptedAt,
    settlement,
    ...(buffer?.executed !== undefined ? { executed: buffer.executed } : {}),
    ...(buffer?.outcome !== undefined ? { outcome: buffer.outcome } : {}),
    ...(buffer?.stopReason !== undefined ? { stopReason: buffer.stopReason } : {}),
    ...(buffer?.errorCode !== undefined ? { errorCode: buffer.errorCode } : {}),
    ...(buffer?.reasonCode !== undefined ? { reasonCode: buffer.reasonCode } : {}),
    assistantEntryIds: buffer ? [...buffer.assistantEntryIds] : [],
    ...(buffer?.entryAssociation !== undefined
      ? { entryAssociation: buffer.entryAssociation }
      : {}),
    ...(buffer?.resultId !== undefined ? { resultId: buffer.resultId } : {}),
    ...(buffer?.goalId !== undefined ? { goalId: buffer.goalId } : {}),
    ...(buffer?.goalRevision !== undefined ? { goalRevision: buffer.goalRevision } : {}),
    ...(buffer?.goalSettlementStatus !== undefined
      ? { goalSettlementStatus: buffer.goalSettlementStatus }
      : {}),
    ...(buffer?.goalSettlementReason !== undefined
      ? { goalSettlementReason: buffer.goalSettlementReason }
      : {}),
    toolFailures: buffer ? [...buffer.toolFailures] : [],
    ...(buffer?.settledAt !== undefined ? { settledAt: buffer.settledAt } : {}),
  };
}

function mergeStageWithBuffer(
  existing: PersistedWorkerStageRecord,
  buffer: PendingDeliveryBuffer
): PersistedWorkerStageRecord {
  const isContinuationAdvance =
    buffer.latestDeliveryId !== undefined && buffer.latestDeliveryId !== existing.latestDeliveryId;
  const keepTerminal =
    !isContinuationAdvance && existing.settlement !== 'pending' && buffer.settlement === 'pending';
  const nextSettlement = keepTerminal
    ? existing.settlement
    : isContinuationAdvance
      ? buffer.settlement
      : buffer.settlement !== 'pending'
        ? buffer.settlement
        : existing.settlement;

  const originExecutionId =
    existing.originExecutionId ?? buffer.originExecutionId ?? existing.executionId;
  const latestDeliveryId = isContinuationAdvance
    ? buffer.latestDeliveryId
    : (existing.latestDeliveryId ?? buffer.latestDeliveryId);
  const executionId = isContinuationAdvance
    ? buffer.executionId
    : (existing.executionId ?? buffer.executionId);
  const runId = isContinuationAdvance ? buffer.runId : (existing.runId ?? buffer.runId);
  const executed = isContinuationAdvance ? buffer.executed : (existing.executed ?? buffer.executed);
  const outcome = isContinuationAdvance ? buffer.outcome : (existing.outcome ?? buffer.outcome);
  const stopReason = isContinuationAdvance
    ? buffer.stopReason
    : (existing.stopReason ?? buffer.stopReason);
  const errorCode = isContinuationAdvance
    ? buffer.errorCode
    : (existing.errorCode ?? buffer.errorCode);
  const reasonCode = isContinuationAdvance
    ? buffer.reasonCode
    : (existing.reasonCode ?? buffer.reasonCode);
  const assistantEntryIds = isContinuationAdvance
    ? buffer.assistantEntryIds
    : existing.assistantEntryIds.length > 0
      ? existing.assistantEntryIds
      : buffer.assistantEntryIds;
  const entryAssociation = isContinuationAdvance
    ? buffer.entryAssociation
    : (existing.entryAssociation ?? buffer.entryAssociation);
  const resultId = isContinuationAdvance ? buffer.resultId : (existing.resultId ?? buffer.resultId);
  const goalId = isContinuationAdvance ? buffer.goalId : (existing.goalId ?? buffer.goalId);
  const goalRevision = isContinuationAdvance
    ? buffer.goalRevision
    : (existing.goalRevision ?? buffer.goalRevision);
  const goalSettlementStatus = isContinuationAdvance
    ? buffer.goalSettlementStatus
    : (existing.goalSettlementStatus ?? buffer.goalSettlementStatus);
  const goalSettlementReason = isContinuationAdvance
    ? buffer.goalSettlementReason
    : (existing.goalSettlementReason ?? buffer.goalSettlementReason);
  const settledAt = isContinuationAdvance
    ? buffer.settledAt
    : (existing.settledAt ?? buffer.settledAt);
  const toolFailures = mergeToolFailures(existing.toolFailures, buffer.toolFailures);

  return {
    stageVersion: existing.stageVersion,
    deliveryId: existing.deliveryId,
    ...(latestDeliveryId !== undefined ? { latestDeliveryId } : {}),
    ...(originExecutionId !== undefined ? { originExecutionId } : {}),
    ...(executionId !== undefined ? { executionId } : {}),
    ...(runId !== undefined ? { runId } : {}),
    originalUserRequest: existing.originalUserRequest,
    taskBrief: existing.taskBrief,
    acceptedAt: existing.acceptedAt,
    settlement: nextSettlement,
    ...(executed !== undefined ? { executed } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(stopReason !== undefined ? { stopReason } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(reasonCode !== undefined ? { reasonCode } : {}),
    assistantEntryIds: [...assistantEntryIds],
    ...(entryAssociation !== undefined ? { entryAssociation } : {}),
    ...(resultId !== undefined ? { resultId } : {}),
    ...(goalId !== undefined ? { goalId } : {}),
    ...(goalRevision !== undefined ? { goalRevision } : {}),
    ...(goalSettlementStatus !== undefined ? { goalSettlementStatus } : {}),
    ...(goalSettlementReason !== undefined ? { goalSettlementReason } : {}),
    toolFailures,
    ...(settledAt !== undefined ? { settledAt } : {}),
  };
}

function getCurrentStage(
  worker: PersistedManagedWorkerRecord
): PersistedWorkerStageRecord | undefined {
  if (worker.currentStageVersion <= 0) {
    return undefined;
  }
  return worker.stages.find((s) => s.stageVersion === worker.currentStageVersion);
}

function deriveVerificationStatus(
  stage: PersistedWorkerStageRecord | undefined,
  runtimeStatus: PersistedSessionSummary,
  hasUnreconciledError = false
): SecretaryVerificationStatus {
  if (hasUnreconciledError) {
    return 'unsettled_unknown';
  }
  if (!stage) {
    return runtimeStatus.status === 'interrupted' ? 'interrupted' : 'not_dispatched';
  }
  if (runtimeStatus.status === 'interrupted') {
    return 'interrupted';
  }
  if (stage.settlement === 'pending') {
    return 'pending';
  }
  if (stage.settlement === 'interrupted') {
    return 'interrupted';
  }
  if (stage.settlement === 'cancelled_pre_exec') {
    return 'cancelled_pre_exec';
  }
  if (stage.settlement === 'unsettled_unknown') {
    return 'unsettled_unknown';
  }
  if (stage.executed !== true) {
    return stage.outcome === 'aborted' ? 'cancelled_pre_exec' : 'failed';
  }
  if (stage.outcome === 'aborted') {
    return 'aborted';
  }
  if (stage.outcome !== 'completed') {
    return 'failed';
  }
  if (stage.resultId !== undefined) {
    return 'available_goal_result';
  }
  if (stage.assistantEntryIds.length > 0 && stage.entryAssociation === 'associated') {
    return 'available_assistant_output';
  }
  return 'unverified_no_result';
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

  #mainSession: RuntimeSession;
  readonly #openWorkers = new Map<string, RuntimeSession>();
  readonly #openingWorkers = new Map<string, Promise<RuntimeSession>>();

  readonly #trustedMainTurns = new Map<string, string>();
  #activeMainTurn: ActiveMainTurn | undefined;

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
    if (params.defaultWorkerProfileRef !== undefined) {
      this.#defaultWorkerProfileRef = params.defaultWorkerProfileRef;
    }
    this.#unsubscribe = params.subscribeFirst((event) => this.#onRuntimeEvent(event));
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

  #assertOpen(): void {
    if (this.#closed) {
      throw new SecretaryError('SECRETARY_CLOSED', 'SecretaryApp has been closed.');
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
        draft.workers[sessionId] = {
          ...worker,
          updatedAt: new Date().toISOString(),
          stages: nextStages,
        };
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
        const originalUserRequest = this.#trustedMainTurns.get(event.deliveryId);
        if (originalUserRequest !== undefined) {
          this.#activeMainTurn = {
            deliveryId: event.deliveryId,
            ...(event.executionId !== undefined ? { executionId: event.executionId } : {}),
            runId: event.runId,
            originalUserRequest,
          };
        }
      } else if (event.type === 'run_settled' && event.kind === 'prompt' && event.deliveryId) {
        if (this.#activeMainTurn?.deliveryId === event.deliveryId) {
          this.#activeMainTurn = undefined;
        }
        this.#trustedMainTurns.delete(event.deliveryId);
      } else if (
        (event.type === 'delivery_cancelled' || event.type === 'delivery_withdrawn') &&
        event.deliveryId
      ) {
        this.#trustedMainTurns.delete(event.deliveryId);
      }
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
        // If auto-continuation (E2+) has already taken over this stage, never let E1's
        // receipt.result overwrite E2's executionId, assistantEntryIds, or goalResult.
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

  async #ensureWorkerLoaded(worker: PersistedManagedWorkerRecord): Promise<RuntimeSession> {
    const existing = this.#openWorkers.get(worker.sessionId);
    if (existing && !existing.isUnloaded) {
      return existing;
    }
    const inflight = this.#openingWorkers.get(worker.sessionId);
    if (inflight) {
      return inflight;
    }

    const profile = this.#workerProfiles[worker.capabilityProfileRef];
    if (!profile) {
      throw new SecretaryError(
        'PROFILE_NOT_AUTHORIZED',
        `Worker capability profile "${worker.capabilityProfileRef}" is no longer registered or authorized by host.`
      );
    }

    const opening = (async () => {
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

    const hasUnreconciledError = this.#unreconciledStageErrors.has(worker.sessionId);
    const verificationStatus = deriveVerificationStatus(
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

    return Object.freeze({
      sessionId: worker.sessionId,
      assignmentSeq: worker.assignmentSeq,
      title: worker.title,
      capabilityProfileRef: worker.capabilityProfileRef,
      profileAuthorized: Object.hasOwn(this.#workerProfiles, worker.capabilityProfileRef),
      stageVersion: worker.currentStageVersion,
      originalUserRequest: currentStage?.originalUserRequest ?? '',
      taskBrief: currentStage?.taskBrief ?? '',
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
      createdAt: worker.createdAt,
      updatedAt: worker.updatedAt,
    });
  }

  async #resolveWorkResult(
    worker: PersistedManagedWorkerRecord,
    options?: ReadWorkResultOptions
  ): Promise<SecretaryWorkResultView> {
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

    const currentStage = getCurrentStage(worker);
    if (
      options?.expectedStageVersion !== undefined &&
      options.expectedStageVersion !== worker.currentStageVersion
    ) {
      throw new SecretaryError(
        'STAGE_CONFLICT',
        `Worker "${worker.sessionId}" is at stageVersion ${worker.currentStageVersion}, expected ${options.expectedStageVersion}.`
      );
    }

    const unreconciledError = this.#unreconciledStageErrors.get(worker.sessionId);
    const verificationStatus = deriveVerificationStatus(
      currentStage,
      runtimeStatus,
      unreconciledError !== undefined
    );
    if (unreconciledError !== undefined) {
      return Object.freeze({
        sessionId: worker.sessionId,
        stageVersion: unreconciledError.stageVersion,
        available: false,
        verificationStatus: 'unsettled_unknown',
        reason: unreconciledError.reason,
        deliveryId: unreconciledError.deliveryId,
        toolFailures: Object.freeze([...(currentStage?.toolFailures ?? [])]),
        usedTraceFallback: false,
        messages: Object.freeze([]),
        unavailableEntryIds: Object.freeze([]),
      });
    }

    if (!currentStage) {
      return Object.freeze({
        sessionId: worker.sessionId,
        stageVersion: 0,
        available: false,
        verificationStatus,
        reason:
          runtimeStatus.status === 'interrupted'
            ? (runtimeStatus.interruption?.warning ?? 'Worker session is interrupted in Runtime.')
            : 'Worker session has no dispatched stage yet.',
        toolFailures: Object.freeze([]),
        usedTraceFallback: false,
        messages: Object.freeze([]),
        unavailableEntryIds: Object.freeze([]),
        ...(runtimeStatus.interruption !== undefined
          ? { interruption: runtimeStatus.interruption }
          : {}),
      });
    }

    if (runtimeStatus.status === 'interrupted') {
      return Object.freeze({
        sessionId: worker.sessionId,
        stageVersion: currentStage.stageVersion,
        available: false,
        verificationStatus: 'interrupted',
        reason:
          runtimeStatus.interruption?.warning ??
          'Worker session was interrupted in Runtime during or after the latest stage and has not been resolved.',
        ...(currentStage.executionId !== undefined
          ? { executionId: currentStage.executionId }
          : {}),
        deliveryId: currentStage.deliveryId,
        ...(currentStage.outcome !== undefined ? { outcome: currentStage.outcome } : {}),
        ...(currentStage.stopReason !== undefined ? { stopReason: currentStage.stopReason } : {}),
        ...(currentStage.errorCode !== undefined ? { errorCode: currentStage.errorCode } : {}),
        toolFailures: Object.freeze([...currentStage.toolFailures]),
        usedTraceFallback: false,
        messages: Object.freeze([]),
        unavailableEntryIds: Object.freeze([]),
        ...(runtimeStatus.interruption !== undefined
          ? { interruption: runtimeStatus.interruption }
          : {}),
      });
    }

    if (currentStage.settlement !== 'settled') {
      const reasonMap: Record<Exclude<SecretaryStageSettlementStatus, 'settled'>, string> = {
        pending: 'Current work stage is still pending/running and has not settled.',
        cancelled_pre_exec: 'Current work stage was cancelled before execution entered Host.',
        interrupted:
          runtimeStatus.interruption?.warning ??
          'Worker session was interrupted during execution and has not been resolved.',
        unsettled_unknown:
          'Current work stage did not settle cleanly (crash/timeout); unknown side effects were not replayed.',
      };
      return Object.freeze({
        sessionId: worker.sessionId,
        stageVersion: currentStage.stageVersion,
        available: false,
        verificationStatus,
        reason: reasonMap[currentStage.settlement],
        ...(currentStage.executionId !== undefined
          ? { executionId: currentStage.executionId }
          : {}),
        deliveryId: currentStage.deliveryId,
        ...(currentStage.outcome !== undefined ? { outcome: currentStage.outcome } : {}),
        ...(currentStage.stopReason !== undefined ? { stopReason: currentStage.stopReason } : {}),
        ...(currentStage.errorCode !== undefined ? { errorCode: currentStage.errorCode } : {}),
        toolFailures: Object.freeze([...currentStage.toolFailures]),
        usedTraceFallback: false,
        messages: Object.freeze([]),
        unavailableEntryIds: Object.freeze([]),
        ...(runtimeStatus.interruption !== undefined
          ? { interruption: runtimeStatus.interruption }
          : {}),
      });
    }

    if (currentStage.executed !== true || currentStage.outcome !== 'completed') {
      return Object.freeze({
        sessionId: worker.sessionId,
        stageVersion: currentStage.stageVersion,
        available: false,
        verificationStatus,
        reason: `Current work stage settled with outcome="${currentStage.outcome ?? 'unknown'}" (executed=${String(currentStage.executed)}).`,
        ...(currentStage.executionId !== undefined
          ? { executionId: currentStage.executionId }
          : {}),
        deliveryId: currentStage.deliveryId,
        ...(currentStage.outcome !== undefined ? { outcome: currentStage.outcome } : {}),
        ...(currentStage.stopReason !== undefined ? { stopReason: currentStage.stopReason } : {}),
        ...(currentStage.errorCode !== undefined ? { errorCode: currentStage.errorCode } : {}),
        toolFailures: Object.freeze([...currentStage.toolFailures]),
        usedTraceFallback: false,
        messages: Object.freeze([]),
        unavailableEntryIds: Object.freeze([]),
      });
    }

    let goalResult: GoalResult | undefined;
    if (currentStage.resultId !== undefined) {
      goalResult = await this.#runtime.getGoalResult({
        projectId: this.#projectId,
        sessionId: worker.sessionId,
        workspace: this.#workspace,
        resultId: currentStage.resultId,
      });
    }

    const previewMaxChars = options?.previewMaxChars ?? 4_000;
    const pageMaxChars = options?.pageMaxChars ?? 24_000;
    let messages: RuntimeSessionMessageItem[] = [];
    let unavailableEntryIds: string[] = [];
    let usedTraceFallback = false;

    if (currentStage.executionId !== undefined) {
      const execMessages = await this.#runtime.readExecutionMessages({
        projectId: this.#projectId,
        sessionId: worker.sessionId,
        workspace: this.#workspace,
        executionId: currentStage.executionId,
        deliveryId: currentStage.latestDeliveryId ?? currentStage.deliveryId,
        previewMaxChars,
        pageMaxChars,
      });
      if (execMessages.status === 'resolved') {
        messages = [...execMessages.items];
        unavailableEntryIds = execMessages.unavailableEntries.map((u) => u.entryId);
      } else if (
        execMessages.status === 'unassociated' &&
        execMessages.reason === 'execution_not_found' &&
        currentStage.assistantEntryIds.length > 0
      ) {
        usedTraceFallback = true;
      }
    } else if (currentStage.assistantEntryIds.length > 0) {
      usedTraceFallback = true;
    }

    if (usedTraceFallback && currentStage.assistantEntryIds.length > 0) {
      let remainingBudget = pageMaxChars;
      for (const entryId of currentStage.assistantEntryIds) {
        if (remainingBudget <= 0) {
          unavailableEntryIds.push(entryId);
          continue;
        }
        try {
          const chunk = await this.#runtime.readSessionMessage({
            projectId: this.#projectId,
            sessionId: worker.sessionId,
            workspace: this.#workspace,
            entryId,
            offset: 0,
            maxChars: Math.min(previewMaxChars, remainingBudget),
          });
          remainingBudget -= chunk.returnedChars;
          messages.push(
            Object.freeze({
              entryId: chunk.entryId,
              role: chunk.role,
              ...(chunk.timestamp !== undefined ? { timestamp: chunk.timestamp } : {}),
              text: chunk.text,
              totalChars: chunk.totalChars,
              truncated: chunk.truncated,
              contentHash: chunk.contentHash,
            })
          );
        } catch {
          unavailableEntryIds.push(entryId);
        }
      }
    }

    const available = goalResult !== undefined || messages.length > 0;
    const finalStatus: SecretaryVerificationStatus = available
      ? goalResult !== undefined
        ? 'available_goal_result'
        : 'available_assistant_output'
      : 'unverified_no_result';

    return Object.freeze({
      sessionId: worker.sessionId,
      stageVersion: currentStage.stageVersion,
      available,
      verificationStatus: finalStatus,
      reason: available
        ? currentStage.toolFailures.length > 0
          ? 'Verified result available (execution recorded prior tool failures; see toolFailures).'
          : 'Verified result available.'
        : 'Execution completed, but no verified goalResult or visible assistant output could be resolved.',
      ...(currentStage.executionId !== undefined ? { executionId: currentStage.executionId } : {}),
      deliveryId: currentStage.deliveryId,
      outcome: currentStage.outcome,
      ...(currentStage.stopReason !== undefined ? { stopReason: currentStage.stopReason } : {}),
      ...(currentStage.errorCode !== undefined ? { errorCode: currentStage.errorCode } : {}),
      toolFailures: Object.freeze([...currentStage.toolFailures]),
      usedTraceFallback,
      ...(goalResult !== undefined ? { goalResult } : {}),
      messages: Object.freeze(messages),
      unavailableEntryIds: Object.freeze(unavailableEntryIds),
    });
  }

  #getActiveOriginalUserRequest(): string {
    if (!this.#activeMainTurn) {
      throw new SecretaryError(
        'DISPATCH_FAILED',
        'Trusted active user turn context is missing; cannot bind originalUserRequest.'
      );
    }
    return this.#activeMainTurn.originalUserRequest;
  }

  createCoordinator(): SecretaryToolCoordinator {
    return {
      delegateWork: async (params: DelegateWorkToolParams): Promise<DelegateWorkToolResult> => {
        this.#assertOpen();
        const originalUserRequest = this.#getActiveOriginalUserRequest();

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

          const now = new Date().toISOString();
          const assignmentSeq = await this.#store.mutate((draft) => {
            const seq = draft.nextAssignmentSeq;
            draft.nextAssignmentSeq = seq + 1;
            draft.workers[workerSessionId] = {
              sessionId: workerSessionId,
              assignmentSeq: seq,
              title: params.title,
              capabilityProfileRef: profileRef,
              goalMode,
              ...(goal !== undefined ? { goalId: goal.goalId } : {}),
              createdAt: now,
              updatedAt: now,
              currentStageVersion: 0,
              stages: [],
            };
            return seq;
          });

          this.#getOrCreatePendingBuffer(workerSessionId, deliveryId);
          let receipt: RuntimeDeliveryReceipt;
          try {
            receipt = await workerSession.deliver(params.taskBrief, { deliveryId });
          } catch (error) {
            this.#pendingDeliveries.delete(deliveryId);
            throw error;
          }

          this.#trackDeliveryReceipt(workerSessionId, receipt);

          const stage = await this.#store.mutate((draft) => {
            const worker = draft.workers[workerSessionId];
            if (!worker) {
              throw new SecretaryError(
                'STORE_CORRUPT',
                `Worker "${workerSessionId}" disappeared before stage commit.`
              );
            }
            const buf = this.#pendingDeliveries.get(deliveryId);
            const builtStage = buildStageFromBuffer({
              stageVersion: 1,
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
            draft.workers[workerSessionId] = {
              ...worker,
              updatedAt: new Date().toISOString(),
              currentStageVersion: 1,
              stages: appendBoundedStage(worker.stages, builtStage),
            };
            return builtStage;
          });

          return {
            sessionId: workerSessionId,
            assignmentSeq,
            title: params.title,
            capabilityProfileRef: profileRef,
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
      },

      listWorks: async (params) => {
        this.#assertOpen();
        const limit = params.limit ?? 10;
        const rawWorkers = Object.values(this.#store.getSnapshot().workers);
        const summaries = await Promise.all(rawWorkers.map((w) => this.#buildWorkerSummary(w)));
        const sorted = sortWorkerSummariesForIndex(summaries);
        const q = params.query?.toLowerCase();
        const filtered = q
          ? sorted.filter(
              (item) =>
                item.title.toLowerCase().includes(q) ||
                item.originalUserRequest.toLowerCase().includes(q) ||
                item.sessionId.toLowerCase().includes(q) ||
                String(item.assignmentSeq) === q ||
                `#${item.assignmentSeq}` === q
            )
          : sorted;
        return {
          totalManaged: summaries.length,
          availableProfileRefs: Object.keys(this.#workerProfiles),
          items: filtered.slice(0, limit),
        };
      },

      getWorkStatus: async (sessionId: string): Promise<SecretaryWorkerSummary> => {
        this.#assertOpen();
        const worker = await this.#requireOwnedWorker(sessionId);
        return this.#buildWorkerSummary(worker);
      },

      readWorkResult: async (
        sessionId: string,
        options?: ReadWorkResultOptions
      ): Promise<SecretaryWorkResultView> => {
        this.#assertOpen();
        const worker = await this.#requireOwnedWorker(sessionId);
        return this.#resolveWorkResult(worker, options);
      },

      continueWork: async (params: ContinueWorkToolParams): Promise<ContinueWorkToolResult> => {
        this.#assertOpen();
        const originalUserRequest = this.#getActiveOriginalUserRequest();
        const worker = await this.#requireOwnedWorker(params.sessionId);

        if (this.#unreconciledStageErrors.has(worker.sessionId)) {
          throw new SecretaryError(
            'STAGE_CONFLICT',
            `Worker "${worker.sessionId}" has an unreconciled persistence failure after Runtime acceptance; close and reopen to reconcile before continuing.`
          );
        }

        if (
          params.expectedStageVersion !== undefined &&
          params.expectedStageVersion !== worker.currentStageVersion
        ) {
          throw new SecretaryError(
            'STAGE_CONFLICT',
            `Worker "${worker.sessionId}" is at stageVersion ${worker.currentStageVersion}, expected ${params.expectedStageVersion}.`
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
            draft.workers[worker.sessionId] = {
              ...latestWorker,
              goalMode: nextGoalMode,
              ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
              updatedAt: new Date().toISOString(),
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

        return {
          sessionId: worker.sessionId,
          assignmentSeq: worker.assignmentSeq,
          title: worker.title,
          capabilityProfileRef: worker.capabilityProfileRef,
          stageVersion: stage.stageVersion,
          deliveryId,
          ...(stage.executionId !== undefined ? { executionId: stage.executionId } : {}),
          initialStatus: receipt.initialStatus,
          ...(nextGoalId !== undefined ? { goalId: nextGoalId } : {}),
          acceptedAt: receipt.acceptedAt,
        };
      },

      stopWorkerExecution: async (
        sessionId: string,
        expectedExecutionId: string
      ): Promise<RuntimeStopExecutionResult> => {
        this.#assertOpen();
        const worker = await this.#requireOwnedWorker(sessionId);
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
      },
    };
  }

  async buildWorkIndexForExecution(): Promise<TransientContextItem | undefined> {
    if (this.#closed) {
      return undefined;
    }
    const workers = await Promise.all(
      Object.values(this.#store.getSnapshot().workers).map((w) => this.#buildWorkerSummary(w))
    );
    return buildBoundedWorkIndexContext({
      workers,
      availableProfileRefs: Object.keys(this.#workerProfiles),
    });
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
      // Delegate exact Runtime error contract without mutating #trustedMainTurns.
      return this.#mainSession.deliver(input, options);
    }

    const deliveryId = rawDeliveryId !== undefined ? rawDeliveryId.trim() : randomUUID();
    const insertedHere = !this.#trustedMainTurns.has(deliveryId);
    if (insertedHere) {
      this.#trustedMainTurns.set(deliveryId, input);
    }
    try {
      const receipt = await this.#mainSession.deliver(input, {
        ...options,
        deliveryId,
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
    const worker = await this.#requireOwnedWorker(options.sessionId);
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
          draft.workers[worker.sessionId] = {
            ...latest,
            updatedAt: new Date().toISOString(),
            stages: nextStages,
          };
        }
      });
      this.#unreconciledStageErrors.delete(worker.sessionId);
    }
    return summary;
  }

  async getWorkOverview(): Promise<SecretaryWorkOverview> {
    this.#assertOpen();
    const mainSession = await this.getMainSessionSummary();
    const rawWorkers = Object.values(this.#store.getSnapshot().workers);
    const summaries = await Promise.all(rawWorkers.map((w) => this.#buildWorkerSummary(w)));
    const sorted = sortWorkerSummariesForIndex(summaries);
    return Object.freeze({
      secretarySessionId: this.#secretarySessionId,
      projectId: this.#projectId,
      workspace: this.#workspace,
      mainSession,
      availableProfileRefs: Object.freeze(Object.keys(this.#workerProfiles)),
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

  async stopWorkerExecution(
    sessionId: string,
    expectedExecutionId: string
  ): Promise<RuntimeStopExecutionResult> {
    return this.createCoordinator().stopWorkerExecution(sessionId, expectedExecutionId);
  }

  async close(): Promise<SecretaryCloseResult> {
    if (this.#closePromise) {
      return this.#closePromise;
    }
    this.#closed = true;

    this.#closePromise = (async (): Promise<SecretaryCloseResult> => {
      try {
        const runtimeClose = await this.#runtime.close();
        if (this.#pendingResultPromises.size > 0) {
          await Promise.allSettled([...this.#pendingResultPromises]);
        }
        await this.#store.flush();
        this.#store.close();
        this.#unsubscribe();
        this.#openWorkers.clear();
        this.#openingWorkers.clear();
        this.#trustedMainTurns.clear();
        this.#activeMainTurn = undefined;
        return runtimeClose;
      } finally {
        this.#lock.release();
      }
    })();

    return this.#closePromise;
  }
}

async function reconcilePendingStagesOnOpen(params: {
  readonly runtime: SessionRuntime;
  readonly store: SerializedSecretaryStore;
  readonly projectId: string;
  readonly workspace: string;
}): Promise<void> {
  const { runtime, store, projectId, workspace } = params;
  const snapshot = store.getSnapshot();

  // Reconcile secretary main session first without auto-replaying.
  await runtime.reconcileSession({
    projectId,
    sessionId: snapshot.secretarySessionId,
    workspace,
  });

  const updates: Array<{
    readonly sessionId: string;
    readonly stageVersion: number;
    readonly patch: Partial<PersistedWorkerStageRecord>;
  }> = [];

  for (const worker of Object.values(snapshot.workers)) {
    const summary = await runtime.reconcileSession({
      projectId,
      sessionId: worker.sessionId,
      workspace,
    });
    const currentStage = getCurrentStage(worker);
    if (!currentStage) {
      continue;
    }

    const list = await runtime.listExecutionTraces({
      projectId,
      sessionId: worker.sessionId,
      workspace,
      limit: 64,
    });

    if (list.status === 'unavailable') {
      if (summary.status === 'interrupted' && currentStage.settlement !== 'interrupted') {
        updates.push({
          sessionId: worker.sessionId,
          stageVersion: currentStage.stageVersion,
          patch: {
            settlement: 'interrupted',
            reasonCode: 'reconciled_runtime_interrupted',
            assistantEntryIds: [],
          },
        });
      }
      continue;
    }

    const chronological = [...list.traces].reverse();
    let anchorIdx = chronological.findIndex((t) => t.deliveryId === currentStage.deliveryId);
    if (anchorIdx < 0 && currentStage.originExecutionId) {
      anchorIdx = chronological.findIndex((t) => t.executionId === currentStage.originExecutionId);
    }
    if (anchorIdx < 0 && currentStage.executionId) {
      anchorIdx = chronological.findIndex((t) => t.executionId === currentStage.executionId);
    }

    if (anchorIdx >= 0) {
      const anchor = chronological[anchorIdx];
      if (!anchor) {
        continue;
      }
      const promptTail = chronological.slice(anchorIdx + 1).filter((t) => t.kind === 'prompt');
      const expectedGoalId =
        currentStage.goalId ?? (worker.goalMode === 'goal' ? worker.goalId : undefined);

      let prevTrace: RuntimeExecutionTrace = anchor;
      let chainValid = true;
      const chainTraces: RuntimeExecutionTrace[] = [anchor];

      for (const nextTrace of promptTail) {
        const expectedGoalRevision =
          prevTrace.autoContinuation?.goalRevision ?? prevTrace.goalRevision;
        const validContinuation =
          expectedGoalId !== undefined &&
          nextTrace.origin === 'internal_continuation' &&
          nextTrace.goalId === expectedGoalId &&
          prevTrace.autoContinuation?.status === 'scheduled' &&
          prevTrace.autoContinuation.goalId === expectedGoalId &&
          (expectedGoalRevision === undefined || nextTrace.goalRevision === expectedGoalRevision);

        if (!validContinuation) {
          chainValid = false;
          break;
        }
        chainTraces.push(nextTrace);
        prevTrace = nextTrace;
      }

      if (!chainValid) {
        updates.push({
          sessionId: worker.sessionId,
          stageVersion: currentStage.stageVersion,
          patch: {
            settlement: summary.status === 'interrupted' ? 'interrupted' : 'unsettled_unknown',
            reasonCode:
              summary.status === 'interrupted'
                ? 'reconciled_runtime_interrupted'
                : 'reconciled_untracked_runtime_execution',
            assistantEntryIds: [],
          },
        });
        continue;
      }

      const finalTrace = chainTraces[chainTraces.length - 1] ?? anchor;
      const aggFailures = mergeToolFailures(
        currentStage.toolFailures,
        chainTraces.flatMap((trace) =>
          (trace.tools ?? [])
            .filter((t) => t.isError)
            .map((t) => ({
              toolName: t.toolName,
              stage: t.stage,
              ...(t.reasonCode !== undefined ? { reasonCode: t.reasonCode } : {}),
            }))
        )
      );

      const nextSettlement: SecretaryStageSettlementStatus =
        summary.status === 'interrupted' || finalTrace.interrupted
          ? 'interrupted'
          : !finalTrace.settled
            ? 'unsettled_unknown'
            : !finalTrace.executed
              ? 'cancelled_pre_exec'
              : 'settled';

      const targetResultId =
        nextSettlement === 'settled' ? finalTrace.goalSettlement?.resultId : undefined;
      const targetEntries = nextSettlement === 'settled' ? [...finalTrace.assistantEntryIds] : [];
      const targetLatestDeliveryId =
        finalTrace.deliveryId !== undefined && finalTrace.deliveryId !== currentStage.deliveryId
          ? finalTrace.deliveryId
          : undefined;
      const targetOriginExecutionId = currentStage.originExecutionId ?? anchor.executionId;

      const needsPatch =
        currentStage.settlement !== nextSettlement ||
        currentStage.executionId !== finalTrace.executionId ||
        currentStage.latestDeliveryId !== targetLatestDeliveryId ||
        currentStage.originExecutionId !== targetOriginExecutionId ||
        currentStage.resultId !== targetResultId ||
        currentStage.assistantEntryIds.join('\0') !== targetEntries.join('\0') ||
        currentStage.toolFailures.length !== aggFailures.length;

      if (needsPatch) {
        updates.push({
          sessionId: worker.sessionId,
          stageVersion: currentStage.stageVersion,
          patch: {
            ...(targetOriginExecutionId !== undefined
              ? { originExecutionId: targetOriginExecutionId }
              : {}),
            ...(targetLatestDeliveryId !== undefined
              ? { latestDeliveryId: targetLatestDeliveryId }
              : {}),
            executionId: finalTrace.executionId,
            runId: finalTrace.runId,
            settlement: nextSettlement,
            executed: finalTrace.executed,
            outcome: finalTrace.outcome,
            ...(finalTrace.stopReason !== undefined ? { stopReason: finalTrace.stopReason } : {}),
            ...(finalTrace.errorCode !== undefined ? { errorCode: finalTrace.errorCode } : {}),
            reasonCode:
              summary.status === 'interrupted' && !finalTrace.interrupted
                ? 'reconciled_runtime_interrupted'
                : finalTrace.reasonCode,
            assistantEntryIds: targetEntries,
            entryAssociation: finalTrace.entryAssociation,
            ...(finalTrace.goalSettlement?.status !== undefined
              ? { goalSettlementStatus: finalTrace.goalSettlement.status }
              : {}),
            ...(finalTrace.goalSettlement?.goalId !== undefined
              ? { goalId: finalTrace.goalSettlement.goalId }
              : {}),
            ...(finalTrace.goalSettlement?.revision !== undefined
              ? { goalRevision: finalTrace.goalSettlement.revision }
              : {}),
            ...(targetResultId !== undefined ? { resultId: targetResultId } : {}),
            ...(finalTrace.goalSettlement?.reason !== undefined
              ? { goalSettlementReason: finalTrace.goalSettlement.reason }
              : {}),
            toolFailures: aggFailures,
            settledAt: finalTrace.settledAt,
          },
        });
      }
      continue;
    }

    // anchorIdx < 0: currentStage's trace is absent from the 64-entry trace ring buffer.
    if (currentStage.settlement === 'pending') {
      updates.push({
        sessionId: worker.sessionId,
        stageVersion: currentStage.stageVersion,
        patch: {
          settlement: summary.status === 'interrupted' ? 'interrupted' : 'unsettled_unknown',
          outcome: 'unknown',
          reasonCode:
            summary.status === 'interrupted'
              ? 'reconciled_interrupted'
              : 'reconciled_missing_trace',
          assistantEntryIds: [],
          settledAt: new Date().toISOString(),
        },
      });
      continue;
    }

    if (summary.status === 'interrupted' && currentStage.settlement !== 'interrupted') {
      updates.push({
        sessionId: worker.sessionId,
        stageVersion: currentStage.stageVersion,
        patch: {
          settlement: 'interrupted',
          reasonCode: 'reconciled_runtime_interrupted_on_settled_stage',
          assistantEntryIds: [],
        },
      });
      continue;
    }

    const promptTraces = chronological.filter((t) => t.kind === 'prompt');
    const hasUntrackedPromptInWindow = promptTraces.some((t) => {
      if (
        t.deliveryId === currentStage.deliveryId ||
        t.deliveryId === currentStage.latestDeliveryId ||
        worker.stages.some((s) => s.deliveryId === t.deliveryId || s.executionId === t.executionId)
      ) {
        return false;
      }
      // If currentStage.executionId was evicted from the 64-entry FIFO trace buffer, any
      // prompt trace still present inside the buffer is strictly newer than currentStage.
      if (currentStage.executionId !== undefined) {
        return true;
      }
      return t.startedAt >= currentStage.acceptedAt;
    });

    if (hasUntrackedPromptInWindow && currentStage.settlement !== 'unsettled_unknown') {
      updates.push({
        sessionId: worker.sessionId,
        stageVersion: currentStage.stageVersion,
        patch: {
          settlement: 'unsettled_unknown',
          reasonCode: 'reconciled_untracked_runtime_execution',
          assistantEntryIds: [],
        },
      });
    }
  }

  if (updates.length > 0) {
    await store.mutate((draft) => {
      for (const upd of updates) {
        const worker = draft.workers[upd.sessionId];
        if (!worker) continue;
        const idx = worker.stages.findIndex((s) => s.stageVersion === upd.stageVersion);
        if (idx < 0) continue;
        const cur = worker.stages[idx];
        if (!cur) continue;
        const nextStages = [...worker.stages];
        const nextBase: PersistedWorkerStageRecord = {
          stageVersion: cur.stageVersion,
          deliveryId: cur.deliveryId,
          originalUserRequest: cur.originalUserRequest,
          taskBrief: cur.taskBrief,
          acceptedAt: cur.acceptedAt,
          settlement: upd.patch.settlement ?? cur.settlement,
          assistantEntryIds: upd.patch.assistantEntryIds ?? cur.assistantEntryIds,
          toolFailures: upd.patch.toolFailures ?? cur.toolFailures,
          ...(upd.patch.latestDeliveryId !== undefined
            ? { latestDeliveryId: upd.patch.latestDeliveryId }
            : cur.latestDeliveryId !== undefined && upd.patch.settlement === undefined
              ? { latestDeliveryId: cur.latestDeliveryId }
              : {}),
          ...((upd.patch.originExecutionId ?? cur.originExecutionId) !== undefined
            ? { originExecutionId: upd.patch.originExecutionId ?? cur.originExecutionId }
            : {}),
          ...((upd.patch.executionId ?? cur.executionId) !== undefined
            ? { executionId: upd.patch.executionId ?? cur.executionId }
            : {}),
          ...((upd.patch.runId ?? cur.runId) !== undefined
            ? { runId: upd.patch.runId ?? cur.runId }
            : {}),
          ...((upd.patch.executed ?? cur.executed) !== undefined
            ? { executed: upd.patch.executed ?? cur.executed }
            : {}),
          ...((upd.patch.outcome ?? cur.outcome) !== undefined
            ? { outcome: upd.patch.outcome ?? cur.outcome }
            : {}),
          ...((upd.patch.stopReason ?? cur.stopReason) !== undefined
            ? { stopReason: upd.patch.stopReason ?? cur.stopReason }
            : {}),
          ...((upd.patch.errorCode ?? cur.errorCode) !== undefined
            ? { errorCode: upd.patch.errorCode ?? cur.errorCode }
            : {}),
          ...((upd.patch.reasonCode ?? cur.reasonCode) !== undefined
            ? { reasonCode: upd.patch.reasonCode ?? cur.reasonCode }
            : {}),
          ...((upd.patch.entryAssociation ?? cur.entryAssociation) !== undefined
            ? { entryAssociation: upd.patch.entryAssociation ?? cur.entryAssociation }
            : {}),
          ...(upd.patch.settlement === 'settled' && upd.patch.resultId !== undefined
            ? { resultId: upd.patch.resultId }
            : {}),
          ...((upd.patch.goalId ?? cur.goalId) !== undefined
            ? { goalId: upd.patch.goalId ?? cur.goalId }
            : {}),
          ...((upd.patch.goalRevision ?? cur.goalRevision) !== undefined
            ? { goalRevision: upd.patch.goalRevision ?? cur.goalRevision }
            : {}),
          ...(upd.patch.goalSettlementStatus !== undefined
            ? { goalSettlementStatus: upd.patch.goalSettlementStatus }
            : {}),
          ...(upd.patch.goalSettlementReason !== undefined
            ? { goalSettlementReason: upd.patch.goalSettlementReason }
            : {}),
          ...((upd.patch.settledAt ?? cur.settledAt) !== undefined
            ? { settledAt: upd.patch.settledAt ?? cur.settledAt }
            : {}),
        };
        nextStages[idx] = nextBase;
        draft.workers[upd.sessionId] = {
          ...worker,
          updatedAt: new Date().toISOString(),
          stages: nextStages,
        };
      }
    });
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

  if (beforeOpenSession) {
    await beforeOpenSession();
  }

  const coordinatorProxy: SecretaryToolCoordinator = {
    delegateWork: (p) => {
      if (!appRef) throw new SecretaryError('SECRETARY_CLOSED', 'Secretary not initialized.');
      return appRef.createCoordinator().delegateWork(p);
    },
    listWorks: (p) => {
      if (!appRef) throw new SecretaryError('SECRETARY_CLOSED', 'Secretary not initialized.');
      return appRef.createCoordinator().listWorks(p);
    },
    getWorkStatus: (id) => {
      if (!appRef) throw new SecretaryError('SECRETARY_CLOSED', 'Secretary not initialized.');
      return appRef.createCoordinator().getWorkStatus(id);
    },
    readWorkResult: (id, opts) => {
      if (!appRef) throw new SecretaryError('SECRETARY_CLOSED', 'Secretary not initialized.');
      return appRef.createCoordinator().readWorkResult(id, opts);
    },
    continueWork: (p) => {
      if (!appRef) throw new SecretaryError('SECRETARY_CLOSED', 'Secretary not initialized.');
      return appRef.createCoordinator().continueWork(p);
    },
    stopWorkerExecution: (id, execId) => {
      if (!appRef) throw new SecretaryError('SECRETARY_CLOSED', 'Secretary not initialized.');
      return appRef.createCoordinator().stopWorkerExecution(id, execId);
    },
  };

  const secretaryTools = createSecretaryTools(coordinatorProxy);
  const promptCfg = buildSecretaryHostPrompt({
    ...(options.secretaryPrompt !== undefined ? { prompt: options.secretaryPrompt } : {}),
    ...(options.secretarySystemPrompt !== undefined
      ? { systemPrompt: options.secretarySystemPrompt }
      : {}),
    ...(options.secretaryAppendSystemPrompt !== undefined
      ? { appendSystemPrompt: options.secretaryAppendSystemPrompt }
      : {}),
  });

  const sessionOptions = {
    sessionId: secretarySessionId,
    project: { projectId: base.projectId, workspace: base.workspace },
    magpie: options.magpie,
    prompt: promptCfg.prompt,
    ...(promptCfg.appendSystemPrompt !== undefined
      ? { appendSystemPrompt: promptCfg.appendSystemPrompt }
      : {}),
    tools: secretaryTools,
    policy: { allowedTools: [...SECRETARY_TOOL_NAMES] },
    resolveTransientContext: () => appRef?.buildWorkIndexForExecution(),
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
      beforeOpenSession: () =>
        reconcilePendingStagesOnOpen({
          runtime: activeRuntime,
          store: activeStore,
          projectId: base.projectId,
          workspace: base.workspace,
        }),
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
