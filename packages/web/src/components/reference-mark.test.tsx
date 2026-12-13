import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import type { ReferenceStatus } from '@open-mercato/cezar-api-client'

import { REFERENCE_STATUS } from '@/lib/reference-status'
import { ReferenceMark, type ReferenceKind } from './reference-mark'

afterEach(cleanup)

const icon = (kind: ReferenceKind, status?: ReferenceStatus) => {
  const { container } = render(<ReferenceMark kind={kind} status={status} />)
  const name = container.querySelector('[data-slot="reference-mark"]')?.getAttribute('data-design-icon')
  cleanup()
  return name
}

const PR_STATUSES = ['draft', 'review-required', 'changes-requested', 'checks-pending', 'checks-failing', 'ready', 'merged', 'closed'] as const
const ISSUE_STATUSES = ['open', 'completed', 'not-planned'] as const

describe('ReferenceMark', () => {
  it('covers every status the cockpit knows', () => {
    expect([...PR_STATUSES, ...ISSUE_STATUSES].sort()).toEqual(Object.keys(REFERENCE_STATUS).sort())
  })

  it('draws a pull request as a branch shape in every state', () => {
    expect(Object.fromEntries(PR_STATUSES.map((status) => [status, icon('PR', status)]))).toEqual({
      draft: 'git-pull-request-draft',
      'review-required': 'git-pull-request',
      'changes-requested': 'git-pull-request',
      'checks-pending': 'git-pull-request',
      'checks-failing': 'git-pull-request',
      ready: 'git-pull-request',
      merged: 'git-merge',
      closed: 'git-pull-request-closed',
    })
  })

  it('draws an issue as a circle in every state', () => {
    expect(Object.fromEntries(ISSUE_STATUSES.map((status) => [status, icon('Issue', status)]))).toEqual({
      open: 'circle-dot',
      completed: 'circle-check',
      'not-planned': 'circle-slash',
    })
  })

  it('draws the kind alone when no status is known', () => {
    expect(icon('PR')).toBe('git-pull-request')
    expect(icon('Issue')).toBe('circle-dot')
  })
})

describe('the problem badge', () => {
  const problem = (status?: ReferenceStatus, conflicting = false) => {
    const { container } = render(<ReferenceMark kind="PR" status={status} conflicting={conflicting} />)
    const name = container.querySelector('[data-slot="reference-problem"]')?.getAttribute('data-design-icon') ?? null
    cleanup()
    return name
  }

  it('exists only for a state that needs work', () => {
    const withProblem = [...PR_STATUSES, ...ISSUE_STATUSES].filter((status) => problem(status) !== null)
    expect(withProblem).toEqual(['changes-requested', 'checks-failing'])
    // A conflict wins over the status it sits beside.
    expect(problem('ready', true)).toBe('triangle-alert')
    expect(problem('checks-failing', true)).toBe('triangle-alert')
    expect(problem()).toBeNull()
  })

  it('sits inside the mark box, so the reference keeps its width (hearsay-tools/squawk#5065)', () => {
    const { container } = render(<ReferenceMark kind="PR" status="checks-failing" className="mr-1" />)
    const frame = container.firstElementChild
    // One box of the mark's own size; the badge is positioned inside it and adds no flow width.
    expect(frame?.getAttribute('data-slot')).toBe('reference-mark-frame')
    expect(frame?.getAttribute('class')).toContain('size-[1.1em]')
    expect(frame?.getAttribute('class')).toContain('mr-1')
    expect(frame?.querySelector('[data-slot="reference-problem"]')?.getAttribute('class')).toContain('absolute')
    expect(frame?.querySelector('[data-slot="reference-mark"]')?.getAttribute('class')).not.toContain('mr-1')
  })
})
