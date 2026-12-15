import { cockpitSource } from './screen-source.ts';
import { child, type AstRule, type EsNode, type Visitors } from './ast-rule.ts';
import { findAttr, jsxTagName } from './jsx-class-tokens.ts';

const PRIMITIVE = 'packages/web/src/components/ui/disclosure.tsx';

/** A chevron icon from the design icons or lucide. */
const CHEVRON = /^Chevron(?:Right|Down|Up|Left)(?:Icon)?$/;

/** The tag of a JSX element, including a member tag such as `Collapsible.Trigger`. */
function tagOf(opening: EsNode): string | undefined {
  const plain = jsxTagName(opening);
  if (plain) return plain;
  const name = child(opening, 'name');
  if (name?.type !== 'JSXMemberExpression') return undefined;
  const object = child(name, 'object');
  const property = child(name, 'property');
  return object?.type === 'JSXIdentifier' && property?.type === 'JSXIdentifier' ? `${String(object.name)}.${String(property.name)}` : undefined;
}

/** The fold triggers by tag: the Disclosure triggers (which draw their own chevron), `<summary>` and Radix collapsible triggers. */
const TRIGGER_TAGS = new Set([
  'DisclosureTrigger', 'DisclosureButton', 'DisclosureSummary',
  'summary', 'CollapsibleTrigger', 'Collapsible.Trigger', 'CollapsiblePrimitive.Trigger',
]);

/** A fold trigger: one of `TRIGGER_TAGS`, or an element that states `aria-expanded` without opening
 *  a popup (a menu or listbox trigger states `aria-haspopup` and keeps its chevron). */
function isFoldTrigger(opening: EsNode): boolean {
  const tag = tagOf(opening);
  if (tag && TRIGGER_TAGS.has(tag)) return true;
  return findAttr(opening, 'aria-expanded') !== undefined && findAttr(opening, 'aria-haspopup') === undefined;
}

/** The fold trigger that holds `element`, up to the nearest function. */
function enclosingTrigger(element: EsNode): EsNode | undefined {
  for (let node = element.parent; node; node = node.parent) {
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') return undefined;
    if (node.type !== 'JSXElement') continue;
    const opening = child(node, 'openingElement');
    if (opening && isFoldTrigger(opening)) return opening;
  }
  return undefined;
}

/**
 * Blocks a fold icon drawn by hand. Every fold control in the cockpit uses the Disclosure triggers in
 * `components/ui/disclosure.tsx`, which draw the one chevron in the one place.
 */
export const disclosureChevron: AstRule = {
  name: 'disclosure-chevron',
  description: 'Fold controls use the Disclosure triggers, which draw the chevron; no hand-drawn chevron in a fold trigger',
  applies: (file) =>
    cockpitSource(file)
    && file.endsWith('.tsx')
    && file !== PRIMITIVE
    && !/\.(?:test|testkit)\.tsx$/.test(file),
  create(report): Visitors {
    return {
      JSXOpeningElement(node) {
        const tag = jsxTagName(node);
        if (!tag || !CHEVRON.test(tag)) return;
        const element = node.parent;
        if (!element || !enclosingTrigger(element)) return;
        report(node, `Do not draw <${tag}> in a fold trigger; use DisclosureTrigger, DisclosureButton or DisclosureSummary from ${PRIMITIVE}, which draw the chevron`);
      },
    };
  },
};
