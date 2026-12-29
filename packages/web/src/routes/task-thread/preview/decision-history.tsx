import { startTransition, createContext, useCallback, useContext, useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { parsePath, UNSAFE_NavigationContext, useHref, useLocation, type NavigateOptions, type To } from 'react-router'
import { useNavigate, useProjectPath } from '@/lib/project-router'

export interface Visit { id: string; root: string; pending: Set<string> }
export const VisitContext = createContext<Visit | null>(null)

/** A bookmark has no marker. A marked entry needs the same live visit, even on POP. */
export function useDecisionHistory(session: string, wide: boolean, saved: boolean) {
  const { key, state } = useLocation()
  const { navigator } = useContext(UNSAFE_NavigationContext)
  const root = useHref(useProjectPath()(session))
  const navigate = useNavigate()
  const marker = (state as { decisionVisit?: unknown } | null)?.decisionVisit
  const [live, setLive] = useState<Visit | null>(null)
  const visit = wide && live?.root === root && live.id === marker ? live : null
  useLayoutEffect(() => { if (!visit && live) setLive(null) }, [visit, live])
  const close = useCallback(() => {
    // A detail read must not replace a click that has already changed the address.
    const current = (navigator as { location?: { key: string } }).location
    if (!current || current.key === key) void navigate(session, { replace: true })
  }, [navigator, key, session, navigate])
  function open(to: string, pending: Set<string>) {
    if (saved) return void navigate(to)
    const next = visit ?? { id: String(Math.random()), root, pending }
    startTransition(() => {
      setLive(next)
      void navigate(to, { state: { decisionVisit: next.id } })
    })
  }
  return { visit, close, open, expired: typeof marker === 'string' && !visit }
}

/** Only the tab row and pane inherit the marker. In particular Session keeps its own links. */
export function PaneNavigation({ children }: { children: ReactNode }) {
  const visit = useContext(VisitContext)
  const navigation = useContext(UNSAFE_NavigationContext)
  const value = useMemo(() => {
    if (!visit) return navigation
    const history = navigation.navigator
    const move = (method: 'push' | 'replace') => (to: To, state?: unknown, options?: NavigateOptions) => {
      const target = typeof to === 'string' ? parsePath(to) : to
      const inside = target.pathname?.startsWith(`${visit.root}/`)
        && !(target.pathname.endsWith('/report') && !new URLSearchParams(target.search).has('artifact'))
      const marked = { ...(typeof state === 'object' ? state : {}), decisionVisit: visit.id }
      history[method](to, inside ? marked : state, options)
    }
    const navigator = Object.assign(Object.create(history) as typeof history, { push: move('push'), replace: move('replace') })
    return { ...navigation, navigator }
  }, [navigation, visit])
  return <UNSAFE_NavigationContext.Provider value={value}>{children}</UNSAFE_NavigationContext.Provider>
}
