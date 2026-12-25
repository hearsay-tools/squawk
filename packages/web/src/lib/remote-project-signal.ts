import type { HostSignalsSnapshot } from '@/lib/host-signals'
import type { ProjectSignal } from '@/lib/project-signal'

/**
 * The signal of a project beyond the open server: on a saved host, or on This server (`hostId`
 * null) while a host is open. `known` is false while its activity is unknown. `showSignal` is
 * false when the server sends no activity for it at all.
 */
export function remoteProjectSignal(
  hostId: string | null,
  projectId: string,
  hostSignals: HostSignalsSnapshot | null | undefined,
): { showSignal: boolean; signal: ProjectSignal | undefined; known: boolean } {
  if (hostSignals === undefined) return { showSignal: false, signal: undefined, known: false }
  if (hostId === null) {
    if (hostSignals === null) return { showSignal: true, signal: undefined, known: false }
    if (!hostSignals.local) return { showSignal: false, signal: undefined, known: false }
    const known = hostSignals.local.known
    return { showSignal: true, signal: known ? hostSignals.local.byProject.get(projectId) : undefined, known }
  }
  const known = hostSignals !== null && hostSignals.knownHosts.has(hostId)
  const signal = known ? hostSignals.byHost.get(hostId)?.get(projectId) : undefined
  return { showSignal: true, signal, known }
}
