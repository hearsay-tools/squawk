import { child, children, nameOf, type AstRule, type EsNode, type Visitors } from './ast-rule.ts';
import { findAttr, firstMatchingToken, firstStyleKey, jsxTagName, staticStrings } from './jsx-class-tokens.ts';

const OWNER = 'hearsay-tools/squawk#4550';

const BUTTONS = new Set(['Button', 'PageShellActionButton']);

/** A height or square-size utility, behind any variant prefix (`max-md:`, `pointer-coarse:`, `@min-[760px]:`). */
const HEIGHT_UTILITY = /^(?:[^\s:]+:)*!?(?:h|min-h|max-h|size)-\S+$/;

/** An arbitrary variant that selects a child or sibling (`[&_svg]:`, `[&>span]:`): a combinator
 *  outside the variant's own attribute selectors (`[&[class~=x]]:` still selects the button). */
function selectsAnotherElement(variant: string): boolean {
  if (!variant.startsWith('[&')) return false;
  let depth = 0;
  for (const char of variant.slice(1, -1)) {
    if (char === '[') depth += 1;
    else if (char === ']') depth -= 1;
    else if (depth === 0 && /[_>+~]/.test(char)) return true;
  }
  return false;
}

/** A height utility that sizes the button itself. */
const HEIGHT_TOKEN = {
  test: (token: string) => HEIGHT_UTILITY.test(token)
    && !(token.match(/\[[^\s]*?\]:|[^\s:[\]]+:/g) ?? []).some((variant) => selectsAnotherElement(variant.slice(0, -1))),
};

/** The nodes that open a lexical scope for a `const` (a function body is a block too). */
const SCOPES = ['Program', 'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'BlockStatement'];

interface Pending { node: EsNode; tag: string; names: string[] }
interface Scope { constants: Map<string, string[]>; pending: Pending[] }

const HEIGHT_STYLE_PROPS = new Set(['height', 'minHeight', 'maxHeight', 'blockSize', 'minBlockSize', 'maxBlockSize']);

/** The identifiers a `className` expression reads directly, in `cn(...)` arguments, conditions and templates. */
function classIdentifiers(node: EsNode | undefined): string[] {
  if (!node) return [];
  if (node.type === 'Identifier') {
    const name = nameOf(node);
    return name ? [name] : [];
  }
  if (node.type === 'JSXExpressionContainer' || node.type === 'TSAsExpression' || node.type === 'TSNonNullExpression') {
    return classIdentifiers(child(node, 'expression'));
  }
  if (node.type === 'ConditionalExpression') {
    return [...classIdentifiers(child(node, 'consequent')), ...classIdentifiers(child(node, 'alternate'))];
  }
  if (node.type === 'LogicalExpression') return classIdentifiers(child(node, 'right'));
  if (node.type === 'CallExpression') return children(node, 'arguments').flatMap(classIdentifiers);
  if (node.type === 'TemplateLiteral') return children(node, 'expressions').flatMap(classIdentifiers);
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
    const enter = () => { scopes.push({ constants: new Map(), pending: [] }); };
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
        const name = nameOf(child(node, 'id'));
        const init = child(node, 'init');
        const scope = scopes.at(-1);
        if (!scope || !name || (init?.type !== 'Literal' && init?.type !== 'TemplateLiteral')) return;
        scope.constants.set(name, staticStrings(init));
      },
      JSXOpeningElement(node) {
        const tag = jsxTagName(node);
        if (!tag || !BUTTONS.has(tag)) return;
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
