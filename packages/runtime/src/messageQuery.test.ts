import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import type { MagpieApi } from '@mini-butty/engine';
import {
  createDeferred,
  getLastWireUserText,
  isPiSummarizationRequest,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
  Type,
  withTimeout,
} from '@mini-butty/engine/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCredentialBoundTool,
  createInMemoryCredentialStore,
  createSessionRuntime,
  type SessionRuntime,
} from './index.js';
import {
  buildSessionMessageChunk,
  buildSessionMessagesPage,
  countCodePoints,
  DEFAULT_MESSAGE_LIST_LIMIT,
  DEFAULT_MESSAGE_PAGE_MAX_CHARS,
  DEFAULT_MESSAGE_PREVIEW_MAX_CHARS,
  DEFAULT_SINGLE_MESSAGE_MAX_CHARS,
  MAX_MESSAGE_LIST_LIMIT,
  MAX_MESSAGE_PAGE_MAX_CHARS,
  MAX_MESSAGE_PREVIEW_MAX_CHARS,
  MAX_SINGLE_MESSAGE_MAX_CHARS,
  parseReadSessionMessageQuery,
  parseReadSessionMessagesQuery,
  sliceCodePoints,
} from './messageQuery.js';
import { writeIndexAtomically } from './storage.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];
const CRASH_WORKER_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  'testing',
  'subprocessCrashWorker.ts'
);

function hasBrokenSurrogatesOrReplacement(text: string): boolean {
  if (text.includes('\uFFFD')) {
    return true;
  }
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function collectJsonlFiles(dataDir: string): string[] {
  const projectsDir = join(dataDir, 'projects');
  if (!existsSync(projectsDir)) {
    return [];
  }
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith('.jsonl')) {
        out.push(full);
      }
    }
  };
  walk(projectsDir);
  return out;
}

