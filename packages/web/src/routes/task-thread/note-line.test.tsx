import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { NoteLine } from './note-line'

afterEach(cleanup)

it('renders a neutral lifecycle note without a leading separator', () => {
  render(<NoteLine note={{ kind: 'note', id: 'review', tone: 'dim', text: 'Changes ready for review' }} />)
  expect(screen.getByText('Changes ready for review').textContent).toBe('Changes ready for review')
})

it('folds the done summary to one line and opens the full text on demand', () => {
  render(<NoteLine note={{ kind: 'note', id: 'summary', tone: 'dim', text: 'Fixed the parser.', summary: true }} />)
  const toggle = screen.getByRole('button', { name: 'Done summary' })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(document.querySelector('[data-slot="note-summary"]')).toBeNull()

  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(document.querySelector('[data-slot="note-summary"]')?.textContent).toBe('Fixed the parser.')
})

it('preserves line breaks when rendering icon and plain transcript notes', () => {
  const multiline = 'Handed off to webhook · 10:00 — Line 1\nLine 2'
  const { rerender } = render(
    <NoteLine note={{ kind: 'note', id: 'handoff', tone: 'dim', icon: 'send', iconSlot: 'handoff', text: multiline }} />,
  )
  const iconText = document.querySelector('[data-slot="note-line"] [data-slot="note-text"], [data-slot="note-line"] > span:last-child')
  expect(iconText?.textContent).toBe(multiline)
  expect(iconText?.className).toContain('whitespace-pre-wrap')

  rerender(<NoteLine note={{ kind: 'note', id: 'plain', tone: 'dim', text: 'First\nSecond' }} />)
  const plain = document.querySelector('[data-slot="note-line"]')
  expect(plain?.textContent).toBe('First\nSecond')
  expect(plain?.className).toContain('whitespace-pre-wrap')
})
