import { randomUUID } from 'node:crypto';
import type {
  HostToolRegistration,
  ObservedToolCall,
  ToolExecutionStage,
  TransientContextItem,
} from '@mini-butty/engine';
import { RuntimeError } from './errors.js';
import { sanitizeRuntimeErrorCode } from './events.js';
import { validateIdentifier, validateWorkspace, workspacesEqual } from './storage.js';
import type {
  CreateRuntimeSessionOptions,
  ExecutionUnavailableEntry,
  MessageOffsetUnit,
  RuntimeEntryAssociationStatus,
  RuntimeEvent,
  RuntimeExecutionToolTrace,
  RuntimeSendResult,
  RuntimeSession,
  SessionRuntime,
} from './types.js';

export const SECRETARY_TOOL_NAMES = [
  'secretary_delegate_work',
  'secretary_get_work_status',
  'secretary_stop_work',
  'secretary_read_work_result',
] as const;

export type SecretaryToolName = (typeof SECRETARY_TOOL_NAMES)[number];

export const DEFAULT_MAX_ACTIVE_SECRETARY_WORKS = 16;
export const MAX_ACTIVE_SECRETARY_WORKS_LIMIT = 64;
export const DEFAULT_MAX_RETAINED_SECRETARY_WORKS = 128;
export const MAX_RETAINED_SECRETARY_WORKS_LIMIT = 512;
export const MAX_SECRETARY_TASK_CHARS = 8000;
export const MAX_SECRETARY_TITLE_CHARS = 200;
export const DEFAULT_SECRETARY_RESULT_MAX_CHARS = 8000;
export const MAX_SECRETARY_RESULT_MAX_CHARS = 30000;
export const MAX_SECRETARY_TOOL_FAILURES = 16;
const MAX_PENDING_NOTIFICATIONS_PER_OWNER = 128;

export type SecretaryWorkVerificationStatus = 'unverified';

export interface SecretaryWorkToolFailure {
  readonly toolName: string;
  readonly enteredExecution: boolean;
  readonly stage: ToolExecutionStage;
  readonly reasonCode: string;
}

export interface SecretaryWorkToolSummary {
  readonly totalCalls: number;
  readonly succeededCalls: number;
  readonly failedCalls: number;
  readonly rejectedBeforeExecutionCalls: number;
  readonly hadToolFailures: boolean;
  readonly failures: readonly SecretaryWorkToolFailure[];
  readonly failuresTruncated?: boolean;
}

export type SecretaryWorkStatus =
  | 'starting'
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'stopping'
  | 'stopped'
  | 'completed'
  | 'failed';

export interface SecretaryOwnerIdentity {
  readonly projectId: string;
  readonly sessionId: string;
  readonly workspace: string;
}

export interface SecretaryWorkerProfileContext {
  readonly workId: string;
  readonly workerSessionId: string;
  readonly ownerProjectId: string;
  readonly ownerSessionId: string;
  readonly ownerWorkspace: string;
  readonly profile: string;
  readonly title?: string;
}

export interface SecretaryWorkerProfile {
  readonly description?: string;
  readonly createWorkerOptions: (
    context: SecretaryWorkerProfileContext
  ) =>
    | Omit<CreateRuntimeSessionOptions, 'sessionId' | 'project'>
    | Promise<Omit<CreateRuntimeSessionOptions, 'sessionId' | 'project'>>;
  readonly transientContext?: readonly (string | TransientContextItem)[];
}

export interface CreateSecretaryCoordinatorOptions {
  readonly runtime: SessionRuntime;
  readonly workerProfiles: Readonly<Record<string, SecretaryWorkerProfile>>;
  readonly maxActiveWorks?: number;
  readonly maxRetainedWorks?: number;
  readonly onWorkSettled?: (notification: SecretaryWorkNotification) => void;
}

export interface SecretaryWorkSnapshot {
  readonly workId: string;
  readonly ownerProjectId: string;
  readonly ownerSessionId: string;
  readonly ownerWorkspace: string;
  readonly workerSessionId: string;
  readonly profile: string;
  readonly title?: string;
  readonly status: SecretaryWorkStatus;
  readonly deliveryId: string;
  readonly runId: string;
  readonly executionId?: string;
  readonly entryIds: readonly string[];
  readonly entryAssociation?: RuntimeEntryAssociationStatus;
  readonly hasResult: boolean;
  readonly verificationStatus?: SecretaryWorkVerificationStatus;
  readonly toolSummary?: SecretaryWorkToolSummary;
  readonly pendingApprovalCount: number;
  readonly waitingReason?: 'approval_required';
  readonly stopReason?: string;
  readonly errorCode?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly settledAt?: string;
}

export interface SecretaryWorkNotification {
  readonly notificationId: string;
  readonly workId: string;
  readonly ownerProjectId: string;
  readonly ownerSessionId: string;
  readonly ownerWorkspace: string;
  readonly profile: string;
  readonly title?: string;
  readonly status: 'waiting_approval' | 'stopped' | 'completed' | 'failed';
  readonly deliveryId: string;
  readonly runId: string;
  readonly executionId?: string;
  readonly entryIds: readonly string[];
  readonly hasResult: boolean;
  readonly verificationStatus?: SecretaryWorkVerificationStatus;
  readonly toolSummary?: SecretaryWorkToolSummary;
  readonly waitingReason?: 'approval_required';
  readonly errorCode?: string;
  readonly timestamp: string;
}

export interface SecretaryStopWorkResult {
  readonly found: boolean;
  readonly workId: string;
  readonly stopped: boolean;
  readonly status?: SecretaryWorkStatus;
  readonly alreadyCompleted?: boolean;
  readonly alreadyStopped?: boolean;
  readonly reason:
    | 'stopped'
    | 'not_found'
    | 'already_completed'
    | 'already_stopped'
    | 'already_failed'
    | 'settled_before_stop'
    | 'coordinator_closed';
  readonly deliveryId?: string;
  readonly runId?: string;
  readonly executionId?: string;
  readonly entryIds?: readonly string[];
}

export interface SecretaryReadWorkResult {
  readonly found: boolean;
  readonly available: boolean;
  readonly workId: string;
  readonly status?: SecretaryWorkStatus;
  readonly verificationStatus?: SecretaryWorkVerificationStatus;
  readonly toolSummary?: SecretaryWorkToolSummary;
  readonly reason?: string;
  readonly deliveryId?: string;
  readonly runId?: string;
  readonly executionId?: string;
  readonly entryIds?: readonly string[];
  readonly entryId?: string;
  readonly offsetUnit?: MessageOffsetUnit;
  readonly offset?: number;
  readonly totalChars?: number;
  readonly returnedChars?: number;
  readonly hasMore?: boolean;
  readonly nextOffset?: number;
  readonly contentHash?: string;
  readonly text?: string;
  readonly unavailableEntries?: readonly ExecutionUnavailableEntry[];
}

export interface SecretaryDelegateWorkInput {
  readonly profile: string;
  readonly task: string;
  readonly title?: string;
  readonly runId?: string;
}

export interface SecretaryReadWorkOptions {
  readonly workId: string;
  readonly entryId?: string;
  readonly offset?: number;
  readonly maxChars?: number;
}

export interface SecretaryCoordinator {
  readonly isClosed: boolean;
  createSecretaryTools(owner: SecretaryOwnerIdentity): readonly HostToolRegistration[];
  delegateWork(
    owner: SecretaryOwnerIdentity,
    input: SecretaryDelegateWorkInput
  ): Promise<SecretaryWorkSnapshot>;
  getWorkStatus(owner: SecretaryOwnerIdentity, workId: string): SecretaryWorkSnapshot | undefined;
  listWorks(owner: SecretaryOwnerIdentity): readonly SecretaryWorkSnapshot[];
  stopWork(owner: SecretaryOwnerIdentity, workId: string): Promise<SecretaryStopWorkResult>;
  readWorkResult(
    owner: SecretaryOwnerIdentity,
    options: SecretaryReadWorkOptions
  ): Promise<SecretaryReadWorkResult>;
  peekNotifications(owner: SecretaryOwnerIdentity): readonly SecretaryWorkNotification[];
  consumeNotifications(owner: SecretaryOwnerIdentity): readonly SecretaryWorkNotification[];
  buildTransientContext(
    owner: SecretaryOwnerIdentity,
    options?: { readonly consume?: boolean }
  ): TransientContextItem | undefined;
  subscribe(
    owner: SecretaryOwnerIdentity,
    listener: (notification: SecretaryWorkNotification) => void
  ): () => void;
  close(): Promise<void>;
}

