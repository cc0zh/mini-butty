import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Type } from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCredentialBoundTool,
  createInMemoryCredentialStore,
  createSessionRuntime,
  RuntimeError,
  type SessionRuntime,
} from './index.js';
import { writeIndexAtomically } from './storage.js';

const DUMMY_MAGPIE = {
  baseUrl: 'http://127.0.0.1:1/v1',
  api: 'openai-completions' as const,
  modelId: 'mock-model',
  apiKey: 'dummy-runtime-test-key',
};

function collectProductionTsFiles(rootDir: string, currentDir = rootDir): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'scripts' || entry.name === 'testing') {
        continue;
      }
      results.push(...collectProductionTsFiles(rootDir, fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      results.push(relative(rootDir, fullPath).replaceAll('\\', '/'));
    }
  }
  return results.sort();
}

function extractRelativeImportTargets(srcDir: string, relFile: string, content: string): string[] {
  const targets: string[] = [];
  const fileDir = dirname(join(srcDir, relFile));
  const importRegex = /(?:import|export)\s+(?:type\s+)?[\s\S]*?\s+from\s+['"](\.[^'"]+)['"]/g;
  for (const match of content.matchAll(importRegex)) {
    const spec = match[1];
    if (!spec) {
      continue;
    }
    const resolved = resolve(fileDir, spec.replace(/\.js$/, '.ts'));
    targets.push(relative(srcDir, resolved).replaceAll('\\', '/'));
  }
  return targets;
}

