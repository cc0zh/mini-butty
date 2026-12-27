import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ObservedToolCall, ToolExecutionStage } from '@mini-butty/engine';
import { RuntimeError, type RuntimeErrorCode } from './errors.js';
import {
  isPlainObject,
  validateIdentifier,
  validateWorkspace,
  verifySessionOwnership,
  writeJsonAtomically,
} from './storage.js';
import type {
  GetExecutionTraceOptions,
  GetExecutionTraceResult,
  ListExecutionTracesOptions,
  ListExecutionTracesResult,
  ResolveExecutionChainOptions,
  ResolveExecutionChainResult,
  RuntimeEntryAssociationStatus,
  RuntimeExecutionToolTrace,
  RuntimeExecutionTrace,
  RuntimeIndexFile,
  RuntimeRunOrigin,
  RuntimeRunStage,
  RuntimeTracesFile,
} from './types.js';

export const TRACES_FILENAME = 'traces.json';
export const MAX_TRACE_RECORDS_PER_SESSION = 64;
export const MAX_TOOL_TRACE_ITEMS_PER_RUN = 64;
export const DEFAULT_LIST_TRACES_LIMIT = 20;
export const MAX_LIST_TRACES_LIMIT = 64;

const VALID_RUN_KINDS = new Set(['prompt', 'compact']);
const VALID_RUN_ORIGINS = new Set<RuntimeRunOrigin>([
  'user',
  'internal_continuation',
  'host_background',
]);
const VALID_RUN_OUTCOMES = new Set(['completed', 'aborted', 'failed', 'unknown']);
const VALID_RUN_STAGES = new Set<RuntimeRunStage>([
  'pre_host',
  'run_started',
  'in_host',
  'host_finished',
  'post_host_settlement',
  'unload_timeout',
]);
const VALID_ENTRY_ASSOCIATIONS = new Set<RuntimeEntryAssociationStatus>([
  'associated',
  'none',
  'unprovable',
  'unknown',
]);
const VALID_TOOL_STAGES = new Set<ToolExecutionStage>([
  'preparation',
  'pre_check',
  'policy',
  'approval',
  'binding_check',
  'execution',
]);
const VALID_TOOL_OUTCOMES = new Set(['succeeded', 'failed']);

const ALLOWED_TRACE_FILE_KEYS = new Set(['schemaVersion', 'updatedAt', 'sessions']);
const ALLOWED_TRACE_RECORD_KEYS = new Set([
  'executionId',
  'sessionId',
  'projectId',
  'workspace',
  'kind',
  'origin',
  'runId',
  'deliveryId',
  'executed',
  'outcome',
  'settled',
  'interrupted',
  'stage',
  'reasonCode',
  'stopReason',
  'errorCode',
  'startedAt',
  'settledAt',
  'durationMs',
  'compacted',
  'usage',
  'compactionUsage',
  'inputCache',
  'compactions',
  'tools',
  'toolsTruncated',
  'assistantEntryIds',
  'entryAssociation',
  'goalId',
  'goalRevision',
  'goalSettlement',
  'autoContinuation',
  'externalWaitRequested',
]);
const ALLOWED_TOOL_TRACE_KEYS = new Set([
  'toolCallId',
  'toolName',
  'enteredExecution',
  'stage',
  'isError',
  'outcome',
  'reasonCode',
  'durationMs',
]);

function isNonEmptySafeString(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0') && value.trim().length > 0;
}

function validateNonEmptyQueryParam(name: string, value: string): string {
  if (typeof value !== 'string' || value.includes('\0') || value.trim().length === 0) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Invalid ${name}: expected a non-empty string without NUL bytes.`
    );
  }
  return value.trim();
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Invalid ${context}: unexpected key "${key}".`);
    }
  }
}

