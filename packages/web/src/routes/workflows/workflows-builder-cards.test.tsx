import type { RunnerSkill as Skill } from '@open-mercato/cezar-api-client/contract/runner-skills'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { WorkflowStepDef } from '@open-mercato/cezar-api-client'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { StepCardBody, WbDragPreview } from './workflows-builder-sections'

const skills: Skill[] = [
  { id: 'other', name: 'other', description: 'Other skill', path: '.ai/skills/other.md', scope: 'repo' },
  { id: 'check', name: 'check', description: 'Check the result', path: '.ai/skills/check.md', scope: 'repo' },
]

afterEach(cleanup)

describe('workflow step summaries', () => {
  it.each([
    { step: { id: 's', name: 'Named', skill: 'check', prompt: '  Specific instructions  ' }, title: 'Named', summary: 'Specific instructions', kind: 'Skill step' },
    { step: { id: 's', skill: 'check', prompt: '  {{task}}  ' }, title: 'check', summary: 'Check the result', kind: 'Skill step' },
    { step: { id: 's', skill: 'check' }, title: 'check', summary: 'Check the result', kind: 'Skill step' },
    { step: { id: 'raw', prompt: 'Plain instructions' }, title: 'raw', summary: 'Plain instructions', kind: 'Prompt step' },
    { step: { id: 'cmd', command: 'npm test' }, title: 'cmd', summary: '$ npm test', kind: 'Command step' },
    { step: { id: 'cmd', command: 'npm test', onFail: { retry: 'fix', max: 4 } }, title: 'cmd', summary: '$ npm test', kind: 'Command step' },
  ])('shows the title and summary for $title / $summary', ({ step, title, summary, kind }) => {
    render(<StepCardBody step={step} index={1} skills={skills} />)
    expect(screen.getByText(title)).toBeTruthy()
    expect(screen.getByText(summary)).toBeTruthy()
    expect(screen.getByText(kind)).toBeTruthy()
    const grip = screen.getByRole('button', { name: `Reorder step 2: ${title}` })
    expect(grip.textContent).toBe('02')
    expect(screen.queryByText('unknown')).toBeNull()
  })

  it('marks an unlisted skill and explains the step-open check', () => {
    render(<StepCardBody step={{ id: 's', skill: 'missing' }} index={0} skills={skills} />)
    expect(screen.getByText('missing')).toBeTruthy()
    expect(screen.getByText('unknown')).toBeTruthy()
    expect(screen.getByText(/Step open will check the skill id/)).toBeTruthy()
  })

  it('leaves an empty prompt step without a summary or unknown badge', () => {
    const { container } = render(<StepCardBody step={{ id: 'empty' }} index={0} skills={skills} />)
    expect(container.querySelector('[data-slot="wb-step-summary"]')).toBeNull()
    expect(screen.queryByText('unknown')).toBeNull()
    expect(screen.getByText('Prompt step')).toBeTruthy()
  })

  it('forwards accessible grip properties and move actions', () => {
    const onMoveUp = vi.fn()
    const onMoveDown = vi.fn()
    const { rerender } = render(<StepCardBody step={{ id: 's' }} index={1} skills={[]} onMoveUp={onMoveUp} onMoveDown={onMoveDown} gripProps={{ 'aria-describedby': 'drag-help' }} />)
    expect(screen.getByRole('button', { name: 'Reorder step 2: s' }).getAttribute('aria-describedby')).toBe('drag-help')
    fireEvent.click(screen.getByRole('button', { name: 'Move step 2 up' }))
    fireEvent.click(screen.getByRole('button', { name: 'Move step 2 down' }))
    expect(onMoveUp).toHaveBeenCalledOnce()
    expect(onMoveDown).toHaveBeenCalledOnce()
    rerender(<StepCardBody step={{ id: 's' }} index={1} skills={[]} />)
    expect((screen.getByRole('button', { name: 'Move step 2 up' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Move step 2 down' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Step 2 actions: s' })).toBeNull()
  })

  // hearsay-tools/squawk#5131: Edit and both moves share one row on a phone; the moves are icon
  // buttons with full accessible names, sized by `icon-sm` (44px under `touch:`).
  it('puts Edit and the icon move buttons on one action row', () => {
    render(<StepCardBody step={{ id: 's', prompt: 'Plan it' }} index={0} skills={[]} onTextChange={vi.fn()} onMoveDown={vi.fn()} />)
    const row = document.querySelector('[data-slot="wb-step-actions"]') as HTMLElement
    expect(row.querySelector('[data-slot="wb-step-edit"]')?.textContent).toBe('Edit prompt')
    for (const name of ['Move step 1 up', 'Move step 1 down']) {
      const button = within(row).getByRole('button', { name })
      expect(button.textContent).toBe('')
      expect(button.className).toContain('touch:size-tap')
    }
  })
})

describe('workflow retry cues', () => {
  const check: WorkflowStepDef = { id: 'tests', command: 'npm test', onFail: { retry: 'fix', max: 4 } }
  const cue = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-slot="wb-step-retry"]')

  it.each([
    { link: { kind: 'ok', target: 'fix', targetIndex: 0, max: 4 }, text: 'Retry from 01 · up to ×4' },
    { link: { kind: 'missing', target: 'fix', max: 4 }, text: 'Retry target “fix” is missing' },
    { link: { kind: 'not-earlier', target: 'fix', max: 4 }, text: 'Retry target “fix” must come before this step' },
  ] as const)('shows the $link.kind link as one cue', ({ link, text }) => {
    const { container } = render(<StepCardBody step={check} index={2} skills={[]} retry={{ link, sources: [] }} />)
    expect(cue(container)?.textContent).toBe(text)
    expect(cue(container)?.dataset.state).toBe(link.kind)
    expect(container.querySelector('[data-slot="wb-step-retry-target"]')).toBeNull()
  })

  it('marks a target with every step that retries from it', () => {
    const { container } = render(<StepCardBody step={{ id: 'fix', prompt: 'Fix' }} index={0} skills={[]} retry={{ sources: [2, 4] }} />)
    expect(container.querySelector('[data-slot="wb-step-retry-target"]')?.textContent).toBe('Retry target of 03, 05')
    expect(cue(container)).toBeNull()
  })

  it('shows no cue without retry data', () => {
    const { container } = render(<StepCardBody step={check} index={2} skills={[]} retry={{ sources: [] }} />)
    expect(cue(container)).toBeNull()
    expect(container.querySelector('[data-slot="wb-step-retry-target"]')).toBeNull()
  })
})

describe('workflow drag preview', () => {
  const steps: WorkflowStepDef[] = [{ id: 'first', prompt: 'First prompt' }, { id: 'second', prompt: 'Second prompt' }]

  it('shows nothing when there is no active drag', () => {
    const { container } = render(<WbDragPreview dragging={null} steps={steps} skills={skills} />)
    expect(container.textContent).toBe('')
  })

  it('shows the skill being copied from the palette', () => {
    render(<WbDragPreview dragging={{ type: 'palette', skill: 'check' }} steps={steps} skills={skills} />)
    expect(screen.getByText('check')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('shows the dragged step at its canvas position without move controls', () => {
    render(<WbDragPreview dragging={{ type: 'step', step: steps[1]! }} steps={steps} skills={skills} />)
    expect(screen.getByText('Second prompt')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Reorder step 2: second' }).textContent).toBe('02')
    expect(screen.queryByRole('button', { name: /Move step/ })).toBeNull()
  })
})
