import type {
  EngineEvent,
  RuntimeRunOrigin,
  RuntimeTransientContextResolveContext,
  ToolExecutionPolicyContext,
  ToolPolicyDecision,
} from '@mini-butty/runtime';
import type { ForegroundTurnInfo, SecretaryHostCapability } from '../capabilities/types.js';
import { SecretaryError } from '../errors.js';
import { type TurnObservedFollowUpSnapshot, toTurnObservedFollowUpSnapshot } from '../followUps.js';
import {
  assertWorkerVersionAndTurnObservation,
  type TurnObservedWorkerSnapshot,
  toTurnObservedSnapshot,
} from '../requirements.js';
import type {
  PersistedFeedbackItem,
  PersistedFollowUpRecord,
  PersistedManagedWorkerRecord,
  PersistedQuestionRecord,
  SecretaryFollowUpSummary,
  SecretaryQuestionSummary,
  SecretaryWorkResultView,
} from '../types.js';

export const BACKGROUND_FORBIDDEN_TOOLS = new Set<string>([
  'delegate_work',
  'continue_work',
  'revise_work',
  'retry_work',
  'pause_work',
  'resume_work',
  'cancel_work',
  'withdraw_work_delivery',
  'stop_worker_execution',
  'set_work_focus',
  'follow_up_create',
  'follow_up_update',
  'follow_up_cancel',
]);

export interface ActiveBackgroundTurnSnapshot {
  readonly executionId?: string;
  readonly deliveryId: string;
  readonly runId: string;
  readonly batchFeedbackIds: readonly string[];
  readonly askedQuestionIds: readonly string[];
  readonly answeredQuestionIds: readonly string[];
  readonly silenced: boolean;
}

export interface DelegationOrderSlotHandle {
  readonly deliveryId: string;
  waitForPredecessors(): Promise<void>;
  settle(): void;
}

interface ActiveBackgroundTurn {
  readonly executionId?: string;
  readonly deliveryId: string;
  readonly runId: string;
  readonly observedWorkers: Map<string, TurnObservedWorkerSnapshot>;
  readonly observedFollowUps: Map<string, TurnObservedFollowUpSnapshot>;
  readonly batchFeedbackIds: string[];
  readonly askedQuestionIds: string[];
  readonly answeredQuestionIds: string[];
  silenced: boolean;
}

interface DelegationOrderSlot {
  readonly orderIndex: number;
  readonly toolCallId?: string;
  settled: boolean;
  readonly done: Promise<void>;
  resolveDone: () => void;
}

interface ActiveMainTurn {
  readonly deliveryId: string;
  readonly executionId?: string;
  readonly runId: string;
  readonly originalUserRequest: string;
  readonly observedWorkers: Map<string, TurnObservedWorkerSnapshot>;
  readonly observedFollowUps: Map<string, TurnObservedFollowUpSnapshot>;
  readonly delegatedSessionIds: string[];
  readonly delegationSlots: DelegationOrderSlot[];
  readonly delegationSlotByToolCallId: Map<string, DelegationOrderSlot>;
  hadExplicitFocusBeforeTurn: boolean;
  focusUpdatedByTurn: boolean;
}

export function hasUntrustedWorkerResultPayload(result: SecretaryWorkResultView): boolean {
  return result.messages.length > 0 || result.goalResult !== undefined;
}

export function hasUntrustedQuestionPayload(items: readonly SecretaryQuestionSummary[]): boolean {
  return items.some(
    (q) =>
      q.askerRole === 'worker' &&
      (q.question.trim().length > 0 ||
        (q.context !== undefined && q.context.trim().length > 0) ||
        (q.options !== undefined && q.options.length > 0))
  );
}

