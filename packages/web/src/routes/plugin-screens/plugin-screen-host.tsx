import { Component, useEffect, useState, type ComponentType, type ReactNode } from 'react'
import { CircleAlertIcon } from 'lucide-react'
import type { CockpitScreen } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { getApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'
import { CenteredState } from '@/components/centered-state'
import { Button } from '@/components/ui/button'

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
  const base = getApiBaseUrl()
  const { entryUrl, styleUrl, title } = props.screen
  const [retry, setRetry] = useState('')
  const fallback = <div role="alert">
    <CenteredState title={`Could not open ${title}`} icon={<CircleAlertIcon />} tone="danger"
      actions={<Button onClick={() => setRetry(`?retry=${crypto.randomUUID()}`)}>Retry</Button>} />
  </div>
  return <ScreenBoundary key={JSON.stringify([base, entryUrl, styleUrl, retry])} fallback={fallback}>
    <ScreenAttempt {...props} base={base} retry={retry} />
  </ScreenBoundary>
}
