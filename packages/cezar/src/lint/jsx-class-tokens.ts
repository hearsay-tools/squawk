import { child, children, nameOf, stringOf, type EsNode } from './ast-rule.ts';

/** Static class-token and style-key readers for JSX attributes, shared by the cockpit lint rules. */

export function jsxTagName(opening: EsNode): string | undefined {
  const name = child(opening, 'name');
  if (name?.type === 'JSXIdentifier' && typeof name.name === 'string') return name.name;
  return undefined;
}

function jsxAttrName(attr: EsNode): string | undefined {
  if (attr.type !== 'JSXAttribute') return undefined;
  const name = child(attr, 'name');
  if (name?.type === 'JSXIdentifier' && typeof name.name === 'string') return name.name;
  return undefined;
}

export function findAttr(opening: EsNode, target: string): EsNode | undefined {
  return children(opening, 'attributes').find((attr) => jsxAttrName(attr) === target);
}

export function staticStrings(node: EsNode | undefined): string[] {
  if (!node) return [];
  if (node.type === 'Literal') {
    const value = stringOf(node);
    return value ? [value] : [];
  }
  if (node.type === 'TemplateLiteral') {
    const quasis = children(node, 'quasis')
      .map((quasi) => {
        const value = quasi.value as { cooked?: unknown } | undefined;
        return typeof value?.cooked === 'string' ? value.cooked : '';
      })
      .filter(Boolean);
    const exprs = children(node, 'expressions').flatMap(staticStrings);
    return [...quasis, ...exprs];
  }
  if (
    node.type === 'JSXExpressionContainer'
    || node.type === 'TSAsExpression'
    || node.type === 'TSSatisfiesExpression'
    || node.type === 'TSNonNullExpression'
  ) {
    return staticStrings(child(node, 'expression'));
  }
  if (node.type === 'ConditionalExpression') {
    return [...staticStrings(child(node, 'consequent')), ...staticStrings(child(node, 'alternate'))];
  }
  if (node.type === 'LogicalExpression') {
    return [...staticStrings(child(node, 'left')), ...staticStrings(child(node, 'right'))];
  }
  if (node.type === 'CallExpression') {
    return children(node, 'arguments').flatMap(staticStrings);
  }
  if (node.type === 'ArrayExpression') {
    return (Array.isArray(node.elements) ? node.elements : []).flatMap((item) =>
      staticStrings(item as EsNode | undefined),
    );
  }
  return [];
}

export function firstMatchingToken(attr: EsNode | undefined, pattern: Pick<RegExp, 'test'>): string | undefined {
  if (!attr) return undefined;
  for (const text of staticStrings(child(attr, 'value'))) {
    for (const token of text.trim().split(/\s+/)) {
      if (token && pattern.test(token)) return token;
    }
  }
  return undefined;
}

export function firstStyleKey(attr: EsNode | undefined, forbidden: Set<string>): string | undefined {
  if (!attr) return undefined;
  let expr = child(attr, 'value');
  if (expr?.type === 'JSXExpressionContainer') expr = child(expr, 'expression');
  while (expr && (expr.type === 'TSAsExpression' || expr.type === 'TSSatisfiesExpression' || expr.type === 'TSNonNullExpression')) {
    expr = child(expr, 'expression');
  }
  if (expr?.type !== 'ObjectExpression') return undefined;
  for (const prop of children(expr, 'properties')) {
    if (prop.type !== 'Property') continue;
    const keyNode = child(prop, 'key');
    const key = prop.computed ? stringOf(keyNode) : (nameOf(keyNode) ?? stringOf(keyNode));
    if (key && forbidden.has(key)) return key;
  }
  return undefined;
}
