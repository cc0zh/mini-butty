import {
  type AgentMessage,
  createExecutionHostSession,
  type EngineContextUsage,
  type EngineSessionPersistenceConfig,
  type EngineStartupMetrics,
  type ExecutionHostSession,
  type HostRedactionOptions,
  type HostToolApprovalHandler,
  type HostToolInput,
  type HostToolPolicy,
  type HostToolRegistration,
} from '@mini-butty/engine';
import { createSecretValuesSupplier } from '@mini-butty/shared';
import { RuntimeError } from '../errors.js';
import { createGoalDeclarationTools, type GoalDeclarationSink } from '../goalTools.js';
import type { SessionLifecycleState } from '../lifecycle.js';
import { mapEnginePersistenceError } from '../reconcile.js';
import type {
  GoalDeclarationToolName,
  RuntimeActiveRunSnapshot,
  RuntimeHostSessionOptions,
  RuntimeRunWaitRequest,
  RuntimeRunWaitResult,
  SessionGoal,
} from '../types.js';

const GOAL_TOOL_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/u;

export function normalizeGoalTools(raw: readonly string[] | undefined): ReadonlySet<string> {
  if (raw === undefined) {
    return new Set();
  }
  if (!Array.isArray(raw)) {
    throw new RuntimeError('INVALID_CONFIG', 'goalTools must be an array of valid tool names.');
  }
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !GOAL_TOOL_NAME_PATTERN.test(item)) {
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Invalid goalTools entry "${String(item)}": must be a valid host tool name.`
      );
    }
    out.add(item);
  }
  return out;
}

export interface GoalToolAuthorizationGuard {
  isToolValidForRun?: (toolName: string, runId: string) => boolean;
}

export interface RuntimeApprovalGateSink {
  onRequest?: HostToolApprovalHandler;
}

export interface RuntimeToolHostSink {
  getActiveRun?: () => RuntimeActiveRunSnapshot | undefined;
  requestExternalWait?: (request: RuntimeRunWaitRequest) => RuntimeRunWaitResult;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

export function buildCombinedSecretValues(
  options: RuntimeHostSessionOptions
): (() => Iterable<string>) | undefined {
  const credStore = options.credentials;
  return createSecretValuesSupplier([
    credStore ? () => credStore.getSecretValues() : undefined,
    options.redaction?.secretValues,
  ]);
}

function getHostToolInputName(entry: HostToolInput): string | undefined {
  if (typeof entry !== 'object' || entry === null) {
    return undefined;
  }
  if ('tool' in entry && typeof entry.tool === 'object' && entry.tool !== null) {
    return typeof entry.tool.name === 'string' ? entry.tool.name : undefined;
  }
  return 'name' in entry && typeof entry.name === 'string' ? entry.name : undefined;
}

async function disposeUserToolHooks(tools: readonly HostToolInput[]): Promise<void> {
  for (let i = tools.length - 1; i >= 0; i -= 1) {
    const raw = tools[i];
    if (
      raw &&
      typeof raw === 'object' &&
      'tool' in raw &&
      typeof (raw as HostToolRegistration).dispose === 'function'
    ) {
      try {
        await (raw as HostToolRegistration).dispose?.();
      } catch {
        // Best-effort cleanup when rejecting colliding config.
      }
    }
  }
}

export async function createHostForRuntime(params: {
  readonly sessionId: string;
  readonly options: RuntimeHostSessionOptions;
  readonly persistence: EngineSessionPersistenceConfig;
  readonly goalTools?: ReadonlySet<string>;
  readonly goalToolGuard?: GoalToolAuthorizationGuard;
  readonly enabledDeclarationTools?: ReadonlySet<GoalDeclarationToolName>;
  readonly goalDeclarationSink?: GoalDeclarationSink;
  readonly toolHostSink?: RuntimeToolHostSink;
  readonly approvalGate?: RuntimeApprovalGateSink;
}): Promise<ExecutionHostSession> {
  const {
    sessionId,
    options,
    persistence,
    goalTools,
    goalToolGuard,
    enabledDeclarationTools,
    goalDeclarationSink,
    toolHostSink,
    approvalGate,
  } = params;
  const userTools: readonly HostToolInput[] =
    typeof options.tools === 'function'
      ? options.tools({
          ...(options.credentials !== undefined ? { credentials: options.credentials } : {}),
          getActiveRun: () => toolHostSink?.getActiveRun?.(),
          requestExternalWait: (req) =>
            toolHostSink?.requestExternalWait?.(req) ?? {
              accepted: false,
              reason: 'not_in_host_run',
            },
        })
      : (options.tools ?? []);

  if (enabledDeclarationTools && enabledDeclarationTools.size > 0) {
    for (const entry of userTools) {
      const name = getHostToolInputName(entry);
      if (name !== undefined && enabledDeclarationTools.has(name as GoalDeclarationToolName)) {
        await disposeUserToolHooks(userTools);
        throw new RuntimeError(
          'INVALID_CONFIG',
          `Custom tool "${name}" conflicts with enabled built-in goal declaration tool "${name}".`
        );
      }
    }
  }

  const combinedSecretValues = buildCombinedSecretValues(options);
  const builtInDeclarationTools: readonly HostToolInput[] =
    enabledDeclarationTools && enabledDeclarationTools.size > 0
      ? createGoalDeclarationTools({
          enabledTools: enabledDeclarationTools,
          sink: goalDeclarationSink ?? {},
          ...(combinedSecretValues !== undefined ? { getSecretValues: combinedSecretValues } : {}),
        })
      : [];
  const resolvedTools: readonly HostToolInput[] =
    builtInDeclarationTools.length > 0 ? [...userTools, ...builtInDeclarationTools] : userTools;

  const redaction: HostRedactionOptions | undefined =
    options.redaction !== undefined || combinedSecretValues !== undefined
      ? {
          ...options.redaction,
          ...(combinedSecretValues !== undefined ? { secretValues: combinedSecretValues } : {}),
        }
      : undefined;

  const userPolicy = options.policy;
  const hasEnabledDeclarations =
    enabledDeclarationTools !== undefined && enabledDeclarationTools.size > 0;
  const effectiveAllowedTools: readonly string[] | undefined = hasEnabledDeclarations
    ? [...new Set([...(userPolicy?.allowedTools ?? []), ...enabledDeclarationTools])]
    : userPolicy?.allowedTools;

  const effectivePolicy: HostToolPolicy | undefined =
    userPolicy !== undefined || hasEnabledDeclarations
      ? {
          ...(effectiveAllowedTools !== undefined ? { allowedTools: effectiveAllowedTools } : {}),
          ...(goalTools && goalTools.size > 0
            ? {
                authorize: (ctx) => {
                  const isGoalTool = goalTools.has(ctx.toolName);
                  if (
                    isGoalTool &&
                    goalToolGuard?.isToolValidForRun?.(ctx.toolName, ctx.runId) !== true
                  ) {
                    return { allowed: false, code: 'GOAL_INACTIVE' };
                  }
                  const userAuthorize = userPolicy?.authorize;
                  if (!userAuthorize) {
                    return { allowed: true };
                  }
                  const rawDecision = userAuthorize(ctx);
                  if (isPromiseLike(rawDecision)) {
                    return Promise.resolve(rawDecision).then((decision) => {
                      if (
                        isGoalTool &&
                        typeof decision === 'object' &&
                        decision !== null &&
                        decision.allowed === true &&
                        goalToolGuard?.isToolValidForRun?.(ctx.toolName, ctx.runId) !== true
                      ) {
                        return { allowed: false, code: 'GOAL_INACTIVE' };
                      }
                      return decision;
                    });
                  }
                  return rawDecision;
                },
              }
            : userPolicy?.authorize !== undefined
              ? { authorize: userPolicy.authorize }
              : {}),
        }
      : undefined;

  try {
    const host = await createExecutionHostSession({
      magpie: options.magpie,
      sessionId,
      cwd: options.project.workspace,
      ...(options.systemPrompt !== undefined ? { systemPrompt: options.systemPrompt } : {}),
      ...(options.appendSystemPrompt !== undefined
        ? { appendSystemPrompt: options.appendSystemPrompt }
        : {}),
      ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
      ...(resolvedTools.length > 0 ? { tools: resolvedTools } : {}),
      ...(effectivePolicy !== undefined ? { policy: effectivePolicy } : {}),
      ...(approvalGate !== undefined
        ? {
            approval: (request) =>
              approvalGate.onRequest
                ? approvalGate.onRequest(request)
                : { approved: false, code: 'POLICY_ERROR' },
          }
        : {}),
      ...(redaction !== undefined ? { redaction } : {}),
      ...(options.toolOutput !== undefined ? { toolOutput: options.toolOutput } : {}),
      ...(options.compaction !== undefined ? { compaction: options.compaction } : {}),
      ...(options.disposeGracePeriodMs !== undefined
        ? { disposeGracePeriodMs: options.disposeGracePeriodMs }
        : {}),
      persistence,
    });
    if (goalTools && goalTools.size > 0) {
      for (const toolName of goalTools) {
        host.setToolVisibility(toolName, false);
      }
    }
    return host;
  } catch (error) {
    mapEnginePersistenceError(error);
  }
}

export interface SessionHostManagerParams {
  readonly sessionId: string;
  readonly hostSession: ExecutionHostSession;
  readonly hostOptions: RuntimeHostSessionOptions;
  readonly goalTools: ReadonlySet<string>;
  readonly goalToolGuard: GoalToolAuthorizationGuard;
  readonly enabledDeclarationTools: ReadonlySet<GoalDeclarationToolName>;
  readonly goalDeclarationSink: GoalDeclarationSink;
  readonly toolHostSink?: RuntimeToolHostSink;
  readonly approvalGate?: RuntimeApprovalGateSink;
  readonly getPhase: () => SessionLifecycleState['phase'];
  readonly getResolvingCandidateHost: () => ExecutionHostSession | undefined;
  readonly getActiveGoal: () => SessionGoal | undefined;
  readonly onDeclarationChannelRevoked: () => void;
}

export class SessionHostManager {
  readonly #sessionId: string;
  readonly #hostOptions: RuntimeHostSessionOptions;
  readonly #goalTools: ReadonlySet<string>;
  readonly #goalToolGuard: GoalToolAuthorizationGuard;
  readonly #enabledDeclarationTools: ReadonlySet<GoalDeclarationToolName>;
  readonly #goalDeclarationSink: GoalDeclarationSink;
  readonly #toolHostSink?: RuntimeToolHostSink;
  readonly #approvalGate?: RuntimeApprovalGateSink;
  readonly #getPhase: () => SessionLifecycleState['phase'];
  readonly #getResolvingCandidateHost: () => ExecutionHostSession | undefined;
  readonly #getActiveGoal: () => SessionGoal | undefined;
  readonly #onDeclarationChannelRevoked: () => void;

  #hostSession: ExecutionHostSession;
  readonly #instanceGrantedTools: Set<string>;

  constructor(params: SessionHostManagerParams) {
    this.#sessionId = params.sessionId;
    this.#hostSession = params.hostSession;
    this.#hostOptions = params.hostOptions;
    this.#goalTools = params.goalTools;
    this.#goalToolGuard = params.goalToolGuard;
    this.#enabledDeclarationTools = params.enabledDeclarationTools;
    this.#goalDeclarationSink = params.goalDeclarationSink;
    if (params.toolHostSink !== undefined) {
      this.#toolHostSink = params.toolHostSink;
    }
    if (params.approvalGate !== undefined) {
      this.#approvalGate = params.approvalGate;
    }
    this.#getPhase = params.getPhase;
    this.#getResolvingCandidateHost = params.getResolvingCandidateHost;
    this.#getActiveGoal = params.getActiveGoal;
    this.#onDeclarationChannelRevoked = params.onDeclarationChannelRevoked;
    this.#instanceGrantedTools = new Set<string>(params.hostSession.getGrantedTools());
  }

  get hostSession(): ExecutionHostSession {
    return this.#hostSession;
  }

  get assembledTools(): readonly string[] {
    return this.#hostSession.assembledTools;
  }

  get startupMetrics(): EngineStartupMetrics {
    return this.#hostSession.startupMetrics;
  }

  getContextUsage(): EngineContextUsage {
    return this.#hostSession.getContextUsage();
  }

  getMessages(): readonly AgentMessage[] {
    return this.#hostSession.getMessages();
  }

  getGrantedTools(): readonly string[] {
    const phase = this.#getPhase();
    if (phase === 'unloading' || phase === 'unloaded') {
      return [];
    }
    return [...this.#instanceGrantedTools];
  }

  getVisibleTools(): readonly string[] {
    const phase = this.#getPhase();
    if (phase === 'unloading' || phase === 'unloaded') {
      return Object.freeze([]);
    }
    return this.#hostSession.getVisibleTools();
  }

  isToolGranted(toolName: string): boolean {
    const phase = this.#getPhase();
    return (
      phase !== 'unloading' && phase !== 'unloaded' && this.#instanceGrantedTools.has(toolName)
    );
  }

  hasInstanceGrantedTool(toolName: string): boolean {
    return this.#instanceGrantedTools.has(toolName);
  }

  getInstanceGrantedToolsSnapshot(): readonly string[] {
    return [...this.#instanceGrantedTools];
  }

  revokeTool(toolName: string): boolean {
    const phase = this.#getPhase();
    if (phase === 'unloading' || phase === 'unloaded') {
      return false;
    }
    if (!this.#instanceGrantedTools.has(toolName)) {
      return false;
    }
    this.#instanceGrantedTools.delete(toolName);
    this.#hostSession.revokeTool(toolName);
    const candidateHost = this.#getResolvingCandidateHost();
    if (candidateHost) {
      candidateHost.revokeTool(toolName);
    }
    if (toolName === 'goal_complete') {
      this.#onDeclarationChannelRevoked();
    }
    return true;
  }

  revokeAllTools(): void {
    const phase = this.#getPhase();
    if (phase === 'unloading' || phase === 'unloaded') {
      return;
    }
    this.#instanceGrantedTools.clear();
    this.#hostSession.revokeAllTools();
    const candidateHost = this.#getResolvingCandidateHost();
    if (candidateHost) {
      candidateHost.revokeAllTools();
    }
    this.#onDeclarationChannelRevoked();
  }

  clearGrantedToolsForUnload(): void {
    this.#instanceGrantedTools.clear();
  }

  syncHostGoalToolsVisibility(host: ExecutionHostSession, visible: boolean): void {
    for (const toolName of this.#goalTools) {
      host.setToolVisibility(toolName, visible);
    }
  }

  syncHostPermanentRevocations(host: ExecutionHostSession): void {
    if (this.#instanceGrantedTools.size === 0) {
      host.revokeAllTools();
      return;
    }
    for (const toolName of host.getGrantedTools()) {
      if (!this.#instanceGrantedTools.has(toolName)) {
        host.revokeTool(toolName);
      }
    }
  }

  syncIdleGoalToolVisibility(): void {
    if (this.#goalTools.size === 0) {
      return;
    }
    const phase = this.#getPhase();
    if (phase !== 'idle' && phase !== 'interrupted') {
      return;
    }
    const activeGoal = this.#getActiveGoal();
    this.syncHostGoalToolsVisibility(
      this.#hostSession,
      activeGoal !== undefined && activeGoal.status === 'active'
    );
  }

  isDeclarationChannelAvailableForAutoContinuation(
    latestActiveGoal: SessionGoal | undefined
  ): boolean {
    if (
      !this.#enabledDeclarationTools.has('goal_complete') ||
      !this.#instanceGrantedTools.has('goal_complete') ||
      !this.#hostSession.isToolGranted('goal_complete')
    ) {
      return false;
    }
    if (latestActiveGoal !== undefined && latestActiveGoal.status === 'active') {
      return this.#hostSession.getVisibleTools().includes('goal_complete');
    }
    return true;
  }

  createReplacementHost(
    persistence: EngineSessionPersistenceConfig
  ): Promise<ExecutionHostSession> {
    return createHostForRuntime({
      sessionId: this.#sessionId,
      options: this.#hostOptions,
      persistence,
      goalTools: this.#goalTools,
      goalToolGuard: this.#goalToolGuard,
      enabledDeclarationTools: this.#enabledDeclarationTools,
      goalDeclarationSink: this.#goalDeclarationSink,
      ...(this.#toolHostSink !== undefined ? { toolHostSink: this.#toolHostSink } : {}),
      ...(this.#approvalGate !== undefined ? { approvalGate: this.#approvalGate } : {}),
    });
  }

  replaceHostSession(nextHost: ExecutionHostSession): void {
    this.#hostSession = nextHost;
  }
}
