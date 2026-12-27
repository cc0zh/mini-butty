import { SecretaryError } from '../errors.js';
import { formatIsoInTimeZone, parseReminderTimeInput, validateTimeZone } from '../todos/time.js';
import type { NormalizedScheduleRule, ScheduleRule } from './types.js';

export interface ComputedOccurrence {
  readonly nextRunAt: string;
  readonly nextRunAtMs: number;
  readonly nextRunAtLocal: string;
}

const FIXED_OFFSET_TZ_PATTERN = /^([+-])(\d{2}):?(\d{2})$/u;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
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

interface LocalCalendarDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  /** ISO weekday: 1 = Monday .. 7 = Sunday */
  readonly isoWeekday: number;
}

function jsDayToIsoWeekday(jsDay: number): number {
  return jsDay === 0 ? 7 : jsDay;
}

function getLocalDateAndIsoWeekday(epochMs: number, timeZone: string): LocalCalendarDate {
  const fixedOffset = parseFixedOffsetMinutes(timeZone);
  if (fixedOffset !== undefined) {
    const shifted = new Date(epochMs + fixedOffset * 60_000);
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      isoWeekday: jsDayToIsoWeekday(shifted.getUTCDay()),
    };
  }
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  });
  const parts = dtf.formatToParts(new Date(epochMs));
  const lookup = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  const wdMap: Record<string, number> = {
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
    Sun: 7,
  };
  return {
    year: Number(lookup('year')),
    month: Number(lookup('month')),
    day: Number(lookup('day')),
    isoWeekday: wdMap[lookup('weekday')] ?? 1,
  };
}

function getLocalPartsHMS(
  epochMs: number,
  timeZone: string
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const fixedOffset = parseFixedOffsetMinutes(timeZone);
  if (fixedOffset !== undefined) {
    const shifted = new Date(epochMs + fixedOffset * 60_000);
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
      second: shifted.getUTCSeconds(),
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
  });
  const parts = dtf.formatToParts(new Date(epochMs));
  const lookup = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  let hour = Number(lookup('hour'));
  if (hour === 24) hour = 0;
  return {
    year: Number(lookup('year')),
    month: Number(lookup('month')),
    day: Number(lookup('day')),
    hour,
    minute: Number(lookup('minute')),
    second: Number(lookup('second')),
  };
}

function getOffsetMinutesAt(epochMs: number, timeZone: string): number {
  const fixedOffset = parseFixedOffsetMinutes(timeZone);
  if (fixedOffset !== undefined) {
    return fixedOffset;
  }
  const p = getLocalPartsHMS(epochMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  const truncatedEpoch = Math.floor(epochMs / 1_000) * 1_000;
  return Math.round((asUtc - truncatedEpoch) / 60_000);
}

/**
 * Converts a local calendar date + HH:mm in `timeZone` to a UTC epoch ms for recurring schedules:
 * - DST spring-forward gap (wall time does not exist): returns `undefined` (skips that nonexistent day).
 * - DST fall-back overlap (wall time occurs twice): returns the FIRST (earlier) UTC instant, never firing twice.
 */
function resolveRecurringLocalToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): number | undefined {
  const wallAsUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const fixedOffset = parseFixedOffsetMinutes(timeZone);
  if (fixedOffset !== undefined) {
    return wallAsUtcMs - fixedOffset * 60_000;
  }

  const candidateOffsets = new Set<number>();
  for (const deltaHours of [-36, -12, -1, 0, 1, 12, 36]) {
    candidateOffsets.add(getOffsetMinutesAt(wallAsUtcMs + deltaHours * 3_600_000, timeZone));
  }

  const matches: number[] = [];
  for (const off of candidateOffsets) {
    const candidateMs = wallAsUtcMs - off * 60_000;
    const rt = getLocalPartsHMS(candidateMs, timeZone);
    if (
      rt.year === year &&
      rt.month === month &&
      rt.day === day &&
      rt.hour === hour &&
      rt.minute === minute &&
      rt.second === 0
    ) {
      if (!matches.includes(candidateMs)) {
        matches.push(candidateMs);
      }
    }
  }
  if (matches.length === 0) {
    return undefined;
  }
  matches.sort((a, b) => a - b);
  return matches[0];
}

function addCalendarDays(year: number, month: number, day: number, delta: number) {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    isoWeekday: jsDayToIsoWeekday(d.getUTCDay()),
  };
}

function matchesWeekday(
  rule: Exclude<NormalizedScheduleRule, { kind: 'once' }>,
  isoWeekday: number
): boolean {
  if (rule.kind === 'daily') {
    return true;
  }
  if (rule.kind === 'weekdays') {
    return isoWeekday >= 1 && isoWeekday <= 5;
  }
  return rule.daysOfWeek.includes(isoWeekday);
}

