import { RuntimeError, type SessionGoal, type SessionRuntime } from '@mini-butty/runtime';
import { getWorkerLifecycleStatus } from './requirements.js';
import type { PersistedManagedWorkerRecord } from './types.js';

/**
 * Narrow Runtime lookup context for projecting Secretary worker lifecycle and requirements
 * onto single-session Runtime SessionGoal records (`goals.json`).
 *
 * Architectural boundary:
 * - `secretary.json` is the single authoritative source of truth for worker lifecycle
 *   (`active` | `paused` | `cancelled`), requirements, stages, and follow-ups.
 * - Runtime `SessionGoal` (`goals.json`) is a single-session execution projection enabling
 *   `goal_complete` / `goal_blocked` / `goal_wait` structured declarations and bounded
 *   `goalAutoContinuation` within that worker session.
 */
export interface WorkerGoalProjectionContext {
  readonly runtime: SessionRuntime;
  readonly projectId: string;
  readonly workspace: string;
}

export function isTerminalGoalStatus(status: SessionGoal['status']): boolean {
  return status === 'completed' || status === 'cancelled';
}

export async function getWorkerGoalSnapshot(
  ctx: WorkerGoalProjectionContext,
  worker: PersistedManagedWorkerRecord
): Promise<SessionGoal | undefined> {
  if (worker.goalMode !== 'goal' || !worker.goalId) {
    return undefined;
  }
  return ctx.runtime.getGoal({
    projectId: ctx.projectId,
    sessionId: worker.sessionId,
    workspace: ctx.workspace,
    goalId: worker.goalId,
    includeTerminal: true,
  });
}

export async function createWorkerGoal(
  ctx: WorkerGoalProjectionContext,
  sessionId: string,
  text: string
): Promise<SessionGoal> {
  return ctx.runtime.createGoal({
    projectId: ctx.projectId,
    sessionId,
    workspace: ctx.workspace,
    text,
  });
}

export async function ensureWorkerGoalForContinue(
  ctx: WorkerGoalProjectionContext,
  worker: PersistedManagedWorkerRecord,
  text: string
): Promise<{
  readonly goalMode: PersistedManagedWorkerRecord['goalMode'];
  readonly goalId?: string;
  readonly createdGoal?: SessionGoal;
}> {
  const existingNonTerminal = await ctx.runtime.getGoal({
    projectId: ctx.projectId,
    sessionId: worker.sessionId,
    workspace: ctx.workspace,
    includeTerminal: false,
  });
  if (existingNonTerminal) {
    return {
      goalMode: worker.goalMode,
      ...(worker.goalId !== undefined ? { goalId: worker.goalId } : {}),
    };
  }
  const createdGoal = await createWorkerGoal(ctx, worker.sessionId, text);
  return {
    goalMode: 'goal',
    goalId: createdGoal.goalId,
    createdGoal,
  };
}

/**
 * Projects an authoritative `paused` lifecycle state from `secretary.json` onto Runtime `goals.json`.
 * Retries once on `GOAL_CONFLICT` in case the worker concurrently transitioned its goal just before stop.
 */
export async function projectWorkerGoalForPause(
  ctx: WorkerGoalProjectionContext,
  worker: PersistedManagedWorkerRecord
): Promise<SessionGoal['status'] | undefined> {
  const attempt = async (): Promise<SessionGoal['status'] | undefined> => {
    const goal = await getWorkerGoalSnapshot(ctx, worker);
    if (!goal) {
      return undefined;
    }
    if (goal.status === 'active') {
      const pausedGoal = await ctx.runtime.pauseGoal({
        projectId: ctx.projectId,
        sessionId: worker.sessionId,
        workspace: ctx.workspace,
        goalId: goal.goalId,
        expectedRevision: goal.revision,
      });
      return pausedGoal.status;
    }
    return goal.status;
  };

  try {
    return await attempt();
  } catch (error) {
    if (error instanceof RuntimeError && error.code === 'GOAL_CONFLICT') {
      return attempt();
    }
    throw error;
  }
}

/**
 * Projects an authoritative `cancelled` lifecycle state from `secretary.json` onto Runtime `goals.json`.
 * Retries once on `GOAL_CONFLICT` in case the worker concurrently completed its goal just before stop.
 */
