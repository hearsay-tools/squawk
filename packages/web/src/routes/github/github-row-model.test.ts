// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { GithubItem } from '@open-mercato/cezar-api-client'
import { githubItemSchema } from '@open-mercato/cezar-api-client/contract/github'

import { referenceColumnWidth, rowReferenceStatus, splitTitlePrefix } from './github-row-model'

const PR = githubItemSchema.shape.kind.enum.pr

const item = (over: Partial<GithubItem> = {}): GithubItem => ({
  kind: 'issue', number: 7, title: 'Issue', author: 'ada', createdAt: new Date(0).toISOString(),
  labels: [], url: 'https://github.com/acme/demo/issues/7', comments: 0, ...over,
})

describe('splitTitlePrefix', () => {
  it.each([
    ['[Task]: Add a flag', '[Task]:', 'Add a flag'],
    ['[Bug] Crash on start', '[Bug]', 'Crash on start'],
    ['[Feature request]:   Dark mode', '[Feature request]:', 'Dark mode'],
  ])('splits the template tag from %j', (title, prefix, rest) => {
    expect(splitTitlePrefix(title)).toEqual({ prefix, rest })
  })

  it.each([
    'Add a flag',
    '[Task]:',
    '[Task]:no space after the tag',
    'Fix [Task] handling',
    '[a tag that is far too long to be a template tag]: title',
    '[]: empty tag',
  ])('leaves %j whole', (title) => {
    expect(splitTitlePrefix(title)).toEqual({ prefix: null, rest: title })
  })
})

describe('rowReferenceStatus', () => {
  it('says what the open list knows and nothing more', () => {
    expect(rowReferenceStatus(item(), false)).toBe('open')
    expect(rowReferenceStatus(item({ kind: PR, isDraft: true }), false)).toBe('draft')
    expect(rowReferenceStatus(item({ kind: PR, isDraft: false }), false)).toBeUndefined()
    expect(rowReferenceStatus(item({ kind: PR }), false)).toBeUndefined()
  })

  it('claims no state for a cross-state search hit', () => {
    expect(rowReferenceStatus(item(), true)).toBeUndefined()
    expect(rowReferenceStatus(item({ kind: PR, isDraft: true }), true)).toBeUndefined()
  })
})

describe('referenceColumnWidth', () => {
  it('fits the longest number of the list', () => {
    expect(referenceColumnWidth([item({ number: 7 }), item({ number: 989 })])).toBe(Math.ceil(28 + 4 * 7.2))
    expect(referenceColumnWidth([item({ number: 12345 })])).toBe(Math.ceil(28 + 6 * 7.2))
    expect(referenceColumnWidth([])).toBe(Math.ceil(28 + 2 * 7.2))
  })
})
