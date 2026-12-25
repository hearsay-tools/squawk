import { BellOffIcon, ChevronLeftIcon, SendIcon } from 'lucide-react'
import { useEffect, useId, useRef, useState, type ComponentType, type KeyboardEvent, type RefObject, type SVGProps } from 'react'

import { useTaskActionRequest } from '@/api/cockpit-task-actions'
import { queryKeys } from '@/api/query-keys'
import { cockpitIcon } from '@/components/nav-items'
import { PluginTaskDialog, type DialogAction } from './plugin-task-dialog'
import { useCockpitTaskItems, usePatchRun } from '@/api/queries'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { messagingAllowed, WAKE_LIMIT_DEFAULT, workersAllowed } from '@open-mercato/cezar-api-client/contract/task-options'
import { CompletionControls } from '@/components/completion-controls'
import { ChevronRightIcon, EllipsisIcon, SlidersHorizontalIcon } from '@/components/design-icons'
import { SHEET_ROW_CLASS } from '@/components/nav-row-styles'
import { TaskAccessControls } from '@/components/task-access-controls'
import { WakeLimitControl } from '@/components/wake-limit-control'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { toast } from '@/components/ui/toaster'
import { useConversationsAvailability, useWorkersAvailability } from '@/lib/capabilities'
import { cn } from '@/lib/utils'

/**
 * The task "⋯" menu (hearsay-tools/squawk#4962). It holds actions only, in fixed groups; a group
 * with no item leaves no divider. The task's settings sit behind one "Task settings" row. One list
 * of items renders in two containers: the dropdown at desktop width, a bottom sheet on a phone.
 */
export interface TaskMenuItem {
  key: string
  label: string
  icon: ComponentType<SVGProps<SVGSVGElement>>
  /** Muted text at the end of the row: what the action targets, or what is on. */
  meta?: string | undefined
  /** The tooltip of `meta`. */
  metaTitle?: string | undefined
  /** The row's accessible name, when it must say more than the label and `meta`. */
  ariaLabel?: string | undefined
  /** Red is for an action that deletes. */
  destructive?: boolean
  disabled?: boolean
  onSelect?: () => void
  /** Runs once the menu has closed and takes the focus the "⋯" button would get. For an action
   *  that focuses an input: the menu returns focus to its button as it closes, which would blur
   *  the new input at once. */
  afterClose?: () => void
  /** Opens the task settings: a dialog at desktop width, the sheet's second page on a phone. */
  opensSettings?: boolean
}

export type TaskMenuGroup = readonly TaskMenuItem[]

/** "Auto-merge on", "Archive on" or "Archive, auto-merge on"; undefined when both are off. */
export function afterDoneSummary(run: Pick<ApiRun, 'archiveWhenDone' | 'autoMergePr'>): string | undefined {
  const archive = run.archiveWhenDone === true
  const merge = run.autoMergePr === true
  if (archive && merge) return 'Archive, auto-merge on'
  if (archive) return 'Archive on'
  return merge ? 'Auto-merge on' : undefined
}

/** The "Task settings" row. It names the After Done settings that are on. */
export function taskSettingsItem(run: ApiRun): TaskMenuItem {
  return { key: 'task-settings', label: 'Task settings', icon: SlidersHorizontalIcon, meta: afterDoneSummary(run), opensSettings: true }
}

const SESSION_NOTE = 'Turning one off applies at once. Turning one on reaches a running agent at its next session.'
const GROUP_HEADING = 'px-0 pt-3 pb-1 text-[12px] font-semibold text-muted-foreground'

/** The After Done, Task access and wake-up limit settings of one task, with their help text: the
 *  same rows as New Task. An owned worker shows After Done only; its parent's settings decide its
 *  access, and it has no wake-up limit of its own. */
