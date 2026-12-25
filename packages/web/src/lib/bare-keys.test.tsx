import { cleanup, fireEvent, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BARE_KEYS, isOverlayOpen, useBareKeys } from '@/lib/bare-keys'

afterEach(() => { cleanup(); document.body.replaceChildren() })

const page = (html: string) => { document.body.innerHTML = html }

describe('the table of bare keys', () => {
  it('gives one meaning to each key and one key to each meaning', () => {
    expect(BARE_KEYS.map(({ key }) => key.toLowerCase()).sort()).toEqual(['1', '2', '3', '4', '[', 'c', 'j', 'k', 'p'])
    expect(new Set(BARE_KEYS.map(({ action }) => action)).size).toBe(BARE_KEYS.length)
  })
})

describe('useBareKeys', () => {
  function listen() {
    const open = vi.fn()
    renderHook(() => { useBareKeys({ 'project-switch': open }) })
    return open
  }

  it('runs the handler of the key and claims the key, so it types nothing into a field the handler focuses', () => {
    const open = listen()
    expect(fireEvent.keyDown(document.body, { key: 'p' })).toBe(false)
    expect(open).toHaveBeenCalledTimes(1)
  })

  it('leaves a key without a handler, a chord and a key another control used', () => {
    const open = listen()
    expect(fireEvent.keyDown(document.body, { key: 'j' })).toBe(true)
    expect(fireEvent.keyDown(document.body, { key: 'p', metaKey: true })).toBe(true)
    page('<button>Own keys</button>')
    const button = document.querySelector('button')!
    button.addEventListener('keydown', (event) => { event.preventDefault() })
    fireEvent.keyDown(button, { key: 'p' })
    expect(open).not.toHaveBeenCalled()
  })

  it.each(['<input>', '<textarea></textarea>', '<div contenteditable="true"></div>'])('does nothing in a field: %s', (field) => {
    const open = listen()
    page(field)
    fireEvent.keyDown(document.body.firstElementChild!, { key: 'p' })
    expect(open).not.toHaveBeenCalled()
  })

  it('does nothing while an overlay is open, and works again when it closes', () => {
    const open = listen()
    page('<div role="menu" data-state="open"></div>')
    fireEvent.keyDown(document.body, { key: 'p' })
    expect(open).not.toHaveBeenCalled()
    page('<div role="menu" data-state="closed"></div>')
    fireEvent.keyDown(document.body, { key: 'p' })
    expect(open).toHaveBeenCalledTimes(1)
  })
})

describe('isOverlayOpen', () => {
  it.each([
    ['a panel or dialog', '<div role="dialog" data-state="open"></div>', true],
    ['a dialog of our own', '<div role="dialog" aria-modal="true"></div>', true],
    ['an alert dialog', '<div role="alertdialog" data-state="open"></div>', true],
    ['an open select', '<div role="listbox" data-state="open"></div>', true],
    ['a dialog that closes', '<div role="dialog" data-state="closed"></div>', false],
    ['a list in the page', '<ul role="listbox"></ul>', false],
    ['an open disclosure', '<section data-state="open"></section>', false],
    ['a tooltip', '<div role="tooltip" data-state="open"></div>', false],
  ])('%s', (_, html, open) => {
    page(html)
    expect(isOverlayOpen()).toBe(open)
  })
})
