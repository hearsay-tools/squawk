import { cockpitRoute } from './screen-source.ts';
import { child, stringOf, type AstRule, type EsNode, type Report, type Visitors } from './ast-rule.ts';
import { findAttr, firstMatchingToken, firstStyleKey, jsxTagName } from './jsx-class-tokens.ts';

const OWNER = 'hearsay-tools/squawk#4373';

/** Sticky task/report chrome owns its own document heading outside the five PageShell templates. */
const EXEMPT_HEADER_FILES = new Set([
  'packages/web/src/routes/task-thread/run-header.tsx',
  'packages/web/src/routes/task-git/report-reader.tsx',
]);

const SHELL_COMPONENTS = new Set([
  'PageShell',
  'TablePage',
  'SplitPage',
  'ReadingPage',
  'FormPage',
  'BoardPage',
]);

const PAGE_HEADER_SLOTS = new Set([
  'page-header',
  'page-shell-header',
  'plan-page-header',
  'gh-masthead',
  'repo-header',
  'settings-main-header',
]);

/** Utility tokens that override PageShell's shared max-width, gutter, or left-aligned origin. */
const SHELL_OVERRIDE_TOKEN = /^(?:(?:sm|md|lg|xl|2xl|max-[a-z0-9-]+):)*(?:max-w-(?!full$)\S+|mx-auto|px-\S+|pl-\S+|pr-\S+)$/;

const SHELL_STYLE_PROPS = new Set([
  'maxWidth',
  'maxInlineSize',
  'padding',
  'paddingInline',
  'paddingInlineStart',
  'paddingInlineEnd',
  'paddingLeft',
  'paddingRight',
  'marginInline',
  'marginInlineStart',
  'marginInlineEnd',
  '--page-shell-max-w',
  '--page-shell-gutter',
]);

function attrStaticString(attr: EsNode | undefined): string | undefined {
  if (!attr) return undefined;
  const value = child(attr, 'value');
  if (!value) return undefined;
  if (value.type === 'Literal') return stringOf(value);
  if (value.type === 'JSXExpressionContainer') return stringOf(child(value, 'expression'));
  return undefined;
}

function checkShellOverrides(node: EsNode, tag: string, report: Report): void {
  const override = firstMatchingToken(findAttr(node, 'className'), SHELL_OVERRIDE_TOKEN)
    ?? firstMatchingToken(findAttr(node, 'bodyClassName'), SHELL_OVERRIDE_TOKEN)
    ?? firstStyleKey(findAttr(node, 'style'), SHELL_STYLE_PROPS);
  if (override) {
    report(
      node,
      `Do not override PageShell width, horizontal padding, or centering ("${override}") on <${tag}>; let the named template own layout geometry → ${OWNER}`,
    );
  }
}

/**
 * Blocks route-level width, gutter, and ad-hoc page-header overrides
 * outside the shared PageShell templates (hearsay-tools/squawk#4373).
 */
export const pageShellOverride: AstRule = {
  name: 'page-shell-override',
  description: 'Route files must use named PageShell templates without overriding shell width, gutter, or page header markup',
  applies: (file) =>
    cockpitRoute(file)
    && file.endsWith('.tsx')
    && !/\.(?:test|testkit)\.tsx$/.test(file),
  create(report, context): Visitors {
    const exempt = EXEMPT_HEADER_FILES.has(context.file);
    return {
      JSXOpeningElement(node) {
        const tag = jsxTagName(node);
        if (!tag) return;

        if (!exempt && tag === 'h1') {
          report(
            node,
            `Route files must render page headings through PageShell (TablePage, SplitPage, ReadingPage, FormPage, or BoardPage) instead of a raw <h1> → ${OWNER}`,
          );
          return;
        }

        if (!exempt && /^[a-z]/.test(tag) && findAttr(node, 'data-route')) {
          report(
            node,
            `Route roots must render through a named PageShell template instead of setting data-route on a raw <${tag}> → ${OWNER}`,
          );
          return;
        }

        if (!exempt && tag === 'header') {
          const slot = attrStaticString(findAttr(node, 'data-slot'));
          if (slot && PAGE_HEADER_SLOTS.has(slot)) {
            report(
              node,
              `Route page headers must use PageShell header slots instead of ad-hoc <header data-slot="${slot}"> markup → ${OWNER}`,
            );
          }
          return;
        }

        if (SHELL_COMPONENTS.has(tag)) checkShellOverrides(node, tag, report);
      },
    };
  },
};
