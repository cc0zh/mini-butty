import {
  type ContextEvent,
  type ContextEventResult,
  type ContextWithSystemEvent,
  createExtensionRuntime,
  createSyntheticSourceInfo,
  type Extension,
  type ExtensionContext,
  type LoadExtensionsResult,
  type MessageEndEvent,
  type MessageEndEventResult,
  type PromptTemplate,
  type ProviderStreamEvent,
  type ResourceDiagnostic,
  type ResourceLoader,
  type SessionBeforeCompactEvent,
  type SessionBeforeCompactResult,
  type Skill,
} from '@earendil-works/pi-coding-agent';

/**
 * Strictly controlled pure in-memory request/stream/compaction callbacks for HeadlessResourceLoader.
 * Never loads extensions from disk, never registers tools/commands/flags/shortcuts, and
 * never performs filesystem or host-environment discovery.
 */
export interface HeadlessInMemoryHooks {
  readonly onContext?: (
    event: ContextEvent,
    ctx: ExtensionContext
  ) => Promise<ContextEventResult | undefined> | ContextEventResult | undefined;
  readonly onContextWithSystem?: (
    event: ContextWithSystemEvent,
    ctx: ExtensionContext
  ) => Promise<ContextEventResult | undefined> | ContextEventResult | undefined;
  readonly onProviderStreamEvent?: (
    event: ProviderStreamEvent,
    ctx: ExtensionContext
  ) => Promise<void> | void;
  readonly onSessionBeforeCompact?: (
    event: SessionBeforeCompactEvent,
    ctx: ExtensionContext
  ) => Promise<SessionBeforeCompactResult | undefined> | SessionBeforeCompactResult | undefined;
  readonly onMessageEnd?: (
    event: MessageEndEvent,
    ctx: ExtensionContext
  ) => Promise<MessageEndEventResult | undefined> | MessageEndEventResult | undefined;
}

export interface HeadlessResourceLoaderOptions {
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: readonly string[];
  /** Optional pure in-memory Pi lifecycle hooks (context / context_with_system / provider_stream_event). */
  readonly hooks?: HeadlessInMemoryHooks;
}

export const DEFAULT_HEADLESS_SYSTEM_PROMPT =
  'You are a concise headless assistant. Follow instructions directly and use only explicitly provided tools.';

const HEADLESS_INLINE_EXTENSION_PATH = '<inline:mini-butty-headless>';

function normalizeHeadlessSystemPrompt(systemPrompt: string | undefined): string {
  if (typeof systemPrompt !== 'string') {
    return DEFAULT_HEADLESS_SYSTEM_PROMPT;
  }
  const trimmed = systemPrompt.trim();
  return trimmed.length > 0 ? trimmed : DEFAULT_HEADLESS_SYSTEM_PROMPT;
}

function buildHeadlessInMemoryExtension(hooks: HeadlessInMemoryHooks | undefined): Extension[] {
  if (!hooks) {
    return [];
  }

  const handlers = new Map<string, Array<(...args: unknown[]) => Promise<unknown>>>();
  if (hooks.onContext) {
    const fn = hooks.onContext;
    handlers.set('context', [
      async (event, ctx) => fn(event as ContextEvent, ctx as ExtensionContext),
    ]);
  }
  if (hooks.onContextWithSystem) {
    const fn = hooks.onContextWithSystem;
    handlers.set('context_with_system', [
      async (event, ctx) => fn(event as ContextWithSystemEvent, ctx as ExtensionContext),
    ]);
  }
  if (hooks.onProviderStreamEvent) {
    const fn = hooks.onProviderStreamEvent;
    handlers.set('provider_stream_event', [
      async (event, ctx) => {
        await fn(event as ProviderStreamEvent, ctx as ExtensionContext);
      },
    ]);
  }
  if (hooks.onSessionBeforeCompact) {
    const fn = hooks.onSessionBeforeCompact;
    handlers.set('session_before_compact', [
      async (event, ctx) => fn(event as SessionBeforeCompactEvent, ctx as ExtensionContext),
    ]);
  }
  if (hooks.onMessageEnd) {
    const fn = hooks.onMessageEnd;
    handlers.set('message_end', [
      async (event, ctx) => fn(event as MessageEndEvent, ctx as ExtensionContext),
    ]);
  }

  if (handlers.size === 0) {
    return [];
  }

  const extension: Extension = {
    path: HEADLESS_INLINE_EXTENSION_PATH,
    resolvedPath: HEADLESS_INLINE_EXTENSION_PATH,
    hidden: true,
    sourceInfo: createSyntheticSourceInfo(HEADLESS_INLINE_EXTENSION_PATH, {
      source: 'inline',
      scope: 'temporary',
      origin: 'top-level',
    }),
    handlers,
    tools: new Map(),
    messageRenderers: new Map(),
    commands: new Map(),
    flags: new Map(),
    shortcuts: new Map(),
  };

  return [extension];
}

/**
 * Pure in-memory ResourceLoader that performs zero filesystem traversal,
 * zero user-directory discovery, and loads zero built-in or external disk extensions.
 *
 * @deprecated Compatibility/diagnostic export; standard callers should create sessions via
 * `createEngineSession` or `createExecutionHostSession`.
 */
export class HeadlessResourceLoader implements ResourceLoader {
  private readonly systemPrompt: string;
  private readonly appendSystemPrompt: string[];
  private readonly extensionsResult: LoadExtensionsResult;

  constructor(options: HeadlessResourceLoaderOptions = {}) {
    this.systemPrompt = normalizeHeadlessSystemPrompt(options.systemPrompt);
    this.appendSystemPrompt = (options.appendSystemPrompt ?? [])
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    this.extensionsResult = {
      extensions: buildHeadlessInMemoryExtension(options.hooks),
      errors: [],
      runtime: createExtensionRuntime(),
    };
  }

  getExtensions(): LoadExtensionsResult {
    return this.extensionsResult;
  }

  getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
    return { skills: [], diagnostics: [] };
  }

  getPrompts(): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] } {
    return { prompts: [], diagnostics: [] };
  }

  getThemes(): { themes: []; diagnostics: ResourceDiagnostic[] } {
    return { themes: [], diagnostics: [] };
  }

  getAgentsFiles(): { agentsFiles: Array<{ path: string; content: string }> } {
    return { agentsFiles: [] };
  }

  getSystemPrompt(): string | undefined {
    return this.systemPrompt;
  }

  getSystemPromptSource(): { path: string } | undefined {
    return undefined;
  }

  getAppendSystemPrompt(): string[] {
    return [...this.appendSystemPrompt];
  }

  getAppendSystemPromptSources(): Array<{ path: string }> {
    return [];
  }

  extendResources(): void {
    // Intentionally a no-op: headless runtime prohibits dynamic resource discovery.
  }

  async reload(): Promise<void> {
    // Intentionally a no-op: pure in-memory loader has no external state to reload.
  }
}
