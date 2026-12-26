import type {
  HostToolDefinition,
  HostToolRegistration,
  TransientContextItem,
} from '@mini-butty/engine';
import type { RuntimeActiveRunSnapshot, RuntimeToolContext } from '@mini-butty/runtime';
import { SecretaryError } from './errors.js';
import { getWorkerLifecycleStatus, getWorkerRequirementVersion } from './requirements.js';
import { isPlainObject } from './storage.js';
import type {
  AnswerQuestionOptions,
  AnswerQuestionResult,
  ListPendingQuestionsOptions,
  PersistedQuestionRecord,
  SecretaryQuestionRoutingConfig,
  SecretaryQuestionStatus,
  SecretaryQuestionSummary,
  SecretaryStoreFile,
} from './types.js';

export const PENDING_QUESTIONS_CONTEXT_LABEL = 'secretary-pending-questions';
export const MAX_PENDING_QUESTIONS_INDEX_ITEMS = 12;
export const MAX_PENDING_QUESTIONS_INDEX_CHARS = 3_000;
export const MAX_QUESTION_TEXT_LENGTH = 4_000;
export const MAX_QUESTION_CONTEXT_LENGTH = 2_000;
export const MAX_QUESTION_OPTIONS = 8;
export const MAX_QUESTION_OPTION_LENGTH = 200;
export const MAX_ANSWER_TEXT_LENGTH = 8_000;

export interface ResolvedQuestionRoutingConfig {
  readonly enabled: boolean;
  readonly enableForWorkers: boolean;
}

const ALLOWED_ROUTING_KEYS = new Set(['enabled', 'enableForWorkers']);

export function resolveQuestionRoutingConfig(
  raw: boolean | SecretaryQuestionRoutingConfig | undefined
): ResolvedQuestionRoutingConfig {
  if (raw === undefined || raw === false) {
    return { enabled: false, enableForWorkers: true };
  }
  if (raw === true) {
    return { enabled: true, enableForWorkers: true };
  }
  if (!isPlainObject(raw)) {
    throw new SecretaryError(
      'INVALID_CONFIG',
      'questionRouting must be a boolean or a plain configuration object.'
    );
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_ROUTING_KEYS.has(key)) {
      throw new SecretaryError(
        'INVALID_CONFIG',
        `Unknown questionRouting option "${key}". Allowed keys: enabled, enableForWorkers.`
      );
    }
  }
  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== 'boolean') {
    throw new SecretaryError('INVALID_CONFIG', 'questionRouting.enabled must be a boolean.');
  }
  const enableForWorkers = raw.enableForWorkers === undefined ? true : raw.enableForWorkers;
  if (typeof enableForWorkers !== 'boolean') {
    throw new SecretaryError(
      'INVALID_CONFIG',
      'questionRouting.enableForWorkers must be a boolean.'
    );
  }
  return { enabled, enableForWorkers };
}

