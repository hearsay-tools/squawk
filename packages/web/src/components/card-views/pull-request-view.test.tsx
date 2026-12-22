// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiRun, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import type { PullRequestBrief, PullRequestCardViewProps } from '@open-mercato/cezar-api-client/contract/cards'
import type { GithubPrFacts, GithubPrFactsResponse } from '@open-mercato/cezar-api-client/contract/github'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { createQueryClient } from '@/api/query-client'
import { SupervisorCardStack } from '@/components/supervisor-card-stack'
import { resetCardDockMemoryForTests } from '@/lib/card-dock-state'
import { firstActionControl } from '@/routes/task-thread/action-view'
import { installApiRoutes, jsonResponse, type InstalledApiRoutes } from '@/test/fetch-routes'
import { seedRunners } from '@/test/runners.testkit'
import { pullRequestView } from './pull-request-view'
import type { CardViewHost } from './types'

/** The merge card: brief, live facts, attachments, folded context (spec 2026-12-22-decision-cards §1). */

const RUN = '00000000-0000-4000-8000-0000000000a1'
const CARD = '00000000-0000-4000-8000-0000000000c1'
const CARD_OPEN: SupervisorCard['phase'] = 'open'
const CARD_SUBMITTED: SupervisorCard['phase'] = 'submitted'
const HEAD = 'a'.repeat(40)
const NEWER = 'b'.repeat(40)
const PR = { owner: 'acme', repo: 'app', number: 12 }
const PR_URL = 'https://github.com/acme/app/pull/12'
const CONTEXT = 'The long story of this change.'

const brief: PullRequestBrief = {
  summary: 'Adds a filter to the task list.',
  decide: ['The filter is on by default. Keep it on?'],
  verified: [{ how: 'Checked in a browser at 360 px', href: 'https://ci.example.com/run/1' }, { how: 'Unit tests' }],
  risk: { level: 'medium', why: 'Changes the list query.' },
  breaking: 'Removes the old filter flag.',
  findings: ['The empty state has no icon.'],
  followUps: ['Saved filters.'],
}
const facts: GithubPrFacts = {
  number: 12,
  head: { available: true, sha: HEAD },
  checks: {
    available: true, required: { passing: 11, failing: 1, pending: 0, skipped: 0 }, optional: { passing: 2, failing: 0, pending: 1, skipped: 3 },
    failing: [{ name: 'e2e (3)', required: true, url: 'https://ci.example.com/e2e' }],
  },
  size: { available: true, files: 48, additions: 1993, deletions: 140, areas: [{ path: 'packages/web', lines: 1200 }, { path: 'docs', lines: 33 }] },
  reviews: { available: true, approvedBy: ['ada'], changesRequestedBy: ['bo'] },
  threads: { available: true, total: 4, read: 4, unresolved: 1 },
}
const fieldsFor = (head: string): CardUiDescriptor['fields'] => [
  { id: 'requirePassingChecks', type: 'toggle', label: 'Require passing checks', defaultValue: true },
  { id: 'prUrl', type: 'text', label: 'PR URL', defaultValue: PR_URL, required: true, advanced: true },
  { id: 'expectedHeadRef', type: 'text', label: 'Expected branch', defaultValue: '', advanced: true },
  { id: 'expectedHeadSha', type: 'text', label: 'Expected head SHA', defaultValue: head, advanced: true },
]

let api: InstalledApiRoutes
let answer: GithubPrFactsResponse | Response

