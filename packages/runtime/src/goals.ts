import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RuntimeError } from './errors.js';
import type { SessionRegistry } from './registry.js';
import {
  isPlainObject,
  validateIdentifier,
  validateWorkspace,
  verifySessionOwnership,
  workspacesEqual,
  writeJsonAtomically,
} from './storage.js';
import type {
  CreateSessionGoalOptions,
  GetSessionGoalOptions,
  ListSessionGoalsFilter,
  PersistedSessionRecord,
  RuntimeGoalsFile,
  RuntimeIndexFile,
  SessionGoal,
  SessionGoalStatus,
  TransitionSessionGoalOptions,
  UpdateSessionGoalOptions,
} from './types.js';

const GOALS_FILENAME = 'goals.json';

const STRICT_ISO_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/u;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function getDaysInMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) {
    return 29;
  }
  return DAYS_IN_MONTH[month - 1] ?? 0;
}

/**
 * Parses an explicit-timezone ISO-8601/RFC-3339 timestamp (`YYYY-MM-DDTHH:mm:ss(.fff)?(Z|±HH:MM)`)
 * into UTC epoch milliseconds without allowing JavaScript `Date` to silently normalize invalid
 * calendar dates (such as Feb 30, Apr 31, or non-leap Feb 29).
 */
function parseStrictIsoTimestampMs(raw: string, context: string): number {
  if (typeof raw !== 'string') {
    throw new RuntimeError('GOAL_STORE_CORRUPT', `Invalid ${context} timestamp: expected string.`);
  }
  const match = STRICT_ISO_TIMESTAMP_PATTERN.exec(raw);
  if (!match) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Invalid ${context} timestamp "${raw}": expected strict ISO-8601 with explicit Z or ±HH:MM timezone.`
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const frac = match[7] ?? '';
  const tz = match[8];
  const tzSign = match[9];
  const tzHour = match[10] !== undefined ? Number(match[10]) : 0;
  const tzMinute = match[11] !== undefined ? Number(match[11]) : 0;

  if (month < 1 || month > 12) {
    throw new RuntimeError('GOAL_STORE_CORRUPT', `Invalid ${context} month in "${raw}".`);
  }
  const maxDay = getDaysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    throw new RuntimeError('GOAL_STORE_CORRUPT', `Invalid ${context} calendar day in "${raw}".`);
  }
  if (hour > 23 || minute > 59 || second > 59) {
    throw new RuntimeError('GOAL_STORE_CORRUPT', `Invalid ${context} time component in "${raw}".`);
  }
  if (tz !== 'Z' && (tzHour > 23 || tzMinute > 59)) {
    throw new RuntimeError('GOAL_STORE_CORRUPT', `Invalid ${context} timezone offset in "${raw}".`);
  }

  const ms = frac.length > 0 ? Number(frac.padEnd(3, '0').slice(0, 3)) : 0;
  const tzOffsetMs = tz === 'Z' ? 0 : (tzSign === '+' ? 1 : -1) * (tzHour * 60 + tzMinute) * 60_000;
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms) - tzOffsetMs;

  if (!Number.isSafeInteger(utcMs)) {
    throw new RuntimeError('GOAL_STORE_CORRUPT', `Out-of-range ${context} timestamp "${raw}".`);
  }

  const verify = new Date(utcMs + tzOffsetMs);
  if (
    verify.getUTCFullYear() !== year ||
    verify.getUTCMonth() + 1 !== month ||
    verify.getUTCDate() !== day ||
    verify.getUTCHours() !== hour ||
    verify.getUTCMinutes() !== minute ||
    verify.getUTCSeconds() !== second
  ) {
    throw new RuntimeError('GOAL_STORE_CORRUPT', `Normalized ${context} timestamp "${raw}".`);
  }

  return utcMs;
}

function validateGoalTimestampsAndStatus(params: {
  readonly goalId: string;
  readonly status: SessionGoalStatus;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly pausedAt?: string;
  readonly cancelledAt?: string;
}): void {
  const { goalId, status, revision, createdAt, updatedAt, pausedAt, cancelledAt } = params;
  const createdMs = parseStrictIsoTimestampMs(createdAt, `goal "${goalId}" createdAt`);
  const updatedMs = parseStrictIsoTimestampMs(updatedAt, `goal "${goalId}" updatedAt`);

  const pausedMs =
    pausedAt !== undefined
      ? parseStrictIsoTimestampMs(pausedAt, `goal "${goalId}" pausedAt`)
      : undefined;
  const cancelledMs =
    cancelledAt !== undefined
      ? parseStrictIsoTimestampMs(cancelledAt, `goal "${goalId}" cancelledAt`)
      : undefined;

  // Revision 1 can only come from createGoal (active with createdAt === updatedAt).
  // At revision >= 2, legacy 897e209 records written under wall-clock rollback may exhibit
  // updatedAt/pausedAt/cancelledAt earlier than createdAt (or pausedAt > updatedAt after
  // pause + update). Because schemaVersion 1 records carry no writer-version or skew reason,
  // only shapes legitimately producible by 897e209 / 3.3.1.1 are accepted at revision >= 2.
  if (revision === 1) {
    if (status !== 'active') {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goal "${goalId}" at revision 1 must have status "active", got "${status}".`
      );
    }
    if (pausedMs !== undefined || cancelledMs !== undefined) {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goal "${goalId}" with status "active" must not carry pausedAt or cancelledAt.`
      );
    }
    if (updatedMs !== createdMs) {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goal "${goalId}" at revision 1 must have updatedAt equal to createdAt.`
      );
    }
    return;
  }

  switch (status) {
    case 'active':
      if (pausedMs !== undefined || cancelledMs !== undefined) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" with status "active" must not carry pausedAt or cancelledAt.`
        );
      }
      return;
    case 'completed':
    case 'blocked':
    case 'waiting':
      if (pausedMs !== undefined || cancelledMs !== undefined) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" with status "${status}" must not carry pausedAt or cancelledAt.`
        );
      }
      if (updatedMs < createdMs) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" updatedAt "${updatedAt}" precedes createdAt "${createdAt}".`
        );
      }
      return;
    case 'paused':
      if (pausedMs === undefined || cancelledMs !== undefined) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" with status "paused" must carry pausedAt and must not carry cancelledAt.`
        );
      }
      if (revision === 2 && pausedMs !== updatedMs) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" paused at revision 2 must have pausedAt equal to updatedAt.`
        );
      }
      return;
    case 'cancelled':
      if (cancelledMs === undefined || pausedMs !== undefined) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" with status "cancelled" must carry cancelledAt and must not carry pausedAt.`
        );
      }
      if (cancelledMs !== updatedMs) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" with status "cancelled" must have cancelledAt equal to updatedAt.`
        );
      }
      return;
  }
}

