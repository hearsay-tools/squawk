import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RELEASE_MANIFEST_DIRS } from '../../src/release/manifests.ts';
import { assertNoNodeModulesAncestor, cleanChildEnv } from './copy-out.ts';
import { npmInstall, packRelease, readManifest, repo, runNode, together } from './npm.ts';

const PACKAGE = '@hearsay-tools/squawk';
/** What the browser kit imports. A plugin author installs it; a user of Squawk needs none of it. */
const KIT_LIBRARIES = ['react', 'react-dom', 'react-router', '@testing-library/react', '@tanstack/react-query'];
const AUTHOR_TOOLS = ['jsdom', 'typescript', '@types/node', '@types/react', '@types/react-dom'];
const FIXTURES = ['plugin.ts', 'plugin.check.ts', 'screen.tsx', 'screen.check.tsx', 'entries.ts', 'dom.mjs'];

async function install(dir: string, dependencies: Record<string, string>): Promise<void> {
  await mkdir(dir);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module', dependencies }));
  await npmInstall(dir, [], cleanChildEnv(join(dir, 'home')));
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
    await together([
      run('--test', 'out/plugin.check.js'),
      // React's scheduler and jsdom keep handles open after the last test.
      run('--import', './dom.mjs', '--test', '--test-force-exit', 'out/screen.check.js'),
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
