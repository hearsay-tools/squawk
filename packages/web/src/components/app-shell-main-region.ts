import { isTaskPathname } from '@/lib/app-shell-route'
import { getRouterBasename } from '@/lib/host-context'

/** Lock `<main>` only while BOTH the URL is a task tab AND `TaskPreviewLayout` claims it: Session
 *  shows (alone or beside the side tab), or a whole-page Preview (hearsay-tools/squawk#4695). This
 *  avoids `:has([data-route='task-thread'])` WebKit invalidation bugs across `display: contents`
 *  while leaving recovery screens like `UnknownProjectRoute` scrollable.
 *
 *  `data-route-path` and `data-route-search` name the document path and query whose route `<main>`
 *  shows. The router commits a
 *  navigation inside a React transition, after the URL has changed, so `location.pathname` can lead
 *  the page; these attributes commit with the route's content and never lead it
 *  (hearsay-tools/squawk#5286). The path carries the host basename so it compares with
 *  `location.pathname`. */
export function mainRegionProps(pathname: string, search: string, sessionLayoutOwned: boolean) {
  const locked = isTaskPathname(pathname) && sessionLayoutOwned
  return {
    'data-route-path': documentPath(pathname),
    'data-route-search': search,
    'data-session-layout': locked ? '' : undefined,
    className: locked
      ? 'col-start-1 row-start-3 min-h-0 min-w-0 overflow-hidden'
      : 'col-start-1 row-start-3 min-h-0 overflow-y-auto overscroll-contain motion-safe:max-md:[translate:var(--station-shift,none)] motion-safe:max-md:transition-[translate] motion-safe:max-md:duration-200 motion-safe:max-md:ease-out motion-safe:max-md:peer-data-[slot=station-swipe]/station:duration-0',
  }
}

/** The document path of a router path: the host basename joined to it. The host root is both
 *  `/h/<id>` and `/h/<id>/`, and the router names both `/`, so the root keeps the URL's own form. */
function documentPath(pathname: string): string {
  const basename = getRouterBasename()
  if (basename === undefined) return pathname
  if (pathname === '/' && window.location.pathname === basename) return basename
  return `${basename}${pathname}`
}