function draw(over: { brief?: PullRequestBrief | undefined; card?: Partial<SupervisorCard>; place?: 'session' | 'page' } = {}) {
  const props: PullRequestCardViewProps = { pr: PR, ...('brief' in over && !over.brief ? {} : { expectedHeadSha: HEAD, brief: over.brief ?? brief }) }
  const card: SupervisorCard = {
    id: CARD, kind: 'merge_pr', authority: 'operator', blocking: false, notify: 'while-open', phase: CARD_OPEN, title: 'Merge the filter',
    payload: { prUrl: PR_URL }, pr: PR, context: CONTEXT, attachments: [{ type: 'markdown', text: 'An attached note' }],
    createdAt: '2026-12-22T10:00:00.000Z', updatedAt: '2026-12-22T10:00:00.000Z', createdByRunId: RUN, ...over.card,
  }
  const run: ApiRun = {
    id: RUN, title: 'Task', task: 'Task', workflow: 'quick-task', runner: 'claude', status: RUN_STATUS.waiting,
    createdAt: '2026-12-22T10:00:00.000Z', tokensUsed: 0, archived: false, steps: [], cards: [card],
    cardUis: { [CARD]: { view: { id: 'pull-request', props }, submitLabel: 'Merge', advancedLabel: 'Merge target', fields: fieldsFor(props.expectedHeadSha ?? '') } },
  }
  const host: CardViewHost = over.place === 'page' ? { needsYou: { key: 'k', cardId: CARD, clear: () => {} } } : {}
  return render(
    <QueryClientProvider client={seedRunners(createQueryClient())}>
      <MemoryRouter><SupervisorCardStack run={run} projectId="acme" surface="thread" host={host} /></MemoryRouter>
    </QueryClientProvider>,
  )
}

const slot = (name: string) => document.querySelector<HTMLElement>(`[data-slot="${name}"]`)
const textOf = async (name: string) => {
  await waitFor(() => expect(slot(name)).not.toBeNull())
  return slot(name)!.textContent
}

const submitted = () => api.requests.find((request) => request.url.endsWith('/submit'))?.body

