import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkRule } from './ast-rule.testkit.ts';
import {
  WEB_TEST_GLOBAL_FETCH_MESSAGE,
  staleWebTestGlobalFetches,
  webTestGlobalFetch,
  webTestGlobalFetchFile,
  webTestGlobalFetchRule,
} from './web-test-global-fetch.ts';

const file = 'packages/web/src/components/fetch-fixture.test.tsx';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const findings = (source: string, at = file) => checkRule(webTestGlobalFetchRule({}), at, source);

describe('web-test-global-fetch (hearsay-tools/squawk#5638)', () => {
  it.each([
    ['vi.stubGlobal("fetch", ...)', "vi.stubGlobal('fetch', vi.fn());"],
    ['multi-line stubGlobal', "vi.stubGlobal(\n  'fetch',\n  vi.fn(),\n);"],
    ['computed stubGlobal property', "vi['stubGlobal']('fetch', vi.fn());"],
    ['template literal fetch name in stubGlobal', 'vi.stubGlobal(`fetch`, vi.fn());'],
    ['cast fetch name in stubGlobal', "vi.stubGlobal('fetch' as const, vi.fn());"],
    ['optional-chained stubGlobal', "vi?.stubGlobal('fetch', vi.fn());"],
    ['vi.spyOn(globalThis, "fetch")', "vi.spyOn(globalThis, 'fetch');"],
    ['vi.spyOn(window, "fetch")', "vi.spyOn(window, 'fetch');"],
    ['vi.spyOn(global, "fetch")', "vi.spyOn(global, 'fetch');"],
    ['multi-line spyOn', "vi.spyOn(\n  globalThis,\n  'fetch',\n);"],
    ['cast global in spyOn', "vi.spyOn(globalThis as typeof globalThis, 'fetch');"],
    ['computed spyOn property', "vi['spyOn'](window, 'fetch');"],
    ['globalThis.fetch assignment', 'globalThis.fetch = mockFetch;'],
    ['window.fetch assignment', 'window.fetch = mockFetch;'],
    ['global.fetch assignment', 'global.fetch = mockFetch;'],
    ['computed globalThis["fetch"] assignment', "globalThis['fetch'] = mockFetch;"],
    ['computed template window[`fetch`] assignment', 'window[`fetch`] = mockFetch;'],
    ['cast global object assignment', '(globalThis as unknown as { fetch: unknown }).fetch = mockFetch;'],
    ['cast member expression assignment', '(globalThis.fetch as unknown) = mockFetch;'],
    ['multi-line member assignment', 'globalThis\n  .fetch = mockFetch;'],
    ['Object.defineProperty(globalThis, "fetch", ...)', "Object.defineProperty(globalThis, 'fetch', { value: mockFetch, configurable: true });"],
    ['Object.defineProperty(window, "fetch", ...)', "Object.defineProperty(window, 'fetch', { value: mockFetch });"],
    ['Object.defineProperty(global, "fetch", ...)', "Object.defineProperty(global, 'fetch', { value: mockFetch });"],
    ['computed Object["defineProperty"]', "Object['defineProperty'](globalThis, 'fetch', { value: mockFetch });"],
    ['cast global in Object.defineProperty', "Object.defineProperty(globalThis as unknown as object, 'fetch', { value: mockFetch });"],
    ['multi-line Object.defineProperty', "Object.defineProperty(\n  window,\n  'fetch',\n  { value: mockFetch },\n);"],
  ])('refuses %s', (_case, source) => {
    expect(findings(`\n${source}`)).toEqual([{ line: 2, message: WEB_TEST_GLOBAL_FETCH_MESSAGE }]);
  });

  it('reports every forbidden site in a file', () => {
    expect(
      findings(
        "vi.stubGlobal('fetch', fn);\nvi.spyOn(window, 'fetch');\nglobalThis.fetch = fn;\nObject.defineProperty(global, 'fetch', { value: fn });",
      ),
    ).toEqual([
      { line: 1, message: WEB_TEST_GLOBAL_FETCH_MESSAGE },
      { line: 2, message: WEB_TEST_GLOBAL_FETCH_MESSAGE },
      { line: 3, message: WEB_TEST_GLOBAL_FETCH_MESSAGE },
      { line: 4, message: WEB_TEST_GLOBAL_FETCH_MESSAGE },
    ]);
  });

  it.each([
    ['non-fetch stubGlobal', "vi.stubGlobal('ResizeObserver', class {});"],
    ['spyOn non-global object', "vi.spyOn(client, 'fetch');"],
    ['spyOn global non-fetch property', "vi.spyOn(globalThis, 'setTimeout');"],
    ['assignment on non-global object', 'client.fetch = mockFetch;'],
    ['assignment to non-fetch global property', 'globalThis.ResizeObserver = MockResizeObserver;'],
    ['reading globalThis.fetch', 'const original = globalThis.fetch;'],
    ['Object.defineProperty on non-global object', "Object.defineProperty(obj, 'fetch', { value: mockFetch });"],
    ['Object.defineProperty for non-fetch global property', "Object.defineProperty(globalThis, 'location', { value: loc });"],
    ['setApiTransport', "setApiTransport(async () => new Response('{}'));"],
    ['installApiRoutes', "installApiRoutes([{ path: '/api/health', respond: () => new Response('{}') }]);"],
  ])('passes %s', (_case, source) => {
    expect(findings(source)).toEqual([]);
  });

  it.each([
    ['packages/web/src/components/foo.test.tsx', true],
    ['packages/web/src/components/foo.testkit.ts', true],
    ['packages/web/src/routes/bar.test.ts', true],
    ['packages/web/src/test-helpers.test.ts', true],
    ['packages/cezar/src/features/automations/screen-src/page.test.tsx', true],
    ['packages/cezar/src/features/automations/screen-src/helpers/mock.testkit.ts', true],
    ['packages/web/src/test/poll.test.ts', false],
    ['packages/web/src/test/fixture-server-start.test.ts', false],
    ['packages/web/src/test/fetch-routes.testkit.ts', false],
    ['packages/web/src/api/transport.test.ts', false],
    ['packages/web/src/api/transport.ts', false],
    ['packages/web/src/components/foo.tsx', false],
    ['packages/web/e2e/smoke.e2e.ts', false],
    ['packages/cezar/src/features/automations/screen-src/page.tsx', false],
    ['packages/cezar/src/features/automations/service.test.ts', false],
    ['packages/cezar/src/lint/web-test-global-fetch.test.ts', false],
    ['packages/web/src/node_modules/pkg/foo.test.ts', false],
  ])('applies(%s) -> %s', (path, expected) => {
    expect(webTestGlobalFetch.applies(path)).toBe(expected);
  });

  it('enforces the shrink-only ratchet at, over, and below the baselined count', () => {
    const rule = webTestGlobalFetchRule({ [file]: 2 });
    const oneSite = "vi.stubGlobal('fetch', fn);";
    const twoSites = `${oneSite}\nvi.spyOn(globalThis, 'fetch');`;
    const threeSites = `${twoSites}\nglobalThis.fetch = fn;`;

    expect(checkRule(rule, file, twoSites)).toEqual([]);
    expect(checkRule(rule, file, threeSites)).toEqual([{ line: 3, message: WEB_TEST_GLOBAL_FETCH_MESSAGE }]);
    expect(checkRule(rule, file, oneSite)).toEqual([
      {
        line: 1,
        message: `${webTestGlobalFetchFile} lists 2 global fetch stubs for this file, but it has 1. Lower the count, or remove the entry at 0.`,
      },
    ]);
    expect(checkRule(rule, file, 'const ok = 1;')).toEqual([
      {
        line: 1,
        message: `${webTestGlobalFetchFile} lists 2 global fetch stubs for this file, but it has 0. Lower the count, or remove the entry at 0.`,
      },
    ]);
  });

  it('reports missing, out-of-scope, and invalid baseline entries and passes the real repository', () => {
    const root = mkdtempSync(join(tmpdir(), 'web-test-global-fetch-'));
    roots.push(root);
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    write('packages/web/src/kept.test.ts', "vi.stubGlobal('fetch', fn);\n");
    write('packages/web/src/zero.test.ts', 'const a = 1;\n');
    write('packages/web/src/negative.test.ts', 'const a = 1;\n');
    write('packages/web/src/fraction.test.ts', 'const a = 1;\n');
    write('packages/web/src/plain.ts', 'const a = 1;\n');
    write('packages/web/src/test/poll.test.ts', 'const a = 1;\n');
    write('packages/web/src/api/transport.test.ts', 'const a = 1;\n');
    write(
      webTestGlobalFetchFile,
      JSON.stringify({
        files: {
          'packages/web/src/kept.test.ts': 1,
          'packages/web/src/gone.test.ts': 1,
          'packages/web/src/plain.ts': 1,
          'packages/web/src/test/poll.test.ts': 1,
          'packages/web/src/api/transport.test.ts': 1,
          'packages/web/src/zero.test.ts': 0,
          'packages/web/src/negative.test.ts': -1,
          'packages/web/src/fraction.test.ts': 1.5,
        },
      }),
    );

    expect(staleWebTestGlobalFetches(root)).toEqual([
      `${webTestGlobalFetchFile} cez/web-test-global-fetch: stale or invalid entry packages/web/src/gone.test.ts (1); remove it`,
      `${webTestGlobalFetchFile} cez/web-test-global-fetch: stale or invalid entry packages/web/src/plain.ts (1); remove it`,
      `${webTestGlobalFetchFile} cez/web-test-global-fetch: stale or invalid entry packages/web/src/test/poll.test.ts (1); remove it`,
      `${webTestGlobalFetchFile} cez/web-test-global-fetch: stale or invalid entry packages/web/src/api/transport.test.ts (1); remove it`,
      `${webTestGlobalFetchFile} cez/web-test-global-fetch: stale or invalid entry packages/web/src/zero.test.ts (0); remove it`,
      `${webTestGlobalFetchFile} cez/web-test-global-fetch: stale or invalid entry packages/web/src/negative.test.ts (-1); remove it`,
      `${webTestGlobalFetchFile} cez/web-test-global-fetch: stale or invalid entry packages/web/src/fraction.test.ts (1.5); remove it`,
    ]);
    expect(staleWebTestGlobalFetches()).toEqual([]);
  });
});
