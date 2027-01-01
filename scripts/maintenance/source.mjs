import { parse } from '@babel/parser';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// Parse, never import or boot the target checkout. This inventories first-party sources,
// not arbitrary plugins a user might install or code built in dist/.
export function* sources(root) {
  const plugins = readdirSync(join(root, 'plugins'), { withFileTypes: true });
  const dirs = ['packages/cezar/src', ...plugins.filter(p => p.isDirectory()).map(p => `plugins/${p.name}/src`)];
  for (const dir of dirs) {
    const base = join(root, dir);
    if (dir.startsWith('plugins/') && !readdirSync(join(base, '..')).includes('src')) continue;
    for (const path of readdirSync(base, { recursive: true }).sort()) {
      const name = path.replaceAll('\\', '/');
      if (!/\.[cm]?[jt]sx?$/.test(name) || /(?:\.test(?:kit)?\.|\.d\.ts$|__fixtures__\/|^plugin\/test-kit)/.test(name)) continue;
      const file = dir.startsWith('plugins/') ? `${dir}/${name}` : name;
      yield parseSource(file, readFileSync(join(base, path), 'utf8'));
    }
  }
}

export function name(node) {
  if (['TSNonNullExpression', 'TSAsExpression', 'TSSatisfiesExpression'].includes(node?.type)) return name(node.expression);
  if (node?.type === 'PrivateName') return `#${node.id.name}`;
  if (node?.type === 'StringLiteral') return node.value;
  if (node?.property) return node.computed && node.property.type !== 'StringLiteral' ? undefined : name(node.property);
  return node?.name;
}

// Keep each local's initializer in its own block: an unrelated declaration in
// another function must not erase a tracked reference. Destructuring names the
// original property, including renamed fields and defaults.
function bind(scope, pattern, value) {
  if (pattern.type === 'Identifier') scope.set(pattern.name, value);
  if (pattern.type === 'AssignmentPattern') bind(scope, pattern.left, value);
  if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) {
      if (prop.value) bind(scope, prop.value, { type: 'MemberExpression', object: value, property: prop.key, computed: prop.computed });
    }
  }
}

export function resolveAlias(source, node, bound = [], seen = new Set()) {
  if (!node || seen.has(node)) return node;
  seen.add(node);
  if (node.type === 'Identifier') {
    const target = source.lookup(node);
    if (target) return resolveAlias(source, target, bound, seen);
  }
  if (node.type.startsWith('TS') && node.expression) return resolveAlias(source, node.expression, bound, seen);
  if (node.type.endsWith('CallExpression') && name(node.callee) === 'bind' && node.callee.object) {
    bound.unshift(...node.arguments.slice(1));
    return resolveAlias(source, node.callee.object, bound, seen);
  }
  return node;
}

export function parseSource(file, text) {
  const calls = [];
  const bindings = new Map();
  const functions = new Map();
  const imports = new Map();
  const assignments = [];
  const references = new Map();
  const parentOf = new WeakMap();
  const scopes = new WeakMap();
  function record(node, parent, parents) {
    if (parent) parentOf.set(node, parent);
    if (node.type === 'Identifier' || (node.type === 'StringLiteral' && ['CallExpression', 'MemberExpression', 'OptionalMemberExpression', 'ObjectProperty'].includes(parent?.type))) {
      const key = name(node);
      if (!references.has(key)) references.set(key, []);
      references.get(key).push(node);
    }
    if (node.params && (node.type.endsWith('Method') || node.type.includes('Function'))) {
      const local = new Map();
      for (const param of node.params) bind(local, param, undefined);
      scopes.set(node, local);
    }
    if (node.type === 'VariableDeclarator') {
      const scope = parents.findLast(p => p.type === 'BlockStatement' || p.type === 'Program');
      if (!scopes.has(scope)) scopes.set(scope, new Map());
      bind(scopes.get(scope), node.id, node.init);
    }
  }
  function lookup(node) {
    for (let p = parentOf.get(node); p; p = parentOf.get(p)) {
      const declarations = scopes.get(p);
      if (declarations?.has(node.name)) return declarations.get(node.name);
    }
  }
  function collect(node, owner, parent) {
    if (node.type === 'VariableDeclarator' && node.id.name) bindings.set(node.id.name, node.init);
    if (node.type === 'ImportDeclaration') {
      for (const spec of node.specifiers) {
        imports.set(spec.local.name, {
          from: node.source.value, imported: name(spec.imported), kind: spec.type,
          typeOnly: node.importKind === 'type' || spec.importKind === 'type',
        });
      }
    }
    if (node.type === 'AssignmentExpression') assignments.push(node);
    if (node.type === 'FunctionDeclaration' || node.type.endsWith('Method')) {
      owner = name(node.id ?? node.key);
      functions.set(owner, node);
    }
    if (node.type === 'ArrowFunctionExpression' && parent?.type === 'VariableDeclarator') owner = parent.id.name;
    return owner;
  }
  function visit(node, owner, parents) {
    if (!node?.type) return;
    record(node, parents.at(-1), parents);
    owner = collect(node, owner, parents.at(-1));
    if (node.type.endsWith('CallExpression')) calls.push({ node, owner, parents: [...parents] });
    parents.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) for (const child of value) visit(child, owner, parents);
      else if (value?.type) visit(value, owner, parents);
    }
    parents.pop();
  }
  try {
    const ast = parse(text, { sourceType: 'unambiguous', plugins: ['typescript', ...(file.endsWith('x') ? ['jsx'] : [])], attachComment: false });
    visit(ast.program, 'module', []);
  } catch (error) {
    throw new Error(`${file}: ${error.message}`);
  }
  return { file, calls, bindings, functions, imports, assignments, references, parentOf, lookup, code: node => text.slice(node.start, node.end) };
}

export function property(object, key) {
  const fields = object?.properties?.filter(p => name(p.key) === key);
  if (fields?.length !== 1 || fields[0].computed) return undefined;
  return fields[0].value;
}

// Compare parsed subtrees without locations, comments, quote style or type annotations.
export function same(a, b) {
  const shape = node => JSON.stringify(node, (key, value) =>
    ['start', 'end', 'loc', 'extra', 'typeAnnotation', 'returnType', 'typeParameters', 'typeArguments'].includes(key) ? undefined : value);
  return a !== undefined && shape(a) === shape(b);
}

export function compare(actual, expected, label) {
  const remaining = new Set(expected);
  const errors = [];
  for (const key of actual) if (!remaining.delete(key)) errors.push(`unreviewed or duplicate ${label}: ${key}`);
  for (const key of remaining) errors.push(`missing ${label}: ${key}`);
  return errors;
}

export function matches(node, expression) {
  return same(node, parseSource('policy.ts', `const expected = ${expression};`).bindings.get('expected'));
}

export function returned(fn) {
  const body = fn?.body;
  if (body?.type !== 'BlockStatement') return body;
  return body.body.at(-1)?.argument;
}
