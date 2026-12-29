import { useServerOffline } from '@/api/server-connection'
import { useActivityLive } from '@/api/activity-live'
import { useActivityAvailability } from '@/lib/capabilities'

export function useFlightData(scope: Parameters<typeof useActivityLive>[0]) {
  const availability = useActivityAvailability()
  const enabled = availability === 'available'
  const activity = useActivityLive(scope, enabled)
  const offline = useServerOffline()
  // The workspace index omits workers. Keep cached membership, not live details, during loss.
  const snapshot = enabled && (offline || !activity.isError) ? activity.data : undefined
  const dial = snapshot && (!snapshot.projects.length || snapshot.projects.some(p => p.loaded && !p.unavailable))
  return { dial, availability, activity, snapshot, offline, loading: enabled && activity.isPending }
}