function resolveMonotonicGoalTimestamp(existing: SessionGoal): string {
  const createdMs = parseStrictIsoTimestampMs(
    existing.createdAt,
    `goal "${existing.goalId}" createdAt`
  );
  const updatedMs = parseStrictIsoTimestampMs(
    existing.updatedAt,
    `goal "${existing.goalId}" updatedAt`
  );
  const pausedMs =
    existing.pausedAt !== undefined
      ? parseStrictIsoTimestampMs(existing.pausedAt, `goal "${existing.goalId}" pausedAt`)
      : 0;
  const floorMs = Math.max(createdMs, updatedMs, pausedMs);
  return new Date(Math.max(Date.now(), floorMs)).toISOString();
}

function compareGoalsForList(left: SessionGoal, right: SessionGoal): number {
  const updatedDiff =
    parseStrictIsoTimestampMs(right.updatedAt, `goal "${right.goalId}" updatedAt`) -
    parseStrictIsoTimestampMs(left.updatedAt, `goal "${left.goalId}" updatedAt`);
  if (updatedDiff !== 0) {
    return updatedDiff;
  }
  const createdDiff =
    parseStrictIsoTimestampMs(right.createdAt, `goal "${right.createdAt}" createdAt`) -
    parseStrictIsoTimestampMs(left.createdAt, `goal "${left.goalId}" createdAt`);
  if (createdDiff !== 0) {
    return createdDiff;
  }
  return left.goalId < right.goalId ? -1 : left.goalId > right.goalId ? 1 : 0;
}

export const VALID_GOAL_STATUSES: ReadonlySet<SessionGoalStatus> = new Set([
  'active',
  'paused',
  'cancelled',
  'completed',
  'blocked',
  'waiting',
]);

