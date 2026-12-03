import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { entryClosures, processEntries, sourceClosures } from '../core/module-imports.testkit.ts';
import { repoRoot } from '../lint/source-rule.ts';

// The ownership policy in workspace-record.ts has no store on Windows until a process entry installs one,
// and only entries may import the Windows store, so the policy's importers never load it
// (hearsay-tools/cezarion#3244, ADR 0032). The entries are the shared `processEntries()` inventory. The
// closure follows static and dynamic imports of this source tree; a built `dist/` module is the
// installed program, so an entry that loads one is not followed into it. Paths are repo-relative.
const SRC = 'packages/cezar/src';
const POLICY = `${SRC}/workspaces/workspace-record.ts`;
// The Windows store and the native helper it wraps.
const WINDOWS = [`${SRC}/workspaces/windows-identity-store.ts`, `${SRC}/workspaces/windows-workspace-identity.ts`];
// Shared script boot helpers install inside their function body.
const INSTALL = /^[ \t]*installWindowsIdentityStore\(\);$/m;
const isTest = (file: string) => /\.test\.|\.testkit\.|\.d\.ts$/.test(file);

describe('workspace identity store installation', () => {
  it('installs a store in every process entry that reaches the ownership policy', async () => {
    const entries = processEntries(repoRoot);
    const byEntry = await entryClosures(repoRoot, entries, false);
    const installers = new Set(entries.map(({ path }) => path).filter(file => INSTALL.test(readFileSync(join(repoRoot, file), 'utf8'))));
    const reaching = entries.map(({ path }) => path).filter(file => byEntry.get(file)?.has(POLICY));
    expect(reaching).toContain(`${SRC}/index.ts`);
    const missing = reaching.filter(file => ![...byEntry.get(file)!].some(input => installers.has(input)));
    expect(missing).toEqual([]);
  }, 60_000);

  it('keeps the Windows store out of every source module but the process entries', async () => {
    const entries = new Set(processEntries(repoRoot).map(({ path }) => path));
    const others = globSync('packages/cezar/{src,scripts}/**/*.{ts,tsx}', { cwd: repoRoot }).map(file => file.replaceAll('\\', '/'))
      .filter(file => !isTest(file) && !WINDOWS.includes(file) && !entries.has(file));
    const byFile = await sourceClosures(repoRoot, others);
    expect(others.filter(file => WINDOWS.some(store => byFile.get(file)?.has(store)))).toEqual([]);
  }, 60_000);
});
