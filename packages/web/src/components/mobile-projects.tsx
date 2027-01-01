import type { HostProjectsEntry, ProjectListEntry } from '@open-mercato/cezar-api-client'
import type { HostSignalsSnapshot } from '@/lib/host-signals'
import type { ProjectSignal } from '@/lib/project-signal'

/** The saved hosts and the projects of This server, as the main server lists them. */
export interface HostsData {
  localProjects: readonly ProjectListEntry[]
  hosts: readonly HostProjectsEntry[]
  warning?: string | undefined
  /** Per-host project signals at the root cockpit (`null` while loading, `undefined` when absent). */
  hostSignals?: HostSignalsSnapshot | null | undefined
}

/** The projects of the shell: what the project switch lists and what the elsewhere chip counts. */
export type MobileProjectNav = {
  projects: readonly ProjectListEntry[]
  /** Null while the runs index has not loaded: activity is then unknown, not idle. */
  signals: ReadonlyMap<string, ProjectSignal> | null
  /** Finished tasks with an open worker, by project; null when the server could not tell. Only the rows
   *  of the project switch add them to the working tasks: no attention count does. */
  workerParents?: ReadonlyMap<string, number | null> | undefined
  /** The projects whose tasks the server could not read: their counts are unknown, not zero. */
  unread?: readonly string[] | undefined
  /** How many tasks are behind the decisions of Tower on All projects, with those of the other hosts.
   *  Undefined without a saved host: the sum of `signals` is then the same. */
  towerTasks?: number | undefined
  /** Saved remote hosts from the main server, when any exist. */
  hostsData?: HostsData | undefined
}
