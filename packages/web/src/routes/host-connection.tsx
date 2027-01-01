import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import type { HostSummary } from '@open-mercato/cezar-api-client'
import { createHostInputSchema, updateHostInputSchema } from '@open-mercato/cezar-api-client/contract/hosts'
import { formatApiError } from '@/api/client-core'
import { addMainHost, removeMainHost, retryMainHost, updateMainHost } from '@/api/client-hosts'
import { mainQueryKeys } from '@/api/hosts'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'

type Target = HostSummary & { revision: string }
type Action = { kind: 'add' } | { kind: 'edit' | 'remove' | 'retry'; host: Target }

function write(action: Action, form: FormData) {
  if (action.kind === 'retry') return retryMainHost(action.host.id, action.host.revision)
  if (action.kind === 'remove') return removeMainHost(action.host.id, action.host.revision)
  const field = (name: string) => String(form.get(name) ?? '').trim()
  const sshAlias = field('alias')
  const label = field('label') || sshAlias
  const port = field('port') ? Number(field('port')) : undefined
  if (action.kind === 'add') {
    const input = createHostInputSchema.safeParse({ id: field('id') || undefined, sshAlias, label, port })
    if (!input.success) throw new Error(input.error.issues[0]?.message)
    return addMainHost(input.data)
  }
  const patch = updateHostInputSchema.safeParse({ sshAlias, label, port: port ?? null })
  if (!patch.success) throw new Error(patch.error.issues[0]?.message)
  return updateMainHost(action.host.id, action.host.revision, patch.data)
}

export function useConnectionActions() {
  const client = useQueryClient()
  const [dialog, setDialog] = useState<Action | null>(null)
  const submitting = useRef(false)
  const [draft, setDraft] = useState<FormData>()
  const mutation = useMutation({
    mutationFn: async ({ action, form }: { action: Action; form: FormData }) => { await write(action, form) },
    retry: false,
    networkMode: 'always',
    onSuccess: () => setDialog(null),
    onSettled: async () => {
      // Even if the response was lost, read back before another submission. Cancel
      // pre-write requests, including initial reads with no cached data yet.
      await Promise.all([mainQueryKeys.health, mainQueryKeys.hosts, mainQueryKeys.hostsProjects,
        mainQueryKeys.hostsSignals, mainQueryKeys.hostsRunsIndex].map(async queryKey => {
        await client.cancelQueries({ queryKey })
        // Only wait on the bounded readback, not unrelated background observers.
        if (queryKey !== mainQueryKeys.hosts && queryKey !== mainQueryKeys.health) {
          void client.invalidateQueries({ queryKey })
          return
        }
        void client.invalidateQueries({ queryKey, exact: true })
        await client.invalidateQueries({ queryKey: [...queryKey, 'manage'] })
      }))
      submitting.current = false
    },
  })
  function submit(action: Action, form: FormData) {
    if (submitting.current) return
    submitting.current = true
    mutation.mutate({ action, form })
  }
  function open(action: Action | null) {
    if (submitting.current) return
    mutation.reset()
    setDraft(undefined)
    if (action?.kind === 'retry') submit(action, new FormData())
    else setDialog(action)
  }
  return { dialog, draft, setDraft, open, submit, pending: mutation.isPending, error: mutation.error && formatApiError(mutation.error) }
}

type Actions = ReturnType<typeof useConnectionActions>

export function ConnectionButtons({ host, actions }: { host: HostSummary; actions: Actions }) {
  if (!host.revision) return null
  const target = { ...host, revision: host.revision }
  return (
    <div className="flex flex-wrap gap-1 @5xl:justify-end">
      {host.state !== 'connected' && host.state !== 'connecting' && (
        <Button size="sm" variant="outline" disabled={actions.pending} onClick={() => actions.open({ kind: 'retry', host: target })}>Try again</Button>
      )}
      <Button size="sm" variant="outline" disabled={actions.pending} onClick={() => actions.open({ kind: 'edit', host: target })}>Edit</Button>
      <Button size="sm" variant="danger-ghost" disabled={actions.pending} onClick={() => actions.open({ kind: 'remove', host: target })}>Remove</Button>
    </div>
  )
}

function ConnectionFields({ host, suggestions, draft }: { host: HostSummary | undefined; suggestions: string[]; draft: FormData | undefined }) {
  const field = (name: string) => draft?.get(name)?.toString()
  return (
    <div className="grid gap-3 text-sm [&_label]:grid [&_label]:gap-1">
      <label>SSH alias<Input name="alias" list="ssh-aliases" required defaultValue={field('alias') ?? host?.sshAlias} autoCapitalize="none" spellCheck={false} /></label>
      <datalist id="ssh-aliases">{suggestions.map(alias => <option key={alias} value={alias} />)}</datalist>
      <label>Label (optional)<Input name="label" defaultValue={field('label') ?? host?.label} placeholder="Use the SSH alias" /></label>
      {!host && <label>Host ID (optional)<Input name="id" defaultValue={field('id')} placeholder="Derive from the SSH alias" autoCapitalize="none" spellCheck={false} /></label>}
      <label>Squawk port (optional)<Input name="port" inputMode="numeric" pattern="[0-9]+" defaultValue={field('port') ?? host?.port} placeholder="Detect automatically" /></label>
    </div>
  )
}

export function ConnectionDialog({ actions, hosts, suggestions }: { actions: Actions; hosts: HostSummary[]; suggestions: string[] }) {
  const { dialog, pending, error, open, submit } = actions
  if (!dialog) return error && <p role="alert" className="text-sm text-danger">{error}</p>
  const host = dialog.kind === 'add' ? undefined : dialog.host
  const changed = host && !hosts.some(h => h.id === host.id && h.revision === host.revision)
  const remove = dialog.kind === 'remove'
  const title = remove ? `Remove ${host?.label}?` : host ? `Edit ${host.label}` : 'Add a host'
  return (
    <Dialog open onOpenChange={() => open(null)}>
      <DialogContent showCloseButton={false} className="[overflow-wrap:anywhere]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{remove
            ? `Forget ${host?.id} (${host?.sshAlias}) on this server. The remote server and its tasks keep running. Its data stays there.`
            : host ? `Host ID: ${host.id}. Leave the port blank to detect it automatically.` : 'Choose an alias from this server’s SSH config or type one.'}</DialogDescription>
        </DialogHeader>
        <form className="grid gap-5" onChange={event => actions.setDraft(new FormData(event.currentTarget))} onSubmit={event => {
          event.preventDefault()
          if (!changed) submit(dialog, new FormData(event.currentTarget))
        }}>
          {!remove && <ConnectionFields draft={actions.draft} host={host} suggestions={suggestions} />}
          {changed ? <p role="alert">This connection changed or was removed. Close this form and check the list.</p>
            : error && <p role="alert" className="text-sm text-danger">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={() => open(null)}>Cancel</Button>
            <Button type="submit" variant={remove ? 'danger-ghost' : 'primary'} disabled={pending || changed}>
              {pending ? 'Working…' : remove ? 'Remove host' : host ? 'Save changes' : 'Add host'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
