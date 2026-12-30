import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'

import type { PendingPlan } from './new-task-plan'
import { PlanReview } from './plan-review'

afterEach(cleanup)

const plan: PendingPlan = {
  task: 'Review provider gating',
  steps: [{ id: 'task', name: 'Do the task', prompt: '{{task}}' }],
  rationale: '',
  fallback: false,
  images: [],
}

describe('PlanReview provider availability', () => {
  it('disables Start and exposes accessible setup guidance when starting is unavailable', () => {
    render(
      <QueryClientProvider client={createQueryClient()}>
        <PlanReview
          plan={plan}
          starting={false}
          startAvailable={false}
          startUnavailableReason="Connect an agent provider before starting this plan."
          startUnavailableAction={<a href="/settings/agent-defaults#providers">Configure providers</a>}
          onStepsChange={vi.fn()}
          onStart={vi.fn()}
          onDiscard={vi.fn()}
        />
      </QueryClientProvider>,
    )

    const start = screen.getByRole<HTMLButtonElement>('button', { name: 'Start' })
    expect(start.disabled).toBe(true)
    expect(start.getAttribute('aria-describedby')).toBe('plan-start-guidance')
    expect(screen.getByText('Connect an agent provider before starting this plan.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Configure providers' }).getAttribute('href')).toBe(
      '/settings/agent-defaults#providers',
    )
  })
})

describe('PlanReview while the plan is locked', () => {
  const steps = ['one', 'two'].map(id => ({ id, name: id, prompt: '{{task}}' }))
  const calls = { onStepsChange: vi.fn(), onStart: vi.fn(), onDiscard: vi.fn() }
  const client = createQueryClient()
  const review = (lockedReason?: string) => (
    <QueryClientProvider client={client}>
      <PlanReview plan={{ ...plan, steps }} starting={false} lockedReason={lockedReason} startAvailable {...calls} />
    </QueryClientProvider>
  )
  const named = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })
  const cards = () => document.querySelectorAll('[data-slot="plan-step"]')

  it('refuses a drop in progress, Escape and each control with the reason, and allows them again later', () => {
    const { rerender } = render(review())
    fireEvent.dragStart(cards()[0]!)
    named('Discard').focus()
    rerender(review('Reading the list.'))

    fireEvent.drop(cards()[1]!)
    const section = document.querySelector<HTMLElement>('[data-slot="plan-review"]')!
    expect(document.activeElement).toBe(section)
    fireEvent.keyDown(section, { key: 'Escape' })
    for (const name of ['Discard', 'Discard the plan', 'Move step 2 up', 'Move step 1 down', 'Remove step 1', 'Start']) {
      expect(named(name).disabled, name).toBe(true)
    }
    expect(cards()[0]!.getAttribute('draggable')).toBe('false')
    expect(screen.getByRole('status').textContent).toBe('Reading the list.')
    for (const call of Object.values(calls)) expect(call).not.toHaveBeenCalled()

    rerender(review())
    expect(screen.queryByText('Reading the list.')).toBeNull()
    fireEvent.click(named('Move step 1 down'))
    expect(calls.onStepsChange).toHaveBeenCalledWith([steps[1], steps[0]])
    fireEvent.click(named('Start'))
    expect(calls.onStart).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(section, { key: 'Escape' })
    expect(calls.onDiscard).toHaveBeenCalledTimes(1)
  })
})
