'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { anchorsOf, checkLinks, linksOf } = require('./check-markdown-links.cjs');

const script = join(__dirname, 'check-markdown-links.cjs');

function repository(t, files) {
  const root = mkdtempSync(join('/tmp', 'markdown-links-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '-A'], { cwd: root });
  return root;
}

const run = (root) => spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });

test('fails on a dead link to a moved file and passes after the repair', (t) => {
  const root = repository(t, {
    'docs/adr/0001-decision.md': '# Decision\n\nSee [the service](../../src/features/service.ts).\n',
    'src/features/service.ts': 'export {}\n',
  });
  writeFileSync(join(root, 'docs/adr/0001-decision.md'), '# Decision\n\nSee [the service](../../src/service.ts).\n');
  execFileSync('git', ['add', '-A'], { cwd: root });
  const dead = run(root);
  assert.equal(dead.status, 1);
  assert.match(dead.stderr, /docs\/adr\/0001-decision\.md:3: missing file: \.\.\/\.\.\/src\/service\.ts/);

  writeFileSync(join(root, 'docs/adr/0001-decision.md'), '# Decision\n\nSee [the service](../../src/features/service.ts).\n');
  const repaired = run(root);
  assert.equal(repaired.status, 0, repaired.stderr);
});

test('fails on a missing heading anchor and passes on a defined one', (t) => {
  const root = repository(t, {
    'a.md': '# A\n\n[gone](b.md#gone) and [here](b.md#the-pr-target-2026) and [self](#a)\n',
    'b.md': '## The `pr` target (2026)\n',
  });
  const result = run(root);
  assert.equal(result.status, 1);
  assert.deepEqual(result.stderr.split('\n').filter(line => line.startsWith('a.md')), ['a.md:3: missing anchor: b.md#gone']);
});

test('a tracked file deleted only from the working tree is not read, and links to it are dead', (t) => {
  const root = repository(t, { 'a.md': '[gone](gone.md)\n', 'gone.md': '# Gone\n' });
  rmSync(join(root, 'gone.md'));
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^a\.md:1: missing file: gone\.md$/m);
});

test('a file that exists but is not tracked is dead', (t) => {
  const root = repository(t, { 'a.md': '[local](notes.txt)\n' });
  writeFileSync(join(root, 'notes.txt'), 'local only');
  assert.deepEqual(checkLinks(root, ['a.md'], new Set(['a.md'])).map(d => d.reason), ['missing file']);
  assert.deepEqual(checkLinks(root, ['a.md'], new Set(['a.md', 'notes.txt'])), []);
});

test('accepts folders, root paths, links through a tracked symbolic link and a link outside the repository fails', (t) => {
  const root = repository(t, { 'skills/one/SKILL.md': '# One\n', 'a.md': '' });
  symlinkSync('skills', join(root, 'mirror'));
  writeFileSync(join(root, 'a.md'), '[dir](skills/) [root](/skills/one/SKILL.md#one) [mirror](mirror/one/SKILL.md) [out](../x.md)\n');
  const tracked = new Set(['skills/one/SKILL.md', 'a.md', 'mirror']);
  assert.deepEqual(checkLinks(root, ['a.md'], tracked).map(d => `${d.target} ${d.reason}`), ['../x.md points outside the repository']);
});

test('a path through an untracked symbolic link is missing, and through a tracked one passes', (t) => {
  const root = repository(t, { 'skills/one/SKILL.md': '# One\n', 'a.md': '[alias](mirror/one/SKILL.md#one) [bad](mirror/one/SKILL.md#nope)\n' });
  symlinkSync('skills', join(root, 'mirror'));
  const files = ['skills/one/SKILL.md', 'a.md'];
  assert.deepEqual(checkLinks(root, ['a.md'], new Set(files)).map(d => `${d.target} ${d.reason}`), [
    'mirror/one/SKILL.md#one missing file',
    'mirror/one/SKILL.md#nope missing file',
  ]);
  assert.deepEqual(checkLinks(root, ['a.md'], new Set([...files, 'mirror'])).map(d => `${d.target} ${d.reason}`), ['mirror/one/SKILL.md#nope missing anchor']);
});

test('a chain through an untracked symbolic link is missing even when the first link is tracked', (t) => {
  const root = repository(t, { 'skills/one/SKILL.md': '# One\n', 'a.md': '[chain](mirror/one/SKILL.md)\n' });
  symlinkSync('skills', join(root, 'local'));
  symlinkSync('local', join(root, 'mirror'));
  const files = ['skills/one/SKILL.md', 'a.md', 'mirror'];
  assert.deepEqual(checkLinks(root, ['a.md'], new Set(files)).map(d => d.reason), ['missing file']);
  assert.deepEqual(checkLinks(root, ['a.md'], new Set([...files, 'local'])), []);
});

test('reads href and src in raw HTML with their source lines, and skips comments and quoted values', () => {
  const text = [
    'text',
    '',
    '<p>',
    '<!-- <a href="hidden.md"> -->',
    '<img alt="x" src="pic.png">',
    '<a href="https://x.y">x</a> <a title="href=no.md" href="doc.md#part">d</a>',
    '</p>',
    '',
    'Inline <a href="inline.md">i</a>.',
  ].join('\n');
  assert.deepEqual(linksOf(text), [
    { line: 5, target: 'pic.png' },
    { line: 6, target: 'doc.md#part' },
    { line: 9, target: 'inline.md' },
  ]);
});

