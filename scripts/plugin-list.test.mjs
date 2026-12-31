import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { listedPlugins, namedPlugin, readPlugins, releasedPlugins } from './plugin-list.mjs';

const template = { name: 'template', repository: 'hearsay-tools/squawk-plugin-template', commit: 'a'.repeat(40) };
const npm = { name: 'npm', repository: 'hearsay-tools/squawk-plugin-npm', commit: 'b'.repeat(40), package: '@hearsay-tools/squawk-plugin-npm' };
const git = { name: 'git', repository: 'hearsay-tools/squawk-plugin-git', commit: 'c'.repeat(40), branch: 'main', unstable: true, fetchMinutes: 2 };
const read = (...plugins) => readPlugins(JSON.stringify(plugins));

test('the list names full commits of our own repositories', () => {
  assert.deepEqual(read(template, npm, git), [template, npm, git]);
  assert.throws(() => readPlugins('[]'), /names no plugin/);
  for (const [field, values] of Object.entries({
    commit: ['a'.repeat(7), 'main', 'A'.repeat(40), `${'a'.repeat(40)}\n`, undefined],
    repository: ['someone/squawk-plugin', 'hearsay-tools/../x', 'https://github.com/hearsay-tools/x', undefined],
    name: ['../x', '', undefined],
    package: ['squawk-plugin-npm', '@someone/x', '@hearsay-tools/x@latest', ''],
    branch: ['--upload-pack=x', 'a b', ''],
    unstable: [false, 'true'],
    fetchMinutes: [0, 6, 1.5, '2'],
  })) for (const value of values) {
    assert.throws(() => read(template, { ...git, [field]: value }), new RegExp(`${field} of entry 2 must be`), `${field} ${value}`);
  }
});

test('a wrong entry does not leave a plugin untested without a message', () => {
  assert.throws(() => read({ ...npm, pakage: 'x' }), /entry 1 has the unknown field "pakage"/);
  assert.throws(() => read({ ...npm, branch: 'main' }), /entry 1 must have package or branch, not both/);
  assert.throws(() => read(npm, { ...git, name: 'npm' }), /entry 2 uses the name npm again/);
  assert.throws(() => namedPlugin([npm], 'other'), /has no plugin "other"/);
  assert.equal(namedPlugin([npm, git], 'git').name, 'git');
});

test('a release tests every plugin that users have, and a rollback only those with stable entries', () => {
  assert.deepEqual(releasedPlugins([template, npm, git]), [npm, git]);
  assert.deepEqual(releasedPlugins([template, npm, git], { rollback: true }), [npm]);
});

test('the command prints the job matrices of the repository list, and none is empty', () => {
  const names = (...args) => JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, 'plugin-list.mjs'), ...args], { encoding: 'utf8' }));
  const plugins = listedPlugins();
  assert.deepEqual(names(), plugins.map(({ name }) => name));
  assert.deepEqual(names('--released'), releasedPlugins(plugins).map(({ name }) => name));
  const rollback = names('--released', '--rollback');
  assert.deepEqual(rollback, releasedPlugins(plugins, { rollback: true }).map(({ name }) => name));
  assert.ok(rollback.length > 0, 'GitHub refuses an empty matrix');
});
