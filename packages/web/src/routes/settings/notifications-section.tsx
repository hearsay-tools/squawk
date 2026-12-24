import * as React from 'react'

import { putWorkspaceUiState } from '@/api/client'
import { useWorkspaceUiState, workspaceQueryKeys } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { useSavedCue } from './save-cue'
import { SettingsField } from './settings-field'
import {
  normalizeNotifications,
  notificationSupport,
  type NotificationSupport,
} from '@/lib/notifications'
import { useUiStateSave } from '@/lib/use-ui-state-save'

const TITLE = 'Notify when an agent needs you'
const HINT =
  'A browser notification when a task starts waiting, asks for review, or fails — only while this tab is in the background. Off by default.'

/**
 * Settings → Notifications (R6 Step 1.7, spec §"Cross-cutting").
 *
 * A GLOBAL section since the multi-project split (step 3.5): the browser doing the notifying
 * is one browser whichever project you are looking at, so the answer belongs to the user, not
 * to a repo. It persists in `~/.cezar/ui-state.json` via `PUT /api/workspace/ui-state`
 * (Migration 001 carried the pre-existing per-repo value up).
 *
 * One real knob: the browser-notification toggle, OFF by default. Two contracts it keeps:
 *
 *  - the switch shows the stored value, or the change being saved. Until the first read answers
 *    there is no switch, because an off switch would claim a value nobody has read.
 *  - `Notification.requestPermission()` runs on ENABLE only, and only when the browser hasn't
 *    answered yet. A denial still persists the preference (it follows the user; permission is
 *    per-browser) — the section then says plainly that this browser is blocking delivery.
 */
export function NotificationsField() {
  const uiState = useWorkspaceUiState()
  const [permission, setPermission] = React.useState<NotificationSupport>(notificationSupport)
  const cue = useSavedCue()
  const { pending, save: saveEnabled } = useUiStateSave<'notifications', boolean>({
    uiState,
    queryKey: workspaceQueryKeys.uiState,
    field: 'notifications',
    put: putWorkspaceUiState,
    toValue: (stored, enabled) => ({ ...stored.notifications, enabled }),
  })

  const save = React.useCallback(
    (next: boolean) => {
      void saveEnabled(next).then((written) => {
        if (written) cue.flash()
      })
    },
    [saveEnabled, cue.flash],
  )

  const onToggle = React.useCallback(
    (next: boolean) => {
      if (!next) {
        save(false)
        return
      }
      // Permission is requested HERE and nowhere else (spec: "permission requested on enable
      // only") — and only when the browser has never been asked. `granted`/`denied` are final
      // answers Chrome would ignore a re-request for anyway.
      if (notificationSupport() !== 'default') {
        save(true)
        return
      }
      // Persist first, then ask: the preference is not conditional on the answer, and an
      // `await` before the write would let a closed permission prompt strand the toggle.
      save(true)
      Notification.requestPermission()
        .then((answer) => setPermission(answer))
        .catch(() => setPermission(notificationSupport()))
    },
    [save],
  )

  if (uiState.data === undefined) {
    return (
      <SettingsField slot="notifications-section" title={TITLE} hint={HINT}>
        {uiState.isError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-danger/30 bg-danger/5 px-3 py-2.5"
          >
            <div>
              <p className="text-[13px] font-medium text-foreground">Notification settings did not load</p>
              <p className="text-xs text-muted-foreground">{uiState.error.message}</p>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => void uiState.refetch()}>
              Retry
            </Button>
          </div>
        ) : (
          <p role="status" className="text-[13px] text-muted-foreground">Loading notification settings…</p>
        )}
      </SettingsField>
    )
  }

  const enabled = pending.at(-1) ?? normalizeNotifications(uiState.data.notifications).enabled
  const unsupported = permission === 'unsupported'

  return (
    <SettingsField
      slot="notifications-section"
      title={TITLE}
      controlId="notifications-enabled"
      hint={HINT}
      saved={cue.saved}
      toggle={
        <Switch
          id="notifications-enabled"
          data-slot="notifications-toggle"
          checked={enabled}
          disabled={unsupported}
          onCheckedChange={onToggle}
        />
      }
    >

      {!unsupported ? <p data-slot="notifications-permission" data-permission={permission} className="text-[13px] text-muted-foreground">Browser permission · {permission === 'granted' ? 'Allowed' : permission === 'denied' ? 'Blocked' : 'Not requested'}</p> : null}
      <p className="text-[13px] text-muted-foreground">Permission is requested only when you enable notifications.</p>

      {unsupported ? (
        <p data-slot="notifications-unsupported" className="text-[13px] text-muted-foreground">
          This browser does not support notifications, so the toggle is unavailable here.
        </p>
      ) : null}

      {!unsupported && enabled && permission === 'denied' ? (
        <div data-slot="notifications-denied" className="mt-3 flex flex-col gap-2">
          <h3 className="text-sm">Allow notifications in your browser</h3>
          <p className="text-[13px] text-muted-foreground">This browser is blocking notifications. Your preference is saved. Allow notifications in the browser’s site settings to receive them.</p>
          <p className="settings-readout">Notifications are blocked for this site.</p>
        </div>
      ) : null}
    </SettingsField>
  )
}
