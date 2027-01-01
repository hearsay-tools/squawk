import { hostFact, type TowerHost } from '@/lib/tower-hosts'
import type { Decision } from './tower-decisions'

/** What the page says of one host that is not in the count. */
function hostNote(host: TowerHost, rows: number): string | null {
  if (host.phase === 'live') return null
  if (host.phase === 'loading') return `Loading tasks of ${host.label}.`
  return rows > 0 ? `${rows} more on ${host.label}, ${hostFact(host)}.` : `Tasks of ${host.label} are not counted: ${hostFact(host)}.`
}

/** The hosts that are not in the count, with their number of rows, under the heading. */
export function TowerHostNotes({ hosts, decisions }: { hosts: readonly TowerHost[]; decisions: readonly Decision[] }) {
  const notes = hosts.flatMap(host => hostNote(host, decisions.filter(decision => decision.host?.id === host.id).length) ?? [])
  return <span data-slot="tower-host-notes" className="wrap-anywhere">{notes.join(' ')}</span>
}

export const hasHostNotes = (hosts: readonly TowerHost[]) => hosts.some(({ phase }) => phase !== 'live')

/** In the place of an answer, while the host of a decision is away. Text that the user typed is kept. */
export function AwayDecision({ host, preview }: { host: TowerHost; preview: string | undefined }) {
  return <div data-slot="away-decision" role="status" className="flex flex-col gap-2 text-sm">
    {preview ? <p className="line-clamp-4 text-muted-foreground">{preview}</p> : null}
    <p>{host.label} is not connected ({hostFact(host)}), so you cannot answer now. This is the last known decision.</p>
  </div>
}
