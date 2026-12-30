import { createContext, useContext, useRef, type ComponentProps, type MouseEvent, type ReactNode } from 'react'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import type { RepoBase } from '@/lib/github-repo-base'
import { isOwnRepoReference, taskItemTabs } from '@/lib/tasks-table'
import { useTaskRepoBase } from '@/api/queries'
import { useProjectPath } from '@/lib/project-router'
import { worktreeRelative } from './file-links'
import { DecisionPane } from './preview/decision-pane'
import { evidenceOrigin } from './preview/decision-focus'
import type { Evidence } from './preview/decision-target'
import { SplitWorkbenchContext, useSplitWorkbench } from './preview/preview-state'
import { TaskLink } from './task-link'

type Source =
  | { type: 'pr'; number: number; url: string; repo: RepoBase | undefined }
  | { type: 'review'; path: string; changed: boolean | undefined; thread: string }
  | { type: 'internal'; href: string }

/** Only already-resolved internal links enter here. In particular a URL typed in Markdown
 * cannot become a trusted task link just because it looks like one. */
export function resolveEvidence(run: ApiRun, root: string, source: Source): Evidence | undefined {
  if (source.type === 'pr') {
    const { number, url, repo } = source
    const own = isOwnRepoReference({ kind: 'PR', number, url }, repo)
    if (own && taskItemTabs(run, repo).some(tab => tab.kind === 'pr' && tab.number === number)) return { to: `${root}/pr/${number}` }
    return undefined
  }
  if (source.type === 'review') {
    const { path, thread } = source
    return { path, thread, to: source.changed === false ? filesPath(root, path) : `${root}/changes` }
  }
  const url = new URL(source.href, window.location.origin)
  if (url.pathname !== `${root}/report` && url.pathname !== `${root}/files`) return undefined
  const path = url.searchParams.get('path')
  if (path && url.pathname === `${root}/report`) return { to: source.href }
  if (path) return { to: `${root}/changes`, path: worktreeRelative(path, run.worktreePath) }
  if (url.searchParams.has('artifact')) return { to: source.href }
  return undefined
}

export const filesPath = (root: string, path: string) => `${root}/files?path=${encodeURIComponent(path)}`

const Links = createContext<ApiRun | null>(null)

/** The frame and the live form are separate React trees even when they share a DOM parent. */
export function DecisionLinks({ run, children }: { run: ApiRun; children: ReactNode }) {
  const pane = useContext(DecisionPane)
  return <Links.Provider value={pane?.wide ? run : null}>{children}</Links.Provider>
}

export function useDecisionRun() {
  return useContext(Links)
}

function plain(event: MouseEvent) {
  return event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
}

/** The caller keeps its native href for modified clicks and copying. */
export function useEvidence(source: Source) {
  const pane = useContext(DecisionPane)
  const run = useDecisionRun()
  const scoped = useProjectPath()
  const target = run && pane && resolveEvidence(run, String(scoped(pane.session)), source)
  if (!target || !pane) return {}
  const click = (event: MouseEvent) => {
    if (!plain(event)) return
    event.preventDefault()
    event.stopPropagation()
    const link = (event.target as Element).closest('a')
    if (link) pane.open({ ...target, origin: evidenceOrigin(link) })
  }
  return { target, click }
}

export function DecisionPullRequest({ number, url, children }: { number: number; url: string; children: ReactNode }) {
  const { repoBase } = useTaskRepoBase(useDecisionRun(), url)
  const { click } = useEvidence({ type: 'pr', number, url, repo: repoBase })
  return click ? <span className="contents" onClickCapture={click}>{children}</span> : children
}

/** TaskLink itself decides whether this is an ordinary click. The workbench here can open
 * Changes before its view exists. The reader route (HTML or publication) has no workbench seam. */
function InternalEvidence({ href, children }: { href: string; children: ReactNode }) {
  const trigger = useRef<HTMLAnchorElement | null>(null)
  const workbench = useSplitWorkbench()
  const pane = useContext(DecisionPane)!
  const { target, click } = useEvidence({ type: 'internal', href })
  if (!target?.path || !workbench) {
    return <TaskLink internal href={href} onClickCapture={click}>{children}</TaskLink>
  }
  return <SplitWorkbenchContext.Provider value={{ ...workbench, showing: true, revealChange() {
    if (!trigger.current) return false
    pane.open({ ...target, origin: evidenceOrigin(trigger.current) })
    return true
  } }}>
    <TaskLink internal href={href} onClickCapture={event => { trigger.current = event.currentTarget }}>{children}</TaskLink>
  </SplitWorkbenchContext.Provider>
}

export function DecisionTaskLink(props: ComponentProps<typeof TaskLink>) {
  const run = useDecisionRun()
  return run && props.internal && props.href
    ? <InternalEvidence href={props.href}>{props.children}</InternalEvidence>
    : <TaskLink {...props} />
}
