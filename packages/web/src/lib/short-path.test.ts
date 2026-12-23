// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { shortPath } from './short-path'

const HOME = '/home/alice'
const ROOT = '/home/alice/code/shop'

describe('shortPath', () => {
  it.each([
    ['a path under home', '/home/alice/.claude/settings.json', { home: HOME, root: null }, '~/.claude/settings.json'],
    ['home itself', '/home/alice', { home: HOME, root: null }, '~'],
    ['a home with a trailing slash', '/home/alice/x', { home: '/home/alice/', root: null }, '~/x'],
    ['a prefix that is not a segment boundary', '/home/alicex/a', { home: HOME, root: null }, '/home/alicex/a'],
    ['a path outside home', '/opt/checkouts', { home: HOME, root: null }, '/opt/checkouts'],
    ['the project root, nested under home, before home', '/home/alice/code/shop/.ai/squawk/context.local.yaml', { home: HOME, root: ROOT }, './.ai/squawk/context.local.yaml'],
    ['the project root itself', ROOT, { home: HOME, root: ROOT }, '.'],
    ['a sibling of the project root', '/home/alice/code/shop-api', { home: HOME, root: ROOT }, '~/code/shop-api'],
    ['a home of /', '/etc/hosts', { home: '/', root: null }, '/etc/hosts'],
    ['an empty home', '/etc/hosts', { home: '', root: null }, '/etc/hosts'],
    ['unknown bases', '/home/alice/x', { home: null, root: null }, '/home/alice/x'],
    ['a Windows home', 'C:\\Users\\alice\\repo', { home: 'C:\\Users\\alice', root: null }, '~\\repo'],
    ['a Windows drive root', 'C:\\repo', { home: 'C:\\', root: null }, 'C:\\repo'],
  ])('%s', (_case, path, bases, expected) => {
    expect(shortPath(path, bases)).toBe(expected)
  })

  it('leaves a path alone with no bases at all', () => {
    expect(shortPath('/home/alice/x')).toBe('/home/alice/x')
  })
})
