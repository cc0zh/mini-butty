import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { RuntimeError } from './errors.js';
import {
  buildGoalResult,
  cloneAndFreezeGoalResult,
  findGoalResultForLookup,
  generateUniqueResultId,
  parseStrictIsoTimestampMs,
  validatePersistedGoalResultRecord,
} from './goalResults.js';
import { freezeGoalSettlement, isValidGoalDeclarationFinalText } from './goalTools.js';
import {
  appendJsonlLinesWithFsync,
  isPlainObject,
  resolveAndVerifyGoalsArchivePath,
  validateIdentifier,
  validateWorkspace,
  verifySessionOwnership,
  workspacesEqual,
  writeJsonAtomically,
} from './storage.js';
import type {
  CreateSessionGoalOptions,
  GetGoalResultOptions,
  GetSessionGoalOptions,
  GoalDeclarationToolName,
  GoalResult,
  GoalResultClaim,
  ListSessionGoalsFilter,
  PersistedSessionRecord,
  RuntimeGoalSettlement,
  RuntimeGoalsFile,
  RuntimeIndexFile,
  SessionGoal,
  SessionGoalStatus,
  TransitionSessionGoalOptions,
  UpdateSessionGoalOptions,
} from './types.js';

export const GOALS_FILENAME = 'goals.json';
export const MAX_TERMINAL_GOALS_PER_SESSION = 64;
const GOALS_V1_TOP_LEVEL_KEYS = new Set(['schemaVersion', 'updatedAt', 'sessions']);
const GOALS_V2_TOP_LEVEL_KEYS = new Set(['schemaVersion', 'updatedAt', 'sessions', 'results']);
const ARCHIVED_GOAL_ENTRY_ALLOWED_KEYS = new Set(['schemaVersion', 'archivedAt', 'goal', 'result']);

export interface ArchivedGoalEntry {
  readonly schemaVersion: 1;
  readonly archivedAt: string;
  readonly goal: SessionGoal;
  readonly result?: GoalResult;
}

export interface SerializedGoalStoreOptions {
  readonly maxTerminalGoalsPerSession?: number;
}

function validateMaxTerminalGoalsPerSession(value: number | undefined): number {
  if (value === undefined) {
    return MAX_TERMINAL_GOALS_PER_SESSION;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `Invalid maxTerminalGoalsPerSession "${String(value)}": expected a positive safe integer.`
    );
  }
  return value;
}

export function readSessionGoalsArchive(
  dataDir: string,
  record: PersistedSessionRecord,
  indexSnapshot: RuntimeIndexFile
): readonly ArchivedGoalEntry[] {
  const { resolvedFile } = resolveAndVerifyGoalsArchivePath(dataDir, record);
  if (!existsSync(resolvedFile)) {
    return [];
  }

  let rawText: string;
  try {
    rawText = readFileSync(resolvedFile, 'utf8');
  } catch (error) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Failed to read goals archive "${resolvedFile}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    );
  }

  const byGoalId = new Map<string, ArchivedGoalEntry>();
  const lines = rawText.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trim() ?? '';
    if (line.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goals archive "${resolvedFile}" line ${i + 1} contains invalid JSON.`,
        { cause: error }
      );
    }
    if (
      !isPlainObject(parsed) ||
      parsed.schemaVersion !== 1 ||
      typeof parsed.archivedAt !== 'string' ||
      !isPlainObject(parsed.goal)
    ) {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goals archive "${resolvedFile}" line ${i + 1} has invalid entry structure.`
      );
    }
    for (const key of Object.keys(parsed)) {
      if (!ARCHIVED_GOAL_ENTRY_ALLOWED_KEYS.has(key)) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goals archive "${resolvedFile}" line ${i + 1} has unexpected field "${key}".`
        );
      }
    }
    parseStrictIsoTimestampMs(parsed.archivedAt, `goals archive "${resolvedFile}" archivedAt`);
    const entrySchemaVersion: 1 | 2 = parsed.result !== undefined ? 2 : 1;
    const goal = validatePersistedGoalRecord(
      record.sessionId,
      parsed.goal,
      record,
      new Set<string>(),
      entrySchemaVersion,
      new Set<string>()
    );
    if (!isTerminalGoalStatus(goal.status)) {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goals archive "${resolvedFile}" line ${i + 1} contains non-terminal goal "${goal.goalId}" (${goal.status}).`
      );
    }

    let validatedResult: GoalResult | undefined;
    if (parsed.result !== undefined) {
      if (goal.resultId === undefined) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goals archive "${resolvedFile}" line ${i + 1} carries result without goal.resultId.`
        );
      }
      validatedResult = validatePersistedGoalResultRecord({
        resultIdKey: goal.resultId,
        value: parsed.result,
        goalsById: new Map([[goal.goalId, goal]]),
        indexSnapshot,
      });
    } else if (goal.resultId !== undefined) {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goals archive "${resolvedFile}" line ${i + 1} goal "${goal.goalId}" references missing archived GoalResult "${goal.resultId}".`
      );
    }

    byGoalId.set(goal.goalId, {
      schemaVersion: 1,
      archivedAt: parsed.archivedAt,
      goal,
      ...(validatedResult !== undefined ? { result: validatedResult } : {}),
    });
  }

  return [...byGoalId.values()];
}

