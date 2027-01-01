import { realpath, mkdtemp, mkdir, writeFile, symlink, chmod, rm, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { captureUpdateLaunch } from './launch.ts';

// npm 11.21.3 on Linux, observed with npx -p @hearsay-tools/squawk@0.19.0 hsq.
// argv[1] was the .bin link, not the package entry. The dependency range did
// not distinguish the exact pin from a bare request. Only _npx.packages did.
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true }); });
async function fixture(pin = false) {
  const cache = await mkdtemp(join(await realpath(tmpdir()), 'hsq-launch-'));
  roots.push(cache);
  const cwd = join(cache, 'work');
  const root = join(cache, '_npx', pin ? 'de2182f428ac0f08' : '1b83b4a49d0c96f7');
  const name = '@hearsay-tools/squawk';
  const request = pin ? `${name}@0.19.0` : name;
  const pkg = join(root, 'node_modules', name);
  const bin = join(root, 'node_modules', '.bin');
  const entry = join(pkg, 'dist/index.js');
  const target = join(pkg, 'dist/hsq.js');
  const shim = join(bin, 'hsq');
  const version = '0.19.0';
  const lock = join(root, 'package-lock.json');
  await mkdir(join(pkg, 'dist'), { recursive: true });
  await mkdir(bin);
  await mkdir(join(cwd, "operator's repo"), { recursive: true });
  await writeFile(entry, 'export {};');
  await writeFile(target, "import './index.js';", { mode: 0o755 });
  if (process.platform !== 'win32') await symlink('../@hearsay-tools/squawk/dist/hsq.js', shim);
  await writeFile(join(root, 'package.json'), JSON.stringify({ _npx: { packages: [request] }, dependencies: { [name]: '^0.19.0' } }));
  const binMap = { hsq: 'dist/hsq.js' };
  await writeFile(join(pkg, 'package.json'), JSON.stringify({ name, version, bin: binMap }));
  await writeFile(lock, JSON.stringify({ packages: { [`node_modules/${name}`]: { version, bin: binMap,
    resolved: `https://registry.npmjs.org/${name}/-/squawk-${version}.tgz`, integrity: `sha512-${Buffer.alloc(64).toString('base64')}` } } }));
  const env: NodeJS.ProcessEnv = { INIT_CWD: cwd, npm_command: 'exec', npm_lifecycle_event: 'npx', npm_lifecycle_script: "'hsq'",
    npm_config_package: request, npm_config_cache: cache, SHELL: '/bin/bash' };
  const args = ['serve', '--repo', "operator's repo", '--no-open', '-p', '0', '--bind-host=127.0.0.1'];
  const facts = { entry, cwd, env, argv: ['node', shim, ...args], terminal: true };
  return { facts, env, lock, root, version, target, shim, entry };
}

it('proves a regular npx launch with a shim and preserves quoted options and port zero', async () => {
  const { facts, target, version, lock } = await fixture();
  if (process.platform === 'win32') {
    expect(await captureUpdateLaunch(facts).inspect(version)).toBeNull();
    expect(await captureUpdateLaunch({ ...facts, argv: ['node', target] }).inspect(version)).toBeNull();
    return;
  }
  await chmod(lock, 0o444);
  const launch = captureUpdateLaunch(facts);
  expect(await launch.inspect(version)).toMatchObject({ cwd: facts.cwd,
    options: " serve --repo 'operator'\\''s repo' --no-open -p 0 --bind-host 127.0.0.1" });
  expect(await captureUpdateLaunch({ ...facts, argv: ['node', target] }).inspect(version)).toMatchObject({ options: '' });
  expect(await captureUpdateLaunch({ ...facts, argv: ['node', target, '--no-project'] }).inspect(version)).toMatchObject({ options: ' --no-project' });
  await writeFile(target, 'changed');
  expect(await launch.inspect(version)).toBeNull();
});

it('preserves the matching exact npx pin and refuses a different installed build', async () => {
  const { facts, version } = await fixture(true);
  const launch = captureUpdateLaunch(facts);
  if (process.platform === 'win32') expect(await launch.inspect(version)).toBeNull();
  else expect(await launch.inspect(version)).toMatchObject({ pin: version });
  expect(await launch.inspect('0.20.0')).toBeNull();
});

it('requires lifecycle, matching package request, original cwd, safe options, shell and terminal', async () => {
  const { facts, env, shim, version } = await fixture();
  for (const change of [{ npm_command: 'run' }, { npm_lifecycle_script: 'other' }, { npm_config_package: '@hearsay-tools/squawk@^0' },
    { npm_config_package: '@hearsay-tools/squawk@latest' }, { npm_config_package: 'alias' }, { npm_config_registry: 'https://other.invalid' },
    { INIT_CWD: '/' }, { SHELL: 'fish' }, { SHELL: 'pwsh' }, { SHELL: 'cmd.exe' }, { INVOCATION_ID: 'service' }]) {
    expect(await captureUpdateLaunch({ ...facts, env: { ...env, ...change } }).inspect(version)).toBeNull();
  }
  expect(await captureUpdateLaunch({ ...facts, terminal: false }).inspect(version)).toBeNull();
  for (const args of [['--repo', ''], ['--no-open', '--no-open'], ['--repo', 'x\ny'], ['--port=1', '-p', '2'],
    ['--port=65536'], ['--start-claim', 'other'], ['--bind-host', 'name;cmd'], ['--unknown'], ['run'], ['--repo', 'missing']]) {
    expect(await captureUpdateLaunch({ ...facts, argv: ['node', shim, ...args] }).inspect(version)).toBeNull();
  }
});

it('rejects moved or redirected records, conflicting request, missing evidence and a foreign CLI', async () => {
  const { facts, root, entry, lock, version } = await fixture();
  const capture = () => captureUpdateLaunch(facts).inspect(version);
  const record = join(root, 'package.json');
  expect(await captureUpdateLaunch({ ...facts, entry: '/checkout/dist/index.js' }).inspect(version)).toBeNull();
  await rename(lock, `${lock}.saved`);
  expect(await capture()).toBeNull();
  if (process.platform !== 'win32') {
    await symlink(`${lock}.saved`, lock);
    expect(await capture()).toBeNull();
  }
  await rename(`${lock}.saved`, lock);
  await writeFile(record, JSON.stringify({ _npx: { packages: ['@hearsay-tools/squawk@0.19.0'] } }));
  expect(await capture()).toBeNull();
  await writeFile(record, JSON.stringify({ _npx: { packages: ['@hearsay-tools/squawk'] } }));
  await rm(entry);
  await mkdir(entry);
  expect(await capture()).toBeNull();
});
