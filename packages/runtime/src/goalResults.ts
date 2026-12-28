import { randomUUID } from 'node:crypto';
import { assertAllowedKeys as assertAllowedKeysShared } from '@mini-butty/shared';
import { RuntimeError } from './errors.js';
import {
  isPlainObject,
  validateIdentifier,
  validateWorkspace,
  workspacesEqual,
} from './storage.js';
import type {
  GoalResult,
  GoalResultArtifact,
  GoalResultArtifactKind,
  GoalResultCheck,
  GoalResultCheckOutcome,
  GoalResultClaim,
  RuntimeGoalsFile,
  RuntimeIndexFile,
  SessionGoal,
} from './types.js';

export const MAX_GOAL_RESULT_SUMMARY_LENGTH = 4_000;
export const MAX_GOAL_RESULT_ARTIFACTS = 8;
export const MAX_GOAL_RESULT_ARTIFACT_REF_LENGTH = 512;
export const MAX_GOAL_RESULT_ARTIFACT_LABEL_LENGTH = 200;
export const MAX_GOAL_RESULT_CHECKS = 8;
export const MAX_GOAL_RESULT_CHECK_NAME_LENGTH = 200;
export const MAX_GOAL_RESULT_CHECK_DETAIL_LENGTH = 500;
export const MAX_GOAL_RESULT_CLAIM_UTF8_BYTES = 24 * 1024;

export const VALID_GOAL_RESULT_ARTIFACT_KINDS: ReadonlySet<GoalResultArtifactKind> = new Set([
  'file',
  'url',
  'note',
  'commit',
  'other',
]);

export const VALID_GOAL_RESULT_CHECK_OUTCOMES: ReadonlySet<GoalResultCheckOutcome> = new Set([
  'passed',
  'failed',
  'skipped',
]);

const CLAIM_ALLOWED_KEYS = new Set(['summary', 'artifacts', 'checks']);
const ARTIFACT_ALLOWED_KEYS = new Set(['kind', 'ref', 'label']);
const CHECK_ALLOWED_KEYS = new Set(['name', 'outcome', 'detail']);
const RESULT_ALLOWED_KEYS = new Set([
  'resultId',
  'goalId',
  'goalRevision',
  'sessionId',
  'projectId',
  'workspace',
  'claim',
  'provenance',
  'verification',
]);
const PROVENANCE_ALLOWED_KEYS = new Set([
  'executionId',
  'runId',
  'deliveryId',
  'toolCallId',
  'recordedAt',
]);
const VERIFICATION_ALLOWED_KEYS = new Set(['status']);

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
export function parseStrictIsoTimestampMs(raw: string, context: string): number {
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

export function isValidBoundedText(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    !value.includes('\0') &&
    value.trim().length > 0 &&
    value.length >= 1 &&
    value.length <= maxLength
  );
}

export function scrubSensitiveText(text: string, getSecretValues?: () => Iterable<string>): string {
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

function isStrictDenseArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) {
    return false;
  }
  if (Object.keys(value).length !== value.length) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    if (!Object.hasOwn(value, i)) {
      return false;
    }
  }
  return true;
}

function failClaimValidation(message: string, asStoreCorrupt: boolean): never {
  if (asStoreCorrupt) {
    throw new RuntimeError('GOAL_STORE_CORRUPT', message);
  }
  throw new Error(message);
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
  asStoreCorrupt: boolean
): void {
  assertAllowedKeysShared(obj, allowed, context, (message) =>
    asStoreCorrupt ? new RuntimeError('GOAL_STORE_CORRUPT', message) : new Error(message)
  );
}

function assertNonEmptyTextField(
  value: unknown,
  fieldPath: string,
  maxLength: number,
  asStoreCorrupt: boolean
): string {
  if (typeof value !== 'string') {
    failClaimValidation(`Invalid ${fieldPath}: must be a string.`, asStoreCorrupt);
  }
  if (!isValidBoundedText(value, maxLength)) {
    failClaimValidation(
      `Invalid ${fieldPath}: must be a non-empty, non-whitespace string without NUL bytes and at most ${maxLength} UTF-16 code units.`,
      asStoreCorrupt
    );
  }
  return value;
}

