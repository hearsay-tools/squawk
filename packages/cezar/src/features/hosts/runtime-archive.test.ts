import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Home } from '../../home/home.ts';
import { claimHostServerStart } from '../../host-server-store.ts';
import {
  NativeModuleError,
  RuntimeArchiveError,
  buildRuntimeArchive,
  finalizeStagedRuntime,
  hostRuntimeVersionDir,
  hostRuntimesDir,
  pruneOldRuntimes,
  resolveProductionClosure,
  sweepStaleRuntimeTempDirs,
  unpackAndInstallRuntime,
} from './runtime-archive.ts';
import { buildTarGzBuffer, TarArchiveError } from './tar-gz.ts';

function writeFakeSquawkPackage(pkgDir: string, version: string, dependencies: Record<string, string>): void {
  mkdirSync(join(pkgDir, 'dist'), { recursive: true });
  mkdirSync(join(pkgDir, 'web', 'dist'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@hearsay-tools/squawk', version, type: 'module', dependencies }));
  writeFileSync(
    join(pkgDir, 'dist', 'hsq.js'),
    `import depA from 'dep-a'; import depB from 'dep-b';
if (process.argv.includes('--version')) console.log(${JSON.stringify(version)});
else if (process.argv.includes('--check-deps')) console.log(JSON.stringify({ a: depA(), b: depB() }));
`,
    { mode: 0o755 },
  );
  writeFileSync(join(pkgDir, 'web', 'dist', 'index.html'), '<!doctype html><html></html>\n');
}

function writeDep(dir: string, name: string, version: string, source: string, dependencies: Record<string, string> = {}): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, type: 'module', main: 'index.js', dependencies }));
  writeFileSync(join(dir, 'index.js'), source);
}

async function buildSimpleFakeArchive(pkgDir: string, version = '0.19.0'): Promise<Buffer> {
  writeFakeSquawkPackage(pkgDir, version, { 'dep-a': '1.0.0', 'dep-b': '1.0.0' });
  writeDep(join(pkgDir, 'node_modules', 'dep-a'), 'dep-a', '1.0.0', `export default () => 'a';\n`);
  writeDep(join(pkgDir, 'node_modules', 'dep-b'), 'dep-b', '1.0.0', `export default () => 'b';\n`);
  return (await buildRuntimeArchive({ packageRoot: pkgDir })).buffer!;
}

