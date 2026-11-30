import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Home } from '../../home/home.ts';
import { claimHostServerStart } from '../../host-server-store.ts';
import { runHostServerCommand } from './host-server-cli.ts';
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
} from './runtime-archive.ts';
import { buildTarGzBuffer, streamTarGz, TarArchiveError } from './tar-gz.ts';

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

/** Stage an archive beside `<data>/runtime/` via system `tar -xzf -`, matching the remote SSH install path. */
function stageWithTar(home: Home, tag: string, archive: Buffer): string {
  const stagedDir = join(home.data, `.runtime-tmp-0.19.0-${tag}`);
  mkdirSync(join(stagedDir, 'pkg'), { recursive: true });
  execFileSync('tar', ['-xzf', '-', '-C', join(stagedDir, 'pkg')], { input: archive });
  return stagedDir;
}

describe('runtime archive builder and staged installer (hearsay-tools/squawk#4539)', () => {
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

    const globalPkg = join(root, 'global', 'lib', 'node_modules', '@hearsay-tools', 'squawk');
    writeFakeSquawkPackage(globalPkg, '0.19.0', { 'dep-a': '1.0.0', 'dep-b': '1.0.0' });
    writeNestedDeps(join(globalPkg, 'node_modules'));

    const npxRoot = join(root, 'npx-cache', 'abc123');
    const npxPkg = join(npxRoot, 'node_modules', '@hearsay-tools', 'squawk');
    writeFakeSquawkPackage(npxPkg, '0.19.0', { 'dep-a': '1.0.0', 'dep-b': '1.0.0' });
    writeNestedDeps(join(npxRoot, 'node_modules'));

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
      const stagedDir = stageWithTar(isolatedHome, label, built.buffer!);
      const stdout: string[] = [];
      const code = await runHostServerCommand(['install-runtime', '--version', '0.19.0', '--staged', stagedDir, '--json'], {}, {
        home: () => isolatedHome,
        stdout: (l) => stdout.push(l),
        stderr: () => {},
      });
      expect(code).toBe(0);
      const installed = JSON.parse(stdout.join('\n')) as { alreadyInstalled: boolean; runtimeDir: string };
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

  it('handles interrupted archive copy and two concurrent staged installs cleanly', async () => {
    const archive = await buildSimpleFakeArchive(join(root, 'pkg-lifecycle'));
    // Interrupted copy leaves a temp folder with dead owner; truncated tar fails and installs nothing.
    const interruptedTemp = join(home.data, '.runtime-tmp-0.19.0-999999-interrupted');
    mkdirSync(join(interruptedTemp, 'pkg'), { recursive: true });
    writeFileSync(join(interruptedTemp, 'owner.json'), JSON.stringify({ pid: 999999, startToken: 'dead-token' }));
    expect(() => execFileSync('tar', ['-xzf', '-', '-C', join(interruptedTemp, 'pkg')], {
      input: archive.subarray(0, Math.floor(archive.length / 2)),
      stdio: 'pipe',
    })).toThrow();
    expect(existsSync(hostRuntimeVersionDir(home, '0.19.0'))).toBe(false);

    // Two concurrent staged installs each use their own temp folder; retrying a dead-owned staged dir reclaims owner.json before verification.
    const stagedA = stageWithTar(home, 'conc-a', archive);
    writeFileSync(join(stagedA, 'owner.json'), JSON.stringify({ pid: 999998, startToken: 'dead-prior' }));
    const stagedB = stageWithTar(home, 'conc-b', archive);
    let reclaimedPid: number | undefined;
    const [first, second] = await Promise.all([
      finalizeStagedRuntime({ home, stagedDir: stagedA, version: '0.19.0', deps: { isProcessLive: () => false, verifyRuntime: async () => { reclaimedPid = (JSON.parse(readFileSync(join(stagedA, 'owner.json'), 'utf8')) as { pid: number }).pid; } } }),
      finalizeStagedRuntime({ home, stagedDir: stagedB, version: '0.19.0', deps: { isProcessLive: () => false } }),
    ]);
    expect(reclaimedPid).toBe(process.pid);
    expect([first.alreadyInstalled, second.alreadyInstalled].sort()).toEqual([false, true]);
    expect(existsSync(interruptedTemp)).toBe(false);
    expect(existsSync(hostRuntimeVersionDir(home, '0.19.0'))).toBe(true);
    expect(readdirSync(home.data).filter((name) => name.startsWith('.runtime-tmp-'))).toEqual([]);
  });

  it('prunes old runtimes only when unused and fails safe on lease errors or starting processes', () => {
    const runtimesRoot = hostRuntimesDir(home);
    for (const v of ['0.17.0', '0.18.0', '0.19.0']) mkdirSync(join(runtimesRoot, v), { recursive: true });
    claimHostServerStart(home, { pid: 7777, startToken: 'live-7777', version: '0.18.0', starterInstallId: 'main-a' }, { isProcessLive: () => true });

    expect(pruneOldRuntimes(home, '0.19.0', { isProcessLive: (e) => e.pid === 7777, readLeases: () => [], listProcessCommands: () => [] })).toEqual(['0.17.0']);
    // Failing lease read skips pruning completely.
    expect(pruneOldRuntimes(home, '0.19.0', { isProcessLive: () => false, readLeases: () => { throw new Error('lock timeout'); }, listProcessCommands: () => [] })).toEqual([]);
    // Just-spawned process running from 0.18.0 before committing a claim or lease keeps 0.18.0.
    expect(pruneOldRuntimes(home, '0.19.0', {
      isProcessLive: () => false,
      readLeases: () => [],
      listProcessCommands: () => [`/usr/bin/node ${join(runtimesRoot, '0.18.0', 'dist', 'hsq.js')} serve --start-claim main-a`],
    })).toEqual([]);
    expect(existsSync(join(runtimesRoot, '0.18.0'))).toBe(true);
    // Once unused everywhere, 0.18.0 is pruned.
    expect(pruneOldRuntimes(home, '0.19.0', { isProcessLive: () => false, readLeases: () => [], listProcessCommands: () => [] })).toEqual(['0.18.0']);
    expect(existsSync(join(runtimesRoot, '0.18.0'))).toBe(false);
  });

  it('propagates streamTarGz errors/closes, enforces staged symlink/path safety, and respects temp ownership', async () => {
    // PAX long path + traversal refusal + backpressure error & premature close rejection.
    const longPath = `node_modules/@scope/very-long-package-name/${'nested-segment/'.repeat(12)}file.js`;
    const buf = await buildTarGzBuffer([{ name: longPath, kind: 'file', mode: 0o644, content: Buffer.from('export const ok = true;\n') }]);
    const outDir = join(root, 'pax-out');
    mkdirSync(outDir, { recursive: true });
    execFileSync('tar', ['-xzf', '-', '-C', outDir], { input: buf });
    expect(existsSync(join(outDir, longPath))).toBe(true);
    await expect(buildTarGzBuffer([{ name: '../escape.txt', kind: 'file', mode: 0o644, content: Buffer.from('no') }])).rejects.toThrow(TarArchiveError);

    const bigEntry = [{ name: 'big.bin', kind: 'file' as const, mode: 0o644, content: Buffer.alloc(128 * 1024, 0x41) }];
    const errDest = new Writable({ highWaterMark: 16, write(_c, _e, cb) { queueMicrotask(() => cb(new Error('simulated EPIPE'))); } });
    await expect(streamTarGz(errDest, bigEntry)).rejects.toThrow('simulated EPIPE');
    const closedDest = new Writable({ highWaterMark: 16, write(_c, _e, cb) { this.destroy(); cb(); } });
    await expect(streamTarGz(closedDest, bigEntry)).rejects.toThrow();

    // Live-owned and fresh unowned temp dirs are preserved; dead-owned and aged unowned dirs are swept.
    mkdirSync(home.data, { recursive: true });
    const liveOwned = join(home.data, '.runtime-tmp-0.19.0-5555-live');
    mkdirSync(liveOwned, { recursive: true });
    writeFileSync(join(liveOwned, 'owner.json'), JSON.stringify({ pid: 5555, startToken: 'tok-5555' }));
    const freshUnowned = join(home.data, '.runtime-tmp-0.19.0-fresh');
    mkdirSync(freshUnowned, { recursive: true });
    expect(sweepStaleRuntimeTempDirs(home, { isProcessLive: (e) => e.pid === 5555, nowMs: () => Date.now() })).toEqual([]);
    expect(sweepStaleRuntimeTempDirs(home, { isProcessLive: () => false, nowMs: () => Date.now() + 15 * 60 * 1000 }).sort()).toEqual([
      '.runtime-tmp-0.19.0-5555-live',
      '.runtime-tmp-0.19.0-fresh',
    ]);

    // Refuses home.data, runtime/, and symlinked pkg inside a staged folder without deleting home data.
    mkdirSync(hostRuntimesDir(home), { recursive: true });
    await expect(finalizeStagedRuntime({ home, stagedDir: home.data, version: '0.19.0' })).rejects.toThrow(RuntimeArchiveError);
    await expect(finalizeStagedRuntime({ home, stagedDir: hostRuntimesDir(home), version: '0.19.0' })).rejects.toThrow(RuntimeArchiveError);
    const symlinkStaged = join(home.data, '.runtime-tmp-0.19.0-symlink');
    mkdirSync(symlinkStaged, { recursive: true });
    symlinkSync(root, join(symlinkStaged, 'pkg'), 'dir');
    await expect(finalizeStagedRuntime({ home, stagedDir: symlinkStaged, version: '0.19.0' })).rejects.toThrow(RuntimeArchiveError);
    expect(existsSync(hostRuntimeVersionDir(home, '0.19.0'))).toBe(false);
  });
});
