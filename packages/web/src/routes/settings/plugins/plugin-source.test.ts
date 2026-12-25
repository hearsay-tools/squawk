// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { InstalledPlugin, PluginSource } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { MANUAL, NOTES } from './installed.testkit'
import { REPORTS, WEBHOOKS } from './marketplace.testkit'
import { commandLineSource, installedFromEntry, installedFromSource, sourceText } from './plugin-source'

const from = (source: PluginSource | null): InstalledPlugin[] => [MANUAL, { ...NOTES, source }]
const git = (url: string | null, ref: string | null = null): PluginSource => ({ kind: 'git', url, ref, commit: 'c'.repeat(40) })

describe('the installed plugin of a source', () => {
  it.each([
    ['the npm package without its version', '@ann/notes@^1.0.0', NOTES.source, true],
    ['another npm package', '@ann/notes-two', NOTES.source, false],
    ['the repository in another case, with .git and another ref', 'https://github.com/Ann/Notes.git#v2', git('https://github.com/ann/notes', 'main'), true],
    ['another repository of the owner', 'https://github.com/ann/other', git('https://github.com/ann/notes'), false],
    ['a git address that the server hides', 'https://github.com/ann/notes', git(null), false],
    ['a folder', '@ann/notes', { kind: 'folder' }, false],
    ['no recorded source', '@ann/notes', null, false],
    ['a source that the cockpit refuses', '../notes', NOTES.source, false],
  ] as const)('%s', (_name, source, recorded, found) => {
    expect(installedFromSource(source, from(recorded))?.id).toBe(found ? 'notes' : undefined)
  })

  it('matches an entry by its package or by its repository', () => {
    expect(installedFromEntry(WEBHOOKS, from({ kind: 'npm', spec: WEBHOOKS.name, packageName: WEBHOOKS.name, integrity: 'x' }))?.id).toBe('notes')
    expect(installedFromEntry(WEBHOOKS, from(git(WEBHOOKS.github!.url)))?.id).toBe('notes')
    expect(installedFromEntry(REPORTS, from(git(WEBHOOKS.github!.url)))).toBeUndefined()
    expect(installedFromEntry(REPORTS, from(null))).toBeUndefined()
  })
})

it.each<[PluginSource, string]>([
  [{ kind: 'npm', spec: '@ann/notes@^1.0.0', packageName: '@ann/notes', integrity: 'x' }, 'npm: @ann/notes@^1.0.0'],
  [git('https://github.com/ann/notes', 'v1'), 'GitHub: https://github.com/ann/notes#v1'],
  [git('https://github.com/ann/notes'), 'GitHub: https://github.com/ann/notes'],
  [git('https://git.example.test/notes'), 'git: https://git.example.test/notes'],
  [git(null, 'v1'), 'a git address that this cockpit does not show'],
  [{ kind: 'folder' }, 'a folder on the host'],
  [{ kind: 'folder', path: '/plugins/notes' }, 'the folder /plugins/notes'],
  [{ kind: 'tarball' }, 'an archive on the host'],
  [{ kind: 'tarball', path: '/plugins/notes.tgz' }, 'the archive /plugins/notes.tgz'],
])('names the source $kind', (source, text) => {
  expect(sourceText(source)).toBe(text)
})

it.each([
  ['git@github.com:ann/notes.git', 'git@github.com:ann/notes.git'],
  ['./my plugin', "'./my plugin'"],
  ["it's; rm", "'it'\\''s; rm'"],
  ['--force', '<source>'],
])('gives %s to the command line as one word', (text, word) => {
  expect(commandLineSource(text)).toBe(word)
})
