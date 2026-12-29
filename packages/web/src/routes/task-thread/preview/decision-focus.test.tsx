// @vitest-environment jsdom -- layout focus and late DOM arrivals
import { useRef, useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { evidenceOrigin, useDecisionFocus } from './decision-focus'
import type { Evidence } from './decision-target'
import { PreviewSplit } from './preview-split'
import type { PaneTab } from './task-page'

function Page({ task = 'one', loaded = false, answered = false, side = 'changes', saved = false, todo }: {
  task?: string; loaded?: boolean; answered?: boolean; side?: PaneTab; saved?: boolean; todo?: string[]
}) {
  const layout = useRef<HTMLDivElement>(null)
  const [target, set] = useState<Evidence>()
  const opened = target && !answered && task === 'one'
  useDecisionFocus(layout, `/tasks/${task}`, { side: opened ? side : null, route: 'session' }, !saved, opened ? target : undefined)
  const pane = loaded && <>
    {side === 'changes' && ['a', 'b'].map(path => <section key={path} data-slot="diff-file" data-path={path}>
      <button data-slot="diff-file-header">{path}</button>
    </section>)}
    {side === 'files' && <header data-slot="file-preview-head"><span>note.md</span></header>}
    {side === 'pr' && <div data-slot="gh-description-card"><h2>Fix the view</h2></div>}
    {side === 'report' && <header data-slot="report-bar"><h1>Review</h1></header>}
  </>
  const link = (path: string) => <a key={path} href="/same" onClick={event => {
    event.preventDefault()
    set({ to: '/same', path, origin: evidenceOrigin(event.currentTarget) })
  }}>Open {path}</a>
  return <div ref={layout}>
    <input aria-label="Rename" defaultValue="Release" />
    <button data-slot="side-pane-switch" onClick={() => set(undefined)}>Close</button>
    <PreviewSplit kind={opened ? side : null} pane={pane} percent={40} setPercent={vi.fn()}>
      {!answered && <div key={String(Boolean(opened))} data-tab-id="first">
        {todo ? <div data-slot="card-dock-todo">
          {todo.map(id => <article key={id} data-card-id={id}>{link(id)}</article>)}
        </div> : ['a', 'b'].map(link)}
      </div>}
      <div data-slot="thread-composer-slot"><textarea aria-label="Message" /></div>
    </PreviewSplit>
  </div>
}

const view = (props: Parameters<typeof Page>[0]) => <MemoryRouter><Page {...props} /></MemoryRouter>
const click = (name: string) => fireEvent.click(screen.getByText(name))
afterEach(cleanup)

it.each([['changes', 'a'], ['files', 'note.md'], ['pr', 'Fix the view'], ['report', 'Review']] as const)(
  'focuses the named %s pane and then the evidence when mounted', async (side, label) => {
    const { rerender } = render(view({ side }))
    click('Open a')
    expect(document.activeElement).toBe(screen.getByRole('complementary', { name: /side pane/ }))
    rerender(view({ side, loaded: true }))
    await waitFor(() => expect(document.activeElement).toBe(screen.getByText(label)))
  },
)

it('returns to the latest link across a card remount, even for the same href', () => {
  render(view({ loaded: true }))
  click('Open a')
  click('Open b')
  expect(document.activeElement).toBe(screen.getByText('b'))
  click('Close')
  expect(document.activeElement).toBe(screen.getByText('Open b'))
})

it.each(['a', 'b'])('returns only to To do item %s when the first identical link disappears', origin => {
  const { rerender } = render(view({ todo: ['a', 'b'] }))
  click(`Open ${origin}`)
  rerender(view({ todo: ['b'] }))
  click('Close')
  expect(document.activeElement).toBe(origin === 'b' ? screen.getByText('Open b') : screen.getByLabelText('Message'))
})

it('does not steal focus on a late arrival and returns to the message field when answered', () => {
  const { rerender } = render(view({}))
  click('Open a')
  screen.getByText('Close').focus()
  rerender(view({ loaded: true }))
  expect(document.activeElement).toBe(screen.getByText('Close'))
  rerender(view({ answered: true }))
  expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Message' }))
})

it('does not move focus into another task', () => {
  const { rerender } = render(view({}))
  click('Open a')
  rerender(view({ task: 'two' }))
  expect(document.activeElement).toBe(document.body)
})

it('keeps focus and the selection in another field on an external answer', () => {
  const { rerender } = render(view({}))
  click('Open a')
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Rename' })
  field.focus()
  field.setSelectionRange(2, 4)
  rerender(view({ answered: true }))
  expect(document.activeElement).toBe(field)
  expect([field.selectionStart, field.selectionEnd]).toEqual([2, 4])
})

it('takes focus from the pane to the composer on an external answer', () => {
  const { rerender } = render(view({ loaded: true }))
  click('Open a')
  expect(document.activeElement).toBe(screen.getByText('a'))
  rerender(view({ answered: true }))
  expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Message' }))
})

it('keeps focus on the switch after closing an already saved pane', () => {
  render(view({ loaded: true, saved: true }))
  click('Open a')
  expect(document.activeElement).toBe(screen.getByText('a'))
  screen.getByText('Close').focus()
  click('Close')
  expect(document.activeElement).toBe(screen.getByText('Close'))
})
