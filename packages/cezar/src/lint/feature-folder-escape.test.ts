import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { bundledFeatureFolders } from '../plugin/bundled-features.ts';
import type { AstRule } from './ast-rule.ts';
import { checkRule, ruleCases } from './ast-rule.testkit.ts';
import { featureFolderEscape, featureFolders, staleFeatureFolderEscapes } from './feature-folder-escape.ts';

const reports = 'packages/cezar/src/features/reports/';
const file = 'packages/cezar/src/features/jobs/index.ts';
const entry = { file, kind: 'package' as const, target: 'zod', count: 1 };

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'feature-escape-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe('feature-folder-escape', () => {
  const contractRoot = '@hearsay-tools/squawk/plugin/contract';
  ruleCases(featureFolderEscape, {
    file,
    valid: [`import type { ActivitySnapshot } from '${contractRoot}';`, `export * from '${contractRoot}/run-predicates';`],
    invalid: ['index', 'activity.test', 'test-factories.testkit', 'ask-schema', 'utf8', 'per-runner-optional-strings',
      'missing', 'activity.ts', '', '/activity', '..', 'x/../activity', '..\\activity', '%2e%2e%2factivity']
      .map(name => `import ${JSON.stringify(`${contractRoot}/${name}`)};`),
  });

  ruleCases(featureFolderEscape, {
    file: `${reports}nested/a.ts`,
    valid: ["import '../local.ts'; import 'node:fs';", "import '@hearsay-tools/squawk/plugin'; export * from '@hearsay-tools/squawk/plugin/feature';"],
    invalid: [
      "import '../../jobs/index.ts';", "export * from '../../../private.ts';", "export { z } from 'zod';",
      "type T = import('../../../private.ts').T;", 'import(`../../${id}.js`);', "require('../../' + id);",
      "new URL('../%2e%2e/asset', import.meta.url);", "import { join as j } from 'node:path'; j(base, '..', '..', 'asset');",
      "import '@hearsay-tools/squawk/plugin/../private';", "import '@hearsay-tools/squawk/plugin/unlisted';",
    ],
  });

  ruleCases(featureFolderEscape, {
    file: `${reports}example.ts`,
    valid: ["new URL('./asset.html', import.meta.url);"],
    invalid: [
      `new URL('file:/${reports}asset.html', import.meta.url);`,
      `new URL('file:///${reports}asset.html', import.meta.url);`,
    ],
  });

  ruleCases(featureFolderEscape, {
    file: `${reports}example.ts`,
    valid: ["join(import.meta.dirname, ...['assets', '..', 'local']);"],
    invalid: [
      "join(import.meta.dirname, ...['..', '..', 'core', 'x']);",
      "path.resolve(...[import.meta.dirname, ...['..', 'jobs']]);",
    ],
  });

  it.each(['a.test.ts', 'a.testkit.ts', '__fixtures__/a.mjs', 'a.d.ts'])('does not exempt reports/%s', name => {
    expect(checkRule(featureFolderEscape, reports + name, "import 'hono';")).toHaveLength(1);
  });

  it('limits exceptions to the exact file, target and number of uses', () => {
    expect(featureFolders.scan(file, "import 'zod'; import 'zod'; import 'hono';", [entry])).toEqual([
      { kind: 'package', target: 'zod' }, { kind: 'package', target: 'hono' },
    ]);
    expect(featureFolders.scan(`${reports}index.ts`, "import 'zod';", [entry])).toHaveLength(1);
  });

  it('rejects count growth and new targets under oxlint', () => {
    const rule: AstRule = { ...featureFolderEscape, create: report =>
      featureFolders.visitors(report, file, [entry]) };
    expect(checkRule(rule, file, `import 'zod';
import 'zod';
import 'hono';`).map(result => result.line)).toEqual([2, 3]);
  });

  it('requires a list per feature and rejects stale, duplicate and misplaced entries', () => {
    const root = tree({
      [file]: "import 'zod';",
      [`${reports}index.ts`]: "import 'zod';",
      [featureFolders.baselineFile('jobs')]: JSON.stringify({ entries: [entry, entry, { ...entry, target: 'gone' }, { ...entry, file: `${reports}index.ts` }] }),
    });
    expect(staleFeatureFolderEscapes(root)).toEqual([
      expect.stringContaining('missing baseline file for bundled feature reports'),
      expect.stringContaining(`${file} [package] → zod`), expect.stringContaining('→ gone'),
      expect.stringContaining(`${reports}index.ts`),
    ]);
  });

  it('rejects even a matching exception for reports', () => {
    const path = `${reports}index.ts`;
    const root = tree({
      [path]: "import 'zod';",
      [featureFolders.baselineFile('reports')]: JSON.stringify({ entries: [{ ...entry, file: path }] }),
    });
    expect(staleFeatureFolderEscapes(root)).toEqual([expect.stringContaining('must be empty')]);
  });

  it('keeps the repository lists current and reports empty', () => {
    expect(featureFolders.read('reports')).toEqual([]);
    expect(staleFeatureFolderEscapes()).toEqual([]);
  });

  it('keeps kit and contract gaps at zero and limits total feature exceptions', () => {
    const kitTargets = new Set(['packages/cezar/src/plugin/index.ts', 'zod', 'hono', 'packages/cezar/src/server/validators.ts']);
    const entries = bundledFeatureFolders().flatMap(({ id }) => featureFolders.read(id));
    expect(entries.filter(row => kitTargets.has(row.target))).toEqual([]);
    expect(entries.filter(row => row.target.startsWith('@open-mercato/cezar-contract'))).toEqual([]);
    expect(entries.length).toBeLessThanOrEqual(433);
  });
});
