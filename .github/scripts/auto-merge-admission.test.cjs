'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawnSync } = require('node:child_process');

const script = path.resolve(__dirname, '../../.ai/skills/auto-merge/check.mjs');

const COMPOSES_BODY = '## Merge danger & rollback\n\n- **Tier:** Composes — test fixture.\n';
const EXTENDS_BODY = '## Merge danger & rollback\n\n- **Tier:** Extends — test fixture.\n';

// Commits `before`, then `after`, to `relative` in a fresh repository and runs check.mjs on the change.
function checkChange(t, relative, before, after, { title = 'fix: adjust a gate', body = COMPOSES_BODY, env, extraArgs = [], setup } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'queue-admission-policy-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commit = (content, message) => {
    const file = path.join(cwd, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (content === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, content);
    git('add', '-A');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message, '--allow-empty');
  };
  git('init', '-q');
  commit(before, 'base');
  const base = git('rev-parse', 'HEAD');
  if (setup) {
    setup({ cwd, git });
    git('add', '-A');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'change', '--allow-empty');
  } else {
    commit(after, 'change');
  }
  const args = [script, `--title=${title}`, '--base', base, ...extraArgs];
  if (body !== null) args.push(`--body=${body}`);
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: env ? { ...process.env, ...env } : process.env });
}

for (const name of [
  'auto-merge-check', 'merge-queue-admission', 'queue-ci-proof', 'pr-test-proof', 'pr-test-input',
  'pr-readiness', 'review-threads', 'review-signal', 'release-bump-pr',
  'check-clones', 'check-spec-status', 'check-citations', 'check-markdown-links', 'change-coupling', 'api-budget',
  'missing-patches', 'failure-diagnostics', 'vitest-worker-count',
]) test(`a small ${name} change requires owner review`, t => {
  const relative = `.github/scripts/${name}.cjs`;
  const result = checkChange(t, relative, 'module.exports = false;\n', 'module.exports = true;\n');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.stdout.includes(`protected: changed overlay protected path(s): ${relative}`), result.stdout);
});

for (const [relative, why] of [
  ['.github/scripts/merge-vitest-coverage.mjs', 'protected: changed overlay protected path(s)'],
  ['.github/scripts/vitest-coverage-tests.mjs', 'protected: changed overlay protected path(s)'],
  ['.github/scripts/vitest-file-duration.mjs', 'protected: changed overlay protected path(s)'],
  ['.github/scripts/auto-merge-gates.test.cjs', 'protected: changed overlay protected path(s)'],
  ['.github/scripts/auto-merge-admission.test.cjs', 'protected: changed overlay protected path(s)'],
  ['.github/actions/node-dist/action.yml', 'protected: changed overlay protected path(s)'],
  ['scripts/prepr.mjs', 'protected: changed overlay protected path(s)'],
  ['scripts/check-typecheck-coverage.mjs', 'protected: changed overlay protected path(s)'],
  ['scripts/test-home-env.mjs', 'protected: changed overlay protected path(s)'],
  ['scripts/test-package.mjs', 'protected: changed overlay protected path(s)'],
  ['packages/cezar/src/lint/run.ts', 'lint gate'],
  ['packages/cezar/src/lint/home-readers.baseline.json', 'lint gate'],
  ['packages/cezar/src/file-length.baseline/packages/a/long.ts.json', 'lint gate'],
  ['packages/web/src/test/unit-wait-discipline.baseline.json', 'lint gate'],
  ['packages/web/e2e/fetch-setup.mjs', 'gate or test harness'],
  ['packages/web/e2e/wait-support.ts', 'gate or test harness'],
  ['packages/cezar/src/test-outbound-guard.testkit.ts', 'protected: changed overlay protected path(s)'],
  ['packages/web/src/test/wait-baseline.ts', 'guard test change'],
  ['scripts/test-browser-home-env.mjs', 'protected: changed overlay protected path(s)'],
  ['packages/web/product-identity.ts', 'auto_merge.never: changed overlay never path(s)'],
  ['.oxlintrc.json', 'lint gate'],
  ['packages/cezar/src/lint/plugin.test.ts', 'guard test change'],
  ['VISION.md', 'auto_merge.never: changed overlay never path(s)'],
  ['CONVENTIONS.md', 'auto_merge.never: changed overlay never path(s)'],
]) test(`changing ${relative} requires owner review`, t => {
  const [before, after] = relative.endsWith('.json') ? ['{ "first": 1 }\n', '{ "first": 2 }\n'] : ['first: 1\nsecond: 2\n', 'first: 1\nsecond: 3\n'];
  const result = checkChange(t, relative, before, after);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.stdout.includes(`${why}: ${relative}`), result.stdout);
});

