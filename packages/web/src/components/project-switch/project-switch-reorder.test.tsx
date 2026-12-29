import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'

import type { ProjectListEntry } from '@open-mercato/cezar-api-client'
import { createQueryClient } from '@/api/query-client'
import { setApiTransport } from '@/api/transport'
import { ProjectSwitchPanel } from '@/components/project-switch/project-switch-panel'
import { makeProject } from '@/test/multi-host.testkit'
import { switchNav } from '@/test/project-switch.testkit'

/**
 * The drag of the project switch: the drag code that loads late, the pointer, the finger and the
 * order after the drop. The keyboard moves and the panel around them: `project-switch-popover.test.tsx`.
 */
const three = [makeProject('alpha'), makeProject('beta'), makeProject('gamma')]
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-slot="switch-project"]')]
const order = () => rows().map((row) => row.dataset.projectId)
const row = (id: string) => rows().find((entry) => entry.dataset.projectId === id)!
const link = (id: string) => row(id).querySelector('a')!
const grip = (id: string) => row(id).querySelector<HTMLButtonElement>('[data-slot="switch-grip"]')
const lifted = (id: string) => row(id).hasAttribute('data-dragging')

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
  setApiTransport(() => new Promise(() => {}))
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

function show(onReorder: ((ids: readonly string[]) => void) | undefined, projects: ProjectListEntry[] = three, Panel = ProjectSwitchPanel) {
  const client = createQueryClient()
  const panel = (write: typeof onReorder, list: ProjectListEntry[]) => (
    <QueryClientProvider client={client}><MemoryRouter>
      <Panel
        nav={switchNav({ projects: list })} currentProjectId={null} onReorder={write} onSwitchProject={() => {}} onClose={() => {}}
        projectTarget={(id) => ({ href: `/p/${id}/needs-you`, verify: false })}
      />
    </MemoryRouter></QueryClientProvider>
  )
  const { rerender } = render(panel(onReorder, projects))
  return (write: typeof onReorder, list = projects) => rerender(panel(write, list))
}

/** jsdom lays nothing out, and a drag moves by measured rects: 44 px for each row. */
async function showSortable(onReorder: (ids: readonly string[]) => void) {
  const update = show(onReorder)
  await waitFor(() => expect(grip('alpha')).not.toBeNull())
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const index = order().indexOf(this.closest<HTMLElement>('[data-slot="switch-project"]')?.dataset.projectId)
    const [top, height] = index === -1 ? [0, 0] : [index * 44, 44]
    return { x: 0, y: top, top, left: 0, right: 600, bottom: top + height, width: 600, height, toJSON: () => ({}) } as DOMRect
  })
  return update
}

