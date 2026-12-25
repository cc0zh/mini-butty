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

  return {
    goalId,
    sessionId,
    projectId,
    workspace,
    text: value.text,
    status: value.status as SessionGoalStatus,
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

  async mutate<T>(
    mutator: (draft: { sessions: Record<string, SessionGoal[]> }, index: RuntimeIndexFile) => T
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
      const next: RuntimeGoalsFile = {
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        sessions: draftSessions,
      };
      writeJsonAtomically(join(this.#dataDir, GOALS_FILENAME), next, 'runtime goals');
      this.#cached = next;
      outcome = result;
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
}): GoalController {
  const { goalStore, getIndexSnapshot, registry, assertOpen } = params;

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

    return goalStore.mutate((draft, index) => {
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

      const next = params.apply(existing, new Date().toISOString());
      list[idx] = next;
      return cloneFrozenGoal(next);
    });
  }

  return {
    async createGoal(options: CreateSessionGoalOptions): Promise<SessionGoal> {
      assertOpen();
      const identity = parseLookup(options, 'createGoal');
      const text = validateGoalText(options.text);
      const requestedGoalId =
        options.goalId !== undefined ? validateIdentifier('goalId', options.goalId) : undefined;

      requirePersistedSession(getIndexSnapshot(), identity);

      return goalStore.mutate((draft, index) => {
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
      });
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