export function TaskSettingsPanel({ run }: { run: ApiRun }) {
  const patch = usePatchRun(run.id)
  const workers = useWorkersAvailability()
  const conversations = useConversationsAvailability()
  const sessionNoteId = useId()
  const showTaskAccess = run.delegation?.role !== 'worker'
    && run.supervisorRunId === undefined
    && (workers === 'available' || conversations === 'available')
  // `mutateAsync`, not a `mutate` callback: Task settings can close before the server answers,
  // and a refused save must still say so.
  const save = (change: Parameters<typeof patch.mutate>[0]) => {
    void patch.mutateAsync(change).catch((error: Error) => toast(error.message, { tone: 'danger' }))
  }
  return (
    <div data-slot="task-settings" className="min-w-0">
      <p aria-hidden="true" className={GROUP_HEADING}>After Done</p>
      <CompletionControls
        embedded
        archiveWhenDone={run.archiveWhenDone === true}
        autoMergePr={run.autoMergePr === true}
        disabled={patch.isPending}
        onChange={save}
      />
      {showTaskAccess ? (
        <>
          <p aria-hidden="true" className={GROUP_HEADING}>Task access</p>
          <TaskAccessControls
            embedded
            allowWorkers={workersAllowed(run)}
            allowMessaging={messagingAllowed(run)}
            workers={workers}
            conversations={conversations}
            disabled={patch.isPending}
            describedBy={sessionNoteId}
            onChange={save}
          />
          <p id={sessionNoteId} data-slot="task-access-session-note" className="border-t border-border py-3 text-xs text-muted-foreground">{SESSION_NOTE}</p>
        </>
      ) : null}
      {run.delegation?.role !== 'worker' ? (
        <WakeLimitControl
          embedded
          value={run.wakeLimit ?? null}
          // PATCH cannot clear a value, so only a run without one offers Default.
          inherited={run.wakeLimit === undefined ? WAKE_LIMIT_DEFAULT : undefined}
          disabled={patch.isPending}
          helpNote="A higher limit applies from the next timer. It does not restart a task that already waits for you."
          onChange={(wakeLimit) => { if (wakeLimit !== null) save({ wakeLimit }) }}
        />
      ) : null}
    </div>
  )
}

function visibleGroups(groups: readonly TaskMenuGroup[]): TaskMenuGroup[] {
  return groups.filter((group) => group.length > 0)
}

/** A row's name is its label; a row with a note at its end names both, with a comma between
 *  them, since the two spans have no space for a screen reader to read. `ariaLabel` overrides. */
const itemAttributes = (item: TaskMenuItem, label = item.label) => ({
  'data-action': item.key,
  'data-variant': item.destructive ? 'destructive' : 'default',
  'aria-label': item.ariaLabel ?? (item.meta ? `${label}, ${item.meta}` : undefined),
})

function ItemMeta({ item }: { item: TaskMenuItem }) {
  return item.meta ? (
    <span data-slot="task-menu-meta" title={item.metaTitle} className="ms-auto min-w-0 shrink truncate ps-3 text-[12.5px] text-muted-foreground">{item.meta}</span>
  ) : null
}

/** Arrow keys, Home and End move between the rows of the sheet, as they do in the dropdown. */
function moveRowFocus(event: KeyboardEvent<HTMLElement>) {
  const offsets: Record<string, number | 'first' | 'last'> = { ArrowDown: 1, ArrowUp: -1, Home: 'first', End: 'last' }
  const move = offsets[event.key]
  if (move === undefined) return
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])')]
  if (rows.length === 0) return
  event.preventDefault()
  const current = rows.indexOf(document.activeElement as HTMLElement)
  const next = move === 'first' ? 0 : move === 'last' ? rows.length - 1 : (current + move + rows.length) % rows.length
  rows[next]?.focus()
}

interface MenuProps {
  run: ApiRun
  groups: readonly TaskMenuGroup[]
  triggerRef: RefObject<HTMLButtonElement | null>
  /** The task title, beside the sheet's own title. */
  title: string
}

type Selection = { id: string; action: DialogAction }

