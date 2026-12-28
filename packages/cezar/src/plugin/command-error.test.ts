// real-clock: trust records hold a fixed ISO time from context.now; no check compares them with the clock.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Home } from '../home/home.ts';
import { storeRoot } from '../home/store.testkit.ts';
import type { PluginsCommandOptions } from './cli.ts';
import { PLUGIN_ERROR_CODES, type PluginErrorCode } from './command-error.ts';
import { installPlugin, pluginsLockPath } from './installer.ts';
import { context, installFixtures, manifestOf, releasePath, terminal, work, writePlugin } from './installer.testkit.ts';
import { pluginLeasesDir } from './trust-store.ts';

installFixtures();

/** From the module graph of the running test, which installFixtures resets: the CLI loads the installer late. */
const runPluginsCommand = async (...args: Parameters<typeof import('./cli.ts').runPluginsCommand>) => (await import('./cli.ts')).runPluginsCommand(...args);

const OTHER_DIGEST = `sha256:${'0'.repeat(64)}`;

interface Failure {
  readonly argv: string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly context?: PluginsCommandOptions['context'];
  readonly home?: Home;
  /** `update <id>` reports the failure in its result. Every other failure is one error object. */
  readonly inResult?: true;
}

/** A failure of each code, from a home where `greeter` is installed from `<work>/greeter`. */
const failures: Readonly<Record<PluginErrorCode, (home: Home) => Failure>> = {
  usage: () => ({ argv: ['install'] }),
  'task-context': () => ({ argv: ['install', './new', '--yes'], env: { HSQ_TASK_ID: 'task-42' } }),
  'legacy-home': () => ({ argv: ['install', './new', '--yes'], home: Home.sandbox(storeRoot(), { layout: 'legacy' }) }),
  'source-invalid': () => ({ argv: ['install', 'new.tgz', '--yes'] }),
  'fetch-failed': () => ({ argv: ['install', './missing', '--yes'] }),
  'package-refused': () => { writeFileSync(join(work, 'new', 'package.json'), '{}'); return { argv: ['install', './new', '--yes'] }; },
  'engine-mismatch': () => ({ argv: ['inspect', './new'], context: { squawkVersion: '0.18.0' } }),
  'id-required': () => { writePlugin(join(work, 'new'), { name: '@fixture/9new' }); return { argv: ['install', './new', '--yes'] }; },
  'id-taken': () => ({ argv: ['install', './new', '--yes', '--name', 'greeter'] }),
  'not-installed': () => ({ argv: ['update', 'nothing', '--yes'] }),
  'digest-mismatch': () => ({ argv: ['install', './new', '--yes', '--expect-digest', OTHER_DIGEST] }),
  'trust-required': () => ({ argv: ['install', './new'] }),
  declined: () => ({ argv: ['install', './new'], context: { io: terminal({ isTTY: true, answer: async () => false }) } }),
  locked: home => { writeFileSync(pluginsLockPath(home), JSON.stringify({ pid: process.pid })); return { argv: ['remove', 'greeter'] }; },
  'manifest-invalid': home => { Home.seedBytes(home, home.pluginsManifest, Buffer.from('{')); return { argv: ['remove', 'greeter'] }; },
  'release-in-use': home => {
    const { releaseDir } = manifestOf(home).greeter!;
    writeFileSync(join(releasePath(home, { id: 'greeter', releaseDir }), 'index.mjs'), 'changed');
    mkdirSync(pluginLeasesDir(home), { recursive: true });
    writeFileSync(join(pluginLeasesDir(home), `${process.pid}-0b0e3a52-5a3b-4a8e-9a43-2f7e0e3d6a11.json`), JSON.stringify({ pid: process.pid, pluginId: 'greeter', releaseDir }));
    return { argv: ['update', 'greeter', '--yes'], inResult: true };
  },
  failed: () => ({ argv: ['install', './new', '--yes'], context: { onStep: () => { throw new Error('the disk is full'); } } }),
};

/** Run one command line in a home where `greeter` is installed and `<work>/new` can be. */
async function run(code: PluginErrorCode, flags: string[]) {
  const root = storeRoot();
  const home = Home.sandbox(root);
  await installPlugin(writePlugin(join(work, 'greeter')), { yes: true }, context(home));
  writePlugin(join(work, 'new'), { name: 'new' });
  const failure = failures[code](home);
  const io = terminal();
  const { home: _home, ...defaults } = context(home, { io, ...failure.context });
  const { lines } = defaults.io;
  const error = vi.fn((line: string) => { lines.err.push(line); });
  const exit = await runPluginsCommand([...failure.argv, ...flags], failure.env ?? {}, { log: vi.fn(), error } as unknown as Console, { home: () => failure.home ?? home, context: defaults });
  return { exit, lines, inResult: failure.inResult === true, root: failure.home?.root ?? root };
}

describe('the error codes of the plugin commands', () => {
  it.each(PLUGIN_ERROR_CODES)('%s: text mode reports the same failure and exit code as --json', async code => {
    const { exit, lines, inResult, root } = await run(code, ['--json']);
    expect(exit).toBe(code === 'trust-required' ? 2 : 1);
    expect(lines.out).toHaveLength(1);
    const printed = JSON.parse(lines.out[0]!) as unknown;
    if (inResult) {
      expect(printed).toEqual([{ id: 'greeter', outcome: 'failed', code, exitCode: 1, error: expect.stringMatching(/./) }]);
    } else {
      expect(printed).toEqual({ error: { code, message: expect.stringMatching(/./) } });
      expect(lines.err.at(-1)!.startsWith((printed as { error: { message: string } }).error.message)).toBe(true);
    }
    const text = await run(code, []);
    expect(text.exit).toBe(exit);
    expect(text.lines.out).toEqual([]);
    // Each run has its own home. Only the temporary directory may differ.
    const inTextHome = (line: string) => line.replaceAll(root, text.root);
    if (inResult) {
      const [{ error }] = printed as [{ error: string }];
      expect(text.lines.err.at(-1)).toBe(`Plugin "greeter" was not updated: ${inTextHome(error)}`);
    } else {
      expect(text.lines.err).toEqual(lines.err.map(inTextHome));
    }
  });

  it('reports a failed `update <id> --expect-digest` in the result, with its code', async () => {
    const home = Home.sandbox(storeRoot());
    await installPlugin(writePlugin(join(work, 'greeter')), { yes: true }, context(home));
    const io = terminal();
    const exit = await runPluginsCommand(['update', 'greeter', '--yes', '--expect-digest', OTHER_DIGEST, '--json'], {}, console, { home: () => home, context: { ...context(home), io } });
    expect(exit).toBe(1);
    expect(JSON.parse(io.lines.out[0]!)).toEqual([{ id: 'greeter', outcome: 'failed', code: 'digest-mismatch', exitCode: 1, error: expect.stringContaining(OTHER_DIGEST) }]);
  });

  it('reports an unknown listing argument, and a home that does not open, which still ends the command', async () => {
    const io = terminal();
    const out = { log: vi.fn(), error: vi.fn() } as unknown as Console;
    expect(await runPluginsCommand(['--json', '--yaml'], {}, out, { context: { io } })).toBe(1);
    const home = () => { throw new Error('the home is locked'); };
    await expect(runPluginsCommand(['remove', 'greeter', '--json'], {}, out, { home, context: { io } })).rejects.toThrow('the home is locked');
    expect(io.lines.out.map(line => JSON.parse(line) as unknown)).toEqual([
      { error: { code: 'usage', message: 'unknown argument: --yaml' } },
      { error: { code: 'failed', message: 'the home is locked' } },
    ]);
  });
});
