import type { HostToolDefinition, HostToolRegistration } from '@mini-butty/engine';
import type { RuntimeStopExecutionResult } from '@mini-butty/runtime';
import { SecretaryError } from './errors.js';
import type {
  CancelWorkOptions,
  CancelWorkResult,
  PauseWorkOptions,
  PauseWorkResult,
  ReadWorkResultOptions,
  ResumeWorkOptions,
  ResumeWorkResult,
  SecretaryWorkerSummary,
  SecretaryWorkLifecycleStatus,
  SecretaryWorkListSortOrder,
  SecretaryWorkResultView,
  SetWorkFocusResult,
  WithdrawWorkDeliveryResult,
} from './types.js';

export interface DelegateWorkToolParams {
  readonly title: string;
  readonly taskBrief: string;
  readonly capabilityProfileRef?: string;
  readonly useGoal?: boolean;
  readonly goalText?: string;
  readonly setFocus?: boolean;
}

export interface DelegateWorkToolResult {
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly capabilityProfileRef: string;
  readonly requirementVersion: number;
  readonly stageVersion: number;
  readonly deliveryId: string;
  readonly executionId?: string;
  readonly initialStatus: string;
  readonly goalMode: 'none' | 'goal';
  readonly goalId?: string;
  readonly acceptedAt: string;
}

export interface ContinueWorkToolParams {
  readonly sessionId: string;
  readonly instruction: string;
  readonly expectedStageVersion?: number;
  readonly expectedRequirementVersion?: number;
  readonly phaseMode?: 'existing_stage' | 'new_stage';
  readonly useGoal?: boolean;
  readonly goalText?: string;
  readonly setFocus?: boolean;
}

export interface ContinueWorkToolResult {
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly capabilityProfileRef: string;
  readonly requirementVersion: number;
  readonly stageVersion: number;
  readonly phaseMode: 'existing_stage' | 'new_stage';
  readonly deliveryId: string;
  readonly executionId?: string;
  readonly initialStatus: string;
  readonly goalId?: string;
  readonly acceptedAt: string;
}

export interface ReviseWorkToolParams {
  readonly sessionId: string;
  readonly mode: 'append' | 'replace';
  readonly instruction: string;
  readonly updatedRequirement?: string;
  readonly expectedRequirementVersion?: number;
  readonly expectedStageVersion?: number;
  readonly dispatch?: boolean;
  readonly goalText?: string;
  readonly setFocus?: boolean;
}

export interface ReviseWorkToolResult {
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly mode: 'append' | 'replace';
  readonly lifecycleStatus: SecretaryWorkLifecycleStatus;
  readonly requirementVersion: number;
  readonly effectiveRequirement: string;
  readonly stageVersion: number;
  readonly dispatched: boolean;
  readonly deferredExecution: boolean;
  readonly deliveryId?: string;
  readonly executionId?: string;
  readonly initialStatus?: string;
  readonly stoppedPriorExecutionId?: string;
  readonly withdrawnDeliveryIds: readonly string[];
  readonly goalId?: string;
  readonly goalRevision?: number;
  readonly acceptedAt: string;
}

export interface RetryWorkToolParams {
  readonly sessionId: string;
  readonly note?: string;
  readonly expectedRequirementVersion?: number;
  readonly expectedStageVersion?: number;
  readonly replaceActive?: boolean;
  readonly setFocus?: boolean;
}

export interface RetryWorkToolResult {
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly requirementVersion: number;
  readonly effectiveRequirement: string;
  readonly stageVersion: number;
  readonly deliveryId: string;
  readonly executionId?: string;
  readonly initialStatus: string;
  readonly withdrawnDeliveryIds: readonly string[];
  readonly goalId?: string;
  readonly acceptedAt: string;
}

export interface ListWorksToolParams {
  readonly query?: string;
  readonly limit?: number;
  readonly sortBy?: SecretaryWorkListSortOrder;
  readonly lifecycleStatus?: SecretaryWorkLifecycleStatus;
  readonly includeCancelled?: boolean;
}

export interface ListWorksToolResult {
  readonly totalManaged: number;
  readonly focusedSessionId?: string;
  readonly lastCompletedSessionId?: string;
  readonly lastCompletedAt?: string;
  readonly listOrder: SecretaryWorkListSortOrder;
  readonly availableProfileRefs: readonly string[];
  readonly items: readonly SecretaryWorkerSummary[];
}

export interface SecretaryToolCoordinator {
  delegateWork(
    params: DelegateWorkToolParams,
    toolCallId?: string
  ): Promise<DelegateWorkToolResult>;
  listWorks(params: ListWorksToolParams): Promise<ListWorksToolResult>;
  getWorkStatus(sessionId: string): Promise<SecretaryWorkerSummary>;
  readWorkResult(
    sessionId: string,
    options?: ReadWorkResultOptions
  ): Promise<SecretaryWorkResultView>;
  continueWork(params: ContinueWorkToolParams): Promise<ContinueWorkToolResult>;
  reviseWork(params: ReviseWorkToolParams): Promise<ReviseWorkToolResult>;
  retryWork(params: RetryWorkToolParams): Promise<RetryWorkToolResult>;
  pauseWork(params: PauseWorkOptions): Promise<PauseWorkResult>;
  resumeWork(
    params: ResumeWorkOptions & { readonly setFocus?: boolean }
  ): Promise<ResumeWorkResult>;
  cancelWork(params: CancelWorkOptions): Promise<CancelWorkResult>;
  withdrawWorkDelivery(sessionId: string, deliveryId: string): Promise<WithdrawWorkDeliveryResult>;
  stopWorkerExecution(
    sessionId: string,
    expectedExecutionId: string,
    guards?: {
      readonly expectedStageVersion?: number;
      readonly expectedRequirementVersion?: number;
    }
  ): Promise<RuntimeStopExecutionResult>;
  setWorkFocus(sessionId: string | null): Promise<SetWorkFocusResult>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function assertAllowedKeys(
  raw: unknown,
  allowedKeys: ReadonlySet<string>,
  toolName: string
): Record<string, unknown> {
  if (!isPlainRecord(raw)) {
    throw new Error(`Invalid ${toolName} arguments: expected a JSON object.`);
  }
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`Invalid ${toolName} arguments: unexpected field "${key}".`);
    }
  }
  return raw;
}

