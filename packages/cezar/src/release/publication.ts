import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import type { ManifestLike } from './manifests.ts';
import { gitSync } from '../git-command.ts';

const CLI_FILES = ['dist', 'web/dist', 'scripts', 'README.md'] as const;
const AUTOMATIC_NPM_SCRIPTS = new Set([
  'prepublish', 'prepare', 'prepublishOnly', 'prepack', 'postpack', 'publish', 'postpublish',
  'preinstall', 'install', 'postinstall', 'preversion', 'version', 'postversion',
  'pretest', 'test', 'posttest', 'prestop', 'stop', 'poststop', 'prestart', 'start', 'poststart',
  'prerestart', 'restart', 'postrestart', 'preshrinkwrap', 'shrinkwrap', 'postshrinkwrap',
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

function isSafeEntryTarget(target: unknown): boolean {
  return typeof target === 'string' && (
    target === './package.json' || target.startsWith('./dist/') || target.startsWith('./web/dist/')
  );
}

function hasSafeExports(value: unknown): boolean {
  if (typeof value === 'string') return isSafeEntryTarget(value);
  if (!value || typeof value !== 'object') return false;
  return Object.values(value).every(hasSafeExports);
}

/**
 * The CLI is the only package whose source tree is known to be absent from its npm tarball.
 * Keep this allowlist narrow: npm's default files and entry-point rules can make an otherwise
 * unlisted source tree part of a package, so an unfamiliar manifest must take the safe path.
 */
function hasKnownCliFiles(manifest: ManifestLike): boolean {
  return Array.isArray(manifest.files) && manifest.files.length === CLI_FILES.length
    && CLI_FILES.every((file, index) => manifest.files[index] === file);
}

function hasKnownCliEntries(manifest: ManifestLike): boolean {
  const bin = manifest.bin;
  if (typeof bin !== 'object' || bin === null || JSON.stringify(bin) !== JSON.stringify({ hsq: 'dist/hsq.js' })) return false;
  if (['main', 'module', 'browser', 'types', 'typings', 'man', 'directories', 'typesVersions']
    .some(key => manifest[key] !== undefined)) return false;
  return manifest.exports === undefined || hasSafeExports(manifest.exports);
}

function hasNoAutomaticScripts(manifest: ManifestLike): boolean {
  const scripts = manifest.scripts;
  return typeof scripts !== 'object' || scripts === null
    || !Object.keys(scripts).some(script => AUTOMATIC_NPM_SCRIPTS.has(script));
}

function isKnownCliManifest(manifest: ManifestLike): boolean {
  return hasKnownCliFiles(manifest) && hasKnownCliEntries(manifest) && hasNoAutomaticScripts(manifest);
}

function copySource(dir: string, stage: string, manifest: ManifestLike): void {
  const skipSourceTrees = isKnownCliManifest(manifest);
  cpSync(dir, stage, {
    recursive: true,
    filter: source => {
      const topLevel = relative(dir, source).split(sep)[0];
      return !['node_modules', '.git'].includes(basename(source)) && (!skipSourceTrees || !['src', 'test'].includes(topLevel));
    },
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
