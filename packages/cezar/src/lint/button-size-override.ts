import { child, children, nameOf, type AstRule, type EsNode, type Visitors } from './ast-rule.ts';
import { findAttr, firstMatchingToken, firstStyleKey, jsxTagName, staticStrings } from './jsx-class-tokens.ts';

const OWNER = 'hearsay-tools/squawk#4550';

const BUTTONS = new Set(['Button', 'PageShellActionButton']);

/** A height or square-size utility, behind any variant prefix (`max-md:`, `pointer-coarse:`, `@min-[760px]:`). */
const HEIGHT_TOKEN = /^(?:[^\s:]+:)*!?(?:h|min-h|max-h|size)-\S+$/;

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
    const constants = new Map<string, string[]>();
    const pending: Array<{ node: EsNode; tag: string; names: string[] }> = [];
    const message = (tag: string, override: string) =>
      `Do not set a button height ("${override}") on <${tag}>; pick a size (default, sm, icon, icon-sm, block) from docs/areas/web-ui.md § Button sizes → ${OWNER}`;
    return {
      VariableDeclarator(node) {
        const name = nameOf(child(node, 'id'));
        const init = child(node, 'init');
        if (!name || (init?.type !== 'Literal' && init?.type !== 'TemplateLiteral')) return;
        constants.set(name, [...(constants.get(name) ?? []), ...staticStrings(init)]);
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
        if (names.length > 0) pending.push({ node, tag, names });
      },
      'Program:exit'() {
        for (const { node, tag, names } of pending) {
          const override = heightToken(names.flatMap((name) => constants.get(name) ?? []));
          if (override) report(node, message(tag, override));
        }
      },
    };
  },
};