function validateGoalTimestampsAndStatus(params: {
  readonly goalId: string;
  readonly status: SessionGoalStatus;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly pausedAt?: string;
  readonly cancelledAt?: string;
  readonly completedAt?: string;
  readonly blockedAt?: string;
  readonly waitingAt?: string;
}): void {
  const {
    goalId,
    status,
    revision,
    createdAt,
    updatedAt,
    pausedAt,
    cancelledAt,
    completedAt,
    blockedAt,
    waitingAt,
  } = params;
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
  const completedMs =
    completedAt !== undefined
      ? parseStrictIsoTimestampMs(completedAt, `goal "${goalId}" completedAt`)
      : undefined;
  const blockedMs =
    blockedAt !== undefined
      ? parseStrictIsoTimestampMs(blockedAt, `goal "${goalId}" blockedAt`)
      : undefined;
  const waitingMs =
    waitingAt !== undefined
      ? parseStrictIsoTimestampMs(waitingAt, `goal "${goalId}" waitingAt`)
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
    if (
      pausedMs !== undefined ||
      cancelledMs !== undefined ||
      completedMs !== undefined ||
      blockedMs !== undefined ||
      waitingMs !== undefined
    ) {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goal "${goalId}" with status "active" must not carry status-specific timestamps.`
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
      if (
        pausedMs !== undefined ||
        cancelledMs !== undefined ||
        completedMs !== undefined ||
        blockedMs !== undefined ||
        waitingMs !== undefined
      ) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" with status "active" must not carry status-specific timestamps.`
        );
      }
      return;
    case 'completed':
      if (
        completedMs === undefined ||
        pausedMs !== undefined ||
        cancelledMs !== undefined ||
        blockedMs !== undefined ||
        waitingMs !== undefined
      ) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" with status "completed" must carry completedAt only.`
        );
      }
      if (updatedMs < createdMs || completedMs !== updatedMs) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" completedAt/updatedAt timestamps are inconsistent.`
        );
      }
      return;
    case 'blocked':
      if (
        blockedMs === undefined ||
        pausedMs !== undefined ||
        cancelledMs !== undefined ||
        completedMs !== undefined ||
        waitingMs !== undefined
      ) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" with status "blocked" must carry blockedAt only.`
        );
      }
      if (blockedMs < createdMs || updatedMs < blockedMs) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" blockedAt/updatedAt timestamps are inconsistent.`
        );
      }
      if (revision === 2 && blockedMs !== updatedMs) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" blocked at revision 2 must have blockedAt equal to updatedAt.`
        );
      }
      return;
    case 'waiting':
      if (
        waitingMs === undefined ||
        pausedMs !== undefined ||
        cancelledMs !== undefined ||
        completedMs !== undefined ||
        blockedMs !== undefined
      ) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" with status "waiting" must carry waitingAt only.`
        );
      }
      if (waitingMs < createdMs || updatedMs < waitingMs) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" waitingAt/updatedAt timestamps are inconsistent.`
        );
      }
      if (revision === 2 && waitingMs !== updatedMs) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" waiting at revision 2 must have waitingAt equal to updatedAt.`
        );
      }
      return;
    case 'paused':
      if (
        pausedMs === undefined ||
        cancelledMs !== undefined ||
        completedMs !== undefined ||
        blockedMs !== undefined ||
        waitingMs !== undefined
      ) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" with status "paused" must carry pausedAt only.`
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
      if (
        cancelledMs === undefined ||
        pausedMs !== undefined ||
        completedMs !== undefined ||
        blockedMs !== undefined ||
        waitingMs !== undefined
      ) {
        throw new RuntimeError(
          'GOAL_STORE_CORRUPT',
          `Goal "${goalId}" with status "cancelled" must carry cancelledAt only.`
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
  const completedMs =
    existing.completedAt !== undefined
      ? parseStrictIsoTimestampMs(existing.completedAt, `goal "${existing.goalId}" completedAt`)
      : 0;
  const blockedMs =
    existing.blockedAt !== undefined
      ? parseStrictIsoTimestampMs(existing.blockedAt, `goal "${existing.goalId}" blockedAt`)
      : 0;
  const waitingMs =
    existing.waitingAt !== undefined
      ? parseStrictIsoTimestampMs(existing.waitingAt, `goal "${existing.goalId}" waitingAt`)
      : 0;
  const floorMs = Math.max(createdMs, updatedMs, pausedMs, completedMs, blockedMs, waitingMs);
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
    ...(goal.completedAt !== undefined ? { completedAt: goal.completedAt } : {}),
    ...(goal.completionSummary !== undefined ? { completionSummary: goal.completionSummary } : {}),
    ...(goal.resultId !== undefined ? { resultId: goal.resultId } : {}),
    ...(goal.blockedAt !== undefined ? { blockedAt: goal.blockedAt } : {}),
    ...(goal.blockedReason !== undefined ? { blockedReason: goal.blockedReason } : {}),
    ...(goal.waitingAt !== undefined ? { waitingAt: goal.waitingAt } : {}),
    ...(goal.waitingReason !== undefined ? { waitingReason: goal.waitingReason } : {}),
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

function validateOptionalDeclarationText(
  value: unknown,
  fieldName: string,
  goalId: string
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.includes('\0') || value.trim().length === 0) {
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
  seenGoalIds: Set<string>,
  schemaVersion: 1 | 2,
  seenReferencedResultIds: Set<string>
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
  const completedAt = validateOptionalTimestamp(value.completedAt, 'completedAt', goalId);
  const blockedAt = validateOptionalTimestamp(value.blockedAt, 'blockedAt', goalId);
  const waitingAt = validateOptionalTimestamp(value.waitingAt, 'waitingAt', goalId);
  const completionSummary = validateOptionalDeclarationText(
    value.completionSummary,
    'completionSummary',
    goalId
  );
  const blockedReason = validateOptionalDeclarationText(
    value.blockedReason,
    'blockedReason',
    goalId
  );
  const waitingReason = validateOptionalDeclarationText(
    value.waitingReason,
    'waitingReason',
    goalId
  );
  let resultId: string | undefined;
  if (value.resultId !== undefined) {
    if (typeof value.resultId !== 'string') {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goal "${goalId}" has non-string resultId in goals store.`
      );
    }
    try {
      resultId = validateIdentifier('resultId', value.resultId);
    } catch (error) {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goal "${goalId}" has invalid resultId "${value.resultId}".`,
        { cause: error }
      );
    }
  }
  const status = value.status as SessionGoalStatus;

  if (resultId !== undefined) {
    if (schemaVersion !== 2) {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goal "${goalId}" carries resultId "${resultId}" in schemaVersion 1 goals store.`
      );
    }
    if (status !== 'completed') {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goal "${goalId}" with non-completed status "${status}" must not carry resultId.`
      );
    }
    if (seenReferencedResultIds.has(resultId)) {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Duplicate referenced resultId "${resultId}" across goals in goals store.`
      );
    }
    seenReferencedResultIds.add(resultId);
  }

  if (status === 'completed' && completionSummary === undefined) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goal "${goalId}" with status "completed" must carry completionSummary.`
    );
  }
  if (status !== 'completed' && completionSummary !== undefined) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goal "${goalId}" with status "${status}" must not carry completionSummary.`
    );
  }
  if (status === 'blocked' && blockedReason === undefined) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goal "${goalId}" with status "blocked" must carry blockedReason.`
    );
  }
  if (status !== 'blocked' && blockedReason !== undefined) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goal "${goalId}" with status "${status}" must not carry blockedReason.`
    );
  }
  if (status === 'waiting' && waitingReason === undefined) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goal "${goalId}" with status "waiting" must carry waitingReason.`
    );
  }
  if (status !== 'waiting' && waitingReason !== undefined) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goal "${goalId}" with status "${status}" must not carry waitingReason.`
    );
  }

  validateGoalTimestampsAndStatus({
    goalId,
    status,
    revision: value.revision,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    ...(pausedAt !== undefined ? { pausedAt } : {}),
    ...(cancelledAt !== undefined ? { cancelledAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(blockedAt !== undefined ? { blockedAt } : {}),
    ...(waitingAt !== undefined ? { waitingAt } : {}),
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
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(completionSummary !== undefined ? { completionSummary } : {}),
    ...(resultId !== undefined ? { resultId } : {}),
    ...(blockedAt !== undefined ? { blockedAt } : {}),
    ...(blockedReason !== undefined ? { blockedReason } : {}),
    ...(waitingAt !== undefined ? { waitingAt } : {}),
    ...(waitingReason !== undefined ? { waitingReason } : {}),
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
    (parsed.schemaVersion !== 1 && parsed.schemaVersion !== 2) ||
    typeof parsed.updatedAt !== 'string' ||
    !isPlainObject(parsed.sessions)
  ) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goals store "${goalsPath}" has invalid schema structure.`
    );
  }
  const schemaVersion = parsed.schemaVersion;
  const allowedTopKeys = schemaVersion === 2 ? GOALS_V2_TOP_LEVEL_KEYS : GOALS_V1_TOP_LEVEL_KEYS;
  for (const key of Object.keys(parsed)) {
    if (!allowedTopKeys.has(key)) {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goals store "${goalsPath}" has unexpected top-level field "${key}" for schemaVersion ${schemaVersion}.`
      );
    }
  }
  if (schemaVersion === 2 && !isPlainObject(parsed.results)) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goals store "${goalsPath}" schemaVersion 2 requires a plain results map.`
    );
  }
  parseStrictIsoTimestampMs(parsed.updatedAt, 'goals store header updatedAt');

  const sessions: Record<string, SessionGoal[]> = {};
  const seenGoalIds = new Set<string>();
  const goalsById = new Map<string, SessionGoal>();
  const seenReferencedResultIds = new Set<string>();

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
      const goal = validatePersistedGoalRecord(
        validKey,
        item,
        indexRecord,
        seenGoalIds,
        schemaVersion,
        seenReferencedResultIds
      );
      if (!isTerminalGoalStatus(goal.status)) {
        nonTerminalCount += 1;
        if (nonTerminalCount > 1) {
          throw new RuntimeError(
            'GOAL_STORE_CORRUPT',
            `Session "${validKey}" has multiple non-terminal goals in goals store.`
          );
        }
      }
      goalsById.set(goal.goalId, goal);
      validatedList.push(goal);
    }

    if (validatedList.length > 0) {
      sessions[validKey] = validatedList;
    }
  }

  if (schemaVersion === 1) {
    return {
      schemaVersion: 1,
      updatedAt: parsed.updatedAt,
      sessions,
    };
  }

  const results: Record<string, GoalResult> = {};
  for (const [resultIdKey, rawResult] of Object.entries(
    parsed.results as Record<string, unknown>
  )) {
    const validatedResult = validatePersistedGoalResultRecord({
      resultIdKey,
      value: rawResult,
      goalsById,
      indexSnapshot,
    });
    results[validatedResult.resultId] = validatedResult;
  }

  for (const referencedResultId of seenReferencedResultIds) {
    if (!Object.hasOwn(results, referencedResultId)) {
      throw new RuntimeError(
        'GOAL_STORE_CORRUPT',
        `Goals store references missing GoalResult "${referencedResultId}".`
      );
    }
  }

  return {
    schemaVersion: 2,
    updatedAt: parsed.updatedAt,
    sessions,
    results,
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
  readonly #maxTerminalGoalsPerSession: number;
  readonly #archivedGoalIds = new Set<string>();
  #tail: Promise<void> = Promise.resolve();
  #cached: RuntimeGoalsFile;
  #closed = false;

  constructor(
    dataDir: string,
    getIndexSnapshot: () => RuntimeIndexFile,
    options?: SerializedGoalStoreOptions
  ) {
    this.#dataDir = dataDir;
    this.#getIndexSnapshot = getIndexSnapshot;
    this.#maxTerminalGoalsPerSession = validateMaxTerminalGoalsPerSession(
      options?.maxTerminalGoalsPerSession
    );
    const initialIndex = getIndexSnapshot();
    this.#cached = readAndValidateGoalsFile(dataDir, initialIndex);
    this.#indexExistingArchives(initialIndex);
  }

  #indexExistingArchives(indexSnapshot: RuntimeIndexFile): void {
    for (const record of Object.values(indexSnapshot.sessions)) {
      const entries = readSessionGoalsArchive(this.#dataDir, record, indexSnapshot);
      for (const entry of entries) {
        this.#archivedGoalIds.add(entry.goal.goalId);
      }
    }
  }

  getSnapshot(): RuntimeGoalsFile {
    return structuredClone(this.#cached);
  }

  getActiveGoalForSession(sessionId: string): SessionGoal | undefined {
    return getActiveGoalFromSnapshot(this.#cached, sessionId);
  }

  getGoalForSession(sessionId: string, goalId: string): SessionGoal | undefined {
    const list = this.#cached.sessions[sessionId];
    if (!list || list.length === 0) {
      return undefined;
    }
    const found = list.find((g) => g.goalId === goalId);
    return found ? cloneFrozenGoal(found) : undefined;
  }

  hasArchivedGoalId(goalId: string): boolean {
    return this.#archivedGoalIds.has(goalId);
  }

  findArchivedGoalForSession(
    record: PersistedSessionRecord,
    goalId: string
  ): SessionGoal | undefined {
    const entries = readSessionGoalsArchive(this.#dataDir, record, this.#getIndexSnapshot());
    const found = entries.find((entry) => entry.goal.goalId === goalId);
    return found ? cloneFrozenGoal(found.goal) : undefined;
  }

  findArchivedGoalResultForSession(
    record: PersistedSessionRecord,
    lookup: {
      readonly projectId: string;
      readonly sessionId: string;
      readonly workspace?: string;
      readonly goalId?: string;
      readonly resultId?: string;
    }
  ): GoalResult | undefined {
    const entries = readSessionGoalsArchive(this.#dataDir, record, this.#getIndexSnapshot());
    const matchesOwnership = (candidate: GoalResult): boolean =>
      candidate.sessionId === lookup.sessionId &&
      candidate.projectId === lookup.projectId &&
      (lookup.workspace === undefined || workspacesEqual(candidate.workspace, lookup.workspace));

    for (const entry of entries) {
      const candidate = entry.result;
      if (!candidate || !matchesOwnership(candidate)) {
        continue;
      }
      if (lookup.resultId !== undefined) {
        if (candidate.resultId !== lookup.resultId) {
          continue;
        }
        if (lookup.goalId !== undefined && candidate.goalId !== lookup.goalId) {
          continue;
        }
        return cloneAndFreezeGoalResult(candidate);
      }
      if (lookup.goalId !== undefined && candidate.goalId === lookup.goalId) {
        return cloneAndFreezeGoalResult(candidate);
      }
    }
    return undefined;
  }

  hasCommittedGoalResultForToolCallId(record: PersistedSessionRecord, toolCallId: string): boolean {
    if (this.#cached.schemaVersion === 2) {
      for (const result of Object.values(this.#cached.results)) {
        if (result.sessionId === record.sessionId && result.provenance.toolCallId === toolCallId) {
          return true;
        }
      }
    }
    const entries = readSessionGoalsArchive(this.#dataDir, record, this.#getIndexSnapshot());
    for (const entry of entries) {
      if (entry.result?.provenance.toolCallId === toolCallId) {
        return true;
      }
    }
    return false;
  }

  async mutate<T>(
    mutator: (
      draft: { sessions: Record<string, SessionGoal[]>; results?: Record<string, GoalResult> },
      index: RuntimeIndexFile
    ) => T,
    options?: {
      readonly onCommitted?: (result: T, committed: RuntimeGoalsFile) => void;
    }
  ): Promise<T> {
    return this.tryMutate(
      (draft, index) => ({
        commit: true,
        result: mutator(draft, index),
      }),
      options
    );
  }

  async tryMutate<T>(
    mutator: (
      draft: { sessions: Record<string, SessionGoal[]>; results?: Record<string, GoalResult> },
      index: RuntimeIndexFile
    ) => { readonly commit: boolean; readonly result: T },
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
      const draft: {
        sessions: Record<string, SessionGoal[]>;
        results?: Record<string, GoalResult>;
      } = {
        sessions: draftSessions,
        ...(current.schemaVersion === 2 ? { results: { ...current.results } } : {}),
      };

      const index = this.#getIndexSnapshot();
      const decision = mutator(draft, index);
      if (!decision.commit) {
        outcome = decision.result;
        return;
      }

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
      if (draft.results !== undefined) {
        for (const result of Object.values(draft.results)) {
          const recordedMs = parseStrictIsoTimestampMs(
            result.provenance.recordedAt,
            `goalResult "${result.resultId}" recordedAt`
          );
          if (recordedMs > floorMs) {
            floorMs = recordedMs;
          }
        }
      }

      const nextUpdatedAt = new Date(Math.max(Date.now(), floorMs)).toISOString();

      // Enforce bounded per-session terminal retention: write and fsync evicted (SessionGoal, GoalResult)
      // pairs to the per-session JSONL archive BEFORE atomically rewriting goals.json.
      const pendingArchives: {
        readonly archiveFile: string;
        readonly lines: string[];
        readonly archivedGoalIds: string[];
      }[] = [];

      for (const [sid, list] of Object.entries(draftSessions)) {
        const terminalIndices: number[] = [];
        for (let i = 0; i < list.length; i += 1) {
          const item = list[i];
          if (item && isTerminalGoalStatus(item.status)) {
            terminalIndices.push(i);
          }
        }
        if (terminalIndices.length <= this.#maxTerminalGoalsPerSession) {
          continue;
        }

        const indexRecord = index.sessions[sid];
        if (!indexRecord) {
          throw new RuntimeError(
            'GOAL_STORE_CORRUPT',
            `Cannot archive terminal goals for unknown session "${sid}" missing from runtime index.`
          );
        }
        const { resolvedFile } = resolveAndVerifyGoalsArchivePath(this.#dataDir, indexRecord);
        const evictCount = terminalIndices.length - this.#maxTerminalGoalsPerSession;
        const evictIndexSet = new Set(terminalIndices.slice(0, evictCount));
        const lines: string[] = [];
        const archivedGoalIds: string[] = [];
        const retained: SessionGoal[] = [];

        for (let i = 0; i < list.length; i += 1) {
          const item = list[i];
          if (!item) {
            continue;
          }
          if (!evictIndexSet.has(i)) {
            retained.push(item);
            continue;
          }
          let linkedResult: GoalResult | undefined;
          if (item.resultId !== undefined && draft.results !== undefined) {
            linkedResult = draft.results[item.resultId];
            if (!linkedResult) {
              throw new RuntimeError(
                'GOAL_STORE_CORRUPT',
                `Completed goal "${item.goalId}" references missing GoalResult "${item.resultId}" during archive eviction.`
              );
            }
            delete draft.results[item.resultId];
          }
          const archiveEntry: ArchivedGoalEntry = {
            schemaVersion: 1,
            archivedAt: nextUpdatedAt,
            goal: item,
            ...(linkedResult !== undefined ? { result: linkedResult } : {}),
          };
          lines.push(JSON.stringify(archiveEntry));
          archivedGoalIds.push(item.goalId);
        }

        draftSessions[sid] = retained;
        pendingArchives.push({ archiveFile: resolvedFile, lines, archivedGoalIds });
      }

      for (const batch of pendingArchives) {
        appendJsonlLinesWithFsync(batch.archiveFile, batch.lines, 'runtime goals archive');
      }

      const next: RuntimeGoalsFile =
        draft.results !== undefined
          ? {
              schemaVersion: 2,
              updatedAt: nextUpdatedAt,
              sessions: draftSessions,
              results: draft.results,
            }
          : {
              schemaVersion: 1,
              updatedAt: nextUpdatedAt,
              sessions: draftSessions,
            };
      writeJsonAtomically(join(this.#dataDir, GOALS_FILENAME), next, 'runtime goals');
      for (const batch of pendingArchives) {
        for (const archivedId of batch.archivedGoalIds) {
          this.#archivedGoalIds.add(archivedId);
        }
      }
      this.#cached = next;
      outcome = decision.result;
      options?.onCommitted?.(decision.result, next);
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

export interface SettleSessionGoalOptions {
  readonly sessionId: string;
  readonly expectedGoalId: string;
  readonly expectedRevision: number;
  readonly targetStatus: 'completed' | 'blocked' | 'waiting';
  readonly toolName: GoalDeclarationToolName;
  readonly text: string;
  readonly claim?: GoalResultClaim;
  readonly executionId?: string;
  readonly runId?: string;
  readonly deliveryId?: string;
  readonly toolCallId?: string;
  readonly canCommit: () => boolean;
  readonly isInvalidated?: () => boolean;
}

export interface PauseGoalIfMatchOptions {
  readonly sessionId: string;
  readonly expectedGoalId: string;
  readonly expectedRevision: number;
  readonly canCommit: () => boolean;
  readonly isInvalidated?: () => boolean;
}

export type PauseGoalIfMatchResult =
  | { readonly status: 'paused'; readonly goal: SessionGoal }
  | { readonly status: 'write_failed'; readonly errorCode: 'WRITE_FAILED' }
  | {
      readonly status: 'skipped';
      readonly reason:
        | 'aborted_or_preempted'
        | 'runtime_closed'
        | 'goal_not_found'
        | 'goal_not_active'
        | 'goal_conflict';
    };

export interface GoalController {
  createGoal(options: CreateSessionGoalOptions): Promise<SessionGoal>;
  getGoal(options: GetSessionGoalOptions): Promise<SessionGoal | undefined>;
  getGoalResult(options: GetGoalResultOptions): Promise<GoalResult | undefined>;
  listGoals(filter?: ListSessionGoalsFilter): Promise<readonly SessionGoal[]>;
  updateGoal(options: UpdateSessionGoalOptions): Promise<SessionGoal>;
  pauseGoal(options: TransitionSessionGoalOptions): Promise<SessionGoal>;
  pauseGoalIfMatch(options: PauseGoalIfMatchOptions): Promise<PauseGoalIfMatchResult>;
  resumeGoal(options: TransitionSessionGoalOptions): Promise<SessionGoal>;
  cancelGoal(options: TransitionSessionGoalOptions): Promise<SessionGoal>;
  settleGoal(options: SettleSessionGoalOptions): Promise<RuntimeGoalSettlement>;
}

export function createGoalController(params: {
  readonly goalStore: SerializedGoalStore;
  readonly getIndexSnapshot: () => RuntimeIndexFile;
  readonly verifySessionSlotOwnership: (
    sessionId: string,
    projectId: string,
    workspace?: string
  ) => { readonly isOpening: boolean };
  readonly assertOpen: () => void;
  readonly onSessionGoalCommitted?: (
    sessionId: string,
    activeGoal: SessionGoal | undefined
  ) => void;
}): GoalController {
  const {
    goalStore,
    getIndexSnapshot,
    verifySessionSlotOwnership,
    assertOpen,
    onSessionGoalCommitted,
  } = params;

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
    verifySessionSlotOwnership(identity.sessionId, identity.projectId, identity.workspace);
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
          if (hasGoalIdAnywhere(draft.sessions, goalId) || goalStore.hasArchivedGoalId(goalId)) {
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

      const { isOpening } = verifySessionSlotOwnership(
        identity.sessionId,
        identity.projectId,
        identity.workspace
      );

      const record = getIndexSnapshot().sessions[identity.sessionId];
      if (!record) {
        if (isOpening) {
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
        if (match) {
          if (!includeTerminal && isTerminalGoalStatus(match.status)) {
            return undefined;
          }
          return cloneFrozenGoal(match);
        }
        if (!includeTerminal) {
          return undefined;
        }
        return goalStore.findArchivedGoalForSession(record, goalId);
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

    async getGoalResult(options: GetGoalResultOptions): Promise<GoalResult | undefined> {
      assertOpen();
      const identity = parseLookup(options, 'getGoalResult');
      const goalId =
        options.goalId !== undefined ? validateIdentifier('goalId', options.goalId) : undefined;
      const resultId =
        options.resultId !== undefined
          ? validateIdentifier('resultId', options.resultId)
          : undefined;
      if (goalId === undefined && resultId === undefined) {
        throw new RuntimeError(
          'INVALID_CONFIG',
          'getGoalResult requires at least one of "goalId" or "resultId".'
        );
      }

      const { isOpening } = verifySessionSlotOwnership(
        identity.sessionId,
        identity.projectId,
        identity.workspace
      );

      const record = getIndexSnapshot().sessions[identity.sessionId];
      if (!record) {
        if (isOpening) {
          return undefined;
        }
        throw new RuntimeError(
          'SESSION_NOT_FOUND',
          `Session "${identity.sessionId}" was not found.`
        );
      }
      verifySessionOwnership(record, identity.projectId, identity.workspace);

      const hotResult = findGoalResultForLookup({
        goalsFile: goalStore.getSnapshot(),
        projectId: identity.projectId,
        sessionId: identity.sessionId,
        ...(identity.workspace !== undefined ? { workspace: identity.workspace } : {}),
        ...(goalId !== undefined ? { goalId } : {}),
        ...(resultId !== undefined ? { resultId } : {}),
      });
      if (hotResult !== undefined) {
        return hotResult;
      }
      return goalStore.findArchivedGoalResultForSession(record, {
        projectId: identity.projectId,
        sessionId: identity.sessionId,
        ...(identity.workspace !== undefined ? { workspace: identity.workspace } : {}),
        ...(goalId !== undefined ? { goalId } : {}),
        ...(resultId !== undefined ? { resultId } : {}),
      });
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
        const { isOpening } = verifySessionSlotOwnership(sessionId, projectId, workspace);
        const record = getIndexSnapshot().sessions[sessionId];
        if (!record) {
          if (isOpening) {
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
          if (
            existing.status !== 'active' &&
            existing.status !== 'paused' &&
            existing.status !== 'blocked' &&
            existing.status !== 'waiting'
          ) {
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

    async pauseGoalIfMatch(options: PauseGoalIfMatchOptions): Promise<PauseGoalIfMatchResult> {
      try {
        return await goalStore.tryMutate<PauseGoalIfMatchResult>(
          (draft, index) => {
            if (!options.canCommit()) {
              return {
                commit: false,
                result: { status: 'skipped', reason: 'aborted_or_preempted' } as const,
              };
            }

            const sessionRecord = index.sessions[options.sessionId];
            if (!sessionRecord) {
              return {
                commit: false,
                result: { status: 'skipped', reason: 'goal_not_found' } as const,
              };
            }

            const list = draft.sessions[options.sessionId];
            const idx = list ? list.findIndex((g) => g.goalId === options.expectedGoalId) : -1;
            if (!list || idx < 0) {
              return {
                commit: false,
                result: { status: 'skipped', reason: 'goal_not_found' } as const,
              };
            }

            const existing = list[idx];
            if (!existing) {
              return {
                commit: false,
                result: { status: 'skipped', reason: 'goal_not_found' } as const,
              };
            }

            if (existing.status !== 'active') {
              return {
                commit: false,
                result: { status: 'skipped', reason: 'goal_not_active' } as const,
              };
            }

            if (existing.revision !== options.expectedRevision || options.isInvalidated?.()) {
              return {
                commit: false,
                result: { status: 'skipped', reason: 'goal_conflict' } as const,
              };
            }

            const now = resolveMonotonicGoalTimestamp(existing);
            const next: SessionGoal = {
              ...existing,
              status: 'paused',
              revision: existing.revision + 1,
              updatedAt: now,
              pausedAt: now,
            };
            validateGoalTimestampsAndStatus(next);
            list[idx] = next;

            return {
              commit: true,
              result: { status: 'paused', goal: cloneFrozenGoal(next) } as const,
            };
          },
          {
            onCommitted: (result, committed) => {
              if (result.status === 'paused') {
                onSessionGoalCommitted?.(
                  options.sessionId,
                  getActiveGoalFromSnapshot(committed, options.sessionId)
                );
              }
            },
          }
        );
      } catch (error) {
        if (error instanceof RuntimeError && error.code === 'WRITE_FAILED') {
          return { status: 'write_failed', errorCode: 'WRITE_FAILED' };
        }
        if (error instanceof RuntimeError && error.code === 'RUNTIME_CLOSED') {
          return { status: 'skipped', reason: 'runtime_closed' };
        }
        throw error;
      }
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
          if (
            existing.status !== 'paused' &&
            existing.status !== 'blocked' &&
            existing.status !== 'waiting'
          ) {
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
          if (
            existing.status !== 'active' &&
            existing.status !== 'paused' &&
            existing.status !== 'blocked' &&
            existing.status !== 'waiting'
          ) {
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

    async settleGoal(options: SettleSessionGoalOptions): Promise<RuntimeGoalSettlement> {
      if (!isValidGoalDeclarationFinalText(options.text)) {
        return freezeGoalSettlement({
          status: 'rejected',
          reason: 'invalid_declaration_text',
          goalId: options.expectedGoalId,
          targetStatus: options.targetStatus,
          toolName: options.toolName,
        });
      }
      try {
        return await goalStore.tryMutate(
          (draft, index) => {
            if (!options.canCommit()) {
              return {
                commit: false,
                result: freezeGoalSettlement({
                  status: 'rejected',
                  reason: 'run_not_completed',
                  goalId: options.expectedGoalId,
                  targetStatus: options.targetStatus,
                  toolName: options.toolName,
                }),
              };
            }

            const sessionRecord = index.sessions[options.sessionId];
            if (!sessionRecord) {
              return {
                commit: false,
                result: freezeGoalSettlement({
                  status: 'rejected',
                  reason: 'goal_not_found',
                  goalId: options.expectedGoalId,
                  targetStatus: options.targetStatus,
                  toolName: options.toolName,
                }),
              };
            }

            const list = draft.sessions[options.sessionId];
            const idx = list ? list.findIndex((g) => g.goalId === options.expectedGoalId) : -1;
            if (!list || idx < 0) {
              return {
                commit: false,
                result: freezeGoalSettlement({
                  status: 'rejected',
                  reason: 'goal_not_found',
                  goalId: options.expectedGoalId,
                  targetStatus: options.targetStatus,
                  toolName: options.toolName,
                }),
              };
            }

            const existing = list[idx];
            if (!existing) {
              return {
                commit: false,
                result: freezeGoalSettlement({
                  status: 'rejected',
                  reason: 'goal_not_found',
                  goalId: options.expectedGoalId,
                  targetStatus: options.targetStatus,
                  toolName: options.toolName,
                }),
              };
            }

            if (existing.status !== 'active') {
              return {
                commit: false,
                result: freezeGoalSettlement({
                  status: 'rejected',
                  reason: 'goal_not_active',
                  goalId: existing.goalId,
                  targetStatus: options.targetStatus,
                  toolName: options.toolName,
                }),
              };
            }

            if (existing.revision !== options.expectedRevision || options.isInvalidated?.()) {
              return {
                commit: false,
                result: freezeGoalSettlement({
                  status: 'rejected',
                  reason: 'goal_conflict',
                  goalId: existing.goalId,
                  targetStatus: options.targetStatus,
                  toolName: options.toolName,
                }),
              };
            }

            const now = resolveMonotonicGoalTimestamp(existing);
            const nextRevision = existing.revision + 1;
            const nextBase = {
              goalId: existing.goalId,
              sessionId: existing.sessionId,
              projectId: existing.projectId,
              workspace: existing.workspace,
              text: existing.text,
              revision: nextRevision,
              createdAt: existing.createdAt,
              updatedAt: now,
            };

            let next: SessionGoal;
            let resultId: string | undefined;
            if (options.targetStatus === 'completed') {
              if (
                options.claim === undefined ||
                options.runId === undefined ||
                options.deliveryId === undefined ||
                options.toolCallId === undefined
              ) {
                return {
                  commit: false,
                  result: freezeGoalSettlement({
                    status: 'rejected',
                    reason: 'incomplete_evidence',
                    goalId: existing.goalId,
                    targetStatus: options.targetStatus,
                    toolName: options.toolName,
                  }),
                };
              }
              const existingResults = draft.results ?? {};
              resultId = generateUniqueResultId(existingResults);
              const goalResult = buildGoalResult({
                resultId,
                goal: existing,
                nextRevision,
                claim: options.claim,
                ...(options.executionId !== undefined ? { executionId: options.executionId } : {}),
                runId: options.runId,
                deliveryId: options.deliveryId,
                toolCallId: options.toolCallId,
                recordedAt: now,
              });
              draft.results = {
                ...existingResults,
                [resultId]: goalResult,
              };
              next = {
                ...nextBase,
                status: 'completed',
                completedAt: now,
                completionSummary: options.claim.summary,
                resultId,
              };
            } else if (options.targetStatus === 'blocked') {
              next = {
                ...nextBase,
                status: 'blocked',
                blockedAt: now,
                blockedReason: options.text,
              };
            } else {
              next = {
                ...nextBase,
                status: 'waiting',
                waitingAt: now,
                waitingReason: options.text,
              };
            }

            validateGoalTimestampsAndStatus(next);
            list[idx] = next;

            return {
              commit: true,
              result: freezeGoalSettlement({
                status: 'committed',
                goalId: next.goalId,
                revision: next.revision,
                ...(resultId !== undefined ? { resultId } : {}),
                targetStatus: options.targetStatus,
                toolName: options.toolName,
              }),
            };
          },
          {
            onCommitted: (settlement, committed) => {
              if (settlement.status === 'committed') {
                onSessionGoalCommitted?.(
                  options.sessionId,
                  getActiveGoalFromSnapshot(committed, options.sessionId)
                );
              }
            },
          }
        );
      } catch (error) {
        if (error instanceof RuntimeError && error.code === 'WRITE_FAILED') {
          return freezeGoalSettlement({
            status: 'rejected',
            reason: 'write_failed',
            goalId: options.expectedGoalId,
            targetStatus: options.targetStatus,
            toolName: options.toolName,
          });
        }
        if (error instanceof RuntimeError && error.code === 'RUNTIME_CLOSED') {
          return freezeGoalSettlement({
            status: 'rejected',
            reason: 'run_not_completed',
            goalId: options.expectedGoalId,
            targetStatus: options.targetStatus,
            toolName: options.toolName,
          });
        }
        throw error;
      }
    },
  };
}
