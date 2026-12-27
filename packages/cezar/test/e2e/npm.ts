import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parse as parseYaml, parseAllDocuments, stringify as stringifyYaml } from 'yaml';
import { npmCli } from '../../../../scripts/release-smoke.mjs';
import { publicationManifests, RELEASE_MANIFEST_DIRS, type ManifestLike, type ReleaseManifests } from '../../src/release/manifests.ts';
import { withPublicationPackage } from '../../src/release/publication.ts';

/** This checkout. */
export const repo = resolve(import.meta.dirname, '../../../..');

// bound: npm downloads, builds, tsc and a package's own tests must each terminate.
const LIMITS = { encoding: 'utf8', timeout: 180_000, maxBuffer: 10 * 1024 * 1024 } as const;

export interface PackRecord {
  filename: string;
  files: Array<{ path: string }>;
}

/** Run this Node in `cwd` to its end. A failure shows the whole output: test runners report on stdout. */
export async function runNode(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  try {
    return (await promisify(execFile)(process.execPath, args, { ...LIMITS, cwd, env })).stdout;
  } catch (error) {
    const { stdout, stderr, message } = error as Error & { stdout?: string; stderr?: string };
    throw new Error(`${message}\n${stdout ?? ''}\n${stderr ?? ''}`, { cause: error });
  }
}

/** Run npm's own CLI file with this Node: on Windows `npm.cmd` needs a shell. */
export const runNpm = (args: readonly string[], cwd: string, env?: NodeJS.ProcessEnv) => runNode([npmCli(), ...args], cwd, env);

/** Pack the built package in `cwd` into `destination`. Synchronous, for a publication copy that exists only during its callback. */
export function npmPack(cwd: string, destination: string): PackRecord {
  const output = execFileSync(process.execPath, [npmCli(), 'pack', '--json', '--ignore-scripts', '--pack-destination', destination], { ...LIMITS, cwd });
  const record = (JSON.parse(output) as PackRecord[])[0];
  if (!record) throw new Error('npm pack should describe the generated tarball');
  return record;
}

/**
 * `env` in which npm resolves only versions that were public one day before the commit under test, so
 * a commit gets the same dependencies in each run. pnpm prefers versions of that age for its lockfile,
 * and lists in `workspace` each newer version that it locked. npm then has no date limit for that package.
 */
export function fixedReleases(env: NodeJS.ProcessEnv = process.env, workspace = join(repo, 'pnpm-workspace.yaml')): NodeJS.ProcessEnv {
  const committed = execFileSync('git', ['log', '-1', '--format=%cI'], { ...LIMITS, cwd: repo }).trim();
  const { minimumReleaseAgeExclude: newer = [] } = parseYaml(readFileSync(workspace, 'utf8')) as { minimumReleaseAgeExclude?: string[] };
  return {
    ...env,
    npm_config_before: new Date(Date.parse(committed) - 24 * 60 * 60 * 1000).toISOString(),
    // npm takes names without a version, and separates the values of a list by an empty line.
    ...(newer.length > 0 ? { npm_config_min_release_age_exclude: newer.map(entry => entry.replace(/(?<=.)@.*/, '')).join('\n\n') } : {}),
  };
}

/** Install the dependencies of `cwd`'s package.json and `specs`, with no lifecycle script. */
export async function npmInstall(cwd: string, specs: readonly string[] = [], env?: NodeJS.ProcessEnv): Promise<void> {
  await runNpm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', ...specs], cwd, fixedReleases(env));
}

/** Install pinned dependencies from `cwd`'s `pnpm-lock.yaml`, with no lifecycle script. */
export async function pnpmInstallFrozen(cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    await promisify(execFile)('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], { ...LIMITS, cwd, env });
  } catch (error) {
    const { stdout, stderr, message } = error as Error & { stdout?: string; stderr?: string };
    throw new Error(`${message}\n${stdout ?? ''}\n${stderr ?? ''}`, { cause: error });
  }
}

/**
 * Rewrite only `packageName` in `cwd`'s copied `package.json` and `pnpm-lock.yaml` to resolve from
 * the locally packed `tarball`, keeping every other dependency pinned to the committed lockfile.
 */
export async function pinPnpmLockfileTarball(cwd: string, packageName: string, tarball: string): Promise<void> {
  const bytes = await readFile(tarball);
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  const spec = `file:${tarball}`;

  const pkgPath = join(cwd, 'package.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { devDependencies?: Record<string, string> };
  if (!pkg.devDependencies || !(packageName in pkg.devDependencies)) {
    throw new Error(`${pkgPath} has no devDependency on ${packageName}`);
  }
  pkg.devDependencies[packageName] = spec;
  await writeFile(pkgPath, JSON.stringify(pkg, null, 2));

  const lockPath = join(cwd, 'pnpm-lock.yaml');
  type LockDoc = {
    importers?: Record<string, { devDependencies?: Record<string, { specifier: string; version: string }> }>;
    packages?: Record<string, { resolution?: Record<string, unknown>; [key: string]: unknown }>;
    snapshots?: Record<string, unknown>;
  };
  const docs = parseAllDocuments(await readFile(lockPath, 'utf8')).map(doc => doc.toJS() as LockDoc);
  const lock = docs.find(doc => doc?.importers?.['.']?.devDependencies?.[packageName]);
  const importerDep = lock?.importers?.['.']?.devDependencies?.[packageName];
  const prefix = `${packageName}@`;
  const oldPkgKey = Object.keys(lock?.packages ?? {}).find(key => key.startsWith(prefix));
  if (!lock || !importerDep || !oldPkgKey || !lock.packages) {
    throw new Error(`${lockPath} has no pinned entry for ${packageName}`);
  }
  const newPkgKey = `${packageName}@${spec}`;
  importerDep.specifier = spec;
  importerDep.version = spec;

  const pkgEntry = lock.packages[oldPkgKey]!;
  delete lock.packages[oldPkgKey];
  pkgEntry.resolution = { integrity, tarball: spec };
  lock.packages[newPkgKey] = pkgEntry;

  if (lock.snapshots) {
    const oldSnapKey = Object.keys(lock.snapshots).find(key => key.startsWith(prefix));
    if (oldSnapKey) {
      lock.snapshots[newPkgKey] = lock.snapshots[oldSnapKey];
      delete lock.snapshots[oldSnapKey];
    }
  }
  const rendered = docs.length > 1
    ? docs.map(doc => `---\n${stringifyYaml(doc)}`).join('\n')
    : stringifyYaml(docs[0]);
  await writeFile(lockPath, rendered);
}

export const readManifest = async (dir: string) => JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as ManifestLike;

/** The tarball a release publishes: the built package under its public name. Returns its path in `destination`. */
export async function packRelease(destination: string): Promise<string> {
  const sources = await Promise.all(Object.entries(RELEASE_MANIFEST_DIRS).map(async ([key, dir]) => [key, await readManifest(join(repo, dir))] as const));
  const { cezar } = publicationManifests(Object.fromEntries(sources) as unknown as ReleaseManifests);
  return join(destination, withPublicationPackage(join(repo, RELEASE_MANIFEST_DIRS.cezar), cezar, cwd => npmPack(cwd, destination)).filename);
}

/** Wait for every started command, also after a failure, so that none still writes when the test removes its folder. */
export async function together(commands: Array<Promise<unknown>>): Promise<void> {
  const failed = (await Promise.allSettled(commands)).find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}
