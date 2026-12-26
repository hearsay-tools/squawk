import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contractRootImport, hint, scanRootImports as scanOriginalRootImports } from './lint/contract-root-import.ts';
import { contractShimProblems } from './lint/contract-shims.ts';

import { checkRule } from './lint/ast-rule.testkit.ts';

/** Every snippet runs through the oxlint rule and through `scanRootImports`, the runner's exemption reader, which share
 *  one set of visitors under two harnesses; both must report the same sites. */
function scanRootImports(file: string, source: string) {
  const expected = scanOriginalRootImports(file, source);
  const findings = checkRule(contractRootImport, `packages/cezar/src/${file}`, source);
  expect(findings).toHaveLength(expected.length);
  for (const [index, finding] of findings.entries()) expect(finding.message).toContain(hint(expected[index]!));
  return expected;
}

/**
 * The scanner behind `cez/contract-root-import` (hearsay-tools/cezarion#1237): contract values
 * load through module subpaths, never through a package root. `npm run lint` applies it to the
 * repository; these cases pin what it refuses and allows.
 */
const repo = join(import.meta.dirname, '../../..');

describe('scanning one file', () => {
  const R = '@open-mercato/cezar-contract';
  const kinds = (source: string) => scanRootImports('x.ts', source).map((site) => site.kind);

  it.each([
    [`import { a } from '${R}'`, 'value-import'],
    [`import { type A } from '${R}'`, 'value-import'],
    [`import '${R}'`, 'side-effect'],
    [`import * as c from '${R}'`, 'namespace'],
    [`import d from '${R}'`, 'default'],
    [`export { a } from '${R}'`, 're-export'],
    [`export * from '${R}'`, 're-export'],
    [`const m = await import('${R}')`, 'dynamic'],
    [`await vi.importActual('${R}')`, 'dynamic'],
    [`await vi.importMock('${R}')`, 'dynamic'],
    [`vi.mock('${R}')`, 'dynamic'],
    [`vi.mock('${R}', () => ({}))`, 'dynamic'],
    [`vi.doMock('${R}')`, 'dynamic'],
    [`vi.doMock('${R}', () => ({}))`, 'dynamic'],
    [`vi.mock(import('${R}'))`, 'dynamic'],
    [`vi['mock']('@open-mercato/cezar-api-client/index')`, 'dynamic'],
    [`import { a } from '${R}/index'`, 'value-import'],
    [`import { a } from "@open-mercato/cezar-api-client"`, 'value-import'],
    [`const m = await import(\`${R}\`)`, 'dynamic'],
    [`const t = typeof import('${R}')`, 'dynamic'],
    [`type T = X\nconst m = import('${R}')`, 'dynamic'],
    [`type T = X; const m = import('${R}')`, 'dynamic'],
    [`{ type T = X } const m = import('${R}')`, 'dynamic'],
    [`type T = X\nconst m = c ?\n  import('${R}') : d`, 'dynamic'],
  ])('refuses %s', (source, kind) => {
    expect(kinds(source)).toEqual([kind]);
    expect(kinds(source.replace(R, '@hearsay-tools/squawk/plugin/contract'))).toEqual([kind]);
  });

  it.each([
    `import type { A } from '${R}'`,
    `import type {\n  A,\n  B,\n} from '${R}'`,
    `export type { A } from '${R}'`,
    `export type X = import('${R}').X`,
    `import { a } from '${R}/workspace'`,
    `vi.mock('${R}/workspace')`,
    `vi.doMock(path, () => '${R}')`,
    `await vi.importActual()`,
    `vi.unmock('${R}')`,
    `other.mock('${R}')`,
    `vi[mock]('${R}')`,
    `const s = "import { a } from '${R}'"`,
    `const t = \`export * from '${R}'\``,
    `// import { a } from '${R}'`,
    `type T =\n  import('${R}').RunRecord`,
    `type T =\n  | A\n  | import('${R}').B`,
    `type T = {\n  a: A;\n  b: import('${R}').B;\n}`,
    `type T = Map<\n  string,\n  import('${R}').B\n>`,
    `export type M = typeof import('${R}')`,
    `declare type T = import('${R}').X`,
    `type T<X extends Foo<Bar>> = import('${R}').X`,
    `type T<X extends { a: A; b: B }> = import('${R}').X`,
  ])('allows %s', (source) => {
    expect(kinds(source)).toEqual([]);
    expect(kinds(source.replace(R, '@hearsay-tools/squawk/plugin/contract'))).toEqual([]);
  });

  it('names the specifiers and the line of a multi-line declaration', () => {
    expect(scanRootImports('x.ts', `const a = 1;\nimport {\n  b,\n  type C,\n  d as e,\n} from '${R}';`)).toEqual([
      { file: 'x.ts', line: 2, root: R, kind: 'value-import', names: ['b', 'type C', 'd'] },
    ]);
  });
});

describe('the diagnostic', () => {
  const site = (root: string, names: string[]) => scanRootImports('x.ts', `import { ${names.join(', ')} } from '${root}'`)[0]!;

  it('names the subpath that defines each value, for each root', () => {
    expect(hint(site('@hearsay-tools/squawk/plugin/contract', ['agentConfigFormatSchema']))).toContain(
      'agentConfigFormatSchema → @hearsay-tools/squawk/plugin/contract/agent-config',
    );
    expect(hint(site('@open-mercato/cezar-contract', ['agentConfigFormatSchema', 'type A']))).toBe(
      'value-import of @open-mercato/cezar-contract: agentConfigFormatSchema → @open-mercato/cezar-contract/agent-config, A → `import type` from the root',
    );
    expect(hint(site('@open-mercato/cezar-api-client', ['agentConfigFormatSchema', 'API_PREFIX', 'nothingByThisName']))).toBe(
      'value-import of @open-mercato/cezar-api-client: agentConfigFormatSchema → @open-mercato/cezar-api-client/contract/agent-config, ' +
        'API_PREFIX → @open-mercato/cezar-api-client/utils/project-scope, nothingByThisName → (no defining module found)',
    );
  });

  it('names only the kind and root of an import without names', () => {
    expect(hint(scanRootImports('x.ts', "import '@open-mercato/cezar-contract'")[0]!)).toBe('side-effect of @open-mercato/cezar-contract');
  });
});

describe('the api-client shims', () => {
  it('mirror the contract modules', () => {
    expect(contractShimProblems(repo)).toEqual([]);
  });
});
