import './automations.css'
import { useState } from 'react'
import { useParams } from 'react-router'
import { ZapIcon } from '@/components/design-icons'

import { useAutomationsAvailability } from '@/lib/capabilities'
import { CenteredState } from '@/components/centered-state'
import { TablePage } from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { Link, useNavigate } from '@/lib/project-router'
import { NotFoundRoute } from '@/routes/not-found'
import { ArchivedAutomation } from './archived-view'
import { AutomationEditor } from './editor'
import { AutomationsList } from './automations-list'
import { AutomationLogScreen } from './log'
import { PageState } from './page-frame'
import { useAutomations } from './use-automations'

export function AutomationsRoute({ mode = 'list' }: { mode?: 'list' | 'new' | 'edit' | 'log' }) {
  const { automationId } = useParams()
  const navigate = useNavigate()
  // hearsay-tools/cezarion#1465: the list shows archived one-time schedules on request only.
  const [archived, setArchived] = useState(false)
  // One list with the archived entries in it: the list splits it into its two tabs and counts
  // both, and a schedule looked up by id may be archived, its read-only record still reachable.
  const { data, error, refresh } = useAutomations('include')
  // Bumped by the editor's Reload and nothing else: a background revision change must reach the
  // user as the save-time 409, not as a form that silently resets under their typing.
  const [reloadToken, setReloadToken] = useState(0)
  // Automations are disabled by CEZ_AUTOMATIONS=0. A bookmarked `/automations…` URL still routes here with the
  // capability off, so the view says so rather than rendering an editor whose every request
  // would 409.
  const availability = useAutomationsAvailability()

  // Every mode below needs the capability answer, so none of them renders before health has given
  // it. Without this a cold deep link into `/automations/new` painted a full creation form on a
  // gated server — and a submit inside that window POSTs straight into a 409.
  if (availability === 'unknown') {
    return (
      <TablePage route="automations" density="empty">
        <PageState text="Loading automations…" />
      </TablePage>
    )
  }

  // Before every mode branch, so all four `/automations*` routes degrade the same way.
  // Absent feature (plugin not loaded) renders the cockpit's Not Found view; `HSQ_AUTOMATIONS=0`
  // keeps the explicit `"Automations are off"` page.
  if (availability === 'absent') {
    return <NotFoundRoute />
  }

  if (availability === 'disabled') {
    return (
      <TablePage route="automations" density="empty">
        <CenteredState
          icon={<ZapIcon />}
          tone="neutral"
          title="Automations are off"
          subtitle={`This server does not run schedules, poll GitHub or launch tasks from them. Unset CEZ_AUTOMATIONS or set it to 1 and restart Squawk to turn automations on.`}
          heading="h2"
        />
      </TablePage>
    )
  }

  const saved = () => { navigate('/automations'); void refresh() }
  const found = data?.automations.find((item) => item.id === automationId)

  // The list owns its loading and error states, so it renders before the data guard below.
  if (mode === 'list') return <AutomationsList data={data} error={error} refresh={refresh} archived={archived} onArchivedChange={setArchived} />

  // The editor and the log read the forge and the zone from the list, so they wait for it too. A
  // failed REFRESH with data already in hand must not tear the screen down under an open draft.
  if (!data) {
    return error
      ? (
        <TablePage route="automations" density="empty" header={{ title: 'Automations', subtitle: 'Could not load automations.' }}>
          <div className="grid justify-items-start gap-3">
            <PageState text={error} />
            <Button variant="outline" onClick={() => void refresh()}>Retry</Button>
          </div>
        </TablePage>
      )
      : (
        <TablePage route="automations" density="empty">
          <PageState text="Loading automations…" />
        </TablePage>
      )
  }

  const forge = { available: data.available, ...(data.reason ? { reason: data.reason } : {}) }
  if (mode === 'new') return <AutomationEditor forge={forge} timeZone={data.timeZone} onSaved={saved} />
  if (mode === 'edit') {
    if (!found) {
      return (
        <TablePage route="automations" density="empty" header={{ title: 'Automation not found', subtitle: 'This automation may have been removed.' }}>
          <Button asChild variant="outline"><Link to="/automations">Back to automations</Link></Button>
        </TablePage>
      )
    }
    if (found.archived) return <ArchivedAutomation automation={found} timeZone={data.timeZone} onDeleted={saved} />
    return <AutomationEditor key={`${found.id}:${reloadToken}`} automation={found} forge={forge} timeZone={data.timeZone} onSaved={saved} onReload={() => void refresh().then(() => setReloadToken((token) => token + 1))} />
  }
  return automationId
    ? <AutomationLogScreen automationId={automationId} automationName={found?.name} timeZone={data.timeZone} readOnly={Boolean(found?.archived)} />
    : <PageState text="Automation not found." />
}