describe('[Module Unit] Stage 3.2.2-B Unicode code-point slicing, budgets, and query validation', () => {
  it('slices CJK and 4-byte emoji by code point without surrogate corruption or in-place loops', () => {
    const text = '  缩进🚀第一行\n\t第二行🎉🔥end  ';
    const total = countCodePoints(text);
    expect(total).toBe([...text].length);

    for (const step of [1, 2, 3, 5]) {
      let offset = 0;
      let rebuilt = '';
      let iterations = 0;
      while (offset < total) {
        const sliced = sliceCodePoints(text, offset, step);
        expect(sliced.taken).toBeGreaterThanOrEqual(1);
        expect(sliced.taken).toBeLessThanOrEqual(step);
        expect(hasBrokenSurrogatesOrReplacement(sliced.text)).toBe(false);
        rebuilt += sliced.text;
        offset += sliced.taken;
        iterations += 1;
        expect(iterations).toBeLessThanOrEqual(total);
      }
      expect(rebuilt).toBe(text);
    }

    expect(sliceCodePoints(text, total, 10)).toEqual({ text: '', taken: 0, hasMore: false });
    expect(sliceCodePoints(text, total + 50, 10)).toEqual({ text: '', taken: 0, hasMore: false });
  });

  it('enforces defaults, hard caps, invalid query rejection, and tiny-budget progress', () => {
    expect(parseReadSessionMessagesQuery({ projectId: 'p', sessionId: 's' })).toEqual({
      limit: DEFAULT_MESSAGE_LIST_LIMIT,
      previewMaxChars: DEFAULT_MESSAGE_PREVIEW_MAX_CHARS,
      pageMaxChars: DEFAULT_MESSAGE_PAGE_MAX_CHARS,
    });
    expect(parseReadSessionMessageQuery({ projectId: 'p', sessionId: 's', entryId: 'e1' })).toEqual(
      {
        entryId: 'e1',
        offset: 0,
        maxChars: DEFAULT_SINGLE_MESSAGE_MAX_CHARS,
      }
    );

    // Hard caps allowed at exact upper bound, rejected beyond upper bound
    expect(
      parseReadSessionMessagesQuery({
        projectId: 'p',
        sessionId: 's',
        limit: MAX_MESSAGE_LIST_LIMIT,
        previewMaxChars: MAX_MESSAGE_PREVIEW_MAX_CHARS,
        pageMaxChars: MAX_MESSAGE_PAGE_MAX_CHARS,
      })
    ).toEqual({
      limit: MAX_MESSAGE_LIST_LIMIT,
      previewMaxChars: MAX_MESSAGE_PREVIEW_MAX_CHARS,
      pageMaxChars: MAX_MESSAGE_PAGE_MAX_CHARS,
    });
    expect(
      parseReadSessionMessageQuery({
        projectId: 'p',
        sessionId: 's',
        entryId: 'e1',
        offset: 0,
        maxChars: MAX_SINGLE_MESSAGE_MAX_CHARS,
      }).maxChars
    ).toBe(MAX_SINGLE_MESSAGE_MAX_CHARS);

    const invalidListCases = [
      null as unknown as { projectId: string; sessionId: string },
      { projectId: 'p', sessionId: 's', limit: 0 },
      { projectId: 'p', sessionId: 's', limit: -1 },
      { projectId: 'p', sessionId: 's', limit: 1.5 },
      { projectId: 'p', sessionId: 's', limit: MAX_MESSAGE_LIST_LIMIT + 1 },
      { projectId: 'p', sessionId: 's', limit: Number.NaN },
      { projectId: 'p', sessionId: 's', previewMaxChars: 0 },
      { projectId: 'p', sessionId: 's', previewMaxChars: MAX_MESSAGE_PREVIEW_MAX_CHARS + 1 },
      { projectId: 'p', sessionId: 's', pageMaxChars: 0 },
      { projectId: 'p', sessionId: 's', pageMaxChars: MAX_MESSAGE_PAGE_MAX_CHARS + 1 },
      { projectId: 'p', sessionId: 's', beforeEntryId: '' },
      { projectId: 'p', sessionId: 's', beforeEntryId: '  e1 ' },
      { projectId: 'p', sessionId: 's', beforeEntryId: 'e1\0' },
    ];
    for (const bad of invalidListCases) {
      expect(() => parseReadSessionMessagesQuery(bad)).toThrow(/Invalid|required/i);
    }

    const invalidSingleCases = [
      null as unknown as { projectId: string; sessionId: string; entryId: string },
      { projectId: 'p', sessionId: 's', entryId: '' },
      { projectId: 'p', sessionId: 's', entryId: '   ' },
      { projectId: 'p', sessionId: 's', entryId: ' e1 ' },
      { projectId: 'p', sessionId: 's', entryId: 'e1\0' },
      { projectId: 'p', sessionId: 's', entryId: 'e1', offset: -1 },
      { projectId: 'p', sessionId: 's', entryId: 'e1', offset: 1.2 },
      { projectId: 'p', sessionId: 's', entryId: 'e1', offset: Number.POSITIVE_INFINITY },
      { projectId: 'p', sessionId: 's', entryId: 'e1', maxChars: 0 },
      { projectId: 'p', sessionId: 's', entryId: 'e1', maxChars: MAX_SINGLE_MESSAGE_MAX_CHARS + 1 },
    ];
    for (const bad of invalidSingleCases) {
      expect(() => parseReadSessionMessageQuery(bad)).toThrow(/Invalid|required/i);
    }

    // Tiny budget (pageMaxChars=1, previewMaxChars=1) still advances backward through all items
    const records = [
      { entryId: 'e1', role: 'user' as const, text: '🚀甲' },
      { entryId: 'e2', role: 'assistant' as const, text: '🎉乙丙' },
      { entryId: 'e3', role: 'user' as const, text: '🔥丁戊己' },
    ];
    const p1 = buildSessionMessagesPage({
      sessionId: 's',
      projectId: 'p',
      workspace: '/virtual/p',
      records,
      query: { limit: 6, previewMaxChars: 1, pageMaxChars: 1 },
    });
    expect(
      p1.items.map((i) => ({ id: i.entryId, text: i.text, total: i.totalChars, tr: i.truncated }))
    ).toEqual([{ id: 'e3', text: '🔥', total: 4, tr: true }]);
    expect(p1.hasMore).toBe(true);
    expect(p1.nextBeforeEntryId).toBe('e3');

    const p2 = buildSessionMessagesPage({
      sessionId: 's',
      projectId: 'p',
      workspace: '/virtual/p',
      records,
      query: {
        limit: 6,
        ...(p1.nextBeforeEntryId !== undefined ? { beforeEntryId: p1.nextBeforeEntryId } : {}),
        previewMaxChars: 1,
        pageMaxChars: 1,
      },
    });
    expect(p2.items[0]?.entryId).toBe('e2');
    expect(p2.items[0]?.text).toBe('🎉');
    expect(p2.hasMore).toBe(true);

    const p3 = buildSessionMessagesPage({
      sessionId: 's',
      projectId: 'p',
      workspace: '/virtual/p',
      records,
      query: {
        limit: 6,
        ...(p2.nextBeforeEntryId !== undefined ? { beforeEntryId: p2.nextBeforeEntryId } : {}),
        previewMaxChars: 1,
        pageMaxChars: 1,
      },
    });
    expect(p3.items[0]?.entryId).toBe('e1');
    expect(p3.items[0]?.text).toBe('🚀');
    expect(p3.hasMore).toBe(false);
    expect(p3.nextBeforeEntryId).toBeUndefined();

    // Anchor at very first message returns empty page with hasMore=false
    const pBeforeFirst = buildSessionMessagesPage({
      sessionId: 's',
      projectId: 'p',
      workspace: '/virtual/p',
      records,
      query: { limit: 6, beforeEntryId: 'e1', previewMaxChars: 2000, pageMaxChars: 16000 },
    });
    expect(pBeforeFirst.items).toEqual([]);
    expect(pBeforeFirst.hasMore).toBe(false);
    expect(pBeforeFirst.nextBeforeEntryId).toBeUndefined();

    // Chunk boundary offset === totalChars and offset > totalChars
    const atEnd = buildSessionMessageChunk({
      sessionId: 's',
      projectId: 'p',
      workspace: '/virtual/p',
      records,
      query: { entryId: 'e1', offset: 2, maxChars: 10 },
    });
    expect(atEnd).toMatchObject({
      text: '',
      returnedChars: 0,
      totalChars: 2,
      truncated: true,
      hasMore: false,
    });
    expect(atEnd.nextOffset).toBeUndefined();
  });
});

