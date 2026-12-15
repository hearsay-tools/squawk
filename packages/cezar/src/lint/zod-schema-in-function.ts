import { child, children, nameOf, stringOf, type AstRule, type EsNode } from './ast-rule.ts';

/**
 * Zod schemas in the ACP core and the runners are module constants (hearsay-tools/squawk#4066).
 * These functions run once per wire frame. Building a schema costs about 50 times a parse with a
 * prebuilt one, so a schema built inside a per-frame function made the mapper slow enough to bring
 * the Antigravity mapper robustness test near its timeout.
 *
 * Static scope: product files (not tests or testkits) under `packages/cezar/src/core/acp/` and
 * `packages/cezar/src/runners/`. The rule reports a call such as `z.object(…)` or `z.string()` on a
 * `z` imported from `zod` or `@hearsay-tools/squawk/plugin` when the call stands inside a function,
 * a method or an instance field or accessor initializer, including namespace builders such as
 * `z.coerce.string()`. It reports the outermost call once; the schemas nested
 * in its arguments are part of it. Helpers that build no schema are left out: error helpers such as
 * `z.prettifyError(…)`, and parse helpers such as `z.safeParse(schema, value)` that reuse one.
 *
 * It reads names, not bindings: a local variable or parameter named like the imported `z` inside a
 * function counts as zod too. That is an accepted limit of a syntax rule; rename the local.
 */

const MESSAGE = 'A zod schema built inside a function is built again on every call. Move it to a module-level constant (hearsay-tools/squawk#4066).';
const ZOD_SOURCES = new Set(['zod', '@hearsay-tools/squawk/plugin']);
/** Calls that read or use a schema, or format an error, and build none. */
const NOT_BUILDERS = /^(?:parse|decode|encode|safeParse|safeDecode|safeEncode)(?:Async)?$|Error$/;
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

const inScope = (file: string) => /^packages\/cezar\/src\/(?:core\/acp|runners)\/.+\.[cm]?tsx?$/.test(file)
  && !/\.(?:test|testkit)\.[cm]?tsx?$/.test(file);

/** Whether `node` is a schema builder call on one of the `zod` local names. */
function zodCall(node: EsNode, names: ReadonlySet<string>): boolean {
  if (node.type !== 'CallExpression') return false;
  const callee = child(node, 'callee');
  if (callee?.type !== 'MemberExpression' || callee.computed) return false;
  const method = nameOf(child(callee, 'property'));
  // A namespace builder such as `z.coerce.string()` or `z.iso.date()` hangs off the same root.
  let root = child(callee, 'object');
  while (root?.type === 'MemberExpression' && !root.computed) root = child(root, 'object');
  return names.has(nameOf(root) ?? '') && method !== undefined && !NOT_BUILDERS.test(method);
}

/** Whether the call runs per call or per instance: inside a function or a non-static class field or accessor. */
function perCall(node: EsNode, names: ReadonlySet<string>): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (zodCall(parent, names)) return false;
    if (FUNCTIONS.has(parent.type)) return true;
    if ((parent.type === 'PropertyDefinition' || parent.type === 'AccessorProperty') && !parent.static) return true;
  }
  return false;
}

export const zodSchemaInFunction: AstRule = {
  name: 'zod-schema-in-function',
  description: 'Build zod schemas in core/acp and runners as module constants, not per call (hearsay-tools/squawk#4066).',
  applies: inScope,
  create(report) {
    const names = new Set<string>();
    return {
      ImportDeclaration(node) {
        if (!ZOD_SOURCES.has(stringOf(child(node, 'source')) ?? '') || node.importKind === 'type') return;
        for (const specifier of children(node, 'specifiers')) {
          const local = nameOf(child(specifier, 'local'));
          if (!local || specifier.importKind === 'type') continue;
          if (specifier.type === 'ImportNamespaceSpecifier' || specifier.type === 'ImportDefaultSpecifier') names.add(local);
          if (specifier.type === 'ImportSpecifier' && nameOf(child(specifier, 'imported')) === 'z') names.add(local);
        }
      },
      CallExpression(node) {
        if (zodCall(node, names) && perCall(node, names)) report(node, MESSAGE);
      },
    };
  },
};
