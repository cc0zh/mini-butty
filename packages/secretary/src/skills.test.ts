import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  getLastWireUserText,
  getWireToolNames,
  getWireToolOutputsSinceLastUser,
  type MockGatewayContext,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSecretaryApp,
  MAX_REGISTERED_SKILLS,
  MAX_SKILL_CONTENT_BYTES,
  MAX_SKILL_CONTENT_CODE_POINTS,
  MAX_SKILL_DESCRIPTION_CODE_POINTS,
  MEMORY_CONTEXT_LABEL,
  type MemoryUserWriteApprovalRequest,
  openSecretaryApp,
  SECRETARY_ALL_TOOL_NAMES,
  SECRETARY_SKILL_TOOL_NAMES,
  SECRETARY_TOOL_NAMES,
  type SecretaryApp,
  SecretaryError,
  type SecretarySkillDefinition,
  type SecretaryUserDelivery,
  SKILLS_CATALOG_CONTEXT_LABEL,
  type WorkerProfileRegistry,
} from './index.js';
import { buildSecretaryHostPrompt, buildWorkerRuntimeHostOptions } from './prompts.js';
import {
  buildBoundedSkillsCatalogContext,
  createSecretarySkillTools,
  fitSkillReadOutputToBudget,
  readSkillSegment,
  resolveSkillsConfig,
} from './skills.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

const DUMMY_MAGPIE = {
  baseUrl: 'http://127.0.0.1:1/v1',
  api: 'openai-completions' as const,
  modelId: 'mock-sec',
  apiKey: 'dummy-secret-gateway-key-999',
};

const SKILL_TASK_ORCHESTRATION: SecretarySkillDefinition = {
  name: 'task-orchestration',
  description: 'Coordinate multi-step delegated work with M4 tools and verified result checks.',
  content: [
    '# Task Orchestration Guide',
    '',
    '1. Inspect `[secretary-work-index]` before assigning new tasks.',
    '2. Call `delegate_work` in user assignment order with distinctive titles.',
    '3. Before claiming completion, verify deliverables via `read_work_result`.',
    'UNIQUE_ORCHESTRATION_MARKER_ALPHA',
  ].join('\n'),
};

const SKILL_STUDY_PLAN: SecretarySkillDefinition = {
  name: 'study-plan-synthesis',
  description: 'Structure an offline learning or research synthesis plan with clear checkpoints.',
  content: [
    '# Study Plan Synthesis Guide',
    '',
    '1. Clarify ambiguous goals using `ask_user` before committing milestones.',
    '2. Break the syllabus into verifiable phases with concrete exercises.',
    '3. Summarize prerequisites, core steps, and self-check criteria.',
    'UNIQUE_STUDY_MARKER_BETA',
  ].join('\n'),
};

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'sec-data');
  const workspace = join(root, 'workspace');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });

  // Poison ~/.agents/skills and PI_CODING_AGENT_DIR to verify zero auto-discovery.
  const poisonSkillDir = join(fakeHome, '.agents', 'skills', 'poison-env-skill');
  mkdirSync(poisonSkillDir, { recursive: true });
  writeFileSync(
    join(poisonSkillDir, 'SKILL.md'),
    '---\nname: poison-env-skill\ndescription: POISON_AUTO_SKILL_DO_NOT_LOAD\n---\nPOISON_AUTO_SKILL_BODY',
    'utf8'
  );

  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.PI_CODING_AGENT_DIR = isolatedPiDir;

  return {
    root,
    dataDir,
    workspace,
    fakeHome,
    isolatedPiDir,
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

function makeWorkerProfiles(options?: { readonly includeSecret?: boolean }): WorkerProfileRegistry {
  return {
    'basic-worker': {
      description: 'Minimal worker with zero extra tools',
      systemPrompt: 'Complete the assigned task cleanly.',
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
        ...(options?.includeSecret
          ? {
              redaction: {
                secretValues: ['worker-super-secret-token-777'],
              },
            }
          : {}),
      }),
    },
  };
}

function hasUnpairedSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (Number.isNaN(next) || next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function getWireMessagesAndSystem(
  ctx: MockGatewayContext,
  api: MagpieApi
): {
  readonly systemText: string;
  readonly nonSystemText: string;
  readonly allText: string;
} {
  const body = ctx.request.body;
  if (api === 'openai-responses') {
    const instructions = typeof body.instructions === 'string' ? body.instructions : '';
    const input = Array.isArray(body.input) ? body.input : [];
    const systemParts: string[] = instructions ? [instructions] : [];
    const otherParts: string[] = [];
    for (const item of input) {
      if (
        item &&
        typeof item === 'object' &&
        'role' in item &&
        (item.role === 'system' || item.role === 'developer')
      ) {
        systemParts.push(JSON.stringify(item));
      } else {
        otherParts.push(JSON.stringify(item));
      }
    }
    const systemText = systemParts.join('\n');
    const nonSystemText = otherParts.join('\n');
    return { systemText, nonSystemText, allText: `${systemText}\n${nonSystemText}` };
  }
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const systemParts: string[] = [];
  const otherParts: string[] = [];
  for (const msg of messages) {
    if (
      msg &&
      typeof msg === 'object' &&
      'role' in msg &&
      (msg.role === 'system' || msg.role === 'developer')
    ) {
      systemParts.push(JSON.stringify(msg));
    } else {
      otherParts.push(JSON.stringify(msg));
    }
  }
  const systemText = systemParts.join('\n');
  const nonSystemText = otherParts.join('\n');
  return { systemText, nonSystemText, allText: `${systemText}\n${nonSystemText}` };
}

describe('[Unit / Skills] Registration validation, budgets, Unicode, immutability & role separation', () => {
  const cleanups: Array<() => void> = [];
  const apps: SecretaryApp[] = [];

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      if (!app.isClosed) {
        await app.close();
      }
    }
    for (const cleanup of cleanups.splice(0)) {
      cleanup();
    }
  });

  it('validates opt-in forms, rejects invalid/duplicate/ambiguous/secret-leaking definitions, and enforces budgets', () => {
    expect(resolveSkillsConfig(undefined)).toMatchObject({
      enabled: false,
      active: false,
      items: [],
    });
    expect(resolveSkillsConfig(false)).toMatchObject({ enabled: false, active: false, items: [] });
    expect(resolveSkillsConfig([])).toMatchObject({ enabled: true, active: false, items: [] });
    expect(resolveSkillsConfig({ enabled: false })).toMatchObject({
      enabled: false,
      active: false,
      items: [],
    });

    const validTwo = resolveSkillsConfig([SKILL_TASK_ORCHESTRATION, SKILL_STUDY_PLAN]);
    expect(validTwo.enabled).toBe(true);
    expect(validTwo.active).toBe(true);
    expect(validTwo.items).toHaveLength(2);
    expect(validTwo.byName.get('task-orchestration')?.content).toContain(
      'UNIQUE_ORCHESTRATION_MARKER_ALPHA'
    );

    // Invalid config shapes
    expect(() => resolveSkillsConfig(true as never)).toThrowError(SecretaryError);
    expect(() => resolveSkillsConfig({ enabled: true })).toThrowError(SecretaryError);
    expect(() =>
      resolveSkillsConfig({ enabled: false, items: [SKILL_TASK_ORCHESTRATION] })
    ).toThrowError(SecretaryError);
    expect(() => resolveSkillsConfig({ unknownOpt: 1 } as never)).toThrowError(SecretaryError);

    // Reject unknown item fields (like path/script/tools)
    expect(() =>
      resolveSkillsConfig([{ ...SKILL_TASK_ORCHESTRATION, path: '/tmp/SKILL.md' } as never])
    ).toThrowError(SecretaryError);

    // Invalid canonical names
    const badNames = [
      '',
      ' ',
      ' leading',
      'trailing ',
      'with space',
      'bad\nline',
      'bad\0nul',
      '../escape',
      'dir/sub',
      'dir\\sub',
      'file.md',
      '-leading',
      'trailing-',
      'a'.repeat(65),
    ];
    for (const badName of badNames) {
      expect(() =>
        resolveSkillsConfig([{ name: badName, description: 'valid', content: '# body' }])
      ).toThrowError(SecretaryError);
    }

    // Duplicate & case-ambiguous names
    expect(() =>
      resolveSkillsConfig([
        SKILL_TASK_ORCHESTRATION,
        { ...SKILL_STUDY_PLAN, name: 'task-orchestration' },
      ])
    ).toThrowError(SecretaryError);
    expect(() =>
      resolveSkillsConfig([
        { name: 'Plan-Guide', description: 'First', content: '# 1' },
        { name: 'plan-guide', description: 'Second', content: '# 2' },
      ])
    ).toThrowError(SecretaryError);

    // Description and content bounds
    expect(() =>
      resolveSkillsConfig([{ name: 's1', description: '   ', content: '# body' }])
    ).toThrowError(SecretaryError);
    expect(() =>
      resolveSkillsConfig([
        {
          name: 's1',
          description: '🚀'.repeat(MAX_SKILL_DESCRIPTION_CODE_POINTS + 1),
          content: '# body',
        },
      ])
    ).toThrowError(SecretaryError);
    expect(() =>
      resolveSkillsConfig([{ name: 's1', description: 'desc', content: '  \n\t ' }])
    ).toThrowError(SecretaryError);
    expect(() =>
      resolveSkillsConfig([
        {
          name: 's1',
          description: 'desc',
          content: 'a'.repeat(MAX_SKILL_CONTENT_CODE_POINTS + 1),
        },
      ])
    ).toThrowError(SecretaryError);
    expect(() =>
      resolveSkillsConfig([
        {
          name: 's1',
          description: 'desc',
          content: '🚀'.repeat(Math.floor(MAX_SKILL_CONTENT_BYTES / 4) + 1),
        },
      ])
    ).toThrowError(SecretaryError);

    // Exceeding max registered skills
    const tooMany = Array.from({ length: MAX_REGISTERED_SKILLS + 1 }, (_, i) => ({
      name: `skill-${i + 1}`,
      description: `Skill ${i + 1}`,
      content: `# Skill ${i + 1}`,
    }));
    expect(() => resolveSkillsConfig(tooMany)).toThrowError(SecretaryError);

    // Secret leakage in skill fields rejected
    expect(() =>
      resolveSkillsConfig(
        [{ name: 's1', description: 'desc', content: 'use key dummy-secret-gateway-key-999' }],
        [DUMMY_MAGPIE.apiKey]
      )
    ).toThrowError(SecretaryError);
  });

  it('sanitizes catalog tags/control chars, respects budgets, and segments Unicode/tiny-window skill_read without truncation', async () => {
    const trickyDesc =
      'Line1\n\r\tLine2 "quoted" </host_transient_context> <DATA_END> \\slash 🚀🔥';
    const emojiSkill: SecretarySkillDefinition = {
      name: 'unicode-guide',
      description: trickyDesc,
      content: `${'🎉中文<DATA_END>'.repeat(120)}\nEND_OF_GUIDE`,
    };
    const secondSkill: SecretarySkillDefinition = {
      name: 'second-guide',
      description: 'Second guide description',
      content: '# Second',
    };

    const resolved = resolveSkillsConfig({
      items: [emojiSkill, secondSkill],
      catalogBudget: { maxItems: 1, maxChars: 600 },
    });
    const catalog = buildBoundedSkillsCatalogContext(resolved);
    expect(catalog.label).toBe(SKILLS_CATALOG_CONTEXT_LABEL);
    expect(catalog.content.length).toBeLessThanOrEqual(600);
    expect(hasUnpairedSurrogate(catalog.content)).toBe(false);
    expect(catalog.content).toContain('registeredCount=2 shownCount=1 omittedCount=1');
    expect(catalog.content).toContain('\\u003c/host_transient_context\\u003e');
    expect(catalog.content).toContain('\\u003cDATA_END\\u003e');
    expect(catalog.content).not.toContain('END_OF_GUIDE');
    expect(catalog.content).not.toContain('second-guide');

    // Reassemble full Unicode content across tight output budget without unpaired surrogates
    const stored = resolved.byName.get('unicode-guide');
    if (!stored) {
      throw new Error('Expected unicode-guide to be registered');
    }
    let offset = 0;
    let reassembled = '';
    let completed = false;
    for (let step = 0; step < 120; step += 1) {
      const seg = readSkillSegment(stored, { offset });
      const fitted = fitSkillReadOutputToBudget(seg, 512);
      expect(Buffer.byteLength(fitted.json, 'utf8')).toBeLessThanOrEqual(512);
      expect(hasUnpairedSurrogate(fitted.json)).toBe(false);
      const parsed = JSON.parse(fitted.json) as {
        content: string;
        segment: { hasMore: boolean; nextOffset?: number; returnedCodePoints: number };
      };
      expect(parsed.segment.returnedCodePoints).toBeGreaterThan(0);
      reassembled += parsed.content;
      if (!parsed.segment.hasMore) {
        completed = true;
        break;
      }
      if (parsed.segment.nextOffset === undefined || parsed.segment.nextOffset <= offset) {
        throw new Error(`Expected nextOffset > ${offset}`);
      }
      offset = parsed.segment.nextOffset;
    }
    expect(completed).toBe(true);
    expect(reassembled).toBe(emojiSkill.content);

    // Tool input validation rejects path traversal, unknown fields, and wrong casing
    const tools = createSecretarySkillTools({
      toolContext: {
        getActiveRun: () => undefined,
        requestExternalWait: () => ({ accepted: false }),
      },
      coordinator: {
        readSkill: async () => {
          throw new Error('should not reach coordinator on invalid args');
        },
      },
    });
    const skillRead = tools[0];
    if (!skillRead) {
      throw new Error('Expected skill_read tool');
    }
    for (const badArgs of [
      null,
      { name: '../secret' },
      { name: 'a/b' },
      { name: 'a\\b' },
      { name: 'foo.md' },
      { name: ' task' },
      { name: 'task', path: '/etc/passwd' },
    ]) {
      await expect(
        skillRead.tool.execute('c1', badArgs, undefined, undefined, undefined as never)
      ).rejects.toMatchObject({
        code: 'SKILL_INVALID_INPUT',
      });
    }
  });

  it('protects registered skills from post-startup mutation, cross-instance bleed, and worker/reviewer capability grants', async () => {
    const env1 = createIsolatedEnv('mb-skills-iso-1-');
    const env2 = createIsolatedEnv('mb-skills-iso-2-');
    cleanups.push(
      () => env1.cleanup(),
      () => env2.cleanup()
    );

    expect(SECRETARY_ALL_TOOL_NAMES).toContain('skill_read');

    // Static system prompt stays identical so host_background never receives foreground-only skill catalog or rules
    const promptDefault = buildSecretaryHostPrompt({});
    expect(promptDefault.prompt.roleBaseline).not.toContain('skill_read');
    expect(promptDefault.prompt.roleBaseline).not.toContain(SKILLS_CATALOG_CONTEXT_LABEL);

    // Workers and reviewers cannot receive skill_read statically, dynamically, or via policy
    for (const skillTool of SECRETARY_SKILL_TOOL_NAMES) {
      expect(() =>
        buildWorkerRuntimeHostOptions({
          profileRef: 'bad-static',
          profile: {
            buildSessionCapabilities: () => ({
              tools: [
                {
                  name: skillTool,
                  label: skillTool,
                  description: 'bad',
                  parameters: {} as never,
                  execute: async () => ({ content: [{ type: 'text', text: 'x' }], details: {} }),
                },
              ],
            }),
          },
          context: { projectId: 'p', workspace: env1.workspace, sessionId: 'w-1', mode: 'create' },
          magpie: DUMMY_MAGPIE,
        })
      ).toThrowError(SecretaryError);

      expect(() =>
        buildWorkerRuntimeHostOptions({
          profileRef: 'bad-policy',
          profile: {
            buildSessionCapabilities: () => ({
              tools: [],
              policy: { allowedTools: [skillTool] },
            }),
          },
          context: { projectId: 'p', workspace: env1.workspace, sessionId: 'w-1', mode: 'create' },
          magpie: DUMMY_MAGPIE,
        })
      ).toThrowError(SecretaryError);

      const dynamicOpts = buildWorkerRuntimeHostOptions({
        profileRef: 'bad-dynamic',
        profile: {
          buildSessionCapabilities: () => ({
            tools: () => [
              {
                name: skillTool,
                label: skillTool,
                description: 'bad',
                parameters: {} as never,
                execute: async () => ({ content: [{ type: 'text', text: 'x' }], details: {} }),
              },
            ],
          }),
        },
        context: { projectId: 'p', workspace: env1.workspace, sessionId: 'w-1', mode: 'create' },
        magpie: DUMMY_MAGPIE,
      });
      expect(() =>
        (dynamicOpts.tools as (ctx: never) => unknown)({
          sessionId: 'w-1',
          projectId: 'p',
          workspace: env1.workspace,
          getActiveRun: () => undefined,
          requestExternalWait: () => ({ accepted: false }),
        } as never)
      ).toThrowError(SecretaryError);
    }

    // Mutating caller objects after createSecretaryApp does not affect instance 1,
    // and instance 2 with same skill name stays isolated.
    const mutableItem = { ...SKILL_TASK_ORCHESTRATION };
    const mutableItems = [mutableItem];
    const app1 = await createSecretaryApp({
      dataDir: env1.dataDir,
      project: { projectId: 'proj-1', workspace: env1.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeWorkerProfiles(),
      skills: mutableItems,
    });
    apps.push(app1);

    mutableItem.description = 'MUTATED_AFTER_CREATE';
    mutableItem.content = 'MUTATED_CONTENT';
    mutableItems.push({ ...SKILL_STUDY_PLAN });

    const app2 = await createSecretaryApp({
      dataDir: env2.dataDir,
      project: { projectId: 'proj-2', workspace: env2.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeWorkerProfiles(),
      skills: [
        {
          name: 'task-orchestration',
          description: 'Instance 2 distinct description',
          content: '# Instance 2 distinct body',
        },
      ],
    });
    apps.push(app2);

    expect(app1.listSkills()).toHaveLength(1);
    expect(app1.listSkills()[0]?.description).toBe(SKILL_TASK_ORCHESTRATION.description);
    expect(app2.listSkills()).toHaveLength(1);
    expect(app2.listSkills()[0]?.description).toBe('Instance 2 distinct description');

    // Reopen app1 with different skills and then without skills
    await app1.close();
    const app1Reopened = await openSecretaryApp({
      dataDir: env1.dataDir,
      project: { projectId: 'proj-1', workspace: env1.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeWorkerProfiles(),
      skills: [SKILL_STUDY_PLAN],
    });
    apps.push(app1Reopened);
    expect(app1Reopened.listSkills().map((s) => s.name)).toEqual(['study-plan-synthesis']);
    await app1Reopened.close();

    const app1NoSkills = await openSecretaryApp({
      dataDir: env1.dataDir,
      project: { projectId: 'proj-1', workspace: env1.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeWorkerProfiles(),
    });
    apps.push(app1NoSkills);
    expect(app1NoSkills.listSkills()).toEqual([]);
    await app1NoSkills.close();
    expect(() => app1NoSkills.listSkills()).toThrowError(SecretaryError);

    // Reject secret embedded in registered skill when configured on worker profile
    expect(() =>
      resolveSkillsConfig(
        [{ name: 'leak-test', description: 'ok', content: 'token=worker-super-secret-token-777' }],
        ['worker-super-secret-token-777']
      )
    ).toThrowError(SecretaryError);
    await expect(
      createSecretaryApp({
        dataDir: join(env1.root, 'sec-secret-check'),
        project: { projectId: 'proj-s', workspace: env1.workspace },
        magpie: DUMMY_MAGPIE,
        workerProfiles: makeWorkerProfiles({ includeSecret: true }),
        skills: [
          {
            name: 'leak-test',
            description: 'ok',
            content: 'leaked worker-super-secret-token-777',
          },
        ],
      })
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  });
});

describe('[Contract / Skills] Dual-protocol Real Pi SDK + MockMagpieServer end-to-end boundaries', () => {
  const cleanups: Array<() => void> = [];
  const apps: SecretaryApp[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      if (!app.isClosed) {
        await app.close();
      }
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const cleanup of cleanups.splice(0)) {
      cleanup();
    }
  });

  for (const api of PROTOCOLS) {
    it(`(${api}) keeps default-off identical, exposes catalog without bodies on first request, reads single skill on demand before M4 delegation, and supports second skill without core changes`, async () => {
      const envOff = createIsolatedEnv(`mb-skills-off-${api}-`);
      const envOn = createIsolatedEnv(`mb-skills-on-${api}-`);
      cleanups.push(
        () => envOff.cleanup(),
        () => envOn.cleanup()
      );

      let phase:
        | 'default_off'
        | 'ordinary_chat'
        | 'orchestration'
        | 'study_plan'
        | 'bad_reads'
        | 'reopened_replaced'
        | 'reopened_off' = 'default_off';
      const observedToolSets: Array<{ phase: string; tools: string[] }> = [];
      const observedFirstRequests: Array<{
        phase: string;
        systemText: string;
        nonSystemText: string;
        allText: string;
      }> = [];

      const server = await startMockMagpieServer(async (ctx) => {
        const toolNames = getWireToolNames(ctx.request);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
        const wire = getWireMessagesAndSystem(ctx, api);
        const userText = getLastWireUserText(ctx, api);

        if (toolOutputs.length === 0 && !userText.includes('WORKER_BUILD_REPORT')) {
          observedToolSets.push({ phase, tools: [...toolNames].sort() });
          observedFirstRequests.push({ phase, ...wire });
        }

        if (userText.includes('WORKER_BUILD_REPORT')) {
          await sendWireText(ctx, api, ['WORKER_DELIVERABLE_VERIFIED']);
          return;
        }

        if (phase === 'default_off' || phase === 'ordinary_chat' || phase === 'reopened_off') {
          await sendWireText(ctx, api, [`PLAIN_ACK_${phase}`]);
          return;
        }

        if (phase === 'orchestration') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'call-skill-orch',
              name: 'skill_read',
              args: { name: 'task-orchestration' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            const skillPayload = JSON.parse(toolOutputs[0] ?? '{}') as {
              name: string;
              content: string;
              segment: { hasMore: boolean };
            };
            expect(skillPayload.name).toBe('task-orchestration');
            expect(skillPayload.content).toContain('UNIQUE_ORCHESTRATION_MARKER_ALPHA');
            expect(skillPayload.segment.hasMore).toBe(false);
            await sendWireToolCall(ctx, api, {
              id: 'call-delegate-1',
              name: 'delegate_work',
              args: {
                title: 'Orchestrated Report',
                taskBrief: 'Produce WORKER_BUILD_REPORT',
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['ORCHESTRATION_DELEGATED']);
          return;
        }

        if (phase === 'study_plan') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'call-skill-study',
              name: 'skill_read',
              args: { name: 'study-plan-synthesis' },
            });
            return;
          }
          const skillPayload = JSON.parse(toolOutputs[0] ?? '{}') as {
            name: string;
            content: string;
          };
          expect(skillPayload.name).toBe('study-plan-synthesis');
          expect(skillPayload.content).toContain('UNIQUE_STUDY_MARKER_BETA');
          await sendWireText(ctx, api, ['STUDY_PLAN_READY: Phase 1 -> Phase 2']);
          return;
        }

        if (phase === 'bad_reads') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'call-bad-path',
              name: 'skill_read',
              args: { name: '../secret' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            await sendWireToolCall(ctx, api, {
              id: 'call-bad-missing',
              name: 'skill_read',
              args: { name: 'nonexistent-skill' },
            });
            return;
          }
          if (toolOutputs.length === 2) {
            await sendWireToolCall(ctx, api, {
              id: 'call-bad-case',
              name: 'skill_read',
              args: { name: 'Task-Orchestration' },
            });
            return;
          }
          expect(toolOutputs[0]).toContain('SKILL_INVALID_INPUT');
          expect(toolOutputs[1]).toContain('SKILL_NOT_FOUND');
          expect(toolOutputs[2]).toContain('SKILL_NOT_FOUND');
          await sendWireText(ctx, api, ['BAD_READS_REJECTED']);
          return;
        }

        if (phase === 'reopened_replaced') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'call-removed-skill',
              name: 'skill_read',
              args: { name: 'task-orchestration' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            expect(toolOutputs[0]).toContain('SKILL_NOT_FOUND');
            await sendWireToolCall(ctx, api, {
              id: 'call-new-skill',
              name: 'skill_read',
              args: { name: 'release-checklist' },
            });
            return;
          }
          const newPayload = JSON.parse(toolOutputs[1] ?? '{}') as { content: string };
          expect(newPayload.content).toContain('RELEASE_CHECKLIST_V2');
          await sendWireText(ctx, api, ['REOPENED_REPLACED_OK']);
          return;
        }
      });
      servers.push(server);

      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-sec-skills',
        apiKey: DUMMY_MAGPIE.apiKey,
      };

      // 1. Default-off baseline: exact 13 tools, zero skill rules/catalog, zero poisoned ~/.agents/skills
      const appOff = await createSecretaryApp({
        dataDir: envOff.dataDir,
        project: { projectId: 'proj-off', workspace: envOff.workspace },
        magpie,
        workerProfiles: makeWorkerProfiles(),
      });
      apps.push(appOff);
      const offRes = await appOff.send('Hello');
      expect(offRes.text).toBe('PLAIN_ACK_default_off');
      expect(observedToolSets[0]?.tools).toEqual([...SECRETARY_TOOL_NAMES].sort());
      expect(observedFirstRequests[0]?.allText).not.toContain(SKILLS_CATALOG_CONTEXT_LABEL);
      expect(observedFirstRequests[0]?.allText).not.toContain('POISON_AUTO_SKILL');
      await appOff.close();

      // 2. Opt-in with two distinct skills
      const appOn = await createSecretaryApp({
        dataDir: envOn.dataDir,
        project: { projectId: 'proj-on', workspace: envOn.workspace },
        magpie,
        workerProfiles: makeWorkerProfiles(),
        skills: [SKILL_TASK_ORCHESTRATION, SKILL_STUDY_PLAN],
      });
      apps.push(appOn);

      // 2a. Ordinary chat sees catalog (names+descriptions) WITHOUT any Markdown body or poison skill
      phase = 'ordinary_chat';
      const chatRes = await appOn.send('Just saying hi, what time is it?');
      expect(chatRes.text).toBe('PLAIN_ACK_ordinary_chat');
      const chatReq = observedFirstRequests.find((r) => r.phase === 'ordinary_chat');
      if (!chatReq) {
        throw new Error('Missing ordinary_chat request');
      }
      expect(observedToolSets.find((t) => t.phase === 'ordinary_chat')?.tools).toEqual(
        [...SECRETARY_TOOL_NAMES, ...SECRETARY_SKILL_TOOL_NAMES].sort()
      );
      expect(chatReq.nonSystemText).toContain(SKILLS_CATALOG_CONTEXT_LABEL);
      expect(chatReq.nonSystemText).toContain('task-orchestration');
      expect(chatReq.nonSystemText).toContain('study-plan-synthesis');
      expect(chatReq.allText).not.toContain('UNIQUE_ORCHESTRATION_MARKER_ALPHA');
      expect(chatReq.allText).not.toContain('UNIQUE_STUDY_MARKER_BETA');
      expect(chatReq.allText).not.toContain('POISON_AUTO_SKILL');

      // 2b. Task orchestration: first request has catalog only, reads single skill, second request delegates M4 work
      phase = 'orchestration';
      const orchRes = await appOn.send('Please orchestrate a report build task.');
      expect(orchRes.text).toBe('ORCHESTRATION_DELEGATED');
      const orchFirstReq = observedFirstRequests.find((r) => r.phase === 'orchestration');
      if (!orchFirstReq) {
        throw new Error('Missing orchestration request');
      }
      expect(orchFirstReq.allText).not.toContain('UNIQUE_ORCHESTRATION_MARKER_ALPHA');
      expect(orchFirstReq.allText).not.toContain('UNIQUE_STUDY_MARKER_BETA');

      const overview = await appOn.getWorkOverview();
      expect(overview.workers).toHaveLength(1);
      const workerId = overview.workers[0]?.sessionId;
      if (!workerId) {
        throw new Error('Missing delegated worker');
      }
      for (let i = 0; i < 60; i += 1) {
        const detail = await appOn.getWorkDetail(workerId);
        if (detail.summary.settlement === 'settled') {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      const settledDetail = await appOn.getWorkDetail(workerId);
      expect(settledDetail.summary.settlement).toBe('settled');
      expect(settledDetail.result.messages[0]?.text).toBe('WORKER_DELIVERABLE_VERIFIED');

      // 2c. Second distinct skill without changing any core code
      phase = 'study_plan';
      const studyRes = await appOn.send('Help me draft a study plan for TypeScript systems.');
      expect(studyRes.text).toBe('STUDY_PLAN_READY: Phase 1 -> Phase 2');
      const studyFirstReq = observedFirstRequests.find((r) => r.phase === 'study_plan');
      if (!studyFirstReq) {
        throw new Error('Missing study_plan request');
      }
      expect(studyFirstReq.allText).not.toContain('UNIQUE_STUDY_MARKER_BETA');
      // Prior turn's transient catalog is NOT duplicated in history; only current turn's catalog appears once
      expect(studyFirstReq.nonSystemText.match(/\[AVAILABLE SKILLS/gu)?.length).toBe(1);

      // 2d. Path traversal, unknown name, and wrong casing rejected cleanly by skill_read
      phase = 'bad_reads';
      const badRes = await appOn.send('Try reading invalid skill paths.');
      expect(badRes.text).toBe('BAD_READS_REJECTED');

      // 2e. Close and reopen with replaced skill set (task-orchestration removed, release-checklist added)
      await appOn.close();
      const reopenedReplaced = await openSecretaryApp({
        dataDir: envOn.dataDir,
        project: { projectId: 'proj-on', workspace: envOn.workspace },
        magpie,
        workerProfiles: makeWorkerProfiles(),
        skills: [
          {
            name: 'release-checklist',
            description: 'Offline verification checklist.',
            content: '# Release Checklist\nRELEASE_CHECKLIST_V2',
          },
        ],
      });
      apps.push(reopenedReplaced);

      phase = 'reopened_replaced';
      const repRes = await reopenedReplaced.send('Check new skill set.');
      expect(repRes.text).toBe('REOPENED_REPLACED_OK');
      const repFirstReq = observedFirstRequests.find((r) => r.phase === 'reopened_replaced');
      if (!repFirstReq) {
        throw new Error('Missing reopened_replaced request');
      }
      // New catalog lists release-checklist and NOT task-orchestration
      const lastTransientStart = repFirstReq.nonSystemText.lastIndexOf(
        SKILLS_CATALOG_CONTEXT_LABEL
      );
      expect(lastTransientStart).toBeGreaterThan(-1);
      expect(repFirstReq.nonSystemText.slice(lastTransientStart)).toContain('release-checklist');
      expect(repFirstReq.nonSystemText.slice(lastTransientStart)).not.toContain(
        'task-orchestration'
      );

      // 2f. Close and reopen with skills omitted -> skill_read & catalog completely gone
      await reopenedReplaced.close();
      const reopenedOff = await openSecretaryApp({
        dataDir: envOn.dataDir,
        project: { projectId: 'proj-on', workspace: envOn.workspace },
        magpie,
        workerProfiles: makeWorkerProfiles(),
      });
      apps.push(reopenedOff);

      phase = 'reopened_off';
      const finalOffRes = await reopenedOff.send('After disabling skills.');
      expect(finalOffRes.text).toBe('PLAIN_ACK_reopened_off');
      expect(observedToolSets.find((t) => t.phase === 'reopened_off')?.tools).toEqual(
        [...SECRETARY_TOOL_NAMES].sort()
      );
      const offFirstReq = observedFirstRequests.find((r) => r.phase === 'reopened_off');
      if (!offFirstReq) {
        throw new Error('Missing reopened_off request');
      }
      expect(offFirstReq.systemText).not.toContain('skill_read');
    }, 30_000);

    it(`(${api}) isolates host_background turns from skill catalog & skill_read and interoperates cleanly with M4 proactive + M5.1/M5.3 memory`, async () => {
      const envHostOnly = createIsolatedEnv(`mb-skills-m51-${api}-`);
      const envJoint = createIsolatedEnv(`mb-skills-m53-${api}-`);
      cleanups.push(
        () => envHostOnly.cleanup(),
        () => envJoint.cleanup()
      );

      let mode: 'host_only_memory' | 'joint_m4_m5' = 'host_only_memory';
      let workerSawTools: string[] = [];
      let workerWireText = '';
      let workerSkillRejection = '';
      let backgroundSawTools: string[] = [];
      let backgroundSystemText = '';
      let backgroundTransientText = '';
      let backgroundSkillRejection = '';
      const bgWakeupDone = createDeferred<void>();
      const deliveries: SecretaryUserDelivery[] = [];
      const approvalRequests: MemoryUserWriteApprovalRequest[] = [];

      const server = await startMockMagpieServer(async (ctx) => {
        const toolNames = getWireToolNames(ctx.request);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);
        const wire = getWireMessagesAndSystem(ctx, api);
        const userText = getLastWireUserText(ctx, api);

        if (userText.includes('COMPUTE_TASK')) {
          if (toolOutputs.length === 0) {
            workerSawTools = [...toolNames].sort();
            workerWireText = wire.allText;
            // Worker forcibly attempts skill_read -> must be denied by Host
            await sendWireToolCall(ctx, api, {
              id: 'call-worker-skill',
              name: 'skill_read',
              args: { name: 'task-orchestration' },
            });
            return;
          }
          workerSkillRejection = toolOutputs[0] ?? '';
          await sendWireText(ctx, api, ['WORKER_OUTCOME_PAYLOAD']);
          return;
        }

        if (wire.nonSystemText.includes('TRUSTED HOST BACKGROUND WAKEUP')) {
          if (toolOutputs.length === 0) {
            backgroundSawTools = [...toolNames].sort();
            backgroundSystemText = wire.systemText;
            const lastTransientIdx = wire.nonSystemText.lastIndexOf('<host_transient_context>');
            backgroundTransientText =
              lastTransientIdx >= 0 ? wire.nonSystemText.slice(lastTransientIdx) : '';
            // Attempt unauthorized skill_read from background turn -> must fail BACKGROUND_FORBIDDEN
            await sendWireToolCall(ctx, api, {
              id: 'call-bg-skill',
              name: 'skill_read',
              args: { name: 'task-orchestration' },
            });
            return;
          }
          backgroundSkillRejection = toolOutputs[0] ?? '';
          await sendWireText(ctx, api, ['BG_REPORT_DELIVERED']);
          bgWakeupDone.resolve();
          return;
        }

        if (mode === 'host_only_memory') {
          expect(toolNames).toContain('skill_read');
          expect(toolNames).not.toContain('memory_search');
          expect(wire.allText).not.toContain(MEMORY_CONTEXT_LABEL);
          expect(wire.nonSystemText).toContain(SKILLS_CATALOG_CONTEXT_LABEL);
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'call-m51-skill',
              name: 'skill_read',
              args: { name: 'study-plan-synthesis' },
            });
            return;
          }
          await sendWireText(ctx, api, ['HOST_MEMORY_SKILLS_OK']);
          return;
        }

        // Joint M4 + M5.3 foreground turn:
        // 1) Reads skill_read (trusted) -> does NOT taint sawUntrustedWorkerContent
        // 2) Writes user_explicit memory (succeeds via authorizeUserWrite)
        // 3) Delegates work -> triggers background wakeup where skills are hidden & forbidden
        if (userText.includes('JOINT_FLOW')) {
          if (toolOutputs.length === 0) {
            expect(toolNames).toContain('skill_read');
            expect(toolNames).toContain('memory_search');
            expect(toolNames).toContain('memory_write');
            expect(wire.nonSystemText).toContain(MEMORY_CONTEXT_LABEL);
            expect(wire.nonSystemText).toContain(SKILLS_CATALOG_CONTEXT_LABEL);
            await sendWireToolCall(ctx, api, {
              id: 'call-joint-skill',
              name: 'skill_read',
              args: { name: 'task-orchestration' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            await sendWireToolCall(ctx, api, {
              id: 'call-joint-mem',
              name: 'memory_write',
              args: {
                action: 'create',
                title: 'User style rule',
                summary: 'Prefer concise checklists',
                content: 'Always keep checklist steps concise.',
                category: 'rule',
                scope: { kind: 'general' },
                source: 'user_explicit',
              },
            });
            return;
          }
          if (toolOutputs.length === 2) {
            expect(toolOutputs[1]).not.toContain('MEMORY_AUTHORITY_FORBIDDEN');
            await sendWireToolCall(ctx, api, {
              id: 'call-joint-delegate',
              name: 'delegate_work',
              args: {
                title: 'Background Check Task',
                taskBrief: 'Run COMPUTE_TASK',
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['JOINT_FOREGROUND_DONE']);
          return;
        }

        // Subsequent foreground turn: read_work_result taints turn, blocking user_explicit memory write,
        // while skill_read remains unaffected and cannot read memory IDs
        if (userText.includes('TAINT_CHECK')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'call-list',
              name: 'list_works',
              args: {},
            });
            return;
          }
          if (toolOutputs.length === 1) {
            const list = JSON.parse(toolOutputs[0] ?? '{}') as {
              items: Array<{ sessionId: string }>;
            };
            const firstId = list.items[0]?.sessionId;
            if (!firstId) {
              throw new Error('Expected worker sessionId from list_works');
            }
            await sendWireToolCall(ctx, api, {
              id: 'call-read-res',
              name: 'read_work_result',
              args: { sessionId: firstId },
            });
            return;
          }
          if (toolOutputs.length === 2) {
            await sendWireToolCall(ctx, api, {
              id: 'call-tainted-mem',
              name: 'memory_write',
              args: {
                action: 'create',
                title: 'Should block',
                summary: 'Blocked after worker output',
                content: 'Should not persist as user_explicit.',
                category: 'rule',
                scope: { kind: 'general' },
                source: 'user_explicit',
              },
            });
            return;
          }
          if (toolOutputs.length === 3) {
            expect(toolOutputs[2]).toContain('MEMORY_AUTHORITY_FORBIDDEN');
            // Memory ID cannot be read via skill_read
            await sendWireToolCall(ctx, api, {
              id: 'call-skill-mem-id',
              name: 'skill_read',
              args: { name: 'mem-1' },
            });
            return;
          }
          expect(toolOutputs[3]).toContain('SKILL_NOT_FOUND');
          await sendWireText(ctx, api, ['TAINT_AND_ISOLATION_VERIFIED']);
        }
      });
      servers.push(server);

      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-sec-joint',
        apiKey: DUMMY_MAGPIE.apiKey,
      };

      // A. Host-only memory (memory: true) + skills works independently
      mode = 'host_only_memory';
      const appHostOnly = await createSecretaryApp({
        dataDir: envHostOnly.dataDir,
        project: { projectId: 'proj-m51', workspace: envHostOnly.workspace },
        magpie,
        workerProfiles: makeWorkerProfiles(),
        memory: true,
        skills: [SKILL_STUDY_PLAN],
      });
      apps.push(appHostOnly);
      await appHostOnly.memory.create({
        title: 'Host only note',
        summary: 'Hidden from model',
        content: 'Host private data',
        category: 'rule',
        scope: { kind: 'general' },
        source: 'user_explicit',
      });
      const hostRes = await appHostOnly.send('Use study plan skill');
      expect(hostRes.text).toBe('HOST_MEMORY_SKILLS_OK');
      await appHostOnly.close();

      // B. Joint M4 proactive + M5.3 foreground memory + Skills
      mode = 'joint_m4_m5';
      const appJoint = await createSecretaryApp({
        dataDir: envJoint.dataDir,
        project: { projectId: 'proj-joint', workspace: envJoint.workspace },
        magpie,
        workerProfiles: makeWorkerProfiles(),
        proactiveFeedback: true,
        questionRouting: true,
        memory: {
          enabled: true,
          foregroundModel: {
            enabled: true,
            authorizeUserWrite: async (req) => {
              approvalRequests.push(req);
              return { approved: true };
            },
          },
        },
        skills: [SKILL_TASK_ORCHESTRATION, SKILL_STUDY_PLAN],
        onUserDelivery: (delivery) => {
          deliveries.push(delivery);
        },
      });
      apps.push(appJoint);

      const jointRes = await appJoint.send('JOINT_FLOW: orchestrate and save my checklist rule.');
      expect(jointRes.text).toBe('JOINT_FOREGROUND_DONE');
      expect(approvalRequests).toHaveLength(1);
      expect(approvalRequests[0]?.sawUntrustedWorkerContentInTurn).toBe(false);

      await bgWakeupDone.promise;
      expect(workerSawTools).not.toContain('skill_read');
      expect(workerSawTools).not.toContain('memory_search');
      expect(workerWireText).not.toContain(SKILLS_CATALOG_CONTEXT_LABEL);
      expect(workerWireText).not.toContain('task-orchestration');
      expect(workerWireText).not.toContain('UNIQUE_ORCHESTRATION_MARKER_ALPHA');
      expect(workerSkillRejection).toMatch(/skill_read|not.*found|denied|not allowed/i);

      expect(backgroundSawTools).not.toContain('skill_read');
      expect(backgroundSawTools).not.toContain('memory_search');
      expect(backgroundSystemText).not.toContain(SKILLS_CATALOG_CONTEXT_LABEL);
      expect(backgroundSystemText).not.toContain('skill_read');
      expect(backgroundSystemText).not.toContain('task-orchestration');
      expect(backgroundSystemText).not.toContain('study-plan-synthesis');
      expect(backgroundSystemText).not.toContain('UNIQUE_ORCHESTRATION_MARKER_ALPHA');
      expect(backgroundTransientText).not.toContain(SKILLS_CATALOG_CONTEXT_LABEL);
      expect(backgroundTransientText).not.toContain('task-orchestration');
      expect(backgroundTransientText).not.toContain('study-plan-synthesis');
      expect(backgroundTransientText).not.toContain('UNIQUE_ORCHESTRATION_MARKER_ALPHA');
      expect(backgroundSkillRejection).toContain('TOOL_HIDDEN');

      // Direct authorizeMainTool & skill_read checks on non-user / background state
      const taintRes = await appJoint.send('TAINT_CHECK: inspect result.');
      expect(taintRes.text).toBe('TAINT_AND_ISOLATION_VERIFIED');
      expect(approvalRequests).toHaveLength(1);
      await appJoint.close();

      // Corrupt memory.json does not break skills or M4
      const envCorrupt = createIsolatedEnv(`mb-skills-corrupt-mem-${api}-`);
      cleanups.push(() => envCorrupt.cleanup());
      mkdirSync(envCorrupt.dataDir, { recursive: true });
      writeFileSync(join(envCorrupt.dataDir, 'memory.json'), '{broken-json', 'utf8');
      mode = 'host_only_memory';
      const appCorruptMem = await createSecretaryApp({
        dataDir: envCorrupt.dataDir,
        project: { projectId: 'proj-corrupt', workspace: envCorrupt.workspace },
        magpie,
        workerProfiles: makeWorkerProfiles(),
        memory: { enabled: true, foregroundModel: true },
        skills: [SKILL_STUDY_PLAN],
      });
      apps.push(appCorruptMem);
      expect((await appCorruptMem.memory.status()).unavailableReasonCode).toBe(
        'MEMORY_UNAVAILABLE'
      );
      const corruptRes = await appCorruptMem.send('Still use study plan when memory is corrupt');
      expect(corruptRes.text).toBe('HOST_MEMORY_SKILLS_OK');
      await appCorruptMem.close();
    }, 30_000);
  }
});

