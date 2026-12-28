import { countCodePoints } from './text.js';

/**
 * Returns `true` when `value` is a plain JSON-like object (`Object.prototype` or `null` prototype),
 * rejecting `null`, arrays, and class instances.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Validates that `raw` is a plain object whose own enumerable keys are all contained in
 * `allowedKeys`. Uses `createError` so callers preserve their exact domain error class and code.
 */
export function assertAllowedKeys(
  raw: unknown,
  allowedKeys: ReadonlySet<string>,
  contextLabel: string,
  createError: (message: string) => Error = (message) => new Error(message)
): Record<string, unknown> {
  if (!isPlainObject(raw)) {
    throw createError(`Invalid ${contextLabel}: expected a JSON object.`);
  }
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) {
      throw createError(`Invalid ${contextLabel}: unexpected field "${key}".`);
    }
  }
  return raw;
}

export interface BoundedStringValidationOptions {
  readonly maxCodePoints: number;
  readonly preserveWhitespace?: boolean;
  readonly allowEmpty?: boolean;
}

/**
 * Validates that `raw` is a string without NUL bytes, optionally trims it, rejects empty
 * strings unless `allowEmpty` is true, and enforces `countCodePoints(normalized) <= maxCodePoints`.
 */
export function validateBoundedString(
  raw: unknown,
  fieldLabel: string,
  options: BoundedStringValidationOptions,
  createError: (message: string) => Error = (message) => new Error(message)
): string {
  if (typeof raw !== 'string' || raw.includes('\0')) {
    throw createError(`Invalid ${fieldLabel}: must be a string without NUL bytes.`);
  }
  const normalized = options.preserveWhitespace ? raw : raw.trim();
  if (!options.allowEmpty && normalized.length === 0) {
    throw createError(`Invalid ${fieldLabel}: must be a non-empty string.`);
  }
  if (countCodePoints(normalized) > options.maxCodePoints) {
    throw createError(
      `Invalid ${fieldLabel}: exceeds maximum length of ${options.maxCodePoints} code points.`
    );
  }
  return normalized;
}

/**
 * Convenience wrapper around `validateBoundedString` that returns `undefined` when `raw` is
 * `undefined`, eliminating repetitive optional-string boilerplate across tool normalizers.
 */
export function validateOptionalBoundedString(
  raw: unknown,
  fieldLabel: string,
  options: BoundedStringValidationOptions,
  createError: (message: string) => Error = (message) => new Error(message)
): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return validateBoundedString(raw, fieldLabel, options, createError);
}
