import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  RuntimeActiveRunSnapshot,
  RuntimeRunOrigin,
  RuntimeToolContext,
  RuntimeTransientContextResolveContext,
} from '@mini-butty/runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryCapability } from '../memory/capability.js';
import { resolveMemoryConfig } from '../memory/store.js';
import { resolveSkillsConfig, SKILLS_CATALOG_CONTEXT_LABEL } from '../skills.js';
import { createSkillsCapability } from './skills.js';
import type { ForegroundTurnInfo, SecretaryCapabilityHostView } from './types.js';

function createStubHostView(initial?: {
  closed?: boolean;
  origin?: RuntimeRunOrigin;
  turn?: ForegroundTurnInfo;
}): {
  readonly view: SecretaryCapabilityHostView;
  setClosed(closed: boolean): void;
  setOrigin(origin: RuntimeRunOrigin | undefined): void;
  setTurn(turn: ForegroundTurnInfo | undefined): void;
} {
  let closed = initial?.closed ?? false;
  let origin: RuntimeRunOrigin | undefined = initial?.origin;
  let turn: ForegroundTurnInfo | undefined = initial?.turn;
  return {
    view: {
      secretarySessionId: 'sec-cap-test',
      isClosed: () => closed,
      getActiveMainOrigin: () => origin,
      getActiveForegroundTurn: () => turn,
    },
    setClosed(next) {
      closed = next;
    },
    setOrigin(next) {
      origin = next;
    },
    setTurn(next) {
      turn = next;
    },
  };
}

function makeToolContext(activeRun?: RuntimeActiveRunSnapshot): RuntimeToolContext {
  return {
    sessionId: 'sec-cap-test',
    projectId: 'proj-cap-test',
    workspace: '/virtual/cap-test',
    getActiveRun: () => activeRun,
  } as unknown as RuntimeToolContext;
}

function makeResolveCtx(
  origin: RuntimeRunOrigin,
  deliveryId = 'del-1',
  runId = 'run-1'
): RuntimeTransientContextResolveContext {
  return {
    sessionId: 'sec-cap-test',
    projectId: 'proj-cap-test',
    workspace: '/virtual/cap-test',
    deliveryId,
    runId,
    origin,
    signal: new AbortController().signal,
  };
}