/** One key and one macrotask: the sensor listens for the next key only then. */
async function press(element: HTMLElement, code: string) {
  await act(async () => {
    fireEvent.keyDown(element, { code, key: code === 'Space' ? ' ' : code })
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

it('has no grip with one project', () => {
  show(vi.fn(), [three[0]!])
  expect(grip('alpha')).toBeNull()
})

it('has the grip beside the link, not in it, with the keys that move the project', async () => {
  await showSortable(vi.fn())
  expect(link('alpha').contains(grip('alpha'))).toBe(false)
  await waitFor(() => {
    expect(document.getElementById(grip('alpha')!.getAttribute('aria-describedby')!)?.textContent).toContain('press Space to pick this project up')
  })
})

it('keeps the order, the links and the focus while the drag code loads, and after', async () => {
  // React.lazy caches the resolved component on the module. Load a fresh panel even if a drag already ran.
  vi.resetModules()
  let loadChunk!: () => void
  const pending = new Promise<void>((resolve) => { loadChunk = resolve })
  const requested = vi.fn()
  vi.doMock('./sortable-projects', async (importOriginal) => {
    requested()
    await pending
    return importOriginal()
  })
  onTestFinished(() => {
    loadChunk()
    vi.doUnmock('./sortable-projects')
    vi.resetModules()
  })
  const { ProjectSwitchPanel: FreshPanel } = await import('./project-switch-panel')
  const projects = [three[2]!, three[0]!, three[1]!]
  const update = show(undefined, projects, FreshPanel)
  link('gamma').focus()
  update(vi.fn())
  await waitFor(() => expect(requested).toHaveBeenCalled())
  expect([order(), grip('gamma'), document.activeElement === link('gamma')]).toEqual([['gamma', 'alpha', 'beta'], null, true])
  expect(link('gamma').getAttribute('href')).toBe('/p/gamma/needs-you')
  loadChunk()
  await waitFor(() => expect(grip('gamma')).not.toBeNull())
  expect([order(), document.activeElement === link('gamma')]).toEqual([['gamma', 'alpha', 'beta'], true])
  expect(link('gamma').getAttribute('href')).toBe('/p/gamma/needs-you')
})

it('shows the dropped order at once, before the store answers, then follows the store', async () => {
  const onReorder = vi.fn()
  const update = await showSortable(onReorder)
  const handle = grip('alpha')!
  handle.focus()
  await press(handle, 'Space')
  await press(handle, 'ArrowDown')
  act(() => { fireEvent.keyDown(handle, { code: 'Space', key: ' ' }) })
  expect([onReorder.mock.calls, order()]).toEqual([[[['beta', 'alpha', 'gamma']]], ['beta', 'alpha', 'gamma']])
  // A write that failed gives the old order back as a new array.
  update(onReorder, [...three])
  expect(order()).toEqual(['alpha', 'beta', 'gamma'])
})

it('does not lift a project on Enter on its link', async () => {
  const onReorder = vi.fn()
  await showSortable(onReorder)
  link('alpha').focus()
  await press(link('alpha'), 'Enter')
  expect(lifted('alpha')).toBe(false)
  expect(onReorder).not.toHaveBeenCalled()
})

it('lifts a project by touch on a long press, and leaves a swipe to the browser', async () => {
  const onReorder = vi.fn()
  await showSortable(onReorder)
  const target = link('alpha')
  const touch = (y: number) => ({ touches: [{ clientX: 30, clientY: y }], changedTouches: [{ clientX: 30, clientY: y }] })
  const finger = { pointerType: 'touch', clientX: 30, clientY: 22, button: 0, isPrimary: true }
  const down = () => { fireEvent.pointerDown(target, finger); fireEvent.touchStart(target, touch(22)) }

  await act(async () => down())
  await act(async () => {
    fireEvent.pointerMove(target, { ...finger, clientY: 70 })
    fireEvent.touchMove(target, touch(70))
  })
  expect(lifted('alpha')).toBe(false)
  await act(async () => { fireEvent.touchEnd(target, touch(70)) })

  vi.useFakeTimers()
  act(down)
  act(() => vi.advanceTimersByTime(300))
  vi.useRealTimers()
  expect(lifted('alpha')).toBe(true)
  await act(async () => { fireEvent.touchMove(target, touch(50)) })
  await act(async () => { fireEvent.touchMove(target, touch(66)) })
  await act(async () => { fireEvent.touchEnd(target, touch(66)) })
  expect(onReorder.mock.calls).toEqual([[['beta', 'alpha', 'gamma']]])
})

it('cancels the click that ends a pointer drag, so the link opens no page, and only that click', async () => {
  const onReorder = vi.fn()
  await showSortable(onReorder)
  const target = link('alpha')
  await act(async () => { fireEvent.pointerDown(target, { clientX: 30, clientY: 22, button: 0, isPrimary: true }) })
  await act(async () => { fireEvent.pointerMove(target, { clientX: 30, clientY: 50 }) })
  await act(async () => { fireEvent.pointerMove(target, { clientX: 30, clientY: 66 }) })
  // A browser sends the last click in the task of the pointerup: no timer runs between them.
  vi.useFakeTimers()
  const click = () => new MouseEvent('click', { bubbles: true, cancelable: true })
  const afterDrag = click()
  act(() => {
    fireEvent.pointerUp(target, { clientX: 30, clientY: 66 })
    target.dispatchEvent(afterDrag)
  })
  expect([afterDrag.defaultPrevented, onReorder.mock.calls]).toEqual([true, [[['beta', 'alpha', 'gamma']]]])
  act(() => vi.advanceTimersByTime(0))
  vi.useRealTimers()
  const later = click()
  document.body.dispatchEvent(later)
  expect(later.defaultPrevented).toBe(false)
})