describe('runtime archive builder and unpack installer (hearsay-tools/squawk#4539)', () => {
  let root: string;
  let home: Home;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hsq-runtime-archive-'));
    home = Home.sandbox(join(root, 'home'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('builds a self-contained runtime archive from global npm, npx/local hoisted, and pnpm symlink layouts', async () => {
    const writeNestedDeps = (nmDir: string) => {
      writeDep(join(nmDir, 'dep-a'), 'dep-a', '1.0.0', `import s from 'shared'; export default () => 'a:' + s;\n`, { shared: '1.0.0' });
      writeDep(join(nmDir, 'dep-b'), 'dep-b', '1.0.0', `import s from 'shared'; export default () => 'b:' + s;\n`, { shared: '2.0.0' });
      writeDep(join(nmDir, 'shared'), 'shared', '1.0.0', `export default '1.0.0';\n`);
      writeDep(join(nmDir, 'dep-b', 'node_modules', 'shared'), 'shared', '2.0.0', `export default '2.0.0';\n`);
    };

    // 1. Global npm layout (nested)
    const globalPkg = join(root, 'global', 'lib', 'node_modules', '@hearsay-tools', 'squawk');
    writeFakeSquawkPackage(globalPkg, '0.19.0', { 'dep-a': '1.0.0', 'dep-b': '1.0.0' });
    writeNestedDeps(join(globalPkg, 'node_modules'));

    // 2. npx / local hoisted layout
    const npxRoot = join(root, 'npx-cache', 'abc123');
    const npxPkg = join(npxRoot, 'node_modules', '@hearsay-tools', 'squawk');
    writeFakeSquawkPackage(npxPkg, '0.19.0', { 'dep-a': '1.0.0', 'dep-b': '1.0.0' });
    writeNestedDeps(join(npxRoot, 'node_modules'));

    // 3. pnpm checkout layout (symlinks into node_modules/.pnpm)
    const pnpmRepo = join(root, 'pnpm-repo');
    const pnpmStore = join(pnpmRepo, 'node_modules', '.pnpm');
    const pnpmPkg = join(pnpmRepo, 'packages', 'cezar');
    writeFakeSquawkPackage(pnpmPkg, '0.19.0', { 'dep-a': '1.0.0', 'dep-b': '1.0.0' });
    const storeA = join(pnpmStore, 'dep-a@1.0.0', 'node_modules', 'dep-a');
    const storeB = join(pnpmStore, 'dep-b@1.0.0', 'node_modules', 'dep-b');
    const storeS1 = join(pnpmStore, 'shared@1.0.0', 'node_modules', 'shared');
    const storeS2 = join(pnpmStore, 'shared@2.0.0', 'node_modules', 'shared');
    writeDep(storeA, 'dep-a', '1.0.0', `import s from 'shared'; export default () => 'a:' + s;\n`, { shared: '1.0.0' });
    writeDep(storeB, 'dep-b', '1.0.0', `import s from 'shared'; export default () => 'b:' + s;\n`, { shared: '2.0.0' });
    writeDep(storeS1, 'shared', '1.0.0', `export default '1.0.0';\n`);
    writeDep(storeS2, 'shared', '2.0.0', `export default '2.0.0';\n`);
    symlinkSync(storeS1, join(pnpmStore, 'dep-a@1.0.0', 'node_modules', 'shared'), 'dir');
    symlinkSync(storeS2, join(pnpmStore, 'dep-b@1.0.0', 'node_modules', 'shared'), 'dir');
    mkdirSync(join(pnpmPkg, 'node_modules'), { recursive: true });
    symlinkSync(storeA, join(pnpmPkg, 'node_modules', 'dep-a'), 'dir');
    symlinkSync(storeB, join(pnpmPkg, 'node_modules', 'dep-b'), 'dir');

    for (const [label, pkgRoot] of [['global', globalPkg], ['npx', npxPkg], ['pnpm', pnpmPkg]] as const) {
      const built = await buildRuntimeArchive({ packageRoot: pkgRoot });
      expect(built.version).toBe('0.19.0');
      const isolatedHome = Home.sandbox(join(root, `target-${label}`));
      const installed = await unpackAndInstallRuntime({ home: isolatedHome, version: '0.19.0', archive: built.buffer! });
      expect(installed).toMatchObject({ alreadyInstalled: false, runtimeDir: hostRuntimeVersionDir(isolatedHome, '0.19.0') });
      const out = execFileSync(process.execPath, [join(installed.runtimeDir, 'dist', 'hsq.js'), '--check-deps'], {
        cwd: isolatedHome.data,
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '', NODE_OPTIONS: '', NODE_PATH: '' },
      });
      expect(JSON.parse(out.trim())).toEqual({ a: 'a:1.0.0', b: 'b:2.0.0' });
    }
  });

  it('fails with NativeModuleError when any dependency carries a native module', () => {
    const cases: Array<(depDir: string) => void> = [
      (d) => { writeDep(d, 'native-addon', '1.0.0', 'export default 1;\n'); writeFileSync(join(d, 'addon.node'), Buffer.from([0x7f, 0x45, 0x4c, 0x46])); },
      (d) => { writeDep(d, 'native-addon', '1.0.0', 'export default 1;\n'); writeFileSync(join(d, 'binding.gyp'), '{}'); },
      (d) => { mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'package.json'), JSON.stringify({ name: 'native-addon', version: '1.0.0', gypfile: true })); },
      (d) => { mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'package.json'), JSON.stringify({ name: 'native-addon', version: '1.0.0', scripts: { install: 'node-gyp rebuild' } })); },
    ];
    for (const [idx, setup] of cases.entries()) {
      const pkg = join(root, `native-${idx}`);
      writeFakeSquawkPackage(pkg, '0.19.0', { 'native-addon': '1.0.0' });
      setup(join(pkg, 'node_modules', 'native-addon'));
      expect(() => resolveProductionClosure(pkg)).toThrowError(expect.objectContaining({ name: 'NativeModuleError', code: 'native_module', packageName: 'native-addon' }));
      expect(() => resolveProductionClosure(pkg)).toThrow(NativeModuleError);
    }
  });

  it('handles interrupted archive copy: leaves no installed version and next install removes the leftover temp folder', async () => {
    const archive = await buildSimpleFakeArchive(join(root, 'pkg-interrupted'));
    const staleTemp = join(home.data, '.runtime-tmp-0.19.0-999999-deadbeef');
    const seedStale = () => {
      mkdirSync(join(staleTemp, 'pkg'), { recursive: true });
      writeFileSync(join(staleTemp, 'owner.json'), JSON.stringify({ pid: 999999, startToken: 'dead-token' }));
    };
    seedStale();

    const truncated = archive.subarray(0, Math.floor(archive.length / 2));
    await expect(unpackAndInstallRuntime({ home, version: '0.19.0', archive: truncated })).rejects.toThrow(RuntimeArchiveError);
    expect(existsSync(hostRuntimeVersionDir(home, '0.19.0'))).toBe(false);

    seedStale();
    const installed = await unpackAndInstallRuntime({ home, version: '0.19.0', archive, deps: { isProcessLive: () => false } });
    expect(installed.alreadyInstalled).toBe(false);
    expect(existsSync(staleTemp)).toBe(false);
    expect(existsSync(hostRuntimeVersionDir(home, '0.19.0'))).toBe(true);
    expect(readdirSync(home.data).filter((name) => name.startsWith('.runtime-tmp-'))).toEqual([]);
  });

  it('lets two concurrent installs each use their own temp folder and discard the duplicate on rename', async () => {
    const archive = await buildSimpleFakeArchive(join(root, 'pkg-concurrent'));
    const [first, second] = await Promise.all([
      unpackAndInstallRuntime({ home, version: '0.19.0', archive }),
      unpackAndInstallRuntime({ home, version: '0.19.0', archive }),
    ]);
    expect([first.alreadyInstalled, second.alreadyInstalled].sort()).toEqual([false, true]);
    expect(existsSync(hostRuntimeVersionDir(home, '0.19.0'))).toBe(true);
    expect(readdirSync(home.data).filter((name) => name.startsWith('.runtime-tmp-'))).toEqual([]);
  });

  it('prunes old runtime folders only when no server runs from them and keeps active ones', () => {
    const runtimesRoot = hostRuntimesDir(home);
    for (const v of ['0.17.0', '0.18.0', '0.19.0']) mkdirSync(join(runtimesRoot, v), { recursive: true });
    claimHostServerStart(home, { pid: 7777, startToken: 'live-7777', version: '0.18.0', starterInstallId: 'main-a' }, { isProcessLive: () => true });

    expect(pruneOldRuntimes(home, '0.19.0', { isProcessLive: (e) => e.pid === 7777, readLeases: () => [] })).toEqual(['0.17.0']);
    expect(existsSync(join(runtimesRoot, '0.18.0'))).toBe(true);
    expect(pruneOldRuntimes(home, '0.19.0', { isProcessLive: () => false, readLeases: () => [] })).toEqual(['0.18.0']);
    expect(existsSync(join(runtimesRoot, '0.18.0'))).toBe(false);
    expect(existsSync(join(runtimesRoot, '0.19.0'))).toBe(true);
  });

  it('supports PAX long paths, rejects traversal entries, finalizes staged folders safely, and skips active sibling temps', async () => {
    const longPath = `node_modules/@scope/very-long-package-name/${'nested-segment/'.repeat(12)}file.js`;
    const buf = await buildTarGzBuffer([{ name: longPath, kind: 'file', mode: 0o644, content: Buffer.from('export const ok = true;\n') }]);
    const outDir = join(root, 'pax-out');
    mkdirSync(outDir, { recursive: true });
    execFileSync('tar', ['-xzf', '-', '-C', outDir], { input: buf });
    expect(existsSync(join(outDir, longPath))).toBe(true);
    await expect(buildTarGzBuffer([{ name: '../escape.txt', kind: 'file', mode: 0o644, content: Buffer.from('no') }])).rejects.toThrow(TarArchiveError);

    const archive = await buildSimpleFakeArchive(join(root, 'pkg-staged'));
    mkdirSync(home.data, { recursive: true });
    const activeOther = join(home.data, '.runtime-tmp-0.19.0-5555-live');
    mkdirSync(activeOther, { recursive: true });
    writeFileSync(join(activeOther, 'owner.json'), JSON.stringify({ pid: 5555, startToken: 'tok-5555' }));

    const stagedDir = join(home.data, '.runtime-tmp-0.19.0-staged');
    mkdirSync(join(stagedDir, 'pkg'), { recursive: true });
    execFileSync('tar', ['-xzf', '-', '-C', join(stagedDir, 'pkg')], { input: archive });

    const res = await finalizeStagedRuntime({ home, stagedDir, version: '0.19.0', deps: { isProcessLive: (e) => e.pid === 5555 } });
    expect(res.alreadyInstalled).toBe(false);
    expect(existsSync(stagedDir)).toBe(false);
    expect(existsSync(activeOther)).toBe(true);
    expect(sweepStaleRuntimeTempDirs(home, { isProcessLive: () => false })).toEqual(['.runtime-tmp-0.19.0-5555-live']);

    // Refuses non-temp directories (including home.data itself and runtime/) without deleting them.
    await expect(finalizeStagedRuntime({ home, stagedDir: home.data, version: '0.19.0' })).rejects.toThrow(RuntimeArchiveError);
    await expect(finalizeStagedRuntime({ home, stagedDir: hostRuntimesDir(home), version: '0.19.0' })).rejects.toThrow(RuntimeArchiveError);
    expect(existsSync(hostRuntimeVersionDir(home, '0.19.0'))).toBe(true);
  });
});
