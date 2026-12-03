import { act, cleanup, render, screen } from '@testing-library/react'
import { useState, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PreviewSplit, useSplitPaneKind, type SplitPaneKind } from './preview-split'

function Split({ kind = null, pane, sessionLayout, children }: { kind?: SplitPaneKind | null; pane?: ReactNode; sessionLayout?: boolean; children?: ReactNode }) {
  const [percent, setPercent] = useState(58)
  return (
    <PreviewSplit kind={kind} pane={pane} percent={percent} setPercent={setPercent} sessionLayout={sessionLayout}>
      {children ?? <p>Task transcript</p>}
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
    const view = render(<Split kind="changes" pane={<p>changes pane</p>} />, { container: main })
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
    render(<Split kind="changes" pane={<p>changes pane</p>} />, { container: main })
    expect(main.querySelector<HTMLElement>('[data-slot="task-split"]')?.style.getPropertyValue('--preview-h')).toBe('720px')
    expect(screen.getByText('Task transcript')).toBeTruthy()
  })

  it('renders without a scrolling shell and does not create an observer', () => {
    const observer = vi.fn()
    vi.stubGlobal('ResizeObserver', observer)
    const { container } = render(<Split kind="changes" pane={<p>changes pane</p>} />)
    expect(container.querySelector<HTMLElement>('[data-slot="task-split"]')?.style.getPropertyValue('--preview-h')).toBe('')
    expect(observer).not.toHaveBeenCalled()
    expect(screen.getByText('Task transcript')).toBeTruthy()
  })

  it('adds no pane, divider or takeover while nothing names a pane', () => {
    render(<Split />)
    expect(screen.getByText('Task transcript').closest('[data-slot="task-main"]')?.hasAttribute('hidden')).toBe(false)
    expect(document.querySelector('[data-slot="task-split"]')?.getAttribute('data-pane')).toBe('closed')
    expect(document.querySelector('[data-slot="task-split"]')?.hasAttribute('data-takeover')).toBe(false)
    expect(screen.queryByRole('separator')).toBeNull()
    expect(document.querySelector('[data-slot="preview-pane"]')).toBeNull()
  })
})

function Kind() {
  return <span data-testid="kind">{String(useSplitPaneKind())}</span>
}

describe('PreviewSplit panes (hearsay-tools/squawk#4695)', () => {
  it('docks the Changes pane beside the task with its own resize label', () => {
    render(<Split kind="changes" pane={<p>changes pane</p>}><Kind /></Split>)
    expect(screen.getByText('changes pane').closest('[data-slot="preview-pane"]')?.getAttribute('data-kind')).toBe('changes')
    expect(screen.getByTestId('kind').textContent).toBe('changes')
    expect(document.querySelector('[data-slot="task-split"]')?.getAttribute('data-pane')).toBe('open')
    expect(screen.getByRole('separator', { name: 'Resize changes' })).toBeTruthy()
  })

  it.each(['preview', 'report'] as const)('names the divider Resize preview for the %s pane', kind => {
    render(<Split kind={kind} pane={<p>{kind} pane</p>}><Kind /></Split>)
    expect(screen.getByText(`${kind} pane`).closest('[data-slot="preview-pane"]')?.getAttribute('data-kind')).toBe(kind)
    expect(screen.getByTestId('kind').textContent).toBe(kind)
    expect(screen.getByRole('separator', { name: 'Resize preview' })).toBeTruthy()
  })

  it('names the divider after the Activity side tab, apart from Changes and Preview (hearsay-tools/squawk#4726)', () => {
    render(<Split kind="activity" pane={<p>activity pane</p>} />)
    expect(screen.getByText('activity pane').closest('[data-slot="preview-pane"]')?.getAttribute('data-kind')).toBe('activity')
    expect(screen.getByRole('separator', { name: 'Resize activity' })).toBeTruthy()
  })

  it.each([
    ['pr', 'Resize pull request'],
    ['issue', 'Resize issue'],
  ] as const)('names the divider after the linked %s tab in the pane (hearsay-tools/squawk#4727)', (kind, name) => {
    render(<Split kind={kind} pane={<p>{kind} pane</p>} />)
    expect(screen.getByText(`${kind} pane`).closest('[data-slot="preview-pane"]')?.getAttribute('data-kind')).toBe(kind)
    expect(screen.getByRole('separator', { name })).toBeTruthy()
  })

  it.each([
    ['commits', 'Resize commits'],
    ['files', 'Resize files'],
  ] as const)('names the divider after the %s side tab (hearsay-tools/squawk#4729)', (kind, name) => {
    render(<Split kind={kind} pane={<p>{kind} pane</p>} />)
    expect(screen.getByText(`${kind} pane`).closest('[data-slot="preview-pane"]')?.getAttribute('data-kind')).toBe(kind)
    expect(screen.getByRole('separator', { name })).toBeTruthy()
  })

  it('tells the main view no pane is open while the kind is null', () => {
    render(<Split><Kind /></Split>)
    expect(screen.getByTestId('kind').textContent).toBe('null')
  })

  it('keeps the main view mounted while the pane changes', () => {
    const view = render(<Split kind="changes" pane={<p>changes pane</p>}><Kind /></Split>)
    const kind = screen.getByTestId('kind')
    view.rerender(<Split kind="report" pane={<p>report pane</p>}><Kind /></Split>)
    expect(screen.getByTestId('kind')).toBe(kind)
    expect(screen.queryByText('changes pane')).toBeNull()
    expect(screen.getByText('report pane')).toBeTruthy()
    view.rerender(<Split><Kind /></Split>)
    expect(screen.getByTestId('kind')).toBe(kind)
    expect(document.querySelector('[data-slot="preview-pane"]')).toBeNull()
  })

  it('marks task-split with data-session-layout only when sessionLayout is set', () => {
    const view = render(<Split kind="changes" sessionLayout />)
    expect(document.querySelector('[data-slot="task-split"]')?.hasAttribute('data-session-layout')).toBe(true)
    view.rerender(<Split kind="changes" sessionLayout={false} />)
    expect(document.querySelector('[data-slot="task-split"]')?.hasAttribute('data-session-layout')).toBe(false)
  })
})