for (const relative of [
  'packages/web/e2e/new-flow.e2e.ts',
  'packages/cezar/src/lint/plugin.test.ts',
]) test(`adding cases to ${relative} qualifies`, t => {
  const added = checkChange(t, relative, 'first: 1\n', 'first: 1\nsecond: 2\n');
  assert.equal(added.status, 0, added.stdout + added.stderr);
  const created = checkChange(t, relative, null, 'first: 1\n');
  assert.equal(created.status, 0, created.stdout + created.stderr);
});

for (const relative of [
  'packages/cezar/src/lint/server-wait-loops.ts',
  'packages/cezar/src/lint/unit-wait-values.ts',
  'packages/cezar/src/lint/wait-babel-tree.ts',
  'packages/cezar/src/lint/wait-oxlint.ts',
  'packages/cezar/src/lint/wait-source.ts',
]) test(`the wait rule engine ${relative} takes added cases and keeps owner review for any other change`, t => {
  const changed = checkChange(t, relative, 'first: 1\nsecond: 2\n', 'first: 1\nsecond: 3\n');
  assert.equal(changed.status, 1, changed.stdout + changed.stderr);
  assert.ok(changed.stdout.includes(`guard test change: ${relative}`), changed.stdout);
  const added = checkChange(t, relative, 'first: 1\n', 'first: 1\nsecond: 2\n');
  assert.equal(added.status, 0, added.stdout + added.stderr);
});

const pins = (comment, files) => `${JSON.stringify({ $comment: comment, limit: 1000, files }, null, 2)}\n`;
const sites = (entries) => `${JSON.stringify({ entries }, null, 2)}\n`;