interface ValidatedOwner {
  readonly projectId: string;
  readonly sessionId: string;
  readonly workspace: string;
  readonly key: string;
}

interface InternalObservedToolRecord {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly isError: boolean;
  readonly enteredExecution: boolean;
  readonly stage: ToolExecutionStage;
  readonly reasonCode: string;
}

interface InternalWorkRecord {
  readonly workId: string;
  readonly ownerProjectId: string;
  readonly ownerSessionId: string;
  readonly ownerWorkspace: string;
  readonly ownerKey: string;
  readonly workerSessionId: string;
  readonly profile: string;
  readonly title?: string;
  readonly deliveryId: string;
  readonly runId: string;
  executionId?: string | undefined;
  status: SecretaryWorkStatus;
  entryIds: readonly string[];
  entryAssociation?: RuntimeEntryAssociationStatus | undefined;
  traceRecorded?: boolean | undefined;
  hasResult: boolean;
  verificationStatus?: SecretaryWorkVerificationStatus | undefined;
  toolSummary?: SecretaryWorkToolSummary | undefined;
  readonly toolCallsById: Map<string, InternalObservedToolRecord>;
  readonly pendingApprovalIds: Set<string>;
  waitingReason?: 'approval_required' | undefined;
  stopReason?: string | undefined;
  errorCode?: string | undefined;
  readonly createdAt: string;
  updatedAt: string;
  settledAt?: string | undefined;
  stopRequested: boolean;
  terminalSettled: boolean;
  workerSession?: RuntimeSession | undefined;
  initPromise?: Promise<void> | undefined;
  receiptResult?: Promise<RuntimeSendResult> | undefined;
  stopPromise?: Promise<SecretaryStopWorkResult> | undefined;
  cleanupPromise?: Promise<void> | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  toolName: string
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Invalid ${toolName} arguments: unexpected field "${key}".`);
    }
  }
}

function isTerminalWorkStatus(status: SecretaryWorkStatus): boolean {
  return status === 'stopped' || status === 'completed' || status === 'failed';
}

function validatePositiveLimit(
  name: string,
  value: number | undefined,
  defaultValue: number,
  hardMax: number
): number {
  if (value === undefined) {
    return defaultValue;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > hardMax) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Invalid ${name}: expected an integer between 1 and ${hardMax}.`
    );
  }
  return value;
}

function validateNonEmptyBoundedString(
  fieldName: string,
  value: unknown,
  maxLength: number,
  errorCode: 'INVALID_CONFIG' | 'INVALID_IDENTITY' = 'INVALID_CONFIG'
): string {
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    value.trim().length === 0 ||
    value.length > maxLength
  ) {
    throw new RuntimeError(
      errorCode,
      `Invalid ${fieldName}: expected a non-empty, non-whitespace string without NUL bytes and at most ${maxLength} UTF-16 code units.`
    );
  }
  return value;
}

function validateSyntaxId(fieldName: string, value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.includes('\0') ||
    value.trim() !== value ||
    value.length === 0 ||
    value.length > 128
  ) {
    throw new RuntimeError(
      'INVALID_IDENTITY',
      `Invalid ${fieldName}: expected a non-empty string without leading/trailing whitespace or NUL bytes.`
    );
  }
  return value;
}

