import { defineTool } from '@earendil-works/pi-coding-agent';
import { type Static, Type } from 'typebox';

export interface GlossaryEntry {
  readonly term: string;
  readonly summary: string;
  readonly stage: string;
}

export const DEFAULT_GLOSSARY_ENTRIES: readonly GlossaryEntry[] = Object.freeze([
  {
    term: 'EXECUTION_HOST',
    summary: '在 EngineSession 外层负责工具装配、实例级权限校验、观察脱敏与资源回收的宿主层。',
    stage: '2.1',
  },
  {
    term: 'FAIL_CLOSED',
    summary: '未明确允许或脱敏/策略执行异常时默认拒绝或返回安全占位值，绝不回退原文。',
    stage: '2.1',
  },
  {
    term: 'TOOL_POLICY',
    summary: '按会话实例隔离的工具可见性与执行期动态授权/撤权策略。',
    stage: '2.1',
  },
]);

const GlossaryLookupParameters = Type.Object({
  term: Type.String({
    description:
      'Glossary term identifier to look up (for example "EXECUTION_HOST"). Case-insensitive.',
  }),
  contextNote: Type.Optional(
    Type.String({
      description: 'Optional caller context note (not echoed in lookup results).',
    })
  ),
});

export type GlossaryLookupParams = Static<typeof GlossaryLookupParameters>;

export interface GlossaryLookupDetails {
  readonly found: boolean;
  readonly normalizedTerm: string;
  readonly entry?: GlossaryEntry;
}

export const GLOSSARY_LOOKUP_TOOL_NAME = 'lookup_glossary_term';

/**
 * Second deterministic, side-effect-free read-only synthetic tool backed by an immutable
 * in-memory map. Integrates through `customTools` / Execution Host without modifying `session.ts`.
 */
export function createGlossaryLookupTool(
  entries: readonly GlossaryEntry[] = DEFAULT_GLOSSARY_ENTRIES
) {
  const index = new Map<string, GlossaryEntry>();
  for (const entry of entries) {
    index.set(entry.term.trim().toUpperCase(), { ...entry });
  }

  return defineTool<typeof GlossaryLookupParameters, GlossaryLookupDetails>({
    name: GLOSSARY_LOOKUP_TOOL_NAME,
    label: 'Glossary Lookup',
    description:
      'Look up a read-only in-memory architecture glossary term by exact identifier (case-insensitive) and return structured JSON.',
    promptSnippet: 'Look up immutable in-memory glossary definitions by term.',
    parameters: GlossaryLookupParameters,
    executionMode: 'parallel',
    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) {
        throw new Error('Glossary lookup aborted.');
      }

      const normalizedTerm = params.term.trim().toUpperCase();
      const entry = index.get(normalizedTerm);

      if (!entry) {
        const payload = {
          found: false,
          normalizedTerm,
          availableTerms: [...index.keys()],
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          details: { found: false, normalizedTerm },
        };
      }

      const payload = {
        found: true,
        normalizedTerm,
        entry,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        details: { found: true, normalizedTerm, entry },
      };
    },
  });
}