export async function projectWorkerGoalForCancel(
  ctx: WorkerGoalProjectionContext,
  worker: PersistedManagedWorkerRecord
): Promise<{
  readonly goalStatus?: SessionGoal['status'];
  readonly goalAlreadyTerminal?: boolean;
}> {
  const attempt = async (): Promise<{
    readonly goalStatus?: SessionGoal['status'];
    readonly goalAlreadyTerminal?: boolean;
  }> => {
    const goal = await getWorkerGoalSnapshot(ctx, worker);
    if (!goal) {
      return {};
    }
    if (!isTerminalGoalStatus(goal.status)) {
      const cancelledGoal = await ctx.runtime.cancelGoal({
        projectId: ctx.projectId,
        sessionId: worker.sessionId,
        workspace: ctx.workspace,
        goalId: goal.goalId,
        expectedRevision: goal.revision,
      });
      return { goalStatus: cancelledGoal.status, goalAlreadyTerminal: false };
    }
    return { goalStatus: goal.status, goalAlreadyTerminal: true };
  };

  try {
    return await attempt();
  } catch (error) {
    if (error instanceof RuntimeError && error.code === 'GOAL_CONFLICT') {
      return attempt();
    }
    throw error;
  }
}

export async function syncWorkerGoalForResume(
  ctx: WorkerGoalProjectionContext,
  worker: PersistedManagedWorkerRecord,
  options: {
    readonly needsDispatch: boolean;
    readonly effectiveRequirement: string;
  }
): Promise<{
  readonly goalId?: string;
  readonly goalStatus?: SessionGoal['status'];
}> {
  const existingGoal = await getWorkerGoalSnapshot(ctx, worker);
  if (!existingGoal) {
    return worker.goalId !== undefined ? { goalId: worker.goalId } : {};
  }

  if (
    existingGoal.status === 'paused' ||
    existingGoal.status === 'blocked' ||
    existingGoal.status === 'waiting'
  ) {
    const resumedGoal = await ctx.runtime.resumeGoal({
      projectId: ctx.projectId,
      sessionId: worker.sessionId,
      workspace: ctx.workspace,
      goalId: existingGoal.goalId,
      expectedRevision: existingGoal.revision,
    });
    return { goalId: existingGoal.goalId, goalStatus: resumedGoal.status };
  }

  if (isTerminalGoalStatus(existingGoal.status) && options.needsDispatch) {
    const createdGoal = await createWorkerGoal(ctx, worker.sessionId, options.effectiveRequirement);
    return { goalId: createdGoal.goalId, goalStatus: createdGoal.status };
  }

  return { goalId: existingGoal.goalId, goalStatus: existingGoal.status };
}

export async function syncWorkerGoalForRevision(
  ctx: WorkerGoalProjectionContext,
  worker: PersistedManagedWorkerRecord,
  options: {
    readonly shouldDispatch: boolean;
    readonly targetGoalText: string;
  }
): Promise<{
  readonly goalId?: string;
  readonly updatedGoalRevision?: number;
}> {
  const existingGoal = await getWorkerGoalSnapshot(ctx, worker);
  if (!existingGoal) {
    return worker.goalId !== undefined ? { goalId: worker.goalId } : {};
  }

  if (!isTerminalGoalStatus(existingGoal.status)) {
    const updatedGoal = await ctx.runtime.updateGoal({
      projectId: ctx.projectId,
      sessionId: worker.sessionId,
      workspace: ctx.workspace,
      goalId: existingGoal.goalId,
      expectedRevision: existingGoal.revision,
      text: options.targetGoalText,
    });
    return { goalId: existingGoal.goalId, updatedGoalRevision: updatedGoal.revision };
  }

  if (options.shouldDispatch) {
    const newGoal = await createWorkerGoal(ctx, worker.sessionId, options.targetGoalText);
    return { goalId: newGoal.goalId, updatedGoalRevision: newGoal.revision };
  }

  return { goalId: existingGoal.goalId };
}

export async function syncWorkerGoalForRetry(
  ctx: WorkerGoalProjectionContext,
  worker: PersistedManagedWorkerRecord,
  effectiveRequirement: string
): Promise<{ readonly goalId?: string }> {
  const existingGoal = await getWorkerGoalSnapshot(ctx, worker);
  if (!existingGoal) {
    return worker.goalId !== undefined ? { goalId: worker.goalId } : {};
  }

  if (
    existingGoal.status === 'blocked' ||
    existingGoal.status === 'waiting' ||
    existingGoal.status === 'paused'
  ) {
    await ctx.runtime.resumeGoal({
      projectId: ctx.projectId,
      sessionId: worker.sessionId,
      workspace: ctx.workspace,
      goalId: existingGoal.goalId,
      expectedRevision: existingGoal.revision,
    });
    return { goalId: existingGoal.goalId };
  }

  if (isTerminalGoalStatus(existingGoal.status)) {
    const newGoal = await createWorkerGoal(ctx, worker.sessionId, effectiveRequirement);
    return { goalId: newGoal.goalId };
  }

  return { goalId: existingGoal.goalId };
}

