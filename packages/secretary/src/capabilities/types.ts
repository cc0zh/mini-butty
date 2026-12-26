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

/**
 * Narrow, read-only descriptor of an active trusted foreground user turn on the main Secretary session.
 */
export interface ForegroundTurnInfo {
  readonly deliveryId: string;
  readonly executionId?: string;
  readonly runId: string;
  readonly originalUserRequest: string;
}

/**
 * Narrow, read-only host view exposed by SecretaryApp to pluggable host capabilities.
 * Capabilities must never receive SecretaryAppImpl or mutable internal turn/app state bags.
 */
export interface SecretaryCapabilityHostView {
  readonly secretarySessionId: string;
  isClosed(): boolean;
  getActiveMainOrigin(): RuntimeRunOrigin | undefined;
  getActiveForegroundTurn(): ForegroundTurnInfo | undefined;
}

/**
 * Pluggable host capability contract for extending the main Secretary session with
 * isolated tools, per-turn visibility/authorization, transient context, and lifecycle hooks.
 */
export interface SecretaryHostCapability {
  readonly id: string;
  readonly toolNames: readonly string[];

  /** Whether this capability should register its tools and prompt rules on the main session. */
  isEnabledForMainSession(): boolean;

  /** Optional role-baseline prompt rule blocks included when enabled for the main session. */
  getPromptRules?(): readonly string[];

  /** Creates host tool registrations for the main session when enabled. */
  createMainTools(toolContext: RuntimeToolContext): readonly HostToolRegistration[];

  /** Returns capability-owned tool names that must be hidden for the given turn. */
  resolveHiddenTools?(ctx: RuntimeTransientContextResolveContext): readonly string[] | undefined;

  /**
   * Authorizes execution of capability-owned tools.
   * Returns `undefined` when `ctx.toolName` is not owned by this capability.
   */
  authorizeTool?(ctx: ToolExecutionPolicyContext): ToolPolicyDecision | undefined;

  /** Contributes ephemeral per-turn transient context items. */
  resolveTransientContext?(
    ctx: RuntimeTransientContextResolveContext
  ):
    | Promise<readonly TransientContextItem[] | undefined>
    | readonly TransientContextItem[]
    | undefined;

  /** Invoked when a trusted foreground user turn begins on the main session. */
  onForegroundTurnStart?(turn: ForegroundTurnInfo): void;

  /** Invoked for engine events observed during the active foreground user turn. */
  onForegroundTurnEngineEvent?(deliveryId: string, event: EngineEvent): void;

  /** Invoked when untrusted worker/question/review payload is observed in the active foreground turn. */
  onUntrustedExternalContent?(deliveryId: string): void;

  /** Invoked when the active foreground user turn settles, is cancelled, or is withdrawn. */
  onForegroundTurnEnd?(deliveryId: string): void;

  /** Invoked synchronously at the start of SecretaryApp.close() to cancel pending waits. */
  beginClose?(): void;

  /** Invoked asynchronously during SecretaryApp.close() to flush and release resources. */
  close?(): Promise<void> | void;
}
