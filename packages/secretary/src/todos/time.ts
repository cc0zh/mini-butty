import { countCodePoints } from '@mini-butty/shared';
import { SecretaryError } from '../errors.js';
import {
  MAX_TODO_INPUT_TIME_CODE_POINTS,
  MAX_TODO_TIMEZONE_CODE_POINTS,
  type TodoHostClockInfo,
} from './types.js';

const OFFSET_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|z|([+-])(\d{2}):?(\d{2}))$/u;
const LOCAL_DATETIME_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/u;
const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
const FIXED_OFFSET_TZ_PATTERN = /^([+-])(\d{2}):?(\d{2})$/u;

const MIN_YEAR = 1970;
const MAX_YEAR = 9999;

export interface ParsedReminderTime {
  readonly remindAt: string;
  readonly remindAtMs: number;
  readonly timeZone: string;
  readonly remindAtLocal: string;
  readonly inputTime: string;
}

export interface ParsedDueDate {
  readonly dueAt: string;
  readonly dueAtLocal: string;
  readonly dueTimeZone: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  switch (month) {
    case 1:
    case 3:
    case 5:
    case 7:
    case 8:
    case 10:
    case 12:
      return 31;
    case 4:
    case 6:
    case 9:
    case 11:
      return 30;
    case 2:
      return isLeapYear(year) ? 29 : 28;
    default:
      return 0;
  }
}

function assertValidCalendarParts(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  errorCode: 'TODO_INVALID_TIME' | 'STORE_CORRUPT'
): void {
  if (year < MIN_YEAR || year > MAX_YEAR) {
    throw new SecretaryError(
      errorCode,
      `Year ${year} must be between ${MIN_YEAR} and ${MAX_YEAR}.`
    );
  }
  if (month < 1 || month > 12) {
    throw new SecretaryError(errorCode, `Invalid month ${month}.`);
  }
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    throw new SecretaryError(
      errorCode,
      `Invalid calendar date ${year}-${pad2(month)}-${pad2(day)} (month has ${maxDay} days).`
    );
  }
  if (hour < 0 || hour > 23) {
    throw new SecretaryError(errorCode, `Invalid hour ${hour} (expected 00..23).`);
  }
  if (minute < 0 || minute > 59) {
    throw new SecretaryError(errorCode, `Invalid minute ${minute} (expected 00..59).`);
  }
  if (second < 0 || second > 59) {
    throw new SecretaryError(errorCode, `Invalid second ${second} (expected 00..59).`);
  }
  if (ms < 0 || ms > 999) {
    throw new SecretaryError(errorCode, `Invalid millisecond ${ms} (expected 000..999).`);
  }
}

function formatOffsetMinutes(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hh = Math.floor(abs / 60);
  const mm = abs % 60;
  return `${sign}${pad2(hh)}:${pad2(mm)}`;
}

function parseFixedOffsetMinutes(tz: string): number | undefined {
  if (tz === 'Z' || tz === 'UTC') {
    return 0;
  }
  const match = FIXED_OFFSET_TZ_PATTERN.exec(tz);
  if (!match) {
    return undefined;
  }
  const sign = match[1] === '-' ? -1 : 1;
  const hh = Number(match[2]);
  const mm = Number(match[3]);
  if (hh > 23 || mm > 59) {
    return undefined;
  }
  return sign * (hh * 60 + mm);
}

export function resolveSystemDefaultTimeZone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof resolved === 'string' && resolved.trim().length > 0) {
      Intl.DateTimeFormat('en-US', { timeZone: resolved });
      return resolved;
    }
  } catch {
    // Fall back to UTC if host environment has no valid IANA zone.
  }
  return 'UTC';
}

