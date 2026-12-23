// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { branchNameProblem } from './git-branch-name'

describe('branchNameProblem', () => {
  it.each(['feature', 'feature/new-thing', 'fix_1.2', 'a@b', 'release-2026.11', 'ünïcode', 'a.lockx'])('accepts %s', (name) => {
    expect(branchNameProblem(name)).toBeNull()
  })

  it('has nothing to say about an empty name', () => {
    expect(branchNameProblem('')).toBeNull()
  })

  it.each([
    ['two words', 'spaces'],
    ['tab\tname', 'spaces'],
    ['a~1', '“~”'],
    ['a^b', '“^”'],
    ['a:b', '“:”'],
    ['a?b', '“?”'],
    ['a*b', '“*”'],
    ['a[b', '“[”'],
    ['a\\b', '“\\”'],
    ['a..b', '“..”'],
    ['a@{b', '“@{”'],
    ['/lead', '“/”'],
    ['trail/', '“/”'],
    ['a//b', '“//”'],
    ['ends.', 'end with “.”'],
    ['name.lock', '“.lock”'],
    ['dir.lock/leaf', '“.lock”'],
    ['dir/.hidden', 'start with “.”'],
    ['.hidden', 'start with “.”'],
    ['-flag', 'start with “-”'],
    ['@', '“@”'],
    ['bell\u0007', 'control characters'],
  ])('rejects %j and names the problem', (name, fragment) => {
    expect(branchNameProblem(name)).toContain(fragment)
  })
})
