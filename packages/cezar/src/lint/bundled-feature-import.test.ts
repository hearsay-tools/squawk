import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkRule, ruleCases } from './ast-rule.testkit.ts';
import {
  bundledFeatureImport,
  bundledFeatureImportBaselineFile,
  bundledFeatureImports,
  bundledFeatureImportVisitors,
  featureFolder,
  featureTarget,
  staleBundledFeatureImports,
} from './bundled-feature-import.ts';

const core = 'packages/cezar/src/workflows/run/run-settlement.ts';
const shell = 'packages/cezar/src/built-in-run-slots.ts';
const feature = 'packages/cezar/src/features/jobs/removal-slot.ts';
const sharedTestkit = 'packages/cezar/src/server/forge-fixture.testkit.ts';
const githubTestkit = 'packages/cezar/src/features/github/forge-fixture.testkit.ts';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'cez-bundled-feature-'));
  dirs.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const path = join(root, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return root;
}

describe('bundled-feature-import (hearsay-tools/squawk#4314)', () => {
  it('finds the feature folder of a path, but not of the features root or a path outside it', () => {
    expect(featureFolder('packages/cezar/src/features/jobs/job.ts')).toBe('packages/cezar/src/features/jobs/');
    expect(featureFolder('packages/cezar/src/features/jobs/deep/x.ts')).toBe('packages/cezar/src/features/jobs/');
    expect(featureFolder('packages/cezar/src/features/jobs/')).toBe('packages/cezar/src/features/jobs/');
    expect(featureFolder('packages/cezar/src/features/index.ts')).toBeUndefined();
    expect(featureFolder('packages/cezar/src/jobs/job.ts')).toBeUndefined();
    expect(featureFolder('packages/cezar/src/plugin/bundled-features.ts')).toBeUndefined();
  });

  it('maps a specifier to the file it names inside another feature folder', () => {
    expect(featureTarget(core, '../../features/jobs/job.ts')).toBe('packages/cezar/src/features/jobs/job.ts');
    expect(featureTarget(core, '../../features/jobs/job.js')).toBe('packages/cezar/src/features/jobs/job.ts');
    expect(featureTarget(shell, './features/jobs')).toBe('packages/cezar/src/features/jobs');
    expect(featureTarget(shell, './features/jobs/')).toBe('packages/cezar/src/features/jobs/');
    expect(featureTarget(shell, '@hearsay-tools/squawk/features/jobs/index.js')).toBe('packages/cezar/src/features/jobs/index.ts');
    expect(featureTarget(shell, '@hearsay-tools/squawk/dist/features/jobs/index.js')).toBe('packages/cezar/src/features/jobs/index.ts');
    expect(featureTarget(shell, '@wjarka/cezarion/src/features/jobs/index.ts')).toBe('packages/cezar/src/features/jobs/index.ts');
    expect(featureTarget('packages/cezar/src/features/other/index.ts', '../jobs/job.ts')).toBe('packages/cezar/src/features/jobs/job.ts');
    expect(featureTarget(feature, './job.ts')).toBeUndefined();
    expect(featureTarget(feature, '../jobs/job.ts')).toBeUndefined();
    expect(featureTarget(feature, '../../runs/removal-slots.ts')).toBeUndefined();
    expect(featureTarget(shell, './plugin/bundled-features.ts')).toBeUndefined();
    expect(featureTarget(shell, './features')).toBeUndefined();
    expect(featureTarget(shell, '@hearsay-tools/squawk/plugin')).toBeUndefined();
    expect(featureTarget(shell, 'features/jobs/job.ts')).toBeUndefined();
    expect(featureTarget(shell, undefined)).toBeUndefined();
  });

  ruleCases(bundledFeatureImport, {
    file: core,
    valid: [
      "import { deletionRefusal } from '../../runs/removal-slots.ts';",
      "import type { SquawkPluginApi } from '@hearsay-tools/squawk/plugin';",
      "import { spawn } from 'node:child_process';",
      'const load = (id: string) => import(`../../features/${id}/index.ts`);',
      "const note = readFile('../../features/jobs/job.ts');",
      "const runtime = require('../../runs/removal-slots.js');",
    ],
    invalid: [
      "import { jobRunsIn } from '../../features/jobs/job.ts';",
      "import type { DeletionGate } from '../../features/jobs/removal-slot.js';",
      "import { type JobError } from '../../features/jobs/job.ts';",
      "export { jobRunsIn } from '../../features/jobs/job.ts';",
      "export * from '../../features/jobs/job.ts';",
      "import '../../features/jobs/index.ts';",
      "const load = () => import('../../features/jobs/cli.ts');",
      "type Job = import('../../features/jobs/job.ts').StoppedJob;",
      "import job = require('../../features/jobs/job.ts');",
      "const job = require('../../features/jobs/job.js');",
      "const setup = require('@hearsay-tools/squawk/features/jobs/index.js');",
      "import setup from '@hearsay-tools/squawk/dist/features/jobs/index.js';",
      "const load = () => import('@hearsay-tools/squawk/features/jobs/index.js');",
    ],
  });

  ruleCases(bundledFeatureImport, {
    file: 'packages/cezar/src/features/other/index.ts',
    valid: [
      "import { helper } from './helper.ts';",
      "import { deletionRefusal } from '../../runs/removal-slots.ts';",
    ],
    invalid: [
      "import { jobRunsIn } from '../jobs/job.ts';",
    ],
  });

  it('lets a feature import its own folder and core code', () => {
    expect(checkRule(bundledFeatureImport, feature, "import { jobRunsIn } from './job.ts';\nconst local = require('./job.js');\nimport { agentTmpDirLocations } from '../../runs/agent-tmpdir.ts';\n")).toEqual([]);
  });

  it('names the target and its folder in the finding', () => {
    const [finding] = checkRule(bundledFeatureImport, shell, "import { jobsDeletionGate } from './features/jobs/removal-slot.ts';\n");
    expect(finding?.message).toContain('packages/cezar/src/features/jobs/removal-slot.ts is inside packages/cezar/src/features/jobs/');
  });

  it('forbids a shared testkit outside a feature folder from importing into it, while allowing testkits inside the folder and *.test.ts files', () => {
    const [finding] = checkRule(bundledFeatureImport, sharedTestkit, "import { githubForge } from '../features/github/index.ts';\n");
    expect(finding?.message).toContain('packages/cezar/src/features/github/index.ts is inside packages/cezar/src/features/github/');
    expect(finding?.message).toContain('hearsay-tools/squawk#4501');

    expect(checkRule(bundledFeatureImport, githubTestkit, "import { githubForge } from './index.ts';\n")).toEqual([]);
    expect(checkRule(bundledFeatureImport, 'packages/cezar/src/server/forge-fixture.test.ts', "import { githubForge } from '../features/github/index.ts';\n")).toEqual([]);

    const [crossFeature] = checkRule(bundledFeatureImport, 'packages/cezar/src/features/jobs/helper.testkit.ts', "import { githubForge } from '../github/index.ts';\n");
    expect(crossFeature?.message).toContain('packages/cezar/src/features/github/index.ts is inside packages/cezar/src/features/github/');
  });

  it('honors the testkit baseline for testkits only and never for non-testkit source files', () => {
    const rule = {
      ...bundledFeatureImport,
      create: (report: Parameters<typeof bundledFeatureImportVisitors>[0], { file }: { file: string }) =>
        bundledFeatureImportVisitors(report, file, [
          { file: sharedTestkit, target: 'packages/cezar/src/features/github/index.ts', count: 1 },
          { file: core, target: 'packages/cezar/src/features/jobs/job.ts', count: 1 },
        ]),
    };
    expect(checkRule(rule, sharedTestkit, "import { githubForge } from '../features/github/index.ts';\n")).toEqual([]);
    expect(checkRule(rule, sharedTestkit, "import { githubForge } from '../features/github/index.ts';\nimport type { GithubForge } from '../features/github/index.ts';\n")).toHaveLength(1);
    expect(checkRule(rule, core, "import { jobRunsIn } from '../../features/jobs/job.ts';\n")).toHaveLength(1);
  });

  it('reports stale, duplicate, and non-testkit entries in the baseline', () => {
    const root = tempRepo({
      [bundledFeatureImportBaselineFile]: JSON.stringify({
        entries: [
          { file: sharedTestkit, target: 'packages/cezar/src/features/jobs/index.ts', count: 1 },
          { file: sharedTestkit, target: 'packages/cezar/src/features/jobs/index.ts', count: 1 },
          { file: 'packages/cezar/src/gone.testkit.ts', target: 'packages/cezar/src/features/jobs/index.ts', count: 1 },
          { file: core, target: 'packages/cezar/src/features/jobs/job.ts', count: 1 },
        ],
      }),
      [sharedTestkit]: "import { jobCliCommand } from '../features/jobs/index.ts';\n",
      [core]: "import { jobRunsIn } from '../../features/jobs/job.ts';\n",
    });
    expect(staleBundledFeatureImports(root)).toEqual([
      `${bundledFeatureImportBaselineFile} cez/bundled-feature-import: stale or invalid entry ${sharedTestkit} → packages/cezar/src/features/jobs/index.ts (lists 1, the file has 1); lower the count or remove the entry`,
      `${bundledFeatureImportBaselineFile} cez/bundled-feature-import: stale or invalid entry packages/cezar/src/gone.testkit.ts → packages/cezar/src/features/jobs/index.ts (lists 1, the file has 0); lower the count or remove the entry`,
      `${bundledFeatureImportBaselineFile} cez/bundled-feature-import: stale or invalid entry ${core} → packages/cezar/src/features/jobs/job.ts (lists 1, the file has 1); lower the count or remove the entry`,
    ]);
  });

  it('counts expression-free template literal require calls and ignores interpolated ones', () => {
    const source = [
      'const a = require(`../features/jobs/job.js`);',
      'const b = (id: string) => require(`../features/${id}/job.js`);',
    ].join('\n');
    expect(bundledFeatureImports(sharedTestkit, source)).toEqual(['packages/cezar/src/features/jobs/job.ts']);
  });

  it('applies to non-test sources and testkits, and stays out of tests, specs, type declarations and fixtures', () => {
    expect(bundledFeatureImport.applies(core)).toBe(true);
    expect(bundledFeatureImport.applies('packages/cezar/scripts/tool.mjs')).toBe(true);
    expect(bundledFeatureImport.applies('packages/cezar/src/built-in-run-slots.testkit.ts')).toBe(true);
    for (const path of [
      'packages/cezar/src/runs/store.test.ts',
      'packages/web/e2e/jobs.spec.ts',
      'packages/cezar/src/types.d.ts',
      'packages/cezar/src/lint/__fixtures__/reach.ts',
      'packages/cezar/src/features/jobs/README.md',
    ]) expect(bundledFeatureImport.applies(path)).toBe(false);
  });
});
