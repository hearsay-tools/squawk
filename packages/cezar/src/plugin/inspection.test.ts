// real-clock: trust records hold a fixed ISO time from context.now; no check compares them with the clock.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Home } from '../home/home.ts';
import { childEnv, storeRoot } from '../home/store.testkit.ts';
import type { PluginErrorCode } from './command-error.ts';
import { inspectSource, inspectUpdate } from './inspection.ts';
import { installPlugin, pluginsLockPath, updatePlugins, type PluginCommandContext } from './installer.ts';
import {
  context, git, gitEnv, gitRepository, homeSnapshot, installFixtures, manifestOf, markerPackage, packFolder, releasePath, sourceForms, terminal, work, writePlugin,
} from './installer.testkit.ts';
import type { CommandRunner } from './sources.ts';

installFixtures();

/** The system temporary folder of the running test, where `inspect` stages. */
let temp: string;
beforeEach(() => {
  temp = join(work, 'tmp');
  mkdirSync(temp);
  vi.stubEnv('TMPDIR', temp);
  vi.stubEnv('TEMP', temp);
});
afterEach(() => { vi.unstubAllEnvs(); });
const inspectStages = () => readdirSync(temp).filter(name => name.startsWith('hsq-plugin-inspect-'));

const noFetch: CommandRunner = async command => { throw new Error(`unexpected ${command}`); };

/** A home with one installed plugin, `other`, so that a snapshot covers plugins.json and a release. */
async function usedHome(): Promise<Home> {
  const home = Home.sandbox(storeRoot());
  await installPlugin(writePlugin(join(work, 'other'), { name: 'other' }), { yes: true }, context(home));
  return home;
}

/** Run `inspect` and prove that it left the home byte-identical and no stage behind. */
async function withoutTrace<T>(home: Home, inspect: () => Promise<T>): Promise<T> {
  const before = homeSnapshot(home);
  expect(before.map(({ path }) => path)).toContain('data/plugins');
  try {
    return await inspect();
  } finally {
    expect(homeSnapshot(home)).toEqual(before);
    expect(inspectStages()).toEqual([]);
  }
}

