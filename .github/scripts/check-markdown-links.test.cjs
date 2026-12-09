'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { anchorsOf, checkLinks, linksOf } = require('./check-markdown-links.cjs');

const script = join(__dirname, 'check-markdown-links.cjs');

function repository(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'markdown-links-'));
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
    '[ref]: ref.md#part',
    '[^1]: A footnote, [with a link](note.md).',
  ].join('\n');
  assert.deepEqual(linksOf(text), [
    { line: 1, target: 'a.md' },
    { line: 1, target: 'img dir/p.png' },
    { line: 18, target: 'after-item.md' },
    { line: 25, target: 'item-end.md' },
    { line: 28, target: 'quote-end.md' },
    { line: 29, target: 'ref.md#part' },
    { line: 30, target: 'note.md' },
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
