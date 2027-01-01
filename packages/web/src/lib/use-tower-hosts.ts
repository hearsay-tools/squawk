import { useMemo } from 'react'

import { useHostsRunsIndex, useRootHostsDirectory } from '@/api/hosts'
import { isHostPrefixed } from '@/lib/host-context'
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
  const { mainHostsProjects, savedHosts, hasHosts } = useRootHostsDirectory(isHostPrefixed())
  const select = useMemo(() => stableTowerHosts(savedHosts), [savedHosts])
  const index = useHostsRunsIndex(hasHosts, select)
  const hosts = useMemo(() => index.data ?? select(undefined), [index.data, select])
  return {
    hosts,
    pending: !isHostPrefixed() && (awaitingFirstAnswer(mainHostsProjects) || (hasHosts && awaitingFirstAnswer(index))),
    failed: (mainHostsProjects.isError && !mainHostsProjects.data) || (hasHosts && index.isError && !index.data),
    refresh: () => {
      if (mainHostsProjects.isError) void mainHostsProjects.refetch()
      if (hasHosts) void index.refetch()
    },
  }
}
