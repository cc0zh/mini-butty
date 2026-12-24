export interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
  isSettled(): boolean;
}

/**
 * Deterministic promise latch for request-arrival, event-triggered, and release-gate
 * synchronization in offline tests (replaces fixed sleep guessing).
 */
export function createDeferred<T = void>(): Deferred<T> {
  let settled = false;
  let resolveFn!: (value: T | PromiseLike<T>) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    rejectFn = (reason) => {
      if (!settled) {
        settled = true;
        reject(reason);
      }
    };
  });

  return {
    promise,
    resolve: resolveFn,
    reject: rejectFn,
    isSettled(): boolean {
      return settled;
    },
  };
}

export interface Barrier {
  /** Signals arrival and waits until all `count` participants have arrived. */
  arrive(): Promise<void>;
  /** Resolves once all `count` participants have arrived without counting as a participant. */
  waitForAllArrived(): Promise<void>;
  arrivedCount(): number;
}

/**
 * Deterministic N-party synchronization barrier ensuring concurrent sessions/requests
 * genuinely overlap in-flight before proceeding.
 */
export function createBarrier(count: number): Barrier {
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`Barrier count must be a positive integer, got ${String(count)}`);
  }
  let arrived = 0;
  const allArrived = createDeferred<void>();

  return {
    async arrive(): Promise<void> {
      arrived += 1;
      if (arrived >= count) {
        allArrived.resolve();
      }
      await allArrived.promise;
    },
    waitForAllArrived(): Promise<void> {
      return allArrived.promise;
    },
    arrivedCount(): number {
      return arrived;
    },
  };
}

export interface ActionTraceEntry {
  readonly seq: number;
  readonly elapsedMs: number;
  readonly actor: string;
  readonly action: string;
  readonly detail?: string;
}

export interface ActionRecorder {
  record(actor: string, action: string, detail?: string): void;
  entries(): readonly ActionTraceEntry[];
  formatTrace(): string;
  /** Runs an assertion block and enriches any thrown error with the recorded action sequence. */
  assertWithTrace<T>(fn: () => T): T;
}

/**
 * Records chronological cross-boundary actions (caller, session/host, mock server, policy, observer)
 * so bounded-interleaving failures always report the exact observed action sequence.
 */
export function createActionRecorder(): ActionRecorder {
  const startedAt = performance.now();
  const list: ActionTraceEntry[] = [];

  const formatTrace = (): string =>
    list
      .map(
        (entry) =>
          `#${entry.seq} (+${entry.elapsedMs.toFixed(1)}ms) [${entry.actor}] ${entry.action}${
            entry.detail ? `: ${entry.detail}` : ''
          }`
      )
      .join('\n');

  return {
    record(actor: string, action: string, detail?: string): void {
      list.push({
        seq: list.length + 1,
        elapsedMs: performance.now() - startedAt,
        actor,
        action,
        ...(detail !== undefined ? { detail } : {}),
      });
    },
    entries(): readonly ActionTraceEntry[] {
      return [...list];
    },
    formatTrace,
    assertWithTrace<T>(fn: () => T): T {
      try {
        return fn();
      } catch (error) {
        const trace = formatTrace();
        if (error instanceof Error) {
          error.message = `${error.message}\n\nRecorded action sequence:\n${trace || '(empty)'}`;
        }
        throw error;
      }
    },
  };
}

/**
 * Useful anti-hang guard for asynchronous steps that must settle promptly.
 * Always clears its timer on settlement and unrefs it so it never keeps Node alive.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  recorder?: ActionRecorder
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const traceSuffix = recorder
            ? `\n\nRecorded action sequence:\n${recorder.formatTrace()}`
            : '';
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}.${traceSuffix}`));
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Flushes pending microtasks and immediate turns deterministically (e.g. to verify
 * no `unhandledRejection` fires after isolated async observer rejections).
 */
export async function flushAsyncQueues(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
}
