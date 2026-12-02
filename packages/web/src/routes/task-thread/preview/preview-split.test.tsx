import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PreviewSplit, useSplitPaneKind } from './preview-split'
import { usePreviewPaneState } from './preview-state'

function PendingRunSplit() {
  const state = usePreviewPaneState()
  return (
    <PreviewSplit run={undefined} state={state}>
      <button type="button" onClick={() => state.openPane({})}>Open preview</button>
      <p>Task transcript</p>
    </PreviewSplit>
  )
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
})

/** jsdom has no layout: provide the scrolling shell's measured height. */
function scrollingShell(height: () => number): HTMLElement {
  const main = document.createElement('main')
  main.dataset.slot = 'main'
  Object.defineProperty(main, 'clientHeight', { get: height })
  document.body.append(main)
  return main
}

describe('PreviewSplit scrolling shell', () => {
  it('measures the shell, follows its resizes and stops observing on unmount', () => {
    let height = 640
    const main = scrollingShell(() => height)
    const observe = vi.fn()
    const disconnect = vi.fn()
    let resize = () => undefined as void
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback }
      observe = observe
      disconnect = disconnect
    })
    const view = render(<PendingRunSplit />, { container: main })
    const split = main.querySelector<HTMLElement>('[data-slot="task-split"]')!
    expect(split.style.getPropertyValue('--preview-h')).toBe('640px')
    expect(observe).toHaveBeenCalledExactlyOnceWith(main)
    height = 480
    act(() => resize())
    expect(split.style.getPropertyValue('--preview-h')).toBe('480px')
    height = 0
    act(() => resize())
    expect(split.style.getPropertyValue('--preview-h')).toBe('')
    view.unmount()
    expect(disconnect).toHaveBeenCalledTimes(1)
  })

  it('still measures the shell when ResizeObserver is unavailable', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    const main = scrollingShell(() => 720)
    render(<PendingRunSplit />, { container: main })
    expect(main.querySelector<HTMLElement>('[data-slot="task-split"]')?.style.getPropertyValue('--preview-h')).toBe('720px')
    expect(screen.getByText('Task transcript')).toBeTruthy()
  })

  it('renders without a scrolling shell and does not create an observer', () => {
    const observer = vi.fn()
    vi.stubGlobal('ResizeObserver', observer)
    const { container } = render(<PendingRunSplit />)
    expect(container.querySelector<HTMLElement>('[data-slot="task-split"]')?.style.getPropertyValue('--preview-h')).toBe('')
    expect(observer).not.toHaveBeenCalled()
    expect(screen.getByText('Task transcript')).toBeTruthy()
  })

  it('keeps the transcript visible when the pane opens before the run loads', () => {
    render(<PendingRunSplit />)
    fireEvent.click(screen.getByRole('button', { name: 'Open preview' }))
    expect(screen.getByText('Task transcript').closest('[data-slot="task-main"]')?.hasAttribute('hidden')).toBe(false)
    expect(document.querySelector('[data-slot="task-split"]')?.getAttribute('data-pane')).toBe('closed')
    expect(screen.queryByRole('separator')).toBeNull()
    expect(document.querySelector('[data-slot="preview-pane"]')).toBeNull()
  })
})

function Kind() {
  return <span data-testid="kind">{String(useSplitPaneKind())}</span>
}

describe('PreviewSplit with the split workbench (hearsay-tools/squawk#4375)', () => {
  const RUN = { id: 'r1', worktreePath: '/w', previewServers: [] } as never

  function Workbench({ report = false }: { report?: boolean }) {
    const state = usePreviewPaneState()
    return (
      <PreviewSplit run={RUN} state={state} changes={<p>changes pane</p>} report={report ? <p>report pane</p> : undefined}>
        <Kind />
      </PreviewSplit>
    )
  }

  it('docks the Changes pane beside the task with its own resize label', () => {
    render(<Workbench />)
    expect(screen.getByText('changes pane')).toBeTruthy()
    expect(screen.getByTestId('kind').textContent).toBe('changes')
    expect(document.querySelector('[data-slot="preview-pane"]')?.getAttribute('data-kind')).toBe('changes')
    expect(screen.getByRole('separator', { name: 'Resize changes' })).toBeTruthy()
  })

  it('a report replaces the Changes pane while it is open', () => {
    render(<Workbench report />)
    expect(screen.getByText('report pane')).toBeTruthy()
    expect(screen.queryByText('changes pane')).toBeNull()
    expect(screen.getByTestId('kind').textContent).toBe('report')
  })

  it('marks task-split with data-session-layout only when sessionLayout is set', () => {
    function SplitWithFlag({ session }: { session: boolean }) {
      const state = usePreviewPaneState()
      return <PreviewSplit run={RUN} state={state} sessionLayout={session}><p>body</p></PreviewSplit>
    }
    const view = render(<SplitWithFlag session />)
    expect(document.querySelector('[data-slot="task-split"]')?.hasAttribute('data-session-layout')).toBe(true)
    view.rerender(<SplitWithFlag session={false} />)
    expect(document.querySelector('[data-slot="task-split"]')?.hasAttribute('data-session-layout')).toBe(false)
  })
})

