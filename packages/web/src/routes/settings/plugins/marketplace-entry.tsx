import { usePackageTarget } from '@/api/package-target'
import { ExternalLinkIcon } from 'lucide-react'
import type { PluginMarketplaceEntry } from '@open-mercato/cezar-api-client/contract/plugin-marketplace'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ChangeButton } from './change-button'
import { InstallCommand } from './install-command'
import type { EntryChanges } from './marketplace'
import { TierBadge } from './tier-badge'

function compatibilityLabel({ compatible, format }: PluginMarketplaceEntry): string {
  if (compatible) return 'Compatible'
  return format === 'unchecked' ? 'Not checked' : 'Not compatible'
}

/** Why the entry is not compatible, or why Squawk cannot say. */
function compatibilityNote({ compatible, format, squawkEngine }: PluginMarketplaceEntry, squawkVersion: string | undefined, server: string): string | null {
  if (compatible) return null
  if (format === 'unchecked') return 'Squawk could not read the details of this plugin, so its supported Squawk versions are unknown.'
  const running = squawkVersion === undefined ? '' : ` ${server} runs ${squawkVersion}.`
  return squawkEngine === null
    ? `The plugin names no valid range of Squawk versions (engines.squawk).${running}`
    : `Needs Squawk ${squawkEngine}.${running}`
}

/** One listed plugin. Author text shows as plain text, and every link is one that Squawk built. */
export function MarketplaceEntry({ entry, squawkVersion, changes, installed }: {
  entry: PluginMarketplaceEntry
  squawkVersion: string | undefined
  changes: EntryChanges | undefined
  installed: boolean
}) {
  const { installSource } = entry
  const note = compatibilityNote(entry, squawkVersion, usePackageTarget()?.name ?? 'This cockpit')
  return (
    <li data-slot="plugin-entry" data-plugin={entry.id} className="flex flex-col gap-2 rounded-md border border-border bg-card px-3.5 py-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <h3 className="min-w-0 text-sm text-foreground [overflow-wrap:anywhere]">{entry.name}</h3>
        <TierBadge tier={entry.tier} />
        <Badge variant="outline" data-slot="plugin-compatibility">{compatibilityLabel(entry)}</Badge>
        {installed ? <Badge variant="outline" data-slot="plugin-installed">Installed</Badge> : null}
      </div>
      {entry.description === null ? null : <p className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{entry.description}</p>}
      {entry.deprecated === null ? null : <p data-slot="plugin-deprecated" className="text-[13px] text-foreground [overflow-wrap:anywhere]">Deprecated: {entry.deprecated}</p>}
      {entry.format === 'source-only' ? <p className="text-[13px] text-foreground">This repository has no built files.</p> : null}
      {note === null ? null : <p data-slot="plugin-compatibility-note" className="text-[13px] text-foreground [overflow-wrap:anywhere]">{note}</p>}
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {entry.version === null ? null : <span data-slot="plugin-version" className="[overflow-wrap:anywhere]">Version {entry.version}</span>}
        {entry.github === null ? null : <span data-slot="plugin-stars">{entry.github.stars.toLocaleString()} {entry.github.stars === 1 ? 'star' : 'stars'}</span>}
        <div className="flex gap-2">
          {entry.npm === null ? null : <SourceLink href={entry.npm.url} site="npm" plugin={entry.name} />}
          {entry.github === null ? null : <SourceLink href={entry.github.url} site="GitHub" plugin={entry.name} />}
        </div>
      </div>
      {changes && installSource !== null && !installed ? (
        <ChangeButton off={changes.busy} variant="outline" size="sm" className="self-start" aria-label={`Review and install ${entry.name}`} onClick={() => changes.onReview(installSource)}>Review and install</ChangeButton>
      ) : null}
      {entry.installCommand === null ? null : <InstallCommand command={entry.installCommand} copyLabel={`Copy the install command of ${entry.name}`} />}
    </li>
  )
}

function SourceLink({ href, site, plugin }: { href: string; site: string; plugin: string }) {
  return (
    <Button asChild variant="outline" size="sm">
      <a href={href} target="_blank" rel="noreferrer">
        {site}<span className="sr-only"> page of {plugin} (opens in a new tab)</span>
        <ExternalLinkIcon className="size-3.5 shrink-0" aria-hidden="true" />
      </a>
    </Button>
  )
}
