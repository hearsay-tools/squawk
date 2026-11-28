import { PLAN_STATUSES } from '@open-mercato/cezar-api-client/protocol/ui-events'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import type { PlanEntry } from '@open-mercato/cezar-api-client'

import thinkingEditWriteTodo from '../../../../cezar/src/runners/claude/__fixtures__/thinking-edit-write-todo.expected.json'
import { PlanList, planCounts } from './plan-dock'

const PLAN_STATUS = Object.fromEntries(PLAN_STATUSES.map(status => [status, status])) as { [Status in (typeof PLAN_STATUSES)[number]]: Status }

afterEach(cleanup)

/** The golden claude `plan.updated` snapshot (thinking-edit-write-todo) — the exact entry
 *  shapes the R2 mapper is pinned to: completed / in_progress / pending, each with an
 *  `activeForm`. Never hand-invented. */
const GOLDEN: PlanEntry[] = (thinkingEditWriteTodo as Array<{ type: string; entries?: PlanEntry[] }>).find(
  (event) => event.type === 'plan.updated',
)!.entries!

describe('planCounts — the odometer math', () => {
  it('counts completed over total (the golden snapshot is 1/3)', () => {
    expect(planCounts(GOLDEN)).toEqual({ done: 1, total: 3 })
  })

  // opencode's `cancelled` — work dropped on purpose. Counting it would strand the
  // odometer below N/N for the rest of the run.
  it('leaves cancelled entries out of the denominator, so a plan can still read done', () => {
    expect(
      planCounts([
        { content: 'a', status: 'completed' },
        { content: 'b', status: 'completed' },
        { content: 'c', status: PLAN_STATUS.cancelled },
      ]),
    ).toEqual({ done: 2, total: 2 })
  })

  it('an all-cancelled plan is 0/0, not a division by the dropped work', () => {
    expect(planCounts([{ content: 'a', status: PLAN_STATUS.cancelled }])).toEqual({ done: 0, total: 0 })
  })
})

describe('PlanList', () => {
  it('renders nothing for an emptied plan (full replacement can clear it)', () => {
    render(<PlanList entries={[]} />)
    expect(document.querySelector('[data-slot="plan-list"]')).toBeNull()
  })

  it('renders the three row states of the golden snapshot', () => {
    render(<PlanList entries={GOLDEN} />)
    const rows = [...document.querySelectorAll('[data-slot="plan-item"]')]
    expect(rows.map((row) => row.getAttribute('data-status'))).toEqual(['completed', 'in_progress', 'pending'])
    expect(rows.map((row) => row.textContent)).toEqual([
      'Patch middleware redirect',
      'Run testsin progress', // content + the "in progress" tag
      'Update changelog',
    ])
    expect(rows[1]!.querySelector('[data-slot="plan-tag"]')?.textContent).toBe('in progress')
    expect(rows[2]!.querySelector('[data-slot="plan-tag"]')).toBeNull()
  })

  // Regression: an opencode `cancelled` todo used to be dropped by the mapper and
  // never reached the dock at all. It must render, out of the score.
  it('renders a cancelled row and keeps it out of the odometer', () => {
    render(
      <PlanList
        entries={[
          { content: 'Ship the fix', status: 'completed' },
          { content: 'Rework the parser', status: PLAN_STATUS.cancelled },
        ]}
      />,
    )
    const rows = [...document.querySelectorAll('[data-slot="plan-item"]')]
    expect(rows.map((row) => row.getAttribute('data-status'))).toEqual(['completed', 'cancelled'])
    expect(rows.map((row) => row.textContent)).toEqual(['Ship the fix', 'Rework the parser'])
    expect(rows[1]!.querySelector('[data-slot="plan-tag"]')).toBeNull()
  })
})

describe('PlanList — wrapped rows on a phone (hearsay-tools/squawk#4383)', () => {
  const LONG = 'Wrap the mobile plan step descriptions so the full action text stays readable on a 360px phone screen'

  it('never truncates or clips an action: the text wraps and breaks long words', () => {
    render(<PlanList entries={[{ content: LONG, status: PLAN_STATUS.pending }]} />)
    const row = document.querySelector('[data-slot="plan-item"]')!
    const text = row.querySelector('[data-slot="plan-text"]')!
    expect(text.textContent).toBe(LONG)
    expect(text.className).toContain('break-words')
    expect(text.className).not.toMatch(/truncate|text-ellipsis|whitespace-nowrap|line-clamp|overflow-hidden/)
    expect(row.className).toContain('flex-wrap')
    expect(row.className).toContain('min-w-0')
    expect(row.className).not.toContain('truncate')
  })

  it('keeps the in-progress tag in the wrapping row, unshrunk, with its muted contrast tokens', () => {
    render(<PlanList entries={[{ content: LONG, status: PLAN_STATUS.in_progress }]} />)
    const row = document.querySelector('[data-slot="plan-item"]')!
    const tag = row.querySelector('[data-slot="plan-tag"]')!
    expect(tag.textContent).toBe('in progress')
    expect(tag.className).toContain('shrink-0')
    expect(tag.className).toContain('ml-auto')
    // Theme tokens, not fixed colours: the same classes read in the dark and the light theme.
    expect(tag.className).toContain('bg-muted')
    expect(tag.className).toContain('text-muted-foreground')
    expect(row.querySelector('[data-slot="plan-text"]')!.textContent).toBe(LONG)
  })

  it.each(['dark', 'light'])('keeps every status glyph and ink token in the %s theme', (theme) => {
    document.documentElement.className = theme
    try {
      render(<PlanList entries={Object.values(PLAN_STATUS).map((status) => ({ content: `${status} ${LONG}`, status }))} />)
      const rows = [...document.querySelectorAll('[data-slot="plan-item"]')]
      expect(rows).toHaveLength(Object.values(PLAN_STATUS).length)
      for (const row of rows) {
        // The decorative glyph stays hidden from assistive tech; the text is the accessible name.
        expect(row.querySelector('svg')!.getAttribute('aria-hidden')).toBe('true')
        expect(row.querySelector('[data-slot="plan-text"]')!.textContent).toContain(LONG)
      }
      const byStatus = (status: string) => rows.find((row) => row.getAttribute('data-status') === status)!
      expect(byStatus('completed').className).toContain('text-soft-foreground')
      expect(byStatus('completed').className).toContain('line-through')
      expect(byStatus('pending').className).toContain('text-muted-foreground')
      expect(byStatus('cancelled').className).toContain('text-disabled-foreground')
    } finally {
      document.documentElement.className = ''
    }
  })
})
