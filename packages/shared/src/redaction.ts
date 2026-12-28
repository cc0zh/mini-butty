export const REDACTED_VALUE = '[REDACTED]';
export const DEFAULT_MIN_SECRET_LENGTH = 3;

export interface ScrubSecretsOptions {
  /** Minimum string length for a secret candidate to be scrubbed. Defaults to `3`. */
  readonly minLength?: number;
  /** Replacement token written in place of each secret. Defaults to `'[REDACTED]'`. */
  readonly replacement?: string;
}

/**
 * Collects unique non-empty secret strings meeting `minLength` (default `3`),
 * ordered longest-first so shorter substrings never partially mask longer secrets.
 */
export function collectConfiguredSecrets(
  sources: readonly (string | undefined)[],
  minLength = DEFAULT_MIN_SECRET_LENGTH
): string[] {
  const out = new Set<string>();
  for (const value of sources) {
    if (typeof value === 'string' && value.length >= minLength) {
      out.add(value);
    }
  }
  return [...out].sort((a, b) => b.length - a.length);
}

/**
 * Scrubs any known secret strings (longest-first) from `rawText`.
 */
export function scrubSecretsFromText(
  rawText: string,
  secrets: Iterable<string>,
  options?: ScrubSecretsOptions
): string {
  const minLength = options?.minLength ?? DEFAULT_MIN_SECRET_LENGTH;
  const replacement = options?.replacement ?? REDACTED_VALUE;
  const ordered = [...new Set(secrets)]
    .filter((value) => typeof value === 'string' && value.length >= minLength)
    .sort((a, b) => b.length - a.length);
  let cleaned = rawText;
  for (const secret of ordered) {
    if (cleaned.includes(secret)) {
      cleaned = cleaned.split(secret).join(replacement);
    }
  }
  return cleaned;
}
