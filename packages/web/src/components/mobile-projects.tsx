import type { ProjectListEntry } from '@open-mercato/cezar-api-client'
import type { RailHostsData } from '@/components/rail-hosts'
import type { ProjectSignal } from '@/lib/project-signal'

/** The projects of the shell: what the project switch lists and what the elsewhere chip counts. */
export type MobileProjectNav = {
  projects: readonly ProjectListEntry[]
  /** Null while the runs index has not loaded: activity is then unknown, not idle. */
  signals: ReadonlyMap<string, ProjectSignal> | null
  /** Saved remote hosts from the main server, when any exist. */
  hostsData?: RailHostsData | undefined
}
