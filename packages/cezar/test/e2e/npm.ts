import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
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

/** Install the dependencies of `cwd`'s package.json and `specs`, with no lifecycle script. */
export async function npmInstall(cwd: string, specs: readonly string[] = [], env?: NodeJS.ProcessEnv): Promise<void> {
  await runNpm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock', ...specs], cwd, env);
}

/** Install pinned dependencies from `cwd`'s `package-lock.json`, with no lifecycle script. */
export async function npmCi(cwd: string, env?: NodeJS.ProcessEnv): Promise<void> {
  await runNpm(['ci', '--ignore-scripts', '--no-audit', '--no-fund'], cwd, env);
}

/**
 * Rewrite only `packageName` in `cwd`'s copied `package.json` and `package-lock.json` to install
 * from the locally packed `tarball`, keeping every other dependency pinned to the lockfile.
 */
export async function pinLockfileTarball(cwd: string, packageName: string, tarball: string, version: string): Promise<void> {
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

  const lockPath = join(cwd, 'package-lock.json');
  const lock = JSON.parse(await readFile(lockPath, 'utf8')) as {
    packages?: Record<string, { devDependencies?: Record<string, string>; resolved?: string; integrity?: string; version?: string }>;
  };
  const rootEntry = lock.packages?.[''];
  const pkgEntry = lock.packages?.[`node_modules/${packageName}`];
  if (!rootEntry?.devDependencies || !pkgEntry) {
    throw new Error(`${lockPath} has no pinned entry for ${packageName}`);
  }
  rootEntry.devDependencies[packageName] = spec;
  pkgEntry.resolved = spec;
  pkgEntry.integrity = integrity;
  pkgEntry.version = version;
  await writeFile(lockPath, JSON.stringify(lock, null, 2));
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