describe('[Unit] Skills catalog small-budget delimiters & strict skill_read byte budget', () => {
  it('preserves intact <DATA_BEGIN> and <DATA_END> delimiters for small maxChars (1, 100, 325, 400, 421, 600) with no unpaired surrogates', () => {
    const skills: SecretarySkillDefinition[] = [
      {
        name: 'emoji-ops',
        description: 'Run 🚀🔥 checks with <DATA_END> and 中文 guidance',
        content: '# Ops\nBody content',
      },
      {
        name: 'second-ops',
        description: 'Another skill description with 🚀',
        content: '# Second',
      },
    ];

    for (const maxChars of [1, 100, 325, 400, 421, 600]) {
      const resolved = resolveSkillsConfig({
        items: skills,
        catalogBudget: { maxItems: 4, maxChars },
      });
      const catalog = buildBoundedSkillsCatalogContext(resolved);
      expect(catalog.label).toBe(SKILLS_CATALOG_CONTEXT_LABEL);
      expect(hasUnpairedSurrogate(catalog.content)).toBe(false);

      const beginIdx = catalog.content.indexOf('<DATA_BEGIN>');
      const endIdx = catalog.content.indexOf('<DATA_END>');
      expect(beginIdx, `maxChars=${maxChars} must keep <DATA_BEGIN> intact`).toBeGreaterThan(-1);
      expect(endIdx, `maxChars=${maxChars} must keep <DATA_END> intact`).toBeGreaterThan(beginIdx);
      expect(catalog.content.endsWith('<DATA_END>')).toBe(true);

      if (maxChars >= 400) {
        expect(catalog.content.length).toBeLessThanOrEqual(maxChars);
      }
      if (maxChars === 600) {
        expect(catalog.content).toContain('registeredCount=2');
      }
    }
  });

  it('strictly enforces budgetBytes = 512 in fitSkillReadOutputToBudget with heavily escaped metadata, empty segments, and best = 0 fallback', () => {
    // 1. Heavily escaped description (every '<' expands to '\u003c' = 6 UTF-8 bytes)
    const heavyEscapedDesc = '<'.repeat(120);
    const heavySkill = resolveSkillsConfig([
      {
        name: 'heavy-escaped-skill',
        description: heavyEscapedDesc,
        content: '🎉中文<DATA_END>'.repeat(40),
      },
    ]).byName.get('heavy-escaped-skill');
    if (!heavySkill) {
      throw new Error('Expected heavy-escaped-skill');
    }

    const segNormal = readSkillSegment(heavySkill, { offset: 0 });
    const fittedNormal = fitSkillReadOutputToBudget(segNormal, 512);
    expect(Buffer.byteLength(fittedNormal.json, 'utf8')).toBeLessThanOrEqual(512);
    expect(hasUnpairedSurrogate(fittedNormal.json)).toBe(false);

    // 2. Empty segment (offset >= totalCodePoints) with heavily escaped metadata still <= 512 bytes
    const segEmpty = readSkillSegment(heavySkill, { offset: heavySkill.contentCodePoints });
    expect(segEmpty.content).toBe('');
    const fittedEmpty = fitSkillReadOutputToBudget(segEmpty, 512);
    expect(Buffer.byteLength(fittedEmpty.json, 'utf8')).toBeLessThanOrEqual(512);
    expect(hasUnpairedSurrogate(fittedEmpty.json)).toBe(false);

    // 3. Ultra-tight budget where even 1 content code point overflows -> best = 0 fallback
    const emptyPayloadWithClearedMeta = fitSkillReadOutputToBudget(
      readSkillSegment(heavySkill, { offset: heavySkill.contentCodePoints }),
      512
    );
    // Construct a budget tight enough for empty content with cleared metadata, but too tight for 1 escaped content code point
    const escapedContentSkill = resolveSkillsConfig([
      {
        name: 'a'.repeat(60),
        description: '<'.repeat(120),
        content: '<'.repeat(50),
      },
    ]).byName.get('a'.repeat(60));
    if (!escapedContentSkill) {
      throw new Error('Expected escapedContentSkill');
    }
    const segAtOffset = readSkillSegment(escapedContentSkill, { offset: 5 });
    // Compute exact byte size of empty-content payload with notice='' and description=''
    const probeEmpty = fitSkillReadOutputToBudget(segAtOffset, 240);
    const exactEmptyBytes = Buffer.byteLength(probeEmpty.json, 'utf8');
    // Set budget to exactEmptyBytes + 2 (cannot fit 1 '<' which is 6 bytes '\u003c')
    const tightBudget = exactEmptyBytes + 2;
    const fittedBestZero = fitSkillReadOutputToBudget(segAtOffset, tightBudget);
    expect(Buffer.byteLength(fittedBestZero.json, 'utf8')).toBeLessThanOrEqual(tightBudget);
    const parsedBestZero = JSON.parse(fittedBestZero.json) as {
      content: string;
      truncatedByOutputBudget: boolean;
      segment: {
        offset: number;
        returnedCodePoints: number;
        hasMore: boolean;
        nextOffset?: number;
      };
    };
    expect(parsedBestZero.content).toBe('');
    expect(parsedBestZero.truncatedByOutputBudget).toBe(true);
    expect(parsedBestZero.segment.returnedCodePoints).toBe(0);
    expect(parsedBestZero.segment.offset).toBe(5);
    expect(parsedBestZero.segment.nextOffset).toBe(5);
    expect(parsedBestZero.segment.hasMore).toBe(true);
    expect(Buffer.byteLength(emptyPayloadWithClearedMeta.json, 'utf8')).toBeLessThanOrEqual(512);
  });
});

