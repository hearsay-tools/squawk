'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isReleaseBumpFile,
  isManifestOnlyFiles,
  isBotReleaseBumpPr,
  onlyVersionValueChanges,
  classifyFromEnv,
} = require('./release-bump-pr.cjs');
const { productIdentity } = require('../../packages/cezar/src/home/identity.ts');

const HEAD = 'a'.repeat(40);

const MANIFEST = [
  'packages/cezar/package.json',
  'packages/contract/package.json',
  'packages/api-client/package.json',
  'packages/web/package.json',
  'plugins/reports/package.json',
  ...(productIdentity().npmAliasDirectory === null ? [] : [`${productIdentity().npmAliasDirectory}/package.json`]),
  'pnpm-lock.yaml',
];

test('allowlist matches release-finalization staged paths only', () => {
  for (const file of MANIFEST) assert.equal(isReleaseBumpFile(file), true, file);
  assert.equal(isReleaseBumpFile('package.json'), false);
  assert.equal(isReleaseBumpFile('packages/cezar/src/index.ts'), false);
  assert.equal(isReleaseBumpFile('.github/workflows/ci.yml'), false);
  assert.equal(isReleaseBumpFile('packages/cezar/package.json.bak'), false);
  assert.equal(isReleaseBumpFile('packages/nested/extra/package.json'), false);
  for (const file of ['plugins/notes/package.json', 'plugins/reports/src/package.json', 'plugins/reports/build.mjs']) assert.equal(isReleaseBumpFile(file), false, file);
});

test('manifest-only requires a non-empty allowlisted file set', () => {
  assert.equal(isManifestOnlyFiles(MANIFEST), true);
  assert.equal(isManifestOnlyFiles(['pnpm-lock.yaml']), true);
  assert.equal(isManifestOnlyFiles([]), false);
  assert.equal(isManifestOnlyFiles(undefined), false);
  assert.equal(isManifestOnlyFiles([...MANIFEST, 'README.md']), false);
});

test('bot release bump needs release/v* head, bot author, and manifest-only files', () => {
  assert.equal(
    isBotReleaseBumpPr({
      headRef: 'release/v0.13.5',
      prAuthor: 'github-actions[bot]',
      files: MANIFEST,
    }),
    true,
  );
  assert.equal(
    isBotReleaseBumpPr({
      headRef: 'release/v0.13.5',
      prAuthor: 'github-actions[bot]',
      files: [...MANIFEST, 'src/hack.ts'],
    }),
    false,
  );
  assert.equal(
    isBotReleaseBumpPr({
      headRef: 'release/v0.13.5',
      prAuthor: 'human',
      files: MANIFEST,
    }),
    false,
  );
  assert.equal(
    isBotReleaseBumpPr({
      headRef: 'fix/task',
      prAuthor: 'github-actions[bot]',
      files: MANIFEST,
    }),
    false,
  );
  assert.equal(
    isBotReleaseBumpPr({
      headRef: 'release/v0.13.5',
      prAuthor: 'github-actions[bot]',
      files: [],
    }),
    false,
  );
});

