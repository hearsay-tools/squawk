import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Hono } from 'hono';
import { getCockpitModule, registeredCockpitModules, type CockpitModuleDefinition } from '../core/cockpit-module-registry.ts';

/** Bare specifiers provided to plugin screen modules by the cockpit browser import map. */
export const COCKPIT_IMPORT_MAP_EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-router',
  '@hearsay-tools/squawk/cockpit-kit',
];

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const WEB_ROOT = resolve(PACKAGE_ROOT, '../web');
const CONTRACT_SRC_DIR = resolve(PACKAGE_ROOT, '../contract/src');
const CONTRACT_PREFIX = '@hearsay-tools/squawk/plugin/contract/';

/**
 * Load a registered cockpit module's JS source.
 * Built packages and host plugins serve prebuilt `.mjs`/`.js` directly with zero build tools.
 * Source checkouts (`tsx`) pointing at `.tsx`/`.ts` compile on demand with esbuild so booting
 * from source works without a manual build step.
 */
export async function loadCockpitModuleSource(mod: CockpitModuleDefinition): Promise<string> {
  const ext = extname(mod.entryPath);
  if (ext === '.mjs' || ext === '.js') {
    return readFile(mod.entryPath, 'utf8');
  }
  const { build } = await import('esbuild');
  const result = await build({
    entryPoints: [mod.entryPath],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    external: COCKPIT_IMPORT_MAP_EXTERNALS,
    plugins: [
      {
        name: 'squawk-source-screen-resolve',
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'ignore-css' }));
          b.onLoad({ filter: /.*/, namespace: 'ignore-css' }, () => ({ contents: '', loader: 'js' }));
          b.onResolve({ filter: /^@hearsay-tools\/squawk\/plugin\/contract\// }, (args) => {
            const sub = args.path.slice(CONTRACT_PREFIX.length);
            return { path: resolve(CONTRACT_SRC_DIR, `${sub}.ts`) };
          });
        },
      },
    ],
  });
  const output = result.outputFiles?.[0];
  if (!output) throw new Error(`Failed to compile cockpit module '${mod.id}' from ${mod.entryPath}`);
  return output.text;
}

/**
 * Load a registered cockpit module's stylesheet.
 * Built packages serve the prebuilt `style.css` verbatim. In source mode (`entryPath` is `.tsx`/`.ts`),
 * also compiles Tailwind v4 utilities referenced by the module's source directory against the cockpit's
 * `@theme` tokens on demand so booting from source matches the built package.
 */
export async function loadCockpitModuleStyle(mod: CockpitModuleDefinition): Promise<string> {
  if (!mod.stylePath) throw new Error(`Cockpit module '${mod.id}' has no stylePath.`);
  const raw = await readFile(mod.stylePath, 'utf8');
  const ext = extname(mod.entryPath);
  if (ext === '.mjs' || ext === '.js') return raw;
  const twLib = resolve(WEB_ROOT, 'node_modules/tailwindcss/dist/lib.mjs');
  if (!existsSync(twLib)) return raw;
  const { compile } = (await import(pathToFileURL(twLib).href)) as {
    compile: (css: string) => Promise<{ build: (candidates: string[]) => string }>;
  };
  const webIndexCss = readFileSync(resolve(WEB_ROOT, 'src/styles/index.css'), 'utf8');
  const utilitiesCss = readFileSync(resolve(WEB_ROOT, 'node_modules/tailwindcss/utilities.css'), 'utf8');
  const themeCss = readFileSync(resolve(WEB_ROOT, 'node_modules/tailwindcss/theme.css'), 'utf8');
  const variants = [...webIndexCss.matchAll(/^@custom-variant\b[^\n]*(?:\n[\s\S]*?\n\})?/gm)].map(m => m[0]);
  const themes = [...webIndexCss.matchAll(/^@theme\b[\s\S]*?^\}/gm)].map(m => m[0]);
  const refTheme = `${themeCss}\n${themes.join('\n')}`.replace(/@theme(?:\s+(?:static|inline|default))*\s*\{/g, '@theme reference {');
  const compiler = await compile(`${refTheme}\n${variants.join('\n')}\n@layer utilities {\n${utilitiesCss}\n}`);
  const srcDir = dirname(mod.entryPath);
  const candidates = new Set<string>();
  for (const f of readdirSync(srcDir)) {
    if (!/\.(ts|tsx)$/.test(f)) continue;
    const txt = readFileSync(resolve(srcDir, f), 'utf8');
    for (const token of txt.split(/[\s"'`]+/)) {
      if (token.length > 0 && token.length < 120) candidates.add(token);
    }
  }
  return `${compiler.build([...candidates])}\n${raw}`;
}

export function createCockpitModuleRoutes(): Hono {
  return new Hono()
    .get('/cockpit/modules', (c) => c.json({
      modules: registeredCockpitModules().map(m => ({
        id: m.id,
        route: m.route,
        title: m.title ?? m.id,
        entryUrl: `/api/v1/cockpit/modules/${encodeURIComponent(m.id)}/entry.mjs`,
        ...(m.stylePath ? { styleUrl: `/api/v1/cockpit/modules/${encodeURIComponent(m.id)}/style.css` } : {}),
      })),
    }))
    .get('/cockpit/modules/:id/entry.mjs', async (c) => {
      const mod = getCockpitModule(c.req.param('id'));
      if (!mod) return c.json({ error: 'Unknown cockpit module' }, 404);
      const source = await loadCockpitModuleSource(mod);
      return new Response(source, {
        status: 200,
        headers: {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    })
    .get('/cockpit/modules/:id/style.css', async (c) => {
      const mod = getCockpitModule(c.req.param('id'));
      if (!mod?.stylePath) return c.json({ error: 'Unknown cockpit module stylesheet' }, 404);
      const css = await loadCockpitModuleStyle(mod);
      return new Response(css, {
        status: 200,
        headers: {
          'content-type': 'text/css; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    });
}
