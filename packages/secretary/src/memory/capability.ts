import { randomUUID } from 'node:crypto';
import type {
  EngineEvent,
  HostToolRegistration,
  ToolExecutionPolicyContext,
  ToolPolicyDecision,
  TransientContextItem,
} from '@mini-butty/engine';
import type {
  RuntimeRunOrigin,
  RuntimeToolContext,
  RuntimeTransientContextResolveContext,
} from '@mini-butty/runtime';
import type {
  ForegroundTurnInfo,
  SecretaryCapabilityHostView,
  SecretaryHostCapability,
} from '../capabilities/types.js';
import { SecretaryError } from '../errors.js';
import { SECRETARY_M53_MEMORY_PROMPT_RULES, SECRETARY_MEMORY_TOOL_NAMES } from '../prompts.js';
import { isPlainObject } from '../storage.js';
import { deepFreezeClone, toNoteSummary } from './shared.js';
import { MemoryStore, type ResolvedMemoryConfig } from './store.js';
import {
  createSecretaryMemoryTools,
  type MemoryToolCoordinator,
  type MemoryToolReadParams,
  type MemoryToolSearchOutcome,
  type MemoryToolSearchParams,
  type MemoryToolWriteOutcome,
  type MemoryToolWriteParams,
} from './tools.js';
import {
  MAX_MEMORY_EVIDENCE_REFS,
  type MemoryCreateInput,
  type MemoryEditPatch,
  type MemoryEvidenceRef,
  type MemoryForgetInput,
  type MemoryReadResult,
  type MemoryUpdateInput,
  type MemoryUserWriteApprovalRequest,
  type MemoryWriteAuthority,
  type SecretaryMemoryHandle,
} from './types.js';

const SECRETARY_MEMORY_TOOL_SET: ReadonlySet<string> = new Set(SECRETARY_MEMORY_TOOL_NAMES);

interface ActiveMemoryTurnState {
  readonly turn: ForegroundTurnInfo;
  seenMemoryStoreVersion?: number | undefined;
  readonly seenMemoryNotes: Map<string, number>;
  stagedMemoryStoreVersion?: number | undefined;
  readonly stagedMemoryNotes: Map<string, number>;
  sawUntrustedWorkerContent: boolean;
  readonly activeApprovalControllers: Set<AbortController>;
}

export interface MemoryCapability extends SecretaryHostCapability {
  readonly handle: SecretaryMemoryHandle;
}

export interface CreateMemoryCapabilityOptions {
  readonly dataDir: string;
  readonly config: ResolvedMemoryConfig;
  readonly host: SecretaryCapabilityHostView;
  readonly getSecretValues: () => readonly string[];
}

