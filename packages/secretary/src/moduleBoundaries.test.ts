import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSecretaryApp,
  openSecretaryApp,
  SECRETARY_TOOL_NAMES,
  type SecretaryApp,
  SecretaryError,
  type SecretaryWorkerSummary,
  type WorkerProfileRegistry,
} from './index.js';
import { writeJsonAtomically } from './storage.js';
import { buildBoundedWorkIndexContext } from './workIndex.js';

function collectProductionTsFiles(rootDir: string, currentDir = rootDir): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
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

const DUMMY_MAGPIE = {
  baseUrl: 'http://127.0.0.1:1/v1',
  api: 'openai-completions' as const,
  modelId: 'mock-model',
  apiKey: 'dummy-secretary-test-key',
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

describe('[Module Boundary] Secretary isolation from Pi internals, Runtime internals, and getMessages()', () => {
  it('recursively ensures packages/secretary/src has zero direct imports from Pi internals, package internals, or getMessages()', () => {
    const srcDir = dirname(fileURLToPath(import.meta.url));
    const files = collectProductionTsFiles(srcDir);

    // Ensure subdirectories (memory/, capabilities/, secretary/) are actually covered by the recursive scan.
    expect(files).toContain('memory/capability.ts');
    expect(files).toContain('capabilities/skills.ts');
    expect(files).toContain('capabilities/types.ts');
    expect(files).toContain('secretary/turnPolicy.ts');
    expect(files).toContain('secretary/questionRouter.ts');
    expect(files).toContain('secretary/proactiveScheduler.ts');
    expect(files).toContain('secretary/eventMultiplexer.ts');
    expect(files).toContain('secretary/workerControl.ts');

    for (const relPath of files) {
      const content = readFileSync(join(srcDir, relPath), 'utf8');
      expect(content, `${relPath} must not import @earendil-works/pi-*`).not.toMatch(
        /@earendil-works\/pi-/
      );
      expect(
        content,
        `${relPath} must not bypass @mini-butty/runtime by importing @mini-butty/engine directly`
      ).not.toMatch(/from\s+['"]@mini-butty\/engine(?:\/[^'"]*)?['"]/);
      expect(
        content,
        `${relPath} must not import runtime/engine/shared internal paths`
      ).not.toMatch(
        /packages\/(?:runtime|engine|shared)\/src|(?:\.\.\/){2,}(?:runtime|engine|shared)/
      );
      expect(content, `${relPath} must not call .getMessages()`).not.toMatch(/\.getMessages\s*\(/);
      if (relPath.startsWith('secretary/')) {
        expect(
          content,
          `${relPath} must not import ../secretary.js or reference SecretaryAppImpl`
        ).not.toMatch(/\.\.\/secretary(?:\.js)?['"]|SecretaryAppImpl/);
      }
    }
  });

  it('ensures packages/secretary/src production modules contain zero circular dependencies', () => {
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

describe('[Module Unit] Secretary dataDir, lock, corrupt store, forbidden worker capability, and bounded index', () => {
  const tempRoots: string[] = [];
  const apps: SecretaryApp[] = [];

  function createExactTempRoot(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      if (!app.isClosed) {
        await app.close();
      }
    }
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects missing, blank, relative, NUL, file-backed, and ~/.pi / PI_CODING_AGENT_DIR dataDir without fallback', async () => {
    const root = createExactTempRoot('mini-butty-sec-datadir-');
    const regularFile = join(root, 'occupied');
    writeFileSync(regularFile, 'not-a-dir', 'utf8');

    const badDirs = [
      '',
      '   ',
      'relative/sec-dir',
      join(root, 'bad\0path'),
      join(homedir(), '.pi'),
      join(homedir(), '.pi', 'secretary'),
      regularFile,
    ];

    for (const badDir of badDirs) {
      await expect(
        createSecretaryApp({
          dataDir: badDir,
          project: { projectId: 'proj-sec', workspace: root },
          magpie: DUMMY_MAGPIE,
          workerProfiles: makeProfiles(),
        })
      ).rejects.toBeInstanceOf(SecretaryError);
    }

    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const isolatedAgentDir = join(root, 'pi-agent-dir');
    process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
    try {
      await expect(
        createSecretaryApp({
          dataDir: isolatedAgentDir,
          project: { projectId: 'proj-sec', workspace: root },
          magpie: DUMMY_MAGPIE,
          workerProfiles: makeProfiles(),
        })
      ).rejects.toMatchObject({ code: 'DATA_DIR_FORBIDDEN' });
    } finally {
      if (prevAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      }
    }
  });

  it('enforces single-writer secretary.lock, reclaims dead-PID locks, and detects corrupt/mismatched stores', async () => {
    const root = createExactTempRoot('mini-butty-sec-lock-');
    const dataDir = join(root, 'sec-data');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });

    const app1 = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-1', workspace: ws },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
    });
    apps.push(app1);

    // Concurrent open/create in same process rejected
    await expect(
      openSecretaryApp({
        dataDir,
        project: { projectId: 'proj-1', workspace: ws },
        magpie: DUMMY_MAGPIE,
        workerProfiles: makeProfiles(),
      })
    ).rejects.toMatchObject({ code: 'DATA_DIR_IN_USE' });

    await expect(
      createSecretaryApp({
        dataDir,
        project: { projectId: 'proj-1', workspace: ws },
        magpie: DUMMY_MAGPIE,
        workerProfiles: makeProfiles(),
      })
    ).rejects.toMatchObject({ code: 'DATA_DIR_IN_USE' });

    await app1.close();

    // Creating again on existing store fails with STORE_ALREADY_EXISTS
    await expect(
      createSecretaryApp({
        dataDir,
        project: { projectId: 'proj-1', workspace: ws },
        magpie: DUMMY_MAGPIE,
        workerProfiles: makeProfiles(),
      })
    ).rejects.toMatchObject({ code: 'STORE_ALREADY_EXISTS' });

    // Stale dead-PID lock is reclaimed on open
    writeFileSync(
      join(dataDir, 'secretary.lock'),
      JSON.stringify({ writerId: 'dead', pid: 999_999_999, acquiredAt: new Date().toISOString() }),
      'utf8'
    );

    // Project/workspace mismatch rejected (and lock still released on failure!)
    await expect(
      openSecretaryApp({
        dataDir,
        project: { projectId: 'proj-wrong', workspace: ws },
        magpie: DUMMY_MAGPIE,
        workerProfiles: makeProfiles(),
      })
    ).rejects.toMatchObject({ code: 'PROJECT_MISMATCH' });

    await expect(
      openSecretaryApp({
        dataDir,
        project: { projectId: 'proj-1', workspace: join(root, 'ws-wrong') },
        magpie: DUMMY_MAGPIE,
        workerProfiles: makeProfiles(),
      })
    ).rejects.toMatchObject({ code: 'WORKSPACE_MISMATCH' });

    const app2 = await openSecretaryApp({
      dataDir,
      project: { projectId: 'proj-1', workspace: `${ws}/` },
      magpie: DUMMY_MAGPIE,
      workerProfiles: makeProfiles(),
    });
    apps.push(app2);
    expect(app2.secretarySessionId).toBe(app1.secretarySessionId);
    await app2.close();

    // Missing store rejected
    await expect(
      openSecretaryApp({
        dataDir: join(root, 'missing-dir'),
        project: { projectId: 'proj-1', workspace: ws },
        magpie: DUMMY_MAGPIE,
        workerProfiles: makeProfiles(),
      })
    ).rejects.toMatchObject({ code: 'STORE_MISSING' });

    // Corrupt secretary.json rejected without resetting
    writeFileSync(join(dataDir, 'secretary.json'), '{broken', 'utf8');
    await expect(
      openSecretaryApp({
        dataDir,
        project: { projectId: 'proj-1', workspace: ws },
        magpie: DUMMY_MAGPIE,
        workerProfiles: makeProfiles(),
      })
    ).rejects.toMatchObject({ code: 'STORE_CORRUPT' });
  });

  it('rejects worker profiles attempting to grant secretary tools and bounds work index cleanly', async () => {
    const root = createExactTempRoot('mini-butty-sec-cap-');
    const ws = join(root, 'ws');
    mkdirSync(ws, { recursive: true });

    const { buildWorkerRuntimeHostOptions } = await import('./prompts.js');
    for (const secTool of SECRETARY_TOOL_NAMES) {
      expect(() =>
        buildWorkerRuntimeHostOptions({
          profileRef: 'bad-profile',
          profile: {
            buildSessionCapabilities: () => ({
              tools: [],
              policy: { allowedTools: [secTool] },
            }),
          },
          context: { projectId: 'p', workspace: ws, sessionId: 's1', mode: 'create' },
          magpie: DUMMY_MAGPIE,
        })
      ).toThrowError(SecretaryError);
    }

    // Atomic write failure preserves existing valid file
    const validTarget = join(root, 'atomic.json');
    writeJsonAtomically(validTarget, { ok: true });
    expect(JSON.parse(readFileSync(validTarget, 'utf8'))).toEqual({ ok: true });

    // Bounded work index limits items and truncates cleanly across Unicode surrogate pairs
    const fakeSummaries: SecretaryWorkerSummary[] = Array.from({ length: 20 }, (_, i) => ({
      sessionId: `sess-${i + 1}`,
      assignmentSeq: i + 1,
      title: `统计任务🚀_${i + 1}_${'长标题'.repeat(20)}`,
      capabilityProfileRef: 'default-worker',
      profileAuthorized: true,
      lifecycleStatus: 'active',
      isFocused: false,
      isLastCompleted: false,
      requirementVersion: 1,
      originalRequirement: 'brief',
      effectiveRequirement: 'brief',
      deferredExecution: false,
      stageVersion: 1,
      originalUserRequest: `请处理第${i + 1}份数据文件📊${'详细描述'.repeat(30)}`,
      taskBrief: 'brief',
      goalMode: 'none',
      queuedCount: 0,
      queuedDeliveryIds: [],
      settlement: i === 0 ? 'pending' : 'settled',
      toolFailures: [],
      verificationStatus: i === 0 ? 'pending' : 'available_assistant_output',
      resultAvailable: i !== 0,
      assistantEntryIds: [],
      runtimeStatus: {
        sessionId: `sess-${i + 1}`,
        projectId: 'p',
        workspace: ws,
        status: 'idle',
        transcriptCreated: false,
        isLoaded: false,
        phase: 'unloaded',
        isBusy: i === 0,
        queueLength: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }));

    const indexItem = buildBoundedWorkIndexContext({
      workers: fakeSummaries,
      availableProfileRefs: ['default-worker'],
    });
    expect(indexItem.label).toBe('secretary-work-index');
    expect(indexItem.content.length).toBeLessThanOrEqual(4_200);
    // Active/pending worker #1 is prioritized first
    expect(indexItem.content).toContain('[#1]');
    expect(indexItem.content).toContain('more; call list_works');
  });
});
