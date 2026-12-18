import { describe, expect, it } from 'vitest';
import { ruleCases } from './ast-rule.testkit.ts';
import { githubCiClientTestDouble } from './github-ci-client-test-double.ts';

ruleCases(githubCiClientTestDouble, {
  file: 'packages/cezar/src/ci-wait/scheduling.test.ts',
  valid: [
    'class Scripted extends ScriptedGithubCiClient { watch() {} }',
    'const client = new ScriptedGithubCiClient({ reply })',
    'class Other extends Base {}',
    'class Plain {}',
    "const note = 'class X extends GithubCiClient {}'",
  ],
  invalid: [
    'class Github extends GithubCiClient { observe() {} }',
    'const Fixture = class extends GithubCiClient {}',
    'export class Held extends GithubCiClient { constructor() { super({}); } }',
  ],
});

describe('cez/github-ci-client-test-double scope', () => {
  it.each([
    ['packages/cezar/src/ci-wait/scheduling.test.ts', true],
    ['packages/cezar/src/features/github/workflow-run-client.test.ts', true],
    ['packages/cezar/src/workflows/ci-wait-conflict-parity.testkit.ts', true],
    ['packages/cezar/src/features/github/ci-wait/github-client.testkit.ts', false],
    ['packages/cezar/src/features/github/ci-wait/github.ts', false],
    ['packages/cezar/src/lint/github-ci-client-test-double.test.ts', false],
    ['scripts/qa-fixture.test.mjs', false],
  ])('reads %s: %s', (file, applies) => {
    expect(githubCiClientTestDouble.applies(file)).toBe(applies);
  });
});
