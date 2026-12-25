import { PuzzleIcon } from 'lucide-react'
import { useId, type ReactNode } from 'react'
import type { InstalledPlugin } from '@open-mercato/cezar-api-client/contract/plugin-management'
import type { usePluginsInstalled } from '@/api/plugin-management'
import { CenteredState } from '@/components/centered-state'
import { Button } from '@/components/ui/button'
import { Disclosure, DisclosureContent, DisclosureTrigger } from '@/components/ui/disclosure'
import { productCommand } from '@/lib/product-name'
import { InstallCommand } from './install-command'
import { InstalledPluginCard, type RowChanges } from './installed-plugin'
import { PluginSkeleton } from './plugin-skeleton'
import { RetryButton } from './retry-button'

/** Every plugin of this server: the installed ones first, the bundled ones folded at the end. */
export function InstalledTab({ installed, changes, readOnly, onBrowse }: {
  installed: ReturnType<typeof usePluginsInstalled>
  changes: RowChanges | undefined
  /** The host operator allows no plugin changes here. */
  readOnly: boolean
  onBrowse: () => void
}) {
  const { data, error } = installed
  if (!data) {
    if (!error) return <PluginSkeleton />
    return <CenteredState icon={<PuzzleIcon />} tone="danger" title="The installed plugins did not load" subtitle={error.message} heading="h2"
      actions={<RetryButton pending={installed.isFetching} onRetry={() => { void installed.refetch() }} />} />
  }
  const from = (origin: InstalledPlugin['origin']) => data.plugins.filter(plugin => plugin.origin === origin)
  const [own, manual, bundled] = [from('installed'), from('manual'), from('bundled')]
  const list = (plugins: readonly InstalledPlugin[], label: string) => (
    <ul aria-label={label} className="flex flex-col gap-3">{plugins.map(plugin => <InstalledPluginCard key={plugin.id} plugin={plugin} changes={changes} />)}</ul>
  )
  return (
    <div className="flex flex-col gap-6">
      {error ? <p role="alert" className="text-[13px] text-danger">The list did not refresh: {error.message}</p> : null}
      {readOnly ? <HostCommands /> : null}
      {own.length + manual.length === 0 && data.manifestError === undefined
        ? <CenteredState icon={<PuzzleIcon />} title="No plugins installed" heading="h2" actions={<Button type="button" variant="outline" onClick={onBrowse}>Find plugins</Button>} /> : null}
      {own.length === 0 ? null : (
        <Group title="Installed plugins">
          {own.some(plugin => plugin.tier === 'official')
            ? <p className="text-[13px] text-muted-foreground">Official name: the package has a name of Hearsay Tools. Squawk checks who published it in the review, not here.</p> : null}
          {list(own, 'Installed plugins')}
        </Group>
      )}
      {manual.length === 0 ? null : <Group title="Plugins in the host folder">{list(manual, 'Plugins in the host folder')}</Group>}
      {bundled.length === 0 ? null : (
        <Disclosure data-slot="bundled-plugins" defaultOpen={bundled.some(plugin => plugin.state === 'skipped')}>
          <h2><DisclosureTrigger className="min-h-tap text-sm font-semibold text-foreground">Bundled with Squawk ({bundled.length})</DisclosureTrigger></h2>
          <DisclosureContent>{list(bundled, 'Bundled with Squawk')}</DisclosureContent>
        </Disclosure>
      )}
    </div>
  )
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  const id = useId()
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <h2 id={id} className="text-sm font-semibold text-foreground">{title}</h2>
      {children}
    </section>
  )
}

function HostCommands() {
  return (
    <div className="flex flex-col gap-2 text-[13px] text-foreground">
      <p>To update or remove a plugin, run its command on the host, then restart <code>{productCommand()} serve</code>.</p>
      <InstallCommand command={`${productCommand()} plugins update <id>`} copyLabel="Copy the update command" />
      <InstallCommand command={`${productCommand()} plugins remove <id>`} copyLabel="Copy the remove command" />
    </div>
  )
}