export function hasUntrustedFollowUpPayload(items: readonly SecretaryFollowUpSummary[]): boolean {
  return items.some((fu) => {
    if (fu.reviewState?.pendingVerdict !== undefined) {
      return true;
    }
    if (
      fu.reviewState?.attempts.some(
        (a) =>
          a.verdict !== undefined &&
          ((a.summary?.trim().length ?? 0) > 0 || (a.issues?.length ?? 0) > 0)
      )
    ) {
      return true;
    }
    if (
      (fu.blockedReasonCode === 'review_blocked' || fu.blockedReasonCode === 'review_exhausted') &&
      (fu.blockedReason?.trim().length ?? 0) > 0
    ) {
      return true;
    }
    return fu.dependencyStatuses.some(
      (dep) =>
        dep.kind === 'follow_up' &&
        (dep.reasonCode === 'review_blocked' || dep.reasonCode === 'review_exhausted') &&
        dep.reason.trim().length > 0
    );
  });
}

export function invalidateWorkerOpenItemsInDraft(
  draft: {
    pendingFeedbacks?: PersistedFeedbackItem[];
    questions?: PersistedQuestionRecord[];
  },
  sessionId: string,
  reason: string,
  now: string
): void {
  if (draft.pendingFeedbacks) {
    draft.pendingFeedbacks = draft.pendingFeedbacks.map((fb) => {
      if (fb.sourceSessionId === sessionId && fb.status === 'pending') {
        return {
          ...fb,
          status: 'superseded' as const,
          invalidationReason: reason,
          updatedAt: now,
          resolvedAt: now,
        };
      }
      return fb;
    });
  }
  if (draft.questions) {
    draft.questions = draft.questions.map((q) => {
      const matchesWorker =
        (q.askerRole === 'worker' && q.sourceSessionId === sessionId) ||
        (q.askerRole === 'secretary' && q.targetSessionId === sessionId);
      if (
        matchesWorker &&
        (q.status === 'pending_secretary' ||
          q.status === 'escalated_to_user' ||
          q.status === 'pending_user')
      ) {
        return {
          ...q,
          status: 'superseded' as const,
          invalidationReason: reason,
          updatedAt: now,
        };
      }
      return q;
    });
  }
}

export interface SecretaryTurnPolicyHost {
  readonly proactiveEnabled: boolean;
  readonly capabilities: readonly SecretaryHostCapability[];
}

export class SecretaryTurnPolicyController {
  readonly #host: SecretaryTurnPolicyHost;
  readonly #trustedMainTurns = new Map<string, string>();
  #activeMainTurn: ActiveMainTurn | undefined;
  #activeBackgroundTurn: ActiveBackgroundTurn | undefined;
  #activeMainOrigin: RuntimeRunOrigin | undefined;

  constructor(host: SecretaryTurnPolicyHost) {
    this.#host = host;
  }

  getActiveMainOrigin(): RuntimeRunOrigin | undefined {
    return this.#activeMainOrigin;
  }

  setActiveMainOrigin(origin: RuntimeRunOrigin | undefined): void {
    this.#activeMainOrigin = origin;
  }

  getActiveForegroundTurn(): ForegroundTurnInfo | undefined {
    const turn = this.#activeMainTurn;
    if (!turn) {
      return undefined;
    }
    return {
      deliveryId: turn.deliveryId,
      ...(turn.executionId !== undefined ? { executionId: turn.executionId } : {}),
      runId: turn.runId,
      originalUserRequest: turn.originalUserRequest,
    };
  }

  getActiveForegroundDeliveryId(): string | undefined {
    return this.#activeMainTurn?.deliveryId;
  }

  getActiveForegroundOriginalUserRequestOrUndefined(): string | undefined {
    return this.#activeMainTurn?.originalUserRequest;
  }

  registerTrustedMainTurn(deliveryId: string, input: string): boolean {
    if (this.#trustedMainTurns.has(deliveryId)) {
      return false;
    }
    this.#trustedMainTurns.set(deliveryId, input);
    return true;
  }

