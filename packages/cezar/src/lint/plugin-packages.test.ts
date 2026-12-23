import { describe, expect, it } from 'vitest';
import { checkRule, ruleCases } from './ast-rule.testkit.ts';
import { bundledFeatureImport } from './bundled-feature-import.ts';
import { featureFolderEscape } from './feature-folder-escape.ts';
import { invalidKebabPaths } from './kebab-filenames.ts';
import { packageBoundaryImport } from './package-boundary-import.ts';
import { AST_RULES } from './plugin.ts';
import { featurePath } from './screen-source.ts';

const own = '@hearsay-tools/squawk-plugin-reports';
const contract = '@hearsay-tools/squawk/plugin/contract';

it.each([
  ['src/a.ts', 'a.ts'], ['src/screen/a.tsx', 'screen-src/a.tsx'], ['test/a.test.ts', 'a.test.ts'], ['test/a.test.tsx', 'screen-src/a.test.tsx'],
])('applies to plugins/reports/%s every rule of a bundled feature, except the product layers', (file, bundled) => {
  const names = (path: string) => AST_RULES.filter(rule => rule.applies(featurePath(path), path)).map(rule => rule.name);
  expect(names(`plugins/reports/${file}`)).toEqual(names(`packages/cezar/src/features/automations/${bundled}`).filter(name => name !== 'layer-import'));
});

describe('a plugin package keeps to published entries', () => {
  ruleCases(featureFolderEscape, {
    file: 'plugins/reports/src/index.ts',
    valid: ["import './constants.ts';", "import '@hearsay-tools/squawk/plugin'; import 'node:fs';", `import '${contract}/reports';`],
    invalid: ["import '../../../packages/cezar/src/runs/run-store.ts';", "import '../../../packages/cezar/src/features/jobs/index.ts';", "import '../test/kit.ts';",
      "import '@hearsay-tools/squawk/runs/run-store';", "import '@wjarka/cezarion/plugin';", "import 'zod';", "import './screen/index.tsx';", `import '${own}';`],
  });
  ruleCases(featureFolderEscape, {
    file: 'plugins/reports/src/constants.ts',
    valid: ['export const MAX = 1;', 'const MAX = 1; export { MAX };'],
    invalid: ["import 'zod';", "import type { Report } from './contract.ts';", "export * from './contract.ts';", "import('./contract.ts');", "require('./contract.ts');"],
  });
  ruleCases(featureFolderEscape, {
    file: 'plugins/reports/src/screen/view.tsx',
    valid: ["import '../constants.ts';", "import type { Report } from '../contract.ts';", "import './style.css'; import './nested/row.tsx';", "import '@hearsay-tools/squawk/cockpit-kit';"],
    invalid: ["import { schema } from '../contract.ts';", "import { type Report, schema } from '../contract.ts';", "import type { Index } from '../reports-index.ts';", "import '../index.ts';",
      "import '../../../../packages/web/src/components/ui/button.tsx';", "import '@hearsay-tools/squawk/plugin';", "import 'vitest';"],
  });
  ruleCases(featureFolderEscape, {
    file: 'plugins/reports/test/reports.test.ts',
    valid: [`import '${own}';`, "import 'vitest'; import '@hearsay-tools/squawk/plugin/test';", "import '../src/index.ts'; import './helper.ts';"],
    invalid: ["import '../src/screen/x';", `import '${own}/screen';`, "import '@hearsay-tools/squawk-plugin-notes';", "import '../../notes/src/index.ts';",
      "import '../../../packages/cezar/src/plugin/test-kit.ts';", "import 'hono';"],
  });
  ruleCases(featureFolderEscape, {
    file: 'plugins/reports/test/screen.test.tsx',
    valid: [`import '${own}/screen';`, "import '../src/constants.ts'; import '../src/screen/style.css?raw';", "import 'vitest'; import '@testing-library/react'; import '@hearsay-tools/squawk/cockpit-kit/test';"],
    invalid: ["import '../src/index.ts';", `import '${own}';`, "import '@hearsay-tools/squawk/plugin/test';", "import '../../../packages/web/src/test/fetch-routes.ts';"],
  });

  it('keeps the test entries out of a bundled feature folder', () => {
    const file = 'packages/cezar/src/features/automations/index.ts';
    for (const name of [own, 'vitest', '@hearsay-tools/squawk/plugin/test']) expect(checkRule(featureFolderEscape, file, `import '${name}';`)).toHaveLength(1);
  });
});

it('names the real folder in each finding', () => {
  const from = (file: string, code: string) => checkRule(featureFolderEscape, file, code)[0]!.message;
  expect(from('plugins/reports/src/a.ts', "import 'zod';")).toContain('leaves plugins/reports/src/.');
  expect(from('plugins/reports/src/screen/a.tsx', "import 'zod';")).toContain("outside plugins/reports/src/screen/'s browser boundary");
  expect(checkRule(bundledFeatureImport, 'packages/cezar/src/server/a.ts', "import '../../../../plugins/reports/src/index.ts';")[0]!.message)
    .toContain('plugins/reports/src/index.ts is inside plugins/reports/.');
});

ruleCases(bundledFeatureImport, {
  file: 'packages/cezar/src/server/a.ts', valid: ["import '../plugin/index.ts';"],
  invalid: ["import '../../../../plugins/reports/src/index.ts';", `import '${own}';`, `import '${own}/screen';`],
});
ruleCases(bundledFeatureImport, {
  file: 'plugins/reports/src/a.ts', valid: ["import './index.ts';"],
  invalid: ["import '../../../packages/cezar/src/features/jobs/index.ts';", "import '../../notes/src/index.ts';"],
});
ruleCases(packageBoundaryImport, {
  file: 'plugins/reports/src/a.ts', valid: ["import './b.ts';"], invalid: ["import '../../../packages/contract/src/reports.ts';"],
});

it('checks each name in a plugin package', () => {
  expect(invalidKebabPaths(['plugins/reports/src/a-b.ts', 'plugins/reports/src/Bad_Name.ts', 'plugins/reports/test/badName.test.tsx']))
    .toEqual([expect.stringContaining('plugins/reports/src/Bad_Name.ts:1'), expect.stringContaining('plugins/reports/test/badName.test.tsx:1')]);
});