test('onlyVersionValueChanges allows release fields only and one shared old→new pair', () => {
  assert.equal(
    onlyVersionValueChanges(
      { name: 'x', version: '1.0.0', dependencies: { y: '^1.0.0' } },
      { name: 'x', version: '1.0.1', dependencies: { y: '^1.0.1' } },
    ),
    true,
  );
  assert.equal(
    onlyVersionValueChanges(
      { name: 'x', version: '1.0.0', dependencies: { y: '^1.0.0' } },
      { name: 'x', version: '1.0.1', dependencies: { y: '^9.9.9' } },
    ),
    false,
  );
  // engines.node is not a release-stamp field
  assert.equal(
    onlyVersionValueChanges(
      { name: 'x', version: '1.0.0', engines: { node: '20.0.0' } },
      { name: 'x', version: '1.0.1', engines: { node: '20.0.1' } },
    ),
    false,
  );
  assert.equal(
    onlyVersionValueChanges(
      { name: 'x', version: '1.0.0', scripts: { test: 'vitest' } },
      { name: 'x', version: '1.0.0', scripts: { test: 'vitest', postinstall: 'curl evil' } },
    ),
    false,
  );
  assert.equal(
    onlyVersionValueChanges(
      { name: 'x', version: '1.0.0' },
      { name: 'x', version: '1.0.0', dependencies: { evil: '1.0.0' } },
    ),
    false,
  );
  assert.equal(onlyVersionValueChanges({ version: '1.0.0' }, { version: 'not-a-version' }), false);
  // Shared pair across multiple roots
  assert.equal(
    onlyVersionValueChanges(
      [{ version: '1.0.0' }, { version: '1.0.0' }],
      [{ version: '1.0.1' }, { version: '1.0.1' }],
    ),
    true,
  );
  assert.equal(
    onlyVersionValueChanges(
      [{ version: '1.0.0' }, { version: '2.0.0' }],
      [{ version: '1.0.1' }, { version: '2.0.1' }],
    ),
    false,
  );
});

test('the Reports manifest takes the version, dev dependency and engines.squawk stamps, and no other engines edit', () => {
  const { filesAreVersionStampsOnly } = require('./release-bump-pr.cjs');
  const before = require('../../plugins/reports/package.json');
  const old = before.version;
  const next = old.replace(/^\d+/, (major) => String(Number(major) + 1));
  const stamped = {
    ...before, version: next, engines: { ...before.engines, squawk: `^${next}` },
    devDependencies: { ...before.devDependencies, '@hearsay-tools/squawk': `^${next}` },
  };
  const accepts = (after, base = before) => filesAreVersionStampsOnly({
    repository: 'example/project', files: ['packages/cezar/package.json', 'plugins/reports/package.json'], baseRef: 'base', headRef: 'head',
    readJsonFile: ({ path, ref }) => path === 'plugins/reports/package.json' ? (ref === 'base' ? base : after) : { version: ref === 'base' ? old : next },
  });
  assert.equal(accepts(stamped), true);
  const engines = (value) => ({ ...stamped, engines: value });
  for (const [name, after] of Object.entries({
    'another version pair': engines({ ...stamped.engines, squawk: '^99.0.0' }),
    'an exact range': engines({ ...stamped.engines, squawk: next }),
    'an open range': engines({ ...stamped.engines, squawk: `>=${next}` }),
    'any version': engines({ ...stamped.engines, squawk: '*' }),
    'a new engines key': engines({ ...stamped.engines, node: '>=24' }),
    'no engines': (({ engines: _, ...rest }) => rest)(stamped),
    'a script': { ...stamped, scripts: { ...stamped.scripts, postinstall: 'evil' } },
    'a public package': { ...stamped, private: false },
  })) assert.equal(accepts(after), false, name);
  const withNode = { ...before, engines: { ...before.engines, node: `^${old}` } };
  assert.equal(accepts(engines({ ...stamped.engines, node: `^${old}` }), withNode), true);
  assert.equal(accepts(engines({ ...stamped.engines, node: `^${next}` }), withNode), false, 'engines.node with the same pair');
  assert.equal(onlyVersionValueChanges({ version: old, config: { squawk: `^${old}` } }, { version: next, config: { squawk: `^${next}` } }), false);
});

