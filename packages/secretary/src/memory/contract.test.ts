import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  getLastWireUserText,
  getWireToolNames,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSecretaryApp,
  MEMORY_STORE_FILENAME,
  openSecretaryApp,
  SECRETARY_TOOL_NAMES,
  type SecretaryApp,
  type WorkerProfileRegistry,
} from '../index.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'sec-data');
  const workspace = join(root, 'workspace');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(fakeHome, { recursive: true });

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
    memoryPath: join(dataDir, MEMORY_STORE_FILENAME),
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

function makeWorkerProfiles(): WorkerProfileRegistry {
  return {
    'basic-worker': {
      description: 'Minimal worker with zero extra tools',
      systemPrompt: 'Summarize the assigned task cleanly.',
      buildSessionCapabilities: () => ({
        tools: [],
        policy: { allowedTools: [] },
      }),
    },
  };
}

describe('[Contract / M5.1] Real Pi SDK + Mock Magpie compatibility, tool isolation & corrupt-store resilience', () => {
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
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  });

  for (const api of PROTOCOLS) {
    it(`(${api}) keeps memory off by default, preserves legacy M4 reopen with memory:true, and isolates corrupt memory.json during real delegation`, async () => {
      const env = createIsolatedEnv(`mb-m51-e2e-${api}-`);
      cleanups.push(() => env.cleanup());

      const observedWireToolSets: string[][] = [];
      let workerSessionId = '';

      const server = await startMockMagpieServer(async (ctx) => {
        const model = ctx.request.body.model;
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        if (model === 'sec-m51') {
          observedWireToolSets.push([...getWireToolNames(ctx.request)].sort());
          if (userText.includes('DELEGATE_NOW') && toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'call-del-1',
              name: 'session_create',
              args: {
                title: 'M4 Check Task',
                taskBrief: 'Run M4 check',
                capabilityProfileRef: 'basic-worker',
                useGoal: false,
              },
            });
            return;
          }
          if (toolOutputs.length > 0) {
            const parsed = JSON.parse(toolOutputs[0] ?? '{}') as { sessionId?: string };
            if (parsed.sessionId) {
              workerSessionId = parsed.sessionId;
            }
            await sendWireText(ctx, api, ['Delegated M4 Check Task cleanly.']);
            return;
          }
          await sendWireText(ctx, api, ['Secretary ready.']);
          return;
        }

        if (model === 'wrk-m51') {
          await sendWireText(ctx, api, ['WORKER_DONE_OK']);
        }
      });
      servers.push(server);

      const magpie = { baseUrl: server.baseUrl, api, modelId: 'sec-m51', apiKey: 'k' };
      const workerMagpie = { baseUrl: server.baseUrl, api, modelId: 'wrk-m51', apiKey: 'k' };

      // 1. Default-off app runs real M4 delegation without touching memory.json or tools
      const appOff = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-e2e', workspace: env.workspace },
        magpie,
        workerMagpie,
        workerProfiles: makeWorkerProfiles(),
      });
      apps.push(appOff);

      const turn1 = await appOff.send('DELEGATE_NOW');
      expect(turn1.outcome).toBe('completed');
      expect(existsSync(env.memoryPath)).toBe(false);
      for (const toolSet of observedWireToolSets) {
        expect(toolSet).toEqual([...SECRETARY_TOOL_NAMES].sort());
      }
      await appOff.close();

      // 2. Reopen M4 store with memory: true -> no memory.json yet, M4 worker preserved, memory works
      const appOn = await openSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-e2e', workspace: env.workspace },
        magpie,
        workerMagpie,
        workerProfiles: makeWorkerProfiles(),
        memory: true,
      });
      apps.push(appOn);

      const waitForWorker = async (sessionId: string) => {
        for (let i = 0; i < 40; i += 1) {
          const d = await appOn.getWorkDetail(sessionId);
          if (d.result.available) return d;
          await new Promise((r) => setTimeout(r, 25));
        }
        return appOn.getWorkDetail(sessionId);
      };
      const detail = await waitForWorker(workerSessionId);
      expect(detail.result.available).toBe(true);
      expect(detail.result.messages[0]?.text).toBe('WORKER_DONE_OK');

      const [note, chatTurn] = await Promise.all([
        appOn.memory.create({
          title: 'Concurrent With Chat',
          summary: 'Host note alongside M4',
          content: 'Persisted safely',
          category: 'decision',
          scope: { kind: 'general' },
          source: 'user_explicit',
        }),
        appOn.send('Hello secretary'),
      ]);
      expect(note.revision).toBe(1);
      expect(chatTurn.outcome).toBe('completed');

      // Enabling memory: true must NOT inject any memory tools into Secretary wire tools
      const latestTools = observedWireToolSets.at(-1);
      expect(latestTools).toEqual([...SECRETARY_TOOL_NAMES].sort());

      // M5.2 explicit host search & buildContext operate cleanly alongside M4 chat without auto-injection
      const searchRes = await appOn.memory.search({ query: 'Concurrent' });
      expect(searchRes.total).toBe(1);
      expect(searchRes.items[0]?.note.memoryId).toBe(note.memoryId);
      const ctx = await appOn.memory.buildContext();
      expect(ctx.totalActiveCount).toBe(1);
      expect(ctx.profileItems.map((i) => i.memoryId)).toEqual([note.memoryId]);

      await appOn.close();

      // 3. Corrupt memory.json -> reopen with memory: true isolates memory while M4 chat & delegation remain unblocked
      const corruptRaw = '{"formatVersion": 1, "broken": ';
      writeFileSync(env.memoryPath, corruptRaw, 'utf8');

      const appDegraded = await openSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-e2e', workspace: env.workspace },
        magpie,
        workerMagpie,
        workerProfiles: makeWorkerProfiles(),
        memory: true,
      });
      apps.push(appDegraded);

      const st = await appDegraded.memory.status();
      expect(st.enabled).toBe(true);
      expect(st.available).toBe(false);
      expect(st.unavailableReasonCode).toBe('MEMORY_UNAVAILABLE');
      await expect(appDegraded.memory.query()).rejects.toMatchObject({
        code: 'MEMORY_UNAVAILABLE',
      });

      const chatDegraded = await appDegraded.send('DELEGATE_NOW');
      expect(chatDegraded.outcome).toBe('completed');
      const overview = await appDegraded.getWorkOverview();
      expect(overview.workers.length).toBeGreaterThanOrEqual(2);
      expect(readFileSync(env.memoryPath, 'utf8')).toBe(corruptRaw);
    });
  }
});
