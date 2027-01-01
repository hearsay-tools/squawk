import { RunnerIcon } from '@/components/runner-icon'
import { ChevronDownIcon, SearchIcon } from '@/components/design-icons'
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

import { DEFAULT_AGENT_ACCOUNT_ID } from '@open-mercato/cezar-api-client/contract/agent-profiles'
import type { ProviderStatus, Runner } from '@open-mercato/cezar-api-client'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { HostLink } from '@/lib/project-router'
import { agentCardPath } from '@/lib/agents-settings-path'
import { runnerDisplayName, runnerEntries, runnerEntry, useRunners } from '@/api/runners'

/**
 * The composer's single-choice pill, factored out of new-task.tsx (#401) so the follow-up
 * surface reuses the exact same runner/model control — one pill grammar, one place to change it.
 */

/** The mockup's `.chip`: a quiet bordered pill that darkens on hover. */
export const chipClass =
  'inline-flex h-[26px] min-w-0 max-w-full items-center gap-1.5 rounded-full border border-control-border bg-card px-2.5 text-xs font-medium text-muted-foreground transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:border-dashed disabled:bg-muted'

export const chevron = (
  <ChevronDownIcon aria-hidden="true" className="size-2.5 shrink-0 text-supporting-foreground" />
)

/** The state of a searchable picker popover: open, the search text, and an `onOpenChange`
 *  that clears the search when the popover closes. */
export function usePickerPopover() {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const onOpenChange = (next: boolean) => {
    setOpen(next)
    if (!next) setSearch('')
  }
  return { open, setOpen, search, setSearch, onOpenChange }
}

interface GroupMember {
  pill: HTMLElement
  box: HTMLElement
  full: HTMLElement
}
interface PrefixGroup {
  register: (id: string, member: GroupMember) => () => void
  /** True while every pill in the row fits with its prefix. */
  showPrefixes: boolean
}
const PrefixGroupContext = createContext<PrefixGroup | null>(null)

const px = (value: string): number => Number.parseFloat(value) || 0

/** The width a pill needs with its full `Field · value` label: everything around the label box
 * (icon, chevron, gaps, padding, border) plus the label's own intrinsic width. Independent of
 * whether the prefix is currently shown, so the decision cannot feed back into itself. */
function naturalWidth({ pill, box, full }: GroupMember): number {
  const style = getComputedStyle(pill)
  const items = [...pill.children].filter((child) => {
    if (child === box) return false
    const childStyle = getComputedStyle(child)
    return childStyle.display !== 'none' && childStyle.position !== 'absolute'
  })
  const around = items.reduce((sum, child) => sum + child.getBoundingClientRect().width, 0)
  const gaps = px(style.columnGap) * items.length
  return around + gaps + full.getBoundingClientRect().width
    + px(style.paddingLeft) + px(style.paddingRight) + px(style.borderLeftWidth) + px(style.borderRightWidth)
}

/** The row layout containing the pills: the nearest grid or flex ancestor. */
function rowContainer(pill: HTMLElement): HTMLElement {
  for (let node = pill.parentElement; node; node = node.parentElement) {
    const display = getComputedStyle(node).display
    if (display === 'grid' || display === 'flex') return node
  }
  return pill.parentElement!
}

/** A one-track grid gives every pill a line of its own at the track's full width, whatever its
 * label. No sibling competes for that width, so the field name stays and only the value truncates
 * (hearsay-tools/squawk#4839): two `Runner default` values stay told apart. */
function stacksPills(container: HTMLElement): boolean {
  const style = getComputedStyle(container)
  const tracks = style.gridTemplateColumns.trim()
  return style.display === 'grid' && tracks !== '' && tracks !== 'none' && !/\s/.test(tracks)
}

/** Pills sharing a visual line must fit it together; separate lines fit independently. A line
 * that holds the `fill` pill (the row's flexible track) beside siblings must fit every prefixed
 * pill in an equal share of it, so the flexible pill stays at least as wide as its widest sibling.
 * Pills in a stacked grid always keep their prefix. */