export async function syncWorkerGoalForAnswerResume(
  ctx: WorkerGoalProjectionContext,
  worker: PersistedManagedWorkerRecord
): Promise<void> {
  const existingGoal = await getWorkerGoalSnapshot(ctx, worker);
  if (
    existingGoal &&
    (existingGoal.status === 'waiting' ||
      existingGoal.status === 'paused' ||
      existingGoal.status === 'blocked')
  ) {
    await ctx.runtime.resumeGoal({
      projectId: ctx.projectId,
      sessionId: worker.sessionId,
      workspace: ctx.workspace,
      goalId: existingGoal.goalId,
      expectedRevision: existingGoal.revision,
    });
  }
}

export async function syncWorkerGoalForRework(
  ctx: WorkerGoalProjectionContext,
  worker: PersistedManagedWorkerRecord,
  effectiveRequirement: string
): Promise<{ readonly goalId?: string }> {
  const existingGoal = await getWorkerGoalSnapshot(ctx, worker);
  if (!existingGoal) {
    return worker.goalId !== undefined ? { goalId: worker.goalId } : {};
  }

  if (
    existingGoal.status === 'blocked' ||
    existingGoal.status === 'waiting' ||
    existingGoal.status === 'paused'
  ) {
    await ctx.runtime.resumeGoal({
      projectId: ctx.projectId,
      sessionId: worker.sessionId,
      workspace: ctx.workspace,
      goalId: existingGoal.goalId,
      expectedRevision: existingGoal.revision,
    });
    return { goalId: existingGoal.goalId };
  }

  if (isTerminalGoalStatus(existingGoal.status)) {
    const freshGoal = await createWorkerGoal(ctx, worker.sessionId, effectiveRequirement);
    return { goalId: freshGoal.goalId };
  }

  return { goalId: existingGoal.goalId };
}

/**
 * Unidirectionally converges a worker's single-session Runtime Goal projection (`goals.json`)
 * to match the authoritative worker lifecycle stored in `secretary.json` on reopen.
 *
 * `secretary.json` is NEVER overwritten by `goals.json`.
 */
export async function reconcileWorkerGoalProjectionOnOpen(
  ctx: WorkerGoalProjectionContext,
  worker: PersistedManagedWorkerRecord
): Promise<{
  readonly converged: boolean;
  readonly missingGoal: boolean;
}> {
  if (worker.goalMode !== 'goal' || !worker.goalId) {
    return { converged: false, missingGoal: false };
  }

  const goal = await getWorkerGoalSnapshot(ctx, worker);
  if (!goal) {
    return { converged: false, missingGoal: true };
  }

  const lifecycle = getWorkerLifecycleStatus(worker);

  if (lifecycle === 'cancelled') {
    if (!isTerminalGoalStatus(goal.status)) {
      await ctx.runtime.cancelGoal({
        projectId: ctx.projectId,
        sessionId: worker.sessionId,
        workspace: ctx.workspace,
        goalId: goal.goalId,
        expectedRevision: goal.revision,
      });
      return { converged: true, missingGoal: false };
    }
    return { converged: false, missingGoal: false };
  }

  if (lifecycle === 'paused') {
    if (goal.status === 'active') {
      await ctx.runtime.pauseGoal({
        projectId: ctx.projectId,
        sessionId: worker.sessionId,
        workspace: ctx.workspace,
        goalId: goal.goalId,
        expectedRevision: goal.revision,
      });
      return { converged: true, missingGoal: false };
    }
    return { converged: false, missingGoal: false };
  }

  // lifecycle === 'active'
  if (goal.status === 'paused') {
    await ctx.runtime.resumeGoal({
      projectId: ctx.projectId,
      sessionId: worker.sessionId,
      workspace: ctx.workspace,
      goalId: goal.goalId,
      expectedRevision: goal.revision,
    });
    return { converged: true, missingGoal: false };
  }

  return { converged: false, missingGoal: false };
}
