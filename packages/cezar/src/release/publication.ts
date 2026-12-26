import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { productIdentity } from '../home/identity.ts';
import type { ManifestLike } from './manifests.ts';
import { gitSync } from '../git-command.ts';

const CLI_FILES = ['dist', 'web/dist', 'scripts', 'README.md'] as const;
const PACK_PUBLISH_SCRIPTS = new Set([
  'prepublishOnly', 'prepack', 'prepare', 'postpack', 'publish', 'postpublish',
]);

function sourceManifest(dir: string, manifest: ManifestLike): ManifestLike {
  if (manifest.gitHead) return manifest;
  try {
    // npm normally discovers this from its cwd. The disposable copy is outside Git;
    // retain the source SHA so stable publish retries can verify the existing version.
    const gitHead = gitSync(['rev-parse', 'HEAD'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return { ...manifest, gitHead };
  } catch { return manifest; } // Local package fixtures need not be in a Git repository.
}

function hasBuiltExports(value: unknown): boolean {
  if (typeof value === 'string') return value === './package.json' || /^\.\/dist\/(?:[\w-]+\/)*[\w-]+(?:\.d\.ts|\.js)$/.test(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const targets = Object.values(value);
  return targets.length > 0 && targets.every(hasBuiltExports);
}

// Match the built CLI, not arbitrary npm globs. npm can add entry points outside
// `files`, and pack/publish hooks can read anything in the source checkout.
function isKnownCliManifest(manifest: ManifestLike): boolean {
  const { files, scripts } = manifest;
  if (manifest.name !== productIdentity().npmPackage || !isDeepStrictEqual(files, CLI_FILES)) return false;
  if (!isDeepStrictEqual(manifest.bin, { hsq: 'dist/hsq.js' }) || !hasBuiltExports(manifest.exports)) return false;
  if (['main', 'module', 'browser', 'types', 'typings', 'man', 'directories', 'typesVersions']
    .some(key => key in manifest)) return false;
  return typeof scripts === 'object' && scripts !== null && !Array.isArray(scripts)
    && !Object.keys(scripts).some(script => PACK_PUBLISH_SCRIPTS.has(script));
}

function copySource(dir: string, stage: string, manifest: ManifestLike): void {
  const skipSourceTrees = isKnownCliManifest(manifest);
  const sourceDir = join(dir, 'src');
  const testDir = join(dir, 'test');
  cpSync(dir, stage, {
    recursive: true,
    filter: source => !['node_modules', '.git'].includes(basename(source))
      && (!skipSourceTrees || (source !== sourceDir && source !== testDir)),
  });
}

/** Publish a renamed manifest from a disposable copy. Never rewrite a source workspace name. */
export function withPublicationPackage<T>(dir: string, manifest: ManifestLike, action: (cwd: string) => T): T {
  const bytes = readFileSync(join(dir, 'package.json'), 'utf8');
  if (JSON.parse(bytes).name === manifest.name) return action(dir);
  const root = mkdtempSync(join(tmpdir(), 'release-package-'));
  const stage = join(root, 'package');
  try {
    copySource(dir, stage, manifest);
    writeFileSync(join(stage, 'package.json'), `${JSON.stringify(sourceManifest(dir, manifest), null, 2)}\n`);
    return action(stage);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
