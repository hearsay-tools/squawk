import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { formatReport, moveMember, parseArgs, scanSource } from './move-member.mjs';

const script = join(dirname(fileURLToPath(import.meta.url)), 'move-member.mjs');
const OPTIONS = { members: ['writeRefusal'], segment: 'claims', receivers: ['store', 'this.store'] };

function fixtureRepo(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'cez-move-member-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  execFileSync('git', ['init', '-q', root]);
  return root;
}

const scan = (source, file = 'src/a.ts') => scanSource(file, source, OPTIONS);
const summary = sites => sites.map(site => [site.kind, site.rewrite, site.reason]);

test('a direct call on a named receiver is rewritten behind the segment', () => {
  const { sites, output } = scan('store.writeRefusal(id);\nthis.store.writeRefusal(id);\n');
  assert.equal(output, 'store.claims.writeRefusal(id);\nthis.store.claims.writeRefusal(id);\n');
  assert.deepEqual(summary(sites), [['call', true, undefined], ['call', true, undefined]]);
  assert.deepEqual(sites.map(site => [site.line, site.column, site.receiver]), [[1, 1, 'store'], [2, 1, 'this.store']]);
});

test('a call on another receiver is reported and left for the typecheck', () => {
  const { sites, output } = scan('other.writeRefusal(id);\n');
  assert.equal(output, 'other.writeRefusal(id);\n');
  assert.deepEqual(summary(sites), [['call', false, 'receiver']]);
  assert.equal(sites[0].receiver, 'other');
});

test('optional calls keep their optional chain and guard the new segment', () => {
  const source = 'store.writeRefusal?.(id);\nstore?.writeRefusal(id);\nstore?.writeRefusal;\nstore.writeRefusal?.bind;\n';
  const { sites, output } = scan(source);
  assert.equal(output, 'store.claims?.writeRefusal?.(id);\nstore?.claims?.writeRefusal(id);\nstore?.claims?.writeRefusal;\nstore.claims?.writeRefusal?.bind;\n');
  assert.deepEqual(summary(sites), [['optional', true, undefined], ['optional', true, undefined], ['optional', true, undefined], ['optional', true, undefined]]);
  const store = {};
  assert.equal(new Function('store', 'id', 'return store.claims?.writeRefusal?.(id);')(store, 'run-1'), undefined);
  assert.deepEqual(scan('store.writeRefusal?.name;\nstore.writeRefusal.name?.x;\n').output, 'store.claims?.writeRefusal?.name;\nstore.claims.writeRefusal.name?.x;\n');
  assert.equal(new Function('store', 'return store.claims?.writeRefusal?.name;')(store), undefined);
});

test('a bind to the receiver binds the segment; a bind to another object is a mismatch', () => {
  const { sites, output } = scan('const a = store.writeRefusal.bind(store);\nconst b = store.writeRefusal.bind(other);\nconst c = store.writeRefusal.bind();\n');
  assert.equal(output, 'const a = store.claims.writeRefusal.bind(store.claims);\nconst b = store.writeRefusal.bind(other);\nconst c = store.writeRefusal.bind();\n');
  assert.deepEqual(summary(sites), [['.bind', true, undefined], ['.bind', false, 'this'], ['.bind', false, 'this']]);
});

test('a bind through an optional member or a string key is still a bind', () => {
  const { sites, output } = scan("store?.writeRefusal.bind(store);\nstore?.writeRefusal.bind(other);\nstore.writeRefusal['bind'](store);\nstore.writeRefusal[bind](store);\n");
  assert.equal(output, "store?.claims?.writeRefusal.bind(store.claims);\nstore?.writeRefusal.bind(other);\nstore.claims.writeRefusal['bind'](store.claims);\nstore.claims.writeRefusal[bind](store);\n");
  assert.deepEqual(summary(sites), [['.bind', true, undefined], ['.bind', false, 'this'], ['.bind', true, undefined], ['reference', true, undefined]]);
});

test('a bind through parentheses around the member or the bind is still a bind', () => {
  const source = '(store.writeRefusal).bind(store);\n(store.writeRefusal).bind(other);\n(store.writeRefusal.bind)(store);\n(store.writeRefusal)(id);\n';
  const { sites, output } = scan(source);
  assert.equal(output, '(store.claims.writeRefusal).bind(store.claims);\n(store.writeRefusal).bind(other);\n(store.claims.writeRefusal.bind)(store.claims);\n(store.claims.writeRefusal)(id);\n');
  assert.deepEqual(summary(sites), [['.bind', true, undefined], ['.bind', false, 'this'], ['.bind', true, undefined], ['call', true, undefined]]);
  assert.deepEqual(summary(scan(output).sites), [['.bind', false, 'this']]);
});

