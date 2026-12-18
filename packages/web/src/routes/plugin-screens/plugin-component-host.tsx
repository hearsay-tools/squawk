import { Component, useEffect, useState, type ComponentType, type ReactNode } from 'react'
import { cockpitComponentsSchema, type CockpitComponent } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { useMainHealth } from '@/api/hosts'
import { useHealth } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { getActiveHostId, getMainApiBaseUrl, HOST_GATEWAY_SEGMENT } from '@/lib/host-context'
import type { PluginComponentProps } from '@/plugin-kit'

type Loader = (url: string) => Promise<Record<string, unknown>>
const loadModule: Loader = url => import(/* @vite-ignore */ url)
type Props = PluginComponentProps & { componentId: string; place: CockpitComponent['place']; load?: Loader }

function createSheet(url: string) {
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = url
  let resolve!: () => void
  const ready = new Promise<void>(done => { resolve = done })
  const finish = () => {
    clearTimeout(timer)
    link.onload = link.onerror = null
    resolve()
  }
  const timer = setTimeout(finish, 3000)
  link.onload = link.onerror = finish
  document.head.append(link)
  return { link, ready, finish, users: 0 }
}

const sheets = new Map<string, ReturnType<typeof createSheet>>()
function acquireSheet(url: string) {
  const sheet = sheets.get(url) ?? createSheet(url)
  sheets.set(url, sheet)
  sheet.users++
  return {
    ready: sheet.ready,
    release() {
      if (--sheet.users) return
      sheets.delete(url)
      sheet.finish()
      sheet.link.remove()
    },
  }
}

function Failure({ title, retry }: { title: string; retry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-danger">
      <span className="min-w-0 wrap-anywhere">Could not load {title}.</span>
      <Button type="button" variant="outline" size="sm" onClick={retry}>Retry</Button>
    </div>
  )
}

class ComponentBoundary extends Component<{ children: ReactNode; fallback: ReactNode }> {
  override state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  override render() { return this.state.failed ? this.props.fallback : this.props.children }
}

type AttemptProps = { entry: CockpitComponent; base: string; retry: string; load: Loader; frame: PluginComponentProps }
function Attempt({ entry, base, retry, load, frame }: AttemptProps) {
  const [result, setResult] = useState<{ View: ComponentType<PluginComponentProps> } | 'failed'>()
  const { entryUrl, styleUrl, exportName, title } = entry
  useEffect(() => {
    let active = true
    const style = styleUrl ? acquireSheet(base + styleUrl) : undefined
    void Promise.all([load(base + entryUrl + retry), style?.ready]).then(([module]) => {
      if (!active) return
      const View = Object.hasOwn(module, exportName) && module[exportName]
      setResult((typeof View === 'function' || (View && typeof View === 'object')) ? { View: View as ComponentType<PluginComponentProps> } : 'failed')
    }).catch(() => { if (active) setResult('failed') })
    return () => { active = false; style?.release() }
  }, [base, entryUrl, styleUrl, exportName, load, retry])
  if (!result) return <p role="status">Loading {title}…</p>
  if (result === 'failed') throw new Error(`Could not load ${title}`)
  return <div data-slot="plugin-component-host" className="contents"><result.View {...frame} /></div>
}

function findEntry(entries: unknown, id: string, place: CockpitComponent['place']) {
  const parsed = cockpitComponentsSchema.safeParse(entries)
  return parsed.data?.find(item => item.id === id && item.place === place)
}

/** The active host chooses the place. Only main health may select executable code. */
export function PluginComponentHost({ componentId, place, load = loadModule, ...frame }: Props) {
  const host = getActiveHostId()
  const active = useHealth()
  const local = findEntry(active.data?.cockpitComponents, componentId, place)
  const main = useMainHealth(host !== null && !!local)
  const [retry, setRetry] = useState('')
  if (!active.data && active.isError) return <Failure title="component" retry={() => void active.refetch()} />
  if (!active.data) return <p role="status">Loading component…</p>
  if (!local) return null
  if (host !== null && !main.data) {
    if (main.isError) return <Failure title={local.title} retry={() => void main.refetch()} />
    return <p role="status">Loading {local.title}…</p>
  }
  const entry = host === null ? local : findEntry(main.data?.cockpitComponents, componentId, place)
  const base = getMainApiBaseUrl()
  if (!entry || base.includes(HOST_GATEWAY_SEGMENT)) {
    return (
      <p data-slot="plugin-component-remote-notice" className="wrap-anywhere text-sm text-muted-foreground">
        {local.title} is only installed on the remote host. Install the plugin on the main server to use it here.
      </p>
    )
  }
  const key = JSON.stringify([host, base, frame.projectId, frame.runId, entry.entryUrl, entry.styleUrl, entry.exportName, place, retry])
  const fallback = <Failure title={entry.title} retry={() => setRetry(`?retry=${crypto.randomUUID()}`)} />
  return (
    <ComponentBoundary key={key} fallback={fallback}>
      <Attempt entry={entry} base={base} load={load} retry={retry} frame={frame} />
    </ComponentBoundary>
  )
}