function allRowsFit(members: GroupMember[], fill: string | undefined): boolean {
  const lines = new Map<HTMLElement, Map<number, GroupMember[]>>()
  for (const member of members) {
    const container = rowContainer(member.pill)
    if (stacksPills(container)) continue
    const byTop = lines.get(container) ?? new Map<number, GroupMember[]>()
    const top = Math.round(member.pill.getBoundingClientRect().top)
    byTop.set(top, [...(byTop.get(top) ?? []), member])
    lines.set(container, byTop)
  }
  for (const [container, byTop] of lines) {
    const style = getComputedStyle(container)
    const available = container.clientWidth - px(style.paddingLeft) - px(style.paddingRight)
    for (const line of byTop.values()) {
      const widths = line.map(naturalWidth)
      const shared = line.length > 1 && line.some((member) => member.pill.dataset.slot === fill)
      const pills = shared ? Math.max(...widths) * line.length : widths.reduce((sum, width) => sum + width, 0)
      if (pills + px(style.columnGap) * (line.length - 1) > available + 0.5) return false
    }
  }
  return true
}

/**
 * Coordinates the prefixes of sibling pills (#541). Wrap a runner/model/effort row in it: every
 * prefix drops as soon as the row cannot hold all of them, so no value truncates while a sibling
 * still spends width on a prefix, and they return together once everything fits. Outside a group
 * each pill decides for itself (#522). With `fill`, a line that holds that pill beside siblings
 * keeps the prefixes only while each prefixed pill fits an equal share of the line.
 * Renders no DOM, so the row's own layout is untouched.
 */
export function PickerPillGroup({ children, fill }: {
  children: ReactNode
  /** The slot of the pill that takes the row's flexible track (the engine row's Model). */
  fill?: string | undefined
}) {
  const members = useRef(new Map<string, GroupMember>())
  const observer = useRef<ResizeObserver | null>(null)
  const [showPrefixes, setShowPrefixes] = useState(true)
  const [departures, setDepartures] = useState(0)
  const fillSlot = useRef(fill)
  const evaluate = useCallback(() => setShowPrefixes(allRowsFit([...members.current.values()], fillSlot.current)), [])
  const register = useCallback((id: string, member: GroupMember) => {
    members.current.set(id, member)
    if (typeof ResizeObserver !== 'undefined') {
      observer.current ??= new ResizeObserver(evaluate)
      for (const element of [member.box, member.full, rowContainer(member.pill)]) observer.current.observe(element)
    }
    evaluate()
    return () => {
      members.current.delete(id)
      if (typeof ResizeObserver !== 'undefined') {
        for (const element of [member.box, member.full]) observer.current?.unobserve(element)
      }
      setDepartures((count) => count + 1)
    }
  }, [evaluate])
  // React runs a leaving pill's cleanup while the row is half replaced. A measurement there makes the
  // browser lay out that state and move the scroll position, so the row is measured afterwards.
  useLayoutEffect(evaluate, [departures, evaluate])
  useLayoutEffect(() => {
    if (fillSlot.current === fill) return
    fillSlot.current = fill
    evaluate()
  }, [fill, evaluate])
  useLayoutEffect(() => () => observer.current?.disconnect(), [])
  const value = useMemo(() => ({ register, showPrefixes }), [register, showPrefixes])
  return <PrefixGroupContext.Provider value={value}>{children}</PrefixGroupContext.Provider>
}

/** Keep the intrinsic full-label width even when the prefix is hidden, avoiding a
 * shrink/restore loop on auto-sized pills. Both measurements follow the actual font
 * and container; a breakpoint cannot tell whether a particular value fits. In a group the
 * hidden prefix releases its width to the row instead (#541): the group measures the natural
 * width itself, so nothing here feeds back into the decision. */
