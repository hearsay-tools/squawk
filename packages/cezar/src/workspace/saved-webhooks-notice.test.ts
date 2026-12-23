import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { savedWebhooksNotice, WEBHOOKS_PLUGIN_PACKAGE } from '@open-mercato/cezar-contract/saved-webhooks-notice';
import type { CliCommandDefinition } from '../core/cli-registry.ts';
import { Home } from '../home/home.ts';
import { terminalWebhooksNotice } from './saved-webhooks-notice.ts';

// real-clock: nothing compares the install time of an entry with now.
let dir: string;
let home: Home;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'saved-webhooks-notice-'));
  home = Home.sandbox(dir);
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const save = (...projects: object[]) => write(home.workspaceConfig, JSON.stringify({
  version: 1, projects: projects.map((keys, index) => ({ id: `p${index}`, root: `/work/p${index}`, ...keys })),
}));
const install = (id: string, packageName: string) => write(home.pluginsManifest, JSON.stringify({
  schemaVersion: 1,
  plugins: { [id]: {
    id, packageName, version: '1.0.0', entry: 'dist/index.js', squawkEngine: '>=0.19.0', source: { kind: 'folder', spec: '/plugin' },
    releaseDir: 'releases/abababababababab', installedAt: '2026-12-23T00:00:00.000Z',
  } },
}));
const LIST = { webhooks: [{ id: 'a', name: 'Ops', url: 'https://ops.example/hook', token: 'secret' }] };
const SINGLE = { webhook: { url: 'https://single.example/hook', token: 'secret' } };

it('gives the exact text, with the number of projects that hold a list or the old single key', async () => {
  save(LIST, {}, SINGLE);
  expect(await terminalWebhooksNotice(home)).toBe('Webhooks is now a plugin. 2 projects have saved webhooks, and Squawk sends nothing to them. '
    + 'On the host, run `hsq plugins install @hearsay-tools/squawk-plugin-webhooks`, then restart Squawk.');
  save(LIST);
  expect(await terminalWebhooksNotice(home)).toContain('1 project has saved webhooks, and Squawk sends nothing to it.');
});

it.each([
  ['a good webhook beside damaged ones', { webhooks: [null, 'x', { name: 'no address' }, ...LIST.webhooks] }, true],
  ['only damaged webhooks', { webhooks: [null, { name: 'no address' }, { url: '' }, { url: 7 }] }, false],
  ['a damaged single key', { webhook: { token: 'secret' } }, false],
  ['a list that is not a list', { webhooks: { url: 'https://ops.example/hook' } }, false],
  ['an empty list', { webhooks: [] }, false],
])('with %s: %j gives a notice = %s', async (_name, keys, shown) => {
  save(keys);
  expect(await terminalWebhooksNotice(home)).toBe(shown ? savedWebhooksNotice(1) : undefined);
});

it('gives none for a fresh home and an unreadable config, and creates neither file', async () => {
  expect(await terminalWebhooksNotice(home)).toBeUndefined();
  expect([home.workspaceConfig, home.pluginsManifest].filter((path) => existsSync(path))).toEqual([]);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  write(home.workspaceConfig, '{ damaged');
  expect(await terminalWebhooksNotice(home)).toBeUndefined();
  vi.restoreAllMocks();
});

it('gives none while the package is installed, also under another name, or while plugins.json cannot tell', async () => {
  save(LIST);
  const saved = readFileSync(home.workspaceConfig, 'utf8');
  install('hooks', WEBHOOKS_PLUGIN_PACKAGE);
  expect(await terminalWebhooksNotice(home)).toBeUndefined();
  write(home.pluginsManifest, '{ damaged');
  expect(await terminalWebhooksNotice(home)).toBeUndefined();
  install('reports', '@example/squawk-plugin-reports');
  expect(await terminalWebhooksNotice(home)).toBe(savedWebhooksNotice(1));
  expect(readFileSync(home.workspaceConfig, 'utf8')).toBe(saved);
});

it('gives none when any plugin gives the command `webhook`', async () => {
  save(LIST);
  vi.resetModules();
  const registry = await import('../core/cli-registry.ts');
  const loaded = await import('./saved-webhooks-notice.ts');
  expect(await loaded.terminalWebhooksNotice(home)).toBe(savedWebhooksNotice(1));
  const command: CliCommandDefinition = {
    name: 'webhook', usage: [], homeMode: 'none', runtimeMode: 'always', parseMode: 'subcommand', load: async () => async () => 0,
  };
  registry.registerCliCommand(command);
  registry.sealCliCommands();
  expect(await loaded.terminalWebhooksNotice(home)).toBeUndefined();
});
