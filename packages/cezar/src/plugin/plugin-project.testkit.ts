import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const roots: string[] = [];
export function cleanPluginProjects(): void {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

/** An empty temporary folder, which `cleanPluginProjects()` removes. */
export function tempFolder(name: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `hsq-${name}-`)));
  roots.push(root);
  return root;
}

const requireHere = createRequire(import.meta.url);
const TOOLS = {
  esbuild: () => requireHere.resolve('esbuild/package.json'),
  typescript: () => requireHere.resolve('typescript/package.json'),
  tailwindcss: () => createRequire(requireHere.resolve('../../../web/package.json')).resolve('tailwindcss/package.json'),
} as const;

export const PLUGIN_SOURCES = {
  'package.json': JSON.stringify({ name: '@fixture/notes', version: '1.0.0', type: 'module', exports: './dist/index.js', files: ['dist'], engines: { squawk: '*' } }),
  'tsconfig.build.json': JSON.stringify({ compilerOptions: { target: 'ES2022', lib: ['ES2022', 'DOM'], module: 'ESNext', moduleResolution: 'bundler', strict: true, types: [], rewriteRelativeImportExtensions: true }, include: ['src/*.ts', 'src/store/*.ts'] }),
  'src/index.ts': "import { note } from './store/notes.ts';\nexport default function setup(api: { registerHttpRoute(route: object): void }): void {\n  api.registerHttpRoute({ id: 'notes', method: 'GET', path: '/api/v1/notes', handle: () => Response.json({ note }) });\n}\n",
  'src/store/notes.ts': "export const note: string = 'a note';\n",
  'README.md': '# Notes\n',
  LICENSE: 'MIT\n',
};

export const SCREEN_SOURCES = {
  'src/screen/index.tsx': "import { useState } from 'react';\nexport default function Screen() { const [text] = useState('hello'); return <p className=\"bg-card text-accent-text\">{text}</p>; }\n",
};

/** A plugin folder with `files`, and with `tools` as its own installed development dependencies. */
export function pluginProject(files: Readonly<Record<string, string>>, tools: ReadonlyArray<keyof typeof TOOLS> = []): string {
  const root = tempFolder('plugin-project');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  for (const tool of tools) symlinkSync(dirname(TOOLS[tool]()), join(root, 'node_modules', tool), 'junction');
  return root;
}
