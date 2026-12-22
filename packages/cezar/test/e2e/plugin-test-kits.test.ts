import assert from 'node:assert/strict';
import { execFile as execFileCallback, execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { publicationManifests, RELEASE_MANIFEST_DIRS, type ManifestLike, type ReleaseManifests } from '../../src/release/manifests.ts';
import { withPublicationPackage } from '../../src/release/publication.ts';
import { assertNoNodeModulesAncestor, cleanChildEnv } from './copy-out.ts';

const execFile = promisify(execFileCallback);
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../../../..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const PACKAGE = '@hearsay-tools/squawk';
// bound: npm downloads, tsc and the consumer's tests must each terminate.
const COMMAND_TIMEOUT_MS = 180_000;
/** What the browser kit imports. A plugin author installs it; a user of Squawk needs none of it. */
const KIT_LIBRARIES = ['react', 'react-dom', 'react-router', '@testing-library/react', '@tanstack/react-query'];
const AUTHOR_TOOLS = ['jsdom', 'typescript', '@types/node', '@types/react', '@types/react-dom'];
const FIXTURES = ['plugin.ts', 'plugin.check.ts', 'screen.tsx', 'screen.check.tsx', 'entries.ts', 'dom.mjs'];

const readManifest = async (dir: string) => JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as ManifestLike;

/** Run a command to its end; a failure shows its whole output, which for `node --test` is on stdout. */
async function run(command: string, args: string[], cwd: string): Promise<string> {
  const options = { cwd, env: cleanChildEnv(join(cwd, 'home')), timeout: COMMAND_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 };
  try {
    return (await execFile(command, args, options)).stdout;
  } catch (error) {
    const { stdout, stderr, message } = error as Error & { stdout?: string; stderr?: string };
    throw new Error(`${command} ${args.join(' ')}: ${message}\n${stdout ?? ''}\n${stderr ?? ''}`, { cause: error });
  }
}

/** Wait for every started command, also after a failure, so that none still writes when the test removes its folder. */
async function together(commands: Array<Promise<unknown>>): Promise<void> {
  const failed = (await Promise.allSettled(commands)).find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

/** The tarball a release publishes: the built package under its public name. */
async function packRelease(root: string): Promise<string> {
  const sources = await Promise.all(Object.entries(RELEASE_MANIFEST_DIRS).map(async ([key, dir]) => [key, await readManifest(join(repo, dir))] as const));
  const { cezar } = publicationManifests(Object.fromEntries(sources) as unknown as ReleaseManifests);
  // Synchronous: the publication copy exists only until the action returns.
  const packed = withPublicationPackage(join(repo, RELEASE_MANIFEST_DIRS.cezar), cezar, cwd => execFileSync(
    npm, ['pack', '--json', '--ignore-scripts', '--pack-destination', root],
    { cwd, encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 },
  ));
  const record = (JSON.parse(packed) as Array<{ filename: string }>)[0];
  assert.ok(record, 'npm pack should describe the generated tarball');
  return join(root, record.filename);
}

async function install(dir: string, dependencies: Record<string, string>): Promise<void> {
  await mkdir(dir);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies }));
  await run(npm, ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock'], dir);
  const installed = join('node_modules', PACKAGE);
  assert.equal(realpathSync(join(dir, installed)), join(realpathSync(dir), installed), 'the package must be a copy, not a workspace link');
}

test('an external plugin typechecks and tests itself with the packed kits', { timeout: 600_000 }, async () => {
  const root = await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'hsq-plugin-test-kits-'));
  try {
    assertNoNodeModulesAncestor(root);
    const squawk = { [PACKAGE]: `file:${await packRelease(root)}` };

    // The versions the cockpit is built with, and nothing else of this repository.
    const web = await readManifest(join(repo, RELEASE_MANIFEST_DIRS.web));
    const cockpit: Record<string, string> = { ...web.devDependencies, ...web.dependencies };
    const tools = Object.fromEntries([...KIT_LIBRARIES, ...AUTHOR_TOOLS].map(name => [name, cockpit[name] ?? assert.fail(`packages/web does not use ${name}`)]));

    const user = join(root, 'user');
    const author = join(root, 'author');
    await together([
      install(user, squawk),
      // npm refuses even an optional peer whose range the project does not match, so Squawk declares none.
      install(join(root, 'react-18'), { ...squawk, react: '^18.0.0', 'react-dom': '^18.0.0' }),
      install(author, { ...squawk, ...tools }),
    ]);
    assert.deepEqual(KIT_LIBRARIES.filter(name => existsSync(join(user, 'node_modules', name))), []);

    for (const file of FIXTURES) await cp(join(here, 'plugin-consumer', file), join(author, file));
    await writeFile(join(author, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        target: 'ES2022', module: 'NodeNext', lib: ['ES2022', 'DOM', 'DOM.Iterable'], types: ['node'], jsx: 'react-jsx', strict: true,
        skipLibCheck: false, allowImportingTsExtensions: true, rewriteRelativeImportExtensions: true, rootDir: '.', outDir: 'out',
      },
      include: ['*.ts', '*.tsx'],
    }));
    await run(process.execPath, [join(author, 'node_modules/typescript/bin/tsc'), '-p', '.'], author);
    await together([
      run(process.execPath, ['--test', 'out/plugin.check.js'], author),
      // React's scheduler and jsdom keep handles open after the last test.
      run(process.execPath, ['--import', './dom.mjs', '--test', '--test-force-exit', 'out/screen.check.js'], author),
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
