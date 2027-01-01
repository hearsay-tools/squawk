import type { NavigateFunction } from 'react-router'
import { hostTaskHref } from '@/lib/host-context'
import { scopeTo } from '@/lib/project-router'
import type { Flight } from './flight-model'

/** A host switch is a document navigation: the new page boots its own API base. */
export function openFlight({ global, projectId, run }: Flight, navigate: NavigateFunction) {
  if (global?.hostId) window.location.assign(hostTaskHref(global.hostId, projectId, run.id))
  else void navigate(scopeTo(projectId, `/tasks/${encodeURIComponent(run.id)}`))
}
