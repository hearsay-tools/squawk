import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runPluginSetup } from '../plugin/api.ts';
import { sealCockpitScreens, screenHealth } from '../core/cockpit-screen-registry.ts';
import { createCockpitScreenRoutes } from './cockpit-screen-serve.ts';
import { buildScreen, screenAssets } from '../../scripts/build-plugin-screens.mjs';

it('serves registered files only, and uses the same browser build in memory and on disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'screen-'));
  try {
    const entryPath = join(dir, 'index.tsx');
    const stylePath = join(dir, 'style.css');
    const prebuilt = join(dir, 'demo.js');
    writeFileSync(entryPath, `export default function Notes() { return <div className="p-2 bg-card touch:flex data-[state='open']:p-[13px]"/> }`);
    writeFileSync(stylePath, '.demo { display: grid; }');
    writeFileSync(prebuilt, 'export default () => null');
    const screen = { id: 'notes', route: '/notes', title: 'Notes', entryPath };
    await expect(runPluginSetup(api => api.registerCockpitScreen(screen))).rejects.toThrow(/entry/);
    await runPluginSetup(api => api.registerCockpitScreen(screen), { bundledFeature: 'notes' });
    await runPluginSetup(api => {
      api.registerCockpitScreen({ ...screen, id: 'demo', route: '/demo', entryPath: prebuilt, stylePath });
      api.registerCockpitScreen({ ...screen, id: 'plain', route: '/plain', entryPath: prebuilt });
    });
    sealCockpitScreens();
    expect(screenHealth().cockpitScreens).toHaveLength(3);
    const app = createCockpitScreenRoutes();
    const get = (path: string) => app.request(`/cockpit/screens/${path}`);
    for (const path of ['missing/entry.mjs', 'plain/style.css', 'demo/file.js']) expect((await get(path)).status).toBe(404);
    for (const [asset, file, mime] of [['entry.mjs', prebuilt, 'javascript'], ['style.css', stylePath, 'css']] as const) {
      const res = await get(`demo/${asset}`);
      expect(res.headers.get('content-type')).toBe(`text/${mime}; charset=utf-8`);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(await res.text()).toBe(readFileSync(file, 'utf8'));
    }
    const js = await (await get('notes/entry.mjs')).text();
    expect(js).toContain('react/jsx-runtime');
    const css = await (await get('notes/style.css')).text();
    expect(css).toMatch(/^@scope \(\[data-slot="plugin-screen-host"\]\)\{[\s\S]*\}$/);
    for (const token of ['@layer utilities', '.bg-card', '.p-2', '.touch', '13px', '@layer components', '.demo']) expect(css).toContain(token);
    expect(css).not.toContain(':root');
    const out = join(dir, 'dist');
    await buildScreen(entryPath, out);
    expect(readFileSync(join(out, 'screen.mjs'), 'utf8')).toBe(js);
    expect(readFileSync(join(out, 'style.css'), 'utf8')).toBe(css);
    expect(await screenAssets('notes', entryPath)).toEqual(['dist/features/notes/screen.mjs', 'dist/features/notes/style.css']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('omits empty styles and ignores utility names in screen tests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'plain-screen-'));
  try {
    const entry = join(dir, 'index.ts');
    writeFileSync(entry, 'export default () => null');
    writeFileSync(join(dir, 'index.test.ts'), 'const unused = "p-4"');
    expect(await screenAssets('plain', entry)).toEqual(['dist/features/plain/screen.mjs']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