export function validateTimeZone(
  raw: unknown,
  errorCode:
    | 'INVALID_CONFIG'
    | 'TODO_INVALID_TIME'
    | 'SCHEDULE_INVALID_TIME'
    | 'STORE_CORRUPT' = 'TODO_INVALID_TIME'
): string {
  if (typeof raw !== 'string' || raw.includes('\0')) {
    throw new SecretaryError(errorCode, 'timeZone must be a valid non-empty string.');
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || countCodePoints(trimmed) > MAX_TODO_TIMEZONE_CODE_POINTS) {
    throw new SecretaryError(
      errorCode,
      `timeZone must be 1..${MAX_TODO_TIMEZONE_CODE_POINTS} characters.`
    );
  }
  const fixed = parseFixedOffsetMinutes(trimmed);
  if (fixed !== undefined) {
    return trimmed === 'Z' || trimmed === 'UTC' ? 'UTC' : formatOffsetMinutes(fixed);
  }
  try {
    const dtf = new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    const canonical = dtf.resolvedOptions().timeZone;
    return canonical || trimmed;
  } catch {
    throw new SecretaryError(
      errorCode,
      `Invalid timeZone "${trimmed}". Use a valid IANA timezone (e.g. "Asia/Shanghai", "UTC", "America/New_York") or fixed offset (e.g. "+08:00").`
    );
  }
}

interface LocalParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly weekday: string;
}

function getPartsInTimeZone(epochMs: number, timeZone: string): LocalParts {
  const fixedOffset = parseFixedOffsetMinutes(timeZone);
  if (fixedOffset !== undefined) {
    const shifted = new Date(epochMs + fixedOffset * 60_000);
    const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
      weekday: weekdays[shifted.getUTCDay()] ?? 'UTC',
    };
  }
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'long',
  });
  const parts = dtf.formatToParts(new Date(epochMs));
  const lookup = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  let hour = Number(lookup('hour'));
  if (hour === 24) {
    hour = 0;
  }
  return {
    year: Number(lookup('year')),
    month: Number(lookup('month')),
    day: Number(lookup('day')),
    hour,
    minute: Number(lookup('minute')),
    second: Number(lookup('second')),
    weekday: lookup('weekday'),
  };
}

