// real-clock: no clock-dependent assertions.
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { CardField } from '@open-mercato/cezar-api-client'
import { initialCardValues } from '@/lib/supervisor-cards'
import { chooseOption, selectedValue } from '@/test/option-select.testkit'
import { CardFieldsGrid } from './fields-view'

const SHA = 'abcdef0123456789abcdef0123456789abcdef01'
const PR_URL = 'https://github.com/open-mercato/cezar/pull/5381'

const METHOD: CardField = {
  id: 'method',
  type: 'single_select',
  label: 'Merge method',
  options: [
    { value: '__default__', label: 'Repository default' },
    { value: 'squash', label: 'Squash' },
    { value: 'rebase', label: 'Rebase' },
  ],
  defaultValue: '__default__',
}
const CHECKS: CardField = { id: 'checks', type: 'toggle', label: 'Require passing checks', description: 'Merge only when CI checks pass', defaultValue: true }
const READY: CardField = { id: 'ready', type: 'toggle', label: 'Mark draft ready', description: 'Promote a draft before the merge', defaultValue: true }
const TARGET: CardField = { id: 'prUrl', type: 'text', label: 'PR URL', defaultValue: PR_URL, required: true, advanced: true }
const BRANCH: CardField = { id: 'branch', type: 'text', label: 'Expected branch', defaultValue: 'feature/fold', advanced: true }
const HEAD: CardField = { id: 'head', type: 'text', label: 'Expected head SHA', defaultValue: SHA, advanced: true }
const MERGE_FIELDS: CardField[] = [METHOD, CHECKS, READY, TARGET, BRANCH, HEAD]

function Harness({ fields, advancedLabel }: { fields: readonly CardField[]; advancedLabel?: string }) {
  const [values, setValues] = useState<Record<string, unknown>>(() => initialCardValues(fields))
  return (
    <>
      <CardFieldsGrid
        fields={fields}
        advancedLabel={advancedLabel}
        values={values}
        disabled={false}
        projectId={undefined}
        onFieldChange={(id, next) => setValues((prev) => ({ ...prev, [id]: next }))}
        onEngineReady={() => {}}
      />
      <output data-testid="form">{JSON.stringify(values)}</output>
    </>
  )
}

const form = () => JSON.parse(screen.getByTestId('form').textContent!) as Record<string, unknown>
const options = (container: HTMLElement) => container.querySelector<HTMLDetailsElement>('[data-slot="card-options"]')
const cell = (container: HTMLElement, id: string) => container.querySelector(`[data-field-id="${id}"]`)!.parentElement!

afterEach(cleanup)

describe('CardFieldsGrid advanced fields', () => {
  it('draws the fields without advanced in order and folds the advanced ones into one closed disclosure after them', () => {
    const { container } = render(<Harness fields={MERGE_FIELDS} advancedLabel="Merge target" />)
    const grid = container.querySelector('[data-slot="card-fields"]')!
    const fold = options(container)!
    expect(fold.open).toBe(false)
    expect(grid.lastElementChild).toBe(fold)
    expect(container.querySelectorAll('[data-slot="card-options"]')).toHaveLength(1)
    expect(within(fold).getByText('Merge target')).toBeTruthy()
    expect([...fold.querySelectorAll('[data-field-id]')].map((el) => el.getAttribute('data-field-id'))).toEqual(['prUrl', 'branch', 'head'])
    expect([...grid.querySelectorAll('[data-field-id]')].map((el) => el.getAttribute('data-field-id'))).toEqual(['method', 'checks', 'ready', 'prUrl', 'branch', 'head'])
    expect(fold.contains(container.querySelector('[data-field-id="method"]'))).toBe(false)
    expect(fold.contains(container.querySelector('[data-field-id="checks"]'))).toBe(false)
  })

  it('says "More options" when the descriptor names no label and draws no fold without an advanced field', () => {
    const { container, rerender } = render(<Harness fields={[BRANCH]} />)
    expect(within(options(container)!).getByText('More options')).toBeTruthy()
    rerender(<Harness fields={[METHOD, CHECKS]} />)
    expect(options(container)).toBeNull()
  })

  it('summarizes the folded values on one line, shortens a PR URL and a git SHA by shape, and follows the form', () => {
    const { container } = render(<Harness fields={MERGE_FIELDS} advancedLabel="Merge target" />)
    const summary = () => container.querySelector('[data-slot="card-options-summary"]')!
    expect(summary().textContent).toBe(`open-mercato/cezar#5381 · feature/fold · ${SHA.slice(0, 8)}`)
    expect(summary().className).toContain('truncate')
    fireEvent.change(screen.getByLabelText('Expected branch'), { target: { value: '' } })
    expect(summary().textContent).toBe(`open-mercato/cezar#5381 · ${SHA.slice(0, 8)}`)
    fireEvent.change(screen.getByLabelText(/PR URL/), { target: { value: '' } })
    fireEvent.change(screen.getByLabelText('Expected head SHA'), { target: { value: '' } })
    expect(container.querySelector('[data-slot="card-options-summary"]')).toBeNull()
  })

  it('opens when a required advanced field is empty at the start and stays open while the operator fills it', () => {
    const empty: CardField = { ...TARGET, defaultValue: '' }
    const { container } = render(<Harness fields={[METHOD, empty, BRANCH]} advancedLabel="Merge target" />)
    expect(options(container)!.open).toBe(true)
    fireEvent.change(screen.getByLabelText(/PR URL/), { target: { value: PR_URL } })
    expect(options(container)!.open).toBe(true)
    expect(form().prUrl).toBe(PR_URL)
  })

  it('stays closed when the required advanced field holds a value or the empty one is optional', () => {
    const first = render(<Harness fields={[TARGET, BRANCH]} />)
    expect(options(first.container)!.open).toBe(false)
    first.unmount()
    const second = render(<Harness fields={[{ ...BRANCH, defaultValue: '' }]} />)
    expect(options(second.container)!.open).toBe(false)
  })

  it('reads the form values of a field inside the closed fold', () => {
    render(<Harness fields={MERGE_FIELDS} />)
    fireEvent.change(screen.getByLabelText('Expected branch'), { target: { value: 'release/1' } })
    expect(form().branch).toBe('release/1')
  })
})

