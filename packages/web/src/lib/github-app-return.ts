/**
 * The return from GitHub after the user created an App there (spec 2026-12-23-github-logins). GitHub
 * puts a code in the address that gives the private key of the App. The router and `last-location.ts`
 * save page addresses, so `main.tsx` calls this before the app starts. The code stays in the memory of
 * this page until the settings page has sent it.
 */
export interface GithubAppReturn { code: string; state: string }

const SETTINGS_PAGE_RE = /\/p\/[^/]+\/settings\/github-login\/?$/

let pending: (GithubAppReturn & { pathname: string }) | undefined

/** Take the code out of the address. The entry of the browser history is replaced, so Back does not send it again. */
export function captureGithubAppReturn(): void {
  const { pathname, search } = window.location
  if (!SETTINGS_PAGE_RE.test(pathname)) return
  const params = new URLSearchParams(search)
  const code = params.get('code')
  const state = params.get('state')
  if (code === null && state === null) return
  window.history.replaceState(window.history.state, '', pathname)
  if (code && state) pending = { pathname, code, state }
}

/** The return that this settings page has not finished. */
export function pendingGithubAppReturn(): GithubAppReturn | undefined {
  return pending?.pathname === window.location.pathname ? { code: pending.code, state: pending.state } : undefined
}

export function forgetGithubAppReturn(): void { pending = undefined }

/** Where GitHub returns to. The query and the fragment can hold something private, so they are not in it. */
export function githubAppReturnAddress(): string { return `${window.location.origin}${window.location.pathname}` }
