import type { AstRule, EsNode, Position } from './ast-rule.ts';

/**
 * `packages/web/vitest.config.ts` defaults to `environment: 'jsdom'` for the `web` Vitest project,
 * where jsdom startup dominates pure-logic `.test.ts` cost (hearsay-tools/squawk#5788).
 *
 * Static scope: `.test.ts` files matched by the `web` Vitest project (`packages/web/src/**\/*.test.ts`
 * and `packages/cezar/src/features/<feature>/screen-src/**\/*.test.ts`). Component tests (`.test.tsx`)
 * stay on the `jsdom` default without boilerplate, and plugin server tests (`plugins/*\/test/*.test.ts`)
 * run under the `server` project and stay out of scope.
 *
 * Every scoped `.test.ts` file must contain exactly one `@vitest-environment` comment directive:
 * - `// @vitest-environment node` for pure-logic / non-DOM tests
 * - `// @vitest-environment jsdom -- <reason>` for tests that require DOM or browser globals
 */

const WEB_SRC_TEST_TS = /^packages\/web\/src\/.*\.test\.ts$/;
const SCREEN_SRC_TEST_TS = /^packages\/cezar\/src\/features\/[^/]+\/screen-src\/.*\.test\.ts$/;
const DIRECTIVE_TAG = /(?:^|[^\w-])@(vitest|jest)-environment(?![\w-])/g;
const ENV_TOKEN = /^\s+([\w-]+)(?:\b|$)([\s\S]*)$/;
const REASON_PREFIX = /^[\s\-—–:*]+/;

export const MISSING_WEB_TEST_ENV_MESSAGE =
  'Web .test.ts files default to jsdom in packages/web/vitest.config.ts. Add // @vitest-environment node for non-DOM tests, ' +
  'or // @vitest-environment jsdom -- <reason> if DOM or browser globals are required (hearsay-tools/squawk#5788).';

export const JEST_WEB_TEST_ENV_MESSAGE =
  'Use // @vitest-environment node or // @vitest-environment jsdom -- <reason> instead of @jest-environment (hearsay-tools/squawk#5788).';

export const DUPLICATE_WEB_TEST_ENV_MESSAGE =
  'Only one @vitest-environment directive is allowed per web .test.ts file (hearsay-tools/squawk#5788).';

export const JSDOM_REASON_WEB_TEST_ENV_MESSAGE =
  'Explain why this web .test.ts file needs jsdom in the same comment, e.g. // @vitest-environment jsdom -- uses localStorage (hearsay-tools/squawk#5788).';

export const INVALID_WEB_TEST_ENV_MESSAGE =
  'Web .test.ts files must declare // @vitest-environment node or // @vitest-environment jsdom -- <reason> (hearsay-tools/squawk#5788).';

interface DirectiveHit {
  kind: 'vitest' | 'jest';
  afterTag: string;
  position: Position;
}

const applies = (file: string, path?: string): boolean => {
  const target = path ?? file;
  if (target.includes('/node_modules/')) return false;
  return WEB_SRC_TEST_TS.test(target) || SCREEN_SRC_TEST_TS.test(target);
};

function commentStart(comment: EsNode): Position {
  const loc = comment.loc as { start: Position } | undefined;
  return loc?.start ?? { line: 1, column: 0 };
}

function findDirectives(comments: EsNode[]): DirectiveHit[] {
  const hits: DirectiveHit[] = [];
  for (const comment of comments) {
    if (typeof comment.value !== 'string') continue;
    const start = commentStart(comment);
    const lines = comment.value.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      DIRECTIVE_TAG.lastIndex = 0;
      let match = DIRECTIVE_TAG.exec(line);
      while (match) {
        const tagEnd = match.index + match[0].length;
        hits.push({
          kind: match[1] as 'vitest' | 'jest',
          afterTag: line.slice(tagEnd),
          position: { line: start.line + i, column: i === 0 ? start.column : 0 },
        });
        match = DIRECTIVE_TAG.exec(line);
      }
    }
  }
  return hits;
}

function validateDirective(hit: DirectiveHit): string | undefined {
  if (hit.kind === 'jest') return JEST_WEB_TEST_ENV_MESSAGE;
  const parsed = ENV_TOKEN.exec(hit.afterTag);
  if (!parsed) return INVALID_WEB_TEST_ENV_MESSAGE;
  const [, env, trailing] = parsed;
  if (env === 'node') return undefined;
  if (env === 'jsdom') {
    const reason = (trailing ?? '').replace(REASON_PREFIX, '').trim();
    return reason.length > 0 ? undefined : JSDOM_REASON_WEB_TEST_ENV_MESSAGE;
  }
  return INVALID_WEB_TEST_ENV_MESSAGE;
}

export const webTestEnvironment: AstRule = {
  name: 'web-test-environment',
  description: 'Web .test.ts files declare // @vitest-environment node or reasoned jsdom instead of defaulting silently to jsdom (hearsay-tools/squawk#5788).',
  applies,
  create(report, { sourceCode }) {
    return {
      'Program:exit'(program: EsNode) {
        const hits = findDirectives(sourceCode.getAllComments());
        if (hits.length === 0) {
          report(program, MISSING_WEB_TEST_ENV_MESSAGE, { line: 1, column: 0 });
          return;
        }
        const firstError = validateDirective(hits[0]!);
        if (firstError) report(program, firstError, hits[0]!.position);
        for (const extra of hits.slice(1)) {
          report(program, DUPLICATE_WEB_TEST_ENV_MESSAGE, extra.position);
        }
      },
    };
  },
};