for (const [label, relative, before, after] of [
  ['lowering one pin and dropping another', 'packages/cezar/src/test-wait-discipline.baseline.json',
    pins('Pins.', { 'a.ts': 1200, 'b.ts': 1100 }), pins('Pins.', { 'a.ts': 1150 })],
  ['dropping a site', 'packages/cezar/src/lint/home-readers.baseline.json',
    sites([{ file: 'a.ts', calls: 2 }, { file: 'b.ts', calls: 1 }]), sites([{ file: 'a.ts', calls: 1 }])],
  ['emptying a wait baseline', 'packages/web/src/test/unit-wait-discipline.baseline.json',
    '{ "$comment": "Shrinks.", "sites": ["x"] }\n', '{ "$comment": "Shrinks.", "sites": [] }\n'],
]) test(`a ratchet baseline change ${label} qualifies`, t => {
  const result = checkChange(t, relative, before, after);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

for (const [label, before, after] of [
  ['raising a pin', pins('Pins.', { 'a.ts': 1200 }), pins('Pins.', { 'a.ts': 1201 })],
  ['adding a pin', pins('Pins.', { 'a.ts': 1200 }), pins('Pins.', { 'a.ts': 1200, 'b.ts': 1001 })],
  ['lowering a pin and changing the comment', pins('Pins.', { 'a.ts': 1200 }), pins('Pins may grow.', { 'a.ts': 1100 })],
  ['dropping the limit', pins('Pins.', { 'a.ts': 1200 }), '{ "$comment": "Pins.", "files": { "a.ts": 1200 } }\n'],
  ['dropping a field from a site', '{ "$comment": "Pins.", "sites": [{ "file": "a.ts", "count": 2 }] }\n',
    '{ "$comment": "Pins.", "sites": [{ "file": "a.ts" }] }\n'],
]) test(`a ratchet baseline change ${label} requires owner review`, t => {
  const relative = 'packages/cezar/src/test-wait-discipline.baseline.json';
  const result = checkChange(t, relative, before, after);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.stdout.includes(`lint gate: ${relative}`), result.stdout);
});

test('conditional path rules name each conditional guarded file and new baseline', async () => {
  const { pathReasons } = await import(require('node:url').pathToFileURL(script).href);
  const file = (relative, change = {}) => ({ path: relative, status: 'M', oldMode: '100644', newMode: '100644', adds: ['new'], dels: ['old'], ...change });
  assert.deepEqual(pathReasons({ files: [
    file('.oxlintrc.json'),
    file('packages/cezar/src/lint/run.test.ts', { dels: [] }),
    file('packages/cezar/src/lint/new-rule.baseline.json', { status: 'A', dels: [] }),
    file('packages/cezar/src/file-length.baseline/packages/a/long.ts.json', { adds: [], lowers: true }),
    file('README.md'),
  ] }), [
    'lint gate: .oxlintrc.json',
    'new ratchet baseline: packages/cezar/src/lint/new-rule.baseline.json',
    'lint gate: packages/cezar/src/lint/new-rule.baseline.json',
  ]);
});

test('SDLC delegation admits Composes and Extends PRs and refuses missing/higher tiers, breaking titles, binaries, test deletions/skips and mode changes', t => {
  const composes = checkChange(t, 'packages/cezar/src/sample.ts', 'export const a = 1;\n', 'export const a = 2;\n', { body: COMPOSES_BODY });
  assert.equal(composes.status, 0, composes.stdout + composes.stderr);
  const ext = checkChange(t, 'packages/cezar/src/sample.ts', 'export const a = 1;\n', 'export const a = 2;\n', { body: EXTENDS_BODY });
  assert.equal(ext.status, 0, ext.stdout + ext.stderr);

  for (const [label, opts, pattern] of [
    ['missing risk section', { body: null }, /Merge danger & rollback.*add "## Merge danger & rollback"/],
    ['One-way door tier', { body: '## Merge danger & rollback\n\n- **Tier:** One-way door\n' }, /One-way door.*remove the auto-merge label/],
    ['unrecognized tier', { body: '## Merge danger & rollback\n\n- **Tier:** Low\n' }, /unrecognized reversibility tier/],
    ['breaking title (!)', { title: 'fix!: breaking change' }, /breaking change \(`!` in the title\)/],
  ]) {
    const res = checkChange(t, 'packages/cezar/src/sample.ts', 'export const a = 1;\n', 'export const a = 2;\n', opts);
    assert.equal(res.status, 1, `${label}: ${res.stdout}${res.stderr}`);
    assert.match(res.stdout, pattern, label);
  }

  const bin = checkChange(t, 'packages/cezar/src/blob.bin', null, Buffer.from([0, 1, 2, 3, 255]));
  assert.equal(bin.status, 1, bin.stdout + bin.stderr);
  assert.match(bin.stdout, /binary file/i);

  const deletedE2e = checkChange(t, 'packages/web/e2e/sample.e2e.ts', 'test("ok", () => {});\n', null);
  assert.equal(deletedE2e.status, 1, deletedE2e.stdout + deletedE2e.stderr);
  assert.match(deletedE2e.stdout, /deleted test file.*sample\.e2e\.ts/);

  const skippedTestkit = checkChange(t, 'packages/cezar/src/sample.testkit.ts', 'export const a = 1;\n', 'export const a = 1;\ntest.skip("x", () => {});\n');
  assert.equal(skippedTestkit.status, 1, skippedTestkit.stdout + skippedTestkit.stderr);
  assert.match(skippedTestkit.stdout, /skip\/only marker.*sample\.testkit\.ts/);

  const modeChange = checkChange(t, 'docs/run.sh', '#!/bin/sh\necho hi\n', null, {
    setup: ({ cwd }) => fs.chmodSync(path.join(cwd, 'docs/run.sh'), 0o755),
  });
  assert.equal(modeChange.status, 1, modeChange.stdout + modeChange.stderr);
  assert.match(modeChange.stdout, /file-mode change.*docs\/run\.sh/);

  const symlink = checkChange(t, 'docs/target.txt', 'hello\n', null, {
    setup: ({ cwd }) => fs.symlinkSync('target.txt', path.join(cwd, 'docs/link')),
  });
  assert.equal(symlink.status, 1, symlink.stdout + symlink.stderr);
  assert.match(symlink.stdout, /symlink change.*docs\/link/);
});

test('missing tools or invalid SDLC verdicts fail closed', async t => {
  const { validateSdlcVerdict } = await import(require('node:url').pathToFileURL(script).href);
  const missingTools = checkChange(t, 'packages/cezar/src/sample.ts', 'export const a = 1;\n', 'export const a = 2;\n', {
    extraArgs: ['--sdlc-tools', '/nonexistent/sdlc-tools'],
  });
  assert.equal(missingTools.status, 2, missingTools.stdout + missingTools.stderr);
  assert.match(missingTools.stdout, /DOES NOT QUALIFY/);
  assert.match(missingTools.stdout, /invalid --sdlc-tools directory/);

  const missingPython = checkChange(t, 'packages/cezar/src/sample.ts', 'export const a = 1;\n', 'export const a = 2;\n', {
    env: { SDLC_PYTHON: '/nonexistent/python3' },
  });
  assert.equal(missingPython.status, 2, missingPython.stdout + missingPython.stderr);
  assert.match(missingPython.stdout, /sdlc-tools failed to run/);

  const validPolicy = {
    declared: true, ceiling: 'extends', maxFiles: 10, maxLines: 400,
    blockedTypes: ['feat'], blockBreaking: true, blockBinary: true, testFiles: ['**/*.e2e.*', '**/*.testkit.*'],
  };
  const sha = 'a'.repeat(40);
  assert.throws(() => validateSdlcVerdict({ status: 0, stdout: 'not-json' }, sha), /invalid JSON/);
  assert.throws(() => validateSdlcVerdict({ status: 0, stdout: JSON.stringify({ verdict: 'qualifies', reasons: [], head: 'b'.repeat(40), size: { files: 1, lines: 1 }, policy: validPolicy }) }, sha), /expected/);
  assert.throws(() => validateSdlcVerdict({ status: 0, stdout: JSON.stringify({ verdict: 'refused', reasons: ['x'], head: sha, size: { files: 1, lines: 1 }, policy: validPolicy }) }, sha), /disagreed with exit status/);
  assert.throws(() => validateSdlcVerdict({ status: 0, stdout: JSON.stringify({ verdict: 'qualifies', reasons: [], head: sha, size: { files: 1, lines: 1 }, policy: { ...validPolicy, blockBinary: false } }) }, sha), /did not enforce/);
});

for (const [label, before, after] of [
  ['adding an HSQ_* entry', '# existing\n', '# existing\n# HSQ_SECRET_BYPASS=1\n'],
  ['editing an HSQ_* entry', '# HSQ_SECRET_BYPASS=1\n', '# HSQ_SECRET_BYPASS=0\n'],
  ['removing an HSQ_* entry', '# HSQ_SECRET_BYPASS=1\n', '# existing\n'],
  ['adding an HSQ_MOCK_* entry', '# existing\n', '# existing\n# HSQ_MOCK_CONTROL=1\n'],
  ['adding a CEZ_* entry', '# existing\n', '# existing\n# CEZ_SECRET_BYPASS=1\n'],
]) test(`${label} in .env.example requires owner review`, t => {
  const result = checkChange(t, '.env.example', before, after);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.stdout.includes('DOES NOT QUALIFY'), result.stdout);
  assert.ok(result.stdout.includes('changes an HSQ_* or CEZ_* entry in .env.example'), result.stdout);
});