  deleteTrustedMainTurn(deliveryId: string): void {
    this.#trustedMainTurns.delete(deliveryId);
  }

  onMainBackgroundRunStarted(params: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly executionId?: string;
  }): void {
    if (
      !this.#activeBackgroundTurn ||
      this.#activeBackgroundTurn.deliveryId !== params.deliveryId
    ) {
      this.#activeBackgroundTurn = {
        ...(params.executionId !== undefined ? { executionId: params.executionId } : {}),
        deliveryId: params.deliveryId,
        runId: params.runId,
        observedWorkers: new Map<string, TurnObservedWorkerSnapshot>(),
        observedFollowUps: new Map<string, TurnObservedFollowUpSnapshot>(),
        batchFeedbackIds: [],
        askedQuestionIds: [],
        answeredQuestionIds: [],
        silenced: false,
      };
    }
  }

  onMainForegroundRunStarted(params: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly executionId?: string;
    readonly hasExplicitFocusBeforeTurn: boolean;
  }): void {
    const originalUserRequest = this.#trustedMainTurns.get(params.deliveryId);
    if (originalUserRequest === undefined) {
      return;
    }
    const turnInfo: ForegroundTurnInfo = {
      deliveryId: params.deliveryId,
      ...(params.executionId !== undefined ? { executionId: params.executionId } : {}),
      runId: params.runId,
      originalUserRequest,
    };
    this.#activeMainTurn = {
      ...turnInfo,
      observedWorkers: new Map<string, TurnObservedWorkerSnapshot>(),
      observedFollowUps: new Map<string, TurnObservedFollowUpSnapshot>(),
      delegatedSessionIds: [],
      delegationSlots: [],
      delegationSlotByToolCallId: new Map<string, DelegationOrderSlot>(),
      hadExplicitFocusBeforeTurn: params.hasExplicitFocusBeforeTurn,
      focusUpdatedByTurn: false,
    };
    for (const capability of this.#host.capabilities) {
      capability.onForegroundTurnStart?.(turnInfo);
    }
  }

  beginBackgroundTurnFromTransientContext(params: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly executionId?: string;
    readonly observedWorkers: readonly PersistedManagedWorkerRecord[];
    readonly observedFollowUps: readonly PersistedFollowUpRecord[];
    readonly batchFeedbackIds: readonly string[];
  }): void {
    const observedWorkers = new Map<string, TurnObservedWorkerSnapshot>();
    for (const rec of params.observedWorkers) {
      observedWorkers.set(rec.sessionId, toTurnObservedSnapshot(rec));
    }
    const observedFollowUps = new Map<string, TurnObservedFollowUpSnapshot>();
    for (const fu of params.observedFollowUps) {
      observedFollowUps.set(fu.followUpId, toTurnObservedFollowUpSnapshot(fu));
    }
    this.#activeBackgroundTurn = {
      ...(params.executionId !== undefined ? { executionId: params.executionId } : {}),
      deliveryId: params.deliveryId,
      runId: params.runId,
      observedWorkers,
      observedFollowUps,
      batchFeedbackIds: [...params.batchFeedbackIds],
      askedQuestionIds: [],
      answeredQuestionIds: [],
      silenced: false,
    };
  }

  refreshForegroundObservationsFromTransientContext(params: {
    readonly observedWorkers: readonly PersistedManagedWorkerRecord[];
    readonly observedFollowUps: readonly PersistedFollowUpRecord[];
  }): void {
    if (!this.#activeMainTurn) {
      return;
    }
    this.#activeMainTurn.observedWorkers.clear();
    for (const rec of params.observedWorkers) {
      this.#activeMainTurn.observedWorkers.set(rec.sessionId, toTurnObservedSnapshot(rec));
    }
    this.#activeMainTurn.observedFollowUps.clear();
    for (const fu of params.observedFollowUps) {
      this.#activeMainTurn.observedFollowUps.set(fu.followUpId, toTurnObservedFollowUpSnapshot(fu));
    }
  }

  takeActiveBackgroundTurn(deliveryId?: string): ActiveBackgroundTurnSnapshot | undefined {
    const bgTurn = this.#activeBackgroundTurn;
    if (!bgTurn || (deliveryId !== undefined && bgTurn.deliveryId !== deliveryId)) {
      return undefined;
    }
    this.#activeBackgroundTurn = undefined;
    return {
      ...(bgTurn.executionId !== undefined ? { executionId: bgTurn.executionId } : {}),
      deliveryId: bgTurn.deliveryId,
      runId: bgTurn.runId,
      batchFeedbackIds: [...bgTurn.batchFeedbackIds],
      askedQuestionIds: [...bgTurn.askedQuestionIds],
      answeredQuestionIds: [...bgTurn.answeredQuestionIds],
      silenced: bgTurn.silenced,
    };
  }

  onMainForegroundTurnEnded(deliveryId: string, clearOrigin = false): void {
    if (this.#activeMainTurn?.deliveryId === deliveryId) {
      for (const capability of this.#host.capabilities) {
        capability.onForegroundTurnEnd?.(deliveryId);
      }
      this.#settleTurnDelegationSlots(this.#activeMainTurn);
      this.#activeMainTurn = undefined;
      if (clearOrigin) {
        this.#activeMainOrigin = undefined;
      }
    }
  }

  onMainDelegateWorkToolStarted(runId: string, toolCallId: string): void {
    if (this.#activeMainTurn && runId === this.#activeMainTurn.runId) {
      this.#allocateDelegationSlot(this.#activeMainTurn, toolCallId);
    }
  }

  onMainDelegateWorkToolFinished(runId: string, toolCallId: string): void {
    if (this.#activeMainTurn && runId === this.#activeMainTurn.runId) {
      const slot = this.#activeMainTurn.delegationSlotByToolCallId.get(toolCallId);
      if (slot && !slot.settled) {
        slot.settled = true;
        slot.resolveDone();
      }
    }
  }

  beginDelegationOrderSlot(toolCallId?: string): DelegationOrderSlotHandle | undefined {
    const turn = this.#activeMainTurn;
    if (!turn) {
      return undefined;
    }
    const slot = this.#allocateDelegationSlot(turn, toolCallId);
    return {
      deliveryId: turn.deliveryId,
      waitForPredecessors: async () => {
        for (let i = 0; i < slot.orderIndex; i++) {
          const prev = turn.delegationSlots[i];
          if (prev) {
            await prev.done;
          }
        }
      },
      settle: () => {
        if (!slot.settled) {
          slot.settled = true;
          slot.resolveDone();
        }
      },
    };
  }

  recordDelegatedWorkerAndResolveFocus(
    draft: { focusedSessionId?: string },
    workerSessionId: string,
    setFocus?: boolean
  ): void {
    const activeTurn = this.#activeMainTurn;
    if (!activeTurn) {
      return;
    }
    activeTurn.delegatedSessionIds.push(workerSessionId);
    if (setFocus === true) {
      draft.focusedSessionId = workerSessionId;
      activeTurn.focusUpdatedByTurn = true;
    } else if (setFocus !== false) {
      if (activeTurn.delegatedSessionIds.length === 1 && !activeTurn.hadExplicitFocusBeforeTurn) {
        draft.focusedSessionId = workerSessionId;
      } else if (
        activeTurn.delegatedSessionIds.length > 1 &&
        !activeTurn.focusUpdatedByTurn &&
        !activeTurn.hadExplicitFocusBeforeTurn
      ) {
        delete draft.focusedSessionId;
      }
    }
  }

  markFocusUpdatedByTurn(): void {
    if (this.#activeMainTurn) {
      this.#activeMainTurn.focusUpdatedByTurn = true;
    }
  }

  recordBackgroundAskedQuestion(
    activeRun: { readonly executionId?: string; readonly deliveryId?: string },
    questionId: string
  ): void {
    if (
      this.#activeBackgroundTurn &&
      ((activeRun.executionId !== undefined &&
        this.#activeBackgroundTurn.executionId === activeRun.executionId) ||
        (activeRun.deliveryId !== undefined &&
          this.#activeBackgroundTurn.deliveryId === activeRun.deliveryId))
    ) {
      this.#activeBackgroundTurn.askedQuestionIds.push(questionId);
    }
  }

  recordBackgroundAnsweredQuestion(questionId: string): void {
    if (this.#activeBackgroundTurn) {
      this.#activeBackgroundTurn.answeredQuestionIds.push(questionId);
    }
  }

  getActiveBackgroundTurnGuardView():
    | {
        readonly askedQuestionIds: readonly string[];
        readonly batchFeedbackIds: readonly string[];
      }
    | undefined {
    if (!this.#activeBackgroundTurn) {
      return undefined;
    }
    return {
      askedQuestionIds: this.#activeBackgroundTurn.askedQuestionIds,
      batchFeedbackIds: this.#activeBackgroundTurn.batchFeedbackIds,
    };
  }

  markBackgroundTurnSilenced(): void {
    if (this.#activeBackgroundTurn) {
      this.#activeBackgroundTurn.silenced = true;
    }
  }

  getActiveOriginalUserRequest(): string {
    if (this.#activeMainOrigin === 'host_background') {
      throw new SecretaryError(
        'BACKGROUND_FORBIDDEN',
        'Background processing turns cannot invoke user-directed delegation or mutations.'
      );
    }
    if (!this.#activeMainTurn) {
      throw new SecretaryError(
        'DISPATCH_FAILED',
        'Trusted active user turn context is missing; cannot bind originalUserRequest.'
      );
    }
    return this.#activeMainTurn.originalUserRequest;
  }

  assertNotBackgroundTurn(requireTurnObservation: boolean): void {
    if (requireTurnObservation && this.#activeMainOrigin === 'host_background') {
      throw new SecretaryError(
        'BACKGROUND_FORBIDDEN',
        'Background processing turns cannot invoke work-mutating or focus-changing tools.'
      );
    }
  }

  recordObservedWorkers(workers: readonly PersistedManagedWorkerRecord[]): void {
    const targetMap =
      this.#activeMainTurn?.observedWorkers ?? this.#activeBackgroundTurn?.observedWorkers;
    if (!targetMap) {
      return;
    }
    for (const w of workers) {
      targetMap.set(w.sessionId, toTurnObservedSnapshot(w));
    }
  }

  assertWorkerEligibleForTurnOperation(params: {
    readonly worker: PersistedManagedWorkerRecord;
    readonly requireTurnObservation: boolean;
    readonly expectedRequirementVersion?: number;
    readonly expectedStageVersion?: number;
  }): void {
    const observedMap =
      this.#activeMainTurn?.observedWorkers ?? this.#activeBackgroundTurn?.observedWorkers;
    assertWorkerVersionAndTurnObservation({
      worker: params.worker,
      ...(observedMap !== undefined ? { observedInTurn: observedMap } : {}),
      requireTurnObservation: params.requireTurnObservation,
      ...(params.expectedRequirementVersion !== undefined
        ? { expectedRequirementVersion: params.expectedRequirementVersion }
        : {}),
      ...(params.expectedStageVersion !== undefined
        ? { expectedStageVersion: params.expectedStageVersion }
        : {}),
    });
  }

  getObservedFollowUpsMap(): Map<string, TurnObservedFollowUpSnapshot> | undefined {
    return this.#activeMainTurn?.observedFollowUps ?? this.#activeBackgroundTurn?.observedFollowUps;
  }

  recordObservedFollowUps(items: readonly PersistedFollowUpRecord[]): void {
    const targetMap =
      this.#activeMainTurn?.observedFollowUps ?? this.#activeBackgroundTurn?.observedFollowUps;
    if (!targetMap) {
      return;
    }
    for (const item of items) {
      targetMap.set(item.followUpId, toTurnObservedFollowUpSnapshot(item));
    }
  }

  markUntrustedExternalContentIfForeground(hasUntrustedPayload: boolean): void {
    if (hasUntrustedPayload && this.#activeMainTurn && this.#activeMainOrigin === 'user') {
      const deliveryId = this.#activeMainTurn.deliveryId;
      for (const capability of this.#host.capabilities) {
        capability.onUntrustedExternalContent?.(deliveryId);
      }
    }
  }

  onMainEngineEvent(deliveryId: string, event: EngineEvent): void {
    const turn = this.#activeMainTurn;
    if (!turn || turn.deliveryId !== deliveryId) {
      return;
    }
    for (const capability of this.#host.capabilities) {
      capability.onForegroundTurnEngineEvent?.(deliveryId, event);
    }
  }

  resolveMainTurnToolVisibility(
    ctx: RuntimeTransientContextResolveContext
  ): { readonly hiddenTools?: readonly string[] } | undefined {
    this.#activeMainOrigin = ctx.origin;
    const hiddenTools: string[] = [];
    if (ctx.origin === 'host_background') {
      hiddenTools.push(...BACKGROUND_FORBIDDEN_TOOLS);
    } else if (this.#host.proactiveEnabled) {
      hiddenTools.push('silence_turn');
    }
    for (const capability of this.#host.capabilities) {
      const capHidden = capability.resolveHiddenTools?.(ctx);
      if (capHidden && capHidden.length > 0) {
        hiddenTools.push(...capHidden);
      }
    }
    return hiddenTools.length > 0 ? { hiddenTools } : undefined;
  }

  authorizeMainTool(ctx: ToolExecutionPolicyContext): ToolPolicyDecision {
    if (ctx.toolName === 'silence_turn' && this.#activeMainOrigin !== 'host_background') {
      return { allowed: false, code: 'SILENCE_FORBIDDEN' };
    }
    if (
      this.#activeMainOrigin === 'host_background' &&
      BACKGROUND_FORBIDDEN_TOOLS.has(ctx.toolName)
    ) {
      return { allowed: false, code: 'BACKGROUND_FORBIDDEN' };
    }
    for (const capability of this.#host.capabilities) {
      const decision = capability.authorizeTool?.(ctx);
      if (decision !== undefined) {
        return decision;
      }
    }
    return { allowed: true };
  }

  clearOnClose(): void {
    this.#trustedMainTurns.clear();
    if (this.#activeMainTurn) {
      this.#settleTurnDelegationSlots(this.#activeMainTurn);
    }
    this.#activeMainTurn = undefined;
    this.#activeBackgroundTurn = undefined;
    this.#activeMainOrigin = undefined;
  }

  #allocateDelegationSlot(turn: ActiveMainTurn, toolCallId?: string): DelegationOrderSlot {
    if (toolCallId !== undefined) {
      const existing = turn.delegationSlotByToolCallId.get(toolCallId);
      if (existing) {
        return existing;
      }
    }
    let resolveDone = (): void => {};
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const slot: DelegationOrderSlot = {
      orderIndex: turn.delegationSlots.length,
      ...(toolCallId !== undefined ? { toolCallId } : {}),
      settled: false,
      done,
      resolveDone,
    };
    turn.delegationSlots.push(slot);
    if (toolCallId !== undefined) {
      turn.delegationSlotByToolCallId.set(toolCallId, slot);
    }
    return slot;
  }

  #settleTurnDelegationSlots(turn: ActiveMainTurn): void {
    for (const slot of turn.delegationSlots) {
      if (!slot.settled) {
        slot.settled = true;
        slot.resolveDone();
      }
    }
  }
}
