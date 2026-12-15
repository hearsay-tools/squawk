import { Component, useEffect, useState, type ComponentType, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { getApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'
import { NotFoundRoute } from '@/routes/not-found'

export interface CockpitModuleDescriptor {
  id: string
  route: string
  title: string
  entryUrl: string
  styleUrl?: string
}

class PluginErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }
  static getDerivedStateFromError(error: Error) { return { error } }
  render() {
    if (this.state.error) {
      return (
        <div role="alert" className="m-6 rounded-xl border border-border bg-card p-5 text-sm">
          <p className="font-medium text-foreground">Plugin screen crashed</p>
          <p className="mt-1 text-muted-foreground">{this.state.error.message}</p>
        </div>
      )
    }
    return this.props.children
  }
}

export function PluginScreenHost({
  moduleId,
  screenProps,
}: {
  moduleId: string
  screenProps?: Record<string, unknown>
}) {
  const descriptor = useQuery({
    queryKey: ['cockpit-modules'],
    queryFn: async (): Promise<CockpitModuleDescriptor[]> => {
      const res = await fetch(`${getApiBaseUrl()}/api/v1/cockpit/modules`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const json = (await res.json()) as { modules?: CockpitModuleDescriptor[] }
      return Array.isArray(json.modules) ? json.modules : []
    },
    staleTime: 30_000,
    select: (modules) => modules.find((m) => m.id === moduleId) ?? null,
  })

  const entryUrl = descriptor.data ? `${getApiBaseUrl()}${descriptor.data.entryUrl}` : null
  const styleUrl = descriptor.data?.styleUrl ? `${getApiBaseUrl()}${descriptor.data.styleUrl}` : null

  const [loaded, setLoaded] = useState<{
    url: string
    Component?: ComponentType<Record<string, unknown>>
    error?: string
  } | null>(null)

  useEffect(() => {
    if (!styleUrl) return
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = styleUrl
    link.dataset.pluginModuleStyle = moduleId
    document.head.appendChild(link)
    return () => { link.remove() }
  }, [moduleId, styleUrl])

  useEffect(() => {
    if (!entryUrl) return
    let live = true
    import(/* @vite-ignore */ entryUrl)
      .then((mod: { default?: ComponentType<Record<string, unknown>> }) => {
        if (!live) return
        if (typeof mod.default !== 'function') {
          setLoaded({ url: entryUrl, error: 'Plugin screen module did not export a default component.' })
          return
        }
        setLoaded({ url: entryUrl, Component: mod.default })
      })
      .catch((err: unknown) => {
        if (live) setLoaded({ url: entryUrl, error: err instanceof Error ? err.message : String(err) })
      })
    return () => { live = false }
  }, [entryUrl])

  if (descriptor.isPending) return <p role="status" className="p-6 text-sm text-muted-foreground">Loading plugin screen…</p>
  if (descriptor.isError) return <p role="alert" className="p-6 text-sm text-muted-foreground">Could not load plugin modules: {descriptor.error.message}</p>
  if (!descriptor.data) return <NotFoundRoute />
  if (!loaded || loaded.url !== entryUrl) return <p role="status" className="p-6 text-sm text-muted-foreground">Loading {descriptor.data.title}…</p>
  if (loaded.error || !loaded.Component) return <p role="alert" className="p-6 text-sm text-muted-foreground">Failed to load screen module: {loaded.error}</p>

  const Screen = loaded.Component
  return (
    <PluginErrorBoundary>
      <Screen {...(screenProps ?? {})} />
    </PluginErrorBoundary>
  )
}
