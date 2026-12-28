import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  type MockMagpieServer,
  sendWireText,
  startMockMagpieServer,
} from '@mini-butty/engine/testing';
import {
  asTrustedMetadata,
  asUntrustedText,
  DATA_BEGIN_TAG,
  DATA_END_TAG,
  renderUntrustedBlock,
} from '@mini-butty/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  allocateContextBudget,
  fitCodePointsToUtf8ByteBudget,
  fitStructuredJsonItemsToUtf8Budget,
  resolveContextBudgetCeiling,
  resolveUnifiedToolOutputBudgetBytes,
} from './contextBudget.js';
import { createSessionRuntime, type RuntimeEvent, type SessionRuntime } from './index.js';

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'runtime-data');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.PI_CODING_AGENT_DIR = isolatedPiDir;
  return {
    root,
    dataDir,
    cleanup(): void {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe('[Phase 1] ContextBudget coordinator & UTF-8 tool fitting', () => {
  it('degrades optional -> normal -> high while never dropping required slots', () => {
    const result = allocateContextBudget(
      [
        {
          label: 'secretary-turn-authority',
          priority: 'required',
          content: 'TURN_AUTHORITY=USER_TURN',
        },
        {
          label: 'secretary-review-target',
          priority: 'high',
          content: 'H'.repeat(220),
        },
        {
          label: 'secretary-work-index',
          priority: 'normal',
          content: 'N'.repeat(400),
        },
        {
          label: 'secretary-memory-context',
          priority: 'optional',
          content: 'O'.repeat(500),
        },
      ],
      { maxTransientBytes: 600 }
    );

    const keptLabels = result.items.map((item) => item.label);
    expect(keptLabels).toContain('secretary-turn-authority');
    expect(keptLabels).toContain('secretary-review-target');
    expect(result.usedBytes).toBeLessThanOrEqual(600);
    expect(result.truncations.length).toBeGreaterThan(0);

    const optTrunc = result.truncations.find((t) => t.label === 'secretary-memory-context');
    expect(optTrunc).toBeDefined();
    expect(optTrunc?.priority).toBe('optional');
    expect(result.truncations.find((t) => t.label === 'secretary-turn-authority')).toBeUndefined();
  });

  it('preserves <DATA_BEGIN>..<DATA_END> fences when trimming fenced untrusted blocks', () => {
    const fenced = renderUntrustedBlock({
      preamble: [asTrustedMetadata('UNTRUSTED_DATA_HEADER')],
      body: asUntrustedText('中文内容与普通文本 '.repeat(80)),
    });

    const result = allocateContextBudget(
      [
        {
          label: 'secretary-work-index',
          priority: 'normal',
          content: fenced,
        },
      ],
      { maxTransientBytes: 420 }
    );

    expect(result.items).toHaveLength(1);
    const rendered = result.items[0]!.content;
    expect(Buffer.byteLength(rendered, 'utf8')).toBeLessThanOrEqual(420);
    expect(rendered).toContain(DATA_BEGIN_TAG);
    expect(rendered).toContain(DATA_END_TAG);
    expect(rendered.indexOf(DATA_BEGIN_TAG)).toBeLessThan(rendered.indexOf(DATA_END_TAG));
    expect(result.truncations).toHaveLength(1);
    expect(result.truncations[0]?.status).toBe('trimmed');
  });

  it('scales budget ceiling and unified tool output limits by contextWindow', () => {
    const small4k = resolveContextBudgetCeiling({ contextWindow: 4096, systemPromptBytes: 120 });
    const small8k = resolveContextBudgetCeiling({ contextWindow: 8192, systemPromptBytes: 120 });
    const large128k = resolveContextBudgetCeiling({
      contextWindow: 128_000,
      systemPromptBytes: 120,
    });

    expect(small4k.totalBudgetBytes).toBeLessThan(small8k.totalBudgetBytes);
    expect(small8k.totalBudgetBytes).toBeLessThan(large128k.totalBudgetBytes);

    const tool4k = resolveUnifiedToolOutputBudgetBytes(4096);
    const tool8k = resolveUnifiedToolOutputBudgetBytes(8192);
    const tool128k = resolveUnifiedToolOutputBudgetBytes(128_000);
    expect(tool4k).toBeGreaterThan(0);
    expect(tool4k).toBeLessThanOrEqual(tool8k);
    expect(tool8k).toBeLessThanOrEqual(tool128k);
  });

  it('fits ASCII and multi-byte CJK/emoji payloads cleanly into UTF-8 byte budgets', () => {
    const cjkFitted = fitCodePointsToUtf8ByteBudget({
      content: '你好世界🚀'.repeat(50),
      maxBytes: 120,
      buildPayload: (content, _codePoints, truncated) => ({ content, truncated }),
      serialize: (payload) => JSON.stringify(payload),
    });
    expect(cjkFitted.truncated).toBe(true);
    expect(Buffer.byteLength(cjkFitted.serialized, 'utf8')).toBeLessThanOrEqual(120);
    expect(cjkFitted.payload.content).not.toContain('\uFFFD');

    const items = Array.from({ length: 20 }, (_, i) => ({
      id: `item-${i}`,
      title: `条目-${i}-${'测试数据🚀'.repeat(15)}`,
    }));

    const fitted = fitStructuredJsonItemsToUtf8Budget({
      items,
      maxBytes: 900,
      buildPayload: (slice, truncated, omitted) => ({
        items: slice,
        truncatedByOutputBudget: truncated,
        omittedCount: omitted,
      }),
      serialize: (payload) => JSON.stringify(payload),
    });

    expect(fitted.truncated).toBe(true);
    expect(fitted.returnedCount).toBeLessThan(items.length);
    expect(Buffer.byteLength(fitted.serialized, 'utf8')).toBeLessThanOrEqual(900);
    const parsed = JSON.parse(fitted.serialized) as {
      items: unknown[];
      truncatedByOutputBudget: boolean;
      omittedCount: number;
    };
    expect(parsed.truncatedByOutputBudget).toBe(true);
    expect(parsed.items.length).toBe(fitted.returnedCount);
    expect(parsed.omittedCount).toBe(items.length - fitted.returnedCount);
  });
});

describe('[Phase 1 Integration] Runtime ContextBudget with real engine on small contextWindow (4096 / 8192)', () => {
  const cleanups: Array<() => void> = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    for (const rt of runtimes.splice(0)) {
      if (!rt.isClosed) await rt.close();
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  });

  for (const contextWindow of [4096, 8192] as const) {
    it(`degrades oversized transientContext and emits context_budget_truncated for contextWindow=${contextWindow}`, async () => {
      const env = createIsolatedEnv(`mb-rt-budget-${contextWindow}-`);
      cleanups.push(() => env.cleanup());

      let observedWire = '';
      const server = await startMockMagpieServer(async (ctx) => {
        const api: MagpieApi = 'openai-completions';
        observedWire = JSON.stringify(ctx.request.body.messages ?? []);
        await sendWireText(ctx, api, [`ok-${contextWindow}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const events: RuntimeEvent[] = [];
      rt.subscribe({ includeExecutionDetails: true }, (evt) => {
        events.push(evt);
      });

      const fencedOptional = renderUntrustedBlock({
        preamble: [asTrustedMetadata('OPTIONAL_MEMORY_BLOCK')],
        body: asUntrustedText('长记忆内容 '.repeat(2500)),
      });

      const session = await rt.createSession({
        sessionId: `s-budget-${contextWindow}`,
        project: { projectId: 'p-budget', workspace: '/virtual/p-budget' },
        magpie: {
          baseUrl: server.baseUrl,
          api: 'openai-completions',
          modelId: 'm-small',
          apiKey: 'k',
          contextWindow,
        },
        resolveTransientContext: () => [
          {
            label: 'secretary-turn-authority',
            content: 'REQUIRED_AUTHORITY_MARKER',
          },
          {
            label: 'secretary-skills-catalog',
            content: fencedOptional,
          },
        ],
      });

      const result = await session.send('hello');
      expect(result.outcome).toBe('completed');
      expect(observedWire).toContain('REQUIRED_AUTHORITY_MARKER');

      const budgetEvents = events.filter(
        (e): e is Extract<RuntimeEvent, { type: 'context_budget_truncated' }> =>
          e.type === 'context_budget_truncated'
      );
      expect(budgetEvents).toHaveLength(1);
      const evt = budgetEvents[0]!;
      expect(evt.usedBytes).toBeLessThanOrEqual(evt.totalBudgetBytes);
      expect(evt.truncations.length).toBeGreaterThan(0);
      expect(evt.truncations.some((t) => t.priority === 'optional')).toBe(true);
      expect(evt.truncations.some((t) => t.priority === 'required')).toBe(false);
    });
  }
});