export function createMemoryCapability(options: CreateMemoryCapabilityOptions): MemoryCapability {
  const { dataDir, config, host, getSecretValues } = options;
  const store = MemoryStore.openOrCreate(dataDir, config);
  const handle = store.createHostHandle();
  const pendingApprovals = new Set<AbortController>();
  let activeTurnState: ActiveMemoryTurnState | undefined;

  const isActiveForOrigin = (origin: RuntimeRunOrigin | undefined): boolean =>
    origin === 'user' &&
    config.enabled &&
    config.foregroundModel?.enabled === true &&
    store.isAvailable();

  const abortTurnApprovals = (turnState: ActiveMemoryTurnState): void => {
    for (const controller of turnState.activeApprovalControllers) {
      if (!controller.signal.aborted) {
        controller.abort();
      }
      pendingApprovals.delete(controller);
    }
    turnState.activeApprovalControllers.clear();
  };

  const assertNoConfiguredSecrets = (fields: readonly (string | undefined)[]): void => {
    const secrets = getSecretValues();
    if (secrets.length === 0) {
      return;
    }
    for (const field of fields) {
      if (typeof field !== 'string' || field.length === 0) {
        continue;
      }
      for (const secret of secrets) {
        if (field.includes(secret)) {
          throw new SecretaryError(
            'MEMORY_INVALID_INPUT',
            'Memory fields must not contain configured credentials or secret values.'
          );
        }
      }
    }
  };

  const requireActiveForegroundTurn = (
    activeRun?: MemoryToolSearchParams['activeRun']
  ): ActiveMemoryTurnState => {
    if (host.isClosed()) {
      throw new SecretaryError('SECRETARY_CLOSED', 'SecretaryApp has been closed.');
    }
    const activeOrigin = host.getActiveMainOrigin();
    if (activeOrigin === 'host_background' || activeRun?.origin === 'host_background') {
      throw new SecretaryError(
        'BACKGROUND_FORBIDDEN',
        'Background processing turns cannot access foreground memory tools.'
      );
    }
    if (!config.enabled || config.foregroundModel?.enabled !== true) {
      throw new SecretaryError('MEMORY_DISABLED', 'Foreground model memory access is disabled.');
    }
    if (!store.isAvailable()) {
      throw new SecretaryError('MEMORY_UNAVAILABLE', 'Personal memory store is unavailable.');
    }
    const turnState = activeTurnState;
    const hostTurn = host.getActiveForegroundTurn();
    if (
      activeRun?.origin !== 'user' ||
      activeOrigin !== 'user' ||
      !turnState ||
      !hostTurn ||
      turnState.turn.deliveryId !== hostTurn.deliveryId ||
      activeRun.deliveryId !== turnState.turn.deliveryId ||
      activeRun.runId !== turnState.turn.runId
    ) {
      throw new SecretaryError(
        'MEMORY_AUTHORITY_FORBIDDEN',
        'Memory tools require an active trusted foreground user turn.'
      );
    }
    return turnState;
  };

  const requestTrustedUserWriteApproval = async (params: {
    readonly turnState: ActiveMemoryTurnState;
    readonly request: MemoryUserWriteApprovalRequest;
    readonly signal?: AbortSignal;
  }): Promise<void> => {
    const { turnState, request, signal } = params;
    const authorizer = config.foregroundModel?.authorizeUserWrite;
    if (!authorizer) {
      throw new SecretaryError(
        'MEMORY_AUTHORITY_FORBIDDEN',
        'Model cannot grant host_user / user_explicit authority without a trusted host approval handler.'
      );
    }
    if (turnState.sawUntrustedWorkerContent) {
      throw new SecretaryError(
        'MEMORY_AUTHORITY_FORBIDDEN',
        'Cannot elevate memory write to user_explicit after reading untrusted worker result content in the same foreground turn.'
      );
    }
    if (signal?.aborted) {
      throw new SecretaryError('MEMORY_AUTHORITY_FORBIDDEN', 'Memory write approval aborted.');
    }

    const approvalController = new AbortController();
    pendingApprovals.add(approvalController);
    turnState.activeApprovalControllers.add(approvalController);

    const onExternalAbort = () => {
      if (!approvalController.signal.aborted) {
        approvalController.abort();
      }
    };
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const decision = await new Promise<unknown>((resolve, reject) => {
        if (approvalController.signal.aborted) {
          reject(
            new SecretaryError('MEMORY_AUTHORITY_FORBIDDEN', 'Memory write approval cancelled.')
          );
          return;
        }
        let settled = false;
        const onAbort = () => {
          if (settled) {
            return;
          }
          settled = true;
          const closed = host.isClosed();
          reject(
            new SecretaryError(
              closed ? 'SECRETARY_CLOSED' : 'MEMORY_AUTHORITY_FORBIDDEN',
              closed
                ? 'SecretaryApp closed while awaiting user-explicit memory approval.'
                : 'Memory write approval cancelled or superseded by turn settlement.'
            )
          );
        };
        approvalController.signal.addEventListener('abort', onAbort, { once: true });

        Promise.resolve()
          .then(() => authorizer(request, approvalController.signal))
          .then(
            (res) => {
              if (settled) {
                return;
              }
              settled = true;
              approvalController.signal.removeEventListener('abort', onAbort);
              resolve(res);
            },
            (err) => {
              if (settled) {
                return;
              }
              settled = true;
              approvalController.signal.removeEventListener('abort', onAbort);
              reject(
                new SecretaryError(
                  'MEMORY_AUTHORITY_FORBIDDEN',
                  `Trusted host memory approval failed: ${err instanceof Error ? err.message : String(err)}`,
                  { cause: err }
                )
              );
            }
          );
      });

      if (host.isClosed()) {
        throw new SecretaryError('SECRETARY_CLOSED', 'SecretaryApp has been closed.');
      }
      if (approvalController.signal.aborted || signal?.aborted) {
        throw new SecretaryError('MEMORY_AUTHORITY_FORBIDDEN', 'Memory write approval aborted.');
      }
      const hostTurn = host.getActiveForegroundTurn();
      if (
        host.getActiveMainOrigin() !== 'user' ||
        activeTurnState !== turnState ||
        !hostTurn ||
        hostTurn.deliveryId !== turnState.turn.deliveryId ||
        turnState.sawUntrustedWorkerContent
      ) {
        throw new SecretaryError(
          'MEMORY_AUTHORITY_FORBIDDEN',
          'Foreground turn state changed before memory approval completed; late approval rejected.'
        );
      }
      if (!isPlainObject(decision) || typeof decision.approved !== 'boolean') {
        throw new SecretaryError(
          'MEMORY_AUTHORITY_FORBIDDEN',
          'Trusted host memory approval returned an invalid decision.'
        );
      }
      if (decision.approved !== true) {
        const reason =
          typeof decision.reason === 'string' && decision.reason.trim().length > 0
            ? decision.reason.trim()
            : 'User-explicit memory write was denied by host approval.';
        throw new SecretaryError('MEMORY_AUTHORITY_FORBIDDEN', reason);
      }
    } finally {
      signal?.removeEventListener('abort', onExternalAbort);
      turnState.activeApprovalControllers.delete(approvalController);
      pendingApprovals.delete(approvalController);
    }
  };

  const coordinator: MemoryToolCoordinator = {
    searchOrBrowse: async (params: MemoryToolSearchParams): Promise<MemoryToolSearchOutcome> => {
      const turnState = requireActiveForegroundTurn(params.activeRun);
      if (params.query !== undefined) {
        const result = await store.search({
          query: params.query,
          ...(params.category !== undefined ? { category: params.category } : {}),
          ...(params.scopeKind !== undefined ? { scopeKind: params.scopeKind } : {}),
          ...(params.topic !== undefined ? { topic: params.topic } : {}),
          ...(params.status !== undefined ? { status: params.status } : {}),
          ...(params.source !== undefined ? { source: params.source } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
          ...(params.offset !== undefined ? { offset: params.offset } : {}),
        });
        turnState.stagedMemoryStoreVersion = result.storeVersion;
        for (const hit of result.items) {
          turnState.stagedMemoryNotes.set(hit.note.memoryId, hit.note.revision);
        }
        return { mode: 'bm25_search', result };
      }
      const result = await store.query({
        ...(params.category !== undefined ? { category: params.category } : {}),
        ...(params.scopeKind !== undefined ? { scopeKind: params.scopeKind } : {}),
        ...(params.topic !== undefined ? { topic: params.topic } : {}),
        ...(params.status !== undefined ? { status: params.status } : {}),
        ...(params.source !== undefined ? { source: params.source } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
        ...(params.offset !== undefined ? { offset: params.offset } : {}),
      });
      turnState.stagedMemoryStoreVersion = result.storeVersion;
      for (const note of result.items) {
        turnState.stagedMemoryNotes.set(note.memoryId, note.revision);
      }
      return { mode: 'catalog_browse', result };
    },

    readMemory: async (params: MemoryToolReadParams): Promise<MemoryReadResult> => {
      const turnState = requireActiveForegroundTurn(params.activeRun);
      const result = await store.read(params.memoryId, {
        ...(params.expectedRevision !== undefined
          ? { expectedRevision: params.expectedRevision }
          : {}),
        ...(params.offset !== undefined ? { offset: params.offset } : {}),
        ...(params.limit !== undefined ? { limit: params.limit } : {}),
      });
      if (!result) {
        throw new SecretaryError(
          'MEMORY_NOT_FOUND',
          `Memory note "${params.memoryId}" was not found.`
        );
      }
      turnState.stagedMemoryStoreVersion = result.storeVersion;
      turnState.stagedMemoryNotes.set(result.memoryId, result.revision);
      return result;
    },

    writeMemory: async (
      params: MemoryToolWriteParams,
      signal?: AbortSignal
    ): Promise<MemoryToolWriteOutcome> => {
      const turnState = requireActiveForegroundTurn(params.activeRun);
      const activeRun = params.activeRun;
      if (!activeRun) {
        throw new SecretaryError(
          'MEMORY_AUTHORITY_FORBIDDEN',
          'Active foreground run snapshot is required.'
        );
      }
      const { turn } = turnState;

      if (params.action === 'create') {
        assertNoConfiguredSecrets([
          params.title,
          params.summary,
          params.content,
          params.scope.kind === 'topic' ? params.scope.topic : undefined,
          params.applicability,
          ...(params.aliases ?? []),
        ]);

        if (turnState.seenMemoryStoreVersion === undefined) {
          throw new SecretaryError(
            'MEMORY_CONFLICT',
            'No observed storeVersion in current run; call memory_search before creating a note.'
          );
        }
        if (
          params.expectedStoreVersion !== undefined &&
          params.expectedStoreVersion !== turnState.seenMemoryStoreVersion
        ) {
          throw new SecretaryError(
            'MEMORY_CONFLICT',
            `expectedStoreVersion ${params.expectedStoreVersion} does not match observed storeVersion ${turnState.seenMemoryStoreVersion} in this run.`
          );
        }
        const boundStoreVersion = turnState.seenMemoryStoreVersion;
        const liveStatus = await store.status();
        if (liveStatus.storeVersion !== boundStoreVersion) {
          throw new SecretaryError(
            'MEMORY_CONFLICT',
            `Memory store is at storeVersion ${liveStatus.storeVersion}, expected ${boundStoreVersion}. Refresh via memory_search before creating.`
          );
        }

        const needsHostUser = params.source === 'user_explicit';
        let authority: MemoryWriteAuthority = 'observed';
        const trustedEvidence: MemoryEvidenceRef = {
          kind: needsHostUser ? 'user_input' : 'session_message',
          refId: activeRun.executionId ?? turn.executionId ?? turn.deliveryId,
        };
        const createInput: MemoryCreateInput = {
          title: params.title,
          summary: params.summary,
          content: params.content,
          category: params.category,
          scope: params.scope,
          source: needsHostUser ? 'user_explicit' : 'observed',
          ...(params.applicability !== undefined ? { applicability: params.applicability } : {}),
          ...(params.aliases !== undefined ? { aliases: [...params.aliases] } : {}),
          evidence: [trustedEvidence],
          expectedStoreVersion: boundStoreVersion,
        };

        if (needsHostUser) {
          await requestTrustedUserWriteApproval({
            turnState,
            ...(signal !== undefined ? { signal } : {}),
            request: deepFreezeClone({
              requestId: randomUUID(),
              action: 'create',
              targetAuthority: 'host_user',
              secretarySessionId: host.secretarySessionId,
              deliveryId: turn.deliveryId,
              ...(activeRun.executionId !== undefined
                ? { executionId: activeRun.executionId }
                : {}),
              runId: turn.runId,
              originalUserRequest: turn.originalUserRequest,
              sawUntrustedWorkerContentInTurn: turnState.sawUntrustedWorkerContent,
              expectedStoreVersion: boundStoreVersion,
              proposedCreate: createInput,
            }),
          });
          authority = 'host_user';
        }

        const note = await store.createWithAuthority(authority, createInput);
        turnState.stagedMemoryStoreVersion = note.storeVersion;
        turnState.stagedMemoryNotes.set(note.memoryId, note.revision);
        return { action: 'create', authorityUsed: authority, note };
      }

      const seenRev = turnState.seenMemoryNotes.get(params.memoryId);
      if (seenRev === undefined) {
        throw new SecretaryError(
          'MEMORY_CONFLICT',
          `Memory note "${params.memoryId}" and its revision must be observed in a prior completed turn or context of this run before mutating.`
        );
      }
      if (params.expectedRevision !== seenRev) {
        throw new SecretaryError(
          'MEMORY_CONFLICT',
          `expectedRevision ${params.expectedRevision} for "${params.memoryId}" does not match observed revision ${seenRev} in this run.`
        );
      }

      const existing = await store.read(params.memoryId);
      if (!existing) {
        throw new SecretaryError(
          'MEMORY_NOT_FOUND',
          `Memory note "${params.memoryId}" was not found.`
        );
      }
      if (existing.revision !== params.expectedRevision) {
        throw new SecretaryError(
          'MEMORY_CONFLICT',
          `Memory note "${params.memoryId}" is at revision ${existing.revision}, expected ${params.expectedRevision}.`
        );
      }

      if (params.action === 'edit') {
        if (existing.status !== 'active') {
          throw new SecretaryError(
            'MEMORY_CONFLICT',
            `Memory note "${params.memoryId}" is deprecated; reactivate it before editing.`
          );
        }
        assertNoConfiguredSecrets([
          params.title,
          params.summary,
          params.content,
          params.scope?.kind === 'topic' ? params.scope.topic : undefined,
          params.applicability === null ? undefined : params.applicability,
          ...(params.aliases === null || params.aliases === undefined ? [] : params.aliases),
        ]);
      } else if (params.action === 'deprecate') {
        if (existing.status === 'deprecated') {
          throw new SecretaryError(
            'MEMORY_CONFLICT',
            `Memory note "${params.memoryId}" is already deprecated.`
          );
        }
        assertNoConfiguredSecrets([params.reason]);
      } else if (params.action === 'reactivate') {
        if (existing.status !== 'deprecated') {
          throw new SecretaryError(
            'MEMORY_CONFLICT',
            `Memory note "${params.memoryId}" is already active.`
          );
        }
      }

      const needsHostUser =
        existing.source === 'user_explicit' ||
        (params.action === 'edit' && params.source === 'user_explicit');
      let authority: MemoryWriteAuthority = 'observed';

      if (params.action === 'forget') {
        const forgetInput: MemoryForgetInput = {
          memoryId: params.memoryId,
          expectedRevision: params.expectedRevision,
        };
        if (needsHostUser) {
          await requestTrustedUserWriteApproval({
            turnState,
            ...(signal !== undefined ? { signal } : {}),
            request: deepFreezeClone({
              requestId: randomUUID(),
              action: 'forget',
              targetAuthority: 'host_user',
              secretarySessionId: host.secretarySessionId,
              deliveryId: turn.deliveryId,
              ...(activeRun.executionId !== undefined
                ? { executionId: activeRun.executionId }
                : {}),
              runId: turn.runId,
              originalUserRequest: turn.originalUserRequest,
              sawUntrustedWorkerContentInTurn: turnState.sawUntrustedWorkerContent,
              memoryId: params.memoryId,
              expectedRevision: params.expectedRevision,
              existingNote: toNoteSummary(existing),
              proposedForget: forgetInput,
            }),
          });
          authority = 'host_user';
        }
        const result = await store.forgetWithAuthority(authority, forgetInput);
        turnState.seenMemoryNotes.delete(params.memoryId);
        turnState.stagedMemoryNotes.delete(params.memoryId);
        turnState.stagedMemoryStoreVersion = result.storeVersion;
        return { action: 'forget', authorityUsed: authority, result };
      }

      let updateInput: MemoryUpdateInput;
      if (params.action === 'edit') {
        const trustedEvidence: MemoryEvidenceRef = {
          kind: needsHostUser ? 'user_input' : 'session_message',
          refId: activeRun.executionId ?? turn.executionId ?? turn.deliveryId,
        };
        let nextEvidence: readonly MemoryEvidenceRef[] | null | undefined;
        if (params.clearEvidence === true) {
          nextEvidence = null;
        } else if (
          existing.evidence.length < MAX_MEMORY_EVIDENCE_REFS &&
          !existing.evidence.some(
            (ev) => ev.kind === trustedEvidence.kind && ev.refId === trustedEvidence.refId
          )
        ) {
          nextEvidence = [...existing.evidence, trustedEvidence];
        }
        const patch: MemoryEditPatch = {
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.summary !== undefined ? { summary: params.summary } : {}),
          ...(params.content !== undefined ? { content: params.content } : {}),
          ...(params.category !== undefined ? { category: params.category } : {}),
          ...(params.scope !== undefined ? { scope: params.scope } : {}),
          ...(params.applicability !== undefined ? { applicability: params.applicability } : {}),
          ...(params.aliases !== undefined ? { aliases: params.aliases } : {}),
          ...(nextEvidence !== undefined ? { evidence: nextEvidence } : {}),
          ...(params.source !== undefined ? { source: params.source } : {}),
        };
        updateInput = {
          kind: 'edit',
          memoryId: params.memoryId,
          expectedRevision: params.expectedRevision,
          patch,
        };
      } else if (params.action === 'deprecate') {
        updateInput = {
          kind: 'deprecate',
          memoryId: params.memoryId,
          expectedRevision: params.expectedRevision,
          ...(params.reason !== undefined ? { reason: params.reason } : {}),
        };
      } else {
        updateInput = {
          kind: 'reactivate',
          memoryId: params.memoryId,
          expectedRevision: params.expectedRevision,
        };
      }

      if (needsHostUser) {
        await requestTrustedUserWriteApproval({
          turnState,
          ...(signal !== undefined ? { signal } : {}),
          request: deepFreezeClone({
            requestId: randomUUID(),
            action: params.action,
            targetAuthority: 'host_user',
            secretarySessionId: host.secretarySessionId,
            deliveryId: turn.deliveryId,
            ...(activeRun.executionId !== undefined ? { executionId: activeRun.executionId } : {}),
            runId: turn.runId,
            originalUserRequest: turn.originalUserRequest,
            sawUntrustedWorkerContentInTurn: turnState.sawUntrustedWorkerContent,
            memoryId: params.memoryId,
            expectedRevision: params.expectedRevision,
            existingNote: toNoteSummary(existing),
            proposedUpdate: updateInput,
          }),
        });
        authority = 'host_user';
      }

      const note = await store.updateWithAuthority(authority, updateInput);
      turnState.stagedMemoryStoreVersion = note.storeVersion;
      turnState.stagedMemoryNotes.set(note.memoryId, note.revision);
      return { action: params.action, authorityUsed: authority, note };
    },
  };

  return {
    id: 'memory',
    toolNames: SECRETARY_MEMORY_TOOL_NAMES,
    handle,

    isEnabledForMainSession(): boolean {
      return config.enabled && config.foregroundModel?.enabled === true && store.isAvailable();
    },

    getPromptRules(): readonly string[] {
      return [SECRETARY_M53_MEMORY_PROMPT_RULES];
    },

    createMainTools(toolContext: RuntimeToolContext): readonly HostToolRegistration[] {
      return createSecretaryMemoryTools({
        toolContext,
        coordinator,
      });
    },

    resolveHiddenTools(ctx: RuntimeTransientContextResolveContext): readonly string[] | undefined {
      return isActiveForOrigin(ctx.origin) ? undefined : SECRETARY_MEMORY_TOOL_NAMES;
    },

    authorizeTool(ctx: ToolExecutionPolicyContext): ToolPolicyDecision | undefined {
      if (!SECRETARY_MEMORY_TOOL_SET.has(ctx.toolName)) {
        return undefined;
      }
      const activeOrigin = host.getActiveMainOrigin();
      if (activeOrigin === 'host_background') {
        return { allowed: false, code: 'BACKGROUND_FORBIDDEN' };
      }
      if (activeOrigin !== 'user' || !host.getActiveForegroundTurn()) {
        return { allowed: false, code: 'MEMORY_AUTHORITY_FORBIDDEN' };
      }
      if (!config.enabled || config.foregroundModel?.enabled !== true) {
        return { allowed: false, code: 'MEMORY_DISABLED' };
      }
      if (!store.isAvailable()) {
        return { allowed: false, code: 'MEMORY_UNAVAILABLE' };
      }
      return { allowed: true };
    },

    async resolveTransientContext(
      ctx: RuntimeTransientContextResolveContext
    ): Promise<readonly TransientContextItem[] | undefined> {
      if (!isActiveForOrigin(ctx.origin)) {
        return undefined;
      }
      try {
        const memSnap = await store.buildContext(config.foregroundModel?.contextBudget);
        if (activeTurnState && activeTurnState.turn.deliveryId === ctx.deliveryId) {
          activeTurnState.seenMemoryStoreVersion = memSnap.storeVersion;
          activeTurnState.seenMemoryNotes.clear();
          for (const entry of memSnap.profileItems) {
            activeTurnState.seenMemoryNotes.set(entry.memoryId, entry.revision);
          }
          for (const entry of memSnap.catalogItems) {
            activeTurnState.seenMemoryNotes.set(entry.memoryId, entry.revision);
          }
        }
        return [
          {
            label: memSnap.label,
            content: memSnap.text,
          },
        ];
      } catch {
        // Isolate memory build/store faults: omit memory context only without disturbing M4 or foreground turns.
        return undefined;
      }
    },

    onForegroundTurnStart(turn: ForegroundTurnInfo): void {
      if (activeTurnState) {
        abortTurnApprovals(activeTurnState);
      }
      activeTurnState = {
        turn,
        seenMemoryNotes: new Map<string, number>(),
        stagedMemoryNotes: new Map<string, number>(),
        sawUntrustedWorkerContent: false,
        activeApprovalControllers: new Set<AbortController>(),
      };
    },

    onForegroundTurnEngineEvent(deliveryId: string, event: EngineEvent): void {
      if (!activeTurnState || activeTurnState.turn.deliveryId !== deliveryId) {
        return;
      }
      if (event.type === 'turn_end') {
        if (activeTurnState.stagedMemoryStoreVersion !== undefined) {
          activeTurnState.seenMemoryStoreVersion = activeTurnState.stagedMemoryStoreVersion;
          activeTurnState.stagedMemoryStoreVersion = undefined;
        }
        for (const [memoryId, revision] of activeTurnState.stagedMemoryNotes.entries()) {
          activeTurnState.seenMemoryNotes.set(memoryId, revision);
        }
        activeTurnState.stagedMemoryNotes.clear();
      }
    },

    onUntrustedExternalContent(deliveryId: string): void {
      if (activeTurnState && activeTurnState.turn.deliveryId === deliveryId) {
        activeTurnState.sawUntrustedWorkerContent = true;
      }
    },

    onForegroundTurnEnd(deliveryId: string): void {
      if (activeTurnState && activeTurnState.turn.deliveryId === deliveryId) {
        abortTurnApprovals(activeTurnState);
        activeTurnState = undefined;
      }
    },

    beginClose(): void {
      for (const controller of pendingApprovals) {
        if (!controller.signal.aborted) {
          controller.abort();
        }
      }
      pendingApprovals.clear();
      if (activeTurnState) {
        abortTurnApprovals(activeTurnState);
      }
      store.beginClose();
    },

    async close(): Promise<void> {
      activeTurnState = undefined;
      await store.close();
    },
  };
}
