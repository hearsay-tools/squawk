import { act, fireEvent, renderHook, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { newTaskContentKey, readNewTaskContent, updateNewTaskContent } from '@/lib/new-task-content'
import { UNSAVED_INPUT_NOTICE } from '@/lib/unsaved-input'
import { useUnsentDraft } from '@/lib/version-reload'
import { location, serve, textarea } from '@/routes/new-task.testkit'
import {
  closed, closePanel, go, newTaskButton, open, openPanel, panel, PROJECTS, ready, reviewPlan, setUpPanel,
  setWidth, type,
} from './new-task-panel.testkit'

setUpPanel()

describe('keys and focus', () => {
  it('names the region, focuses the prompt, and gives the focus back to the control that opened it', async () => {
    await open()
    await openPanel()
    expect(screen.getByRole('region', { name: 'New task' })).toBe(panel())
    await waitFor(() => expect(document.activeElement).toBe(textarea()))
    fireEvent.keyDown(textarea(), { key: 'Escape' })
    await closed()
    expect(document.activeElement).toBe(newTaskButton())
  })

  it('leaves the focus of the user on the page alone when it closes', async () => {
    await open()
    await openPanel()
    const button = screen.getByRole('button', { name: 'On the page' })
    act(() => button.focus())
    act(() => { void go(-1) })
    await closed()
    expect(document.activeElement).toBe(button)
  })

  it('Escape in an open menu of the form closes only the menu, and on the page it does not close the panel', async () => {
    await open()
    await openPanel()
    type('Fix')
    fireEvent.click(screen.getByRole('button', { name: 'Choose a skill or workflow' }))
    const search = await screen.findByPlaceholderText('search skills & workflows…')
    fireEvent.keyDown(search, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByPlaceholderText('search skills & workflows…')).toBeNull())
    expect(panel()).not.toBeNull()
    fireEvent.keyDown(screen.getByRole('button', { name: 'On the page' }), { key: 'Escape' })
    await act(async () => {})
    expect(panel()).not.toBeNull()
    fireEvent.keyDown(textarea(), { key: 'Escape' })
    await closed()
  })

  it.each([1440, 1024])('Escape discards the reviewed plan, but in a dialog of the plan closes only that dialog, at %i px', async (px) => {
    setWidth(px)
    serve({ scoped: true, projects: PROJECTS, saveWorkflow: [{ status: 409, body: { error: 'exists', exists: true } }] })
    await open()
    await openPanel()
    type('Plan this')
    const review = await reviewPlan()
    fireEvent.click(screen.getByRole('button', { name: 'Save as chain' }))
    fireEvent.change(screen.getByLabelText('Chain name'), { target: { value: 'mine' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save chain' }))
    await waitFor(() => expect(screen.getByRole('alertdialog').contains(document.activeElement)).toBe(true))
    // The dialog has the focus before it is the one that takes Escape.
    await act(async () => {})
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(review.isConnected).toBe(true)
    // The Save dialog is still there.
    fireEvent.keyDown(screen.getByLabelText('Chain name'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByLabelText('Chain name')).toBeNull())
    expect(review.isConnected).toBe(true)
    fireEvent.keyDown(review, { key: 'Escape' })
    expect(review.isConnected).toBe(false)
    expect(panel()).not.toBeNull()
    expect(textarea().value).toBe('Plan this')
  })

  const chainDialog = () => screen.queryByLabelText('Chain name')
  const saved = { status: 201, body: { path: 'mine.yaml', name: 'mine' } }
  const exists = { status: 409, body: { error: 'exists', exists: true } }
  const save = () => {
    fireEvent.change(chainDialog()!, { target: { value: 'mine' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save chain' }))
  }
  it.each([
    ['Cancel', [saved], () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })) }, 'button'],
    ['Escape', [saved], () => { fireEvent.keyDown(chainDialog()!, { key: 'Escape' }) }, 'button'],
    ['a save', [saved], save, 'button'],
    ['a save that overwrites', [exists, saved], async () => {
      save()
      fireEvent.click(await screen.findByRole('button', { name: 'Overwrite chain' }))
    }, 'button'],
    ['Escape while the button is off', [saved], () => {
      const key = newTaskContentKey('acme')
      act(() => updateNewTaskContent(key, { plan: { ...readNewTaskContent(key).plan!, steps: [] } }))
      fireEvent.keyDown(chainDialog()!, { key: 'Escape' })
    }, 'review'],
  ])('the focus is back in the plan when its Save dialog closes with %s', async (_name, saveWorkflow, close, target) => {
    serve({ scoped: true, projects: PROJECTS, saveWorkflow })
    await open()
    await openPanel()
    type('Plan this')
    await reviewPlan()
    const button = screen.getByRole('button', { name: 'Save as chain' })
    fireEvent.click(button)
    await waitFor(() => expect(document.activeElement).toBe(chainDialog()))
    await close()
    await waitFor(() => expect(chainDialog()).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(target === 'button' ? button : button.closest('[data-slot="plan-review"]')))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByText('Proposed chain')).toBeNull()
    expect(panel()).not.toBeNull()
  })

  it('keeps Tab inside below 1280 px, and lets it go on to the page beside the panel', async () => {
    await open()
    await openPanel()
    const tab = (shiftKey: boolean) => fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey })
    const close = () => screen.getByRole('button', { name: 'Close' })
    close().focus()
    expect(tab(true)).toBe(true)
    await closePanel()
    setWidth(1024)
    fireEvent(window, new Event('resize'))
    await openPanel()
    close().focus()
    expect(tab(true)).toBe(false)
    expect(document.activeElement).not.toBe(close())
    expect(panel()!.contains(document.activeElement)).toBe(true)
    expect(tab(false)).toBe(false)
    expect(document.activeElement).toBe(close())
  })

  it('below 1280 px it is a dialog, and the page behind it is out of use', async () => {
    setWidth(1024)
    await open()
    await openPanel()
    expect(screen.getByRole('dialog', { name: 'New task' })).toBe(panel())
    expect(screen.getByText('On the page').closest('[inert]')).not.toBeNull()
    expect(panel()!.closest('[inert]')).toBeNull()
    const dim = document.querySelector('[data-slot="new-task-panel-dim"]') as HTMLElement
    fireEvent.pointerDown(dim)
    fireEvent.click(dim)
    await closed()
    expect(screen.getByText('On the page').closest('[inert]')).toBeNull()
    expect(document.activeElement).toBe(newTaskButton())
  })

  it('ends above the keyboard of a phone that lays it over the page', async () => {
    setWidth(390)
    const viewport = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0, scale: 1 })
    vi.stubGlobal('visualViewport', viewport)
    const inset = () => document.documentElement.style.getPropertyValue('--kb')
    await open()
    fireEvent.click(screen.getAllByRole('link', { name: 'New task' })[0]!)
    await waitFor(() => expect(panel()).not.toBeNull())
    viewport.height -= 336
    act(() => { viewport.dispatchEvent(new Event('resize')) })
    expect(inset()).toBe('336px')
    expect(panel()!.className).toContain('var(--kb,0px)')
    await closePanel()
    expect(inset()).toBe('0px')
  })

  it('Ctrl+N puts the focus back in the prompt, also below 1280 px where the panel is a dialog', async () => {
    setWidth(1024)
    await open()
    await openPanel()
    const close = screen.getByRole('button', { name: 'Close' })
    close.focus()
    fireEvent.keyDown(close, { key: 'n', ctrlKey: true })
    expect(document.activeElement).toBe(textarea())
  })

  it('never shows two forms: New task on the full page focuses its form', async () => {
    await open()
    await openPanel()
    const forms = () => document.querySelectorAll('[data-new-task-form]').length
    expect(forms()).toBe(1)
    act(() => { void go('/p/acme/new', { replace: true }) })
    await waitFor(() => expect(location()).toBe('/p/acme/new'))
    expect(forms()).toBe(1)
    await ready()
    act(() => textarea().blur())
    fireEvent.click(newTaskButton())
    expect(document.activeElement).toBe(textarea())
    expect(forms()).toBe(1)
  })
})

