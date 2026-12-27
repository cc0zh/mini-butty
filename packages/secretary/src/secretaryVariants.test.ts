import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createIsolatedComputeTool,
  createReadResourceScope,
  createReadTextFileTool,
  ISOLATED_COMPUTE_TOOL_NAME,
  type MagpieApi,
  READ_TEXT_FILE_TOOL_NAME,
} from '@mini-butty/engine';
import {
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSecretaryApp,
  openSecretaryApp,
  type SecretaryApp,
  type WorkerProfileRegistry,
} from './index.js';
import { SECRETARY_STORE_FILENAME, writeJsonAtomically } from './storage.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'sec-data');
  const workspace = join(root, 'workspace');
  const csvDir = join(workspace, 'inputs');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  mkdirSync(csvDir, { recursive: true });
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
    csvDir,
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

function makeWorkerProfiles(csvFiles: readonly string[]): WorkerProfileRegistry {
  return {
    'csv-worker': {
      description: 'Controlled CSV reader and isolated compute analyst',
      buildSessionCapabilities: () => {
        const readScope = createReadResourceScope({ files: csvFiles });
        return {
          tools: [createReadTextFileTool({ scope: readScope }), createIsolatedComputeTool()],
          policy: {
            allowedTools: [READ_TEXT_FILE_TOOL_NAME, ISOLATED_COMPUTE_TOOL_NAME],
          },
        };
      },
    },
  };
}