export function scrubTextWithSecrets(
  text: string,
  getSecretValues?: () => Iterable<string>
): string {
  if (!getSecretValues) {
    return text;
  }
  let out = text;
  for (const secret of getSecretValues()) {
    if (typeof secret === 'string' && secret.length >= 3 && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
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
  allowed: ReadonlySet<string>,
  toolName: string
): Record<string, unknown> {
  if (!isPlainRecord(raw)) {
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

function readOptionalOptionsList(
  obj: Record<string, unknown>,
  toolName: string
): readonly string[] | undefined {
  const raw = obj.options;
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw) || raw.length > MAX_QUESTION_OPTIONS) {
    throw new Error(
      `Invalid ${toolName} arguments: "options" must be an array of at most ${MAX_QUESTION_OPTIONS} strings.`
    );
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.includes('\0') || item.trim().length === 0) {
      throw new Error(
        `Invalid ${toolName} arguments: each entry in "options" must be a non-empty string.`
      );
    }
    const trimmed = item.trim();
    if (trimmed.length > MAX_QUESTION_OPTION_LENGTH) {
      throw new Error(
        `Invalid ${toolName} arguments: option exceeds maximum length of ${MAX_QUESTION_OPTION_LENGTH}.`
      );
    }
    out.push(trimmed);
  }
  return out;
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

export interface AskUserRecordWorkerParams {
  readonly workerSessionId: string;
  readonly toolCallId: string;
  readonly activeRun: RuntimeActiveRunSnapshot;
  readonly question: string;
  readonly context?: string;
  readonly options?: readonly string[];
}

export interface AskUserRecordSecretaryParams {
  readonly toolCallId: string;
  readonly activeRun: RuntimeActiveRunSnapshot;
  readonly question: string;
  readonly context?: string;
  readonly options?: readonly string[];
  readonly relatedQuestionId?: string;
}

export interface AskUserToolResult {
  readonly recorded: true;
  readonly questionId: string;
  readonly status: SecretaryQuestionStatus;
  readonly routedTo: 'secretary' | 'user';
  readonly linkedWorkerQuestionId?: string;
  readonly instruction: string;
}

export interface QuestionToolCoordinator {
  recordWorkerQuestion(params: AskUserRecordWorkerParams): Promise<AskUserToolResult>;
  recordSecretaryQuestion(params: AskUserRecordSecretaryParams): Promise<AskUserToolResult>;
  answerQuestionFromTool(
    options: AnswerQuestionOptions & { readonly activeRun?: RuntimeActiveRunSnapshot }
  ): Promise<AnswerQuestionResult>;
  listQuestionsFromTool(
    options: ListPendingQuestionsOptions & { readonly limit?: number }
  ): Promise<{
    readonly total: number;
    readonly items: readonly SecretaryQuestionSummary[];
  }>;
  silenceCurrentTurn(params: {
    readonly reason: string;
    readonly activeRun?: RuntimeActiveRunSnapshot;
  }): Promise<{
    readonly silenced: true;
    readonly executionId: string;
    readonly reason: string;
  }>;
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

export function createSharedAskUserTool(params: {
  readonly role: 'worker' | 'secretary';
  readonly workerSessionId?: string;
  readonly toolContext: RuntimeToolContext;
  readonly coordinator: QuestionToolCoordinator;
  readonly getSecretValues?: () => Iterable<string>;
}): HostToolRegistration {
  const { role, workerSessionId, toolContext, coordinator, getSecretValues } = params;

  const allowedKeys =
    role === 'secretary'
      ? new Set(['question', 'context', 'options', 'relatedQuestionId'])
      : new Set(['question', 'context', 'options']);

  const validateArgs = (rawArgs: unknown) => {
    const obj = assertAllowedKeys(rawArgs, allowedKeys, 'ask_user');
    const question = readRequiredText(obj, 'question', 'ask_user', MAX_QUESTION_TEXT_LENGTH);
    const context = readOptionalText(obj, 'context', 'ask_user', MAX_QUESTION_CONTEXT_LENGTH);
    const options = readOptionalOptionsList(obj, 'ask_user');
    const relatedQuestionId =
      role === 'secretary'
        ? readOptionalText(obj, 'relatedQuestionId', 'ask_user', 256)
        : undefined;
    return {
      question,
      ...(context !== undefined ? { context } : {}),
      ...(options !== undefined ? { options } : {}),
      ...(relatedQuestionId !== undefined ? { relatedQuestionId } : {}),
    };
  };

  const properties: Record<string, unknown> = {
    question: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_QUESTION_TEXT_LENGTH,
      description: 'Concise business question that blocks proceeding without an answer.',
    },
    context: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_QUESTION_CONTEXT_LENGTH,
      description: 'Optional concise context explaining why this decision is needed.',
    },
    options: {
      type: 'array',
      maxItems: MAX_QUESTION_OPTIONS,
      items: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_QUESTION_OPTION_LENGTH,
      },
      description: 'Optional suggested choices (up to 8).',
    },
  };

  if (role === 'secretary') {
    properties.relatedQuestionId = {
      type: 'string',
      minLength: 1,
      maxLength: 256,
      description:
        'Optional pending worker questionId when escalating a worker question to the user.',
    };
  }

  return {
    tool: {
      name: 'ask_user',
      label: 'Ask User',
      description:
        role === 'worker'
          ? 'Submit a blocking business question asynchronously and stop the turn so the Secretary/user can answer before resuming. Never use for permission approvals.'
          : 'Ask the user a business question asynchronously (directly or by escalating a worker question via relatedQuestionId) and stop calling further action tools to await the answer.',
      parameters: {
        type: 'object',
        properties,
        required: ['question'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateArgs(rawArgs);
      },
      async execute(toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "ask_user" aborted.');
        }
        const validated = validateArgs(rawParams);
        const activeRun = toolContext.getActiveRun();
        if (!activeRun) {
          throw new SecretaryError('DISPATCH_FAILED', 'ask_user requires an active host run.');
        }

        const secretSource =
          getSecretValues ??
          (toolContext.credentials
            ? () => toolContext.credentials?.getSecretValues() ?? []
            : undefined);

        const scrubbedQuestion = scrubTextWithSecrets(validated.question, secretSource);
        if (scrubbedQuestion.trim().length === 0) {
          throw new Error('Invalid ask_user arguments: question became empty after sanitization.');
        }
        const scrubbedContext =
          validated.context !== undefined
            ? scrubTextWithSecrets(validated.context, secretSource)
            : undefined;
        const scrubbedOptions = validated.options?.map((opt) =>
          scrubTextWithSecrets(opt, secretSource)
        );

        if (role === 'worker') {
          if (!workerSessionId) {
            throw new SecretaryError('INVALID_IDENTITY', 'Worker sessionId missing for ask_user.');
          }
          // Synchronously claim single-question wait slot for this worker run before persisting.
          const waitRes = toolContext.requestExternalWait({
            toolCallId,
            reason: scrubbedQuestion,
            singlePerRun: true,
          });
          if (!waitRes.accepted) {
            throw new SecretaryError(
              'QUESTION_CONFLICT',
              `Cannot call ask_user multiple times or outside an active worker run (${waitRes.reason ?? 'rejected'}). Wait for the pending answer.`
            );
          }

          const result = await runCoordinatorCall(() =>
            coordinator.recordWorkerQuestion({
              workerSessionId,
              toolCallId,
              activeRun,
              question: scrubbedQuestion,
              ...(scrubbedContext !== undefined && scrubbedContext.trim().length > 0
                ? { context: scrubbedContext }
                : {}),
              ...(scrubbedOptions !== undefined ? { options: scrubbedOptions } : {}),
            })
          );

          return {
            content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
            details: {
              questionId: result.questionId,
              status: result.status,
              routedTo: result.routedTo,
            },
          };
        }

        const result = await runCoordinatorCall(() =>
          coordinator.recordSecretaryQuestion({
            toolCallId,
            activeRun,
            question: scrubbedQuestion,
            ...(scrubbedContext !== undefined && scrubbedContext.trim().length > 0
              ? { context: scrubbedContext }
              : {}),
            ...(scrubbedOptions !== undefined ? { options: scrubbedOptions } : {}),
            ...(validated.relatedQuestionId !== undefined
              ? { relatedQuestionId: validated.relatedQuestionId }
              : {}),
          })
        );

        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
          details: {
            questionId: result.questionId,
            status: result.status,
            routedTo: result.routedTo,
            ...(result.linkedWorkerQuestionId !== undefined
              ? { linkedWorkerQuestionId: result.linkedWorkerQuestionId }
              : {}),
          },
        };
      },
    },
  };
}