function getOffsetMinutesAt(epochMs: number, timeZone: string): number {
  const fixedOffset = parseFixedOffsetMinutes(timeZone);
  if (fixedOffset !== undefined) {
    return fixedOffset;
  }
  const p = getPartsInTimeZone(epochMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const truncatedEpoch = Math.floor(epochMs / 1_000) * 1_000;
  return Math.round((asUtc - truncatedEpoch) / 60_000);
}

export function formatIsoInTimeZone(epochMs: number, timeZone: string): string {
  const p = getPartsInTimeZone(epochMs, timeZone);
  const offsetMin = getOffsetMinutesAt(epochMs, timeZone);
  const ms = ((epochMs % 1_000) + 1_000) % 1_000;
  const msSuffix = ms > 0 ? `.${pad3(ms)}` : '';
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}${msSuffix}${formatOffsetMinutes(offsetMin)}`;
}

export function buildHostClockInfo(nowMs: number, defaultTimeZone: string): TodoHostClockInfo {
  const tz = validateTimeZone(defaultTimeZone, 'INVALID_CONFIG');
  const p = getPartsInTimeZone(nowMs, tz);
  const offsetMin = getOffsetMinutesAt(nowMs, tz);
  const utcOffset = formatOffsetMinutes(offsetMin);
  return {
    nowIso: new Date(nowMs).toISOString(),
    nowMs,
    nowLocal: formatIsoInTimeZone(nowMs, tz),
    localDate: `${p.year}-${pad2(p.month)}-${pad2(p.day)}`,
    weekday: p.weekday,
    timeZone: tz,
    utcOffset,
  };
}

function localWallPartsToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  timeZone: string
): number {
  const fixedOffset = parseFixedOffsetMinutes(timeZone);
  const wallAsUtcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  if (fixedOffset !== undefined) {
    return wallAsUtcMs - fixedOffset * 60_000;
  }

  // Probe surrounding offsets to handle DST transitions cleanly and detect gaps/overlaps.
  const candidateOffsets = new Set<number>();
  for (const deltaHours of [-36, -12, -1, 0, 1, 12, 36]) {
    candidateOffsets.add(getOffsetMinutesAt(wallAsUtcMs + deltaHours * 3_600_000, timeZone));
  }

  const matches: number[] = [];
  for (const off of candidateOffsets) {
    const candidateMs = wallAsUtcMs - off * 60_000;
    const roundTrip = getPartsInTimeZone(candidateMs, timeZone);
    if (
      roundTrip.year === year &&
      roundTrip.month === month &&
      roundTrip.day === day &&
      roundTrip.hour === hour &&
      roundTrip.minute === minute &&
      roundTrip.second === second
    ) {
      if (!matches.includes(candidateMs)) {
        matches.push(candidateMs);
      }
    }
  }

  if (matches.length === 0) {
    throw new SecretaryError(
      'TODO_INVALID_TIME',
      `Local time ${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:${pad2(second)} does not exist in timezone "${timeZone}" (e.g. DST spring-forward gap). Specify an explicit UTC offset.`
    );
  }
  if (matches.length > 1) {
    matches.sort((a, b) => a - b);
    const offsetHints = matches
      .map((m) => formatOffsetMinutes(getOffsetMinutesAt(m, timeZone)))
      .join(' or ');
    throw new SecretaryError(
      'TODO_INVALID_TIME',
      `Local time ${year}-${pad2(month)}-${pad2(day)}T${pad2(hour)}:${pad2(minute)}:${pad2(second)} is ambiguous in timezone "${timeZone}" (DST overlap). Specify an explicit UTC offset (${offsetHints}).`
    );
  }
  return matches[0] as number;
}

function parseMsFraction(rawFraction: string | undefined): number {
  if (!rawFraction) {
    return 0;
  }
  return Number(rawFraction.padEnd(3, '0'));
}

export function parseReminderTimeInput(params: {
  readonly rawTime: unknown;
  readonly rawTimeZone?: unknown;
  readonly defaultTimeZone: string;
  readonly nowMs: number;
}): ParsedReminderTime {
  const { rawTime, rawTimeZone, defaultTimeZone, nowMs } = params;
  if (typeof rawTime !== 'string' || rawTime.includes('\0')) {
    throw new SecretaryError(
      'TODO_INVALID_TIME',
      'remindAt must be an ISO 8601 datetime string (e.g. "2026-12-29T09:00:00+08:00" or "2026-12-29T01:00:00Z").'
    );
  }
  const trimmed = rawTime.trim();
  if (trimmed.length === 0 || countCodePoints(trimmed) > MAX_TODO_INPUT_TIME_CODE_POINTS) {
    throw new SecretaryError(
      'TODO_INVALID_TIME',
      `remindAt must be a non-empty ISO 8601 datetime string (at most ${MAX_TODO_INPUT_TIME_CODE_POINTS} characters).`
    );
  }

  const effectiveTimeZone =
    rawTimeZone !== undefined
      ? validateTimeZone(rawTimeZone, 'TODO_INVALID_TIME')
      : validateTimeZone(defaultTimeZone, 'TODO_INVALID_TIME');

  let remindAtMs: number;
  let displayTimeZone = effectiveTimeZone;

  const offsetMatch = OFFSET_DATETIME_PATTERN.exec(trimmed);
  if (offsetMatch) {
    const year = Number(offsetMatch[1]);
    const month = Number(offsetMatch[2]);
    const day = Number(offsetMatch[3]);
    const hour = Number(offsetMatch[4]);
    const minute = Number(offsetMatch[5]);
    const second = offsetMatch[6] !== undefined ? Number(offsetMatch[6]) : 0;
    const ms = parseMsFraction(offsetMatch[7]);
    assertValidCalendarParts(year, month, day, hour, minute, second, ms, 'TODO_INVALID_TIME');

    const tzToken = offsetMatch[8] as string;
    let offsetMinutes = 0;
    if (tzToken !== 'Z' && tzToken !== 'z') {
      const sign = offsetMatch[9] === '-' ? -1 : 1;
      const offH = Number(offsetMatch[10]);
      const offM = Number(offsetMatch[11]);
      if (offH > 23 || offM > 59) {
        throw new SecretaryError('TODO_INVALID_TIME', `Invalid UTC offset "${tzToken}".`);
      }
      offsetMinutes = sign * (offH * 60 + offM);
      if (rawTimeZone === undefined) {
        // When caller gave an explicit offset without a separate IANA timeZone, format back with that offset.
        displayTimeZone = formatOffsetMinutes(offsetMinutes);
      }
    } else if (rawTimeZone === undefined) {
      displayTimeZone = 'UTC';
    }

    remindAtMs = Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMinutes * 60_000;
  } else {
    const localMatch = LOCAL_DATETIME_PATTERN.exec(trimmed);
    if (!localMatch) {
      if (DATE_ONLY_PATTERN.test(trimmed)) {
        throw new SecretaryError(
          'TODO_INVALID_TIME',
          `remindAt "${trimmed}" is missing a time of day. Provide an explicit ISO 8601 datetime such as "${trimmed}T09:00:00+08:00".`
        );
      }
      throw new SecretaryError(
        'TODO_INVALID_TIME',
        `Invalid remindAt format "${trimmed}". Expected an ISO 8601 datetime (e.g. "2026-12-29T09:00:00+08:00" or "2026-12-29T09:00:00" with timeZone).`
      );
    }
    const year = Number(localMatch[1]);
    const month = Number(localMatch[2]);
    const day = Number(localMatch[3]);
    const hour = Number(localMatch[4]);
    const minute = Number(localMatch[5]);
    const second = localMatch[6] !== undefined ? Number(localMatch[6]) : 0;
    const ms = parseMsFraction(localMatch[7]);
    assertValidCalendarParts(year, month, day, hour, minute, second, ms, 'TODO_INVALID_TIME');

    remindAtMs = localWallPartsToUtcMs(
      year,
      month,
      day,
      hour,
      minute,
      second,
      ms,
      effectiveTimeZone
    );
  }

  if (!Number.isSafeInteger(remindAtMs)) {
    throw new SecretaryError(
      'TODO_INVALID_TIME',
      `remindAt "${trimmed}" is outside the supported timestamp range.`
    );
  }

  if (remindAtMs <= nowMs) {
    const nowLocal = formatIsoInTimeZone(nowMs, displayTimeZone);
    const targetLocal = formatIsoInTimeZone(remindAtMs, displayTimeZone);
    throw new SecretaryError(
      'TODO_INVALID_TIME',
      `Reminder time ${targetLocal} (${new Date(remindAtMs).toISOString()}) is not in the future (current time is ${nowLocal} / ${new Date(nowMs).toISOString()}). Please provide a future time.`
    );
  }

  return {
    remindAt: new Date(remindAtMs).toISOString(),
    remindAtMs,
    timeZone: displayTimeZone,
    remindAtLocal: formatIsoInTimeZone(remindAtMs, displayTimeZone),
    inputTime: trimmed,
  };
}

/**
 * Parses an informational deadline (`dueAt`). Never arms a reminder timer.
 * Supports full ISO 8601 datetime (with offset or local + timeZone) or date-only `YYYY-MM-DD`.
 */
export function parseDueDateInput(params: {
  readonly rawDueAt: unknown;
  readonly rawTimeZone?: unknown;
  readonly defaultTimeZone: string;
}): ParsedDueDate {
  const { rawDueAt, rawTimeZone, defaultTimeZone } = params;
  if (typeof rawDueAt !== 'string' || rawDueAt.includes('\0')) {
    throw new SecretaryError(
      'TODO_INVALID_TIME',
      'dueAt must be an ISO 8601 date or datetime string (e.g. "2026-12-29" or "2026-12-29T18:00:00+08:00").'
    );
  }
  const trimmed = rawDueAt.trim();
  if (trimmed.length === 0 || countCodePoints(trimmed) > MAX_TODO_INPUT_TIME_CODE_POINTS) {
    throw new SecretaryError(
      'TODO_INVALID_TIME',
      `dueAt must be a non-empty ISO 8601 date or datetime string (at most ${MAX_TODO_INPUT_TIME_CODE_POINTS} characters).`
    );
  }

  const effectiveTimeZone =
    rawTimeZone !== undefined
      ? validateTimeZone(rawTimeZone, 'TODO_INVALID_TIME')
      : validateTimeZone(defaultTimeZone, 'TODO_INVALID_TIME');

  const dateOnly = DATE_ONLY_PATTERN.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    assertValidCalendarParts(year, month, day, 0, 0, 0, 0, 'TODO_INVALID_TIME');
    const canonical = `${year}-${pad2(month)}-${pad2(day)}`;
    return {
      dueAt: canonical,
      dueAtLocal: canonical,
      dueTimeZone: effectiveTimeZone,
    };
  }

  const offsetMatch = OFFSET_DATETIME_PATTERN.exec(trimmed);
  if (offsetMatch) {
    const year = Number(offsetMatch[1]);
    const month = Number(offsetMatch[2]);
    const day = Number(offsetMatch[3]);
    const hour = Number(offsetMatch[4]);
    const minute = Number(offsetMatch[5]);
    const second = offsetMatch[6] !== undefined ? Number(offsetMatch[6]) : 0;
    const ms = parseMsFraction(offsetMatch[7]);
    assertValidCalendarParts(year, month, day, hour, minute, second, ms, 'TODO_INVALID_TIME');

    const tzToken = offsetMatch[8] as string;
    let offsetMinutes = 0;
    let displayTimeZone = effectiveTimeZone;
    if (tzToken !== 'Z' && tzToken !== 'z') {
      const sign = offsetMatch[9] === '-' ? -1 : 1;
      const offH = Number(offsetMatch[10]);
      const offM = Number(offsetMatch[11]);
      if (offH > 23 || offM > 59) {
        throw new SecretaryError('TODO_INVALID_TIME', `Invalid UTC offset "${tzToken}".`);
      }
      offsetMinutes = sign * (offH * 60 + offM);
      if (rawTimeZone === undefined) {
        displayTimeZone = formatOffsetMinutes(offsetMinutes);
      }
    } else if (rawTimeZone === undefined) {
      displayTimeZone = 'UTC';
    }
    const dueMs = Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMinutes * 60_000;
    if (!Number.isSafeInteger(dueMs)) {
      throw new SecretaryError(
        'TODO_INVALID_TIME',
        `dueAt "${trimmed}" is outside the supported timestamp range.`
      );
    }
    return {
      dueAt: new Date(dueMs).toISOString(),
      dueAtLocal: formatIsoInTimeZone(dueMs, displayTimeZone),
      dueTimeZone: displayTimeZone,
    };
  }

  const localMatch = LOCAL_DATETIME_PATTERN.exec(trimmed);
  if (localMatch) {
    const year = Number(localMatch[1]);
    const month = Number(localMatch[2]);
    const day = Number(localMatch[3]);
    const hour = Number(localMatch[4]);
    const minute = Number(localMatch[5]);
    const second = localMatch[6] !== undefined ? Number(localMatch[6]) : 0;
    const ms = parseMsFraction(localMatch[7]);
    assertValidCalendarParts(year, month, day, hour, minute, second, ms, 'TODO_INVALID_TIME');
    const dueMs = localWallPartsToUtcMs(
      year,
      month,
      day,
      hour,
      minute,
      second,
      ms,
      effectiveTimeZone
    );
    return {
      dueAt: new Date(dueMs).toISOString(),
      dueAtLocal: formatIsoInTimeZone(dueMs, effectiveTimeZone),
      dueTimeZone: effectiveTimeZone,
    };
  }

  throw new SecretaryError(
    'TODO_INVALID_TIME',
    `Invalid dueAt format "${trimmed}". Expected "YYYY-MM-DD" or ISO 8601 datetime.`
  );
}
