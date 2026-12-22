import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// The postbuild step on a fixture dist: it bundles the real contract, so a fixture file stands
// in for a compiled service module. hearsay-tools/cezarion#1431: a subpath import of a name the
// bundle lacks passed every gate and failed only when the built CLI started.
const script = fileURLToPath(new URL('../scripts/inline-contract.mjs', import.meta.url));
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function inline(files: Record<string, string>, scriptPath = script): { dist: string; status: number | null; stderr: string } {
  const root = mkdtempSync(join(tmpdir(), 'cez-inline-contract-'));
  roots.push(root);
  const dist = join(root, 'dist');
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dist, name)), { recursive: true });
    writeFileSync(join(dist, name), text);
  }
  const result = spawnSync(process.execPath, [scriptPath, dist], { encoding: 'utf8' });
  return { dist, status: result.status, stderr: result.stderr };
}

function contractFixture() {
  const root = mkdtempSync(join(tmpdir(), 'hsq-host-contract-'));
  roots.push(root);
  const fixture = join(root, 'cezar/scripts/inline-contract.mjs');
  cpSync(script, fixture);
  for (const dir of ['node_modules', 'src']) symlinkSync(join(import.meta.dirname, '..', dir), join(root, 'cezar', dir), 'junction');
  cpSync(join(import.meta.dirname, '../../contract/src'), join(root, 'contract/src'), { recursive: true });
  return { root, fixture };
}

it('refuses even a transitive schema dependency in a browser module', () => {
  const { root, fixture } = contractFixture();
  appendFileSync(join(root, 'contract/src/zoned-time.ts'), "\nimport './reports.ts';\n");
  const result = inline({ 'app.js': "import '@hearsay-tools/squawk/plugin/contract/activity';" }, fixture);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('pure contract');
});