function FieldLabel({ field, children }: { field: string; children: ReactNode }) {
  const box = useRef<HTMLSpanElement>(null)
  const measure = useRef<HTMLSpanElement>(null)
  const group = useContext(PrefixGroupContext)
  const register = group?.register
  const id = useId()
  const [fits, setFits] = useState(true)
  useLayoutEffect(() => {
    const container = box.current!
    const full = measure.current!
    if (register) {
      const pill = container.closest<HTMLElement>('[data-slot$="pill"]')
      return pill ? register(id, { pill, box: container, full }) : undefined
    }
    const update = () => setFits(
      full.getBoundingClientRect().width <= container.getBoundingClientRect().width + 0.5,
    )
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(container)
    observer.observe(full)
    return () => observer.disconnect()
  }, [field, children, id, register])
  const grouped = group !== null
  const showField = grouped ? group.showPrefixes : fits
  // Grouped and prefix-less, the visible label carries the width itself so the row can reclaim it.
  const releasing = grouped && !showField
  return (
    <span ref={box} className="relative min-w-0 overflow-hidden" aria-hidden="true">
      <span ref={measure} className={cn('invisible w-max whitespace-nowrap', releasing ? 'absolute left-0 top-0' : 'block')}>{field} · {children}</span>
      <span data-slot="picker-label" className={cn('block truncate', releasing ? 'relative' : 'absolute inset-0')}>
        {showField ? <span className="text-muted-foreground">{field} · </span> : null}{children}
      </span>
    </span>
  )
}

/** The pill's accessible name: `Field · resolved value` for engine-control pills, the field
 *  name alone otherwise. A non-string label resolves through the options. */
function pillFullLabel({ fieldLabel, ariaLabel, label, options, value }: {
  fieldLabel?: boolean | undefined
  ariaLabel: string
  label: ReactNode
  options: ReadonlyArray<{ value: string; label: string; desc?: string; icon?: ReactNode }>
  value: string
}): string {
  return fieldLabel
    ? `${ariaLabel} · ${typeof label === 'string' ? label : options.find(option => option.value === value)?.label ?? value}`
    : ariaLabel
}

/** The pill's hover explanation: what the setting does, or why it cannot be picked now. */
function pillExplanation({ readOnly, disabled, hint, disabledHint }: {
  readOnly: boolean
  disabled: boolean
  hint: string | undefined
  disabledHint: string | undefined
}): string | undefined {
  return readOnly ? disabledHint ?? hint : disabled ? disabledHint : hint
}

/** `Field · value — explanation` for engine-control pills; the explanation alone otherwise. */
function pillTitle({ fieldLabel, fullLabel, explanation }: {
  fieldLabel?: boolean | undefined
  fullLabel: string
  explanation: string | undefined
}): string | undefined {
  return fieldLabel ? [fullLabel, explanation].filter(Boolean).join(' — ') : explanation
}

/** The pill's visible label: the two-line field layout for engine-control pills, a truncated
 *  value otherwise. */
function pillContents({ icon, fieldLabel, ariaLabel, label }: {
  icon?: ReactNode | undefined
  fieldLabel?: boolean | undefined
  ariaLabel: string
  label: ReactNode
}): ReactNode {
  return <>{icon}{fieldLabel
    ? <FieldLabel field={ariaLabel}>{label}</FieldLabel>
    : <span className="min-w-0 truncate" title={typeof label === 'string' ? label : undefined}>{label}</span>}</>
}

/** A generic single-choice pill (runner / model): DropdownMenu radio semantics,
 *  two-line items (label + quiet description), disabled state carries its reason as `title`. */
