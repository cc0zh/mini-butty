import { createHash, randomUUID } from 'node:crypto';
import type { TransientContextInput, TransientContextItem } from '@mini-butty/engine';
import { RuntimeError, type RuntimeErrorCode } from './errors.js';
import type { QueuedSendItem } from './lifecycle.js';
import type {
  RuntimeDeliveryReceipt,
  RuntimeDeliveryStatus,
  RuntimeQueuedDelivery,
  RuntimeSendResult,
  RuntimeWithdrawResult,
} from './types.js';

export const DEFAULT_SETTLED_DELIVERY_CACHE_SIZE = 128;

export type TerminalDeliveryStatus = Exclude<RuntimeDeliveryStatus, 'queued' | 'running'>;

type CompactSettledOutcome =
  | {
      readonly kind: 'resolved';
      readonly result: RuntimeSendResult;
    }
  | {
      readonly kind: 'rejected';
      readonly errorCode?: RuntimeErrorCode;
      readonly errorName?: string;
      readonly errorMessage: string;
    };

export interface ActiveDeliveryEntry {
  readonly kind: 'active';
  readonly deliveryId: string;
  readonly runId: string;
  executionId?: string;
  readonly acceptedAt: string;
  readonly payloadDigest: string;
  status: 'queued' | 'running';
  readonly settlement: Promise<RuntimeSendResult>;
}

export interface SettledDeliveryEntry {
  readonly kind: 'settled';
  readonly deliveryId: string;
  readonly runId: string;
  readonly executionId?: string;
  readonly acceptedAt: string;
  readonly payloadDigest: string;
  readonly status: TerminalDeliveryStatus;
  readonly outcome: CompactSettledOutcome;
}

export type DeliveryLedgerEntry = ActiveDeliveryEntry | SettledDeliveryEntry;

export function requireDeliveryId(raw: string): string {
  if (typeof raw !== 'string' || raw.includes('\0')) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      'deliveryId must be a non-empty string without NUL bytes.'
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new RuntimeError(
      'INVALID_CONFIG',
      'deliveryId must be a non-empty string without NUL bytes.'
    );
  }
  return trimmed;
}

export function normalizeDeliveryId(raw?: string): string {
  if (raw === undefined) {
    return randomUUID();
  }
  return requireDeliveryId(raw);
}

export function buildQueueSnapshot(
  queue: readonly QueuedSendItem[]
): readonly RuntimeQueuedDelivery[] {
  return Object.freeze(
    queue.map((item, position) =>
      Object.freeze({
        deliveryId: item.deliveryId,
        runId: item.id,
        position,
        enqueuedAt: item.enqueuedAt,
      })
    )
  );
}

