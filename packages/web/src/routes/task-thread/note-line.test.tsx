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
