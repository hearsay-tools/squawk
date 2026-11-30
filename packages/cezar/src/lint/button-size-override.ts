import type { AstRule, Visitors } from './ast-rule.ts';
import { findAttr, firstMatchingToken, firstStyleKey, jsxTagName } from './jsx-class-tokens.ts';

const OWNER = 'hearsay-tools/squawk#4550';

const BUTTONS = new Set(['Button', 'PageShellActionButton']);

/** A height or square-size utility, behind any variant prefix (`max-md:`, `pointer-coarse:`, `@min-[760px]:`). */
const HEIGHT_TOKEN = /^(?:[^\s:]+:)*!?(?:h|min-h|max-h|size)-\S+$/;

const HEIGHT_STYLE_PROPS = new Set(['height', 'minHeight', 'maxHeight', 'blockSize', 'minBlockSize', 'maxBlockSize']);

/**
 * Blocks call-site height overrides on the cockpit's buttons: the `size` prop is the one size
 * contract (docs/areas/web-ui.md § Button sizes, hearsay-tools/squawk#4550).
 */
export const buttonSizeOverride: AstRule = {
  name: 'button-size-override',
  description: 'Cockpit buttons take their height from a named size, never from a height class or style',
  applies: (file) =>
    file.startsWith('packages/web/src/')
    && file.endsWith('.tsx')
    && !/\.(?:test|testkit)\.tsx$/.test(file),
  create(report): Visitors {
    return {
      JSXOpeningElement(node) {
        const tag = jsxTagName(node);
        if (!tag || !BUTTONS.has(tag)) return;
        const override = firstMatchingToken(findAttr(node, 'className'), HEIGHT_TOKEN)
          ?? firstStyleKey(findAttr(node, 'style'), HEIGHT_STYLE_PROPS);
        if (!override) return;
        report(
          node,
          `Do not set a button height ("${override}") on <${tag}>; pick a size (default, sm, icon, icon-sm, block) from docs/areas/web-ui.md § Button sizes → ${OWNER}`,
        );
      },
    };
  },
};