describe('CardFieldsGrid toggles', () => {
  it('draws a run of toggles as one two-column list from sm, divided only below sm', () => {
    const { container } = render(<Harness fields={MERGE_FIELDS} />)
    const toggles = container.querySelectorAll('[data-slot="card-toggles"]')
    expect(toggles).toHaveLength(1)
    const list = toggles[0]!
    expect(list.querySelectorAll('[role="switch"]')).toHaveLength(2)
    for (const name of ['grid', 'grid-cols-1', 'sm:grid-cols-2', 'sm:col-span-2', 'divide-y', 'sm:divide-y-0']) expect(list.classList.contains(name)).toBe(true)
    expect(screen.getByText('Merge only when CI checks pass')).toBeTruthy()
  })
})

describe('CardFieldsGrid choices', () => {
  it('draws a plain single_select as the shared select with its label above, in one grid column', async () => {
    const { container } = render(<Harness fields={[METHOD]} />)
    const trigger = screen.getByLabelText('Merge method')
    expect(trigger.getAttribute('role')).toBe('combobox')
    expect(trigger.getAttribute('data-field-control')).toBe('select')
    expect(trigger.className).toContain('w-full')
    expect(trigger.textContent).toContain('Repository default')
    expect(container.querySelector('[aria-pressed]')).toBeNull()
    expect(cell(container, 'method').className).not.toContain('sm:col-span-2')
    expect(selectedValue(trigger)).toBe('__default__')

    await chooseOption(trigger, 'Squash')
    expect(form().method).toBe('squash')
    expect(selectedValue(screen.getByLabelText('Merge method'))).toBe('squash')
  })

  it('draws a single_select with an option description as option buttons across the grid', () => {
    const field: CardField = { id: 'where', type: 'single_select', label: 'Where', options: [{ value: 'a', label: 'East', description: 'Close' }, { value: 'b', label: 'West' }] }
    const { container } = render(<Harness fields={[field]} />)
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(container.querySelector('[data-field-control="select"]')).toBeNull()
    expect(cell(container, 'where').className).toContain('sm:col-span-2')
    fireEvent.click(screen.getByRole('button', { name: /West/ }))
    expect(form().where).toBe('b')
    expect(screen.getByRole('button', { name: /West/ }).getAttribute('aria-pressed')).toBe('true')
  })

  it('keeps option buttons for a single_select with free text and for a multi_select', () => {
    const free: CardField = { id: 'free', type: 'single_select', label: 'Free', allowFreeText: true, options: [{ value: 'a', label: 'Alpha' }] }
    const many: CardField = { id: 'many', type: 'multi_select', label: 'Many', options: [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }] }
    const { container } = render(<Harness fields={[free, many]} />)
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(container.querySelectorAll('[aria-pressed]')).toHaveLength(3)
    expect(screen.getByLabelText('Custom value for Free')).toBeTruthy()
    fireEvent.click(within(container.querySelector('[data-field-id="many"]') as HTMLElement).getByRole('button', { name: /Beta/ }))
    expect(form().many).toEqual(['b'])
    expect(cell(container, 'free').className).toContain('sm:col-span-2')
    expect(cell(container, 'many').className).toContain('sm:col-span-2')
  })

  it('draws a plain single_select inside the fold with the same select', async () => {
    const folded: CardField = { ...METHOD, id: 'folded', advanced: true }
    const { container } = render(<Harness fields={[folded]} />)
    expect(options(container)!.contains(screen.getByLabelText('Merge method'))).toBe(true)
    await chooseOption(screen.getByLabelText('Merge method'), 'Rebase')
    expect(form().folded).toBe('rebase')
    expect(container.querySelector('[data-slot="card-options-summary"]')!.textContent).toBe('Rebase')
  })
})
