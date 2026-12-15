import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';
import { cockpitScreen, type RegisteredScreen } from '../core/cockpit-screen-registry.ts';

async function asset({ entryPath, stylePath }: RegisteredScreen, style: boolean) {
  if (/\.tsx?$/.test(entryPath)) {
    // Registration permits this only in a source checkout, for a bundled feature.
    const tools = await import('../../scripts/build-plugin-screens.mjs');
    return style ? tools.compileScreenStyle(entryPath, stylePath) : tools.compileScreen(entryPath);
  }
  const file = style ? stylePath : entryPath;
  return file && readFile(file, 'utf8');
}

export function createCockpitScreenRoutes() {
  return new Hono().get('/cockpit/screens/:id/:asset', async c => {
    const screen = cockpitScreen(c.req.param('id'));
    const name = c.req.param('asset');
    if (!screen || (name !== 'entry.mjs' && name !== 'style.css')) return c.notFound();
    const style = name === 'style.css';
    const body = await asset(screen, style);
    if (body === undefined) return c.notFound();
    return c.body(body, 200, {
      'content-type': `text/${style ? 'css' : 'javascript'}; charset=utf-8`,
      'x-content-type-options': 'nosniff', 'cache-control': 'no-store',
    });
  });
}
