import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { chooseOption, optionValues, selectedValue } from '@/test/option-select.testkit'
import { WakeLimitControl, wakeLimitSummary } from './wake-limit-control'

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const control = () => screen.getByRole('combobox', { name: 'Timer wake-up limit' })
const warning = () => document.querySelector('[data-slot="wake-limit-warning"]')
const described = () => control().getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ')

describe('WakeLimitControl (hearsay-tools/squawk#188)', () => {
  it('offers the inherited value first, then the fixed choices', async () => {
    render(<WakeLimitControl value={null} inherited={100} onChange={() => {}} />)
    expect(control().textContent).toBe('Default (100)')
    expect(selectedValue(control())).toBe('')
    expect(await optionValues(control())).toEqual(['', '40', '100', '500', 'none'])
    expect(described()).toContain('How many times a timer can wake the task before it waits for you.')
  })

  it('shows a saved value outside the list as its own option', async () => {
    render(<WakeLimitControl value={250} inherited={40} onChange={() => {}} />)
    expect(control().textContent).toBe('250')
    expect(await optionValues(control())).toEqual(['', '40', '100', '250', '500', 'none'])
  })

  it('has no Default option where the value cannot be cleared', async () => {
    render(<WakeLimitControl value={100} onChange={() => {}} />)
    expect(await optionValues(control())).toEqual(['40', '100', '500', 'none'])
  })

  it.each([
    ['100', 100],
    ['No limit', 'none'],
    [/^Default/, null],
  ] as const)('reports %s as %s', async (label, expected) => {
    const onChange = vi.fn()
    render(<WakeLimitControl value={500} inherited={40} onChange={onChange} />)
    await chooseOption(control(), label)
    expect(onChange).toHaveBeenCalledWith(expected)
  })

  it.each([
    { value: 'none', inherited: 40, warns: true },
    { value: null, inherited: 'none', warns: true },
    { value: 500, inherited: 'none', warns: false },
    { value: null, inherited: 40, warns: false },
  ] as const)('warns for value $value inheriting $inherited: $warns', ({ value, inherited, warns }) => {
    render(<WakeLimitControl value={value} inherited={inherited} onChange={() => {}} />)
    expect(warning() !== null).toBe(warns)
    expect(described().includes('each wake-up uses tokens')).toBe(warns)
    expect((control() as HTMLButtonElement).disabled).toBe(false)
  })

  it.each([true, false])('adds the host sentences to the help and the warning (embedded %s)', (embedded) => {
    render(<WakeLimitControl embedded={embedded} value="none" onChange={() => {}} helpNote="Extra help." warningNote="Extra warning." />)
    expect(described()).toContain('Extra help.')
    expect(warning()?.textContent).toContain('Extra warning.')
  })

  it('names a limit for a collapsed summary', () => {
    expect(wakeLimitSummary(100)).toBe('Timer limit 100')
    expect(wakeLimitSummary('none')).toBe('No timer limit')
  })
})