beforeEach(() => {
  answer = { available: true, facts }
  api = installApiRoutes([
    { method: 'POST', path: /\/submit$/, respond: () => jsonResponse({ submitted: true, card: { id: CARD, phase: CARD_SUBMITTED }, resumed: true }) },
    { path: /\/github\/prs\/\d+\/facts/, respond: () => (answer instanceof Response ? answer.clone() : jsonResponse(answer)) },
  ])
})
afterEach(() => { cleanup(); resetCardDockMemoryForTests(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('pull request card view', () => {
  it.each(['session', 'page'] as const)('draws the brief, the facts, the attachments, then the folded context (%s)', async (place) => {
    draw({ place })
    await waitFor(() => expect(slot('pr-checks')).not.toBeNull())
    const order = [...slot('pull-request-view')!.children].map((node) => node.getAttribute('data-slot'))
    expect(order).toEqual(['pr-brief', 'pr-facts', 'card-attachments', 'card-context', 'card-fields'])
    // Each part once: neither the dock nor the action view draws it again.
    expect(screen.getAllByText(CONTEXT)).toHaveLength(1)
    expect(screen.getAllByText('An attached note')).toHaveLength(1)
    const details = slot('card-context') as HTMLDetailsElement
    expect(details.open).toBe(false)
    expect(within(details).getByText('Details')).toBeTruthy()

    expect(slot('pr-brief-summary')!.textContent).toBe('Adds a filter to the task list.')
    expect(slot('pr-brief-decide')!.textContent).toContain('Keep it on?')
    expect(slot('pr-brief-verified')!.textContent).toContain('Unit tests')
    expect(screen.getByRole('link', { name: 'Checked in a browser at 360 px' }).getAttribute('href')).toBe('https://ci.example.com/run/1')
    expect(slot('pr-brief-risk')!.textContent).toBe('Medium · Changes the list query.')
    expect(slot('pr-brief-breaking')!.textContent).toBe('Removes the old filter flag.')
    expect(slot('pr-brief-findings')!.textContent).toBe('The empty state has no icon.')
    expect(slot('pr-brief-follow-ups')!.textContent).toBe('Saved filters.')

    expect(slot('pr-checks')!.textContent).toBe('Required1 failing11 passingOptional1 pending2 passing3 skippede2e (3)')
    expect(slot('pr-size')!.textContent).toBe('48 files+1,993 −140packages/web 1,200 · docs 33')
    expect(slot('pr-reviews')!.textContent).toBe('Changes requested by boApproved by ada')
    expect(slot('pr-threads')!.textContent).toBe('4 threads, 1 unresolved')
    expect(slot('pr-head')!.textContent).toBe('aaaaaaaathe head this card expects')
    expect(slot('pr-brief-older')).toBeNull()
  })

  it('says when there is nothing to decide', () => {
    draw({ brief: { summary: brief.summary, verified: brief.verified } })
    expect(slot('pr-brief-decide')!.textContent).toBe('Nothing to decide.')
    for (const absent of ['pr-brief-risk', 'pr-brief-breaking', 'pr-brief-findings', 'pr-brief-follow-ups']) expect(slot(absent)).toBeNull()
  })

  it('keeps HTML in agent text as text', () => {
    draw({ brief: { ...brief, summary: 'Adds <b>bold</b> <img src=x onerror=go()>' } })
    expect(slot('pr-brief-summary')!.textContent).toContain('<b>bold</b>')
    expect(slot('pr-brief-summary')!.querySelector('b, img')).toBeNull()
  })

  it.each(['decide', 'risk', 'breaking', 'findings', 'follow-ups'])('links addresses and owner/repo#N in the %s line, after a confirm', (name) => {
    const text = 'See acme/app#7 and https://ci.example.com/run/2 <b>now</b> ![shot](https://img.example.com/a.png)'
    draw({ brief: { ...brief, decide: [text], risk: { level: 'low', why: text }, breaking: text, findings: [text], followUps: [text] } })
    const line = within(slot(`pr-brief-${name}`)!)
    expect(line.getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
      ['acme/app#7', 'https://github.com/acme/app/issues/7'],
      ['https://ci.example.com/run/2', 'https://ci.example.com/run/2'],
    ])
    expect(slot(`pr-brief-${name}`)!.textContent).toContain('<b>now</b>')
    expect(slot(`pr-brief-${name}`)!.querySelector('b, img')).toBeNull()
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    fireEvent.click(line.getByRole('link', { name: 'acme/app#7' }))
    expect(open).not.toHaveBeenCalled()
    expect(slot('link-safety-url')!.textContent).toBe('https://github.com/acme/app/issues/7')
    fireEvent.click(screen.getByRole('button', { name: 'Open link' }))
    expect(open).toHaveBeenCalledWith('https://github.com/acme/app/issues/7', '_blank', 'noreferrer')
  })

  it.each([
    ['a path', 'docs/acme/app#7'], ['an address', 'https://x.example.com/acme/app#7'], ['code', '`acme/app#7`'],
    ['a bare number', '#7'], ['a dot segment', '../app#7'], ['a script link', '[go](javascript:void)'],
  ])('makes no reference link from %s', (_name, text) => {
    draw({ brief: { ...brief, findings: [text] } })
    const links = within(slot('pr-brief-findings')!).queryAllByRole('link').map((link) => link.getAttribute('href'))
    expect(links).toEqual(text.startsWith('https:') ? [text] : [])
  })

  it.each([
    ['checks', 'Checks'], ['size', 'Size'], ['reviews', 'Reviews'], ['threads', 'Threads'], ['head', 'Head'],
  ] as const)('shows only %s as unavailable when only that read failed, and still merges', async (fact, label) => {
    answer = { available: true, facts: { ...facts, [fact]: { available: false, reason: 'HTTP 502' } } }
    draw()
    expect(await textOf(`pr-${fact}`)).toBe(`${label} unavailable`)
    for (const other of ['checks', 'size', 'reviews', 'threads', 'head'].filter((name) => name !== fact)) {
      expect(slot(`pr-${other}`)!.textContent).not.toContain('unavailable')
    }
    fireEvent.click(screen.getByRole('button', { name: /Merge: / }))
    await waitFor(() => expect(api.requests.some((request) => request.url.includes('/submit'))).toBe(true))
  })

  it.each([
    ['a refusal', { available: false, reason: 'GitHub rate limit' } as const, 'GitHub rate limit'],
    ['a server error', new Response('{}', { status: 500 }), 'did not answer'],
  ])('keeps the brief and the buttons after %s, and reads again on request', async (_name, failed, reason) => {
    answer = failed
    draw()
    expect(await textOf('pr-facts-unavailable')).toContain(reason)
    expect(slot('pr-brief')).not.toBeNull()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Merge: / }).disabled).toBe(false)
    answer = { available: true, facts }
    fireEvent.click(screen.getByRole('button', { name: 'Read again' }))
    expect(await textOf('pr-size')).toContain('48 files')
    expect(api.requests.at(-1)!.url).toContain('refresh=1')
  })

  it('names the limits of a large pull request', async () => {
    answer = { available: true, facts: {
      ...facts,
      size: { available: true, files: 812, additions: 9000, deletions: 0, areas: [{ path: 'src/a', lines: 500 }], areasFromFirst: 300 },
      threads: { available: true, total: 412, read: 300, unresolved: 6 },
    } }
    draw()
    expect(await textOf('pr-size')).toBe('812 files+9,000src/a 500 (from the first 300 files)')
    expect(slot('pr-threads')!.textContent).toBe('300+ threads, 6 unresolved in the first 300')
  })

  it('leaves out the facts that a forge cannot read', async () => {
    answer = { available: true, facts: { number: 12, head: facts.head, checks: facts.checks } }
    draw()
    await waitFor(() => expect(slot('pr-checks')).not.toBeNull())
    for (const absent of ['pr-size', 'pr-reviews', 'pr-threads']) expect(slot(absent)).toBeNull()
  })

  it('says that the brief was written for an older head', async () => {
    answer = { available: true, facts: { ...facts, head: { available: true, sha: NEWER } } }
    draw()
    expect(await textOf('pr-brief-older')).toBe('This brief was written for an older head, aaaaaaaa. The pull request is now at bbbbbbbb.')
    expect(slot('pr-brief')).not.toBeNull()
    expect(slot('pr-head')!.textContent).toContain('not the head this card expects')
  })

  it.each([
    ['PR URL', 'https://github.com/acme/app/pull/13'],
    ['Expected branch', 'feature/other'],
    ['Expected head SHA', NEWER],
  ])('hides the brief when the operator changes %s, and shows it again', async (label, value) => {
    draw()
    const input = screen.getByLabelText<HTMLInputElement>(new RegExp(label))
    const before = input.value
    fireEvent.change(input, { target: { value } })
    expect(slot('pr-brief')).toBeNull()
    expect(slot('pr-brief-hidden')).not.toBeNull()
    fireEvent.change(input, { target: { value: before } })
    expect(slot('pr-brief')).not.toBeNull()
  })

  it('reads the facts of the pull request the operator chose, and none of another repository', async () => {
    draw()
    await waitFor(() => expect(slot('pr-checks')).not.toBeNull())
    const input = screen.getByLabelText<HTMLInputElement>(/PR URL/)
    fireEvent.change(input, { target: { value: 'https://github.com/acme/app/pull/13' } })
    await waitFor(() => expect(api.requests.some((request) => request.url.includes('/p/acme/github/prs/13/facts'))).toBe(true))
    fireEvent.change(input, { target: { value: 'https://github.com/acme/other/pull/12' } })
    expect(slot('pr-facts-unavailable')!.textContent).toContain('another repository')
    fireEvent.change(input, { target: { value: 'nonsense' } })
    expect(slot('pr-facts-unavailable')!.textContent).toContain('names no pull request')
  })

  // The server's rule (`resolveExpectedHeadSha`): the submitted SHA, else the card's own while the pull request is the same.
  const OTHER_PR = 'https://github.com/acme/app/pull/13'
  const EXPECTED = 'the head this card expects'
  const NOT_EXPECTED = 'not the head this card expects'
  it.each<{ name: string; saved?: true; edits: Record<string, string>; live: string; says: string; submits: string; brief?: 'shown' | 'hidden' }>([
    { name: 'the untouched card', edits: {}, live: HEAD, says: EXPECTED, submits: HEAD, brief: 'shown' },
    { name: 'another PR, SHA untouched', edits: { 'PR URL': OTHER_PR }, live: NEWER, says: NOT_EXPECTED, submits: HEAD, brief: 'hidden' },
    { name: 'another PR and its SHA', edits: { 'PR URL': OTHER_PR, 'Expected head SHA': NEWER }, live: NEWER, says: EXPECTED, submits: NEWER, brief: 'hidden' },
    { name: 'the same PR, another SHA', edits: { 'Expected head SHA': NEWER }, live: HEAD, says: NOT_EXPECTED, submits: NEWER, brief: 'hidden' },
    { name: 'the same PR, SHA cleared', edits: { 'Expected head SHA': '' }, live: NEWER, says: NOT_EXPECTED, submits: '', brief: 'shown' },
    { name: 'another branch, SHA cleared', edits: { 'Expected branch': 'feature/other', 'Expected head SHA': '' }, live: HEAD, says: EXPECTED, submits: '', brief: 'hidden' },
    { name: 'another PR, SHA cleared', edits: { 'PR URL': OTHER_PR, 'Expected head SHA': '' }, live: NEWER, says: '', submits: '', brief: 'hidden' },
    { name: 'a saved card without a head', saved: true, edits: {}, live: NEWER, says: '', submits: '' },
    { name: 'a saved card without a head, another PR', saved: true, edits: { 'PR URL': OTHER_PR }, live: NEWER, says: '', submits: '' },
  ])('says about the head what the merge will require: $name', async ({ saved, edits, live, says, submits, brief: shown }) => {
    answer = { available: true, facts: { ...facts, head: { available: true, sha: live } } }
    draw(saved ? { brief: undefined } : {})
    for (const [label, value] of Object.entries(edits)) fireEvent.change(screen.getByLabelText(new RegExp(label)), { target: { value } })
    expect(await textOf('pr-head')).toBe(`${live.slice(0, 8)}${says}`)
    expect(slot('pr-brief') !== null).toBe(shown === 'shown')
    expect(slot('pr-brief-hidden') !== null).toBe(shown === 'hidden')
    fireEvent.click(screen.getByRole('button', { name: /Merge: / }))
    await waitFor(() => expect(submitted()).toMatchObject({ values: { expectedHeadSha: submits, prUrl: edits['PR URL'] ?? PR_URL } }))
  })

  it('opens and merges a saved card without a brief', async () => {
    draw({ brief: undefined })
    await waitFor(() => expect(slot('pr-checks')).not.toBeNull())
    expect(slot('pr-brief')).toBeNull()
    expect(slot('pr-head')!.textContent).toBe('aaaaaaaa')
    fireEvent.click(screen.getByRole('button', { name: /Merge: / }))
    await waitFor(() => expect(api.requests.some((request) => request.url.includes('/submit'))).toBe(true))
  })

  it('draws the context once and keeps the buttons when the view fails', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(pullRequestView.propsSchema, 'safeParse').mockReturnValue({ success: true, data: {} as never })
    draw({ place: 'page' })
    expect(slot('pull-request-view')).toBeNull()
    expect(screen.getAllByText(CONTEXT)).toHaveLength(1)
    expect(screen.getAllByText('An attached note')).toHaveLength(1)
    expect(screen.getByRole('button', { name: /Merge: / })).toBeTruthy()
  })

  it('takes "Go to the answer" to the merge options, not to a link of the brief or the facts', async () => {
    const { container } = draw({ place: 'page' })
    await waitFor(() => expect(slot('pr-checks')).not.toBeNull())
    expect(firstActionControl(container)?.closest('[data-slot="card-fields"]')).not.toBeNull()
  })
})
