import { useState, type ComponentPropsWithoutRef, type MouseEvent } from 'react'
import { useHref, useInRouterContext, useLocation, useNavigate, type Location, type NavigateFunction } from 'react-router'
import { useHostScope } from '@/api/project-scope-context'
import { hostPrefixedHref } from '@/lib/host-context'
import { pageEntryKey } from '@/lib/new-task-panel'
import { LinkSafetyDialog } from './link-safety-dialog'
import { useSplitWorkbench, type SplitWorkbench } from './preview/preview-state'

type Props = ComponentPropsWithoutRef<'a'> & { internal: boolean }
const LINK = 'text-accent-text underline underline-offset-2'

/** Contextual Markdown still confirms every link that was not resolved to this task. */
export function TaskLink({ href, children, internal, ...props }: Props) {
  const [open, setOpen] = useState(false)
  const routed = useInRouterContext()
  const hostId = useHostScope()
  if (!href) return <span>{children}</span>
  if (internal && hostId !== undefined) return <a {...props} href={hostPrefixedHref(hostId, href)} data-streamdown="link" className={LINK}>{children}</a>
  if (internal) return routed ? <RoutedLink {...props} href={href}>{children}</RoutedLink> : <a {...props} href={href} data-streamdown="link" className={LINK}>{children}</a>
  return <>
    <a {...props} href={href} data-streamdown="link" className={`cursor-pointer ${LINK}`} onClick={event => { event.preventDefault(); setOpen(true) }}>{children}</a>
    <LinkSafetyDialog isOpen={open} url={href} onClose={() => setOpen(false)} onConfirm={() => { window.open(href, '_blank', 'noreferrer'); setOpen(false) }} />
  </>
}

/** A resolved link navigates inside the app: no reload, so Back returns to the mounted source
 *  view with its restored scroll (hearsay-tools/cezarion#2400). Modified clicks stay native. In
 *  the split workbench, a link to a changed file reveals it in the Changes pane instead. */
function RoutedLink({ href, children, ...props }: ComponentPropsWithoutRef<'a'> & { href: string }) {
  const navigate = useNavigate()
  const location = useLocation()
  const resolvedHref = useHref(href)
  const workbench = useSplitWorkbench()
  return <a {...props} href={resolvedHref} data-streamdown="link" className={LINK} onClick={event => {
    if (!revealInWorkbench(event, workbench, href)) followInApp(event, navigate, href, location)
  }}>{children}</a>
}

/** True when the split workbench took a plain click on a Files link to a changed file. */
export function revealInWorkbench(event: MouseEvent<HTMLAnchorElement>, workbench: SplitWorkbench | null, href: string): boolean {
  if (!workbench?.showing || !plainClick(event)) return false
  const url = new URL(href, window.location.origin)
  const path = /\/files\/?$/.test(url.pathname) ? url.searchParams.get('path') : null
  if (!path || !workbench.revealChange(path)) return false
  event.preventDefault()
  return true
}

const plainClick = (event: MouseEvent<HTMLAnchorElement>) => event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey

/** A plain primary click navigates in the app; modified clicks (new tab, new window) stay native.
 *  The source view travels in the entry's state, so the reader's Back can return to it. */
export function followInApp(event: MouseEvent<HTMLAnchorElement>, navigate: NavigateFunction, href: string, from: Location): void {
  if (!plainClick(event)) return
  event.preventDefault()
  void navigate(href, { state: { readerFrom: from.pathname + from.search, filesRestoreKey: pageEntryKey(from) } })
}