function normalizeOwnerWorkspaceKey(workspace: string): string {
  const trimmed = workspace.trim().replace(/\\/g, '/');
  let normalized = trimmed;
  while (normalized.length > 1 && normalized.endsWith('/') && !/^[A-Za-z]:\/$/u.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  if (process.platform === 'win32' && /^[A-Za-z]:\//u.test(normalized)) {
    return normalized.toLowerCase();
  }
  return normalized;
}

function validateOwnerIdentity(owner: SecretaryOwnerIdentity): ValidatedOwner {
  if (!isPlainRecord(owner)) {
    throw new RuntimeError('INVALID_IDENTITY', 'Secretary owner identity object is required.');
  }
  const projectId = validateIdentifier('projectId', owner.projectId);
  const sessionId = validateIdentifier('sessionId', owner.sessionId);
  const workspace = validateWorkspace(owner.workspace);
  const key = `${projectId}\0${sessionId}\0${normalizeOwnerWorkspaceKey(workspace)}`;
  return { projectId, sessionId, workspace, key };
}

function ownsWork(work: InternalWorkRecord, owner: ValidatedOwner): boolean {
  return (
    work.ownerProjectId === owner.projectId &&
    work.ownerSessionId === owner.sessionId &&
    workspacesEqual(work.ownerWorkspace, owner.workspace)
  );
}

function buildToolSummaryFromRecords(
  records: Iterable<InternalObservedToolRecord>
): SecretaryWorkToolSummary {
  let totalCalls = 0;
  let succeededCalls = 0;
  let failedCalls = 0;
  let rejectedBeforeExecutionCalls = 0;
  const failures: SecretaryWorkToolFailure[] = [];
  let failuresTruncated = false;

  for (const record of records) {
    totalCalls += 1;
    if (!record.isError) {
      succeededCalls += 1;
      continue;
    }
    failedCalls += 1;
    if (!record.enteredExecution) {
      rejectedBeforeExecutionCalls += 1;
    }
    if (failures.length < MAX_SECRETARY_TOOL_FAILURES) {
      failures.push(
        Object.freeze({
          toolName: record.toolName,
          enteredExecution: record.enteredExecution,
          stage: record.stage,
          reasonCode: record.reasonCode,
        })
      );
    } else {
      failuresTruncated = true;
    }
  }

  return Object.freeze({
    totalCalls,
    succeededCalls,
    failedCalls,
    rejectedBeforeExecutionCalls,
    hadToolFailures: failedCalls > 0,
    failures: Object.freeze(failures),
    ...(failuresTruncated ? { failuresTruncated: true } : {}),
  });
}

function buildToolSummaryFromTraces(
  traces: readonly RuntimeExecutionToolTrace[]
): SecretaryWorkToolSummary {
  return buildToolSummaryFromRecords(
    traces.map((t) => ({
      toolCallId: t.toolCallId,
      toolName: t.toolName,
      isError: t.isError,
      enteredExecution: t.enteredExecution,
      stage: t.stage,
      reasonCode: t.reasonCode ?? (t.isError ? 'TOOL_ERROR' : 'SUCCEEDED'),
    }))
  );
}

function mergeObservedToolCalls(
  target: Map<string, InternalObservedToolRecord>,
  toolCalls: readonly ObservedToolCall[]
): void {
  for (const call of toolCalls) {
    const enteredExecution = call.enteredExecution === true;
    target.set(call.toolCallId, {
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      isError: call.isError,
      enteredExecution,
      stage: call.executionStage ?? (enteredExecution ? 'execution' : 'preparation'),
      reasonCode: call.reasonCode ?? (call.isError ? 'TOOL_ERROR' : 'SUCCEEDED'),
    });
  }
}

function cloneFrozenToolSummary(summary: SecretaryWorkToolSummary): SecretaryWorkToolSummary {
  return Object.freeze({
    totalCalls: summary.totalCalls,
    succeededCalls: summary.succeededCalls,
    failedCalls: summary.failedCalls,
    rejectedBeforeExecutionCalls: summary.rejectedBeforeExecutionCalls,
    hadToolFailures: summary.hadToolFailures,
    failures: Object.freeze(summary.failures.map((item) => Object.freeze({ ...item }))),
    ...(summary.failuresTruncated ? { failuresTruncated: true } : {}),
  });
}

function toFrozenWorkSnapshot(work: InternalWorkRecord): SecretaryWorkSnapshot {
  const effectiveToolSummary =
    work.toolSummary !== undefined
      ? cloneFrozenToolSummary(work.toolSummary)
      : work.toolCallsById.size > 0
        ? buildToolSummaryFromRecords(work.toolCallsById.values())
        : undefined;
  return Object.freeze({
    workId: work.workId,
    ownerProjectId: work.ownerProjectId,
    ownerSessionId: work.ownerSessionId,
    ownerWorkspace: work.ownerWorkspace,
    workerSessionId: work.workerSessionId,
    profile: work.profile,
    ...(work.title !== undefined ? { title: work.title } : {}),
    status: work.status,
    deliveryId: work.deliveryId,
    runId: work.runId,
    ...(work.executionId !== undefined ? { executionId: work.executionId } : {}),
    entryIds: Object.freeze([...work.entryIds]),
    ...(work.entryAssociation !== undefined ? { entryAssociation: work.entryAssociation } : {}),
    hasResult: work.hasResult,
    ...(work.verificationStatus !== undefined
      ? { verificationStatus: work.verificationStatus }
      : {}),
    ...(effectiveToolSummary !== undefined ? { toolSummary: effectiveToolSummary } : {}),
    pendingApprovalCount: work.pendingApprovalIds.size,
    ...(work.waitingReason !== undefined ? { waitingReason: work.waitingReason } : {}),
    ...(work.stopReason !== undefined ? { stopReason: work.stopReason } : {}),
    ...(work.errorCode !== undefined ? { errorCode: work.errorCode } : {}),
    createdAt: work.createdAt,
    updatedAt: work.updatedAt,
    ...(work.settledAt !== undefined ? { settledAt: work.settledAt } : {}),
  });
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

const DELEGATE_ALLOWED_KEYS = new Set(['profile', 'task', 'title']);
const STATUS_ALLOWED_KEYS = new Set(['workId']);
const STOP_ALLOWED_KEYS = new Set(['workId']);
const READ_RESULT_ALLOWED_KEYS = new Set(['workId', 'entryId', 'offset', 'maxChars']);

/**
 * Creates a stage M4.1 in-process coordinator that enables a secretary RuntimeSession to
 * delegate, inspect, stop, and read results of isolated worker RuntimeSessions strictly
 * through public `SessionRuntime` / `RuntimeSession` APIs.
 */
export function createSecretaryCoordinator(
  options: CreateSecretaryCoordinatorOptions
): SecretaryCoordinator {
  if (!isPlainRecord(options)) {
    throw new RuntimeError('INVALID_CONFIG', 'SecretaryCoordinator options object is required.');
  }
  const runtime = options.runtime;
  if (!runtime || typeof runtime !== 'object' || typeof runtime.createSession !== 'function') {
    throw new RuntimeError('INVALID_CONFIG', 'Valid SessionRuntime instance is required.');
  }
  if (runtime.isClosed) {
    throw new RuntimeError('RUNTIME_CLOSED', 'SessionRuntime has already been closed.');
  }

  if (!isPlainRecord(options.workerProfiles)) {
    throw new RuntimeError('INVALID_CONFIG', 'workerProfiles map is required.');
  }
  const profileEntries = Object.entries(options.workerProfiles);
  if (profileEntries.length === 0) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      'At least one trusted workerProfile must be configured.'
    );
  }
  const workerProfiles = new Map<string, SecretaryWorkerProfile>();
  for (const [rawName, profile] of profileEntries) {
    const profileName = validateIdentifier('projectId', rawName);
    if (!isPlainRecord(profile) || typeof profile.createWorkerOptions !== 'function') {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Invalid workerProfile "${profileName}": createWorkerOptions function is required.`
      );
    }
    if (
      profile.description !== undefined &&
      (typeof profile.description !== 'string' || profile.description.includes('\0'))
    ) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Invalid workerProfile "${profileName}": description must be a valid string.`
      );
    }
    workerProfiles.set(profileName, profile);
  }

  const maxActiveWorks = validatePositiveLimit(
    'maxActiveWorks',
    options.maxActiveWorks,
    DEFAULT_MAX_ACTIVE_SECRETARY_WORKS,
    MAX_ACTIVE_SECRETARY_WORKS_LIMIT
  );
  const maxRetainedWorks = validatePositiveLimit(
    'maxRetainedWorks',
    options.maxRetainedWorks,
    DEFAULT_MAX_RETAINED_SECRETARY_WORKS,
    MAX_RETAINED_SECRETARY_WORKS_LIMIT
  );
  const onWorkSettled = options.onWorkSettled;
  if (onWorkSettled !== undefined && typeof onWorkSettled !== 'function') {
    throw new RuntimeError('INVALID_CONFIG', 'onWorkSettled must be a function when provided.');
  }

  let closed = false;
  let closePromise: Promise<void> | undefined;

  const worksById = new Map<string, InternalWorkRecord>();
  const worksByWorkerSessionId = new Map<string, InternalWorkRecord>();
  const notificationsByOwner = new Map<string, SecretaryWorkNotification[]>();
  const listenersByOwner = new Map<
    string,
    Set<(notification: SecretaryWorkNotification) => void>
  >();
  const terminalEvictionOrder: string[] = [];

  const assertCoordinatorOpen = (): void => {
    if (closed) {
      throw new RuntimeError('RUNTIME_CLOSED', 'SecretaryCoordinator has been closed.');
    }
    if (runtime.isClosed) {
      throw new RuntimeError('RUNTIME_CLOSED', 'SessionRuntime has been closed.');
    }
  };

  const countActiveWorks = (): number => {
    let count = 0;
    for (const work of worksById.values()) {
      if (!isTerminalWorkStatus(work.status)) {
        count += 1;
      }
    }
    return count;
  };

  const evictTerminalIfNeeded = (): void => {
    while (terminalEvictionOrder.length > maxRetainedWorks) {
      const oldestId = terminalEvictionOrder.shift();
      if (!oldestId) {
        break;
      }
      const target = worksById.get(oldestId);
      if (target && isTerminalWorkStatus(target.status)) {
        worksById.delete(oldestId);
        worksByWorkerSessionId.delete(target.workerSessionId);
      }
    }
  };

  const emitNotification = (
    work: InternalWorkRecord,
    status: SecretaryWorkNotification['status']
  ): void => {
    if (closed) {
      return;
    }
    const timestamp = new Date().toISOString();
    const notification: SecretaryWorkNotification = Object.freeze({
      notificationId: randomUUID(),
      workId: work.workId,
      ownerProjectId: work.ownerProjectId,
      ownerSessionId: work.ownerSessionId,
      ownerWorkspace: work.ownerWorkspace,
      profile: work.profile,
      ...(work.title !== undefined ? { title: work.title } : {}),
      status,
      deliveryId: work.deliveryId,
      runId: work.runId,
      ...(work.executionId !== undefined ? { executionId: work.executionId } : {}),
      entryIds: Object.freeze([...work.entryIds]),
      hasResult: work.hasResult,
      ...(work.verificationStatus !== undefined
        ? { verificationStatus: work.verificationStatus }
        : {}),
      ...(work.toolSummary !== undefined
        ? { toolSummary: cloneFrozenToolSummary(work.toolSummary) }
        : {}),
      ...(work.waitingReason !== undefined ? { waitingReason: work.waitingReason } : {}),
      ...(work.errorCode !== undefined ? { errorCode: work.errorCode } : {}),
      timestamp,
    });

    const queue = notificationsByOwner.get(work.ownerKey) ?? [];
    queue.push(notification);
    if (queue.length > MAX_PENDING_NOTIFICATIONS_PER_OWNER) {
      queue.splice(0, queue.length - MAX_PENDING_NOTIFICATIONS_PER_OWNER);
    }
    notificationsByOwner.set(work.ownerKey, queue);

    if (onWorkSettled) {
      try {
        onWorkSettled(notification);
      } catch {
        // Isolate observer callback failures from coordinator state.
      }
    }

    const ownerListeners = listenersByOwner.get(work.ownerKey);
    if (ownerListeners && ownerListeners.size > 0) {
      for (const listener of [...ownerListeners]) {
        try {
          const maybePromise = listener(notification) as unknown;
          if (isPromiseLike(maybePromise)) {
            void Promise.resolve(maybePromise).catch(() => undefined);
          }
        } catch {
          // Isolate observer callback failures from coordinator state.
        }
      }
    }
  };

  const unloadAndDropWorkerHandle = async (
    work: InternalWorkRecord,
    sessionHandle?: RuntimeSession
  ): Promise<void> => {
    const handle = sessionHandle ?? work.workerSession;
    work.workerSession = undefined;
    if (runtime.isClosed) {
      return;
    }
    try {
      if (handle && !handle.isUnloaded) {
        await handle.unload();
      } else {
        await runtime.unloadSession({
          projectId: work.ownerProjectId,
          sessionId: work.workerSessionId,
          workspace: work.ownerWorkspace,
        });
      }
    } catch {
      // Best-effort worker cleanup: handle is always dropped regardless of unload errors.
    }
  };

  const scheduleWorkerCleanup = (work: InternalWorkRecord): Promise<void> => {
    if (work.cleanupPromise) {
      return work.cleanupPromise;
    }
    const promise = (async () => {
      if (work.receiptResult) {
        await work.receiptResult.catch(() => undefined);
      }
      await unloadAndDropWorkerHandle(work);
    })();
    work.cleanupPromise = promise;
    return promise;
  };

  const settleTerminalWork = (
    work: InternalWorkRecord,
    params: {
      readonly status: 'completed' | 'stopped' | 'failed';
      readonly hasResult: boolean;
      readonly executionId?: string;
      readonly entryIds?: readonly string[];
      readonly entryAssociation?: RuntimeEntryAssociationStatus;
      readonly traceRecorded?: boolean;
      readonly stopReason?: string;
      readonly errorCode?: string;
    }
  ): void => {
    if (work.terminalSettled) {
      return;
    }
    work.terminalSettled = true;
    work.status = params.status;
    work.hasResult = params.hasResult;
    if (params.status === 'completed') {
      work.verificationStatus = 'unverified';
      work.toolSummary = buildToolSummaryFromRecords(work.toolCallsById.values());
    } else if (work.toolCallsById.size > 0) {
      work.toolSummary = buildToolSummaryFromRecords(work.toolCallsById.values());
    }
    work.pendingApprovalIds.clear();
    work.waitingReason = undefined;
    if (params.executionId !== undefined) {
      work.executionId = params.executionId;
    }
    if (params.entryIds !== undefined) {
      work.entryIds = Object.freeze([...params.entryIds]);
    }
    if (params.entryAssociation !== undefined) {
      work.entryAssociation = params.entryAssociation;
    }
    if (params.traceRecorded !== undefined) {
      work.traceRecorded = params.traceRecorded;
    }
    if (params.stopReason !== undefined) {
      work.stopReason = params.stopReason;
    }
    if (params.errorCode !== undefined) {
      work.errorCode = params.errorCode;
    }
    const now = new Date().toISOString();
    work.updatedAt = now;
    work.settledAt = now;

    terminalEvictionOrder.push(work.workId);
    evictTerminalIfNeeded();

    emitNotification(work, params.status);
    void scheduleWorkerCleanup(work);
  };

  const settleFromResult = (work: InternalWorkRecord, result: RuntimeSendResult): void => {
    if (work.terminalSettled) {
      return;
    }
    if (!result.executed) {
      if (
        work.stopRequested ||
        result.cancellationReason === 'delivery_withdrawn' ||
        result.cancellationReason === 'session_aborted'
      ) {
        settleTerminalWork(work, {
          status: 'stopped',
          hasResult: false,
          stopReason: result.cancellationReason,
        });
      } else {
        settleTerminalWork(work, {
          status: 'failed',
          hasResult: false,
          errorCode: result.cancellationReason,
        });
      }
      return;
    }

    mergeObservedToolCalls(work.toolCallsById, result.toolCalls);

    if (
      work.executionId !== undefined &&
      result.executionId !== undefined &&
      work.executionId !== result.executionId
    ) {
      settleTerminalWork(work, {
        status: 'failed',
        hasResult: false,
        errorCode: 'EXECUTION_ID_MISMATCH',
      });
      return;
    }

    if (result.outcome === 'completed' && result.settled) {
      const executionId = result.executionId ?? work.executionId;
      const entryAssociation = result.entryAssociation;
      if (!executionId || (entryAssociation !== 'associated' && entryAssociation !== 'none')) {
        settleTerminalWork(work, {
          status: 'failed',
          hasResult: false,
          errorCode: 'EXECUTION_UNCONFIRMED',
        });
        return;
      }
      settleTerminalWork(work, {
        status: 'completed',
        hasResult: true,
        executionId,
        entryIds: result.assistantEntryIds ?? [],
        entryAssociation,
      });
      return;
    }

    if (work.stopRequested && result.outcome === 'aborted') {
      settleTerminalWork(work, {
        status: 'stopped',
        hasResult: false,
        ...(result.executionId !== undefined ? { executionId: result.executionId } : {}),
        stopReason: 'stopped',
      });
      return;
    }

    settleTerminalWork(work, {
      status: 'failed',
      hasResult: false,
      ...(result.executionId !== undefined ? { executionId: result.executionId } : {}),
      errorCode: result.outcome === 'aborted' ? 'EXECUTION_ABORTED' : 'EXECUTION_FAILED',
    });
  };

  const handleRuntimeEvent = (event: RuntimeEvent): void => {
    if (closed) {
      return;
    }

    // If an owner secretary session starts unloading, stop its active delegated works
    // so no orphaned background worker tasks remain active.
    if (event.type === 'session_unloading') {
      for (const work of worksById.values()) {
        if (
          !isTerminalWorkStatus(work.status) &&
          work.ownerProjectId === event.projectId &&
          work.ownerSessionId === event.sessionId
        ) {
          void stopWorkInternal(work);
        }
      }
    }

    const work = worksByWorkerSessionId.get(event.sessionId);
    if (!work) {
      return;
    }

    if (event.projectId !== work.ownerProjectId) {
      return;
    }

    if (work.terminalSettled) {
      return;
    }

    if (event.type === 'delivery_queued') {
      if (event.deliveryId !== work.deliveryId) {
        return;
      }
      if (work.status === 'starting') {
        work.status = 'queued';
        work.updatedAt = new Date().toISOString();
      }
      return;
    }

    if (event.type === 'run_started') {
      if (event.kind !== 'prompt' || event.deliveryId !== work.deliveryId) {
        return;
      }
      if (
        work.executionId !== undefined &&
        event.executionId !== undefined &&
        work.executionId !== event.executionId
      ) {
        settleTerminalWork(work, {
          status: 'failed',
          hasResult: false,
          errorCode: 'EXECUTION_ID_MISMATCH',
        });
        return;
      }
      if (event.executionId !== undefined) {
        work.executionId = event.executionId;
      }
      if (work.status === 'starting' || work.status === 'queued') {
        work.status = 'running';
        work.updatedAt = new Date().toISOString();
      }
      return;
    }

    if (event.type === 'approval_requested') {
      if (
        (event.deliveryId !== undefined && event.deliveryId !== work.deliveryId) ||
        (work.executionId !== undefined &&
          event.executionId !== undefined &&
          event.executionId !== work.executionId)
      ) {
        return;
      }
      work.pendingApprovalIds.add(event.approvalId);
      if (work.status !== 'stopping' && work.status !== 'waiting_approval') {
        work.status = 'waiting_approval';
        work.waitingReason = 'approval_required';
        work.updatedAt = new Date().toISOString();
        emitNotification(work, 'waiting_approval');
      }
      return;
    }

    if (event.type === 'approval_resolved') {
      work.pendingApprovalIds.delete(event.approvalId);
      if (work.pendingApprovalIds.size === 0 && work.status === 'waiting_approval') {
        work.waitingReason = undefined;
        work.status = work.stopRequested ? 'stopping' : 'running';
        work.updatedAt = new Date().toISOString();
      }
      return;
    }

    if (event.type === 'delivery_withdrawn') {
      if (event.deliveryId !== work.deliveryId) {
        return;
      }
      settleTerminalWork(work, {
        status: 'stopped',
        hasResult: false,
        stopReason: 'delivery_withdrawn',
      });
      return;
    }

    if (event.type === 'delivery_cancelled') {
      if (event.deliveryId !== work.deliveryId) {
        return;
      }
      if (work.stopRequested || event.reason === 'session_aborted') {
        settleTerminalWork(work, {
          status: 'stopped',
          hasResult: false,
          stopReason: event.reason,
        });
      } else {
        settleTerminalWork(work, {
          status: 'failed',
          hasResult: false,
          errorCode: event.errorCode ?? event.reason,
        });
      }
      return;
    }

    if (event.type === 'tool_finished') {
      if (
        (event.deliveryId !== undefined && event.deliveryId !== work.deliveryId) ||
        (work.executionId !== undefined &&
          event.executionId !== undefined &&
          event.executionId !== work.executionId)
      ) {
        return;
      }
      const enteredExecution = event.enteredExecution === true;
      work.toolCallsById.set(event.toolCallId, {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
        enteredExecution,
        stage: event.stage ?? (enteredExecution ? 'execution' : 'preparation'),
        reasonCode: event.reasonCode ?? (event.isError ? 'TOOL_ERROR' : 'SUCCEEDED'),
      });
      return;
    }

    if (event.type === 'run_settled') {
      if (event.kind !== 'prompt' || event.deliveryId !== work.deliveryId) {
        return;
      }
      if (
        work.executionId !== undefined &&
        event.executionId !== undefined &&
        work.executionId !== event.executionId
      ) {
        settleTerminalWork(work, {
          status: 'failed',
          hasResult: false,
          errorCode: 'EXECUTION_ID_MISMATCH',
        });
        return;
      }

      if (
        event.executed === true &&
        event.outcome === 'completed' &&
        event.settled === true &&
        !event.interrupted
      ) {
        const executionId = event.executionId ?? work.executionId;
        const entryAssociation = event.entryAssociation;
        if (!executionId || (entryAssociation !== 'associated' && entryAssociation !== 'none')) {
          settleTerminalWork(work, {
            status: 'failed',
            hasResult: false,
            errorCode: 'EXECUTION_UNCONFIRMED',
          });
          return;
        }
        settleTerminalWork(work, {
          status: 'completed',
          hasResult: true,
          executionId,
          entryIds: event.assistantEntryIds ?? [],
          entryAssociation,
          ...(event.traceRecorded !== undefined ? { traceRecorded: event.traceRecorded } : {}),
        });
        return;
      }

      if (work.stopRequested && (event.outcome === 'aborted' || event.executed === false)) {
        settleTerminalWork(work, {
          status: 'stopped',
          hasResult: false,
          ...(event.executionId !== undefined ? { executionId: event.executionId } : {}),
          stopReason: event.reasonCode ?? 'stopped',
        });
        return;
      }

      settleTerminalWork(work, {
        status: 'failed',
        hasResult: false,
        ...(event.executionId !== undefined ? { executionId: event.executionId } : {}),
        errorCode: event.errorCode ?? event.reasonCode ?? 'WORK_FAILED',
      });
      return;
    }

    if (event.type === 'session_unloaded') {
      work.workerSession = undefined;
      if (!work.terminalSettled && !work.receiptResult) {
        settleTerminalWork(work, {
          status: work.stopRequested ? 'stopped' : 'failed',
          hasResult: false,
          ...(work.stopRequested
            ? { stopReason: 'session_unloaded' }
            : { errorCode: 'SESSION_UNLOADED' }),
        });
      }
    }
  };

  const unsubscribeRuntime = runtime.subscribe(
    { includeExecutionDetails: true },
    handleRuntimeEvent
  );

  const stopWorkInternal = (work: InternalWorkRecord): Promise<SecretaryStopWorkResult> => {
    if (work.terminalSettled) {
      if (work.status === 'completed') {
        return Promise.resolve(
          Object.freeze({
            found: true,
            workId: work.workId,
            stopped: false,
            alreadyCompleted: true,
            status: 'completed',
            reason: 'already_completed',
            deliveryId: work.deliveryId,
            runId: work.runId,
            ...(work.executionId !== undefined ? { executionId: work.executionId } : {}),
            entryIds: work.entryIds,
          })
        );
      }
      if (work.status === 'stopped') {
        return Promise.resolve(
          Object.freeze({
            found: true,
            workId: work.workId,
            stopped: false,
            alreadyStopped: true,
            status: 'stopped',
            reason: 'already_stopped',
            deliveryId: work.deliveryId,
            runId: work.runId,
            ...(work.executionId !== undefined ? { executionId: work.executionId } : {}),
          })
        );
      }
      return Promise.resolve(
        Object.freeze({
          found: true,
          workId: work.workId,
          stopped: false,
          status: 'failed',
          reason: 'already_failed',
          deliveryId: work.deliveryId,
          runId: work.runId,
          ...(work.executionId !== undefined ? { executionId: work.executionId } : {}),
        })
      );
    }

    if (work.stopPromise) {
      return work.stopPromise;
    }

    work.stopRequested = true;
    if (!isTerminalWorkStatus(work.status)) {
      work.status = 'stopping';
      work.updatedAt = new Date().toISOString();
    }

    const promise = (async (): Promise<SecretaryStopWorkResult> => {
      if (work.initPromise) {
        await work.initPromise.catch(() => undefined);
      }

      if (!work.terminalSettled && work.workerSession && !work.workerSession.isUnloaded) {
        const withdraw = work.workerSession.withdrawDelivery(work.deliveryId);
        if (!withdraw.withdrawn) {
          await work.workerSession.abort().catch(() => undefined);
        }
      }

      if (work.receiptResult) {
        await work.receiptResult.catch(() => undefined);
      }

      await scheduleWorkerCleanup(work);

      if (!work.terminalSettled) {
        settleTerminalWork(work, {
          status: 'stopped',
          hasResult: false,
          stopReason: closed ? 'coordinator_closed' : 'stopped',
        });
      }

      const finalStatus = work.status;
      if (finalStatus === 'completed') {
        return Object.freeze({
          found: true,
          workId: work.workId,
          stopped: false,
          alreadyCompleted: true,
          status: 'completed',
          reason: 'settled_before_stop',
          deliveryId: work.deliveryId,
          runId: work.runId,
          ...(work.executionId !== undefined ? { executionId: work.executionId } : {}),
          entryIds: work.entryIds,
        });
      }
      if (finalStatus === 'failed') {
        return Object.freeze({
          found: true,
          workId: work.workId,
          stopped: false,
          status: 'failed',
          reason: 'already_failed',
          deliveryId: work.deliveryId,
          runId: work.runId,
          ...(work.executionId !== undefined ? { executionId: work.executionId } : {}),
        });
      }
      return Object.freeze({
        found: true,
        workId: work.workId,
        stopped: true,
        status: 'stopped',
        reason: closed ? 'coordinator_closed' : 'stopped',
        deliveryId: work.deliveryId,
        runId: work.runId,
        ...(work.executionId !== undefined ? { executionId: work.executionId } : {}),
      });
    })();

    work.stopPromise = promise;
    return promise;
  };

  async function delegateWork(
    rawOwner: SecretaryOwnerIdentity,
    rawInput: SecretaryDelegateWorkInput
  ): Promise<SecretaryWorkSnapshot> {
    assertCoordinatorOpen();
    const owner = validateOwnerIdentity(rawOwner);
    if (!isPlainRecord(rawInput)) {
      throw new RuntimeError('INVALID_CONFIG', 'delegateWork input object is required.');
    }

    const profileName = validateSyntaxId('profile', rawInput.profile);
    const profileDef = workerProfiles.get(profileName);
    if (!profileDef) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Unknown worker profile "${profileName}". Allowed profiles: ${[...workerProfiles.keys()].join(', ')}.`
      );
    }

    const task = validateNonEmptyBoundedString('task', rawInput.task, MAX_SECRETARY_TASK_CHARS);
    const title =
      rawInput.title !== undefined
        ? validateNonEmptyBoundedString('title', rawInput.title, MAX_SECRETARY_TITLE_CHARS)
        : undefined;
    const explicitRunId =
      rawInput.runId !== undefined
        ? validateNonEmptyBoundedString('runId', rawInput.runId, 128, 'INVALID_IDENTITY').trim()
        : undefined;

    if (countActiveWorks() >= maxActiveWorks) {
      throw new RuntimeError(
        'QUEUE_FULL',
        `Active delegated work limit (${maxActiveWorks}) reached.`
      );
    }

    const ownerSummary = await runtime.getSession({
      projectId: owner.projectId,
      sessionId: owner.sessionId,
      workspace: owner.workspace,
    });
    if (
      !ownerSummary?.isLoaded ||
      ownerSummary.phase === 'unloading' ||
      ownerSummary.phase === 'unloaded'
    ) {
      throw new RuntimeError(
        'SESSION_NOT_FOUND',
        `Secretary owner session "${owner.sessionId}" is not active.`
      );
    }
    assertCoordinatorOpen();

    const workId = randomUUID();
    const workerSessionId = `worker-${workId}`;
    const deliveryId = `deliv-${workId}`;
    const runId = explicitRunId ?? workId;
    const now = new Date().toISOString();

    const work: InternalWorkRecord = {
      workId,
      ownerProjectId: owner.projectId,
      ownerSessionId: owner.sessionId,
      ownerWorkspace: owner.workspace,
      ownerKey: owner.key,
      workerSessionId,
      profile: profileName,
      ...(title !== undefined ? { title } : {}),
      deliveryId,
      runId,
      status: 'starting',
      entryIds: Object.freeze([]),
      hasResult: false,
      toolCallsById: new Map(),
      pendingApprovalIds: new Set(),
      createdAt: now,
      updatedAt: now,
      stopRequested: false,
      terminalSettled: false,
    };

    worksById.set(workId, work);
    worksByWorkerSessionId.set(workerSessionId, work);

    let resolveInit!: () => void;
    work.initPromise = new Promise<void>((resolve) => {
      resolveInit = resolve;
    });

    let createdWorker: RuntimeSession | undefined;
    try {
      const workerBaseOptions = await profileDef.createWorkerOptions({
        workId,
        workerSessionId,
        ownerProjectId: owner.projectId,
        ownerSessionId: owner.sessionId,
        ownerWorkspace: owner.workspace,
        profile: profileName,
        ...(title !== undefined ? { title } : {}),
      });

      if (closed || work.stopRequested) {
        settleTerminalWork(work, {
          status: 'stopped',
          hasResult: false,
          stopReason: closed ? 'coordinator_closed' : 'stopped_before_dispatch',
        });
        return toFrozenWorkSnapshot(work);
      }

      createdWorker = await runtime.createSession({
        ...workerBaseOptions,
        sessionId: workerSessionId,
        project: {
          projectId: owner.projectId,
          workspace: owner.workspace,
        },
      });
      work.workerSession = createdWorker;

      if (closed || work.stopRequested) {
        await unloadAndDropWorkerHandle(work, createdWorker);
        settleTerminalWork(work, {
          status: 'stopped',
          hasResult: false,
          stopReason: closed ? 'coordinator_closed' : 'stopped_before_dispatch',
        });
        return toFrozenWorkSnapshot(work);
      }

      const receipt = await createdWorker.deliver(task, {
        runId,
        deliveryId,
        ...(profileDef.transientContext !== undefined
          ? { transientContext: profileDef.transientContext }
          : {}),
      });

      if (work.executionId === undefined && receipt.executionId !== undefined) {
        work.executionId = receipt.executionId;
      }
      if (work.status === 'starting') {
        work.status = receipt.initialStatus === 'queued' ? 'queued' : 'running';
        work.updatedAt = new Date().toISOString();
      }

      work.receiptResult = receipt.result;
      receipt.result.then(
        (res) => {
          settleFromResult(work, res);
        },
        (err) => {
          if (!work.terminalSettled) {
            settleTerminalWork(work, {
              status: 'failed',
              hasResult: false,
              errorCode: sanitizeRuntimeErrorCode(err) ?? 'WORK_FAILED',
            });
          }
        }
      );

      if (closed || work.stopRequested) {
        void stopWorkInternal(work);
      }

      return toFrozenWorkSnapshot(work);
    } catch (error) {
      if (createdWorker) {
        await unloadAndDropWorkerHandle(work, createdWorker);
      }
      settleTerminalWork(work, {
        status: 'failed',
        hasResult: false,
        errorCode: sanitizeRuntimeErrorCode(error) ?? 'DELEGATE_FAILED',
      });
      throw error;
    } finally {
      resolveInit();
    }
  }

  function getWorkStatus(
    rawOwner: SecretaryOwnerIdentity,
    rawWorkId: string
  ): SecretaryWorkSnapshot | undefined {
    assertCoordinatorOpen();
    const owner = validateOwnerIdentity(rawOwner);
    const workId = validateSyntaxId('workId', rawWorkId);
    const work = worksById.get(workId);
    if (!work || !ownsWork(work, owner)) {
      return undefined;
    }
    return toFrozenWorkSnapshot(work);
  }

  function listWorks(rawOwner: SecretaryOwnerIdentity): readonly SecretaryWorkSnapshot[] {
    assertCoordinatorOpen();
    const owner = validateOwnerIdentity(rawOwner);
    const out: SecretaryWorkSnapshot[] = [];
    for (const work of worksById.values()) {
      if (ownsWork(work, owner)) {
        out.push(toFrozenWorkSnapshot(work));
      }
    }
    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.workId.localeCompare(b.workId));
    return Object.freeze(out);
  }

  async function stopWork(
    rawOwner: SecretaryOwnerIdentity,
    rawWorkId: string
  ): Promise<SecretaryStopWorkResult> {
    assertCoordinatorOpen();
    const owner = validateOwnerIdentity(rawOwner);
    const workId = validateSyntaxId('workId', rawWorkId);
    const work = worksById.get(workId);
    if (!work || !ownsWork(work, owner)) {
      return Object.freeze({
        found: false,
        workId,
        stopped: false,
        reason: 'not_found',
      });
    }
    return stopWorkInternal(work);
  }

  async function readWorkResult(
    rawOwner: SecretaryOwnerIdentity,
    rawOptions: SecretaryReadWorkOptions
  ): Promise<SecretaryReadWorkResult> {
    assertCoordinatorOpen();
    const owner = validateOwnerIdentity(rawOwner);
    if (!isPlainRecord(rawOptions)) {
      throw new RuntimeError('INVALID_CONFIG', 'readWorkResult options object is required.');
    }
    const workId = validateSyntaxId('workId', rawOptions.workId);
    const requestedEntryId =
      rawOptions.entryId !== undefined
        ? validateSyntaxId('entryId', rawOptions.entryId)
        : undefined;
    const offset =
      rawOptions.offset !== undefined
        ? (() => {
            if (
              typeof rawOptions.offset !== 'number' ||
              !Number.isSafeInteger(rawOptions.offset) ||
              rawOptions.offset < 0
            ) {
              throw new RuntimeError(
                'INVALID_CONFIG',
                'Invalid offset: expected a non-negative safe integer.'
              );
            }
            return rawOptions.offset;
          })()
        : 0;
    const maxChars = validatePositiveLimit(
      'maxChars',
      rawOptions.maxChars,
      DEFAULT_SECRETARY_RESULT_MAX_CHARS,
      MAX_SECRETARY_RESULT_MAX_CHARS
    );

    const work = worksById.get(workId);
    if (!work || !ownsWork(work, owner)) {
      return Object.freeze({
        found: false,
        available: false,
        workId,
        reason: 'not_found',
      });
    }

    if (work.status !== 'completed') {
      return Object.freeze({
        found: true,
        available: false,
        workId,
        status: work.status,
        reason:
          work.status === 'stopped'
            ? 'work_stopped'
            : work.status === 'failed'
              ? (work.errorCode ?? 'work_failed')
              : 'not_completed',
        deliveryId: work.deliveryId,
        runId: work.runId,
        ...(work.executionId !== undefined ? { executionId: work.executionId } : {}),
      });
    }

    if (!work.executionId) {
      return Object.freeze({
        found: true,
        available: false,
        workId,
        status: work.status,
        reason: 'missing_execution_id',
        deliveryId: work.deliveryId,
        runId: work.runId,
      });
    }

    const execLookup = await runtime.readExecutionMessages({
      projectId: work.ownerProjectId,
      sessionId: work.workerSessionId,
      workspace: work.ownerWorkspace,
      executionId: work.executionId,
      runId: work.runId,
      deliveryId: work.deliveryId,
    });

    if (execLookup.status === 'ambiguous') {
      return Object.freeze({
        found: true,
        available: false,
        workId,
        status: work.status,
        reason: 'execution_ambiguous',
        deliveryId: work.deliveryId,
        runId: work.runId,
        executionId: work.executionId,
      });
    }

    if (execLookup.status === 'unassociated') {
      // Only when traces.json wasn't persisted (e.g. traceRecorded === false) AND we already
      // verified exact entryIds at settlement time can we read that immutable entryId directly.
      if (
        execLookup.reason === 'execution_not_found' &&
        work.traceRecorded === false &&
        work.entryAssociation === 'associated' &&
        work.entryIds.length > 0
      ) {
        const targetEntryId = requestedEntryId ?? work.entryIds[work.entryIds.length - 1];
        if (!targetEntryId || !work.entryIds.includes(targetEntryId)) {
          return Object.freeze({
            found: true,
            available: false,
            workId,
            status: work.status,
            reason: 'entry_not_in_work',
            deliveryId: work.deliveryId,
            runId: work.runId,
            executionId: work.executionId,
            entryIds: work.entryIds,
          });
        }
        const chunk = await runtime.readSessionMessage({
          projectId: work.ownerProjectId,
          sessionId: work.workerSessionId,
          workspace: work.ownerWorkspace,
          entryId: targetEntryId,
          offset,
          maxChars,
        });
        return Object.freeze({
          found: true,
          available: true,
          workId,
          status: work.status,
          verificationStatus: work.verificationStatus ?? 'unverified',
          ...(work.toolSummary !== undefined
            ? { toolSummary: cloneFrozenToolSummary(work.toolSummary) }
            : {}),
          deliveryId: work.deliveryId,
          runId: work.runId,
          executionId: work.executionId,
          entryIds: work.entryIds,
          entryId: chunk.entryId,
          offsetUnit: chunk.offsetUnit,
          offset: chunk.offset,
          totalChars: chunk.totalChars,
          returnedChars: chunk.returnedChars,
          hasMore: chunk.hasMore,
          ...(chunk.nextOffset !== undefined ? { nextOffset: chunk.nextOffset } : {}),
          contentHash: chunk.contentHash,
          text: chunk.text,
        });
      }

      return Object.freeze({
        found: true,
        available: false,
        workId,
        status: work.status,
        reason: execLookup.reason,
        deliveryId: work.deliveryId,
        runId: work.runId,
        executionId: work.executionId,
      });
    }

    if (execLookup.unavailableEntries.length > 0) {
      return Object.freeze({
        found: true,
        available: false,
        workId,
        status: work.status,
        reason: 'result_unavailable',
        deliveryId: work.deliveryId,
        runId: work.runId,
        executionId: work.executionId,
        unavailableEntries: execLookup.unavailableEntries,
      });
    }

    const resolvedEntryIds = Object.freeze(execLookup.items.map((item) => item.entryId));
    if (execLookup.items.length === 0) {
      if (requestedEntryId !== undefined) {
        return Object.freeze({
          found: true,
          available: false,
          workId,
          status: work.status,
          reason: 'entry_not_in_work',
          deliveryId: work.deliveryId,
          runId: work.runId,
          executionId: work.executionId,
          entryIds: resolvedEntryIds,
        });
      }
      const effectiveSummary =
        work.toolSummary !== undefined
          ? cloneFrozenToolSummary(work.toolSummary)
          : buildToolSummaryFromTraces(execLookup.trace.tools ?? []);
      return Object.freeze({
        found: true,
        available: true,
        workId,
        status: work.status,
        verificationStatus: work.verificationStatus ?? 'unverified',
        toolSummary: effectiveSummary,
        deliveryId: work.deliveryId,
        runId: work.runId,
        executionId: work.executionId,
        entryIds: resolvedEntryIds,
        offsetUnit: 'codePoint',
        offset: 0,
        totalChars: 0,
        returnedChars: 0,
        hasMore: false,
        text: '',
      });
    }

    const targetEntryId =
      requestedEntryId ?? execLookup.items[execLookup.items.length - 1]?.entryId;
    if (!targetEntryId || !resolvedEntryIds.includes(targetEntryId)) {
      return Object.freeze({
        found: true,
        available: false,
        workId,
        status: work.status,
        reason: 'entry_not_in_work',
        deliveryId: work.deliveryId,
        runId: work.runId,
        executionId: work.executionId,
        entryIds: resolvedEntryIds,
      });
    }

    const chunk = await runtime.readSessionMessage({
      projectId: work.ownerProjectId,
      sessionId: work.workerSessionId,
      workspace: work.ownerWorkspace,
      entryId: targetEntryId,
      offset,
      maxChars,
    });

    const effectiveSummary =
      work.toolSummary !== undefined
        ? cloneFrozenToolSummary(work.toolSummary)
        : buildToolSummaryFromTraces(execLookup.trace.tools ?? []);

    return Object.freeze({
      found: true,
      available: true,
      workId,
      status: work.status,
      verificationStatus: work.verificationStatus ?? 'unverified',
      toolSummary: effectiveSummary,
      deliveryId: work.deliveryId,
      runId: work.runId,
      executionId: work.executionId,
      entryIds: resolvedEntryIds,
      entryId: chunk.entryId,
      offsetUnit: chunk.offsetUnit,
      offset: chunk.offset,
      totalChars: chunk.totalChars,
      returnedChars: chunk.returnedChars,
      hasMore: chunk.hasMore,
      ...(chunk.nextOffset !== undefined ? { nextOffset: chunk.nextOffset } : {}),
      contentHash: chunk.contentHash,
      text: chunk.text,
    });
  }

  function createSecretaryTools(rawOwner: SecretaryOwnerIdentity): readonly HostToolRegistration[] {
    const owner = validateOwnerIdentity(rawOwner);
    const boundOwner: SecretaryOwnerIdentity = {
      projectId: owner.projectId,
      sessionId: owner.sessionId,
      workspace: owner.workspace,
    };
    const profileNames = [...workerProfiles.keys()];
    const profileHelp = profileNames
      .map((name) => {
        const desc = workerProfiles.get(name)?.description;
        return desc ? `${name}: ${desc}` : name;
      })
      .join('; ');

    const delegateTool: HostToolRegistration = {
      tool: {
        name: 'secretary_delegate_work',
        label: 'Delegate Work',
        description: `Delegate a task to a host-configured worker profile (${profileHelp}). Returns immediately with workId and deliveryId without blocking the conversation.`,
        parameters: {
          type: 'object',
          properties: {
            profile: {
              type: 'string',
              enum: profileNames,
              description: 'Trusted worker profile name configured by the host.',
            },
            task: {
              type: 'string',
              minLength: 1,
              maxLength: MAX_SECRETARY_TASK_CHARS,
              description: 'Clear task prompt for the worker.',
            },
            title: {
              type: 'string',
              minLength: 1,
              maxLength: MAX_SECRETARY_TITLE_CHARS,
              description: 'Optional short human-readable label for tracking this work.',
            },
          },
          required: ['profile', 'task'],
          additionalProperties: false,
        },
        prepareArguments(rawArgs: unknown) {
          if (!isPlainRecord(rawArgs)) {
            throw new Error('Invalid secretary_delegate_work arguments: expected an object.');
          }
          assertAllowedKeys(rawArgs, DELEGATE_ALLOWED_KEYS, 'secretary_delegate_work');
          const profile = validateSyntaxId('profile', rawArgs.profile);
          if (!workerProfiles.has(profile)) {
            throw new Error(
              `Invalid secretary_delegate_work arguments: unknown profile "${profile}".`
            );
          }
          const task = validateNonEmptyBoundedString(
            'task',
            rawArgs.task,
            MAX_SECRETARY_TASK_CHARS
          );
          const title =
            rawArgs.title !== undefined
              ? validateNonEmptyBoundedString('title', rawArgs.title, MAX_SECRETARY_TITLE_CHARS)
              : undefined;
          return {
            profile,
            task,
            ...(title !== undefined ? { title } : {}),
          };
        },
        async execute(_toolCallId, rawParams, signal) {
          if (signal?.aborted) {
            throw new Error('Tool "secretary_delegate_work" execution aborted.');
          }
          const params = rawParams as {
            readonly profile: string;
            readonly task: string;
            readonly title?: string;
          };
          const snapshot = await delegateWork(boundOwner, params);
          return {
            content: [{ type: 'text', text: JSON.stringify(snapshot) }],
            details: snapshot,
          };
        },
      },
      observableArgs: ['profile'],
    };

    const statusTool: HostToolRegistration = {
      tool: {
        name: 'secretary_get_work_status',
        label: 'Get Delegated Work Status',
        description:
          'Check live status for a specific delegated workId or list all works owned by this secretary session. Note: status="completed" means worker execution settled (verificationStatus="unverified"); inspect toolSummary (failedCalls, failures) before concluding the task succeeded.',
        parameters: {
          type: 'object',
          properties: {
            workId: {
              type: 'string',
              minLength: 1,
              maxLength: 128,
              description: 'Optional workId to inspect; omit to list all works.',
            },
          },
          additionalProperties: false,
        },
        prepareArguments(rawArgs: unknown) {
          if (!isPlainRecord(rawArgs)) {
            throw new Error('Invalid secretary_get_work_status arguments: expected an object.');
          }
          assertAllowedKeys(rawArgs, STATUS_ALLOWED_KEYS, 'secretary_get_work_status');
          if (rawArgs.workId !== undefined) {
            return { workId: validateSyntaxId('workId', rawArgs.workId) };
          }
          return {};
        },
        async execute(_toolCallId, rawParams, signal) {
          if (signal?.aborted) {
            throw new Error('Tool "secretary_get_work_status" execution aborted.');
          }
          const params = rawParams as { readonly workId?: string };
          if (params.workId !== undefined) {
            const work = getWorkStatus(boundOwner, params.workId);
            const payload = work
              ? { found: true, work }
              : { found: false, workId: params.workId, reason: 'not_found' };
            return {
              content: [{ type: 'text', text: JSON.stringify(payload) }],
              details: payload,
            };
          }
          const works = listWorks(boundOwner);
          const payload = { works };
          return {
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            details: payload,
          };
        },
      },
      observableArgs: ['workId'],
    };

    const stopTool: HostToolRegistration = {
      tool: {
        name: 'secretary_stop_work',
        label: 'Stop Delegated Work',
        description:
          'Stop a queued, running, or waiting delegated work without affecting other works. Distinguishes already-completed works from stopped works.',
        parameters: {
          type: 'object',
          properties: {
            workId: {
              type: 'string',
              minLength: 1,
              maxLength: 128,
              description: 'Exact workId to stop.',
            },
          },
          required: ['workId'],
          additionalProperties: false,
        },
        prepareArguments(rawArgs: unknown) {
          if (!isPlainRecord(rawArgs)) {
            throw new Error('Invalid secretary_stop_work arguments: expected an object.');
          }
          assertAllowedKeys(rawArgs, STOP_ALLOWED_KEYS, 'secretary_stop_work');
          return { workId: validateSyntaxId('workId', rawArgs.workId) };
        },
        async execute(_toolCallId, rawParams, signal) {
          if (signal?.aborted) {
            throw new Error('Tool "secretary_stop_work" execution aborted.');
          }
          const params = rawParams as { readonly workId: string };
          const result = await stopWork(boundOwner, params.workId);
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            details: result,
          };
        },
      },
      observableArgs: ['workId'],
    };

    const readResultTool: HostToolRegistration = {
      tool: {
        name: 'secretary_read_work_result',
        label: 'Read Delegated Work Result',
        description:
          'Read the confirmed final result of a completed delegated work using its verified executionId and entryId. Supports code-point pagination. Always check verificationStatus ("unverified") and toolSummary (failedCalls, failures) alongside the text.',
        parameters: {
          type: 'object',
          properties: {
            workId: {
              type: 'string',
              minLength: 1,
              maxLength: 128,
              description: 'Exact workId to read.',
            },
            entryId: {
              type: 'string',
              minLength: 1,
              maxLength: 128,
              description: 'Optional exact assistant entryId from this work.',
            },
            offset: {
              type: 'integer',
              minimum: 0,
              description: 'Optional Unicode code-point offset (default 0).',
            },
            maxChars: {
              type: 'integer',
              minimum: 1,
              maximum: MAX_SECRETARY_RESULT_MAX_CHARS,
              description: `Optional Unicode code-point limit (1..${MAX_SECRETARY_RESULT_MAX_CHARS}, default ${DEFAULT_SECRETARY_RESULT_MAX_CHARS}).`,
            },
          },
          required: ['workId'],
          additionalProperties: false,
        },
        prepareArguments(rawArgs: unknown) {
          if (!isPlainRecord(rawArgs)) {
            throw new Error('Invalid secretary_read_work_result arguments: expected an object.');
          }
          assertAllowedKeys(rawArgs, READ_RESULT_ALLOWED_KEYS, 'secretary_read_work_result');
          const workId = validateSyntaxId('workId', rawArgs.workId);
          const entryId =
            rawArgs.entryId !== undefined
              ? validateSyntaxId('entryId', rawArgs.entryId)
              : undefined;
          let offset: number | undefined;
          if (rawArgs.offset !== undefined) {
            if (
              typeof rawArgs.offset !== 'number' ||
              !Number.isSafeInteger(rawArgs.offset) ||
              rawArgs.offset < 0
            ) {
              throw new Error(
                'Invalid secretary_read_work_result arguments: offset must be an integer >= 0.'
              );
            }
            offset = rawArgs.offset;
          }
          let maxChars: number | undefined;
          if (rawArgs.maxChars !== undefined) {
            if (
              typeof rawArgs.maxChars !== 'number' ||
              !Number.isSafeInteger(rawArgs.maxChars) ||
              rawArgs.maxChars < 1 ||
              rawArgs.maxChars > MAX_SECRETARY_RESULT_MAX_CHARS
            ) {
              throw new Error(
                `Invalid secretary_read_work_result arguments: maxChars must be an integer between 1 and ${MAX_SECRETARY_RESULT_MAX_CHARS}.`
              );
            }
            maxChars = rawArgs.maxChars;
          }
          return {
            workId,
            ...(entryId !== undefined ? { entryId } : {}),
            ...(offset !== undefined ? { offset } : {}),
            ...(maxChars !== undefined ? { maxChars } : {}),
          };
        },
        async execute(_toolCallId, rawParams, signal) {
          if (signal?.aborted) {
            throw new Error('Tool "secretary_read_work_result" execution aborted.');
          }
          const params = rawParams as SecretaryReadWorkOptions;
          const result = await readWorkResult(boundOwner, params);
          return {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            details: result,
          };
        },
      },
      observableArgs: ['workId', 'entryId', 'offset', 'maxChars'],
    };

    return Object.freeze([delegateTool, statusTool, stopTool, readResultTool]);
  }

  function peekNotifications(
    rawOwner: SecretaryOwnerIdentity
  ): readonly SecretaryWorkNotification[] {
    assertCoordinatorOpen();
    const owner = validateOwnerIdentity(rawOwner);
    const items = notificationsByOwner.get(owner.key);
    return Object.freeze(items ? [...items] : []);
  }

  function consumeNotifications(
    rawOwner: SecretaryOwnerIdentity
  ): readonly SecretaryWorkNotification[] {
    assertCoordinatorOpen();
    const owner = validateOwnerIdentity(rawOwner);
    const items = notificationsByOwner.get(owner.key);
    if (!items || items.length === 0) {
      return Object.freeze([]);
    }
    notificationsByOwner.delete(owner.key);
    return Object.freeze([...items]);
  }

  function buildTransientContext(
    rawOwner: SecretaryOwnerIdentity,
    options?: { readonly consume?: boolean }
  ): TransientContextItem | undefined {
    const notifications =
      options?.consume === false ? peekNotifications(rawOwner) : consumeNotifications(rawOwner);
    if (notifications.length === 0) {
      return undefined;
    }
    const lines = notifications.map((item) => {
      const parts = [
        `workId=${item.workId}`,
        `profile=${item.profile}`,
        ...(item.title !== undefined ? [`title=${JSON.stringify(item.title)}`] : []),
        `status=${item.status}`,
        ...(item.verificationStatus !== undefined
          ? [`verificationStatus=${item.verificationStatus}`]
          : []),
        `deliveryId=${item.deliveryId}`,
        ...(item.executionId !== undefined ? [`executionId=${item.executionId}`] : []),
        ...(item.waitingReason !== undefined ? [`waitingReason=${item.waitingReason}`] : []),
        ...(item.errorCode !== undefined ? [`errorCode=${item.errorCode}`] : []),
        ...(item.toolSummary !== undefined
          ? [
              `toolCalls=${item.toolSummary.totalCalls}`,
              `succeeded=${item.toolSummary.succeededCalls}`,
              `failed=${item.toolSummary.failedCalls}`,
              ...(item.toolSummary.hadToolFailures && item.toolSummary.failures.length > 0
                ? [
                    `failedTools=[${item.toolSummary.failures
                      .map((f) => `${f.toolName}@${f.stage}:${f.reasonCode}`)
                      .join(',')}]`,
                  ]
                : []),
            ]
          : []),
        `hasResult=${String(item.hasResult)}`,
      ];
      return `- ${parts.join(' ')}`;
    });
    return Object.freeze({
      label: 'secretary-work-notifications',
      content: lines.join('\n'),
    });
  }

  function subscribe(
    rawOwner: SecretaryOwnerIdentity,
    listener: (notification: SecretaryWorkNotification) => void
  ): () => void {
    assertCoordinatorOpen();
    const owner = validateOwnerIdentity(rawOwner);
    if (typeof listener !== 'function') {
      throw new RuntimeError('INVALID_CONFIG', 'Notification listener function is required.');
    }
    let set = listenersByOwner.get(owner.key);
    if (!set) {
      set = new Set();
      listenersByOwner.set(owner.key, set);
    }
    set.add(listener);
    let active = true;
    return () => {
      if (!active) {
        return;
      }
      active = false;
      const currentSet = listenersByOwner.get(owner.key);
      if (currentSet) {
        currentSet.delete(listener);
        if (currentSet.size === 0) {
          listenersByOwner.delete(owner.key);
        }
      }
    };
  }

  function close(): Promise<void> {
    if (closePromise) {
      return closePromise;
    }
    closed = true;
    unsubscribeRuntime();
    listenersByOwner.clear();
    notificationsByOwner.clear();

    closePromise = (async () => {
      const activeWorks = [...worksById.values()].filter(
        (work) => !work.terminalSettled || work.cleanupPromise !== undefined
      );
      await Promise.allSettled(
        activeWorks.map(async (work) => {
          if (!work.terminalSettled) {
            await stopWorkInternal(work);
          } else if (work.cleanupPromise) {
            await work.cleanupPromise.catch(() => undefined);
          }
        })
      );
      worksById.clear();
      worksByWorkerSessionId.clear();
      terminalEvictionOrder.length = 0;
    })();

    return closePromise;
  }

  return {
    get isClosed(): boolean {
      return closed;
    },
    createSecretaryTools,
    delegateWork,
    getWorkStatus,
    listWorks,
    stopWork,
    readWorkResult,
    peekNotifications,
    consumeNotifications,
    buildTransientContext,
    subscribe,
    close,
  };
}
