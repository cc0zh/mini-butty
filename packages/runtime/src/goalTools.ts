import type { EngineEvent, EngineRunOutcome, HostToolRegistration } from '@mini-butty/engine';
import { RuntimeError } from './errors.js';
import type {
  GoalDeclarationToolName,
  GoalSettlementRejectionReason,
  RuntimeGoalSettlement,
  SessionGoal,
} from './types.js';

export const GOAL_DECLARATION_TOOL_NAMES = [
  'goal_complete',
  'goal_blocked',
  'goal_wait',
] as const satisfies readonly GoalDeclarationToolName[];

export const MAX_GOAL_DECLARATION_TEXT_LENGTH = 4_000;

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

function scrubRegisteredSecrets(text: string, getSecretValues?: () => Iterable<string>): string {
  if (!getSecretValues) {
    return text;
  }
  const secrets = new Set<string>();
  for (const value of getSecretValues()) {
    if (typeof value === 'string' && value.length >= 3) {
      secrets.add(value);
    }
  }
  if (secrets.size === 0) {
    return text;
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  let scrubbed = text;
  for (const secret of ordered) {
    if (scrubbed.includes(secret)) {
      scrubbed = scrubbed.split(secret).join('[REDACTED]');
    }
  }
  return scrubbed;
}

function validateDeclarationArgsShape(
  toolName: GoalDeclarationToolName,
  fieldName: 'summary' | 'reason',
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
  toolName: GoalDeclarationToolName,
  fieldName: 'summary' | 'reason',
  rawParams: unknown,
  getSecretValues?: () => Iterable<string>
): string {
  const rawValue = validateDeclarationArgsShape(toolName, fieldName, rawParams);
  if (
    rawValue.includes('\0') ||
    rawValue.trim().length === 0 ||
    rawValue.length > MAX_GOAL_DECLARATION_TEXT_LENGTH
  ) {
    throw new Error(
      `Invalid ${toolName} arguments: "${fieldName}" must be a non-empty, non-whitespace string without NUL bytes and at most ${MAX_GOAL_DECLARATION_TEXT_LENGTH} characters.`
    );
  }
  const scrubbed = scrubRegisteredSecrets(rawValue, getSecretValues);
  if (scrubbed.includes('\0') || scrubbed.trim().length === 0) {
    throw new Error(
      `Invalid ${toolName} arguments: "${fieldName}" cannot be blank after sanitization.`
    );
  }
  return scrubbed;
}

function buildDeclarationToolRegistration(params: {
  readonly toolName: GoalDeclarationToolName;
  readonly label: string;
  readonly description: string;
  readonly fieldDescription: string;
  readonly sink: GoalDeclarationSink;
  readonly getSecretValues?: () => Iterable<string>;
}): HostToolRegistration {
  const { toolName, label, description, fieldDescription, sink, getSecretValues } = params;
  const fieldName = GOAL_TOOL_PARAM_KEY[toolName];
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
 * Never exposes `summary`/`reason` in `observableArgs` or tool outputs.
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
      buildDeclarationToolRegistration({
        toolName: 'goal_complete',
        label: 'Goal Complete',
        description:
          'Declare that the active session goal is completed. Takes only { summary } and applies at end-of-run settlement.',
        fieldDescription: 'Concise non-empty completion summary for the active session goal.',
        sink,
        ...(getSecretValues !== undefined ? { getSecretValues } : {}),
      })
    );
  }
  if (enabledTools.has('goal_blocked')) {
    tools.push(
      buildDeclarationToolRegistration({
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
      buildDeclarationToolRegistration({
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
  const toolSpecs = usableTools.map((name) => `${name}({${GOAL_TOOL_PARAM_KEY[name]}})`);
  return [
    `Available goal declaration tool(s): ${toolSpecs.join(', ')}.`,
    'Only call a declaration tool when the active goal genuinely reaches that outcome; plain text never changes goal status.',
    'Do not pass extra fields (such as goalId, revision, sessionId, or runId), and do not emit multiple or conflicting declarations in the same turn.',
  ].join('\n');
}

export function freezeGoalSettlement(
  settlement: RuntimeGoalSettlement
): Readonly<RuntimeGoalSettlement> {
  return Object.freeze({ ...settlement });
}

type TrackerCandidate =
  | { readonly kind: 'none' }
  | { readonly kind: 'proposal'; readonly proposal: GoalDeclarationProposal }
  | {
      readonly kind: 'rejected';
      readonly reason: GoalSettlementRejectionReason;
      readonly proposal?: GoalDeclarationProposal;
    };

export type GoalTrackerSettlementDecision =
  | { readonly action: 'none' }
  | { readonly action: 'commit'; readonly proposal: GoalDeclarationProposal }
  | {
      readonly action: 'reject';
      readonly reason: GoalSettlementRejectionReason;
      readonly proposal?: GoalDeclarationProposal;
    };

/**
 * Per-run turn-batch declaration adjudicator bound to one prompt execution.
 * - Matches raw `toolCallId` verbatim (including Responses `call_...|fc_...` suffixes).
 * - Adjudicates at `turn_end` over the whole assistant message batch so parallel completion order
 *   never affects the outcome (multiple valid declarations in one batch are always rejected).
 * - Invalid-format/denied calls do not count as valid declarations; any failed tool call in the
 *   same batch or after a valid declaration invalidates that declaration until a clean newer batch
 *   submits a valid declaration.
 * - Context-overflow turns (`toolResultCount === 0` with no tool errors) do not invalidate a prior
 *   valid declaration.
 */
export class GoalRunDeclarationTracker {
  readonly #boundGoal: SessionGoal | undefined;
  readonly #emitGoalSettlement: boolean;

  #inTurn = false;
  #corruptedEvidence = false;
  #batchDuplicateCallId = false;
  #sawAnyDeclarationRecord = false;
  readonly #startedCalls = new Map<string, string>();
  readonly #endedCalls = new Map<
    string,
    { readonly toolName: string; readonly isError: boolean }
  >();
  readonly #executedDeclarations = new Map<string, BuiltInGoalDeclarationRecord>();
  #candidate: TrackerCandidate = { kind: 'none' };

  constructor(params: {
    readonly boundGoal: SessionGoal | undefined;
    readonly enabledDeclarationToolsCount: number;
  }) {
    this.#boundGoal = params.boundGoal;
    this.#emitGoalSettlement =
      params.boundGoal !== undefined || params.enabledDeclarationToolsCount > 0;
  }

  get shouldEmitGoalSettlement(): boolean {
    return this.#emitGoalSettlement;
  }

  get boundGoal(): SessionGoal | undefined {
    return this.#boundGoal;
  }

  recordBuiltInExecution(record: BuiltInGoalDeclarationRecord): boolean {
    this.#sawAnyDeclarationRecord = true;
    if (!this.#inTurn || typeof record.toolCallId !== 'string' || record.toolCallId.length === 0) {
      this.#corruptedEvidence = true;
      return false;
    }
    const startedToolName = this.#startedCalls.get(record.toolCallId);
    if (
      startedToolName !== record.toolName ||
      this.#executedDeclarations.has(record.toolCallId) ||
      this.#endedCalls.has(record.toolCallId)
    ) {
      this.#corruptedEvidence = true;
      return false;
    }
    this.#executedDeclarations.set(record.toolCallId, record);
    return true;
  }

  onEngineEvent(event: EngineEvent): void {
    switch (event.type) {
      case 'turn_start':
        if (this.#inTurn) {
          this.#corruptedEvidence = true;
        }
        this.#inTurn = true;
        this.#batchDuplicateCallId = false;
        this.#startedCalls.clear();
        this.#endedCalls.clear();
        this.#executedDeclarations.clear();
        break;

      case 'tool_call_start':
        if (
          !this.#inTurn ||
          typeof event.toolCallId !== 'string' ||
          event.toolCallId.length === 0
        ) {
          this.#corruptedEvidence = true;
          return;
        }
        if (this.#startedCalls.has(event.toolCallId)) {
          this.#batchDuplicateCallId = true;
          return;
        }
        this.#startedCalls.set(event.toolCallId, event.toolName);
        break;

      case 'tool_call_end': {
        if (
          !this.#inTurn ||
          typeof event.toolCallId !== 'string' ||
          event.toolCallId.length === 0
        ) {
          this.#corruptedEvidence = true;
          return;
        }
        const startedName = this.#startedCalls.get(event.toolCallId);
        if (
          startedName === undefined ||
          startedName !== event.toolName ||
          this.#endedCalls.has(event.toolCallId)
        ) {
          this.#corruptedEvidence = true;
          return;
        }
        this.#endedCalls.set(event.toolCallId, {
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
      this.#corruptedEvidence = true;
      return;
    }
    this.#inTurn = false;

    if (
      this.#corruptedEvidence ||
      this.#batchDuplicateCallId ||
      this.#startedCalls.size !== this.#endedCalls.size ||
      toolResultCount !== this.#endedCalls.size
    ) {
      this.#corruptedEvidence = true;
      if (this.#sawAnyDeclarationRecord || this.#candidate.kind !== 'none') {
        this.#candidate = { kind: 'rejected', reason: 'incomplete_evidence' };
      }
      return;
    }

    const validDeclarations: BuiltInGoalDeclarationRecord[] = [];
    for (const [toolCallId, execRecord] of this.#executedDeclarations.entries()) {
      const endRecord = this.#endedCalls.get(toolCallId);
      if (!endRecord || endRecord.toolName !== execRecord.toolName) {
        this.#corruptedEvidence = true;
        this.#candidate = { kind: 'rejected', reason: 'incomplete_evidence' };
        return;
      }
      if (!endRecord.isError) {
        validDeclarations.push(execRecord);
      }
    }

    let failedToolCalls = 0;
    for (const endRecord of this.#endedCalls.values()) {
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
      if (failedToolCalls > 0) {
        this.#candidate = {
          kind: 'rejected',
          reason: 'tool_failed_in_batch',
          proposal: winner.proposal,
        };
        return;
      }
      this.#candidate = { kind: 'proposal', proposal: winner.proposal };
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
    if (this.#inTurn || this.#corruptedEvidence) {
      if (this.#sawAnyDeclarationRecord || this.#candidate.kind !== 'none') {
        return { action: 'reject', reason: 'incomplete_evidence' };
      }
      return { action: 'none' };
    }

    if (this.#candidate.kind === 'none') {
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

    return { action: 'commit', proposal };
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
