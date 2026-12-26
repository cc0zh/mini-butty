import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('[Module Boundary] Shared primitives package is strictly foundational', () => {
  it('ensures packages/shared has zero dependencies on higher workspace layers or Pi internals', () => {
    const srcDir = dirname(fileURLToPath(import.meta.url));
    const pkgRoot = dirname(srcDir);
    const pkgJson = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as {
      readonly dependencies?: Record<string, string>;
      readonly peerDependencies?: Record<string, string>;
    };

    expect(pkgJson.dependencies ?? {}).toEqual({});
    expect(pkgJson.peerDependencies ?? {}).toEqual({});

    const files = readdirSync(srcDir, { withFileTypes: true })
      .filter(
        (entry) => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')
      )
      .map((entry) => entry.name);

    expect(files.length).toBeGreaterThan(0);

    for (const fileName of files) {
      const content = readFileSync(join(srcDir, fileName), 'utf8');
      expect(content, `${fileName} must not import @mini-butty/*`).not.toMatch(/@mini-butty\//);
      expect(content, `${fileName} must not import @earendil-works/pi-*`).not.toMatch(
        /@earendil-works\/pi-/
      );
      expect(content, `${fileName} must not import sibling package paths`).not.toMatch(
        /packages\/(?:engine|runtime|secretary)|\.\.\/\.\.\/(?:engine|runtime|secretary)/
      );
    }
  });
});