export function normalizeScheduleRuleInput(params: {
  readonly rawRule: ScheduleRule;
  readonly defaultTimeZone: string;
  readonly nowMs: number;
}): NormalizedScheduleRule {
  const { rawRule, defaultTimeZone, nowMs } = params;
  if (rawRule.kind === 'once') {
    const parsed = parseReminderTimeInput({
      rawTime: rawRule.at,
      ...(rawRule.timeZone !== undefined ? { rawTimeZone: rawRule.timeZone } : {}),
      defaultTimeZone,
      nowMs,
    });
    return {
      kind: 'once',
      at: parsed.remindAt,
      atMs: parsed.remindAtMs,
      atLocal: parsed.remindAtLocal,
      timeZone: parsed.timeZone,
    };
  }

  const timeZone = validateTimeZone(rawRule.timeZone, 'SCHEDULE_INVALID_TIME');
  if (
    typeof rawRule.hour !== 'number' ||
    !Number.isSafeInteger(rawRule.hour) ||
    rawRule.hour < 0 ||
    rawRule.hour > 23
  ) {
    throw new SecretaryError('SCHEDULE_INVALID_TIME', 'hour must be an integer between 0 and 23.');
  }
  if (
    typeof rawRule.minute !== 'number' ||
    !Number.isSafeInteger(rawRule.minute) ||
    rawRule.minute < 0 ||
    rawRule.minute > 59
  ) {
    throw new SecretaryError(
      'SCHEDULE_INVALID_TIME',
      'minute must be an integer between 0 and 59.'
    );
  }

  if (rawRule.kind === 'daily' || rawRule.kind === 'weekdays') {
    return {
      kind: rawRule.kind,
      hour: rawRule.hour,
      minute: rawRule.minute,
      timeZone,
    };
  }

  if (!Array.isArray(rawRule.daysOfWeek) || rawRule.daysOfWeek.length === 0) {
    throw new SecretaryError(
      'SCHEDULE_INVALID_TIME',
      'weekly rule requires a non-empty daysOfWeek array (1=Monday .. 7=Sunday).'
    );
  }
  const uniqueDays = new Set<number>();
  for (const d of rawRule.daysOfWeek) {
    if (typeof d !== 'number' || !Number.isSafeInteger(d) || d < 1 || d > 7) {
      throw new SecretaryError(
        'SCHEDULE_INVALID_TIME',
        `Invalid weekday "${String(d)}"; expected integer 1 (Monday) through 7 (Sunday).`
      );
    }
    uniqueDays.add(d);
  }
  return {
    kind: 'weekly',
    daysOfWeek: [...uniqueDays].sort((a, b) => a - b),
    hour: rawRule.hour,
    minute: rawRule.minute,
    timeZone,
  };
}

/**
 * Computes the next scheduled occurrence strictly after `afterMs`.
 */
export function computeNextOccurrence(
  rule: NormalizedScheduleRule,
  afterMs: number
): ComputedOccurrence | undefined {
  if (rule.kind === 'once') {
    if (rule.atMs <= afterMs) {
      return undefined;
    }
    return {
      nextRunAt: rule.at,
      nextRunAtMs: rule.atMs,
      nextRunAtLocal: rule.atLocal,
    };
  }

  const startLocal = getLocalDateAndIsoWeekday(afterMs, rule.timeZone);
  for (let delta = 0; delta <= 370; delta += 1) {
    const candidate = addCalendarDays(startLocal.year, startLocal.month, startLocal.day, delta);
    if (!matchesWeekday(rule, candidate.isoWeekday)) {
      continue;
    }
    const utcMs = resolveRecurringLocalToUtcMs(
      candidate.year,
      candidate.month,
      candidate.day,
      rule.hour,
      rule.minute,
      rule.timeZone
    );
    if (utcMs === undefined || utcMs <= afterMs) {
      continue;
    }
    return {
      nextRunAt: new Date(utcMs).toISOString(),
      nextRunAtMs: utcMs,
      nextRunAtLocal: formatIsoInTimeZone(utcMs, rule.timeZone),
    };
  }
  return undefined;
}

export function formatRuleSummary(rule: NormalizedScheduleRule): string {
  if (rule.kind === 'once') {
    return `once@${rule.atLocal}`;
  }
  const hhmm = `${pad2(rule.hour)}:${pad2(rule.minute)}`;
  if (rule.kind === 'daily') {
    return `daily@${hhmm}(${rule.timeZone})`;
  }
  if (rule.kind === 'weekdays') {
    return `weekdays(Mon-Fri)@${hhmm}(${rule.timeZone})`;
  }
  const dayNames = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const days = rule.daysOfWeek.map((d) => dayNames[d] ?? String(d)).join(',');
  return `weekly(${days})@${hhmm}(${rule.timeZone})`;
}
