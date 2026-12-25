import { expect } from 'vitest'

import type { AgentBrowser } from './agent-browser'
import { waitForSettledSample } from './visual-ready'

/** The page width from which `section-page.css` draws the list as the first column. */
const LIST_FROM = 900
/** The gutters of a page at `md` and up (`--page-shell-gutter`, both sides). */
const PAGE_GUTTERS = 72

type SectionPageFacts = { page: number; content: number; list: boolean; picker: boolean; overflow: boolean }

const factsJs = (list: string, picker: string) => `(() => {
  const page = document.querySelector('[data-slot="section-page"]');
  const frame = page?.querySelector('[data-slot="page-shell-frame"]');
  const list = page?.querySelector(${JSON.stringify(`[data-slot="section-page-list"] ${list}`)});
  const picker = page?.querySelector(${JSON.stringify(picker)});
  if (!frame || !list || !picker) return null;
  // Reachable: at least one of its links has a box, so the tab order and the accessibility tree have it.
  const reachable = (box) => [...box.querySelectorAll('a, summary')].some((el) => el.getClientRects().length > 0);
  return { page: page.clientWidth, content: Math.round(frame.getBoundingClientRect().width), list: reachable(list), picker: reachable(picker),
    overflow: document.documentElement.scrollWidth > innerWidth };
})()`

/**
 * Settings, Git and GitHub draw their section list or their picker by the width of the page, never
 * both (hearsay-tools/squawk#5570). `ready` names an element of the loaded section.
 */
export function expectSectionPage(browser: AgentBrowser, { url, ready, list, picker, shot }: {
  url: string
  ready: string
  list: string
  picker: string
  /** The path stem of the wide and phone screenshots. */
  shot: string
}): void {
  const sample = () => waitForSettledSample<SectionPageFacts>(browser, factsJs(list, picker))
  browser.setViewport(1440, 900)
  browser.goto(url)
  browser.waitForFunction(`document.querySelector(${JSON.stringify(ready)}) !== null`)
  const wide = sample()
  expect(wide).toMatchObject({ list: true, picker: false, overflow: false })
  // The rail and the sidebar take the rest of the window.
  const chrome = 1440 - wide.page

  // The page's own width decides: the picker stays one pixel below the limit, on a desktop window.
  browser.setViewport(LIST_FROM + chrome, 900)
  expect(sample()).toMatchObject({ page: LIST_FROM, list: true, picker: false, overflow: false })
  browser.setViewport(LIST_FROM + chrome - 1, 900)
  expect(sample()).toMatchObject({ page: LIST_FROM - 1, list: false, picker: true, overflow: false })

  // With the rail and the sidebar beside it, a narrow page keeps its full content width.
  for (const width of [1024, 768]) {
    browser.setViewport(width, 900)
    const page = width - chrome
    expect(sample(), `${width}px window`).toEqual({ page, content: page - PAGE_GUTTERS, list: false, picker: true, overflow: false })
  }

  for (const theme of ['light', 'dark'] as const) {
    browser.evaluate(`document.documentElement.classList.remove('light', 'dark'); document.documentElement.classList.add('${theme}')`)
    browser.setViewport(1440, 900)
    expect(sample(), theme).toMatchObject({ list: true, picker: false, overflow: false })
    browser.screenshot(`${shot}-1440-${theme}.png`, { viewport: true })
    browser.setViewport(390, 844)
    expect(sample(), theme).toMatchObject({ list: false, picker: true, overflow: false })
    browser.screenshot(`${shot}-390-${theme}.png`, { viewport: true })
  }
}
