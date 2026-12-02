import { BellOffIcon, InfoIcon, MessageSquareIcon, SendIcon } from 'lucide-react'
import { useEffect, useId, useState } from 'react'

import { useNotifyRun, useProjects } from '@/api/queries'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { ChevronDownIcon } from '@/components/design-icons'
import { Pill } from '@/components/pill'
import { StatusDot } from '@/components/status-dot'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toaster'
import { useWebhooksAvailability } from '@/lib/capabilities'
import { useActiveProjectId } from '@/lib/project-router'
import { taskWebhooks, webhookLabel, webhookNames, type TaskWebhookTarget } from '@/lib/webhook'

/**
 * "Hand off" (#589, spec 2026-09-25-task-webhook-handoff): give the rest of a task to the bot
 * behind the project's task webhook with one click. The button opens a dialog with an optional
 * note — a bottom sheet on a phone — and, once on, becomes a "Notifying" chip whose menu sends
 * another note or stops notifying. On a phone the same actions are items of the run actions menu,
 * and a send icon beside the status marks a run that notifies (hearsay-tools/squawk#4581).
 *
 * The note goes to the webhook only, never into the agent session, and the dialog says so: a
 * user who wants the agent to know something writes to the agent. Rendered only when there is
 * somewhere to notify — the project has a webhook with task notifications on, or this run is
 * already notifying one that has since been removed, so it can still be switched off. Every task
 * webhook gets the hand-off (hearsay-tools/cezarion#1576); there is no per-run pick, so the dialog
 * and the menu name them all.
 */
/** The project's webhooks with task notifications on. */
function useTaskWebhooks(): TaskWebhookTarget[] {
  const projectId = useActiveProjectId()
  const projects = useProjects()
  return taskWebhooks(projects.data?.projects?.find((project) => project.id === (projectId ?? projects.data?.bootProject)))
}

/** Host and path of every target, one per line — the secondary text a tooltip carries. */
const destinations = (targets: readonly TaskWebhookTarget[]) =>
  targets.map((target) => `${target.name}: ${webhookLabel(target.url)}`).join('\n')

/** The hand-off state of one run, shared by the desktop button and the phone run-actions menu
 *  (hearsay-tools/squawk#4581). `visible` is the one rule for both: the webhooks plugin is present,
 *  and the project has a task webhook or this run still notifies one that was removed. `dialog` is
 *  the hand-off and note dialog; the caller renders it outside any menu, so it outlives the menu. */
export function useHandoff(run: ApiRun) {
  const webhooks = useWebhooksAvailability()
  const targets = useTaskWebhooks()
  const reachable = targets.length > 0
  const notify = useNotifyRun(run.id)
  const [mode, setMode] = useState<'handoff' | 'note' | null>(null)
  const notifying = run.notify === true

  const stop = () =>
    notify.mutate(
      { notify: false },
      {
        onSuccess: () => toast('Stopped notifying the webhook'),
        onError: (error: Error) => toast(`Could not stop notifying. ${error.message}`, { tone: 'danger' }),
      },
    )

  const dialog = reachable ? (
    <HandoffDialog
      mode={mode}
      targets={targets}
      pending={notify.isPending}
      onOpenChange={(open) => !open && setMode(null)}
      onSubmit={(message) =>
        notify.mutate(
          { notify: true, ...(message ? { message } : {}) },
          {
            onSuccess: () => {
              setMode(null)
              toast(mode === 'note' ? 'Note sent to the webhook' : 'Handed off to the webhook')
            },
            onError: (error: Error) => toast(`Could not hand off. ${error.message}`, { tone: 'danger' }),
          },
        )
      }
    />
  ) : null

  return {
    visible: webhooks !== 'absent' && (reachable || notifying),
    notifying,
    reachable,
    targets,
    pending: notify.isPending,
    open: setMode,
    stop,
    dialog,
  }
}

type Handoff = ReturnType<typeof useHandoff>