describe('unsaved input of the page', () => {
  const keys = [
    ['c', () => fireEvent.keyDown(document.body, { key: 'c' })],
    ['Ctrl+N', () => fireEvent.keyDown(document.body, { key: 'n', ctrlKey: true })],
  ] as const
  const notice = () => screen.queryByText(UNSAVED_INPUT_NOTICE)
  const allProjects = async (unsaved: boolean) => {
    serve({ scoped: true, projects: () => new Promise(() => {}) })
    await open('/needs-you')
    if (unsaved) renderHook(() => useUnsentDraft(true))
  }

  it.each(keys)('stops %s where New task leaves the page, and a notice says why', async (_name, press) => {
    await allProjects(true)
    act(() => { press() })
    expect(location()).toBe('/needs-you')
    expect(notice()).not.toBeNull()
  })

  it.each(keys)('%s goes to the full page when there is none', async (_name, press) => {
    await allProjects(false)
    act(() => { press() })
    await waitFor(() => expect(location()).toBe('/new'))
    expect(notice()).toBeNull()
  })

  it.each(keys)('does not stop %s where the panel opens beside the page', async (_name, press) => {
    await open()
    renderHook(() => useUnsentDraft(true))
    act(() => { press() })
    await waitFor(() => expect(panel()).not.toBeNull())
    expect(notice()).toBeNull()
  })
})
