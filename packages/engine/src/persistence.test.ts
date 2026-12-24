import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Type } from 'typebox';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createExecutionHostSession,
  EnginePersistenceError,
  type HostToolDefinition,
  REDACTED_VALUE,
  readSanitizedPersistedMessages,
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
});
