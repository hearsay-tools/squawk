import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DIFF_TOGGLE_PRESSED, DiffViewMenu, DiffViewToggles, WrapToggle } from './diff-controls'

afterEach(cleanup)

const openMenu = () => fireEvent.pointerDown(screen.getByRole('button', { name: 'View' }), { button: 0, ctrlKey: false, pointerType: 'mouse' })

describe('DiffViewToggles', () => {
  it('labels the desktop wrap switch with visible text', () => {
    render(<DiffViewToggles mode="unified" wrap onModeChange={vi.fn()} onWrapChange={vi.fn()} />)
    const wrap = screen.getByRole('button', { name: 'Wrap long lines' })
    expect(wrap.textContent).toBe('Wrap')
    expect(wrap.getAttribute('aria-pressed')).toBe('true')
  })

  it('draws the active layout button and an active Wrap with one pressed look (hearsay-tools/squawk#5145)', () => {
    render(<DiffViewToggles mode="unified" wrap onModeChange={vi.fn()} onWrapChange={vi.fn()} />)
    const unified = screen.getByRole('button', { name: 'unified' })
    const split = screen.getByRole('button', { name: 'split' })
    const wrap = screen.getByRole('button', { name: 'Wrap long lines' })
    for (const pressed of [unified, wrap]) {
      for (const cls of DIFF_TOGGLE_PRESSED.split(' ')) expect(pressed.classList.contains(cls)).toBe(true)
    }
    expect(unified.classList.contains('inset-ring-accent-text/40')).toBe(true)
    expect(wrap.classList.contains('border-accent-text/40')).toBe(true)
    expect(split.classList.contains('text-accent-text')).toBe(false)
  })

  it('keeps the Files viewer wrap switch an icon', () => {
    render(<WrapToggle wrap={false} onWrapChange={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Wrap long lines' }).textContent).toBe('')
  })
})

describe('DiffViewMenu', () => {
  it('opens one labelled View menu whose wrap item reports and switches the wrap', () => {
    const onWrapChange = vi.fn()
    render(<DiffViewMenu wrap onWrapChange={onWrapChange} />)
    openMenu()
    // No Markdown in the diff: no preview item, read while the menu is open.
    expect(screen.queryByRole('menuitemcheckbox', { name: 'Preview Markdown' })).toBeNull()
    const item = screen.getByRole('menuitemcheckbox', { name: 'Wrap long lines' })
    expect(item.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(item)
    expect(onWrapChange).toHaveBeenCalledWith(false)
  })

  it('offers the Markdown preview when the diff has Markdown, and locks wrap while it is on', () => {
    const onPreviewChange = vi.fn()
    render(<DiffViewMenu wrap onWrapChange={vi.fn()} preview onPreviewChange={onPreviewChange} disabled />)
    openMenu()
    expect(screen.getByRole('menuitemcheckbox', { name: 'Wrap long lines' }).getAttribute('aria-disabled')).toBe('true')
    const preview = screen.getByRole('menuitemcheckbox', { name: 'Preview Markdown' })
    expect(preview.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(preview)
    expect(onPreviewChange).toHaveBeenCalledWith(false)
  })
})
