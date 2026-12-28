// @vitest-environment node

import { githubItemSchema } from '@open-mercato/cezar-api-client/contract/github'
import { describe, expect, it } from 'vitest'

import type { GithubItem } from '@open-mercato/cezar-api-client'

import { extractTaskRefs } from '../../../cezar/src/runs/task-refs'

import {
  applyItemTokens,
  composeGithubTask,
  githubTaskPrompt,
  githubTaskRef,
  mentionsItem,
} from './github-task'

function item(overrides: Partial<GithubItem> = {}): GithubItem {
  return {
    kind: 'issue',
    number: 142,
    title: 'Login form drops session on refresh',
    author: 'ada',
    createdAt: '2026-07-09T08:00:00.000Z',
    labels: ['bug'],
    body: 'Repro: log in, hit reload.',
    url: 'https://github.com/acme/demo/issues/142',
    comments: 3,
    ...overrides,
  }
}

describe('githubTaskPrompt', () => {
  it('an issue reads "Fix GitHub issue", carries the URL, and quotes the body below a rule', () => {
    expect(githubTaskPrompt(item())).toBe(
      'Fix GitHub issue #142: Login form drops session on refresh\n\n' +
        'https://github.com/acme/demo/issues/142\n\n---\n\nRepro: log in, hit reload.',
    )
  })

  it('a PR reads "Address GitHub pull request"', () => {
    expect(githubTaskPrompt(item({ kind: githubItemSchema.shape.kind.enum.pr, number: 7 }))).toContain(
      'Address GitHub pull request #7:',
    )
  })

  it('a blank body adds no rule section', () => {
    expect(githubTaskPrompt(item({ body: '  ' }))).not.toContain('---')
  })
})

describe('githubTaskRef', () => {
  it('is the identity only — no quoted body (#524)', () => {
    expect(githubTaskRef(item())).toBe(
      'Fix GitHub issue #142: Login form drops session on refresh\n\n' +
        'https://github.com/acme/demo/issues/142',
    )
    expect(githubTaskRef(item())).not.toContain('Repro:')
  })

  it('a PR reads "Address GitHub pull request"', () => {
    expect(githubTaskRef(item({ kind: githubItemSchema.shape.kind.enum.pr, number: 7 }))).toContain(
      'Address GitHub pull request #7:',
    )
  })
})

describe('mentionsItem', () => {
  it('matches the URL, or the KIND-qualified wording task-refs keys on', () => {
    expect(mentionsItem('see https://github.com/acme/demo/issues/142 first', item())).toBe(true)
    expect(mentionsItem('port issue #142 to develop', item())).toBe(true)
    expect(mentionsItem('port ISSUE 142 to develop', item())).toBe(true)
    const pr = item({ kind: githubItemSchema.shape.kind.enum.pr, number: 77, url: 'https://github.com/acme/demo/pull/77' })
    expect(mentionsItem('rebase PR #77', pr)).toBe(true)
    expect(mentionsItem('rebase pull request 77', pr)).toBe(true)
  })

  it('a BARE #N is not enough — extractTaskRefs could only call it ambiguous', () => {
    expect(mentionsItem('port #142 to develop', item())).toBe(false)
  })

  it('the wrong kind does not count either', () => {
    // "PR 142" on an ISSUE would make task-refs record a prNumber, not an issueNumber.
    expect(mentionsItem('port PR 142 to develop', item())).toBe(false)
  })

  it('a longer number that merely starts with N does not count', () => {
    expect(mentionsItem('port issue #1420 to develop', item())).toBe(false)
    expect(mentionsItem('port issue #14 to develop', item())).toBe(false)
  })

  it('the exact prompt from the bug report mentions nothing', () => {
    expect(mentionsItem('Port this one to develop and close original PR', item())).toBe(false)
  })
})