describe('hsq plugins inspect <source>', () => {
  it.each(sourceForms)('shows what install would record from $label, and changes nothing', async form => {
    const home = await usedHome();
    const source = form.source(home);
    const ctx = context(home, { ...(form.run ? { run: form.run } : {}), onStep: step => {
      expect(step).toBe('staged');
      expect(inspectStages()).toHaveLength(1);
    } });
    const inspection = await withoutTrace(home, () => inspectSource(source, {}, ctx));
    expect(inspection).toEqual({
      id: 'greeter', packageName: '@fixture/greeter', version: '1.0.0', squawkEngine: '^0.19.0', entry: 'index.mjs',
      source: form.expected(source), digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    });
    expect(ctx.io.asked).toEqual([]);
    await installPlugin(source, { yes: true, expectDigest: inspection.digest }, context(home, form.run ? { run: form.run } : {}));
    expect(manifestOf(home).greeter).toMatchObject({ digest: inspection.digest, source: inspection.source });
  }, 60_000);

  it('takes another id with --name', async () => {
    const home = await usedHome();
    const folder = writePlugin(join(work, 'greeter'), { name: '@fixture/other' });
    await expect(inspectSource(folder, {}, context(home))).rejects.toMatchObject({ code: 'id-taken' });
    expect(await withoutTrace(home, () => inspectSource(folder, { name: 'another' }, context(home)))).toMatchObject({ id: 'another', packageName: '@fixture/other' });
  });

  interface Refusal { label: string; code: PluginErrorCode; source: (home: Home) => string; name?: string; message: RegExp }
  const greeter = (options: Parameters<typeof writePlugin>[1] = {}) => writePlugin(join(work, 'greeter'), options);
  const refusals: Refusal[] = [
    { label: 'a bad --name', code: 'usage', source: () => greeter(), name: 'Bad Id', message: /is not a plugin id/ },
    { label: 'a bare archive name', code: 'source-invalid', source: () => 'notes.tgz', message: /such as \.\/notes\.tgz$/ },
    { label: 'a missing folder', code: 'fetch-failed', source: () => './missing', message: /does not exist/ },
    // git:// and not http://: curl puts the measured connect time in its error, so two runs can differ.
    { label: 'a git server that does not answer', code: 'fetch-failed', source: () => 'git://127.0.0.1:1/org/repo', message: /^git .* failed: / },
    { label: 'a folder that holds the plugin store', code: 'fetch-failed', source: home => home.data, message: /contains the Squawk plugin store/ },
    { label: 'an archive with a link', code: 'package-refused', source: () => { const folder = greeter(); symlinkSync('index.mjs', join(folder, 'alias.mjs')); return packFolder(folder, join(work, 'greeter.tgz')); }, message: /holds the link/ },
    { label: 'a package that lists Squawk as a dependency', code: 'package-refused', source: () => greeter({ packageJson: { dependencies: { '@hearsay-tools/squawk': '*' } } }), message: /dependencies lists @hearsay-tools\/squawk/ },
    { label: 'dependencies without node_modules/', code: 'package-refused', source: () => greeter({ packageJson: { dependencies: { tool: '^1.0.0' } } }), message: /ships no node_modules\// },
    { label: 'another Squawk version', code: 'engine-mismatch', source: () => greeter({ engines: '^0.18.0' }), message: /requires Squawk \^0\.18\.0/ },
    { label: 'a package name that gives no id', code: 'id-required', source: () => greeter({ name: '@fixture/9greeter' }), message: /gives no valid plugin id/ },
    { label: 'the id of a bundled plugin', code: 'id-taken', source: () => greeter(), name: 'reports', message: /is the id of a bundled plugin/ },
    { label: 'the id of an installed plugin', code: 'id-taken', source: () => greeter(), name: 'other', message: /is already installed/ },
    { label: 'the id of a manual plugin folder', code: 'id-taken', source: home => { mkdirSync(join(home.plugins, 'greeter'), { recursive: true }); return greeter(); }, message: /is a manual plugin folder/ },
  ];

  it.skipIf(process.platform === 'win32').each(refusals)('refuses $label as install does ($code), and changes nothing', async ({ code, source, name, message }) => {
    const home = await usedHome();
    const text = source(home);
    const options = name === undefined ? {} : { name };
    const error = await withoutTrace(home, () => inspectSource(text, options, context(home))).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code, exitCode: 1, message: expect.stringMatching(message) });
    const refused = await installPlugin(text, { ...options, yes: true }, context(home)).catch((caught: unknown) => caught);
    expect(refused).toMatchObject({ code, message: (error as Error).message });
  });

  it.skipIf(process.platform === 'win32')('refuses a folder that holds the plugin store also when a link leads to the home', async () => {
    const root = storeRoot();
    const home = Home.sandbox(root);
    await installPlugin(writePlugin(join(work, 'other'), { name: 'other' }), { yes: true }, context(home));
    symlinkSync(root, join(work, 'linked'));
    const linked = Home.sandbox(join(work, 'linked'));
    await expect(withoutTrace(home, () => inspectSource(home.data, {}, context(linked))))
      .rejects.toMatchObject({ code: 'fetch-failed', message: expect.stringMatching(/contains the Squawk plugin store/) });
  });

  it('refuses a damaged plugins.json and a legacy home before it fetches', async () => {
    const damaged = await usedHome();
    Home.seedBytes(damaged, damaged.pluginsManifest, Buffer.from('{'));
    const ctx = context(damaged, { run: noFetch });
    await expect(withoutTrace(damaged, () => inspectSource('@fixture/greeter', {}, ctx))).rejects.toMatchObject({ code: 'manifest-invalid' });
    await expect(withoutTrace(damaged, () => inspectUpdate('other', ctx))).rejects.toMatchObject({ code: 'manifest-invalid' });
    const legacy = Home.sandbox(storeRoot(), { layout: 'legacy' });
    await expect(inspectSource('@fixture/greeter', {}, context(legacy, { run: noFetch }))).rejects.toMatchObject({ code: 'legacy-home' });
    await expect(inspectUpdate('other', context(legacy, { run: noFetch }))).rejects.toMatchObject({ code: 'legacy-home' });
  });

  it('sees an id that another command took during the fetch', async () => {
    const home = await usedHome();
    const folder = writePlugin(join(work, 'greeter'));
    const ctx = context(home, { onStep: async () => { await installPlugin(folder, { yes: true }, context(home)); } });
    await expect(inspectSource(folder, {}, ctx)).rejects.toMatchObject({ code: 'id-taken' });
  });
});