export function createSessionAnswerTool(params: {
  readonly toolContext: RuntimeToolContext;
  readonly coordinator: QuestionToolCoordinator;
}): HostToolRegistration {
  const allowed = new Set([
    'questionId',
    'answer',
    'expectedSessionId',
    'expectedRequirementVersion',
    'expectedStageVersion',
  ]);
  const validateArgs = (rawArgs: unknown) => {
    const obj = assertAllowedKeys(rawArgs, allowed, 'session_answer');
    const questionId = readRequiredText(obj, 'questionId', 'session_answer', 256);
    const answer = readRequiredText(obj, 'answer', 'session_answer', MAX_ANSWER_TEXT_LENGTH);
    const expectedSessionId = readOptionalText(obj, 'expectedSessionId', 'session_answer', 128);
    const expectedRequirementVersion = readOptionalBoundedInt(
      obj,
      'expectedRequirementVersion',
      'session_answer',
      1,
      1_000_000
    );
    const expectedStageVersion = readOptionalBoundedInt(
      obj,
      'expectedStageVersion',
      'session_answer',
      1,
      1_000_000
    );
    return {
      questionId,
      answer,
      ...(expectedSessionId !== undefined ? { expectedSessionId } : {}),
      ...(expectedRequirementVersion !== undefined ? { expectedRequirementVersion } : {}),
      ...(expectedStageVersion !== undefined ? { expectedStageVersion } : {}),
    };
  };

  return {
    observableArgs: [
      'questionId',
      'expectedSessionId',
      'expectedRequirementVersion',
      'expectedStageVersion',
    ],
    tool: {
      name: 'session_answer',
      label: 'Answer Pending Business Question',
      description:
        'Deliver a verified answer to a pending business question (by exact questionId), consuming the question once and resuming the target worker session once when active and version-valid. Never grants tool permissions.',
      parameters: {
        type: 'object',
        properties: {
          questionId: {
            type: 'string',
            minLength: 1,
            maxLength: 256,
            description:
              'Exact pending questionId from [secretary-pending-questions] or list_questions.',
          },
          answer: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_ANSWER_TEXT_LENGTH,
            description: 'Concise factual/business answer to deliver.',
          },
          expectedSessionId: {
            type: 'string',
            minLength: 1,
            maxLength: 128,
            description: 'Optional expected target sessionId guard.',
          },
          expectedRequirementVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1_000_000,
            description: 'Optional expected requirementVersion guard.',
          },
          expectedStageVersion: {
            type: 'integer',
            minimum: 1,
            maximum: 1_000_000,
            description: 'Optional expected stageVersion guard.',
          },
        },
        required: ['questionId', 'answer'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "session_answer" aborted.');
        }
        const validated = validateArgs(rawParams);
        const activeRun = params.toolContext.getActiveRun();
        const result = await runCoordinatorCall(() =>
          params.coordinator.answerQuestionFromTool({
            ...validated,
            ...(activeRun !== undefined ? { activeRun } : {}),
          })
        );
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
          details: {
            questionId: result.questionId,
            targetSessionId: result.targetSessionId,
            dispatched: result.dispatched,
            deferredWhilePaused: result.deferredWhilePaused,
          },
        };
      },
    },
  };
}

