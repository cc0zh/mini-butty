import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEditResourceScope,
  createEditTextFileTool,
  createFindFilesTool,
  createGrepTextTool,
  createListFilesTool,
  createReadResourceScope,
  createReadTextFileTool,
  createWriteResourceScope,
  createWriteTextFileTool,
  EDIT_TEXT_FILE_TOOL_NAME,
  FIND_FILES_TOOL_NAME,
  GREP_TEXT_TOOL_NAME,
  LIST_FILES_TOOL_NAME,
  type MagpieApi,
  READ_TEXT_FILE_TOOL_NAME,
  REDACTED_VALUE,
  WRITE_TEXT_FILE_TOOL_NAME,
} from '@mini-butty/engine';
import {
  getWireToolNames,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSessionRuntime, type RuntimeEvent, type SessionRuntime } from './index.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

function createIsolatedEnv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'runtime-data');
  const fakeHome = join(root, 'home');
  const isolatedPiDir = join(root, 'pi-agent');
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.PI_CODING_AGENT_DIR = isolatedPiDir;
  return {
    root,
    dataDir,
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

describe('[Runtime Contract] M3.3 scoped file tools end-to-end acceptance, approval isolation, and crash non-replay', () => {
  const cleanups: Array<() => void> = [];
  const linkPaths: string[] = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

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
    for (const linkPath of linkPaths.splice(0).reverse()) {
      try {
        unlinkSync(linkPath);
      } catch {
        // Ignore if already removed.
      }
    }
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  });

  for (const api of PROTOCOLS) {
    it(`completes full list->find->grep->read(2)->write(note)->edit(authorized note) workflow and enforces Read/Write/Edit approval boundaries (${api})`, async () => {
      const env = createIsolatedEnv(`mb-m33-rt-e2e-${api}-`);
      cleanups.push(() => env.cleanup());

      const docsDir = join(env.root, 'docs');
      const nestedDocs = join(docsDir, 'archive');
      const notesDir = join(env.root, 'notes');
      const outsideDir = join(env.root, 'outside');
      const workspaceDir = join(env.root, 'logical-workspace');
      mkdirSync(nestedDocs, { recursive: true });
      mkdirSync(notesDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      mkdirSync(workspaceDir, { recursive: true });

      const doc1 = join(docsDir, 'alpha.md');
      const doc2 = join(nestedDocs, 'beta.txt');
      const outsideDoc = join(outsideDir, 'secret.txt');
      const wsDoc = join(workspaceDir, 'ws-secret.txt');
      const createdNote = join(notesDir, 'summary-note.md');
      const editableNote = join(notesDir, 'editable-note.md');

      const doc1Content = '# Alpha\nKey finding: M33_TOKEN_ALPHA 中文摘要\n';
      const doc2Content = 'Line 1\r\nKey finding: M33_TOKEN_ALPHA beta detail 🚀\r\nLine 3\r\n';
      const initialEditable = '# Draft Note\r\nStatus: DRAFT\r\nBody stays untouched.\r\n';

      writeFileSync(doc1, doc1Content, 'utf8');
      writeFileSync(doc2, doc2Content, 'utf8');
      writeFileSync(outsideDoc, 'OUTSIDE_SECRET_DO_NOT_TOUCH', 'utf8');
      writeFileSync(wsDoc, 'WORKSPACE_SECRET_DO_NOT_TOUCH', 'utf8');
      writeFileSync(editableNote, initialEditable, 'utf8');

      const juncEscape = join(docsDir, 'outside-link');
      symlinkSync(outsideDir, juncEscape, process.platform === 'win32' ? 'junction' : 'dir');
      linkPaths.push(juncEscape);

      const openSpy = vi.spyOn(fsPromises, 'open');

      let turn = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        turn += 1;
        if (turn === 1) {
          expect(getWireToolNames(ctx.request)).toEqual([
            LIST_FILES_TOOL_NAME,
            FIND_FILES_TOOL_NAME,
            GREP_TEXT_TOOL_NAME,
            READ_TEXT_FILE_TOOL_NAME,
            WRITE_TEXT_FILE_TOOL_NAME,
            EDIT_TEXT_FILE_TOOL_NAME,
          ]);
          await sendWireToolCall(ctx, api, {
            id: 'step1_list',
            name: LIST_FILES_TOOL_NAME,
            args: { path: docsDir },
          });
          return;
        }
        if (turn === 2) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain('alpha.md');
          expect(out).not.toContain('outside-link');
          await sendWireToolCall(ctx, api, {
            id: 'step2_find',
            name: FIND_FILES_TOOL_NAME,
            args: { pattern: '**/*', path: docsDir },
          });
          return;
        }
        if (turn === 3) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain(doc1);
          expect(out).toContain(doc2);
          await sendWireToolCall(ctx, api, {
            id: 'step3_grep',
            name: GREP_TEXT_TOOL_NAME,
            args: { query: 'M33_TOKEN_ALPHA', path: docsDir },
          });
          return;
        }
        if (turn === 4) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain(`${doc1}:2:14:`);
          expect(out).toContain(`${doc2}:2:14:`);
          await sendWireToolCall(ctx, api, {
            id: 'step4_read_1',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: doc1 },
          });
          return;
        }
        if (turn === 5) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toBe(doc1Content);
          await sendWireToolCall(ctx, api, {
            id: 'step5_read_2',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: doc2 },
          });
          return;
        }
        if (turn === 6) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toBe(doc2Content);
          // Write a new Markdown note citing both sources
          await sendWireToolCall(ctx, api, {
            id: 'step6_write_note',
            name: WRITE_TEXT_FILE_TOOL_NAME,
            args: {
              path: createdNote,
              content: `# 汇总笔记\n\n- 来源1: ${doc1}\n- 来源2: ${doc2}\n- 结论: M33_TOKEN_ALPHA 🚀\n`,
            },
          });
          return;
        }
        if (turn === 7) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain('Created UTF-8 text file');
          // Attempt to edit the newly created note (must fail: Write grant does NOT grant Edit!)
          await sendWireToolCall(ctx, api, {
            id: 'step7_edit_ungranted_new_note',
            name: EDIT_TEXT_FILE_TOOL_NAME,
            args: {
              path: createdNote,
              oldText: 'M33_TOKEN_ALPHA',
              newText: 'UNAUTHORIZED_EDIT',
            },
          });
          return;
        }
        if (turn === 8) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain('RESOURCE_ACCESS_DENIED');
          // Edit the explicitly authorized editableNote
          await sendWireToolCall(ctx, api, {
            id: 'step8_edit_authorized_note',
            name: EDIT_TEXT_FILE_TOOL_NAME,
            args: {
              path: editableNote,
              oldText: 'Status: DRAFT',
              newText: 'Status: FINAL',
            },
          });
          return;
        }
        if (turn === 9) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain('Edited UTF-8 text file');
          // Attempt unauthorized read of workspace secret -> denied without opening
          await sendWireToolCall(ctx, api, {
            id: 'step9_read_ws_denied',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: wsDoc },
          });
          return;
        }
        const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
        expect(out).toContain('RESOURCE_ACCESS_DENIED');
        await sendWireText(ctx, api, ['Workflow complete.']);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);

      const readScope = createReadResourceScope({ directories: [docsDir] });
      const writeScope = createWriteResourceScope({ directories: [notesDir] });
      const editScope = createEditResourceScope({ files: [editableNote] });

      const session = await rt.createSession({
        sessionId: `m33-workflow-${api}`,
        project: { projectId: 'proj-m33', workspace: workspaceDir },
        magpie: { baseUrl: server.baseUrl, api, modelId: 'mock-model', apiKey: 'mock-key' },
        tools: [
          createListFilesTool({ scope: readScope }),
          createFindFilesTool({ scope: readScope }),
          createGrepTextTool({ scope: readScope }),
          createReadTextFileTool({ scope: readScope }),
          createWriteTextFileTool({ scope: writeScope }),
          createEditTextFileTool({ scope: editScope }),
        ],
        policy: {
          allowedTools: [
            LIST_FILES_TOOL_NAME,
            FIND_FILES_TOOL_NAME,
            GREP_TEXT_TOOL_NAME,
            READ_TEXT_FILE_TOOL_NAME,
            WRITE_TEXT_FILE_TOOL_NAME,
            EDIT_TEXT_FILE_TOOL_NAME,
          ],
        },
        approval: {
          defaultMode: 'none',
          tools: {
            [READ_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true },
            [WRITE_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: true },
            [EDIT_TEXT_FILE_TOOL_NAME]: { mode: 'prompt', allowAlways: false },
          },
        },
      });

      const approvalEvents: Extract<RuntimeEvent, { type: 'approval_requested' }>[] = [];
      const unsubscribe = rt.subscribe({ sessionId: session.sessionId }, (ev) => {
        if (ev.type === 'approval_requested') {
          approvalEvents.push(ev);
          // Approve read_text_file with directory scopeId so doc2 in docsDir skips prompting,
          // while write_text_file and edit_text_file still require separate approval!
          const dirScopeOpt = ev.allowAlwaysOptions.find((o) => o.kind === 'directory');
          const decision = ev.toolName === READ_TEXT_FILE_TOOL_NAME ? 'allow_always' : 'allow_once';
          void session.resolveApproval({
            approvalId: ev.approvalId,
            decision,
            ...(decision === 'allow_always' && dirScopeOpt ? { scopeId: dirScopeOpt.scopeId } : {}),
          });
        }
      });

      try {
        const res = await withTimeout(
          session.send('Locate, read, summarize, and revise'),
          15_000,
          'workflow'
        );
        expect(res.outcome).toBe('completed');
        expect(res.text).toBe('Workflow complete.');
      } finally {
        unsubscribe();
      }

      // Verify read allow_always applied only to read_text_file (doc1 prompted + allow_always, doc2 skipped prompt),
      // while write_text_file and edit_text_file STILL prompted!
      expect(approvalEvents.map((e) => e.toolName)).toEqual([
        READ_TEXT_FILE_TOOL_NAME,
        WRITE_TEXT_FILE_TOOL_NAME,
        EDIT_TEXT_FILE_TOOL_NAME,
      ]);

      // Verify approval preview events did NOT expose raw write/edit bodies
      const writeApproval = approvalEvents[1];
      const editApproval = approvalEvents[2];
      expect(writeApproval?.argsPreview).toEqual({
        path: REDACTED_VALUE,
        content: REDACTED_VALUE,
      });
      expect(writeApproval?.target.displayTarget).toBe(createdNote);
      expect(JSON.stringify(writeApproval)).not.toContain('汇总笔记');
      expect(editApproval?.argsPreview).toEqual({
        path: REDACTED_VALUE,
        oldText: REDACTED_VALUE,
        newText: REDACTED_VALUE,
      });
      expect(editApproval?.target.displayTarget).toBe(editableNote);
      expect(JSON.stringify(editApproval)).not.toContain('Status: FINAL');

      // Cross-check disk bytes directly (originals untouched, created note exact, edited note preserves CRLF)
      expect(readFileSync(doc1, 'utf8')).toBe(doc1Content);
      expect(readFileSync(doc2, 'utf8')).toBe(doc2Content);
      expect(readFileSync(outsideDoc, 'utf8')).toBe('OUTSIDE_SECRET_DO_NOT_TOUCH');
      expect(readFileSync(wsDoc, 'utf8')).toBe('WORKSPACE_SECRET_DO_NOT_TOUCH');
      expect(readFileSync(createdNote, 'utf8')).toBe(
        `# 汇总笔记\n\n- 来源1: ${doc1}\n- 来源2: ${doc2}\n- 结论: M33_TOKEN_ALPHA 🚀\n`
      );
      expect(readFileSync(editableNote, 'utf8')).toBe(
        '# Draft Note\r\nStatus: FINAL\r\nBody stays untouched.\r\n'
      );

      // Unauthorized files were never opened
      const openedPaths = openSpy.mock.calls.map((c) => String(c[0]));
      expect(openedPaths).not.toContain(outsideDoc);
      expect(openedPaths).not.toContain(wsDoc);
    });
  }

  it('aborts pending Write/Edit on deny, revoke, and abort with 0 writes, and never auto-replays interrupted writes on reopen', async () => {
    const env = createIsolatedEnv('mb-m33-rt-neg-');
    cleanups.push(() => env.cleanup());

    const outDir = join(env.root, 'out');
    const editDir = join(env.root, 'edit');
    mkdirSync(outDir);
    mkdirSync(editDir);

    const notePath = join(outDir, 'never-created.md');
    const editablePath = join(editDir, 'never-edited.md');
    writeFileSync(editablePath, 'ORIGINAL_LINE\n', 'utf8');

    const writeScope = createWriteResourceScope({ directories: [outDir] });
    const editScope = createEditResourceScope({ files: [editablePath] });

    let turn = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      turn += 1;
      if (turn === 1) {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'c_deny_write',
          name: WRITE_TEXT_FILE_TOOL_NAME,
          args: { path: notePath, content: 'SHOULD_NOT_EXIST' },
        });
        return;
      }
      if (turn === 2) {
        const out = getWireToolOutputsSinceLastUser(ctx, 'openai-completions').at(-1) ?? '';
        expect(out).toContain('APPROVAL_DENIED');
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'c_revoke_edit',
          name: EDIT_TEXT_FILE_TOOL_NAME,
          args: { path: editablePath, oldText: 'ORIGINAL_LINE', newText: 'MODIFIED_LINE' },
        });
        return;
      }
      if (turn === 3) {
        const out = getWireToolOutputsSinceLastUser(ctx, 'openai-completions').at(-1) ?? '';
        expect(out).toContain('RESOURCE_ACCESS_DENIED');
        await sendWireText(ctx, 'openai-completions', ['Denied and revoked handled.']);
        return;
      }
      // Turn 4: hang until abort/unload to test interrupted reopen non-replay
      await sendWireToolCall(ctx, 'openai-completions', {
        id: 'c_interrupt_write',
        name: WRITE_TEXT_FILE_TOOL_NAME,
        args: { path: notePath, content: 'CRASH_PARTIAL_CONTENT' },
      });
    });
    servers.push(server);

    const rt = await createSessionRuntime({ dataDir: env.dataDir });
    runtimes.push(rt);

    const session = await rt.createSession({
      sessionId: 'm33-neg-session',
      project: { projectId: 'proj-neg', workspace: '/virtual/m33-neg' },
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      tools: [
        createWriteTextFileTool({ scope: writeScope }),
        createEditTextFileTool({ scope: editScope }),
      ],
      policy: {
        allowedTools: [WRITE_TEXT_FILE_TOOL_NAME, EDIT_TEXT_FILE_TOOL_NAME],
      },
      approval: {
        defaultMode: 'prompt',
      },
    });

    const requested: Extract<RuntimeEvent, { type: 'approval_requested' }>[] = [];
    const unsubscribe = rt.subscribe({ sessionId: session.sessionId }, (ev) => {
      if (ev.type === 'approval_requested') {
        requested.push(ev);
      }
    });

    try {
      const send1 = session.send('Try write then edit');

      // Wait for Write approval -> deny
      await withTimeout(
        new Promise<void>((resolve) => {
          const poll = (): void => {
            if (requested.length >= 1) resolve();
            else setTimeout(poll, 5);
          };
          poll();
        }),
        5_000,
        'write approval requested'
      );
      await session.resolveApproval({
        approvalId: requested[0]?.approvalId ?? '',
        decision: 'deny',
      });

      // Wait for Edit approval -> revoke Edit scope during wait!
      await withTimeout(
        new Promise<void>((resolve) => {
          const poll = (): void => {
            if (requested.length >= 2) resolve();
            else setTimeout(poll, 5);
          };
          poll();
        }),
        5_000,
        'edit approval requested'
      );
      expect(editScope.revokeFile(editablePath)).toBe(true);

      const res1 = await withTimeout(send1, 10_000, 'send1');
      expect(res1.outcome).toBe('completed');
      expect(res1.text).toBe('Denied and revoked handled.');
      expect(readFileSync(editablePath, 'utf8')).toBe('ORIGINAL_LINE\n');
      expect(() => readFileSync(notePath, 'utf8')).toThrow();

      // Turn 4: trigger pending approval -> abort() during wait -> must settle aborted with 0 files created
      const send2 = session.send('Pending write then abort');
      await withTimeout(
        new Promise<void>((resolve) => {
          const poll = (): void => {
            if (requested.length >= 3) resolve();
            else setTimeout(poll, 5);
          };
          poll();
        }),
        5_000,
        'third approval requested'
      );
      await session.abort();
      const res2 = await withTimeout(send2, 10_000, 'send2');
      expect(res2.outcome).toBe('aborted');
      expect(() => readFileSync(notePath, 'utf8')).toThrow();

      // Simulate persisted in_flight interruption + reopen -> no automatic replay!
      await session.unload();
      const indexPath = join(env.dataDir, 'index.json');
      const idx = JSON.parse(readFileSync(indexPath, 'utf8')) as {
        schemaVersion: 1;
        updatedAt: string;
        sessions: Record<string, Record<string, unknown>>;
      };
      const rec = idx.sessions['m33-neg-session'];
      if (rec) {
        rec.status = 'in_flight';
        rec.activeRun = {
          runId: 'simulated-crash-run',
          kind: 'prompt',
          startedAt: new Date().toISOString(),
        };
      }
      writeFileSync(indexPath, JSON.stringify(idx), 'utf8');

      await rt.close();
      const rtReopened = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rtReopened);

      const reqCountBeforeReopen = turn;
      const reopened = await rtReopened.openSession({
        sessionId: 'm33-neg-session',
        project: { projectId: 'proj-neg', workspace: '/virtual/m33-neg' },
        magpie: {
          baseUrl: server.baseUrl,
          api: 'openai-completions',
          modelId: 'mock-model',
          apiKey: 'mock-key',
        },
        tools: [createWriteTextFileTool({ scope: writeScope })],
        policy: { allowedTools: [WRITE_TEXT_FILE_TOOL_NAME] },
      });
      expect(reopened.status).toBe('interrupted');
      expect(turn).toBe(reqCountBeforeReopen);
      expect(() => readFileSync(notePath, 'utf8')).toThrow();
      await expect(reopened.send('Continue')).rejects.toMatchObject({
        code: 'SESSION_INTERRUPTED',
      });
    } finally {
      unsubscribe();
    }
  });
});
