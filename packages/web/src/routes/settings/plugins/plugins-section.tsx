import { useEffect, useRef, useState } from 'react'
import type { InstalledPlugin } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { useActiveHostStatus } from '@/api/hosts'
import { usePackageTarget } from '@/api/package-target'
import { usePluginsInstalled } from '@/api/plugin-management'
import { useHealth } from '@/api/queries'
import { renderPluginError } from '@/components/skipped-plugins-banner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { getActiveHostId } from '@/lib/host-context'
import { productCommand } from '@/lib/product-name'
import { REMOTE_SETTINGS_ENABLE_COMMAND, RemoteSettingsNotice, useSettingsAdminRefresh } from '../remote-settings-notice'
import { reviewRequest } from './changes-state'
import { InstallCommand } from './install-command'
import { InstalledTab } from './installed-list'
import { Marketplace, useMarketplaceSearch } from './marketplace'
import { OperationStatus } from './operation-status'
import { usePluginsTab, type PluginsTab } from './plugins-tab'
import { RemovePluginDialog } from './remove-plugin'
import { ReviewDialog } from './review-dialog'
import { usePluginChanges } from './use-plugin-changes'

/**
 * Global settings → Plugins (spec 2026-12-25-plugin-marketplace § The page). Each host manages its
 * own plugins, so for a remote host the page sends no request.
 */
export function PluginsSection() {
  return (
    <div data-slot="plugins-section" className="flex w-full flex-col gap-5">
      {getActiveHostId() === null ? <HostPlugins /> : <RemoteHostPlugins />}
    </div>
  )
}

function RemoteHostPlugins() {
  const host = useActiveHostStatus()?.hostLabel
  return (
    <>
      <p className="text-[13px] text-foreground">
        <strong className="font-semibold">{host}</strong> manages its own plugins. To install a plugin there, run this command in a terminal on {host}, then restart <code>{productCommand()} serve</code>.
      </p>
      <a className="underline" href={`/hosts#host-${getActiveHostId()}`}>Manage plugins on {host} in Hosts</a>
      <InstallCommand command={`${productCommand()} plugins install <source>`} copyLabel="Copy the install command" />
      <p className="text-[13px] text-muted-foreground"><code>&lt;source&gt;</code> is the name of an npm package or the URL of a GitHub repository.</p>
    </>
  )
}

/** Focus goes back to the control that opened a dialog, or to the tab when that control is gone or goes later. */
function useReturnFocus() {
  const opener = useRef<Element | null>(null)
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!opener.current || opener.current.isConnected) return
    opener.current = null
    if (document.activeElement === document.body) panel.current?.focus({ preventScroll: true })
  })
  return {
    panel,
    remember: () => { opener.current = document.activeElement },
    /** `changed`: a change took the control away, or will soon. */
    returnFocus: (changed: boolean) => {
      const target = opener.current
      if (!changed && target instanceof HTMLElement && target.isConnected && target !== document.body) target.focus()
      else panel.current?.focus()
    },
  }
}

function HostPlugins() {
  const [tab, showTab] = usePluginsTab()
  const admin = useHealth().data?.capabilities?.settingsAdmin
  const installed = usePluginsInstalled(tab === 'installed')
  const refreshAdmin = useSettingsAdminRefresh()
  return <PackageTabs {...{ installed, tab, showTab, admin, refreshAdmin }} />
}

export function PackageTabs({ installed, tab, showTab, admin, refreshAdmin }: {
  installed: Pick<ReturnType<typeof usePluginsInstalled>, 'data' | 'error' | 'isFetching' | 'refetch'>
  tab: PluginsTab
  showTab: (tab: PluginsTab) => void
  admin: boolean | undefined
  refreshAdmin: () => void
}) {
  const target = usePackageTarget()
  const entry = (plugin: InstalledPlugin | null) => target && plugin?.entryRevision ? { expectEntry: plugin.entryRevision } : {}
  const allowed = admin === true
  const readOnly = admin === false
  const { state, failure, busy, running, inaccessible, request, open, close } = usePluginChanges(admin, refreshAdmin)
  const [removing, setRemoving] = useState<InstalledPlugin | null>(null)
  const search = useMarketplaceSearch()
  const { panel, remember, returnFocus } = useReturnFocus()
  const manifestError = installed.data?.manifestError
  const canChange = allowed && manifestError === undefined
  const blocked = { running, damaged: manifestError ?? null }
  const off = busy || !canChange
  if (removing && (!allowed || inaccessible)) setRemoving(null)
  const plugins = installed.data?.plugins ?? []

  return (
    <>
      {!target && <RemoteSettingsNotice risk="Plugins run inside Squawk with all of its file access and agent logins" />}
      {!target && readOnly ? <NoGrant /> : null}
      {manifestError === undefined ? null : <ManifestError text={manifestError} />}
      {allowed ? <OperationStatus state={state} failure={failure} plugins={plugins} onOpen={() => { remember(); open() }} /> : null}
      <Tabs value={tab} onValueChange={value => showTab(value as PluginsTab)} className="gap-5">
        <TabsList aria-label="Plugins">
          <TabsTrigger value="installed">Installed</TabsTrigger>
          <TabsTrigger value="marketplace">Marketplace</TabsTrigger>
        </TabsList>
        <TabsContent value={tab} ref={panel} className="flex flex-col gap-5">
          {tab === 'installed'
            ? <InstalledTab installed={installed} readOnly={readOnly} onRetry={() => { remember(); void installed.refetch() }} onBrowse={() => showTab('marketplace')} changes={canChange ? {
              busy,
              onUpdate: plugin => { remember(); request({ action: 'review-update', id: plugin.id, ...entry(plugin) }) },
              onRemove: plugin => { remember(); setRemoving(plugin) },
            } : undefined} />
            : <Marketplace state={search} readOnly={readOnly} installed={plugins}
              changes={canChange ? { busy, onReview: source => { remember(); request(reviewRequest({ action: 'review-install', source })) } } : undefined} />}
        </TabsContent>
      </Tabs>
      {allowed && state.flow ? (
        <ReviewDialog flow={state.flow} plugins={plugins} busy={off} blocked={blocked} onRequest={request} onClose={close} returnFocus={returnFocus} />
      ) : null}
      <RemovePluginDialog plugin={removing} busy={off} blocked={blocked} onClose={() => setRemoving(null)} onRemove={id => request({ action: 'remove', id, ...entry(removing) })}
        returnFocus={returnFocus} />
    </>
  )
}

function NoGrant() {
  return (
    <div data-slot="plugins-no-grant" role="note" className="flex flex-col gap-2 text-[13px] text-foreground">
      <p>This remote cockpit cannot change plugins. To allow it, the host operator runs this command on the host:</p>
      <InstallCommand command={REMOTE_SETTINGS_ENABLE_COMMAND} copyLabel="Copy the command that allows plugin changes" />
    </div>
  )
}

function ManifestError({ text }: { text: string }) {
  return (
    <div data-slot="plugins-manifest-error" role="alert" className="flex flex-col gap-2 rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-[13px] text-foreground">
      <p className="[overflow-wrap:anywhere]">{renderPluginError(text)}</p>
      <p>To restore the file, run this command on the host:</p>
      <InstallCommand command={`${productCommand()} backup restore plugins.json`} copyLabel="Copy the restore command" />
    </div>
  )
}
