import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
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
import { writeJsonAtomically } from './storage.js';

describe('[Unit] Secretary single-source-of-truth Goal projection convergence on reopen', () => {
  const tempRoots: string[] = [];
  const servers: MockMagpieServer[] = [];
  const apps: SecretaryApp[] = [];

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      if (!app.isClosed) {
        await app.close();
      }
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('unidirectionally converges goals.json to match authoritative secretary.json lifecycle on reopen', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mb-sec-goal-ssot-'));
    tempRoots.push(root);
    const dataDir = join(root, 'sec-data');
    const workspace = join(root, 'ws');
    mkdirSync(workspace, { recursive: true });

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = ctx.request.url.includes('responses')
        ? 'openai-responses'
        : 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-ssot') {
        if (userText.includes('DELEGATE_GOAL')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'del_1',
              name: 'delegate_work',
              args: {
                title: 'SSOT Goal',
                taskBrief: 'KEEP_GOAL_ACTIVE',
                capabilityProfileRef: 'goal-worker',
                useGoal: true,
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['delegated']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      // Worker replies without calling goal_complete so goal remains 'active'.
      await sendWireText(ctx, api, ['Worker intermediate output.']);
    });
    servers.push(server);

    const profiles: WorkerProfileRegistry = {
      'goal-worker': {
        goalDeclarationTools: ['goal_complete'],
        buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
      },
    };
    const magpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'sec-ssot',
      apiKey: 'k',
    };
    const workerMagpie = {
      baseUrl: server.baseUrl,
      api: 'openai-completions' as const,
      modelId: 'wrk-ssot',
      apiKey: 'k',
    };

    const app1 = await createSecretaryApp({
      dataDir,
      project: { projectId: 'proj-ssot', workspace },
      magpie,
      workerMagpie,
      workerProfiles: profiles,
    });
    apps.push(app1);

    await app1.send('DELEGATE_GOAL');
    const overview = await app1.getWorkOverview();
    const workerId = overview.workers[0]?.sessionId ?? '';
    expect(workerId).not.toBe('');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const d = await app1.getWorkDetail(workerId);
      if (d.summary.settlement === 'settled') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    await app1.close();

    const secPath = join(dataDir, 'secretary.json');
    const goalsPath = join(dataDir, 'runtime', 'goals.json');
    const cleanSec = readFileSync(secPath, 'utf8');
    const cleanGoals = readFileSync(goalsPath, 'utf8');

    // Case 1: secretary.json committed 'paused' before crash; goals.json still says 'active'.
    // Reopen must converge goals.json -> 'paused' and preserve settled stage (no unsettled_unknown).
    const secPaused = JSON.parse(cleanSec) as {
      workers: Record<string, { lifecycleStatus?: string; pausedAt?: string }>;
    };
    const wPaused = secPaused.workers[workerId];
    if (wPaused) {
      wPaused.lifecycleStatus = 'paused';
      wPaused.pausedAt = new Date().toISOString();
    }
    writeJsonAtomically(secPath, secPaused);

    const appPaused = await openSecretaryApp({
      dataDir,
      project: { projectId: 'proj-ssot', workspace },
      magpie,
      workerMagpie,
      workerProfiles: profiles,
    });
    apps.push(appPaused);

    const detailPaused = await appPaused.getWorkDetail(workerId);
    expect(detailPaused.summary.lifecycleStatus).toBe('paused');
    expect(detailPaused.summary.settlement).toBe('unsettled_unknown');
    expect(detailPaused.goal?.status).toBe('paused');
    await appPaused.close();

    // Case 2: secretary.json says 'active', while goals.json drifted to 'paused'.
    // Reopen must converge goals.json -> 'active' and NEVER overwrite secretary.json to 'paused'.
    writeFileSync(secPath, cleanSec, 'utf8');
    const appActive = await openSecretaryApp({
      dataDir,
      project: { projectId: 'proj-ssot', workspace },
      magpie,
      workerMagpie,
      workerProfiles: profiles,
    });
    apps.push(appActive);

    const detailActive = await appActive.getWorkDetail(workerId);
    expect(detailActive.summary.lifecycleStatus).toBe('active');
    expect(detailActive.summary.settlement).toBe('unsettled_unknown');
    expect(detailActive.goal?.status).toBe('active');
    await appActive.close();

    // Case 3: secretary.json committed 'cancelled' before crash; goals.json still says 'active'.
    // Reopen must converge goals.json -> 'cancelled'.
    writeFileSync(goalsPath, cleanGoals, 'utf8');
    const secCancelled = JSON.parse(cleanSec) as {
      focusedSessionId?: string;
      workers: Record<string, { lifecycleStatus?: string; cancelledAt?: string }>;
    };
    const wCancelled = secCancelled.workers[workerId];
    if (wCancelled) {
      wCancelled.lifecycleStatus = 'cancelled';
      wCancelled.cancelledAt = new Date().toISOString();
    }
    if (secCancelled.focusedSessionId === workerId) {
      delete secCancelled.focusedSessionId;
    }
    writeJsonAtomically(secPath, secCancelled);

    const appCancelled = await openSecretaryApp({
      dataDir,
      project: { projectId: 'proj-ssot', workspace },
      magpie,
      workerMagpie,
      workerProfiles: profiles,
    });
    apps.push(appCancelled);

    const detailCancelled = await appCancelled.getWorkDetail(workerId);
    expect(detailCancelled.summary.lifecycleStatus).toBe('cancelled');
    expect(detailCancelled.goal?.status).toBe('cancelled');
    await appCancelled.close();
  });
});
