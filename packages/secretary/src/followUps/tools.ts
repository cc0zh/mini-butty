import type {
  HostToolDefinition,
  HostToolRegistration,
  RuntimeActiveRunSnapshot,
  RuntimeToolContext,
} from '@mini-butty/runtime';
import { SecretaryError } from '../errors.js';
import { scrubTextWithSecrets } from '../questions.js';
import { isPlainObject } from '../storage.js';
import type {
  CancelFollowUpOptions,
  CancelFollowUpResult,
  ListFollowUpsOptions,
  SecretaryFollowUpAction,
  SecretaryFollowUpReviewVerdict,
  SecretaryFollowUpStatus,
  SecretaryFollowUpSummary,
} from '../types.js';
import {
  MAX_FOLLOW_UP_DEPENDS_ON,
  MAX_REVIEW_CRITERIA_CHARS,
  MAX_REVIEW_ISSUE_CHARS,
  MAX_REVIEW_ISSUES,
  MAX_REVIEW_SUMMARY_CHARS,
} from './config.js';

// ---------- Validation helpers for tool params ----------

function assertAllowedKeys(
  raw: unknown,
  allowed: ReadonlySet<string>,
  toolName: string
): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid ${toolName} arguments: expected a JSON object.`);
  }
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new Error(`Invalid ${toolName} arguments: unexpected field "${key}".`);
    }
  }
  return raw;
}

function readRequiredText(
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

function readOptionalText(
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

function readOptionalBool(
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

function readOptionalInt(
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

export interface FollowUpDependencyInput {
  readonly kind: 'work' | 'follow_up';
  readonly sessionId?: string;
  readonly followUpId?: string;
  readonly expectedRequirementVersion?: number;
  readonly expectedStageVersion?: number;
  readonly expectedVersion?: number;
}

export interface FollowUpReviewInput {
  readonly reviewerProfileRef: string;
  readonly criteria: string;
  readonly maxReworkRounds?: number;
  readonly useGoal?: boolean;
}

export interface FollowUpCreateParams {
  readonly title: string;
  readonly action?: SecretaryFollowUpAction;
  readonly taskBrief?: string;
  readonly capabilityProfileRef?: string;
  readonly targetSessionId?: string;
  readonly useGoal?: boolean;
  readonly goalText?: string;
  readonly setFocus?: boolean;
  readonly dependsOn: readonly FollowUpDependencyInput[];
  readonly review?: FollowUpReviewInput;
}

export interface FollowUpUpdateParams {
  readonly followUpId: string;
  readonly expectedVersion?: number;
  readonly expectedTargetSessionId?: string;
  readonly title?: string;
  readonly taskBrief?: string;
  readonly capabilityProfileRef?: string;
  readonly dependsOn?: readonly FollowUpDependencyInput[];
  readonly rebindDependencies?: boolean;
  readonly review?: {
    readonly reviewerProfileRef?: string;
    readonly criteria?: string;
    readonly maxReworkRounds?: number;
    readonly useGoal?: boolean;
  };
  readonly useGoal?: boolean;
  readonly goalText?: string;
}

function parseDependsOn(raw: unknown, toolName: string): FollowUpDependencyInput[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_FOLLOW_UP_DEPENDS_ON) {
    throw new Error(
      `Invalid ${toolName} arguments: "dependsOn" must be a non-empty array of 1..${MAX_FOLLOW_UP_DEPENDS_ON} dependencies.`
    );
  }
  const seen = new Set<string>();
  const out: FollowUpDependencyInput[] = [];
  const allowedKeys = new Set([
    'kind',
    'sessionId',
    'followUpId',
    'expectedRequirementVersion',
    'expectedStageVersion',
    'expectedVersion',
  ]);
  for (const item of raw) {
    const obj = assertAllowedKeys(item, allowedKeys, `${toolName}.dependsOn`);
    const kind = obj.kind;
    if (kind !== 'work' && kind !== 'follow_up') {
      throw new Error(
        `Invalid ${toolName} arguments: dependency "kind" must be "work" or "follow_up".`
      );
    }
    if (kind === 'work') {
      const sessionId = readRequiredText(obj, 'sessionId', `${toolName}.dependsOn`, 128);
      if (obj.followUpId !== undefined || obj.expectedVersion !== undefined) {
        throw new Error(
          `Invalid ${toolName} arguments: work dependency cannot specify followUpId or expectedVersion.`
        );
      }
      const key = `work:${sessionId}`;
      if (seen.has(key)) {
        throw new Error(`Invalid ${toolName} arguments: duplicate dependency on "${key}".`);
      }
      seen.add(key);
      const expectedRequirementVersion = readOptionalInt(
        obj,
        'expectedRequirementVersion',
        `${toolName}.dependsOn`,
        1,
        1_000_000
      );
      const expectedStageVersion = readOptionalInt(
        obj,
        'expectedStageVersion',
        `${toolName}.dependsOn`,
        1,
        1_000_000
      );
      out.push({
        kind: 'work',
        sessionId,
        ...(expectedRequirementVersion !== undefined ? { expectedRequirementVersion } : {}),
        ...(expectedStageVersion !== undefined ? { expectedStageVersion } : {}),
      });
    } else {
      const followUpId = readRequiredText(obj, 'followUpId', `${toolName}.dependsOn`, 128);
      if (
        obj.sessionId !== undefined ||
        obj.expectedRequirementVersion !== undefined ||
        obj.expectedStageVersion !== undefined
      ) {
        throw new Error(
          `Invalid ${toolName} arguments: follow_up dependency cannot specify sessionId or work versions.`
        );
      }
      const key = `follow_up:${followUpId}`;
      if (seen.has(key)) {
        throw new Error(`Invalid ${toolName} arguments: duplicate dependency on "${key}".`);
      }
      seen.add(key);
      const expectedVersion = readOptionalInt(
        obj,
        'expectedVersion',
        `${toolName}.dependsOn`,
        1,
        1_000_000
      );
      out.push({
        kind: 'follow_up',
        followUpId,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
    }
  }
  return out;
}

function parseReviewInput(
  raw: unknown,
  toolName: string,
  requireAllFields: boolean
): {
  readonly reviewerProfileRef?: string;
  readonly criteria?: string;
  readonly maxReworkRounds?: number;
  readonly useGoal?: boolean;
} {
  const allowed = new Set(['reviewerProfileRef', 'criteria', 'maxReworkRounds', 'useGoal']);
  const obj = assertAllowedKeys(raw, allowed, `${toolName}.review`);
  const reviewerProfileRef = requireAllFields
    ? readRequiredText(obj, 'reviewerProfileRef', `${toolName}.review`, 128)
    : readOptionalText(obj, 'reviewerProfileRef', `${toolName}.review`, 128);
  const criteria = requireAllFields
    ? readRequiredText(obj, 'criteria', `${toolName}.review`, MAX_REVIEW_CRITERIA_CHARS)
    : readOptionalText(obj, 'criteria', `${toolName}.review`, MAX_REVIEW_CRITERIA_CHARS);
  const maxReworkRounds = readOptionalInt(obj, 'maxReworkRounds', `${toolName}.review`, 0, 5);
  const useGoal = readOptionalBool(obj, 'useGoal', `${toolName}.review`);
  return {
    ...(reviewerProfileRef !== undefined ? { reviewerProfileRef } : {}),
    ...(criteria !== undefined ? { criteria } : {}),
    ...(maxReworkRounds !== undefined ? { maxReworkRounds } : {}),
    ...(useGoal !== undefined ? { useGoal } : {}),
  };
}

async function runToolCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof SecretaryError && !error.message.startsWith(`[${error.code}]`)) {
      throw new SecretaryError(error.code, `[${error.code}] ${error.message}`, { cause: error });
    }
    throw error;
  }
}

export interface FollowUpToolCoordinator {
  createFollowUp(params: FollowUpCreateParams): Promise<SecretaryFollowUpSummary>;
  updateFollowUp(params: FollowUpUpdateParams): Promise<SecretaryFollowUpSummary>;
  cancelFollowUp(params: CancelFollowUpOptions): Promise<CancelFollowUpResult>;
  listFollowUps(
    options: ListFollowUpsOptions
  ): Promise<{ readonly total: number; readonly items: readonly SecretaryFollowUpSummary[] }>;
}

export function createFollowUpTools(
  coordinator: FollowUpToolCoordinator
): readonly HostToolRegistration[] {
  const createAllowed = new Set([
    'title',
    'action',
    'taskBrief',
    'capabilityProfileRef',
    'targetSessionId',
    'useGoal',
    'goalText',
    'setFocus',
    'dependsOn',
    'review',
  ]);
  const updateAllowed = new Set([
    'followUpId',
    'expectedVersion',
    'expectedTargetSessionId',
    'title',
    'taskBrief',
    'capabilityProfileRef',
    'dependsOn',
    'rebindDependencies',
    'review',
    'useGoal',
    'goalText',
  ]);
  const cancelAllowed = new Set(['followUpId', 'expectedVersion', 'reason']);
  const listAllowed = new Set(['status', 'includeTerminal', 'limit']);

  const validateCreate = (raw: unknown): FollowUpCreateParams => {
    const obj = assertAllowedKeys(raw, createAllowed, 'follow_up_create');
    const title = readRequiredText(obj, 'title', 'follow_up_create', 120);
    const actionRaw = readOptionalText(obj, 'action', 'follow_up_create', 32);
    const action: SecretaryFollowUpAction =
      actionRaw === undefined
        ? 'delegate_worker'
        : actionRaw === 'delegate_worker' ||
            actionRaw === 'continue_worker' ||
            actionRaw === 'review_work'
          ? actionRaw
          : (() => {
              throw new Error(
                `Invalid follow_up_create arguments: unsupported action "${actionRaw}".`
              );
            })();
    const taskBrief = readOptionalText(obj, 'taskBrief', 'follow_up_create', 16_000);
    const capabilityProfileRef = readOptionalText(
      obj,
      'capabilityProfileRef',
      'follow_up_create',
      128
    );
    const targetSessionId = readOptionalText(obj, 'targetSessionId', 'follow_up_create', 128);
    const useGoal = readOptionalBool(obj, 'useGoal', 'follow_up_create');
    const goalText = readOptionalText(obj, 'goalText', 'follow_up_create', 4_000);
    const setFocus = readOptionalBool(obj, 'setFocus', 'follow_up_create');
    const dependsOn = parseDependsOn(obj.dependsOn, 'follow_up_create');
    const reviewParsed =
      obj.review !== undefined ? parseReviewInput(obj.review, 'follow_up_create', true) : undefined;

    if (action === 'delegate_worker') {
      if (!taskBrief) {
        throw new Error(
          'Invalid follow_up_create arguments: "taskBrief" is required for delegate_worker.'
        );
      }
      if (targetSessionId !== undefined) {
        throw new Error(
          'Invalid follow_up_create arguments: "targetSessionId" is only for continue_worker or review_work.'
        );
      }
    } else if (action === 'continue_worker') {
      if (!targetSessionId) {
        throw new Error(
          'Invalid follow_up_create arguments: "targetSessionId" is required for continue_worker.'
        );
      }
      if (!taskBrief) {
        throw new Error(
          'Invalid follow_up_create arguments: "taskBrief" is required for continue_worker.'
        );
      }
    } else {
      if (!targetSessionId) {
        throw new Error(
          'Invalid follow_up_create arguments: "targetSessionId" is required for review_work.'
        );
      }
      if (!reviewParsed) {
        throw new Error(
          'Invalid follow_up_create arguments: "review" is required for review_work.'
        );
      }
    }
    if (goalText !== undefined && useGoal !== true) {
      throw new Error('Invalid follow_up_create arguments: "goalText" requires "useGoal: true".');
    }

    return {
      title,
      action,
      ...(taskBrief !== undefined ? { taskBrief } : {}),
      ...(capabilityProfileRef !== undefined ? { capabilityProfileRef } : {}),
      ...(targetSessionId !== undefined ? { targetSessionId } : {}),
      ...(useGoal !== undefined ? { useGoal } : {}),
      ...(goalText !== undefined ? { goalText } : {}),
      ...(setFocus !== undefined ? { setFocus } : {}),
      dependsOn,
      ...(reviewParsed !== undefined
        ? {
            review: {
              reviewerProfileRef: reviewParsed.reviewerProfileRef as string,
              criteria: reviewParsed.criteria as string,
              ...(reviewParsed.maxReworkRounds !== undefined
                ? { maxReworkRounds: reviewParsed.maxReworkRounds }
                : {}),
              ...(reviewParsed.useGoal !== undefined ? { useGoal: reviewParsed.useGoal } : {}),
            },
          }
        : {}),
    };
  };

  const validateUpdate = (raw: unknown): FollowUpUpdateParams => {
    const obj = assertAllowedKeys(raw, updateAllowed, 'follow_up_update');
    const followUpId = readRequiredText(obj, 'followUpId', 'follow_up_update', 128);
    const expectedVersion = readOptionalInt(
      obj,
      'expectedVersion',
      'follow_up_update',
      1,
      1_000_000
    );
    const expectedTargetSessionId = readOptionalText(
      obj,
      'expectedTargetSessionId',
      'follow_up_update',
      128
    );
    const title = readOptionalText(obj, 'title', 'follow_up_update', 120);
    const taskBrief = readOptionalText(obj, 'taskBrief', 'follow_up_update', 16_000);
    const capabilityProfileRef = readOptionalText(
      obj,
      'capabilityProfileRef',
      'follow_up_update',
      128
    );
    const dependsOn =
      obj.dependsOn !== undefined ? parseDependsOn(obj.dependsOn, 'follow_up_update') : undefined;
    const rebindDependencies = readOptionalBool(obj, 'rebindDependencies', 'follow_up_update');
    const review =
      obj.review !== undefined
        ? parseReviewInput(obj.review, 'follow_up_update', false)
        : undefined;
    const useGoal = readOptionalBool(obj, 'useGoal', 'follow_up_update');
    const goalText = readOptionalText(obj, 'goalText', 'follow_up_update', 4_000);

    if (
      title === undefined &&
      taskBrief === undefined &&
      capabilityProfileRef === undefined &&
      dependsOn === undefined &&
      rebindDependencies !== true &&
      review === undefined &&
      useGoal === undefined &&
      goalText === undefined
    ) {
      throw new Error(
        'Invalid follow_up_update arguments: at least one updatable field or rebindDependencies=true must be provided.'
      );
    }

    return {
      followUpId,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      ...(expectedTargetSessionId !== undefined ? { expectedTargetSessionId } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(taskBrief !== undefined ? { taskBrief } : {}),
      ...(capabilityProfileRef !== undefined ? { capabilityProfileRef } : {}),
      ...(dependsOn !== undefined ? { dependsOn } : {}),
      ...(rebindDependencies !== undefined ? { rebindDependencies } : {}),
      ...(review !== undefined ? { review } : {}),
      ...(useGoal !== undefined ? { useGoal } : {}),
      ...(goalText !== undefined ? { goalText } : {}),
    };
  };

  const validateCancel = (raw: unknown): CancelFollowUpOptions => {
    const obj = assertAllowedKeys(raw, cancelAllowed, 'follow_up_cancel');
    const followUpId = readRequiredText(obj, 'followUpId', 'follow_up_cancel', 128);
    const expectedVersion = readOptionalInt(
      obj,
      'expectedVersion',
      'follow_up_cancel',
      1,
      1_000_000
    );
    const reason = readOptionalText(obj, 'reason', 'follow_up_cancel', 1_000);
    return {
      followUpId,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  };

  const validStatuses = new Set<SecretaryFollowUpStatus>([
    'waiting',
    'ready',
    'dispatched',
    'reviewing',
    'rework_dispatched',
    'completed',
    'blocked',
    'cancelled',
  ]);
  const validateList = (raw: unknown): ListFollowUpsOptions => {
    if (raw === undefined) return {};
    const obj = assertAllowedKeys(raw, listAllowed, 'follow_up_list');
    const statusRaw = readOptionalText(obj, 'status', 'follow_up_list', 32);
    if (statusRaw !== undefined && !validStatuses.has(statusRaw as SecretaryFollowUpStatus)) {
      throw new Error(`Invalid follow_up_list arguments: unsupported status "${statusRaw}".`);
    }
    const includeTerminal = readOptionalBool(obj, 'includeTerminal', 'follow_up_list');
    const limit = readOptionalInt(obj, 'limit', 'follow_up_list', 1, 50);
    return {
      ...(statusRaw !== undefined ? { status: statusRaw as SecretaryFollowUpStatus } : {}),
      ...(includeTerminal !== undefined ? { includeTerminal } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
  };

  const followUpCreateTool: HostToolRegistration = {
    observableArgs: ['title', 'action', 'capabilityProfileRef', 'targetSessionId', 'useGoal'],
    tool: {
      name: 'follow_up_create',
      label: 'Create Follow-Up Commitment',
      description:
        'Register an explicitly user-authorized downstream follow-up commitment (delegate_worker, continue_worker, or review_work) with one or more dependencies (work sessionId or earlier followUpId) and optional independent review. Host automatically advances once dependencies produce verified valid results.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 120 },
          action: {
            type: 'string',
            enum: ['delegate_worker', 'continue_worker', 'review_work'],
          },
          taskBrief: { type: 'string', minLength: 1, maxLength: 16000 },
          capabilityProfileRef: { type: 'string', minLength: 1, maxLength: 128 },
          targetSessionId: { type: 'string', minLength: 1, maxLength: 128 },
          useGoal: { type: 'boolean' },
          goalText: { type: 'string', minLength: 1, maxLength: 4000 },
          setFocus: { type: 'boolean' },
          dependsOn: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_FOLLOW_UP_DEPENDS_ON,
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: ['work', 'follow_up'] },
                sessionId: { type: 'string', minLength: 1, maxLength: 128 },
                followUpId: { type: 'string', minLength: 1, maxLength: 128 },
                expectedRequirementVersion: { type: 'integer', minimum: 1, maximum: 1000000 },
                expectedStageVersion: { type: 'integer', minimum: 1, maximum: 1000000 },
                expectedVersion: { type: 'integer', minimum: 1, maximum: 1000000 },
              },
              required: ['kind'],
              additionalProperties: false,
            },
          },
          review: {
            type: 'object',
            properties: {
              reviewerProfileRef: { type: 'string', minLength: 1, maxLength: 128 },
              criteria: { type: 'string', minLength: 1, maxLength: MAX_REVIEW_CRITERIA_CHARS },
              maxReworkRounds: { type: 'integer', minimum: 0, maximum: 5 },
              useGoal: { type: 'boolean' },
            },
            required: ['reviewerProfileRef', 'criteria'],
            additionalProperties: false,
          },
        },
        required: ['title', 'dependsOn'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments: validateCreate,
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "follow_up_create" aborted.');
        }
        const validated = validateCreate(rawParams);
        const result = await runToolCall(() => coordinator.createFollowUp(validated));
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
          details: {
            followUpId: result.followUpId,
            version: result.version,
            status: result.status,
          },
        };
      },
    },
  };

  const followUpUpdateTool: HostToolRegistration = {
    observableArgs: [
      'followUpId',
      'expectedVersion',
      'expectedTargetSessionId',
      'rebindDependencies',
    ],
    tool: {
      name: 'follow_up_update',
      label: 'Update Follow-Up Commitment In Place',
      description:
        'Update a waiting, ready, or blocked follow-up commitment in place (preserving followUpId, incrementing version) with expectedVersion protection. Never cancel-and-recreate.',
      parameters: {
        type: 'object',
        properties: {
          followUpId: { type: 'string', minLength: 1, maxLength: 128 },
          expectedVersion: { type: 'integer', minimum: 1, maximum: 1000000 },
          expectedTargetSessionId: { type: 'string', minLength: 1, maxLength: 128 },
          title: { type: 'string', minLength: 1, maxLength: 120 },
          taskBrief: { type: 'string', minLength: 1, maxLength: 16000 },
          capabilityProfileRef: { type: 'string', minLength: 1, maxLength: 128 },
          rebindDependencies: { type: 'boolean' },
          dependsOn: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_FOLLOW_UP_DEPENDS_ON,
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: ['work', 'follow_up'] },
                sessionId: { type: 'string', minLength: 1, maxLength: 128 },
                followUpId: { type: 'string', minLength: 1, maxLength: 128 },
                expectedRequirementVersion: { type: 'integer', minimum: 1, maximum: 1000000 },
                expectedStageVersion: { type: 'integer', minimum: 1, maximum: 1000000 },
                expectedVersion: { type: 'integer', minimum: 1, maximum: 1000000 },
              },
              required: ['kind'],
              additionalProperties: false,
            },
          },
          review: {
            type: 'object',
            properties: {
              reviewerProfileRef: { type: 'string', minLength: 1, maxLength: 128 },
              criteria: { type: 'string', minLength: 1, maxLength: MAX_REVIEW_CRITERIA_CHARS },
              maxReworkRounds: { type: 'integer', minimum: 0, maximum: 5 },
              useGoal: { type: 'boolean' },
            },
            additionalProperties: false,
          },
          useGoal: { type: 'boolean' },
          goalText: { type: 'string', minLength: 1, maxLength: 4000 },
        },
        required: ['followUpId'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments: validateUpdate,
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "follow_up_update" aborted.');
        }
        const validated = validateUpdate(rawParams);
        const result = await runToolCall(() => coordinator.updateFollowUp(validated));
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
          details: {
            followUpId: result.followUpId,
            version: result.version,
            status: result.status,
          },
        };
      },
    },
  };

  const followUpCancelTool: HostToolRegistration = {
    observableArgs: ['followUpId', 'expectedVersion'],
    tool: {
      name: 'follow_up_cancel',
      label: 'Cancel Follow-Up Commitment',
      description:
        'Permanently cancel a follow-up commitment (with optional expectedVersion guard) and mark downstream dependents blocked rather than waiting forever.',
      parameters: {
        type: 'object',
        properties: {
          followUpId: { type: 'string', minLength: 1, maxLength: 128 },
          expectedVersion: { type: 'integer', minimum: 1, maximum: 1000000 },
          reason: { type: 'string', minLength: 1, maxLength: 1000 },
        },
        required: ['followUpId'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments: validateCancel,
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "follow_up_cancel" aborted.');
        }
        const validated = validateCancel(rawParams);
        const result = await runToolCall(() => coordinator.cancelFollowUp(validated));
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
          details: {
            followUpId: result.followUpId,
            version: result.version,
            status: result.status,
          },
        };
      },
    },
  };

  const followUpListTool: HostToolRegistration = {
    observableArgs: ['status', 'includeTerminal', 'limit'],
    tool: {
      name: 'follow_up_list',
      label: 'List Follow-Up Commitments',
      description:
        'Read-only inspection of registered follow-up commitments, live dependency satisfaction statuses, review state, and any blocking reasons.',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: [
              'waiting',
              'ready',
              'dispatched',
              'reviewing',
              'rework_dispatched',
              'completed',
              'blocked',
              'cancelled',
            ],
          },
          includeTerminal: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments: validateList,
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "follow_up_list" aborted.');
        }
        const validated = validateList(rawParams);
        const result = await runToolCall(() => coordinator.listFollowUps(validated));
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
          details: { total: result.total },
        };
      },
    },
  };

  return [followUpCreateTool, followUpUpdateTool, followUpCancelTool, followUpListTool];
}

export function createSubmitReviewVerdictTool(params: {
  readonly followUpId: string;
  readonly reviewerSessionId: string;
  readonly expectedCandidateId: string;
  readonly expectedCandidateFingerprint: string;
  readonly toolContext: RuntimeToolContext;
  readonly onRecordVerdict: (verdict: {
    readonly followUpId: string;
    readonly reviewerSessionId: string;
    readonly activeRun: RuntimeActiveRunSnapshot;
    readonly candidateId: string;
    readonly candidateFingerprint: string;
    readonly verdict: SecretaryFollowUpReviewVerdict;
    readonly summary: string;
    readonly issues?: readonly string[];
  }) => Promise<{ readonly accepted: true; readonly verdict: SecretaryFollowUpReviewVerdict }>;
  readonly getSecretValues?: () => Iterable<string>;
}): HostToolRegistration {
  const allowed = new Set(['verdict', 'summary', 'issues', 'candidateRef']);
  const validateArgs = (raw: unknown) => {
    const obj = assertAllowedKeys(raw, allowed, 'submit_review_verdict');
    const verdictRaw = readRequiredText(obj, 'verdict', 'submit_review_verdict', 32);
    if (verdictRaw !== 'pass' && verdictRaw !== 'revise' && verdictRaw !== 'blocked') {
      throw new Error(
        `Invalid submit_review_verdict arguments: "verdict" must be "pass", "revise", or "blocked".`
      );
    }
    const summary = readRequiredText(
      obj,
      'summary',
      'submit_review_verdict',
      MAX_REVIEW_SUMMARY_CHARS
    );
    const candidateRef = readOptionalText(obj, 'candidateRef', 'submit_review_verdict', 256);
    let issues: string[] | undefined;
    if (obj.issues !== undefined) {
      if (!Array.isArray(obj.issues) || obj.issues.length > MAX_REVIEW_ISSUES) {
        throw new Error(
          `Invalid submit_review_verdict arguments: "issues" must be an array of at most ${MAX_REVIEW_ISSUES} strings.`
        );
      }
      issues = obj.issues.map((item) => {
        if (typeof item !== 'string' || item.includes('\0') || item.trim().length === 0) {
          throw new Error(
            'Invalid submit_review_verdict arguments: each item in "issues" must be a non-empty string.'
          );
        }
        const trimmed = item.trim();
        if (trimmed.length > MAX_REVIEW_ISSUE_CHARS) {
          throw new Error(
            `Invalid submit_review_verdict arguments: issue exceeds ${MAX_REVIEW_ISSUE_CHARS} chars.`
          );
        }
        return trimmed;
      });
    }
    return {
      verdict: verdictRaw as SecretaryFollowUpReviewVerdict,
      summary,
      ...(issues !== undefined ? { issues } : {}),
      ...(candidateRef !== undefined ? { candidateRef } : {}),
    };
  };

  return {
    observableArgs: ['verdict', 'candidateRef'],
    tool: {
      name: 'submit_review_verdict',
      label: 'Submit Independent Review Verdict',
      description:
        'Record the structured review verdict ("pass", "revise", or "blocked") bound to the exact candidateRef under review.',
      parameters: {
        type: 'object',
        properties: {
          verdict: { type: 'string', enum: ['pass', 'revise', 'blocked'] },
          summary: { type: 'string', minLength: 1, maxLength: MAX_REVIEW_SUMMARY_CHARS },
          issues: {
            type: 'array',
            maxItems: MAX_REVIEW_ISSUES,
            items: { type: 'string', minLength: 1, maxLength: MAX_REVIEW_ISSUE_CHARS },
          },
          candidateRef: { type: 'string', minLength: 1, maxLength: 256 },
        },
        required: ['verdict', 'summary'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments: validateArgs,
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "submit_review_verdict" aborted.');
        }
        const validated = validateArgs(rawParams);
        if (
          validated.candidateRef !== undefined &&
          validated.candidateRef !== params.expectedCandidateId
        ) {
          throw new SecretaryError(
            'STALE_REFERENCE',
            `[STALE_REFERENCE] candidateRef "${validated.candidateRef}" does not match expected candidate "${params.expectedCandidateId}".`
          );
        }
        const activeRun = params.toolContext.getActiveRun();
        if (!activeRun) {
          throw new SecretaryError(
            'REVIEW_CONFLICT',
            '[REVIEW_CONFLICT] submit_review_verdict requires an active review run.'
          );
        }
        const secretSource =
          params.getSecretValues ??
          (params.toolContext.credentials
            ? () => params.toolContext.credentials?.getSecretValues() ?? []
            : undefined);
        const scrubbedSummary = scrubTextWithSecrets(validated.summary, secretSource);
        const scrubbedIssues = validated.issues?.map((i) => scrubTextWithSecrets(i, secretSource));

        const res = await runToolCall(() =>
          params.onRecordVerdict({
            followUpId: params.followUpId,
            reviewerSessionId: params.reviewerSessionId,
            activeRun,
            candidateId: params.expectedCandidateId,
            candidateFingerprint: params.expectedCandidateFingerprint,
            verdict: validated.verdict,
            summary: scrubbedSummary,
            ...(scrubbedIssues !== undefined ? { issues: scrubbedIssues } : {}),
          })
        );
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }],
          details: { verdict: res.verdict, candidateId: params.expectedCandidateId },
        };
      },
    },
  };
}
