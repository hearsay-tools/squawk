import { readdirSync, statSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Entry lookup order for built bundles and source checkouts. */
export const BUNDLED_FEATURE_ENTRY_FILES = ['index.mjs', 'index.js', 'index.ts'] as const;

export interface BundledFeatureFolder {
  readonly id: string;
  readonly path: string;
  readonly entry: string;
}

/** The features folder shipped beside this module's folder. */
export function bundledFeaturesDir(): string {
  return fileURLToPath(new URL('../features/', import.meta.url));
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Source checkouts keep a bundled feature's own package in `<repo>/plugins/<id>`; its build ships as `dist/features/<id>`. */
function standaloneFeatureFolders(): BundledFeatureFolder[] {
  if (!import.meta.url.endsWith('.ts')) return [];
  return featureFolders(fileURLToPath(new URL('../../../../plugins/', import.meta.url)), 'src');
}

function byId(a: BundledFeatureFolder, b: BundledFeatureFolder): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Discover features in locale-independent folder-name order. An explicit folder is the only one
 * scanned. A feature in both default folders throws: neither copy may win unnoticed.
 */
export function bundledFeatureFolders(dir?: string): BundledFeatureFolder[] {
  if (dir !== undefined) return featureFolders(dir);
  const own = featureFolders(bundledFeaturesDir());
  const standalone = standaloneFeatureFolders();
  for (const { id, path } of standalone) {
    const other = own.find(folder => folder.id === id);
    if (other) throw new Error(`Two bundled features have the id "${id}": ${other.path} and ${path}. Remove one.`);
  }
  return [...own, ...standalone].sort(byId);
}

/** Missing bundles are valid. */
function featureFolders(dir: string, inner = ''): BundledFeatureFolder[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return entries.filter(folder => folder.isDirectory()).flatMap(folder => {
    const path = join(dir, folder.name, inner);
    const entry = BUNDLED_FEATURE_ENTRY_FILES.map(file => join(path, file)).find(isFile);
    return entry ? [{ id: folder.name, path, entry }] : [];
  }).sort(byId);
}
