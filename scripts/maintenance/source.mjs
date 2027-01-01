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

export function parseSource(file, text) {
  const calls = [];
  const bindings = new Map();
  const functions = new Map();
  const imports = new Map();
  const aliases = new Map();
  const assignments = [];
  const references = new Set();
  function collect(node, owner, parent) {
    if (node.type === 'VariableDeclarator' && node.id.name) bindings.set(node.id.name, node.init);
    if (node.type === 'ImportDeclaration') {
      for (const spec of node.specifiers) imports.set(spec.local.name, { from: node.source.value, imported: name(spec.imported) });
    }
    if (node.type === 'AssignmentExpression') assignments.push(node);
    if (node.type === 'VariableDeclarator' && node.id.type === 'ObjectPattern') {
      for (const p of node.id.properties) if (p.value?.name) aliases.set(p.value.name, name(p.key));
    }
    if (node.type === 'FunctionDeclaration' || node.type.endsWith('Method')) {
      owner = name(node.id ?? node.key);
      functions.set(owner, node);
    }
    if (node.type === 'ArrowFunctionExpression' && parent?.type === 'VariableDeclarator') owner = parent.id.name;
    return owner;
  }
  function visit(node, owner, parents) {
    if (!node?.type) return;
    if (node.type === 'Identifier') references.add(node.name);
    if (node.type === 'StringLiteral' && ['CallExpression', 'MemberExpression', 'ObjectProperty'].includes(parents.at(-1)?.type)) references.add(node.value);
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
  return { file, calls, bindings, functions, imports, aliases, assignments, references, code: node => text.slice(node.start, node.end) };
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
