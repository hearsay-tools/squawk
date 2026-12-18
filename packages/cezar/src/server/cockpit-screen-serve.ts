import { readFile } from 'node:fs/promises';
import { Hono, type Context } from 'hono';
import { cockpitComponent } from '../core/cockpit-component-registry.ts';
import { cockpitScreen } from '../core/cockpit-screen-registry.ts';

type Bundle = { entryPath: string; stylePath?: string | undefined };

async function asset({ entryPath, stylePath }: Bundle, style: boolean) {
  if (/\.tsx?$/.test(entryPath)) {
    // Registration permits this only in a source checkout, for a bundled feature.
    const tools = await import('../../scripts/build-plugin-screens.mjs');
    return style ? tools.compileScreenStyle(entryPath, stylePath) : tools.compileScreen(entryPath);
  }
  const file = style ? stylePath : entryPath;
  return file && readFile(file, 'utf8');
}

async function serve(c: Context, bundle: Bundle | undefined, name: string) {
  if (!bundle || (name !== 'entry.mjs' && name !== 'style.css')) return c.notFound();
  const style = name === 'style.css';
  const body = await asset(bundle, style);
  if (body === undefined) return c.notFound();
  return c.body(body, 200, {
    'content-type': `text/${style ? 'css' : 'javascript'}; charset=utf-8`,
    'x-content-type-options': 'nosniff', 'cache-control': 'no-store',
  });
}

export function createCockpitScreenRoutes() {
  return new Hono()
    .get('/cockpit/screens/:id/:asset', c => serve(c, cockpitScreen(c.req.param('id')), c.req.param('asset')))
    .get('/cockpit/components/:id/:asset', c => serve(c, cockpitComponent(c.req.param('id')), c.req.param('asset')));
}