export function HandoffAction({ run }: { run: ApiRun }) {
  const handoff = useHandoff(run)
  if (!handoff.visible) return null
  const { notifying, reachable, targets } = handoff

  return (
    <>
      {notifying ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              data-slot="notifying-chip"
              className="gap-1.5"
              aria-label={reachable ? `Notifying ${webhookNames(targets)} — webhook actions` : 'Notifying — webhook actions'}
              title={reachable ? destinations(targets) : undefined}
            >
              <StatusDot tone="success" />
              <span>Notifying</span>
              <ChevronDownIcon aria-hidden="true" className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" data-slot="notifying-menu" className="w-[240px] max-w-[calc(100vw-2rem)] p-2">
            {reachable ? (
              <DropdownMenuLabel data-slot="notifying-targets" className="flex flex-col gap-0.5 px-2 py-1.5 text-xs font-normal text-muted-foreground">
                {targets.map((target) => (
                  <span key={target.id} data-webhook-target={target.id} className="truncate" title={webhookLabel(target.url)}>
                    {target.name}
                  </span>
                ))}
              </DropdownMenuLabel>
            ) : null}
            {reachable ? (
              <DropdownMenuItem className="min-h-tap" onSelect={() => handoff.open('note')}>
                <MessageSquareIcon aria-hidden="true" /> Send a note…
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem variant="destructive" className="min-h-tap" disabled={handoff.pending} onSelect={handoff.stop}>
              <BellOffIcon aria-hidden="true" /> Stop notifying
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <Button
          variant="outline"
          data-action="handoff"
          className="max-md:px-0"
          aria-label="Hand off to webhook"
          onClick={() => handoff.open('handoff')}
        >
          <SendIcon aria-hidden="true" />
          <span className="max-md:sr-only">Hand off</span>
        </Button>
      )}
      {handoff.dialog}
    </>
  )
}

/** The phone run-actions menu's webhook group (hearsay-tools/squawk#4581): a label that names the
 *  webhooks, then "Hand off to webhook…", or "Send a note…" and "Stop notifying" while the run
 *  notifies. A run that notifies a removed webhook keeps "Stop notifying" only. */
export function HandoffMenuItems({ handoff }: { handoff: Handoff }) {
  if (!handoff.visible) return null
  const { notifying, reachable, targets } = handoff
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuLabel data-slot="handoff-menu-label" className="truncate px-2 py-3 text-[12px] font-normal text-muted-foreground uppercase" title={reachable ? destinations(targets) : undefined}>
        {reachable ? `Webhook · ${webhookNames(targets)}` : 'Webhook'}
      </DropdownMenuLabel>
      {notifying ? (
        <>
          {reachable ? (
            <DropdownMenuItem data-action="handoff-note" className="min-h-tap" onSelect={() => handoff.open('note')}>
              Send a note…
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem data-action="handoff-stop" variant="destructive" className="min-h-tap" disabled={handoff.pending} onSelect={handoff.stop}>
            Stop notifying
          </DropdownMenuItem>
        </>
      ) : (
        <DropdownMenuItem data-action="handoff" className="min-h-tap" onSelect={() => handoff.open('handoff')}>
          Hand off to webhook…
        </DropdownMenuItem>
      )}
    </>
  )
}

/** The phone status line's notifying mark (hearsay-tools/squawk#4581): a send icon in the success
 *  colour beside the status while the run notifies. No visible text and not a control; its name
 *  says it notifies and which webhooks. Hidden with the webhooks plugin, as every webhook surface. */
export function NotifyingStatus({ run }: { run: ApiRun }) {
  const webhooks = useWebhooksAvailability()
  const targets = useTaskWebhooks()
  if (run.notify !== true || webhooks === 'absent') return null
  return (
    <Pill
      data-slot="notifying-status"
      role="img"
      aria-label={targets.length > 0 ? `Notifying ${webhookNames(targets)}` : 'Notifying'}
      title={targets.length > 0 ? destinations(targets) : undefined}
      className="shrink-0 px-2 py-px leading-4"
    >
      <SendIcon aria-hidden="true" className="size-3 text-success" />
    </Pill>
  )
}

/**
 * The hand-off dialog. One component for both widths: below `sm` the same Radix dialog is pinned
 * to the bottom edge as a sheet, with full-width stacked actions inside the thumb zone and the
 * safe-area inset under them. CSS only, so resizing never swaps the component under a user who
 * is typing a note.
 */
function HandoffDialog({
  mode,
  targets,
  pending,
  onOpenChange,
  onSubmit,
}: {
  mode: 'handoff' | 'note' | null
  targets: readonly TaskWebhookTarget[]
  pending: boolean
  onOpenChange: (open: boolean) => void
  onSubmit: (message: string) => void
}) {
  const noteId = useId()
  const hintId = useId()
  const [note, setNote] = useState('')
  // The dialog stays mounted between uses, so a note already sent must not reopen with it.
  useEffect(() => {
    if (mode !== null) setNote('')
  }, [mode])
  const isNote = mode === 'note'
  const names = webhookNames(targets)

  return (
    <Dialog
      open={mode !== null}
      onOpenChange={(open) => {
        if (!open) setNote('')
        onOpenChange(open)
      }}
    >
      <DialogContent
        data-slot="handoff-dialog"
        className="max-sm:top-auto max-sm:bottom-0 max-sm:left-0 max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-b-none max-sm:rounded-t-xl max-sm:border-x-0 max-sm:border-b-0 max-sm:pb-[max(1.5rem,env(safe-area-inset-bottom))] max-sm:data-[state=open]:slide-in-from-bottom max-sm:data-[state=open]:zoom-in-100 max-sm:data-[state=closed]:slide-out-to-bottom max-sm:data-[state=closed]:zoom-out-100"
      >
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault()
            onSubmit(note.trim())
          }}
        >
          <DialogHeader className="text-left">
            <DialogTitle>{isNote ? `Send a note to ${targets.length === 1 ? 'the webhook' : 'the webhooks'}` : 'Hand off to webhook'}</DialogTitle>
            <DialogDescription>
              <span data-webhook-destination="" title={destinations(targets)}>
                {isNote
                  ? `${names} ${targets.length === 1 ? 'gets' : 'get'} this note with the task's current status.`
                  : `${names} will start receiving this task's status updates. Add a note (optional).`}
              </span>
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <label htmlFor={noteId} className="text-[13px] font-medium">
              Note
            </label>
            <Textarea
              id={noteId}
              data-slot="handoff-note"
              aria-describedby={hintId}
              rows={4}
              maxLength={100_000}
              className="min-h-24"
              placeholder="e.g. Take over from here, ping me when the PR is green"
              value={note}
              onChange={(event) => setNote(event.target.value)}
            />
            <p id={hintId} className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
              <InfoIcon aria-hidden="true" className="size-3.5 shrink-0" />
              The note goes to the webhook only, not to the agent.
            </p>
          </div>
          <DialogFooter className="gap-2 max-sm:flex-col-reverse max-sm:[&>button]:w-full">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="contrast"
              data-action="handoff-submit"
              disabled={pending || (isNote && note.trim() === '')}
            >
              <SendIcon aria-hidden="true" />
              {isNote ? 'Send note' : 'Hand off'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