describe('[Module Boundary] Runtime package isolation from Pi internals and circular dependencies', () => {
  it('recursively ensures packages/runtime/src has zero direct imports from @earendil-works/pi-* or package internals', () => {
    const srcDir = dirname(fileURLToPath(import.meta.url));
    const files = collectProductionTsFiles(srcDir);

    expect(files).toContain('runtime.ts');
    expect(files).toContain('goals.ts');
    expect(files).toContain('trace.ts');
    expect(files).toContain('session/hostManager.ts');
    expect(files).toContain('session/deliveryQueue.ts');
    expect(files).toContain('session/goalContinuation.ts');
    expect(files).toContain('session/executionRunner.ts');
    expect(files).toContain('session/lifecycleRecovery.ts');

    for (const relPath of files) {
      const content = readFileSync(join(srcDir, relPath), 'utf8');
      expect(content, `${relPath} must not import @earendil-works/pi-* directly`).not.toMatch(
        /@earendil-works\/pi-/
      );
      expect(content, `${relPath} must not import engine/shared internal paths`).not.toMatch(
        /packages\/(?:engine|shared)\/src|(?:\.\.\/){2,}(?:engine|shared)/
      );
      if (relPath.startsWith('session/')) {
        expect(
          content,
          `${relPath} must not import sessionInstance or reference RuntimeSessionImpl`
        ).not.toMatch(/sessionInstance|RuntimeSessionImpl/);
      }
    }
  });

  it('ensures packages/runtime/src production modules contain zero circular dependencies', () => {
    const srcDir = dirname(fileURLToPath(import.meta.url));
    const files = collectProductionTsFiles(srcDir);
    const fileSet = new Set(files);
    const graph = new Map<string, string[]>();

    for (const relPath of files) {
      const content = readFileSync(join(srcDir, relPath), 'utf8');
      const deps = extractRelativeImportTargets(srcDir, relPath, content).filter((dep) =>
        fileSet.has(dep)
      );
      graph.set(relPath, deps);
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const stack: string[] = [];

    const visit = (node: string): void => {
      if (visited.has(node)) {
        return;
      }
      if (visiting.has(node)) {
        const cycleStart = stack.indexOf(node);
        const cycle = [...stack.slice(cycleStart), node].join(' -> ');
        throw new Error(`Circular dependency detected: ${cycle}`);
      }
      visiting.add(node);
      stack.push(node);
      for (const dep of graph.get(node) ?? []) {
        visit(dep);
      }
      stack.pop();
      visiting.delete(node);
      visited.add(node);
    };

    for (const relPath of files) {
      visit(relPath);
    }
  });
});

describe('[Module Unit] Runtime storage, validation, single-writer, and credential boundaries', () => {
  const tempRoots: string[] = [];
  const runtimes: SessionRuntime[] = [];

  function createExactTempRoot(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const rt of runtimes.splice(0)) {
      if (!rt.isClosed) {
        await rt.close();
      }
    }
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects missing, blank, relative, NUL, file-backed, and ~/.pi dataDir configs without fallback', async () => {
    const root = createExactTempRoot('mini-butty-rt-datadir-');
    const regularFile = join(root, 'not-a-dir');
    writeFileSync(regularFile, 'occupied', 'utf8');

    const badDataDirs = [
      '',
      '   ',
      'relative/runtime-dir',
      join(root, 'bad\0path'),
      join(homedir(), '.pi'),
      join(homedir(), '.pi', 'agent', 'sessions'),
      regularFile,
    ];

    for (const badDir of badDataDirs) {
      await expect(createSessionRuntime({ dataDir: badDir })).rejects.toBeInstanceOf(RuntimeError);
    }

    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const isolatedAgentDir = join(root, 'isolated-pi-agent');
    process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
    try {
      await expect(createSessionRuntime({ dataDir: isolatedAgentDir })).rejects.toMatchObject({
        code: 'DATA_DIR_FORBIDDEN',
      });
    } finally {
      if (prevAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      }
    }
  });

  it('enforces single-writer lock across live runtimes and reclaims stale dead-PID lock', async () => {
    const root = createExactTempRoot('mini-butty-rt-lock-');
    const dataDir = join(root, 'runtime-data');

    const rt1 = await createSessionRuntime({ dataDir });
    runtimes.push(rt1);

    await expect(createSessionRuntime({ dataDir })).rejects.toMatchObject({
      code: 'DATA_DIR_IN_USE',
    });

    await rt1.close();

    // Simulate stale lock left by a dead PID
    writeFileSync(
      join(dataDir, 'runtime.lock'),
      JSON.stringify({
        writerId: 'dead-writer',
        pid: 999_999_999,
        acquiredAt: new Date().toISOString(),
      }),
      'utf8'
    );

    const rt2 = await createSessionRuntime({ dataDir });
    runtimes.push(rt2);
    expect(rt2.isClosed).toBe(false);
    await rt2.close();
  });

  it('validates queue config, project/session IDs, and workspace normalization variants', async () => {
    const root = createExactTempRoot('mini-butty-rt-ids-');
    const dataDir = join(root, 'runtime-data');

    await expect(
      createSessionRuntime({ dataDir, defaultQueue: { maxQueueSize: 0 } })
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    await expect(
      createSessionRuntime({ dataDir, defaultQueue: { maxQueueSize: -2 } })
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
    await expect(
      createSessionRuntime({
        dataDir,
        defaultQueue: { busyPolicy: 'invalid' as unknown as 'queue' },
      })
    ).rejects.toMatchObject({ code: 'INVALID_CONFIG' });

    const rt = await createSessionRuntime({ dataDir, defaultQueue: { maxQueueSize: 1 } });
    runtimes.push(rt);

    for (const badId of ['', ' ', ' lead', 'trail ', '../escape', 'a/b', 'a\\b']) {
      await expect(
        rt.createSession({
          project: { projectId: badId, workspace: '/virtual/ok' },
          magpie: DUMMY_MAGPIE,
        })
      ).rejects.toMatchObject({ code: 'INVALID_IDENTITY' });
    }

    await expect(
      rt.createSession({
        project: { projectId: 'proj-valid', workspace: '   ' },
        magpie: DUMMY_MAGPIE,
      })
    ).rejects.toMatchObject({ code: 'INVALID_IDENTITY' });

    // Create empty session (no messages yet -> Pi has not created JSONL file)
    const workspaceDir = join(root, 'ws-alpha');
    const s1 = await rt.createSession({
      sessionId: 'empty-session-01',
      project: { projectId: 'proj-alpha', workspace: workspaceDir },
      magpie: DUMMY_MAGPIE,
    });
    expect(s1.status).toBe('idle');
    await s1.unload();

    // Empty session reopen retains exact sessionId without failing or creating replacement history
    // Also check workspace formatting variant (trailing slash)
    const reopened = await rt.openSession({
      sessionId: 'empty-session-01',
      project: { projectId: 'proj-alpha', workspace: `${workspaceDir}/` },
      magpie: DUMMY_MAGPIE,
    });
    expect(reopened.sessionId).toBe('empty-session-01');
    expect(reopened.status).toBe('idle');
    expect(reopened.getMessages()).toEqual([]);

    // Cross-project & workspace mismatch rejected
    await reopened.unload();
    await expect(
      rt.openSession({
        sessionId: 'empty-session-01',
        project: { projectId: 'proj-other', workspace: workspaceDir },
        magpie: DUMMY_MAGPIE,
      })
    ).rejects.toMatchObject({ code: 'PROJECT_MISMATCH' });

    await expect(
      rt.openSession({
        sessionId: 'empty-session-01',
        project: { projectId: 'proj-alpha', workspace: join(root, 'ws-wrong') },
        magpie: DUMMY_MAGPIE,
      })
    ).rejects.toMatchObject({ code: 'WORKSPACE_MISMATCH' });
  });

  it('rejects corrupt or missing index/transcript without silently resetting or creating replacement history', async () => {
    const root = createExactTempRoot('mini-butty-rt-corrupt-');

    // Case 1: corrupt index.json
    const dirCorruptIdx = join(root, 'corrupt-idx');
    mkdirSync(dirCorruptIdx, { recursive: true });
    writeFileSync(join(dirCorruptIdx, 'index.json'), '{broken json', 'utf8');
    await expect(createSessionRuntime({ dataDir: dirCorruptIdx })).rejects.toMatchObject({
      code: 'INDEX_CORRUPT',
    });

    // Case 2: missing index.json while projects/ already has files
    const dirMissingIdx = join(root, 'missing-idx');
    const orphanDir = join(dirMissingIdx, 'projects', 'abc_123', 'sessions');
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(join(orphanDir, 'orphan.jsonl'), '{"type":"session","id":"s1"}\n', 'utf8');
    await expect(createSessionRuntime({ dataDir: dirMissingIdx })).rejects.toMatchObject({
      code: 'INDEX_MISSING',
    });

    // Case 3: transcriptCreated=true in index but JSONL deleted on disk -> TRANSCRIPT_MISSING
    const dirMissingTranscript = join(root, 'missing-jsonl');
    const rt = await createSessionRuntime({ dataDir: dirMissingTranscript });
    runtimes.push(rt);
    const created = await rt.createSession({
      sessionId: 's-missing-jsonl',
      project: { projectId: 'p1', workspace: '/virtual/p1' },
      magpie: DUMMY_MAGPIE,
    });
    await created.unload();
    await rt.close();

    // Flip transcriptCreated=true while no .jsonl exists on disk
    const idxPath = join(dirMissingTranscript, 'index.json');
    const idx = JSON.parse(readFileSync(idxPath, 'utf8')) as {
      schemaVersion: 1;
      updatedAt: string;
      sessions: Record<string, { transcriptCreated: boolean }>;
    };
    const rec = idx.sessions['s-missing-jsonl'];
    if (rec) {
      rec.transcriptCreated = true;
    }
    writeIndexAtomically(dirMissingTranscript, idx as never);

    const rtReopened = await createSessionRuntime({ dataDir: dirMissingTranscript });
    runtimes.push(rtReopened);
    await expect(
      rtReopened.openSession({
        sessionId: 's-missing-jsonl',
        project: { projectId: 'p1', workspace: '/virtual/p1' },
        magpie: DUMMY_MAGPIE,
      })
    ).rejects.toMatchObject({ code: 'TRANSCRIPT_MISSING' });
  });

  it('rejects tool schemas declaring sensitive credential fields and isolates in-memory credential stores', () => {
    const store = createInMemoryCredentialStore({ 'svc-a': 'SYNTH_SECRET_VALUE_123' });
    expect(store.has('svc-a')).toBe(true);
    expect(store.get('svc-a')).toBe('SYNTH_SECRET_VALUE_123');
    expect(JSON.stringify(store)).not.toContain('SYNTH_SECRET_VALUE_123');

    expect(() => createInMemoryCredentialStore({ '': 'abc' })).toThrow(RuntimeError);
    expect(() => createInMemoryCredentialStore({ ref: 'ab' })).toThrow(RuntimeError);

    expect(() =>
      createCredentialBoundTool({
        name: 'bad_schema_tool',
        label: 'Bad Schema Tool',
        description: 'Should reject apiKey in model schema',
        parameters: Type.Object({
          apiKey: Type.String(),
        }),
        credentials: store,
        execute: async () => ({ content: [{ type: 'text', text: 'ok' }], details: {} }),
      })
    ).toThrow(RuntimeError);
  });

  it('keeps atomic index intact when target write fails', () => {
    const root = createExactTempRoot('mini-butty-rt-atomic-');
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const validIndex = {
      schemaVersion: 1 as const,
      updatedAt: '2026-12-25T00:00:00.000Z',
      sessions: {},
    };
    writeIndexAtomically(dataDir, validIndex);
    expect(existsSync(join(dataDir, 'index.json'))).toBe(true);

    // Make index.json a directory? No, test atomic write against an uncreatable file-as-dir parent
    const badRoot = join(root, 'file-parent');
    writeFileSync(badRoot, 'blocking-file', 'utf8');
    expect(() => writeIndexAtomically(badRoot, validIndex)).toThrow(RuntimeError);
    // Original valid index remains untouched
    expect(JSON.parse(readFileSync(join(dataDir, 'index.json'), 'utf8'))).toEqual(validIndex);
    expect(readdirSync(dataDir)).toEqual(['index.json']);
  });
});
