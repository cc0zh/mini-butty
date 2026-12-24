import { defineTool } from '@earendil-works/pi-coding-agent';
import { type Static, Type } from 'typebox';
import type { CatalogEntry } from '../types.js';

export const DEFAULT_CATALOG_ENTRIES: readonly CatalogEntry[] = Object.freeze([
  {
    id: 'MB-001',
    title: '无界面执行内核',
    category: 'engine',
    status: 'active',
    summary: '基于官方 Pi SDK 的内存会话与 OpenAI-compatible 流式执行底座。',
    tags: ['headless', 'streaming', 'magpie'],
  },
  {
    id: 'MB-002',
    title: '受控只读工具示例',
    category: 'tool',
    status: 'active',
    summary: '无副作用、确定性的内存目录检索工具，用于验证 tool call id 回填闭环。',
    tags: ['readonly', 'deterministic', 'tool-call'],
  },
  {
    id: 'MB-003',
    title: '并发会话隔离规范',
    category: 'runtime',
    status: 'draft',
    summary: '验证多会话并发时的动态标识、消息流、工具结果与取消信号互不串扰。',
    tags: ['concurrency', 'cancellation', 'isolation'],
  },
]);

const CatalogLookupParameters = Type.Object({
  id: Type.String({
    description: 'Entry identifier to query (for example "MB-001"). Case-insensitive.',
  }),
});

export type CatalogLookupParams = Static<typeof CatalogLookupParameters>;

export interface CatalogLookupDetails {
  readonly found: boolean;
  readonly normalizedId: string;
  readonly entry?: CatalogEntry;
}

export const CATALOG_LOOKUP_TOOL_NAME = 'lookup_catalog_entry';

/**
 * Creates a deterministic, side-effect-free read-only custom tool backed by an immutable in-memory dataset.
 */
export function createCatalogLookupTool(
  entries: readonly CatalogEntry[] = DEFAULT_CATALOG_ENTRIES
) {
  const index = new Map<string, CatalogEntry>();
  for (const entry of entries) {
    index.set(entry.id.trim().toUpperCase(), {
      ...entry,
      tags: [...entry.tags],
    });
  }

  return defineTool<typeof CatalogLookupParameters, CatalogLookupDetails>({
    name: CATALOG_LOOKUP_TOOL_NAME,
    label: 'Catalog Lookup',
    description:
      'Look up a read-only in-memory catalog entry by its exact ID (case-insensitive) and return structured JSON metadata.',
    promptSnippet: 'Look up immutable in-memory catalog metadata by entry ID.',
    parameters: CatalogLookupParameters,
    executionMode: 'parallel',
    async execute(_toolCallId, params, signal) {
      if (signal?.aborted) {
        throw new Error('Catalog lookup aborted.');
      }

      const normalizedId = params.id.trim().toUpperCase();
      const entry = index.get(normalizedId);

      if (!entry) {
        const payload = {
          found: false,
          query: params.id,
          normalizedId,
          availableIds: [...index.keys()],
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          details: { found: false, normalizedId },
        };
      }

      const payload = {
        found: true,
        query: params.id,
        normalizedId,
        entry,
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        details: { found: true, normalizedId, entry },
      };
    },
  });
}
