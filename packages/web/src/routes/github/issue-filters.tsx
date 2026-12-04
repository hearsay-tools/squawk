import { useEffect, useRef, useState, type RefObject } from 'react'
import type { GithubData } from '@open-mercato/cezar-api-client'
import { ChevronDownIcon, RefreshCwIcon, TriangleAlertIcon, UserRoundIcon } from '@/components/design-icons'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

// The picker is sized by the control, never by its option text, so loading / unavailable / board names cannot move it.
const picker = 'w-44 max-w-full'
const control = 'min-h-tap min-w-tap shrink-0 rounded-md border border-input bg-card px-3 text-sm font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-ring disabled:opacity-60'
const ALL_BOARDS_VALUE = '__all__'

function issueAssigneeLogins(issues: GithubData['issues'], assignees: readonly string[]): string[] {
  const logins = new Map<string, string>()
  for (const issue of issues) for (const login of issue.assignees ?? []) logins.set(login.toLowerCase(), login)
  for (const login of assignees) logins.set(login.toLowerCase(), login)
  return [...logins.values()].sort((a, b) => a.localeCompare(b))
}

function issueIsAssignedToMe(viewerLogin: string | undefined, assignees: readonly string[]): boolean {
  return !!viewerLogin && assignees.length === 1 && assignees[0]?.toLowerCase() === viewerLogin.toLowerCase()
}

function issueProjectsStatus(data: GithubData): string {
  const kept = ' Previous memberships are shown; issues with unknown membership remain visible.'
  return data.projectsState === 'refreshing' && data.projects ? `Refreshing project boards.${kept}`
    : data.projectsState === 'unavailable' && data.projects ? `${data.projectsReason}${kept}`
    : data.projects ? '' : data.projectsReason ?? (data.projectsState === 'refreshing' ? 'Project memberships pending.' : 'Project boards unavailable.')
}

function issueFiltersMessage(data: GithubData): string {
  return [!data.viewerLogin ? 'GitHub login unavailable.' : '', issueProjectsStatus(data)].filter(Boolean).join(' ')
}

function IssueAssigneePicker({
  options,
  assignees,
  onAssigneesChange,
}: {
  options: string[]
  assignees: readonly string[]
  onAssigneesChange: (next: string[]) => void
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={`${control} inline-flex items-center gap-1.5`} disabled={options.length === 0}>
          Assignee{assignees.length ? ` · ${assignees.length}` : ''}
          <ChevronDownIcon size={12} aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 max-w-[calc(100vw-2rem)] p-2">
        <fieldset className="max-h-[min(16rem,var(--radix-popover-content-available-height))] overflow-y-auto">
          <legend className="px-2 text-xs text-muted-foreground">Match any selected assignee</legend>
          {options.map(login => {
            const checked = assignees.some(a => a.toLowerCase() === login.toLowerCase())
            return <label key={login.toLowerCase()} className="flex min-h-tap cursor-pointer items-center gap-2 rounded px-2 hover:bg-muted">
              <input type="checkbox" checked={checked} onChange={() => onAssigneesChange(checked
                ? assignees.filter(a => a.toLowerCase() !== login.toLowerCase()) : [...assignees, login])} />
              <span className="break-all text-sm">{login}</span>
            </label>
          })}
        </fieldset>
      </PopoverContent>
    </Popover>
  )
}

