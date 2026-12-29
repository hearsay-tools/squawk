import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { resetToasts, Toaster } from '@/components/ui/toaster'
import { BARE_KEYS, isOverlayOpen, useBareKeys } from '@/lib/bare-keys'
import { UNSAVED_INPUT_NOTICE } from '@/lib/unsaved-input'
import { useUnsentDraft } from '@/lib/version-reload'

afterEach(() => { cleanup(); document.body.replaceChildren() })

const page = (html: string) => { document.body.innerHTML = html }

describe('the table of bare keys', () => {
  it('gives one meaning to each key and one key to each meaning', () => {
    expect(BARE_KEYS.map(({ key }) => key.toLowerCase()).sort()).toEqual(['1', '2', '3', '4', '[', ']', 'c', 'e', 'j', 'k', 'p'])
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

  it('acts beside the New task panel, and inside it leaves every key but New task to the form', () => {
    const open = vi.fn()
    const newTask = vi.fn()
    renderHook(() => { useBareKeys({ 'project-switch': open, 'new-task': newTask }) })
    page('<button>Page</button><section role="region" data-slot="new-task-panel"><button>Form</button></section>')
    const [beside, inside] = document.querySelectorAll('button')
    for (const key of ['p', 'c']) fireEvent.keyDown(inside!, { key })
    expect([open.mock.calls.length, newTask.mock.calls.length]).toEqual([0, 1])
    fireEvent.keyDown(beside!, { key: 'p' })
    expect(open).toHaveBeenCalledTimes(1)
    // Over the page it is a dialog, and holds the keys like every other one.
    document.querySelector('section')!.setAttribute('role', 'dialog')
    fireEvent.keyDown(beside!, { key: 'p' })
    expect(open).toHaveBeenCalledTimes(1)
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

describe('a page with unsaved input', () => {
  const run = vi.fn()
  const listen = () => {
    render(<Toaster />)
    return renderHook(({ unsaved }) => {
      useUnsentDraft(unsaved)
      useBareKeys(Object.fromEntries(BARE_KEYS.map(({ action }) => [action, run])))
    }, { initialProps: { unsaved: true } })
  }
  const press = (key: string, target: Element = document.body) => act(() => { fireEvent.keyDown(target, { key }) })
  const notices = () => screen.queryAllByRole('status').map((notice) => notice.textContent)
  afterEach(() => { run.mockClear(); act(resetToasts) })

  it.each(['1', '2', '3', '4', 'j', 'k'])('%s would leave it: it stays and one notice says why, until the input is saved', (key) => {
    const { rerender } = listen()
    press(key)
    press(key)
    expect(run).not.toHaveBeenCalled()
    expect(notices()).toEqual([UNSAVED_INPUT_NOTICE])
    expect(document.activeElement).toBe(document.body)
    act(resetToasts)
    rerender({ unsaved: false })
    press(key)
    expect(run).toHaveBeenCalledTimes(1)
    expect(notices()).toEqual([])
  })

  it.each(['p', '[', 'c'])('%s stays on the page, so it runs with no notice', (key) => {
    listen()
    press(key)
    expect(run).toHaveBeenCalledTimes(1)
    expect(notices()).toEqual([])
  })

  it.each([
    ['in a field', '<input>'],
    ['while a menu is open', '<button></button><div role="menu" data-state="open"></div>'],
  ])('gives no notice for a key pressed %s', (_, html) => {
    listen()
    const place = document.createElement('div')
    place.innerHTML = html
    document.body.append(place)
    press('2', place.firstElementChild!)
    expect(run).not.toHaveBeenCalled()
    expect(notices()).toEqual([])
  })

  it('gives no notice for a key that has nowhere to go', () => {
    render(<Toaster />)
    renderHook(() => { useUnsentDraft(true); useBareKeys({ 'station-4': undefined }) })
    press('4')
    expect(notices()).toEqual([])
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

it('only Tower keeps drafts on J and K, and each press reaches just one list', () => {
  const tower = vi.fn()
  const task = vi.fn()
  const station = vi.fn()
  renderHook(() => {
    useUnsentDraft(true)
    useBareKeys({ 'next-item': tower, 'previous-item': tower, 'station-1': station }, 'tower')
    useBareKeys({ 'next-item': task, 'previous-item': task })
  })
  for (const key of ['j', 'k', '1']) fireEvent.keyDown(document.body, { key })
  expect(tower).toHaveBeenCalledTimes(2)
  expect(station).not.toHaveBeenCalled()
  expect(task).not.toHaveBeenCalled()
  act(resetToasts)
})
