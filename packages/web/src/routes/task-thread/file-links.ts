import { createContext } from 'react'
import { isHtmlPath } from '@/lib/html-report'

/** The project a file link may be stamped with is the run's OWNER — never a viewer/boot project
 * (#925). `TaskFileScope` fills it from the matched `/p/:projectId` route; a scoped publication supplies its own owner. */
export type TaskFileContextValue = {
  runId: string
  projectId?: string | undefined
  basePath?: string
  screenRoutes?: readonly string[] | undefined
}
export const TaskFileContext = createContext<TaskFileContextValue | null>(null)

const ARTIFACT_ID = /^[0-9a-f-]{36}$/i
/** A publication link `hsq artifact publish` prints for its owner: `/p/<owner>/tasks/<run>/files?artifact=<id>`. */
const SCOPED_ARTIFACT = /^(\/p\/[^/?#]+\/tasks\/[^/?#]+)\/files\?(artifact=[^&#]*)$/

function onlyArtifact(query: string): boolean {
  const params = new URLSearchParams(query)
  return [...params.keys()].length === 1 && ARTIFACT_ID.test(params.get('artifact') ?? '')
}

/** Inline previews are limited to publications of the current task, never arbitrary file paths. */
export function taskImageArtifact(src: string, { projectId, runId }: TaskFileContextValue): string | null {
  if (!projectId) return null
  const files = `/tasks/${encodeURIComponent(runId)}/files?artifact=`
  const scoped = `/p/${encodeURIComponent(projectId)}${files}`
  const id = src.startsWith(scoped) ? src.slice(scoped.length) : src.startsWith(files) ? src.slice(files.length) : ''
  return ARTIFACT_ID.test(id) ? id : null
}

const COCKPIT_PATH = /^\/(?:api|p|needs-you|working|finished|tools|tasks|new|settings|skills|workflows|git|github)(?:\/|[?#]|$)/

function matchesScreenRoute(href: string, screenRoutes: readonly string[] | undefined): boolean {
  if (!screenRoutes?.length) return false
  for (const route of screenRoutes) {
    if (route.length <= 1 || !route.startsWith('/') || route.endsWith('/')) continue
    if (href === route) return true
    if (href.startsWith(route)) {
      const next = href[route.length]
      if (next === '/' || next === '?' || next === '#') return true
    }
  }
  return false
}

/** The literal file path a non-cockpit destination names, or null when it names none. */
function localPath(href: string, basePath: string | undefined): string | null {
  const windows = /^[a-z]:[\\/]/i.test(href)
  const fileUrl = /^file:/i.test(href)
  if (!windows && /^[a-z][a-z\d+.-]*:/i.test(href) && !fileUrl) return null
  // Markdown destinations are URI-encoded; query selectors carry literal paths.
  // File URLs retain their own encoding for the server's fileURLToPath parser.
  const path = fileUrl ? href : decodeURIComponent(href)
  if (/[\u0000-\u001f]/.test(path)) return null
  if (!basePath || path.startsWith('/') || windows || fileUrl) return path
  const base = basePath.replaceAll('\\', '/')
  return base.slice(0, base.lastIndexOf('/') + 1) + path
}

/** Classify before the Markdown sanitizer drops file: URLs; never broaden its protocol list. */
export function taskFileHref(destination: string, context: TaskFileContextValue): string | null {
  if (!destination || /[\u0000-\u001f]/.test(destination) || destination.startsWith('#') || destination.startsWith('//')) return null
  try { decodeURIComponent(destination) } catch { return null }
  // Split before decoding: %23 belongs to the filename; a literal # starts a fragment.
  const fragmentAt = destination.indexOf('#')
  const href = fragmentAt < 0 ? destination : destination.slice(0, fragmentAt)
  const fragment = fragmentAt < 0 ? '' : destination.slice(fragmentAt)
  // Scoped publications supply their own owner, independent of the viewing thread.
  const scoped = SCOPED_ARTIFACT.exec(href)
  if (scoped && onlyArtifact(scoped[2]!)) return `${scoped[1]}/report?${scoped[2]}${fragment}`
  if (!context.projectId) return null
  const prefix = `/p/${encodeURIComponent(context.projectId)}`
  const files = `/tasks/${encodeURIComponent(context.runId)}/files`
  const reader = `/tasks/${encodeURIComponent(context.runId)}/report`
  // Older transcripts can name a publication of this very task without the project.
  if (href.startsWith(`${files}?artifact=`) && onlyArtifact(href.slice(files.length + 1))) {
    return prefix + reader + href.slice(files.length) + fragment
  }
  if (COCKPIT_PATH.test(href) || matchesScreenRoute(href, context.screenRoutes)) return null
  const path = localPath(href, context.basePath)
  if (path === null) return null
  return `${prefix}${isHtmlPath(path) ? reader : files}?path=${encodeURIComponent(path)}${fragment}`
}

/** A file link's path as the task's changes name it: relative to the worktree, without a leading `./`. */
export function worktreeRelative(path: string, worktree: string | undefined): string {
  const clean = path.replace(/^\.\//, '')
  if (!worktree) return clean
  const root = `${worktree.replace(/\/+$/, '')}/`
  return clean.startsWith(root) ? clean.slice(root.length) : clean
}