function IssueProjectPicker({
  data,
  projectId,
  onProjectChange,
  pickerRef,
}: {
  data: GithubData
  projectId: string
  onProjectChange: (next: string) => void
  pickerRef: RefObject<HTMLButtonElement | null>
}) {
  if (data.projects?.length) {
    return (
      <Select
        value={projectId || ALL_BOARDS_VALUE}
        onValueChange={(next) => onProjectChange(next === ALL_BOARDS_VALUE ? '' : next)}
      >
        <SelectTrigger
          ref={pickerRef}
          aria-label="Project board"
          data-slot="gh-board-filter"
          data-value={projectId}
          className={`${control} ${picker} justify-between`}
        >
          <SelectValue placeholder="All boards" />
        </SelectTrigger>
        <SelectContent align="start">
          <SelectItem value={ALL_BOARDS_VALUE}>All boards</SelectItem>
          {data.projects.map(board => (
            <SelectItem key={board.id} value={board.id} data-board={board.id}>
              {board.title}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    )
  }
  if (data.projects || data.projectsState) {
    const emptyLabel = data.projects
      ? 'No boards'
      : data.projectsState === 'refreshing'
        ? 'Loading boards…'
        : 'Boards unavailable'
    return (
      <Select disabled value={ALL_BOARDS_VALUE}>
        <SelectTrigger
          ref={pickerRef}
          aria-label="Project board"
          data-slot="gh-board-filter"
          data-value=""
          className={`${control} ${picker} justify-between`}
        >
          <SelectValue placeholder={emptyLabel}>{emptyLabel}</SelectValue>
        </SelectTrigger>
        <SelectContent align="start">
          <SelectItem value={ALL_BOARDS_VALUE}>{emptyLabel}</SelectItem>
        </SelectContent>
      </Select>
    )
  }
  return null
}

function IssueStatusPopover({
  data,
  message,
  lastMessage,
  hasMessage,
  statusOpen,
  setStatusOpen,
  triggerRef,
  contentRef,
}: {
  data: GithubData
  message: string
  lastMessage: { current: string }
  hasMessage: boolean
  statusOpen: boolean
  setStatusOpen: (open: boolean) => void
  triggerRef: RefObject<HTMLButtonElement | null>
  contentRef: RefObject<HTMLDivElement | null>
}) {
  return (
    <>
      {/* Always mounted at one fixed size: a message that appeared or wrapped inline would move every
          control and the list below it. The live text is read aloud from the status; sighted users
          open the full wrapped text from the button, which works by touch as well as by hover. */}
      <p role="status" className="sr-only">{message}</p>
      <Popover open={statusOpen} onOpenChange={setStatusOpen}>
        <PopoverTrigger asChild>
          <button ref={triggerRef} type="button" className={`${control} inline-flex items-center justify-center max-md:order-last ${message ? '' : 'invisible'}`} aria-label="Project board status" tabIndex={message ? undefined : -1}>
            {data.projectsState === 'refreshing'
              ? <RefreshCwIcon size={14} aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
              : <TriangleAlertIcon size={14} aria-hidden="true" className="size-3.5" />}
          </button>
        </PopoverTrigger>
        <PopoverContent ref={contentRef} align="start" data-slot="gh-issue-status" onCloseAutoFocus={event => { if (!hasMessage) event.preventDefault() }} className="w-72 max-w-[calc(100vw-2rem)] p-3 text-xs text-muted-foreground">{message || lastMessage.current}</PopoverContent>
      </Popover>
    </>
  )
}

/** Issue-only controls. A metadata failure disables its own filter, never the list. */
export function IssueFilters({ data, assignees, projectId, onAssigneesChange, onProjectChange }: {
  data: GithubData
  assignees: readonly string[]
  projectId: string
  onAssigneesChange: (next: string[]) => void
  onProjectChange: (next: string) => void
}) {
  const [statusOpen, setStatusOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const pickerRef = useRef<HTMLButtonElement>(null)
  const meRef = useRef<HTMLButtonElement>(null)
  const options = issueAssigneeLogins(data.issues, assignees)
  const isMe = issueIsAssignedToMe(data.viewerLogin, assignees)
  const message = issueFiltersMessage(data)
  const hasMessage = message !== ''
  // The popover stays mounted for the frame in which focus is handed over, so keep its last words.
  const lastMessage = useRef(message)
  if (hasMessage) lastMessage.current = message
  const messageGone = useRef(!hasMessage)
  messageGone.current = !hasMessage
  const handOffFocus = () => (pickerRef.current && !pickerRef.current.disabled ? pickerRef.current : meRef.current)?.focus()
  useEffect(() => {
    const node = triggerRef.current
    if (!node) return
    // Hiding the focused button blurs it while React is committing, where React drops its own focus
    // events, so listen natively. The browser clears focus after this event, so hand over once it settled.
    const onBlur = (event: FocusEvent) => {
      if (messageGone.current && !event.relatedTarget) requestAnimationFrame(() => {
        if (!document.activeElement || document.activeElement === document.body) handOffFocus()
      })
    }
    node.addEventListener('blur', onBlur)
    return () => node.removeEventListener('blur', onBlur)
  }, [])
  useEffect(() => {
    if (hasMessage) return
    // The status button hides itself once there is nothing to say. Close it, and if focus was in it
    // hand focus to the control the message was about instead of letting it fall to <body>.
    const active = document.activeElement
    const held = !!active && (active === triggerRef.current || !!contentRef.current?.contains(active))
    setStatusOpen(false)
    if (held) handOffFocus()
  }, [hasMessage])
  return (
    <div className="contents" data-slot="gh-issue-filters">
      <IssueAssigneePicker options={options} assignees={assignees} onAssigneesChange={onAssigneesChange} />
      {/* A boolean filter chip, not a picker: a pill with a person glyph and no chevron, so it
          never reads as one more dropdown beside Labels, Assignee and the board picker. Pressed, it
          wears the selected filter-pill tokens (`FacetPill`), in both themes. */}
      <button ref={meRef} type="button" data-slot="gh-assigned-me" className={`${control} inline-flex items-center gap-1.5 aria-pressed:border-accent-strong aria-pressed:bg-accent-strong aria-pressed:text-accent-strong-foreground aria-pressed:hover:bg-accent-strong`} disabled={!data.viewerLogin} aria-pressed={isMe}
        onClick={() => onAssigneesChange(isMe ? [] : [data.viewerLogin!])}>
        <UserRoundIcon size={14} aria-hidden="true" className="size-3.5 shrink-0" />
        Assigned to me
      </button>
      <IssueProjectPicker data={data} projectId={projectId} onProjectChange={onProjectChange} pickerRef={pickerRef} />
      <IssueStatusPopover
        data={data}
        message={message}
        lastMessage={lastMessage}
        hasMessage={hasMessage}
        statusOpen={statusOpen}
        setStatusOpen={setStatusOpen}
        triggerRef={triggerRef}
        contentRef={contentRef}
      />
    </div>
  )
}