test('TypeScript wrappers, x<T> included, around the member or the call keep it an explicit-this site', () => {
  const source = 'store.writeRefusal!.bind(store);\n(store.writeRefusal as Function).call(store, id);\n(store.writeRefusal satisfies Function).apply(other, []);\n(<Function>store.writeRefusal).bind(store);\n(store.writeRefusal.bind as Bind)(store);\nstore.writeRefusal!(id);\n(store.writeRefusal<string>).bind(store);\n(store.writeRefusal.bind<Store>)(store);\n';
  const { sites, output } = scanSource('src/a.mts', source, OPTIONS);
  assert.equal(output, 'store.claims.writeRefusal!.bind(store.claims);\n(store.claims.writeRefusal as Function).call(store.claims, id);\n(store.writeRefusal satisfies Function).apply(other, []);\n(<Function>store.claims.writeRefusal).bind(store.claims);\n(store.claims.writeRefusal.bind as Bind)(store.claims);\nstore.claims.writeRefusal!(id);\n(store.claims.writeRefusal<string>).bind(store.claims);\n(store.claims.writeRefusal.bind<Store>)(store.claims);\n');
  assert.deepEqual(summary(sites), [['.bind', true, undefined], ['.call', true, undefined], ['.apply', false, 'this'], ['.bind', true, undefined], ['.bind', true, undefined], ['call', true, undefined], ['.bind', true, undefined], ['.bind', true, undefined]]);
});

test('a parenthesized receiver is never rewritten inside its parentheses', () => {
  const options = { ...OPTIONS, receivers: ['left||right', 'storeasStore', 'store'] };
  const source = '(left || right).writeRefusal();\n(store as Store).writeRefusal();\n(store).writeRefusal();\n';
  const { sites, output } = scanSource('src/a.ts', source, options);
  assert.equal(output, source);
  assert.deepEqual(sites.map(site => [site.receiver, site.reason]), [['(left||right)', 'receiver'], ['(storeasStore)', 'receiver'], ['(store)', 'receiver']]);
});

test('a tracked file deleted from the worktree is skipped', (t) => {
  const root = fixtureRepo(t, { 'src/a.ts': 'store.writeRefusal(id);\n', 'src/gone.ts': 'store.writeRefusal(id);\n' });
  execFileSync('git', ['add', '.'], { cwd: root });
  rmSync(join(root, 'src/gone.ts'));
  assert.deepEqual(moveMember(root, { ...OPTIONS, write: false }).changed, ['src/a.ts']);
});

test('member names with $ match as whole names', (t) => {
  const root = fixtureRepo(t, { 'src/a.ts': 'store.$get();\nstore.read$();\nstore.xget();\n' });
  const { sites, changed } = moveMember(root, { members: ['$get', 'read$'], segment: 'claims', receivers: ['store'], write: true });
  assert.deepEqual(changed, ['src/a.ts']);
  assert.equal(sites.length, 2);
  assert.equal(readFileSync(join(root, 'src/a.ts'), 'utf8'), 'store.claims.$get();\nstore.claims.read$();\nstore.xget();\n');
});

test('call and apply move their this argument like bind, and report another this', () => {
  const source = 'store.writeRefusal.call(store, id);\nstore.writeRefusal.apply(store, [id]);\nstore.writeRefusal.call(other, id);\nstore.writeRefusal.apply(...args);\nstore.writeRefusal.bind(store, id);\n';
  const { sites, output } = scan(source);
  assert.equal(output, 'store.claims.writeRefusal.call(store.claims, id);\nstore.claims.writeRefusal.apply(store.claims, [id]);\nstore.writeRefusal.call(other, id);\nstore.writeRefusal.apply(...args);\nstore.claims.writeRefusal.bind(store.claims, id);\n');
  assert.deepEqual(summary(sites), [['.call', true, undefined], ['.apply', true, undefined], ['.call', false, 'this'], ['.apply', false, 'this'], ['.bind', true, undefined]]);
});

test('an optional bind, call or apply keeps its absence guard on the segment', () => {
  const source = 'store.writeRefusal?.bind(store);\nstore.writeRefusal?.call(store, id);\nstore.writeRefusal.bind?.(store);\n';
  const { output } = scan(source);
  assert.equal(output, 'store.claims?.writeRefusal?.bind(store.claims);\nstore.claims?.writeRefusal?.call(store.claims, id);\nstore.claims?.writeRefusal.bind?.(store.claims);\n');
  assert.equal(new Function('store', 'return store.claims?.writeRefusal?.bind(store.claims);')({}), undefined);
});

