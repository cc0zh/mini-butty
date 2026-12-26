import { createHash } from 'node:crypto';
import type { EngineRunOutcome } from '@mini-butty/engine';
import { RuntimeError } from './errors.js';
import { isGoalDeclarationToolName } from './goalTools.js';
import type { ContinuationGoalTarget } from './lifecycle.js';
import { isPlainObject } from './storage.js';
import type {
  GoalAutoContinuationConfig,
  GoalAutoContinuationStopReason,
  GoalDeclarationToolName,
  PersistedSessionStatus,
  QueueCancellationReason,
  RuntimeGoalSettlement,
  RuntimeRunOrigin,
  RuntimeSessionPhase,
  SessionGoal,
} from './types.js';

export const DEFAULT_MAX_CONSECUTIVE_AUTO_CONTINUATION_RUNS = 25;
export const DEFAULT_MAX_TOOL_CALLS_PER_AUTO_RUN = 25;
export const NO_PROGRESS_CORRECTION_THRESHOLD = 2;
export const NO_PROGRESS_STOP_THRESHOLD = 3;
export const NO_PROGRESS_CORRECTION_LABEL = 'goal-no-progress-guidance';
export const NO_PROGRESS_CORRECTION_CONTENT =
  'Previous 2 automatic continuation runs showed no observable progress. Change your approach to make concrete progress toward the active goal. If genuinely blocked or waiting on external input, state the blocker clearly (or declare it if a declaration tool is available) — never claim completion without actual progress.';

const ALLOWED_AUTO_CONTINUATION_KEYS = new Set([
  'enabled',
  'maxConsecutiveRuns',
  'maxToolCallsPerRun',
]);

export interface ResolvedGoalAutoContinuationConfig {
  readonly enabled: boolean;
  readonly maxConsecutiveRuns: number;
  readonly maxToolCallsPerRun: number;
}

/**
 * Validates and resolves `RuntimeHostSessionOptions.goalAutoContinuation`.
 * Default is disabled (`false`). Enabling requires `goalDeclarationTools` to include
 * `'goal_complete'` and never auto-grants tools or expands `allowedTools`.
 */
export function resolveGoalAutoContinuationConfig(
  raw: boolean | GoalAutoContinuationConfig | undefined,
  enabledDeclarationTools: ReadonlySet<GoalDeclarationToolName>
): ResolvedGoalAutoContinuationConfig {
  if (raw === undefined || raw === false) {
    return {
      enabled: false,
      maxConsecutiveRuns: DEFAULT_MAX_CONSECUTIVE_AUTO_CONTINUATION_RUNS,
      maxToolCallsPerRun: DEFAULT_MAX_TOOL_CALLS_PER_AUTO_RUN,
    };
  }

  let enabled = false;
  let maxConsecutiveRuns = DEFAULT_MAX_CONSECUTIVE_AUTO_CONTINUATION_RUNS;
  let maxToolCallsPerRun = DEFAULT_MAX_TOOL_CALLS_PER_AUTO_RUN;

  if (raw === true) {
    enabled = true;
  } else {
    if (!isPlainObject(raw)) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        'goalAutoContinuation must be a boolean or a plain configuration object.'
      );
    }
    for (const key of Object.keys(raw)) {
      if (!ALLOWED_AUTO_CONTINUATION_KEYS.has(key)) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          `Unknown goalAutoContinuation option "${key}". Allowed keys: enabled, maxConsecutiveRuns, maxToolCallsPerRun.`
        );
      }
    }
    if (Object.hasOwn(raw, 'enabled')) {
      if (typeof raw.enabled !== 'boolean') {
        throw new RuntimeError(
          'INVALID_CONFIG',
          'Invalid goalAutoContinuation.enabled: expected a boolean.'
        );
      }
      enabled = raw.enabled;
    }
    if (Object.hasOwn(raw, 'maxConsecutiveRuns') && raw.maxConsecutiveRuns !== undefined) {
      if (
        typeof raw.maxConsecutiveRuns !== 'number' ||
        !Number.isSafeInteger(raw.maxConsecutiveRuns) ||
        raw.maxConsecutiveRuns < 1
      ) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          `Invalid goalAutoContinuation.maxConsecutiveRuns "${String(raw.maxConsecutiveRuns)}": expected a positive safe integer >= 1.`
        );
      }
      maxConsecutiveRuns = raw.maxConsecutiveRuns;
    }
    if (Object.hasOwn(raw, 'maxToolCallsPerRun') && raw.maxToolCallsPerRun !== undefined) {
      if (
        typeof raw.maxToolCallsPerRun !== 'number' ||
        !Number.isSafeInteger(raw.maxToolCallsPerRun) ||
        raw.maxToolCallsPerRun < 1
      ) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          `Invalid goalAutoContinuation.maxToolCallsPerRun "${String(raw.maxToolCallsPerRun)}": expected a positive safe integer >= 1.`
        );
      }
      maxToolCallsPerRun = raw.maxToolCallsPerRun;
    }
  }

  if (enabled && !enabledDeclarationTools.has('goal_complete')) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      'goalAutoContinuation requires goalDeclarationTools to include "goal_complete".'
    );
  }

  return {
    enabled,
    maxConsecutiveRuns,
    maxToolCallsPerRun,
  };
}