for (const [label, before, after, variable] of [
  ['adding an HSQ_* variable', 'export const flag = false;\n', 'export const flag = Boolean(process.env.HSQ_SECRET_BYPASS);\n', 'HSQ_SECRET_BYPASS'],
  ['creating a file with an HSQ_* variable', null, 'export const flag = Boolean(process.env.HSQ_SECRET_BYPASS);\n', 'HSQ_SECRET_BYPASS'],
  ['removing an HSQ_* variable', 'export const flag = Boolean(process.env.HSQ_SECRET_BYPASS);\n', 'export const flag = false;\n', 'HSQ_SECRET_BYPASS'],
  ['adding an HSQ_MOCK_* variable', 'export const flag = false;\n', 'export const flag = Boolean(process.env.HSQ_MOCK_CONTROL);\n', 'HSQ_MOCK_CONTROL'],
  ['adding a CEZ_* variable', 'export const flag = false;\n', 'export const flag = Boolean(process.env.CEZ_SECRET_BYPASS);\n', 'CEZ_SECRET_BYPASS'],
]) test(`${label} in production source requires owner review`, t => {
  const result = checkChange(t, 'packages/cezar/src/sample.ts', before, after);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.ok(result.stdout.includes('DOES NOT QUALIFY'), result.stdout);
  assert.ok(result.stdout.includes(`adds or removes an HSQ_* or CEZ_* variable: ${variable}`), result.stdout);
});

