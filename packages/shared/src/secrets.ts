export const REDACTED_VALUE = '[REDACTED]';
export const DEFAULT_MIN_SECRET_LENGTH = 3;

export type SecretValuesInput = readonly string[] | Iterable<string> | (() => Iterable<string>);

export interface SecretCollectionOptions {
  /** Minimum character length for a secret value to be collected. Defaults to `3`. */
  readonly minLength?: number;
}

export interface ScrubSecretsOptions extends SecretCollectionOptions {
  /** Replacement token for redacted secrets. Defaults to `'[REDACTED]'`. */
  readonly replacement?: string;
}

function readSecretSource(source: SecretValuesInput | undefined): Iterable<string> | undefined {
  if (source === undefined) {
    return undefined;
  }
  return typeof source === 'function' ? source() : source;
}

/**
 * Collects unique secret strings meeting `minLength` (default `3`) from one or more
 * static or lazy secret sources.
 */
export function collectSecretValues(
  sources: readonly (SecretValuesInput | undefined)[],
  options?: SecretCollectionOptions
): Set<string> {
  const minLength = options?.minLength ?? DEFAULT_MIN_SECRET_LENGTH;
  const out = new Set<string>();
  for (const source of sources) {
    const values = readSecretSource(source);
    if (!values) {
      continue;
    }
    for (const value of values) {
      if (typeof value === 'string' && value.length >= minLength) {
        out.add(value);
      }
    }
  }
  return out;
}

/**
 * Resolves a single static or lazy secret source into a deduplicated array sorted
 * longest-first (for deterministic redaction without partial-substring leaks).
 */
export function resolveSecretValues(
  source: SecretValuesInput | undefined,
  options?: SecretCollectionOptions
): string[] {
  const collected = collectSecretValues([source], options);
  return [...collected].sort((a, b) => b.length - a.length);
}

/**
 * Combines one or more optional static or lazy secret sources into a single lazy supplier.
 * Returns `undefined` when every source is `undefined`.
 */
export function createSecretValuesSupplier(
  sources: readonly (SecretValuesInput | undefined)[],
  options?: SecretCollectionOptions
): (() => Iterable<string>) | undefined {
  const active = sources.filter((source): source is SecretValuesInput => source !== undefined);
  if (active.length === 0) {
    return undefined;
  }
  return () => collectSecretValues(active, options);
}

/**
 * Scrubs all known secret strings (longest-first) from `text`, replacing each occurrence
 * with `replacement` (default `'[REDACTED]'`).
 */
export function scrubSecretsFromText(
  text: string,
  secrets: SecretValuesInput | undefined,
  options?: ScrubSecretsOptions
): string {
  if (secrets === undefined || text.length === 0) {
    return text;
  }
  const ordered = resolveSecretValues(secrets, options);
  if (ordered.length === 0) {
    return text;
  }
  const replacement = options?.replacement ?? REDACTED_VALUE;
  let out = text;
  for (const secret of ordered) {
    if (out.includes(secret)) {
      out = out.split(secret).join(replacement);
    }
  }
  return out;
}
