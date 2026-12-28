/** Wait for the requested address and its own controls, not for a route still loading. */
export function githubSurfaceReadyJs(opts: {
  pathname: string
  issuesHref: string
  prsHref: string
}): string {
  const list = opts.pathname === opts.issuesHref || opts.pathname === opts.prsHref
  return `(() => {
    if (location.pathname !== ${JSON.stringify(opts.pathname)}) return false;
    const route = document.querySelector('[data-route="github"]');
    if (!route) return false;
    if (!${list}) return route.querySelector('[data-slot="gh-detail"]') !== null;
    if (!route.querySelector('[data-slot="gh-filter-toolbar"]') || !route.querySelector('[data-slot="gh-filter-pills"]')) return false;
    const tabs = route.querySelector('[data-slot="gh-tabs"]');
    if (!tabs) return ${opts.pathname === opts.issuesHref} && route.querySelector(${JSON.stringify(`[data-slot="gh-preview"] a[href="${opts.prsHref}"]`)}) !== null;
    return tabs.querySelector(${JSON.stringify(`a[href="${opts.issuesHref}"]`)}) !== null
      && tabs.querySelector(${JSON.stringify(`a[href="${opts.prsHref}"]`)}) !== null;
  })()`
}

/** Capture the tab strip as rendered, for navigation-failure diagnostics. On a wide page, show the preview links instead. */
export const GITHUB_TAB_MARKUP_JS =
  `document.querySelector('[data-route="github"] :is([data-slot="gh-tabs"], [data-slot="gh-list-links"])')?.outerHTML ?? ''`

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