describe('hsq plugins inspect --update <id>', () => {
  it.each(sourceForms)('fetches $label again from its recorded source and says that nothing changed', async form => {
    const home = await usedHome();
    const source = form.source(home);
    const run = form.run ? { run: form.run } : {};
    await installPlugin(source, { yes: true }, context(home, run));
    const { digest } = manifestOf(home).greeter!;
    expect(await withoutTrace(home, () => inspectUpdate('greeter', context(home, run)))).toEqual({
      id: 'greeter', packageName: '@fixture/greeter', version: '1.0.0', squawkEngine: '^0.19.0', entry: 'index.mjs',
      source: form.expected(source), digest, previous: { version: '1.0.0', digest }, unchanged: true,
    });
  }, 60_000);

  async function installed() {
    const home = Home.sandbox(storeRoot());
    const folder = writePlugin(join(work, 'greeter'));
    await installPlugin(folder, { yes: true }, context(home));
    return { home, folder, entry: manifestOf(home).greeter! };
  }

  it('shows the new version beside the installed one, and its digest admits the update', async () => {
    const { home, folder, entry } = await installed();
    writePlugin(folder, { version: '2.0.0' });
    const inspection = await withoutTrace(home, () => inspectUpdate('greeter', context(home)));
    expect(inspection).toMatchObject({ version: '2.0.0', previous: { version: '1.0.0', digest: entry.digest }, unchanged: false });
    expect(inspection.digest).not.toBe(entry.digest);
    expect(await updatePlugins('greeter', { yes: true, expectDigest: inspection.digest }, context(home))).toMatchObject([{ outcome: 'updated', to: { digest: inspection.digest } }]);
  });

  it.each<[string, (home: Home) => void]>([
    ['the release is missing', home => rmSync(releasePath(home, manifestOf(home).greeter!), { recursive: true })],
    ['the release was modified', home => writeFileSync(join(releasePath(home, manifestOf(home).greeter!), 'index.mjs'), 'changed')],
    ['the entry has no trust record', home => {
      const { digest: _digest, trustedAt: _trustedAt, ...entry } = manifestOf(home).greeter!;
      Home.seed(home, home.pluginsManifest, { schemaVersion: 1, plugins: { greeter: entry } });
    }],
  ])('is not unchanged when the source is the same but %s, as update then asks again', async (label, damage) => {
    const { home, entry } = await installed();
    damage(home);
    expect(await withoutTrace(home, () => inspectUpdate('greeter', context(home)))).toEqual(expect.objectContaining({
      digest: entry.digest, unchanged: false,
      previous: label.endsWith('trust record') ? { version: '1.0.0' } : { version: '1.0.0', digest: entry.digest },
    }));
    expect(await updatePlugins('greeter', {}, context(home))).toMatchObject([{ outcome: 'failed', code: 'trust-required' }]);
  });

  it('refuses an id that is not installed, and a source that now holds another package', async () => {
    const { home, folder } = await installed();
    for (const id of ['nothing', 'reports', 'constructor']) {
      await expect(withoutTrace(home, () => inspectUpdate(id, context(home, { run: noFetch })))).rejects.toMatchObject({ code: 'not-installed' });
    }
    writePlugin(folder, { name: '@fixture/stranger' });
    await expect(withoutTrace(home, () => inspectUpdate('greeter', context(home)))).rejects.toMatchObject({ code: 'package-refused', message: expect.stringContaining('now holds package @fixture/stranger') });
  });
});

describe('hsq plugins inspect: independent of other commands and of the package', () => {
  it('finishes while another process holds the plugin lock', async () => {
    const home = await usedHome();
    const owner = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
    try {
      writeFileSync(pluginsLockPath(home), JSON.stringify({ pid: owner.pid }));
      const folder = writePlugin(join(work, 'greeter'));
      await expect(installPlugin(folder, { yes: true }, context(home, { lockTimeoutMs: 100 }))).rejects.toMatchObject({ code: 'locked' });
      expect(await withoutTrace(home, () => inspectSource(folder, {}, context(home)))).toMatchObject({ id: 'greeter' });
      expect(await withoutTrace(home, () => inspectUpdate('other', context(home)))).toMatchObject({ id: 'other', unchanged: true });
    } finally {
      const exited = once(owner, 'exit');
      owner.stdin!.end();
      await exited;
    }
  });

  it.skipIf(process.platform === 'win32')('runs no entry module, package script or git hook of the package', async () => {
    const home = await usedHome();
    const { markers, source, env } = markerPackage();
    const staged = vi.fn();
    expect(await withoutTrace(home, () => inspectSource(source, {}, context(home, { env, onStep: staged })))).toMatchObject({ id: 'marked' });
    expect(staged).toHaveBeenCalledOnce();
    expect(readdirSync(markers)).toEqual([]);
    // The entry module does leave its mark when something imports it.
    await import(join(work, 'marked', 'index.mjs'));
    expect(readdirSync(markers)).toEqual(['entry-module']);
  }, 60_000);

  it.skipIf(process.platform === 'win32').each<{ program: string; signal: NodeJS.Signals; source: (url: string) => string }>([
    { program: 'git', signal: 'SIGINT', source: url => `git+${url}/org/repo` },
    { program: 'git', signal: 'SIGTERM', source: url => `git+${url}/org/repo` },
    { program: 'git', signal: 'SIGHUP', source: url => `git+${url}/org/repo` },
    { program: 'npm', signal: 'SIGTERM', source: () => '@fixture/greeter' },
  ])('$signal to it alone during a $program fetch ends the download, then its stage, then itself by that signal', async ({ signal, source }) => {
    const home = await usedHome();
    const disconnected: Promise<unknown>[] = [];
    // It accepts every request and never answers, so the fetch runs until something stops it.
    const server = createServer(() => undefined).on('connection', socket => { disconnected.push(once(socket, 'close')); });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const module = (path: string) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)));
    const roots = { config: home.config, state: home.state, data: home.data, runtime: home.runtime, cache: home.cache };
    const code = `const { inspectSource } = await import(${module('./inspection.ts')});
const { kindHomePaths } = await import(${module('../home/home.ts')});
const home = kindHomePaths(${JSON.stringify(roots)}, 'split', process.platform);
const io = { out() {}, err() {}, isTTY: false, confirm: async () => false };
const env = ${JSON.stringify(gitEnv({ npm_config_offline: 'false', npm_config_registry: url }))};
await inspectSource(${JSON.stringify(source(url))}, {}, { home, io, cwd: process.cwd(), env, squawkVersion: '0.19.0', bundledIds: () => [] });`;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd: fileURLToPath(new URL('../..', import.meta.url)), env: childEnv({ TMPDIR: temp }), stdio: 'ignore',
    });
    onTestFinished(() => {
      child.kill('SIGKILL');
      server.closeAllConnections();
      server.close();
    });
    const exited = once(child, 'exit');
    await Promise.race([once(server, 'request'), exited]);
    expect(inspectStages()).toHaveLength(1);
    child.kill(signal);
    expect(await exited).toEqual([null, signal]);
    expect(inspectStages()).toEqual([]);
    expect(disconnected.length).toBeGreaterThan(0);
    await Promise.all(disconnected);
  }, 60_000);
});

