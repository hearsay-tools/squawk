import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type * as Esbuild from 'esbuild';
import { COCKPIT_MODULES } from './cockpit-modules.ts';

/**
 * The compiler of plugin screens. Squawk's own build and `hsq plugins build` both use it, so a bundled
 * screen and an installed one get the same output. The caller supplies esbuild and Tailwind: Squawk
 * does not depend on them at run time.
 */

export interface TailwindApi {
  compile(css: string): Promise<{ build(candidates: string[]): string }>;
}

export interface ScreenTools {
  readonly esbuild: Pick<typeof Esbuild, 'build' | 'transform'>;
  readonly tailwind: TailwindApi;
}

const read = (file: string) => readFileSync(file, 'utf8');

/**
 * The theme that a screen compiles against: Tailwind's own theme, then the `@theme` blocks and the
 * custom variants of the cockpit's `index.css`. Each block is a reference, so a screen reads the
 * cockpit's tokens and never sets them.
 */
export function cockpitTheme(tailwindTheme: string, cockpitCss: string): string {
  const variants = cockpitCss.match(/^@custom-variant [^\n{]+(?:;|\{[\s\S]*?^\})/gm) ?? [];
  const themes = cockpitCss.match(/^@theme\b[\s\S]*?^\}/gm) ?? [];
  if (themes.length === 0) throw new Error('The cockpit styles have no @theme block.');
  return `${[tailwindTheme, ...themes].join('\n').replace(/@theme[^{}]*\{/g, '@theme reference {')}\n${variants.join('\n')}\n`;
}

/** The entries of a screen folder: a page (`index`) and embedded components (`components`). */
export function screenEntries(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const entries = ['index', 'components'].flatMap(stem => {
    const files = ['tsx', 'ts'].map(extension => join(dir, `${stem}.${extension}`)).filter(file => existsSync(file));
    if (files.length > 1) throw new Error(`${dir} has two ${stem} entries`);
    return files;
  });
  if (entries.length === 0) throw new Error(`${dir} requires an index or components entry`);
  return entries;
}

/** The files that an entry builds to. `componentAssets()` finds the component files by these names. */
export function screenAssetNames(entry: string): { module: string; style: string } {
  return /^components\.tsx?$/.test(basename(entry))
    ? { module: 'components.mjs', style: 'components.css' }
    : { module: 'screen.mjs', style: 'style.css' };
}

/** One browser module, and the files in it relative to `root`. */
export async function bundleScreen(
  esbuild: ScreenTools['esbuild'], entry: string, root: string, options: Pick<Esbuild.BuildOptions, 'alias' | 'logLevel'> = {},
): Promise<{ code: string; inputs: string[] }> {
  const { metafile, outputFiles } = await esbuild.build({
    absWorkingDir: root, entryPoints: [entry], write: false, metafile: true, bundle: true, minify: true, platform: 'browser',
    format: 'esm', target: 'es2022', jsx: 'automatic', loader: { '.css': 'empty' }, external: [...COCKPIT_MODULES], ...options,
  });
  return { code: outputFiles[0]!.text, inputs: Object.keys(metafile.inputs) };
}

/** Every word of the screen sources that can be a class name, and the text of their stylesheets. */
function screenSources(dir: string, stylePath?: string): { candidates: string[]; custom: string } {
  const candidates = new Set<string>();
  const styles = new Set<string>();
  for (const name of (readdirSync(dir, { recursive: true }) as string[]).sort()) {
    const file = join(dir, name);
    if (name.endsWith('.css')) styles.add(file);
    if (!/\.tsx?$/.test(name) || /\.(?:test|testkit)\.tsx?$/.test(name)) continue;
    // Scan each string delimiter separately: quotes inside arbitrary variants are significant.
    const source = read(file);
    for (const delimiter of [/[\s"]+/, /[\s']+/, /[\s`]+/]) {
      for (const token of source.split(delimiter)) if (token) candidates.add(token);
    }
  }
  if (stylePath) styles.add(stylePath);
  return { candidates: [...candidates], custom: [...styles].map(read).join('\n') };
}

/** The styles of an entry's folder, or `''` when it has none. Unlayered cockpit accessibility rules win. */
export async function compileScreenStyle({ esbuild, tailwind }: ScreenTools, theme: string, entry: string, stylePath?: string): Promise<string> {
  const compiler = await tailwind.compile(`${theme}@layer utilities { @tailwind utilities; }`);
  const { candidates, custom } = screenSources(dirname(entry), stylePath);
  const css = compiler.build(candidates) + (custom ? `\n@layer components {${custom}}` : '');
  const { code } = await esbuild.transform(css, { loader: 'css', minify: true, legalComments: 'none' });
  if (code.includes(':root')) throw new Error(`${entry} cannot redefine cockpit root tokens`);
  if (!code.trim() || code.trim() === '@layer utilities;') return '';
  // Late utilities such as .hidden must not override the cockpit sidebar's md:flex.
  return `@scope ([data-slot="plugin-screen-host"], [data-slot="plugin-component-host"]){${code.trim()}}`;
}
