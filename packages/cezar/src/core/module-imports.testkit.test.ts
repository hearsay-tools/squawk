import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { repoRoot } from '../lint/source-rule.ts';
import {
  builtModuleSource, entryClosures, helperScripts, moduleImports, processEntries, PROCESS_ENTRY_ROOTS, runtimeImports,
  siblingImports, startupCalls, strayProcessEntries, type ModuleLoad,
} from './module-imports.testkit.ts';

const CELLS = /^kit-[a-z]+\.testkit\.ts$/;

/** A file `dir/part.test.ts` with the given source; returns its URL. */
function partFile(source: string): URL {
  const root = mkdtempSync(join(tmpdir(), 'module-imports-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'dir'));
  writeFileSync(join(root, 'dir', 'part.test.ts'), source);
  return pathToFileURL(join(root, 'dir', 'part.test.ts'));
}

describe('runtimeImports', () => {
  it('lists named, side-effect, double-quoted, namespace and default imports', () => {
    const source = [
      `import { a } from './a.ts';`,
      `import './side-effect.ts';`,
      `import b from "./double.ts";`,
      `import * as c from './namespace.ts';`,
    ].join('\n');
    expect(runtimeImports(source)).toEqual(['./a.ts', './side-effect.ts', './double.ts', './namespace.ts']);
  });

  it('lists re-exports and literal dynamic imports', () => {
    const source = [
      `export { a } from './reexport.ts';`,
      `export * from './star.ts';`,
      `const later = () => import('./lazy.ts');`,
    ].join('\n');
    expect(runtimeImports(source)).toEqual(['./reexport.ts', './star.ts', './lazy.ts']);
  });

  it('leaves out type-only imports and exports', () => {
    const source = [
      `import type { A } from './type.ts';`,
      `import { type B } from './inline-type.ts';`,
      `export type { C } from './type-export.ts';`,
      `import { type D, e } from './mixed.ts';`,
      `import type F = require('./type-equals.ts');`,
      `import g = require('./equals.ts');`,
    ].join('\n');
    expect(runtimeImports(source)).toEqual(['./mixed.ts', './equals.ts']);
  });

  it('fails closed on a load whose target it cannot read', () => {
    expect(() => runtimeImports(`const name = './x.ts'; await import(name);`, 'dynamic.ts')).toThrow('dynamic.ts');
    expect(() => runtimeImports(`const x = require('./x.ts');`, 'require.ts')).toThrow('require.ts');
  });
});

describe('siblingImports', () => {
  it('resolves every relative form to the module it loads', () => {
    const file = partFile([
      `import { a } from './kit-own.testkit.ts';`,
      `import './kit-registry.testkit.ts';`,
      `import "../dir/kit-other.testkit.ts";`,
      `import { b } from './unrelated.ts';`,
      `import { c } from '../elsewhere/kit-far.testkit.ts';`,
      `import { d } from 'some-package';`,
    ].join('\n'));
    expect(siblingImports(file, CELLS)).toEqual(['kit-own.testkit.ts', 'kit-registry.testkit.ts', 'kit-other.testkit.ts']);
  });

  it('fails closed on a load it cannot pin to one module', () => {
    expect(() => siblingImports(partFile(`import './kit-own.testkit.ts?raw';`), CELLS)).toThrow('query or a hash');
    expect(() => siblingImports(partFile(`import './kit-own.testkit.js';`), CELLS)).toThrow('another extension');
    expect(() => siblingImports(partFile(`import './kit-own.testkit';`), CELLS)).toThrow('another extension or none');
    expect(() => siblingImports(partFile(`import './kit-own.testkit.tsx';`), CELLS)).toThrow('another extension or none');
    expect(() => siblingImports(partFile(`import './kit-own.testkit.jsx';`), CELLS)).toThrow('another extension or none');
  });
});

describe('moduleImports', () => {
  it('fails closed on a load in another directory it cannot pin to one module', () => {
    const hashed = partFile(`import '../elsewhere/kit-far.testkit.ts?raw';`);
    expect(() => moduleImports(hashed, new URL('../elsewhere/', hashed), CELLS)).toThrow('query or a hash');
    const otherExt = partFile(`import '../elsewhere/kit-far.testkit.js';`);
    expect(() => moduleImports(otherExt, new URL('../elsewhere/', otherExt), CELLS)).toThrow('another extension');
    const none = partFile(`import '../elsewhere/kit-far.testkit';`);
    expect(() => moduleImports(none, new URL('../elsewhere/', none), CELLS)).toThrow('another extension or none');
  });
});

/** A throwaway repository holding `files`, by repo-relative path; returns its root. */
function fixtureRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'process-entries-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  return root;
}

const REPO = {
  'packages/tool/package.json': JSON.stringify({ bin: { tool: 'dist/cli.js' } }),
  'packages/tool/src/cli.ts': `export {};\n`,
  'packages/cezar/src/guarded.ts': `import { fileURLToPath } from 'node:url';\nif (process.argv[1] === fileURLToPath(import.meta.url)) console.log('main');\n`,
  'packages/cezar/src/shebang.ts': `#!/usr/bin/env node\nexport {};\n`,
  'packages/cezar/src/argv-only.ts': `export const first = () => process.argv[1];\n`,
  'packages/cezar/src/shebang.test.ts': `#!/usr/bin/env node\n`,
  'packages/cezar/src/server/start.ts': `import { seal } from '../core/registry.ts';\nexport const start = () => seal();\n`,
  'packages/cezar/src/core/registry.ts': `export const seal = () => {};\n`,
  'packages/cezar/scripts/run.mjs': `const runtime = new URL('../dist/', import.meta.url);\nconst { start } = await import(new URL('server/start.js', runtime));\nstart();\n`,
  'scripts/helper.mjs': `export const help = 1;\n`,
  'scripts/main.mjs': `import { help } from './helper.mjs';\nconsole.log(help);\n`,
  'scripts/notes.md': `# not code\n`,
  '.ai/scripts/probe.ts': `export {};\n`,
  'packages/web/e2e/fix-server.mjs': `export {};\n`,
  'packages/web/e2e/page.e2e.ts': `export {};\n`,
  'packages/cezar/test/e2e/support/hsq.mjs': `#!/usr/bin/env node\n`,
  'packages/cezar/test/e2e/support/plain.mjs': `export {};\n`,
};

describe('processEntries', () => {
  it('finds each kind of process entry and nothing else', () => {
    const entries = processEntries(fixtureRepo(REPO));
    expect(entries.map(({ path, kind }) => `${kind} ${path}`)).toEqual([
      'script .ai/scripts/probe.ts',
      'script packages/cezar/scripts/run.mjs',
      'main-guard packages/cezar/src/guarded.ts',
      'main-guard packages/cezar/src/shebang.ts',
      'main-guard packages/cezar/test/e2e/support/hsq.mjs',
      'bin packages/tool/src/cli.ts',
      'fixture-server packages/web/e2e/fix-server.mjs',
      'script scripts/helper.mjs',
      'script scripts/main.mjs',
    ]);
  });

  it('reads a server load through new URL(...) as a load of the built module', () => {
    const run = processEntries(fixtureRepo(REPO)).find(({ path }) => path === 'packages/cezar/scripts/run.mjs')!;
    expect(run.loads).toEqual([{ form: 'import-url', specifier: 'server/start.js', names: ['start'] }]);
    expect(run.loads.map(builtModuleSource)).toEqual(['packages/cezar/src/server/start.ts']);
  });
});

describe('builtModuleSource', () => {
  it.each([
    [{ form: 'load', specifier: 'plugin/loader.js', names: [] }, 'packages/cezar/src/plugin/loader.ts'],
    [{ form: 'import-url', specifier: '../dist/runs/store.js', names: [] }, 'packages/cezar/src/runs/store.ts'],
    [{ form: 'import', specifier: '../../packages/cezar/dist/boot.js', names: [] }, 'packages/cezar/src/boot.ts'],
    [{ form: 'static', specifier: './helper.ts', names: [] }, undefined],
    [{ form: 'import-url', specifier: '../src/boot.ts', names: [] }, undefined],
  ] satisfies Array<[ModuleLoad, string | undefined]>)('maps a $form load of $specifier', (load, source) => {
    expect(builtModuleSource(load)).toBe(source);
  });
});

describe('entryClosures', () => {
  it('follows a built-module load into the source it was built from, unless told not to', async () => {
    const root = fixtureRepo(REPO);
    const entries = processEntries(root);
    const run = 'packages/cezar/scripts/run.mjs';
    expect([...(await entryClosures(root, entries)).get(run)!].sort()).toEqual([
      'packages/cezar/scripts/run.mjs', 'packages/cezar/src/core/registry.ts', 'packages/cezar/src/server/start.ts',
    ]);
    expect([...(await entryClosures(root, entries, false)).get(run)!]).toEqual([run]);
  });

  it('names the scripts another entry imports as helpers', async () => {
    const root = fixtureRepo(REPO);
    const entries = processEntries(root);
    expect([...helperScripts(entries, await entryClosures(root, entries))]).toEqual(['scripts/helper.mjs']);
  });
});

describe('startupCalls', () => {
  it('lists top-level calls and the calls of a top-level function a startup call reaches', () => {
    const source = [
      `await load();`,
      `async function main() { register(); seal(); }`,
      `function unused() { never(); }`,
      `const later = () => deferred();`,
      `if (import.meta.main) await main();`,
    ].join('\n');
    expect(startupCalls(source)).toEqual([
      { name: 'load', awaited: true }, { name: 'main', awaited: true },
      { name: 'register', awaited: false }, { name: 'seal', awaited: false },
    ]);
  });

  it('adds the calls of an exported function the caller starts', () => {
    expect(startupCalls(`export function prepare() { seal(); }`, ['prepare']).map(({ name }) => name)).toEqual(['prepare', 'seal']);
  });
});

describe('the Squeal inputs of the entry guards', () => {
  const GUARDS = [
    'packages/cezar/src/core/module-imports.testkit.test.ts',
    'packages/cezar/src/runner-script-entries.test.ts',
    'packages/cezar/src/run-slot-entries.test.ts',
    'packages/cezar/src/workspaces/identity-store-entries.test.ts',
  ];
  it.each(GUARDS)('%s reruns on an edit under every process entry root', guard => {
    const { inputs } = JSON.parse(readFileSync(join(repoRoot, 'squeal.config.json'), 'utf8')) as { inputs: Record<string, string[]> };
    expect(inputs[guard]).toEqual(expect.arrayContaining(PROCESS_ENTRY_ROOTS.map(({ glob }) => glob)));
  });
});

describe('strayProcessEntries', () => {
  it('finds a process entry outside the entry roots, and nothing inside them', () => {
    const root = fixtureRepo({
      ...REPO,
      'tools/serve.mjs': `#!/usr/bin/env node\nimport { seal } from '../packages/cezar/src/core/registry.ts';\nseal();\n`,
      'tools/lib.mjs': `export const lib = 1;\n`,
    });
    execFileSync('git', ['init', '-q'], { cwd: root });
    expect(strayProcessEntries(root).map(({ path }) => path)).toEqual(['tools/serve.mjs']);
  });

  it('keeps every process entry that reaches this source tree inside the inventory', async () => {
    const strays = strayProcessEntries(repoRoot);
    const closures = await entryClosures(repoRoot, strays);
    expect(strays.filter(({ path }) => [...closures.get(path)!].some(file => file !== path && file.startsWith('packages/cezar/src/'))).map(({ path }) => path)).toEqual([]);
  }, 60_000);
});
