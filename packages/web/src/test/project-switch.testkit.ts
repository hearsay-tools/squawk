import type { HostProjectsEntry, ProjectListEntry } from '@open-mercato/cezar-api-client'
import type { MobileProjectNav } from '@/components/mobile-projects'
import type { HostSignalsSnapshot } from '@/lib/host-signals'
import type { ProjectSignal } from '@/lib/project-signal'

export const SWITCH_NOW = Date.UTC(2026, 11, 25, 12)

const agoIso = (minutes: number) => new Date(SWITCH_NOW - minutes * 60_000).toISOString()

export const signalOf = (over: Partial<ProjectSignal> = {}): ProjectSignal => ({ needsYou: 0, failedUnread: 0, inMotion: 0, finishedUnread: 0, ...over })
/** Tasks that wait since `minutes` ago. */
export const waits = (minutes: number, count = 1) => signalOf({ needsYou: count, needsYouSince: agoIso(minutes) })
/** An unread failed result from `minutes` ago. */
export const failed = (minutes: number, count = 1) => signalOf({ failedUnread: count, failedUnreadSince: agoIso(minutes) })

/** The shell's project data at the root cockpit. `remote` has the signals of the known hosts. */
export function switchNav({ projects, signals = {}, hosts, remote = {}, local }: {
  projects: ProjectListEntry[]
  signals?: Record<string, ProjectSignal> | null
  hosts?: HostProjectsEntry[]
  remote?: Record<string, Record<string, ProjectSignal>>
  /** Projects of This server while a saved host is open. */
  local?: ProjectListEntry[]
}): MobileProjectNav {
  const hostSignals: HostSignalsSnapshot = {
    byHost: new Map(Object.entries(remote).map(([host, byProject]) => [host, new Map(Object.entries(byProject))])),
    knownHosts: new Set(Object.keys(remote)),
    ...(local ? { local: { known: true, byProject: new Map() } } : {}),
  }
  return {
    projects,
    signals: signals && new Map(Object.entries(signals)),
    ...(hosts ? { hostsData: { localProjects: local ?? projects, hosts, hostSignals } } : {}),
  }
}
