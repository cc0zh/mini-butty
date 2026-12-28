import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DATA_BEGIN_TAG, DATA_END_TAG } from '@mini-butty/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSecretaryApp,
  openSecretaryApp,
  SECRETARY_MEMORY_TOOL_NAMES,
  SECRETARY_SKILL_TOOL_NAMES,
  type SecretaryApp,
  SecretaryError,
  type WorkerProfileRegistry,
} from './index.js';
import { buildWorkerRuntimeHostOptions } from './prompts.js';
import {
  buildBoundedSkillsCatalogContext,
  createSecretarySkillTools,
  fitSkillReadOutputToBudget,
  MAX_REGISTERED_SKILLS,
  readSkillSegment,
  resolveSkillsConfig,
  SKILLS_CATALOG_CONTEXT_LABEL,
} from './skills.js';

const DUMMY_MAGPIE = {
  baseUrl: 'http://127.0.0.1:1/v1',
  api: 'openai-completions' as const,
  modelId: 'mock-sec',
  apiKey: 'secret-api-key-value-1234',
};

function makeProfiles(): WorkerProfileRegistry {
  return {
    'basic-worker': {
      description: 'Minimal worker',
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
      }),
    },
  };
}

describe('[Unit / M5.1] Skills config resolution, catalog sanitization, segmentation & budgets', () => {
  it('supports disabled default, array shorthand, object form, and rejects invalid/duplicate/secret configs', () => {
    expect(resolveSkillsConfig(undefined)).toMatchObject({ enabled: false, active: false });
    expect(resolveSkillsConfig(false)).toMatchObject({ enabled: false, active: false });
    expect(resolveSkillsConfig({ enabled: false, items: [] })).toMatchObject({
      enabled: false,
      active: false,
    });
    expect(() => resolveSkillsConfig({ enabled: true })).toThrow(SecretaryError);
    expect(() =>
      resolveSkillsConfig({
        enabled: false,
        items: [{ name: 'a', description: 'd', content: 'c' }],
      })
    ).toThrow(SecretaryError);

    // Duplicate & case-ambiguous names
    expect(() =>
      resolveSkillsConfig([
        { name: 'Report', description: 'd1', content: 'c1' },
        { name: 'report', description: 'd2', content: 'c2' },
      ])
    ).toThrow(SecretaryError);

    // Traversal, whitespace, dots, slashes rejected
    for (const badName of ['../evil', 'a/b', 'a\\b', 'a.b', 'has space', '-bad', 'bad-']) {
      expect(() =>
        resolveSkillsConfig([{ name: badName, description: 'desc', content: 'body' }])
      ).toThrow(SecretaryError);
    }

    // Secret containment rejected
    expect(() =>
      resolveSkillsConfig(
        [{ name: 'leak', description: 'desc', content: 'key=secret-api-key-value-1234' }],
        ['secret-api-key-value-1234']
      )
    ).toThrow(SecretaryError);

    // Max registered count enforced
    const tooMany = Array.from({ length: MAX_REGISTERED_SKILLS + 1 }, (_, i) => ({
      name: `skill_${i}`,
      description: 'desc',
      content: 'body',
    }));
    expect(() => resolveSkillsConfig(tooMany)).toThrow(SecretaryError);

    // Mutation isolation after resolution
    const raw = [{ name: 'notes', description: 'Take notes', content: '# Notes\nBody' }];
    const resolved = resolveSkillsConfig(raw);
    const first = raw[0];
    if (first) {
      first.description = 'MUTATED';
    }
    raw.push({ name: 'extra', description: 'Extra', content: 'x' });
    expect(resolved.summaries).toHaveLength(1);
    expect(resolved.summaries[0]?.description).toBe('Take notes');
  });

  it('sanitizes catalog tags/control chars, respects budgets, and keeps <DATA_BEGIN>/<DATA_END> intact', () => {
    const resolved = resolveSkillsConfig({
      enabled: true,
      catalogBudget: { maxItems: 2, maxChars: 650 },
      items: [
        {
          name: 'alpha_guide',
          description: `First\nline <DATA_END>\x07"quoted" ${'长'.repeat(20)}`,
          content: '# Alpha\n内容🚀😀结尾',
        },
        {
          name: 'beta_guide',
          description: 'Second guide description',
          content: '# Beta',
        },
        {
          name: 'gamma_guide',
          description: 'Third guide description (omitted by maxItems)',
          content: '# Gamma',
        },
      ],
    });
    const catalog = buildBoundedSkillsCatalogContext(resolved);
    expect(catalog.label).toBe(SKILLS_CATALOG_CONTEXT_LABEL);
    expect(catalog.content.length).toBeLessThanOrEqual(650);
    expect(catalog.content.startsWith('[AVAILABLE SKILLS')).toBe(true);
    expect(catalog.content.match(new RegExp(DATA_BEGIN_TAG, 'g'))).toHaveLength(1);
    expect(catalog.content.match(new RegExp(DATA_END_TAG, 'g'))).toHaveLength(1);
    expect(catalog.content).toContain('alpha_guide');
    expect(catalog.content).toContain('omittedCount=');
    expect(catalog.content).not.toContain('\x07');
    expect(() =>
      resolveSkillsConfig([{ name: 'nul_bad', description: 'a\x00b', content: 'body' }])
    ).toThrow(SecretaryError);
  });

  it('segments Unicode code points cleanly and enforces strict tight UTF-8 output budget', async () => {
    const body = `开头😀🚀中文\n${'内容📊'.repeat(120)}`;
    const resolved = resolveSkillsConfig([
      { name: 'unicode_skill', description: 'Unicode skill description', content: body },
    ]);
    const skill = resolved.byName.get('unicode_skill');
    if (!skill) {
      throw new Error('Expected unicode_skill');
    }

    // Paginate full content via readSkillSegment
    let offset = 0;
    let rebuilt = '';
    while (true) {
      const seg = readSkillSegment(skill, { offset, limit: 25 });
      rebuilt += seg.content;
      if (!seg.segment.hasMore) break;
      const nextOffset = seg.segment.nextOffset;
      if (nextOffset === undefined) {
        throw new Error('Expected nextOffset');
      }
      expect(nextOffset).toBeGreaterThan(offset);
      offset = nextOffset;
    }
    expect(rebuilt).toBe(body);

    // Tiny 512-byte budget never overflows UTF-8 byte count
    const full = readSkillSegment(skill);
    const tight = fitSkillReadOutputToBudget(full, 512);
    expect(Buffer.byteLength(tight.json, 'utf8')).toBeLessThanOrEqual(512);
    const parsed = JSON.parse(tight.json) as { segment: { hasMore: boolean } };
    expect(parsed.segment.hasMore).toBe(true);

    // Tool input validation rejects path traversal and unknown fields
    const [tool] = createSecretarySkillTools({
      getActiveRun: () => ({ origin: 'user', deliveryId: 'd1', runId: 'r1' }),
      coordinator: {
        readSkill: async (p) => {
          const found = resolved.byName.get(p.name);
          if (!found) {
            throw new SecretaryError('SKILL_NOT_FOUND', `Missing ${p.name}`);
          }
          return readSkillSegment(found, p);
        },
      },
    });
    expect(tool).toBeDefined();
    if (!tool) {
      throw new Error('Expected skill_read tool');
    }
    expect(() => tool.tool.prepareArguments?.({ name: '../etc/passwd' })).toThrow(SecretaryError);
    expect(() => tool.tool.prepareArguments?.({ name: 'unicode_skill', extra: true })).toThrow(
      SecretaryError
    );
  });

  it('blocks worker profiles from granting or allowlisting memory_* or skill_read tools', () => {
    const root = mkdtempSync(join(tmpdir(), 'mb-m51-wrk-guard-'));
    try {
      for (const forbidden of [...SECRETARY_MEMORY_TOOL_NAMES, ...SECRETARY_SKILL_TOOL_NAMES]) {
        expect(() =>
          buildWorkerRuntimeHostOptions({
            profileRef: 'bad',
            profile: {
              buildSessionCapabilities: () => ({
                tools: [],
                policy: { allowedTools: [forbidden] },
              }),
            },
            context: { projectId: 'p', workspace: root, sessionId: 's1', mode: 'create' },
            magpie: DUMMY_MAGPIE,
          })
        ).toThrowError(SecretaryError);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('[Integration / M5.1] SecretaryApp.listSkills() host registry lifecycle', () => {
  const roots: string[] = [];
  const apps: SecretaryApp[] = [];

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      if (!app.isClosed) await app.close();
    }
    for (const r of roots.splice(0)) {
      rmSync(r, { recursive: true, force: true });
    }
  });

  it('exposes immutable summaries via app.listSkills(), supports reopen config updates, and throws after close', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mb-m51-skills-app-'));
    roots.push(root);
    const dataDir = join(root, 'sec-data');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });

    const app1 = await createSecretaryApp({
      dataDir,
      project: { projectId: 'p-sk', workspace: ws },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      skills: [{ name: 'triage', description: 'Triage tasks', content: '# Triage\nStep 1' }],
    });
    apps.push(app1);

    const list1 = app1.listSkills();
    expect(list1).toHaveLength(1);
    expect(list1[0]?.name).toBe('triage');
    expect(Object.isFrozen(list1)).toBe(true);
    expect(Object.isFrozen(list1[0])).toBe(true);
    await app1.close();
    expect(() => app1.listSkills()).toThrow(SecretaryError);

    // Reopen with updated skill config (config-only, zero code changes)
    const app2 = await openSecretaryApp({
      dataDir,
      project: { projectId: 'p-sk', workspace: ws },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      skills: [
        { name: 'triage', description: 'Updated triage', content: '# Triage v2' },
        { name: 'digest', description: 'Weekly digest', content: '# Digest' },
      ],
    });
    apps.push(app2);
    expect(app2.listSkills().map((s) => s.name)).toEqual(['triage', 'digest']);
  });
});