describe('[Contract Variants] Fast settlement, close drain, empty/BOM/Unicode CSV, multi-work list_works & pre-trace crash', () => {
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
    it(`(${api}) handles empty CSV, UTF-8 BOM + quoted comma CSV, single-char Unicode title, list_works lookup, and close-drain persistence`, async () => {
      const env = createIsolatedEnv(`mb-sec-var-${api}-`);
      cleanups.push(() => env.cleanup());

      const emptyCsv = join(env.csvDir, 'empty.csv');
      const bomCsv = join(env.csvDir, 'bom-quoted.csv');
      writeFileSync(emptyCsv, 'dept,val\n', 'utf8');
      writeFileSync(bomCsv, '\uFEFFdept,val\n"ops, east 🚀", 0 \n"ops, east 🚀", 42.5 \n', 'utf8');

      let foundSeq2SessionId = '';
      const server = await startMockMagpieServer(async (ctx) => {
        const model = ctx.request.body.model;
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        if (model === 'sec-var') {
          if (userText === 'TASK_EMPTY') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'var_del_1',
                name: 'session_create',
                args: {
                  title: '空',
                  taskBrief: `Analyze ${emptyCsv}`,
                },
              });
              return;
            }
            await sendWireText(ctx, api, ['dispatched_empty']);
            return;
          }

          if (userText === 'TASK_BOM') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'var_del_2',
                name: 'session_create',
                args: {
                  title: '算',
                  taskBrief: `Analyze ${bomCsv}`,
                },
              });
              return;
            }
            await sendWireText(ctx, api, ['dispatched_bom']);
            return;
          }

          if (userText === 'FIND_SECOND_WORK') {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'var_list_2',
                name: 'session_list',
                args: { query: '#2' },
              });
              return;
            }
            const listed = JSON.parse(toolOutputs[0] ?? '{}') as {
              items: Array<{ sessionId: string; assignmentSeq: number; title: string }>;
            };
            foundSeq2SessionId = listed.items[0]?.sessionId ?? '';
            if (toolOutputs.length === 1) {
              await sendWireToolCall(ctx, api, {
                id: 'var_read_2',
                name: 'session_read',
                args: { sessionId: foundSeq2SessionId, view: 'result' },
              });
              return;
            }
            await sendWireText(ctx, api, [toolOutputs[1] ?? '']);
            return;
          }

          await sendWireText(ctx, api, ['ok']);
          return;
        }

        // Worker: immediate fast response (tests fast settlement + close drain)
        if (userText.startsWith('Analyze ')) {
          const targetPath = userText.slice('Analyze '.length).trim();
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'var_wk_read',
              name: READ_TEXT_FILE_TOOL_NAME,
              args: { path: targetPath },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            await sendWireToolCall(ctx, api, {
              id: 'var_wk_calc',
              name: ISOLATED_COMPUTE_TOOL_NAME,
              args: {
                input: { raw: toolOutputs[0] },
                code: `
                  const clean = input.raw.replace(/^\\uFEFF/, '');
                  const lines = clean.trim().split(/\\r?\\n/).slice(1).filter(Boolean);
                  let total = 0;
                  for (const line of lines) {
                    const lastComma = line.lastIndexOf(',');
                    total += Number(line.slice(lastComma + 1).trim());
                  }
                  return { rowCount: lines.length, total };
                `,
              },
            });
            return;
          }
          const calc = JSON.parse(toolOutputs[1] ?? '{}') as {
            value: { rowCount: number; total: number };
          };
          await sendWireText(ctx, api, [`rows=${calc.value.rowCount},total=${calc.value.total}`]);
          return;
        }

        await sendWireText(ctx, api, ['worker_ok']);
      });
      servers.push(server);

      const app = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-var', workspace: env.workspace },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-var', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'wrk-var', apiKey: 'k' },
        workerProfiles: makeWorkerProfiles([emptyCsv, bomCsv]),
        autoReview: false,
      });
      apps.push(app);

      await app.send('TASK_EMPTY');
      await app.send('TASK_BOM');

      // Wait for both fast workers to finish executing before closing
      const dl = Date.now() + 5000;
      while (Date.now() < dl) {
        const ov = await app.getWorkOverview();
        if (ov.workers.length === 2 && ov.workers.every((w) => w.settlement === 'settled')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      // Close drains any queued store writes before releasing locks
      await app.close();

      // Reopen using workspace formatting variant (trailing slashes)
      const wsVariant = `${env.workspace.replace(/\\/g, '/')}///`;
      const reopened = await openSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: 'proj-var', workspace: wsVariant },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'sec-var', apiKey: 'k' },
        workerMagpie: { baseUrl: server.baseUrl, api, modelId: 'wrk-var', apiKey: 'k' },
        workerProfiles: makeWorkerProfiles([emptyCsv, bomCsv]),
        autoReview: false,
      });
      apps.push(reopened);

      const overview = await reopened.getWorkOverview();
      expect(overview.workers).toHaveLength(2);
      const w1 = overview.workers.find((w) => w.assignmentSeq === 1);
      const w2 = overview.workers.find((w) => w.assignmentSeq === 2);
      expect(w1?.settlement).toBe('settled');
      expect(w2?.settlement).toBe('settled');

      const d1 = await reopened.getWorkDetail(w1?.sessionId ?? '');
      expect(d1.result.available).toBe(true);
      expect(d1.result.messages[0]?.text).toBe('rows=0,total=0');

      const findRes = await reopened.send('FIND_SECOND_WORK');
      expect(foundSeq2SessionId).toBe(w2?.sessionId);
      const parsed2 = (
        JSON.parse(findRes.text) as {
          result: {
            available: boolean;
            messages: Array<{ text: string }>;
          };
        }
      ).result;
      expect(parsed2.available).toBe(true);
      expect(parsed2.messages[0]?.text).toBe('rows=2,total=42.5');
    });
  }

  it('marks pre-trace pending crash without executionId as unsettled_unknown on reopen without auto-replay', async () => {
    const env = createIsolatedEnv('mb-sec-pretrace-');
    cleanups.push(() => env.cleanup());

    let workerHttp = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      if (ctx.request.body.model === 'wrk-pt') {
        workerHttp += 1;
        await sendWireText(ctx, 'openai-completions', ['should_never_run']);
        return;
      }
      const userText = getLastWireUserText(ctx, 'openai-completions');
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');
      if (userText === 'CREATE_WORKER') {
        if (toolOutputs.length === 0) {
          await sendWireToolCall(ctx, 'openai-completions', {
            id: 'pt_del',
            name: 'session_create',
            args: { title: 'PreTraceCrash', taskBrief: 'initial' },
          });
          return;
        }
        await sendWireText(ctx, 'openai-completions', ['created']);
        return;
      }
      await sendWireText(ctx, 'openai-completions', ['ok']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-pt', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-pt',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-pt',
        apiKey: 'k',
      },
      workerProfiles: makeWorkerProfiles([]),
      autoReview: false,
    });
    apps.push(app);

    await app.send('CREATE_WORKER');
    const overview = await app.getWorkOverview();
    const wid = overview.workers[0]?.sessionId ?? '';
    const dl = Date.now() + 5000;
    while (Date.now() < dl) {
      const d = await app.getWorkDetail(wid);
      if (d.summary.settlement === 'settled') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    await app.close();

    // Inject a stage 2 pending record without executionId (simulating queued crash before execution)
    const storePath = join(env.dataDir, SECRETARY_STORE_FILENAME);
    const store = JSON.parse(readFileSync(storePath, 'utf8')) as {
      workers: Record<
        string,
        {
          currentStageVersion: number;
          stages: Array<Record<string, unknown>>;
        }
      >;
    };
    const rec = store.workers[wid];
    if (rec) {
      rec.currentStageVersion = 2;
      rec.stages.push({
        stageVersion: 2,
        deliveryId: 'lost-queued-delivery-uuid',
        originalUserRequest: 'Lost queued request',
        taskBrief: 'Never executed',
        acceptedAt: new Date().toISOString(),
        settlement: 'pending',
        assistantEntryIds: [],
        toolFailures: [],
      });
      writeJsonAtomically(storePath, store);
    }

    const callsBefore = workerHttp;
    const reopened = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-pt', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-pt',
        apiKey: 'k',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-pt',
        apiKey: 'k',
      },
      workerProfiles: makeWorkerProfiles([]),
      autoReview: false,
    });
    apps.push(reopened);

    expect(workerHttp).toBe(callsBefore);
    const detail = await reopened.getWorkDetail(wid);
    expect(detail.summary.settlement).toBe('unsettled_unknown');
    expect(detail.result.available).toBe(false);
    expect(detail.result.verificationStatus).toBe('unsettled_unknown');
  });
});
