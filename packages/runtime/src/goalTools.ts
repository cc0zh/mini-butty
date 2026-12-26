import type { EngineEvent, EngineRunOutcome, HostToolRegistration } from '@mini-butty/engine';
import { RuntimeError } from './errors.js';
import {
  isValidBoundedText,
  MAX_GOAL_RESULT_ARTIFACT_LABEL_LENGTH,
  MAX_GOAL_RESULT_ARTIFACT_REF_LENGTH,
  MAX_GOAL_RESULT_ARTIFACTS,
  MAX_GOAL_RESULT_CHECK_DETAIL_LENGTH,
  MAX_GOAL_RESULT_CHECK_NAME_LENGTH,
  MAX_GOAL_RESULT_CHECKS,
  MAX_GOAL_RESULT_SUMMARY_LENGTH,
  scrubSensitiveText,
  validateAndScrubGoalCompleteClaim,
  validateGoalCompleteClaimArgs,
} from './goalResults.js';
import type {
  GoalDeclarationToolName,
  GoalResultClaim,
  GoalSettlementRejectionReason,
  RuntimeGoalSettlement,
  SessionGoal,
} from './types.js';

export const GOAL_DECLARATION_TOOL_NAMES = [
  'goal_complete',
  'goal_blocked',
  'goal_wait',
] as const satisfies readonly GoalDeclarationToolName[];

export const MAX_GOAL_DECLARATION_TEXT_LENGTH = MAX_GOAL_RESULT_SUMMARY_LENGTH;

/**
 * Shared new-write constraint for `goal_complete.summary`, `goal_blocked.reason`, and
 * `goal_wait.reason` (4000 UTF-16 code units, matching Pi schema `maxLength`).
 */
export function isValidGoalDeclarationFinalText(value: unknown): value is string {
  return isValidBoundedText(value, MAX_GOAL_DECLARATION_TEXT_LENGTH);
}

const GOAL_DECLARATION_TOOL_SET: ReadonlySet<string> = new Set(GOAL_DECLARATION_TOOL_NAMES);

const GOAL_TOOL_PARAM_KEY: Readonly<Record<GoalDeclarationToolName, 'summary' | 'reason'>> = {
  goal_complete: 'summary',
  goal_blocked: 'reason',
  goal_wait: 'reason',
};

const GOAL_TOOL_TARGET_STATUS: Readonly<
  Record<GoalDeclarationToolName, 'completed' | 'blocked' | 'waiting'>
> = {
  goal_complete: 'completed',
  goal_blocked: 'blocked',
  goal_wait: 'waiting',
};

export interface GoalDeclarationProposal {
  readonly targetStatus: 'completed' | 'blocked' | 'waiting';
  readonly toolName: GoalDeclarationToolName;
  readonly text: string;
  readonly claim?: GoalResultClaim;
}

export interface BuiltInGoalDeclarationRecord {
  readonly toolCallId: string;
  readonly toolName: GoalDeclarationToolName;
  readonly proposal: GoalDeclarationProposal;
}

