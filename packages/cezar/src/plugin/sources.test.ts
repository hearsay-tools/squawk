import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { pidExists } from '../core/process-stat.ts';
import { ignoreTermSource } from '../stubborn-child.testkit.ts';
import { startGitHttpServer, type GitHttpServer } from './git-http.testkit.ts';
import { PluginManifestError } from './manifest.ts';
import {
  assertBundledDependencies,
  extractPackageTarball,
  npmInvocation,
  parsePluginSource,
  PluginSourceError,
  requestForSource,
  runCommand,
  stagePluginSource,
  tarballIntegrity,
  type CommandRunner,
} from './sources.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'hsq-plugin-sources-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** Every path under `root`, sorted, as POSIX relative paths. */
const listing = (root: string) => (readdirSync(root, { recursive: true }) as string[]).map(path => path.split('\\').join('/')).sort();

// ---- A tar writer for fixtures, including entries a real packer would never write ----------

interface FixtureEntry { name: string; type?: string; data?: string; mode?: number; linkname?: string; pax?: string }

function header(name: string, size: number, type: string, mode: number, linkname = ''): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, 'utf8');
  block.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  block.write('0000000\0', 108, 8, 'ascii');
  block.write('0000000\0', 116, 8, 'ascii');
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  block.write('00000000000\0', 136, 12, 'ascii');
  block.write(type, 156, 1, 'ascii');
  block.write(linkname, 157, 100, 'utf8');
  block.write('ustar\0', 257, 6, 'ascii');
  block.write('00', 263, 2, 'ascii');
  block.fill(32, 148, 156);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return block;
}

function record(name: string, data: Buffer, type: string, mode: number, linkname?: string): Buffer[] {
  return [header(name, data.length, type, mode, linkname), data, Buffer.alloc((512 - (data.length % 512)) % 512)];
}

function tarball(entries: FixtureEntry[], gzip = true): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    if (entry.pax !== undefined) {
      const body = ` path=${entry.pax}\n`;
      let length = body.length + 2;
      while (`${length}${body}`.length !== length) length = `${length}${body}`.length;
      parts.push(...record('PaxHeader', Buffer.from(`${length}${body}`), 'x', 0o644));
    }
    parts.push(...record(entry.name, Buffer.from(entry.data ?? ''), entry.type ?? '0', entry.mode ?? 0o644, entry.linkname));
  }
  parts.push(Buffer.alloc(1024));
  const tar = Buffer.concat(parts);
  return gzip ? gzipSync(tar) : tar;
}

const PACKAGE = JSON.stringify({ name: 'demo', version: '1.0.0', engines: { squawk: '*' } });

// ---- Running a program --------------------------------------------------------------------

