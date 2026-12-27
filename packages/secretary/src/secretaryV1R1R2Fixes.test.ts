import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MagpieApi } from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createSecretaryApp, openSecretaryApp } from './index.js';
import type { SecretaryApp, SecretaryDeliveryRecord } from './types.js';

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'sec-data');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  return {
    root,
    dataDir,
    workspace,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe('[V1 R1/R2 Fixes] bundle failed-inspected delivery, scoped preview partial vs full-claim guard, status-notice vs delivered, legacy inspectedLevel', () => {
  const cleanups: Array<() => void> = [];
  const apps: SecretaryApp[] = [];
  const servers: MockMagpieServer[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app && !app.isClosed) {
        await app.close().catch(() => undefined);
      }
    }
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await server.close().catch(() => undefined);
      }
    }
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      try {
        fn?.();
      } catch {
        // ignore cleanup errors
      }
    }
  });

  it('R1: bundle with 2 valid fully-read + 1 failed (failure facts read) preserves grounded partial prose regardless of member order', async () => {
    for (const failFirst of [false, true]) {
      const env = createIsolatedEnv(`mb-r1-ord-${failFirst ? 'first' : 'last'}-`);
      cleanups.push(() => env.cleanup());

      const ids: string[] = [];
      const delivered = createDeferred<SecretaryDeliveryRecord>();
      const gate = createDeferred<void>();

      const server = await startMockMagpieServer(async (ctx) => {
        const api: MagpieApi = 'openai-completions';
        const model = ctx.request.body.model;
        const userText = getLastWireUserText(ctx, api);
        const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

        if (model === 'sec-r1') {
          if (userText === 'GO_3') {
            if (toolOutputs.length < 3) {
              const idx = toolOutputs.length;
              const isFail = failFirst ? idx === 0 : idx === 2;
              await sendWireToolCall(ctx, api, {
                id: `r1_c_${idx}`,
                name: 'session_create',
                args: {
                  title: isFail ? 'FailItem' : `ValidItem${idx + 1}`,
                  taskBrief: isFail ? 'FAIL_HTTP_500' : `VALID_TASK_${idx + 1}`,
                },
              });
              return;
            }
            if (toolOutputs.length === 3) {
              for (let i = 0; i < 3; i += 1) {
                ids.push((JSON.parse(toolOutputs[i] ?? '{}') as { sessionId: string }).sessionId);
              }
              await sendWireToolCall(ctx, api, {
                id: 'r1_wf',
                name: 'session_control',
                args: {
                  sessionId: ids[0],
                  action: 'wait_for',
                  waitForSessionIds: [ids[1], ids[2]],
                },
              });
              return;
            }
            await sendWireText(ctx, api, ['bundled']);
            return;
          }
          if (userText.includes('Combined delivery ready')) {
            if (toolOutputs.length < 3) {
              const targetId = ids[toolOutputs.length];
              await sendWireToolCall(ctx, api, {
                id: `r1_rd_${toolOutputs.length}`,
                name: 'session_read',
                args: { sessionId: targetId, view: 'result' },
              });
              return;
            }
            await sendWireText(ctx, api, [
              '两项有效成果已完成；FailItem 因 HTTP 500 失败（已核实失败原因）。',
            ]);
            return;
          }
          await sendWireText(ctx, api, ['ok']);
          return;
        }

        await gate.promise;
        if (userText.includes('FAIL_HTTP_500')) {
          ctx.sendJsonError(500, 'synthetic failure');
          return;
        }
        await sendWireText(ctx, api, [`OK_${userText}`]);
      });
      servers.push(server);

      const app = await createSecretaryApp({
        dataDir: env.dataDir,
        project: { projectId: `proj-r1-${failFirst ? 'f' : 'l'}`, workspace: env.workspace },
        magpie: {
          baseUrl: server.baseUrl,
          api: 'openai-completions',
          modelId: 'sec-r1',
          apiKey: 'mock-key',
        },
        workerMagpie: {
          baseUrl: server.baseUrl,
          api: 'openai-completions',
          modelId: 'wrk-r1',
          apiKey: 'mock-key',
        },
        workerProfiles: {
          std: {
            description: 'Standard worker',
            buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
          },
        },
      });
      apps.push(app);
      app.subscribe((ev) => {
        if (ev.type === 'work_delivered') delivered.resolve(ev.delivery);
      });

      await app.send('GO_3');
      gate.resolve();
      const rec = await withTimeout(delivered.promise, 10_000, 'r1 delivered');

      expect(rec.kind).toBe('partial');
      expect(rec.inspected).toBe(true);
      expect(rec.verificationStatus).toBe('available_assistant_output');
      expect(rec.summary).toBe('两项有效成果已完成；FailItem 因 HTTP 500 失败（已核实失败原因）。');
      expect(rec.summary).not.toContain('存在未完整读取核对的有效来源');
    }
  });

  it('R1 counter-examples: unread valid member stays undelivered & blocks prose; unread failed member reports failure-facts-unread accurately; all-failed stays failed', async () => {
    const env = createIsolatedEnv('mb-r1-neg-');
    cleanups.push(() => env.cleanup());

    let ids: string[] = [];
    let allFailIds: string[] = [];
    let unreadFailIds: string[] = [];
    const delivered = new Map<string, SecretaryDeliveryRecord>();
    const gate = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-r1') {
        if (userText === 'GO_UNREAD_VALID') {
          if (toolOutputs.length < 3) {
            const idx = toolOutputs.length;
            await sendWireToolCall(ctx, api, {
              id: `uv_c_${idx}`,
              name: 'session_create',
              args: {
                title: idx === 2 ? 'UV_Fail' : `UV_Ok_${idx + 1}`,
                taskBrief: idx === 2 ? 'FAIL_NOW' : `UV_OK_${idx + 1}`,
              },
            });
            return;
          }
          if (toolOutputs.length === 3) {
            ids = [0, 1, 2].map(
              (i) => (JSON.parse(toolOutputs[i] ?? '{}') as { sessionId: string }).sessionId
            );
            await sendWireToolCall(ctx, api, {
              id: 'uv_wf',
              name: 'session_control',
              args: { sessionId: ids[0], action: 'wait_for', waitForSessionIds: [ids[1], ids[2]] },
            });
            return;
          }
          await sendWireText(ctx, api, ['bundled']);
          return;
        }
        if (userText === 'GO_UNREAD_FAIL') {
          if (toolOutputs.length < 2) {
            const idx = toolOutputs.length;
            await sendWireToolCall(ctx, api, {
              id: `uf_c_${idx}`,
              name: 'session_create',
              args: {
                title: idx === 1 ? 'UF_Fail' : 'UF_Ok',
                taskBrief: idx === 1 ? 'FAIL_NOW' : 'UF_OK',
              },
            });
            return;
          }
          if (toolOutputs.length === 2) {
            unreadFailIds = [0, 1].map(
              (i) => (JSON.parse(toolOutputs[i] ?? '{}') as { sessionId: string }).sessionId
            );
            await sendWireToolCall(ctx, api, {
              id: 'uf_wf',
              name: 'session_control',
              args: {
                sessionId: unreadFailIds[0],
                action: 'wait_for',
                waitForSessionIds: [unreadFailIds[1]],
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['bundled']);
          return;
        }
        if (userText === 'GO_ALL_FAIL') {
          if (toolOutputs.length < 2) {
            const idx = toolOutputs.length;
            await sendWireToolCall(ctx, api, {
              id: `af_c_${idx}`,
              name: 'session_create',
              args: { title: `AF_${idx}`, taskBrief: 'FAIL_NOW' },
            });
            return;
          }
          if (toolOutputs.length === 2) {
            allFailIds = [0, 1].map(
              (i) => (JSON.parse(toolOutputs[i] ?? '{}') as { sessionId: string }).sessionId
            );
            await sendWireToolCall(ctx, api, {
              id: 'af_wf',
              name: 'session_control',
              args: {
                sessionId: allFailIds[0],
                action: 'wait_for',
                waitForSessionIds: [allFailIds[1]],
              },
            });
            return;
          }
          await sendWireText(ctx, api, ['bundled']);
          return;
        }
        if (userText.includes('Combined delivery ready')) {
          if (userText.includes('UV_Ok_1')) {
            // Read #1 (valid) and #3 (failed), SKIP #2 (valid)!
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'uv_rd0',
                name: 'session_read',
                args: { sessionId: ids[0], view: 'result' },
              });
              return;
            }
            if (toolOutputs.length === 1) {
              await sendWireToolCall(ctx, api, {
                id: 'uv_rd2',
                name: 'session_read',
                args: { sessionId: ids[2], view: 'result' },
              });
              return;
            }
            await sendWireText(ctx, api, ['SHOULD_BLOCK_UNREAD_UV2']);
            return;
          }
          if (userText.includes('UF_Ok')) {
            // Read #1 (valid), SKIP #2 (failed)!
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'uf_rd0',
                name: 'session_read',
                args: { sessionId: unreadFailIds[0], view: 'result' },
              });
              return;
            }
            await sendWireText(ctx, api, ['SHOULD_NOT_IGNORE_UNREAD_FAIL']);
            return;
          }
          if (userText.includes('AF_0')) {
            if (toolOutputs.length < 2) {
              await sendWireToolCall(ctx, api, {
                id: `af_rd_${toolOutputs.length}`,
                name: 'session_read',
                args: { sessionId: allFailIds[toolOutputs.length], view: 'result' },
              });
              return;
            }
            await sendWireText(ctx, api, ['PHANTOM_ALL_FAIL_SUCCESS']);
            return;
          }
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      await gate.promise;
      if (userText.includes('FAIL_NOW')) {
        ctx.sendJsonError(500, 'synthetic failure');
        return;
      }
      await sendWireText(ctx, api, [`OK_${userText}`]);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-r1-neg', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-r1',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-r1',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') {
        delivered.set(ev.delivery.bundleId ?? ev.delivery.sessionId, ev.delivery);
      }
    });

    await app.send('GO_UNREAD_VALID');
    await app.send('GO_UNREAD_FAIL');
    await app.send('GO_ALL_FAIL');
    gate.resolve();

    await withTimeout(
      new Promise<void>((resolve) => {
        const t = setInterval(() => {
          if (delivered.size >= 3) {
            clearInterval(t);
            resolve();
          }
        }, 40);
      }),
      10_000,
      'all 3 r1 counter-example bundles'
    );

    const vals = [...delivered.values()];
    const uv = vals.find((d) => d.sources?.some((s) => s.title === 'UV_Ok_1'));
    expect(uv?.kind).toBe('partial');
    expect(uv?.summary).not.toContain('SHOULD_BLOCK_UNREAD_UV2');
    expect(uv?.summary).toContain('未完整读取核对的有效来源');
    // Crucial R2/status-notice invariant: unread valid member MUST stay undelivered!
    expect((await app.getWorkDetail(ids[1] ?? '')).summary.deliveryStatus).toBe('undelivered');

    const uf = vals.find((d) => d.sources?.some((s) => s.title === 'UF_Ok'));
    expect(uf?.kind).toBe('partial');
    expect(uf?.summary).not.toContain('SHOULD_NOT_IGNORE_UNREAD_FAIL');
    expect(uf?.summary).toContain('未读取失败事实');

    const af = vals.find((d) => d.sources?.some((s) => s.title === 'AF_0'));
    expect(af?.kind).toBe('failed');
    expect(af?.summary).not.toContain('PHANTOM_ALL_FAIL_SUCCESS');
  });

  it('R2: scoped preview partial delivers accurate local answer without forcing full read; unacknowledged full claim triggers max 1 scope check, blocks prose, and keeps deliveryStatus undelivered; self-read completion upgrades to completed', async () => {
    const env = createIsolatedEnv('mb-r2-');
    cleanups.push(() => env.cleanup());

    const longBody = `KEY_FACT=42; ${'EXTRA_DETAIL_SEGMENT_'.repeat(30)}END_MARKER`;
    let scopedWid = '';
    let badClaimWid = '';
    let upgradeWid = '';
    let scopeChecksOnBadClaim = 0;
    const deliveries = new Map<string, SecretaryDeliveryRecord>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-r2') {
        if (userText === 'GO_SCOPED') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'r2_c1',
              name: 'session_create',
              args: { title: 'ScopedLocal', taskBrief: 'GET_KEY_FACT' },
            });
            return;
          }
          scopedWid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'GO_BAD_CLAIM') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'r2_c2',
              name: 'session_create',
              args: { title: 'BadFullClaim', taskBrief: 'GET_ALL' },
            });
            return;
          }
          badClaimWid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'GO_UPGRADE') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'r2_c3',
              name: 'session_create',
              args: { title: 'UpgradeFull', taskBrief: 'GET_UPGRADE' },
            });
            return;
          }
          upgradeWid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText.includes('[HOST_SCOPE_CHECK]')) {
          if (userText.includes('BadFullClaim')) {
            scopeChecksOnBadClaim += 1;
            await sendWireText(ctx, api, ['STILL_CLAIMING_FULL_WITHOUT_READING']);
            return;
          }
          if (userText.includes('UpgradeFull')) {
            const entryId = /entryId=([A-Za-z0-9._-]+)/.exec(userText)?.[1] ?? '';
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'r2_u_cont',
                name: 'session_read',
                args: {
                  sessionId: upgradeWid,
                  view: 'message',
                  entryId,
                  offset: 60,
                  maxChars: 5000,
                },
              });
              return;
            }
            await sendWireText(ctx, api, ['FULL_UPGRADED_KEY_FACT=42_AND_END_MARKER']);
            return;
          }
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (userText.includes('ScopedLocal')) {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'r2_rd1',
                name: 'session_read',
                args: { sessionId: scopedWid, view: 'result', previewMaxChars: 60 },
              });
              return;
            }
            await sendWireText(ctx, api, ['[[SCOPED_PARTIAL]] 已读预览确认 KEY_FACT=42。']);
            return;
          }
          if (userText.includes('BadFullClaim')) {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'r2_rd2',
                name: 'session_read',
                args: { sessionId: badClaimWid, view: 'result', previewMaxChars: 60 },
              });
              return;
            }
            await sendWireText(ctx, api, ['CLAIM_ALL_VERIFIED_OK']);
            return;
          }
          if (userText.includes('UpgradeFull')) {
            if (toolOutputs.length === 0) {
              await sendWireToolCall(ctx, api, {
                id: 'r2_rd3',
                name: 'session_read',
                args: { sessionId: upgradeWid, view: 'result', previewMaxChars: 60 },
              });
              return;
            }
            await sendWireText(ctx, api, ['INITIAL_UNCHECKED_CLAIM']);
            return;
          }
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      await sendWireText(ctx, api, [longBody]);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-r2', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-r2',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-r2',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') {
        deliveries.set(ev.delivery.sessionId, ev.delivery);
      }
    });

    await app.send('GO_SCOPED');
    await app.send('GO_BAD_CLAIM');
    await app.send('GO_UPGRADE');

    await withTimeout(
      new Promise<void>((resolve) => {
        const t = setInterval(() => {
          if (deliveries.size >= 3) {
            clearInterval(t);
            resolve();
          }
        }, 40);
      }),
      10_000,
      'all 3 r2 deliveries'
    );

    const dScoped = deliveries.get(scopedWid);
    expect(dScoped?.kind).toBe('partial');
    expect(dScoped?.inspected).toBe(false);
    expect(dScoped?.inspectionScope).toBe('preview');
    expect(dScoped?.summary).toContain('KEY_FACT=42');
    expect(dScoped?.summary).not.toContain('[[SCOPED_PARTIAL]]');
    expect(dScoped?.summary).not.toContain('可回复让我读完');
    expect((await app.getWorkDetail(scopedWid)).summary.deliveryStatus).toBe('delivered');

    const dBad = deliveries.get(badClaimWid);
    expect(scopeChecksOnBadClaim).toBe(1);
    expect(dBad?.kind).toBe('partial');
    expect(dBad?.inspected).toBe(false);
    expect(dBad?.summary).not.toContain('CLAIM_ALL_VERIFIED_OK');
    expect(dBad?.summary).not.toContain('STILL_CLAIMING_FULL_WITHOUT_READING');
    // Status notice MUST NOT mark the deliverable as delivered!
    expect((await app.getWorkDetail(badClaimWid)).summary.deliveryStatus).toBe('undelivered');

    const dUp = deliveries.get(upgradeWid);
    expect(dUp?.kind).toBe('completed');
    expect(dUp?.inspected).toBe(true);
    expect(dUp?.inspectionScope).toBe('full');
    expect(dUp?.summary).toBe('FULL_UPGRADED_KEY_FACT=42_AND_END_MARKER');
    expect((await app.getWorkDetail(upgradeWid)).summary.deliveryStatus).toBe('delivered');
  });

  it('Adjacent: legacy disk record with inspectedExecutionId but no inspectedLevel is treated as preview (NOT full) on reopen', async () => {
    const env = createIsolatedEnv('mb-adj-legacy-');
    cleanups.push(() => env.cleanup());

    let wid = '';
    let wid2 = '';
    const delivered = createDeferred<SecretaryDeliveryRecord>();
    const reopenedDelivered = createDeferred<SecretaryDeliveryRecord>();
    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-adj') {
        if (userText === 'GO') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'ad_c',
              name: 'session_create',
              args: { title: 'LegacyRec', taskBrief: 'TASK_LEG' },
            });
            return;
          }
          wid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText === 'GO_PARTNER') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'ad_c2',
              name: 'session_create',
              args: { title: 'PartnerNew', taskBrief: 'TASK_P2' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            wid2 = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
            await sendWireToolCall(ctx, api, {
              id: 'ad_wf',
              name: 'session_control',
              args: { sessionId: wid, action: 'wait_for', waitForSessionIds: [wid2] },
            });
            return;
          }
          await sendWireText(ctx, api, ['bundled']);
          return;
        }
        if (userText.includes('Combined delivery ready')) {
          // Read only partner, skip re-reading legacy `wid`.
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'ad_rd2',
              name: 'session_read',
              args: { sessionId: wid2, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['SHOULD_NOT_ASSUME_LEGACY_FULL']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'ad_rd',
              name: 'session_read',
              args: { sessionId: wid, view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['DONE_LEG']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }
      await sendWireText(ctx, api, ['LEG_BODY']);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-adj-leg', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-adj',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-adj',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') delivered.resolve(ev.delivery);
    });
    await app.send('GO');
    await withTimeout(delivered.promise, 10_000, 'leg delivered');
    await app.close();

    // Simulate a pre-V1 e2d092d record lacking `inspectedLevel`.
    const storePath = join(env.dataDir, 'secretary.json');
    const raw = JSON.parse(readFileSync(storePath, 'utf8')) as {
      workers: Record<string, { stages: Array<Record<string, unknown>> }>;
    };
    const stage = raw.workers[wid]?.stages[0];
    if (stage) {
      stage.inspectedLevel = undefined;
      stage.deliveryStatus = 'undelivered';
    }
    writeFileSync(storePath, JSON.stringify(raw, null, 2), 'utf8');

    const reopened = await openSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-adj-leg', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-adj',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-adj',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
    });
    apps.push(reopened);
    reopened.subscribe((ev) => {
      if (ev.type === 'work_delivered') reopenedDelivered.resolve(ev.delivery);
    });

    await reopened.send('GO_PARTNER');
    const rec = await withTimeout(reopenedDelivered.promise, 10_000, 'reopened bundle');
    const legacySource = rec.sources?.find((s) => s.sessionId === wid);
    expect(legacySource?.inspectionScope).toBe('preview');
    expect(legacySource?.inspected).toBe(false);
    expect(rec.kind).toBe('partial');
    expect(rec.summary).not.toContain('SHOULD_NOT_ASSUME_LEGACY_FULL');
    expect((await reopened.getWorkDetail(wid)).summary.resultAvailable).toBe(true);
  });

  it('R2 variant: stopWork during [HOST_SCOPE_CHECK] suppresses late delivery cleanly', async () => {
    const env = createIsolatedEnv('mb-r2-stop-sc-');
    cleanups.push(() => env.cleanup());

    const longBody = `ITEM=99; ${'FILLER_SEGMENT_'.repeat(30)}END`;
    let wid = '';
    const scopeCheckEntered = createDeferred<void>();
    const scopeCheckRelease = createDeferred<void>();
    const deliveries: SecretaryDeliveryRecord[] = [];

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-completions';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-r2s') {
        if (userText === 'GO') {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'rs_c',
              name: 'session_create',
              args: { title: 'StopDuringScope', taskBrief: 'TASK_STOP_SC' },
            });
            return;
          }
          wid = (JSON.parse(toolOutputs[0] ?? '{}') as { sessionId: string }).sessionId;
          await sendWireText(ctx, api, ['started']);
          return;
        }
        if (userText.includes('[HOST_SCOPE_CHECK]')) {
          scopeCheckEntered.resolve();
          await scopeCheckRelease.promise;
          if (ctx.rawResponse.writableEnded || ctx.rawResponse.destroyed) return;
          await sendWireText(ctx, api, ['[[SCOPED_PARTIAL]] LATE_ANSWER_AFTER_STOP']);
          return;
        }
        if (userText.includes('[BACKGROUND_EVENT')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'rs_rd',
              name: 'session_read',
              args: { sessionId: wid, view: 'result', previewMaxChars: 50 },
            });
            return;
          }
          await sendWireText(ctx, api, ['INITIAL_UNCHECKED']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }
      await sendWireText(ctx, api, [longBody]);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-r2-sc', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'sec-r2s',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'wrk-r2s',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') deliveries.push(ev.delivery);
    });

    await app.send('GO');
    await withTimeout(scopeCheckEntered.promise, 10_000, 'scope check entered');
    await app.stopWork(wid, { reason: 'cancelled during scope check' });
    scopeCheckRelease.resolve();
    await new Promise((r) => setTimeout(r, 250));

    expect(deliveries).toHaveLength(0);
    expect((await app.getWorkDetail(wid)).summary.deliveryStatus).toBe('undelivered');
  });

  it('R1 variant (openai-responses): bundle with stopped + valid + failed(read) preserves grounded partial prose', async () => {
    const env = createIsolatedEnv('mb-r1-resp-');
    cleanups.push(() => env.cleanup());

    let ids: string[] = [];
    const delivered = createDeferred<SecretaryDeliveryRecord>();
    const gate = createDeferred<void>();

    const server = await startMockMagpieServer(async (ctx) => {
      const api: MagpieApi = 'openai-responses';
      const model = ctx.request.body.model;
      const userText = getLastWireUserText(ctx, api);
      const toolOutputs = getWireToolOutputsSinceLastUser(ctx, api);

      if (model === 'sec-r1r') {
        if (userText === 'GO_MIX') {
          if (toolOutputs.length < 3) {
            const idx = toolOutputs.length;
            await sendWireToolCall(ctx, api, {
              id: `rm_c_${idx}`,
              name: 'session_create',
              args: {
                title: idx === 0 ? 'StoppedM' : idx === 1 ? 'ValidM' : 'FailedM',
                taskBrief: idx === 2 ? 'FAIL_500' : `TASK_M_${idx}`,
              },
            });
            return;
          }
          if (toolOutputs.length === 3) {
            ids = [0, 1, 2].map(
              (i) => (JSON.parse(toolOutputs[i] ?? '{}') as { sessionId: string }).sessionId
            );
            await sendWireToolCall(ctx, api, {
              id: 'rm_wf',
              name: 'session_control',
              args: { sessionId: ids[0], action: 'wait_for', waitForSessionIds: [ids[1], ids[2]] },
            });
            return;
          }
          await sendWireText(ctx, api, ['bundled']);
          return;
        }
        if (userText.includes('Combined delivery ready')) {
          if (toolOutputs.length === 0) {
            await sendWireToolCall(ctx, api, {
              id: 'rm_rd1',
              name: 'session_read',
              args: { sessionId: ids[1], view: 'result' },
            });
            return;
          }
          if (toolOutputs.length === 1) {
            await sendWireToolCall(ctx, api, {
              id: 'rm_rd2',
              name: 'session_read',
              args: { sessionId: ids[2], view: 'result' },
            });
            return;
          }
          await sendWireText(ctx, api, ['ValidM 已完成；FailedM 已核实失败；StoppedM 已排除。']);
          return;
        }
        await sendWireText(ctx, api, ['ok']);
        return;
      }

      await gate.promise;
      if (userText.includes('FAIL_500')) {
        ctx.sendJsonError(500, 'synthetic failure');
        return;
      }
      await sendWireText(ctx, api, [`RESP_OK_${userText}`]);
    });
    servers.push(server);

    const app = await createSecretaryApp({
      dataDir: env.dataDir,
      project: { projectId: 'proj-r1-resp', workspace: env.workspace },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-responses',
        modelId: 'sec-r1r',
        apiKey: 'mock-key',
      },
      workerMagpie: {
        baseUrl: server.baseUrl,
        api: 'openai-responses',
        modelId: 'wrk-r1r',
        apiKey: 'mock-key',
      },
      workerProfiles: {
        std: {
          description: 'Standard worker',
          buildSessionCapabilities: () => ({ tools: [], policy: { allowedTools: [] } }),
        },
      },
    });
    apps.push(app);
    app.subscribe((ev) => {
      if (ev.type === 'work_delivered') delivered.resolve(ev.delivery);
    });

    await app.send('GO_MIX');
    await app.stopWork(ids[0] ?? '', { reason: 'user stopped' });
    gate.resolve();

    const rec = await withTimeout(delivered.promise, 10_000, 'r1 mix delivered');
    expect(rec.kind).toBe('partial');
    expect(rec.verificationStatus).toBe('available_assistant_output');
    expect(rec.summary).toBe('ValidM 已完成；FailedM 已核实失败；StoppedM 已排除。');
    expect((await app.getWorkDetail(ids[0] ?? '')).summary.deliveryStatus).toBe('undelivered');
    expect((await app.getWorkDetail(ids[1] ?? '')).summary.deliveryStatus).toBe('delivered');
    expect((await app.getWorkDetail(ids[2] ?? '')).summary.deliveryStatus).toBe('delivered');
  });
});
