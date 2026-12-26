import { matchesGlob } from 'node:path';
import { child, children, nameOf, stringOf, type AstRule, type EsNode, type Report, type Visitors } from './ast-rule.ts';

/** Shared syntax and file scopes for the owner rules (hearsay-tools/squawk#3774). */
export interface OwnerPolicy { name: string; message: string; files: string[]; ignores: string[]; tsx?: boolean }
const globResults = new Map<string, boolean>();
let globFile: string | undefined;
/** The owner rules share many globs; each is matched once per file. */
function matches(file: string, pattern: string): boolean {
  if (file !== globFile) { globFile = file; globResults.clear(); }
  let result = globResults.get(pattern);
  if (result === undefined) { result = matchesGlob(file, pattern); globResults.set(pattern, result); }
  return result;
}
export function ownerRule(policy: OwnerPolicy, create: (report: (node: EsNode) => void) => Visitors): AstRule {
  return {
    name: policy.name,
    description: policy.message,
    // Legacy policies are TS-only even when a glob also matches TSX.
    applies: file => (file.endsWith('.ts') || (policy.tsx === true && file.endsWith('.tsx')))
      && policy.files.some(pattern => matches(file, pattern)) && !policy.ignores.some(pattern => matches(file, pattern)),
    create: (report: Report) => create(node => report(node, policy.message)),
  };
}

/** Walk syntax children only; oxlint's parent links never enter this traversal. */
export function walk(node: EsNode, visit: (node: EsNode) => void): void {
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'parent') continue;
    const single = child(node, key);
    if (single) walk(single, visit);
    else for (const item of children(node, key)) walk(item, visit);
  }
}
export function inside(node: EsNode, predicate: (ancestor: EsNode) => boolean): boolean {
  for (let at = node.parent; at; at = at.parent) if (predicate(at)) return true;
  return false;
}
export function member(node: EsNode | undefined): string | undefined {
  if (node?.type !== 'MemberExpression' || node.computed) return undefined;
  return nameOf(child(node, 'property'));
}
export function callee(node: EsNode): string | undefined {
  const fn = child(node, 'callee');
  return nameOf(fn) ?? member(fn);
}
export function key(node: EsNode): string | undefined {
  return node.computed ? undefined : nameOf(child(node, 'key'));
}
export function objectProperty(node: EsNode): boolean {
  return node.type === 'Property' && node.parent?.type === 'ObjectExpression';
}
export function functionNamed(node: EsNode, names: RegExp): boolean {
  return node.type === 'FunctionDeclaration' && names.test(nameOf(child(node, 'id')) ?? '');
}
export function methodNamed(node: EsNode, name: string): boolean {
  return (node.type === 'MethodDefinition' || (node.type === 'Property' && node.method === true)) && key(node) === name;
}
/** Literal string fragments, including each fixed part of an interpolated template. */
export function fragment(node: EsNode): string | undefined {
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type !== 'TemplateElement') return undefined;
  const value = node.value as { raw: string };
  return value.raw;
}
/** A dotted syntax path. Dynamic subscripts and calls have no path. */
export function dotted(node: EsNode | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === 'ThisExpression') return 'this';
  if (node.type === 'Identifier' || node.type === 'PrivateIdentifier') return nameOf(node);
  const prop = member(node);
  const object = child(node, 'object');
  if (prop && object) {
    const prefix = dotted(object);
    if (prefix) return `${prefix}.${prop}`;
  }
  return undefined;
}
export function unwrap(node: EsNode | undefined): EsNode | undefined {
  while (node && ['ChainExpression', 'TSNonNullExpression', 'TSAsExpression', 'TSSatisfiesExpression'].includes(node.type)) node = child(node, 'expression');
  return node;
}
export function staticMember(node: EsNode | undefined, property: string): boolean {
  node = unwrapAccess(node);
  return node?.type === 'MemberExpression' && (node.computed ? stringOf(child(node, 'property')) : nameOf(child(node, 'property'))) === property;
}

/** Optional access and non-null assertions preserve the named receiver; casts do not. */
export function unwrapAccess(node: EsNode | undefined): EsNode | undefined {
  while (node && ['ChainExpression', 'TSNonNullExpression'].includes(node.type)) node = child(node, 'expression');
  return node;
}

function patternBinds(pattern: EsNode | undefined, name: string): boolean {
  if (!pattern) return false;
  if (pattern.type === 'Identifier') return nameOf(pattern) === name;
  if (pattern.type === 'AssignmentPattern') return patternBinds(child(pattern, 'left'), name);
  if (pattern.type === 'RestElement') return patternBinds(child(pattern, 'argument'), name);
  if (pattern.type === 'ArrayPattern') return children(pattern, 'elements').some((el) => patternBinds(el, name));
  if (pattern.type === 'ObjectPattern') {
    return children(pattern, 'properties').some((p) =>
      p.type === 'RestElement' ? patternBinds(child(p, 'argument'), name) : patternBinds(child(p, 'value'), name));
  }
  return false;
}

function matchStatementBinding(stmt: EsNode, name: string): { found: true; declarator?: EsNode } | undefined {
  const decl = stmt.type === 'ExportNamedDeclaration' ? child(stmt, 'declaration') : stmt;
  if (!decl) return undefined;
  if (decl.type === 'VariableDeclaration') {
    for (const d of children(decl, 'declarations')) {
      if (patternBinds(child(d, 'id'), name)) return { found: true, declarator: d };
    }
    return undefined;
  }
  if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && nameOf(child(decl, 'id')) === name) {
    return { found: true };
  }
  return undefined;
}

/**
 * Innermost lexical `VariableDeclarator` visible at `usage` for `name`.
 * Returns `undefined` when `name` is shadowed by a parameter, function, class, or catch binding.
 */
export function findLexicalDeclarator(usage: EsNode, name: string): EsNode | undefined {
  for (let cur: EsNode | undefined = usage; cur?.parent; cur = cur.parent) {
    const parent = cur.parent;
    if (parent.type === 'FunctionDeclaration' || parent.type === 'FunctionExpression' || parent.type === 'ArrowFunctionExpression') {
      if (children(parent, 'params').some((p) => patternBinds(p, name))) return undefined;
    } else if (parent.type === 'CatchClause' && patternBinds(child(parent, 'param'), name)) {
      return undefined;
    } else if (parent.type === 'VariableDeclaration') {
      const decls = children(parent, 'declarations');
      const idx = decls.indexOf(cur);
      for (let i = idx - 1; i >= 0; i -= 1) {
        if (patternBinds(child(decls[i]!, 'id'), name)) return decls[i];
      }
    } else if (parent.type === 'BlockStatement' || parent.type === 'Program') {
      const body = children(parent, 'body');
      const idx = body.indexOf(cur);
      for (let i = (idx >= 0 ? idx : body.length) - 1; i >= 0; i -= 1) {
        const hit = matchStatementBinding(body[i]!, name);
        if (hit) return hit.declarator;
      }
    }
  }
  return undefined;
}
