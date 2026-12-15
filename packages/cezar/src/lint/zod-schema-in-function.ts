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
 * in its arguments are part of it. Only the schema builders in `BUILDERS` count, so helpers that
 * build no schema, such as `z.safeParse(schema, value)`, `z.toJSONSchema(schema)`, `z.config(…)` or
 * `z.prettifyError(…)`, are left out. The rule reads every zod import before it checks a call, so an
 * import below a function counts too.
 *
 * It reads names, not bindings: a local variable or parameter named like the imported `z` inside a
 * function counts as zod too. That is an accepted limit of a syntax rule; rename the local.
 */

const MESSAGE = 'A zod schema built inside a function is built again on every call. Move it to a module-level constant (hearsay-tools/squawk#4066).';
const ZOD_SOURCES = new Set(['zod', '@hearsay-tools/squawk/plugin']);
/** The zod calls that build a schema, at the root (`z.object`) or in a namespace (`z.coerce.string`,
 *  `z.iso.date`). Any other call, such as a parse, JSON Schema or error helper, builds none. */
const BUILDERS: ReadonlySet<string> = new Set([
  'string', 'number', 'bigint', 'boolean', 'date', 'symbol', 'undefined', 'null', 'void', 'any', 'unknown', 'never', 'nan',
  'literal', 'enum', 'nativeEnum', 'object', 'strictObject', 'looseObject', 'array', 'tuple', 'union', 'discriminatedUnion',
  'xor', 'intersection', 'record', 'partialRecord', 'looseRecord', 'map', 'set', 'function', 'lazy', 'promise', 'instanceof',
  'custom', 'refine', 'superRefine', 'check', 'preprocess', 'pipe', 'transform', 'codec', 'optional', 'nullable', 'nullish',
  'default', 'prefault', 'catch', 'readonly', 'success', 'keyof', 'templateLiteral', 'json', 'file', 'stringbool',
  'email', 'url', 'httpUrl', 'uuid', 'uuidv4', 'uuidv6', 'uuidv7', 'guid', 'cuid', 'cuid2', 'ulid', 'nanoid', 'xid', 'ksuid',
  'ipv4', 'ipv6', 'mac', 'cidrv4', 'cidrv6', 'base64', 'base64url', 'e164', 'jwt', 'emoji', 'hostname', 'hex', 'hash',
  'datetime', 'time', 'duration', 'int', 'int32', 'uint32', 'int64', 'uint64', 'float32', 'float64',
  'stringFormat', 'exactOptional', 'clone', 'fromJSONSchema',
]);
/** The zod namespaces that hold schema builders. Others, such as `z.regexes`, return no schema. */
const BUILDER_NAMESPACES: ReadonlySet<string> = new Set(['coerce', 'iso']);
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

const inScope = (file: string) => /^packages\/cezar\/src\/(?:core\/acp|runners)\/.+\.[cm]?tsx?$/.test(file)
  && !/\.(?:test|testkit)\.[cm]?tsx?$/.test(file);

/** Whether `node` is a schema builder call on one of the `zod` local names. */
function zodCall(node: EsNode, names: ReadonlySet<string>): boolean {
  if (node.type !== 'CallExpression') return false;
  const callee = child(node, 'callee');
  if (callee?.type !== 'MemberExpression' || callee.computed) return false;
  const method = nameOf(child(callee, 'property'));
  if (method === undefined || !BUILDERS.has(method)) return false;
  // A namespace builder such as `z.coerce.string()` or `z.iso.date()`: one schema namespace on `z`.
  let root = child(callee, 'object');
  if (root?.type === 'MemberExpression' && !root.computed) {
    if (!BUILDER_NAMESPACES.has(nameOf(child(root, 'property')) ?? '')) return false;
    root = child(root, 'object');
  }
  return names.has(nameOf(root) ?? '');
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

/** Adds the local names a zod import declares, value imports only, to `names`. */
function zodNames(node: EsNode, names: Set<string>): void {
  if (!ZOD_SOURCES.has(stringOf(child(node, 'source')) ?? '') || node.importKind === 'type') return;
  for (const specifier of children(node, 'specifiers')) {
    const local = nameOf(child(specifier, 'local'));
    if (!local || specifier.importKind === 'type') continue;
    if (specifier.type === 'ImportNamespaceSpecifier' || specifier.type === 'ImportDefaultSpecifier') names.add(local);
    if (specifier.type === 'ImportSpecifier' && nameOf(child(specifier, 'imported')) === 'z') names.add(local);
  }
}

export const zodSchemaInFunction: AstRule = {
  name: 'zod-schema-in-function',
  description: 'Build zod schemas in core/acp and runners as module constants, not per call (hearsay-tools/squawk#4066).',
  applies: inScope,
  create(report) {
    const names = new Set<string>();
    return {
      // Imports may stand anywhere at the top level; read them all before any call is checked.
      Program(node) { for (const statement of children(node, 'body')) if (statement.type === 'ImportDeclaration') zodNames(statement, names); },
      CallExpression(node) {
        if (zodCall(node, names) && perCall(node, names)) report(node, MESSAGE);
      },
    };
  },
};