function normalizeNonBlank(value: string | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Captures a fresh, isolated transient-context snapshot once at acceptance without freezing
 * or mutating the caller's input objects.
 */
export function snapshotTransientContext(
  input: TransientContextInput | undefined
): readonly TransientContextItem[] | undefined {
  if (input === undefined) {
    return undefined;
  }
  const rawItems = Array.isArray(input) ? input : [input];
  const normalized: TransientContextItem[] = [];
  for (const item of rawItems) {
    if (typeof item === 'string') {
      const content = normalizeNonBlank(item);
      if (content) {
        normalized.push({ content });
      }
      continue;
    }
    if (item && typeof item === 'object' && 'content' in item) {
      const content = normalizeNonBlank(item.content);
      if (!content) {
        continue;
      }
      const label = normalizeNonBlank(item.label);
      normalized.push(label ? { label, content } : { content });
    }
  }
  return normalized.length > 0 ? normalized : undefined;
}

export type DeliveryPayloadOrigin =
  | { readonly kind: 'user' }
  | {
      readonly kind: 'internal_continuation';
      readonly goalId: string;
      readonly goalRevision: number;
    }
  | { readonly kind: 'host_background' };

export function computeDeliveryPayloadDigest(
  input: string,
  explicitRunId: string | undefined,
  transientContext: TransientContextInput | undefined,
  origin?: DeliveryPayloadOrigin
): string {
  const basePayload = {
    input,
    explicitRunId: explicitRunId ?? null,
    transientContext: snapshotTransientContext(transientContext) ?? null,
  };
  const canonical = JSON.stringify(
    origin && origin.kind === 'internal_continuation'
      ? {
          ...basePayload,
          origin: 'internal_continuation',
          goalId: origin.goalId,
          goalRevision: origin.goalRevision,
        }
      : origin && origin.kind === 'host_background'
        ? {
            ...basePayload,
            origin: 'host_background',
          }
        : basePayload
  );
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function compactSettledSendResult(result: RuntimeSendResult): RuntimeSendResult {
  const cloned = structuredClone(result);
  return {
    ...cloned,
    events: [],
  };
}

function reconstructSettledError(
  outcome: Extract<CompactSettledOutcome, { kind: 'rejected' }>
): Error {
  if (outcome.errorCode !== undefined) {
    return new RuntimeError(outcome.errorCode, outcome.errorMessage);
  }
  const err = new Error(outcome.errorMessage);
  if (outcome.errorName) {
    err.name = outcome.errorName;
  }
  return err;
}

function extractCompactError(error: unknown): Extract<CompactSettledOutcome, { kind: 'rejected' }> {
  if (error instanceof RuntimeError) {
    return {
      kind: 'rejected',
      errorCode: error.code,
      errorMessage: error.message,
    };
  }
  if (error instanceof Error) {
    return {
      kind: 'rejected',
      errorName: error.name,
      errorMessage: error.message,
    };
  }
  return {
    kind: 'rejected',
    errorMessage: String(error),
  };
}

/**
 * Guards a promise from triggering Node's `unhandledRejection` if a caller awaits `deliver()`
 * and inspects the receipt before awaiting `receipt.result`, while keeping `await receipt.result`
 * rejecting as expected.
 */
export function guardResultPromise<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

/**
 * Derives an isolated caller-facing result Promise so the internal settlement value, the first
 * caller, every concurrent retry, and the settled cache each own independent result clones.
 */
export function deriveIsolatedResultPromise(
  settlement: Promise<RuntimeSendResult>
): Promise<RuntimeSendResult> {
  return guardResultPromise(settlement.then((result) => structuredClone(result)));
}

/**
 * Per-loaded-session bounded delivery idempotency ledger.
 * Active (`queued` / `running`) deliveries are never evicted; settled deliveries are retained
 * up to `maxSettledEntries` (default 128) in compact form without `events`, `onEvent`, or `transientContext`.
 */
export class DeliveryLedger {
  readonly #maxSettledEntries: number;
  readonly #active = new Map<string, ActiveDeliveryEntry>();
  readonly #settled = new Map<string, SettledDeliveryEntry>();

  constructor(maxSettledEntries = DEFAULT_SETTLED_DELIVERY_CACHE_SIZE) {
    this.#maxSettledEntries = maxSettledEntries;
  }

  get activeCount(): number {
    return this.#active.size;
  }

  get settledCount(): number {
    return this.#settled.size;
  }

  lookup(deliveryId: string): DeliveryLedgerEntry | undefined {
    return this.#active.get(deliveryId) ?? this.#settled.get(deliveryId);
  }

  registerActive(params: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly acceptedAt: string;
    readonly payloadDigest: string;
    readonly settlement: Promise<RuntimeSendResult>;
  }): void {
    this.#settled.delete(params.deliveryId);
    this.#active.set(params.deliveryId, {
      kind: 'active',
      deliveryId: params.deliveryId,
      runId: params.runId,
      acceptedAt: params.acceptedAt,
      payloadDigest: params.payloadDigest,
      status: 'queued',
      settlement: params.settlement,
    });
  }

  markRunning(deliveryId: string, executionId?: string): void {
    const entry = this.#active.get(deliveryId);
    if (entry) {
      entry.status = 'running';
      if (executionId !== undefined) {
        entry.executionId = executionId;
      }
    }
  }

  markSettledResolved(
    deliveryId: string,
    status: TerminalDeliveryStatus,
    result: RuntimeSendResult
  ): void {
    const active = this.#active.get(deliveryId);
    if (!active) {
      return;
    }
    this.#active.delete(deliveryId);
    const executionId = result.executionId ?? active.executionId;
    this.#insertSettled({
      kind: 'settled',
      deliveryId,
      runId: active.runId,
      ...(executionId !== undefined ? { executionId } : {}),
      acceptedAt: active.acceptedAt,
      payloadDigest: active.payloadDigest,
      status,
      outcome: {
        kind: 'resolved',
        result: compactSettledSendResult(result),
      },
    });
  }

  markSettledRejected(deliveryId: string, error: unknown): void {
    const active = this.#active.get(deliveryId);
    if (!active) {
      return;
    }
    this.#active.delete(deliveryId);
    this.#insertSettled({
      kind: 'settled',
      deliveryId,
      runId: active.runId,
      ...(active.executionId !== undefined ? { executionId: active.executionId } : {}),
      acceptedAt: active.acceptedAt,
      payloadDigest: active.payloadDigest,
      status: 'failed',
      outcome: extractCompactError(error),
    });
  }

  recordPreSettled(params: {
    readonly deliveryId: string;
    readonly runId: string;
    readonly acceptedAt: string;
    readonly payloadDigest: string;
    readonly status: TerminalDeliveryStatus;
    readonly result: RuntimeSendResult;
  }): void {
    this.#insertSettled({
      kind: 'settled',
      deliveryId: params.deliveryId,
      runId: params.runId,
      acceptedAt: params.acceptedAt,
      payloadDigest: params.payloadDigest,
      status: params.status,
      outcome: {
        kind: 'resolved',
        result: compactSettledSendResult(params.result),
      },
    });
  }

  createSettledResultPromise(entry: SettledDeliveryEntry): Promise<RuntimeSendResult> {
    if (entry.outcome.kind === 'resolved') {
      return Promise.resolve(structuredClone(entry.outcome.result));
    }
    return guardResultPromise(Promise.reject(reconstructSettledError(entry.outcome)));
  }

  clear(): void {
    this.#active.clear();
    this.#settled.clear();
  }

  buildDeduplicatedReceipt(params: {
    readonly sessionId: string;
    readonly deliveryId: string;
    readonly payloadDigest: string;
    readonly entry: DeliveryLedgerEntry;
    readonly queueIndex: number;
  }): RuntimeDeliveryReceipt {
    const { sessionId, deliveryId, payloadDigest, entry, queueIndex } = params;
    if (entry.payloadDigest !== payloadDigest) {
      throw new RuntimeError(
        'DELIVERY_CONFLICT',
        `Delivery "${deliveryId}" already exists in session "${sessionId}" with different payload or execution options.`
      );
    }
    if (entry.kind === 'active') {
      const initialStatus: RuntimeDeliveryStatus = queueIndex >= 0 ? 'queued' : 'running';
      return {
        sessionId,
        deliveryId,
        runId: entry.runId,
        ...(entry.executionId !== undefined ? { executionId: entry.executionId } : {}),
        acceptedAt: entry.acceptedAt,
        initialStatus,
        deduplicated: true,
        ...(queueIndex >= 0 ? { queuePosition: queueIndex } : {}),
        result: deriveIsolatedResultPromise(entry.settlement),
      };
    }
    return {
      sessionId,
      deliveryId,
      runId: entry.runId,
      ...(entry.executionId !== undefined ? { executionId: entry.executionId } : {}),
      acceptedAt: entry.acceptedAt,
      initialStatus: entry.status,
      deduplicated: true,
      result: this.createSettledResultPromise(entry),
    };
  }

  resolveNonQueuedWithdraw(deliveryId: string): RuntimeWithdrawResult {
    const existing = this.lookup(deliveryId);
    if (existing?.kind === 'active') {
      return {
        deliveryId,
        withdrawn: false,
        status: 'running',
        reason: 'already_running',
      };
    }
    if (existing?.kind === 'settled') {
      return {
        deliveryId,
        withdrawn: false,
        status: existing.status,
        reason: existing.status === 'withdrawn' ? 'already_withdrawn' : 'already_settled',
      };
    }
    return {
      deliveryId,
      withdrawn: false,
      status: 'not_found',
      reason: 'not_found',
    };
  }

  #insertSettled(entry: SettledDeliveryEntry): void {
    if (this.#maxSettledEntries <= 0) {
      return;
    }
    this.#settled.delete(entry.deliveryId);
    this.#settled.set(entry.deliveryId, entry);
    while (this.#settled.size > this.#maxSettledEntries) {
      const oldestKey = this.#settled.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.#settled.delete(oldestKey);
    }
  }
}
