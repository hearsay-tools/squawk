import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Home } from '../../src/home/home.ts';
import { projectPaths } from '../../src/project-paths.ts';
import { RELEASE_MANIFEST_DIRS } from '../../src/release/manifests.ts';
import { RunStore } from '../../src/runs/store.ts';
import { mergeWriteWorkspaceConfig } from '../../src/workspace/config.ts';
import { assertNoNodeModulesAncestor, cleanChildEnv } from './copy-out.ts';
import { get, hsq, publishFiles, withServer } from './installed-host.ts';
import { npmInstall, packRelease, readManifest, repo, runNode, together } from './npm.ts';

const PACKAGE = '@hearsay-tools/squawk';
/** What the browser kit imports. A plugin author installs it; a user of Squawk needs none of it. */
const KIT_LIBRARIES = ['react', 'react-dom', 'react-router', '@testing-library/react', '@tanstack/react-query'];
const AUTHOR_TOOLS = ['jsdom', 'typescript', '@types/node', '@types/react', '@types/react-dom'];
const FIXTURES = ['plugin.ts', 'plugin.check.ts', 'screen.tsx', 'screen.check.tsx', 'entries.ts', 'kit.ts', 'dom.mjs'];

async function install(dir: string, dependencies: Record<string, string>): Promise<void> {
  await mkdir(dir);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies }));
  await npmInstall(dir, [], cleanChildEnv(join(dir, 'home')));
  const installed = join('node_modules', PACKAGE);
  assert.equal(realpathSync(join(dir, installed)), join(realpathSync(dir), installed), 'the package must be a copy, not a workspace link');
}

/** Install the compiled `kit.ts` of the folder `compiled` in the Squawk of `user`, and use each of its parts as its user does. */
async function useKitPlugin(root: string, user: string, compiled: string): Promise<void> {
  const source = join(root, 'kit');
  await mkdir(source);
  const { version } = await readManifest(join(repo, RELEASE_MANIFEST_DIRS.cezar));
  await cp(join(compiled, 'kit.js'), join(source, 'index.js'));
  await cp(join(compiled, 'components.mjs'), join(source, 'components.mjs'));
  await writeFile(join(source, 'package.json'), JSON.stringify({ name: 'kit', version: '1.0.0', type: 'module', main: './index.js', engines: { squawk: `^${version}` } }));

  const host = { cli: join(user, 'node_modules', PACKAGE, 'dist/hsq.js'), cwd: join(root, 'project'), home: join(root, 'kit-home') };
  const home = Home.sandbox(host.home);
  const { runId } = await publishFiles(host.cwd);
  const store = RunStore.open(projectPaths(host.cwd).write);
  try { store.eventLog.appendEvent(runId, { type: 'kit.called', text: 'Called my hooks' }); } finally { store.close(); }
  const command = async (code: number, ...args: string[]) => {
    const result = await hsq(host, ...args);
    assert.equal(result.code, code, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  await command(0, 'plugins', 'install', source, '--name', 'kit', '--yes');
  await command(0, 'projects', 'add', host.cwd);
  const kitHook = { url: 'https://bot.example/hook', token: 'kit-token' };
  await mergeWriteWorkspaceConfig(config => { Object.assign(config.projects[0]!, { kitHook }); }, home);

  await withServer(host, async project => {
    const { origin } = new URL(project);
    const kit = async (verb: string) => JSON.parse(await command(0, 'kit', verb, runId, '--url', origin)) as Record<string, unknown> & { task: Record<string, unknown> };
    const before = await kit('show');
    assert.deepEqual({ hooks: before.hooks, on: before.on, question: before.question }, { hooks: 1, on: false, question: undefined });
    const { url: _page, ...printed } = JSON.parse(await command(0, 'task', 'status', runId, '--url', origin)) as Record<string, unknown>;
    assert.deepEqual({ ...before.task, url: undefined }, { ...printed, url: undefined });
    assert.ok(String(before.command).includes(realpathSync(join(host.cli, '../index.js'))), String(before.command));

    assert.equal((await kit('on')).on, true);
    const saved = (JSON.parse(await readFile(home.workspaceConfig, 'utf8')) as { projects: Array<Record<string, unknown>> }).projects[0]!;
    assert.deepEqual([saved.kitHook, saved.kitHooks], [undefined, [kitHook]]);
    assert.equal((await kit('off')).on, false);
    assert.equal(JSON.parse(await command(64, 'kit', 'again', runId)).code, 'invalid_input');
    assert.equal(JSON.parse(await command(2, 'kit', 'show', runId)).code, 'no-cockpit');

    assert.match(JSON.stringify(await get(project, `runs/${runId}/history`)), /Called my hooks/);
    const projects = JSON.stringify(await get(`${origin}/api/v1`, 'projects'));
    assert.match(projects, /"root":/);
    assert.doesNotMatch(projects, /kitHook|kit-token/);
  });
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

    for (const file of FIXTURES) await cp(join(import.meta.dirname, 'plugin-consumer', file), join(author, file));
    await writeFile(join(author, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        target: 'ES2022', module: 'NodeNext', lib: ['ES2022', 'DOM', 'DOM.Iterable'], types: ['node'], jsx: 'react-jsx', strict: true,
        skipLibCheck: false, allowImportingTsExtensions: true, rewriteRelativeImportExtensions: true, rootDir: '.', outDir: 'out',
      },
      include: ['*.ts', '*.tsx'],
    }));
    const run = (...args: string[]) => runNode(args, author, cleanChildEnv(join(author, 'home')));
    await run(join(author, 'node_modules/typescript/bin/tsc'), '-p', '.');
    // `componentAssets` in kit.ts expects the browser module beside the compiled entry.
    await writeFile(join(author, 'out/components.mjs'), 'export default () => null;\n');
    await together([
      run('--test', 'out/plugin.check.js'),
      // React's scheduler and jsdom keep handles open after the last test.
      run('--import', './dom.mjs', '--test', '--test-force-exit', 'out/screen.check.js'),
      useKitPlugin(root, user, join(author, 'out')),
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
