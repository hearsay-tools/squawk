import { useQuery } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import type { HostSummary } from '@open-mercato/cezar-api-client'
import { ApiError } from '@/api/client-core'
import { PackageContext, readPackages } from '@/api/package-target'
import { Button } from '@/components/ui/button'
import { liveRefetchInterval } from '@/lib/live-refetch'
import { productCommand } from '@/lib/product-name'
import { PackageTabs } from './settings/plugins/plugins-section'
import type { PluginsTab } from './settings/plugins/plugins-tab'

// Only a cache namespace, never a credential. Hosts can also run on an HTTP origin.
let nextPanel = 0
export const packageName = (host: HostSummary) => `${host.label} (${host.id})`

/** One panel lifetime pins one process. A failed read cannot silently switch it to another. */
export function HostPlugins({ host, version }: { host: HostSummary; version: string | undefined }) {
  const [session] = useState(() => String(++nextPanel))
  const [tab, showTab] = useState<PluginsTab>('installed')
  const [notice, setNotice] = useState('')
  const [epoch, setEpoch] = useState(0)
  const generation = useRef<string | undefined>(undefined)
  const name = packageName(host)
  const scope = ['host-packages', host.id, session]
  const installed = useQuery({
    queryKey: [...scope, 'installed'], retry: false, gcTime: 0,
    queryFn: async ({ signal }) => {
      const answer = await readPackages(host, generation.current, signal)
      if (!signal.aborted) generation.current = answer.target.generation
      return answer
    },
    refetchInterval: liveRefetchInterval(10_000),
  })
  const target = installed.data?.target
  const refresh = () => { void installed.refetch() }
  const refused = (error: Error) => {
    const definite = error instanceof ApiError && [400, 409].includes(error.status)
    setNotice(definite ? `Change refused on ${name}. ${error.message}` : `Outcome unknown on ${name}. Check installed plugins before starting a new review. The operation may still finish.`)
    setEpoch(value => value + 1)
    refresh()
  }
  return (
    <div data-slot="host-plugins" className="col-span-full flex min-w-0 flex-col gap-4 border-t border-border pt-4">
      <h3 className="text-base font-semibold">Plugins on {name}</h3>
      {notice && <p role="alert" className="text-danger">{notice}</p>}
      {installed.error ? <div role="alert" className="flex flex-wrap items-center gap-2">
        Cannot verify {name}. {installed.error.message} Close and reopen Plugins if the server changed.
        <Button size="sm" variant="outline" onClick={refresh}>Check again</Button>
      </div> : !target ? <p role="status">Checking access to {name}…</p> : (
        <PackageContext.Provider key={`${epoch}:${target.settingsAdmin}`} value={{ host, name, version, generation: target.generation,
          key: [...scope, target.generation, String(epoch), String(target.settingsAdmin)], refresh, refused, submitted: () => setNotice('') }}>
          {target.settingsAdmin ? <p role="note">Plugins run with all of Squawk’s file access and agent logins on {name}.</p> : (
            <p role="note">Read only. To allow changes on {name}, run <code>{productCommand()} remote-settings enable --port {target.port}</code> on that server.</p>
          )}
          {installed.data?.plugins.some(plugin => plugin.state.startsWith('pending-')) && (
            <p role="status">New commands use the change now. Restart {name} and any other servers sharing its Squawk home to load it.</p>
          )}
          <PackageTabs admin={target.settingsAdmin} tab={tab} showTab={showTab} installed={installed} refreshAdmin={refresh} />
        </PackageContext.Provider>
      )}
    </div>
  )
}
