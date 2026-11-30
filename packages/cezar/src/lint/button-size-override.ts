import { child, children, nameOf, type AstRule, type EsNode, type Visitors } from './ast-rule.ts';
import { findAttr, firstMatchingToken, firstStyleKey, jsxTagName, staticStrings } from './jsx-class-tokens.ts';

const OWNER = 'hearsay-tools/squawk#4550';

const BUTTONS = new Set(['Button', 'PageShellActionButton']);

/** A height or square-size utility, behind any variant prefix (`max-md:`, `pointer-coarse:`, `@min-[760px]:`). */
const HEIGHT_UTILITY = /^(?:[^\s:]+:)*!?(?:h|min-h|max-h|size)-\S+$/;

/** The compound selectors of an arbitrary variant's selector (`&_button>svg` → `&`, `button`, `svg`),
 *  split at combinators outside brackets and parentheses (`&[class~=x]` and `&:has(> b)` stay whole). */
function compounds(selector: string): string[] {
  const parts = [''];
  let depth = 0;
  for (const char of selector) {
    if (char === '[' || char === '(') depth += 1;
    else if (char === ']' || char === ')') depth -= 1;
    if (depth === 0 && /[_>+~]/.test(char)) parts.push('');
    else parts[parts.length - 1] += char;
  }
  return parts.filter(Boolean);
}

/** The selector inside an arbitrary `[&…]:` variant, or undefined for any other variant. */
function arbitrarySelector(variant: string): string | undefined {
  return variant.startsWith('[&') && variant.endsWith(']:') ? variant.slice(1, -2) : undefined;
}

const VARIANTS = /\[[^\s]*?\]:|[^\s:[\]]+:/g;

/** An arbitrary variant that selects a child or sibling (`[&_svg]:`, `[&>span]:`) rather than the element. */
function selectsAnotherElement(variant: string): boolean {
  const selector = arbitrarySelector(variant);
  return selector !== undefined && compounds(selector).length > 1;
}

/** A height utility that sizes the button itself. */
const HEIGHT_TOKEN = {
  test: (token: string) => HEIGHT_UTILITY.test(token)
    && !(token.match(VARIANTS) ?? []).some(selectsAnotherElement),
};

