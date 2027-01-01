import { describe, expect, it } from 'vitest';
import { parsePluginInstallSource, pluginInstallSourceSchema, pluginOperationRequestSchema } from './plugin-management.ts';

const DIGEST = `sha256:${'a'.repeat(64)}`;

describe('the source that the cockpit accepts', () => {
  it.each([
    ['notes', 'notes'], ['@ann/notes', '@ann/notes'], ['@ann/notes@1.0.2', '@ann/notes'], ['notes@^1.2.0', 'notes'], ['notes@~1', 'notes'],
    ['notes@latest', 'notes'], ['notes@>=1.0.0', 'notes'], ['notes@*', 'notes'], ['notes@1.0.0-rc.1+build', 'notes'], ['notes.js', 'notes.js'],
    ['x'.repeat(214), 'x'.repeat(214)],
  ])('reads the npm spec %s', (text, name) => {
    expect(parsePluginInstallSource(text)).toEqual({ kind: 'npm', name });
  });

  it.each([
    ['https://github.com/ann/notes', 'ann/notes', null], ['https://github.com/ann/notes.git', 'ann/notes', null], ['https://github.com/Ann-1/notes.js#main', 'Ann-1/notes.js', 'main'],
    ['https://github.com/ann/notes#v1.0.0', 'ann/notes', 'v1.0.0'], ['https://github.com/ann/notes#feature/one', 'ann/notes', 'feature/one'], ['https://github.com/ann/notes#refs/pull/1/head', 'ann/notes', 'refs/pull/1/head'],
  ])('reads %s', (text, fullName, ref) => {
    expect(parsePluginInstallSource(text)).toEqual({ kind: 'github', fullName, ref });
  });

  it.each([
    ['a folder', ['.', '..', './notes', '../notes', '/srv/notes', '~/notes', '~notes', 'C:\\notes', 'ann/notes', 'file:notes', 'file:///srv/notes', 'notes@file:../x', 'notes@..', 'notes@.', 'notes@.x', '.notes']],
    ['an archive', ['notes.tgz', 'notes.TGZ', 'notes.tar', 'notes.tar.gz', 'notes.tarxgz', '@ann/notes.tgz', 'notes@x.tgz', 'notes@1.0.0.tar', 'https://example.com/notes.tgz', 'https://registry.npmjs.org/notes/-/notes-1.0.0.tgz']],
    ['another host', ['https://gitlab.com/ann/notes', 'https://github.com.evil.example/ann/notes', 'https://evil.example/github.com/ann/notes', 'https://www.github.com/ann/notes', 'https://github.com:444/ann/notes', 'notes@npm:other', 'notes@https://evil.example/x']],
    ['another transport', ['http://github.com/ann/notes', 'git+https://github.com/ann/notes', 'git://github.com/ann/notes', 'ssh://git@github.com/ann/notes', 'git@github.com:ann/notes.git', 'github:ann/notes', 'HTTPS://github.com/ann/notes']],
    ['credentials', ['https://ann@github.com/ann/notes', 'https://ann:secret@github.com/ann/notes', 'https://github.com@evil.example/ann/notes']],
    ['a path step', ['https://github.com/ann/..', 'https://github.com/ann/.', 'https://github.com/../notes', 'https://github.com/ann/notes/../other', 'https://github.com/ann/.git', 'https://github.com/ann/notes#../x', 'https://github.com/ann/notes#a/../b', 'https://github.com/ann/notes#a/./b', 'https://github.com/ann/notes#a//b', 'https://github.com/ann/notes#a/', 'https://github.com/ann/notes#a..b']],
    ['an encoded form', ['https://github.com/ann/%2e%2e', 'https://github.com/ann%2fnotes', 'https://github.com/ann/notes#%2e%2e', '%2e%2e', 'notes%2f..', '@ann%2fnotes']],
    ['an option', ['-g', '--global', '--registry=https://evil.example', '-notes', '@-ann/notes --yes', 'notes --yes', 'notes@-1', 'https://github.com/ann/notes#-x', 'https://github.com/ann/notes#--upload-pack=x', 'https://github.com/-ann/notes']],
    ['another text', ['', ' ', ' notes', 'notes ', 'notes\n', 'notes\u0000', 'Notes', 'notes@', 'notes;id', 'notes@$(id)', 'https://github.com/ann', 'https://github.com/ann/notes/tree/main', 'https://github.com/ann/notes?x=1', 'https://github.com/ann/notes#', 'https://github.com/ann/notes#a b', 'x'.repeat(215), `https://github.com/ann/notes#${'x'.repeat(500)}`]],
  ])('refuses %s', (_name, texts) => {
    expect(texts.filter(text => pluginInstallSourceSchema.safeParse(text).success)).toEqual([]);
  });
});

describe('the request', () => {
  const REQUESTS = [
    { action: 'review-install', source: 'notes' }, { action: 'review-install', source: 'notes', name: 'my-notes' }, { action: 'review-update', id: 'notes' },
    { action: 'install', source: 'notes', expectDigest: DIGEST }, { action: 'install', source: 'notes', name: 'my-notes', expectDigest: DIGEST },
    { action: 'update', id: 'notes', expectDigest: DIGEST }, { action: 'remove', id: 'notes' },
  ];
  it.each(REQUESTS)('binds only installed actions to an entry: %j', request => {
    expect(pluginOperationRequestSchema.safeParse({ ...request, expectEntry: DIGEST }).success).toBe('id' in request);
    expect(pluginOperationRequestSchema.safeParse({ ...request, expectEntry: 'sha256:abc' }).success).toBe(false);
  });

  it.each(REQUESTS)('accepts %j and refuses a field more', request => {
    expect(pluginOperationRequestSchema.parse(request)).toEqual(request);
    expect(pluginOperationRequestSchema.safeParse({ ...request, yes: true }).success).toBe(false);
  });

  it.each([
    { action: 'update', id: 'notes' }, { action: 'install', source: 'notes' }, { action: 'install', source: 'notes', expectDigest: 'sha256:abc' }, { action: 'install', source: 'notes', expectDigest: `${DIGEST}\n` },
    { action: 'install', source: '--json', expectDigest: DIGEST }, { action: 'review-install', source: 'notes', name: '--json' }, { action: 'review-install', source: 'notes', name: '' },
    { action: 'review-install', source: ['notes', '--yes'] }, { action: 'remove', id: '--json' }, { action: 'remove', id: '../notes' }, { action: 'remove', id: 'Notes' }, { action: 'remove', id: `n${'x'.repeat(80)}` },
    { action: 'remove' }, { action: 'review-update', id: '-x' }, { action: 'list' }, {}, null, [],
  ])('refuses %j', request => {
    expect(pluginOperationRequestSchema.safeParse(request).success).toBe(false);
  });
});