export const TERMINAL_GOAL_STATUSES: ReadonlySet<SessionGoalStatus> = new Set([
  'completed',
  'cancelled',
]);

export function isTerminalGoalStatus(status: SessionGoalStatus): boolean {
  return TERMINAL_GOAL_STATUSES.has(status);
}

function cloneFrozenGoal(goal: SessionGoal): SessionGoal {
  return Object.freeze({
    goalId: goal.goalId,
    sessionId: goal.sessionId,
    projectId: goal.projectId,
    workspace: goal.workspace,
    text: goal.text,
    status: goal.status,
    revision: goal.revision,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
    ...(goal.pausedAt !== undefined ? { pausedAt: goal.pausedAt } : {}),
    ...(goal.cancelledAt !== undefined ? { cancelledAt: goal.cancelledAt } : {}),
  });
}

function validateGoalText(raw: string): string {
  if (typeof raw !== 'string' || raw.includes('\0') || raw.trim().length === 0) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      'Goal text must be a non-empty string with non-whitespace characters and no NUL bytes.'
    );
  }
  return raw;
}

function validateExpectedRevision(raw: number): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Invalid expectedRevision "${String(raw)}": expected a positive safe integer >= 1.`
    );
  }
  return raw;
}

function validateOptionalTimestamp(
  value: unknown,
  fieldName: string,
  goalId: string
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Corrupt ${fieldName} field for goal "${goalId}" in goals store.`
    );
  }
  return value;
}

