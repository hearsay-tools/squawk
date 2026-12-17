import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { execFile as execFileCallback, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Home } from '../../src/home/home.ts';
import { withPublicationPackage } from '../../src/release/publication.ts';
import { BINARY_NAMES, productIdentity } from '../../src/home/identity.ts';
import { shellQuote } from '../../src/core/shell-env.ts';
import { posixLauncher, windowsLauncher } from '../../src/managed-install/launcher.ts';

const execFile = promisify(execFileCallback);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const binExtension = process.platform === 'win32' ? '.cmd' : '';

async function pack(source: string, destination: string): Promise<string> {
  const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'));
  const result = withPublicationPackage(source, { ...manifest, name: productIdentity().npmPackage }, cwd =>
    execFileSync(npm, ['pack', '--json', '--ignore-scripts', '--pack-destination', destination],
      { cwd, encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 10 * 1024 * 1024 }));
  const records = JSON.parse(result) as Array<{ filename: string }>;
  return join(destination, records[0]!.filename);
}

type BinaryRun = (file: string, args: string[], shell?: boolean) => Promise<{ stdout: string; stderr: string }>;
type Entry = [file: string, prefixArgs: string[], shell: boolean];

async function verifyBinary(run: BinaryRun, entries: Entry[]): Promise<void> {
  for (const [file, pre, shell] of entries) {
    const result = await run(file, [...pre, 'worker', 'list'], shell);
    assert.deepEqual(JSON.parse(result.stdout), { workers: [] }, 'stdout must contain only JSON');
    assert.equal(result.stderr, '', pre[0] ?? file);
    const help = await run(file, [...pre, '--help'], shell);
    assert.ok(help.stdout.includes(`  hsq run "<task>"`));
    assert.equal(help.stderr, '');
    const manifest = JSON.parse(await readFile(join(repo, 'packages/cezar/package.json'), 'utf8')) as { version: string };
    for (const flag of ['--version', '-v']) {
      const version = await run(file, [...pre, flag], shell);
      assert.equal(version.stdout, `${manifest.version}\n`);
      assert.equal(version.stderr, '');
    }
    const subHelp = await run(file, [...pre, 'worker', '--help'], shell);
    assert.ok(subHelp.stdout.includes(`  hsq worker spawn`));
    assert.equal(subHelp.stderr, '');
  }
}

// bound: the former three-state matrix measured 85.10s in CI and 37.75s locally; one state needs less.
test('packed, linked and managed installs expose hsq without notices', { timeout: 240_000 }, async () => {
  const root = await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'binary-names-e2e-'));
  const token = 'p'.repeat(43);
  const server = createServer((request, response) => {
    assert.equal(request.url, '/api/v1/runs?compact=1');
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('[]');
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const consumer = join(root, 'consumer');
    await mkdir(consumer);
    await writeFile(join(consumer, 'package.json'), '{"private":true}');
    const tarball = await pack(join(repo, 'packages/cezar'), root);
    await execFile(npm, ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', tarball], { cwd: consumer, shell: process.platform === 'win32', maxBuffer: 10 * 1024 * 1024 });
    const scoped = join(consumer, 'node_modules/@hearsay-tools/squawk');
    const scopedManifest = JSON.parse(await readFile(join(scoped, 'package.json'), 'utf8')) as { bin: Record<string, string> };
    const prefix = join(root, 'prefix');
    await mkdir(join(prefix, process.platform === 'win32' ? 'node_modules' : 'lib/node_modules'), { recursive: true });
    await writeFile(join(prefix, 'package.json'), '{"private":true}');
    await execFile(npm, ['link', '--prefix', prefix, '--ignore-scripts', '--no-audit', '--no-fund', scoped], { cwd: consumer, shell: process.platform === 'win32', maxBuffer: 10 * 1024 * 1024 });
    const home = Home.sandbox(join(root, 'managed'));
    const managedPackage = join(home.data, 'versions/installed/node_modules/@hearsay-tools/squawk');
    await mkdir(dirname(managedPackage), { recursive: true });
    await symlink(scoped, managedPackage, process.platform === 'win32' ? 'junction' : 'dir');
    await symlink(join(home.data, 'versions/installed'), join(home.data, 'versions/current'), process.platform === 'win32' ? 'junction' : 'dir');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CEZ_|HSQ_)/i.test(key)));
    env.HOME = root;
    env.HSQ_DELEGATION_URL = `http://127.0.0.1:${address.port}/api/v1/delegation`;
    env.HSQ_DELEGATION_TOKEN = token;
    env.HSQ_TASK_ID = '11111111-1111-4111-8111-111111111111';
    const run = async (file: string, args: string[], shell = false) => execFile(file, args, { cwd: consumer, env, shell, maxBuffer: 10 * 1024 * 1024 });
    assert.deepEqual(BINARY_NAMES, ['hsq']);
    assert.deepEqual(scopedManifest.bin, { hsq: 'dist/hsq.js' });
    const managed = join(root, `hsq${binExtension}`);
    const windows = process.platform === 'win32';
    await writeFile(managed, windows ? windowsLauncher({}, home) : posixLauncher({}, home));
    await chmod(managed, 0o755);
    if (!windows) {
      const used = await run(managed, ['use', 'installed']);
      assert.ok(used.stdout.includes('now using installed'));
      assert.equal(used.stderr, '');
    }
    // Like npm's Windows cmd/ps1/sh wrappers, pass the bin target to Node.
    const targetShim = join(root, `target-hsq${binExtension}`);
    const target = join(scoped, 'dist/hsq.js');
    await writeFile(targetShim, windows
      ? `@echo off\r\n"${process.execPath}" "${target}" %*\r\n`
      : `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(target)} "$@"\n`);
    await chmod(targetShim, 0o755);
    await verifyBinary(run, [
      [process.execPath, [target], false],
      [join(consumer, 'node_modules/.bin', `hsq${binExtension}`), [], windows],
      [managed, [], windows],
      [windows ? join(prefix, 'hsq.cmd') : join(prefix, 'bin', 'hsq'), [], windows],
      [targetShim, [], windows],
    ]);
  } finally {
    server.closeAllConnections();
    await promisify(server.close.bind(server))();
    await rm(root, { recursive: true, force: true });
  }
});