function usePluginGroup(id: string) {
  const [dialog, setDialog] = useState<Selection>()
  const items = useCockpitTaskItems(id)
  const actions = items.isSuccess && !items.isPaused ? items.data.actions : []
  const current = actions.find(row => row.id === dialog?.id)?.action
  const live = current?.kind === 'dialog' && current.providerId === dialog?.action.providerId
    && current.componentId === dialog.action.componentId ? current : undefined
  const request = useTaskActionRequest(id)
  const group: TaskMenuItem[] = actions.map(({ id: key, label, icon, meta, metaTitle, destructive, action }) => ({
    key, label, meta, metaTitle, destructive: !!destructive,
    icon: icon === 'send' ? SendIcon : icon === 'bell-off' ? BellOffIcon : cockpitIcon(icon),
    ...(action.kind === 'dialog'
      ? { afterClose: () => setDialog({ id: key, action }) }
      : { disabled: request.isPending, onSelect: () => request.mutate(action) }),
  }))
  return { group, dialog: dialog && {
    // The opening payload only keeps a hidden draft mounted. It never authorizes a submission.
    action: live ?? dialog.action, available: !!live, refreshing: items.isFetching,
    retry: () => void items.refetch(),
    onClose: () => setDialog(current => current === dialog ? undefined : current),
  } }
}

/** The menu at both widths. `desktop` picks the container; crossing the width closes the menu. */
export function TaskMenu(props: MenuProps & { desktop: boolean }) {
  const key = queryKeys.runs.cockpitItems(props.run.id)
  // Changing host, project or task must discard pending menu callbacks and dialog drafts.
  return <ScopedTaskMenu key={JSON.stringify(key)} projectId={key[0]} {...props} />
}

