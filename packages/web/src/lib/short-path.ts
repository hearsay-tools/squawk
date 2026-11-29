/**
 * Shorten an absolute path for display (hearsay-tools/squawk#4380): a path inside the active
 * project reads `./…` relative to its root, and any other path under the server user's home reads
 * `~/…`. The project root wins when it sits under home, because it is the nearer base. Callers keep
 * the full path in the element's title and in anything the user copies.
 */
export interface PathBases {
  /** The server user's home folder (`WorkspaceConfigResponse.homeDir`), or null when unknown. */
  home: string | null
  /** The active project's root, or null outside a project. */
  root: string | null
}

const NO_BASES: PathBases = { home: null, root: null }

/** The part of `path` after `base`, or null unless `path` is `base` or sits under it on a segment
 *  boundary (`/home/al` is not a base of `/home/alice`). A root `/` or an empty base never matches. */
function relativeTo(path: string, base: string | null): { rest: string; separator: string } | null {
  if (!base) return null
  const separator = base.includes('\\') && !base.includes('/') ? '\\' : '/'
  const trimmed = base.endsWith(separator) ? base.slice(0, -1) : base
  if (trimmed === '' || /^[A-Za-z]:$/.test(trimmed)) return null
  if (path === trimmed || path === `${trimmed}${separator}`) return { rest: '', separator }
  return path.startsWith(`${trimmed}${separator}`) ? { rest: path.slice(trimmed.length + 1), separator } : null
}

export function shortPath(path: string, bases: PathBases = NO_BASES): string {
  const inRoot = relativeTo(path, bases.root)
  if (inRoot !== null) return inRoot.rest === '' ? '.' : `.${inRoot.separator}${inRoot.rest}`
  const inHome = relativeTo(path, bases.home)
  if (inHome !== null) return inHome.rest === '' ? '~' : `~${inHome.separator}${inHome.rest}`
  return path
}
