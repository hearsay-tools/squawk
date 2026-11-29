import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chooseOption, openOptions, selectedValue } from '@/test/option-select.testkit'
import { OptionSelect } from './option-select'

const OPTIONS = [
  { value: '', label: 'Inherit' },
  { value: 'a', label: 'Alpha' },
  { value: 'status', label: 'Loading…', disabled: true },
]

afterEach(cleanup)

describe('OptionSelect', () => {
  it('renders the shared Radix trigger, not a native select', () => {
    const { container } = render(<OptionSelect aria-label="Pick" value="a" onValueChange={() => {}} options={OPTIONS} />)
    const trigger = screen.getByRole('combobox', { name: 'Pick' })
    expect(trigger.tagName).toBe('BUTTON')
    expect(trigger.textContent).toContain('Alpha')
    expect(selectedValue(trigger)).toBe('a')
    expect(container.querySelector('select')).toBeNull()
  })

  it("keeps '' as a choosable value", async () => {
    const onValueChange = vi.fn()
    render(<OptionSelect aria-label="Pick" value="a" onValueChange={onValueChange} options={OPTIONS} />)
    await chooseOption('Pick', 'Inherit')
    expect(onValueChange).toHaveBeenCalledWith('')
  })

  it("shows the '' option's label when the value is ''", () => {
    render(<OptionSelect aria-label="Pick" value="" onValueChange={() => {}} options={OPTIONS} />)
    expect(screen.getByRole('combobox', { name: 'Pick' }).textContent).toContain('Inherit')
  })

  it('shows the placeholder for a value no option carries', () => {
    render(<OptionSelect aria-label="Pick" value="gone" placeholder="Choose one" onValueChange={() => {}} options={OPTIONS.slice(1)} />)
    expect(screen.getByRole('combobox', { name: 'Pick' }).textContent).toContain('Choose one')
  })

  it('disables the trigger with the control', () => {
    render(<OptionSelect aria-label="Pick" value="a" disabled onValueChange={() => {}} options={OPTIONS} />)
    expect((screen.getByRole('combobox', { name: 'Pick' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('lists a disabled status row as a disabled option', async () => {
    render(<OptionSelect aria-label="Pick" value="a" onValueChange={() => {}} options={OPTIONS} />)
    await openOptions('Pick')
    expect((await screen.findByRole('option', { name: 'Loading…' })).getAttribute('aria-disabled')).toBe('true')
  })
})
