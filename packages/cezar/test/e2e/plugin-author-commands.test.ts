import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { PLUGIN_SOURCES, SCREEN_SOURCES } from '../../src/plugin/plugin-project.testkit.ts';
import { RELEASE_MANIFEST_DIRS } from '../../src/release/manifests.ts';
import { cleanChildEnv } from './copy-out.ts';
import { hsq, type Host } from './installed-host.ts';
import { fixedReleases, npmInstall, npmPack, packRelease, readManifest, repo, runNode, together } from './npm.ts';

const PACKAGE = '@hearsay-tools/squawk';
const TOOLS = ['typescript', 'esbuild', 'tailwindcss'];
const TSCONFIG = JSON.parse(PLUGIN_SOURCES['tsconfig.build.json']) as { compilerOptions: object };

/** A plugin that registers its screen, and a test that starts a cockpit and looks for the plugin in it. */
const SOURCES = {
  ...PLUGIN_SOURCES,
  ...SCREEN_SOURCES,
  // The declarations of Squawk use the types of Node.
  'tsconfig.build.json': JSON.stringify({ ...TSCONFIG, compilerOptions: { ...TSCONFIG.compilerOptions, types: ['node'], skipLibCheck: true } }),
  'src/index.ts': `import { fileURLToPath } from 'node:url';
import { note } from './store/notes.ts';
import type { SquawkPlugin } from '${PACKAGE}/plugin';
const setup: SquawkPlugin = api => {
  api.registerHttpRoute({ id: 'notes', method: 'GET', path: '/api/v1/notes', handle: () => Response.json({ note }) });
  api.registerCockpitScreen({ id: 'notes', scope: 'project', route: '/notes', title: 'Notes',
    entryPath: fileURLToPath(new URL('./screen.mjs', import.meta.url)), stylePath: fileURLToPath(new URL('./style.css', import.meta.url)) });
};
export default setup;
`,
  'test-built.mjs': `import { startPluginTestCockpit } from '${PACKAGE}/plugin/test';
const cockpit = await startPluginTestCockpit();
try {
  const { note } = await cockpit.get('/notes');
  const { cockpitScreens } = await cockpit.get('/health');
  console.log(JSON.stringify({ tested: { note, screens: cockpitScreens.map(screen => screen.id).filter(id => id === 'notes'), tested: process.env.HSQ_PLUGIN_DIR } }));
} finally { await cockpit.close(); }
`,
};

async function plugin(dir: string, devDependencies: Record<string, string>): Promise<void> {
  const manifest = { ...JSON.parse(SOURCES['package.json']) as object, devDependencies, scripts: { build: 'hsq plugins build', 'test:built': 'node test-built.mjs' } };
  for (const [path, text] of Object.entries({ ...SOURCES, 'package.json': JSON.stringify(manifest) })) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  await npmInstall(dir, [], cleanChildEnv(join(dir, 'home')));
}

const tested = (stdout: string) => (JSON.parse(stdout.split('\n').find(line => line.startsWith('{"tested"')) ?? '{}') as { tested?: unknown }).tested;

test('a plugin author builds, checks and tests a plugin with the packed Squawk, and a user gets no build tool', { timeout: 600_000 }, async () => {
  // The package check and the test cockpit use the system folder themselves.
  const root = await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'hsq-plugin-author-'));
  try {
    const tarball = await packRelease(root);
    const manifests = await Promise.all([RELEASE_MANIFEST_DIRS.web, RELEASE_MANIFEST_DIRS.cezar].map(dir => readManifest(join(repo, dir))));
    const versions: Record<string, string> = Object.assign({}, ...manifests.flatMap(({ dependencies, devDependencies }) => [dependencies, devDependencies]));
    const squawk = { [PACKAGE]: `file:${tarball}` };
    const tools = Object.fromEntries([...TOOLS, '@types/node'].map(name => [name, versions[name] ?? assert.fail(`this repository does not use ${name}`)]));
    const [author, user] = [join(root, 'author'), join(root, 'user')];
    await together([plugin(author, { ...squawk, ...tools }), plugin(user, squawk)]);
    const host = (cwd: string): Host => ({ cli: join(cwd, 'node_modules', PACKAGE, 'dist/hsq.js'), cwd, home: join(cwd, 'home') });
    const command = (cwd: string, ...args: string[]) => runNode([host(cwd).cli, 'plugins', ...args], cwd, fixedReleases(cleanChildEnv(host(cwd).home)));

    // A user of Squawk has none of the tools, and the error names the one to install.
    assert.deepEqual(TOOLS.filter(name => existsSync(join(user, 'node_modules', name))), []);
    const refused = await hsq(host(user), 'plugins', 'build');
    assert.equal(refused.code, 1);
    assert.equal(refused.stderr.trim(), 'hsq plugins needs typescript, which @fixture/notes does not install. Run: npm install --save-dev typescript');

    await command(author, 'build');
    assert.deepEqual((await readdir(join(author, 'dist'), { recursive: true })).sort(), ['index.js', 'screen.mjs', 'store', join('store', 'notes.js'), 'style.css']);
    assert.match(await readFile(join(author, 'dist/style.css'), 'utf8'), /\.bg-card\{background-color:/);
    assert.match(await command(author, 'check'), /The package has no problem\./);

    // The test cockpit installs the plugin, so a package that the check accepts also installs.
    const built = await command(author, 'compat', '--squawk', tarball);
    assert.deepEqual(tested(built), { note: 'a note', screens: ['notes'] });
    assert.match(built, /Run npm ci to go back/);

    const packed = join(author, npmPack(author, author).filename);
    await rm(join(author, 'dist'), { recursive: true });
    const published = await command(author, 'compat', '--squawk', tarball, '--plugin', packed);
    assert.deepEqual(tested(published), { note: 'a note', screens: ['notes'], tested: join(author, '.hsq-compat/package') });
    assert.equal(existsSync(join(author, '.hsq-compat')), false);
    assert.deepEqual(await readdir(join(author, 'home')).catch(() => []), [], 'the author commands use no Squawk home');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