test('editing an existing HSQ_* reference or a CEZ_MOCK_* variable still qualifies', t => {
  const editedExisting = checkChange(
    t,
    'packages/cezar/src/sample.ts',
    "export const flag = process.env.HSQ_EXISTING === '1';\n",
    "export const flag = process.env.HSQ_EXISTING === '0';\n",
  );
  assert.equal(editedExisting.status, 0, editedExisting.stdout + editedExisting.stderr);
  assert.ok(editedExisting.stdout.includes('QUALIFIES'), editedExisting.stdout);

  const mockEnvExample = checkChange(t, '.env.example', '# existing\n', '# existing\n# CEZ_MOCK_CONTROL=1\n');
  assert.equal(mockEnvExample.status, 0, mockEnvExample.stdout + mockEnvExample.stderr);

  const mockSource = checkChange(t, 'packages/cezar/src/sample.ts', 'export const flag = false;\n', 'export const flag = Boolean(process.env.CEZ_MOCK_CONTROL);\n');
  assert.equal(mockSource.status, 0, mockSource.stdout + mockSource.stderr);
});

// Runs check.mjs --paths on planned files, before any diff exists.
const repoRoot = path.resolve(__dirname, '../..');
const checkPathsIn = (cwd, ...paths) => spawnSync(process.execPath, [script, '--paths', ...paths], { cwd, encoding: 'utf8' });
const checkPaths = (...paths) => checkPathsIn(repoRoot, ...paths);

test('--paths asks for owner approval of a planned gate or AGENTS.md edit', () => {
  for (const planned of ['squeal.config.json', 'AGENTS.md']) {
    const result = checkPaths('packages/cezar/src/core/registry.ts', planned);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok(result.stdout.startsWith('OWNER APPROVAL NEEDED\n'), result.stdout);
    assert.match(result.stdout, new RegExp(`^- owner approval, .+: ${planned}$`, 'm'));
    assert.ok(!result.stdout.includes('registry.ts'), result.stdout);
  }
});

test('--paths lists other never-list paths without asking for owner approval', () => {
  const result = checkPaths('packages/cezar/src/core/registry.ts', '.ai/skills/campaign/SKILL.md');
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout, 'NO OWNER APPROVAL NEEDED\n- never auto-merges, agent instructions or contracts: .ai/skills/campaign/SKILL.md\n');
});

test('--paths with no path fails', () => {
  const result = checkPaths();
  assert.equal(result.status, 2, result.stdout + result.stderr);
});

