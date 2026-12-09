// real-clock: no clock-dependent assertions.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SwitchRow } from './switch-row'

afterEach(cleanup)

describe('SwitchRow', () => {
  it('is a label whose Switch is the only element with role="switch"', () => {
    const onChange = vi.fn()
    const { container } = render(<SwitchRow slot="demo-toggle" label="Worktree" hint="Separate copy" on={false} onChange={onChange} />)
    const label = container.querySelector('label') as HTMLLabelElement
    expect(label.getAttribute('role')).toBeNull()
    expect(container.querySelectorAll('[role="switch"]')).toHaveLength(1)
    const toggle = screen.getByRole('switch', { name: 'Worktree' })
    expect(toggle.getAttribute('data-slot')).toBe('demo-toggle')
    fireEvent.click(screen.getByText('Separate copy'))
    expect(onChange).toHaveBeenCalledWith(true)
  })

  it('omits the hint line when there is none and blocks the toggle when disabled', () => {
    const onChange = vi.fn()
    const { container } = render(<SwitchRow label="Autonomous" on disabled onChange={onChange} />)
    expect(container.querySelector('label > span')?.children).toHaveLength(1)
    fireEvent.click(screen.getByRole('switch', { name: 'Autonomous' }))
    expect(onChange).not.toHaveBeenCalled()
  })
})
