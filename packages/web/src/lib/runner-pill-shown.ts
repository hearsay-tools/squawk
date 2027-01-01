/* Whether the New Task runner pill showed when providers last settled on this host: the hint the
 * composer uses while discovery is pending, so the pill's slot is held or left out before the
 * answer arrives and Model and Effort do not move (hearsay-tools/squawk#4944). Per host, because
 * each server has its own runners. */
import { getActiveHostId } from './host-context'
import { hostScopedStorageKey } from './host-storage'

export const RUNNER_PILL_SHOWN_STORAGE_KEY = 'cez-runner-pill-shown'

/** The last settled answer, or shown when storage is empty, unreadable (private mode) or junk:
 *  a first visit holds the slot. */
export function readStoredRunnerPillShown(hostId = getActiveHostId()): boolean {
  try {
    return localStorage.getItem(hostScopedStorageKey(hostId, RUNNER_PILL_SHOWN_STORAGE_KEY)) !== '0'
  } catch {
    return true
  }
}

export function writeStoredRunnerPillShown(shown: boolean, hostId = getActiveHostId()): void {
  try {
    localStorage.setItem(hostScopedStorageKey(hostId, RUNNER_PILL_SHOWN_STORAGE_KEY), shown ? '1' : '0')
  } catch {
    // Private mode / storage disabled: the next pending load holds the slot.
  }
}
