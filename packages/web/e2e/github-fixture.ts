import { resolve } from 'node:path'

import {
  formatGitHubNavFailure,
  GITHUB_TAB_MARKUP_JS,
  githubSurfaceReadyJs,
} from './github-nav-contract'
import { AgentBrowser, bootProjectId, readTestEnv } from './agent-browser'
import { clickInView } from './visual-ready'

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const DESKTOP = { width: 1440, height: 900 }
export interface GithubPayload {
  available: boolean
  repo?: string | undefined
  issues: Array<{ number: number; title: string; labels: string[] }>
  prs: Array<{ number: number; title: string; checks?: string | null }>
}

export { artifactsDir, DESKTOP }

/** The item's activity thread has rendered and every content image in it has loaded. The thread
 *  mounts after its own request between the description and the hand-off box, and a loading image
 *  grows its row when it arrives, so both move every control below them. Avatars are skipped: they
 *  have a fixed size and load lazily, so one below the fold never completes. Click those controls only
 *  after this (hearsay-tools/squawk#4561). A broken image never passes: its natural width stays
 *  0, so a fixture that fetches from the network fails here instead of moving a later click. */
export function waitForThread(browser: AgentBrowser): void {
  browser.waitForValue<boolean | null>(`(() => {
    const thread = document.querySelector('[data-slot="gh-thread"]');
    return thread !== null && [...thread.querySelectorAll('img:not([data-slot="gh-avatar"])')].every((image) => image.complete && image.naturalWidth > 0);
  })()`, (loaded) => loaded === true, { failure: 'the activity thread never rendered with all its images loaded' })
}

/** Open the hand-off box's workflow menu and confirm the click reached its trigger. */
export function openWorkflowMenu(browser: AgentBrowser): void {
  clickInView(browser, '[data-slot="gh-workflow-trigger"]')
  browser.waitForValue(
    `document.querySelector('[data-slot="gh-workflow-trigger"]')?.getAttribute('aria-expanded')`,
    (expanded) => expanded === 'true',
    { failure: 'the workflow trigger never opened its menu: the click reached another element' },
  )
}

/** A fresh closure per spec file; no shared browser or server-state cache. */
export async function createGitHubFixture(sessionId: string) {
  const baseUrl = readTestEnv().baseUrl
  const bootProject = await bootProjectId(baseUrl)
  const forgeAvailable = (await api<{ forge: { available: boolean } | null }>('/api/v1/health')).forge?.available === true
  const browser = AgentBrowser.open(sessionId)
  browser.setViewport(DESKTOP.width, DESKTOP.height)

  async function api<T>(path: string): Promise<T> {
    const res = await fetch(`${baseUrl}${path}`)
    if (!res.ok) throw new Error(`cezar e2e: GET ${path} answered ${res.status}`)
    return (await res.json()) as T
  }

  /** A flat route target under this server's own project prefix (multi-project spec, step 3.2):
   *  every cockpit link is scoped, and every legacy flat URL redirects onto its scoped twin. */
  const scoped = (path: string) => `/p/${bootProject}${path}`

  async function rememberGithubView(githubView: 'issues' | 'prs'): Promise<void> {
    const response = await fetch(`${baseUrl}/api/v1/ui-state`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ githubView }),
    })
    if (!response.ok) throw new Error(`cezar e2e: PUT /api/v1/ui-state answered ${response.status}`)
  }

  function githubNavFailure(target: AgentBrowser, cause: unknown): Error {
    let url = '(url unavailable)'
    let tabMarkup = ''
    try {
      url = target.url()
    } catch {
      /* session may be dead */
    }
    try {
      tabMarkup = String(target.evaluate(GITHUB_TAB_MARKUP_JS) ?? '')
    } catch {
      /* no document */
    }
    return new Error(
      formatGitHubNavFailure({
        url,
        tabMarkup,
        message: cause instanceof Error ? cause.message : String(cause),
      }),
      { cause },
    )
  }

  function waitForGitHubSurface(pathname: string, target: AgentBrowser = browser): void {
    try {
      target.waitForFunction(githubSurfaceReadyJs({ pathname, issuesHref: scoped('/github'), prsHref: scoped('/github/prs') }))
    } catch (cause) {
      throw githubNavFailure(target, cause)
    }
  }

  /** `path` may carry a query (`/github?filter=all`): the surface wait reads the pathname only.
   *  Below md a BARE `/github` is the filter index, so phone specs that want the list ask for an
   *  explicit filter (#622). */
  async function openGitHub(path: string, target: AgentBrowser = browser): Promise<void> {
    const pathname = path.split('?')[0]!
    if (pathname === '/github') await rememberGithubView('issues')
    target.goto(`${baseUrl}${scoped(path)}`)
    waitForGitHubSurface(scoped(pathname), target)
  }

  /** Click a sub-tab, then wait until the server stores the choice that click persists. Desktop
   *  only: a phone list has no tabs and changes list on the filter screen (`openGitHubFilter`).
   *
   *  The tab click PUTs `githubView` from the page (`saveGithubView`, routes/github/github.tsx)
   *  and nobody awaits it. A later `rememberGithubView` from the spec could then land BEFORE
   *  that write, and the stale view wins: the next cold load of `/github` restores `prs` and
   *  redirects to `/github/prs` (hearsay-tools/cezarion#985). Read from the page so the seam stays synchronous; the unscoped
   *  path is the boot project's, which `rememberGithubView` writes. agent-browser's `eval`
   *  awaits a returned promise and reports its settled value (a 1.5 s `setTimeout` promise
   *  returns `42` after 1508 ms), so each sample is the server's stored view, not a wrapper. */
  function clickGitHubTab(path: '/github' | '/github/prs', target: AgentBrowser = browser): void {
    const href = scoped(path)
    try {
      target.click(`[data-slot="gh-tabs"] a[href="${href}"]`)
    } catch (cause) {
      throw githubNavFailure(target, cause)
    }
    waitForGitHubSurface(href, target)
    const view = path === '/github' ? 'issues' : 'prs'
    target.waitForValue(
      `fetch('/api/v1/ui-state', { cache: 'no-store' }).then(r => r.json()).then(s => s.githubView === ${JSON.stringify(view)} || null)`,
    )
  }

  /** Change list as a phone user does, without a reload: from a list, Back to filters; then the
   *  filter screen's row. The last rows sit below the fold at 360x640, so the row is scrolled in. */
  function openGitHubFilter(filter: 'all' | 'all-prs', target: AgentBrowser = browser): void {
    const row = `[data-slot="github-filter-screen"] [data-gh-filter="${filter}"]`
    try {
      const on = target.waitForValue<'screen' | 'list' | null>(`document.querySelector('[data-slot="github-filter-screen"]') ? 'screen' : document.querySelector('[data-slot="gh-back-filters"]') ? 'list' : null`)
      if (on === 'list') target.click('[data-slot="gh-back-filters"]')
      target.waitForFunction(`document.querySelector(${JSON.stringify(row)}) !== null`)
      clickInView(target, row)
    } catch (cause) {
      throw githubNavFailure(target, cause)
    }
    waitForGitHubSurface(scoped(filter === 'all' ? '/github' : '/github/prs'), target)
  }

  return { browser, baseUrl, forgeAvailable, api, scoped, rememberGithubView, waitForGitHubSurface, openGitHub, clickGitHubTab, openGitHubFilter }
}

export type GitHubFixture = Awaited<ReturnType<typeof createGitHubFixture>>
