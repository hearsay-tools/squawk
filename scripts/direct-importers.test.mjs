import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { directImporters, literalCandidates, nearConsumers, stringLiterals } from './direct-importers.mjs';

function tree(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-importers-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

test('an edited test file and a test that imports a changed file are direct; one reaching it through another module is not', t => {
  const root = tree(t, {
    'src/a.ts': 'export const a = 1;\n',
    'src/b.ts': "export { a } from './a.js';\n",
    'src/index.ts': "export * from './a';\n",
    'src/a.test.ts': "import { a } from './a.js';\n",
    'src/b.test.ts': "import { a } from './b.js';\n",
    'src/index.test.ts': "import { a } from './index';\n",
    'src/edited.test.ts': '// edited\n',
    'src/comment.test.ts': "// import { a } from './a.js';\nimport { a } from './b.js';\n",
  });
  const tests = ['src/a.test.ts', 'src/b.test.ts', 'src/index.test.ts', 'src/edited.test.ts', 'src/comment.test.ts'];
  assert.deepEqual(directImporters(root, tests, ['src/a.ts', 'src/edited.test.ts']), ['src/a.test.ts', 'src/edited.test.ts']);
});

test('a test that names a changed file or its directory as a path it reads is direct', t => {
  const root = tree(t, {
    'src/fixtures/run.ndjson': '{}\n',
    'src/reads.test.ts': "const p = new URL('fixtures/run.ndjson', import.meta.url);\n",
    'src/dir.test.ts': "const d = join(import.meta.dirname, 'fixtures');\n",
    'src/other.test.ts': "const p = 'nothing.txt';\n",
  });
  assert.deepEqual(directImporters(root, ['src/reads.test.ts', 'src/dir.test.ts', 'src/other.test.ts', 'src/gone.test.ts'], ['src/fixtures/run.ndjson']), ['src/reads.test.ts', 'src/dir.test.ts']);
});

test('a test that imports a module beside a same-name directory is direct when the module changes', t => {
  const root = tree(t, {
    'src/routes.tsx': 'export const routes = [];\n',
    'src/routes/home.tsx': 'export const home = 1;\n',
    'src/routes.test.tsx': "import { routes } from './routes';\n",
  });
  assert.deepEqual(directImporters(root, ['src/routes.test.tsx'], ['src/routes.tsx']), ['src/routes.test.tsx']);
});

test('a test that reads or imports a deleted changed file is direct', t => {
  const root = tree(t, {
    'src/reads.test.ts': "readFileSync(new URL('./fixtures/data.json', import.meta.url));\n",
    'src/imports.test.ts': "import { gone } from './gone.js';\n",
    'src/other.test.ts': "import { kept } from './kept.js';\n",
  });
  const deleted = ['src/fixtures/data.json', 'src/gone.ts'];
  assert.deepEqual(directImporters(root, ['src/reads.test.ts', 'src/imports.test.ts', 'src/other.test.ts'], deleted), ['src/reads.test.ts', 'src/imports.test.ts']);
});

test('a test that reads a directory whose last file was deleted is direct', t => {
  const root = tree(t, {
    'src/dir.test.ts': "readdirSync(new URL('./fixtures/', import.meta.url));\n",
    'src/root.test.ts': "const r = resolve(import.meta.dirname, '..');\n",
  });
  assert.deepEqual(directImporters(root, ['src/dir.test.ts', 'src/root.test.ts'], ['src/fixtures/last.json']), ['src/dir.test.ts']);
});

test('stringLiterals extracts quoted literals while ignoring comments and template expressions', () => {
  const text = [
    "import { browser } from './agent-browser' // the seam's 'helper'",
    "/* './commented.ts' */",
    "const data = resolve(import.meta.dirname, 'fixtures/run.ndjson')",
    'const url = `http://x/${id}`',
  ].join('\n');
  assert.deepEqual(stringLiterals(text), ['./agent-browser', 'fixtures/run.ndjson']);
});

test('literalCandidates resolves relative paths and workspace aliases and rejects invalid or external paths', () => {
  assert.ok(literalCandidates('packages/web/src/app.tsx', '@/lib/utils').includes('packages/web/src/lib/utils.ts'));
  assert.deepEqual(literalCandidates('packages/cezar/src/app.ts', '@/lib/utils').includes('packages/web/src/lib/utils.ts'), false);
  assert.ok(literalCandidates('packages/web/src/app.tsx', '@open-mercato/cezar-api-client').includes('packages/api-client/src/index.ts'));
  assert.ok(literalCandidates('packages/web/src/app.tsx', '@open-mercato/cezar-api-client/contract/defined').includes('packages/api-client/src/contract/defined.ts'));
  assert.ok(literalCandidates('packages/web/src/app.tsx', '@open-mercato/cezar-contract/schema.js').includes('packages/contract/src/schema.ts'));
  assert.deepEqual(literalCandidates('src/a.test.ts', '/etc/passwd'), []);
  assert.deepEqual(literalCandidates('src/a.test.ts', '../../outside'), []);
  assert.deepEqual(literalCandidates('src/a.test.ts', 'node_modules/pkg/index.js'), []);
  assert.deepEqual(literalCandidates('src/a.test.ts', 'node:fs'), []);
  assert.deepEqual(literalCandidates('src/a.test.ts', 'a few words'), []);
});

test('a test importing via workspace aliases is direct when the target file changes', t => {
  const root = tree(t, {
    'packages/web/src/lib/utils.ts': 'export const u = 1;\n',
    'packages/api-client/src/index.ts': 'export const client = 1;\n',
    'packages/web/src/app.test.tsx': "import { u } from '@/lib/utils';\n",
    'packages/web/src/api.test.tsx': "import { client } from '@open-mercato/cezar-api-client';\n",
  });
  assert.deepEqual(
    directImporters(root, ['packages/web/src/app.test.tsx', 'packages/web/src/api.test.tsx'], ['packages/web/src/lib/utils.ts']),
    ['packages/web/src/app.test.tsx'],
  );
  assert.deepEqual(
    directImporters(root, ['packages/web/src/app.test.tsx', 'packages/web/src/api.test.tsx'], ['packages/api-client/src/index.ts']),
    ['packages/web/src/api.test.tsx'],
  );
});

test('nearConsumers matches symbol-matched barrel re-exports and skips unrelated symbols, comments and barrel cycles', t => {
  const root = tree(t, {
    'src/changed.ts': 'export const alpha = 1;\nexport function beta() {}\nexport default class Def {}\n',
    'src/star-changed.ts': 'export const gamma = 2;\n',
    'src/ns-changed.ts': 'export const delta = 3;\n',
    'src/other.ts': 'export const unrelated = 9;\n',
    'src/mid-barrel.ts': "export { alpha, beta as renamedBeta, default as ChangedDef } from './changed';\nexport * from './star-changed';\nexport * as ns from './ns-changed';\nexport { unrelated } from './other';\nexport * from './cycle-a';\n",
    'src/top-barrel.ts': "export { alpha } from './mid-barrel';\n",
    'src/cycle-a.ts': "export * from './cycle-b';\n",
    'src/cycle-b.ts': "export * from './cycle-a';\n",
    'src/named.test.ts': "import { renamedBeta } from './mid-barrel';\n",
    'src/star.test.ts': "import { gamma } from './mid-barrel';\n",
    'src/ns.test.ts': "import { ns } from './mid-barrel';\n",
    'src/two-hop.test.ts': "import { alpha } from './top-barrel';\n",
    'src/wildcard.test.ts': "import * as m from './mid-barrel';\n",
    'src/unrelated.test.ts': "// import { alpha } from './mid-barrel';\nimport { unrelated } from './mid-barrel';\n",
  });
  const candidates = ['src/named.test.ts', 'src/star.test.ts', 'src/ns.test.ts', 'src/two-hop.test.ts', 'src/wildcard.test.ts', 'src/unrelated.test.ts'];
  assert.deepEqual(
    nearConsumers(root, candidates, ['src/changed.ts', 'src/star-changed.ts', 'src/ns-changed.ts']),
    ['src/named.test.ts', 'src/star.test.ts', 'src/ns.test.ts', 'src/two-hop.test.ts', 'src/wildcard.test.ts'],
  );
});

test('nearConsumers matches star barrels pointing at deleted changed files conservatively', t => {
  const root = tree(t, {
    'src/other.ts': 'export const kept = 1;\n',
    'src/barrel.ts': "export * from './deleted';\nexport { kept } from './other';\n",
    'src/uses.test.ts': "import { gone } from './barrel';\n",
    'src/kept.test.ts': "import { kept } from './barrel';\n",
    'src/unmatched.test.ts': "import { x } from './other';\n",
  });
  assert.deepEqual(nearConsumers(root, ['src/uses.test.ts', 'src/unmatched.test.ts'], ['src/deleted.ts']), ['src/uses.test.ts']);
  const base = { 'src/deleted.ts': 'export const gone = 1;\n' };
  assert.deepEqual(
    nearConsumers(root, ['src/uses.test.ts', 'src/kept.test.ts', 'src/unmatched.test.ts'], ['src/deleted.ts'], { readBase: f => base[f] ?? '' }),
    ['src/uses.test.ts'],
  );
});

test('nearConsumers matches removed exports from surviving changed files through 1-hop and 2-hop star barrels', t => {
  const root = tree(t, {
    'src/changed.ts': 'export const remaining = 1;\n',
    'src/other.ts': 'export const unrelated = 2;\n',
    'src/mid-barrel.ts': "export * from './changed';\nexport * from './other';\n",
    'src/top-barrel.ts': "export * from './mid-barrel';\n",
    'src/removed-1hop.test.ts': "import { alpha } from './mid-barrel';\n",
    'src/removed-2hop.test.ts': "import { alpha } from './top-barrel';\n",
    'src/unrelated.test.ts': "import { unrelated } from './mid-barrel';\n",
  });
  const candidates = ['src/removed-1hop.test.ts', 'src/removed-2hop.test.ts', 'src/unrelated.test.ts'];
  const base = { 'src/changed.ts': 'export const alpha = 1;\nexport const remaining = 1;\n' };
  assert.deepEqual(
    nearConsumers(root, candidates, ['src/changed.ts'], { readBase: f => base[f] ?? '' }),
    ['src/removed-1hop.test.ts', 'src/removed-2hop.test.ts'],
  );
  assert.deepEqual(
    nearConsumers(root, candidates, ['src/changed.ts']),
    ['src/removed-1hop.test.ts', 'src/removed-2hop.test.ts'],
  );
});

test('nearConsumers matches 1-hop testkits and companion tests of consumer modules, excluding distant 2-hop tests', t => {
  const root = tree(t, {
    'src/changed.ts': 'export const fetchModels = () => [];\n',
    'src/barrel.ts': "export { fetchModels } from './changed';\n",
    'src/boot.testkit.ts': "import { fetchModels } from './changed';\nexport const boot = fetchModels;\n",
    'src/barrel.testkit.ts': "import { fetchModels } from './barrel';\nexport const helper = fetchModels;\n",
    'src/panel.tsx': "import { fetchModels } from './barrel';\nexport const Panel = () => fetchModels();\n",
    'src/side-effect.test.ts': "import './boot.testkit.ts';\n",
    'src/via-barrel-kit.test.ts': "import { helper } from './barrel.testkit';\n",
    'src/panel.test.tsx': "import { Panel } from './panel';\n",
    'src/panel.extra.test.tsx': "import { Panel } from './panel';\n",
    'src/distant.test.tsx': "import { Panel } from './panel';\n",
  });
  const candidates = [
    'src/side-effect.test.ts',
    'src/via-barrel-kit.test.ts',
    'src/panel.test.tsx',
    'src/panel.extra.test.tsx',
    'src/distant.test.tsx',
    'src/missing.test.ts',
  ];
  assert.deepEqual(
    nearConsumers(root, candidates, ['src/changed.ts']),
    ['src/side-effect.test.ts', 'src/via-barrel-kit.test.ts', 'src/panel.test.tsx', 'src/panel.extra.test.tsx'],
  );
  assert.deepEqual(nearConsumers(root, [], ['src/changed.ts']), []);
  assert.deepEqual(nearConsumers(root, candidates, []), []);
});

test('nearConsumers matches barrels loaded via dynamic import, require, importActual and partial vi.mock, but skips full mocks and type-only typeof import', t => {
  const root = tree(t, {
    'src/changed.ts': 'export const alpha = 1;\n',
    'src/barrel.ts': "export { alpha } from './changed';\n",
    'src/dyn.test.ts': "const mod = await import('./barrel');\n",
    'src/cjs.test.ts': "const mod = require('./barrel');\n",
    'src/actual.test.ts': "const mod = await vi.importActual<typeof import('./barrel')>('./barrel');\n",
    'src/partial-mock.test.ts': "vi.mock('./barrel', async (original) => ({ ...(await original<typeof import('./barrel')>()), other: 1 }));\n",
    'src/partial-mock-bare.test.ts': "vi.mock('./barrel', async importOriginal => ({ ...await importOriginal<object>() }));\n",
    'src/full-mock.test.ts': "vi.mock('./barrel', () => ({ other: vi.fn() }));\n",
    'src/type-only.test.ts': "type Barrel = typeof import('./barrel');\n",
  });
  const candidates = [
    'src/dyn.test.ts',
    'src/cjs.test.ts',
    'src/actual.test.ts',
    'src/partial-mock.test.ts',
    'src/partial-mock-bare.test.ts',
    'src/full-mock.test.ts',
    'src/type-only.test.ts',
  ];
  assert.deepEqual(
    nearConsumers(root, candidates, ['src/changed.ts']),
    ['src/dyn.test.ts', 'src/cjs.test.ts', 'src/actual.test.ts', 'src/partial-mock.test.ts', 'src/partial-mock-bare.test.ts'],
  );
});

// hearsay-tools/squawk#5891: prepr passed while these selected tests had no local result, and CI failed them.
test('nearConsumers matches guard tests by name and tests whose squeal.config.json inputs row matches a changed path, guards with a row first', t => {
  const root = tree(t, {
    'squeal.config.json': JSON.stringify({ inputs: {
      'src/{ports-guard,scan}.test.ts': ['src/**/*.ts'],
      'src/docs-reader.test.ts': ['docs/**'],
    } }),
    'src/a.ts': 'export const a = 1;\n',
    'src/barrel.ts': "export { a } from './a';\n",
    'src/barrel.test.ts': "import { a } from './barrel';\n",
    'src/host-guard.test.ts': "import './other';\n",
    'src/card.guard.test.tsx': "import './other';\n",
    'src/scan.test.ts': "import './other';\n",
    'src/ports-guard.test.ts': "import './other';\n",
    'src/docs-reader.test.ts': "import './other';\n",
    'src/safeguard.test.ts': "import './other';\n",
    'src/guard-rail.test.ts': "import './other';\n",
  });
  const candidates = [
    'src/barrel.test.ts', 'src/host-guard.test.ts', 'src/card.guard.test.tsx', 'src/scan.test.ts',
    'src/ports-guard.test.ts', 'src/docs-reader.test.ts', 'src/safeguard.test.ts', 'src/guard-rail.test.ts',
  ];
  assert.deepEqual(
    nearConsumers(root, candidates, ['src/a.ts']),
    ['src/ports-guard.test.ts', 'src/host-guard.test.ts', 'src/card.guard.test.tsx', 'src/scan.test.ts', 'src/barrel.test.ts'],
  );
  assert.deepEqual(
    nearConsumers(root, ['src/ports-guard.test.ts', 'src/scan.test.ts', 'src/docs-reader.test.ts'], ['docs/deleted.md']),
    ['src/ports-guard.test.ts', 'src/docs-reader.test.ts'],
  );
});

test('nearConsumers matches the tests that run every runner when a runner mock changes, and only then', t => {
  const src = 'packages/cezar/src';
  const root = tree(t, {
    [`${src}/core/every-runner.testkit.ts`]: "import './register-all-runners.testkit.ts';\n",
    [`${src}/core/harness-parity.testkit.ts`]: "import './every-runner.testkit.ts';\n\nexport * from './harness-parity-core.testkit.ts';\n",
    [`${src}/core/harness-parity-core.testkit.ts`]: 'export const HARNESS_ADAPTERS = {};\n',
    [`${src}/core/permission-recovery.test.ts`]: "import { HARNESS_ADAPTERS } from './harness-parity.testkit.ts';\n",
    [`${src}/core/delivery.test.ts`]: "import './every-runner.testkit.ts';\n",
    [`${src}/core/runner-skills-parity.test.ts`]: "import { HARNESS_ADAPTERS } from './harness-parity-core.testkit.ts';\n",
    [`${src}/core/unrelated.test.ts`]: "import { HARNESS_ADAPTERS } from './harness-parity-core.testkit.ts';\n",
    [`${src}/runners/pi/pi-recovery.test.ts`]: "import { HARNESS_ADAPTERS } from '../../core/harness-parity.testkit.ts';\n",
    [`${src}/runners/pi/session-pi-parity.test.ts`]: "import { HARNESS_ADAPTERS } from '../../core/harness-parity-core.testkit.ts';\n",
  });
  const multiRunner = [
    `${src}/core/permission-recovery.test.ts`, `${src}/core/delivery.test.ts`,
    `${src}/core/runner-skills-parity.test.ts`, `${src}/runners/pi/pi-recovery.test.ts`,
  ];
  const candidates = [...multiRunner, `${src}/core/unrelated.test.ts`, `${src}/runners/pi/session-pi-parity.test.ts`];
  const mocks = [
    `${src}/runners/claude/mock.ts`, `${src}/runners/fixture/mock.testkit.ts`, `${src}/runners/codex/__fixtures__/mock-codex-app-server.mjs`,
    'packages/cezar/scripts/mock-claude.mjs', 'packages/cezar/scripts/mock-skill-data/claude.mjs',
  ];
  for (const mock of mocks) assert.deepEqual(nearConsumers(root, candidates, [mock]), multiRunner, mock);
  for (const other of [`${src}/runners/claude/mapper.ts`, `${src}/runners/claude/mock.test.ts`, 'packages/cezar/scripts/record-mock-wires.mjs']) {
    assert.deepEqual(nearConsumers(root, candidates, [other]), [], other);
  }
});

test('nearConsumers matches the tests CI failed first in this repository', () => {
  const root = path.join(import.meta.dirname, '..');
  const ports = 'packages/cezar/src/runs/ports-guard.test.ts';
  const recovery = 'packages/cezar/src/core/permission-recovery.test.ts';
  assert.deepEqual(nearConsumers(root, [recovery, ports], ['packages/cezar/src/core/new.testkit.ts']), [ports]);
  for (const mock of ['packages/cezar/scripts/mock-claude.mjs', 'packages/cezar/src/runners/claude/mock.ts']) {
    assert.ok(nearConsumers(root, [recovery], [mock]).includes(recovery), mock);
  }
});