describe('runCommand', () => {
  it.skipIf(process.platform === 'win32')('settles an aborted run only when the program and its descendants have ended, also one with its own output that ignores SIGTERM', async () => {
    const server = createServer().listen(0, '127.0.0.1');
    onTestFinished(() => { server.close(); });
    await once(server, 'listening');
    const helper = `${ignoreTermSource()} require('node:net').connect(${(server.address() as AddressInfo).port}, '127.0.0.1').on('connect', function () { this.write(String(process.pid)); });`;
    const program = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(helper)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`;
    const stopping = new AbortController();
    const run = runCommand(process.execPath, ['-e', program], { cwd: dir, env: process.env, signal: stopping.signal });
    run.catch(() => undefined);
    const [socket] = await once(server, 'connection') as [Socket];
    const [data] = await once(socket, 'data') as [Buffer];
    const pid = Number(data);
    onTestFinished(() => { if (pidExists(pid)) process.kill(pid, 'SIGKILL'); });
    expect(pidExists(pid)).toBe(true);
    stopping.abort();
    await expect(run).rejects.toThrow(PluginSourceError);
    expect(pidExists(pid)).toBe(false);
    await expect(runCommand(process.execPath, ['-e', ''], { cwd: dir, env: process.env, signal: stopping.signal })).rejects.toThrow(/aborted/);
  });
});

// ---- Parsing ------------------------------------------------------------------------------

describe('parsePluginSource', () => {
  it.each([
    ['git+https://example.invalid/org/repo.git#v1.0.0', { kind: 'git', url: 'https://example.invalid/org/repo.git', ref: 'v1.0.0' }],
    ['https://example.invalid/org/repo#dist', { kind: 'git', url: 'https://example.invalid/org/repo', ref: 'dist' }],
    ['git@example.invalid:org/repo.git#main', { kind: 'git', url: 'git@example.invalid:org/repo.git', ref: 'main' }],
    ['ssh://git@example.invalid/org/repo#feature/x', { kind: 'git', url: 'ssh://git@example.invalid/org/repo', ref: 'feature/x' }],
    ['git://example.invalid/org/repo.git', { kind: 'git', url: 'git://example.invalid/org/repo.git' }],
    ['./my-plugin', { kind: 'folder', path: '/work/my-plugin' }],
    ['../plugin', { kind: 'folder', path: '/plugin' }],
    ['/path/to/plugin', { kind: 'folder', path: '/path/to/plugin' }],
    ['file:./my-plugin', { kind: 'folder', path: '/work/my-plugin' }],
    ['./plugin-1.0.0.tgz', { kind: 'tarball', path: '/work/plugin-1.0.0.tgz' }],
    ['/path/to/plugin.tar.gz', { kind: 'tarball', path: '/path/to/plugin.tar.gz' }],
    ['file:plugin-1.0.0.tgz', { kind: 'tarball', path: '/work/plugin-1.0.0.tgz' }],
    ['@scope/plugin.tgz', { kind: 'npm', spec: '@scope/plugin.tgz' }],
    ['@scope/plugin.tar.gz', { kind: 'npm', spec: '@scope/plugin.tar.gz' }],
    ['my-squawk-plugin', { kind: 'npm', spec: 'my-squawk-plugin' }],
    ['@scope/plugin', { kind: 'npm', spec: '@scope/plugin' }],
    ['@scope/plugin@1.2.3', { kind: 'npm', spec: '@scope/plugin@1.2.3' }],
    ['@scope/plugin@^1.0.0', { kind: 'npm', spec: '@scope/plugin@^1.0.0' }],
    ['my-squawk-plugin@latest', { kind: 'npm', spec: 'my-squawk-plugin@latest' }],
    ['my-squawk-plugin@>=1.0.0', { kind: 'npm', spec: 'my-squawk-plugin@>=1.0.0' }],
    ['my-squawk-plugin@1.x||2.0.0-beta.1', { kind: 'npm', spec: 'my-squawk-plugin@1.x||2.0.0-beta.1' }],
  ])('reads %s as its source form', (text, expected) => {
    // Local paths in the table are POSIX; the parser resolves them natively.
    const native = 'path' in expected ? { ...expected, path: resolve(expected.path) } : expected;
    expect(parsePluginSource(text, resolve('/work'))).toEqual(native);
  });

  it.each(['', '--upload-pack=x', 'Not A Package', 'https://example.invalid/repo#../x', 'https://example.invalid/repo#-x', 'https://example.invalid/repo#'])(
    'refuses %j', text => {
      expect(() => parsePluginSource(text, '/work')).toThrow(PluginSourceError);
    });

  const NOT_REGISTRY = 'Invalid registry npm spec: npm sources name a package and, optionally, a version, range or tag';
  const NOT_REMOTE = 'is not a remote git URL: git sources use https, ssh or git://; install a local repository as a folder (hsq plugins install <path>)';
  it.each([
    ['plugin@npm:other@1.0.0', NOT_REGISTRY], ['@scope/plugin@npm:@scope/other', NOT_REGISTRY],
    ['plugin@https://example.invalid/plugin-1.0.0.tgz', NOT_REGISTRY], ['plugin@https://example.invalid/plugin', NOT_REGISTRY], ['plugin@file:../plugin', NOT_REGISTRY],
    ['plugin@github:org/plugin', NOT_REGISTRY], ['plugin@org/plugin#v1', NOT_REGISTRY], ['plugin@git+https://example.invalid/plugin.git', NOT_REGISTRY],
    ['git+file:///srv/repo', NOT_REMOTE], ['git+file:///srv/repo#main', NOT_REMOTE], ['git+ext://host/repo', NOT_REMOTE],
    ['file:///srv/repo', 'is a file URL: install a local folder or .tgz by its path (hsq plugins install <path>)'],
  ])('refuses %s, saying why', (text, reason) => {
    expect(() => parsePluginSource(text, '/work')).toThrow(new PluginSourceError(reason === NOT_REGISTRY ? reason : `"${text}" ${reason}`));
  });

  it.each(['notes.tgz', 'dist/notes.tgz', 'Notes-1.0.0.TGZ', 'notes.tar.gz', 'notes@1.0.0.tgz', '@scope/notes@1.0.0.tgz', '@scope/dist/notes.tgz'])(
    'stops at the archive name %s, which has no path, and shows the path form', text => {
      expect(() => parsePluginSource(text, '/work')).toThrow(new PluginSourceError(`"${text}" has no path: a local archive starts with a path, such as ./${text}`));
      expect(parsePluginSource(`./${text}`, resolve('/work'))).toEqual({ kind: 'tarball', path: resolve('/work', text) });
    });

  it.each([
    ['backslash in password', 'https://alice:pa\\ss@example.invalid/org/repo.git', ['alice', 'pa\\ss']],
    ['question mark in password', 'https://alice:pa?ss@example.invalid/org/repo.git', ['alice', 'pa?ss']],
    ['https user and password', 'https://alice:s3cr3t-pass@example.invalid/org/repo.git#v1', ['alice', 's3cr3t-pass']],
    ['git+https user and password', 'git+https://alice:s3cr3t-pass@example.invalid/org/repo.git#v1', ['alice', 's3cr3t-pass']],
    ['https token as username', 'https://tok_987654@example.invalid/org/repo.git', ['tok_987654']],
    ['https password only', 'https://:s3cr3t-pass@example.invalid/org/repo.git', ['s3cr3t-pass']],
    ['https empty userinfo', 'https://@example.invalid/org/repo.git', ['@example.invalid']],
    ['https empty user and password', 'https://:@example.invalid/org/repo.git', [':@example.invalid']],
    ['http user and password', 'http://alice:s3cr3t-pass@example.invalid/org/repo.git', ['alice', 's3cr3t-pass']],
    ['git:// user and password', 'git://alice:s3cr3t-pass@example.invalid/org/repo.git', ['alice', 's3cr3t-pass']],
    ['git:// username', 'git://alice@example.invalid/org/repo.git', ['alice']],
    ['ssh:// user and password', 'ssh://alice:s3cr3t-pass@example.invalid/org/repo.git', ['alice', 's3cr3t-pass']],
    ['ssh:// git with password', 'ssh://git:s3cr3t-pass@example.invalid/org/repo.git', ['s3cr3t-pass']],
    ['ssh:// git with empty password colon', 'ssh://git:@example.invalid/org/repo.git', ['git:@']],
    ['ssh:// non-git username', 'ssh://tok_987654@example.invalid/org/repo.git', ['tok_987654']],
    ['ssh:// empty userinfo', 'ssh://@example.invalid/org/repo.git', ['@example.invalid']],
    ['scp-style extra userinfo', 'git@tok_987654@example.invalid:org/repo.git', ['tok_987654']],
    ['scp-style git with password', 'git:s3cr3t-pass@example.invalid:org/repo.git', ['s3cr3t-pass']],
    ['scp-style user and password', 'alice:s3cr3t-pass@example.invalid:org/repo.git', ['alice', 's3cr3t-pass']],
    ['credentials with malformed ref', 'https://alice:s3cr3t-pass@example.invalid/org/repo.git#../bad', ['alice', 's3cr3t-pass']],
    ['credentials with whitespace', 'https://alice:s3cr3t-pass@example.invalid/org/my repo.git', ['alice', 's3cr3t-pass']],
    ['git+file with credentials', 'git+file://alice:s3cr3t-pass@example.invalid/srv/repo', ['alice', 's3cr3t-pass']],
  ])('refuses a git URL with %s without printing the URL or credentials', (_label, url, forbidden) => {
    let caught: unknown;
    try {
      parsePluginSource(url, '/work');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PluginSourceError);
    const message = (caught as Error).message;
    expect(message).toMatch(/user name or password/i);
    expect(message).not.toContain(url);
    for (const secret of forbidden) expect(message).not.toContain(secret);
  });

  it.each(['other://', 'file://', 'pkg@https://', 'pkg@', '-'])('does not echo credentials in invalid sources starting with %s', prefix => {
    const parse = () => parsePluginSource(`${prefix}alice:private@example.invalid/repo`, '/work');
    expect(parse).toThrow(PluginSourceError);
    expect(parse).not.toThrow(/alice|private/);
  });

  it('turns a recorded source back into the request update fetches', () => {
    expect(requestForSource({ kind: 'git', url: 'https://h/r', ref: 'v1', commit: 'a'.repeat(40) })).toEqual({ kind: 'git', url: 'https://h/r', ref: 'v1' });
    expect(requestForSource({ kind: 'git', url: 'https://h/r', commit: 'a'.repeat(40) })).toEqual({ kind: 'git', url: 'https://h/r' });
    expect(requestForSource({ kind: 'folder', spec: '/p' })).toEqual({ kind: 'folder', path: '/p' });
    expect(requestForSource({ kind: 'tarball', spec: '/p.tgz', integrity: 'sha512-x' })).toEqual({ kind: 'tarball', path: '/p.tgz' });
    expect(requestForSource({ kind: 'npm', spec: '@s/p@^1', resolvedName: '@s/p', integrity: 'sha512-x' })).toEqual({ kind: 'npm', spec: '@s/p@^1' });
  });
});

// ---- Tarball extraction ------------------------------------------------------------------

describe('extractPackageTarball', () => {
  it('strips the shared package/ folder, writes regular files and directories, and keeps the executable bit', () => {
    const root = join(dir, 'out');
    extractPackageTarball(tarball([
      { name: 'package/', type: '5', mode: 0o755 },
      { name: 'package/package.json', data: PACKAGE },
      { name: 'package/bin/run.js', data: 'x', mode: 0o755 },
      { name: 'x', type: '0', pax: 'package/dist/a-very-long-name'.padEnd(150, 'n') + '.js', data: 'long' },
    ]), root);
    expect(listing(root)).toEqual(['bin', 'bin/run.js', 'dist', `dist/${'a-very-long-name'.padEnd(150 - 'package/dist/'.length, 'n')}.js`, 'package.json']);
    expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(PACKAGE);
    if (process.platform !== 'win32') expect(statSync(join(root, 'bin', 'run.js')).mode & 0o111).not.toBe(0);
  });

  it('accepts a plain tar and a tarball without a shared top folder', () => {
    const root = join(dir, 'out');
    extractPackageTarball(tarball([{ name: 'package.json', data: PACKAGE }, { name: 'index.mjs', data: '' }], false), root);
    expect(listing(root)).toEqual(['index.mjs', 'package.json']);
  });

  it.each([{ root: './' }, { root: '.' }])('skips the $root root folder entry that tar -C <folder> . writes, and still refuses a root file', ({ root: name }) => {
    const root = join(dir, 'out');
    extractPackageTarball(tarball([
      { name, type: '5', mode: 0o755 },
      { name: './package.json', data: PACKAGE },
      { name: './lib/', type: '5', mode: 0o755 },
      { name: './lib/a.js', data: '' },
    ]), root);
    expect(listing(root)).toEqual(['lib', 'lib/a.js', 'package.json']);
    expect(() => extractPackageTarball(tarball([{ name, data: 'x' }, { name: './package.json', data: PACKAGE }]), join(dir, 'file-root'))).toThrow(PluginManifestError);
  });

  it.each([
    ['a parent-directory path', [{ name: 'package/../../escape.js', data: 'x' }]],
    ['an absolute path', [{ name: '/tmp/escape.js', data: 'x' }]],
    ['a PAX path that leaves the root', [{ name: 'package/ok.js', pax: 'package/../../escape.js', data: 'x' }]],
    ['a symlink', [{ name: 'package/package.json', data: PACKAGE }, { name: 'package/link', type: '2', linkname: '/etc/passwd' }]],
    ['a symlink inside the package', [{ name: 'package/package.json', data: PACKAGE }, { name: 'package/link', type: '2', linkname: 'package.json' }]],
    ['a hard link', [{ name: 'package/package.json', data: PACKAGE }, { name: 'package/hard', type: '1', linkname: 'package/package.json' }]],
    ['a FIFO', [{ name: 'package/fifo', type: '6' }]],
    ['a character device', [{ name: 'package/null', type: '3' }]],
    ['a block device', [{ name: 'package/disk', type: '4' }]],
    ['a path twice', [{ name: 'package/a.js', data: '1' }, { name: 'package/a.js', data: '2' }]],
  ])('refuses %s and writes nothing outside the root', (_label, entries) => {
    mkdirSync(join(dir, 'pkg'));
    const root = join(dir, 'pkg', 'out');
    expect(() => extractPackageTarball(tarball(entries as FixtureEntry[]), root)).toThrow(PluginManifestError);
    expect(existsSync(join(dir, 'escape.js'))).toBe(false);
    expect(existsSync(join(dir, 'pkg', 'escape.js'))).toBe(false);
  });

  it('refuses a header with a bad checksum, and a truncated or non-gzip-decodable archive', () => {
    const corrupt = tarball([{ name: 'package/a.js', data: 'x' }], false);
    corrupt[0] = 'q'.charCodeAt(0);
    expect(() => extractPackageTarball(corrupt, join(dir, 'a'))).toThrow(/bad checksum/);
    const whole = tarball([{ name: 'package/a.js', data: 'x'.repeat(600) }], false);
    expect(() => extractPackageTarball(whole.subarray(0, 700), join(dir, 'b'))).toThrow(/truncated/);
    expect(() => extractPackageTarball(Buffer.from([0x1f, 0x8b, 1, 2, 3]), join(dir, 'c'))).toThrow(/does not decompress/);
  });

  it('computes npm-style sha512 integrity', () => {
    const bytes = Buffer.from('tarball');
    expect(tarballIntegrity(bytes)).toBe(`sha512-${createHash('sha512').update(bytes).digest('base64')}`);
  });
});

// ---- Staging -----------------------------------------------------------------------------

/** A runner that fails the test when called: git, folder and tarball sources without dependencies never run npm. */
const noCommand: CommandRunner = async command => { throw new Error(`unexpected ${command}`); };
const stageOptions = { run: noCommand, env: {} };

function newStage(): string {
  const stage = join(dir, `.stage-${Math.random().toString(16).slice(2)}`);
  mkdirSync(stage);
  return stage;
}

describe('stagePluginSource: local folder', () => {
  function folder(): string {
    const source = join(dir, 'src');
    mkdirSync(join(source, 'dist'), { recursive: true });
    writeFileSync(join(source, 'package.json'), PACKAGE);
    writeFileSync(join(source, 'dist', 'index.js'), 'export default () => {};');
    mkdirSync(join(source, '.git'));
    writeFileSync(join(source, '.git', 'HEAD'), 'ref');
    mkdirSync(join(source, 'node_modules', '@hearsay-tools', 'squawk'), { recursive: true });
    writeFileSync(join(source, 'node_modules', '@hearsay-tools', 'squawk', 'package.json'), '{}');
    return source;
  }

  it('copies regular files, leaves out .git/ and the dev node_modules/, and records the canonical path', async () => {
    const source = folder();
    const stage = newStage();
    const staged = await stagePluginSource({ kind: 'folder', path: source }, stage, stageOptions);
    expect(staged).toEqual({ root: join(stage, 'package'), source: { kind: 'folder', spec: realpathSync(source) } });
    expect(listing(staged.root)).toEqual(['dist', 'dist/index.js', 'package.json']);
  });

  it('copies node_modules/ whole when the package declares runtime dependencies, and refuses a symlink in it', async () => {
    const source = folder();
    writeFileSync(join(source, 'package.json'), JSON.stringify({ ...JSON.parse(PACKAGE), dependencies: { dep: '^1.0.0' } }));
    mkdirSync(join(source, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(source, 'node_modules', 'dep', 'package.json'), '{}');
    const { root } = await stagePluginSource({ kind: 'folder', path: source }, newStage(), stageOptions);
    expect(listing(join(root, 'node_modules'))).toEqual(listing(join(source, 'node_modules')));
    expect(listing(root)).toContain('node_modules/dep/package.json');
    if (process.platform === 'win32') return;
    symlinkSync('dep', join(source, 'node_modules', 'linked'));
    await expect(stagePluginSource({ kind: 'folder', path: source }, newStage(), stageOptions))
      .rejects.toThrow(new PluginManifestError('tree', 'node_modules/linked is a symlink; plugin packages hold regular files only'));
  });

  it.each([
    ['an escaping symlink', (source: string) => symlinkSync('/etc/hostname', join(source, 'dist', 'leak'))],
    ['an inner symlink', (source: string) => symlinkSync('index.js', join(source, 'dist', 'alias.js'))],
    ['a FIFO', (source: string) => { expect(spawnSync('mkfifo', [join(source, 'dist', 'pipe')]).status).toBe(0); }],
  ])('refuses a folder that holds %s', async (_label, add) => {
    if (process.platform === 'win32') return;
    const source = folder();
    add(source);
    await expect(stagePluginSource({ kind: 'folder', path: source }, newStage(), stageOptions)).rejects.toThrow(PluginManifestError);
  });

  it('refuses a folder whose child, named with leading dots, contains the stage, and still accepts a sibling of the stage', async () => {
    const source = folder();
    const inside = join(source, '..store', 'stage');
    mkdirSync(inside, { recursive: true });
    await expect(stagePluginSource({ kind: 'folder', path: source }, inside, stageOptions)).rejects.toThrow(/contains the Squawk plugin store/);
    rmSync(join(source, '..store'), { recursive: true });
    await expect(stagePluginSource({ kind: 'folder', path: source }, newStage(), stageOptions)).resolves.toMatchObject({ source: { kind: 'folder' } });
  });

  it('refuses a missing folder, a file, and a folder that contains the stage', async () => {
    await expect(stagePluginSource({ kind: 'folder', path: join(dir, 'missing') }, newStage(), stageOptions)).rejects.toThrow(/does not exist/);
    writeFileSync(join(dir, 'file'), '');
    await expect(stagePluginSource({ kind: 'folder', path: join(dir, 'file') }, newStage(), stageOptions)).rejects.toThrow(/not a folder/);
    await expect(stagePluginSource({ kind: 'folder', path: dir }, newStage(), stageOptions)).rejects.toThrow(/contains the Squawk plugin store/);
  });
});

describe('stagePluginSource: local tarball', () => {
  it('extracts in process and records the canonical path and sha512 integrity', async () => {
    const bytes = tarball([{ name: 'package/package.json', data: PACKAGE }, { name: 'package/index.mjs', data: '' }]);
    writeFileSync(join(dir, 'demo-1.0.0.tgz'), bytes);
    const stage = newStage();
    const staged = await stagePluginSource({ kind: 'tarball', path: join(dir, 'demo-1.0.0.tgz') }, stage, stageOptions);
    expect(staged.source).toEqual({ kind: 'tarball', spec: realpathSync(join(dir, 'demo-1.0.0.tgz')), integrity: tarballIntegrity(bytes) });
    expect(listing(staged.root)).toEqual(['index.mjs', 'package.json']);
  });

  it.skipIf(process.platform === 'win32')('extracts an archive that tar -C <folder> . made, rooted at ./ with no package/ folder', async () => {
    const folder = join(dir, 'built');
    mkdirSync(join(folder, 'lib'), { recursive: true });
    writeFileSync(join(folder, 'package.json'), PACKAGE);
    writeFileSync(join(folder, 'lib', 'index.mjs'), '');
    const archive = join(dir, 'built.tgz');
    const tar = spawnSync('tar', ['-czf', archive, '-C', folder, '.'], { encoding: 'utf8' });
    expect(tar.status, tar.stderr).toBe(0);
    const staged = await stagePluginSource({ kind: 'tarball', path: archive }, newStage(), stageOptions);
    expect(listing(staged.root)).toEqual(['lib', 'lib/index.mjs', 'package.json']);
  });
});

describe('stagePluginSource: npm spec', () => {
  it('runs npm pack --ignore-scripts into <stage>/pack, extracts the tarball and records name and integrity', async () => {
    const bytes = tarball([{ name: 'package/package.json', data: PACKAGE }, { name: 'package/index.mjs', data: '' }]);
    const calls: Array<{ command: string; args: readonly string[]; cwd: string; ignore: unknown }> = [];
    const run: CommandRunner = async (command, args, { cwd, env }) => {
      calls.push({ command, args, cwd, ignore: env.npm_config_ignore_scripts });
      writeFileSync(join(args[args.indexOf('--pack-destination') + 1]!, 'scope-demo-1.0.0.tgz'), bytes);
      return { stdout: JSON.stringify([{ filename: 'scope-demo-1.0.0.tgz', name: '@scope/demo', integrity: tarballIntegrity(bytes) }]) };
    };
    const stage = newStage();
    const staged = await stagePluginSource({ kind: 'npm', spec: '@scope/demo@^1' }, stage, { run, env: {} });
    const npm = npmInvocation(['pack', '@scope/demo@^1', '--json', '--ignore-scripts', '--pack-destination', join(stage, 'pack')]);
    expect(calls).toEqual([{ command: npm.command, args: npm.args, cwd: join(stage, 'pack'), ignore: 'true' }]);
    expect(staged.source).toEqual({ kind: 'npm', spec: '@scope/demo@^1', resolvedName: '@scope/demo', integrity: tarballIntegrity(bytes) });
    expect(listing(staged.root)).toEqual(['index.mjs', 'package.json']);
  });

  it('starts npm without a shell: npm on POSIX, the npm CLI script under this Node on Windows', () => {
    expect(npmInvocation(['pack', 'x'], 'linux', '/usr/bin/node')).toEqual({ command: 'npm', args: ['pack', 'x'] });
    expect(npmInvocation(['pack', 'x'], 'win32', 'C:\\Program Files\\nodejs\\node.exe')).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js', 'pack', 'x'],
    });
  });

  it('refuses a tarball whose bytes do not match the integrity npm reported, and output that names no tarball', async () => {
    const bytes = tarball([{ name: 'package/package.json', data: PACKAGE }]);
    const run = (output: unknown): CommandRunner => async (_command, args) => {
      writeFileSync(join(args[args.indexOf('--pack-destination') + 1]!, 'demo-1.0.0.tgz'), bytes);
      return { stdout: JSON.stringify(output) };
    };
    await expect(stagePluginSource({ kind: 'npm', spec: 'demo' }, newStage(), { run: run([{ filename: 'demo-1.0.0.tgz', name: 'demo', integrity: 'sha512-other' }]), env: {} }))
      .rejects.toThrow(/integrity/);
    await expect(stagePluginSource({ kind: 'npm', spec: 'demo' }, newStage(), { run: run([{ filename: '../demo-1.0.0.tgz', name: 'demo' }]), env: {} }))
      .rejects.toThrow(/did not name one tarball/);
  });
});

describe('stagePluginSource: prebuilt git', () => {
  let server: GitHttpServer;
  beforeAll(async () => { server = await startGitHttpServer(tmpdir()); });
  afterAll(async () => { await server.close(); });
  const gitEnv = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(dir, 'no-gitconfig'),
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', ...extra,
  });

  it.each(['s3cr3t-update-pass', 'pa\\ss', 'pa?ss'])('refuses a recorded git password %s before running git on update', async secret => {
    const url = `https://alice:${secret}@example.invalid/org/repo.git`;
    const error = await stagePluginSource({ kind: 'git', url }, newStage(), { run: noCommand, env: {} }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PluginSourceError);
    expect((error as Error).message).toMatch(/user name or password/i);
    expect((error as Error).message).not.toContain(secret);
    expect((error as Error).message).not.toContain('alice');
    expect((error as Error).message).not.toContain(url);
  });
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' });
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };

  function repository() {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'package.json'), PACKAGE);
    writeFileSync(join(repo, 'index.mjs'), 'export default () => 1;');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'one');
    const first = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'tag', 'v1.0.0');
    writeFileSync(join(repo, 'index.mjs'), 'export default () => 2;');
    git(repo, 'commit', '-qam', 'two');
    const second = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'branch', 'dist');
    writeFileSync(join(repo, 'index.mjs'), 'export default () => 3;');
    git(repo, 'commit', '-qam', 'three');
    return { repo, url: server.url(repo), first, second, head: git(repo, 'rev-parse', 'HEAD') };
  }

  it.each([
    ['a tag', 'v1.0.0', 'first', '1'], ['a branch', 'dist', 'second', '2'], ['a commit', 'first', 'first', '1'], ['no ref (HEAD)', undefined, 'head', '3'],
  ] as const)('fetches %s shallowly, records the resolved commit and removes .git/', async (_label, ref, commitKey, body) => {
    const fixture = repository();
    const resolvedRef = ref === 'first' ? fixture.first : ref;
    const stage = newStage();
    const request = resolvedRef === undefined ? { kind: 'git' as const, url: fixture.url } : { kind: 'git' as const, url: fixture.url, ref: resolvedRef };
    const staged = await stagePluginSource(request, stage, { run: runCommand, env: gitEnv() });
    expect(staged.source).toEqual({ ...request, commit: fixture[commitKey] });
    expect(listing(staged.root)).toEqual(['index.mjs', 'package.json']);
    expect(readFileSync(join(staged.root, 'index.mjs'), 'utf8')).toBe(`export default () => ${body};`);
  });

  it('starts no automatic git maintenance, which would outlive the command, also when the user turns it on', async () => {
    const fixture = repository();
    const trace = join(dir, 'git-trace');
    writeFileSync(join(dir, 'maintained-gitconfig'), '[maintenance]\n\tauto = true\n[gc]\n\tauto = 1\n');
    const env = gitEnv({ GIT_CONFIG_GLOBAL: join(dir, 'maintained-gitconfig'), GIT_TRACE: trace });
    await stagePluginSource({ kind: 'git', url: fixture.url, ref: 'main' }, newStage(), { run: runCommand, env });
    const traced = readFileSync(trace, 'utf8');
    expect(traced).toMatch(/built-in: git fetch/);
    expect(traced).not.toMatch(/git (?:maintenance|gc)\b/);
  });

  /**
   * Stage in a child process, stop it inside the removal of `.git/`, delete every entry it still has
   * to visit, and let it go on. Returns how many entries that deleted, and what the package holds.
   */
  async function stageWithConcurrentDeletion() {
    const stage = newStage();
    const objects = join(stage, 'package', '.git', 'objects');
    // The stand-in for git makes the tree. The removal follows its last answer.
    const program = `
      import { mkdirSync, writeFileSync, writeSync } from 'node:fs';
      import { stagePluginSource } from ${JSON.stringify(new URL('./sources.ts', import.meta.url).href)};
      const [stage, objects] = process.argv.slice(1);
      const run = async (_command, args) => {
        if (args.includes('init')) {
          mkdirSync(objects, { recursive: true });
          for (let i = 0; i < 5000; i += 1) writeFileSync(objects + '/' + i, '');
        }
        if (!args.includes('rev-parse')) return { stdout: '' };
        writeSync(1, 'ready');
        await new Promise(resolve => process.stdin.once('data', resolve));
        process.stdin.destroy();
        return { stdout: 'a'.repeat(40) };
      };
      await stagePluginSource({ kind: 'git', url: 'https://example.invalid/org/repo.git' }, stage, { run, env: process.env });
    `;
    const staging = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', program, stage, objects], { stdio: ['pipe', 'pipe', 'inherit'] });
    onTestFinished(() => { staging.kill('SIGKILL'); });
    const closed = once(staging, 'close');
    const ready = once(staging.stdout, 'data').then(([data]) => String(data));
    expect(await Promise.race([ready, closed])).toBe('ready');
    // The first removed entry changes this time.
    utimesSync(objects, 1, 1);
    const removalStarted = () => { try { return statSync(objects).mtimeMs !== 1000; } catch { return true; } };
    staging.stdin.write('go');
    // bound: hang guard only, for a staging that never removes the folder.
    const deadline = performance.now() + 20_000;
    while (!removalStarted() && performance.now() < deadline);
    staging.kill('SIGSTOP');
    const remaining = existsSync(objects) ? readdirSync(objects) : [];
    for (const name of remaining) rmSync(join(objects, name), { force: true });
    staging.kill('SIGCONT');
    expect(await closed).toEqual([0, null]);
    return { deleted: remaining.length, left: listing(join(stage, 'package')) };
  }

  it.skipIf(process.platform === 'win32')('removes all of .git/ while another process deletes entries in it', async () => {
    let staged = await stageWithConcurrentDeletion();
    // A removal that ended before the child was stopped had no concurrent deletion, so it proves nothing.
    while (staged.deleted === 0) staged = await stageWithConcurrentDeletion();
    expect(staged.left).toEqual([]);
  });

  /** Hooks that write a marker, named by a user config file, `GIT_CONFIG_COUNT` or `GIT_CONFIG_PARAMETERS`. */
  function hookedEnv(source: 'a user config file' | 'GIT_CONFIG_COUNT' | 'GIT_CONFIG_PARAMETERS') {
    const hooks = join(dir, 'hooks');
    const marker = join(dir, 'hook-ran');
    mkdirSync(hooks);
    for (const hook of ['post-checkout', 'reference-transaction']) {
      writeFileSync(join(hooks, hook), `#!/bin/sh\necho ${hook} >> "${marker}"\n`, { mode: 0o755 });
    }
    writeFileSync(join(dir, 'hooked-gitconfig'), `[core]\n\thooksPath = ${hooks}\n[init]\n\ttemplateDir = ${dir}/template\n`);
    const extra: NodeJS.ProcessEnv = source === 'a user config file' ? { GIT_CONFIG_GLOBAL: join(dir, 'hooked-gitconfig') }
      : source === 'GIT_CONFIG_COUNT' ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: hooks }
        : { GIT_CONFIG_PARAMETERS: `'core.hooksPath'='${hooks}'` };
    const env = gitEnv(extra);
    /** A plain clone with the same environment runs the hooks, so the setup is live. Local, as spawnSync blocks the in-process server. */
    const control = () => {
      rmSync(marker, { force: true });
      spawnSync('git', ['clone', '-q', repository().repo, join(dir, 'control')], { env, encoding: 'utf8' });
      return existsSync(marker);
    };
    return { env, marker, control };
  }

  const HOOK_SOURCES = [{ source: 'a user config file' }, { source: 'GIT_CONFIG_COUNT' }, { source: 'GIT_CONFIG_PARAMETERS' }] as const;

  it.skipIf(process.platform === 'win32').each(HOOK_SOURCES)('runs no git hook that $source names, while a plain clone runs it (control)', async ({ source }) => {
    const fixture = repository();
    const { env, marker, control } = hookedEnv(source);
    await stagePluginSource({ kind: 'git', url: fixture.url, ref: 'main' }, newStage(), { run: runCommand, env });
    expect(existsSync(marker)).toBe(false);
    rmSync(fixture.repo, { recursive: true, force: true });
    expect(control()).toBe(true);
  });

  /**
   * A git wrapper that writes a marker, named as npm's `git` by the user's ~/.npmrc and by the
   * staged package's own .npmrc, so any git process npm starts leaves the marker.
   */
  function npmGitTrap() {
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    const marker = join(dir, 'npm-git-ran');
    const wrapper = join(dir, 'git-wrapper');
    writeFileSync(wrapper, `#!/bin/sh\necho ran >> "${marker}"\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
    mkdirSync(join(dir, 'home'));
    writeFileSync(join(dir, 'home', '.npmrc'), `git=${wrapper}\n`);
    const { env: hooked, marker: hookMarker } = hookedEnv('a user config file');
    const env = { ...hooked, HOME: join(dir, 'home'), npm_config_cache: join(dir, 'npm-cache'), NPM_CONFIG_GIT: wrapper };
    return { env, marker, hookMarker, wrapper };
  }

  it.skipIf(process.platform === 'win32')('refuses an npm source spec that resolves to git before any git process starts', async () => {
    const fixture = repository();
    const { env, marker } = npmGitTrap();
    const spec = `demo@git+file://${fixture.repo}#main`;
    await expect(stagePluginSource({ kind: 'npm', spec }, newStage(), { run: runCommand, env }))
      .rejects.toThrow(new PluginSourceError(`npm needed git to fetch ${spec}; Squawk fetches no npm package from git: install it as a git source instead`));
    expect(existsSync(marker)).toBe(false);
  }, 120_000);

  it('gives every npm call a git that does not exist and its forced settings, replacing the caller\'s in any letter case', async () => {
    const seen: Array<{ cwd: string; env: NodeJS.ProcessEnv }> = [];
    const run: CommandRunner = async (_command, _args, { cwd, env }) => {
      seen.push({ cwd, env });
      throw new Error(`npm error path ${env.npm_config_git}\nnpm error enoent An unknown git error occurred`);
    };
    const env = { NPM_CONFIG_GIT: '/usr/bin/git', 'npm_config_ignore-scripts': 'false', npm_config_registry: 'https://registry.example.invalid' };
    await expect(stagePluginSource({ kind: 'npm', spec: 'demo@^1.0.0' }, newStage(), { run, env })).rejects.toThrow(/npm needed git/);
    const [{ cwd, env: npmEnv }] = seen as [{ cwd: string; env: NodeJS.ProcessEnv }];
    expect(npmEnv.npm_config_git).toBe(join(cwd, '.squawk-no-git', 'git'));
    expect(existsSync(join(cwd, '.squawk-no-git'))).toBe(false);
    expect(npmEnv).toMatchObject({ npm_config_ignore_scripts: 'true', npm_config_registry: 'https://registry.example.invalid', GIT_TERMINAL_PROMPT: '0' });
    expect(Object.keys(npmEnv).filter(name => /^npm_config_(?:git|ignore[-_]scripts)$/i.test(name)).sort()).toEqual(['npm_config_git', 'npm_config_ignore_scripts']);
  });

  it.skipIf(process.platform === 'win32').each([{ source: 'a user config file' }, { source: 'GIT_CONFIG_PARAMETERS' }] as const)(
    'runs no checkout filter that $source defines and the source selects, while a plain clone runs it (control)', async ({ source }) => {
      const repo = join(dir, 'filtered');
      const marker = join(dir, 'filter-ran');
      mkdirSync(repo);
      git(repo, 'init', '-q', '-b', 'main');
      writeFileSync(join(repo, '.gitattributes'), '* filter=review\n');
      writeFileSync(join(repo, 'aaa-filter.sh'), `echo ran > "${marker}"\ncat\n`);
      writeFileSync(join(repo, 'package.json'), PACKAGE);
      git(repo, 'add', '.');
      git(repo, 'commit', '-qm', 'filtered');
      writeFileSync(join(dir, 'filter-gitconfig'), '[filter "review"]\n\tsmudge = sh aaa-filter.sh\n\tclean = cat\n');
      const env = gitEnv(source === 'a user config file'
        ? { GIT_CONFIG_GLOBAL: join(dir, 'filter-gitconfig') }
        : { GIT_CONFIG_PARAMETERS: "'filter.review.smudge'='sh aaa-filter.sh' 'filter.review.clean'='cat'" });
      const staged = await stagePluginSource({ kind: 'git', url: server.url(repo), ref: 'main' }, newStage(), { run: runCommand, env });
      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(join(staged.root, 'package.json'), 'utf8')).toBe(PACKAGE);
      spawnSync('git', ['clone', '-q', repo, join(dir, 'control')], { env, encoding: 'utf8' });
      expect(existsSync(marker)).toBe(true);
    });

  it('refuses the local file transport even when a request skips the parser, while git allows it by default (control)', async () => {
    const fixture = repository();
    const fileUrl = `file://${fixture.repo}`;
    await expect(stagePluginSource({ kind: 'git', url: fileUrl, ref: 'main' }, newStage(), { run: runCommand, env: gitEnv() }))
      .rejects.toThrow(/transport 'file' not allowed/);
    expect(spawnSync('git', ['clone', '-q', fileUrl, join(dir, 'control')], { env: gitEnv(), encoding: 'utf8' }).status).toBe(0);
  });

  it('gives every git call GIT_TERMINAL_PROMPT=0 and the no-hook, no-submodule flags; only the fetch reads the user git config', async () => {
    const calls: Array<{ args: readonly string[]; env: NodeJS.ProcessEnv }> = [];
    const run: CommandRunner = async (_command, args, options) => {
      calls.push({ args, env: options.env });
      return { stdout: args.includes('rev-parse') ? `${'c'.repeat(40)}\n` : '' };
    };
    const stage = newStage();
    // Mixed-case names too: Windows treats environment names case-insensitively.
    const user = {
      GIT_CONFIG_GLOBAL: '/home/u/.gitconfig', GIT_CONFIG_PARAMETERS: "'credential.helper'='store'", GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'true', GIT_CONFIG: '/home/u/other',
      git_config_parameters: "'filter.x.smudge'='sh x.sh'", Git_Config_Count: '1', git_config_key_0: 'filter.y.smudge', Git_Config_Value_0: 'sh y.sh', git_config_global: '/home/u/.other', Git_Terminal_Prompt: '1',
    };
    await stagePluginSource({ kind: 'git', url: 'https://example.invalid/r', ref: 'v1' }, stage, { run, env: user });
    expect(calls.map(call => call.args.find(arg => ['init', 'fetch', 'checkout', 'rev-parse'].includes(arg)))).toEqual(['init', 'fetch', 'checkout', 'rev-parse']);
    expect(calls[0]!.args.slice(-4)).toEqual(['init', '-q', '--template=', join(stage, 'package')]);
    expect(calls[1]!.args).toEqual(expect.arrayContaining(['-c', 'protocol.file.allow=never']));
    expect(calls.filter(call => call.args.includes('protocol.file.allow=never'))).toHaveLength(1);
    expect(calls[1]!.args.slice(-9)).toEqual(['fetch', '-q', '--depth', '1', '--no-tags', '--no-recurse-submodules', '--', 'https://example.invalid/r', 'v1']);
    for (const call of calls) {
      expect(Object.entries(call.env).filter(([name]) => name.toUpperCase() === 'GIT_TERMINAL_PROMPT')).toEqual([['GIT_TERMINAL_PROMPT', '0']]);
      expect(call.args).toEqual(expect.arrayContaining(['-c', 'submodule.recurse=false', '-c', 'core.fsmonitor=false']));
      expect(call.args.some(arg => arg.startsWith('core.hooksPath='))).toBe(true);
    }
    const { Git_Terminal_Prompt: _prompt, ...fetchConfig } = user;
    expect(calls[1]!.env).toMatchObject(fetchConfig);
    for (const call of [calls[0]!, calls[2]!, calls[3]!]) {
      expect(call.env.GIT_CONFIG_GLOBAL).toBe(process.platform === 'win32' ? 'NUL' : '/dev/null');
      expect(call.env.GIT_CONFIG_NOSYSTEM).toBe('1');
      expect(Object.keys(call.env).filter(name => name.toUpperCase().startsWith('GIT_CONFIG')).sort()).toEqual(['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM']);
    }
  });
});

