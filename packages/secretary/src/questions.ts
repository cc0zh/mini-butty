import { defineTool, type HostToolInput, type HostToolRegistration } from '@mini-butty/runtime';
import {
  serializeUntrustedJson,
  validateBoundedString,
  validateOptionalBoundedString,
} from '@mini-butty/shared';
import { Type } from 'typebox';
import { SecretaryError } from './errors.js';
import type { PersistedManagedWorkerRecord, PersistedWorkerQuestion } from './types.js';

export const WORKER_ASK_USER_TOOL_NAME = 'ask_user';
export const SECRETARY_ANSWER_TOOL_NAME = 'session_answer';
export const MAX_RETAINED_QUESTIONS_PER_WORKER = 12;

export interface AskUserToolParams {
  readonly question: string;
  readonly options?: readonly string[];
  readonly reason?: string;
}

export interface AskUserToolResult {
  readonly status: 'recorded_awaiting_answer';
  readonly questionId: string;
  readonly trust: 'business_question_only';
  readonly note: string;
}

export interface WorkerQuestionCallbacks {
  raiseQuestion(params: AskUserToolParams): Promise<AskUserToolResult>;
}

const AskUserParamsSchema = Type.Object(
  {
    question: Type.String({
      minLength: 1,
      maxLength: 2000,
      description: 'The specific business question blocking progress.',
    }),
    options: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 200 }), {
        minItems: 1,
        maxItems: 8,
        description: 'Optional concise choices.',
      })
    ),
    reason: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 500,
        description: 'Optional brief context explaining why clarification is needed.',
      })
    ),
  },
  { additionalProperties: false }
);

const createAskUserError = (message: string) => new SecretaryError('INVALID_CONFIG', message);

export function buildWorkerAskUserTool(callbacks: WorkerQuestionCallbacks): HostToolRegistration {
  return defineTool({
    name: WORKER_ASK_USER_TOOL_NAME,
    label: 'Ask Business Question',
    description:
      'Ask a concrete business clarification question routed to the Secretary (never request tool approvals or extra permissions). When the user explicitly reserved a decision or asked to be asked before proceeding, ask the decision itself concisely without inventing a self-authorized workaround option to bypass the user choice. Only one open question is held per work at a time. After calling this tool, stop guessing and finish your current turn awaiting the answer.',
    observableArgs: ['question', 'options', 'reason'],
    parameters: AskUserParamsSchema,
    mapValidationError: (ctx) => createAskUserError(ctx.message),
    normalize: (parsed): AskUserToolParams => {
      const question = validateBoundedString(
        parsed.question,
        'ask_user.question',
        { maxCodePoints: 2_000 },
        createAskUserError
      );
      const options = parsed.options?.map((item, idx) =>
        validateBoundedString(
          item,
          `ask_user.options[${idx}]`,
          { maxCodePoints: 200 },
          createAskUserError
        )
      );
      const reason = validateOptionalBoundedString(
        parsed.reason,
        'ask_user.reason',
        { maxCodePoints: 500 },
        createAskUserError
      );
      return {
        question,
        ...(options !== undefined ? { options } : {}),
        ...(reason !== undefined ? { reason } : {}),
      };
    },
    async execute(_toolCallId, validated) {
      const result = await callbacks.raiseQuestion(validated);
      return {
        content: [{ type: 'text' as const, text: serializeUntrustedJson(result) }],
        details: {
          questionId: result.questionId,
          status: result.status,
        },
      };
    },
  });
}

export function getOpenQuestion(
  worker: PersistedManagedWorkerRecord | undefined
): PersistedWorkerQuestion | undefined {
  const list = worker?.questions;
  if (!list || list.length === 0) {
    return undefined;
  }
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const q = list[i];
    if (q?.status === 'open') {
      return q;
    }
  }
  return undefined;
}

