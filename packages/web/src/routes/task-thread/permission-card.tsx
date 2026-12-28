import { useDecisionBusy, useStartDecisionWrite } from '@/lib/decision-write'
import { useId, useRef, useState, useSyncExternalStore } from 'react'
import { ApiError } from '@/api/client'
import { isHostConnectionError, isHostGatewayOfflineError, useOnHostRecover } from '@/api/host-connection'
import { usePermissionDecision } from '@/api/permissions'
import { Button } from '@/components/ui/button'
import type { ThreadPermission } from './thread-state'

const subscribeOnline = (notify: () => void) => {
  window.addEventListener('online', notify)
  window.addEventListener('offline', notify)
  return () => {
    window.removeEventListener('online', notify)
    window.removeEventListener('offline', notify)
  }
}
const isOnline = () => navigator.onLine

interface DecisionOptions {
  projectId?: string | undefined
  onSendingChange?: ((sending: boolean) => void) | undefined
  onResolved?: (() => void) | undefined
  onStale?: (() => void) | undefined
}

/** Native permission choices stay bound to the session that offered them. */
export function PermissionCard({ permission, runId, sessionOpen = false, readOnly = false, ...options }: DecisionOptions & {
  permission: ThreadPermission
  runId: string
  sessionOpen?: boolean
  /** No decision controls: a supervised task's transcript inside its supervisor's Activity tab
   *  (hearsay-tools/squawk#4713). A pending request is decided on the task's own page. */
  readOnly?: boolean | undefined
}) {
  if (readOnly && permission.status === 'pending') return <PermissionChoices permission={permission} state="read-only" />
  if (permission.status !== 'pending' || !sessionOpen) {
    return <PermissionChoices permission={permission} state={permission.status === 'resolved' ? 'resolved' : 'expired'} />
  }
  return <PendingPermission key={permission.requestId} permission={permission} runId={runId} {...options} />
}

function PendingPermission({ permission, runId, projectId, onSendingChange, onResolved, onStale }: DecisionOptions & { permission: ThreadPermission; runId: string }) {
  const start = useStartDecisionWrite()
  const busy = useDecisionBusy()
  const decision = usePermissionDecision(runId, projectId)
  const online = useSyncExternalStore(subscribeOnline, isOnline, () => false)
  const sending = useRef(false)
  const [state, setState] = useState<'pending' | 'sending' | 'resolved' | 'expired'>('pending')
  const [optionId, setOptionId] = useState<string>()
  const [errorState, setErrorState] = useState<{ message: string; clearOnHostRecovery: boolean } | undefined>(undefined)
  const error = errorState?.message
  useOnHostRecover(() => {
    setErrorState((current) => (current?.clearOnHostRecovery ? undefined : current))
  })
  const select = async (id: string) => {
    if (sending.current || !online || state !== 'pending') return
    const release = start()
    if (!release) return
    let failure: string | undefined
    sending.current = true
    onSendingChange?.(true)
    setState('sending')
    setErrorState(undefined)
    try {
      await decision.mutateAsync({ requestId: permission.requestId, optionId: id })
      setOptionId(id)
      setState('resolved')
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409 && !isHostGatewayOfflineError(cause)) {
        setState('expired')
        onStale?.()
      } else {
        failure = cause instanceof Error ? cause.message : String(cause)
        setErrorState({
          message: failure,
          clearOnHostRecovery: isHostConnectionError(cause),
        })
        setState('pending')
      }
      return
    } finally {
      release(failure)
      sending.current = false
      onSendingChange?.(false)
    }
    onResolved?.()
  }
  return <PermissionChoices permission={{ ...permission, ...(optionId === undefined ? {} : { optionId }) }} state={busy && state === 'pending' ? 'sending' : state} offline={!online} error={error} onSelect={id => { void select(id) }} />
}

function PermissionChoices({ permission, state, offline = false, error, onSelect }: {
  permission: ThreadPermission
  /** `read-only`: a pending request shown elsewhere, with its options as text. */
  state: 'pending' | 'sending' | 'resolved' | 'expired' | 'read-only'
  offline?: boolean | undefined
  error?: string | undefined
  onSelect?: ((optionId: string) => void) | undefined
}) {
  const titleId = useId()
  const selected = permission.options.find(option => option.id === permission.optionId)
  const disabled = state !== 'pending' || offline || !onSelect
  const status = state === 'read-only' ? 'Decided on the task\'s own page.'
    : state === 'expired' ? 'Approval expired. This session can no longer accept a decision.'
    : state === 'resolved' ? `Decision sent: ${selected?.label ?? 'Recorded'}.`
    : state === 'sending' ? 'Sending decision…'
    : offline ? 'Offline. Reconnect to send a decision.'
    : 'Choose an option to respond to this permission request.'
  return (
    <section data-slot="permission-card" data-request-id={permission.requestId} data-state={offline && state === 'pending' ? 'offline' : state} aria-labelledby={titleId} aria-busy={state === 'sending'}
      className="flex min-w-0 flex-col gap-3 rounded-lg border border-card-edge bg-card shadow-card p-3.5 text-sm [overflow-wrap:anywhere]">
      <div className="flex min-w-0 flex-col gap-1">
        <span data-slot="permission-label" className="text-xs font-medium text-muted-foreground">Permission request</span>
        <h3 id={titleId} className="font-semibold whitespace-pre-wrap">{permission.title}</h3>
      </div>
      {permission.details ? <pre className="min-w-0 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{permission.details}</pre> : null}
      {state === 'read-only' ? (
        <ul data-slot="permission-options" aria-labelledby={titleId} className="flex min-w-0 list-disc flex-col gap-0.5 pl-5 text-[13px]">
          {permission.options.map(option => <li key={option.id} className="[overflow-wrap:anywhere]">{option.label}</li>)}
        </ul>
      ) : <div role="group" aria-labelledby={titleId} className="flex min-w-0 flex-col gap-2">
        {permission.options.map(option => (
          <Button key={option.id} type="button" variant="outline" size="block" disabled={disabled} aria-pressed={permission.optionId === option.id}
            className="min-w-0 py-2 [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            onClick={() => onSelect?.(option.id)}>{option.label}</Button>
        ))}
      </div>}
      <p role="status" className="text-xs text-muted-foreground">{status}{permission.reason ? ` ${permission.reason}` : ''}</p>
      {error && state === 'pending' ? <p role="alert" className="text-xs text-danger">{error}</p> : null}
    </section>
  )
}
