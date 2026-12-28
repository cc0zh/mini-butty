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
