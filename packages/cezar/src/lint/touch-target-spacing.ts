import { children, stringOf, type AstRule, type EsNode, type Report, type Visitors } from './ast-rule.ts';

const OWNER = 'hearsay-tools/squawk#4683';

/**
 * Files whose touch targets another open change rewrites (hearsay-tools/squawk#4684). Remove an
 * entry when that change lands with `-tap` sizes.
 */
const PENDING_FILES = new Set([
  'packages/web/src/routes/task-git/task-changes.tsx',
  'packages/web/src/routes/task-thread/review-strip.tsx',
]);

/** A 44px size in spacing units (`min-h-11`, `max-md:size-11`, `[&_button]:min-w-11!`), behind any variant prefix. */
const SPACING_TOUCH_TARGET = /^(?:\S*:)?!?(?:min-h|min-w|size|h|w)-11!?$/;

function firstToken(text: string): string | undefined {
  return text.split(/\s+/).find((token) => SPACING_TOUCH_TARGET.test(token));
}

function check(report: Report, node: EsNode, text: string | undefined): void {
  const token = text === undefined ? undefined : firstToken(text);
  if (token) {
    report(node, `"${token}" sizes a touch target in spacing units, which shrink with Compact and Ultra density; use the -tap size (${token.replace(/-11(!?)$/, '-tap$1')}) from docs/areas/web-ui.md § Touch and phone rules → ${OWNER}`);
  }
}

/**
 * Blocks a 44px touch-target size written in spacing units in the cockpit. Tailwind computes
 * `min-h-11` from `--spacing`, and the density setting changes that token, so the target shrinks
 * to 38.5px (Compact) or 33px (Ultra). The `tap` spacing key stays 44px on a touch screen.
 */
export const touchTargetSpacing: AstRule = {
  name: 'touch-target-spacing',
  description: 'Cockpit touch targets use the fixed -tap size, never 11 spacing units',
  applies: (file) =>
    file.startsWith('packages/web/src/')
    && /\.tsx?$/.test(file)
    && !/\.(?:test|testkit)\.tsx?$/.test(file)
    && !PENDING_FILES.has(file),
  create(report): Visitors {
    return {
      Literal(node) {
        check(report, node, stringOf(node));
      },
      TemplateLiteral(node) {
        for (const quasi of children(node, 'quasis')) {
          const value = quasi.value as { cooked?: unknown } | undefined;
          if (typeof value?.cooked === 'string') check(report, node, value.cooked);
        }
      },
    };
  },
};