test('an unbound reference is rewritten and reported as a reference', () => {
  const { sites, output } = scan('const read = store.writeRefusal;\n');
  assert.equal(output, 'const read = store.claims.writeRefusal;\n');
  assert.deepEqual(summary(sites), [['reference', true, undefined]]);
});

test('an untyped .mjs file is rewritten and its sites are marked untyped', () => {
  const { sites, output } = scan('export function check(store) { return store.writeRefusal(id); }\n', 'packages/web/scripts/server.mjs');
  assert.equal(output, 'export function check(store) { return store.claims.writeRefusal(id); }\n');
  assert.deepEqual(sites.map(site => [site.kind, site.untyped, site.rewrite]), [['call', true, true]]);
  assert.equal(scan('store.writeRefusal(id);\n').sites[0].untyped, false);
});

test('template-string scripts, string literals and keys are reported, never rewritten', () => {
  const source = [
    'spawn(`store.writeRefusal(${id})`);',
    "type Port = Pick<RunAccess, 'writeRefusal'>;",
    'const fake = { writeRefusal: () => undefined };',
    'const { writeRefusal } = store;',
    'class Topic { writeRefusal() {} }',
    'const unrelated = `writeRefusals ${x}`;',
    '',
  ].join('\n');
  const { sites, output } = scan(source);
  assert.equal(output, source);
  assert.deepEqual(summary(sites), [['template', false, 'template'], ['string', false, 'string'], ['key', false, 'key'], ['key', false, 'key'], ['key', false, 'key']]);
});

test('a site already behind the segment is skipped, so a second run changes nothing', () => {
  const first = scan('store.writeRefusal(id);\nstore.writeRefusal.bind(store);\n');
  const second = scan(first.output);
  assert.equal(second.output, first.output);
  assert.deepEqual(second.sites, []);
});

test('a file that does not parse is reported and left unchanged', () => {
  const { sites, output } = scan('store.writeRefusal(;;; {\n');
  assert.equal(output, 'store.writeRefusal(;;; {\n');
  assert.deepEqual(summary(sites), [['file', false, 'parse']]);
});

test('a checkout run reports without writing, and --write rewrites typed and untyped files', (t) => {
  const root = fixtureRepo(t, {
    '.gitignore': 'build/\n',
    'packages/cezar/src/a.ts': 'store.writeRefusal(id);\n',
    'packages/web/scripts/b.mjs': 'store.writeRefusal(id);\n',
    'docs/c.md': 'store.writeRefusal(id);\n',
    'build/d.js': 'store.writeRefusal(id);\n',
  });
  const report = moveMember(root, { ...OPTIONS, write: false });
  assert.deepEqual(report.changed, ['packages/cezar/src/a.ts', 'packages/web/scripts/b.mjs']);
  assert.equal(readFileSync(join(root, 'packages/cezar/src/a.ts'), 'utf8'), 'store.writeRefusal(id);\n');
  assert.match(formatReport(report, { ...OPTIONS, write: false }), /packages\/web\/scripts\/b\.mjs:1:1 call untyped store - would rewrite/);

  moveMember(root, { ...OPTIONS, write: true });
  assert.equal(readFileSync(join(root, 'packages/cezar/src/a.ts'), 'utf8'), 'store.claims.writeRefusal(id);\n');
  assert.equal(readFileSync(join(root, 'packages/web/scripts/b.mjs'), 'utf8'), 'store.claims.writeRefusal(id);\n');
  assert.equal(readFileSync(join(root, 'build/d.js'), 'utf8'), 'store.writeRefusal(id);\n');
  assert.deepEqual(moveMember(root, { ...OPTIONS, write: true }).changed, []);
});

test('the arguments name members, a segment, receivers and write', () => {
  assert.deepEqual(parseArgs(['pin', 'unpin', '--to', 'runPins', '--receiver', 'this. store', '--write']), { members: ['pin', 'unpin'], segment: 'runPins', receivers: ['this.store'], write: true });
  assert.throws(() => parseArgs(['pin']), /Usage/);
  assert.throws(() => parseArgs(['--to', 'runPins']), /Usage/);
  assert.throws(() => parseArgs(['pin', '--to']), /--to needs a value/);
  assert.throws(() => parseArgs(['pin', '--to', 'run-pins']), /Not an identifier: run-pins/);
  assert.throws(() => parseArgs(['pin', '--to', 'runPins', '--force']), /Unknown option: --force/);
});

test('the command exits 2 with the usage on bad arguments', () => {
  const result = spawnSync(process.execPath, [script, 'pin'], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage: node scripts\/move-member\.mjs/);
});