describe('[Runtime Contract] Stage 3.2.2-B readSessionMessages & readSessionMessage', () => {
  const tempRoots: string[] = [];
  const runtimes: SessionRuntime[] = [];
  const servers: MockMagpieServer[] = [];

  function createIsolatedEnv(prefix: string) {
    const root = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(root);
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
      fakeHome,
      isolatedPiDir,
      restoreEnv: () => {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevUserProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = prevUserProfile;
        if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      },
    };
  }

  afterEach(async () => {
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
    it(`preserves pre-compaction originals, excludes tool/system/summary/discarded entries, and never mutates index/JSONL (${api})`, async () => {
      const env = createIsolatedEnv(`mini-butty-322b-compact-${api}-`);
      try {
        const secretVal = 'SYNTH_322B_SECRET_9911';
        const creds = createInMemoryCredentialStore({ 'svc-322b': secretVal });
        let toolExecs = 0;
        const probeTool = createCredentialBoundTool<{ item: string }>({
          name: 'read_probe_tool',
          label: 'Read Probe Tool',
          description: 'Synthetic tool',
          parameters: Type.Object({ item: Type.String() }),
          defaultBindingRef: 'svc-322b',
          credentials: creds,
          async execute({ params, injectedCredential }) {
            toolExecs += 1;
            return {
              content: [{ type: 'text', text: `TOOL_OUT:${params.item}:${injectedCredential}` }],
              details: { secret: injectedCredential },
            };
          },
        });

        let modelCalls = 0;
        const server = await startMockMagpieServer(async (ctx) => {
          modelCalls += 1;
          if (isPiSummarizationRequest(ctx.request)) {
            return sendWireText(ctx, api, ['COMPACT_SUMMARY_SHOULD_NOT_SHOW_IN_322B']);
          }
          const userText = getLastWireUserText(ctx, api);
          if (userText.startsWith('turn-1')) {
            const bodyStr = JSON.stringify(ctx.request.body);
            const hasToolOut =
              bodyStr.includes('"role":"tool"') || bodyStr.includes('function_call_output');
            if (!hasToolOut) {
              return sendWireToolCall(ctx, api, {
                id: 'call_322b_1',
                name: 'read_probe_tool',
                args: { item: 'PRIVATE_TOOL_ITEM_ARG' },
              });
            }
            return sendWireText(ctx, api, ['  reply-1 indented\n    line2']);
          }
          return sendWireText(ctx, api, [`reply-for:${userText}`]);
        });
        servers.push(server);

        const rt1 = await createSessionRuntime({ dataDir: env.dataDir });
        runtimes.push(rt1);
        const project = { projectId: 'proj-322b', workspace: '/virtual/proj-322b' };
        const magpie = {
          baseUrl: server.baseUrl,
          api,
          modelId: 'mock-model',
          apiKey: 'MAGPIE_SECRET_322B',
        };

        const session = await rt1.createSession({
          sessionId: 'sess-compact-322b',
          project,
          magpie,
          credentials: creds,
          tools: [probeTool],
          policy: { allowedTools: ['read_probe_tool'] },
          compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 1 },
        });

        // Empty session before any messages
        const emptyPage = await rt1.readSessionMessages({
          projectId: project.projectId,
          sessionId: 'sess-compact-322b',
          workspace: '  /virtual/proj-322b/ ',
        });
        expect(emptyPage.items).toEqual([]);
        expect(emptyPage.hasMore).toBe(false);
        expect(emptyPage.nextBeforeEntryId).toBeUndefined();
        await expect(
          rt1.readSessionMessage({
            projectId: project.projectId,
            sessionId: 'sess-compact-322b',
            entryId: 'nonexistent',
          })
        ).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });

        await session.send('turn-1-ask', {
          transientContext: 'TRANSIENT_322B_EXCLUDED',
        });
        await session.send('turn-2-ask');
        await session.send('turn-3-ask');
        const compactRes = await session.compact();
        expect(compactRes.compacted).toBe(true);
        await session.send('turn-4-post-compact');

        // Existing getMessages() only shows compacted projection (with compactionSummary)
        const hostProjection = session.getMessages();
        expect(hostProjection.some((m) => m.role === 'compactionSummary')).toBe(true);

        await session.unload();
        await rt1.close();

        // Fresh cold runtime: never opens Host, never writes index.json or JSONL, 0 model/tool calls
        const callsBeforeColdRead = modelCalls;
        const toolExecsBeforeColdRead = toolExecs;
        const indexPath = join(env.dataDir, 'index.json');
        const jsonlFiles = collectJsonlFiles(env.dataDir);
        expect(jsonlFiles).toHaveLength(1);
        const jsonlPath = jsonlFiles[0] as string;
        const indexBefore = readFileSync(indexPath, 'utf8');
        const indexMtimeBefore = statSync(indexPath).mtimeMs;
        const jsonlBefore = readFileSync(jsonlPath, 'utf8');
        const jsonlMtimeBefore = statSync(jsonlPath).mtimeMs;

        const rt2 = await createSessionRuntime({ dataDir: env.dataDir });
        runtimes.push(rt2);

        const page = await rt2.readSessionMessages({
          projectId: project.projectId,
          sessionId: 'sess-compact-322b',
          limit: 20,
        });
        expect(page.hasMore).toBe(false);
        expect(page.offsetUnit).toBe('codePoint');
        expect(page.items.map((item) => ({ role: item.role, text: item.text }))).toEqual([
          { role: 'user', text: 'turn-1-ask' },
          { role: 'assistant', text: '  reply-1 indented\n    line2' },
          { role: 'user', text: 'turn-2-ask' },
          { role: 'assistant', text: 'reply-for:turn-2-ask' },
          { role: 'user', text: 'turn-3-ask' },
          { role: 'assistant', text: 'reply-for:turn-3-ask' },
          { role: 'user', text: 'turn-4-post-compact' },
          { role: 'assistant', text: 'reply-for:turn-4-post-compact' },
        ]);

        // Single-entry read of pre-compaction message matches list item & preserves indentation
        const preCompactAssistant = page.items[1];
        expect(preCompactAssistant).toBeDefined();
        if (preCompactAssistant) {
          const single = await rt2.readSessionMessage({
            projectId: project.projectId,
            sessionId: 'sess-compact-322b',
            entryId: preCompactAssistant.entryId,
          });
          expect(single.text).toBe('  reply-1 indented\n    line2');
          expect(single.totalChars).toBe(preCompactAssistant.totalChars);
          expect(single.contentHash).toBe(preCompactAssistant.contentHash);
          expect(single.role).toBe('assistant');
        }

        const serialized = JSON.stringify(page);
        expect(serialized).not.toContain('COMPACT_SUMMARY_SHOULD_NOT_SHOW_IN_322B');
        expect(serialized).not.toContain('TRANSIENT_322B_EXCLUDED');
        expect(serialized).not.toContain('PRIVATE_TOOL_ITEM_ARG');
        expect(serialized).not.toContain(secretVal);
        expect(serialized).not.toContain('TOOL_OUT:');
        expect(modelCalls).toBe(callsBeforeColdRead);
        expect(toolExecs).toBe(toolExecsBeforeColdRead);
        expect(readFileSync(indexPath, 'utf8')).toBe(indexBefore);
        expect(statSync(indexPath).mtimeMs).toBe(indexMtimeBefore);
        expect(readFileSync(jsonlPath, 'utf8')).toBe(jsonlBefore);
        expect(statSync(jsonlPath).mtimeMs).toBe(jsonlMtimeBefore);

        // Existing readSessionHistory still works identically for model context
        const history = await rt2.readSessionHistory({
          projectId: project.projectId,
          sessionId: 'sess-compact-322b',
        });
        expect(history.some((m) => m.role === 'compactionSummary')).toBe(true);
        expect(existsSync(join(env.fakeHome, '.pi'))).toBe(false);
        expect(existsSync(env.isolatedPiDir)).toBe(false);
      } finally {
        env.restoreEnv();
      }
    });
  }

  it('reads running user message immediately, excludes queued/streaming messages, and does not block on running/opening/unloading', async () => {
    const env = createIsolatedEnv('mini-butty-322b-live-');
    try {
      const firstStreamStarted = createDeferred<void>();
      const releaseFirstStream = createDeferred<void>();
      const disposeEntered = createDeferred<void>();
      const releaseDispose = createDeferred<void>();
      let holdDispose = false;

      const server = await startMockMagpieServer(async (ctx) => {
        const userText = getLastWireUserText(ctx, 'openai-completions');
        if (userText === 'running-user-msg') {
          await sendWireText(
            ctx,
            'openai-completions',
            ['PARTIAL_STREAMING_NOT_PERSISTED', '_END'],
            {
              onAfterChunk: async (index) => {
                if (index === 0) {
                  firstStreamStarted.resolve();
                  await releaseFirstStream.promise;
                }
              },
            }
          );
          return;
        }
        await sendWireText(ctx, 'openai-completions', [`settled:${userText}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      const project = { projectId: 'proj-live-b', workspace: '/virtual/proj-live-b' };
      const magpie = {
        baseUrl: server.baseUrl,
        api: 'openai-completions' as const,
        modelId: 'mock-model',
        apiKey: 'mock-key',
      };

      // Opening phase during createSession: non-blocking & returns empty without waiting
      const pCreate = rt.createSession({
        sessionId: 'sess-live-b',
        project,
        magpie,
        tools: () => [
          {
            tool: {
              name: 'slow_dispose_tool',
              label: 'Slow Dispose Tool',
              description: 'Holds dispose for unloading check',
              parameters: Type.Object({ x: Type.String() }),
              async execute() {
                return { content: [{ type: 'text' as const, text: 'ok' }], details: {} };
              },
            },
            async dispose() {
              if (holdDispose) {
                disposeEntered.resolve();
                await releaseDispose.promise;
              }
            },
          },
        ],
        policy: { allowedTools: ['slow_dispose_tool'] },
      });
      const openingPage = await withTimeout(
        rt.readSessionMessages({ projectId: project.projectId, sessionId: 'sess-live-b' }),
        2000,
        'readSessionMessages while opening'
      );
      expect(openingPage.items).toEqual([]);
      expect(openingPage.hasMore).toBe(false);

      const session = await pCreate;

      // Seed turn 1
      await session.send('settled-user-1');

      // Start turn 2 and hold mid-stream; enqueue turn 3 in memory
      const rRunning = await session.deliver('running-user-msg');
      await withTimeout(firstStreamStarted.promise, 5000, 'streaming started');
      const rQueued = await session.deliver('queued-user-msg-must-not-show');

      // Read during active stream (index.json status is in_flight, stream incomplete):
      const indexPath = join(env.dataDir, 'index.json');
      const indexDuringRun = readFileSync(indexPath, 'utf8');
      expect(JSON.parse(indexDuringRun).sessions['sess-live-b'].status).toBe('in_flight');

      const duringRunPage = await withTimeout(
        rt.readSessionMessages({ projectId: project.projectId, sessionId: 'sess-live-b' }),
        2000,
        'readSessionMessages during active stream'
      );
      expect(duringRunPage.items.map((i) => ({ role: i.role, text: i.text }))).toEqual([
        { role: 'user', text: 'settled-user-1' },
        { role: 'assistant', text: 'settled:settled-user-1' },
        { role: 'user', text: 'running-user-msg' },
      ]);
      const runningUserEntryId = duringRunPage.items[2]?.entryId as string;
      const singleRunningUser = await rt.readSessionMessage({
        projectId: project.projectId,
        sessionId: 'sess-live-b',
        entryId: runningUserEntryId,
      });
      expect(singleRunningUser.text).toBe('running-user-msg');

      // Queued message and unfinished streaming reply are NOT in history; index.json not reconciled
      expect(JSON.stringify(duringRunPage)).not.toContain('PARTIAL_STREAMING_NOT_PERSISTED');
      expect(JSON.stringify(duringRunPage)).not.toContain('queued-user-msg-must-not-show');
      expect(readFileSync(indexPath, 'utf8')).toBe(indexDuringRun);

      // Finish running & queued turns
      releaseFirstStream.resolve();
      await Promise.all([rRunning.result, rQueued.result]);

      // Unloading phase: non-blocking read while dispose is held
      holdDispose = true;
      const pUnload = session.unload();
      await withTimeout(disposeEntered.promise, 5000, 'dispose barrier');
      const duringUnloadPage = await withTimeout(
        rt.readSessionMessages({ projectId: project.projectId, sessionId: 'sess-live-b' }),
        2000,
        'readSessionMessages while unloading'
      );
      expect(duringUnloadPage.items.map((i) => i.text)).toContain('queued-user-msg-must-not-show');
      releaseDispose.resolve();
      await pUnload;

      // Cross-instance reopen: still readable seamlessly
      const session2 = await rt.openSession({ sessionId: 'sess-live-b', project, magpie });
      const afterReopenPage = await rt.readSessionMessages({
        projectId: project.projectId,
        sessionId: 'sess-live-b',
      });
      expect(afterReopenPage.items).toHaveLength(6);
      await session2.unload();

      // Closed runtime rejects
      await rt.close();
      await expect(
        rt.readSessionMessages({ projectId: project.projectId, sessionId: 'sess-live-b' })
      ).rejects.toMatchObject({ code: 'RUNTIME_CLOSED' });
      await expect(
        rt.readSessionMessage({
          projectId: project.projectId,
          sessionId: 'sess-live-b',
          entryId: runningUserEntryId,
        })
      ).rejects.toMatchObject({ code: 'RUNTIME_CLOSED' });
    } finally {
      env.restoreEnv();
    }
  });

  it('paginates backward without duplicates/gaps during appends, detects mid-pagination edits, and handles errors', async () => {
    const env = createIsolatedEnv('mini-butty-322b-paging-');
    try {
      const server = await startMockMagpieServer(async (ctx) => {
        const userText = getLastWireUserText(ctx, 'openai-completions');
        if (userText === 'long-unicode-ask') {
          const longReply = `${'中文🚀'.repeat(6_000)}_TAIL_🎉`;
          return sendWireText(ctx, 'openai-completions', [longReply]);
        }
        return sendWireText(ctx, 'openai-completions', [`ans:${userText}`]);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      const project = { projectId: 'proj-page', workspace: '/virtual/proj-page' };
      const magpie = {
        baseUrl: server.baseUrl,
        api: 'openai-completions' as const,
        modelId: 'mock-model',
        apiKey: 'mock-key',
      };

      const session = await rt.createSession({ sessionId: 'sess-page-1', project, magpie });
      for (let i = 1; i <= 5; i += 1) {
        await session.send(`q${i}`);
      }

      // Page 1: default limit 6 -> gets last 6 of 10 messages (q3..ans:q5)
      const p1 = await rt.readSessionMessages({
        projectId: project.projectId,
        sessionId: 'sess-page-1',
      });
      expect(p1.items.map((i) => i.text)).toEqual(['q3', 'ans:q3', 'q4', 'ans:q4', 'q5', 'ans:q5']);
      expect(p1.hasMore).toBe(true);
      expect(p1.nextBeforeEntryId).toBe(p1.items[0]?.entryId);

      // Append new messages BEFORE fetching page 2
      await session.send('q6');
      await session.send('q7');

      const p2 = await rt.readSessionMessages({
        projectId: project.projectId,
        sessionId: 'sess-page-1',
        ...(p1.nextBeforeEntryId !== undefined ? { beforeEntryId: p1.nextBeforeEntryId } : {}),
      });
      expect(p2.items.map((i) => i.text)).toEqual(['q1', 'ans:q1', 'q2', 'ans:q2']);
      expect(p2.hasMore).toBe(false);
      expect(p2.nextBeforeEntryId).toBeUndefined();

      // Long Unicode message (> 18000 code points) paged via readSessionMessage
      await session.send('long-unicode-ask');
      const latest = await rt.readSessionMessages({
        projectId: project.projectId,
        sessionId: 'sess-page-1',
        limit: 1,
      });
      const longItem = latest.items[0];
      expect(longItem).toBeDefined();
      expect(longItem?.truncated).toBe(true);
      expect(longItem?.totalChars).toBe(18_007); // 6000 * 3 + 7

      if (longItem) {
        const chunk1 = await rt.readSessionMessage({
          projectId: project.projectId,
          sessionId: 'sess-page-1',
          entryId: longItem.entryId,
          offset: 0,
          maxChars: 10_000,
        });
        expect(chunk1.hasMore).toBe(true);
        expect(chunk1.nextOffset).toBe(10_000);
        expect(chunk1.returnedChars).toBe(10_000);
        expect(hasBrokenSurrogatesOrReplacement(chunk1.text)).toBe(false);

        const chunk2 = await rt.readSessionMessage({
          projectId: project.projectId,
          sessionId: 'sess-page-1',
          entryId: longItem.entryId,
          offset: chunk1.nextOffset as number,
          maxChars: 10_000,
        });
        expect(chunk2.hasMore).toBe(false);
        expect(chunk2.nextOffset).toBeUndefined();
        expect(chunk2.returnedChars).toBe(8_007);
        expect(chunk2.contentHash).toBe(chunk1.contentHash);
        expect(hasBrokenSurrogatesOrReplacement(chunk2.text)).toBe(false);

        const fullRebuilt = `${chunk1.text}${chunk2.text}`;
        expect(fullRebuilt).toBe(`${'中文🚀'.repeat(6_000)}_TAIL_🎉`);
      }

      // Wrong project / workspace / unknown session / invisible anchor / missing vs corrupt file
      await expect(
        rt.readSessionMessages({ projectId: 'wrong-proj', sessionId: 'sess-page-1' })
      ).rejects.toMatchObject({ code: 'PROJECT_MISMATCH' });
      await expect(
        rt.readSessionMessages({
          projectId: project.projectId,
          sessionId: 'sess-page-1',
          workspace: '/virtual/wrong-ws',
        })
      ).rejects.toMatchObject({ code: 'WORKSPACE_MISMATCH' });
      await expect(
        rt.readSessionMessages({ projectId: project.projectId, sessionId: 'missing-sess' })
      ).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
      await expect(
        rt.readSessionMessages({
          projectId: project.projectId,
          sessionId: 'sess-page-1',
          beforeEntryId: 'invisible-anchor-id',
        })
      ).rejects.toMatchObject({ code: 'INVALID_CURSOR' });

      // Simulate stable entryId content replacement via context_edit mid-pagination -> never serves old slice
      await session.unload();
      const [jsonlPath] = collectJsonlFiles(env.dataDir);
      expect(jsonlPath).toBeDefined();
      if (jsonlPath && longItem) {
        const lines = readFileSync(jsonlPath, 'utf8').trimEnd().split('\n');
        const lastParsed = JSON.parse(lines[lines.length - 1] as string) as { id: string };
        const editLine = JSON.stringify({
          type: 'context_edit',
          id: 'edit-short-1',
          parentId: lastParsed.id,
          timestamp: '2026-12-25T10:00:00.000Z',
          targetId: longItem.entryId,
          replacement: { content: 'REPLACED_SHORT_TEXT' },
        });
        writeFileSync(jsonlPath, `${lines.join('\n')}\n${editLine}\n`, 'utf8');

        const afterEdit = await rt.readSessionMessage({
          projectId: project.projectId,
          sessionId: 'sess-page-1',
          entryId: longItem.entryId,
          offset: 10_000,
        });
        expect(afterEdit.contentHash).not.toBe(longItem.contentHash);
        expect(afterEdit.totalChars).toBe('REPLACED_SHORT_TEXT'.length);
        expect(afterEdit.text).toBe('');
        expect(afterEdit.hasMore).toBe(false);

        const afterEditStart = await rt.readSessionMessage({
          projectId: project.projectId,
          sessionId: 'sess-page-1',
          entryId: longItem.entryId,
          offset: 0,
        });
        expect(afterEditStart.text).toBe('REPLACED_SHORT_TEXT');
      }

      // Corrupt JSONL fails closed; missing JSONL when transcriptCreated=true fails with TRANSCRIPT_MISSING
      const emptySess = await rt.createSession({
        sessionId: 'sess-missing-file',
        project,
        magpie,
      });
      await emptySess.unload();
      await rt.close();

      if (jsonlPath) {
        writeFileSync(jsonlPath, '{corrupt', 'utf8');
      }
      const idxPath = join(env.dataDir, 'index.json');
      const idx = JSON.parse(readFileSync(idxPath, 'utf8')) as {
        schemaVersion: 1;
        updatedAt: string;
        sessions: Record<string, { transcriptCreated: boolean }>;
      };
      if (idx.sessions['sess-missing-file']) {
        idx.sessions['sess-missing-file'].transcriptCreated = true;
      }
      writeIndexAtomically(env.dataDir, idx as never);

      const rtCheck = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rtCheck);
      await expect(
        rtCheck.readSessionMessages({ projectId: project.projectId, sessionId: 'sess-page-1' })
      ).rejects.toMatchObject({ code: 'TRANSCRIPT_CORRUPT' });
      await expect(
        rtCheck.readSessionMessages({
          projectId: project.projectId,
          sessionId: 'sess-missing-file',
        })
      ).rejects.toMatchObject({ code: 'TRANSCRIPT_MISSING' });
    } finally {
      env.restoreEnv();
    }
  });

  it('excludes discard-unsettled-turn entries even by old entryId, supports cross-process cold read, and measures long-session cold read cost', async () => {
    const env = createIsolatedEnv('mini-butty-322b-cold-');
    try {
      // 1. Cross-process normal turn + cold read
      const childDataDir = join(env.root, 'child-data');
      const { exited } = await new Promise<{
        exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
      }>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            '--import',
            'tsx',
            CRASH_WORKER_PATH,
            JSON.stringify({
              mode: 'normal-turn',
              dataDir: childDataDir,
              projectId: 'proj-sub-322b',
              workspace: '/virtual/proj-sub-322b',
              sessionId: 'sub-322b-01',
            }),
          ],
          {
            env: {
              ...process.env,
              HOME: env.fakeHome,
              USERPROFILE: env.fakeHome,
              PI_CODING_AGENT_DIR: env.isolatedPiDir,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          }
        );
        let stdout = '';
        let doneResolve!: (res: { code: number | null; signal: NodeJS.Signals | null }) => void;
        const exitedPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (r) => {
            doneResolve = r;
          }
        );
        child.on('exit', (code, signal) => doneResolve({ code, signal }));
        child.stdout?.on('data', (chunk: Buffer) => {
          stdout += chunk.toString('utf8');
          if (stdout.includes('NORMAL_DONE')) {
            resolve({ exited: exitedPromise });
          }
        });
        child.on('error', reject);
      });
      expect((await exited).code).toBe(0);

      const rtChild = await createSessionRuntime({ dataDir: childDataDir });
      runtimes.push(rtChild);
      const childPage = await rtChild.readSessionMessages({
        projectId: 'proj-sub-322b',
        sessionId: 'sub-322b-01',
      });
      expect(childPage.items.map((i) => i.role)).toEqual(['user', 'assistant']);
      expect(childPage.items[1]?.text).toBe('子进程首轮完成');
      await rtChild.close();

      // 2. Discard unsettled turn negative control + long session cold read benchmark
      const server = await startMockMagpieServer(async (ctx) => {
        const userText = getLastWireUserText(ctx, 'openai-completions');
        if (userText === 'unsettled-ask') {
          return sendWireToolCall(ctx, 'openai-completions', {
            id: 'call_discard_322b',
            name: 'ephemeral_op',
            args: { target: 'discarded' },
          });
        }
        return sendWireText(ctx, 'openai-completions', ['settled-ok']);
      });
      servers.push(server);

      const rt = await createSessionRuntime({ dataDir: env.dataDir });
      runtimes.push(rt);
      const project = { projectId: 'proj-discard-322b', workspace: '/virtual/proj-discard-322b' };
      const magpie = {
        baseUrl: server.baseUrl,
        api: 'openai-completions' as const,
        modelId: 'mock-model',
        apiKey: 'mock-key',
      };

      const sDiscard = await rt.createSession({
        sessionId: 'sess-discard-322b',
        project,
        magpie,
        disposeGracePeriodMs: 20,
        tools: [
          {
            name: 'ephemeral_op',
            label: 'Ephemeral Op',
            description: 'Holds briefly for unload interruption',
            parameters: Type.Object({ target: Type.String() }),
            async execute() {
              await new Promise((r) => setTimeout(r, 100));
              return { content: [{ type: 'text', text: 'never' }], details: {} };
            },
          },
        ],
        policy: { allowedTools: ['ephemeral_op'] },
      });
      await sDiscard.send('settled-ask');
      const pHung = sDiscard.send('unsettled-ask');
      await new Promise((r) => setTimeout(r, 30));
      await sDiscard.unload();
      await pHung.catch(() => undefined);

      // Before discard resolution, unsettled user prompt is still on disk
      const beforeDiscard = await rt.readSessionMessages({
        projectId: project.projectId,
        sessionId: 'sess-discard-322b',
      });
      const unsettledEntryId = beforeDiscard.items.find((i) => i.text === 'unsettled-ask')?.entryId;
      expect(unsettledEntryId).toBeDefined();

      const reopened = await rt.openSession({ sessionId: 'sess-discard-322b', project, magpie });
      await reopened.resolveInterruption({ strategy: 'discard-unsettled-turn' });
      await reopened.unload();

      // After discard-unsettled-turn, discarded entry is invisible both in list and by old entryId
      const afterDiscard = await rt.readSessionMessages({
        projectId: project.projectId,
        sessionId: 'sess-discard-322b',
      });
      expect(afterDiscard.items.map((i) => i.text)).toEqual(['settled-ask', 'settled-ok']);
      if (unsettledEntryId) {
        await expect(
          rt.readSessionMessage({
            projectId: project.projectId,
            sessionId: 'sess-discard-322b',
            entryId: unsettledEntryId,
          })
        ).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
      }

      // 3. Representative long-session cold read measurement (600 turns = 1200 entries)
      const sLong = await rt.createSession({ sessionId: 'sess-long-bench', project, magpie });
      await sLong.send('seed-long');
      await sLong.unload();
      await rt.close();

      const [longFile] = collectJsonlFiles(env.dataDir).filter((f) =>
        f.includes('sess-long-bench')
      );
      expect(longFile).toBeDefined();
      if (longFile) {
        const headerLines = readFileSync(longFile, 'utf8').trimEnd().split('\n');
        const last = JSON.parse(headerLines[headerLines.length - 1] as string) as { id: string };
        let parentId = last.id;
        const syntheticLines: string[] = [...headerLines];
        const bodySample = '长会话负载正文内容_'.repeat(30);
        for (let i = 1; i <= 600; i += 1) {
          const uId = `u_${i}`;
          const aId = `a_${i}`;
          syntheticLines.push(
            JSON.stringify({
              type: 'message',
              id: uId,
              parentId,
              timestamp: '2026-12-25T10:00:00.000Z',
              message: {
                role: 'user',
                content: `Turn-${i}: ${bodySample}`,
                timestamp: 1_700_000_000_000 + i,
              },
            })
          );
          syntheticLines.push(
            JSON.stringify({
              type: 'message',
              id: aId,
              parentId: uId,
              timestamp: '2026-12-25T10:00:01.000Z',
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: `Reply-${i}: ${bodySample}` }],
                api: 'openai-completions',
                provider: 'magpie',
                model: 'mock-model',
                usage: {
                  input: 10,
                  output: 10,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 20,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: 'stop',
                timestamp: 1_700_000_000_001 + i,
              },
            })
          );
          parentId = aId;
        }
        writeFileSync(longFile, `${syntheticLines.join('\n')}\n`, 'utf8');
        const fileBytes = statSync(longFile).size;

        const rtCold = await createSessionRuntime({ dataDir: env.dataDir });
        runtimes.push(rtCold);

        const t0 = performance.now();
        const coldPage = await rtCold.readSessionMessages({
          projectId: project.projectId,
          sessionId: 'sess-long-bench',
        });
        const listMs = performance.now() - t0;

        const targetId = coldPage.items[0]?.entryId as string;
        const t1 = performance.now();
        const coldSingle = await rtCold.readSessionMessage({
          projectId: project.projectId,
          sessionId: 'sess-long-bench',
          entryId: targetId,
        });
        const singleMs = performance.now() - t1;

        expect(coldPage.items).toHaveLength(6);
        expect(coldPage.hasMore).toBe(true);
        expect(coldSingle.entryId).toBe(targetId);
        // Output stays bounded by defaults even on 1200+ entry transcript
        expect(
          coldPage.items.reduce((sum, item) => sum + countCodePoints(item.text), 0)
        ).toBeLessThanOrEqual(DEFAULT_MESSAGE_PAGE_MAX_CHARS);
        expect(listMs).toBeLessThan(5_000);
        expect(singleMs).toBeLessThan(5_000);
        console.info(
          `[3.2.2-B cold-read probe] entries=1202 fileBytes=${fileBytes} listMs=${listMs.toFixed(2)} singleMs=${singleMs.toFixed(2)}`
        );
      }
    } finally {
      env.restoreEnv();
    }
  });
});