function validatePersistedGoalRecord(
  sessionIdKey: string,
  value: unknown,
  indexRecord: PersistedSessionRecord,
  seenGoalIds: Set<string>
): SessionGoal {
  if (!isPlainObject(value)) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Corrupt goal record entry for session "${sessionIdKey}".`
    );
  }

  if (
    typeof value.goalId !== 'string' ||
    typeof value.sessionId !== 'string' ||
    typeof value.projectId !== 'string' ||
    typeof value.workspace !== 'string' ||
    typeof value.text !== 'string' ||
    typeof value.status !== 'string' ||
    typeof value.revision !== 'number' ||
    typeof value.createdAt !== 'string' ||
    typeof value.updatedAt !== 'string'
  ) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Malformed goal record fields for session "${sessionIdKey}".`
    );
  }

  let goalId: string;
  let sessionId: string;
  let projectId: string;
  let workspace: string;
  try {
    goalId = validateIdentifier('goalId', value.goalId);
    sessionId = validateIdentifier('sessionId', value.sessionId);
    projectId = validateIdentifier('projectId', value.projectId);
    workspace = validateWorkspace(value.workspace);
  } catch (error) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Invalid identity fields on persisted goal for session "${sessionIdKey}".`,
      { cause: error }
    );
  }

  if (sessionId !== sessionIdKey) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goal "${goalId}" sessionId "${sessionId}" does not match key "${sessionIdKey}".`
    );
  }
  if (projectId !== indexRecord.projectId || !workspacesEqual(workspace, indexRecord.workspace)) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goal "${goalId}" ownership does not match persisted session "${sessionIdKey}".`
    );
  }
  if (value.text.includes('\0') || value.text.trim().length === 0) {
    throw new RuntimeError('GOAL_STORE_CORRUPT', `Goal "${goalId}" has empty or invalid text.`);
  }
  if (!VALID_GOAL_STATUSES.has(value.status as SessionGoalStatus)) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goal "${goalId}" has unrecognized status "${value.status}".`
    );
  }
  if (!Number.isSafeInteger(value.revision) || value.revision < 1) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goal "${goalId}" has invalid revision "${String(value.revision)}".`
    );
  }
  if (value.createdAt.trim().length === 0 || value.updatedAt.trim().length === 0) {
    throw new RuntimeError('GOAL_STORE_CORRUPT', `Goal "${goalId}" has empty timestamps.`);
  }
  if (seenGoalIds.has(goalId)) {
    throw new RuntimeError('GOAL_STORE_CORRUPT', `Duplicate goalId "${goalId}" in goals store.`);
  }
  seenGoalIds.add(goalId);

  const pausedAt = validateOptionalTimestamp(value.pausedAt, 'pausedAt', goalId);
  const cancelledAt = validateOptionalTimestamp(value.cancelledAt, 'cancelledAt', goalId);
  const status = value.status as SessionGoalStatus;

  validateGoalTimestampsAndStatus({
    goalId,
    status,
    revision: value.revision,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(pausedAt !== undefined ? { pausedAt } : {}),
    ...(cancelledAt !== undefined ? { cancelledAt } : {}),
  });

  return {
    goalId,
    sessionId,
    projectId,
    workspace,
    text: value.text,
    status,
    revision: value.revision,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(pausedAt !== undefined ? { pausedAt } : {}),
    ...(cancelledAt !== undefined ? { cancelledAt } : {}),
  };
}

export function readAndValidateGoalsFile(
  dataDir: string,
  indexSnapshot: RuntimeIndexFile
): RuntimeGoalsFile {
  const goalsPath = join(dataDir, GOALS_FILENAME);
  if (!existsSync(goalsPath)) {
    return {
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
      sessions: {},
    };
  }

  let rawText: string;
  try {
    rawText = readFileSync(goalsPath, 'utf8');
  } catch (error) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Failed to read goals store "${goalsPath}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }

  if (rawText.trim().length === 0) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goals store file "${goalsPath}" is empty; refusing to silently reset goals.`
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goals store "${goalsPath}" contains invalid JSON.`,
      {
        cause: error,
      }
    );
  }

  if (
    !isPlainObject(parsed) ||
    parsed.schemaVersion !== 1 ||
    typeof parsed.updatedAt !== 'string' ||
    !isPlainObject(parsed.sessions)
  ) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goals store "${goalsPath}" has invalid schema structure.`
    );
  }
  parseStrictIsoTimestampMs(parsed.updatedAt, 'goals store header updatedAt');

  const sessions: Record<string, SessionGoal[]> = {};
  const seenGoalIds = new Set<string>();

  for (const [sessionIdKey, rawList] of Object.entries(parsed.sessions)) {
    let validKey: string;
    try {
      validKey = validateIdentifier('sessionId', sessionIdKey);
    } catch (error) {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goals store contains invalid session key "${sessionIdKey}".`,
        { cause: error }
      );
    }

    const indexRecord = indexSnapshot.sessions[validKey];
    if (!indexRecord) {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goals store references unknown session "${validKey}" missing from runtime index.`
      );
    }

    if (!Array.isArray(rawList)) {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goals store entry for session "${validKey}" must be an array.`
      );
    }

    const validatedList: SessionGoal[] = [];
    let nonTerminalCount = 0;
    for (const item of rawList) {
      const goal = validatePersistedGoalRecord(validKey, item, indexRecord, seenGoalIds);
      if (!isTerminalGoalStatus(goal.status)) {
        nonTerminalCount += 1;
        if (nonTerminalCount > 1) {
          throw new RuntimeError(
            'GOAL_STORE_CORRUPT',
            `Session "${validKey}" has multiple non-terminal goals in goals store.`
          );
        }
      }
      validatedList.push(goal);
    }

    if (validatedList.length > 0) {
      sessions[validKey] = validatedList;
    }
  }

  return {
    schemaVersion: 1,
    updatedAt: parsed.updatedAt,
    sessions,
  };
}

export function getActiveGoalFromSnapshot(
  goalsFile: RuntimeGoalsFile,
  sessionId: string
): SessionGoal | undefined {
  const list = goalsFile.sessions[sessionId];
  if (!list || list.length === 0) {
    return undefined;
  }
  const active = list.find((g) => g.status === 'active');
  return active ? cloneFrozenGoal(active) : undefined;
}

export class SerializedGoalStore {
  readonly #dataDir: string;
  readonly #getIndexSnapshot: () => RuntimeIndexFile;
  #tail: Promise<void> = Promise.resolve();
  #cached: RuntimeGoalsFile;
  #closed = false;

  constructor(dataDir: string, getIndexSnapshot: () => RuntimeIndexFile) {
    this.#dataDir = dataDir;
    this.#getIndexSnapshot = getIndexSnapshot;
    this.#cached = readAndValidateGoalsFile(dataDir, getIndexSnapshot());
  }

  getSnapshot(): RuntimeGoalsFile {
    return structuredClone(this.#cached);
  }

  getActiveGoalForSession(sessionId: string): SessionGoal | undefined {
    return getActiveGoalFromSnapshot(this.#cached, sessionId);
  }

  async mutate<T>(
    mutator: (draft: { sessions: Record<string, SessionGoal[]> }, index: RuntimeIndexFile) => T,
    options?: {
      readonly onCommitted?: (result: T, committed: RuntimeGoalsFile) => void;
    }
  ): Promise<T> {
    if (this.#closed) {
      throw new RuntimeError('RUNTIME_CLOSED', 'SessionRuntime has been closed.');
    }

    let outcome!: T;
    const run = this.#tail.then(() => {
      if (this.#closed) {
        throw new RuntimeError('RUNTIME_CLOSED', 'SessionRuntime has been closed.');
      }

      const current = this.getSnapshot();
      const draftSessions: Record<string, SessionGoal[]> = {};
      for (const [sid, list] of Object.entries(current.sessions)) {
        draftSessions[sid] = [...list];
      }

      const index = this.#getIndexSnapshot();
      const result = mutator({ sessions: draftSessions }, index);
      let floorMs = parseStrictIsoTimestampMs(current.updatedAt, 'goals store header updatedAt');
      for (const list of Object.values(draftSessions)) {
        for (const goal of list) {
          const goalUpdatedMs = parseStrictIsoTimestampMs(
            goal.updatedAt,
            `goal "${goal.goalId}" updatedAt`
          );
          if (goalUpdatedMs > floorMs) {
            floorMs = goalUpdatedMs;
          }
        }
      }
      const next: RuntimeGoalsFile = {
        schemaVersion: 1,
        updatedAt: new Date(Math.max(Date.now(), floorMs)).toISOString(),
        sessions: draftSessions,
      };
      writeJsonAtomically(join(this.#dataDir, GOALS_FILENAME), next, 'runtime goals');
      this.#cached = next;
      outcome = result;
      options?.onCommitted?.(result, next);
    });

    this.#tail = run.then(
      () => undefined,
      () => undefined
    );
    await run;
    return outcome;
  }

  async flush(): Promise<void> {
    await this.#tail;
  }

  close(): void {
    this.#closed = true;
  }
}

function hasGoalIdAnywhere(
  sessions: Record<string, readonly SessionGoal[]>,
  goalId: string
): boolean {
  for (const list of Object.values(sessions)) {
    for (const goal of list) {
      if (goal.goalId === goalId) {
        return true;
      }
    }
  }
  return false;
}

export interface GoalController {
  createGoal(options: CreateSessionGoalOptions): Promise<SessionGoal>;
  getGoal(options: GetSessionGoalOptions): Promise<SessionGoal | undefined>;
  listGoals(filter?: ListSessionGoalsFilter): Promise<readonly SessionGoal[]>;
  updateGoal(options: UpdateSessionGoalOptions): Promise<SessionGoal>;
  pauseGoal(options: TransitionSessionGoalOptions): Promise<SessionGoal>;
  resumeGoal(options: TransitionSessionGoalOptions): Promise<SessionGoal>;
  cancelGoal(options: TransitionSessionGoalOptions): Promise<SessionGoal>;
}

export function createGoalController(params: {
  readonly goalStore: SerializedGoalStore;
  readonly getIndexSnapshot: () => RuntimeIndexFile;
  readonly registry: SessionRegistry;
  readonly assertOpen: () => void;
  readonly onSessionGoalCommitted?: (
    sessionId: string,
    activeGoal: SessionGoal | undefined
  ) => void;
}): GoalController {
  const { goalStore, getIndexSnapshot, registry, assertOpen, onSessionGoalCommitted } = params;

  function parseLookup(
    raw: unknown,
    operation: string
  ): {
    readonly projectId: string;
    readonly sessionId: string;
    readonly workspace?: string;
  } {
    if (!isPlainObject(raw)) {
      throw new RuntimeError('INVALID_CONFIG', `${operation} options object is required.`);
    }
    const projectId = validateIdentifier('projectId', raw.projectId as string);
    const sessionId = validateIdentifier('sessionId', raw.sessionId as string);
    const workspace =
      raw.workspace !== undefined ? validateWorkspace(raw.workspace as string) : undefined;
    return {
      projectId,
      sessionId,
      ...(workspace !== undefined ? { workspace } : {}),
    };
  }

  function requirePersistedSession(
    index: RuntimeIndexFile,
    identity: {
      readonly projectId: string;
      readonly sessionId: string;
      readonly workspace?: string;
    }
  ): PersistedSessionRecord {
    const slot = registry.getSlot(identity.sessionId);
    if (slot) {
      registry.verifySlotOwnership(
        slot,
        identity.sessionId,
        identity.projectId,
        identity.workspace
      );
    }
    const record = index.sessions[identity.sessionId];
    if (!record) {
      throw new RuntimeError('SESSION_NOT_FOUND', `Session "${identity.sessionId}" was not found.`);
    }
    verifySessionOwnership(record, identity.projectId, identity.workspace);
    return record;
  }

  function mutateExistingGoal(params: {
    readonly operation: string;
    readonly identity: {
      readonly projectId: string;
      readonly sessionId: string;
      readonly workspace?: string;
    };
    readonly goalId: string;
    readonly expectedRevision: number;
    readonly apply: (current: SessionGoal, now: string) => SessionGoal;
  }): Promise<SessionGoal> {
    requirePersistedSession(getIndexSnapshot(), params.identity);

    return goalStore.mutate(
      (draft, index) => {
        requirePersistedSession(index, params.identity);
        const list = draft.sessions[params.identity.sessionId];
        const idx = list ? list.findIndex((g) => g.goalId === params.goalId) : -1;
        if (!list || idx < 0) {
          throw new RuntimeError(
            'GOAL_NOT_FOUND',
            `Goal "${params.goalId}" was not found on session "${params.identity.sessionId}".`
          );
        }
        const existing = list[idx];
        if (!existing) {
          throw new RuntimeError(
            'GOAL_NOT_FOUND',
            `Goal "${params.goalId}" was not found on session "${params.identity.sessionId}".`
          );
        }
        if (existing.revision !== params.expectedRevision) {
          throw new RuntimeError(
            'GOAL_CONFLICT',
            `Goal "${params.goalId}" revision conflict in ${params.operation}: expected ${params.expectedRevision}, current is ${existing.revision}.`
          );
        }

        const next = params.apply(existing, resolveMonotonicGoalTimestamp(existing));
        validateGoalTimestampsAndStatus(next);
        list[idx] = next;
        return cloneFrozenGoal(next);
      },
      {
        onCommitted: (_res, committed) => {
          onSessionGoalCommitted?.(
            params.identity.sessionId,
            getActiveGoalFromSnapshot(committed, params.identity.sessionId)
          );
        },
      }
    );
  }

  return {
    async createGoal(options: CreateSessionGoalOptions): Promise<SessionGoal> {
      assertOpen();
      const identity = parseLookup(options, 'createGoal');
      const text = validateGoalText(options.text);
      const requestedGoalId =
        options.goalId !== undefined ? validateIdentifier('goalId', options.goalId) : undefined;

      requirePersistedSession(getIndexSnapshot(), identity);

      return goalStore.mutate(
        (draft, index) => {
          const record = requirePersistedSession(index, identity);
          const existingList = draft.sessions[identity.sessionId] ?? [];
          const openGoal = existingList.find((g) => !isTerminalGoalStatus(g.status));
          if (openGoal) {
            throw new RuntimeError(
              'GOAL_ALREADY_EXISTS',
              `Session "${identity.sessionId}" already has non-terminal goal "${openGoal.goalId}" (${openGoal.status}).`
            );
          }

          const goalId = requestedGoalId ?? randomUUID();
          if (hasGoalIdAnywhere(draft.sessions, goalId)) {
            throw new RuntimeError(
              'GOAL_ALREADY_EXISTS',
              `Goal ID "${goalId}" already exists and cannot be reused.`
            );
          }

          const now = new Date().toISOString();
          const created: SessionGoal = {
            goalId,
            sessionId: record.sessionId,
            projectId: record.projectId,
            workspace: record.workspace,
            text,
            status: 'active',
            revision: 1,
            createdAt: now,
            updatedAt: now,
          };
          draft.sessions[identity.sessionId] = [...existingList, created];
          return cloneFrozenGoal(created);
        },
        {
          onCommitted: (_res, committed) => {
            onSessionGoalCommitted?.(
              identity.sessionId,
              getActiveGoalFromSnapshot(committed, identity.sessionId)
            );
          },
        }
      );
    },

    async getGoal(options: GetSessionGoalOptions): Promise<SessionGoal | undefined> {
      assertOpen();
      const identity = parseLookup(options, 'getGoal');
      const goalId =
        options.goalId !== undefined ? validateIdentifier('goalId', options.goalId) : undefined;
      let includeTerminal = true;
      if (options.includeTerminal !== undefined) {
        if (typeof options.includeTerminal !== 'boolean') {
          throw new RuntimeError(
            'INVALID_CONFIG',
            'Invalid getGoal option "includeTerminal": expected a boolean.'
          );
        }
        includeTerminal = options.includeTerminal;
      }

      const slot = registry.getSlot(identity.sessionId);
      if (slot) {
        registry.verifySlotOwnership(
          slot,
          identity.sessionId,
          identity.projectId,
          identity.workspace
        );
      }

      const record = getIndexSnapshot().sessions[identity.sessionId];
      if (!record) {
        if (slot?.kind === 'opening') {
          return undefined;
        }
        throw new RuntimeError(
          'SESSION_NOT_FOUND',
          `Session "${identity.sessionId}" was not found.`
        );
      }
      verifySessionOwnership(record, identity.projectId, identity.workspace);

      const list = goalStore.getSnapshot().sessions[identity.sessionId] ?? [];
      if (goalId !== undefined) {
        const match = list.find((g) => g.goalId === goalId);
        if (!match) {
          return undefined;
        }
        if (!includeTerminal && isTerminalGoalStatus(match.status)) {
          return undefined;
        }
        return cloneFrozenGoal(match);
      }

      const nonTerminal = list.find((g) => !isTerminalGoalStatus(g.status));
      if (nonTerminal) {
        return cloneFrozenGoal(nonTerminal);
      }
      if (!includeTerminal || list.length === 0) {
        return undefined;
      }
      const latest = list[list.length - 1];
      return latest ? cloneFrozenGoal(latest) : undefined;
    },

    async listGoals(filter?: ListSessionGoalsFilter): Promise<readonly SessionGoal[]> {
      assertOpen();
      let projectId: string | undefined;
      let sessionId: string | undefined;
      let workspace: string | undefined;
      let status: SessionGoalStatus | undefined;
      let includeTerminal = true;

      if (filter !== undefined) {
        if (!isPlainObject(filter)) {
          throw new RuntimeError('INVALID_CONFIG', 'listGoals filter must be a plain object.');
        }
        const rawFilter: ListSessionGoalsFilter = filter;
        if (rawFilter.projectId !== undefined) {
          projectId = validateIdentifier('projectId', rawFilter.projectId);
        }
        if (rawFilter.sessionId !== undefined) {
          sessionId = validateIdentifier('sessionId', rawFilter.sessionId);
        }
        if (rawFilter.workspace !== undefined) {
          workspace = validateWorkspace(rawFilter.workspace);
        }
        if (rawFilter.status !== undefined) {
          if (
            typeof rawFilter.status !== 'string' ||
            !VALID_GOAL_STATUSES.has(rawFilter.status as SessionGoalStatus)
          ) {
            throw new RuntimeError(
              'INVALID_CONFIG',
              `Invalid listGoals status filter "${String(rawFilter.status)}".`
            );
          }
          status = rawFilter.status as SessionGoalStatus;
        }
        if (rawFilter.includeTerminal !== undefined) {
          if (typeof rawFilter.includeTerminal !== 'boolean') {
            throw new RuntimeError(
              'INVALID_CONFIG',
              'Invalid listGoals option "includeTerminal": expected a boolean.'
            );
          }
          includeTerminal = rawFilter.includeTerminal;
        }
      }

      if (sessionId !== undefined) {
        if (projectId === undefined) {
          throw new RuntimeError(
            'INVALID_IDENTITY',
            'projectId is required when filtering listGoals by sessionId.'
          );
        }
        const slot = registry.getSlot(sessionId);
        if (slot) {
          registry.verifySlotOwnership(slot, sessionId, projectId, workspace);
        }
        const record = getIndexSnapshot().sessions[sessionId];
        if (!record) {
          if (slot?.kind === 'opening') {
            return Object.freeze([]);
          }
          throw new RuntimeError('SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`);
        }
        verifySessionOwnership(record, projectId, workspace);
      }

      const snapshot = goalStore.getSnapshot();
      const out: SessionGoal[] = [];
      const lists =
        sessionId !== undefined
          ? [snapshot.sessions[sessionId] ?? []]
          : Object.values(snapshot.sessions);

      for (const list of lists) {
        for (const goal of list) {
          if (projectId !== undefined && goal.projectId !== projectId) {
            continue;
          }
          if (workspace !== undefined && !workspacesEqual(goal.workspace, workspace)) {
            continue;
          }
          if (status !== undefined && goal.status !== status) {
            continue;
          }
          if (!includeTerminal && isTerminalGoalStatus(goal.status)) {
            continue;
          }
          out.push(cloneFrozenGoal(goal));
        }
      }

      out.sort(compareGoalsForList);
      return Object.freeze(out);
    },

    async updateGoal(options: UpdateSessionGoalOptions): Promise<SessionGoal> {
      assertOpen();
      const identity = parseLookup(options, 'updateGoal');
      const goalId = validateIdentifier('goalId', options.goalId);
      const expectedRevision = validateExpectedRevision(options.expectedRevision);
      const text = validateGoalText(options.text);

      return mutateExistingGoal({
        operation: 'updateGoal',
        identity,
        goalId,
        expectedRevision,
        apply(existing, now) {
          if (existing.status !== 'active' && existing.status !== 'paused') {
            throw new RuntimeError(
              'GOAL_INVALID_TRANSITION',
              `Cannot update goal "${existing.goalId}" while status is "${existing.status}".`
            );
          }
          return {
            ...existing,
            text,
            revision: existing.revision + 1,
            updatedAt: now,
          };
        },
      });
    },

    async pauseGoal(options: TransitionSessionGoalOptions): Promise<SessionGoal> {
      assertOpen();
      const identity = parseLookup(options, 'pauseGoal');
      const goalId = validateIdentifier('goalId', options.goalId);
      const expectedRevision = validateExpectedRevision(options.expectedRevision);

      return mutateExistingGoal({
        operation: 'pauseGoal',
        identity,
        goalId,
        expectedRevision,
        apply(existing, now) {
          if (existing.status !== 'active') {
            throw new RuntimeError(
              'GOAL_INVALID_TRANSITION',
              `Cannot pause goal "${existing.goalId}" from status "${existing.status}".`
            );
          }
          return {
            ...existing,
            status: 'paused',
            revision: existing.revision + 1,
            updatedAt: now,
            pausedAt: now,
          };
        },
      });
    },

    async resumeGoal(options: TransitionSessionGoalOptions): Promise<SessionGoal> {
      assertOpen();
      const identity = parseLookup(options, 'resumeGoal');
      const goalId = validateIdentifier('goalId', options.goalId);
      const expectedRevision = validateExpectedRevision(options.expectedRevision);

      return mutateExistingGoal({
        operation: 'resumeGoal',
        identity,
        goalId,
        expectedRevision,
        apply(existing, now) {
          if (existing.status !== 'paused') {
            throw new RuntimeError(
              'GOAL_INVALID_TRANSITION',
              `Cannot resume goal "${existing.goalId}" from status "${existing.status}".`
            );
          }
          return {
            goalId: existing.goalId,
            sessionId: existing.sessionId,
            projectId: existing.projectId,
            workspace: existing.workspace,
            text: existing.text,
            status: 'active',
            revision: existing.revision + 1,
            createdAt: existing.createdAt,
            updatedAt: now,
          };
        },
      });
    },

    async cancelGoal(options: TransitionSessionGoalOptions): Promise<SessionGoal> {
      assertOpen();
      const identity = parseLookup(options, 'cancelGoal');
      const goalId = validateIdentifier('goalId', options.goalId);
      const expectedRevision = validateExpectedRevision(options.expectedRevision);

      return mutateExistingGoal({
        operation: 'cancelGoal',
        identity,
        goalId,
        expectedRevision,
        apply(existing, now) {
          if (existing.status !== 'active' && existing.status !== 'paused') {
            throw new RuntimeError(
              'GOAL_INVALID_TRANSITION',
              `Cannot cancel goal "${existing.goalId}" from status "${existing.status}".`
            );
          }
          return {
            goalId: existing.goalId,
            sessionId: existing.sessionId,
            projectId: existing.projectId,
            workspace: existing.workspace,
            text: existing.text,
            status: 'cancelled',
            revision: existing.revision + 1,
            createdAt: existing.createdAt,
            updatedAt: now,
            cancelledAt: now,
          };
        },
      });
    },
  };
}
