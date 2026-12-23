import { join, relative, sep } from 'node:path';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import * as kit from '@hearsay-tools/squawk/plugin/cli';
import { repoRoot } from '../lint/source-rule.ts';
import { EXIT } from '../task-cli/cli.ts';
import { TaskCliError } from '../task-cli/http.ts';

const srcRoot = join(repoRoot, 'packages/cezar/src');

/** Every source file `entry` loads, relative to `src/` and with `/` on every platform, and every package it imports. */
async function graph(entry: string) {
  const { metafile } = await build({
    entryPoints: [join(srcRoot, entry)], absWorkingDir: srcRoot, bundle: true, write: false, metafile: true,
    platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent',
  });
  const files = Object.keys(metafile.inputs);
  const packages = Object.values(metafile.inputs).flatMap(input => input.imports.filter(item => item.external).map(item => item.path));
  return { files: files.map(file => relative(srcRoot, join(srcRoot, file)).split(sep).join('/')), packages: [...new Set(packages)] };
}
const httpServers = /^(?:node:https?|hono|@hono\/.*)$/;

it('exports the address, request and error rules of `hsq task`, and no more', () => {
  expect(Object.keys(kit).sort()).toEqual([
    'EXIT', 'TaskCliError', 'hasTaskSessionCredential', 'invalidResponse', 'refuse', 'request', 'resolveCockpit',
    'resolveSessionCockpit', 'resolveTaskId', 'workerParent',
  ]);
  expect(kit.EXIT).toBe(EXIT);
  expect(kit.TaskCliError).toBe(TaskCliError);
});

it('loads no HTTP server and no run store', async () => {
  const { files, packages } = await graph('plugin/cli-kit.ts');
  expect(files).toContain('task-cli/http.ts');
  expect(files.filter(file => /^(?:runs|server)\//.test(file))).toEqual([]);
  expect(packages.filter(name => httpServers.test(name) || name === 'node:sqlite')).toEqual([]);
});

it('keeps Hono out of the main plugin entry', async () => {
  const { packages } = await graph('plugin/index.ts');
  expect(packages.filter(name => httpServers.test(name))).toEqual([]);
});