/** The nodes that open a lexical scope for a `const` (a function body is a block too). */
const SCOPES = ['Program', 'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'BlockStatement'];

interface Pending { node: EsNode; tag: string; names: string[] }
interface Scope { constants: Map<string, string[]>; pending: Pending[] }

/** A container rule that sizes the buttons inside it (`[&>button]:h-11`, `max-md:[&_button]:min-h-11`):
 *  the element it sizes is a `button` that does not skip Buttons with `:not([data-button-size])`. */
const CONTAINER_TOKEN = {
  test: (token: string) => HEIGHT_UTILITY.test(token)
    && (token.match(VARIANTS) ?? []).some((variant) => {
      const sized = compounds(arbitrarySelector(variant) ?? '').slice(1).at(-1);
      return sized !== undefined && /^button\b/.test(sized) && !sized.includes(':not([data-button-size])');
    }),
};

const HEIGHT_STYLE_PROPS = new Set(['height', 'minHeight', 'maxHeight', 'blockSize', 'minBlockSize', 'maxBlockSize']);

/** The name of an identifier node, as a list so callers can spread it. */
function identifierName(node: EsNode): string[] {
  const name = nameOf(node);
  return name ? [name] : [];
}

/** The identifiers a `className` expression reads directly, in `cn(...)` arguments, conditions and templates. */
function classIdentifiers(node: EsNode | undefined): string[] {
  if (!node) return [];
  if (node.type === 'Identifier') return identifierName(node);
  if (node.type === 'JSXExpressionContainer' || node.type === 'TSAsExpression' || node.type === 'TSNonNullExpression') {
    return classIdentifiers(child(node, 'expression'));
  }
  if (node.type === 'ConditionalExpression') {
    return [...classIdentifiers(child(node, 'consequent')), ...classIdentifiers(child(node, 'alternate'))];
  }
  if (node.type === 'LogicalExpression') {
    // `a && b`: `a` is a condition. `a || b` and `a ?? b`: either operand can be the class string.
    const right = classIdentifiers(child(node, 'right'));
    return node.operator === '&&' ? right : [...classIdentifiers(child(node, 'left')), ...right];
  }
  if (node.type === 'CallExpression') return children(node, 'arguments').flatMap(classIdentifiers);
  if (node.type === 'TemplateLiteral') return children(node, 'expressions').flatMap(classIdentifiers);
  return [];
}

/** The names a binding pattern declares: `a`, `{ a, b: c }`, `[a, ...rest]`, `a = 1`. */
function boundNames(node: EsNode | undefined): string[] {
  if (!node) return [];
  if (node.type === 'Identifier') return identifierName(node);
  if (node.type === 'ObjectPattern') {
    return children(node, 'properties').flatMap((prop) =>
      boundNames(prop.type === 'RestElement' ? child(prop, 'argument') : child(prop, 'value')));
  }
  if (node.type === 'ArrayPattern') {
    return (Array.isArray(node.elements) ? node.elements : []).flatMap((item) => boundNames(item as EsNode | undefined));
  }
  if (node.type === 'RestElement') return boundNames(child(node, 'argument'));
  if (node.type === 'AssignmentPattern') return boundNames(child(node, 'left'));
  return [];
}

function heightToken(texts: readonly string[]): string | undefined {
  for (const text of texts) {
    for (const token of text.trim().split(/\s+/)) {
      if (token && HEIGHT_TOKEN.test(token)) return token;
    }
  }
  return undefined;
}

/**
 * Blocks call-site height overrides on the cockpit's buttons: the `size` prop is the one size
 * contract (docs/areas/web-ui.md § Button sizes, hearsay-tools/squawk#4550). A class string held in
 * a constant of the same file counts as written at the call site.
 */
export const buttonSizeOverride: AstRule = {
  name: 'button-size-override',
  description: 'Cockpit buttons take their height from a named size, never from a height class or style',
  applies: (file) =>
    file.startsWith('packages/web/src/')
    && file.endsWith('.tsx')
    && !/\.(?:test|testkit)\.tsx$/.test(file),
  create(report): Visitors {
    const scopes: Scope[] = [];
    const message = (tag: string, override: string) =>
      `Do not set a button height ("${override}") on <${tag}>; pick a size (default, sm, icon, icon-sm, block) from docs/areas/web-ui.md § Button sizes → ${OWNER}`;
    // A parameter, or a binding whose value the rule cannot read, still shadows an outer constant:
    // it enters the scope with no class strings, so the lookup stops there.
    const enter = (node: EsNode) => {
      const constants = new Map<string, string[]>();
      for (const name of children(node, 'params').flatMap(boundNames)) constants.set(name, []);
      scopes.push({ constants, pending: [] });
    };
    // Leaving a scope settles each button whose constants it declares; the rest wait for the parent.
    const leave = () => {
      const scope = scopes.pop();
      if (!scope) return;
      const parent = scopes.at(-1);
      for (const entry of scope.pending) {
        const local = entry.names.filter((name) => scope.constants.has(name));
        const override = heightToken(local.flatMap((name) => scope.constants.get(name) ?? []));
        if (override) report(entry.node, message(entry.tag, override));
        const rest = entry.names.filter((name) => !scope.constants.has(name));
        if (!override && rest.length > 0) parent?.pending.push({ ...entry, names: rest });
      }
    };
    const visitors: Visitors = {
      VariableDeclarator(node) {
        const scope = scopes.at(-1);
        if (!scope) return;
        const init = child(node, 'init');
        const literal = init?.type === 'Literal' || init?.type === 'TemplateLiteral';
        for (const name of boundNames(child(node, 'id'))) scope.constants.set(name, literal ? staticStrings(init) : []);
      },
      JSXOpeningElement(node) {
        const tag = jsxTagName(node);
        if (!tag) return;
        const container = firstMatchingToken(findAttr(node, 'className'), CONTAINER_TOKEN);
        if (container) {
          report(node, `Do not size the buttons inside <${tag}> ("${container}"); Buttons take their size from the size contract, so skip them with :not([data-button-size]) → ${OWNER}`);
        }
        if (!BUTTONS.has(tag)) return;
        const className = findAttr(node, 'className');
        const override = firstMatchingToken(className, HEIGHT_TOKEN)
          ?? firstStyleKey(findAttr(node, 'style'), HEIGHT_STYLE_PROPS);
        if (override) {
          report(node, message(tag, override));
          return;
        }
        const names = className ? classIdentifiers(child(className, 'value')) : [];
        if (names.length > 0) scopes.at(-1)?.pending.push({ node, tag, names });
      },
    };
    for (const type of SCOPES) {
      visitors[type] = enter;
      visitors[`${type}:exit`] = leave;
    }
    return visitors;
  },
};