describe('--expect-digest', () => {
  /** A git branch that install and inspect name, and a way to move it. */
  function branch() {
    const folder = writePlugin(join(work, 'greeter'));
    const url = gitRepository(folder);
    return {
      source: `git+${url}#main`,
      move: (options: Parameters<typeof writePlugin>[1]) => {
        const next = writePlugin(join(work, 'next'), options);
        for (const file of ['package.json', 'index.mjs']) writeFileSync(join(folder, file), readFileSync(join(next, file)));
        git(folder, 'commit', '-qam', 'next');
      },
    };
  }

  const releases = (home: Home) => ({ manifest: readFileSync(home.pluginsManifest, 'utf8'), files: homeSnapshot(home).filter(({ path }) => /\/releases(?:\/|$)/.test(String(path))) });

  it.each([
    ['a new version', { version: '2.0.0' }],
    ['a version for another Squawk', { version: '2.0.0', engines: '^0.18.0' }],
    ['another package', { name: '@fixture/stranger' }],
  ])('refuses the install and the update when the branch moved to %s after the review: plugins.json and the releases stay, and nobody is asked', async (_label, moved) => {
    const home = await usedHome();
    const { source, move } = branch();
    const reviewed = await inspectSource(source, {}, context(home));
    await installPlugin(source, { yes: true, name: 'installed' }, context(home));
    const before = releases(home);
    expect(before.files.length).toBeGreaterThan(2);
    move(moved);
    const asking = (): PluginCommandContext & { io: ReturnType<typeof terminal> } => context(home, { io: terminal({ isTTY: true, answer: async () => true }) });
    for (const yes of [true, false]) {
      const ctx = asking();
      const refusal = { code: 'digest-mismatch', exitCode: 1 };
      await expect(installPlugin(source, { yes, expectDigest: reviewed.digest }, ctx)).rejects.toMatchObject({ ...refusal, message: expect.stringContaining(reviewed.digest) });
      expect(await updatePlugins('installed', { yes, expectDigest: reviewed.digest }, ctx)).toEqual([{ id: 'installed', outcome: 'failed', ...refusal, error: expect.stringContaining(reviewed.digest) }]);
      expect(ctx.io.asked).toEqual([]);
      expect(ctx.io.lines.err).toEqual([]);
    }
    expect(releases(home)).toEqual(before);
    expect(readdirSync(home.installedPlugins).filter(name => name.startsWith('.stage-'))).toEqual([]);
  }, 60_000);

  it('does not replace --yes: the reviewed package still needs the trust answer', async () => {
    const home = Home.sandbox(storeRoot());
    const folder = writePlugin(join(work, 'greeter'));
    const { digest: expectDigest } = await inspectSource(folder, {}, context(home, { env: gitEnv() }));
    await expect(installPlugin(folder, { expectDigest }, context(home))).rejects.toMatchObject({ code: 'trust-required', exitCode: 2 });
    const asked = context(home, { io: terminal({ isTTY: true, answer: async () => true }) });
    await installPlugin(folder, { expectDigest }, asked);
    expect(asked.io.asked).toEqual(['Trust and install plugin "greeter"? [y/N] ']);
    expect(await updatePlugins('greeter', { expectDigest }, context(home))).toMatchObject([{ outcome: 'unchanged' }]);
  });
});