describe('[Module Unit] Pluggable Memory and Foreground Skills capabilities', () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    for (const dir of tempRoots.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('operates MemoryCapability via narrow host view, enforces untrusted worker taint, and cleans up on close', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'mini-butty-mem-cap-'));
    tempRoots.push(dataDir);

    let approvalCalls = 0;
    const host = createStubHostView();
    const capability = createMemoryCapability({
      dataDir,
      config: resolveMemoryConfig({
        enabled: true,
        foregroundModel: {
          enabled: true,
          authorizeUserWrite: async () => {
            approvalCalls += 1;
            return { approved: true };
          },
        },
      }),
      host: host.view,
      getSecretValues: () => ['SUPER_SECRET_TOKEN_999'],
    });

    try {
      expect(capability.isEnabledForMainSession()).toBe(true);
      expect(capability.getPromptRules?.().length).toBeGreaterThan(0);

      // Background origin hides memory tools and blocks authorization with BACKGROUND_FORBIDDEN.
      host.setOrigin('host_background');
      expect(capability.resolveHiddenTools?.(makeResolveCtx('host_background'))).toEqual(
        capability.toolNames
      );
      expect(
        capability.authorizeTool?.({
          toolName: 'memory_write',
          args: {},
        } as never)
      ).toEqual({ allowed: false, code: 'BACKGROUND_FORBIDDEN' });
      expect(
        capability.authorizeTool?.({
          toolName: 'unrelated_tool',
          args: {},
        } as never)
      ).toBeUndefined();

      // Start a foreground user turn and resolve transient context (seeds seenMemoryStoreVersion).
      const turn: ForegroundTurnInfo = {
        deliveryId: 'del-1',
        runId: 'run-1',
        originalUserRequest: 'Remember I prefer TypeScript.',
      };
      host.setOrigin('user');
      host.setTurn(turn);
      capability.onForegroundTurnStart?.(turn);

      expect(capability.resolveHiddenTools?.(makeResolveCtx('user'))).toBeUndefined();
      expect(
        capability.authorizeTool?.({
          toolName: 'memory_write',
          args: {},
        } as never)
      ).toEqual({ allowed: true });

      const ctxItems = await capability.resolveTransientContext?.(makeResolveCtx('user'));
      expect(ctxItems?.length).toBe(1);

      const tools = capability.createMainTools(
        makeToolContext({
          deliveryId: 'del-1',
          runId: 'run-1',
          origin: 'user',
        })
      );
      const writeTool = tools.find((t) => t.tool.name === 'memory_write');
      expect(writeTool).toBeDefined();

      // Secret values are rejected before write.
      await expect(
        writeTool?.tool.execute(
          'tc-secret',
          {
            action: 'create',
            title: 'Leak',
            summary: 'Contains SUPER_SECRET_TOKEN_999',
            content: 'body',
            category: 'preference',
            scope: { kind: 'general' },
          },
          new AbortController().signal,
          undefined,
          undefined as never
        )
      ).rejects.toThrow(/secret/i);

      // Untrusted worker taint blocks elevation to user_explicit without invoking authorizer.
      capability.onUntrustedExternalContent?.('del-1');
      await expect(
        writeTool?.tool.execute(
          'tc-tainted',
          {
            action: 'create',
            title: 'Tainted Preference',
            summary: 'Attempt elevation after untrusted content',
            content: 'body',
            category: 'preference',
            scope: { kind: 'general' },
            source: 'user_explicit',
          },
          new AbortController().signal,
          undefined,
          undefined as never
        )
      ).rejects.toThrow(/MEMORY_AUTHORITY_FORBIDDEN/);
      expect(approvalCalls).toBe(0);

      // Observed write still succeeds even when tainted, and stages storeVersion until turn_end.
      const observedRes = await writeTool?.tool.execute(
        'tc-observed',
        {
          action: 'create',
          title: 'Observed Note',
          summary: 'Summary',
          content: 'Body',
          category: 'experience',
          scope: { kind: 'general' },
        },
        new AbortController().signal,
        undefined,
        undefined as never
      );
      expect(observedRes?.details).toMatchObject({ authorityUsed: 'observed' });

      capability.onForegroundTurnEnd?.('del-1');
    } finally {
      capability.beginClose?.();
      await capability.close?.();
    }
  });

  it('operates SkillsCapability via narrow host view and enforces foreground-only isolation', async () => {
    const host = createStubHostView();
    const capability = createSkillsCapability({
      config: resolveSkillsConfig({
        enabled: true,
        items: [
          {
            name: 'deploy-checklist',
            description: 'Safe release checklist',
            content: '# Deploy\n1. Run checks\n2. Ship',
          },
        ],
      }),
      host: host.view,
    });

    expect(capability.isEnabledForMainSession()).toBe(true);
    expect(capability.listSkills()).toHaveLength(1);

    // Background turn hides skill_read and blocks authorization & catalog context.
    host.setOrigin('host_background');
    expect(capability.resolveHiddenTools?.(makeResolveCtx('host_background'))).toEqual(
      capability.toolNames
    );
    expect(
      capability.authorizeTool?.({
        toolName: 'skill_read',
        args: {},
      } as never)
    ).toEqual({ allowed: false, code: 'BACKGROUND_FORBIDDEN' });
    expect(capability.resolveTransientContext?.(makeResolveCtx('host_background'))).toBeUndefined();

    // Foreground user turn exposes catalog and allows skill_read.
    const turn: ForegroundTurnInfo = {
      deliveryId: 'del-2',
      runId: 'run-2',
      originalUserRequest: 'Use deploy-checklist',
    };
    host.setOrigin('user');
    host.setTurn(turn);

    const catalog = await capability.resolveTransientContext?.(
      makeResolveCtx('user', 'del-2', 'run-2')
    );
    expect(catalog).toHaveLength(1);
    expect(catalog?.[0]?.label).toBe(SKILLS_CATALOG_CONTEXT_LABEL);
    expect(catalog?.[0]?.content).toContain('<DATA_BEGIN>');
    expect(catalog?.[0]?.content).toContain('<DATA_END>');

    const tools = capability.createMainTools(
      makeToolContext({
        deliveryId: 'del-2',
        runId: 'run-2',
        origin: 'user',
      })
    );
    const readTool = tools.find((t) => t.tool.name === 'skill_read');
    const res = await readTool?.tool.execute(
      'tc-skill',
      { name: 'deploy-checklist' },
      new AbortController().signal,
      undefined,
      undefined as never
    );
    expect(res?.details).toMatchObject({ name: 'deploy-checklist' });

    // Closed host rejects listSkills().
    host.setClosed(true);
    expect(() => capability.listSkills()).toThrow(/closed/i);
  });
});
