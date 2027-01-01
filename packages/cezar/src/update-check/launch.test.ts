import { realpath, mkdtemp, mkdir, writeFile, symlink, chmod, rm, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { announceStable, createUpdateReview } from './review.ts';
import { captureUpdateLaunch } from './launch.ts';

// npm 11.21.3 on Linux, observed with npx -p @hearsay-tools/squawk@0.19.0 hsq.
// argv[1] was the .bin link, not the package entry. The dependency range did
// not distinguish the exact pin from a bare request. Only _npx.packages did.
const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true }); });
const layouts = {
  bare: ['1b83b4a49d0c96f7', '0.19.0'],
  pin: ['de2182f428ac0f08', '0.19.0'],
  latest: ['eb6e476e87da23ed', '0.19.0'],
  dev: ['4b5bd44abd79c775', '0.21.0-dev.13280'],
  nightly: ['ac90a0821520d916', '0.21.0-nightly.20270101.133'],
} as const;
async function fixture(kind: keyof typeof layouts = 'bare') {
  const cache = await mkdtemp(join(await realpath(tmpdir()), 'hsq-launch-'));
  roots.push(cache);
  const cwd = join(cache, 'work');
  const [key, version] = layouts[kind];
  const root = join(cache, '_npx', key);
  const name = '@hearsay-tools/squawk';
  const request = kind === 'bare' ? name : `${name}@${kind === 'pin' ? version : kind}`;
  const pkg = join(root, 'node_modules', name);
  const bin = join(root, 'node_modules', '.bin');
  const entry = join(pkg, 'dist/index.js');
  const target = join(pkg, 'dist/hsq.js');
  const shim = join(bin, 'hsq');
  const lock = join(root, 'package-lock.json');
  await mkdir(join(pkg, 'dist'), { recursive: true });
  await mkdir(bin);
  await mkdir(join(cwd, "operator's repo"), { recursive: true });
  await writeFile(entry, 'export {};');
  await writeFile(target, "import './index.js';", { mode: 0o755 });
  if (process.platform !== 'win32') await symlink('../@hearsay-tools/squawk/dist/hsq.js', shim);
  await writeFile(join(root, 'package.json'), JSON.stringify({ _npx: { packages: [request] }, dependencies: { [name]: `^${version}` } }));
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
  const { facts, version } = await fixture('pin');
  const launch = captureUpdateLaunch(facts);
  if (process.platform === 'win32') expect(await launch.inspect(version)).toBeNull();
  else expect(await launch.inspect(version)).toMatchObject({ pin: version });
  expect(await launch.inspect('0.20.0')).toBeNull();
});

it('requires lifecycle, matching package request, original cwd, safe options, shell and terminal', async () => {
  const { facts, env, shim, version } = await fixture();
  for (const change of [{ npm_command: 'run' }, { npm_lifecycle_script: 'other' }, { npm_config_package: '@hearsay-tools/squawk@^0' },
    { npm_config_package: '@hearsay-tools/squawk@latest' }, { npm_config_package: 'alias' }, { npm_config_registry: 'https://other.invalid' },
    { INIT_CWD: '/' }, { npm_config_npx_cache: '/elsewhere' }, { SHELL: 'fish' }, { SHELL: 'pwsh' }, { SHELL: 'cmd.exe' }, { INVOCATION_ID: 'service' }]) {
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

it.each(['bare', 'latest', 'nightly', 'dev'] as const)('uses the same verified %s launch in both notices', async kind => {
  const { facts, version } = await fixture(kind);
  const lines: string[] = [];
  const source = { launch: captureUpdateLaunch(facts), dev: false, log: (line: string) => lines.push(line),
    target: () => ({ version, machine: 'studio', listener: '127.0.0.1:4322' }) };
  await announceStable(source, '2.0.0');
  const review = createUpdateReview({ ...source, access: () => 'local', resolve: async () => ({ version: '2.0.0', commit: 'main', integrity: 'same' }) });
  const session = await review({ action: 'inspect' });
  if (session?.state !== 'inspected') throw new Error('No inspection');
  const result = await review({ action: 'review', id: session.id });
  if (process.platform === 'win32') {
    expect(result).toMatchObject({ state: 'held' });
    expect(lines[0]).not.toContain('npx -p');
    return;
  }
  if (result?.state !== 'ready') throw new Error('No command');
  expect(result.message).toContain(`studio (127.0.0.1:4322). Running ${version}`);
  expect(result.message).toContain(`Run manually in ${facts.cwd} `);
  expect(result.command).toBe("npx -p @hearsay-tools/squawk@2.0.0 hsq serve --repo 'operator'\\''s repo' --no-open -p 0 --bind-host 127.0.0.1");
  expect(lines).toEqual([`${result.message}\n${result.command}`]);
});