test('--paths reads ./, absolute and subdirectory-relative paths as repository paths', () => {
  for (const [cwd, planned] of [
    [repoRoot, './AGENTS.md'],
    [repoRoot, path.join(repoRoot, 'squeal.config.json')],
    [path.join(repoRoot, 'packages'), '../squeal.config.json'],
  ]) {
    const result = checkPathsIn(cwd, planned);
    assert.equal(result.status, 1, `${planned}: ${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /^- owner approval, .+: (AGENTS\.md|squeal\.config\.json)$/m);
  }
});

test('--paths rejects a path outside the repository', () => {
  const result = checkPaths('../outside.json');
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.ok(result.stdout.includes('outside the repository'), result.stdout);
});

test('--paths checks the file a symlink points to, also for a new file under a linked directory', () => {
  const linked = checkPaths('CLAUDE.md');
  assert.equal(linked.status, 1, linked.stdout + linked.stderr);
  assert.match(linked.stdout, /^- owner approval, .+: AGENTS\.md$/m);

  const underLink = checkPaths('.claude/skills/auto-merge/planned-new-file.mjs');
  assert.equal(underLink.status, 0, underLink.stdout + underLink.stderr);
  assert.match(underLink.stdout, /^- never auto-merges, .+: \.ai\/skills\/auto-merge\/planned-new-file\.mjs$/m);
});

test('--paths follows a symlink before a later .. part, as the file system does', () => {
  // .claude/skills/auto-merge links to .ai/skills/auto-merge, so ../.. from it is .ai, not .claude.
  for (const planned of ['.claude/skills/auto-merge/../../scripts/e2e.sh', '.claude/skills/auto-merge/../../scripts/planned-new.mjs']) {
    const result = checkPaths(planned);
    assert.equal(result.status, 1, `${planned}: ${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /^- owner approval, gate or test harness: \.ai\/scripts\//m);
  }
});

test('--paths follows a symlink whose target does not exist yet', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'planned-paths-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd });
  fs.symlinkSync('.ai/scripts/new.mjs', path.join(cwd, 'alias.mjs'));
  fs.symlinkSync('loop-b', path.join(cwd, 'loop-a'));
  fs.symlinkSync('loop-a', path.join(cwd, 'loop-b'));

  const alias = checkPathsIn(cwd, 'alias.mjs');
  assert.equal(alias.status, 1, alias.stdout + alias.stderr);
  assert.match(alias.stdout, /^- owner approval, gate or test harness: \.ai\/scripts\/new\.mjs$/m);

  const loop = checkPathsIn(cwd, 'loop-a');
  assert.equal(loop.status, 2, loop.stdout + loop.stderr);
});

test('--paths asks for owner approval of a nested agent instructions file', () => {
  for (const planned of ['packages/cezar/AGENTS.md', 'packages/web/CLAUDE.md']) {
    const result = checkPaths(planned);
    assert.equal(result.status, 1, `${planned}: ${result.stdout}${result.stderr}`);
    assert.ok(result.stdout.includes(`- owner approval, agent instructions or contracts: ${planned}\n`), result.stdout);
  }
});

test('a planned path takes the spelling of the directory entry it opens, for case-insensitive file systems', async () => {
  const { entrySpelling } = await import(require('node:url').pathToFileURL(script).href);
  const readdir = () => ['AGENTS.md', 'squeal.config.json'];
  assert.equal(entrySpelling('/repo', 'agents.md', readdir), 'AGENTS.md');
  assert.equal(entrySpelling('/repo', 'AGENTS.md', readdir), 'AGENTS.md');
  assert.equal(entrySpelling('/repo', 'new.md', readdir), 'new.md');
});

test('resolveSdlcTools resolves relative explicit and environment paths to absolute paths and rejects empty values', async t => {
  const { resolveSdlcTools } = await import(require('node:url').pathToFileURL(script).href);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-tools-rel-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const entry = path.join(tmp, 'src', 'sdlc_tools', '__main__.py');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, '');
  const rel = path.relative(process.cwd(), tmp);
  assert.equal(path.isAbsolute(rel), false);
  assert.equal(resolveSdlcTools(rel, {}), path.resolve(tmp));
  assert.equal(resolveSdlcTools(undefined, { SDLC_TOOLS_DIR: rel }), path.resolve(tmp));
  assert.throws(() => resolveSdlcTools('', {}), /invalid --sdlc-tools directory/);
  assert.throws(() => resolveSdlcTools(undefined, { SDLC_TOOLS_DIR: '' }), /invalid SDLC_TOOLS_DIR directory/);
});
