import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createSecretaryApp,
  type MemoryCreateInput,
  type MemoryForgetInput,
  type MemoryNote,
  type MemoryNoteCategory,
  type MemoryNoteSource,
  type MemoryNoteStatus,
  type MemoryScope,
  type MemoryUpdateInput,
  type MemoryWriteAuthority,
  openSecretaryApp,
  type SecretaryApp,
  SecretaryError,
  type SecretaryErrorCode,
  type WorkerProfileRegistry,
} from '../index.js';
import { MemoryStore } from './store.js';

const DUMMY_MAGPIE = {
  baseUrl: 'http://127.0.0.1:1/v1',
  api: 'openai-completions' as const,
  modelId: 'mock-model',
  apiKey: 'dummy-model-test-key',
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

interface RefNote {
  memoryId: string;
  revision: number;
  status: MemoryNoteStatus;
  title: string;
  summary: string;
  content: string;
  category: MemoryNoteCategory;
  scope: MemoryScope;
  applicability?: string;
  aliases: string[];
  source: MemoryNoteSource;
}

class MemoryReferenceModel {
  storeVersion = 0;
  notes = new Map<string, RefNote>();
  closed = false;

  clone(): MemoryReferenceModel {
    const copy = new MemoryReferenceModel();
    copy.storeVersion = this.storeVersion;
    copy.closed = this.closed;
    for (const [id, note] of this.notes.entries()) {
      copy.notes.set(id, {
        ...note,
        scope: note.scope.kind === 'general' ? { kind: 'general' } : { ...note.scope },
        aliases: [...note.aliases],
      });
    }
    return copy;
  }

  applyCreate(
    authority: MemoryWriteAuthority,
    input: MemoryCreateInput,
    assignedId?: string
  ): { ok: true; note: RefNote; storeVersion: number } | { ok: false; code: SecretaryErrorCode } {
    if (this.closed) return { ok: false, code: 'SECRETARY_CLOSED' };
    if (authority === 'observed' && input.source === 'user_explicit') {
      return { ok: false, code: 'MEMORY_AUTHORITY_FORBIDDEN' };
    }
    if (
      input.expectedStoreVersion !== undefined &&
      input.expectedStoreVersion !== this.storeVersion
    ) {
      return { ok: false, code: 'MEMORY_CONFLICT' };
    }
    const id = assignedId ?? `ref-${this.storeVersion + 1}`;
    this.storeVersion += 1;
    const note: RefNote = {
      memoryId: id,
      revision: 1,
      status: 'active',
      title: input.title.trim(),
      summary: input.summary.trim(),
      content: input.content,
      category: input.category,
      scope: input.scope,
      ...(input.applicability !== undefined ? { applicability: input.applicability.trim() } : {}),
      aliases: [...new Set((input.aliases ?? []).map((a) => a.trim()))],
      source: input.source,
    };
    this.notes.set(id, note);
    return { ok: true, note, storeVersion: this.storeVersion };
  }

  applyUpdate(
    authority: MemoryWriteAuthority,
    input: MemoryUpdateInput
  ): { ok: true; note: RefNote; storeVersion: number } | { ok: false; code: SecretaryErrorCode } {
    if (this.closed) return { ok: false, code: 'SECRETARY_CLOSED' };
    if (
      authority === 'observed' &&
      input.kind === 'edit' &&
      input.patch.source === 'user_explicit'
    ) {
      return { ok: false, code: 'MEMORY_AUTHORITY_FORBIDDEN' };
    }
    const existing = this.notes.get(input.memoryId);
    if (!existing) return { ok: false, code: 'MEMORY_NOT_FOUND' };
    if (existing.revision !== input.expectedRevision) {
      return { ok: false, code: 'MEMORY_CONFLICT' };
    }
    if (authority === 'observed' && existing.source === 'user_explicit') {
      return { ok: false, code: 'MEMORY_AUTHORITY_FORBIDDEN' };
    }
    if (input.kind === 'edit') {
      if (existing.status !== 'active') return { ok: false, code: 'MEMORY_CONFLICT' };
      const next: RefNote = {
        ...existing,
        revision: existing.revision + 1,
        title: input.patch.title?.trim() ?? existing.title,
        summary: input.patch.summary?.trim() ?? existing.summary,
        content: input.patch.content ?? existing.content,
        category: input.patch.category ?? existing.category,
        scope: input.patch.scope ?? existing.scope,
        aliases:
          input.patch.aliases === null
            ? []
            : input.patch.aliases !== undefined
              ? [...new Set(input.patch.aliases.map((a) => a.trim()))]
              : [...existing.aliases],
        source: input.patch.source ?? existing.source,
      };
      if (input.patch.applicability === null) {
        delete next.applicability;
      } else if (input.patch.applicability !== undefined) {
        next.applicability = input.patch.applicability.trim();
      }
      this.storeVersion += 1;
      this.notes.set(next.memoryId, next);
      return { ok: true, note: next, storeVersion: this.storeVersion };
    }
    if (input.kind === 'deprecate') {
      if (existing.status === 'deprecated') return { ok: false, code: 'MEMORY_CONFLICT' };
      const next: RefNote = {
        ...existing,
        revision: existing.revision + 1,
        status: 'deprecated',
      };
      this.storeVersion += 1;
      this.notes.set(next.memoryId, next);
      return { ok: true, note: next, storeVersion: this.storeVersion };
    }
    if (existing.status !== 'deprecated') return { ok: false, code: 'MEMORY_CONFLICT' };
    const next: RefNote = {
      ...existing,
      revision: existing.revision + 1,
      status: 'active',
    };
    this.storeVersion += 1;
    this.notes.set(next.memoryId, next);
    return { ok: true, note: next, storeVersion: this.storeVersion };
  }

  applyForget(
    authority: MemoryWriteAuthority,
    input: MemoryForgetInput
  ):
    | { ok: true; forgottenRevision: number; storeVersion: number }
    | { ok: false; code: SecretaryErrorCode } {
    if (this.closed) return { ok: false, code: 'SECRETARY_CLOSED' };
    const existing = this.notes.get(input.memoryId);
    if (!existing) return { ok: false, code: 'MEMORY_NOT_FOUND' };
    if (existing.revision !== input.expectedRevision) {
      return { ok: false, code: 'MEMORY_CONFLICT' };
    }
    if (authority === 'observed' && existing.source === 'user_explicit') {
      return { ok: false, code: 'MEMORY_AUTHORITY_FORBIDDEN' };
    }
    this.notes.delete(input.memoryId);
    this.storeVersion += 1;
    return { ok: true, forgottenRevision: existing.revision, storeVersion: this.storeVersion };
  }
}

async function assertMatchesModel(app: SecretaryApp, model: MemoryReferenceModel): Promise<void> {
  const status = await app.memory.status();
  expect(status.storeVersion).toBe(model.storeVersion);
  expect(status.noteCount).toBe(model.notes.size);

  const expectedActive = [...model.notes.values()].filter((n) => n.status === 'active').length;
  expect(status.activeCount).toBe(expectedActive);
  expect(status.deprecatedCount).toBe(model.notes.size - expectedActive);

  const queriedAll = await app.memory.query({ status: 'all', limit: 100 });
  expect(queriedAll.total).toBe(model.notes.size);
  expect(queriedAll.storeVersion).toBe(model.storeVersion);

  const queriedActive = await app.memory.query({ limit: 100 });
  expect(queriedActive.total).toBe(expectedActive);

  for (const ref of model.notes.values()) {
    const actual = await app.memory.read(ref.memoryId);
    expect(actual).toBeDefined();
    expect(actual?.revision).toBe(ref.revision);
    expect(actual?.status).toBe(ref.status);
    expect(actual?.title).toBe(ref.title);
    expect(actual?.summary).toBe(ref.summary);
    expect(actual?.content).toBe(ref.content);
    expect(actual?.category).toBe(ref.category);
    expect(actual?.scope).toEqual(ref.scope);
    expect(actual?.applicability).toBe(ref.applicability);
    expect(actual?.aliases).toEqual(ref.aliases);
    expect(actual?.source).toBe(ref.source);
  }

  // M5.2 bounded context & BM25 search equivalence against reference model
  const ctx = await app.memory.buildContext();
  expect(ctx.storeVersion).toBe(model.storeVersion);
  expect(ctx.totalActiveCount).toBe(expectedActive);
  expect(ctx.profileItems.length + ctx.catalogItems.length + ctx.catalogOmittedCount).toBe(
    expectedActive
  );
  const seenCtxIds = new Set<string>();
  for (const item of ctx.profileItems) {
    expect(seenCtxIds.has(item.memoryId)).toBe(false);
    seenCtxIds.add(item.memoryId);
    const ref = model.notes.get(item.memoryId);
    expect(ref?.status).toBe('active');
    expect(ref?.revision).toBe(item.revision);
    expect(ref?.scope.kind).toBe('general');
    expect(ref?.applicability).toBeUndefined();
    expect(ref?.source).toBe('user_explicit');
  }
  for (const item of ctx.catalogItems) {
    expect(seenCtxIds.has(item.memoryId)).toBe(false);
    seenCtxIds.add(item.memoryId);
    const ref = model.notes.get(item.memoryId);
    expect(ref?.status).toBe('active');
    expect(ref?.revision).toBe(item.revision);
    expect(ref?.source).toBe(item.source);
  }

  for (const ref of model.notes.values()) {
    const activeHits = await app.memory.search({ query: ref.title, limit: 100 });
    expect(activeHits.storeVersion).toBe(model.storeVersion);
    const matchedActive = activeHits.items.find((h) => h.note.memoryId === ref.memoryId);
    if (ref.status === 'active') {
      expect(matchedActive?.note.revision).toBe(ref.revision);
    } else {
      expect(matchedActive).toBeUndefined();
      const allHits = await app.memory.search({ query: ref.title, status: 'all', limit: 100 });
      expect(allHits.items.find((h) => h.note.memoryId === ref.memoryId)?.note.revision).toBe(
        ref.revision
      );
    }
  }
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  const result: T[][] = [];
  for (let i = 0; i < items.length; i += 1) {
    const current = items[i];
    if (current === undefined) continue;
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const perm of permutations(rest)) {
      result.push([current, ...perm]);
    }
  }
  return result;
}