function readRequiredString(
  obj: Record<string, unknown>,
  field: string,
  toolName: string,
  maxLength: number
): string {
  const val = obj[field];
  if (typeof val !== 'string' || val.includes('\0') || val.trim().length === 0) {
    throw new Error(
      `Invalid ${toolName} arguments: "${field}" must be a non-empty string without NUL bytes.`
    );
  }
  const trimmed = val.trim();
  if (trimmed.length > maxLength) {
    throw new Error(
      `Invalid ${toolName} arguments: "${field}" exceeds maximum length of ${maxLength}.`
    );
  }
  return trimmed;
}

function readOptionalString(
  obj: Record<string, unknown>,
  field: string,
  toolName: string,
  maxLength: number
): string | undefined {
  const val = obj[field];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== 'string' || val.includes('\0') || val.trim().length === 0) {
    throw new Error(
      `Invalid ${toolName} arguments: "${field}" must be a non-empty string when provided.`
    );
  }
  const trimmed = val.trim();
  if (trimmed.length > maxLength) {
    throw new Error(
      `Invalid ${toolName} arguments: "${field}" exceeds maximum length of ${maxLength}.`
    );
  }
  return trimmed;
}

function readOptionalBoolean(
  obj: Record<string, unknown>,
  field: string,
  toolName: string
): boolean | undefined {
  const val = obj[field];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== 'boolean') {
    throw new Error(`Invalid ${toolName} arguments: "${field}" must be a boolean.`);
  }
  return val;
}

function readOptionalBoundedInt(
  obj: Record<string, unknown>,
  field: string,
  toolName: string,
  min: number,
  max: number
): number | undefined {
  const val = obj[field];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < min || val > max) {
    throw new Error(
      `Invalid ${toolName} arguments: "${field}" must be an integer between ${min} and ${max}.`
    );
  }
  return val;
}

function readOptionalEnum<T extends string>(
  obj: Record<string, unknown>,
  field: string,
  toolName: string,
  allowed: ReadonlySet<T>
): T | undefined {
  const val = obj[field];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== 'string' || !allowed.has(val as T)) {
    throw new Error(
      `Invalid ${toolName} arguments: "${field}" must be one of ${[...allowed].join(', ')}.`
    );
  }
  return val as T;
}

function formatJsonResult(payload: unknown, details: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    details,
  };
}

async function runCoordinatorCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof SecretaryError && !error.message.startsWith(`[${error.code}]`)) {
      throw new SecretaryError(error.code, `[${error.code}] ${error.message}`, { cause: error });
    }
    throw error;
  }
}

