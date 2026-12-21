import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { child, children, nameOf, stringOf, type AstRule, type EsNode } from './ast-rule.ts';
import { propertyName, unwrap } from './ast-syntax.ts';
import { repoRoot } from './source-rule.ts';

/**
 * Web tests should route HTTP traffic through the injectable transport seam (`installApiRoutes` or
 * `setApiTransport`, hearsay-tools/squawk#5638) instead of stubbing or spying on global `fetch`.
 *
 * Static scope: `.test.*` and `.testkit.*` JS/TS files under `packages/web/src/` (except
 * `packages/web/src/test/` harness tests and `packages/web/src/api/transport.test.ts`, which tests
 * the transport seam's own `globalThis.fetch` fallback) and under
 * `packages/cezar/src/features/<feature>/screen-src/`.
 *
 * The rule reports:
 * - `*.stubGlobal('fetch', …)`
 * - `*.spyOn(globalThis | window | global, 'fetch')`
 * - `(globalThis | window | global).fetch = …` or `(globalThis | window | global)['fetch'] = …`
 * - `Object.defineProperty(globalThis | window | global, 'fetch', …)`
 *
 * `web-test-global-fetch.baseline.json` holds the files that had sites when the rule landed, each
 * with its site count. It only shrinks: a file with fewer sites than its count is reported until
 * the count is lowered, and CI's baseline-growth gate refuses a new or raised entry.
 */

export const webTestGlobalFetchFile = 'packages/cezar/src/lint/web-test-global-fetch.baseline.json';

const TEST_FILE = /\.(?:test|testkit)\.[cm]?[jt]sx?$/;
const WEB_SRC = 'packages/web/src/';
const WEB_TEST_DIR = 'packages/web/src/test/';
const TRANSPORT_TEST = 'packages/web/src/api/transport.test.ts';
const FEATURE_SCREEN_SRC = /^packages\/cezar\/src\/features\/[^/]+\/screen-src\//;
const GLOBAL_OBJECTS = new Set(['globalThis', 'window', 'global']);

export const WEB_TEST_GLOBAL_FETCH_MESSAGE =
  'Use installApiRoutes(...) from packages/web/src/test/fetch-routes.ts or setApiTransport(...) from packages/web/src/api/transport.ts ' +
  'instead of stubbing or spying on global fetch (hearsay-tools/squawk#5638).';

const applies = (file: string): boolean => {
  if (file.includes('/node_modules/') || !TEST_FILE.test(file)) return false;
  if (file.startsWith(WEB_SRC)) return !file.startsWith(WEB_TEST_DIR) && file !== TRANSPORT_TEST;
  return FEATURE_SCREEN_SRC.test(file);
};

const isGlobalObject = (node: EsNode | undefined): boolean => {
  const name = nameOf(unwrap(node));
  return name !== undefined && GLOBAL_OBJECTS.has(name);
};

const isFetchName = (node: EsNode | undefined): boolean => stringOf(unwrap(node)) === 'fetch';

function isGlobalFetchCall(node: EsNode): boolean {
  const callee = unwrap(child(node, 'callee'));
  if (callee?.type !== 'MemberExpression') return false;
  const method = propertyName(callee);
  const args = children(node, 'arguments');
  if (method === 'stubGlobal') return isFetchName(args[0]);
  if (method === 'spyOn') return isGlobalObject(args[0]) && isFetchName(args[1]);
  if (method === 'defineProperty') {
    return nameOf(unwrap(child(callee, 'object'))) === 'Object' && isGlobalObject(args[0]) && isFetchName(args[1]);
  }
  return false;
}

function isGlobalFetchAssignment(node: EsNode): boolean {
  const left = unwrap(child(node, 'left'));
  return left?.type === 'MemberExpression' && isGlobalObject(child(left, 'object')) && propertyName(left) === 'fetch';
}

export function readWebTestGlobalFetchBaseline(path = join(repoRoot, webTestGlobalFetchFile)): Record<string, number> {
  return (JSON.parse(readFileSync(path, 'utf8')) as { files: Record<string, number> }).files;
}

/** The rule over `baseline`, the allowed site count per file; the repository's baseline by default. */
export function webTestGlobalFetchRule(baseline?: Record<string, number>): AstRule {
  let listed = baseline;
  return {
    name: 'web-test-global-fetch',
    description: 'Web tests use installApiRoutes or setApiTransport instead of stubbing or spying on global fetch (hearsay-tools/squawk#5638).',
    applies,
    create(report, { file }) {
      const allowed = (listed ??= readWebTestGlobalFetchBaseline())[file] ?? 0;
      const sites: EsNode[] = [];
      return {
        CallExpression(node: EsNode) {
          if (isGlobalFetchCall(node)) sites.push(node);
        },
        AssignmentExpression(node: EsNode) {
          if (isGlobalFetchAssignment(node)) sites.push(node);
        },
        'Program:exit'(program: EsNode) {
          for (const site of sites.slice(allowed)) report(site, WEB_TEST_GLOBAL_FETCH_MESSAGE);
          if (sites.length < allowed) {
            report(
              program,
              `${webTestGlobalFetchFile} lists ${allowed} global fetch stubs for this file, but it has ${sites.length}. Lower the count, or remove the entry at 0.`,
              { line: 1, column: 0 },
            );
          }
        },
      };
    },
  };
}

export const webTestGlobalFetch = webTestGlobalFetchRule();

/** Baseline entries whose file is gone, out of scope, or has a non-positive/non-integer count; oxlint reports the rest. */
export function staleWebTestGlobalFetches(root = repoRoot): string[] {
  return Object.entries(readWebTestGlobalFetchBaseline(join(root, webTestGlobalFetchFile))).flatMap(([file, count]) =>
    applies(file) && existsSync(join(root, file)) && Number.isInteger(count) && count > 0 ? [] : [
      `${webTestGlobalFetchFile} cez/web-test-global-fetch: stale or invalid entry ${file} (${count}); remove it`,
    ]);
}