export function createListQuestionsTool(params: {
  readonly coordinator: QuestionToolCoordinator;
}): HostToolRegistration {
  const allowed = new Set(['status', 'sessionId', 'includeResolved', 'limit']);
  const validStatuses = new Set<SecretaryQuestionStatus>([
    'pending_secretary',
    'escalated_to_user',
    'pending_user',
    'answered',
    'superseded',
    'cancelled',
  ]);
  const validateArgs = (rawArgs: unknown) => {
    const obj = assertAllowedKeys(rawArgs, allowed, 'list_questions');
    const statusRaw = readOptionalText(obj, 'status', 'list_questions', 64);
    if (statusRaw !== undefined && !validStatuses.has(statusRaw as SecretaryQuestionStatus)) {
      throw new Error(`Invalid list_questions arguments: unsupported status "${statusRaw}".`);
    }
    const sessionId = readOptionalText(obj, 'sessionId', 'list_questions', 128);
    const includeResolved = obj.includeResolved;
    if (includeResolved !== undefined && typeof includeResolved !== 'boolean') {
      throw new Error('Invalid list_questions arguments: "includeResolved" must be a boolean.');
    }
    const limit = readOptionalBoundedInt(obj, 'limit', 'list_questions', 1, 50);
    return {
      ...(statusRaw !== undefined ? { status: statusRaw as SecretaryQuestionStatus } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(includeResolved !== undefined ? { includeResolved } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
  };

  return {
    observableArgs: ['status', 'sessionId', 'includeResolved', 'limit'],
    tool: {
      name: 'list_questions',
      label: 'List Pending Business Questions',
      description:
        'Read-only query of pending and recent business questions across managed works without altering focus or waking unloaded workers.',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: [
              'pending_secretary',
              'escalated_to_user',
              'pending_user',
              'answered',
              'superseded',
              'cancelled',
            ],
          },
          sessionId: { type: 'string', minLength: 1, maxLength: 128 },
          includeResolved: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "list_questions" aborted.');
        }
        const validated = validateArgs(rawParams);
        const result = await runCoordinatorCall(() =>
          params.coordinator.listQuestionsFromTool(validated)
        );
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
          details: { total: result.total },
        };
      },
    },
  };
}

export function createSilenceTurnTool(params: {
  readonly toolContext: RuntimeToolContext;
  readonly coordinator: QuestionToolCoordinator;
}): HostToolRegistration {
  const allowed = new Set(['reason']);
  const validateArgs = (rawArgs: unknown) => {
    const obj = assertAllowedKeys(rawArgs, allowed, 'silence_turn');
    const reason = readRequiredText(obj, 'reason', 'silence_turn', 1000);
    return { reason };
  };

  return {
    observableArgs: ['reason'],
    tool: {
      name: 'silence_turn',
      label: 'Silence Background Turn',
      description:
        'Allowed ONLY in host_background turns when nothing needs to disturb the user (for example after directly answering a worker via session_answer or when feedback was superseded). Suppresses user-visible output for this executionId without dropping pending questions or deliveries.',
      parameters: {
        type: 'object',
        properties: {
          reason: {
            type: 'string',
            minLength: 1,
            maxLength: 1000,
            description: 'Concise reason why user notification is unnecessary for this turn.',
          },
        },
        required: ['reason'],
        additionalProperties: false,
      } as unknown as HostToolDefinition['parameters'],
      prepareArguments(rawArgs: unknown) {
        return validateArgs(rawArgs);
      },
      async execute(_toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "silence_turn" aborted.');
        }
        const validated = validateArgs(rawParams);
        const activeRun = params.toolContext.getActiveRun();
        const result = await runCoordinatorCall(() =>
          params.coordinator.silenceCurrentTurn({
            reason: validated.reason,
            ...(activeRun !== undefined ? { activeRun } : {}),
          })
        );
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
          details: { silenced: result.silenced, executionId: result.executionId },
        };
      },
    },
  };
}

