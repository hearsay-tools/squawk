import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  covers, layerImport, layerImportVisitors, layerImports, layerMapFile, layerMapProblems, layerOf,
  readLayerMap, scanLayerImports, type LayerPath,
} from './layer-import.ts';

import { checkRule } from './ast-rule.testkit.ts';

const MAP: LayerPath[] = [
  { layer: 'core', path: 'core/' },
  { layer: 'core', path: 'workflows/' },
  { layer: 'core', path: 'paths.ts' },
  { layer: 'runner', path: 'core/pi-*' },
  { layer: 'runner', path: 'runners/' },
  { layer: 'shell', path: 'server/' },
  { layer: 'feature:workers', path: 'delegation/' },
  { layer: 'feature:skills', path: 'skills*' },
  { layer: 'feature:github', path: 'features/github/' },
];
const file = 'packages/cezar/src/workflows/run/steps.ts';
const scan = (source: string, path = file) => {
  const expected = scanLayerImports(path, source, MAP);
  const findings = checkRule({ ...layerImport, create: report => layerImportVisitors(report, path, MAP) }, path, source);
  expect(findings).toHaveLength(expected.length);
  for (const [index, finding] of findings.entries()) expect(finding.message).toContain(expected[index]!.reason);
  return expected.map(({ target, reason }) => `${target}: ${reason}`);
};

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** A repository root holding `files` and a layer map. */
function tree(files: Record<string, string>, layers: Record<string, string[]>): string {
  const root = mkdtempSync(join(tmpdir(), 'cez-layer-'));
  roots.push(root);
  const all = {
    ...files,
    [layerMapFile]: JSON.stringify({ layers }),
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe('layer-import (hearsay-tools/squawk#3706)', () => {
  it('places a file by its longest matching path', () => {
    expect(layerOf('core/agent-runner.ts', MAP)).toBe('core');
    expect(layerOf('core/pi-runner.ts', MAP)).toBe('runner');
    expect(layerOf('features/github/github.ts', MAP)).toBe('feature:github');
    expect(layerOf('server/app.ts', MAP)).toBe('shell');
    expect(layerOf('git-worktree.ts', MAP)).toBeUndefined();
  });

  it('reads a prefix path inside its own directory only', () => {
    expect(covers('core/pi-*', 'core/pi-rpc-wire.ts')).toBe(true);
    expect(covers('core/pi-*', 'core/pi-x/inner.ts')).toBe(false);
    expect(covers('core/pi-*', 'core/pick.ts')).toBe(false);
    expect(covers('paths.ts', 'paths.ts')).toBe(true);
    expect(covers('paths.ts', 'project-paths.ts')).toBe(false);
  });

  it.each([
    ["import { spawn } from '../../delegation/workers.ts';", 'delegation/workers.ts'],
    ["import type { Worker } from '../../delegation/workers.js';", 'delegation/workers.ts'],
    ["import { type Worker } from '../../delegation/workers.ts';", 'delegation/workers.ts'],
    ["export { spawn } from '../../delegation/workers.ts';", 'delegation/workers.ts'],
    ["export * from '../../delegation/workers.ts';", 'delegation/workers.ts'],
    ["import '../../delegation/side-effect.ts';", 'delegation/side-effect.ts'],
    ["const m = await import('../../delegation/workers.ts');", 'delegation/workers.ts'],
    ["type W = import('../../delegation/workers.ts').Worker;", 'delegation/workers.ts'],
    ["import w = require('../../delegation/workers.ts');", 'delegation/workers.ts'],
    ["import { provision } from '../../skills.ts';", 'skills.ts'],
    ["import { driver } from '../../features/github/github.ts';", 'features/github/github.ts'],
  ])('refuses a core import of a feature: %s', (source, target) => {
    expect(scan(source)).toEqual([`${target}: a core file imports ${layerOf(target, MAP)} (${target})`]);
  });

  it.each(['core/runner-cli.ts', 'core/runner-registry.ts'])('refuses a core import of a runner file, from %s too', (from) => {
    for (const source of ["import { PiRunner } from './pi-runner.ts';", "import type { PiRunner } from './pi-runner.ts';"]) {
      expect(scan(source, `packages/cezar/src/${from}`)).toEqual([
        'core/pi-runner.ts: a core file imports the runner file core/pi-runner.ts; the core builds runners only through core/runner-registry.ts',
      ]);
    }
    expect(scan("import { piRunner } from '../runners/pi/definition.ts';", `packages/cezar/src/${from}`)).toEqual([
      'runners/pi/definition.ts: a core file imports the runner file runners/pi/definition.ts; the core builds runners only through core/runner-registry.ts',
    ]);
  });

  it.each([
    ["import { git } from '../../paths.ts';", file],
    ["import { app } from '../../server/app.ts';", file],
    ["import { parse } from '@babel/parser';", file],
    ["import { x } from './unmapped.ts';", 'packages/cezar/src/git-worktree.ts'],
    ["import { spawn } from '../delegation/workers.ts';", 'packages/cezar/src/server/app.ts'],
    ["import { PiRunner } from './pi-runner.ts';", 'packages/cezar/src/core/pi-wire.ts'],
    ["const name = '../../delegation/workers.ts';", file],
    ["// import { spawn } from '../../delegation/workers.ts';", file],
    ["const m = await import(`../../delegation/${name}.ts`);", file],
  ])('lets %s pass', (source, path) => {
    expect(scan(source, path)).toEqual([]);
  });

  it('reports the first import and every repeat of the same target', () => {
    const source = "import type { A } from '../../delegation/workers.js';\nexport { b } from '../../delegation/workers.ts';\n";
    const finding = 'delegation/workers.ts: a core file imports feature:workers (delegation/workers.ts)';
    expect(scan(source)).toEqual([finding, finding]);
  });

  it('reports each finding on its import line', () => {
    const source = "import { a } from '../../paths.ts';\n\nimport { b } from '../../features/workers/b.ts';\n";
    expect(checkRule(layerImport, file, source).map(({ line }) => line)).toEqual([3]);
  });

  it('resolves a specifier against the importing file', () => {
    expect(layerImports('workflows/run/steps.ts', "import a from '../../core/x.js';\nimport b from './y.ts';\nimport c from '../../../outside.ts';")
      .map(({ target }) => target)).toEqual(['core/x.ts', 'workflows/run/y.ts']);
  });

  it('fails a source file with no layer, an unused path, a repeated path and a bad layer name', () => {
    const root = tree({
      'packages/cezar/src/core/a.ts': '',
      'packages/cezar/src/loose.ts': '',
      'packages/cezar/src/loose.test.ts': '',
      'packages/cezar/src/core/__fixtures__/f.ts': '',
      'packages/cezar/src/types.d.ts': '',
    }, { core: ['core/', 'gone/', 'core/'], misc: ['nothing.ts'] });
    expect(layerMapProblems(root)).toEqual([
      `${layerMapFile}:1 cez/layer-import: gone/ matches no source file; remove it`,
      `${layerMapFile}:1 cez/layer-import: core/ is listed twice; keep it in one layer`,
      `${layerMapFile}:1 cez/layer-import: misc is no layer name; use core, runner, shell, tooling or feature:<name>`,
      `${layerMapFile}:1 cez/layer-import: nothing.ts matches no source file; remove it`,
      `packages/cezar/src/loose.ts:1 cez/layer-import: loose.ts has no layer. Add it to ${layerMapFile} (ADR 0065)`,
    ]);
  });

  it('leaves the file with no layer to oxlint when oxlint ran in the same command', () => {
    const root = tree({ 'packages/cezar/src/core/a.ts': '', 'packages/cezar/src/loose.ts': '' }, { core: ['core/', 'gone/'] });
    expect(layerMapProblems(root, false)).toEqual([`${layerMapFile}:1 cez/layer-import: gone/ matches no source file; remove it`]);
  });

  it('reports a file with no layer in oxlint, at its first line', () => {
    expect(checkRule(layerImport, 'packages/cezar/src/no-layer-probe.ts', 'export const x = 1;\n')).toEqual([
      { line: 1, message: `no-layer-probe.ts has no layer. Add it to ${layerMapFile} (ADR 0065)` },
    ]);
  });

  it('fails two paths of one length that place a file in two layers', () => {
    const root = tree({ 'packages/cezar/src/ab.ts': '' }, { core: ['a*'], 'feature:x': ['ab.t*'], shell: ['ab.ts'] });
    expect(layerMapProblems(root)).toEqual([
      `${layerMapFile}:1 cez/layer-import: ab.t* and ab.ts both place ab.ts; make one path longer`,
    ]);
  });

  it('loads the repository layer map', () => {
    expect(readLayerMap().length).toBeGreaterThan(0);
  });
});

it('places CLI boot composition in shell and passive command metadata in core', () => {
  const map = readLayerMap(fileURLToPath(new URL('./layers.json', import.meta.url)));
  expect(layerOf('built-in-cli-commands.ts', map)).toBe('shell');
  expect(layerOf('core/cli-registry.ts', map)).toBe('core');
});

it('places managed-install and runner-install routes in feature:runner-install and host setup in feature:server-install', () => {
  const map = readLayerMap(fileURLToPath(new URL('./layers.json', import.meta.url)));
  expect(layerOf('managed-install/cli-installation.ts', map)).toBe('feature:runner-install');
  expect(layerOf('managed-install/cli-manifest.ts', map)).toBe('feature:runner-install');
  expect(layerOf('server/runner-install-routes.ts', map)).toBe('feature:runner-install');
  expect(layerOf('server-install/steps.ts', map)).toBe('feature:server-install');
});

it('places the plugin marketplace and its routes in feature:plugin-marketplace', () => {
  const map = readLayerMap(fileURLToPath(new URL('./layers.json', import.meta.url)));
  expect(layerOf('plugin-marketplace/discovery/discovery.ts', map)).toBe('feature:plugin-marketplace');
  expect(layerOf('server/plugin-marketplace-routes.ts', map)).toBe('feature:plugin-marketplace');
  expect(layerOf('plugin/installer.ts', map)).toBe('core');
});
