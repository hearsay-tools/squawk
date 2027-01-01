import { useMemo } from 'react'
import { useLocation } from 'react-router'

import { useHostsRunsIndex, useRootHostsDirectory } from '@/api/hosts'
import { isHostPrefixed, localWorkspace } from '@/lib/host-context'
import { stableTowerHosts, type TowerHost } from '@/lib/tower-hosts'
import { awaitingFirstAnswer } from '@/routes/task-list-parts'

export interface TowerHosts {
  /** Empty without a saved host, and on the pages of another host. */
  hosts: readonly TowerHost[]
  /** The saved hosts or their tasks have not loaded, so it is not known if another host has a decision. */
  pending: boolean
  /** The saved hosts or their tasks could not be read. */
  failed: boolean
  refresh: () => void
}

/** The saved hosts as Tower on All projects sees them, from the two reads that the shell has already. */
export function useTowerHosts(): TowerHosts {
  const { search } = useLocation()
  const ofHost = isHostPrefixed() || localWorkspace(search)
  const { mainHostsProjects, savedHosts, hasHosts } = useRootHostsDirectory(ofHost)
  const select = useMemo(() => stableTowerHosts(savedHosts), [savedHosts])
  const index = useHostsRunsIndex(hasHosts, select)
  const indexFailed = hasHosts && index.isError && !index.data
  const hosts = useMemo(() => index.data ?? select(undefined, indexFailed), [index.data, indexFailed, select])
  return {
    hosts,
    // The pages of another host share the cache of the saved hosts, but list only their own decisions.
    pending: !ofHost && (awaitingFirstAnswer(mainHostsProjects) || (hasHosts && awaitingFirstAnswer(index))),
    failed: !ofHost && ((mainHostsProjects.isError && !mainHostsProjects.data) || indexFailed),
    refresh: () => {
      if (!ofHost && mainHostsProjects.isError) void mainHostsProjects.refetch()
      if (hasHosts) void index.refetch()
    },
  }
}
