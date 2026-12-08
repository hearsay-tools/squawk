'use strict';

// Browser specs must stay exportable to Squeal's shared results (hearsay-tools/squawk#4768, hearsay-tools/squawk#5100).
// `squeal ci export` leaves out a spec that read a repository path the clean export checkout does
// not have, and Squeal refuses to record results when a spec reads a new missing path every run.
// Three patterns did that, and these tests keep them out of packages/web/e2e:
// - a Vite fixture folder created under packages/web/.e2e-fixtures/: vite-fixture.ts keeps the
//   files in a temp folder and loads them under that path without writing there;
// - a per-run Vite fixture name (such as `${process.pid}`): the virtual URL folder must have a
//   fixed name per spec;
// - the served project's data folder derived from servedRoot() with project-paths.ts, which reads
//   the clone's .git: servedDataDir() reads the folder from the test-env descriptor.
// The squeal-export job's coverage check (squeal-e2e-coverage.cjs) catches the other causes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { parse } = require('@babel/parser');

const repoRoot = path.join(__dirname, '..', '..');
const e2eDir = path.join(repoRoot, 'packages', 'web', 'e2e');
/** The two files that own the fixture folder path. */
const FIXTURE_OWNERS = new Set(['vite-fixture.ts', 'fixtures/vite-server.mjs']);
const SOURCE = /\.(?:ts|tsx|mts|mjs|js|cjs)$/;
const VALID_FIXTURE_NAME = /^[\w.-]+$/;
const VITE_FIXTURE_CALLS = new Set(['spawnViteFixture', 'viteFixturePath']);
const WRAPPER_TYPES = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression', 'ParenthesizedExpression']);

function sources(dir = e2eDir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(path.join(dir, entry.name), rel);
    return SOURCE.test(entry.name) ? [rel] : [];
  });
}

function unwrap(node) {
  let current = node;
  while (current && WRAPPER_TYPES.has(current.type)) current = current.expression;
  return current;
}

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkAst(item, visit);
    return;
  }
  if (typeof node.type !== 'string') return;
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (key !== 'loc' && key !== 'start' && key !== 'end') walkAst(value, visit);
  }
}

function recordBinding(bindings, name, entry) {
  const list = bindings.get(name) ?? [];
  list.push(entry);
  bindings.set(name, list);
}

const NAMED_BINDING_DECLS = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ClassDeclaration',
  'ClassExpression',
  'TSEnumDeclaration',
]);

function collectPatternNames(pattern, bindings) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') recordBinding(bindings, pattern.name, null);
  else if (pattern.type === 'AssignmentPattern') collectPatternNames(pattern.left, bindings);
  else if (pattern.type === 'RestElement') collectPatternNames(pattern.argument, bindings);
  else if (pattern.type === 'TSParameterProperty') collectPatternNames(pattern.parameter, bindings);
  else if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) collectPatternNames(prop.type === 'RestElement' ? prop.argument : prop.value, bindings);
  } else if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements) collectPatternNames(el, bindings);
  }
}

function collectImportBindings(node, bindings, callNames, namespaces) {
  const fromFixture = /(?:^|\/)vite-fixture(?:\.[cm]?[jt]s)?$/.test(node.source.value);
  for (const spec of node.specifiers) {
    recordBinding(bindings, spec.local.name, null);
    if (!fromFixture) continue;
    if (spec.type === 'ImportNamespaceSpecifier') namespaces.add(spec.local.name);
    else if (spec.type === 'ImportSpecifier' && VITE_FIXTURE_CALLS.has(spec.imported.name ?? spec.imported.value)) {
      callNames.add(spec.local.name);
    }
  }
}