function computeClaimUtf8Bytes(claim: GoalResultClaim): number {
  return Buffer.byteLength(JSON.stringify(claim), 'utf8');
}

function parseAndValidateClaim(rawArgs: unknown, asStoreCorrupt: boolean): GoalResultClaim {
  if (!isPlainObject(rawArgs)) {
    failClaimValidation('Invalid goal_complete claim: expected a plain object.', asStoreCorrupt);
  }
  assertAllowedKeys(rawArgs, CLAIM_ALLOWED_KEYS, 'goal_complete arguments', asStoreCorrupt);

  if (!Object.hasOwn(rawArgs, 'summary')) {
    failClaimValidation('Invalid goal_complete arguments: "summary" is required.', asStoreCorrupt);
  }
  const summary = assertNonEmptyTextField(
    rawArgs.summary,
    'goal_complete.summary',
    MAX_GOAL_RESULT_SUMMARY_LENGTH,
    asStoreCorrupt
  );

  let artifacts: GoalResultArtifact[] | undefined;
  if (Object.hasOwn(rawArgs, 'artifacts')) {
    if (!isStrictDenseArray(rawArgs.artifacts)) {
      failClaimValidation(
        'Invalid goal_complete.artifacts: must be a strict array.',
        asStoreCorrupt
      );
    }
    if (rawArgs.artifacts.length > MAX_GOAL_RESULT_ARTIFACTS) {
      failClaimValidation(
        `Invalid goal_complete.artifacts: at most ${MAX_GOAL_RESULT_ARTIFACTS} items allowed.`,
        asStoreCorrupt
      );
    }
    artifacts = rawArgs.artifacts.map((entry, idx) => {
      if (!isPlainObject(entry)) {
        failClaimValidation(
          `Invalid goal_complete.artifacts[${idx}]: expected a plain object.`,
          asStoreCorrupt
        );
      }
      assertAllowedKeys(
        entry,
        ARTIFACT_ALLOWED_KEYS,
        `goal_complete.artifacts[${idx}]`,
        asStoreCorrupt
      );
      if (
        typeof entry.kind !== 'string' ||
        !VALID_GOAL_RESULT_ARTIFACT_KINDS.has(entry.kind as GoalResultArtifactKind)
      ) {
        failClaimValidation(
          `Invalid goal_complete.artifacts[${idx}].kind: expected one of file, url, note, commit, other.`,
          asStoreCorrupt
        );
      }
      const ref = assertNonEmptyTextField(
        entry.ref,
        `goal_complete.artifacts[${idx}].ref`,
        MAX_GOAL_RESULT_ARTIFACT_REF_LENGTH,
        asStoreCorrupt
      );
      let label: string | undefined;
      if (Object.hasOwn(entry, 'label')) {
        label = assertNonEmptyTextField(
          entry.label,
          `goal_complete.artifacts[${idx}].label`,
          MAX_GOAL_RESULT_ARTIFACT_LABEL_LENGTH,
          asStoreCorrupt
        );
      }
      return {
        kind: entry.kind as GoalResultArtifactKind,
        ref,
        ...(label !== undefined ? { label } : {}),
      };
    });
  }

  let checks: GoalResultCheck[] | undefined;
  if (Object.hasOwn(rawArgs, 'checks')) {
    if (!isStrictDenseArray(rawArgs.checks)) {
      failClaimValidation('Invalid goal_complete.checks: must be a strict array.', asStoreCorrupt);
    }
    if (rawArgs.checks.length > MAX_GOAL_RESULT_CHECKS) {
      failClaimValidation(
        `Invalid goal_complete.checks: at most ${MAX_GOAL_RESULT_CHECKS} items allowed.`,
        asStoreCorrupt
      );
    }
    checks = rawArgs.checks.map((entry, idx) => {
      if (!isPlainObject(entry)) {
        failClaimValidation(
          `Invalid goal_complete.checks[${idx}]: expected a plain object.`,
          asStoreCorrupt
        );
      }
      assertAllowedKeys(entry, CHECK_ALLOWED_KEYS, `goal_complete.checks[${idx}]`, asStoreCorrupt);
      const name = assertNonEmptyTextField(
        entry.name,
        `goal_complete.checks[${idx}].name`,
        MAX_GOAL_RESULT_CHECK_NAME_LENGTH,
        asStoreCorrupt
      );
      if (
        typeof entry.outcome !== 'string' ||
        !VALID_GOAL_RESULT_CHECK_OUTCOMES.has(entry.outcome as GoalResultCheckOutcome)
      ) {
        failClaimValidation(
          `Invalid goal_complete.checks[${idx}].outcome: expected one of passed, failed, skipped.`,
          asStoreCorrupt
        );
      }
      let detail: string | undefined;
      if (Object.hasOwn(entry, 'detail')) {
        detail = assertNonEmptyTextField(
          entry.detail,
          `goal_complete.checks[${idx}].detail`,
          MAX_GOAL_RESULT_CHECK_DETAIL_LENGTH,
          asStoreCorrupt
        );
      }
      return {
        name,
        outcome: entry.outcome as GoalResultCheckOutcome,
        ...(detail !== undefined ? { detail } : {}),
      };
    });
  }

  const claim: GoalResultClaim = {
    summary,
    ...(artifacts !== undefined ? { artifacts } : {}),
    ...(checks !== undefined ? { checks } : {}),
  };

  if (computeClaimUtf8Bytes(claim) > MAX_GOAL_RESULT_CLAIM_UTF8_BYTES) {
    failClaimValidation(
      `Invalid goal_complete claim: serialized JSON exceeds ${MAX_GOAL_RESULT_CLAIM_UTF8_BYTES} UTF-8 bytes.`,
      asStoreCorrupt
    );
  }

  return claim;
}

