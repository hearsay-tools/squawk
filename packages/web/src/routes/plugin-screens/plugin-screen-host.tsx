import React, { Component, useEffect, useMemo, useState, type ReactNode } from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { useQuery } from '@tanstack/react-query'
import { getApiBaseUrl, queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { liveTransport, onLiveTransport } from '@/api/live-coordinator'
import { subscribeLiveRead } from '@/api/live-reads'
import { subscribeTopic } from '@/api/ws'
import { RelativeTime } from '@/components/data-primitives'
import { HtmlReportFrame } from '@/components/html-report-frame'
import {
  PageShellEmptyState,
  PageShellSparseFooter,
  PageShellSplitPane,
  SplitPage,
  useSplitCapacity,
} from '@/components/page-shell'
import { Pill } from '@/components/pill'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Link } from '@/lib/project-router'
import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { NotFoundRoute } from '@/routes/not-found'

interface CockpitModuleDescriptor {
  id: string
  route: string
  title: string
  entryUrl: string
}

declare global {
  // Shared React runtime for dynamically loaded plugin screen modules (spike prototype B).
  var __SQUAWK_PLUGIN_HOST__: { React: typeof React; jsxRuntime: typeof jsxRuntime } | undefined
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

export function PluginScreenHost({ moduleId }: { moduleId: string }) {
  const scope = queryScope()
  const [searchParams, writeSearchParams] = useSearchParamsWriter()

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
  const [loaded, setLoaded] = useState<{ url: string; Component?: React.ComponentType<{ host: unknown }>; error?: string } | null>(null)

  useEffect(() => {
    if (!entryUrl) return
    globalThis.__SQUAWK_PLUGIN_HOST__ = { React, jsxRuntime }
    let live = true
    import(/* @vite-ignore */ entryUrl)
      .then((mod: { default?: React.ComponentType<{ host: unknown }> }) => {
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

  const host = useMemo(() => ({
    projectId: scope,
    apiBaseUrl: getApiBaseUrl(),
    searchParams,
    setSearchParams: (mutate: (params: URLSearchParams) => void) => writeSearchParams((current) => {
      mutate(current)
      return current
    }),
    subscribeTopic,
    liveTransport,
    onLiveTransport,
    subscribeLiveRead,
    components: {
      SplitPage,
      PageShellSplitPane,
      PageShellEmptyState,
      PageShellSparseFooter,
      HtmlReportFrame,
      RelativeTime,
      Button,
      Input,
      Pill,
      Link,
      useSplitCapacity,
    },
  }), [scope, searchParams, writeSearchParams])

  if (descriptor.isPending) return <p role="status" className="p-6 text-sm text-muted-foreground">Loading plugin screen…</p>
  if (descriptor.isError) return <p role="alert" className="p-6 text-sm text-muted-foreground">Could not load plugin modules: {descriptor.error.message}</p>
  if (!descriptor.data) return <NotFoundRoute />
  if (!loaded || loaded.url !== entryUrl) return <p role="status" className="p-6 text-sm text-muted-foreground">Loading {descriptor.data.title}…</p>
  if (loaded.error || !loaded.Component) return <p role="alert" className="p-6 text-sm text-muted-foreground">Failed to load screen module: {loaded.error}</p>

  const Screen = loaded.Component
  return (
    <PluginErrorBoundary>
      <Screen host={host} />
    </PluginErrorBoundary>
  )
}
