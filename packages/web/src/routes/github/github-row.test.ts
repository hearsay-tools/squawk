import { describe, expect, it } from 'vitest'

import { summaryExcerpt } from './github-row'

describe('summaryExcerpt', () => {
  it('keeps a space between blocks and drops section headings', () => {
    expect(summaryExcerpt('## Context / Why\nhearsay-tools/squawk#4501 adds a rule.\n\nIt starts small.\nMeasured on `main`.'))
      .toBe('hearsay-tools/squawk#4501 adds a rule. It starts small. Measured on `main`.')
  })

  it('drops code fences with their contents and strips list, task and quote markers', () => {
    expect(summaryExcerpt('Steps:\n- [ ] open the list\n1. pick a row\n> quoted\n```sh\nnpm test\n```\nDone.'))
      .toBe('Steps: open the list pick a row quoted Done.')
  })

  it('returns an empty excerpt for a body of headings only', () => {
    expect(summaryExcerpt('### Only a heading\r\n')).toBe('')
  })
})