function collectBindings(ast) {
  const bindings = new Map();
  const callNames = new Set(VITE_FIXTURE_CALLS);
  const namespaces = new Set();
  walkAst(ast, (node) => {
    if (node.type === 'ImportDeclaration') {
      collectImportBindings(node, bindings, callNames, namespaces);
    } else if (node.type === 'VariableDeclaration') {
      for (const decl of node.declarations) {
        if (decl.id.type === 'Identifier') recordBinding(bindings, decl.id.name, node.kind === 'const' ? decl.init : null);
        else collectPatternNames(decl.id, bindings);
      }
    } else if (node.type === 'CatchClause' && node.param) {
      collectPatternNames(node.param, bindings);
    }
    if (NAMED_BINDING_DECLS.has(node.type) && node.id?.type === 'Identifier') {
      recordBinding(bindings, node.id.name, null);
    }
    if (Array.isArray(node.params)) {
      for (const param of node.params) collectPatternNames(param, bindings);
    }
  });
  const constInits = new Map();
  for (const [name, list] of bindings) {
    if (list.length === 1 && list[0]) constInits.set(name, list[0]);
  }
  return { constInits, callNames, namespaces };
}

function isFixedStringNode(node, constInits, seen = new Set()) {
  const value = unwrap(node);
  if (!value) return false;
  if (value.type === 'StringLiteral') return VALID_FIXTURE_NAME.test(value.value);
  if (value.type === 'TemplateLiteral') {
    return value.expressions.length === 0 && VALID_FIXTURE_NAME.test(value.quasis[0]?.value.cooked ?? '');
  }
  if (value.type === 'Identifier' && !seen.has(value.name) && constInits.has(value.name)) {
    seen.add(value.name);
    return isFixedStringNode(constInits.get(value.name), constInits, seen);
  }
  return false;
}

function isNameKey(key) {
  return (key.type === 'Identifier' && key.name === 'name')
    || (key.type === 'StringLiteral' && key.value === 'name');
}

function hasFixedFixtureName(node, constInits) {
  const value = unwrap(node);
  if (value?.type !== 'ObjectExpression') return false;
  let nameProp = null;
  for (const prop of value.properties) {
    if (prop.type === 'SpreadElement' || prop.computed) nameProp = null;
    else if (prop.type === 'ObjectMethod' && isNameKey(prop.key)) nameProp = null;
    else if (prop.type === 'ObjectProperty' && isNameKey(prop.key)) nameProp = prop;
  }
  return Boolean(nameProp) && isFixedStringNode(nameProp.value, constInits);
}

function isViteFixtureCall(callee, callNames, namespaces) {
  const target = unwrap(callee);
  if (target?.type === 'Identifier') return callNames.has(target.name);
  if (target?.type === 'MemberExpression' && !target.computed && target.object.type === 'Identifier' && target.property.type === 'Identifier') {
    return namespaces.has(target.object.name) && VITE_FIXTURE_CALLS.has(target.property.name);
  }
  return false;
}

function viteFixtureNameProblems(rel, text) {
  if (FIXTURE_OWNERS.has(rel) || !/\b(?:spawnViteFixture|viteFixturePath|vite-fixture)\b/.test(text)) return [];
  const plugins = ['typescript', ...(rel.endsWith('.tsx') || rel.endsWith('.jsx') ? ['jsx'] : [])];
  const ast = parse(text, { sourceType: 'unambiguous', plugins });
  const { constInits, callNames, namespaces } = collectBindings(ast);
  let bad = false;
  walkAst(ast, (node) => {
    if ((node.type === 'CallExpression' || node.type === 'OptionalCallExpression')
      && isViteFixtureCall(node.callee, callNames, namespaces)
      && !hasFixedFixtureName(node.arguments[0], constInits)) {
      bad = true;
    }
  });
  return bad
    ? ['passes a non-fixed Vite fixture name: pass { name: ... } with a fixed string literal (or const) per spec so Squeal records results']
    : [];
}