function deepFreezeClaim(claim: GoalResultClaim): GoalResultClaim {
  const artifacts = claim.artifacts
    ? Object.freeze(
        claim.artifacts.map((artifact) =>
          Object.freeze({
            kind: artifact.kind,
            ref: artifact.ref,
            ...(artifact.label !== undefined ? { label: artifact.label } : {}),
          })
        )
      )
    : undefined;
  const checks = claim.checks
    ? Object.freeze(
        claim.checks.map((check) =>
          Object.freeze({
            name: check.name,
            outcome: check.outcome,
            ...(check.detail !== undefined ? { detail: check.detail } : {}),
          })
        )
      )
    : undefined;

  return Object.freeze({
    summary: claim.summary,
    ...(artifacts !== undefined ? { artifacts } : {}),
    ...(checks !== undefined ? { checks } : {}),
  });
}

/**
 * Validates raw `goal_complete` tool arguments BEFORE Pi schema coercion or null-dropping.
 * Returns a clean, canonical, non-frozen claim object ready for Pi schema validation without
 * echoing raw values or secret strings in thrown error messages.
 */
export function validateGoalCompleteClaimArgs(rawArgs: unknown): GoalResultClaim {
  return parseAndValidateClaim(rawArgs, false);
}

/**
 * Validates raw `goal_complete` parameters, scrubs every free-text field against registered
 * sensitive values, re-validates every individual field and the 24 KiB UTF-8 JSON total, and
 * returns a deep-frozen `GoalResultClaim`. Never truncates silently or echoes sensitive input.
 */
