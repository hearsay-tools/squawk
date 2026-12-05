import type { UseQueryResult } from '@tanstack/react-query'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { RepoCommitPayload } from '@open-mercato/cezar-api-client'

import { CommitDetail } from './commit-detail'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const loaded = (sha: string) =>
  ({
    isPending: false,
    isError: false,
    data: { sha, subject: `Commit ${sha}`, author: 'Ada', when: '2 hours ago', files: [], stat: { adds: 0, dels: 0, files: 0 } },
  }) as unknown as UseQueryResult<RepoCommitPayload, Error>

/** The pane inside the shell's scroller, with its top `paneTop` px from the scroller's top. */
function renderPane(sha: string, paneTop: number) {
  const scrollIntoView = vi.fn()
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const top = this.getAttribute('data-slot') === 'main' ? 0 : paneTop
    return { top, bottom: top + 600, left: 0, right: 100, width: 100, height: 600, x: 0, y: top, toJSON: () => ({}) }
  })
  HTMLElement.prototype.scrollIntoView = scrollIntoView
  const view = render(
    <main data-slot="main">
      <CommitDetail commit={loaded(sha)} sha={sha} slot="repo-commit-preview" />
    </main>,
  )
  const select = (next: string) =>
    view.rerender(
      <main data-slot="main">
        <CommitDetail commit={loaded(next)} sha={next} slot="repo-commit-preview" />
      </main>,
    )
  return { scrollIntoView, select }
}

describe('CommitDetail', () => {
  it('scrolls a new selection into view when the pane top sits above the visible area', () => {
    const { scrollIntoView, select } = renderPane('a1', -400)
    // The first render is the page arriving: the shell owns that offset.
    expect(scrollIntoView).not.toHaveBeenCalled()
    select('b2')
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView.mock.calls[0]?.[0]).toMatchObject({ block: 'start' })
  })

  it('scrolls a new selection into view when the pane top sits below the visible area, as under a stacked commit list (hearsay-tools/squawk#4729)', () => {
    const { scrollIntoView, select } = renderPane('a1', 900)
    expect(scrollIntoView).not.toHaveBeenCalled()
    select('b2')
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView.mock.calls[0]?.[0]).toEqual({ block: 'start', behavior: 'auto' })
  })

  it('reveals the first selection once when the URL named it and the list has its rows, as a deep link below a stacked list (hearsay-tools/squawk#4729)', () => {
    const scrollIntoView = vi.fn()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const top = this.getAttribute('data-slot') === 'main' ? 0 : 900
      return { top, bottom: top + 600, left: 0, right: 100, width: 100, height: 600, x: 0, y: top, toJSON: () => ({}) }
    })
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    const tree = (arrival: boolean) => <main data-slot="main"><CommitDetail commit={loaded('a1')} sha="a1" slot="task-commit-preview" revealOnArrival={arrival} /></main>
    const view = render(tree(false))
    expect(scrollIntoView).not.toHaveBeenCalled()
    view.rerender(tree(true))
    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: 'start', behavior: 'auto' })
    view.rerender(tree(false))
    view.rerender(tree(true))
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it('clips its corners without becoming a scroll container, so the file headers can stick', () => {
    renderPane('a1', 0)
    const pane = document.querySelector('[data-slot="repo-commit-preview"]')!
    expect(pane.className).toContain('overflow-clip')
    expect(pane.className).not.toContain('overflow-hidden')
  })

  it('reveals against the nearest pane that scrolls on its own, else the shell main', () => {
    // The pane sits below the shell main's top (0) but above the side pane's top (200).
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const top = this.hasAttribute('data-scroll-root') ? 200 : this.getAttribute('data-slot') === 'main' ? 0 : 100
      return { top, bottom: top + 600, left: 0, right: 100, width: 100, height: 600, x: 0, y: top, toJSON: () => ({}) }
    })
    const scrollIntoView = vi.fn()
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    const tree = (sha: string, sidePane: boolean) => {
      const detail = <CommitDetail commit={loaded(sha)} sha={sha} slot="task-commit-detail" />
      return <main data-slot="main">{sidePane ? <div data-scroll-root>{detail}</div> : detail}</main>
    }
    const inMain = render(tree('a1', false))
    inMain.rerender(tree('b2', false))
    expect(scrollIntoView).not.toHaveBeenCalled()
    inMain.unmount()
    const inSidePane = render(tree('a1', true))
    inSidePane.rerender(tree('b2', true))
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it('leaves the scroll alone when the pane top is already visible', () => {
    const { scrollIntoView, select } = renderPane('a1', 40)
    select('b2')
    expect(scrollIntoView).not.toHaveBeenCalled()
  })

  it('reveals a pane top that sits under a sticky run header, which pads the scroller', () => {
    const { scrollIntoView, select } = renderPane('a1', 40)
    document.querySelector<HTMLElement>('[data-slot="main"]')!.style.scrollPaddingTop = '96px'
    select('b2')
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView.mock.calls[0]?.[0]).toMatchObject({ block: 'start' })
  })
})
