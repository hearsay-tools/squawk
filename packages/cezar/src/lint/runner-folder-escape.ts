import type { AstRule } from './ast-rule.ts';
import { bundledRunnerIds } from '../plugin/bundled-runners.ts';
import { type FolderEscapeKind, classifyInFolder, folderCheck, normalizeUrlSegment, productionSource } from './folder-escape.ts';
export type {
  FolderEscapeFinding as RunnerFolderEscapeFinding,
  FolderEscapeException as RunnerFolderEscapeException,
  FolderEscapeKind as RunnerFolderEscapeKind,
} from './folder-escape.ts';

/**
 * Each bundled runner folder must stay self-contained so its built folder (`dist/runners/<id>/`)
 * can be copied into `<config>/plugins/` unchanged and run with no `npm install`
 * (spec 2026-11-25-self-contained-runner-folders, decision 6, hearsay-tools/squawk#4255).
 *
 * The common analyzer in folder-escape.ts documents the supported syntax and its limits.
 */
const RUNNERS_DIR = 'packages/cezar/src/runners/';
const SHARED_FOLDERS = new Set(['fixture']);
const PLUGIN_SPECIFIER = /^@hearsay-tools\/squawk\/plugin(?:\/|$)/;

/** The runner id for `file` under `packages/cezar/src/runners/<id>/`, excluding `fixture/`. */
export function runnerIdOf(file: string): string | undefined {
  if (!file.startsWith(RUNNERS_DIR)) return undefined;
  const [id, ...rest] = file.slice(RUNNERS_DIR.length).split('/');
  if (!id || rest.length === 0 || SHARED_FOLDERS.has(id)) return undefined;
  return id;
}

/** The runner folder prefix (`packages/cezar/src/runners/<id>/`) for `file`, or `undefined`. */
export function runnerFolderOf(file: string): string | undefined {
  const id = runnerIdOf(file);
  return id === undefined ? undefined : `${RUNNERS_DIR}${id}/`;
}

export function applies(file: string): boolean {
  return runnerIdOf(file) !== undefined && productionSource(file);
}

/** Whether a non-relative module specifier is allowed inside a self-contained runner folder. */
export function isAllowedPackageSpecifier(specifier: string): boolean {
  if (specifier.includes('\\')) return false;
  if (specifier.startsWith('node:')) {
    const rest = specifier.slice(5);
    return rest.length > 0 && !rest.startsWith('/') && !rest.split('/').some(seg => normalizeUrlSegment(seg) === '..');
  }
  return PLUGIN_SPECIFIER.test(specifier) && !specifier.split('/').some(seg => normalizeUrlSegment(seg) === '..');
}

export function classifySpecifier(file: string, specifier: string | undefined, mode: 'esm' | 'cjs' = 'esm') {
  return classifyInFolder(runnerFolderOf(file), isAllowedPackageSpecifier, file, specifier, mode);
}

function messageFor(kind: FolderEscapeKind, target: string, folder: string): string {
  switch (kind) {
    case 'url':
      return `A runner folder must stay self-contained: new URL(..., import.meta.url) resolves to ${target}, outside ${folder}. Keep runner assets inside ${folder} or use @hearsay-tools/squawk/plugin (hearsay-tools/squawk#4255).`;
    case 'path':
      return `A runner folder must stay self-contained: this path join/resolve climbs out of ${folder} to ${target}. Keep runner assets inside ${folder} or use @hearsay-tools/squawk/plugin (hearsay-tools/squawk#4255).`;
    case 'import':
      return `A runner folder must stay self-contained: relative import resolves to ${target}, outside ${folder}. Import core APIs from @hearsay-tools/squawk/plugin or keep the code inside ${folder} (hearsay-tools/squawk#4255).`;
    case 'package':
      return `A runner folder must stay self-contained: package ${target} is not allowed here. Import only node:* built-ins, @hearsay-tools/squawk/plugin*, or files inside ${folder} (hearsay-tools/squawk#4255).`;
  }
}

const runners = folderCheck({
  kind: 'runner', dir: RUNNERS_DIR, ids: bundledRunnerIds, idOf: runnerIdOf, applies,
  allowed: isAllowedPackageSpecifier, messageFor,
});
export const runnerFolderEscapeBaselineDir = runners.baselineDir;
export const runnerFolderEscapeBaselineFile = runners.baselineFile;
export const readRunnerFolderEscapeExceptions = runners.read;
export const runnerFolderEscapes = runners.findings;
export const scanRunnerFolderEscapes = runners.scan;
export const runnerFolderEscapeVisitors = runners.visitors;
export const staleRunnerFolderEscapes = runners.stale;

/** Whether `runnerId`'s baseline file still holds any escape entry (used by the copy-out test). */
export function hasRunnerFolderEscapeBaselineEntries(runnerId: string, root?: string): boolean {
  return readRunnerFolderEscapeExceptions(runnerId, root).length > 0;
}

export const runnerFolderEscape: AstRule = {
  name: 'runner-folder-escape',
  description: 'A runner folder stays self-contained: no relative path escaping the folder and no package import outside node:* and @hearsay-tools/squawk/plugin* (hearsay-tools/squawk#4255).',
  applies,
  create: (report, { file }) => runnerFolderEscapeVisitors(report, file),
};