export function validateAndScrubGoalCompleteClaim(
  rawArgs: unknown,
  getSecretValues?: () => Iterable<string>
): GoalResultClaim {
  const rawClaim = parseAndValidateClaim(rawArgs, false);

  const scrubTextField = (text: string, fieldPath: string, maxLength: number): string => {
    const scrubbed = scrubSensitiveText(text, getSecretValues);
    if (!isValidBoundedText(scrubbed, maxLength)) {
      throw new Error(
        `Invalid ${fieldPath}: after sanitization must remain a non-empty, non-whitespace string without NUL bytes and at most ${maxLength} UTF-16 code units.`
      );
    }
    return scrubbed;
  };

  const summary = scrubTextField(
    rawClaim.summary,
    'goal_complete.summary',
    MAX_GOAL_RESULT_SUMMARY_LENGTH
  );

  const artifacts = rawClaim.artifacts?.map((artifact, idx) => {
    const ref = scrubTextField(
      artifact.ref,
      `goal_complete.artifacts[${idx}].ref`,
      MAX_GOAL_RESULT_ARTIFACT_REF_LENGTH
    );
    const label =
      artifact.label !== undefined
        ? scrubTextField(
            artifact.label,
            `goal_complete.artifacts[${idx}].label`,
            MAX_GOAL_RESULT_ARTIFACT_LABEL_LENGTH
          )
        : undefined;
    return {
      kind: artifact.kind,
      ref,
      ...(label !== undefined ? { label } : {}),
    };
  });

  const checks = rawClaim.checks?.map((check, idx) => {
    const name = scrubTextField(
      check.name,
      `goal_complete.checks[${idx}].name`,
      MAX_GOAL_RESULT_CHECK_NAME_LENGTH
    );
    const detail =
      check.detail !== undefined
        ? scrubTextField(
            check.detail,
            `goal_complete.checks[${idx}].detail`,
            MAX_GOAL_RESULT_CHECK_DETAIL_LENGTH
          )
        : undefined;
    return {
      name,
      outcome: check.outcome,
      ...(detail !== undefined ? { detail } : {}),
    };
  });

  const scrubbedClaim: GoalResultClaim = {
    summary,
    ...(artifacts !== undefined ? { artifacts } : {}),
    ...(checks !== undefined ? { checks } : {}),
  };

  if (computeClaimUtf8Bytes(scrubbedClaim) > MAX_GOAL_RESULT_CLAIM_UTF8_BYTES) {
    throw new Error(
      `Invalid goal_complete claim: serialized JSON after sanitization exceeds ${MAX_GOAL_RESULT_CLAIM_UTF8_BYTES} UTF-8 bytes.`
    );
  }

  return deepFreezeClaim(scrubbedClaim);
}

export function cloneAndFreezeGoalResult(result: GoalResult): GoalResult {
  const claim = deepFreezeClaim(result.claim);
  const provenance = Object.freeze({
    ...(result.provenance.executionId !== undefined
      ? { executionId: result.provenance.executionId }
      : {}),
    runId: result.provenance.runId,
    deliveryId: result.provenance.deliveryId,
    toolCallId: result.provenance.toolCallId,
    recordedAt: result.provenance.recordedAt,
  });
  const verification = Object.freeze({
    status: result.verification.status,
  });

  return Object.freeze({
    resultId: result.resultId,
    goalId: result.goalId,
    goalRevision: result.goalRevision,
    sessionId: result.sessionId,
    projectId: result.projectId,
    workspace: result.workspace,
    claim,
    provenance,
    verification,
  });
}

export function generateUniqueResultId(
  existingResults: Readonly<Record<string, GoalResult>>
): string {
  for (;;) {
    const candidate = randomUUID();
    if (!Object.hasOwn(existingResults, candidate)) {
      return candidate;
    }
  }
}

function assertNonEmptyRunField(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.includes('\0') || value.trim().length === 0) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `GoalResult provenance "${fieldName}" must be a non-empty string without NUL bytes.`
    );
  }
  return value;
}

export function buildGoalResult(params: {
  readonly resultId: string;
  readonly goal: SessionGoal;
  readonly nextRevision: number;
  readonly claim: GoalResultClaim;
  readonly executionId?: string;
  readonly runId: string;
  readonly deliveryId: string;
  readonly toolCallId: string;
  readonly recordedAt: string;
}): GoalResult {
  const resultId = validateIdentifier('resultId', params.resultId);
  const executionId =
    params.executionId !== undefined
      ? assertNonEmptyRunField(params.executionId, 'executionId')
      : undefined;
  const runId = assertNonEmptyRunField(params.runId, 'runId');
  const deliveryId = assertNonEmptyRunField(params.deliveryId, 'deliveryId');
  const toolCallId = assertNonEmptyRunField(params.toolCallId, 'toolCallId');
  parseStrictIsoTimestampMs(params.recordedAt, `goalResult "${resultId}" recordedAt`);

  if (!Number.isSafeInteger(params.nextRevision) || params.nextRevision < 2) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      `GoalResult goalRevision must be a safe integer >= 2, got ${String(params.nextRevision)}.`
    );
  }

  return cloneAndFreezeGoalResult({
    resultId,
    goalId: params.goal.goalId,
    goalRevision: params.nextRevision,
    sessionId: params.goal.sessionId,
    projectId: params.goal.projectId,
    workspace: params.goal.workspace,
    claim: params.claim,
    provenance: {
      ...(executionId !== undefined ? { executionId } : {}),
      runId,
      deliveryId,
      toolCallId,
      recordedAt: params.recordedAt,
    },
    verification: {
      status: 'unverified',
    },
  });
}