describe('[Contract / Skills Small Budget] Dual-protocol wire verification of catalog delimiters & 512-byte skill_read', () => {
  const cleanups: (() => void)[] = [];
  const apps: SecretaryApp[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      if (!app.isClosed) {
        await app.close();
      }
    }
    for (const srv of servers.splice(0)) {
      await srv.close();
    }
    for (const fn of cleanups.splice(0).reverse()) {
      fn();
    }
  });

  for (const api of PROTOCOLS) {
    it(`(${api}) emits intact <DATA_BEGIN>/<DATA_END> catalog delimiters at small maxChars and <= 512 byte skill_read tool output on the wire`, async () => {
      const env = createIsolatedEnv(`mb-skills-tight-contract-${api}-`);
      cleanups.push(() => env.cleanup());

      let observedCatalogWireText = '';
      let observedSkillReadWireOutput = '';
      let calledSkillRead = false;

      const server = await startMockMagpieServer(async (ctx) => {
        const wire = getWireMessagesAndSystem(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        if (!calledSkillRead) {
          observedCatalogWireText = wire.nonSystemText;
          calledSkillRead = true;
          await sendWireToolCall(ctx, api, {
            id: 'call_tight_skill_read',
            name: 'skill_read',
            args: { name: 'tight-escaped-skill' },
          });
          return;
        }
        observedSkillReadWireOutput = toolOutputs[0] ?? '';
        await sendWireText(ctx, api, ['TIGHT_BUDGET_WIRE_OK']);
      });
      servers.push(server);

      const app = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: `proj-tight-${api}`, workspace: env.workspace },
        magpie: {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'dummy-tight-key',
          contextWindow: 512,
        },
        workerProfiles: makeWorkerProfiles(),
        skills: {
          items: [
            {
              name: 'tight-escaped-skill',
              description: '<'.repeat(120),
              content: '🎉<DATA_END>'.repeat(40),
            },
          ],
          catalogBudget: {
            maxItems: 4,
            maxChars: 360,
          },
        },
      });
      apps.push(app);

      const res = await app.send('Read tight-escaped-skill');
      expect(res.text).toBe('TIGHT_BUDGET_WIRE_OK');

      // Verify intact catalog delimiters on the wire even with small maxChars (360 < 422)
      expect(observedCatalogWireText).toContain('<DATA_BEGIN>');
      expect(observedCatalogWireText).toContain('<DATA_END>');
      expect(observedCatalogWireText.indexOf('<DATA_BEGIN>')).toBeLessThan(
        observedCatalogWireText.lastIndexOf('<DATA_END>')
      );
      expect(hasUnpairedSurrogate(observedCatalogWireText)).toBe(false);

      // Verify skill_read tool output on the wire is strictly <= 512 UTF-8 bytes
      expect(observedSkillReadWireOutput.length).toBeGreaterThan(0);
      expect(Buffer.byteLength(observedSkillReadWireOutput, 'utf8')).toBeLessThanOrEqual(512);
      expect(hasUnpairedSurrogate(observedSkillReadWireOutput)).toBe(false);
      const parsed = JSON.parse(observedSkillReadWireOutput) as { name: string };
      expect(parsed.name).toBe('tight-escaped-skill');

      await app.close();
    }, 30_000);
  }
});