export function mapGoalMismatchToStopReason(
  boundGoal: ContinuationGoalTarget,
  latestGoal: SessionGoal | undefined
): GoalAutoContinuationStopReason {
  if (!latestGoal || latestGoal.goalId !== boundGoal.goalId) {
    return 'goal_changed';
  }
  switch (latestGoal.status) {
    case 'completed':
      return 'goal_completed';
    case 'blocked':
      return 'goal_blocked';
    case 'waiting':
      return 'goal_waiting';
    case 'paused':
      return 'goal_paused';
    case 'cancelled':
      return 'goal_cancelled';
    case 'active':
      return latestGoal.revision !== boundGoal.revision ? 'goal_changed' : 'goal_changed';
    default:
      return 'goal_not_active';
  }
}

export function mapCancellationReasonToStopReason(
  reason: QueueCancellationReason | 'pre_exec_write_failed',
  boundGoal: ContinuationGoalTarget | undefined,
  latestGoal: SessionGoal | undefined
): GoalAutoContinuationStopReason {
  switch (reason) {
    case 'user_preempted':
      return 'user_input_pending';
    case 'runtime_closed':
      return 'runtime_closed';
    case 'session_unloaded':
      return 'session_unloaded';
    case 'session_interrupted':
      return 'session_interrupted';
    case 'goal_stale':
      return boundGoal ? mapGoalMismatchToStopReason(boundGoal, latestGoal) : 'goal_changed';
    case 'pre_exec_write_failed':
      return 'run_not_settled';
    case 'session_aborted':
    case 'execution_stopped':
    case 'caller_signal_aborted':
    case 'delivery_withdrawn':
      return 'run_aborted';
  }
}

const HOST_DENIAL_RESULT_PATTERN = /^Tool "[^"]+" execution (?:denied by host policy|aborted) \[/u;