describe('assertBundledDependencies', () => {
  const root = () => join(dir, 'package');
  const ship = (...names: string[]) => {
    for (const name of names) {
      mkdirSync(join(root(), 'node_modules', ...name.split('/')), { recursive: true });
      writeFileSync(join(root(), 'node_modules', ...name.split('/'), 'package.json'), '{}');
    }
  };

  it('accepts a package without dependencies, and one whose node_modules/ ships every one', () => {
    mkdirSync(root());
    expect(() => assertBundledDependencies(root(), { name: 'demo', version: '1.0.0' })).not.toThrow();
    expect(() => assertBundledDependencies(root(), { name: 'demo', version: '1.0.0', dependencies: {} })).not.toThrow();
    ship('dep', '@s/tool');
    expect(() => assertBundledDependencies(root(), { name: 'demo', version: '1.0.0', dependencies: { dep: '^1.0.0', '@s/tool': 'github:org/tool' } })).not.toThrow();
  });

  it('refuses declared dependencies without node_modules/, whatever their specs, naming them', () => {
    mkdirSync(root());
    const dependencies = { a: '^1.0.0', b: 'github:org/b', c: 'file:./vendor/c.tgz' };
    expect(() => assertBundledDependencies(root(), { name: 'demo', version: '1.0.0', dependencies }))
      .toThrow(new PluginManifestError('tree', 'dependencies lists a, b, c, but the package ships no node_modules/; runtime dependencies must ship in node_modules/'));
  });

  it('refuses a node_modules/ that ships some declared dependencies but not all, naming the missing ones', () => {
    ship('a');
    expect(() => assertBundledDependencies(root(), { name: 'demo', version: '1.0.0', dependencies: { a: '^1.0.0', b: '^1.0.0', '@s/c': '^1.0.0' } }))
      .toThrow(new PluginManifestError('tree', 'node_modules/ ships some of its dependencies but not b, @s/c; ship every declared dependency'));
  });
});
