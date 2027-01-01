import { getApiBaseUrl, setApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'

/**
 * Single owner of host-prefix derivation for the multi-host cockpit (spec
 * `.ai/specs/2026-11-30-multi-host-cockpit.md` § Architecture 4, hearsay-tools/squawk#4540).
 *
 * At boot (`main.tsx`), `initHostContext` reads the initial pathname once:
 * - For `/h/<hostId>` or `/h/<hostId>/…`: sets the active API base to
 *   `<mainApiBase>/api/v1/hosts/<hostId>` and the router basename to `/h/<hostId>`.
 * - For everything else (the local server): keeps the API base at `<mainApiBase>` and no
 *   router basename.
 *
 * Nothing else reads `window.location.pathname` to derive the host. Per-host storage
 * (`host-storage.ts`), socket guards, and appearance routing derive the active host from the
 * same value that sets the API base (`getApiBaseUrl()`).
 */

export const HOST_PATH_PREFIX = '/h/'
export const HOST_GATEWAY_SEGMENT = '/api/v1/hosts/'

const HOST_PATH_RE = /^\/h\/([^/]+)(?=\/|$)/
const HOST_API_BASE_RE = /(?:^|\/)api\/v1\/hosts\/([^/]+)$/

export interface ParsedHostPath {
  hostId: string
  basename: string
}

export interface HostContextInitResult {
  hostId: string | null
  basename: string | undefined
  apiBase: string
  mainApiBase: string
}

let mainApiBaseUrl = ''
let rawRouterBasename: string | undefined

function stripTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, '')
}

function safeDecodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    return segment
  }
}

/** Extract `{ hostId, basename }` from a cockpit URL pathname, or `null` at the local root. */
export function parseHostFromPathname(pathname: string): ParsedHostPath | null {
  const match = HOST_PATH_RE.exec(pathname)
  if (!match) return null
  const rawSegment = match[1]!
  const hostId = safeDecodeSegment(rawSegment)
  return { hostId, basename: `/h/${rawSegment}` }
}

/** Derive the active host id from the configured API base (`getApiBaseUrl()`). */
export function deriveHostIdFromApiBase(apiBase: string): string | null {
  const normalized = stripTrailingSlashes(apiBase)
  if (!normalized) return null
  const match = HOST_API_BASE_RE.exec(normalized)
  if (!match) return null
  return safeDecodeSegment(match[1]!)
}

/**
 * Configure the API base and main-server base once at boot from the page pathname and the
 * build/meta API base.
 */
export function initHostContext(opts: {
  pathname: string
  mainApiBase?: string | undefined
}): HostContextInitResult {
  mainApiBaseUrl = stripTrailingSlashes(opts.mainApiBase ?? '')
  const parsed = parseHostFromPathname(opts.pathname)
  if (!parsed) {
    rawRouterBasename = undefined
    setApiBaseUrl(mainApiBaseUrl)
    return {
      hostId: null,
      basename: undefined,
      apiBase: mainApiBaseUrl,
      mainApiBase: mainApiBaseUrl,
    }
  }
  rawRouterBasename = parsed.basename
  const apiBase = `${mainApiBaseUrl}${HOST_GATEWAY_SEGMENT}${encodeURIComponent(parsed.hostId)}`
  setApiBaseUrl(apiBase)
  return {
    hostId: parsed.hostId,
    basename: parsed.basename,
    apiBase,
    mainApiBase: mainApiBaseUrl,
  }
}

/** The main server's API base (never carrying `/api/v1/hosts/<hostId>`). */
export function getMainApiBaseUrl(): string {
  return mainApiBaseUrl
}

/** Set the main server's API base directly (used by tests that also call `setApiBaseUrl`). */
export function setMainApiBaseUrl(url: string): void {
  mainApiBaseUrl = stripTrailingSlashes(url)
}

/** The active remote host id, derived from the configured API base, or `null` on the local server. */
export function getActiveHostId(): string | null {
  return deriveHostIdFromApiBase(getApiBaseUrl())
}

/** True when the cockpit is mounted under a remote host prefix (`/h/<hostId>/…`). */
export function isHostPrefixed(): boolean {
  return getActiveHostId() !== null
}

/** The React Router `basename` for the active host, or `undefined` on the local server. */
export function getRouterBasename(): string | undefined {
  const hostId = getActiveHostId()
  if (hostId === null) return undefined
  if (rawRouterBasename && parseHostFromPathname(`${rawRouterBasename}/`)?.hostId === hostId) {
    return rawRouterBasename
  }
  return `/h/${encodeURIComponent(hostId)}`
}

/** Full-page URL to a host's cockpit home (`/` for local, `/h/<hostId>/` for a remote host). */
export function hostHomeHref(hostId: string | null): string {
  return hostId === null ? '/' : `/h/${encodeURIComponent(hostId)}/`
}

/** Full-page URL to a specific project on a host. */
export function hostProjectHref(hostId: string | null, projectId: string): string {
  const projectPath = `/p/${encodeURIComponent(projectId)}/`
  return hostId === null ? projectPath : `/h/${encodeURIComponent(hostId)}${projectPath}`
}

/** Full-page URL to a project's new-task composer on a host (`/h/<hostId>/p/<projectId>/new`). */
export function hostNewTaskHref(hostId: string | null, projectId: string): string {
  const newPath = `/p/${encodeURIComponent(projectId)}/new`
  return hostId === null ? newPath : `/h/${encodeURIComponent(hostId)}${newPath}`
}

/** Full-page URL to a specific task on a host (`/h/<hostId>/p/<projectId>/tasks/<runId>`). */
export function hostTaskHref(hostId: string, projectId: string, runId: string): string {
  return `/h/${encodeURIComponent(hostId)}/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(runId)}`
}

/** Prefix a root-relative in-app path with `/h/<hostId>` for full-page navigation to a remote host. */
export function hostPrefixedHref(hostId: string, path: string): string {
  const normalized = path.startsWith('/') ? path : `/${path}`
  return `/h/${encodeURIComponent(hostId)}${normalized}`
}

/** Reset module state for test isolation. */
export function resetHostContextForTests(): void {
  mainApiBaseUrl = ''
  rawRouterBasename = undefined
  setApiBaseUrl('')
}

/** Identify the main server even on a direct visit. Local servers can share a name but not a port. */
export function localHostLabel(): string {
  return globalThis.location?.host || 'This server'
}

/** This is a workspace scope, not the clearable `host` facet of the task lists. */
export function localWorkspace(search: URLSearchParams | string): boolean {
  if (!search) return false
  const params = typeof search === 'string' ? new URLSearchParams(search) : search
  return params.get('scope') === 'local' && !isHostPrefixed()
}

/** Retain the host when moving between stations. Explicit project and picker targets stand alone. */
export function workspaceStationPath(to: string, local: boolean): string {
  return local && /^\/(needs-you|working|finished)$/.test(to) ? `${to}?scope=local` : to
}
