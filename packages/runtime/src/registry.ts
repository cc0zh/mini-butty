import type { HostDisposeResult } from '@mini-butty/engine';
import { RuntimeError } from './errors.js';
import type { RuntimeSessionImpl } from './sessionInstance.js';
import { verifySessionOwnership } from './storage.js';

export type RegistrySlot =
  | {
      readonly kind: 'opening';
      readonly token: symbol;
      readonly projectId: string;
      readonly workspace: string;
      readonly startedAt: string;
      readonly promise: Promise<RuntimeSessionImpl>;
    }
  | {
      readonly kind: 'loaded';
      readonly token: symbol;
      readonly instance: RuntimeSessionImpl;
    }
  | {
      readonly kind: 'unloading';
      readonly token: symbol;
      readonly projectId: string;
      readonly workspace: string;
      readonly instance?: RuntimeSessionImpl;
      readonly promise: Promise<HostDisposeResult>;
    };

/**
 * Synchronous single-flight ownership registry for live logical sessions in a Runtime.
 * Every `createSession` / `openSession` / `unloadSession` / `close` operation acquires or checks
 * its slot BEFORE any `await`, preventing concurrent double-opens and stale-unload orphans.
 */
export class SessionRegistry {
  readonly #slots = new Map<string, RegistrySlot>();

  getSlot(sessionId: string): RegistrySlot | undefined {
    return this.#slots.get(sessionId);
  }

  isLoaded(sessionId: string): boolean {
    const slot = this.#slots.get(sessionId);
    return slot?.kind === 'loaded';
  }

  hasActiveSlot(sessionId: string): boolean {
    return this.#slots.has(sessionId);
  }

  /**
   * Synchronously reserves ownership for `createSession` / `openSession` before any `await`.
   * Rejects if the session is already opening, loaded, or currently unloading.
   */
  reserve(
    sessionId: string,
    operation: 'create' | 'open',
    projectId: string,
    workspace: string,
    promise: Promise<RuntimeSessionImpl>
  ): symbol {
    const existing = this.#slots.get(sessionId);
    if (existing) {
      if (existing.kind === 'unloading') {
        throw new RuntimeError(
          'SESSION_BUSY',
          `Session "${sessionId}" is currently unloading; wait for unload to settle before ${operation}.`
        );
      }
      throw new RuntimeError(
        'SESSION_ALREADY_LOADED',
        `Session "${sessionId}" is already ${existing.kind === 'opening' ? 'opening' : 'loaded'} in memory.`
      );
    }

    const token = Symbol(sessionId);
    this.#slots.set(sessionId, {
      kind: 'opening',
      token,
      projectId,
      workspace,
      startedAt: new Date().toISOString(),
      promise,
    });
    return token;
  }

  listOpeningEntries(): ReadonlyArray<{
    readonly sessionId: string;
    readonly projectId: string;
    readonly workspace: string;
    readonly startedAt: string;
  }> {
    const out: Array<{
      readonly sessionId: string;
      readonly projectId: string;
      readonly workspace: string;
      readonly startedAt: string;
    }> = [];
    for (const [sessionId, slot] of this.#slots.entries()) {
      if (slot.kind === 'opening') {
        out.push({
          sessionId,
          projectId: slot.projectId,
          workspace: slot.workspace,
          startedAt: slot.startedAt,
        });
      }
    }
    return out;
  }

  /**
   * Validates ownership against any active slot (`opening`, `loaded`, or `unloading`) using the
   * shared runtime comparison rules before allowing an operation such as `unloadSession`.
   */
  verifySlotOwnership(
    slot: RegistrySlot,
    sessionId: string,
    projectId: string,
    workspace?: string
  ): void {
    const target =
      slot.kind === 'loaded'
        ? slot.instance
        : { sessionId, projectId: slot.projectId, workspace: slot.workspace };
    verifySessionOwnership(target, projectId, workspace);
  }

  promoteToLoaded(sessionId: string, token: symbol, instance: RuntimeSessionImpl): void {
    const current = this.#slots.get(sessionId);
    if (!current || current.token !== token) {
      throw new RuntimeError(
        'SESSION_BUSY',
        `Session "${sessionId}" ownership token changed before promotion.`
      );
    }
    this.#slots.set(sessionId, { kind: 'loaded', token, instance });
  }

  releaseIfTokenMatches(sessionId: string, token: symbol): void {
    const current = this.#slots.get(sessionId);
    if (current && current.token === token) {
      this.#slots.delete(sessionId);
    }
  }

  markUnloading(sessionId: string, token: symbol, promise: Promise<HostDisposeResult>): void {
    const current = this.#slots.get(sessionId);
    if (current && current.token === token) {
      const identity =
        current.kind === 'loaded'
          ? {
              projectId: current.instance.projectId,
              workspace: current.instance.workspace,
              instance: current.instance,
            }
          : {
              projectId: current.projectId,
              workspace: current.workspace,
              ...(current.kind === 'unloading' && current.instance !== undefined
                ? { instance: current.instance }
                : {}),
            };
      this.#slots.set(sessionId, { kind: 'unloading', token, ...identity, promise });
    }
  }

  getLoadedInstance(sessionId: string): RuntimeSessionImpl | undefined {
    const slot = this.#slots.get(sessionId);
    return slot?.kind === 'loaded' ? slot.instance : undefined;
  }

  /**
   * Drains all opening/loaded/unloading slots safely during `runtime.close()`, ensuring no
   * concurrently opening session survives as an unclosed orphan.
   */
  async drainAllForClose(): Promise<{
    readonly unloadedSessions: number;
    readonly cleanupErrors: ReadonlyArray<{
      readonly sessionId: string;
      readonly toolName: string;
      readonly message: string;
    }>;
  }> {
    let unloadedSessions = 0;
    const cleanupErrors: Array<{
      readonly sessionId: string;
      readonly toolName: string;
      readonly message: string;
    }> = [];

    while (this.#slots.size > 0) {
      const entries = [...this.#slots.entries()];
      await Promise.allSettled(
        entries.map(async ([sessionId, slot]) => {
          if (slot.kind === 'opening') {
            try {
              const inst = await slot.promise;
              unloadedSessions += 1;
              const disposeResult = await inst.unload({ fromRuntimeClose: true });
              for (const err of disposeResult.cleanupErrors) {
                cleanupErrors.push({ sessionId, toolName: err.toolName, message: err.message });
              }
            } catch {
              this.releaseIfTokenMatches(sessionId, slot.token);
            }
            return;
          }
          if (slot.kind === 'loaded') {
            unloadedSessions += 1;
            const disposeResult = await slot.instance.unload({ fromRuntimeClose: true });
            for (const err of disposeResult.cleanupErrors) {
              cleanupErrors.push({ sessionId, toolName: err.toolName, message: err.message });
            }
            return;
          }
          await slot.promise.catch(() => undefined);
          this.releaseIfTokenMatches(sessionId, slot.token);
        })
      );
    }

    return { unloadedSessions, cleanupErrors };
  }
}
