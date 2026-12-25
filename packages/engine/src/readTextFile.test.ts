import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createEngineSession,
  createExecutionHostSession,
  createReadResourceScope,
  createReadTextFileTool,
  type ExecutionHostSession,
  type MagpieApi,
  READ_TEXT_FILE_TOOL_NAME,
  REDACTED_VALUE,
} from './index.js';
import {
  getWireToolNames,
  getWireToolOutputsSinceLastUser,
  type MockMagpieServer,
  sendWireText,
  sendWireToolCall,
  startMockMagpieServer,
} from './testing/index.js';
import { createDeferred, withTimeout } from './testing/syncHelpers.js';

const PROTOCOLS: readonly MagpieApi[] = ['openai-completions', 'openai-responses'];

describe('[Module Unit & Contract] M3.1 scoped read_text_file & ReadResourceScope', () => {
  const tempRoots: string[] = [];
  const junctionPaths: string[] = [];
  const hosts: ExecutionHostSession[] = [];
  const servers: MockMagpieServer[] = [];

  function createExactTempRoot(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const host of hosts.splice(0)) {
      if (!host.isDisposed) {
        await host.dispose();
      }
    }
    for (const server of servers.splice(0)) {
      await server.close();
    }
    for (const junc of junctionPaths.splice(0).reverse()) {
      try {
        unlinkSync(junc);
      } catch {
        // Ignore if already unlinked or not created.
      }
    }
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps read_text_file disabled by default and rejects ungranted/invalid scope configs', async () => {
    const root = createExactTempRoot('mb-m31-defaults-');
    const regularFile = join(root, 'doc.txt');
    const subDir = join(root, 'dir');
    mkdirSync(subDir);
    writeFileSync(regularFile, 'hello', 'utf8');

    const defaultEngine = await createEngineSession({
      magpie: { baseUrl: 'http://127.0.0.1:1/v1', modelId: 'm', apiKey: 'k' },
    });
    try {
      expect(defaultEngine.activeTools).toEqual([]);
    } finally {
      defaultEngine.dispose();
    }

    const defaultHost = await createExecutionHostSession({
      magpie: { baseUrl: 'http://127.0.0.1:1/v1', modelId: 'm', apiKey: 'k' },
    });
    hosts.push(defaultHost);
    expect(defaultHost.assembledTools).toEqual([]);

    const scope = createReadResourceScope({ files: [regularFile] });
    const hostWithoutAllowlist = await createExecutionHostSession({
      magpie: { baseUrl: 'http://127.0.0.1:1/v1', modelId: 'm', apiKey: 'k' },
      tools: [createReadTextFileTool({ scope })],
    });
    hosts.push(hostWithoutAllowlist);
    expect(hostWithoutAllowlist.assembledTools).toEqual([]);

    // Invalid scope paths
    expect(() => createReadResourceScope({ files: ['relative.txt'] })).toThrow();
    expect(() => createReadResourceScope({ files: ['~/secret.txt'] })).toThrow();
    expect(() => createReadResourceScope({ files: ['file:///tmp/a.txt'] })).toThrow();
    expect(() => createReadResourceScope({ files: [subDir] })).toThrow();
    expect(() => createReadResourceScope({ directories: [regularFile] })).toThrow();
    if (process.platform === 'win32') {
      expect(() => createReadResourceScope({ files: ['\\root-relative.txt'] })).toThrow();
      expect(() => createReadResourceScope({ files: ['C:drive-relative.txt'] })).toThrow();
    }
  });

  it('rejects out-of-scope paths, traversal, symlinks, Windows junctions, binary/oversized files with 0 content reads', async () => {
    const root = createExactTempRoot('mb-m31-sec-');
    const allowedDir = join(root, 'allowed');
    const nestedDir = join(allowedDir, 'nested');
    const outsideDir = join(root, 'outside');
    mkdirSync(nestedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const allowedFile = join(allowedDir, 'readme.txt');
    const nestedFile = join(nestedDir, 'note.md');
    const internalAlias = join(allowedDir, 'internal-alias.md');
    const outsideSecret = join(outsideDir, 'secret.txt');
    const siblingFile = join(root, 'sibling.txt');
    const binaryFile = join(allowedDir, 'bin.dat');
    const emptyFile = join(allowedDir, 'empty.txt');
    const bigFile = join(allowedDir, 'big.txt');

    writeFileSync(allowedFile, 'Line 1\r\nLine 2 🚀\r\nLine 3 中文\r\n', 'utf8');
    writeFileSync(nestedFile, 'nested content', 'utf8');
    writeFileSync(outsideSecret, 'OUTSIDE_SECRET_DO_NOT_READ_9911', 'utf8');
    writeFileSync(siblingFile, 'SIBLING_SECRET_DO_NOT_READ_7722', 'utf8');
    writeFileSync(binaryFile, Buffer.from([0x48, 0x65, 0x00, 0x6f]));
    writeFileSync(emptyFile, '', 'utf8');
    writeFileSync(bigFile, 'x'.repeat(2048), 'utf8');

    const juncEscape = join(allowedDir, 'junc-escape');
    const symlinkEscape = join(allowedDir, 'sym-escape.txt');
    const brokenSymlink = join(allowedDir, 'broken-sym.txt');

    try {
      symlinkSync(nestedFile, internalAlias, 'file');
    } catch {
      // If file symlinks require elevated privileges on this Windows account, skip file symlink alias.
    }
    let hasSymlinkEscape = false;
    try {
      symlinkSync(outsideSecret, symlinkEscape, 'file');
      symlinkSync(join(outsideDir, 'nonexistent.txt'), brokenSymlink, 'file');
      hasSymlinkEscape = true;
    } catch {
      // File symlinks may require developer mode on Windows; junction below always works.
    }

    if (process.platform === 'win32') {
      symlinkSync(outsideDir, juncEscape, 'junction');
      junctionPaths.push(juncEscape);
    } else {
      symlinkSync(outsideDir, juncEscape, 'dir');
    }

    const scope = createReadResourceScope({
      directories: [allowedDir],
    });
    const tool = createReadTextFileTool({ scope, maxFileBytes: 1024 });

    const openSpy = vi.spyOn(fsPromises, 'open');
    const lstatSpy = vi.spyOn(fsPromises, 'lstat');

    const callTool = (
      t: ReturnType<typeof createReadTextFileTool>,
      args: { readonly path: string; readonly offset?: number; readonly limit?: number }
    ) => t.execute('call-1', args, undefined, undefined, undefined as never);

    // 1. Authorized reads (format variants, relative path, line slicing, empty file)
    const fullRes = await callTool(tool, { path: allowedFile.replace(/\\/g, '/') });
    expect(fullRes.content[0]).toEqual({
      type: 'text',
      text: 'Line 1\r\nLine 2 🚀\r\nLine 3 中文\r\n',
    });

    const slicedRes = await callTool(tool, { path: 'readme.txt', offset: 2, limit: 1 });
    expect(slicedRes.content[0]).toEqual({ type: 'text', text: 'Line 2 🚀' });

    const nestedRes = await callTool(tool, { path: 'nested/./note.md' });
    expect(nestedRes.content[0]).toEqual({ type: 'text', text: 'nested content' });

    const emptyRes = await callTool(tool, { path: emptyFile });
    expect(emptyRes.content[0]).toEqual({ type: 'text', text: '' });
    await expect(callTool(tool, { path: emptyFile, offset: 2 })).rejects.toThrow(
      /OFFSET_OUT_OF_RANGE/
    );

    if (existsSync(internalAlias)) {
      const aliasRes = await callTool(tool, { path: internalAlias });
      expect(aliasRes.content[0]).toEqual({ type: 'text', text: 'nested content' });
    }

    // Reset spy counts before negative tests to prove 0 opens on denied paths.
    openSpy.mockClear();
    lstatSpy.mockClear();

    // 2. Lexical escapes / invalid paths -> 0 lstat AND 0 open calls
    const lexicalDeniedPaths = [
      outsideSecret,
      siblingFile,
      join(allowedDir, '..', 'outside', 'secret.txt'),
      '../outside/secret.txt',
      '~/secret.txt',
      '~',
      `file://${outsideSecret}`,
      process.cwd(),
      join(process.cwd(), 'package.json'),
    ];
    if (process.platform === 'win32') {
      lexicalDeniedPaths.push('\\outside.txt', '/outside.txt', 'C:relative.txt');
    }

    for (const badPath of lexicalDeniedPaths) {
      await expect(callTool(tool, { path: badPath })).rejects.toThrow(
        /RESOURCE_ACCESS_DENIED|INVALID_PATH/
      );
    }
    expect(lstatSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();

    // 3. Symlink & Windows junction escapes -> metadata checked, 0 open calls & no path echo
    await expect(callTool(tool, { path: 'junc-escape/secret.txt' })).rejects.toThrow(
      /RESOURCE_ACCESS_DENIED/
    );
    await expect(callTool(tool, { path: join(juncEscape, 'secret.txt') })).rejects.toThrow(
      /RESOURCE_ACCESS_DENIED/
    );
    if (hasSymlinkEscape) {
      await expect(callTool(tool, { path: symlinkEscape })).rejects.toThrow(
        /RESOURCE_ACCESS_DENIED/
      );
      await expect(callTool(tool, { path: brokenSymlink })).rejects.toThrow(
        /RESOURCE_ACCESS_DENIED/
      );
    }
    expect(openSpy).not.toHaveBeenCalled();

    // 4. Directory / oversized / binary checks
    await expect(callTool(tool, { path: nestedDir })).rejects.toThrow(/NOT_REGULAR_FILE/);
    await expect(callTool(tool, { path: bigFile })).rejects.toThrow(/FILE_TOO_LARGE/);
    await expect(callTool(tool, { path: binaryFile })).rejects.toThrow(/UNSUPPORTED_BINARY_FILE/);

    // 5. Explicit file grant swapped to symlink pointing outside -> 0 open calls
    if (hasSymlinkEscape) {
      const targetFile = join(root, 'swappable.txt');
      writeFileSync(targetFile, 'safe initial', 'utf8');
      const fileScope = createReadResourceScope({ files: [targetFile] });
      const fileTool = createReadTextFileTool({ scope: fileScope });
      rmSync(targetFile);
      symlinkSync(outsideSecret, targetFile, 'file');
      openSpy.mockClear();
      await expect(callTool(fileTool, { path: targetFile })).rejects.toThrow(
        /RESOURCE_ACCESS_DENIED/
      );
      expect(openSpy).not.toHaveBeenCalled();
    }
  });

  for (const api of PROTOCOLS) {
    it(`supports two-file grant, single-file revocation preserving sibling, and Host output limits via real Pi (${api})`, async () => {
      const root = createExactTempRoot(`mb-m31-e2e-${api}-`);
      const fileA = join(root, 'doc-a.txt');
      const fileB = join(root, 'doc-b.txt');
      const secretOutside = join(root, 'ungranted.txt');
      const secretText = 'UNGRANTED_HOST_SECRET_4499';
      writeFileSync(fileA, 'Alpha content 第一份资料', 'utf8');
      writeFileSync(fileB, 'Beta content 第二份资料 🚀', 'utf8');
      writeFileSync(secretOutside, secretText, 'utf8');

      const scope = createReadResourceScope({ files: [fileA, fileB] });
      const openSpy = vi.spyOn(fsPromises, 'open');

      let turn = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        turn += 1;
        if (turn === 1) {
          expect(getWireToolNames(ctx.request)).toEqual([READ_TEXT_FILE_TOOL_NAME]);
          await sendWireToolCall(ctx, api, {
            id: 'call_read_a',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileA },
          });
          return;
        }
        if (turn === 2) {
          const outputs = getWireToolOutputsSinceLastUser(ctx, api);
          expect(outputs[0]).toContain('Alpha content 第一份资料');
          await sendWireToolCall(ctx, api, {
            id: 'call_read_ungranted',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: secretOutside },
          });
          return;
        }
        if (turn === 3) {
          const outputs = getWireToolOutputsSinceLastUser(ctx, api);
          expect(outputs.at(-1)).toContain('RESOURCE_ACCESS_DENIED');
          expect(outputs.at(-1)).not.toContain(secretOutside);
          expect(outputs.at(-1)).not.toContain(secretText);
          await sendWireText(ctx, api, ['Read A and denied ungranted.']);
          return;
        }
        if (turn === 4) {
          // After fileA was revoked, model tries fileA again -> denied, then reads fileB -> succeeds
          await sendWireToolCall(ctx, api, {
            id: 'call_read_a_revoked',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileA },
          });
          return;
        }
        if (turn === 5) {
          const outputs = getWireToolOutputsSinceLastUser(ctx, api);
          expect(outputs.at(-1)).toContain('RESOURCE_ACCESS_DENIED');
          await sendWireToolCall(ctx, api, {
            id: 'call_read_b',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: fileB },
          });
          return;
        }
        const outputs = getWireToolOutputsSinceLastUser(ctx, api);
        expect(outputs.at(-1)).toContain('Beta content 第二份资料 🚀');
        await sendWireText(ctx, api, ['B still readable after A revoked.']);
      });
      servers.push(server);

      const host = await createExecutionHostSession({
        sessionId: `m31-host-${api}`,
        magpie: { baseUrl: server.baseUrl, api, modelId: 'mock-model', apiKey: 'mock-key' },
        tools: [createReadTextFileTool({ scope })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
      });
      hosts.push(host);

      const r1 = await withTimeout(host.prompt('Read doc A and check ungranted'), 10_000, 'r1');
      expect(r1.errorMessage).toBeUndefined();
      expect(r1.outcome).toBe('completed');
      expect(r1.text).toBe('Read A and denied ungranted.');
      expect(openSpy).toHaveBeenCalledTimes(1); // Only fileA opened!
      expect(JSON.stringify(r1.events)).not.toContain(secretText);
      expect(JSON.stringify(host.getMessages())).not.toContain(secretText);
      // Fail-closed redact-all hides args in outward observations by default
      expect(r1.toolCalls[0]?.args).toEqual({ path: REDACTED_VALUE });

      // Revoke ONLY fileA; fileB and the tool itself must remain usable!
      expect(scope.revokeFile(fileA)).toBe(true);
      expect(scope.revokeFile(fileA)).toBe(false);
      expect(host.getVisibleTools()).toEqual([READ_TEXT_FILE_TOOL_NAME]);

      openSpy.mockClear();
      const r2 = await withTimeout(host.prompt('Read A then B'), 10_000, 'r2');
      expect(r2.outcome).toBe('completed');
      expect(r2.text).toBe('B still readable after A revoked.');
      expect(openSpy).toHaveBeenCalledTimes(1); // Only fileB opened; revoked fileA had 0 opens!

      // Now revoke the entire tool and verify wire tools list removes it on next turn
      expect(host.revokeTool(READ_TEXT_FILE_TOOL_NAME)).toBe(true);
      expect(host.getVisibleTools()).toEqual([]);

      // Verify toolOutput.maxBytes truncates large authorized UTF-8 file cleanly without disk spill
      const bigAllowed = join(root, 'big-allowed.txt');
      writeFileSync(bigAllowed, '中文文本🚀'.repeat(200), 'utf8');
      const scopeTrunc = createReadResourceScope({ files: [bigAllowed] });
      let truncTurn = 0;
      const truncServer = await startMockMagpieServer(async (ctx) => {
        truncTurn += 1;
        if (truncTurn === 1) {
          await sendWireToolCall(ctx, api, {
            id: 'call_trunc',
            name: READ_TEXT_FILE_TOOL_NAME,
            args: { path: bigAllowed },
          });
          return;
        }
        const outputs = getWireToolOutputsSinceLastUser(ctx, api);
        const out = outputs.at(-1) ?? '';
        expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(300);
        expect(out).toContain('truncated');
        await sendWireText(ctx, api, ['Truncated cleanly.']);
      });
      servers.push(truncServer);
      const truncHost = await createExecutionHostSession({
        sessionId: `m31-trunc-${api}`,
        magpie: { baseUrl: truncServer.baseUrl, api, modelId: 'mock-model', apiKey: 'mock-key' },
        tools: [createReadTextFileTool({ scope: scopeTrunc })],
        policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
        toolOutput: { maxBytes: 300, adaptToContextWindow: false },
      });
      hosts.push(truncHost);
      const truncRes = await withTimeout(truncHost.prompt('Read big file'), 10_000, 'truncRes');
      expect(truncRes.outcome).toBe('completed');
      expect(truncRes.text).toBe('Truncated cleanly.');
    });
  }

  it('enforces resource revocation, tool revocation, and abort during async policy.authorize before real read, with per-session isolation', async () => {
    const root = createExactTempRoot('mb-m31-async-');
    const fileA = join(root, 'a.txt');
    const fileB = join(root, 'b.txt');
    writeFileSync(fileA, 'SECRET_A_CONTENT', 'utf8');
    writeFileSync(fileB, 'SAFE_B_CONTENT', 'utf8');

    const scope1 = createReadResourceScope({ files: [fileA, fileB] });
    const scope2 = createReadResourceScope({ files: [fileA] });
    const openSpy = vi.spyOn(fsPromises, 'open');

    // Scenario A: scope.revokeFile(fileA) happens while policy.authorize awaits
    const gateRevoke = createDeferred<void>();
    const authEntered = createDeferred<void>();
    let turnA = 0;
    const serverA = await startMockMagpieServer(async (ctx) => {
      turnA += 1;
      if (turnA === 1) {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_async_revoke',
          name: READ_TEXT_FILE_TOOL_NAME,
          args: { path: fileA },
        });
        return;
      }
      if (turnA === 2) {
        const outputs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');
        expect(outputs.at(-1)).toContain('RESOURCE_ACCESS_DENIED');
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_b_ok',
          name: READ_TEXT_FILE_TOOL_NAME,
          args: { path: fileB },
        });
        return;
      }
      const outputs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');
      expect(outputs.at(-1)).toContain('SAFE_B_CONTENT');
      await sendWireText(ctx, 'openai-completions', ['Async revoke checked; B succeeded.']);
    });
    servers.push(serverA);

    const host1 = await createExecutionHostSession({
      sessionId: 'm31-async-1',
      magpie: {
        baseUrl: serverA.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      tools: [createReadTextFileTool({ scope: scope1 })],
      policy: {
        allowedTools: [READ_TEXT_FILE_TOOL_NAME],
        async authorize(ctx) {
          if (!authEntered.isSettled()) {
            authEntered.resolve();
            await gateRevoke.promise;
          }
          expect(ctx.signal.aborted).toBe(false);
          return { allowed: true };
        },
      },
    });
    hosts.push(host1);

    // Session 2 has independent scope2 with fileA still valid
    const host2 = await createExecutionHostSession({
      sessionId: 'm31-async-2',
      magpie: {
        baseUrl: serverA.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      tools: [createReadTextFileTool({ scope: scope2 })],
      policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
    });
    hosts.push(host2);

    const runPromise = host1.prompt('Read A then B');
    await withTimeout(authEntered.promise, 5_000, 'authEntered');
    expect(scope1.revokeFile(fileA)).toBe(true);
    // Session 2's independent scope2 still has fileA authorized!
    expect(scope2.isAuthorizedPath(fileA)).toBe(true);
    gateRevoke.resolve();

    const res1 = await withTimeout(runPromise, 10_000, 'runPromise');
    expect(res1.text).toBe('Async revoke checked; B succeeded.');
    expect(openSpy).toHaveBeenCalledTimes(1); // Only fileB opened!
    expect(JSON.stringify(res1.events)).not.toContain('SECRET_A_CONTENT');

    // Scenario B: abort() while policy.authorize awaits -> 0 opens, session remains reusable
    openSpy.mockClear();
    const authEnteredAbort = createDeferred<void>();
    const gateAbort = createDeferred<void>();
    let turnB = 0;
    const serverB = await startMockMagpieServer(async (ctx) => {
      turnB += 1;
      if (turnB === 1) {
        await sendWireToolCall(ctx, 'openai-responses', {
          id: 'call_async_abort',
          name: READ_TEXT_FILE_TOOL_NAME,
          args: { path: fileA },
        });
        return;
      }
      await sendWireText(ctx, 'openai-responses', ['Recovered after abort.']);
    });
    servers.push(serverB);

    const hostAbort = await createExecutionHostSession({
      sessionId: 'm31-async-abort',
      magpie: {
        baseUrl: serverB.baseUrl,
        api: 'openai-responses',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      tools: [createReadTextFileTool({ scope: scope2 })],
      policy: {
        allowedTools: [READ_TEXT_FILE_TOOL_NAME],
        async authorize() {
          if (turnB === 1) {
            authEnteredAbort.resolve();
            await gateAbort.promise;
          }
          return { allowed: true };
        },
      },
    });
    hosts.push(hostAbort);

    const abortRun = hostAbort.prompt('Try A');
    await withTimeout(authEnteredAbort.promise, 5_000, 'authEnteredAbort');
    await hostAbort.abort();
    gateAbort.resolve();

    const abortResult = await withTimeout(abortRun, 10_000, 'abortResult');
    expect(abortResult.outcome).toBe('aborted');
    expect(abortResult.settled).toBe(true);
    expect(openSpy).not.toHaveBeenCalled();

    const reuseResult = await withTimeout(hostAbort.prompt('Hello'), 10_000, 'reuseResult');
    expect(reuseResult.outcome).toBe('completed');
    expect(reuseResult.text).toBe('Recovered after abort.');

    // Scenario C: host.revokeTool() while policy.authorize awaits -> [TOOL_REVOKED], 0 opens, wire tool removed next turn
    openSpy.mockClear();
    const authEnteredRevokeTool = createDeferred<void>();
    const gateRevokeTool = createDeferred<void>();
    let turnC = 0;
    const serverC = await startMockMagpieServer(async (ctx) => {
      turnC += 1;
      if (turnC === 1) {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_async_revoke_tool',
          name: READ_TEXT_FILE_TOOL_NAME,
          args: { path: fileA },
        });
        return;
      }
      expect(getWireToolNames(ctx.request)).toEqual([]);
      const outputs = getWireToolOutputsSinceLastUser(ctx, 'openai-completions');
      expect(outputs.at(-1)).toContain('TOOL_REVOKED');
      await sendWireText(ctx, 'openai-completions', ['Tool revoked during async authorize.']);
    });
    servers.push(serverC);

    const hostRevokeTool = await createExecutionHostSession({
      sessionId: 'm31-async-revoke-tool',
      magpie: {
        baseUrl: serverC.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      tools: [createReadTextFileTool({ scope: scope2 })],
      policy: {
        allowedTools: [READ_TEXT_FILE_TOOL_NAME],
        async authorize() {
          if (turnC === 1) {
            authEnteredRevokeTool.resolve();
            await gateRevokeTool.promise;
          }
          return { allowed: true };
        },
      },
    });
    hosts.push(hostRevokeTool);

    const revokeToolRun = hostRevokeTool.prompt('Try A while tool revoked');
    await withTimeout(authEnteredRevokeTool.promise, 5_000, 'authEnteredRevokeTool');
    expect(hostRevokeTool.revokeTool(READ_TEXT_FILE_TOOL_NAME)).toBe(true);
    gateRevokeTool.resolve();

    const revokeToolRes = await withTimeout(revokeToolRun, 10_000, 'revokeToolRes');
    expect(revokeToolRes.outcome).toBe('completed');
    expect(revokeToolRes.text).toBe('Tool revoked during async authorize.');
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('enforces Host approval preflight inspection, immediate hide/revoke wait invalidation, and bound target verification on read_text_file', async () => {
    const root = createExactTempRoot('mb-m32-host-inspect-');
    const dirA = join(root, 'dir-a');
    mkdirSync(dirA);
    const fileA = join(dirA, 'a.txt');
    const fileB = join(dirA, 'b.txt');
    const outsideFile = join(root, 'outside.txt');
    writeFileSync(fileA, 'CONTENT_A', 'utf8');
    writeFileSync(fileB, 'CONTENT_B', 'utf8');
    writeFileSync(outsideFile, 'OUTSIDE_SECRET', 'utf8');

    const openSpy = vi.spyOn(fsPromises, 'open');
    const approvalEntered = createDeferred<void>();
    const releaseApproval = createDeferred<void>();
    let approvalCalls = 0;
    let sawAbortedSignal = false;

    let turn = 0;
    const server = await startMockMagpieServer(async (ctx) => {
      turn += 1;
      if (turn === 1) {
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_outside_first',
          name: READ_TEXT_FILE_TOOL_NAME,
          args: { path: outsideFile },
        });
        return;
      }
      if (turn === 2) {
        const out = getWireToolOutputsSinceLastUser(ctx, 'openai-completions').at(-1) ?? '';
        expect(out).toContain('RESOURCE_ACCESS_DENIED');
        await sendWireToolCall(ctx, 'openai-completions', {
          id: 'call_hide_wait',
          name: READ_TEXT_FILE_TOOL_NAME,
          args: { path: fileA },
        });
        return;
      }
      const out = getWireToolOutputsSinceLastUser(ctx, 'openai-completions').at(-1) ?? '';
      expect(out).toContain('TOOL_HIDDEN');
      await sendWireText(ctx, 'openai-completions', ['HOST_INSPECT_DONE']);
    });
    servers.push(server);

    const scope = createReadResourceScope({ directories: [dirA] });
    const host = await createExecutionHostSession({
      sessionId: 'm32-host-inspect',
      magpie: {
        baseUrl: server.baseUrl,
        api: 'openai-completions',
        modelId: 'mock-model',
        apiKey: 'mock-key',
      },
      tools: [createReadTextFileTool({ scope })],
      policy: { allowedTools: [READ_TEXT_FILE_TOOL_NAME] },
      approval: async (req) => {
        approvalCalls += 1;
        expect(req.inspection?.targetKind).toBe('file');
        expect(req.inspection?.allowAlwaysScopes.map((s) => s.kind)).toEqual(['file', 'directory']);
        approvalEntered.resolve();
        req.signal.addEventListener(
          'abort',
          () => {
            sawAbortedSignal = true;
            releaseApproval.resolve();
          },
          { once: true }
        );
        await releaseApproval.promise;
        return { approved: true, waited: true };
      },
    });
    hosts.push(host);

    const run = host.prompt('Check outside then hidden wait');
    await withTimeout(approvalEntered.promise, 5_000, 'host approval entered');
    // Outside file was rejected BEFORE calling approval handler!
    expect(approvalCalls).toBe(1);
    expect(host.setToolVisibility(READ_TEXT_FILE_TOOL_NAME, false)).toBe(true);
    const res = await withTimeout(run, 5_000, 'host inspect run');
    expect(res.text).toBe('HOST_INSPECT_DONE');
    expect(sawAbortedSignal).toBe(true);
    expect(openSpy).not.toHaveBeenCalled();
  });
});