/** Problems in one e2e source file, as messages. */
function exportProblems(rel, text) {
  const problems = [];
  if (!FIXTURE_OWNERS.has(rel) && text.includes('.e2e-fixtures')) {
    problems.push('names .e2e-fixtures: start the page with spawnViteFixture({ name, html, tsx }) and open viteFixturePath()');
  }
  problems.push(...viteFixtureNameProblems(rel, text));
  if (/\bservedRoot\b/.test(text) && /\b(?:projectPaths|readProjectPath|dataReadDirs|readDataPath)\(/.test(text)) {
    problems.push('derives a project data folder beside servedRoot(): read servedDataDir() instead');
  }
  return problems;
}

test('the guard flags all three patterns and passes their replacements', () => {
  assert.equal(exportProblems('a.e2e.ts', "const dir = resolve(webRoot, '.e2e-fixtures', name)").length, 1);
  assert.equal(exportProblems('vite-fixture.ts', "return `/.e2e-fixtures/${name}/index.html`").length, 0);
  assert.equal(exportProblems('a.e2e.ts', 'const fixtureName = `completion-${process.pid}`\nspawnViteFixture({ name: fixtureName, html, tsx })').length, 1);
  assert.equal(exportProblems('a.e2e.ts', 'spawnViteFixture({ name: `ci-${Date.now()}`, html, tsx })').length, 1);
  assert.equal(exportProblems('a.e2e.ts', "let fixtureName = 'completion-controls'\nviteFixturePath({ name: fixtureName })").length, 1);
  assert.equal(exportProblems('a.e2e.ts', "import { spawnViteFixture as start } from './vite-fixture'\nstart({ name: `x-${process.pid}`, html, tsx })").length, 1);
  assert.equal(exportProblems('a.e2e.ts', "const f = { name: 'fixed', html, tsx }\nf.name = String(process.pid)\nspawnViteFixture(f)").length, 1);
  assert.equal(exportProblems('a.e2e.ts', "const fixtureName = 'fixed'\nconst helper = { start(fixtureName: string) { spawnViteFixture({ name: fixtureName, html, tsx }) } }").length, 1);
  assert.equal(exportProblems('a.e2e.ts', "const fixtureName = 'fixed'\nclass Helper { constructor(public fixtureName: string) { spawnViteFixture({ name: fixtureName, html, tsx }) } }").length, 1);
  assert.equal(exportProblems('a.e2e.ts', "spawnViteFixture({ name: 'fixed', get name() { return String(process.pid) }, html, tsx })").length, 1);
  assert.equal(exportProblems('a.e2e.ts', "spawnViteFixture({ name: 'fixed', [key]: String(process.pid), html, tsx })").length, 1);
  assert.equal(exportProblems('a.e2e.ts', "spawnViteFixture({ name: 'fixed', ...override })").length, 1);
  assert.equal(exportProblems('a.e2e.ts', "const fixtureName = 'completion-controls'\nspawnViteFixture({ name: fixtureName, html, tsx })\nviteFixturePath({ name: fixtureName })").length, 0);
  assert.equal(exportProblems('a.e2e.ts', "const name = `completion-strip`\nspawnViteFixture({ name, html, tsx })").length, 0);
  assert.equal(exportProblems('a.e2e.ts', "spawnViteFixture({ ...base, name: 'run-header-ci-wait' })").length, 0);
  assert.equal(exportProblems('a.e2e.ts', 'const dataDir = projectPaths(servedRoot()).write').length, 1);
  assert.equal(exportProblems('a.e2e.ts', 'const root = servedRoot()\nconst file = readProjectPath(root, "config.json")').length, 1);
  assert.equal(exportProblems('a.e2e.ts', 'const dataDir = servedDataDir()').length, 0);
  // A spec-owned temp project is outside the repository, so projectPaths on it is fine.
  assert.equal(exportProblems('a.e2e.ts', 'const db = join(projectPaths(dataRoot).write, "runs.db")').length, 0);
});

test('no browser spec or helper reads a repository path the Squeal export checkout lacks', () => {
  const found = sources().flatMap((rel) => exportProblems(rel, fs.readFileSync(path.join(e2eDir, rel), 'utf8')).map((problem) => `packages/web/e2e/${rel}: ${problem}`));
  assert.deepEqual(found, []);
});
