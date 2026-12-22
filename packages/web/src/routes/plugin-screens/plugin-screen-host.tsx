import { Component, useEffect, useState, type ComponentType, type ReactNode } from 'react'
import { CircleAlertIcon, ShieldAlertIcon } from 'lucide-react'
import type { CockpitScreen } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { getApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'
import { useMainHealth } from '@/api/hosts'
import { CenteredState } from '@/components/centered-state'
import { Button } from '@/components/ui/button'
import { getActiveHostId, getMainApiBaseUrl, HOST_GATEWAY_SEGMENT } from '@/lib/host-context'
import { matchMainScreen } from '@/lib/plugin-screens'
import { Link } from '@/lib/project-router'

type Loader = (url: string) => Promise<{ default: ComponentType }>
const loadModule: Loader = url => import(/* @vite-ignore */ url)

function attachStyle(url: string | undefined) {
  if (!url) return { ready: Promise.resolve(), remove() {} }
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = url
  let timer: ReturnType<typeof setTimeout>
  const ready = new Promise<void>(resolve => {
    const finish = () => {
      clearTimeout(timer)
      link.onload = link.onerror = null
      resolve()
    }
    link.onload = link.onerror = finish
    timer = setTimeout(finish, 3000)
    document.head.append(link)
  })
  return { ready, remove() { clearTimeout(timer); link.remove() } }
}

class ScreenBoundary extends Component<{ children: ReactNode; fallback: ReactNode }> {
  override state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  override render() { return this.state.failed ? this.props.fallback : this.props.children }
}

type Props = { screen: CockpitScreen; load?: Loader }

function ScreenErrorFallback({ title, onRetry }: { title: string; onRetry: () => void }) {
  return (
    <div role="alert">
      <CenteredState
        title={`Could not open ${title}`}
        icon={<CircleAlertIcon />}
        tone="danger"
        actions={<Button onClick={onRetry}>Retry</Button>}
      />
    </div>
  )
}

function RemoteScreenNotice({ title }: { title: string }) {
  return (
    <div data-slot="plugin-screen-remote-notice" className="flex min-h-full flex-1 flex-col">
      <CenteredState
        title={`${title} isn’t available on remote hosts`}
        subtitle="This screen comes from a plugin installed only on the remote host. The cockpit loads screen code only from the main server."
        icon={<ShieldAlertIcon />}
        tone="neutral"
        actions={<Button asChild variant="outline"><Link to="/">Back to tasks</Link></Button>}
      />
    </div>
  )
}

function ScreenAttempt({ screen, load = loadModule, base, retry }: Props & { base: string; retry: string }) {
  const [result, setResult] = useState<{ page: ComponentType } | 'failed'>()
  const { entryUrl, styleUrl, title } = screen
  useEffect(() => {
    let active = true
    const style = attachStyle(styleUrl && base + styleUrl)
    void Promise.all([load(base + entryUrl + retry), style.ready]).then(([module]) => {
      if (active) setResult(module.default ? { page: module.default } : 'failed')
    }).catch(() => { if (active) setResult('failed') })
    return () => { active = false; style.remove() }
  }, [base, entryUrl, styleUrl, load, retry])
  if (!result) return <p role="status">Loading {title}…</p>
  if (result === 'failed') throw new Error(`Could not load ${title}`)
  const Page = result.page
  return <div data-slot="plugin-screen-host" className="contents"><Page /></div>
}

export function PluginScreenHost(props: Props) {
  const activeHostId = getActiveHostId()
  const hostPrefixed = activeHostId !== null
  const mainHealth = useMainHealth(hostPrefixed)
  const [retry, setRetry] = useState('')
  const { title } = props.screen

  let targetScreen: CockpitScreen = props.screen
  let assetBase = getApiBaseUrl()

  if (hostPrefixed) {
    if (!mainHealth.data) {
      if (mainHealth.isError) {
        return <ScreenErrorFallback title={title} onRetry={() => void mainHealth.refetch()} />
      }
      return <p role="status">Loading {title}…</p>
    }
    const matched = matchMainScreen(props.screen, mainHealth.data.cockpitScreens)
    const mainBase = getMainApiBaseUrl()
    if (!matched || mainBase.includes(HOST_GATEWAY_SEGMENT)) {
      return <RemoteScreenNotice title={title} />
    }
    targetScreen = matched
    assetBase = mainBase
  }

  const { entryUrl, styleUrl } = targetScreen
  const fallback = (
    <ScreenErrorFallback
      title={targetScreen.title}
      onRetry={() => {
        // randomUUID is unavailable on an insecure HTTP origin. This is only a cache key.
        const token = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
        setRetry(`?retry=${token}`)
      }}
    />
  )
  return (
    <ScreenBoundary key={JSON.stringify([activeHostId, assetBase, entryUrl, styleUrl, retry])} fallback={fallback}>
      <ScreenAttempt {...props} screen={targetScreen} base={assetBase} retry={retry} />
    </ScreenBoundary>
  )
}