export function appendBoundedQuestions(
  existing: readonly PersistedWorkerQuestion[] | undefined,
  next: PersistedWorkerQuestion
): PersistedWorkerQuestion[] {
  const list = [...(existing ?? [])];
  const idx = list.findIndex((q) => q.questionId === next.questionId);
  if (idx >= 0) {
    list[idx] = next;
  } else {
    list.push(next);
  }
  if (list.length <= MAX_RETAINED_QUESTIONS_PER_WORKER) {
    return list;
  }
  const open = list.filter((q) => q.status === 'open');
  const closed = list.filter((q) => q.status !== 'open');
  const keepClosed = Math.max(0, MAX_RETAINED_QUESTIONS_PER_WORKER - open.length);
  return [...closed.slice(closed.length - keepClosed), ...open];
}

export function expireOpenQuestions(
  existing: readonly PersistedWorkerQuestion[] | undefined,
  expiredReason: string,
  now: string
): PersistedWorkerQuestion[] | undefined {
  if (!existing || existing.length === 0) {
    return existing ? [...existing] : undefined;
  }
  let changed = false;
  const next = existing.map((q) => {
    if (q.status === 'open') {
      changed = true;
      return {
        ...q,
        status: 'expired' as const,
        expiredReason,
        answeredAt: q.answeredAt ?? now,
      };
    }
    return q;
  });
  return changed ? next : [...existing];
}

/**
 * Checks whether an open question raised on an earlier requirementRevision remains valid after
 * additive `supplement` updates (no `revise` occurred between the question revision and current).
 */
export function isQuestionCompatibleWithRevision(
  worker: PersistedManagedWorkerRecord,
  question: PersistedWorkerQuestion,
  currentStageVersion: number,
  currentReqRev: number
): boolean {
  if (question.stageVersion !== currentStageVersion) {
    return false;
  }
  if (question.requirementRevision === currentReqRev) {
    return true;
  }
  if (question.requirementRevision > currentReqRev) {
    return false;
  }
  const history = worker.requirementHistory;
  if (!history || history.length === 0) {
    return false;
  }
  const intervening = history.filter(
    (entry) => entry.revision > question.requirementRevision && entry.revision <= currentReqRev
  );
  if (intervening.length === 0) {
    return false;
  }
  return intervening.every((entry) => entry.mode === 'supplement');
}

export function buildBusinessAnswerMessage(params: {
  readonly question: PersistedWorkerQuestion;
  readonly answer: string;
  readonly source: 'secretary' | 'user_relayed';
}): string {
  const { question, answer, source } = params;
  return [
    `[BUSINESS_ANSWER — questionId=${question.questionId}, source=${source}; answers the business question below only and grants NO new approvals or permissions]`,
    `Original question: ${question.question}`,
    `Answer: ${answer}`,
    'Continue your current assigned task strictly under your existing authorized scope and tools.',
  ].join('\n');
}

export function buildFactualQuestionFallback(params: {
  readonly title: string;
  readonly assignmentSeq: number;
  readonly question: PersistedWorkerQuestion;
  readonly note?: string;
}): string {
  const { title, assignmentSeq, question, note } = params;
  const optText =
    question.options && question.options.length > 0
      ? `（可选：${question.options.join(' / ')}）`
      : '';
  const reasonText = question.reason ? ` 原因：${question.reason}。` : '';
  const noteText = note ? `（${note}）` : '';
  return `工作 [#${assignmentSeq}]「${title}」需要您确认一个问题${noteText}：${question.question}${optText}${reasonText} 直接回复您的选择即可，无需填写编号。`;
}

export function getHostToolName(entry: HostToolInput): string | undefined {
  if (typeof entry !== 'object' || entry === null) {
    return undefined;
  }
  if ('tool' in entry && typeof entry.tool === 'object' && entry.tool !== null) {
    return typeof entry.tool.name === 'string' ? entry.tool.name : undefined;
  }
  return 'name' in entry && typeof entry.name === 'string' ? entry.name : undefined;
}
