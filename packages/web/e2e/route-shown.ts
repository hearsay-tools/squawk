import type { AgentBrowser } from './agent-browser'

/**
 * The document path and query (`pathname + search`) whose route the shell's `<main>` shows, or
 * null while the URL leads the page.
 *
 * `BrowserRouter` commits a navigation inside a React transition, after the URL has changed, so
 * an urgent update can still paint the old route under the new URL (hearsay-tools/squawk#5271).
 * `data-route-path` and `data-route-search` commit with the route's content, so a URL read through
 * them is a route that is on screen, not one that is on its way. URL and attributes are read in
 * one snapshot: either alone can be stale against the other.
 */
export const SHOWN_URL = `(() => {
  const main = document.querySelector('[data-slot="main"]');
  const path = main?.dataset.routePath;
  const search = main?.dataset.routeSearch;
  return path === location.pathname && search === location.search ? path + search : null;
})()`

type Match = string | ((value: string) => boolean)

function shown(browser: AgentBrowser, part: (url: string) => string, match: Match): string {
  const test = typeof match === 'string' ? (value: string) => value === match : match
  const url = browser.waitForValue(SHOWN_URL, (value): value is string => typeof value === 'string' && test(part(value)), {
    failure: `the page did not show ${typeof match === 'string' ? match : 'the expected route'}`,
  })
  return part(url)
}

/**
 * Wait until the page shows the route whose path is `match` (an exact path, or a test on it) and
 * return that path. Use it, never a bare `location.pathname` wait, before reading what the new
 * route renders; `e2e-wait-discipline` flags the bare wait as `url-only-wait`.
 */
export function pathShown(browser: AgentBrowser, match: Match): string {
  return shown(browser, url => url.split('?')[0] ?? url, match)
}

/** {@link pathShown} for the query: wait until the shown route's `location.search` is `match`. */
export function searchShown(browser: AgentBrowser, match: Match): string {
  return shown(browser, url => url.includes('?') ? url.slice(url.indexOf('?')) : '', match)
}

/** {@link pathShown} for path and query together (`pathname + search`). */
export function urlShown(browser: AgentBrowser, match: Match): string {
  return shown(browser, url => url, match)
}
