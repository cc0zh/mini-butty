import {
  createExtensionRuntime,
  type LoadExtensionsResult,
  type PromptTemplate,
  type ResourceDiagnostic,
  type ResourceLoader,
  type Skill,
} from '@earendil-works/pi-coding-agent';

export interface HeadlessResourceLoaderOptions {
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: readonly string[];
}

export const DEFAULT_HEADLESS_SYSTEM_PROMPT =
  'You are a concise headless assistant. Follow instructions directly and use only explicitly provided tools.';

/**
 * Pure in-memory ResourceLoader that performs zero filesystem traversal,
 * zero user-directory discovery, and loads zero built-in or external extensions.
 */
export class HeadlessResourceLoader implements ResourceLoader {
  private readonly systemPrompt: string;
  private readonly appendSystemPrompt: string[];
  private readonly extensionsResult: LoadExtensionsResult;

  constructor(options: HeadlessResourceLoaderOptions = {}) {
    this.systemPrompt = options.systemPrompt ?? DEFAULT_HEADLESS_SYSTEM_PROMPT;
    this.appendSystemPrompt = options.appendSystemPrompt ? [...options.appendSystemPrompt] : [];
    this.extensionsResult = {
      extensions: [],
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
