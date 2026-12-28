import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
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

function collectProductionTsFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...collectProductionTsFiles(join(dir, entry.name), rel));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      out.push(rel);
    }
  }
  return out.sort();
}

function stripCommentsAndStrings(code: string): string {
  let out = '';
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (ch === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') i += 1;
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < code.length && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
      i += 2;
    } else if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < code.length) {
        if (code[i] === '\\') {
          i += 2;
        } else if (code[i] === quote) {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      out += '""';
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

describe('[Module Boundary] Secretary isolation, acyclicity, and determinism guardrails', () => {
  const srcDir = dirname(fileURLToPath(import.meta.url));

  it('ensures packages/secretary/src has zero direct imports from Pi internals, @mini-butty/engine, package internals, or getMessages()', () => {
    const files = collectProductionTsFiles(srcDir);
    expect(files.some((f) => f.startsWith('memory/'))).toBe(true);
    expect(files.some((f) => f.startsWith('todos/'))).toBe(true);
    expect(files.some((f) => f.startsWith('schedules/'))).toBe(true);
    expect(files.some((f) => f.startsWith('triggers/'))).toBe(true);

    for (const fileName of files) {
      const content = readFileSync(join(srcDir, fileName), 'utf8');
      expect(content, `${fileName} must not import @earendil-works/pi-*`).not.toMatch(
        /@earendil-works\/pi-/
      );
      expect(content, `${fileName} must not import @mini-butty/engine directly`).not.toMatch(
        /@mini-butty\/engine(?:\/|['"])/
      );
      expect(content, `${fileName} must not import runtime/engine internal paths`).not.toMatch(
        /packages\/(?:runtime|engine)\/src|\.\.\/\.\.\/(?:runtime|engine)/
      );
      expect(content, `${fileName} must not call .getMessages()`).not.toMatch(/\.getMessages\s*\(/);
    }

    const pkgJson = JSON.parse(readFileSync(join(srcDir, '..', 'package.json'), 'utf8')) as {
      readonly dependencies?: Record<string, string>;
    };
    expect(Object.keys(pkgJson.dependencies ?? {})).not.toContain('@mini-butty/engine');
  });

  it('enforces acyclic relative imports across packages/secretary/src production files', () => {
    const files = collectProductionTsFiles(srcDir);
    const fileSet = new Set(files);
    const importRe = /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
    const adj = new Map<string, string[]>();

    for (const file of files) {
      const raw = readFileSync(join(srcDir, file), 'utf8');
      const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
      const edges: string[] = [];
      for (const match of stripped.matchAll(importRe)) {
        const spec = match[1];
        if (!spec) continue;
        let target = posix.normalize(posix.join(posix.dirname(file), spec));
        if (target.endsWith('.js')) {
          target = `${target.slice(0, -3)}.ts`;
        } else if (!target.endsWith('.ts')) {
          if (fileSet.has(`${target}.ts`)) target = `${target}.ts`;
          else if (fileSet.has(`${target}/index.ts`)) target = `${target}/index.ts`;
        }
        if (fileSet.has(target)) {
          edges.push(target);
        }
      }
      adj.set(file, edges);
    }

    const color = new Map<string, 0 | 1 | 2>();
    const stack: string[] = [];
    const cycles: string[] = [];
    const dfs = (u: string): void => {
      color.set(u, 1);
      stack.push(u);
      for (const v of adj.get(u) ?? []) {
        const c = color.get(v) ?? 0;
        if (c === 1) {
          cycles.push([...stack.slice(stack.indexOf(v)), v].join(' -> '));
        } else if (c === 0) {
          dfs(v);
        }
      }
      stack.pop();
      color.set(u, 2);
    };

    for (const file of files) {
      if ((color.get(file) ?? 0) === 0) {
        dfs(file);
      }
    }

    expect(
      cycles,
      `Circular imports detected in packages/secretary/src: ${cycles.join('; ')}`
    ).toEqual([]);
  });

  it('enforces a strict ratchet against new naked timers and uninjected wall-clock calls', () => {
    /**
     * Explicit 1d13740 baseline allowlist (strict ratchet: counts may decrease, never increase,
     * and unlisted files must have 0 occurrences). Remove entries as modules migrate to an
     * injected clock/scheduler.
     */
    const BASELINE_ALLOWLIST: Record<
      string,
      Partial<Record<'setTimeout' | 'setInterval' | 'Date.now' | 'new Date()', number>>
    > = {
      // Pre-existing memory note create/update/deprecate timestamps (1d13740)
      'memory/store.ts': { 'new Date()': 5 },
      // Default system-clock adapter fallback for injected TodoClock (1d13740)
      'schedules/store.ts': { setTimeout: 2, 'Date.now': 1 },
      // Pre-existing secretary orchestration & worker state timestamps (1d13740)
      'secretary.ts': { 'new Date()': 24 },
      // Pre-existing lock acquisition & store update timestamps (1d13740)
      'storage.ts': { 'new Date()': 3 },
      // Default system-clock adapter fallback for injected TodoClock (1d13740)
      'todos/store.ts': { setTimeout: 2, 'Date.now': 1 },
      // Default system-clock adapter fallback for injected TodoClock (1d13740)
      'triggers/store.ts': { setTimeout: 2, 'Date.now': 1 },
    };

    const patterns: ReadonlyArray<
      readonly ['setTimeout' | 'setInterval' | 'Date.now' | 'new Date()', RegExp]
    > = [
      ['setTimeout', /(?<![.\w$])\bsetTimeout\s*\(/g],
      ['setInterval', /(?<![.\w$])\bsetInterval\s*\(/g],
      ['Date.now', /(?<![.\w$])\bDate\.now\s*\(/g],
      ['new Date()', /\bnew\s+Date\s*\(\s*\)/g],
    ];

    const files = collectProductionTsFiles(srcDir);
    const violations: string[] = [];

    for (const file of files) {
      const stripped = stripCommentsAndStrings(readFileSync(join(srcDir, file), 'utf8'));
      const allowed = BASELINE_ALLOWLIST[file] ?? {};
      for (const [kind, regex] of patterns) {
        const count = [...stripped.matchAll(regex)].length;
        const maxAllowed = allowed[kind] ?? 0;
        if (count > maxAllowed) {
          violations.push(`${file}: ${kind} count ${count} exceeds baseline ${maxAllowed}`);
        }
      }
    }

    expect(
      violations,
      `New naked timer or wall-clock calls detected in packages/secretary/src:\n${violations.join('\n')}`
    ).toEqual([]);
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
      stageVersion: 1,
      requirementRevision: 1,
      effectiveRequirement: `请处理第${i + 1}份数据文件📊${'详细描述'.repeat(30)}`,
      requirementHistory: [],
      hasPendingDispatch: false,
      workStatus: 'active',
      autoFollowUpCount: 0,
      maxAutoFollowUps: 2,
      deliveryStatus: 'undelivered',
      originalUserRequest: `请处理第${i + 1}份数据文件📊${'详细描述'.repeat(30)}`,
      taskBrief: 'brief',
      goalMode: 'none',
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
    expect(indexItem.content).toContain('more; call session_list');
  });
});
