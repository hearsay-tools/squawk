/** Predicate for waiting until the GitHub route is on screen at `pathname`: a detail page
 *  (hearsay-tools/squawk#4417), a desktop list that owns the Issues/PRs tabs, or a phone list,
 *  which renders the filter toolbar and no tabs. */
export function githubSurfaceReadyJs(opts: {
  pathname: string
  issuesHref: string
  prsHref: string
}): string {
  return `(() => {
    if (location.pathname !== ${JSON.stringify(opts.pathname)}) return false;
    if (document.querySelector('[data-route="github"] [data-slot="gh-detail"]')) return true;
    const tabs = document.querySelector('[data-route="github"] [data-slot="gh-tabs"]');
    if (!tabs) return document.querySelector('[data-route="github"] [data-slot="gh-filter-toolbar"]') !== null;
    return tabs.querySelector(${JSON.stringify(`a[href="${opts.issuesHref}"]`)}) !== null
      && tabs.querySelector(${JSON.stringify(`a[href="${opts.prsHref}"]`)}) !== null;
  })()`
}

/** Capture the tab strip as rendered, for navigation-failure diagnostics. Empty on a phone list. */
export const GITHUB_TAB_MARKUP_JS =
  `document.querySelector('[data-route="github"] [data-slot="gh-tabs"]')?.outerHTML ?? ''`

export function formatGitHubNavFailure(opts: {
  url: string
  tabMarkup: string
  message: string
}): string {
  return [
    opts.message,
    `active URL: ${opts.url}`,
    `tab markup: ${opts.tabMarkup || '(none)'}`,
  ].join('\n')
}
