import { GlobalArchiveOnMergeField } from './archive-on-merge-field'
import { NotificationsField } from './notifications-section'

/**
 * Global settings → Preferences (hearsay-tools/squawk#4380): the person's small, single-control
 * choices on one page — browser notifications and archiving tasks after their PRs merge. Each
 * saves on change and shows its own `Saved` cue.
 */
export function PreferencesSection() {
  return (
    <div data-slot="preferences-section" className="flex w-full flex-col gap-7">
      <NotificationsField />
      <GlobalArchiveOnMergeField />
    </div>
  )
}
