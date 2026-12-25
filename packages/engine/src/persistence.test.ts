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
  readPersistedBranchBaseline,
  readSanitizedPersistedMessages,
  readSanitizedPersistedVisibleMessages,
  resolveInterruptedTranscript,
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

  it('refuses unprovable discard-unsettled-turn without hiding prior settled turn on mixed user/assistant + unsettled custom_message history', () => {
    const root = createExactTempRoot('mini-butty-eng-mixed-discard-');
    const sessionDir = join(root, 'proj-mixed', 'sessions');
    mkdirSync(sessionDir, { recursive: true });

    const sm = SessionManager.create('/virtual/proj-mixed', sessionDir, { id: 'eng-mixed-01' });
    const zeroUsage = {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };

    const u1 = sm.appendMessage({
      role: 'user',
      content: '上一轮真实问题',
      timestamp: 1_700_000_001_000,
    });
    const a1 = sm.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: '上一轮真实回答' }],
      api: 'openai-completions',
      provider: 'magpie',
      model: 'mock',
      usage: zeroUsage,
      stopReason: 'stop',
      timestamp: 1_700_000_002_000,
    });
    sm.appendCustomMessageEntry(
      'mini_butty_internal_continuation',
      '[MINI_BUTTY_INTERNAL_CONTINUATION origin=host_runtime user_authorized=false grants_permission=none]',
      false,
      { origin: 'host_internal_continuation', version: 1 }
    );

    const sessionFile = sm.getSessionFile() as string;
    const rawBefore = readFileSync(sessionFile, 'utf8');

    const beforeMessages = readSanitizedPersistedMessages({
      sessionDir,
      sessionFile,
      expectedSessionId: 'eng-mixed-01',
      cwd: '/virtual/proj-mixed',
    });
    expect(beforeMessages.map((m) => m.role)).toEqual(['user', 'assistant', 'custom']);

    const beforeVisible = readSanitizedPersistedVisibleMessages({
      sessionDir,
      sessionFile,
      expectedSessionId: 'eng-mixed-01',
      expectedCwd: '/virtual/proj-mixed',
    });
    expect(beforeVisible.map((m) => ({ id: m.entryId, role: m.role }))).toEqual([
      { id: u1, role: 'user' },
      { id: a1, role: 'assistant' },
    ]);

    expect(() =>
      resolveInterruptedTranscript({
        sessionDir,
        sessionFile,
        expectedSessionId: 'eng-mixed-01',
        expectedCwd: '/virtual/proj-mixed',
        cwd: '/virtual/proj-mixed',
        strategy: 'discard-unsettled-turn',
      })
    ).toThrow(EnginePersistenceError);

    expect(readFileSync(sessionFile, 'utf8')).toBe(rawBefore);
    const afterMessages = readSanitizedPersistedMessages({
      sessionDir,
      sessionFile,
      expectedSessionId: 'eng-mixed-01',
      cwd: '/virtual/proj-mixed',
    });
    expect(afterMessages.map((m) => m.role)).toEqual(['user', 'assistant', 'custom']);

    const afterVisible = readSanitizedPersistedVisibleMessages({
      sessionDir,
      sessionFile,
      expectedSessionId: 'eng-mixed-01',
      expectedCwd: '/virtual/proj-mixed',
    });
    expect(afterVisible.map((m) => ({ id: m.entryId, role: m.role }))).toEqual([
      { id: u1, role: 'user' },
      { id: a1, role: 'assistant' },
    ]);
  });

  it('supports provable turnBaseline discard across mixed history, empty baseline, pre-flush crash, same-ms, idempotent retry, and refuses unprovable boundaries', () => {
    const root = createExactTempRoot('mini-butty-eng-provable-discard-');
    const zeroUsage = {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };

    // 1. Mixed history WITH provable baseline (same-ms timestamps + unrelated custom_message before baseline)
    const dirMixed = join(root, 'mixed', 'sessions');
    mkdirSync(dirMixed, { recursive: true });
    const smMixed = SessionManager.create('/virtual/mixed', dirMixed, { id: 'eng-prov-01' });
    const sameMs = 1_700_000_010_000;
    const u1 = smMixed.appendMessage({ role: 'user', content: 'q1', timestamp: sameMs });
    const unrelatedCustom = smMixed.appendCustomMessageEntry('host_note', 'unrelated-note', false);
    const a1 = smMixed.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'ans1' }],
      api: 'openai-completions',
      provider: 'magpie',
      model: 'mock',
      usage: zeroUsage,
      stopReason: 'stop',
      timestamp: sameMs,
    });
    const fileMixed = smMixed.getSessionFile() as string;

    const baselineAfterTurn1 = readPersistedBranchBaseline({
      sessionDir: dirMixed,
      sessionFile: fileMixed,
      expectedSessionId: 'eng-prov-01',
      expectedCwd: '/virtual/mixed',
    });
    expect(baselineAfterTurn1).toEqual({ kind: 'entry', leafId: a1 });

    // Crash BEFORE Turn 2 wrote any JSONL entry -> discard-unsettled-turn is a clean no-op
    const preWriteInspection = resolveInterruptedTranscript({
      sessionDir: dirMixed,
      sessionFile: fileMixed,
      expectedSessionId: 'eng-prov-01',
      expectedCwd: '/virtual/mixed',
      cwd: '/virtual/mixed',
      strategy: 'discard-unsettled-turn',
      turnBaseline: baselineAfterTurn1,
    });
    expect(preWriteInspection.unpairedToolCalls).toEqual([]);
    expect(
      readSanitizedPersistedVisibleMessages({
        sessionDir: dirMixed,
        sessionFile: fileMixed,
        expectedSessionId: 'eng-prov-01',
      }).map((m) => m.entryId)
    ).toEqual([u1, a1]);

    // Now append an unsettled continuation turn with unpaired tool call at the same timestamp
    smMixed.appendCustomMessageEntry('mini_butty_internal_continuation', '[INTERNAL]', false);
    smMixed.appendMessage({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call_unsettled_mixed', name: 'op', arguments: { k: 1 } }],
      api: 'openai-completions',
      provider: 'magpie',
      model: 'mock',
      usage: zeroUsage,
      stopReason: 'toolUse',
      timestamp: sameMs,
    });

    const afterDiscardMixed = resolveInterruptedTranscript({
      sessionDir: dirMixed,
      sessionFile: fileMixed,
      expectedSessionId: 'eng-prov-01',
      expectedCwd: '/virtual/mixed',
      cwd: '/virtual/mixed',
      strategy: 'discard-unsettled-turn',
      turnBaseline: baselineAfterTurn1,
    });
    expect(afterDiscardMixed.unpairedToolCalls).toEqual([]);
    const projectedAfter = readSanitizedPersistedMessages({
      sessionDir: dirMixed,
      sessionFile: fileMixed,
      expectedSessionId: 'eng-prov-01',
      cwd: '/virtual/mixed',
    });
    // Preserves u1, unrelatedCustom, and a1; discards ONLY post-baseline entries
    expect(projectedAfter.map((m) => m.role)).toEqual(['user', 'custom', 'assistant']);
    expect(
      readSanitizedPersistedVisibleMessages({
        sessionDir: dirMixed,
        sessionFile: fileMixed,
        expectedSessionId: 'eng-prov-01',
      }).map((m) => m.entryId)
    ).toEqual([u1, a1]);

    // Repeated recovery (e.g. retry after index write failure) must be idempotent without duplicating edits
    const jsonlLinesAfterFirst = readFileSync(fileMixed, 'utf8').trimEnd().split('\n').length;
    resolveInterruptedTranscript({
      sessionDir: dirMixed,
      sessionFile: fileMixed,
      expectedSessionId: 'eng-prov-01',
      expectedCwd: '/virtual/mixed',
      cwd: '/virtual/mixed',
      strategy: 'discard-unsettled-turn',
      turnBaseline: baselineAfterTurn1,
    });
    const jsonlLinesAfterRetry = readFileSync(fileMixed, 'utf8').trimEnd().split('\n').length;
    expect(jsonlLinesAfterRetry).toBe(jsonlLinesAfterFirst);

    // 2. Empty baseline discards first custom+toolUse turn cleanly
    const dirEmpty = join(root, 'empty', 'sessions');
    mkdirSync(dirEmpty, { recursive: true });
    const missingFile = join(dirEmpty, 'not-yet-created.jsonl');
    expect(
      readPersistedBranchBaseline({
        sessionDir: dirEmpty,
        sessionFile: missingFile,
      })
    ).toEqual({ kind: 'empty' });

    const smEmpty = SessionManager.create('/virtual/empty', dirEmpty, { id: 'eng-empty-01' });
    smEmpty.appendCustomMessageEntry('mini_butty_internal_continuation', '[INTERNAL]', false);
    smEmpty.appendMessage({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call_e1', name: 'op', arguments: {} }],
      api: 'openai-completions',
      provider: 'magpie',
      model: 'mock',
      usage: zeroUsage,
      stopReason: 'toolUse',
      timestamp: sameMs,
    });
    const fileEmpty = smEmpty.getSessionFile() as string;
    const resolvedEmpty = resolveInterruptedTranscript({
      sessionDir: dirEmpty,
      sessionFile: fileEmpty,
      expectedSessionId: 'eng-empty-01',
      cwd: '/virtual/empty',
      strategy: 'discard-unsettled-turn',
      turnBaseline: { kind: 'empty' },
    });
    expect(resolvedEmpty.unpairedToolCalls).toEqual([]);
    expect(
      readSanitizedPersistedMessages({
        sessionDir: dirEmpty,
        sessionFile: fileEmpty,
        expectedSessionId: 'eng-empty-01',
        cwd: '/virtual/empty',
      })
    ).toEqual([]);

    // 3. Refuses discard when baseline entry is off active branch (rollback/branch) or compaction happened after baseline
    const dirBranch = join(root, 'branch', 'sessions');
    mkdirSync(dirBranch, { recursive: true });
    const smBranch = SessionManager.create('/virtual/branch', dirBranch, { id: 'eng-branch-01' });
    const bu1 = smBranch.appendMessage({ role: 'user', content: 'b-u1', timestamp: 1 });
    const ba1 = smBranch.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'b-a1' }],
      api: 'openai-completions',
      provider: 'magpie',
      model: 'mock',
      usage: zeroUsage,
      stopReason: 'stop',
      timestamp: 2,
    });
    // Branch back to bu1 -> ba1 is no longer on active branch
    smBranch.branch(bu1);
    smBranch.appendMessage({ role: 'user', content: 'b-u2-side', timestamp: 3 });
    const fileBranch = smBranch.getSessionFile() as string;
    const rawBranchBefore = readFileSync(fileBranch, 'utf8');
    expect(() =>
      resolveInterruptedTranscript({
        sessionDir: dirBranch,
        sessionFile: fileBranch,
        expectedSessionId: 'eng-branch-01',
        cwd: '/virtual/branch',
        strategy: 'discard-unsettled-turn',
        turnBaseline: { kind: 'entry', leafId: ba1 },
      })
    ).toThrow(EnginePersistenceError);
    expect(readFileSync(fileBranch, 'utf8')).toBe(rawBranchBefore);

    // Compaction boundary after baseline must refuse discard
    const dirComp = join(root, 'comp', 'sessions');
    mkdirSync(dirComp, { recursive: true });
    const smComp = SessionManager.create('/virtual/comp', dirComp, { id: 'eng-comp-01' });
    const cu1 = smComp.appendMessage({ role: 'user', content: 'c-u1', timestamp: 1 });
    const ca1 = smComp.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'c-a1' }],
      api: 'openai-completions',
      provider: 'magpie',
      model: 'mock',
      usage: zeroUsage,
      stopReason: 'stop',
      timestamp: 2,
    });
    const cu2 = smComp.appendMessage({ role: 'user', content: 'c-u2', timestamp: 3 });
    smComp.appendCompaction('summary', cu2, 100);
    const fileComp = smComp.getSessionFile() as string;
    const rawCompBefore = readFileSync(fileComp, 'utf8');
    expect(() =>
      resolveInterruptedTranscript({
        sessionDir: dirComp,
        sessionFile: fileComp,
        expectedSessionId: 'eng-comp-01',
        cwd: '/virtual/comp',
        strategy: 'discard-unsettled-turn',
        turnBaseline: { kind: 'entry', leafId: ca1 },
      })
    ).toThrow(EnginePersistenceError);
    expect(readFileSync(fileComp, 'utf8')).toBe(rawCompBefore);
    expect(
      readSanitizedPersistedVisibleMessages({
        sessionDir: dirComp,
        sessionFile: fileComp,
        expectedSessionId: 'eng-comp-01',
      }).map((m) => m.entryId)
    ).toEqual([cu1, ca1, cu2]);
    expect(unrelatedCustom).toBeTruthy();

    // 4. Legacy without baseline: settled tail refuses instead of silently acknowledging; ordinary unsettled user turn still works
    const dirLegacy = join(root, 'legacy', 'sessions');
    mkdirSync(dirLegacy, { recursive: true });
    const smLegacy = SessionManager.create('/virtual/legacy', dirLegacy, { id: 'eng-leg-01' });
    const lu1 = smLegacy.appendMessage({ role: 'user', content: 'leg-u1', timestamp: 1 });
    const la1 = smLegacy.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'leg-a1' }],
      api: 'openai-completions',
      provider: 'magpie',
      model: 'mock',
      usage: zeroUsage,
      stopReason: 'stop',
      timestamp: 2,
    });
    const fileLegacy = smLegacy.getSessionFile() as string;
    expect(() =>
      resolveInterruptedTranscript({
        sessionDir: dirLegacy,
        sessionFile: fileLegacy,
        expectedSessionId: 'eng-leg-01',
        cwd: '/virtual/legacy',
        strategy: 'discard-unsettled-turn',
      })
    ).toThrow(EnginePersistenceError);

    // Append legacy ordinary unsettled turn
    smLegacy.appendMessage({ role: 'user', content: 'leg-u2', timestamp: 3 });
    smLegacy.appendMessage({
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call_leg_2', name: 'op', arguments: {} }],
      api: 'openai-completions',
      provider: 'magpie',
      model: 'mock',
      usage: zeroUsage,
      stopReason: 'toolUse',
      timestamp: 4,
    });
    const resolvedLegacy = resolveInterruptedTranscript({
      sessionDir: dirLegacy,
      sessionFile: fileLegacy,
      expectedSessionId: 'eng-leg-01',
      cwd: '/virtual/legacy',
      strategy: 'discard-unsettled-turn',
    });
    expect(resolvedLegacy.unpairedToolCalls).toEqual([]);
    expect(
      readSanitizedPersistedVisibleMessages({
        sessionDir: dirLegacy,
        sessionFile: fileLegacy,
        expectedSessionId: 'eng-leg-01',
      }).map((m) => m.entryId)
    ).toEqual([lu1, la1]);
  });
});