function validateToolTrace(raw: unknown, index: number): RuntimeExecutionToolTrace {
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid tool trace at index ${index}.`);
  }
  assertAllowedKeys(raw, ALLOWED_TOOL_TRACE_KEYS, `tool trace[${index}]`);
  if (
    !isNonEmptySafeString(raw.toolCallId) ||
    !isNonEmptySafeString(raw.toolName) ||
    typeof raw.enteredExecution !== 'boolean' ||
    typeof raw.stage !== 'string' ||
    !VALID_TOOL_STAGES.has(raw.stage as ToolExecutionStage) ||
    typeof raw.isError !== 'boolean' ||
    typeof raw.outcome !== 'string' ||
    !VALID_TOOL_OUTCOMES.has(raw.outcome)
  ) {
    throw new Error(`Malformed tool trace fields at index ${index}.`);
  }
  if (raw.reasonCode !== undefined && !isNonEmptySafeString(raw.reasonCode)) {
    throw new Error(`Invalid tool trace reasonCode at index ${index}.`);
  }
  if (
    raw.durationMs !== undefined &&
    (typeof raw.durationMs !== 'number' || !Number.isFinite(raw.durationMs) || raw.durationMs < 0)
  ) {
    throw new Error(`Invalid tool trace durationMs at index ${index}.`);
  }
  return Object.freeze({
    toolCallId: raw.toolCallId,
    toolName: raw.toolName,
    enteredExecution: raw.enteredExecution,
    stage: raw.stage as ToolExecutionStage,
    isError: raw.isError,
    outcome: raw.outcome as 'succeeded' | 'failed',
    ...(raw.reasonCode !== undefined ? { reasonCode: raw.reasonCode } : {}),
    ...(raw.durationMs !== undefined ? { durationMs: raw.durationMs } : {}),
  });
}

function validateTraceRecord(raw: unknown, sessionIdKey: string): RuntimeExecutionTrace {
  if (!isPlainObject(raw)) {
    throw new Error(`Invalid trace record for session "${sessionIdKey}".`);
  }
  assertAllowedKeys(raw, ALLOWED_TRACE_RECORD_KEYS, `trace record (${sessionIdKey})`);

  if (
    !isNonEmptySafeString(raw.executionId) ||
    raw.sessionId !== sessionIdKey ||
    !isNonEmptySafeString(raw.projectId) ||
    !isNonEmptySafeString(raw.workspace) ||
    typeof raw.kind !== 'string' ||
    !VALID_RUN_KINDS.has(raw.kind) ||
    !isNonEmptySafeString(raw.runId) ||
    typeof raw.executed !== 'boolean' ||
    typeof raw.outcome !== 'string' ||
    !VALID_RUN_OUTCOMES.has(raw.outcome) ||
    typeof raw.settled !== 'boolean' ||
    typeof raw.interrupted !== 'boolean' ||
    typeof raw.stage !== 'string' ||
    !VALID_RUN_STAGES.has(raw.stage as RuntimeRunStage) ||
    !isNonEmptySafeString(raw.reasonCode) ||
    !isNonEmptySafeString(raw.startedAt) ||
    !isNonEmptySafeString(raw.settledAt) ||
    typeof raw.entryAssociation !== 'string' ||
    !VALID_ENTRY_ASSOCIATIONS.has(raw.entryAssociation as RuntimeEntryAssociationStatus) ||
    !Array.isArray(raw.assistantEntryIds)
  ) {
    throw new Error(`Malformed trace record fields for session "${sessionIdKey}".`);
  }

  if (
    raw.origin !== undefined &&
    (typeof raw.origin !== 'string' || !VALID_RUN_ORIGINS.has(raw.origin as RuntimeRunOrigin))
  ) {
    throw new Error(`Invalid trace origin for session "${sessionIdKey}".`);
  }
  if (raw.deliveryId !== undefined && !isNonEmptySafeString(raw.deliveryId)) {
    throw new Error(`Invalid trace deliveryId for session "${sessionIdKey}".`);
  }
  if (raw.externalWaitRequested !== undefined && typeof raw.externalWaitRequested !== 'boolean') {
    throw new Error(`Invalid trace externalWaitRequested for session "${sessionIdKey}".`);
  }
  if (
    raw.durationMs !== undefined &&
    (typeof raw.durationMs !== 'number' || !Number.isFinite(raw.durationMs) || raw.durationMs < 0)
  ) {
    throw new Error(`Invalid trace durationMs for session "${sessionIdKey}".`);
  }
  if (raw.assistantEntryIds.length > 256) {
    throw new Error(`Exceeded assistantEntryIds bound for session "${sessionIdKey}".`);
  }
  for (const entryId of raw.assistantEntryIds) {
    if (!isNonEmptySafeString(entryId)) {
      throw new Error(`Invalid assistantEntryId for session "${sessionIdKey}".`);
    }
  }

  let validatedTools: readonly RuntimeExecutionToolTrace[] | undefined;
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools) || raw.tools.length > MAX_TOOL_TRACE_ITEMS_PER_RUN) {
      throw new Error(`Invalid tools list in trace for session "${sessionIdKey}".`);
    }
    validatedTools = Object.freeze(raw.tools.map((item, idx) => validateToolTrace(item, idx)));
  }

  const cloned = structuredClone(raw) as unknown as RuntimeExecutionTrace;
  return Object.freeze({
    ...cloned,
    assistantEntryIds: Object.freeze([...cloned.assistantEntryIds]),
    ...(validatedTools !== undefined ? { tools: validatedTools } : {}),
  });
}

function cloneFrozenTrace(trace: RuntimeExecutionTrace): RuntimeExecutionTrace {
  const cloned = structuredClone(trace);
  return Object.freeze({
    ...cloned,
    assistantEntryIds: Object.freeze([...cloned.assistantEntryIds]),
    ...(cloned.tools !== undefined
      ? { tools: Object.freeze(cloned.tools.map((item) => Object.freeze({ ...item }))) }
      : {}),
    ...(cloned.goalSettlement !== undefined
      ? { goalSettlement: Object.freeze({ ...cloned.goalSettlement }) }
      : {}),
    ...(cloned.autoContinuation !== undefined
      ? { autoContinuation: Object.freeze({ ...cloned.autoContinuation }) }
      : {}),
  });
}

function readTracesFileIfExists(dataDir: string): RuntimeTracesFile {
  const tracePath = join(dataDir, TRACES_FILENAME);
  if (!existsSync(tracePath)) {
    return {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      sessions: {},
    };
  }

  const rawText = readFileSync(tracePath, 'utf8');
  if (rawText.trim().length === 0) {
    throw new Error('Empty traces.json');
  }
  const parsed: unknown = JSON.parse(rawText);
  if (!isPlainObject(parsed)) {
    throw new Error('traces.json root must be an object.');
  }
  assertAllowedKeys(parsed, ALLOWED_TRACE_FILE_KEYS, 'traces.json');
  if (
    parsed.schemaVersion !== 1 ||
    !isNonEmptySafeString(parsed.updatedAt) ||
    !isPlainObject(parsed.sessions)
  ) {
    throw new Error('traces.json invalid header/schemaVersion.');
  }

  const sessions: Record<string, readonly RuntimeExecutionTrace[]> = {};
  for (const [sessionId, list] of Object.entries(parsed.sessions)) {
    if (!Array.isArray(list) || list.length > MAX_TRACE_RECORDS_PER_SESSION) {
      throw new Error(`traces.json invalid list for session "${sessionId}".`);
    }
    sessions[sessionId] = list.map((item) => validateTraceRecord(item, sessionId));
  }

  return {
    schemaVersion: 1,
    updatedAt: parsed.updatedAt,
    sessions,
  };
}

export function buildCompactToolTraces(toolCalls: readonly ObservedToolCall[]): {
  readonly tools?: readonly RuntimeExecutionToolTrace[];
  readonly toolsTruncated?: boolean;
} {
  if (toolCalls.length === 0) {
    return {};
  }
  const toolsTruncated = toolCalls.length > MAX_TOOL_TRACE_ITEMS_PER_RUN;
  const bounded = toolCalls.slice(0, MAX_TOOL_TRACE_ITEMS_PER_RUN).map((call) =>
    Object.freeze({
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      enteredExecution: call.enteredExecution === true,
      stage: call.executionStage ?? (call.enteredExecution ? 'execution' : 'preparation'),
      isError: call.isError,
      outcome: (call.isError ? 'failed' : 'succeeded') as 'succeeded' | 'failed',
      ...(call.reasonCode !== undefined ? { reasonCode: call.reasonCode } : {}),
      ...(typeof call.durationMs === 'number' && Number.isFinite(call.durationMs)
        ? { durationMs: call.durationMs }
        : {}),
    })
  );
  return {
    tools: Object.freeze(bounded),
    ...(toolsTruncated ? { toolsTruncated: true } : {}),
  };
}

export type RecordTraceOutcome =
  | { readonly recorded: true }
  | {
      readonly recorded: false;
      readonly reason: 'trace_store_corrupt' | 'write_failed' | 'closed';
      readonly errorCode?: RuntimeErrorCode;
    };

/**
 * Bounded, fault-isolated serialized store for `<dataDir>/traces.json`.
 * Never blocks runtime startup, never triggers tool replay, never mutates Goals/index,
 * and never stores prompts, message bodies, tool args/results, transient context, or secrets.
 */
export class SerializedTraceStore {
  readonly #dataDir: string;
  readonly #getIndexSnapshot: () => RuntimeIndexFile;
  #tail: Promise<void> = Promise.resolve();
  #cached: RuntimeTracesFile;
  #corrupt: boolean;
  #closed = false;

  constructor(dataDir: string, getIndexSnapshot: () => RuntimeIndexFile) {
    this.#dataDir = dataDir;
    this.#getIndexSnapshot = getIndexSnapshot;
    try {
      this.#cached = readTracesFileIfExists(dataDir);
      this.#corrupt = false;
    } catch {
      this.#corrupt = true;
      this.#cached = {
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        sessions: {},
      };
    }
  }

  get isCorrupt(): boolean {
    return this.#corrupt;
  }

  async tryRecordTrace(trace: RuntimeExecutionTrace): Promise<RecordTraceOutcome> {
    if (this.#closed) {
      return { recorded: false, reason: 'closed' };
    }
    if (this.#corrupt) {
      return { recorded: false, reason: 'trace_store_corrupt' };
    }

    let outcome: RecordTraceOutcome = { recorded: false, reason: 'write_failed' };
    const run = this.#tail.then(() => {
      if (this.#closed) {
        outcome = { recorded: false, reason: 'closed' };
        return;
      }
      if (this.#corrupt) {
        outcome = { recorded: false, reason: 'trace_store_corrupt' };
        return;
      }
      const nextSessions: Record<string, readonly RuntimeExecutionTrace[]> = {};
      const knownSessions = this.#getIndexSnapshot().sessions;
      for (const [sid, list] of Object.entries(this.#cached.sessions)) {
        if (Object.hasOwn(knownSessions, sid) || sid === trace.sessionId) {
          nextSessions[sid] = list;
        }
      }

      const existingList = nextSessions[trace.sessionId] ?? [];
      const frozenTrace = cloneFrozenTrace(trace);
      const combined = [...existingList, frozenTrace];
      const bounded =
        combined.length > MAX_TRACE_RECORDS_PER_SESSION
          ? combined.slice(combined.length - MAX_TRACE_RECORDS_PER_SESSION)
          : combined;
      nextSessions[trace.sessionId] = bounded;

      const nextFile: RuntimeTracesFile = {
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        sessions: nextSessions,
      };
      try {
        writeJsonAtomically(join(this.#dataDir, TRACES_FILENAME), nextFile, 'runtime traces');
        this.#cached = nextFile;
        outcome = { recorded: true };
      } catch (error) {
        outcome = {
          recorded: false,
          reason: 'write_failed',
          errorCode: error instanceof RuntimeError ? error.code : 'WRITE_FAILED',
        };
      }
    });

    this.#tail = run.then(
      () => undefined,
      () => undefined
    );
    await run;
    return outcome;
  }

  getExecutionTrace(options: GetExecutionTraceOptions): GetExecutionTraceResult {
    if (!options || typeof options !== 'object') {
      throw new RuntimeError('INVALID_CONFIG', 'getExecutionTrace options object is required.');
    }
    const projectId = validateIdentifier('projectId', options.projectId);
    const sessionId = validateIdentifier('sessionId', options.sessionId);
    const workspace =
      options.workspace !== undefined ? validateWorkspace(options.workspace) : undefined;

    if (options.executionId === undefined) {
      throw new RuntimeError('INVALID_CONFIG', 'getExecutionTrace requires executionId.');
    }
    const executionId = validateNonEmptyQueryParam('executionId', options.executionId);
    const runId =
      options.runId !== undefined ? validateNonEmptyQueryParam('runId', options.runId) : undefined;
    const deliveryId =
      options.deliveryId !== undefined
        ? validateNonEmptyQueryParam('deliveryId', options.deliveryId)
        : undefined;

    const record = this.#getIndexSnapshot().sessions[sessionId];
    if (!record) {
      throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
    }
    verifySessionOwnership(record, projectId, workspace);

    if (this.#corrupt) {
      return { status: 'unavailable', reason: 'trace_store_corrupt' };
    }

    const sessionTraces = this.#cached.sessions[sessionId] ?? [];
    const matches = sessionTraces.filter((trace) => {
      if (executionId !== undefined && trace.executionId !== executionId) {
        return false;
      }
      if (runId !== undefined && trace.runId !== runId) {
        return false;
      }
      if (deliveryId !== undefined && trace.deliveryId !== deliveryId) {
        return false;
      }
      return true;
    });

    if (matches.length === 0) {
      return { status: 'not_found' };
    }
    if (matches.length > 1) {
      return {
        status: 'ambiguous',
        matchingExecutionIds: Object.freeze(matches.map((item) => item.executionId)),
      };
    }
    const single = matches[0];
    if (!single) {
      return { status: 'not_found' };
    }
    return {
      status: 'found',
      trace: cloneFrozenTrace(single),
    };
  }

  listExecutionTraces(options: ListExecutionTracesOptions): ListExecutionTracesResult {
    if (!options || typeof options !== 'object') {
      throw new RuntimeError('INVALID_CONFIG', 'listExecutionTraces options object is required.');
    }
    const projectId = validateIdentifier('projectId', options.projectId);
    const sessionId = validateIdentifier('sessionId', options.sessionId);
    const workspace =
      options.workspace !== undefined ? validateWorkspace(options.workspace) : undefined;

    let limit = DEFAULT_LIST_TRACES_LIMIT;
    if (options.limit !== undefined) {
      if (
        typeof options.limit !== 'number' ||
        !Number.isSafeInteger(options.limit) ||
        options.limit < 1 ||
        options.limit > MAX_LIST_TRACES_LIMIT
      ) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          `Invalid limit "${String(options.limit)}": expected an integer between 1 and ${MAX_LIST_TRACES_LIMIT}.`
        );
      }
      limit = options.limit;
    }

    const runId =
      options.runId !== undefined ? validateNonEmptyQueryParam('runId', options.runId) : undefined;
    const deliveryId =
      options.deliveryId !== undefined
        ? validateNonEmptyQueryParam('deliveryId', options.deliveryId)
        : undefined;

    const record = this.#getIndexSnapshot().sessions[sessionId];
    if (!record) {
      throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
    }
    verifySessionOwnership(record, projectId, workspace);

    if (this.#corrupt) {
      return Object.freeze({
        status: 'unavailable' as const,
        reason: 'trace_store_corrupt' as const,
        traces: Object.freeze([]),
        hasMore: false,
      });
    }

    const sessionTraces = this.#cached.sessions[sessionId] ?? [];
    const filtered = sessionTraces.filter((trace) => {
      if (runId !== undefined && trace.runId !== runId) {
        return false;
      }
      if (deliveryId !== undefined && trace.deliveryId !== deliveryId) {
        return false;
      }
      return true;
    });

    const newestFirst = [...filtered].reverse();
    const sliced = newestFirst.slice(0, limit).map(cloneFrozenTrace);
    return Object.freeze({
      status: 'ok' as const,
      traces: Object.freeze(sliced),
      hasMore: newestFirst.length > limit,
    });
  }

  resolveExecutionChain(options: ResolveExecutionChainOptions): ResolveExecutionChainResult {
    if (!options || typeof options !== 'object') {
      throw new RuntimeError('INVALID_CONFIG', 'resolveExecutionChain options object is required.');
    }
    const projectId = validateIdentifier('projectId', options.projectId);
    const sessionId = validateIdentifier('sessionId', options.sessionId);
    const workspace =
      options.workspace !== undefined ? validateWorkspace(options.workspace) : undefined;
    const deliveryId =
      options.deliveryId !== undefined
        ? validateNonEmptyQueryParam('deliveryId', options.deliveryId)
        : undefined;
    const originExecutionId =
      options.originExecutionId !== undefined
        ? validateNonEmptyQueryParam('originExecutionId', options.originExecutionId)
        : undefined;
    const executionId =
      options.executionId !== undefined
        ? validateNonEmptyQueryParam('executionId', options.executionId)
        : undefined;
    const expectedGoalId =
      options.expectedGoalId !== undefined
        ? validateNonEmptyQueryParam('expectedGoalId', options.expectedGoalId)
        : undefined;

    const record = this.#getIndexSnapshot().sessions[sessionId];
    if (!record) {
      throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
    }
    verifySessionOwnership(record, projectId, workspace);

    if (this.#corrupt) {
      return Object.freeze({
        status: 'unavailable' as const,
        reason: 'trace_store_corrupt' as const,
      });
    }

    const chronological = this.#cached.sessions[sessionId] ?? [];
    let anchorIdx =
      deliveryId !== undefined ? chronological.findIndex((t) => t.deliveryId === deliveryId) : -1;
    if (anchorIdx < 0 && originExecutionId !== undefined) {
      anchorIdx = chronological.findIndex((t) => t.executionId === originExecutionId);
    }
    if (anchorIdx < 0 && executionId !== undefined) {
      anchorIdx = chronological.findIndex((t) => t.executionId === executionId);
    }

    if (anchorIdx >= 0) {
      const anchor = chronological[anchorIdx];
      if (!anchor) {
        return Object.freeze({
          status: 'not_found' as const,
          hasUntrackedPromptInWindow: false,
        });
      }
      const promptTail = chronological.slice(anchorIdx + 1).filter((t) => t.kind === 'prompt');
      let prevTrace: RuntimeExecutionTrace = anchor;
      const chainTraces: RuntimeExecutionTrace[] = [anchor];

      for (const nextTrace of promptTail) {
        const expectedGoalRevision =
          prevTrace.autoContinuation?.goalRevision ?? prevTrace.goalRevision;
        const validContinuation =
          expectedGoalId !== undefined &&
          nextTrace.origin === 'internal_continuation' &&
          nextTrace.goalId === expectedGoalId &&
          prevTrace.autoContinuation?.status === 'scheduled' &&
          prevTrace.autoContinuation.goalId === expectedGoalId &&
          (expectedGoalRevision === undefined || nextTrace.goalRevision === expectedGoalRevision);

        if (!validContinuation) {
          const frozenChain = Object.freeze(chainTraces.map(cloneFrozenTrace));
          return Object.freeze({
            status: 'untracked_execution' as const,
            anchor: frozenChain[0] ?? cloneFrozenTrace(anchor),
            chain: frozenChain,
            untrackedTrace: cloneFrozenTrace(nextTrace),
          });
        }
        chainTraces.push(nextTrace);
        prevTrace = nextTrace;
      }

      const frozenChain = Object.freeze(chainTraces.map(cloneFrozenTrace));
      const frozenAnchor = frozenChain[0] ?? cloneFrozenTrace(anchor);
      const frozenFinal = frozenChain[frozenChain.length - 1] ?? frozenAnchor;
      return Object.freeze({
        status: 'resolved' as const,
        anchor: frozenAnchor,
        finalTrace: frozenFinal,
        chain: frozenChain,
      });
    }

    const knownDeliverySet = new Set<string>(options.knownDeliveryIds ?? []);
    if (deliveryId !== undefined) {
      knownDeliverySet.add(deliveryId);
    }
    const knownExecutionSet = new Set<string>(options.knownExecutionIds ?? []);
    if (originExecutionId !== undefined) {
      knownExecutionSet.add(originExecutionId);
    }
    if (executionId !== undefined) {
      knownExecutionSet.add(executionId);
    }

    const promptTraces = chronological.filter((t) => t.kind === 'prompt');
    const hasUntrackedPromptInWindow = promptTraces.some((t) => {
      if (
        (t.deliveryId !== undefined && knownDeliverySet.has(t.deliveryId)) ||
        knownExecutionSet.has(t.executionId)
      ) {
        return false;
      }
      if (executionId !== undefined) {
        return true;
      }
      return options.acceptedAt !== undefined ? t.startedAt >= options.acceptedAt : true;
    });

    return Object.freeze({
      status: 'not_found' as const,
      hasUntrackedPromptInWindow,
    });
  }

  async flush(): Promise<void> {
    await this.#tail;
  }

  close(): void {
    this.#closed = true;
  }
}
