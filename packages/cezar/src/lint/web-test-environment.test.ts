import { describe, expect, it } from 'vitest';
import { checkRule } from './ast-rule.testkit.ts';
import { featurePath } from './screen-source.ts';
import {
  DUPLICATE_WEB_TEST_ENV_MESSAGE,
  INVALID_WEB_TEST_ENV_MESSAGE,
  JEST_WEB_TEST_ENV_MESSAGE,
  JSDOM_REASON_WEB_TEST_ENV_MESSAGE,
  MISSING_WEB_TEST_ENV_MESSAGE,
  webTestEnvironment,
} from './web-test-environment.ts';

// Split directive tokens in fixture strings so Vitest's raw-text `detectCodeBlock` scan does not
// treat fixture samples inside this file as pragmas for this test suite.
const VITEST_ENV = `${'@'}vitest-environment`;
const JEST_ENV = `${'@'}jest-environment`;

const file = 'packages/web/src/lib/pure-helper.test.ts';
const findings = (source: string, at = file) => checkRule(webTestEnvironment, at, source);

describe('web-test-environment (hearsay-tools/squawk#5788)', () => {
  it.each([
    ['line comment node directive', `// ${VITEST_ENV} node\nexport const x = 1;\n`],
    ['block comment node directive', `/* ${VITEST_ENV} node */\nexport const x = 1;\n`],
    ['leading docblock before node directive', `/** Doc */\n// ${VITEST_ENV} node\nexport const x = 1;\n`],
    ['jsdom with double-dash reason', `// ${VITEST_ENV} jsdom -- uses localStorage\nexport const x = 1;\n`],
    ['jsdom with colon reason', `// ${VITEST_ENV} jsdom: uses renderHook\nexport const x = 1;\n`],
    ['jsdom in multi-line docblock with reason', `/**\n * ${VITEST_ENV} jsdom -- uses document\n */\nexport const x = 1;\n`],
    ['node directive with separate environment-options comment', `// ${VITEST_ENV} node\n// ${VITEST_ENV}-options {}\nexport const x = 1;\n`],
  ])('passes %s', (_case, source) => {
    expect(findings(source)).toEqual([]);
  });

  it.each([
    ['missing directive', 'export const x = 1;\n', 1, MISSING_WEB_TEST_ENV_MESSAGE],
    ['directive inside string literal only', `const s = '// ${VITEST_ENV} node';\n`, 1, MISSING_WEB_TEST_ENV_MESSAGE],
    ['environment-options comment alone', `// ${VITEST_ENV}-options {}\nexport const x = 1;\n`, 1, MISSING_WEB_TEST_ENV_MESSAGE],
    ['bare jsdom directive without reason', `// ${VITEST_ENV} jsdom\nexport const x = 1;\n`, 1, JSDOM_REASON_WEB_TEST_ENV_MESSAGE],
    ['jsdom directive with punctuation only', `// ${VITEST_ENV} jsdom --   \nexport const x = 1;\n`, 1, JSDOM_REASON_WEB_TEST_ENV_MESSAGE],
    ['jest-environment directive', `// ${JEST_ENV} node\nexport const x = 1;\n`, 1, JEST_WEB_TEST_ENV_MESSAGE],
    ['missing environment name', `// ${VITEST_ENV}\nexport const x = 1;\n`, 1, INVALID_WEB_TEST_ENV_MESSAGE],
    ['equals separator instead of whitespace', `// ${VITEST_ENV}=node\nexport const x = 1;\n`, 1, INVALID_WEB_TEST_ENV_MESSAGE],
    ['unknown environment happy-dom', `// ${VITEST_ENV} happy-dom\nexport const x = 1;\n`, 1, INVALID_WEB_TEST_ENV_MESSAGE],
    ['malformed suffix jsdom-foo', `// ${VITEST_ENV} jsdom-foo -- reason\nexport const x = 1;\n`, 1, INVALID_WEB_TEST_ENV_MESSAGE],
  ])('refuses %s', (_case, source, line, message) => {
    expect(findings(source)).toEqual([{ line, message }]);
  });

  it('refuses duplicate directives in one file', () => {
    expect(findings(`// ${VITEST_ENV} node\n// ${VITEST_ENV} jsdom -- uses document\nexport const x = 1;\n`)).toEqual([
      { line: 2, message: DUPLICATE_WEB_TEST_ENV_MESSAGE },
    ]);
  });

  it.each([
    ['packages/web/src/api/client.test.ts', true],
    ['packages/web/src/test/css-rules.test.ts', true],
    ['packages/cezar/src/features/automations/screen-src/editor-draft.test.ts', true],
    ['packages/web/src/components/button.test.tsx', false],
    ['packages/cezar/src/features/automations/screen-src/editor.test.tsx', false],
    ['packages/web/src/lib/pure-helper.ts', false],
    ['packages/web/e2e/smoke.e2e.ts', false],
    ['packages/cezar/src/features/automations/service.test.ts', false],
    ['packages/cezar/src/lint/web-test-environment.test.ts', false],
    ['plugins/reports/test/reports-server.test.ts', false],
    ['plugins/reports/test/reports-screen.test.tsx', false],
    ['plugins/reports/src/screen/helper.test.ts', false],
    ['packages/web/src/node_modules/pkg/foo.test.ts', false],
  ])('applies(%s) -> %s', (path, expected) => {
    expect(webTestEnvironment.applies(featurePath(path), path)).toBe(expected);
  });
});