export function isDeclarationToolDeniedInRun(
  toolCalls: readonly {
    readonly toolName: string;
    readonly isError: boolean;
    readonly resultText: string;
  }[]
): boolean {
  for (const call of toolCalls) {
    if (
      isGoalDeclarationToolName(call.toolName) &&
      call.isError &&
      HOST_DENIAL_RESULT_PATTERN.test(call.resultText)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Conservatively normalizes an assistant reply for no-progress duplicate detection:
 * normalizes CRLF (`\r\n` -> `\n`) and trims leading/trailing whitespace while preserving
 * internal whitespace, digits, casing, punctuation, and non-ASCII differences.
 */
export function normalizeComparableReplyText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

/**
 * Returns a fixed-size SHA-256 digest of the normalized non-empty assistant reply, or
 * `undefined` when the reply is empty or whitespace-only. Avoids retaining raw reply text.
 */
export function computeComparableReplyDigest(text: string): string | undefined {
  const normalized = normalizeComparableReplyText(text);
  if (normalized.length === 0) {
    return undefined;
  }
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function hasSuccessfulToolActivityInRun(
  toolCalls: readonly {
    readonly toolName: string;
    readonly isError: boolean;
  }[]
): boolean {
  for (const call of toolCalls) {
    if (!call.isError) {
      return true;
    }
  }
  return false;
}

export interface NoProgressTurnInput {
  readonly origin: RuntimeRunOrigin;
  readonly previousConsecutiveNoProgressRuns: number;
  readonly previousComparableReplyDigest: string | undefined;
  readonly assistantText: string;
  readonly toolCalls: readonly {
    readonly toolName: string;
    readonly isError: boolean;
  }[];
}

export interface NoProgressTurnResult {
  readonly isNoProgress: boolean;
  readonly nextConsecutiveNoProgressRuns: number;
  readonly nextComparableReplyDigest: string | undefined;
  readonly shouldInjectCorrectionOnNextRun: boolean;
  readonly shouldStopForNoProgress: boolean;
}

/**
 * Evaluates a completed, settled prompt run for basic no-progress detection:
 * - User-triggered initial turns never count as idle/no-progress and at most establish a
 *   non-empty comparison baseline.
 * - Any successful tool activity (`!isError`) or substantive non-empty reply change resets the
 *   consecutive no-progress counter to 0 (the first non-empty reply establishes baseline).
 * - An automatic run without successful tool activity whose reply is empty/whitespace or matches
 *   the previous comparable non-empty reply increments the consecutive counter.
 * - Reaching 2 triggers a transient corrective guidance hint on the next allowed automatic run;
 *   reaching 3 stops automatic continuation (`no_progress`).
 */
export function evaluateNoProgressTurn(input: NoProgressTurnInput): NoProgressTurnResult {
  const replyDigest = computeComparableReplyDigest(input.assistantText);
  const hasSuccessfulTool = hasSuccessfulToolActivityInRun(input.toolCalls);

  if (input.origin === 'user') {
    return {
      isNoProgress: false,
      nextConsecutiveNoProgressRuns: 0,
      nextComparableReplyDigest: replyDigest,
      shouldInjectCorrectionOnNextRun: false,
      shouldStopForNoProgress: false,
    };
  }

  if (hasSuccessfulTool) {
    return {
      isNoProgress: false,
      nextConsecutiveNoProgressRuns: 0,
      nextComparableReplyDigest: replyDigest,
      shouldInjectCorrectionOnNextRun: false,
      shouldStopForNoProgress: false,
    };
  }

  const isEmptyReply = replyDigest === undefined;
  const isRepeatedReply =
    !isEmptyReply &&
    input.previousComparableReplyDigest !== undefined &&
    replyDigest === input.previousComparableReplyDigest;

  if (!isEmptyReply && !isRepeatedReply) {
    return {
      isNoProgress: false,
      nextConsecutiveNoProgressRuns: 0,
      nextComparableReplyDigest: replyDigest,
      shouldInjectCorrectionOnNextRun: false,
      shouldStopForNoProgress: false,
    };
  }

  const nextCount = input.previousConsecutiveNoProgressRuns + 1;
  return {
    isNoProgress: true,
    nextConsecutiveNoProgressRuns: nextCount,
    nextComparableReplyDigest: input.previousComparableReplyDigest,
    shouldInjectCorrectionOnNextRun: nextCount === NO_PROGRESS_CORRECTION_THRESHOLD,
    shouldStopForNoProgress: nextCount >= NO_PROGRESS_STOP_THRESHOLD,
  };
}

export interface PostRunAutoContinuationInput {
  readonly enabled: boolean;
  readonly maxConsecutiveRuns: number;
  readonly currentConsecutiveRuns: number;
  readonly runtimeClosed: boolean;
  readonly sessionUnloaded: boolean;
  readonly runKind: 'prompt' | 'compact';
  readonly executed: boolean;
  readonly outcome: EngineRunOutcome | 'unknown';
  readonly settled: boolean;
  readonly aborted: boolean;
  readonly userAborted: boolean;
  readonly toolCallLimitReached: boolean;
  readonly sessionStatus: PersistedSessionStatus;
  readonly interrupted: boolean;
  readonly boundGoal: ContinuationGoalTarget | undefined;
  readonly latestGoal: SessionGoal | undefined;
  readonly goalSettlement: RuntimeGoalSettlement | undefined;
  readonly declarationToolDeniedInRun: boolean;
  readonly declarationChannelAvailable: boolean;
  readonly approvalRejectedInRun?: boolean;
  readonly externalWaitRequested?: boolean;
  readonly userQueueLength: number;
  readonly noProgressReached?: boolean;
}

export type PostRunAutoContinuationDecision =
  | {
      readonly shouldContinue: true;
      readonly target: ContinuationGoalTarget;
      readonly nextConsecutiveRuns: number;
    }
  | {
      readonly shouldContinue: false;
      readonly reason: GoalAutoContinuationStopReason;
    };

/**
 * Pure post-settlement decision rule determining whether an executed run may arm one
 * disposable internal continuation opportunity. Conservative on every failure/uncertain case.
 */
export function evaluatePostRunAutoContinuation(
  input: PostRunAutoContinuationInput
): PostRunAutoContinuationDecision {
  if (!input.enabled) {
    return { shouldContinue: false, reason: 'disabled' };
  }
  if (input.runtimeClosed) {
    return { shouldContinue: false, reason: 'runtime_closed' };
  }
  if (input.sessionUnloaded) {
    return { shouldContinue: false, reason: 'session_unloaded' };
  }
  if (input.runKind !== 'prompt') {
    return { shouldContinue: false, reason: 'not_prompt_run' };
  }
  if (!input.executed) {
    return { shouldContinue: false, reason: 'not_executed' };
  }
  if (input.userAborted) {
    return { shouldContinue: false, reason: 'run_aborted' };
  }
  if (input.toolCallLimitReached) {
    return { shouldContinue: false, reason: 'max_tool_calls_per_run' };
  }
  if (input.aborted) {
    return { shouldContinue: false, reason: 'run_aborted' };
  }
  if (input.interrupted || input.sessionStatus !== 'idle') {
    return { shouldContinue: false, reason: 'session_interrupted' };
  }
  if (!input.settled) {
    return { shouldContinue: false, reason: 'run_not_settled' };
  }
  if (input.outcome !== 'completed') {
    return { shouldContinue: false, reason: 'run_not_completed' };
  }
  if (!input.boundGoal) {
    return { shouldContinue: false, reason: 'goal_not_bound' };
  }

  const settlement = input.goalSettlement;
  if (settlement?.status === 'committed') {
    switch (settlement.targetStatus) {
      case 'completed':
        return { shouldContinue: false, reason: 'goal_completed' };
      case 'blocked':
        return { shouldContinue: false, reason: 'goal_blocked' };
      case 'waiting':
        return { shouldContinue: false, reason: 'goal_waiting' };
      default:
        return { shouldContinue: false, reason: 'goal_not_active' };
    }
  }
  if (settlement?.status === 'rejected') {
    return { shouldContinue: false, reason: 'declaration_rejected' };
  }
  if (settlement?.status !== 'no_proposal') {
    return { shouldContinue: false, reason: 'declaration_rejected' };
  }

  if (input.declarationToolDeniedInRun) {
    return { shouldContinue: false, reason: 'declaration_denied' };
  }

  if (input.approvalRejectedInRun === true) {
    return { shouldContinue: false, reason: 'approval_rejected' };
  }

  if (input.externalWaitRequested === true) {
    return { shouldContinue: false, reason: 'external_wait' };
  }

  const latest = input.latestGoal;
  if (
    latest?.status !== 'active' ||
    latest.goalId !== input.boundGoal.goalId ||
    latest.revision !== input.boundGoal.revision
  ) {
    return {
      shouldContinue: false,
      reason: mapGoalMismatchToStopReason(input.boundGoal, latest),
    };
  }

  if (!input.declarationChannelAvailable) {
    return { shouldContinue: false, reason: 'declaration_channel_unavailable' };
  }

  if (input.userQueueLength > 0) {
    return { shouldContinue: false, reason: 'user_input_pending' };
  }

  if (input.noProgressReached === true) {
    return { shouldContinue: false, reason: 'no_progress' };
  }

  const nextConsecutiveRuns = input.currentConsecutiveRuns + 1;
  if (nextConsecutiveRuns > input.maxConsecutiveRuns) {
    return { shouldContinue: false, reason: 'max_consecutive_runs' };
  }

  return {
    shouldContinue: true,
    target: {
      goalId: input.boundGoal.goalId,
      revision: input.boundGoal.revision,
    },
    nextConsecutiveRuns,
  };
}

export interface PendingAutoContinuationGateInput {
  readonly enabled: boolean;
  readonly maxConsecutiveRuns: number;
  readonly nextConsecutiveRuns: number;
  readonly target: ContinuationGoalTarget;
  readonly runtimeClosed: boolean;
  readonly sessionUnloaded: boolean;
  readonly aborted: boolean;
  readonly sessionPhase: RuntimeSessionPhase;
  readonly userQueueLength: number;
  readonly latestGoal: SessionGoal | undefined;
  readonly declarationChannelAvailable: boolean;
}

export type PendingAutoContinuationGateDecision =
  | { readonly shouldStart: true }
  | {
      readonly shouldStart: false;
      readonly reason: GoalAutoContinuationStopReason;
    };

/**
 * Pure pre-dispatch / pre-host gate re-checking user queue priority, lifecycle state, goal
 * identity+revision, declaration channel availability, stop intent, and consecutive limit.
 */
export function evaluatePendingAutoContinuationGate(
  input: PendingAutoContinuationGateInput
): PendingAutoContinuationGateDecision {
  if (!input.enabled) {
    return { shouldStart: false, reason: 'disabled' };
  }
  if (input.runtimeClosed) {
    return { shouldStart: false, reason: 'runtime_closed' };
  }
  if (
    input.sessionUnloaded ||
    input.sessionPhase === 'unloading' ||
    input.sessionPhase === 'unloaded'
  ) {
    return { shouldStart: false, reason: 'session_unloaded' };
  }
  if (input.aborted) {
    return { shouldStart: false, reason: 'run_aborted' };
  }
  if (input.sessionPhase === 'interrupted' || input.sessionPhase === 'resolving') {
    return { shouldStart: false, reason: 'session_interrupted' };
  }
  if (input.userQueueLength > 0) {
    return { shouldStart: false, reason: 'user_input_pending' };
  }
  if (input.sessionPhase !== 'idle') {
    return { shouldStart: false, reason: 'session_busy' };
  }

  const latest = input.latestGoal;
  if (
    latest?.status !== 'active' ||
    latest.goalId !== input.target.goalId ||
    latest.revision !== input.target.revision
  ) {
    return {
      shouldStart: false,
      reason: mapGoalMismatchToStopReason(input.target, latest),
    };
  }

  if (!input.declarationChannelAvailable) {
    return { shouldStart: false, reason: 'declaration_channel_unavailable' };
  }

  if (input.nextConsecutiveRuns > input.maxConsecutiveRuns) {
    return { shouldStart: false, reason: 'max_consecutive_runs' };
  }

  return { shouldStart: true };
}
