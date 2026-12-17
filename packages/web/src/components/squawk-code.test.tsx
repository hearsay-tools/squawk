import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { CodedTitle, SquawkCode } from './squawk-code'
import { Toaster, resetToasts } from './ui/toaster'

afterEach(() => {
  cleanup()
  resetToasts()
  vi.unstubAllGlobals()
})

it('keeps leading zeroes, prefixes only mentions, and omits unavailable codes', () => {
  const { container, rerender } = render(<SquawkCode code="0814" />)
  expect(container.textContent).toBe('0814')
  expect(container.querySelector('[data-slot="squawk-code"]')?.className).toContain('inset-ring-accent-text/25')
  rerender(<SquawkCode code="3529.2.1" mention />)
  expect(container.textContent).toBe('@3529.2.1')
  expect(screen.queryByRole('button')).toBeNull()
  rerender(<SquawkCode code={undefined} heading />)
  expect(container.childElementCount).toBe(0)
})

it('draws the code in the status ink without a chip beside a status indicator', () => {
  const { container } = render(<CodedTitle code="3529.2.1" title="Fix login" tone="danger" />)
  const code = container.querySelector('[data-slot="squawk-code"]') as HTMLElement
  expect(container.textContent).toBe('3529.2.1 Fix login')
  expect(code.className).toContain('text-semantic-red')
  expect(code.className).not.toContain('inset-ring')
})

it('stacks a worker code after its parent part in the sidebar row form', () => {
  const { container } = render(<SquawkCode code="3529.2.1" tone="running" stacked />)
  const code = container.querySelector('[data-slot="squawk-code"]') as HTMLElement
  expect([...code.children].map(part => part.textContent)).toEqual(['3529', '.2.1'])
  expect(code.parentElement?.className).toContain('text-semantic-violet')
})

it.each([true, false])('copies a heading as a mention when clipboard is available: %s', async available => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', available ? { clipboard: { writeText } } : {})
  render(<><SquawkCode code="10000.2" heading /><Toaster /></>)
  const button = screen.getByRole('button', { name: 'Copy @10000.2' })
  expect(button.textContent).toBe('10000.2')
  fireEvent.click(button)
  expect(await screen.findByText(available ? 'Copied @10000.2' : 'Could not copy @10000.2')).toBeTruthy()
  if (available) expect(writeText).toHaveBeenCalledWith('@10000.2')
})