describe('applyItemTokens', () => {
  it('substitutes {{number}}, {{title}} and {{url}}, case- and space-insensitively', () => {
    expect(applyItemTokens('rebase {{number}} onto develop', item())).toBe(
      'rebase #142 onto develop',
    )
    expect(applyItemTokens('{{ TITLE }} / {{url}}', item())).toBe(
      'Login form drops session on refresh / https://github.com/acme/demo/issues/142',
    )
  })

  it('leaves text with no tokens alone', () => {
    expect(applyItemTokens('nothing to see', item())).toBe('nothing to see')
  })

  it('a `$` in the title is literal, not a replacement pattern', () => {
    // `$&`, `$$`, `` $` ``, `$'` and `$1` are special in a replacement STRING. An issue title is
    // arbitrary user text, so substitution must go through a replacer function.
    const dollars = item({ title: "Cost $$ doubled, $& broke, $1 off, $` and $'" })
    expect(applyItemTokens('{{title}}', dollars)).toBe(dollars.title)
  })
})

describe('composeGithubTask', () => {
  it.each(['', '  \n '])('a blank prompt gives the reference alone: %j', (prompt) => {
    expect(composeGithubTask(item(), prompt)).toBe(githubTaskRef(item()))
  })

  it('prepends the ref block when the prompt does not carry the reference', () => {
    expect(composeGithubTask(item(), 'Port this one to develop and close original PR')).toBe(
      'Fix GitHub issue #142: Login form drops session on refresh\n\n' +
        'https://github.com/acme/demo/issues/142\n\n' +
        'Port this one to develop and close original PR',
    )
  })

  it('does NOT duplicate the ref when the prompt already carries it — e.g. the pre-filled box', () => {
    const base = githubTaskRef(item())
    expect(composeGithubTask(item(), base)).toBe(base)
    expect(composeGithubTask(item(), `${base}\n\nAlso add tests.`)).toBe(
      `${base}\n\nAlso add tests.`,
    )
  })

  it('a token-substituted BARE #N still gets the ref block — it is not a durable reference', () => {
    expect(composeGithubTask(item(), 'rebase {{number}} onto develop')).toBe(
      `${githubTaskRef(item())}\n\nrebase #142 onto develop`,
    )
  })

  it('a token inside the ITEM TITLE is never rewritten inside our own ref block', () => {
    const tokenTitle = item({ title: 'Support {{url}} in prompt templates' })
    const base = githubTaskRef(tokenTitle)
    expect(composeGithubTask(tokenTitle, `${base}\n\nUse {{url}} please.`)).toBe(
      `${base}\n\nUse ${tokenTitle.url} please.`,
    )
  })

  it('puts the user instruction LAST, after the context', () => {
    const task = composeGithubTask(item(), 'Only triage.')
    expect(task.indexOf('#142')).toBeLessThan(task.indexOf('Only triage.'))
  })
})

// The regex contract from the issue's follow-up comment: `src/runs/task-refs.ts` recovers a run's
// PR/issue attribution by scanning the task TEXT — there is no structured field to fall back on.
// Pinning it here means a future change to the composition order or separator cannot silently
// cost every custom-prompt run its chip and its `#N` title prefix.
describe('extractTaskRefs over a composed text', () => {
  it('a custom prompt still yields the issue number', () => {
    const task = composeGithubTask(item(), 'Port this one to develop and close original PR')
    expect(extractTaskRefs(task).issueNumber).toBe(142)
  })

  it('a custom prompt still yields the PR number', () => {
    const pr = item({ kind: githubItemSchema.shape.kind.enum.pr, number: 77, url: 'https://github.com/acme/demo/pull/77' })
    const task = composeGithubTask(pr, 'Port this one to develop and close original PR')
    expect(extractTaskRefs(task).prNumber).toBe(77)
  })

  it('the pre-filled box text alone is enough', () => {
    expect(extractTaskRefs(githubTaskRef(item())).issueNumber).toBe(142)
  })

  it('a prompt keeping only a bare #N still recovers the KIND, not just an ambiguous number', () => {
    // The regression F2 guards: `mentionsItem` must not accept a bare `#142` as a durable
    // reference, because `extractTaskRefs` can only call it `ambiguousNumber` — no chip, no
    // `#N` title prefix. Trimming the pre-filled box to this is an ordinary edit.
    const task = composeGithubTask(item(), 'port #142 to develop')
    expect(extractTaskRefs(task).issueNumber).toBe(142)
    expect(extractTaskRefs(task).ambiguousNumber).toBeUndefined()
  })
})