export function createSecretaryTools(
  coordinator: SecretaryToolCoordinator
): readonly HostToolRegistration[] {
  const delegateAllowed = new Set([
    'title',
    'taskBrief',
    'capabilityProfileRef',
    'useGoal',
    'goalText',
    'setFocus',
  ]);
  const listAllowed = new Set(['query', 'limit', 'sortBy', 'lifecycleStatus', 'includeCancelled']);
  const statusAllowed = new Set(['sessionId']);
  const readResultAllowed = new Set([
    'sessionId',
    'expectedStageVersion',
    'expectedRequirementVersion',
    'previewMaxChars',
    'pageMaxChars',
  ]);
  const continueAllowed = new Set([
    'sessionId',
    'instruction',
    'expectedStageVersion',
    'expectedRequirementVersion',
    'phaseMode',
    'useGoal',
    'goalText',
    'setFocus',
  ]);
  const reviseAllowed = new Set([
    'sessionId',
    'mode',
    'instruction',
    'updatedRequirement',
    'expectedRequirementVersion',
    'expectedStageVersion',
    'dispatch',
    'goalText',
    'setFocus',
  ]);
  const retryAllowed = new Set([
    'sessionId',
    'note',
    'expectedRequirementVersion',
    'expectedStageVersion',
    'replaceActive',
    'setFocus',
  ]);
  const pauseAllowed = new Set([
    'sessionId',
    'reason',
    'expectedRequirementVersion',
    'expectedStageVersion',
  ]);
  const resumeAllowed = new Set([
    'sessionId',
    'instruction',
    'expectedRequirementVersion',
    'expectedStageVersion',
    'setFocus',
  ]);
  const cancelAllowed = new Set([
    'sessionId',
    'reason',
    'expectedRequirementVersion',
    'expectedStageVersion',
  ]);
  const withdrawAllowed = new Set(['sessionId', 'deliveryId']);
  const stopAllowed = new Set([
    'sessionId',
    'executionId',
    'expectedStageVersion',
    'expectedRequirementVersion',
  ]);
  const focusAllowed = new Set(['sessionId']);

  const sortOrderValues = new Set<SecretaryWorkListSortOrder>([
    'priority',
    'assignment_asc',
    'assignment_desc',
    'recent_completed',
  ]);
  const lifecycleValues = new Set<SecretaryWorkLifecycleStatus>(['active', 'paused', 'cancelled']);
  const phaseModeValues = new Set<'existing_stage' | 'new_stage'>(['existing_stage', 'new_stage']);
  const reviseModeValues = new Set<'append' | 'replace'>(['append', 'replace']);

  const validateDelegateArgs = (raw: unknown): DelegateWorkToolParams => {
    const obj = assertAllowedKeys(raw, delegateAllowed, 'delegate_work');
    const title = readRequiredString(obj, 'title', 'delegate_work', 120);
    const taskBrief = readRequiredString(obj, 'taskBrief', 'delegate_work', 16_000);
    const capabilityProfileRef = readOptionalString(
      obj,
      'capabilityProfileRef',
      'delegate_work',
      128
    );
    const useGoal = readOptionalBoolean(obj, 'useGoal', 'delegate_work');
    const goalText = readOptionalString(obj, 'goalText', 'delegate_work', 4_000);
    const setFocus = readOptionalBoolean(obj, 'setFocus', 'delegate_work');
    if (goalText !== undefined && useGoal !== true) {
      throw new Error('Invalid delegate_work arguments: "goalText" requires "useGoal: true".');
    }
    return {
      title,
      taskBrief,
      ...(capabilityProfileRef !== undefined ? { capabilityProfileRef } : {}),
      ...(useGoal !== undefined ? { useGoal } : {}),
      ...(goalText !== undefined ? { goalText } : {}),
      ...(setFocus !== undefined ? { setFocus } : {}),
    };
  };

  const validateListArgs = (raw: unknown): ListWorksToolParams => {
    if (raw === undefined) {
      return {};
    }
    const obj = assertAllowedKeys(raw, listAllowed, 'list_works');
    const query = readOptionalString(obj, 'query', 'list_works', 200);
    const limit = readOptionalBoundedInt(obj, 'limit', 'list_works', 1, 20);
    const sortBy = readOptionalEnum(obj, 'sortBy', 'list_works', sortOrderValues);
    const lifecycleStatus = readOptionalEnum(obj, 'lifecycleStatus', 'list_works', lifecycleValues);
    const includeCancelled = readOptionalBoolean(obj, 'includeCancelled', 'list_works');
    return {
      ...(query !== undefined ? { query } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(sortBy !== undefined ? { sortBy } : {}),
      ...(lifecycleStatus !== undefined ? { lifecycleStatus } : {}),
      ...(includeCancelled !== undefined ? { includeCancelled } : {}),
    };
  };

  const validateStatusArgs = (raw: unknown): { sessionId: string } => {
    const obj = assertAllowedKeys(raw, statusAllowed, 'get_work_status');
    return {
      sessionId: readRequiredString(obj, 'sessionId', 'get_work_status', 128),
    };
  };

  const validateReadResultArgs = (raw: unknown): { sessionId: string } & ReadWorkResultOptions => {
    const obj = assertAllowedKeys(raw, readResultAllowed, 'read_work_result');
    const sessionId = readRequiredString(obj, 'sessionId', 'read_work_result', 128);
    const expectedStageVersion = readOptionalBoundedInt(
      obj,
      'expectedStageVersion',
      'read_work_result',
      1,
      1_000_000
    );
    const expectedRequirementVersion = readOptionalBoundedInt(
      obj,
      'expectedRequirementVersion',
      'read_work_result',
      1,
      1_000_000
    );
    const previewMaxChars = readOptionalBoundedInt(
      obj,
      'previewMaxChars',
      'read_work_result',
      1,
      20_000
    );
    const pageMaxChars = readOptionalBoundedInt(obj, 'pageMaxChars', 'read_work_result', 1, 64_000);
    return {
      sessionId,
      ...(expectedStageVersion !== undefined ? { expectedStageVersion } : {}),
      ...(expectedRequirementVersion !== undefined ? { expectedRequirementVersion } : {}),
      ...(previewMaxChars !== undefined ? { previewMaxChars } : {}),
      ...(pageMaxChars !== undefined ? { pageMaxChars } : {}),
    };
  };

  const validateContinueArgs = (raw: unknown): ContinueWorkToolParams => {
    const obj = assertAllowedKeys(raw, continueAllowed, 'continue_work');
    const sessionId = readRequiredString(obj, 'sessionId', 'continue_work', 128);
    const instruction = readRequiredString(obj, 'instruction', 'continue_work', 16_000);
    const expectedStageVersion = readOptionalBoundedInt(
      obj,
      'expectedStageVersion',
      'continue_work',
      1,
      1_000_000
    );
    const expectedRequirementVersion = readOptionalBoundedInt(
      obj,
      'expectedRequirementVersion',
      'continue_work',
      1,
      1_000_000
    );
    const phaseMode = readOptionalEnum(obj, 'phaseMode', 'continue_work', phaseModeValues);
    const useGoal = readOptionalBoolean(obj, 'useGoal', 'continue_work');
    const goalText = readOptionalString(obj, 'goalText', 'continue_work', 4_000);
    const setFocus = readOptionalBoolean(obj, 'setFocus', 'continue_work');
    if (goalText !== undefined && useGoal !== true) {
      throw new Error('Invalid continue_work arguments: "goalText" requires "useGoal: true".');
    }
    return {
      sessionId,
      instruction,
      ...(expectedStageVersion !== undefined ? { expectedStageVersion } : {}),
      ...(expectedRequirementVersion !== undefined ? { expectedRequirementVersion } : {}),
      ...(phaseMode !== undefined ? { phaseMode } : {}),
      ...(useGoal !== undefined ? { useGoal } : {}),
      ...(goalText !== undefined ? { goalText } : {}),
      ...(setFocus !== undefined ? { setFocus } : {}),
    };
  };

  const validateReviseArgs = (raw: unknown): ReviseWorkToolParams => {
    const obj = assertAllowedKeys(raw, reviseAllowed, 'revise_work');
    const sessionId = readRequiredString(obj, 'sessionId', 'revise_work', 128);
    const mode = readOptionalEnum(obj, 'mode', 'revise_work', reviseModeValues);
    if (!mode) {
      throw new Error('Invalid revise_work arguments: "mode" ("append" or "replace") is required.');
    }
    const instruction = readRequiredString(obj, 'instruction', 'revise_work', 16_000);
    const updatedRequirement = readOptionalString(obj, 'updatedRequirement', 'revise_work', 16_000);
    if (mode === 'append' && updatedRequirement !== undefined) {
      throw new Error(
        'Invalid revise_work arguments: "updatedRequirement" is not allowed when mode is "append"; pass only the new constraint in "instruction" so existing constraints are preserved.'
      );
    }
    if (mode === 'replace' && updatedRequirement === undefined) {
      throw new Error(
        'Invalid revise_work arguments: "updatedRequirement" is required when mode is "replace" (preserve unchanged conditions).'
      );
    }
    const expectedRequirementVersion = readOptionalBoundedInt(
      obj,
      'expectedRequirementVersion',
      'revise_work',
      1,
      1_000_000
    );
    const expectedStageVersion = readOptionalBoundedInt(
      obj,
      'expectedStageVersion',
      'revise_work',
      1,
      1_000_000
    );
    const dispatch = readOptionalBoolean(obj, 'dispatch', 'revise_work');
    const goalText = readOptionalString(obj, 'goalText', 'revise_work', 4_000);
    const setFocus = readOptionalBoolean(obj, 'setFocus', 'revise_work');
    return {
      sessionId,
      mode,
      instruction,
      ...(updatedRequirement !== undefined ? { updatedRequirement } : {}),
      ...(expectedRequirementVersion !== undefined ? { expectedRequirementVersion } : {}),
      ...(expectedStageVersion !== undefined ? { expectedStageVersion } : {}),
      ...(dispatch !== undefined ? { dispatch } : {}),
      ...(goalText !== undefined ? { goalText } : {}),
      ...(setFocus !== undefined ? { setFocus } : {}),
    };
  };

  const validateRetryArgs = (raw: unknown): RetryWorkToolParams => {
    const obj = assertAllowedKeys(raw, retryAllowed, 'retry_work');
    const sessionId = readRequiredString(obj, 'sessionId', 'retry_work', 128);
    const note = readOptionalString(obj, 'note', 'retry_work', 4_000);
    const expectedRequirementVersion = readOptionalBoundedInt(
      obj,
      'expectedRequirementVersion',
      'retry_work',
      1,
      1_000_000
    );
    const expectedStageVersion = readOptionalBoundedInt(
      obj,
      'expectedStageVersion',
      'retry_work',
      1,
      1_000_000
    );
    const replaceActive = readOptionalBoolean(obj, 'replaceActive', 'retry_work');
    const setFocus = readOptionalBoolean(obj, 'setFocus', 'retry_work');
    return {
      sessionId,
      ...(note !== undefined ? { note } : {}),
      ...(expectedRequirementVersion !== undefined ? { expectedRequirementVersion } : {}),
      ...(expectedStageVersion !== undefined ? { expectedStageVersion } : {}),
      ...(replaceActive !== undefined ? { replaceActive } : {}),
      ...(setFocus !== undefined ? { setFocus } : {}),
    };
  };

  const validatePauseArgs = (raw: unknown): PauseWorkOptions => {
    const obj = assertAllowedKeys(raw, pauseAllowed, 'pause_work');
    const sessionId = readRequiredString(obj, 'sessionId', 'pause_work', 128);
    const reason = readOptionalString(obj, 'reason', 'pause_work', 1_000);
    const expectedRequirementVersion = readOptionalBoundedInt(
      obj,
      'expectedRequirementVersion',
      'pause_work',
      1,
      1_000_000
    );
    const expectedStageVersion = readOptionalBoundedInt(
      obj,
      'expectedStageVersion',
      'pause_work',
      1,
      1_000_000
    );
    return {
      sessionId,
      ...(reason !== undefined ? { reason } : {}),
      ...(expectedRequirementVersion !== undefined ? { expectedRequirementVersion } : {}),
      ...(expectedStageVersion !== undefined ? { expectedStageVersion } : {}),
    };
  };

  const validateResumeArgs = (
    raw: unknown
  ): ResumeWorkOptions & { readonly setFocus?: boolean } => {
    const obj = assertAllowedKeys(raw, resumeAllowed, 'resume_work');
    const sessionId = readRequiredString(obj, 'sessionId', 'resume_work', 128);
    const instruction = readOptionalString(obj, 'instruction', 'resume_work', 16_000);
    const expectedRequirementVersion = readOptionalBoundedInt(
      obj,
      'expectedRequirementVersion',
      'resume_work',
      1,
      1_000_000
    );
    const expectedStageVersion = readOptionalBoundedInt(
      obj,
      'expectedStageVersion',
      'resume_work',
      1,
      1_000_000
    );
    const setFocus = readOptionalBoolean(obj, 'setFocus', 'resume_work');
    return {
      sessionId,
      ...(instruction !== undefined ? { instruction } : {}),
      ...(expectedRequirementVersion !== undefined ? { expectedRequirementVersion } : {}),
      ...(expectedStageVersion !== undefined ? { expectedStageVersion } : {}),
      ...(setFocus !== undefined ? { setFocus } : {}),
    };
  };

  const validateCancelArgs = (raw: unknown): CancelWorkOptions => {
    const obj = assertAllowedKeys(raw, cancelAllowed, 'cancel_work');
    const sessionId = readRequiredString(obj, 'sessionId', 'cancel_work', 128);
    const reason = readOptionalString(obj, 'reason', 'cancel_work', 1_000);
    const expectedRequirementVersion = readOptionalBoundedInt(
      obj,
      'expectedRequirementVersion',
      'cancel_work',
      1,
      1_000_000
    );
    const expectedStageVersion = readOptionalBoundedInt(
      obj,
      'expectedStageVersion',
      'cancel_work',
      1,
      1_000_000
    );
    return {
      sessionId,
      ...(reason !== undefined ? { reason } : {}),
      ...(expectedRequirementVersion !== undefined ? { expectedRequirementVersion } : {}),
      ...(expectedStageVersion !== undefined ? { expectedStageVersion } : {}),
    };
  };

  const validateWithdrawArgs = (raw: unknown): { sessionId: string; deliveryId: string } => {
    const obj = assertAllowedKeys(raw, withdrawAllowed, 'withdraw_work_delivery');
    return {
      sessionId: readRequiredString(obj, 'sessionId', 'withdraw_work_delivery', 128),
      deliveryId: readRequiredString(obj, 'deliveryId', 'withdraw_work_delivery', 256),
    };
  };

  const validateStopArgs = (
    raw: unknown
  ): {
    sessionId: string;
    executionId: string;
    expectedStageVersion?: number;
    expectedRequirementVersion?: number;
  } => {
    const obj = assertAllowedKeys(raw, stopAllowed, 'stop_worker_execution');
    const sessionId = readRequiredString(obj, 'sessionId', 'stop_worker_execution', 128);
    const executionId = readRequiredString(obj, 'executionId', 'stop_worker_execution', 256);
    const expectedStageVersion = readOptionalBoundedInt(
      obj,
      'expectedStageVersion',
      'stop_worker_execution',
      1,
      1_000_000
    );
    const expectedRequirementVersion = readOptionalBoundedInt(
      obj,
      'expectedRequirementVersion',
      'stop_worker_execution',
      1,
      1_000_000
    );
    return {
      sessionId,
      executionId,
      ...(expectedStageVersion !== undefined ? { expectedStageVersion } : {}),
      ...(expectedRequirementVersion !== undefined ? { expectedRequirementVersion } : {}),
    };
  };

  const validateFocusArgs = (raw: unknown): { sessionId: string | null } => {
    const obj = assertAllowedKeys(raw, focusAllowed, 'set_work_focus');
    if (obj.sessionId === null) {
      return { sessionId: null };
    }
    return {
      sessionId: readRequiredString(obj, 'sessionId', 'set_work_focus', 128),
    };
  };

  const delegateTool: HostToolRegistration = {
    observableArgs: ['title', 'capabilityProfileRef', 'useGoal', 'setFocus'],
    tool: {
      name: 'delegate_work',
      label: 'Delegate Work',
      description:
        'Create and asynchronously dispatch a new managed worker session. Returns immediately once queued/started without waiting for worker completion.',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            minLength: 1,
            maxLength: 120,
            description: 'Short distinctive title identifying this delegated work.',
          },
          taskBrief: {
            type: 'string',
            minLength: 1,
            maxLength: 16000,
            description: 'Clear task instructions for the worker session.',
          },
          capabilityProfileRef: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: 'Trusted worker capability profile key (optional when a default exists).',
          },
          useGoal: {
            type: 'boolean',
            description: 'Optional: enable a Runtime Goal on this worker session (default false).',
          },
          goalText: {
            type: 'string',
            minLength: 1,
            maxLength: 4000,
            description: 'Optional Goal text when useGoal is true (defaults to taskBrief).',
          },
          setFocus: {
            type: 'boolean',
            description: 'Optional: explicitly set or suppress work focus on creation.',
          },
        },
        required: ['title', 'taskBrief'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateDelegateArgs(rawArgs);
      },
      async execute(toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "delegate_work" aborted.');
        }
        const validated = validateDelegateArgs(rawParams);
        const result = await runCoordinatorCall(() =>
          coordinator.delegateWork(validated, toolCallId)
        );
        return formatJsonResult(result, {
          sessionId: result.sessionId,
          stageVersion: result.stageVersion,
          requirementVersion: result.requirementVersion,
          deliveryId: result.deliveryId,
        });
      },
    },
  };

  const listWorksTool: HostToolRegistration = {
    observableArgs: ['query', 'limit', 'sortBy', 'lifecycleStatus', 'includeCancelled'],
    tool: {
      name: 'list_works',
      label: 'List Works',
      description:
        'Read-only lookup of delegated worker sessions managed by this secretary. Supports query, sortBy (priority, assignment_asc, assignment_desc, recent_completed), and lifecycle filters without waking workers or modifying goals/focus.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            minLength: 1,
            maxLength: 200,
            description: 'Optional case-insensitive filter over title, requirements, or sessionId.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 20,
            description: 'Maximum items to return (default 10, max 20).',
          },
          sortBy: {
            type: 'string',
            enum: ['priority', 'assignment_asc', 'assignment_desc', 'recent_completed'],
            description:
              'List ordering: priority (default), assignment_asc, assignment_desc, or recent_completed.',
          },
          lifecycleStatus: {
            type: 'string',
            enum: ['active', 'paused', 'cancelled'],
            description: 'Optional filter by business lifecycle status.',
          },
          includeCancelled: {
            type: 'boolean',
            description: 'Whether to include cancelled works (default true).',
          },
        },
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateListArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "list_works" aborted.');
        }
        const validated = validateListArgs(rawParams);
        const result = await runCoordinatorCall(() => coordinator.listWorks(validated));
        return formatJsonResult(result, {
          totalManaged: result.totalManaged,
          returnedCount: result.items.length,
        });
      },
    },
  };

  const getWorkStatusTool: HostToolRegistration = {
    observableArgs: ['sessionId'],
    tool: {
      name: 'get_work_status',
      label: 'Get Work Status',
      description:
        'Read-only status check for a managed worker session. Does not wake unloaded workers, mutate goals/requirements, change focus, or start new executions.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: 'Target managed worker sessionId.',
          },
        },
        required: ['sessionId'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateStatusArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "get_work_status" aborted.');
        }
        const validated = validateStatusArgs(rawParams);
        const result = await runCoordinatorCall(() =>
          coordinator.getWorkStatus(validated.sessionId)
        );
        return formatJsonResult(result, {
          sessionId: result.sessionId,
          requirementVersion: result.requirementVersion,
          stageVersion: result.stageVersion,
          lifecycleStatus: result.lifecycleStatus,
          settlement: result.settlement,
        });
      },
    },
  };

  const readWorkResultTool: HostToolRegistration = {
    observableArgs: [
      'sessionId',
      'expectedStageVersion',
      'expectedRequirementVersion',
      'previewMaxChars',
      'pageMaxChars',
    ],
    tool: {
      name: 'read_work_result',
      label: 'Read Work Result',
      description:
        'Read the verified outcome of a managed worker session for its current stage and requirement. Reports unavailable honestly if pending, stale_requirement, paused, cancelled, failed, aborted, empty, or interrupted.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: 'Target managed worker sessionId.',
          },
          expectedStageVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected stageVersion guard.',
          },
          expectedRequirementVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected requirementVersion guard.',
          },
          previewMaxChars: {
            type: 'integer',
            minimum: 1,
            maximum: 20000,
            description: 'Optional max code points per assistant message preview.',
          },
          pageMaxChars: {
            type: 'integer',
            minimum: 1,
            maximum: 64000,
            description: 'Optional total code-point budget across assistant messages.',
          },
        },
        required: ['sessionId'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateReadResultArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "read_work_result" aborted.');
        }
        const { sessionId, ...opts } = validateReadResultArgs(rawParams);
        const result = await runCoordinatorCall(() => coordinator.readWorkResult(sessionId, opts));
        return formatJsonResult(result, {
          sessionId: result.sessionId,
          stageVersion: result.stageVersion,
          requirementVersion: result.requirementVersion,
          available: result.available,
          verificationStatus: result.verificationStatus,
        });
      },
    },
  };

  const continueWorkTool: HostToolRegistration = {
    observableArgs: [
      'sessionId',
      'expectedStageVersion',
      'expectedRequirementVersion',
      'phaseMode',
      'useGoal',
      'setFocus',
    ],
    tool: {
      name: 'continue_work',
      label: 'Continue Work',
      description:
        'Send a follow-up instruction asynchronously to an active managed worker session without altering its business requirementVersion. Rejects paused or cancelled works.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: 'Target managed worker sessionId.',
          },
          instruction: {
            type: 'string',
            minLength: 1,
            maxLength: 16000,
            description: 'Follow-up instruction for the worker session.',
          },
          expectedStageVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected current stageVersion guard.',
          },
          expectedRequirementVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected current requirementVersion guard.',
          },
          phaseMode: {
            type: 'string',
            enum: ['existing_stage', 'new_stage'],
            description:
              'Whether continuing current work stage or starting a new follow-up stage (default new_stage).',
          },
          useGoal: {
            type: 'boolean',
            description:
              'Optional: enable a Runtime Goal if the worker does not currently have a non-terminal Goal.',
          },
          goalText: {
            type: 'string',
            minLength: 1,
            maxLength: 4000,
            description: 'Optional Goal text when useGoal is true (defaults to instruction).',
          },
          setFocus: {
            type: 'boolean',
            description: 'Optional: whether to update work focus (default true).',
          },
        },
        required: ['sessionId', 'instruction'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateContinueArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "continue_work" aborted.');
        }
        const validated = validateContinueArgs(rawParams);
        const result = await runCoordinatorCall(() => coordinator.continueWork(validated));
        return formatJsonResult(result, {
          sessionId: result.sessionId,
          requirementVersion: result.requirementVersion,
          stageVersion: result.stageVersion,
          deliveryId: result.deliveryId,
        });
      },
    },
  };

  const reviseWorkTool: HostToolRegistration = {
    observableArgs: [
      'sessionId',
      'mode',
      'expectedRequirementVersion',
      'expectedStageVersion',
      'dispatch',
      'setFocus',
    ],
    tool: {
      name: 'revise_work',
      label: 'Revise Work Requirement',
      description:
        'Revise a managed work requirement (mode="append" adds new constraints while preserving all existing constraints; mode="replace" sets updatedRequirement while preserving unchanged conditions). Immediately invalidates prior-version results as historical only, stops/withdraws active old-requirement runs if active, and dispatches updated execution unless paused or dispatch=false.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: 'Target managed worker sessionId.',
          },
          mode: {
            type: 'string',
            enum: ['append', 'replace'],
            description:
              '"append" adds constraints to existing effectiveRequirement; "replace" updates changed terms via updatedRequirement.',
          },
          instruction: {
            type: 'string',
            minLength: 1,
            maxLength: 16000,
            description:
              'For append: the constraint to add. For replace: concise summary of what changed.',
          },
          updatedRequirement: {
            type: 'string',
            minLength: 1,
            maxLength: 16000,
            description:
              'Required ONLY when mode="replace": full updated requirement preserving unchanged conditions.',
          },
          expectedRequirementVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected current requirementVersion guard.',
          },
          expectedStageVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected current stageVersion guard.',
          },
          dispatch: {
            type: 'boolean',
            description:
              'Optional: whether to immediately dispatch execution (default true when active, false when paused).',
          },
          goalText: {
            type: 'string',
            minLength: 1,
            maxLength: 4000,
            description: 'Optional Goal text override when goalMode is goal.',
          },
          setFocus: {
            type: 'boolean',
            description: 'Optional: whether to update work focus (default true).',
          },
        },
        required: ['sessionId', 'mode', 'instruction'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateReviseArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "revise_work" aborted.');
        }
        const validated = validateReviseArgs(rawParams);
        const result = await runCoordinatorCall(() => coordinator.reviseWork(validated));
        return formatJsonResult(result, {
          sessionId: result.sessionId,
          mode: result.mode,
          requirementVersion: result.requirementVersion,
          stageVersion: result.stageVersion,
          dispatched: result.dispatched,
        });
      },
    },
  };

  const retryWorkTool: HostToolRegistration = {
    observableArgs: [
      'sessionId',
      'expectedRequirementVersion',
      'expectedStageVersion',
      'replaceActive',
      'setFocus',
    ],
    tool: {
      name: 'retry_work',
      label: 'Retry Work',
      description:
        'Retry executing the current effective requirement WITHOUT modifying requirementVersion or effectiveRequirement. Rejects paused or cancelled works.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: 'Target managed worker sessionId.',
          },
          note: {
            type: 'string',
            minLength: 1,
            maxLength: 4000,
            description: 'Optional execution retry hint (does not alter business requirements).',
          },
          expectedRequirementVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected current requirementVersion guard.',
          },
          expectedStageVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected current stageVersion guard.',
          },
          replaceActive: {
            type: 'boolean',
            description:
              'Optional: if an execution is currently pending, atomically stop/withdraw it before retrying (default false).',
          },
          setFocus: {
            type: 'boolean',
            description: 'Optional: whether to update work focus (default true).',
          },
        },
        required: ['sessionId'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateRetryArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "retry_work" aborted.');
        }
        const validated = validateRetryArgs(rawParams);
        const result = await runCoordinatorCall(() => coordinator.retryWork(validated));
        return formatJsonResult(result, {
          sessionId: result.sessionId,
          requirementVersion: result.requirementVersion,
          stageVersion: result.stageVersion,
          deliveryId: result.deliveryId,
        });
      },
    },
  };

  const pauseWorkTool: HostToolRegistration = {
    observableArgs: ['sessionId', 'expectedRequirementVersion', 'expectedStageVersion'],
    tool: {
      name: 'pause_work',
      label: 'Pause Whole Work',
      description:
        'Pause an entire managed work: pauses active Goal (if any), atomically withdraws queued deliveries and stops active execution for this work without affecting unrelated deliveries or other workers.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: 'Target managed worker sessionId.',
          },
          reason: {
            type: 'string',
            minLength: 1,
            maxLength: 1000,
            description: 'Optional human-readable pause reason.',
          },
          expectedRequirementVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected current requirementVersion guard.',
          },
          expectedStageVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected current stageVersion guard.',
          },
        },
        required: ['sessionId'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validatePauseArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "pause_work" aborted.');
        }
        const validated = validatePauseArgs(rawParams);
        const result = await runCoordinatorCall(() => coordinator.pauseWork(validated));
        return formatJsonResult(result, {
          sessionId: result.sessionId,
          lifecycleStatus: result.lifecycleStatus,
          stoppedExecution: result.stoppedExecution,
        });
      },
    },
  };

  const resumeWorkTool: HostToolRegistration = {
    observableArgs: ['sessionId', 'expectedRequirementVersion', 'expectedStageVersion', 'setFocus'],
    tool: {
      name: 'resume_work',
      label: 'Resume Paused Work',
      description:
        'Resume a paused managed work once: reactivates Goal (if paused) and dispatches execution once if deferred/uncompleted or instruction is provided.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: 'Target managed worker sessionId.',
          },
          instruction: {
            type: 'string',
            minLength: 1,
            maxLength: 16000,
            description: 'Optional execution instruction on resume.',
          },
          expectedRequirementVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected current requirementVersion guard.',
          },
          expectedStageVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected current stageVersion guard.',
          },
          setFocus: {
            type: 'boolean',
            description: 'Optional: whether to update work focus (default true).',
          },
        },
        required: ['sessionId'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateResumeArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "resume_work" aborted.');
        }
        const validated = validateResumeArgs(rawParams);
        const result = await runCoordinatorCall(() => coordinator.resumeWork(validated));
        return formatJsonResult(result, {
          sessionId: result.sessionId,
          lifecycleStatus: result.lifecycleStatus,
          dispatched: result.dispatched,
        });
      },
    },
  };

  const cancelWorkTool: HostToolRegistration = {
    observableArgs: ['sessionId', 'expectedRequirementVersion', 'expectedStageVersion'],
    tool: {
      name: 'cancel_work',
      label: 'Cancel Whole Work',
      description:
        'Permanently cancel an entire managed work: cancels Goal (if non-terminal), atomically withdraws queued deliveries and stops active execution for this work without affecting unrelated deliveries or other workers. Cancelled works never resurrect.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: 'Target managed worker sessionId.',
          },
          reason: {
            type: 'string',
            minLength: 1,
            maxLength: 1000,
            description: 'Optional cancellation reason.',
          },
          expectedRequirementVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected current requirementVersion guard.',
          },
          expectedStageVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected current stageVersion guard.',
          },
        },
        required: ['sessionId'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateCancelArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "cancel_work" aborted.');
        }
        const validated = validateCancelArgs(rawParams);
        const result = await runCoordinatorCall(() => coordinator.cancelWork(validated));
        return formatJsonResult(result, {
          sessionId: result.sessionId,
          lifecycleStatus: result.lifecycleStatus,
          stoppedExecution: result.stoppedExecution,
        });
      },
    },
  };

  const withdrawWorkDeliveryTool: HostToolRegistration = {
    observableArgs: ['sessionId', 'deliveryId'],
    tool: {
      name: 'withdraw_work_delivery',
      label: 'Withdraw Queued Work Delivery',
      description:
        'Withdraw a single queued delivery on a managed worker session by deliveryId without stopping the active execution or cancelling the whole work.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: 'Target managed worker sessionId.',
          },
          deliveryId: {
            type: 'string',
            minLength: 1,
            maxLength: 256,
            description: 'Exact queued deliveryId to withdraw.',
          },
        },
        required: ['sessionId', 'deliveryId'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateWithdrawArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "withdraw_work_delivery" aborted.');
        }
        const validated = validateWithdrawArgs(rawParams);
        const result = await runCoordinatorCall(() =>
          coordinator.withdrawWorkDelivery(validated.sessionId, validated.deliveryId)
        );
        return formatJsonResult(result, {
          sessionId: result.sessionId,
          deliveryId: result.deliveryId,
          withdrawn: result.withdrawResult.withdrawn,
          reason: result.withdrawResult.reason,
        });
      },
    },
  };

  const stopWorkerExecutionTool: HostToolRegistration = {
    observableArgs: [
      'sessionId',
      'executionId',
      'expectedStageVersion',
      'expectedRequirementVersion',
    ],
    tool: {
      name: 'stop_worker_execution',
      label: 'Stop Worker Execution',
      description:
        'Request targeted cancellation of ONLY the active execution on a managed worker session using its exact executionId (preserving queued deliveries and business requirements).',
      parameters: {
        type: 'object',
        properties: {
          sessionId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: 'Target managed worker sessionId.',
          },
          executionId: {
            type: 'string',
            minLength: 1,
            maxLength: 256,
            description: 'Exact active executionId (never pass sessionId, deliveryId, or runId).',
          },
          expectedStageVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected current stageVersion guard.',
          },
          expectedRequirementVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1000000,
            description: 'Optional expected current requirementVersion guard.',
          },
        },
        required: ['sessionId', 'executionId'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateStopArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "stop_worker_execution" aborted.');
        }
        const validated = validateStopArgs(rawParams);
        const result = await runCoordinatorCall(() =>
          coordinator.stopWorkerExecution(validated.sessionId, validated.executionId, {
            ...(validated.expectedStageVersion !== undefined
              ? { expectedStageVersion: validated.expectedStageVersion }
              : {}),
            ...(validated.expectedRequirementVersion !== undefined
              ? { expectedRequirementVersion: validated.expectedRequirementVersion }
              : {}),
          })
        );
        return formatJsonResult(result, {
          sessionId: validated.sessionId,
          executionId: result.executionId,
          stopRequested: result.stopRequested,
          reason: result.reason,
        });
      },
    },
  };

  const setWorkFocusTool: HostToolRegistration = {
    observableArgs: ['sessionId'],
    tool: {
      name: 'set_work_focus',
      label: 'Set Work Focus',
      description:
        'Explicitly set or clear the user-focused managed work without modifying requirements or waking/starting any worker.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: {
            type: ['string', 'null'],
            description: 'Target non-cancelled managed worker sessionId, or null to clear focus.',
          },
        },
        required: ['sessionId'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateFocusArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "set_work_focus" aborted.');
        }
        const validated = validateFocusArgs(rawParams);
        const result = await runCoordinatorCall(() =>
          coordinator.setWorkFocus(validated.sessionId)
        );
        return formatJsonResult(result, {
          focusedSessionId: result.focusedSessionId,
        });
      },
    },
  };

  return [
    delegateTool,
    listWorksTool,
    getWorkStatusTool,
    readWorkResultTool,
    continueWorkTool,
    reviseWorkTool,
    retryWorkTool,
    pauseWorkTool,
    resumeWorkTool,
    cancelWorkTool,
    withdrawWorkDeliveryTool,
    stopWorkerExecutionTool,
    setWorkFocusTool,
  ];
}