export function PickerPill({
  slot,
  ariaLabel,
  label,
  value,
  options,
  onPick,
  disabled = false,
  choicesDisabled = false,
  readOnly = false,
  hint,
  disabledHint,
  status,
  searchPlaceholder,
  icon,
  fieldLabel = false,
  footer,
  onOpenChange,
}: {
  slot: string
  ariaLabel: string
  label: ReactNode
  /** Optional engine-control presentation; compact composer pills keep their defaults. */
  icon?: ReactNode | undefined
  fieldLabel?: boolean | undefined
  value: string
  options: ReadonlyArray<{ value: string; label: string; desc?: string; icon?: ReactNode }>
  onPick: (value: string) => void
  disabled?: boolean
  /** The menu opens, but its choices cannot be picked; only the footer's links work. */
  choicesDisabled?: boolean
  /** Display the resolved value without presenting a selector. */
  readOnly?: boolean
  /** Hover explanation for the enabled pill — what the setting does (e.g. the model pill). */
  hint?: string
  disabledHint?: string | undefined
  /** Quiet non-selectable catalog state, kept inside the menu's accessible reading order. */
  status?: string | undefined
  /** Add a name filter above longer option catalogs. */
  searchPlaceholder?: string
  /** Menu items after the choices that are not choices (links out). Never part of the radio group. */
  footer?: ReactNode
  /** Observe menu open/close transitions (e.g. keep a conditional pill mounted while open). */
  onOpenChange?: (open: boolean) => void
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const visibleOptions = searchPlaceholder
    ? options.filter((option) => option.label.toLowerCase().includes(search.trim().toLowerCase()))
    : options

  useEffect(() => {
    if (!open || !searchPlaceholder) return
    const timeout = window.setTimeout(() => searchRef.current?.focus())
    return () => window.clearTimeout(timeout)
  }, [open, searchPlaceholder])

  const changeOpen = useCallback((next: boolean) => {
    setOpen(next)
    if (!next) setSearch('')
    onOpenChange?.(next)
  }, [onOpenChange])
  // A menu whose pill becomes disabled closes for good: it must not reopen by itself later.
  useEffect(() => {
    if (disabled && open) changeOpen(false)
  }, [disabled, open, changeOpen])

  const retainSearchFocus = (event: PointerEvent<HTMLElement>) => {
    if (searchRef.current && document.activeElement === searchRef.current) event.preventDefault()
  }

  const presentation = icon ? ' h-9 touch:h-tap gap-2 rounded-lg border-border px-3 text-foreground' : ''
  const fullLabel = pillFullLabel({ fieldLabel, ariaLabel, label, options, value })
  const explanation = pillExplanation({ readOnly, disabled, hint, disabledHint })
  const title = pillTitle({ fieldLabel, fullLabel, explanation })
  const contents = pillContents({ icon, fieldLabel, ariaLabel, label })
  if (readOnly) {
    return (
      <span
        data-slot={slot}
        aria-label={fullLabel}
        title={title}
        className={cn(chipClass, presentation, 'cursor-default hover:bg-card hover:text-muted-foreground')}
      >
        {contents}
        {fieldLabel ? <span className="sr-only">{fullLabel}</span> : null}
      </span>
    )
  }
  // One button for every state: a pill that becomes enabled while its page loads must keep its DOM
  // node, or the browser loses its scroll anchor and moves the page under a tap. A disabled button
  // keeps pointer events so its title still explains why it cannot be picked.
  return (
    <DropdownMenu
      open={open && !disabled}
      onOpenChange={changeOpen}
    >
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button
          type="button"
          data-slot={slot}
          aria-label={fullLabel}
          title={title}
          className={cn(chipClass, presentation, 'disabled:pointer-events-auto disabled:cursor-default disabled:hover:text-muted-foreground')}
        >
          {contents}
          {icon ? <ChevronDownIcon aria-hidden="true" className="size-[13px] shrink-0 text-muted-foreground" /> : chevron}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent ref={contentRef} align="start" data-testid={`${slot}-menu`}>
        {searchPlaceholder ? (
          <div data-slot="picker-search" className="mbe-1 flex min-h-tap min-w-56 items-center gap-2 border-b border-border px-2">
            <SearchIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              ref={searchRef}
              type="search"
              aria-label={searchPlaceholder}
              placeholder={searchPlaceholder}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault()
                  event.stopPropagation()
                  const options = contentRef.current?.querySelectorAll<HTMLElement>(
                    '[role="menuitemradio"]:not([data-disabled])',
                  )
                  const next = event.key === 'ArrowDown' ? options?.[0] : options?.[options.length - 1]
                  next?.focus()
                } else if (event.key !== 'Escape') {
                  // Keep printable keys out of Radix's typeahead. Once an arrow moves focus into
                  // the menu, Radix owns the usual ArrowUp/ArrowDown/Enter interaction again.
                  event.stopPropagation()
                }
              }}
              className="h-tap w-0 min-w-0 flex-1 bg-transparent text-sm placeholder:text-muted-foreground"
            />
          </div>
        ) : null}
        <DropdownMenuRadioGroup value={value} onValueChange={onPick}>
          {visibleOptions.map((option) => (
            <DropdownMenuRadioItem
              key={option.value}
              value={option.value}
              disabled={choicesDisabled}
              className={cn('gap-2.5', searchPlaceholder && 'min-h-tap')}
              onPointerMove={retainSearchFocus}
              onPointerLeave={retainSearchFocus}
              onKeyDown={(event) => {
                if (searchRef.current && ((event.key === 'ArrowUp' && option === visibleOptions[0])
                  || (event.key === 'Tab' && event.shiftKey))) {
                  event.preventDefault()
                  event.stopPropagation()
                  searchRef.current.focus()
                }
              }}
            >
              <span className="flex min-w-0 flex-col">
                <span className="text-[13px] font-medium">{option.icon}{option.label}</span>
                {option.desc ? (
                  <span className="text-xs text-muted-foreground">{option.desc}</span>
                ) : null}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {searchPlaceholder && visibleOptions.length === 0 ? (
          <p role="status" className="px-2 py-5 text-center text-xs text-muted-foreground">No matches found.</p>
        ) : null}
        {status ? (
          <DropdownMenuItem disabled onPointerMove={retainSearchFocus} onPointerLeave={retainSearchFocus} className="border-t border-border text-xs text-muted-foreground">
            {status}
          </DropdownMenuItem>
        ) : null}
        {footer}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * One agent account, as this pill needs to show it (spec 2026-07-29-agent-profiles).
 *
 * `id` is the reserved `default` for the DISCOVERED account — the one `agentHomePaths()` finds —
 * and a stored slug otherwise.
 */
export interface RunnerAccountChoice {
  provider: Runner
  id: string
  label: string
  /** The folder, as written. Omitted on a remote cockpit without `settingsAdmin`. */
  configDir?: string | undefined
  /** True for the discovered account, whose sign-in state is the provider-status row. */
  isDefault?: boolean | undefined
  /** Other logins exist, even if none of them is currently connected. */
  hasAlternatives?: boolean
  /** A named account's own sign-in state; absent until the server has probed it. */
  status?: ProviderStatus['status'] | undefined
}

/** How one row of the pill's menu is addressed: the agent, and which of its logins. */
const choiceValue = (runner: Runner, account: string | null): string =>
  account === null ? runner : `${runner}:${account}`

/**
 * Which agent — and, when there is more than one login for it, which account — in ONE flat list:
 *
 *     claude · Default
 *     claude · Klaudiusz
 *     codex
 *
 * Not a runner group with an account group nested under it. Every row is a concrete thing that can
 * run this task, so what will happen is readable at a glance instead of assembled from two
 * selections. An agent with a single login stays a single row, which is why a machine with no extra
 * accounts sees exactly the list it always saw.
 *
 * The pill renders for a CHOICE: more than one runner, or more than one account for one runner. A
 * host with one agent and one login has neither, and the caller leaves it out.
 *
 * Three wire states, and the difference between the first two matters:
 *   - `account === null` — follow the repo's setting. What an untouched pill means, and it stays
 *     true if that setting changes before the task starts.
 *   - `'default'` — the discovered account, EXPLICITLY. Beats the repo setting server-side
 *     (`selectProfile`), which is what makes "claude · Default" mean it in a repo set to another
 *     account.
 *   - a stored id — that account.
 */
export function RunnerPill({
  runners,
  value,
  onPick,
  disabled = false,
  accounts = [],
  account = null,
  repoAccount,
  icon,
  fieldLabel,
  uninstalled = [],
  signedOut = [],
}: {
  runners: readonly Runner[]
  /** Registered runners whose CLI is missing: listed after the choices, greyed out, each a link
   *  to its card on global Settings → Agents. Picking one navigates there and starts nothing. */
  uninstalled?: readonly Runner[]
  /** Installed runners with no signed-in account: listed the same way, as sign-in links. */
  signedOut?: readonly Runner[]
  icon?: ReactNode | undefined
  fieldLabel?: boolean | undefined
  value: Runner
  /** `account` is `null` only while the repo's own choice is still the one in force. */
  onPick: (runner: Runner, account: string | null) => void
  disabled?: boolean
  /** Every login for every runner, discovered accounts included. Empty = the zero-config host. */
  accounts?: readonly RunnerAccountChoice[]
  /** The per-task override. */
  account?: string | null
  /** What the repo's setting resolves to per runner — the row that is selected until overridden. */
  repoAccount?: Partial<Record<Runner, string>> | undefined
}) {
  const registered = useRunners().data
  const available = runnerEntries(registered).filter((r) => runners.includes(r.id))
  const options = available.flatMap((runner) => {
    const logins = accounts.filter((entry) => entry.provider === runner.id)
    // The last healthy login must remain an explicit choice when a sibling fails.
    const name = runner.displayName
    const mark = <RunnerIcon logo={runner.logo} />
    if (logins.length < 2 && !logins[0]?.hasAlternatives) return [{ value: choiceValue(runner.id, null), label: name, icon: mark, desc: runner.pickerDescription }]
    return logins.map((login) => ({
      value: choiceValue(runner.id, login.id),
      label: `${name} · ${login.label}`,
      icon: mark,
      // The folder when available (omitted on a non-admin remote cockpit).
      ...(login.configDir ? { desc: login.configDir } : {}),
    }))
  })

  // A disconnected selection has no menu row. Do not mark a healthy sibling as selected.
  // A disabled pill still opens when it lists a missing CLI: the install links are the way out of
  // "no runner is ready", so they stay reachable while the choices stay locked.
  const linksOnly = disabled && (uninstalled.length > 0 || signedOut.length > 0)
  const selected = account ?? repoAccount?.[value] ?? DEFAULT_AGENT_ACCOUNT_ID
  const selectedLogin = choiceValue(value, selected)
  const plain = choiceValue(value, null)
  const current = options.find(option => option.value === selectedLogin || option.value === plain)
  const unavailable = signedOut.includes(value) || available.some(runner => runner.id === value)
  const logo = runnerEntry(registered, value)?.logo
  const fallback = runnerDisplayName(registered, value) + (unavailable ? ' · Not connected' : '')

  return (
    <PickerPill
      icon={logo ? <RunnerIcon logo={logo} className="me-0" /> : icon}
      fieldLabel={fieldLabel}
      slot="runner-pill"
      ariaLabel="Runner"
      label={current?.label ?? fallback}
      value={current?.value ?? selectedLogin}
      disabled={disabled && !linksOnly}
      choicesDisabled={linksOnly}
      onPick={(next) => {
        const [runner, picked] = next.split(':')
        onPick(runner as Runner, picked ?? null)
      }}
      options={options}
      footer={<UnavailableRunnerLinks uninstalled={uninstalled} signedOut={signedOut} />}
    />
  )
}

/** Not-installed and signed-out runners as menu links to their Settings card. Greyed by colour,
 *  not opacity, so the text keeps its contrast. A link, not a radio row: it can never become the
 *  task's runner. */
export function UnavailableRunnerLinks({ uninstalled, signedOut }: { uninstalled: readonly Runner[]; signedOut: readonly Runner[] }) {
  const registered = useRunners().data
  const entries = runnerEntries(registered).flatMap((entry) => {
    const name = entry.displayName
    if (uninstalled.includes(entry.id)) return [{ id: entry.id, name, state: 'Not installed', action: 'Install in Settings' }]
    if (signedOut.includes(entry.id)) return [{ id: entry.id, name, state: 'Not connected', action: 'Sign in in Settings' }]
    return []
  })
  if (entries.length === 0) return null
  return (
    <>
      <DropdownMenuSeparator />
      {entries.map((entry) => (
        <DropdownMenuItem key={entry.id} asChild className="gap-2.5 ps-8">
          <HostLink to={agentCardPath(entry.id)} data-slot="runner-install-link" data-runner={entry.id}>
            <span className="flex min-w-0 flex-col">
              <span className="text-[13px] font-medium text-muted-foreground"><RunnerIcon logo={runnerEntry(registered, entry.id)?.logo} />{entry.name}</span>
              <span className="text-xs text-muted-foreground">
                {entry.state} · <span className="font-medium text-accent-text">{entry.action}</span>
              </span>
            </span>
          </HostLink>
        </DropdownMenuItem>
      ))}
    </>
  )
}