describe('inline-contract fails the build on a contract import the bundle lacks (hearsay-tools/cezarion#1431)', () => {
  it('links even a plugin-only importer against the bundle', () => {
    const { status, stderr } = inline({
      'bad.js': "export { notAContractExport } from '@hearsay-tools/squawk/plugin/contract/activity';",
    });
    expect(status, stderr).toBe(1);
    expect(stderr).toContain('dist/bad.js:1 imports "notAContractExport" from "@hearsay-tools/squawk/plugin/contract/activity"');
  });

  it('checks even a host-only export with no emitted importer of its module', () => {
    // Copy the build inputs, not the checkout: the new value is intentionally absent from index.ts.
    const { root, fixture } = contractFixture();
    appendFileSync(join(root, 'contract/src/runner.ts'), '\nexport const hostOnly = true;\n');
    const { status, stderr } = inline({ 'app.js': "import '@hearsay-tools/squawk/plugin/contract/activity';" }, fixture);
    expect(status, stderr).toBe(1);
    expect(stderr).toContain('runner');
    expect(stderr).toContain('hostOnly');
  });

  it('keeps plugin runtime imports and points types at individual declarations', () => {
    const runtime = "export { ACTIVITY_RATE_SECONDS } from '@hearsay-tools/squawk/plugin/contract/activity';";
    const { dist, status, stderr } = inline({
      'app.js': runtime,
      'app.d.ts': "export type { ActivitySnapshot } from '@hearsay-tools/squawk/plugin/contract';\n"
        + "export type { RouteNext } from '@hearsay-tools/squawk/plugin/feature';\n"
        + "export type Tool = import('@hearsay-tools/squawk/plugin/contract/activity').ActivityTool;",
    });
    expect(status, stderr).toBe(0);
    expect(readFileSync(join(dist, 'app.js'), 'utf8')).toBe(runtime);
    const decl = readFileSync(join(dist, 'app.d.ts'), 'utf8');
    expect(decl).toContain("from './contract/index.js'");
    expect(decl).toContain("from './plugin/feature.js'");
    expect(decl).toContain("import('./contract/activity.js')");
    for (const name of ['attention-constants', 'project-limits', 'automation-constants', 'automation-schedule-math', 'reports-constants', 'zoned-time']) {
      for (const ext of ['js', 'd.ts']) {
        expect(readFileSync(join(dist, `contract/pure/${name}.${ext}`), 'utf8')).not.toMatch(/zod|index\.js/);
      }
    }
    expect(readFileSync(join(dist, 'contract/activity.d.ts'), 'utf8')).toContain('ActivityTool');

    // Use the published name, without any workspace aliases. Node loads the shared bundle;
    // TypeScript must see only activity's exports on that subpath, not the entire barrel.
    const cwd = dirname(dist);
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '../package.json'), 'utf8'));
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ ...manifest, name: '@hearsay-tools/squawk' }));
    symlinkSync(join(import.meta.dirname, '../node_modules'), join(cwd, 'node_modules'), 'junction');
    const loaded = spawnSync(process.execPath, ['dist/app.js'], { cwd, encoding: 'utf8' });
    expect(loaded.status, loaded.stderr).toBe(0);
    writeFileSync(join(cwd, 'consumer.ts'), [
      "import type { ActivitySnapshot } from '@hearsay-tools/squawk/plugin/contract';",
      "import { activitySnapshotSchema } from '@hearsay-tools/squawk/plugin/contract/activity';",
      'const snapshot: ActivitySnapshot = activitySnapshotSchema.parse({});',
      '// @ts-expect-error The activity module does not export the runner schema.',
      "import { runnerSchema } from '@hearsay-tools/squawk/plugin/contract/activity';",
    ].join('\n'));
    const typed = spawnSync(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit', '--strict',
      '--module', 'NodeNext', '--skipLibCheck', 'consumer.ts'], { cwd, encoding: 'utf8' });
    expect(typed.status, typed.stdout + typed.stderr).toBe(0);
  });

  it('names a subpath import of a name the bundle does not export, and repoints nothing', () => {
    // `ask-schema` reaches the bundle only through `ask.ts`'s named re-export, as in #1429.
    const source = "import { ASK_LIMITS, notAContractExport } from '@open-mercato/cezar-contract/ask-schema';\n"
      + 'export const limits = [ASK_LIMITS, notAContractExport];\n';
    const { dist, status, stderr } = inline({ 'server/ask.js': source });

    expect(status, stderr).toBe(1);
    expect(stderr).toContain(
      'dist/server/ask.js:1 imports "notAContractExport" from "@open-mercato/cezar-contract/ask-schema"',
    );
    expect(stderr, 'a name the bundle exports is not a gap').not.toContain('"ASK_LIMITS"');
    expect(readFileSync(join(dist, 'server/ask.js'), 'utf8')).toBe(source);
  });

  it('names a namespace member the bundle does not export', () => {
    const { status, stderr } = inline({
      'health.js': "import * as health from '@open-mercato/cezar-contract/health';\n"
        + 'export const value = health.notAContractExport;\n',
    });

    expect(status, stderr).toBe(1);
    expect(stderr).toContain('dist/health.js:2 imports "notAContractExport" from "@open-mercato/cezar-contract/health"');
  });

  it('rejects a wildcard whose subpath has runtime names absent from the root', () => {
    const { status, stderr } = inline({
      'ask.js': "export * from '@open-mercato/cezar-contract/ask-schema';\n",
    });
    expect(status, stderr).toBe(1);
    expect(stderr).toContain('wildcard re-export');
    expect(stderr).toContain('askContextSchema');
  });

  it('keeps every runtime export of the stored automation wildcard available', () => {
    const { status, stderr } = inline({
      'automations/types.js': "export * from '@open-mercato/cezar-contract/automation-storage';\n",
    });
    expect(status, stderr).toBe(0);
  });

  it('passes and repoints imports whose names the bundle exports', () => {
    const { dist, status, stderr } = inline({
      'ask.js': "import { ASK_LIMITS } from '@open-mercato/cezar-contract/ask-schema';\nexport const limits = ASK_LIMITS;\n",
      'runs/record.js': 'import {\n  runRecordSchema,\n  runStatusSchema as status,\n} from "@open-mercato/cezar-contract/runs";\n'
        + "export { askRequestSchema } from '@open-mercato/cezar-contract';\n"
        + 'export const schemas = [runRecordSchema, status];\n',
    });

    expect(status, stderr).toBe(0);
    expect(readFileSync(join(dist, 'ask.js'), 'utf8')).toContain("from './contract/index.js'");
    const record = readFileSync(join(dist, 'runs/record.js'), 'utf8');
    expect(record).not.toContain('@open-mercato/cezar-contract');
    expect(record.match(/'\.\.\/contract\/index\.js'/g)).toHaveLength(2);
  });

  it('repoints @hearsay-tools/squawk/plugin* specifiers in emitted declarations while leaving runtime .js imports intact', () => {
    const { dist, status, stderr } = inline({
      'ask.js': "import { ASK_LIMITS } from '@open-mercato/cezar-contract/ask-schema';\nexport const limits = ASK_LIMITS;\n",
      'plugin/index.d.ts': 'export type RunnerFacts = {};\n',
      'plugin/runtime.d.ts': 'export declare function readNdjson(): void;\n',
      'runners/demo/config.d.ts': "import type { RunnerFacts } from '@hearsay-tools/squawk/plugin';\nimport type { readNdjson } from '@hearsay-tools/squawk/plugin/runtime';\nexport type Demo = [RunnerFacts, typeof readNdjson];\n",
      'runners/demo/config.js': "import { defineRunner } from '@hearsay-tools/squawk/plugin';\nexport const demo = defineRunner;\n",
    });

    expect(status, stderr).toBe(0);
    const decl = readFileSync(join(dist, 'runners/demo/config.d.ts'), 'utf8');
    expect(decl).toContain("from '../../plugin/index.js'");
    expect(decl).toContain("from '../../plugin/runtime.js'");
    expect(decl).not.toContain('@hearsay-tools/squawk/plugin');
    expect(readFileSync(join(dist, 'runners/demo/config.js'), 'utf8')).toContain("from '@hearsay-tools/squawk/plugin'");
  });

  it('marks the declarations of each plugin entry with its stability, and no other declarations', () => {
    const { dist, status, stderr } = inline({
      'app.js': "import '@hearsay-tools/squawk/plugin/contract/activity';",
      'cockpit-kit.d.ts': 'export {};\n',
      'index.d.ts': '#!/usr/bin/env node\nexport {};\n',
      'plugin/test-kit.d.ts': 'export {};\n',
      'plugin/acp.d.ts': "/** @stability stable */\nexport type { RunnerFacts } from '@hearsay-tools/squawk/plugin/test';\n",
    });
    expect(status, stderr).toBe(0);
    const text = (file: string) => readFileSync(join(dist, file), 'utf8');
    for (const file of ['cockpit-kit.d.ts', 'plugin/test-kit.d.ts', 'contract/pure/zoned-time.d.ts']) expect(text(file), file).toMatch(/^\/\*\* @stability stable \*\/\n/);
    for (const file of ['contract/index.d.ts', 'contract/runs.d.ts', 'contract/pure/reports-constants.d.ts']) expect(text(file), file).toMatch(/^\/\*\* @stability unstable \*\/\n/);
    expect(text('plugin/acp.d.ts')).toBe("/** @stability unstable */\nexport type { RunnerFacts } from './test-kit.js';\n");
    expect(text('index.d.ts')).toBe('#!/usr/bin/env node\nexport {};\n');
  });

  it('still repoints plugin declarations when dist has no contract referrers and preserves string-literal types', () => {
    const { dist, status, stderr } = inline({
      'plugin/index.d.ts': 'export type RunnerFacts = {};\n',
      'plugin/resolve-hook.d.ts': 'export declare const PLUGIN_ENTRY_SPECIFIER = "@hearsay-tools/squawk/plugin";\n',
      'runners/demo/config.d.ts': "import type { RunnerFacts } from '@hearsay-tools/squawk/plugin';\nexport type Demo = RunnerFacts;\n",
    });

    expect(status, stderr).toBe(0);
    expect(readFileSync(join(dist, 'runners/demo/config.d.ts'), 'utf8')).toContain("from '../../plugin/index.js'");
    expect(readFileSync(join(dist, 'plugin/resolve-hook.d.ts'), 'utf8')).toBe('export declare const PLUGIN_ENTRY_SPECIFIER = "@hearsay-tools/squawk/plugin";\n');
  });
});
