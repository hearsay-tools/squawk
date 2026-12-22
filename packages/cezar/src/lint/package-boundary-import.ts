import { posix } from 'node:path';
import { child, children, nameOf, stringOf, type AstRule, type EsNode } from './ast-rule.ts';

/**
 * Workspace packages import each other by workspace package name, never via relative paths across
 * `packages/<pkg>/` roots, and the service package (`packages/cezar/src/`) never imports
 * `@open-mercato/cezar-api-client` outside tests.
 */
const CROSS_PACKAGE_MESSAGE =
  'Import workspace packages by package name, never a relative path across package boundaries. A relative path reaches past the package\'s exports into its source, so its public surface stops being the boundary (hearsay-tools/squawk#4917).';
const API_CLIENT_MESSAGE =
  'The service package must not import @open-mercato/cezar-api-client outside tests. The client is for callers of the service; the server would depend on its own client (hearsay-tools/squawk#4917).';

const API_CLIENT_PKG = '@open-mercato/cezar-api-client';
const PACKAGE_SRC = /^packages\/[^/]+\/src\/.*\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_FILE = /\.(?:test|testkit)\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

function crossesPackageBoundary(file: string, specifier: string): boolean {
  if (!specifier.startsWith('.')) return false;
  const ownRoot = /^(?:packages|plugins)\/[^/]+\//.exec(file)?.[0];
  if (!ownRoot) return false;
  const resolved = posix.normalize(posix.join(posix.dirname(file), specifier));
  return resolved.startsWith('packages/') && !resolved.startsWith(ownRoot);
}

function isApiClientSpecifier(specifier: string): boolean {
  return specifier === API_CLIENT_PKG || specifier.startsWith(`${API_CLIENT_PKG}/`);
}

export const packageBoundaryImport: AstRule = {
  name: 'package-boundary-import',
  description: 'Cross-package relative imports and non-test service imports of api-client',
  applies: (file) => PACKAGE_SRC.test(file) && !TEST_FILE.test(file),
  create(report, context) {
    const isServiceProd = context.file.startsWith('packages/cezar/src/');
    const check = (source: EsNode | undefined, typeOnly: boolean) => {
      const specifier = stringOf(source);
      if (!source || !specifier) return;
      if (crossesPackageBoundary(context.path ?? context.file, specifier)) {
        report(source, CROSS_PACKAGE_MESSAGE);
      } else if (isServiceProd && !typeOnly && isApiClientSpecifier(specifier)) {
        report(source, API_CLIENT_MESSAGE);
      }
    };
    const staticDecl = (node: EsNode) => check(child(node, 'source'), node.importKind === 'type' || node.exportKind === 'type');
    return {
      ImportDeclaration: staticDecl,
      ExportNamedDeclaration: staticDecl,
      ExportAllDeclaration: staticDecl,
      ImportExpression(node) { check(child(node, 'source'), false); },
      TSImportType(node) {
        const arg = child(node, 'argument');
        check((arg ? child(arg, 'literal') : undefined) ?? child(node, 'source') ?? arg, true);
      },
      TSImportEqualsDeclaration(node) {
        const ref = child(node, 'moduleReference');
        if (ref?.type === 'TSExternalModuleReference') check(child(ref, 'expression'), node.importKind === 'type');
      },
      CallExpression(node) {
        if (nameOf(child(node, 'callee')) === 'require') check(children(node, 'arguments')[0], false);
      },
    };
  },
};