export interface GoalDeclarationSink {
  onDeclare?: (record: BuiltInGoalDeclarationRecord) => boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

export function isGoalDeclarationToolName(value: unknown): value is GoalDeclarationToolName {
  return typeof value === 'string' && GOAL_DECLARATION_TOOL_SET.has(value);
}

/**
 * Validates and normalizes `RuntimeHostSessionOptions.goalDeclarationTools`.
 * Default is disabled (empty set). Rejects invalid non-boolean/non-array values or unknown names.
 */
export function normalizeGoalDeclarationTools(
  raw: boolean | readonly GoalDeclarationToolName[] | undefined
): ReadonlySet<GoalDeclarationToolName> {
  if (raw === undefined || raw === false) {
    return new Set();
  }
  if (raw === true) {
    return new Set(GOAL_DECLARATION_TOOL_NAMES);
  }
  if (!Array.isArray(raw)) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      'goalDeclarationTools must be a boolean or an array of GoalDeclarationToolName.'
    );
  }
  const out = new Set<GoalDeclarationToolName>();
  for (const item of raw) {
    if (!isGoalDeclarationToolName(item)) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Invalid goalDeclarationTools entry "${String(item)}": expected one of ${GOAL_DECLARATION_TOOL_NAMES.join(', ')}.`
      );
    }
    out.add(item);
  }
  return out;
}

function validateDeclarationArgsShape(
  toolName: 'goal_blocked' | 'goal_wait',
  fieldName: 'reason',
  rawArgs: unknown
): string {
  if (!isPlainRecord(rawArgs)) {
    throw new Error(
      `Invalid ${toolName} arguments: expected an object with a single "${fieldName}" string field.`
    );
  }
  const keys = Object.keys(rawArgs);
  if (keys.length !== 1 || keys[0] !== fieldName) {
    throw new Error(
      `Invalid ${toolName} arguments: only "${fieldName}" is allowed (extra fields are forbidden).`
    );
  }
  const rawValue = rawArgs[fieldName];
  if (typeof rawValue !== 'string') {
    throw new Error(`Invalid ${toolName} arguments: "${fieldName}" must be a string.`);
  }
  return rawValue;
}

function validateAndScrubDeclarationText(
  toolName: 'goal_blocked' | 'goal_wait',
  fieldName: 'reason',
  rawParams: unknown,
  getSecretValues?: () => Iterable<string>
): string {
  const rawValue = validateDeclarationArgsShape(toolName, fieldName, rawParams);
  if (!isValidGoalDeclarationFinalText(rawValue)) {
    throw new Error(
      `Invalid ${toolName} arguments: "${fieldName}" must be a non-empty, non-whitespace string without NUL bytes and at most ${MAX_GOAL_DECLARATION_TEXT_LENGTH} UTF-16 code units.`
    );
  }
  const scrubbed = scrubSensitiveText(rawValue, getSecretValues);
  if (!isValidGoalDeclarationFinalText(scrubbed)) {
    throw new Error(
      `Invalid ${toolName} arguments: "${fieldName}" after sanitization must remain a non-empty, non-whitespace string without NUL bytes and at most ${MAX_GOAL_DECLARATION_TEXT_LENGTH} UTF-16 code units.`
    );
  }
  return scrubbed;
}

function buildGoalCompleteToolRegistration(params: {
  readonly sink: GoalDeclarationSink;
  readonly getSecretValues?: () => Iterable<string>;
}): HostToolRegistration {
  const { sink, getSecretValues } = params;
  return {
    tool: {
      name: 'goal_complete',
      label: 'Goal Complete',
      description:
        'Declare that the active session goal is completed. Takes { summary, artifacts?, checks? } and applies at end-of-run settlement.',
      parameters: {
        type: 'object',
        properties: {
          summary: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_GOAL_RESULT_SUMMARY_LENGTH,
            description: 'Concise non-empty completion summary for the active session goal.',
          },
          artifacts: {
            type: 'array',
            maxItems: MAX_GOAL_RESULT_ARTIFACTS,
            description:
              'Optional self-reported artifacts (at most 8) produced or referenced for this goal.',
            items: {
              type: 'object',
              properties: {
                kind: {
                  type: 'string',
                  enum: ['file', 'url', 'note', 'commit', 'other'],
                },
                ref: {
                  type: 'string',
                  minLength: 1,
                  maxLength: MAX_GOAL_RESULT_ARTIFACT_REF_LENGTH,
                },
                label: {
                  type: 'string',
                  minLength: 1,
                  maxLength: MAX_GOAL_RESULT_ARTIFACT_LABEL_LENGTH,
                },
              },
              required: ['kind', 'ref'],
              additionalProperties: false,
            },
          },
          checks: {
            type: 'array',
            maxItems: MAX_GOAL_RESULT_CHECKS,
            description:
              'Optional self-reported verification checks (at most 8) observed for this goal.',
            items: {
              type: 'object',
              properties: {
                name: {
                  type: 'string',
                  minLength: 1,
                  maxLength: MAX_GOAL_RESULT_CHECK_NAME_LENGTH,
                },
                outcome: {
                  type: 'string',
                  enum: ['passed', 'failed', 'skipped'],
                },
                detail: {
                  type: 'string',
                  minLength: 1,
                  maxLength: MAX_GOAL_RESULT_CHECK_DETAIL_LENGTH,
                },
              },
              required: ['name', 'outcome'],
              additionalProperties: false,
            },
          },
        },
        required: ['summary'],
        additionalProperties: false,
      },
      prepareArguments(rawArgs: unknown) {
        return validateGoalCompleteClaimArgs(rawArgs);
      },
      async execute(toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error('Tool "goal_complete" execution aborted.');
        }
        const claim = validateAndScrubGoalCompleteClaim(rawParams, getSecretValues);
        if (signal?.aborted) {
          throw new Error('Tool "goal_complete" execution aborted.');
        }
        const recorded = sink.onDeclare?.({
          toolCallId,
          toolName: 'goal_complete',
          proposal: {
            targetStatus: 'completed',
            toolName: 'goal_complete',
            text: claim.summary,
            claim,
          },
        });
        if (recorded !== true) {
          throw new Error('Goal declaration "goal_complete" cannot be recorded for this run.');
        }
        return {
          content: [
            {
              type: 'text',
              text: 'Declaration "goal_complete" recorded for end-of-run goal settlement. State transitions apply only after the run completes cleanly.',
            },
          ],
          details: { recorded: true, tool: 'goal_complete' },
        };
      },
    },
  };
}

function buildReasonDeclarationToolRegistration(params: {
  readonly toolName: 'goal_blocked' | 'goal_wait';
  readonly label: string;
  readonly description: string;
  readonly fieldDescription: string;
  readonly sink: GoalDeclarationSink;
  readonly getSecretValues?: () => Iterable<string>;
}): HostToolRegistration {
  const { toolName, label, description, fieldDescription, sink, getSecretValues } = params;
  const fieldName = 'reason';
  const targetStatus = GOAL_TOOL_TARGET_STATUS[toolName];

  return {
    tool: {
      name: toolName,
      label,
      description,
      parameters: {
        type: 'object',
        properties: {
          [fieldName]: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_GOAL_DECLARATION_TEXT_LENGTH,
            description: fieldDescription,
          },
        },
        required: [fieldName],
        additionalProperties: false,
      },
      prepareArguments(rawArgs: unknown) {
        validateDeclarationArgsShape(toolName, fieldName, rawArgs);
        return rawArgs;
      },
      async execute(toolCallId, rawParams, signal) {
        if (signal?.aborted) {
          throw new Error(`Tool "${toolName}" execution aborted.`);
        }
        const validatedText = validateAndScrubDeclarationText(
          toolName,
          fieldName,
          rawParams,
          getSecretValues
        );
        if (signal?.aborted) {
          throw new Error(`Tool "${toolName}" execution aborted.`);
        }
        const recorded = sink.onDeclare?.({
          toolCallId,
          toolName,
          proposal: {
            targetStatus,
            toolName,
            text: validatedText,
          },
        });
        if (recorded !== true) {
          throw new Error(`Goal declaration "${toolName}" cannot be recorded for this run.`);
        }
        return {
          content: [
            {
              type: 'text',
              text: `Declaration "${toolName}" recorded for end-of-run goal settlement. State transitions apply only after the run completes cleanly.`,
            },
          ],
          details: { recorded: true, tool: toolName },
        };
      },
    },
  };
}

/**
 * Creates the built-in Goal declaration tools selected for a session.
 * Never exposes `summary`/`artifacts`/`checks`/`reason` in `observableArgs` or tool outputs.
 */
export function createGoalDeclarationTools(params: {
  readonly enabledTools: ReadonlySet<GoalDeclarationToolName>;
  readonly sink: GoalDeclarationSink;
  readonly getSecretValues?: () => Iterable<string>;
}): readonly HostToolRegistration[] {
  const { enabledTools, sink, getSecretValues } = params;
  const tools: HostToolRegistration[] = [];

  if (enabledTools.has('goal_complete')) {
    tools.push(
      buildGoalCompleteToolRegistration({
        sink,
        ...(getSecretValues !== undefined ? { getSecretValues } : {}),
      })
    );
  }
  if (enabledTools.has('goal_blocked')) {
    tools.push(
      buildReasonDeclarationToolRegistration({
        toolName: 'goal_blocked',
        label: 'Goal Blocked',
        description:
          'Declare that the active session goal is blocked by an obstacle or failure. Takes only { reason } and applies at end-of-run settlement.',
        fieldDescription: 'Concise non-empty explanation of why the active goal is blocked.',
        sink,
        ...(getSecretValues !== undefined ? { getSecretValues } : {}),
      })
    );
  }
  if (enabledTools.has('goal_wait')) {
    tools.push(
      buildReasonDeclarationToolRegistration({
        toolName: 'goal_wait',
        label: 'Goal Wait',
        description:
          'Declare that the active session goal is waiting for external input, confirmation, or dependency. Takes only { reason } and applies at end-of-run settlement.',
        fieldDescription: 'Concise non-empty explanation of what the active goal is waiting on.',
        sink,
        ...(getSecretValues !== undefined ? { getSecretValues } : {}),
      })
    );
  }

  return tools;
}

/**
 * Builds concise temporary usage rules for `transientContext` ONLY when an active Goal is bound
 * and at least one built-in declaration tool is usable on this session instance.
 */
export function buildGoalDeclarationRulesContent(
  usableTools: readonly GoalDeclarationToolName[]
): string {
  const toolSpecs = usableTools.map((name) =>
    name === 'goal_complete'
      ? 'goal_complete({summary, artifacts?, checks?})'
      : `${name}({${GOAL_TOOL_PARAM_KEY[name]}})`
  );
  return [
    `Available goal declaration tool(s): ${toolSpecs.join(', ')}.`,
    'Only call a declaration tool when the active goal genuinely reaches that outcome; plain text never changes goal status.',
    'Do not pass extra fields (such as goalId, revision, sessionId, runId, resultId, provenance, or verification), and do not emit multiple or conflicting declarations in the same turn.',
  ].join('\n');
}

export function freezeGoalSettlement(
  settlement: RuntimeGoalSettlement
): Readonly<RuntimeGoalSettlement> {
  return Object.freeze({ ...settlement });
}

type TrackerCandidate =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'proposal';
      readonly proposal: GoalDeclarationProposal;
      readonly toolCallId: string;
    }
  | {
      readonly kind: 'rejected';
      readonly reason: GoalSettlementRejectionReason;
      readonly proposal?: GoalDeclarationProposal;
    };

export type GoalTrackerSettlementDecision =
  | { readonly action: 'none' }
  | {
      readonly action: 'commit';
      readonly proposal: GoalDeclarationProposal;
      readonly toolCallId: string;
    }
  | {
      readonly action: 'reject';
      readonly reason: GoalSettlementRejectionReason;
      readonly proposal?: GoalDeclarationProposal;
    };

interface StartedToolCallEntry {
  readonly toolCallId: string;
  readonly toolName: string;
  closed: boolean;
}

interface EndedToolCallEntry {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly isError: boolean;
}

/**
 * Per-run turn-batch declaration adjudicator bound to one prompt execution.
 * - Matches raw `toolCallId` verbatim (including Responses `call_...|fc_...` suffixes).
 * - Adjudicates at `turn_end` over the whole assistant message batch so parallel completion order
 *   never affects the outcome (multiple valid declarations in one batch are always rejected).
 * - Distinguishes single-batch closed ordinary-tool anomalies (e.g. duplicate `toolCallId`
 *   across ordinary tool calls in one closed turn) from cross-batch disorder, missing closure,
 *   unattributable events, or declaration-ID collisions.
 * - Context-overflow turns (`toolResultCount === 0` with no tool errors) do not invalidate a prior
 *   valid declaration.
 */
export class GoalRunDeclarationTracker {
  readonly #boundGoal: SessionGoal | undefined;
  readonly #emitGoalSettlement: boolean;
  readonly #enabledDeclarationTools: ReadonlySet<GoalDeclarationToolName>;

  #inTurn = false;
  #runEvidenceCorrupted = false;
  #batchUnmatchedEvent = false;
  #batchDeclarationCollision = false;
  #sawAnyDeclarationAttempt = false;
  readonly #startedCalls: StartedToolCallEntry[] = [];
  readonly #endedCalls: EndedToolCallEntry[] = [];
  readonly #startedIdCounts = new Map<string, number>();
  readonly #executedDeclarations: BuiltInGoalDeclarationRecord[] = [];
  #externalWait: { readonly toolCallId: string; readonly reason: string } | undefined;
  #candidate: TrackerCandidate = { kind: 'none' };

  constructor(params: {
    readonly boundGoal: SessionGoal | undefined;
    readonly enabledDeclarationToolsCount: number;
    readonly enabledDeclarationTools?: ReadonlySet<GoalDeclarationToolName>;
  }) {
    this.#boundGoal = params.boundGoal;
    this.#emitGoalSettlement =
      params.boundGoal !== undefined || params.enabledDeclarationToolsCount > 0;
    this.#enabledDeclarationTools =
      params.enabledDeclarationTools ??
      (params.enabledDeclarationToolsCount > 0 ? new Set(GOAL_DECLARATION_TOOL_NAMES) : new Set());
  }

  get shouldEmitGoalSettlement(): boolean {
    return this.#emitGoalSettlement;
  }

  get boundGoal(): SessionGoal | undefined {
    return this.#boundGoal;
  }

  recordBuiltInExecution(record: BuiltInGoalDeclarationRecord): boolean {
    this.#sawAnyDeclarationAttempt = true;
    if (!this.#inTurn || typeof record.toolCallId !== 'string' || record.toolCallId.length === 0) {
      this.#runEvidenceCorrupted = true;
      return false;
    }
    const hasOpenStart = this.#startedCalls.some(
      (entry) =>
        !entry.closed &&
        entry.toolCallId === record.toolCallId &&
        entry.toolName === record.toolName
    );
    if (!hasOpenStart) {
      this.#runEvidenceCorrupted = true;
      return false;
    }
    const idCount = this.#startedIdCounts.get(record.toolCallId) ?? 0;
    if (
      idCount !== 1 ||
      this.#executedDeclarations.some((d) => d.toolCallId === record.toolCallId)
    ) {
      this.#batchDeclarationCollision = true;
      this.#runEvidenceCorrupted = true;
      return false;
    }
    this.#executedDeclarations.push(record);
    return true;
  }

  recordExternalWait(params: { readonly toolCallId: string; readonly reason: string }): void {
    this.#sawAnyDeclarationAttempt = true;
    this.#externalWait = params;
    if (this.#candidate.kind === 'proposal' && this.#candidate.proposal.toolName !== 'goal_wait') {
      this.#candidate = {
        kind: 'rejected',
        reason: 'conflicting_declarations',
        proposal: this.#candidate.proposal,
      };
    }
  }

  onEngineEvent(event: EngineEvent): void {
    switch (event.type) {
      case 'turn_start':
        if (this.#inTurn) {
          this.#runEvidenceCorrupted = true;
        }
        this.#inTurn = true;
        this.#batchUnmatchedEvent = false;
        this.#batchDeclarationCollision = false;
        this.#startedCalls.length = 0;
        this.#endedCalls.length = 0;
        this.#startedIdCounts.clear();
        this.#executedDeclarations.length = 0;
        break;

      case 'tool_call_start':
        if (
          !this.#inTurn ||
          typeof event.toolCallId !== 'string' ||
          event.toolCallId.length === 0
        ) {
          this.#runEvidenceCorrupted = true;
          return;
        }
        if (
          isGoalDeclarationToolName(event.toolName) &&
          this.#enabledDeclarationTools.has(event.toolName)
        ) {
          this.#sawAnyDeclarationAttempt = true;
        }
        this.#startedCalls.push({
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          closed: false,
        });
        this.#startedIdCounts.set(
          event.toolCallId,
          (this.#startedIdCounts.get(event.toolCallId) ?? 0) + 1
        );
        break;

      case 'tool_call_end': {
        if (
          !this.#inTurn ||
          typeof event.toolCallId !== 'string' ||
          event.toolCallId.length === 0
        ) {
          this.#runEvidenceCorrupted = true;
          return;
        }
        if (
          isGoalDeclarationToolName(event.toolName) &&
          this.#enabledDeclarationTools.has(event.toolName)
        ) {
          this.#sawAnyDeclarationAttempt = true;
        }
        const match = this.#startedCalls.find(
          (entry) =>
            !entry.closed &&
            entry.toolCallId === event.toolCallId &&
            entry.toolName === event.toolName
        );
        if (!match) {
          this.#batchUnmatchedEvent = true;
          return;
        }
        match.closed = true;
        this.#endedCalls.push({
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          isError: event.isError,
        });
        break;
      }

      case 'turn_end':
        this.#finalizeTurnBatch(event.toolResultCount);
        break;

      default:
        break;
    }
  }

  #finalizeTurnBatch(toolResultCount: number): void {
    if (!this.#inTurn) {
      this.#runEvidenceCorrupted = true;
      return;
    }
    this.#inTurn = false;

    const allStartedClosed = this.#startedCalls.every((entry) => entry.closed);
    const countsMatch =
      toolResultCount === this.#endedCalls.length &&
      this.#startedCalls.length === this.#endedCalls.length;

    if (!allStartedClosed || !countsMatch || this.#batchUnmatchedEvent) {
      this.#runEvidenceCorrupted = true;
      if (this.#sawAnyDeclarationAttempt || this.#candidate.kind !== 'none') {
        this.#candidate = { kind: 'rejected', reason: 'incomplete_evidence' };
      }
      return;
    }

    const hasDuplicateId = [...this.#startedIdCounts.values()].some((count) => count > 1);
    const batchInvolvedDeclaration =
      this.#executedDeclarations.length > 0 ||
      this.#batchDeclarationCollision ||
      this.#startedCalls.some(
        (entry) =>
          isGoalDeclarationToolName(entry.toolName) &&
          this.#enabledDeclarationTools.has(entry.toolName)
      );

    if (hasDuplicateId || this.#batchDeclarationCollision) {
      if (batchInvolvedDeclaration) {
        this.#runEvidenceCorrupted = true;
        this.#candidate = { kind: 'rejected', reason: 'incomplete_evidence' };
        return;
      }
      // Single-batch closed ordinary-tool duplicate-ID anomaly: invalidate any earlier
      // proposal so it can never be resurrected, while keeping later clean batches usable.
      if (this.#candidate.kind === 'proposal') {
        this.#candidate = {
          kind: 'rejected',
          reason: 'incomplete_evidence',
          proposal: this.#candidate.proposal,
        };
      }
      return;
    }

    if (this.#runEvidenceCorrupted) {
      if (this.#sawAnyDeclarationAttempt || this.#candidate.kind !== 'none') {
        this.#candidate = { kind: 'rejected', reason: 'incomplete_evidence' };
      }
      return;
    }

    const endedById = new Map<string, EndedToolCallEntry>();
    for (const endRecord of this.#endedCalls) {
      endedById.set(endRecord.toolCallId, endRecord);
    }

    const validDeclarations: BuiltInGoalDeclarationRecord[] = [];
    for (const execRecord of this.#executedDeclarations) {
      const endRecord = endedById.get(execRecord.toolCallId);
      if (!endRecord || endRecord.toolName !== execRecord.toolName) {
        this.#runEvidenceCorrupted = true;
        this.#candidate = { kind: 'rejected', reason: 'incomplete_evidence' };
        return;
      }
      if (!endRecord.isError) {
        validDeclarations.push(execRecord);
      }
    }

    let failedToolCalls = 0;
    for (const endRecord of this.#endedCalls) {
      if (endRecord.isError) {
        failedToolCalls += 1;
      }
    }

    if (validDeclarations.length > 1) {
      this.#candidate = { kind: 'rejected', reason: 'conflicting_declarations' };
      return;
    }

    if (validDeclarations.length === 1) {
      const winner = validDeclarations[0];
      if (!winner) {
        return;
      }
      if (this.#externalWait !== undefined && winner.toolName !== 'goal_wait') {
        this.#candidate = {
          kind: 'rejected',
          reason: 'conflicting_declarations',
          proposal: winner.proposal,
        };
        return;
      }
      if (failedToolCalls > 0) {
        this.#candidate = {
          kind: 'rejected',
          reason: 'tool_failed_in_batch',
          proposal: winner.proposal,
        };
        return;
      }
      this.#candidate = {
        kind: 'proposal',
        proposal: winner.proposal,
        toolCallId: winner.toolCallId,
      };
      return;
    }

    if (failedToolCalls > 0 && this.#candidate.kind === 'proposal') {
      this.#candidate = {
        kind: 'rejected',
        reason: 'tool_failed_after_declaration',
        proposal: this.#candidate.proposal,
      };
    }
  }

  evaluateForSettlement(params: {
    readonly outcome: EngineRunOutcome | 'unknown';
    readonly settled: boolean;
    readonly aborted: boolean;
  }): GoalTrackerSettlementDecision {
    if (this.#inTurn || this.#runEvidenceCorrupted) {
      if (this.#sawAnyDeclarationAttempt || this.#candidate.kind !== 'none') {
        return { action: 'reject', reason: 'incomplete_evidence' };
      }
      return { action: 'none' };
    }

    if (this.#candidate.kind === 'none') {
      if (this.#externalWait !== undefined) {
        if (
          params.outcome === 'completed' &&
          params.settled &&
          !params.aborted &&
          this.#boundGoal
        ) {
          return {
            action: 'commit',
            proposal: {
              targetStatus: 'waiting',
              toolName: 'goal_wait',
              text: this.#externalWait.reason,
            },
            toolCallId: this.#externalWait.toolCallId,
          };
        }
        if (this.#boundGoal) {
          return {
            action: 'reject',
            reason:
              params.outcome !== 'completed' || !params.settled || params.aborted
                ? 'run_not_completed'
                : 'goal_not_bound',
            proposal: {
              targetStatus: 'waiting',
              toolName: 'goal_wait',
              text: this.#externalWait.reason,
            },
          };
        }
      }
      return { action: 'none' };
    }

    if (this.#candidate.kind === 'rejected') {
      return {
        action: 'reject',
        reason: this.#candidate.reason,
        ...(this.#candidate.proposal !== undefined ? { proposal: this.#candidate.proposal } : {}),
      };
    }

    const { proposal } = this.#candidate;
    if (params.outcome !== 'completed' || !params.settled || params.aborted) {
      return {
        action: 'reject',
        reason: 'run_not_completed',
        proposal,
      };
    }

    if (!this.#boundGoal) {
      return {
        action: 'reject',
        reason: 'goal_not_bound',
        proposal,
      };
    }

    return {
      action: 'commit',
      proposal,
      toolCallId: this.#candidate.toolCallId,
    };
  }

  buildNonCommittedSettlement(params: {
    readonly outcome: EngineRunOutcome | 'unknown';
    readonly settled: boolean;
    readonly aborted: boolean;
  }): Readonly<RuntimeGoalSettlement> | undefined {
    if (!this.#emitGoalSettlement) {
      return undefined;
    }
    const decision = this.evaluateForSettlement(params);
    if (decision.action === 'none') {
      return freezeGoalSettlement({ status: 'no_proposal' });
    }
    const proposal = decision.action === 'commit' ? decision.proposal : decision.proposal;
    const reason = decision.action === 'commit' ? 'run_not_completed' : decision.reason;
    return freezeGoalSettlement({
      status: 'rejected',
      reason,
      ...(this.#boundGoal !== undefined ? { goalId: this.#boundGoal.goalId } : {}),
      ...(proposal !== undefined
        ? { targetStatus: proposal.targetStatus, toolName: proposal.toolName }
        : {}),
    });
  }
}