test('classifyFromEnv requires matching event/live head SHAs, file list, and version stamps', () => {
  const base = {
    EVENT_NAME: 'pull_request',
    HEAD_REF: 'release/v0.13.5',
    PR_AUTHOR: 'github-actions[bot]',
    EXPECTED_HEAD_SHA: HEAD,
    LIVE_HEAD_SHA: HEAD,
    BASE_SHA: 'c'.repeat(40),
    GITHUB_REPOSITORY: 'owner/repo',
    PR_FILES_OK: '1',
    PR_FILES: MANIFEST.join('\n'),
  };
  const stampsOk = { filesAreVersionStampsOnly: () => true };
  const stampsBad = { filesAreVersionStampsOnly: () => false };
  assert.equal(classifyFromEnv(base, stampsOk), true);
  assert.equal(classifyFromEnv(base, stampsBad), false);
  assert.equal(classifyFromEnv({ ...base, LIVE_HEAD_SHA: 'b'.repeat(40) }, stampsOk), false);
  assert.equal(classifyFromEnv({ ...base, EXPECTED_HEAD_SHA: 'notasha' }, stampsOk), false);
  assert.equal(classifyFromEnv({ ...base, PR_FILES_OK: '0' }, stampsOk), false);
  assert.equal(classifyFromEnv({ ...base, PR_FILES_OK: undefined }, stampsOk), false);
  assert.equal(classifyFromEnv({ ...base, PR_FILES: '' }, stampsOk), false);
  assert.equal(classifyFromEnv({ ...base, BASE_SHA: 'short' }, stampsOk), false);
});


test('configured release App author is exact and keeps every version-stamp guard', () => {
  const env = { EVENT_NAME: 'pull_request_target', HEAD_REF: 'release/v1.2.3',
    PR_AUTHOR: 'cezar-release[bot]', RELEASE_APP_BOT_LOGIN: 'cezar-release[bot]',
    EXPECTED_HEAD_SHA: 'a'.repeat(40), LIVE_HEAD_SHA: 'a'.repeat(40), BASE_SHA: 'b'.repeat(40),
    GITHUB_REPOSITORY: 'example/project', PR_FILES_OK: '1', PR_FILES: 'packages/cezar/package.json' };
  const ok = { filesAreVersionStampsOnly: () => true };
  assert.equal(classifyFromEnv(env, ok), true);
  for (const change of [
    { RELEASE_APP_BOT_LOGIN: '' }, { RELEASE_APP_BOT_LOGIN: 'other[bot]' },
    { PR_AUTHOR: 'human', RELEASE_APP_BOT_LOGIN: 'human' },
    { PR_FILES: 'src/code.ts' }, { LIVE_HEAD_SHA: 'c'.repeat(40) }, { PR_FILES_OK: '0' },
  ]) assert.equal(classifyFromEnv({ ...env, ...change }, ok), false);
  assert.equal(classifyFromEnv(env, { filesAreVersionStampsOnly: () => false }), false);
});

test('pnpm workspace specifiers share manifest stamps, while all other bytes stay fixed', () => {
  const { filesAreVersionStampsOnly } = require('./release-bump-pr.cjs');
  const before = "lockfileVersion: '9.0'\n\nimporters:\n\n  packages/web:\n    dependencies:\n      '@open-mercato/cezar-api-client':\n        specifier: ^0.16.0\n        version: link:../api-client\n\npackages:\n  yaml@2.9.0:\n    resolution: {integrity: old}\n";
  const after = before.replace('^0.16.0', '^0.16.1');
  const check = (lock, manifest = { version: '0.16.1' }) => filesAreVersionStampsOnly({
    repository: 'example/project', files: ['pnpm-lock.yaml', 'packages/cezar/package.json'],
    baseRef: 'base', headRef: 'head',
    readJsonFile: ({ ref }) => ref === 'base' ? { version: '0.16.0' } : manifest,
    readTextFile: ({ ref }) => ref === 'base' ? before : lock,
  });
  assert.equal(check(after), true);
  assert.equal(check(before), true, 'an unchanged lock can accompany a package version stamp');
  for (const lock of [after.replace('integrity: old', 'integrity: new'),
    after.replace('link:../api-client', 'link:../cezar'), after.replace('^0.16.1', '^9.0.0'),
    after.replace('specifier: ^0.16.1', 'specifier: 0.16.1'), after + 'settings: {evil: true}\n',
    after.replace('@open-mercato/cezar-api-client', 'unrelated'),
    after.replace('packages/web:', 'packages/unknown:')]) assert.equal(check(lock), false, lock);
  assert.equal(check(after, { version: '0.16.1', scripts: { postinstall: 'evil' } }), false);
});
