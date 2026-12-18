import { child, type AstRule, type EsNode } from './ast-rule.ts';
import { propertyName } from './ast-syntax.ts';

/**
 * A test double that extends `GithubCiClient` and misses one read spawns a real `gh`
 * (hearsay-tools/squawk#5536). `ScriptedGithubCiClient` throws on an unscripted call instead. Every
 * double extends it, or builds one with `reply`.
 *
 * Static scope: test and testkit files under `packages/`. The testkit that owns the seam and lint
 * rule tests are exempt. The rule reports a class that extends `GithubCiClient`; it follows no alias.
 */

const SEAM = /(?:^|\/)ci-wait\/github-client\.testkit\.ts$/;
/** Lint rule tests spell violations on purpose. */
const LINT_DIR = 'packages/cezar/src/lint/';
const TEST_FILE = /\.(?:test|testkit)\.(?:[cm]?[jt]sx?)$/;

export const GITHUB_CI_CLIENT_TEST_DOUBLE_MESSAGE =
  'Extend ScriptedGithubCiClient from github-client.testkit.ts so that an unstubbed read fails fast instead of spawning gh (hearsay-tools/squawk#5536).';

/** Whether the rule reads `file`, a repository-relative path. */
function inScope(file: string): boolean {
  if (SEAM.test(file) || file.startsWith(LINT_DIR) || file.includes('/node_modules/')) return false;
  return file.startsWith('packages/') && TEST_FILE.test(file);
}

export const githubCiClientTestDouble: AstRule = {
  name: 'github-ci-client-test-double',
  description: 'A GithubCiClient test double extends ScriptedGithubCiClient (hearsay-tools/squawk#5536).',
  applies: inScope,
  create(report) {
    const check = (node: EsNode) => {
      const parent = child(node, 'superClass');
      if (parent && propertyName(parent) === 'GithubCiClient') report(parent, GITHUB_CI_CLIENT_TEST_DOUBLE_MESSAGE);
    };
    return { ClassDeclaration: check, ClassExpression: check };
  },
};
