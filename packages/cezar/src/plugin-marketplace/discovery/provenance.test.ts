import { expect, it } from 'vitest';
import type { InstalledPluginSource } from '../../plugin/trust-store.ts';
import { installedTier, ownedRefs } from './provenance.ts';

const COMMIT = 'a'.repeat(40);
const npm = (spec: string): InstalledPluginSource => ({ kind: 'npm', spec, resolvedName: '@hearsay-tools/notes', integrity: 'sha512-AAAA' });
const git = (url: string, ref?: string): InstalledPluginSource => ({ kind: 'git', url, ...(ref === undefined ? {} : { ref }), commit: COMMIT });
const OFFICIAL = 'https://github.com/hearsay-tools/notes';

it.each([
  [undefined, ['HEAD']], ['HEAD', ['HEAD']], ['main', ['refs/tags/main', 'refs/heads/main']], ['a/b', ['refs/tags/a/b', 'refs/heads/a/b']],
  ['refs/heads/x', ['refs/heads/x']], ['heads/x', ['refs/heads/x']], ['refs/tags/x', ['refs/tags/x']], ['tags/x', ['refs/tags/x']], ['pulls', ['refs/tags/pulls', 'refs/heads/pulls']],
  ['refs/pull/1/head', null], ['pull/1/head', null], ['PULL/1/head', null], ['refs/notes/x', null], ['Refs/heads/x', null], ['refs', null], ['refs/heads', null], ['refs/heads/', null],
  [COMMIT, null], [COMMIT.toUpperCase(), null], ['a'.repeat(64), null], ['', null], ['a//b', null], ['a/../b', null], ['./a', null], ['heads/..', null],
])('gives for the ref %s the API names %j', (ref, names) => {
  expect(ownedRefs(ref)).toEqual(names);
});

it.each<[string, InstalledPluginSource, string]>([
  ['an npm name of ours', npm('@hearsay-tools/notes'), 'official'],
  ['an npm name of ours with a range', npm('@hearsay-tools/notes@^1.0.0'), 'official'],
  ['an npm spec that npm reads from the host', npm('@hearsay-tools/notes@..'), 'third-party'],
  ['another npm scope', npm('@hearsay-tools-x/notes'), 'third-party'],
  ['our repository', git(OFFICIAL), 'official'],
  ['our repository in another case with .git', git('https://github.com/Hearsay-Tools/notes.git', 'main'), 'official'],
  ['our repository over ssh', git('ssh://git@github.com/hearsay-tools/notes.git'), 'official'],
  ['our repository in the scp form', git('git@github.com:hearsay-tools/notes.git'), 'official'],
  ['our repository over plain http', git('http://github.com/hearsay-tools/notes'), 'third-party'],
  ['our repository over the git protocol', git('git://github.com/hearsay-tools/notes'), 'third-party'],
  ['a pull request of our repository', git(OFFICIAL, 'refs/pull/1/head'), 'third-party'],
  ['a commit in our repository', git(OFFICIAL, COMMIT), 'third-party'],
  ['another owner', git('https://github.com/ann/notes'), 'third-party'],
  ['an owner that only starts like ours', git('https://github.com/hearsay-tools-x/notes'), 'third-party'],
  ['another git host', git('https://git.example/hearsay-tools/notes'), 'local'],
  ['a folder', { kind: 'folder', spec: '/srv/notes' }, 'local'],
  ['an archive', { kind: 'tarball', spec: '/srv/notes.tgz', integrity: 'sha512-AAAA' }, 'local'],
])('%s installs as its tier', (_name, source, tier) => {
  expect(installedTier(source)).toBe(tier);
});
