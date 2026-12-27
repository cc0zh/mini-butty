import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createReadResourceScope,
  createReadTextFileTool,
  type MagpieApi,
  READ_TEXT_FILE_TOOL_NAME,
} from '@mini-butty/engine';
import {
  getWireToolNames,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionRuntime, type SessionRuntime } from './index.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

describe('[Runtime Contract] M3.1 workspace logical identity, zero implicit cwd, and session isolation', () => {
  const tempRoots: string[] = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  function createExactTempRoot(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const rt of runtimes.splice(0)) {
      if (!rt.isClosed) {
        await rt.close();
      }
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const api of PROTOCOLS) {
    it(`(${api}) keeps project.workspace logical (allows non-directory), never grants implicit cwd/workspace read, and isolates shared-workspace sessions`, async () => {
      const root = createExactTempRoot(`mb-m31-rt-${api}-`);
      const dataDir = join(root, 'runtime-data');
      const realWorkspaceDir = join(root, 'real-workspace');
      const inputDir = join(root, 'authorized-input');
      mkdirSync(realWorkspaceDir);
      mkdirSync(inputDir);

      const workspaceSecret = join(realWorkspaceDir, 'workspace-secret.txt');
      const docA = join(inputDir, 'doc-a.txt');
      const docB = join(root, 'doc-b.txt');
      writeFileSync(workspaceSecret, 'WORKSPACE_SECRET_9900', 'utf8');
      writeFileSync(docA, 'Authorized Dir Doc A', 'utf8');
      writeFileSync(docB, 'Authorized File B', 'utf8');

      const openSpy = vi.spyOn(fsPromises, 'open');

      let reqIndex = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        reqIndex += 1;
        if (reqIndex === 1) {
          // Session 1 (non-directory workspace, authorized inputDir + docB)
          expect(getWireToolNames(ctx.request)).toEqual([READ_TEXT_FILE_TOOL_NAME]);
          await sendWireToolCall(ctx, api, {
            id: 's1_read_ws',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: workspaceSecret },
          });
          return;
        }
        if (reqIndex === 2) {
          const outputs = getWireToolOutputsSinceLastUser(ctx, api);
          expect(outputs.at(-1)).toContain('RESOURCE_ACCESS_DENIED');
          expect(outputs.at(-1)).not.toContain('WORKSPACE_SECRET_9900');
          await sendWireToolCall(ctx, api, {
            id: 's1_read_a',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: 'doc-a.txt' },
          });
          return;
        }
        if (reqIndex === 3) {
          const outputs = getWireToolOutputsSinceLastUser(ctx, api);
          expect(outputs.at(-1)).toContain('Authorized Dir Doc A');
          await sendWireText(ctx, api, ['S1 done.']);
          return;
        }
        if (reqIndex === 4) {
          // Session 2 shares exact same realWorkspaceDir as project.workspace, but only authorizes docB!
          await sendWireToolCall(ctx, api, {
            id: 's2_try_ws',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: workspaceSecret },
          });
          return;
        }
        if (reqIndex === 5) {
          const outputs = getWireToolOutputsSinceLastUser(ctx, api);
          expect(outputs.at(-1)).toContain('RESOURCE_ACCESS_DENIED');
          await sendWireToolCall(ctx, api, {
            id: 's2_try_doc_a',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: docA },
          });
          return;
        }
        if (reqIndex === 6) {
          const outputs = getWireToolOutputsSinceLastUser(ctx, api);
          expect(outputs.at(-1)).toContain('RESOURCE_ACCESS_DENIED');
          await sendWireToolCall(ctx, api, {
            id: 's2_read_b',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: docB },
          });
          return;
        }
        const outputs = getWireToolOutputsSinceLastUser(ctx, api);
        expect(outputs.at(-1)).toContain('Authorized File B');
        await sendWireText(ctx, api, ['S2 done.']);
      });
      servers.push(server);

      const runtime = await createSessionRuntime({ dataDir });
      runtimes.push(runtime);

      const magpie = {
        baseUrl: server.baseUrl,
        api,
        modelId: 'mock-model',
        apiKey: 'mock-key',
      };

      // Ordinary session without read tool defaults to zero tools even with realWorkspaceDir
      const plainSession = await runtime.createSession({
        sessionId: 'm31-plain',
        project: { projectId: 'proj-m31', workspace: realWorkspaceDir },
        magpie,
      });
      expect(plainSession.assembledTools).toEqual([]);
      await plainSession.unload();

      // Session 1 with non-directory virtual workspace
      const scope1 = createReadResourceScope({ directories: [inputDir], files: [docB] });
      const s1 = await runtime.createSession({
        sessionId: 'm31-s1',
        project: { projectId: 'proj-m31-virtual', workspace: '/virtual/m31-non-dir' },
        magpie,
        tools: [createReadTextFileTool({ scope: scope1 })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
      });

      const s1Res = await s1.send('Check workspace secret then doc-a');
      expect(s1Res.outcome).toBe('completed');
      expect(s1Res.text).toBe('S1 done.');
      expect(openSpy).toHaveBeenCalledTimes(1);

      // Session 2 shares realWorkspaceDir as logical workspace, but gets NO implicit access to realWorkspaceDir or s1's inputDir
      const scope2 = createReadResourceScope({ files: [docB] });
      const s2 = await runtime.createSession({
        sessionId: 'm31-s2',
        project: { projectId: 'proj-m31-real', workspace: realWorkspaceDir },
        magpie,
        tools: [createReadTextFileTool({ scope: scope2 })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
      });

      openSpy.mockClear();
      const s2Res = await s2.send('Try workspace, docA, then docB');
      expect(s2Res.outcome).toBe('completed');
      expect(s2Res.text).toBe('S2 done.');
      expect(openSpy).toHaveBeenCalledTimes(1);

      // Revoking directory in scope1 leaves docB usable in scope1 and scope2
      expect(scope1.revokeDirectory(inputDir)).toBe(true);
      expect(scope1.isAuthorizedPath(docA)).toBe(false);
      expect(scope1.isAuthorizedPath(docB)).toBe(true);
      expect(scope2.isAuthorizedPath(docB)).toBe(true);

      // Unload + reopen without passing tools/policy restores default-deny (0 tools)
      await s1.unload();
      const reopened = await runtime.openSession({
        sessionId: 'm31-s1',
        project: { projectId: 'proj-m31-virtual', workspace: '/virtual/m31-non-dir' },
        magpie,
      });
      expect(reopened.assembledTools).toEqual([]);
    });
  }
});