test('reads inline links, images and definitions, and skips external links, code and comments', () => {
  const text = [
    '[a](a.md "title") ![img](<img dir/p.png>) [x](https://example.com/y) [m](mailto:me@example.com)',
    '`[code](code.md)` <!-- [hidden](hidden.md) -->',
    '<!--',
    '[hidden](hidden2.md)',
    '-->',
    '```md',
    '[fenced](fenced.md)',
    '```',
    '> ```',
    '> [quoted fence](quoted.md)',
    '> ```',
    '> - ```md',
    '>   [listed fence](listed.md)',
    '>   ```',
    '- ```md',
    '  [item fence](item.md)',
    '  ```',
    '[after item](after-item.md)',
    '```',
    '> ```',
    '[inside](inside.md)',
    '```',
    '- ```',
    '  [open](open.md)',
    '[ends with item](item-end.md)',
    '> ```',
    '> [quoted](quoted2.md)',
    '[ends with quote](quote-end.md)',
    '',
    '[ref]: ref.md#part',
    '[^1]: A footnote, [with a link](note.md).',
  ].join('\n');
  assert.deepEqual(linksOf(text), [
    { line: 1, target: 'a.md' },
    { line: 1, target: 'img dir/p.png' },
    { line: 18, target: 'after-item.md' },
    { line: 25, target: 'item-end.md' },
    { line: 28, target: 'quote-end.md' },
    { line: 30, target: 'ref.md#part' },
    { line: 31, target: 'note.md' },
  ]);
});

test('anchors follow GitHub slugs, duplicate suffixes, setext headings and explicit ids', () => {
  const anchors = anchorsOf([
    '# Remote hosts (`hsq host`)',
    '## Same',
    '## Same',
    'Setext title',
    '------------',
    '<a id="Custom-Id"></a>',
    '## ✨ Features & more',
    '## 🖥️ System',
    '## ℹ️ About',
    '## Plugins (`<config>/plugins/`)',
    '## _Emphasis_ and snake_case and `_meta.x`',
    '> ### Quoted',
    '- ## Listed',
    '```',
    '# not a heading',
    '```',
  ].join('\n'));
  assert.deepEqual([...anchors].sort(), ['custom-id', 'listed', 'quoted', 'remote-hosts-hsq-host', 'same', 'same-1', 'setext-title', '-features--more', 'plugins-configplugins', 'emphasis-and-snake_case-and-_metax', '\uFE0F-system', 'ℹ\uFE0F-about'].sort());
});

const targets = (text) => linksOf(text).map(link => `${link.line}:${link.target}`);

test('code is not read: indented code, a code span over two lines, an escaped bracket, a line of inline fence marks', () => {
  assert.deepEqual(targets('    [x](missing.md)\n'), []);
  assert.deepEqual(targets('a `code\n[x](missing.md)` b\n'), []);
  assert.deepEqual(targets('\\[x](missing.md)\n'), []);
  assert.deepEqual(targets('```literal```\n[after](after.md)\n'), ['2:after.md']);
});

test('a fence indented two spaces hides its unindented content lines', () => {
  assert.deepEqual(targets('  ```\n[x](hidden.md)\n  ```\n[y](shown.md)\n'), ['4:shown.md']);
});

test('links with a destination on the next line, a parenthesised title or the image form are read', () => {
  assert.deepEqual(targets('[x](\nmissing.md)\n'), ['1:missing.md']);
  assert.deepEqual(targets('text\n\n[ref]:\n  ref.md\n'), ['3:ref.md']);
  assert.deepEqual(targets('[x](missing.md (Title))\n'), ['1:missing.md']);
  assert.deepEqual(targets('![x](missing.png (Title))\n'), ['1:missing.png']);
});

test('duplicate headings take GitHub suffixes, including a collision with a literal suffix', () => {
  assert.deepEqual([...anchorsOf('# Same\n\n# Same\n\n# Same-1\n')], ['same', 'same-1', 'same-1-1']);
});

test('heading text is slugged as rendered: entities, emoji, code and emphasis', () => {
  assert.deepEqual([...anchorsOf('# Fish &amp; Chips\n')], ['fish--chips']);
  assert.deepEqual([...anchorsOf('# A <em>B</em>\n')], ['a-b']);
  assert.deepEqual([...anchorsOf('## ✨ Features\n')], ['-features']);
  assert.deepEqual([...anchorsOf('## Plugins (`<config>/plugins/`)\n')], ['plugins-configplugins']);
  assert.deepEqual([...anchorsOf('### `_meta.antigravity`\n')], ['_metaantigravity']);
  assert.deepEqual([...anchorsOf('## _Emphasis_ and snake_case\n')], ['emphasis-and-snake_case']);
});

test('explicit ids and names count, and ids inside a comment do not', () => {
  assert.deepEqual([...anchorsOf('<a id="One"></a>\n\n<!-- <a id="gone"></a> -->\n\ntext <a name="two"></a>\n')].sort(), ['one', 'two']);
  assert.deepEqual([...anchorsOf("<a id=bare></a>\n\n<a id = 'spaced'></a>\n\n<a name = \"Both\"></a>\n")].sort(), ['bare', 'both', 'spaced']);
  assert.deepEqual([...anchorsOf(`<a title="use id=phantom" data-x='name=ghost' id="Real"></a>\n`)], ['real']);
  assert.deepEqual([...anchorsOf('<a id="a&amp;b"></a>\n\n<a id="c&#38;d&#x26;e"></a>\n\n<a id="f&nosuch;"></a>\n')], ['a&b', 'c&d&e', 'f&nosuch;']);
});
