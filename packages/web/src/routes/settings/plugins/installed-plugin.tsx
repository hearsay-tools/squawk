import { usePackageTarget } from '@/api/package-target'
import type { InstalledPlugin } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { renderPluginError } from '@/components/skipped-plugins-banner'
import { Badge } from '@/components/ui/badge'
import { productCommand } from '@/lib/product-name'
import { ChangeButton } from './change-button'
import { InstallCommand } from './install-command'
import { sourceText } from './plugin-source'
import { TierBadge } from './tier-badge'

const STATES = {
  active: { badge: 'Active', text: null },
  'pending-install': { badge: 'Restart needed', text: 'Loads in this cockpit after a restart.' },
  'pending-update': { badge: 'Restart needed', text: 'This cockpit uses the new version after a restart.' },
  'pending-remove': { badge: 'Restart needed', text: 'Removed. This cockpit still runs it until a restart.' },
  skipped: { badge: 'Skipped', text: null },
} as const satisfies Record<InstalledPlugin['state'], { badge: string; text: string | null }>

function versionText({ origin, version, loadedVersion }: InstalledPlugin, server: string): string | null {
  if (version === null) return origin === 'bundled' ? null : 'Version unknown.'
  return `Version ${version}.${loadedVersion === null || loadedVersion === version ? '' : ` ${server} runs ${loadedVersion}.`}`
}

/** The buttons of a row. Absent when this cockpit cannot change plugins. */
export interface RowChanges {
  readonly busy: boolean
  readonly onUpdate: (plugin: InstalledPlugin) => void
  readonly onRemove: (plugin: InstalledPlugin) => void
}

/** One plugin of this server: who made it, its version, where it came from and what a restart changes. */
export function InstalledPluginCard({ plugin, changes }: { plugin: InstalledPlugin; changes: RowChanges | undefined }) {
  const state = STATES[plugin.state]
  const target = usePackageTarget()
  const version = versionText(plugin, target?.name ?? 'This cockpit')
  return (
    <li data-slot="installed-plugin" data-plugin={plugin.id} data-state={plugin.state} className="flex flex-col gap-2 rounded-md border border-border bg-card px-3.5 py-3 text-[13px] text-foreground">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h3 className="min-w-0 text-sm [overflow-wrap:anywhere]">{plugin.id}</h3>
        {plugin.tier === null ? null : <TierBadge tier={plugin.tier} />}
        <Badge variant="outline" data-slot="plugin-state">{state.badge}</Badge>
      </div>
      {plugin.packageName === null ? null : <p className="text-muted-foreground [overflow-wrap:anywhere]">{plugin.packageName}</p>}
      {version === null ? null : <p data-slot="installed-version" className="[overflow-wrap:anywhere]">{version}</p>}
      {plugin.source === null ? null : <p data-slot="installed-source" className="text-muted-foreground [overflow-wrap:anywhere]">From {sourceText(plugin.source)}</p>}
      {state.text === null ? null : <p data-slot="installed-state">{target ? state.text.replace(/this cockpit/i, () => target.name) : state.text}</p>}
      {plugin.skipReason === null ? null : <p data-slot="installed-state" className="[overflow-wrap:anywhere]">Not loaded: {renderPluginError(plugin.skipReason)}</p>}
      {changes && (!target || plugin.entryRevision) && plugin.actions.length > 0 ? <RowButtons plugin={plugin} changes={changes} /> : null}
    </li>
  )
}

function RowButtons({ plugin, changes: { busy, onUpdate, onRemove } }: { plugin: InstalledPlugin; changes: RowChanges }) {
  const updates = plugin.actions.includes('update')
  return (
    <>
      {updates ? null : (
        <>
          <p>The cockpit cannot update this plugin, because it does not come from npm or https://github.com. Run this command on the host:</p>
          <InstallCommand command={`${productCommand()} plugins update ${plugin.id}`} copyLabel={`Copy the update command of ${plugin.id}`} />
        </>
      )}
      <div className="flex flex-wrap gap-2">
        {updates ? <ChangeButton off={busy} variant="outline" size="sm" data-action="plugin-update" aria-label={`Update ${plugin.id}`} onClick={() => onUpdate(plugin)}>Update</ChangeButton> : null}
        {plugin.actions.includes('remove') ? <ChangeButton off={busy} variant="danger-ghost" size="sm" data-action="plugin-remove" aria-label={`Remove ${plugin.id}`} onClick={() => onRemove(plugin)}>Remove</ChangeButton> : null}
      </div>
    </>
  )
}