export function evaluateQuestionActionability(
  question: PersistedQuestionRecord,
  store: SecretaryStoreFile
): SecretaryQuestionSummary {
  const targetWorkerId =
    question.askerRole === 'worker' ? question.sourceSessionId : question.targetSessionId;
  const worker = targetWorkerId ? store.workers[targetWorkerId] : undefined;
  const targetLifecycle = worker ? getWorkerLifecycleStatus(worker) : undefined;
  const targetReqVer = worker ? getWorkerRequirementVersion(worker) : undefined;
  const targetStageVer = worker ? worker.currentStageVersion : undefined;

  let isActionable =
    question.status === 'pending_secretary' ||
    question.status === 'escalated_to_user' ||
    question.status === 'pending_user';
  let invalidationHint: string | undefined;

  if (!isActionable) {
    invalidationHint = question.invalidationReason ?? `status=${question.status}`;
  } else if (question.askerRole === 'worker' && !question.stageSettled) {
    isActionable = false;
    invalidationHint = 'asking_stage_still_running';
  } else if (targetWorkerId) {
    if (!worker) {
      isActionable = false;
      invalidationHint = 'worker_missing';
    } else if (targetLifecycle === 'cancelled') {
      isActionable = false;
      invalidationHint = 'work_cancelled';
    } else if (
      question.requirementVersion !== undefined &&
      targetReqVer !== question.requirementVersion
    ) {
      isActionable = false;
      invalidationHint = `stale_requirement (asked v${question.requirementVersion}, live v${targetReqVer})`;
    } else if (question.stageVersion !== undefined && targetStageVer !== question.stageVersion) {
      isActionable = false;
      invalidationHint = `stale_stage (asked v${question.stageVersion}, live v${targetStageVer})`;
    }
  }

  return Object.freeze({
    ...question,
    isActionable,
    ...(targetLifecycle !== undefined ? { targetLifecycleStatus: targetLifecycle } : {}),
    ...(targetReqVer !== undefined ? { targetCurrentRequirementVersion: targetReqVer } : {}),
    ...(targetStageVer !== undefined ? { targetCurrentStageVersion: targetStageVer } : {}),
    ...(invalidationHint !== undefined ? { invalidationHint } : {}),
  });
}

function truncateLine(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/gu, ' ').trim();
  const points = [...cleaned];
  if (points.length <= maxChars) {
    return cleaned;
  }
  return `${points.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

export function buildBoundedPendingQuestionsContext(
  store: SecretaryStoreFile
): TransientContextItem | undefined {
  const openQuestions = (store.questions ?? [])
    .map((q) => evaluateQuestionActionability(q, store))
    .filter((q) => q.isActionable);

  if (openQuestions.length === 0) {
    return undefined;
  }

  const lines: string[] = [
    `Pending business questions (open=${openQuestions.length}; use session_answer(questionId, answer) once unambiguous, or ask user to clarify if multiple works have similar questions):`,
  ];
  let totalChars = lines[0]?.length ?? 0;
  let included = 0;

  for (const q of openQuestions) {
    if (included >= MAX_PENDING_QUESTIONS_INDEX_ITEMS) {
      break;
    }
    const workPart =
      q.assignmentSeq !== undefined
        ? `[#${q.assignmentSeq}] "${truncateLine(q.workTitle ?? '', 36)}" sessionId=${q.targetSessionId ?? q.sourceSessionId} reqVer=v${q.requirementVersion ?? 1} stage=v${q.stageVersion ?? 1}`
        : `direct(secretary)`;
    const optPart =
      q.options && q.options.length > 0 ? ` options=${JSON.stringify(q.options)}` : '';
    const line = `- questionId=${q.questionId} status=${q.status} asker=${q.askerRole} ${workPart} | q="${truncateLine(q.question, 220)}"${optPart}`;
    if (totalChars + line.length + 1 > MAX_PENDING_QUESTIONS_INDEX_CHARS) {
      lines.push('... (more questions; call list_questions)');
      break;
    }
    lines.push(line);
    totalChars += line.length + 1;
    included += 1;
  }

  return {
    label: PENDING_QUESTIONS_CONTEXT_LABEL,
    content: lines.join('\n'),
  };
}
