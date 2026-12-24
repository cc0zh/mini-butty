import { DEFAULT_HEADLESS_SYSTEM_PROMPT } from '../resourceLoader.js';
import type { HostPromptConfig } from './types.js';

export interface HostPromptAssemblyInput {
  readonly systemPrompt?: string;
  readonly appendSystemPrompt?: readonly string[];
  readonly prompt?: HostPromptConfig;
}

export interface AssembledHostPrompt {
  /** Non-empty, stable trusted role baseline (never blank; falls back to `DEFAULT_HEADLESS_SYSTEM_PROMPT`). */
  readonly systemPrompt: string;
  /** Ordered, deduplicated trusted addendum sections (empty when no extra trusted sections are provided). */
  readonly appendSystemPrompt: readonly string[];
}

function normalizeNonBlank(value: string | undefined): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function collectUniqueItems(
  items: readonly string[] | undefined,
  globalSeen: Set<string>,
  options?: { readonly stripLeadingBullet?: boolean }
): string[] {
  if (!items || items.length === 0) {
    return [];
  }
  const collected: string[] = [];
  for (const raw of items) {
    let normalized = normalizeNonBlank(raw);
    if (normalized && options?.stripLeadingBullet && normalized.startsWith('- ')) {
      normalized = normalizeNonBlank(normalized.slice(2));
    }
    if (!normalized || globalSeen.has(normalized)) {
      continue;
    }
    globalSeen.add(normalized);
    collected.push(normalized);
  }
  return collected;
}

function renderTrustedSection(heading: string, entries: readonly string[]): string {
  const lines = entries.map((entry) => `- ${entry}`);
  return `[${heading}]\n${lines.join('\n')}`;
}

/**
 * Deterministically assembles the Execution Host's trusted system prompt:
 * 1. Stable role baseline (`prompt.roleBaseline` > `systemPrompt` > `DEFAULT_HEADLESS_SYSTEM_PROMPT`)
 * 2. Trusted host rules (`prompt.hostRules`, optional, default empty)
 * 3. Trusted host skill snippets (`prompt.skills`, optional, default empty, zero auto-discovery)
 * 4. Trusted host memory snippets (`prompt.memory`, optional, default empty, zero auto-discovery)
 * 5. Legacy explicit `appendSystemPrompt` entries (compatible with Stage 1.0 / 2.1 options)
 *
 * Guarantees fixed section ordering, deduplication, zero hardcoded tool-name lists,
 * and never emits an empty/whitespace system prompt that could trigger Pi's default coding-agent prompt.
 *
 * @deprecated Compatibility export only; callers should pass `prompt` to `createExecutionHostSession`.
 */
export function assembleHostSystemPrompt(input: HostPromptAssemblyInput): AssembledHostPrompt {
  const roleBaseline =
    normalizeNonBlank(input.prompt?.roleBaseline) ??
    normalizeNonBlank(input.systemPrompt) ??
    DEFAULT_HEADLESS_SYSTEM_PROMPT;

  const seen = new Set<string>([roleBaseline]);
  const appendSections: string[] = [];

  const hostRules = collectUniqueItems(input.prompt?.hostRules, seen, {
    stripLeadingBullet: true,
  });
  if (hostRules.length > 0) {
    appendSections.push(renderTrustedSection('Host Rules', hostRules));
  }

  const skills = collectUniqueItems(input.prompt?.skills, seen, {
    stripLeadingBullet: true,
  });
  if (skills.length > 0) {
    appendSections.push(renderTrustedSection('Host Skills', skills));
  }

  const memory = collectUniqueItems(input.prompt?.memory, seen, {
    stripLeadingBullet: true,
  });
  if (memory.length > 0) {
    appendSections.push(renderTrustedSection('Host Memory', memory));
  }

  const legacyAppend = collectUniqueItems(input.appendSystemPrompt, seen);
  for (const section of legacyAppend) {
    appendSections.push(section);
  }

  return {
    systemPrompt: roleBaseline,
    appendSystemPrompt: appendSections,
  };
}
