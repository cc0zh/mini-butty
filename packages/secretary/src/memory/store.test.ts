import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkerProfileRegistry } from '../index.js';
import {
  createSecretaryApp,
  MAX_MEMORY_ALIAS_CODE_POINTS,
  MAX_MEMORY_ALIASES,
  MAX_MEMORY_CONTENT_CODE_POINTS,
  MAX_MEMORY_EVIDENCE_REFS,
  MAX_MEMORY_QUERY_LIMIT,
  MAX_MEMORY_SUMMARY_CODE_POINTS,
  MAX_MEMORY_TITLE_CODE_POINTS,
  MAX_MEMORY_TOPIC_CODE_POINTS,
  MEMORY_STORE_FILENAME,
  openSecretaryApp,
  type SecretaryApp,
  SecretaryError,
} from '../index.js';
import { MemoryStore } from './store.js';

const DUMMY_MAGPIE = {
  baseUrl: 'http://127.0.0.1:1/v1',
  api: 'openai-completions' as const,
  modelId: 'mock-model',
  apiKey: 'dummy-memory-test-key',
};

function makeProfiles(): WorkerProfileRegistry {
  return {
    'default-worker': {
      description: 'Read-only minimal profile',
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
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

describe('[Unit / M5.1] Host personal long-term memory store (M51-01..12, boundaries & Unicode)', () => {
  const tempRoots: string[] = [];
  const apps: SecretaryApp[] = [];

  function createIsolatedPaths(prefix: string) {
    const root = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(root);
    const dataDir = join(root, 'sec-data');
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    return { root, dataDir, workspace, memoryPath: join(dataDir, MEMORY_STORE_FILENAME) };
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const app of apps.splice(0)) {
      if (!app.isClosed) {
        await app.close();
      }
    }
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('M51-01: creates memory notes with host-generated identity/version/timestamps and persists across reopen & M4 upgrade', async () => {
    const { dataDir, workspace, memoryPath } = createIsolatedPaths('mb-m51-01-');

    // First create a legacy M4 store without memory enabled
    const legacyApp = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
    });
    apps.push(legacyApp);
    expect(existsSync(memoryPath)).toBe(false);
    await legacyApp.close();

    // Open existing M4 store with memory: true (no memory.json yet -> compatible empty init)
    const app1 = await openSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(app1);

    const initialStatus = await app1.memory.status();
    expect(initialStatus).toEqual({
      enabled: true,
      available: true,
      storeFormatVersion: 1,
      storeExists: false,
      storeVersion: 0,
      noteCount: 0,
      activeCount: 0,
      deprecatedCount: 0,
    });
    expect(existsSync(memoryPath)).toBe(false);

    const created = await app1.memory.create({
      title: '  Response Language Preference  ',
      summary: 'Prefer concise Chinese technical replies',
      content: '## Style\n- Always respond in Chinese.\n- Keep answers concise.',
      category: 'preference',
      scope: { kind: 'general' },
      source: 'user_explicit',
      applicability: 'All technical Q&A',
      aliases: ['language', 'zh-CN', 'language'],
      evidence: [{ kind: 'user_input', refId: 'turn-1', label: 'User explicit rule' }],
    });

    expect(created.memoryId).toMatch(/^mem-/);
    expect(created.revision).toBe(1);
    expect(created.storeVersion).toBe(1);
    expect(created.status).toBe('active');
    expect(created.title).toBe('Response Language Preference');
    expect(created.aliases).toEqual(['language', 'zh-CN']);
    expect(created.applicability).toBe('All technical Q&A');
    expect(created.evidence).toEqual([
      { kind: 'user_input', refId: 'turn-1', label: 'User explicit rule' },
    ]);
    expect(Number.isNaN(Date.parse(created.createdAt))).toBe(false);
    expect(Number.isNaN(Date.parse(created.updatedAt))).toBe(false);
    expect(existsSync(memoryPath)).toBe(true);

    await app1.close();

    // Reopen and verify full persistence
    const app2 = await openSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: { enabled: true },
    });
    apps.push(app2);

    const reopenedStatus = await app2.memory.status();
    expect(reopenedStatus).toEqual({
      enabled: true,
      available: true,
      storeFormatVersion: 1,
      storeExists: true,
      storeVersion: 1,
      noteCount: 1,
      activeCount: 1,
      deprecatedCount: 0,
    });

    const queried = await app2.memory.query();
    expect(queried.total).toBe(1);
    expect(queried.storeVersion).toBe(1);
    expect(queried.items[0]?.memoryId).toBe(created.memoryId);

    const loaded = await app2.memory.read(created.memoryId);
    expect(loaded).toBeDefined();
    expect(loaded?.content).toBe(created.content);
    expect(loaded?.revision).toBe(1);
    expect(loaded?.title).toBe('Response Language Preference');
    expect(loaded?.aliases).toEqual(['language', 'zh-CN']);
  });

  it('M51-02: supports partial edit preserving unchanged fields and atomic partial forget', async () => {
    const { dataDir, workspace } = createIsolatedPaths('mb-m51-02-');
    const app = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(app);

    const note = await app.memory.create({
      title: 'Project Setup Rules',
      summary: 'Use pnpm offline and isolate temp dirs',
      content: '1. Use pnpm offline\n2. Secret token hint: temp-alpha\n3. Isolate temp dirs',
      category: 'rule',
      scope: { kind: 'topic', topic: 'mini-butty' },
      source: 'user_explicit',
      applicability: 'When running tests',
      aliases: ['pnpm', 'temp-alpha', 'isolation'],
      evidence: [{ kind: 'session_message', refId: 'msg-10' }],
    });

    // Edit only summary; title, content, scope, applicability, aliases, evidence, category remain intact
    const edited = await app.memory.update({
      kind: 'edit',
      memoryId: note.memoryId,
      expectedRevision: note.revision,
      patch: {
        summary: 'Use pnpm offline and clean temp dirs',
      },
    });
    expect(edited.revision).toBe(2);
    expect(edited.storeVersion).toBe(2);
    expect(edited.title).toBe('Project Setup Rules');
    expect(edited.content).toBe(note.content);
    expect(edited.scope).toEqual({ kind: 'topic', topic: 'mini-butty' });
    expect(edited.applicability).toBe('When running tests');
    expect(edited.aliases).toEqual(['pnpm', 'temp-alpha', 'isolation']);
    expect(edited.evidence).toEqual([{ kind: 'session_message', refId: 'msg-10' }]);
    expect(edited.createdAt).toBe(note.createdAt);

    // Partial forget in one atomic edit: redact content + summary + clear aliases/applicability/evidence
    const partiallyForgotten = await app.memory.update({
      kind: 'edit',
      memoryId: note.memoryId,
      expectedRevision: edited.revision,
      patch: {
        summary: 'Use pnpm offline and isolate temp dirs',
        content: '1. Use pnpm offline\n2. Isolate temp dirs',
        aliases: ['pnpm', 'isolation'],
        applicability: null,
        evidence: null,
      },
    });
    expect(partiallyForgotten.revision).toBe(3);
    expect(partiallyForgotten.content).not.toContain('temp-alpha');
    expect(partiallyForgotten.aliases).toEqual(['pnpm', 'isolation']);
    expect(partiallyForgotten.applicability).toBeUndefined();
    expect(partiallyForgotten.evidence).toEqual([]);
    expect(partiallyForgotten.title).toBe('Project Setup Rules');
  });

  it('M51-03: rejects concurrent same-version writes and stale expectedStoreVersion creates cleanly', async () => {
    const { dataDir, workspace } = createIsolatedPaths('mb-m51-03-');
    const app = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(app);

    const base = await app.memory.create({
      title: 'Concurrency Target',
      summary: 'Initial summary',
      content: 'Initial content',
      category: 'decision',
      scope: { kind: 'general' },
      source: 'user_explicit',
      expectedStoreVersion: 0,
    });

    // Two concurrent updates at expectedRevision=1 -> exactly one wins, one fails with MEMORY_CONFLICT
    const [r1, r2] = await Promise.allSettled([
      app.memory.update({
        kind: 'edit',
        memoryId: base.memoryId,
        expectedRevision: 1,
        patch: { summary: 'Winner summary' },
      }),
      app.memory.update({
        kind: 'edit',
        memoryId: base.memoryId,
        expectedRevision: 1,
        patch: { summary: 'Loser summary' },
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'MEMORY_CONFLICT',
    });

    // Two concurrent creates pinning expectedStoreVersion=2 -> exactly one wins
    const [c1, c2] = await Promise.allSettled([
      app.memory.create({
        title: 'Create A',
        summary: 'A',
        content: 'Body A',
        category: 'experience',
        scope: { kind: 'general' },
        source: 'observed',
        expectedStoreVersion: 2,
      }),
      app.memory.create({
        title: 'Create B',
        summary: 'B',
        content: 'Body B',
        category: 'experience',
        scope: { kind: 'general' },
        source: 'observed',
        expectedStoreVersion: 2,
      }),
    ]);

    expect([c1, c2].filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const createRejected = [c1, c2].filter((r) => r.status === 'rejected');
    expect(createRejected).toHaveLength(1);
    expect((createRejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: 'MEMORY_CONFLICT',
    });
  });

  it('M51-04: hard-deletes forgotten notes, blocks late update/reactivate/forget, and blocks stale create across forget', async () => {
    const { dataDir, workspace, memoryPath } = createIsolatedPaths('mb-m51-04-');
    const app = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(app);

    const secretNote = await app.memory.create({
      title: 'Sensitive Token Location',
      summary: 'UniqueForgetMarkerSummary',
      content: 'UniqueForgetMarkerBody should disappear completely',
      category: 'profile',
      scope: { kind: 'topic', topic: 'auth' },
      source: 'user_explicit',
      applicability: 'UniqueForgetApplicability',
      aliases: ['UniqueForgetAlias'],
      evidence: [{ kind: 'user_input', refId: 'UniqueForgetEvidence' }],
    });

    const seenStoreVersionBeforeForget = (await app.memory.status()).storeVersion;
    expect(seenStoreVersionBeforeForget).toBe(1);

    // Concurrent forget + late update + stale create referencing pre-forget storeVersion
    const [forgetRes, lateEditRes, lateReactivateRes, staleCreateRes] = await Promise.allSettled([
      app.memory.forget({ memoryId: secretNote.memoryId, expectedRevision: secretNote.revision }),
      app.memory.update({
        kind: 'edit',
        memoryId: secretNote.memoryId,
        expectedRevision: secretNote.revision,
        patch: { title: 'Resurrected' },
      }),
      app.memory.update({
        kind: 'reactivate',
        memoryId: secretNote.memoryId,
        expectedRevision: secretNote.revision,
      }),
      app.memory.create({
        title: 'Delayed Create Before Forget',
        summary: 'Should fail cross-forget',
        content: 'Stale create body',
        category: 'rule',
        scope: { kind: 'general' },
        source: 'user_explicit',
        expectedStoreVersion: seenStoreVersionBeforeForget,
      }),
    ]);

    expect(forgetRes.status).toBe('fulfilled');
    if (forgetRes.status === 'fulfilled') {
      expect(forgetRes.value.memoryId).toBe(secretNote.memoryId);
      expect(forgetRes.value.forgottenRevision).toBe(1);
      expect(forgetRes.value.storeVersion).toBe(2);
    }
    expect(lateEditRes.status).toBe('rejected');
    expect((lateEditRes as PromiseRejectedResult).reason).toMatchObject({
      code: 'MEMORY_NOT_FOUND',
    });
    expect(lateReactivateRes.status).toBe('rejected');
    expect((lateReactivateRes as PromiseRejectedResult).reason).toMatchObject({
      code: 'MEMORY_NOT_FOUND',
    });
    expect(staleCreateRes.status).toBe('rejected');
    expect((staleCreateRes as PromiseRejectedResult).reason).toMatchObject({
      code: 'MEMORY_CONFLICT',
    });

    // Late deprecate and late forget also fail with MEMORY_NOT_FOUND
    await expect(
      app.memory.update({
        kind: 'deprecate',
        memoryId: secretNote.memoryId,
        expectedRevision: 1,
      })
    ).rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });

    await expect(
      app.memory.forget({
        memoryId: secretNote.memoryId,
        expectedRevision: 1,
      })
    ).rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });

    expect(await app.memory.read(secretNote.memoryId)).toBeUndefined();
    expect((await app.memory.query({ status: 'all' })).total).toBe(0);

    // Physical file must not contain any of the forgotten note's text
    const rawDisk = readFileSync(memoryPath, 'utf8');
    expect(rawDisk).not.toContain('Sensitive Token Location');
    expect(rawDisk).not.toContain('UniqueForgetMarkerSummary');
    expect(rawDisk).not.toContain('UniqueForgetMarkerBody');
    expect(rawDisk).not.toContain('UniqueForgetAlias');
    expect(rawDisk).not.toContain('UniqueForgetApplicability');
    expect(rawDisk).not.toContain('UniqueForgetEvidence');
    expect(rawDisk).not.toContain(secretNote.memoryId);
  });

  it('M51-05: handles deprecate/reactivate lifecycle, default active query filtering, and invalid transitions', async () => {
    const { dataDir, workspace } = createIsolatedPaths('mb-m51-05-');
    const app = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(app);

    const created = await app.memory.create({
      title: 'Old Lint Rule',
      summary: 'Prefer ESLint',
      content: 'Use ESLint for TS linting',
      category: 'rule',
      scope: { kind: 'general' },
      source: 'user_explicit',
    });

    // Reactivating an already active note fails
    await expect(
      app.memory.update({
        kind: 'reactivate',
        memoryId: created.memoryId,
        expectedRevision: 1,
      })
    ).rejects.toMatchObject({ code: 'MEMORY_CONFLICT' });

    // Deprecate
    const deprecated = await app.memory.update({
      kind: 'deprecate',
      memoryId: created.memoryId,
      expectedRevision: 1,
      reason: 'Switched to Biome',
    });
    expect(deprecated.status).toBe('deprecated');
    expect(deprecated.revision).toBe(2);
    expect(deprecated.deprecatedAt).toBeDefined();
    expect(deprecated.deprecationReason).toBe('Switched to Biome');

    // Default query returns only active
    expect((await app.memory.query()).total).toBe(0);
    expect((await app.memory.query({ status: 'active' })).total).toBe(0);
    expect((await app.memory.query({ status: 'deprecated' })).total).toBe(1);
    expect((await app.memory.query({ status: 'all' })).total).toBe(1);

    // Direct read still sees deprecated note
    const readDeprecated = await app.memory.read(created.memoryId);
    expect(readDeprecated?.status).toBe('deprecated');
    expect(readDeprecated?.deprecationReason).toBe('Switched to Biome');

    // Editing or re-deprecating a deprecated note fails
    await expect(
      app.memory.update({
        kind: 'edit',
        memoryId: created.memoryId,
        expectedRevision: 2,
        patch: { summary: 'Cannot edit while deprecated' },
      })
    ).rejects.toMatchObject({ code: 'MEMORY_CONFLICT' });

    await expect(
      app.memory.update({
        kind: 'deprecate',
        memoryId: created.memoryId,
        expectedRevision: 2,
      })
    ).rejects.toMatchObject({ code: 'MEMORY_CONFLICT' });

    // Reactivate restores active status and clears deprecation fields
    const reactivated = await app.memory.update({
      kind: 'reactivate',
      memoryId: created.memoryId,
      expectedRevision: 2,
    });
    expect(reactivated.status).toBe('active');
    expect(reactivated.revision).toBe(3);
    expect(reactivated.deprecatedAt).toBeUndefined();
    expect(reactivated.deprecationReason).toBeUndefined();
    expect(reactivated.content).toBe(created.content);
    expect((await app.memory.query()).total).toBe(1);
  });

  it('M51-06: enforces source/authority boundary so observed cannot spoof user_explicit or touch user_explicit notes', async () => {
    const { dataDir, workspace } = createIsolatedPaths('mb-m51-06-');
    const app = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(app);

    // Low-authority observed caller cannot elevate via source: 'user_explicit'
    await expect(
      app.memory.create(
        {
          title: 'Spoofed Explicit',
          summary: 'Attempted elevation',
          content: 'Should fail',
          category: 'rule',
          scope: { kind: 'general' },
          source: 'user_explicit',
        },
        { authority: 'observed' }
      )
    ).rejects.toMatchObject({ code: 'MEMORY_AUTHORITY_FORBIDDEN' });

    const userNote = await app.memory.create({
      title: 'Explicit User Boundary',
      summary: 'Never deploy without tests',
      content: 'Always run full suite before tagging',
      category: 'rule',
      scope: { kind: 'general' },
      source: 'user_explicit',
    });

    const observedNote = await app.memory.create(
      {
        title: 'Observed Pattern',
        summary: 'User prefers compact diffs',
        content: 'Observed in session 42',
        category: 'preference',
        scope: { kind: 'general' },
        source: 'observed',
        evidence: [{ kind: 'work_result', refId: 'exec-42' }],
      },
      { authority: 'observed' }
    );

    // Observed caller cannot edit, downgrade, deprecate, reactivate, or forget user_explicit note
    await expect(
      app.memory.update(
        {
          kind: 'edit',
          memoryId: userNote.memoryId,
          expectedRevision: 1,
          patch: { summary: 'Overwritten by observed' },
        },
        { authority: 'observed' }
      )
    ).rejects.toMatchObject({ code: 'MEMORY_AUTHORITY_FORBIDDEN' });

    await expect(
      app.memory.update(
        {
          kind: 'edit',
          memoryId: userNote.memoryId,
          expectedRevision: 1,
          patch: { source: 'observed' },
        },
        { authority: 'observed' }
      )
    ).rejects.toMatchObject({ code: 'MEMORY_AUTHORITY_FORBIDDEN' });

    await expect(
      app.memory.update(
        {
          kind: 'deprecate',
          memoryId: userNote.memoryId,
          expectedRevision: 1,
          reason: 'Bypass attempt',
        },
        { authority: 'observed' }
      )
    ).rejects.toMatchObject({ code: 'MEMORY_AUTHORITY_FORBIDDEN' });

    await expect(
      app.memory.forget(
        { memoryId: userNote.memoryId, expectedRevision: 1 },
        { authority: 'observed' }
      )
    ).rejects.toMatchObject({ code: 'MEMORY_AUTHORITY_FORBIDDEN' });

    // Observed caller cannot promote an observed note to user_explicit
    await expect(
      app.memory.update(
        {
          kind: 'edit',
          memoryId: observedNote.memoryId,
          expectedRevision: 1,
          patch: { source: 'user_explicit' },
        },
        { authority: 'observed' }
      )
    ).rejects.toMatchObject({ code: 'MEMORY_AUTHORITY_FORBIDDEN' });

    // Observed caller CAN edit/deprecate/reactivate its own observed note
    const obsEdited = await app.memory.update(
      {
        kind: 'edit',
        memoryId: observedNote.memoryId,
        expectedRevision: 1,
        patch: { summary: 'Updated observed summary' },
      },
      { authority: 'observed' }
    );
    expect(obsEdited.revision).toBe(2);

    // Host user can manage BOTH user_explicit and observed notes (including deprecation + reactivation check)
    const userDeprecated = await app.memory.update({
      kind: 'deprecate',
      memoryId: userNote.memoryId,
      expectedRevision: 1,
    });
    expect(userDeprecated.status).toBe('deprecated');

    // Even while deprecated, observed authority cannot reactivate a user_explicit note
    await expect(
      app.memory.update(
        {
          kind: 'reactivate',
          memoryId: userNote.memoryId,
          expectedRevision: 2,
        },
        { authority: 'observed' }
      )
    ).rejects.toMatchObject({ code: 'MEMORY_AUTHORITY_FORBIDDEN' });

    const obsPromoted = await app.memory.update({
      kind: 'edit',
      memoryId: observedNote.memoryId,
      expectedRevision: 2,
      patch: { source: 'user_explicit' },
    });
    expect(obsPromoted.source).toBe('user_explicit');

    // Verify MemoryStore internal method rejects invalid authority
    const rawStore = MemoryStore.openOrCreate(dataDir, { enabled: true });
    await expect(
      rawStore.createWithAuthority('invalid' as 'observed', {
        title: 'x',
        summary: 'x',
        content: 'x',
        category: 'rule',
        scope: { kind: 'general' },
        source: 'observed',
      })
    ).rejects.toMatchObject({ code: 'MEMORY_INVALID_INPUT' });
    await rawStore.close();
  });

  it('M51-07: allows identical titles across topics/general and supports deterministic pagination & filters', async () => {
    const { dataDir, workspace } = createIsolatedPaths('mb-m51-07-');
    const app = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(app);

    const nGen = await app.memory.create({
      title: 'Deploy Checklist',
      summary: 'General deploy rule',
      content: 'General body',
      category: 'rule',
      scope: { kind: 'general' },
      source: 'user_explicit',
    });
    const nAlpha1 = await app.memory.create({
      title: 'Deploy Checklist',
      summary: 'Alpha deploy rule 1',
      content: 'Alpha 1 body',
      category: 'rule',
      scope: { kind: 'topic', topic: 'alpha' },
      source: 'user_explicit',
    });
    const nAlpha2 = await app.memory.create({
      title: 'Deploy Checklist',
      summary: 'Alpha deploy decision 2',
      content: 'Alpha 2 body',
      category: 'decision',
      scope: { kind: 'topic', topic: 'alpha' },
      source: 'observed',
    });
    const nBeta = await app.memory.create({
      title: 'Deploy Checklist',
      summary: 'Beta deploy rule',
      content: 'Beta body',
      category: 'rule',
      scope: { kind: 'topic', topic: 'beta' },
      source: 'user_explicit',
    });

    expect(new Set([nGen.memoryId, nAlpha1.memoryId, nAlpha2.memoryId, nBeta.memoryId]).size).toBe(
      4
    );

    const alphaOnly = await app.memory.query({ topic: 'alpha' });
    expect(alphaOnly.total).toBe(2);
    expect(alphaOnly.items.map((i) => i.memoryId).sort()).toEqual(
      [nAlpha1.memoryId, nAlpha2.memoryId].sort()
    );

    const alphaRules = await app.memory.query({
      scopeKind: 'topic',
      topic: 'alpha',
      category: 'rule',
    });
    expect(alphaRules.total).toBe(1);
    expect(alphaRules.items[0]?.memoryId).toBe(nAlpha1.memoryId);

    const generalOnly = await app.memory.query({ scopeKind: 'general' });
    expect(generalOnly.total).toBe(1);
    expect(generalOnly.items[0]?.memoryId).toBe(nGen.memoryId);

    // Deterministic pagination
    const p1 = await app.memory.query({ limit: 2, offset: 0 });
    const p2 = await app.memory.query({ limit: 2, offset: 2 });
    expect(p1.total).toBe(4);
    expect(p1.hasMore).toBe(true);
    expect(p2.hasMore).toBe(false);
    expect([...p1.items, ...p2.items].map((i) => i.memoryId).sort()).toEqual(
      [nGen.memoryId, nAlpha1.memoryId, nAlpha2.memoryId, nBeta.memoryId].sort()
    );
  });

  it('M51-08: preserves disk and in-memory state on persist failure (WRITE_FAILED) and recovers cleanly', async () => {
    const { dataDir, workspace, memoryPath } = createIsolatedPaths('mb-m51-08-');
    const app = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(app);

    const first = await app.memory.create({
      title: 'Stable Note',
      summary: 'Before write error',
      content: 'Original durable body',
      category: 'decision',
      scope: { kind: 'general' },
      source: 'user_explicit',
    });
    const diskBeforeFailure = readFileSync(memoryPath, 'utf8');

    const origPersist = MemoryStore.prototype.persistStoreFile;
    let failNext = true;
    vi.spyOn(MemoryStore.prototype, 'persistStoreFile').mockImplementation(function (
      this: MemoryStore,
      targetPath,
      data
    ) {
      if (failNext) {
        failNext = false;
        throw new SecretaryError('WRITE_FAILED', 'Simulated memory.json write failure');
      }
      origPersist.call(this, targetPath, data);
    });

    await expect(
      app.memory.update({
        kind: 'edit',
        memoryId: first.memoryId,
        expectedRevision: 1,
        patch: { content: 'Uncommitted dirty body' },
      })
    ).rejects.toMatchObject({ code: 'WRITE_FAILED' });

    // Disk and memory must remain completely unpolluted
    expect(readFileSync(memoryPath, 'utf8')).toBe(diskBeforeFailure);
    const statusAfterFail = await app.memory.status();
    expect(statusAfterFail.storeVersion).toBe(1);
    const readAfterFail = await app.memory.read(first.memoryId);
    expect(readAfterFail?.revision).toBe(1);
    expect(readAfterFail?.content).toBe('Original durable body');

    // Subsequent writes succeed normally
    const recoveredEdit = await app.memory.update({
      kind: 'edit',
      memoryId: first.memoryId,
      expectedRevision: 1,
      patch: { content: 'Committed after recovery' },
    });
    expect(recoveredEdit.revision).toBe(2);
    expect(recoveredEdit.storeVersion).toBe(2);
  });

  it('M51-09: isolates corrupt, schema-invalid, unsupported-version, and directory-backed memory.json without blocking M4', async () => {
    const cases: Array<{
      name: string;
      prepare: (memoryPath: string) => string | undefined;
      expectedCause: 'STORE_CORRUPT' | 'VERSION_UNSUPPORTED' | 'LOAD_FAILED';
    }> = [
      {
        name: 'corrupt JSON',
        prepare: (p) => {
          const raw = '{"formatVersion":1, broken';
          writeFileSync(p, raw, 'utf8');
          return raw;
        },
        expectedCause: 'STORE_CORRUPT',
      },
      {
        name: 'unsupported formatVersion',
        prepare: (p) => {
          const raw = JSON.stringify({
            formatVersion: 99,
            storeVersion: 1,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            notes: [],
          });
          writeFileSync(p, raw, 'utf8');
          return raw;
        },
        expectedCause: 'VERSION_UNSUPPORTED',
      },
      {
        name: 'schema corrupt duplicate ID',
        prepare: (p) => {
          const now = new Date().toISOString();
          const note = {
            memoryId: 'mem-dup',
            revision: 1,
            status: 'active',
            title: 'T',
            summary: 'S',
            content: 'C',
            category: 'rule',
            scope: { kind: 'general' },
            aliases: [],
            source: 'user_explicit',
            evidence: [],
            createdAt: now,
            updatedAt: now,
          };
          const raw = JSON.stringify({
            formatVersion: 1,
            storeVersion: 2,
            createdAt: now,
            updatedAt: now,
            notes: [note, note],
          });
          writeFileSync(p, raw, 'utf8');
          return raw;
        },
        expectedCause: 'STORE_CORRUPT',
      },
      {
        name: 'unreadable directory at memory.json',
        prepare: (p) => {
          mkdirSync(p, { recursive: true });
          return undefined;
        },
        expectedCause: 'LOAD_FAILED',
      },
    ];

    for (const c of cases) {
      const { dataDir, workspace, memoryPath } = createIsolatedPaths('mb-m51-09-');
      const appInit = await createSecretaryApp({
        dataDir,
        project: { projectId: 'proj-m51', workspace },
        magpie: DUMMY_MAGPIE,
        workerProfiles: makeProfiles(),
      });
      await appInit.close();

      const expectedPreserved = c.prepare(memoryPath);

      const app = await openSecretaryApp({
        dataDir,
        project: { projectId: 'proj-m51', workspace },
        magpie: DUMMY_MAGPIE,
        workerProfiles: makeProfiles(),
        memory: true,
      });
      apps.push(app);

      const st = await app.memory.status();
      expect(st.enabled, c.name).toBe(true);
      expect(st.available, c.name).toBe(false);
      expect(st.unavailableReasonCode, c.name).toBe('MEMORY_UNAVAILABLE');
      expect(st.unavailableCause, c.name).toBe(c.expectedCause);

      await expect(app.memory.query()).rejects.toMatchObject({ code: 'MEMORY_UNAVAILABLE' });
      await expect(app.memory.read('mem-any')).rejects.toMatchObject({
        code: 'MEMORY_UNAVAILABLE',
      });
      await expect(
        app.memory.create({
          title: 'x',
          summary: 'x',
          content: 'x',
          category: 'rule',
          scope: { kind: 'general' },
          source: 'user_explicit',
        })
      ).rejects.toMatchObject({ code: 'MEMORY_UNAVAILABLE' });

      // Corrupt file preserved intact
      if (expectedPreserved !== undefined) {
        expect(readFileSync(memoryPath, 'utf8')).toBe(expectedPreserved);
      }

      // M4 operations remain unblocked
      const overview = await app.getWorkOverview();
      expect(overview.projectId).toBe('proj-m51');

      await app.close();
    }
  });

  it('M51-09a: rejects invalid UTF-8 bytes in memory.json via corrupt isolation while allowing valid U+FFFD, Chinese, and emoji', async () => {
    // 1. Corrupt UTF-8 bytes inside title JSON string
    const badEnv = createIsolatedPaths('mb-m51-09a-bad-');
    const appInit = await createSecretaryApp({
      dataDir: badEnv.dataDir,
      project: { projectId: 'proj-m51', workspace: badEnv.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(appInit);
    const created = await appInit.memory.create({
      title: 'SAFE_TITLE_MARKER',
      summary: 'Valid summary',
      content: 'Valid content',
      category: 'rule',
      scope: { kind: 'general' },
      source: 'user_explicit',
    });
    await appInit.close();

    const originalBytes = readFileSync(badEnv.memoryPath);
    const marker = Buffer.from('SAFE_TITLE_MARKER', 'utf8');
    const markerIdx = originalBytes.indexOf(marker);
    expect(markerIdx).toBeGreaterThan(0);

    const invalidUtf8 = Buffer.from([0x80, 0xff, 0xc3, 0x28]);
    const corruptedBytes = Buffer.concat([
      originalBytes.subarray(0, markerIdx),
      invalidUtf8,
      originalBytes.subarray(markerIdx + marker.length),
    ]);
    writeFileSync(badEnv.memoryPath, corruptedBytes);

    const reopenedBad = await openSecretaryApp({
      dataDir: badEnv.dataDir,
      project: { projectId: 'proj-m51', workspace: badEnv.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(reopenedBad);

    const badStatus = await reopenedBad.memory.status();
    expect(badStatus.enabled).toBe(true);
    expect(badStatus.available).toBe(false);
    expect(badStatus.unavailableReasonCode).toBe('MEMORY_UNAVAILABLE');
    expect(badStatus.unavailableCause).toBe('STORE_CORRUPT');

    await expect(reopenedBad.memory.read(created.memoryId)).rejects.toMatchObject({
      code: 'MEMORY_UNAVAILABLE',
    });
    await expect(reopenedBad.memory.query()).rejects.toMatchObject({
      code: 'MEMORY_UNAVAILABLE',
    });
    await expect(
      reopenedBad.memory.create({
        title: 'Should fail',
        summary: 'Should fail',
        content: 'Should fail',
        category: 'rule',
        scope: { kind: 'general' },
        source: 'user_explicit',
      })
    ).rejects.toMatchObject({ code: 'MEMORY_UNAVAILABLE' });
    await expect(
      reopenedBad.memory.update({
        kind: 'edit',
        memoryId: created.memoryId,
        expectedRevision: 1,
        patch: { summary: 'Should fail' },
      })
    ).rejects.toMatchObject({ code: 'MEMORY_UNAVAILABLE' });
    await expect(
      reopenedBad.memory.forget({ memoryId: created.memoryId, expectedRevision: 1 })
    ).rejects.toMatchObject({ code: 'MEMORY_UNAVAILABLE' });

    // Original invalid bytes must remain intact on disk and M4 must remain unblocked
    expect(readFileSync(badEnv.memoryPath).equals(corruptedBytes)).toBe(true);
    expect((await reopenedBad.getWorkOverview()).projectId).toBe('proj-m51');
    await reopenedBad.close();

    // 2. Positive control: valid UTF-8 U+FFFD (EF BF BD), Chinese, and astral emoji work normally
    const goodEnv = createIsolatedPaths('mb-m51-09a-good-');
    const appGood = await createSecretaryApp({
      dataDir: goodEnv.dataDir,
      project: { projectId: 'proj-m51', workspace: goodEnv.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(appGood);

    const goodTitle = '合法替换符\uFFFD与中文🚀𠮷';
    const goodNote = await appGood.memory.create({
      title: goodTitle,
      summary: '包含合法\uFFFD和中文',
      content: '正文包含合法替换符 \uFFFD 以及中文与 emoji 🚀𠮷',
      category: 'preference',
      scope: { kind: 'general' },
      source: 'user_explicit',
    });
    await appGood.close();

    // Confirm raw file actually holds valid UTF-8 EF BF BD for U+FFFD
    expect(readFileSync(goodEnv.memoryPath).includes(Buffer.from([0xef, 0xbf, 0xbd]))).toBe(true);

    const reopenedGood = await openSecretaryApp({
      dataDir: goodEnv.dataDir,
      project: { projectId: 'proj-m51', workspace: goodEnv.workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(reopenedGood);

    expect((await reopenedGood.memory.status()).available).toBe(true);
    const loadedGood = await reopenedGood.memory.read(goodNote.memoryId);
    expect(loadedGood?.title).toBe(goodTitle);
    expect(loadedGood?.content).toBe('正文包含合法替换符 \uFFFD 以及中文与 emoji 🚀𠮷');

    const secondGood = await reopenedGood.memory.create({
      title: '后续正常写入',
      summary: '正常中文摘要',
      content: '正常内容 🚀',
      category: 'rule',
      scope: { kind: 'general' },
      source: 'user_explicit',
    });
    expect(secondGood.revision).toBe(1);
    await reopenedGood.close();
  });

  it('M51-10: stops new memory calls on close, drains accepted writes before lock release, handles init rollback, and blocks closed instance after reopen', async () => {
    const { dataDir, workspace, memoryPath } = createIsolatedPaths('mb-m51-10-');
    const app1 = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(app1);

    // Queue multiple writes and call close() immediately before awaiting them
    const p1 = app1.memory.create({
      title: 'Drained Note 1',
      summary: 'First',
      content: 'Body 1',
      category: 'rule',
      scope: { kind: 'general' },
      source: 'user_explicit',
    });
    const p2 = app1.memory.create({
      title: 'Drained Note 2',
      summary: 'Second',
      content: 'Body 2',
      category: 'decision',
      scope: { kind: 'general' },
      source: 'user_explicit',
    });

    const closePromise = app1.close();

    // New requests after close() starts must reject immediately with SECRETARY_CLOSED
    await expect(app1.memory.status()).rejects.toMatchObject({ code: 'SECRETARY_CLOSED' });
    await expect(
      app1.memory.create({
        title: 'Rejected After Close Start',
        summary: 'Nope',
        content: 'Nope',
        category: 'rule',
        scope: { kind: 'general' },
        source: 'user_explicit',
      })
    ).rejects.toMatchObject({ code: 'SECRETARY_CLOSED' });

    const [created1, created2] = await Promise.all([p1, p2]);
    await closePromise;

    expect(existsSync(memoryPath)).toBe(true);

    // Reopen with wrong projectId (init rollback test): lock must still be released cleanly
    await expect(
      openSecretaryApp({
        dataDir,
        project: { projectId: 'proj-wrong', workspace },
        magpie: DUMMY_MAGPIE,
        workerProfiles: makeProfiles(),
        memory: true,
      })
    ).rejects.toMatchObject({ code: 'PROJECT_MISMATCH' });

    // Reopen with right projectId sees both drained notes
    const app2 = await openSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(app2);
    const list = await app2.memory.query();
    expect(list.total).toBe(2);
    expect(list.items.map((i) => i.memoryId).sort()).toEqual(
      [created1.memoryId, created2.memoryId].sort()
    );

    // Old closed app1 cannot write even after app2 reopened
    await expect(
      app1.memory.update({
        kind: 'edit',
        memoryId: created1.memoryId,
        expectedRevision: 1,
        patch: { summary: 'Zombie write' },
      })
    ).rejects.toMatchObject({ code: 'SECRETARY_CLOSED' });
    await expect(
      app1.memory.forget({ memoryId: created1.memoryId, expectedRevision: 1 })
    ).rejects.toMatchObject({ code: 'SECRETARY_CLOSED' });
  });

  it('M51-11: defaults memory to disabled without creating or reading memory.json and rejects invalid memory configs', async () => {
    const { dataDir, workspace, memoryPath } = createIsolatedPaths('mb-m51-11-');

    const appDefault = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
    });
    apps.push(appDefault);

    expect(existsSync(memoryPath)).toBe(false);
    expect(await appDefault.memory.status()).toEqual({
      enabled: false,
      available: false,
      storeFormatVersion: 1,
      storeExists: false,
      storeVersion: 0,
      noteCount: 0,
      activeCount: 0,
      deprecatedCount: 0,
      unavailableReasonCode: 'MEMORY_DISABLED',
      unavailableReason: 'Personal memory is disabled.',
    });
    await expect(appDefault.memory.query()).rejects.toMatchObject({ code: 'MEMORY_DISABLED' });
    await expect(appDefault.memory.read('mem-1')).rejects.toMatchObject({
      code: 'MEMORY_DISABLED',
    });
    await expect(
      appDefault.memory.create({
        title: 't',
        summary: 's',
        content: 'c',
        category: 'rule',
        scope: { kind: 'general' },
        source: 'user_explicit',
      })
    ).rejects.toMatchObject({ code: 'MEMORY_DISABLED' });
    await expect(
      appDefault.memory.update({
        kind: 'deprecate',
        memoryId: 'mem-1',
        expectedRevision: 1,
      })
    ).rejects.toMatchObject({ code: 'MEMORY_DISABLED' });
    await expect(
      appDefault.memory.forget({ memoryId: 'mem-1', expectedRevision: 1 })
    ).rejects.toMatchObject({ code: 'MEMORY_DISABLED' });
    expect(existsSync(memoryPath)).toBe(false);
    await appDefault.close();

    // Even if a corrupt memory.json is placed in dataDir, memory: false must ignore it completely
    writeFileSync(memoryPath, '{corrupt-ignored', 'utf8');
    const appDisabled = await openSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: { enabled: false },
    });
    apps.push(appDisabled);
    expect((await appDisabled.memory.status()).unavailableReasonCode).toBe('MEMORY_DISABLED');
    expect(readFileSync(memoryPath, 'utf8')).toBe('{corrupt-ignored');
    await appDisabled.close();

    // Invalid memory option configs rejected
    for (const badMem of ['true', 1, { enabled: 'yes' }, { unknownKey: true }]) {
      await expect(
        openSecretaryApp({
          dataDir,
          project: { projectId: 'proj-m51', workspace },
          magpie: DUMMY_MAGPIE,
          workerProfiles: makeProfiles(),
          memory: badMem as unknown as boolean,
        })
      ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    }
  });

  it('M51-12: clones inputs before async queue and returns deeply frozen leak-proof snapshots', async () => {
    const { dataDir, workspace } = createIsolatedPaths('mb-m51-12-');
    const app = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(app);

    const aliases = ['alpha', 'beta'];
    const evidence = [{ kind: 'user_input' as const, refId: 'ref-1', label: 'orig-label' }];
    const scope = { kind: 'topic' as const, topic: 'proj-x' };
    const input = {
      title: 'Immutability Check',
      summary: 'Original Summary',
      content: 'Original Content',
      category: 'rule' as const,
      scope,
      source: 'user_explicit' as const,
      aliases,
      evidence,
    };

    const createPromise = app.memory.create(input);
    // Mutate caller objects synchronously after calling create() before await
    input.title = 'MUTATED_TITLE';
    aliases.push('MUTATED_ALIAS');
    const firstEvidence = evidence[0];
    if (firstEvidence) {
      firstEvidence.refId = 'MUTATED_REF';
    }
    (scope as { topic: string }).topic = 'MUTATED_TOPIC';

    const created = await createPromise;
    expect(created.title).toBe('Immutability Check');
    expect(created.aliases).toEqual(['alpha', 'beta']);
    expect(created.evidence).toEqual([{ kind: 'user_input', refId: 'ref-1', label: 'orig-label' }]);
    expect(created.scope).toEqual({ kind: 'topic', topic: 'proj-x' });

    // Returned snapshot must be deeply frozen
    expect(Object.isFrozen(created)).toBe(true);
    expect(Object.isFrozen(created.aliases)).toBe(true);
    expect(Object.isFrozen(created.evidence)).toBe(true);
    expect(Object.isFrozen(created.evidence[0])).toBe(true);
    expect(Object.isFrozen(created.scope)).toBe(true);
    expect(() => {
      (created as unknown as { title: string }).title = 'tamper';
    }).toThrow(TypeError);
    expect(() => {
      (created.aliases as string[]).push('tamper');
    }).toThrow(TypeError);

    const patchObj = { summary: 'Clean Update' };
    const updatePromise = app.memory.update({
      kind: 'edit',
      memoryId: created.memoryId,
      expectedRevision: 1,
      patch: patchObj,
    });
    patchObj.summary = 'MUTATED_PATCH';
    const updated = await updatePromise;
    expect(updated.summary).toBe('Clean Update');

    const queried = await app.memory.query();
    expect(Object.isFrozen(queried)).toBe(true);
    expect(Object.isFrozen(queried.items)).toBe(true);
    expect(Object.isFrozen(queried.items[0])).toBe(true);

    const readRes = await app.memory.read(created.memoryId);
    expect(Object.isFrozen(readRes)).toBe(true);
    expect(Object.isFrozen(readRes?.segment)).toBe(true);

    const statusRes = await app.memory.status();
    expect(Object.isFrozen(statusRes)).toBe(true);

    const forgetRes = await app.memory.forget({
      memoryId: created.memoryId,
      expectedRevision: 2,
    });
    expect(Object.isFrozen(forgetRes)).toBe(true);
  });

  it('validates empty/extreme bounds, forged fields, illegal combinations, Unicode segmentation, and JSON format variants', async () => {
    const { dataDir, workspace, memoryPath } = createIsolatedPaths('mb-m51-edge-');
    const app = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(app);

    // Reject forged identity/version/timestamp fields on create
    for (const forged of [
      { memoryId: 'mem-custom' },
      { id: 'mem-custom' },
      { revision: 99 },
      { storeVersion: 99 },
      { createdAt: '2020-01-01T00:00:00.000Z' },
      { updatedAt: '2020-01-01T00:00:00.000Z' },
      { status: 'deprecated' },
    ]) {
      await expect(
        app.memory.create({
          title: 't',
          summary: 's',
          content: 'c',
          category: 'rule',
          scope: { kind: 'general' },
          source: 'user_explicit',
          ...forged,
        } as Parameters<typeof app.memory.create>[0])
      ).rejects.toMatchObject({ code: 'MEMORY_INVALID_INPUT' });
    }

    // Reject empty, whitespace, NUL, oversized, and illegal scope combinations
    await expect(
      app.memory.create({
        title: '   ',
        summary: 's',
        content: 'c',
        category: 'rule',
        scope: { kind: 'general' },
        source: 'user_explicit',
      })
    ).rejects.toMatchObject({ code: 'MEMORY_INVALID_INPUT' });

    await expect(
      app.memory.create({
        title: 't',
        summary: 's',
        content: 'hello\0world',
        category: 'rule',
        scope: { kind: 'general' },
        source: 'user_explicit',
      })
    ).rejects.toMatchObject({ code: 'MEMORY_INVALID_INPUT' });

    await expect(
      app.memory.create({
        title: 'a'.repeat(MAX_MEMORY_TITLE_CODE_POINTS + 1),
        summary: 's',
        content: 'c',
        category: 'rule',
        scope: { kind: 'general' },
        source: 'user_explicit',
      })
    ).rejects.toMatchObject({ code: 'MEMORY_INVALID_INPUT' });

    await expect(
      app.memory.create({
        title: 't',
        summary: 'a'.repeat(MAX_MEMORY_SUMMARY_CODE_POINTS + 1),
        content: 'c',
        category: 'rule',
        scope: { kind: 'general' },
        source: 'user_explicit',
      })
    ).rejects.toMatchObject({ code: 'MEMORY_INVALID_INPUT' });

    await expect(
      app.memory.create({
        title: 't',
        summary: 's',
        content: 'a'.repeat(MAX_MEMORY_CONTENT_CODE_POINTS + 1),
        category: 'rule',
        scope: { kind: 'general' },
        source: 'user_explicit',
      })
    ).rejects.toMatchObject({ code: 'MEMORY_INVALID_INPUT' });

    await expect(
      app.memory.create({
        title: 't',
        summary: 's',
        content: 'c',
        category: 'rule',
        scope: { kind: 'general', topic: 'illegal' } as unknown as { kind: 'general' },
        source: 'user_explicit',
      })
    ).rejects.toMatchObject({ code: 'MEMORY_INVALID_INPUT' });

    await expect(
      app.memory.create({
        title: 't',
        summary: 's',
        content: 'c',
        category: 'rule',
        scope: { kind: 'topic', topic: 'a'.repeat(MAX_MEMORY_TOPIC_CODE_POINTS + 1) },
        source: 'user_explicit',
      })
    ).rejects.toMatchObject({ code: 'MEMORY_INVALID_INPUT' });

    await expect(
      app.memory.create({
        title: 't',
        summary: 's',
        content: 'c',
        category: 'rule',
        scope: { kind: 'general' },
        source: 'user_explicit',
        aliases: Array.from({ length: MAX_MEMORY_ALIASES + 1 }, (_, i) => `a${i}`),
      })
    ).rejects.toMatchObject({ code: 'MEMORY_INVALID_INPUT' });

    await expect(
      app.memory.create({
        title: 't',
        summary: 's',
        content: 'c',
        category: 'rule',
        scope: { kind: 'general' },
        source: 'user_explicit',
        aliases: ['x'.repeat(MAX_MEMORY_ALIAS_CODE_POINTS + 1)],
      })
    ).rejects.toMatchObject({ code: 'MEMORY_INVALID_INPUT' });

    await expect(
      app.memory.create({
        title: 't',
        summary: 's',
        content: 'c',
        category: 'rule',
        scope: { kind: 'general' },
        source: 'user_explicit',
        evidence: Array.from({ length: MAX_MEMORY_EVIDENCE_REFS + 1 }, (_, i) => ({
          kind: 'user_input' as const,
          refId: `r-${i}`,
        })),
      })
    ).rejects.toMatchObject({ code: 'MEMORY_INVALID_INPUT' });

    // Create astral-plane Unicode + CRLF Markdown note at exact max title length
    const astralChunk = '🚀𠮷👨‍👩‍👧‍👦中e\u0301';
    const unicodeContent = `${astralChunk.repeat(12)}\r\n## Heading\r\n  indented\n`;
    const maxTitle = '𠮷'.repeat(MAX_MEMORY_TITLE_CODE_POINTS); // 200 code points = 400 UTF-16 units!
    const created = await app.memory.create({
      title: maxTitle,
      summary: 'Unicode & CRLF summary 🚀',
      content: unicodeContent,
      category: 'experience',
      scope: { kind: 'topic', topic: 'unicode-🚀' },
      source: 'user_explicit',
    });
    expect(created.title).toBe(maxTitle);
    expect(created.content).toBe(unicodeContent);

    // Reject illegal update combinations (empty patch, deprecate+patch, reactivate+reason)
    await expect(
      app.memory.update({
        kind: 'edit',
        memoryId: created.memoryId,
        expectedRevision: 1,
        patch: {},
      })
    ).rejects.toMatchObject({ code: 'MEMORY_INVALID_INPUT' });

    await expect(
      app.memory.update({
        kind: 'deprecate',
        memoryId: created.memoryId,
        expectedRevision: 1,
        patch: { summary: 'illegal' },
      } as unknown as Parameters<typeof app.memory.update>[0])
    ).rejects.toMatchObject({ code: 'MEMORY_INVALID_INPUT' });

    await expect(
      app.memory.update({
        kind: 'reactivate',
        memoryId: created.memoryId,
        expectedRevision: 1,
        reason: 'illegal',
      } as unknown as Parameters<typeof app.memory.update>[0])
    ).rejects.toMatchObject({ code: 'MEMORY_INVALID_INPUT' });

    // Invalid query & read bounds
    await expect(app.memory.query({ limit: 0 })).rejects.toMatchObject({
      code: 'MEMORY_INVALID_INPUT',
    });
    await expect(app.memory.query({ limit: MAX_MEMORY_QUERY_LIMIT + 1 })).rejects.toMatchObject({
      code: 'MEMORY_INVALID_INPUT',
    });
    await expect(app.memory.query({ offset: -1 })).rejects.toMatchObject({
      code: 'MEMORY_INVALID_INPUT',
    });
    await expect(app.memory.query({ scopeKind: 'general', topic: 'abc' })).rejects.toMatchObject({
      code: 'MEMORY_INVALID_INPUT',
    });

    // Segmented Unicode read across surrogate pairs
    const segments: string[] = [];
    let offset = 0;
    while (true) {
      const seg = await app.memory.read(created.memoryId, {
        expectedRevision: 1,
        offset,
        limit: 7,
      });
      expect(seg).toBeDefined();
      if (!seg) break;
      expect(hasUnpairedSurrogate(seg.content)).toBe(false);
      segments.push(seg.content);
      if (!seg.segment.hasMore || seg.segment.nextOffset === undefined) {
        break;
      }
      offset = seg.segment.nextOffset;
    }
    expect(segments.join('')).toBe(unicodeContent);

    // Offset beyond end returns empty segment safely
    const pastEnd = await app.memory.read(created.memoryId, { offset: 99999, limit: 10 });
    expect(pastEnd?.content).toBe('');
    expect(pastEnd?.segment.hasMore).toBe(false);

    // Edit increments revision -> old expectedRevision on read fails with MEMORY_CONFLICT
    await app.memory.update({
      kind: 'edit',
      memoryId: created.memoryId,
      expectedRevision: 1,
      patch: { summary: 'Updated 🚀' },
    });
    await expect(
      app.memory.read(created.memoryId, { expectedRevision: 1, offset: 0, limit: 5 })
    ).rejects.toMatchObject({ code: 'MEMORY_CONFLICT' });

    await app.close();

    // Format variant on disk: compact JSON with reordered keys reloads identically
    const parsedDisk = JSON.parse(readFileSync(memoryPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(
      memoryPath,
      JSON.stringify({
        notes: parsedDisk.notes,
        updatedAt: parsedDisk.updatedAt,
        createdAt: parsedDisk.createdAt,
        storeVersion: parsedDisk.storeVersion,
        formatVersion: parsedDisk.formatVersion,
      }),
      'utf8'
    );

    const reopened = await openSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(reopened);
    const reloaded = await reopened.memory.read(created.memoryId);
    expect(reloaded?.content).toBe(unicodeContent);
    expect(reloaded?.revision).toBe(2);
  });

  it('allows creating beyond 1000 notes, reopening valid >1000-note stores, and still rejecting genuinely corrupt records in large stores', async () => {
    const { dataDir, workspace, memoryPath } = createIsolatedPaths('mb-m51-scale-');
    const appInit = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
    });
    await appInit.close();

    const now = new Date().toISOString();
    const buildSyntheticNotes = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        memoryId: `mem-syn-${i}`,
        revision: 1,
        status: 'active',
        title: 't',
        summary: 's',
        content: 'c',
        category: 'rule',
        scope: { kind: 'general' },
        aliases: [],
        source: 'user_explicit',
        evidence: [],
        createdAt: now,
        updatedAt: now,
      }));

    // 1. Seed a valid 1000-note store in one shot, create #1001 via public API, reopen and read back by ID
    writeFileSync(
      memoryPath,
      JSON.stringify({
        formatVersion: 1,
        storeVersion: 1000,
        createdAt: now,
        updatedAt: now,
        notes: buildSyntheticNotes(1000),
      }),
      'utf8'
    );

    const app1000 = await openSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(app1000);
    expect((await app1000.memory.status()).noteCount).toBe(1000);

    const created1001 = await app1000.memory.create({
      title: 'Note 1001',
      summary: 'Beyond 1000',
      content: 'Valid note #1001 body',
      category: 'decision',
      scope: { kind: 'topic', topic: 'large-store' },
      source: 'user_explicit',
    });
    expect(created1001.revision).toBe(1);
    expect(created1001.storeVersion).toBe(1001);
    await app1000.close();

    // 2. Reopen valid 1001-note store and read #1001 by ID
    const reopened1001 = await openSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(reopened1001);

    const st1001 = await reopened1001.memory.status();
    expect(st1001.available).toBe(true);
    expect(st1001.noteCount).toBe(1001);
    const read1001 = await reopened1001.memory.read(created1001.memoryId);
    expect(read1001?.content).toBe('Valid note #1001 body');
    await reopened1001.close();

    // 3. Large >1000-note store with a genuinely corrupt record (#1001 invalid category) still rejects without mutating file
    const corruptNotes: Array<Record<string, unknown>> = buildSyntheticNotes(1001);
    const lastEntry = corruptNotes[1000];
    if (lastEntry) {
      lastEntry.category = 'bogus-category';
    }
    const corruptRaw = JSON.stringify({
      formatVersion: 1,
      storeVersion: 1001,
      createdAt: now,
      updatedAt: now,
      notes: corruptNotes,
    });
    writeFileSync(memoryPath, corruptRaw, 'utf8');

    const reopenedCorrupt = await openSecretaryApp({
      dataDir,
      project: { projectId: 'proj-m51', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(reopenedCorrupt);
    const stCorrupt = await reopenedCorrupt.memory.status();
    expect(stCorrupt.available).toBe(false);
    expect(stCorrupt.unavailableReasonCode).toBe('MEMORY_UNAVAILABLE');
    expect(stCorrupt.unavailableCause).toBe('STORE_CORRUPT');
    await expect(reopenedCorrupt.memory.query()).rejects.toMatchObject({
      code: 'MEMORY_UNAVAILABLE',
    });
    expect(readFileSync(memoryPath, 'utf8')).toBe(corruptRaw);
    await reopenedCorrupt.close();
  });
});
