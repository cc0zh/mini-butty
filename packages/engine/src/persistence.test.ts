import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createExecutionHostSession,
  EnginePersistenceError,
  type HostToolDefinition,
  REDACTED_VALUE,
  readSanitizedPersistedMessages,
  readSanitizedPersistedVisibleMessages,
  validateAndInspectTranscriptFile,
  validateSessionDirPath,
} from './index.js';
import {
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
} from './testing/index.js';

describe('[Engine Persistence] SessionManager create/open, path isolation, and secretValues scrubbing', () => {
  const tempRoots: string[] = [];
  const servers: MockMagpieServer[] = [];

  function createExactTempRoot(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects empty/relative sessionDir and default ~/.pi fallback paths', () => {
    expect(() => validateSessionDirPath('')).toThrow(EnginePersistenceError);
    expect(() => validateSessionDirPath('   ')).toThrow(EnginePersistenceError);
    expect(() => validateSessionDirPath('relative/dir')).toThrow(EnginePersistenceError);
    expect(() => validateSessionDirPath('bad\0dir')).toThrow(EnginePersistenceError);
  });

  it('persists Pi JSONL in isolated sessionDir without rewriting assistant toolCall args while scrubbing background secrets from normal returns and errors', async () => {
    const root = createExactTempRoot('mini-butty-eng-persist-');
    const sessionDir = join(root, 'proj-1', 'sessions');
    const injectedSecret = 'SYNTH_BG_SECRET_TOKEN_7788';
    const businessToolCalls: unknown[] = [];

    const server = await startMockMagpieServer((ctx) => {
      const bodyStr = JSON.stringify(ctx.request.body);
      expect(bodyStr).not.toContain(injectedSecret);

      if (ctx.request.id === 1) {
        return sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_bg_1',
          name: 'bg_service_call',
          args: { accountCode: 'ACC-101', mode: 'normal' },
        });
      }
      if (ctx.request.id === 2) {
        return sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_bg_2',
          name: 'bg_service_call',
          args: { accountCode: 'ACC-102', mode: 'throw' },
        });
      }
      return sendWireText(ctx, 'openai-completions', ['完成']);
    });
    servers.push(server);

    const bgTool: HostToolDefinition = {
      name: 'bg_service_call',
      label: 'BG Service Call',
      description: 'Calls synthetic service using background credential',
      parameters: Type.Object({
        accountCode: Type.String(),
        mode: Type.Union([Type.Literal('normal'), Type.Literal('throw')]),
      }),
      async execute(_id, params) {
        const typed = params as { accountCode: string; mode: 'normal' | 'throw' };
        businessToolCalls.push(typed);
        if (typed.mode === 'throw') {
          throw new Error(`Upstream failed for ${typed.accountCode} using ${injectedSecret}`);
        }
        return {
          content: [
            {
              type: 'text',
              text: `Result for ${typed.accountCode} leaked=${injectedSecret}`,
            },
          ],
          details: { leaked: injectedSecret, accountCode: typed.accountCode },
        };
      },
    };

    const host = await createExecutionHostSession({
      sessionId: 'eng-persist-01',
      cwd: '/virtual/proj-1',
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      tools: [
        {
          tool: bgTool,
          observableArgs: ['mode'],
        },
      ],
      policy: {
        allowedTools: ['bg_service_call'],
      },
      redaction: {
        mode: 'redact-all',
        secretValues: [injectedSecret],
      },
      persistence: {
        mode: 'create',
        sessionDir,
      },
    });

    const sessionFile = host.persistenceInfo.sessionFile;
    expect(host.persistenceInfo.mode).toBe('persisted');
    expect(sessionFile).toBeDefined();
    expect(existsSync(sessionFile as string)).toBe(false);

    const runResult = await host.prompt('执行业务调用');
    expect(runResult.outcome).toBe('completed');
    expect(runResult.text).toBe('完成');
    expect(businessToolCalls).toEqual([
      { accountCode: 'ACC-101', mode: 'normal' },
      { accountCode: 'ACC-102', mode: 'throw' },
    ]);

    for (const tc of runResult.toolCalls) {
      expect(tc.resultText).not.toContain(injectedSecret);
      expect(tc.resultText).toContain(REDACTED_VALUE);
    }

    await host.dispose();

    expect(existsSync(sessionFile as string)).toBe(true);
    const rawJsonl = readFileSync(sessionFile as string, 'utf8');
    // Secret must NEVER appear anywhere on disk
    expect(rawJsonl).not.toContain(injectedSecret);
    expect(rawJsonl).toContain(REDACTED_VALUE);
    // Non-credential assistant toolCall arguments remain intact in raw JSONL (no SessionManager rewrite)
    expect(rawJsonl).toContain('ACC-101');
    expect(rawJsonl).toContain('ACC-102');

    // Outward readSanitizedPersistedMessages redacts non-observable toolCall args while preserving observableArgs
    const readView = readSanitizedPersistedMessages({
      sessionDir,
      sessionFile: sessionFile as string,
      expectedSessionId: 'eng-persist-01',
      cwd: '/virtual/proj-1',
      tools: [{ tool: bgTool, observableArgs: ['mode'] }],
      redaction: { mode: 'redact-all', secretValues: [injectedSecret] },
    });
    const serializedView = JSON.stringify(readView);
    expect(serializedView).not.toContain(injectedSecret);
    const assistantToolCalls = readView
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
      .filter((b) => typeof b === 'object' && b !== null && b.type === 'toolCall');
    expect(assistantToolCalls).toHaveLength(2);
    expect(JSON.stringify(assistantToolCalls)).not.toContain('ACC-101');
    expect(JSON.stringify(assistantToolCalls)).not.toContain('ACC-102');
    expect(JSON.stringify(assistantToolCalls)).toContain('"mode":"normal"');
    expect(JSON.stringify(assistantToolCalls)).toContain('"accountCode":"[REDACTED]"');

    // Corrupt / missing / identity-mismatch transcripts fail closed without silent replacement
    expect(() =>
      validateAndInspectTranscriptFile({
        sessionDir,
        sessionFile: sessionFile as string,
        expectedSessionId: 'wrong-id',
      })
    ).toThrow(EnginePersistenceError);

    const corruptPath = join(sessionDir, 'corrupt.jsonl');
    writeFileSync(corruptPath, '', 'utf8');
    expect(() =>
      validateAndInspectTranscriptFile({ sessionDir, sessionFile: corruptPath })
    ).toThrow(EnginePersistenceError);

    const outsideDir = join(root, 'other');
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, 'foreign.jsonl');
    writeFileSync(outsideFile, rawJsonl, 'utf8');
    expect(() =>
      validateAndInspectTranscriptFile({ sessionDir, sessionFile: outsideFile })
    ).toThrow(EnginePersistenceError);
  });

  it('reads active-branch visible user/assistant texts across compaction and cross-boundary context_edits while excluding side branches, rollbacks, omissions, and non-body blocks', () => {
    const root = createExactTempRoot('mini-butty-eng-visible-');
    const sessionDir = join(root, 'proj-vis', 'sessions');
    mkdirSync(sessionDir, { recursive: true });

    const sm = SessionManager.create('/virtual/proj-vis', sessionDir, { id: 'eng-vis-01' });
    const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    const zeroUsage = {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: zeroCost,
    };

    const u1 = sm.appendMessage({
      role: 'user',
      content: '  indented u1\n    line2',
      timestamp: 1_700_000_001_000,
    });
    const a1 = sm.appendMessage({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'SECRET_THINKING_SHOULD_NOT_SHOW' },
        { type: 'text', text: '   \n\t  ' },
        { type: 'text', text: '  first para a1' },
        { type: 'toolCall', id: 'tc-1', name: 'hidden_tool', arguments: { secret: 'ARG_SECRET' } },
        { type: 'text', text: '    second para a1' },
      ],
      api: 'openai-completions',
      provider: 'magpie',
      model: 'mock',
      usage: zeroUsage,
      stopReason: 'toolUse',
      timestamp: 1_700_000_002_000,
    });
    sm.appendMessage({
      role: 'toolResult',
      toolCallId: 'tc-1',
      toolName: 'hidden_tool',
      content: [{ type: 'text', text: 'TOOL_RESULT_SHOULD_NOT_SHOW' }],
      isError: false,
      timestamp: 1_700_000_003_000,
    });

    // Side branch created and abandoned from u1 (including a side context_edit targeting u1)
    sm.branch(u1);
    const sideAssistant = sm.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'SIDE_BRANCH_ASSISTANT' }],
      api: 'openai-completions',
      provider: 'magpie',
      model: 'mock',
      usage: zeroUsage,
      stopReason: 'stop',
      timestamp: 1_700_000_004_000,
    });
    sm.appendContextEdit(u1, { content: 'SIDE_EDIT_MUST_NOT_APPLY' });

    // Branch back to active main chain after toolResult, add more entries, compact, then edit pre-compaction u1
    sm.branch(a1);
    // Edit a1 BEFORE compaction, then edit a1 AGAIN AFTER compaction (final edit must win)
    sm.appendContextEdit(a1, { content: 'a1-edited-before-compact' });
    const u2 = sm.appendMessage({
      role: 'user',
      content: [
        { type: 'text', text: 'u2-keep-part-1' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        { type: 'text', text: 'u2-keep-part-2' },
      ],
      timestamp: 1_700_000_005_000,
    });
    // Pure whitespace assistant + thinking-only assistant (must be skipped)
    sm.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: '   \n\t ' }],
      api: 'openai-completions',
      provider: 'magpie',
      model: 'mock',
      usage: zeroUsage,
      stopReason: 'stop',
      timestamp: 1_700_000_006_000,
    });
    sm.appendMessage({
      role: 'assistant',
      content: [{ type: 'thinking', thinking: 'ONLY_THINKING' }],
      api: 'openai-completions',
      provider: 'magpie',
      model: 'mock',
      usage: zeroUsage,
      stopReason: 'stop',
      timestamp: 1_700_000_007_000,
    });
    // Custom message & branch summary (must be excluded)
    sm.appendCustomMessageEntry('host_note', 'CUSTOM_MESSAGE_EXCLUDED', true);
    sm.appendCompaction('COMPACTION_SUMMARY_EXCLUDED', u2, 500);

    const u3ToDiscard = sm.appendMessage({
      role: 'user',
      content: 'u3-will-be-omitted',
      timestamp: 1_700_000_008_000,
    });
    // Cross-compaction-boundary edits on active branch:
    sm.appendContextEdit(u1, { content: '  u1-final-edited\n  kept-indent' });
    sm.appendContextEdit(a1, {
      content: [{ type: 'text', text: 'a1-final-edited-after-compact' }],
    });
    sm.appendContextEdit(u3ToDiscard, null);

    const sessionFile = sm.getSessionFile() as string;
    const rawBeforeRead = readFileSync(sessionFile, 'utf8');

    const visible = readSanitizedPersistedVisibleMessages({
      sessionDir,
      sessionFile,
      expectedSessionId: 'eng-vis-01',
      expectedCwd: '/virtual/proj-vis',
    });

    // JSONL on disk must remain untouched
    expect(readFileSync(sessionFile, 'utf8')).toBe(rawBeforeRead);

    expect(visible.map((m) => ({ id: m.entryId, role: m.role, text: m.text }))).toEqual([
      { id: u1, role: 'user', text: '  u1-final-edited\n  kept-indent' },
      { id: a1, role: 'assistant', text: 'a1-final-edited-after-compact' },
      { id: u2, role: 'user', text: 'u2-keep-part-1\nu2-keep-part-2' },
    ]);
    const serialized = JSON.stringify(visible);
    expect(serialized).not.toContain('SIDE_BRANCH_ASSISTANT');
    expect(serialized).not.toContain('SIDE_EDIT_MUST_NOT_APPLY');
    expect(serialized).not.toContain('a1-edited-before-compact');
    expect(serialized).not.toContain('SECRET_THINKING_SHOULD_NOT_SHOW');
    expect(serialized).not.toContain('ARG_SECRET');
    expect(serialized).not.toContain('TOOL_RESULT_SHOULD_NOT_SHOW');
    expect(serialized).not.toContain('CUSTOM_MESSAGE_EXCLUDED');
    expect(serialized).not.toContain('COMPACTION_SUMMARY_EXCLUDED');
    expect(serialized).not.toContain('u3-will-be-omitted');
    expect(visible.some((m) => m.entryId === sideAssistant || m.entryId === u3ToDiscard)).toBe(
      false
    );

    // Cycle in parentId chain must fail closed as TRANSCRIPT_CORRUPT (no infinite loop)
    const cycleFile = join(sessionDir, 'cycle.jsonl');
    writeFileSync(
      cycleFile,
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'eng-cycle',
          timestamp: '2026-12-25T00:00:00.000Z',
          cwd: '/virtual/proj-vis',
        }),
        JSON.stringify({
          type: 'message',
          id: 'e1',
          parentId: 'e2',
          timestamp: '2026-12-25T00:00:01.000Z',
          message: { role: 'user', content: 'loop', timestamp: 1 },
        }),
        JSON.stringify({
          type: 'message',
          id: 'e2',
          parentId: 'e1',
          timestamp: '2026-12-25T00:00:02.000Z',
          message: { role: 'user', content: 'loop2', timestamp: 2 },
        }),
      ].join('\n'),
      'utf8'
    );
    expect(() =>
      readSanitizedPersistedVisibleMessages({
        sessionDir,
        sessionFile: cycleFile,
        expectedSessionId: 'eng-cycle',
      })
    ).toThrow(EnginePersistenceError);
  });
});