function ScopedTaskMenu({ desktop, projectId, ...props }: MenuProps & { desktop: boolean; projectId: string }) {
  const runId = props.run.id
  const { group: pluginGroup, dialog } = usePluginGroup(runId)
  const groups = props.groups.flatMap(group => group.some(item => item.opensSettings) ? [pluginGroup, group] : [group])
  const [open, setOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  // An action that must run once the menu has closed (see `TaskMenuItem.afterClose`).
  const pending = useRef<(() => void) | null>(null)
  useEffect(() => { setOpen(false); setSettingsOpen(false) }, [desktop])

  const select = (item: TaskMenuItem) => {
    if (item.afterClose) pending.current = item.afterClose
    item.onSelect?.()
  }
  const onCloseAutoFocus = (event: Event) => {
    const run = pending.current
    if (!run) return
    pending.current = null
    event.preventDefault()
    run()
  }
  const state = { groups, open, setOpen, select, onCloseAutoFocus }
  return (
    <>
      {desktop ? <DesktopMenu {...props} {...state} onOpenSettings={() => setSettingsOpen(true)} /> : <PhoneMenu {...props} {...state} />}
      {dialog && (
        <PluginTaskDialog {...dialog} projectId={projectId} runId={runId} triggerRef={props.triggerRef} />
      )}
      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent
          data-slot="task-settings-dialog"
          className="gap-1 sm:max-w-[460px]"
          // The menu item that opened the dialog is gone, so focus returns to the menu's button.
          onCloseAutoFocus={(event) => { event.preventDefault(); props.triggerRef.current?.focus() }}
        >
          <DialogHeader>
            <DialogTitle>Task settings</DialogTitle>
            <DialogDescription className="sr-only">What happens after this task is done, and what its agents may do.</DialogDescription>
          </DialogHeader>
          <TaskSettingsPanel run={props.run} />
        </DialogContent>
      </Dialog>
    </>
  )
}

interface ContainerProps extends MenuProps {
  open: boolean
  setOpen: (open: boolean) => void
  select: (item: TaskMenuItem) => void
  onCloseAutoFocus: (event: Event) => void
}

const triggerButton = (triggerRef: RefObject<HTMLButtonElement | null>) => (
  <Button ref={triggerRef} variant="ghost" size="icon" aria-label="Run actions">
    <EllipsisIcon aria-hidden="true" />
  </Button>
)

function DesktopMenu({ groups, triggerRef, open, setOpen, select, onCloseAutoFocus, onOpenSettings }: ContainerProps & { onOpenSettings: () => void }) {
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        {triggerButton(triggerRef)}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-slot="run-actions-menu" className="w-[300px] max-w-[calc(100vw-2rem)]" onCloseAutoFocus={onCloseAutoFocus}>
        {visibleGroups(groups).map((group, index) => (
          <div key={group[0]?.key} role="group">
            {index > 0 ? <DropdownMenuSeparator /> : null}
            {group.map((item) => (
              <DropdownMenuItem
                key={item.key}
                {...itemAttributes(item, item.opensSettings ? `${item.label}…` : item.label)}
                variant={item.destructive ? 'destructive' : 'default'}
                disabled={item.disabled === true}
                onSelect={() => (item.opensSettings ? onOpenSettings() : select(item))}
              >
                <item.icon aria-hidden="true" />
                <span className="shrink-0">{item.opensSettings ? `${item.label}…` : item.label}</span>
                <ItemMeta item={item} />
              </DropdownMenuItem>
            ))}
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const SHEET_CLASS = 'max-h-[calc(100dvh-2.5rem)] gap-0 overflow-y-auto overscroll-contain rounded-t-[20px] border-border bg-sidebar px-[14px] pt-[10px] pb-[max(14px,env(safe-area-inset-bottom))]'

function PhoneMenu({ run, groups, triggerRef, title, open, setOpen, select, onCloseAutoFocus }: ContainerProps) {
  const [page, setPage] = useState<'menu' | 'settings'>('menu')
  const settingsRow = useRef<HTMLButtonElement | null>(null)
  const back = useRef<HTMLButtonElement | null>(null)
  // A page swap removes the focused control; focus goes to the control that undoes the swap.
  const returning = useRef(false)
  useEffect(() => {
    if (!open) return
    if (page === 'settings') back.current?.focus()
    else if (returning.current) settingsRow.current?.focus()
    returning.current = false
  }, [open, page])
  const change = (next: boolean) => {
    setOpen(next)
    if (next) setPage('menu')
  }
  return (
    <Sheet open={open} onOpenChange={change}>
      <SheetTrigger asChild>
        {triggerButton(triggerRef)}
      </SheetTrigger>
      <SheetContent side="bottom" data-slot="run-actions-sheet" showCloseButton={false} aria-describedby={undefined} onCloseAutoFocus={onCloseAutoFocus} className={SHEET_CLASS}>
        {page === 'settings' ? (
          <>
            <div className="mt-[14px] flex items-center gap-1 pb-[2px]">
              <Button ref={back} variant="ghost" size="icon" aria-label="Back to task actions" onClick={() => { returning.current = true; setPage('menu') }}>
                <ChevronLeftIcon aria-hidden="true" />
              </Button>
              <SheetTitle className="text-[17px] leading-tight font-bold">Task settings</SheetTitle>
            </div>
            <div className="px-[10px] pb-1"><TaskSettingsPanel run={run} /></div>
          </>
        ) : (
          <>
            <div className="mt-[14px] flex items-baseline gap-[10px] px-[10px] pb-[6px]">
              <SheetTitle className="text-[17px] leading-tight font-bold">Task</SheetTitle>
              <span data-slot="task-menu-task" className="min-w-0 truncate text-[12.5px] text-soft-foreground">{title}</span>
            </div>
            <div role="menu" aria-label="Task actions" data-slot="run-actions-menu" className="flex flex-col gap-[2px]" onKeyDown={moveRowFocus}>
              {visibleGroups(groups).map((group, index) => (
                <div key={group[0]?.key} role="group" className="flex flex-col gap-[2px]">
                  {index > 0 ? <div role="separator" className="mx-[10px] my-[6px] border-t border-border" /> : null}
                  {group.map((item) => (
                    <button
                      key={item.key}
                      ref={item.opensSettings ? settingsRow : undefined}
                      type="button"
                      role="menuitem"
                      {...itemAttributes(item)}
                      disabled={item.disabled === true}
                      className={cn(SHEET_ROW_CLASS, 'text-start disabled:opacity-50', item.destructive && 'text-destructive [&_svg]:text-destructive')}
                      onClick={() => {
                        if (item.opensSettings) return setPage('settings')
                        select(item)
                        setOpen(false)
                      }}
                    >
                      <item.icon aria-hidden="true" />
                      <span className="min-w-0 shrink-0 truncate">{item.label}</span>
                      <ItemMeta item={item} />
                      {item.opensSettings ? <ChevronRightIcon aria-hidden="true" className={cn('!size-[15px]', !item.meta && 'ms-auto')} /> : null}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  )
}
