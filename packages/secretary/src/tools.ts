import type { HostToolDefinition, HostToolRegistration } from '@mini-butty/engine';
import type { RuntimeStopExecutionResult } from '@mini-butty/runtime';
import type {
  ReadWorkResultOptions,
  SecretaryWorkerSummary,
  SecretaryWorkResultView,
} from './types.js';

export interface DelegateWorkToolParams {
  readonly title: string;
  readonly taskBrief: string;
  readonly capabilityProfileRef?: string;
  readonly useGoal?: boolean;
  readonly goalText?: string;
}

export interface DelegateWorkToolResult {
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly capabilityProfileRef: string;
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
  readonly useGoal?: boolean;
  readonly goalText?: string;
}

export interface ContinueWorkToolResult {
  readonly sessionId: string;
  readonly assignmentSeq: number;
  readonly title: string;
  readonly capabilityProfileRef: string;
  readonly stageVersion: number;
  readonly deliveryId: string;
  readonly executionId?: string;
  readonly initialStatus: string;
  readonly goalId?: string;
  readonly acceptedAt: string;
}

export interface SecretaryToolCoordinator {
  delegateWork(params: DelegateWorkToolParams): Promise<DelegateWorkToolResult>;
  listWorks(params: { readonly query?: string; readonly limit?: number }): Promise<{
    readonly totalManaged: number;
    readonly availableProfileRefs: readonly string[];
    readonly items: readonly SecretaryWorkerSummary[];
  }>;
  getWorkStatus(sessionId: string): Promise<SecretaryWorkerSummary>;
  readWorkResult(
    sessionId: string,
    options?: ReadWorkResultOptions
  ): Promise<SecretaryWorkResultView>;
  continueWork(params: ContinueWorkToolParams): Promise<ContinueWorkToolResult>;
  stopWorkerExecution(
    sessionId: string,
    expectedExecutionId: string
  ): Promise<RuntimeStopExecutionResult>;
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

function formatJsonResult(payload: unknown, details: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    details,
  };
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
  ]);
  const listAllowed = new Set(['query', 'limit']);
  const statusAllowed = new Set(['sessionId']);
  const readResultAllowed = new Set([
    'sessionId',
    'expectedStageVersion',
    'previewMaxChars',
    'pageMaxChars',
  ]);
  const continueAllowed = new Set([
    'sessionId',
    'instruction',
    'expectedStageVersion',
    'useGoal',
    'goalText',
  ]);
  const stopAllowed = new Set(['sessionId', 'executionId']);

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
    if (goalText !== undefined && useGoal !== true) {
      throw new Error('Invalid delegate_work arguments: "goalText" requires "useGoal: true".');
    }
    return {
      title,
      taskBrief,
      ...(capabilityProfileRef !== undefined ? { capabilityProfileRef } : {}),
      ...(useGoal !== undefined ? { useGoal } : {}),
      ...(goalText !== undefined ? { goalText } : {}),
    };
  };

  const validateListArgs = (raw: unknown): { query?: string; limit?: number } => {
    if (raw === undefined) {
      return {};
    }
    const obj = assertAllowedKeys(raw, listAllowed, 'list_works');
    const query = readOptionalString(obj, 'query', 'list_works', 200);
    const limit = readOptionalBoundedInt(obj, 'limit', 'list_works', 1, 20);
    return {
      ...(query !== undefined ? { query } : {}),
      ...(limit !== undefined ? { limit } : {}),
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
    const useGoal = readOptionalBoolean(obj, 'useGoal', 'continue_work');
    const goalText = readOptionalString(obj, 'goalText', 'continue_work', 4_000);
    if (goalText !== undefined && useGoal !== true) {
      throw new Error('Invalid continue_work arguments: "goalText" requires "useGoal: true".');
    }
    return {
      sessionId,
      instruction,
      ...(expectedStageVersion !== undefined ? { expectedStageVersion } : {}),
      ...(useGoal !== undefined ? { useGoal } : {}),
      ...(goalText !== undefined ? { goalText } : {}),
    };
  };

  const validateStopArgs = (raw: unknown): { sessionId: string; executionId: string } => {
    const obj = assertAllowedKeys(raw, stopAllowed, 'stop_worker_execution');
    return {
      sessionId: readRequiredString(obj, 'sessionId', 'stop_worker_execution', 128),
      executionId: readRequiredString(obj, 'executionId', 'stop_worker_execution', 256),
    };
  };

  const delegateTool: HostToolRegistration = {
    observableArgs: ['title', 'capabilityProfileRef', 'useGoal'],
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
        },
        required: ['title', 'taskBrief'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateDelegateArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "delegate_work" aborted.');
        }
        const validated = validateDelegateArgs(rawParams);
        const result = await coordinator.delegateWork(validated);
        return formatJsonResult(result, {
          sessionId: result.sessionId,
          stageVersion: result.stageVersion,
          deliveryId: result.deliveryId,
        });
      },
    },
  };

  const listWorksTool: HostToolRegistration = {
    observableArgs: ['query', 'limit'],
    tool: {
      name: 'list_works',
      label: 'List Works',
      description:
        'Read-only lookup of delegated worker sessions managed by this secretary. Supports optional substring query without waking workers or modifying goals.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            minLength: 1,
            maxLength: 200,
            description: 'Optional case-insensitive filter over title, request, or sessionId.',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 20,
            description: 'Maximum items to return (default 10, max 20).',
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
        const result = await coordinator.listWorks(validated);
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
        'Read-only status check for a managed worker session. Does not wake unloaded workers, mutate goals, or start new executions.',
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
        const result = await coordinator.getWorkStatus(validated.sessionId);
        return formatJsonResult(result, {
          sessionId: result.sessionId,
          stageVersion: result.stageVersion,
          settlement: result.settlement,
        });
      },
    },
  };

  const readWorkResultTool: HostToolRegistration = {
    observableArgs: ['sessionId', 'expectedStageVersion', 'previewMaxChars', 'pageMaxChars'],
    tool: {
      name: 'read_work_result',
      label: 'Read Work Result',
      description:
        'Read the verified outcome of a managed worker session for its current stage. Reports unavailable honestly if pending, failed, aborted, or interrupted without faking older results.',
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
        const result = await coordinator.readWorkResult(sessionId, opts);
        return formatJsonResult(result, {
          sessionId: result.sessionId,
          stageVersion: result.stageVersion,
          available: result.available,
          verificationStatus: result.verificationStatus,
        });
      },
    },
  };

  const continueWorkTool: HostToolRegistration = {
    observableArgs: ['sessionId', 'expectedStageVersion', 'useGoal'],
    tool: {
      name: 'continue_work',
      label: 'Continue Work',
      description:
        'Send a follow-up instruction asynchronously to an existing managed worker session, advancing its stage version only once accepted.',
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
        const result = await coordinator.continueWork(validated);
        return formatJsonResult(result, {
          sessionId: result.sessionId,
          stageVersion: result.stageVersion,
          deliveryId: result.deliveryId,
        });
      },
    },
  };

  const stopWorkerExecutionTool: HostToolRegistration = {
    observableArgs: ['sessionId', 'executionId'],
    tool: {
      name: 'stop_worker_execution',
      label: 'Stop Worker Execution',
      description:
        'Request targeted cancellation of the active execution on a managed worker session using its exact executionId (preserving any queued deliveries).',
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
        const result = await coordinator.stopWorkerExecution(
          validated.sessionId,
          validated.executionId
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

  return [
    delegateTool,
    listWorksTool,
    getWorkStatusTool,
    readWorkResultTool,
    continueWorkTool,
    stopWorkerExecutionTool,
  ];
}