type ConcurrentStep =
  | {
      readonly kind: 'create';
      readonly authority: MemoryWriteAuthority;
      readonly input: MemoryCreateInput;
    }
  | {
      readonly kind: 'update';
      readonly authority: MemoryWriteAuthority;
      readonly input: MemoryUpdateInput;
    }
  | {
      readonly kind: 'forget';
      readonly authority: MemoryWriteAuthority;
      readonly input: MemoryForgetInput;
    };

type ObservedOutcome =
  | {
      readonly ok: true;
      readonly memoryId: string;
      readonly revision?: number;
      readonly storeVersion: number;
    }
  | { readonly ok: false; readonly code: string };

describe('[Model / M5.1] Reference model equivalence and bounded interleaving verification', () => {
  const tempRoots: string[] = [];
  const apps: SecretaryApp[] = [];

  function createEnv(prefix: string) {
    const root = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(root);
    const dataDir = join(root, 'sec-data');
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    return { root, dataDir, workspace };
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

  it('matches reference model across distinguishable success, rejection-no-side-effect, write-failure, and reopen trajectories', async () => {
    const { dataDir, workspace } = createEnv('mb-m51-model-traj-');
    let app = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-model', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(app);

    const model = new MemoryReferenceModel();
    await assertMatchesModel(app, model);

    // 1. Create user_explicit & observed notes
    const create1Input: MemoryCreateInput = {
      title: 'Note One',
      summary: 'Summary One',
      content: 'Content One',
      category: 'rule',
      scope: { kind: 'topic', topic: 'core' },
      source: 'user_explicit',
      expectedStoreVersion: 0,
    };
    const created1 = await app.memory.create(create1Input);
    const m1 = model.applyCreate('host_user', create1Input, created1.memoryId);
    expect(m1.ok).toBe(true);
    await assertMatchesModel(app, model);

    const create2Input: MemoryCreateInput = {
      title: 'Note Two',
      summary: 'Summary Two',
      content: 'Content Two',
      category: 'preference',
      scope: { kind: 'general' },
      source: 'observed',
    };
    const created2 = await app.memory.create(create2Input, { authority: 'observed' });
    const m2 = model.applyCreate('observed', create2Input, created2.memoryId);
    expect(m2.ok).toBe(true);
    await assertMatchesModel(app, model);

    // 2. Rejections must leave state 100% identical to model
    const rejectedOps: Array<{
      run: () => Promise<unknown>;
      expectedCode: SecretaryErrorCode;
    }> = [
      {
        run: () =>
          app.memory.create(
            { ...create2Input, source: 'user_explicit' },
            { authority: 'observed' }
          ),
        expectedCode: 'MEMORY_AUTHORITY_FORBIDDEN',
      },
      {
        run: () =>
          app.memory.update(
            {
              kind: 'deprecate',
              memoryId: created1.memoryId,
              expectedRevision: 1,
            },
            { authority: 'observed' }
          ),
        expectedCode: 'MEMORY_AUTHORITY_FORBIDDEN',
      },
      {
        run: () =>
          app.memory.update({
            kind: 'edit',
            memoryId: created1.memoryId,
            expectedRevision: 99,
            patch: { summary: 'Wrong Rev' },
          }),
        expectedCode: 'MEMORY_CONFLICT',
      },
      {
        run: () =>
          app.memory.update({
            kind: 'reactivate',
            memoryId: created1.memoryId,
            expectedRevision: 1,
          }),
        expectedCode: 'MEMORY_CONFLICT',
      },
      {
        run: () =>
          app.memory.forget({
            memoryId: 'mem-nonexistent',
            expectedRevision: 1,
          }),
        expectedCode: 'MEMORY_NOT_FOUND',
      },
    ];

    for (const op of rejectedOps) {
      await expect(op.run()).rejects.toMatchObject({ code: op.expectedCode });
      await assertMatchesModel(app, model);
    }

    // 3. Deprecate, reject edit-while-deprecated, reactivate, forget, reject cross-forget stale create
    const depInput: MemoryUpdateInput = {
      kind: 'deprecate',
      memoryId: created1.memoryId,
      expectedRevision: 1,
      reason: 'Temp hold',
    };
    await app.memory.update(depInput);
    expect(model.applyUpdate('host_user', depInput).ok).toBe(true);
    await assertMatchesModel(app, model);

    await expect(
      app.memory.update({
        kind: 'edit',
        memoryId: created1.memoryId,
        expectedRevision: 2,
        patch: { title: 'Blocked Edit' },
      })
    ).rejects.toMatchObject({ code: 'MEMORY_CONFLICT' });
    await assertMatchesModel(app, model);

    const reactInput: MemoryUpdateInput = {
      kind: 'reactivate',
      memoryId: created1.memoryId,
      expectedRevision: 2,
    };
    await app.memory.update(reactInput);
    expect(model.applyUpdate('host_user', reactInput).ok).toBe(true);
    await assertMatchesModel(app, model);

    // Simulated write failure leaves model equivalence intact
    const origPersist = MemoryStore.prototype.persistStoreFile;
    vi.spyOn(MemoryStore.prototype, 'persistStoreFile').mockImplementationOnce(() => {
      throw new SecretaryError('WRITE_FAILED', 'Injected write failure');
    });
    await expect(
      app.memory.forget({ memoryId: created2.memoryId, expectedRevision: 1 })
    ).rejects.toMatchObject({ code: 'WRITE_FAILED' });
    vi.spyOn(MemoryStore.prototype, 'persistStoreFile').mockImplementation(origPersist);
    await assertMatchesModel(app, model);

    // Real forget + stale cross-forget create
    const versionBeforeForget = model.storeVersion;
    const forgetInput: MemoryForgetInput = { memoryId: created2.memoryId, expectedRevision: 1 };
    await app.memory.forget(forgetInput);
    expect(model.applyForget('host_user', forgetInput).ok).toBe(true);
    await assertMatchesModel(app, model);

    await expect(
      app.memory.create({
        ...create2Input,
        expectedStoreVersion: versionBeforeForget,
      })
    ).rejects.toMatchObject({ code: 'MEMORY_CONFLICT' });
    expect(await app.memory.read(created2.memoryId)).toBeUndefined();
    await assertMatchesModel(app, model);

    // Reopen equivalence
    await app.close();
    app = await openSecretaryApp({
      dataDir,
      project: { projectId: 'proj-model', workspace },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
      memory: true,
    });
    apps.push(app);
    await assertMatchesModel(app, model);
  });

  it('matches a valid reference model serialization across bounded concurrent interleaving batches', async () => {
    const scenarios: Array<{
      readonly name: string;
      buildSteps: (
        ids: { readonly userId: string; readonly obsId: string },
        sv: number
      ) => ConcurrentStep[];
    }> = [
      {
        name: 'concurrent edit + deprecate + forget on same note + stale create',
        buildSteps: (ids, sv) => [
          {
            kind: 'update',
            authority: 'host_user',
            input: {
              kind: 'edit',
              memoryId: ids.userId,
              expectedRevision: 1,
              patch: { summary: 'Edited concurrently' },
            },
          },
          {
            kind: 'update',
            authority: 'host_user',
            input: {
              kind: 'deprecate',
              memoryId: ids.userId,
              expectedRevision: 1,
            },
          },
          {
            kind: 'forget',
            authority: 'host_user',
            input: { memoryId: ids.userId, expectedRevision: 1 },
          },
          {
            kind: 'create',
            authority: 'host_user',
            input: {
              title: 'Pinned Create',
              summary: 'Race with mutations',
              content: 'Body',
              category: 'decision',
              scope: { kind: 'general' },
              source: 'user_explicit',
              expectedStoreVersion: sv,
            },
          },
        ],
      },
      {
        name: 'concurrent observed authority attempt + observed edit + forget observed + unpinned create',
        buildSteps: (ids, sv) => [
          {
            kind: 'update',
            authority: 'observed',
            input: {
              kind: 'edit',
              memoryId: ids.userId,
              expectedRevision: 1,
              patch: { summary: 'Should always fail authority' },
            },
          },
          {
            kind: 'update',
            authority: 'observed',
            input: {
              kind: 'edit',
              memoryId: ids.obsId,
              expectedRevision: 1,
              patch: { summary: 'Obs edit' },
            },
          },
          {
            kind: 'forget',
            authority: 'host_user',
            input: { memoryId: ids.obsId, expectedRevision: 1 },
          },
          {
            kind: 'create',
            authority: 'observed',
            input: {
              title: 'Unpinned Obs Create',
              summary: 'Concurrent',
              content: 'Obs Body',
              category: 'experience',
              scope: { kind: 'topic', topic: 'interleave' },
              source: 'observed',
            },
          },
          {
            kind: 'create',
            authority: 'host_user',
            input: {
              title: 'Stale Pinned Create',
              summary: 'Pinned',
              content: 'Body',
              category: 'rule',
              scope: { kind: 'general' },
              source: 'user_explicit',
              expectedStoreVersion: sv,
            },
          },
        ],
      },
    ];

    for (const scenario of scenarios) {
      const { dataDir, workspace } = createEnv('mb-m51-interleave-');
      const app = await createSecretaryApp({
        dataDir,
        project: { projectId: 'proj-interleave', workspace },
        magpie: DUMMY_MAGPIE,
        workerProfiles: makeProfiles(),
        memory: true,
      });
      apps.push(app);

      const baseModel = new MemoryReferenceModel();
      const userInit: MemoryCreateInput = {
        title: 'User Note',
        summary: 'User Summary',
        content: 'User Content',
        category: 'rule',
        scope: { kind: 'general' },
        source: 'user_explicit',
      };
      const obsInit: MemoryCreateInput = {
        title: 'Obs Note',
        summary: 'Obs Summary',
        content: 'Obs Content',
        category: 'preference',
        scope: { kind: 'general' },
        source: 'observed',
      };
      const uNote = await app.memory.create(userInit);
      baseModel.applyCreate('host_user', userInit, uNote.memoryId);
      const oNote = await app.memory.create(obsInit, { authority: 'observed' });
      baseModel.applyCreate('observed', obsInit, oNote.memoryId);

      const steps = scenario.buildSteps(
        { userId: uNote.memoryId, obsId: oNote.memoryId },
        baseModel.storeVersion
      );

      // Run all steps concurrently against real SecretaryApp
      const settled = await Promise.allSettled(
        steps.map((step) => {
          if (step.kind === 'create') {
            return app.memory.create(step.input, { authority: step.authority });
          }
          if (step.kind === 'update') {
            return app.memory.update(step.input, { authority: step.authority });
          }
          return app.memory.forget(step.input, { authority: step.authority });
        })
      );

      const observed: ObservedOutcome[] = settled.map((res) => {
        if (res.status === 'fulfilled') {
          const val = res.value;
          if ('revision' in val) {
            const note = val as MemoryNote;
            return {
              ok: true,
              memoryId: note.memoryId,
              revision: note.revision,
              storeVersion: note.storeVersion,
            };
          }
          return {
            ok: true,
            memoryId: val.memoryId,
            storeVersion: val.storeVersion,
          };
        }
        return {
          ok: false,
          code: (res.reason as SecretaryError).code,
        };
      });

      // Find at least one permutation in MemoryReferenceModel producing identical outcomes and final state
      let matchedModel: MemoryReferenceModel | undefined;
      for (const order of permutations(steps.map((step, index) => ({ step, index })))) {
        const candidate = baseModel.clone();
        const simOutcomes: ObservedOutcome[] = new Array(steps.length);
        let match = true;

        for (const { step, index } of order) {
          const obs = observed[index];
          if (!obs) {
            match = false;
            break;
          }
          if (step.kind === 'create') {
            const assignedId = obs.ok ? obs.memoryId : undefined;
            const res = candidate.applyCreate(step.authority, step.input, assignedId);
            simOutcomes[index] = res.ok
              ? {
                  ok: true,
                  memoryId: res.note.memoryId,
                  revision: 1,
                  storeVersion: res.storeVersion,
                }
              : { ok: false, code: res.code };
          } else if (step.kind === 'update') {
            const res = candidate.applyUpdate(step.authority, step.input);
            simOutcomes[index] = res.ok
              ? {
                  ok: true,
                  memoryId: res.note.memoryId,
                  revision: res.note.revision,
                  storeVersion: res.storeVersion,
                }
              : { ok: false, code: res.code };
          } else {
            const res = candidate.applyForget(step.authority, step.input);
            simOutcomes[index] = res.ok
              ? { ok: true, memoryId: step.input.memoryId, storeVersion: res.storeVersion }
              : { ok: false, code: res.code };
          }
          if (JSON.stringify(simOutcomes[index]) !== JSON.stringify(obs)) {
            match = false;
            break;
          }
        }
        if (match) {
          matchedModel = candidate;
          break;
        }
      }

      expect(
        matchedModel,
        `${scenario.name} must match a valid reference serialization`
      ).toBeDefined();
      if (!matchedModel) {
        throw new Error('Expected matchedModel to be defined');
      }
      await assertMatchesModel(app, matchedModel);

      // Verify exact persistence across close & reopen
      await app.close();
      const reopened = await openSecretaryApp({
        dataDir,
        project: { projectId: 'proj-interleave', workspace },
        magpie: DUMMY_MAGPIE,
        workerProfiles: makeProfiles(),
        memory: true,
      });
      apps.push(reopened);
      await assertMatchesModel(reopened, matchedModel);
      await reopened.close();
    }
  });
});
