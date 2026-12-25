import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
  createEditResourceScope,
  createEditTextFileTool,
  createEngineSession,
  createExecutionHostSession,
  createFindFilesTool,
  createGrepTextTool,
  createListFilesTool,
  createReadResourceScope,
  createWriteResourceScope,
  createWriteTextFileTool,
  EDIT_TEXT_FILE_TOOL_NAME,
  type ExecutionHostSession,
  type MagpieApi,
  REDACTED_VALUE,
  WRITE_TEXT_FILE_TOOL_NAME,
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

describe('[Module Unit & Contract] M3.3 scoped file tools (List, Find, Grep, Write, Edit)', () => {
  const tempRoots: string[] = [];
  const linkPaths: string[] = [];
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
    for (const linkPath of linkPaths.splice(0).reverse()) {
      try {
        unlinkSync(linkPath);
      } catch {
        // Ignore if already unlinked or never created.
      }
    }
    for (const root of tempRoots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps all 5 tools default-off and enforces strict Read/Write/Edit scope separation', async () => {
    const root = createExactTempRoot('mb-m33-sep-');
    const docsDir = join(root, 'docs');
    const outDir = join(root, 'out');
    mkdirSync(docsDir);
    mkdirSync(outDir);
    const docA = join(docsDir, 'a.txt');
    const noteFile = join(outDir, 'note.md');
    writeFileSync(docA, 'hello world', 'utf8');
    writeFileSync(noteFile, 'initial note', 'utf8');

    const defaultEngine = await createEngineSession({
      magpie: { baseUrl: 'http://127.0.0.1:1/v1', modelId: 'm', apiKey: 'k' },
    });
    try {
      expect(defaultEngine.activeTools).toEqual([]);
    } finally {
      defaultEngine.dispose();
    }

    const readScope = createReadResourceScope({ files: [docA], directories: [docsDir] });
    const writeScope = createWriteResourceScope({ directories: [outDir] });
    const editScope = createEditResourceScope({ files: [noteFile] });

    const defaultHost = await createExecutionHostSession({
      magpie: { baseUrl: 'http://127.0.0.1:1/v1', modelId: 'm', apiKey: 'k' },
      tools: [
        createListFilesTool({ scope: readScope }),
        createFindFilesTool({ scope: readScope }),
        createGrepTextTool({ scope: readScope }),
        createWriteTextFileTool({ scope: writeScope }),
        createEditTextFileTool({ scope: editScope }),
      ],
    });
    hosts.push(defaultHost);
    expect(defaultHost.assembledTools).toEqual([]);

    // Runtime rejection if mismatched scopes are forced across tool factories
    expect(() =>
      createWriteTextFileTool({
        scope: readScope as unknown as ReturnType<typeof createWriteResourceScope>,
      })
    ).toThrow(/WriteResourceScope/);
    expect(() =>
      createEditTextFileTool({
        scope: writeScope as unknown as ReturnType<typeof createEditResourceScope>,
      })
    ).toThrow(/EditResourceScope/);
    expect(() =>
      createListFilesTool({
        scope: writeScope as unknown as ReturnType<typeof createReadResourceScope>,
      })
    ).toThrow(/ReadResourceScope/);
    expect(() =>
      createFindFilesTool({
        scope: editScope as unknown as ReturnType<typeof createReadResourceScope>,
      })
    ).toThrow(/ReadResourceScope/);
    expect(() =>
      createGrepTextTool({
        scope: writeScope as unknown as ReturnType<typeof createReadResourceScope>,
      })
    ).toThrow(/ReadResourceScope/);

    // Read scope does NOT grant write or edit; write scope does NOT grant edit on created or existing files!
    const emptyRead = createReadResourceScope();
    const emptyWrite = createWriteResourceScope();
    const emptyEdit = createEditResourceScope();
    const listEmpty = createListFilesTool({ scope: emptyRead });
    const findEmpty = createFindFilesTool({ scope: emptyRead });
    const grepEmpty = createGrepTextTool({ scope: emptyRead });
    const writeEmpty = createWriteTextFileTool({ scope: emptyWrite });
    const editEmpty = createEditTextFileTool({ scope: emptyEdit });

    await expect(
      listEmpty.execute('c1', {}, undefined, undefined, undefined as never)
    ).rejects.toThrow(/RESOURCE_ACCESS_DENIED/);
    await expect(
      findEmpty.execute('c2', {}, undefined, undefined, undefined as never)
    ).rejects.toThrow(/RESOURCE_ACCESS_DENIED/);
    await expect(
      grepEmpty.execute('c3', { query: 'hello' }, undefined, undefined, undefined as never)
    ).rejects.toThrow(/RESOURCE_ACCESS_DENIED/);
    await expect(
      writeEmpty.execute(
        'c4',
        { path: join(outDir, 'new.md'), content: 'x' },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/RESOURCE_ACCESS_DENIED/);
    await expect(
      editEmpty.execute(
        'c5',
        { path: noteFile, oldText: 'initial', newText: 'updated' },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/RESOURCE_ACCESS_DENIED/);
  });

  it('prevents single-file grant sibling exposure, symlink/junction escapes, cycles, and binary/oversized failures in List/Find/Grep', async () => {
    const root = createExactTempRoot('mb-m33-read-ops-');
    const sharedParent = join(root, 'shared-parent');
    const allowedDir = join(root, 'allowed-dir');
    const subDir = join(allowedDir, 'sub');
    const emptyDir = join(allowedDir, 'empty-sub');
    const outsideDir = join(root, 'outside');
    mkdirSync(sharedParent);
    mkdirSync(subDir, { recursive: true });
    mkdirSync(emptyDir);
    mkdirSync(outsideDir);

    const grantedSingle = join(sharedParent, 'granted-only.txt');
    const secretSibling = join(sharedParent, 'secret-sibling.txt');
    const docMd = join(allowedDir, 'guide.md');
    const nestedMd = join(subDir, 'spec-中文.md');
    const binFile = join(allowedDir, 'binary.dat');
    const largeFile = join(allowedDir, 'large.txt');
    const outsideSecret = join(outsideDir, 'outside.txt');

    writeFileSync(grantedSingle, 'SINGLE_MARKER_101\nline two', 'utf8');
    writeFileSync(secretSibling, 'SIBLING_SECRET_999', 'utf8');
    writeFileSync(docMd, '# Guide\nLiteral .*+?^$()[]{} token here\n', 'utf8');
    writeFileSync(nestedMd, '中文内容 🚀\n第二行 keyword_beta 匹配', 'utf8');
    writeFileSync(binFile, Buffer.from([0x41, 0x42, 0x00, 0x43, 0x44]));
    writeFileSync(largeFile, 'L'.repeat(4096), 'utf8');
    writeFileSync(outsideSecret, 'OUTSIDE_SECRET_888', 'utf8');

    const juncEscape = join(allowedDir, 'junc-out');
    const juncSelfLoop = join(subDir, 'loop-back');
    if (process.platform === 'win32') {
      symlinkSync(outsideDir, juncEscape, 'junction');
      linkPaths.push(juncEscape);
      symlinkSync(allowedDir, juncSelfLoop, 'junction');
      linkPaths.push(juncSelfLoop);
    } else {
      symlinkSync(outsideDir, juncEscape, 'dir');
      linkPaths.push(juncEscape);
      symlinkSync(allowedDir, juncSelfLoop, 'dir');
      linkPaths.push(juncSelfLoop);
    }

    // 1. Single-file grant MUST NOT read parent dir or expose sibling!
    const singleScope = createReadResourceScope({ files: [grantedSingle] });
    const singleList = createListFilesTool({ scope: singleScope });
    const singleFind = createFindFilesTool({ scope: singleScope });
    const singleGrep = createGrepTextTool({ scope: singleScope });
    const readdirSpy = vi.spyOn(fsPromises, 'readdir');
    const openSpy = vi.spyOn(fsPromises, 'open');

    const rootListRes = await singleList.execute(
      'l1',
      {},
      undefined,
      undefined,
      undefined as never
    );
    expect(rootListRes.details.entries).toHaveLength(1);
    expect(rootListRes.details.entries[0]?.path).toBe(grantedSingle);
    expect(readdirSpy).not.toHaveBeenCalled();

    const singleFileListRes = await singleList.execute(
      'l2',
      { path: grantedSingle },
      undefined,
      undefined,
      undefined as never
    );
    expect(singleFileListRes.details.entries).toHaveLength(1);
    expect(readdirSpy).not.toHaveBeenCalled();

    await expect(
      singleList.execute('l3', { path: sharedParent }, undefined, undefined, undefined as never)
    ).rejects.toThrow(/RESOURCE_ACCESS_DENIED/);
    await expect(
      singleList.execute('l4', { path: secretSibling }, undefined, undefined, undefined as never)
    ).rejects.toThrow(/RESOURCE_ACCESS_DENIED/);
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();

    const singleFindRes = await singleFind.execute(
      'f1',
      { pattern: '*.txt' },
      undefined,
      undefined,
      undefined as never
    );
    expect(singleFindRes.details.files).toEqual([grantedSingle]);
    expect(readdirSpy).not.toHaveBeenCalled();

    const singleGrepRes = await singleGrep.execute(
      'g1',
      { query: 'SECRET' },
      undefined,
      undefined,
      undefined as never
    );
    expect(singleGrepRes.details.totalMatches).toBe(0);
    expect(openSpy).toHaveBeenCalledTimes(1); // Only grantedSingle opened, never secretSibling!

    // 2. Directory scope: empty, truncation, junction/cycle immunity, literal regex metachars, binary/large skip
    const dirScope = createReadResourceScope({ directories: [allowedDir] });
    const dirList = createListFilesTool({ scope: dirScope, maxEntries: 2 });
    const dirFind = createFindFilesTool({ scope: dirScope, maxResults: 2 });
    const dirGrep = createGrepTextTool({
      scope: dirScope,
      maxFileBytes: 1024,
      maxLinePreviewChars: 24,
    });

    const emptyList = await dirList.execute(
      'l-empty',
      { path: emptyDir },
      undefined,
      undefined,
      undefined as never
    );
    expect(emptyList.content[0]).toEqual({ type: 'text', text: '(empty)' });
    expect(emptyList.details.entries).toEqual([]);

    const fullDirList = createListFilesTool({ scope: dirScope });
    const fullList = await fullDirList.execute(
      'l-full',
      { path: '.' },
      undefined,
      undefined,
      undefined as never
    );
    expect(fullList.details.skippedUnsafeLinks).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(fullList)).not.toContain('outside');

    const truncList = await dirList.execute(
      'l-trunc',
      { path: '.' },
      undefined,
      undefined,
      undefined as never
    );
    expect(truncList.details.totalReturned).toBe(2);
    expect(truncList.details.truncated).toBe(true);
    expect(JSON.stringify(truncList)).not.toContain('outside');

    // Escape via junction rejected before readdir/open
    readdirSpy.mockClear();
    openSpy.mockClear();
    await expect(
      dirList.execute('l-junc', { path: 'junc-out' }, undefined, undefined, undefined as never)
    ).rejects.toThrow(/RESOURCE_ACCESS_DENIED/);
    await expect(
      dirFind.execute('f-junc', { path: 'junc-out' }, undefined, undefined, undefined as never)
    ).rejects.toThrow(/RESOURCE_ACCESS_DENIED/);
    await expect(
      dirGrep.execute(
        'g-junc',
        { query: 'OUTSIDE', path: 'junc-out' },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/RESOURCE_ACCESS_DENIED/);
    expect(readdirSpy).not.toHaveBeenCalled();
    expect(openSpy).not.toHaveBeenCalled();

    // Find with ** glob and truncation; loop-back junction does not cause cycle
    const foundMd = await dirFind.execute(
      'f-md',
      { pattern: '**/*.md' },
      undefined,
      undefined,
      undefined as never
    );
    expect(foundMd.details.files).toEqual([docMd, nestedMd]);
    expect(foundMd.details.truncated).toBe(false);

    const foundTrunc = await dirFind.execute(
      'f-trunc',
      { pattern: '*' },
      undefined,
      undefined,
      undefined as never
    );
    expect(foundTrunc.details.totalReturned).toBe(2);
    expect(foundTrunc.details.truncated).toBe(true);
    expect(foundTrunc.details.truncationReason).toBe('max_results');

    // Grep literal regex metacharacters + Chinese + skips binary & oversized without failing
    const grepMeta = await dirGrep.execute(
      'g-meta',
      { query: '.*+?^$()[]{}' },
      undefined,
      undefined,
      undefined as never
    );
    expect(grepMeta.details.matches).toHaveLength(1);
    expect(grepMeta.details.matches[0]).toMatchObject({ path: docMd, line: 2, column: 9 });
    expect(grepMeta.details.skippedBinaryFiles).toBe(1);
    expect(grepMeta.details.skippedLargeFiles).toBe(1);
    expect(JSON.stringify(grepMeta)).not.toContain('OUTSIDE_SECRET_888');

    const grepCaseInsensitive = await dirGrep.execute(
      'g-ci',
      { query: 'KEYWORD_BETA', caseSensitive: false },
      undefined,
      undefined,
      undefined as never
    );
    expect(grepCaseInsensitive.details.matches).toHaveLength(1);
    expect(grepCaseInsensitive.details.matches[0]?.path).toBe(nestedMd);
    expect(grepCaseInsensitive.details.matches[0]?.line).toBe(2);

    // AbortSignal respected immediately
    const ac = new AbortController();
    ac.abort();
    await expect(
      dirGrep.execute('g-abort', { query: 'Guide' }, ac.signal, undefined, undefined as never)
    ).rejects.toThrow(/EXECUTION_ABORTED/);
  });

  it('enforces create-only atomic O_EXCL in Write (conflict, concurrency, write-failure cleanup, and subdir junction escape)', async () => {
    const root = createExactTempRoot('mb-m33-write-');
    const outDir = join(root, 'out');
    const outsideDir = join(root, 'outside');
    mkdirSync(outDir);
    mkdirSync(outsideDir);

    const existingFile = join(outDir, 'existing.md');
    writeFileSync(existingFile, 'ORIGINAL_UNTOUCHED', 'utf8');
    const outsideTarget = join(outsideDir, 'pwn.txt');
    writeFileSync(outsideTarget, 'OUTSIDE_ORIGINAL', 'utf8');

    const juncEscape = join(outDir, 'junc-out');
    if (process.platform === 'win32') {
      symlinkSync(outsideDir, juncEscape, 'junction');
    } else {
      symlinkSync(outsideDir, juncEscape, 'dir');
    }
    linkPaths.push(juncEscape);

    const writeScope = createWriteResourceScope({ directories: [outDir] });
    const writeTool = createWriteTextFileTool({ scope: writeScope, maxFileBytes: 1024 });

    // 1. Existing file conflict -> rejected, original untouched
    await expect(
      writeTool.execute(
        'w-conflict',
        { path: existingFile, content: 'OVERWRITE_ATTEMPT' },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/FILE_ALREADY_EXISTS/);
    expect(readFileSync(existingFile, 'utf8')).toBe('ORIGINAL_UNTOUCHED');

    // 2. Junction escape -> rejected, outside file untouched
    await expect(
      writeTool.execute(
        'w-junc',
        { path: join(juncEscape, 'pwn.txt'), content: 'PWN' },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/RESOURCE_ACCESS_DENIED/);
    await expect(
      writeTool.execute(
        'w-junc-new',
        { path: 'junc-out/new-outside.txt', content: 'PWN' },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/RESOURCE_ACCESS_DENIED/);
    expect(readFileSync(outsideTarget, 'utf8')).toBe('OUTSIDE_ORIGINAL');
    expect(existsSync(join(outsideDir, 'new-outside.txt'))).toBe(false);

    // 3. Concurrent write race -> atomic O_EXCL lets exactly 1 win and rejects the other!
    const racePath = join(outDir, 'race-note.md');
    const [r1, r2] = await Promise.allSettled([
      writeTool.execute(
        'w-race-1',
        { path: racePath, content: 'WINNER_ALPHA' },
        undefined,
        undefined,
        undefined as never
      ),
      writeTool.execute(
        'w-race-2',
        { path: racePath, content: 'WINNER_BETA' },
        undefined,
        undefined,
        undefined as never
      ),
    ]);
    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain('FILE_ALREADY_EXISTS');
    const winnerBody = readFileSync(racePath, 'utf8');
    expect(['WINNER_ALPHA', 'WINNER_BETA']).toContain(winnerBody);

    // 4. Write failure after O_EXCL -> incomplete file cleaned up
    const failPath = join(outDir, 'fail-mid-write.md');
    const realOpen = fsPromises.open.bind(fsPromises);
    vi.spyOn(fsPromises, 'open').mockImplementationOnce(async (p, flags, mode) => {
      const handle = await realOpen(p, flags, mode);
      const fakeHandle = Object.create(handle) as typeof handle;
      fakeHandle.write = (async () => {
        throw new Error('Simulated ENOSPC disk full');
      }) as typeof handle.write;
      fakeHandle.sync = handle.sync.bind(handle);
      fakeHandle.close = handle.close.bind(handle);
      return fakeHandle;
    });
    await expect(
      writeTool.execute(
        'w-fail',
        { path: failPath, content: 'SHOULD_NOT_PERSIST' },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/ENOSPC/);
    expect(existsSync(failPath)).toBe(false);

    // 5. Nested subdir creation inside authorized dir
    const nestedNew = join(outDir, 'nested', 'sub', 'note.md');
    const nestedRes = await writeTool.execute(
      'w-nested',
      { path: nestedNew, content: '# 笔记\n内容 🚀\n' },
      undefined,
      undefined,
      undefined as never
    );
    expect(nestedRes.details.created).toBe(true);
    expect(readFileSync(nestedNew, 'utf8')).toBe('# 笔记\n内容 🚀\n');
  });

  it('protects untouched text/CRLF/BOM in Edit and aborts cleanly on mismatch, ambiguity, concurrent drift, and rename failure', async () => {
    const root = createExactTempRoot('mb-m33-edit-');
    const editDir = join(root, 'editable');
    mkdirSync(editDir);

    const crlfBomFile = join(editDir, 'crlf-bom.md');
    const initialRaw = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(
        'Header\r\nTarget: old_val\r\nDuplicateLine\r\nDuplicateLine\r\nFooter 🚀\r\n',
        'utf8'
      ),
    ]);
    writeFileSync(crlfBomFile, initialRaw);

    const editScope = createEditResourceScope({ files: [crlfBomFile] });
    const editTool = createEditTextFileTool({ scope: editScope });

    // 1. Unmatched / Ambiguous / No-op -> file bytes unchanged
    await expect(
      editTool.execute(
        'e-miss',
        { path: crlfBomFile, oldText: 'DOES_NOT_EXIST', newText: 'X' },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/EDIT_NOT_FOUND/);
    await expect(
      editTool.execute(
        'e-ambig',
        { path: crlfBomFile, oldText: 'DuplicateLine', newText: 'Once' },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/EDIT_AMBIGUOUS/);
    await expect(
      editTool.execute(
        'e-noop',
        { path: crlfBomFile, oldText: 'Header', newText: 'Header' },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/EDIT_NO_OP/);
    expect(readFileSync(crlfBomFile)).toEqual(initialRaw);

    // 2. LF query against CRLF+BOM file preserves CRLF + BOM + untouched lines
    const okEdit = await editTool.execute(
      'e-ok',
      { path: crlfBomFile, oldText: 'Header\nTarget: old_val', newText: 'Header\nTarget: new_val' },
      undefined,
      undefined,
      undefined as never
    );
    expect(okEdit.details.bomPreserved).toBe(true);
    const afterOk = readFileSync(crlfBomFile);
    expect(afterOk.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(afterOk.subarray(3).toString('utf8')).toBe(
      'Header\r\nTarget: new_val\r\nDuplicateLine\r\nDuplicateLine\r\nFooter 🚀\r\n'
    );

    // 3. Real concurrent file modification on disk before atomic rename -> aborts & cleans temp file, leaves current file intact!
    const realOpen = fsPromises.open.bind(fsPromises);
    let externalOverwriteDone = false;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (p, flags, mode) => {
      const handle = await realOpen(p, flags, mode);
      if (typeof p === 'string' && p.includes('.mb-edit-') && !externalOverwriteDone) {
        externalOverwriteDone = true;
        writeFileSync(crlfBomFile, 'EXTERNAL_CONCURRENT_EDIT\r\n', 'utf8');
      }
      return handle;
    });
    await expect(
      editTool.execute(
        'e-drift',
        { path: crlfBomFile, oldText: 'Target: new_val', newText: 'Target: stale' },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/TARGET_CONCURRENTLY_MODIFIED/);
    expect(readFileSync(crlfBomFile, 'utf8')).toBe('EXTERNAL_CONCURRENT_EDIT\r\n');
    expect(readdirSync(editDir)).toEqual(['crlf-bom.md']); // No leftover .tmp files!

    // Restore initial CRLF+BOM content for rename-failure check
    writeFileSync(
      crlfBomFile,
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(
          'Header\r\nTarget: new_val\r\nDuplicateLine\r\nDuplicateLine\r\nFooter 🚀\r\n',
          'utf8'
        ),
      ])
    );
    const snapshotBeforeDrift = readFileSync(crlfBomFile);

    // 4. Rename failure (e.g., EPERM/EIO) -> original file preserved & temp file cleaned up
    vi.restoreAllMocks();
    vi.spyOn(fsPromises, 'rename').mockImplementationOnce(async () => {
      const err = new Error('Simulated rename EIO') as NodeJS.ErrnoException;
      err.code = 'EIO';
      throw err;
    });
    await expect(
      editTool.execute(
        'e-rename-fail',
        { path: crlfBomFile, oldText: 'Target: new_val', newText: 'Target: failed' },
        undefined,
        undefined,
        undefined as never
      )
    ).rejects.toThrow(/Simulated rename EIO/);
    expect(readFileSync(crlfBomFile)).toEqual(snapshotBeforeDrift);
    expect(readdirSync(editDir)).toEqual(['crlf-bom.md']);
  });

  for (const api of PROTOCOLS) {
    it(`rejects Write when file appears during approval wait and rejects Edit when content changes during approval wait (${api})`, async () => {
      const root = createExactTempRoot(`mb-m33-approval-${api}-`);
      const outDir = join(root, 'out');
      const editDir = join(root, 'edit');
      mkdirSync(outDir);
      mkdirSync(editDir);

      const newNote = join(outDir, 'pending-note.md');
      const editableNote = join(editDir, 'editable.md');
      writeFileSync(editableNote, 'Section A: v1\n', 'utf8');

      const writeScope = createWriteResourceScope({ directories: [outDir] });
      const editScope = createEditResourceScope({ files: [editableNote] });

      let turn = 0;
      const server = await startMockMagpieServer(async (ctx) => {
        turn += 1;
        if (turn === 1) {
          expect(getWireToolNames(ctx.request)).toEqual([
            WRITE_TEXT_FILE_TOOL_NAME,
            EDIT_TEXT_FILE_TOOL_NAME,
          ]);
          await sendWireToolCall(ctx, api, {
            id: 'call_write_drift',
            name: WRITE_TEXT_FILE_TOOL_NAME,
            args: { path: newNote, content: 'SECRET_BODY_DO_NOT_PREVIEW' },
          });
          return;
        }
        if (turn === 2) {
          const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
          expect(out).toContain('FILE_ALREADY_EXISTS');
          await sendWireToolCall(ctx, api, {
            id: 'call_edit_drift',
            name: EDIT_TEXT_FILE_TOOL_NAME,
            args: {
              path: editableNote,
              oldText: 'Section A: v1',
              newText: 'Section A: stale_overwrite',
            },
          });
          return;
        }
        const out = getWireToolOutputsSinceLastUser(ctx, api).at(-1) ?? '';
        expect(out).toContain('TARGET_BINDING_CHANGED');
        await sendWireText(ctx, api, ['Both drifts blocked safely.']);
      });
      servers.push(server);

      const writeApprovalEntered = createDeferred<void>();
      const releaseWriteApproval = createDeferred<void>();
      const editApprovalEntered = createDeferred<void>();
      const releaseEditApproval = createDeferred<void>();
      const seenPreviews: unknown[] = [];

      const host = await createExecutionHostSession({
        sessionId: `m33-drift-${api}`,
        magpie: { baseUrl: server.baseUrl, api, modelId: 'mock-model', apiKey: 'mock-key' },
        tools: [
          createWriteTextFileTool({ scope: writeScope }),
          createEditTextFileTool({ scope: editScope }),
        ],
        policy: {
          allowedTools: [WRITE_TEXT_FILE_TOOL_NAME, EDIT_TEXT_FILE_TOOL_NAME],
        },
        approval: async (req) => {
          seenPreviews.push(req.safeArgsPreview);
          expect(JSON.stringify(req)).not.toContain('SECRET_BODY_DO_NOT_PREVIEW');
          expect(JSON.stringify(req)).not.toContain('stale_overwrite');
          if (req.toolName === WRITE_TEXT_FILE_TOOL_NAME) {
            writeApprovalEntered.resolve();
            await releaseWriteApproval.promise;
            return { approved: true, waited: true };
          }
          editApprovalEntered.resolve();
          await releaseEditApproval.promise;
          return { approved: true, waited: true };
        },
      });
      hosts.push(host);

      const runPromise = host.prompt('Write then edit');
      await withTimeout(writeApprovalEntered.promise, 5_000, 'writeApprovalEntered');
      // External actor creates newNote BEFORE write approval finishes!
      writeFileSync(newNote, 'CONCURRENT_EXTERNAL_FILE', 'utf8');
      releaseWriteApproval.resolve();

      await withTimeout(editApprovalEntered.promise, 5_000, 'editApprovalEntered');
      // External actor modifies editableNote BEFORE edit approval finishes!
      writeFileSync(editableNote, 'Section A: v2_external\n', 'utf8');
      releaseEditApproval.resolve();

      const res = await withTimeout(runPromise, 10_000, 'drift run');
      expect(res.outcome).toBe('completed');
      expect(res.text).toBe('Both drifts blocked safely.');
      expect(readFileSync(newNote, 'utf8')).toBe('CONCURRENT_EXTERNAL_FILE');
      expect(readFileSync(editableNote, 'utf8')).toBe('Section A: v2_external\n');
      expect(seenPreviews).toEqual([
        { path: REDACTED_VALUE, content: REDACTED_VALUE },
        { path: REDACTED_VALUE, oldText: REDACTED_VALUE, newText: REDACTED_VALUE },
      ]);
    });
  }
});
