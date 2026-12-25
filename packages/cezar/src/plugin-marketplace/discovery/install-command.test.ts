import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { Home } from '../../home/home.ts';
import { cleanStoreRoots, storeRoot } from '../../home/store.testkit.ts';
import { runPluginsCommand } from '../../plugin/cli.ts';
import { npmInvocation, type CommandRunner } from '../../plugin/sources.ts';
import { PluginDiscovery } from './discovery.ts';
import { pluginManifest, RegistryFixture } from './registry-fixture.testkit.ts';

/**
 * The command line accepts each listed command without a change (spec 2026-12-25-plugin-marketplace
 * § Discovery): each one runs through its parser, its id rule and an install that fetches nothing.
 */

const COMMIT = 'a'.repeat(40);
let work: string;
let registries: RegistryFixture;
let discovery: PluginDiscovery;

beforeEach(async () => {
  work = mkdtempSync(join(tmpdir(), 'hsq-install-command-'));
  registries = await new RegistryFixture().start();
  discovery = new PluginDiscovery({ home: { cache: join(work, 'cache') }, version: '0.19.0', endpoints: registries.endpoints });
});
afterEach(async () => {
  discovery.close();
  await registries.stop();
  cleanStoreRoots();
  rmSync(work, { recursive: true, force: true });
});

function writePackage(folder: string, name: string): void {
  mkdirSync(join(folder, 'dist'), { recursive: true });
  writeFileSync(join(folder, 'package.json'), pluginManifest(name));
  writeFileSync(join(folder, 'dist/index.js'), 'export default function setup() {}\n');
}

/** Stands in for npm and git: delivers the package `name`, and records what the command fetched. */
function fetches(name: string, fetched: string[]): CommandRunner {
  return async (command, args) => {
    if (command === 'git') {
      if (args.includes('fetch')) fetched.push(args.at(-2)!);
      if (args.includes('checkout')) writePackage(args[args.indexOf('-C') + 1]!, name);
      return { stdout: args.includes('rev-parse') ? COMMIT : '' };
    }
    const pack = args.slice(npmInvocation([]).args.length);
    fetched.push(pack[1]!);
    writePackage(join(work, 'package'), name);
    const packed = spawnSync('tar', ['-czf', join(pack[pack.indexOf('--pack-destination') + 1]!, 'packed.tgz'), '-C', work, 'package']);
    if (packed.status !== 0) throw new Error(String(packed.stderr));
    return { stdout: JSON.stringify([{ filename: 'packed.tgz', name }]) };
  };
}

const LONG = `squawk-plugin-${'x'.repeat(80)}`;

it.each([
  ['a package', 'notes', '', 'notes'],
  ['a scoped package', '@hearsay-tools/squawk-plugin-webhooks', '', 'squawk-plugin-webhooks'],
  ['a name with an archive suffix inside', 'notes.tgz-reader', '', 'notes.tgz-reader'],
  ['a name that starts with a digit', '9lives', ' --name plugin-9lives', 'plugin-9lives'],
  ['a scoped name that starts with a digit', '@ann/9lives', ' --name plugin-9lives', 'plugin-9lives'],
  ['a scoped name that starts with a sign', '@ann/-x', ' --name plugin--x', 'plugin--x'],
  ['a name with a tilde', 'a~b', ' --name a-b', 'a-b'],
  ['a name over 80 characters', LONG, ` --name ${LONG.slice(0, 80)}`, LONG.slice(0, 80)],
  ['a long name that starts with a digit', `9${LONG}`, ` --name plugin-9${LONG.slice(0, 72)}`, `plugin-9${LONG.slice(0, 72)}`],
])('%s: the listed npm and GitHub commands install', async (_kind, name, option, id) => {
  registries.packages = [{ name }];
  registries.repositories = [{ full_name: 'ann/Repo.tgz', files: { 'package.json': pluginManifest(name), 'dist/index.js': '' } }];
  const { entries } = await discovery.browse('', false);
  const github = 'https://github.com/ann/Repo.tgz';
  expect(entries.map(entry => entry.installCommand)).toEqual([`hsq plugins install ${name}${option}`, `hsq plugins install ${github}${option}`]);

  for (const { installCommand, installSource } of entries) {
    const [, , ...argv] = installCommand!.split(' ');
    const printed: string[] = [];
    const fetched: string[] = [];
    const print = (line: string) => { printed.push(line); };
    const home = Home.sandbox(storeRoot());
    const exitCode = await runPluginsCommand([...argv, '--yes', '--json'], {}, console, {
      home: () => home,
      context: {
        cwd: work, squawkVersion: '0.19.0', bundledIds: () => [], run: fetches(name, fetched),
        io: { out: print, err: print, isTTY: false, confirm: async () => false },
      },
    });
    expect(printed.join('\n')).toContain(`"id": "${id}"`);
    expect(exitCode).toBe(0);
    expect(fetched).toEqual([installSource]);
  }
});

it.each([
  ['another Squawk version', { squawk: '>=9.0.0' }],
  ['no Squawk version', {}],
  ['a range that is not valid', { squawk: 'soon' }],
])('a plugin that names %s is listed with no command', async (_kind, engines) => {
  registries.packages = [{ name: 'notes', manifest: { engines } }];
  registries.repositories = [{ full_name: 'ann/tools', files: { 'package.json': pluginManifest('tools', { engines }), 'dist/index.js': '' } }];
  expect((await discovery.browse('', false)).entries).toMatchObject([
    { format: 'npm', compatible: false, installSource: null, installCommand: null },
    { format: 'prebuilt', compatible: false, installSource: null, installCommand: null },
  ]);
});
