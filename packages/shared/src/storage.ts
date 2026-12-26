import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

/**
 * Returns `true` iff `value` is a non-null, non-array plain object whose prototype is
 * `Object.prototype` or `null`.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function renameWithWindowsRetry(tempPath: string, targetPath: string): void {
  const maxAttempts = process.platform === 'win32' ? 4 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      renameSync(tempPath, targetPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable =
        process.platform === 'win32' &&
        (code === 'EPERM' || code === 'EBUSY') &&
        attempt < maxAttempts;
      if (!retryable) {
        throw error;
      }
      // Brief synchronous spin-free backoff only on transient Windows antivirus/indexer handle contention.
      const waitUntil = Date.now() + 15 * attempt;
      while (Date.now() < waitUntil) {
        // Intentional short sync wait inside serialized atomic write critical section.
      }
    }
  }
}

export interface WriteJsonAtomicallyOptions {
  /** Ensure parent directories exist before writing. Defaults to `true`. */
  readonly ensureParentDir?: boolean;
}

/**
 * Atomically writes a JSON payload to `targetPath`:
 * - Rejects empty or NUL-containing paths.
 * - Creates a unique sibling temp file with exclusive flags (`'wx'`).
 * - Writes formatted UTF-8 JSON with trailing newline, flushes via `fsyncSync`, and closes.
 * - Atomically renames into place (with bounded Windows `EPERM`/`EBUSY` retry).
 * - Cleans up any leftover temp file on failure.
 */
export function writeJsonAtomically(
  targetPath: string,
  payload: unknown,
  options?: WriteJsonAtomicallyOptions
): void {
  if (
    typeof targetPath !== 'string' ||
    targetPath.trim().length === 0 ||
    targetPath.includes('\0')
  ) {
    throw new Error('Invalid targetPath: expected a non-empty path without NUL bytes.');
  }
  const parentDir = dirname(targetPath);
  const fileName = basename(targetPath) || 'data.json';
  const tempPath = join(parentDir, `.${fileName}.tmp.${process.pid}.${randomUUID()}`);
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const ensureParentDir = options?.ensureParentDir ?? true;

  try {
    if (ensureParentDir) {
      mkdirSync(parentDir, { recursive: true });
    }
    const fd = openSync(tempPath, 'wx');
    try {
      writeFileSync(fd, serialized, 'utf8');
      try {
        fsyncSync(fd);
      } catch {
        // Ignore fsync errors on filesystems that do not support fsync on regular files.
      }
    } finally {
      closeSync(fd);
    }
    renameWithWindowsRetry(tempPath, targetPath);
  } catch (error) {
    try {
      if (existsSync(tempPath)) {
        unlinkSync(tempPath);
      }
    } catch {
      // Ignore cleanup failure when surfacing primary write error.
    }
    throw error;
  }
}