function assertPersistedRunString(value: unknown, fieldName: string, resultId: string): string {
  if (typeof value !== 'string' || value.includes('\0') || value.trim().length === 0) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `GoalResult "${resultId}" has invalid provenance "${fieldName}".`
    );
  }
  return value;
}

export function validatePersistedGoalResultRecord(params: {
  readonly resultIdKey: string;
  readonly value: unknown;
  readonly goalsById: ReadonlyMap<string, SessionGoal>;
  readonly indexSnapshot: RuntimeIndexFile;
}): GoalResult {
  const { resultIdKey, value, goalsById, indexSnapshot } = params;

  let validResultKey: string;
  try {
    validResultKey = validateIdentifier('resultId', resultIdKey);
  } catch (error) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Goals store contains invalid resultId key "${resultIdKey}".`,
      { cause: error }
    );
  }

  if (!isPlainObject(value)) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Corrupt GoalResult record for "${validResultKey}" in goals store.`
    );
  }
  assertAllowedKeys(value, RESULT_ALLOWED_KEYS, `goalResult "${validResultKey}"`, true);

  if (
    typeof value.resultId !== 'string' ||
    typeof value.goalId !== 'string' ||
    typeof value.goalRevision !== 'number' ||
    typeof value.sessionId !== 'string' ||
    typeof value.projectId !== 'string' ||
    typeof value.workspace !== 'string'
  ) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Malformed GoalResult fields for "${validResultKey}".`
    );
  }

  let resultId: string;
  let goalId: string;
  let sessionId: string;
  let projectId: string;
  let workspace: string;
  try {
    resultId = validateIdentifier('resultId', value.resultId);
    goalId = validateIdentifier('goalId', value.goalId);
    sessionId = validateIdentifier('sessionId', value.sessionId);
    projectId = validateIdentifier('projectId', value.projectId);
    workspace = validateWorkspace(value.workspace);
  } catch (error) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `Invalid identity fields on GoalResult "${validResultKey}".`,
      { cause: error }
    );
  }

  if (resultId !== validResultKey) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `GoalResult "${resultId}" does not match map key "${validResultKey}".`
    );
  }

  const goal = goalsById.get(goalId);
  if (!goal) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `GoalResult "${resultId}" references missing goal "${goalId}".`
    );
  }
  if (goal.status !== 'completed') {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `GoalResult "${resultId}" references non-completed goal "${goalId}" (status: "${goal.status}").`
    );
  }
  if (goal.resultId !== resultId) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `GoalResult "${resultId}" breaks 1-to-1 link with goal "${goalId}" (goal.resultId="${String(goal.resultId)}").`
    );
  }
  if (
    !Number.isSafeInteger(value.goalRevision) ||
    value.goalRevision < 2 ||
    value.goalRevision !== goal.revision
  ) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `GoalResult "${resultId}" goalRevision "${String(value.goalRevision)}" does not match completed goal revision ${goal.revision}.`
    );
  }
  if (sessionId !== goal.sessionId || projectId !== goal.projectId) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `GoalResult "${resultId}" ownership does not match goal "${goalId}".`
    );
  }
  const indexRecord = indexSnapshot.sessions[sessionId];
  if (
    !indexRecord ||
    indexRecord.projectId !== projectId ||
    !workspacesEqual(workspace, goal.workspace) ||
    !workspacesEqual(workspace, indexRecord.workspace)
  ) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `GoalResult "${resultId}" workspace/session ownership mismatch.`
    );
  }

  const claim = parseAndValidateClaim(value.claim, true);
  if (claim.summary !== goal.completionSummary) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `GoalResult "${resultId}" claim.summary does not match goal "${goalId}" completionSummary.`
    );
  }

  if (!isPlainObject(value.provenance)) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `GoalResult "${resultId}" must carry a plain provenance object.`
    );
  }
  assertAllowedKeys(
    value.provenance,
    PROVENANCE_ALLOWED_KEYS,
    `goalResult "${resultId}" provenance`,
    true
  );
  const executionId =
    value.provenance.executionId !== undefined
      ? assertPersistedRunString(value.provenance.executionId, 'executionId', resultId)
      : undefined;
  const runId = assertPersistedRunString(value.provenance.runId, 'runId', resultId);
  const deliveryId = assertPersistedRunString(value.provenance.deliveryId, 'deliveryId', resultId);
  const toolCallId = assertPersistedRunString(value.provenance.toolCallId, 'toolCallId', resultId);
  if (typeof value.provenance.recordedAt !== 'string') {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `GoalResult "${resultId}" provenance.recordedAt must be a string.`
    );
  }
  const recordedMs = parseStrictIsoTimestampMs(
    value.provenance.recordedAt,
    `goalResult "${resultId}" recordedAt`
  );
  const completedMs = parseStrictIsoTimestampMs(
    goal.completedAt ?? '',
    `goal "${goalId}" completedAt`
  );
  if (recordedMs !== completedMs) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `GoalResult "${resultId}" provenance.recordedAt does not match goal "${goalId}" completedAt.`
    );
  }

  if (!isPlainObject(value.verification)) {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `GoalResult "${resultId}" must carry a plain verification object.`
    );
  }
  assertAllowedKeys(
    value.verification,
    VERIFICATION_ALLOWED_KEYS,
    `goalResult "${resultId}" verification`,
    true
  );
  if (value.verification.status !== 'unverified') {
    throw new RuntimeError(
      'GOAL_STORE_CORRUPT',
      `GoalResult "${resultId}" has invalid verification status "${String(value.verification.status)}".`
    );
  }

  return cloneAndFreezeGoalResult({
    resultId,
    goalId,
    goalRevision: value.goalRevision,
    sessionId,
    projectId,
    workspace,
    claim,
    provenance: {
      ...(executionId !== undefined ? { executionId } : {}),
      runId,
      deliveryId,
      toolCallId,
      recordedAt: value.provenance.recordedAt,
    },
    verification: {
      status: 'unverified',
    },
  });
}

export function findGoalResultForLookup(params: {
  readonly goalsFile: RuntimeGoalsFile;
  readonly projectId: string;
  readonly sessionId: string;
  readonly workspace?: string;
  readonly goalId?: string;
  readonly resultId?: string;
}): GoalResult | undefined {
  const { goalsFile, projectId, sessionId, workspace, goalId, resultId } = params;
  if (goalsFile.schemaVersion !== 2) {
    return undefined;
  }

  const matchesOwnership = (candidate: GoalResult): boolean =>
    candidate.sessionId === sessionId &&
    candidate.projectId === projectId &&
    (workspace === undefined || workspacesEqual(candidate.workspace, workspace));

  if (resultId !== undefined) {
    const candidate = goalsFile.results[resultId];
    if (!candidate || !matchesOwnership(candidate)) {
      return undefined;
    }
    if (goalId !== undefined && candidate.goalId !== goalId) {
      return undefined;
    }
    return cloneAndFreezeGoalResult(candidate);
  }

  if (goalId === undefined) {
    return undefined;
  }

  const sessionGoals = goalsFile.sessions[sessionId];
  const goal = sessionGoals?.find((g) => g.goalId === goalId);
  if (goal?.status !== 'completed' || goal.resultId === undefined) {
    return undefined;
  }
  const candidate = goalsFile.results[goal.resultId];
  if (!candidate || !matchesOwnership(candidate) || candidate.goalId !== goalId) {
    return undefined;
  }
  return cloneAndFreezeGoalResult(candidate);
}
