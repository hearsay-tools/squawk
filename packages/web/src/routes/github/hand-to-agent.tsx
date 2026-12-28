import { pickSkill, skillKey, type PickedSkill } from '@/lib/skills'
import type { RunnerSkill } from '@open-mercato/cezar-api-client/contract/runner-skills'
import './github-layout.css'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { EyeIcon, PlayIcon,  } from 'lucide-react'
import { ArrowLeftIcon, CheckIcon, ChevronDownIcon, SparklesIcon, UserRoundIcon, WorkflowIcon, XIcon } from '@/components/design-icons'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Link } from '@/lib/project-router'

import { createRun, putUiState } from '@/api/client'
import { useQueryScope } from '@/api/project-scope-context'
import { useRunnerSkills, queryKeys, useUiState } from '@/api/queries'
import type { GithubItem, WorkflowDef } from '@open-mercato/cezar-api-client'
import { DEFAULT_AGENT_ACCOUNT_ID } from '@open-mercato/cezar-api-client/contract/agent-profiles'
import { EnginePills, engineRunBody, useResolvedEngine, type EnginePick, type ResolvedEngine } from '@/components/engine-pills'
import { PickerPill, chipClass, usePickerPopover } from '@/components/picker-pill'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { toast } from '@/components/ui/toaster'
import { PromptTemplateMenu } from '@/components/prompt-template-menu'
import { SkillPreviewDialog } from '@/components/skill-detail'
import { githubRunBody, githubTaskRef } from '@/lib/github-task'
import {
  autoApplyText,
  insertTemplate,
  normalizePromptTemplates,
  resolveAutoApply,
  resolveInsertCaret,
} from '@/lib/prompt-templates'
import {
  bumpSkillUsage,
  isProjectSkill,
  searchSkillsForDisplay,
  searchWorkflows,
  skillKeywords,
} from '@/lib/skills'
import { isChordSubmit, submitShortcutHint } from '@/lib/use-submit-shortcut'
import { cn } from '@/lib/utils'
import { useUnsentDraft } from '@/lib/version-reload'

import { readFollowupPrompt, writeFollowupPrompt } from './hand-to-agent-draft'
import { ItemTaskButton } from './handoff-header-action'
import type { GithubRowTask } from './use-github-row-tasks'

/**
 * The detail pane's "Hand this to the agent" panel: the legacy chip walls replaced by
 * searchable cmdk dropdowns (#385) — one single-select for the workflow, one multi-select for
 * skills, project skills first and bold (#377), the same grammar as the /new composer's
 * source picker. The run body is `githubRunBody`'s three-way rule (lib/github-task.ts), so
 * the POST is exactly the legacy tab's.
 *
 * Picker state lives in the shared project session, not here (legacy parity: your workflow/skill selection
 * survives switching between issues — it is a way of working, not a property of one item) —
 * `useHandToAgentState` also persists it to localStorage (#408) so it survives a reload and pre-fills a
 * hand-off you have never touched (`hand-to-agent-draft.ts`). `skills` arrives already ordered
 * most-used → project → global (`orderSkillsByUsage`, #519) — this component just renders it.
 * The runner/model pills (#401) share that session for the same reason.
 *
 * The selected skills render as an always-visible chip row OUTSIDE the dropdown — the legacy
 * invariant "the filter can't hide your selection", carried over: cmdk may filter the list,
 * never the selection.
 *
 * The custom prompt persists per-item to localStorage as you type (#408 — keyed by `item.url`
 * so distinct hand-off targets never collide) and submits on ⌘/Ctrl+Enter — deliberately NOT
 * on a bare Enter, unlike the thread composer's `isSubmitShortcut`: this is a multi-line
 * instructions box, so Enter alone inserts a newline (the textarea's own default).
 */
export function HandToAgent({
  item,
  workflows,
  skills,
  workflow,
  onWorkflowChange,
  selectedSkills,
  onSkillsChange,
  engine,
  onEngineChange,
  queuedRunId,
  onQueued,
  listPath,
  task,
}: {
  item: GithubItem
  workflows: readonly WorkflowDef[]
  skills: readonly RunnerSkill[]
  workflow: string | null
  onWorkflowChange: (workflow: string | null) => void
  selectedSkills: readonly PickedSkill[]
  onSkillsChange: (skills: readonly PickedSkill[]) => void
  /** Which backend runs it (#401) — route state, like the pickers above. */
  engine: EnginePick
  onEngineChange: (engine: EnginePick) => void
  /** The run already queued from this item, if any — the row under the panel then offers its task. */
  queuedRunId: string | null
  onQueued: (url: string, runId: string) => void
  /** The list the page came from: after a run, "Back to the list" goes there. Absent (the task
   *  tab) draws no Back button. */
  listPath?: string | undefined
  /** The task that names the item, for the task button's state. */
  task?: GithubRowTask | null | undefined
}) {
  const queryClient = useQueryClient()
  const uiState = useUiState()
  const kindLabel = item.kind === 'pr' ? 'PR' : 'issue'
  // A missing picked path stays visible and blocks start until the user removes it.
  const resolved = useResolvedEngine(engine)
  const listed = useRunnerSkills(resolved.runner, resolved.account)
  const validSkills = selectedSkills.filter((entry) => listed.unchecked || entry.path === undefined || skills.some((skill) => skill.id === entry.id && (entry.path === undefined || skill.path === entry.path)))
  const missingSkills = validSkills.length !== selectedSkills.length
  // Step open validates every selected id, including typed ids from an unavailable list.
  // The box is PRE-FILLED with the item's reference (#524) rather than starting empty: what you
  // see is what the agent gets, and it is editable — the previous "empty means the default
  // prompt" contract made the composed text invisible, so a user typing their own instruction
  // could not tell the item context had been dropped. Refs only, never the quoted body: a wall
  // of issue text is unreadable in a box you are meant to edit, and the URL is right there.
  // Captured ONCE per mount, not recomputed per render: `prompt` is seeded from it, so the two
  // must not drift. The tab can replace an item's payload while it stays open (the live read of
  // page 1, a focus refetch or Refresh — `useGithubPages`), and the component is keyed by
  // `item.url`, not by title — so a title that differs between two payloads would otherwise leave
  // `prompt !== base`, which reads as "user-owned": the pre-fill would be persisted as a draft and
  // auto-apply would stop.
  const [base] = useState(() => githubTaskRef(item))
  // The route remounts this component per item (key={item.url}); the DRAFT — not plain component
  // state (#408) — restores whatever was typed for THIS item, so switching away and back (or a
  // page refresh) never loses it. No draft stored → the pre-fill.
  const [prompt, setPrompt] = useState(() => readFollowupPrompt(item.url) || base)
  /** The user wrote in the box since the last run. This holds the page also when the draft is stored: a browser can
   *  refuse a write or a delete. A pre-fill or the templates of a skill are no input to lose. */
  const [promptEdited, setPromptEdited] = useState(false)
  useUnsentDraft(promptEdited)
  const promptRef = useRef<HTMLTextAreaElement>(null)
  const caretRef = useRef<number | null>(null)
  useEffect(() => {
    // An untouched box stores NOTHING — persisting the pre-fill would leave a draft behind for
    // every GitHub item ever opened, which is exactly what the store's "no trace" rule avoids.
    writeFollowupPrompt(item.url, prompt === base ? '' : prompt)
  }, [item.url, prompt, base])

  // Follow-up prompt templates (#413): built-in unless the user has edited them in Settings →
  // Prompt templates (`ui-state.json`'s `promptTemplates`).
  const templates = useMemo(
    () => normalizePromptTemplates(uiState.data?.promptTemplates),
    [uiState.data?.promptTemplates],
  )
  const insertPromptTemplate = (snippet: string) => {
    const el = promptRef.current
    const caret = resolveInsertCaret({
      prompt,
      base,
      selectionStart: el?.selectionStart ?? null,
      focused: document.activeElement === el,
      remembered: caretRef.current,
    })
    const result = insertTemplate(prompt, caret, snippet)
    setPrompt(result.text)
    setPromptEdited(true)
    caretRef.current = result.caret
    // Restore focus + caret after the state update repaints the textarea. The menu's Popover
    // suppresses its own focus-return (`onCloseAutoFocus`), so this is the last word on focus.
    requestAnimationFrame(() => {
      promptRef.current?.focus()
      promptRef.current?.setSelectionRange(result.caret, result.caret)
    })
  }

  // Auto-apply (#413 follow-up): picking a skill fills the prompt with the templates assigned to
  // it — but only while the box is untouched, per `resolveAutoApply`. Deselecting takes the
  // auto-applied text back out again, so the box always reflects the current selection until the
  // moment the user types, after which it is theirs.
  const autoText = autoApplyText(templates, validSkills.map((skill) => skill.id))
  const promptRefValue = useRef(prompt)
  promptRefValue.current = prompt
  const autoAppliedRef = useRef('')
  useEffect(() => {
    // Reads/writes go through refs, never a setState updater: StrictMode double-invokes those in
    // dev, which would double-apply the ref bookkeeping (the composer's #double-paste hazard).
    // `base` is passed so the PRE-FILLED reference still reads as "untouched" and auto-applied
    // template text stacks below it instead of wiping it (#524).
    const autoApplied = resolveAutoApply(
      promptRefValue.current,
      autoAppliedRef.current,
      autoText,
      base,
    )
    autoAppliedRef.current = autoApplied.applied
    if (autoApplied.text !== promptRefValue.current) setPrompt(autoApplied.text)
    // `autoText` is a derived STRING, so this fires only when the assigned set really changes —
    // not on every render that rebuilds the skills array.
  }, [autoText, base])

  const projectId = useQueryScope()
  const start = useMutation({
    mutationFn: async () => {
      if (!resolved.canRun || missingSkills) return null
      return createRun(githubRunBody(item, workflow, validSkills, prompt, engineRunBody(resolved)), projectId)
    },
    onSuccess: (created) => {
      if (created === null) return
      const run = created
      if (run) onQueued(item.url, run.id)
      // The task button sits BELOW the button, which on a phone is
      // typically off-screen or behind the keyboard right after the tap — so the hand-off also
      // confirms itself as a toast, the way every other cockpit action does. Unconditional, not
      // mobile-only: a second confirmation costs nothing on desktop, and a viewport-conditional
      // toast is one more thing to get wrong.
      toast(`Added to the queue — ${kindLabel} #${item.number}`)
      // Frequency sort (#408): every hand-off skill counts, mirroring the /new composer.
      // Only bump once the CURRENT map is actually known (`uiState.data` present). The PUT
      // merge is shallow (`uiStateSchema` passthrough, src/server/server.ts), so the client
      // must send the WHOLE map — bumping off an unresolved or errored query would send a
      // one-entry map and REPLACE every count the user has accumulated. Skipping the bump
      // costs one count; sending it would cost the whole history. Fire-and-forget either way.
      if (validSkills.length > 0 && uiState.data !== undefined) {
        const nextUsage = validSkills.reduce(
          (usage, skill) => bumpSkillUsage(usage, skill.id),
          uiState.data.skillUsage,
        )
        void putUiState({ skillUsage: nextUsage })
          .then(() => queryClient.invalidateQueries({ queryKey: queryKeys.uiState }))
          .catch(() => {})
      }
      // The prompt is spent; the picker choices remain (legacy keeps its pills too, #408).
      // Clear BOTH the store and the state: the persist effect keys on `prompt`, so spending
      // only the store would leave the textarea showing text that no longer exists anywhere —
      // text that then vanishes on the next remount.
      writeFollowupPrompt(item.url, '')
      setPrompt(base)
      setPromptEdited(false)
      autoAppliedRef.current = ''
      void queryClient.invalidateQueries({ queryKey: queryKeys.runs.all })
    },
    onError: (error) => toast(error.message, { tone: 'danger' }),
  })

  const submitShortcut = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // multi-line box: bare Enter inserts a newline
    if (!isChordSubmit(event)) return
    event.preventDefault()
    if (!start.isPending && resolved.canRun) start.mutate()
  }

  const toggleSkill = (skill: PickedSkill) =>
    onSkillsChange(selectedSkills.some((entry) => skillKey(entry) === skillKey(skill))
      ? selectedSkills.filter((entry) => skillKey(entry) !== skillKey(skill))
      : [...selectedSkills, pickSkill(skill)])

  return (
    <>
    <section data-slot="gh-hand" className="mt-7 rounded-lg border border-border bg-card p-4">
      <h3 className="text-xl font-normal text-foreground">
        Hand this to the agent
      </h3>

      <label className="gh-field gh-prompt-field"><span>Instructions for the agent</span>
      <Textarea
        ref={promptRef}
        data-slot="gh-custom-prompt"
        data-reports-dirty=""
        aria-label="Custom prompt"
        aria-keyshortcuts="Control+Enter Meta+Enter"
        value={prompt}
        onChange={(event) => {
          setPrompt(event.target.value)
          setPromptEdited(true)
        }}
        onSelect={(event) => {
          caretRef.current = event.currentTarget.selectionStart
        }}
        onKeyDown={submitShortcut}
        placeholder={`Instructions for the agent… (#${item.number} and its link are always sent)`}
        className="mt-3 min-h-20 text-[13px]"
      />
      </label>
      <PromptTemplateMenu templates={templates} onInsert={insertPromptTemplate} />

      <div className="gh-handoff-settings">
        <div className="gh-field"><span>Workflow</span><WorkflowPicker workflows={workflows} value={workflow} onChange={onWorkflowChange} /></div>
        <div className="gh-field"><span>Skills · select one or more</span><SkillsPicker
          skills={skills}
          skillUsage={uiState.data?.skillUsage}
          selected={selectedSkills}
          onToggle={toggleSkill}
        /></div>
      {selectedSkills.length > 0 ? (
        <div data-slot="gh-skill-chips" className="mt-2.5 flex flex-wrap gap-1.5">
          {selectedSkills.map((skill) => (
            <SelectedSkillChip key={skillKey(skill)} skill={skill} skills={skills} unchecked={listed.unchecked}
              onRemove={() => toggleSkill(skill)} />
          ))}
        </div>
      ) : null}
      {missingSkills ? <p role="alert">A selected skill path is unavailable. Remove it or choose a current copy before starting.</p> : null}

        {/* `accounts`: this hand-off posts to `/api/v1/runs`, which takes `agentProfile` — so
            the runner pill may offer the agent's logins as rows (spec 2026-07-29-agent-profiles).
             */}
        <EnginePills
          layout="row"
          pick={engine}
          onChange={onEngineChange}
          disabled={start.isPending}
          accounts
        />
        <div className="gh-field"><span>Account</span><AccountPicker
          resolved={resolved}
          disabled={start.isPending || !resolved.runners.includes(resolved.runner)}
          onPick={(account) => onEngineChange({ ...engine, account })}
        /></div>
        {!resolved.providerPending && !resolved.canRun ? (
          <span
            data-slot="gh-provider-gate"
            className="inline-flex flex-wrap items-center gap-1 text-xs text-muted-foreground"
          >
            {resolved.providerError
              ? 'Provider authentication could not be verified.'
              : 'Connect an agent provider to run this item.'}
            <Link
              to="/settings/agent-defaults#providers"
              className="font-medium text-foreground underline underline-offset-4"
            >
              Configure providers
            </Link>
          </span>
        ) : null}
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground">{item.kind === 'pr' ? 'PR' : 'Issue'} number and link remain attached to the task. Edit the prompt before starting.<span className="touch:hidden"> Cmd/Ctrl+Enter submits; Enter adds a new line.</span></p>
    </section>
      <HandoffActions
        kindLabel={kindLabel}
        queuedRunId={queuedRunId}
        listPath={listPath}
        task={task ?? null}
        disabled={start.isPending || !resolved.canRun || missingSkills}
        onRun={() => start.mutate()}
      />
    </>
  )
}

/**
 * The row under the panel. Before a run it holds the one primary action; after a run, Back to the
 * list (where the page has a list), the item's task, and Run again. Below `md` Back and the task
 * share a line and Run again takes its own; from `md` Run again sits at the far end.
 */
function HandoffActions({ kindLabel, queuedRunId, listPath, task, disabled, onRun }: {
  kindLabel: string
  queuedRunId: string | null
  listPath: string | undefined
  task: GithubRowTask | null
  disabled: boolean
  onRun: () => void
}) {
  return (
    <div data-slot="gh-handoff-actions" className="mt-[22px] flex flex-wrap items-center gap-2.5">
      {queuedRunId ? (
        <div data-slot="gh-queued" className="contents">
          {listPath ? (
            <Button asChild variant="outline" className="max-md:min-w-0 max-md:flex-1">
              <Link to={listPath}>
                <ArrowLeftIcon size={16} aria-hidden="true" className="size-3.5" />
                Back to the list
              </Link>
            </Button>
          ) : null}
          <ItemTaskButton runId={queuedRunId} task={task?.runId === queuedRunId ? task : null} size="default" slot="gh-view-run" className="max-md:min-w-0 max-md:flex-1" />
        </div>
      ) : null}
      <Button
        variant={queuedRunId ? 'ghost' : 'primary'}
        data-action="gh-run"
        disabled={disabled}
        onClick={onRun}
        className={cn('max-md:w-full', queuedRunId && 'md:ml-auto')}
      >
        <PlayIcon aria-hidden="true" className="size-3.5" />
        {queuedRunId ? 'Run again' : `Run agent on this ${kindLabel}`}
      </Button>
      {queuedRunId ? null : (
        <kbd
          aria-hidden="true"
          className="rounded-[5px] border border-b-2 border-border bg-card px-[5px] py-px font-mono text-xs font-medium text-muted-foreground touch:hidden"
        >
          {submitShortcutHint()}
        </kbd>
      )}
    </div>
  )
}

function SelectedSkillChip({ skill, skills, unchecked, onRemove }: {
  skill: PickedSkill
  skills: readonly RunnerSkill[]
  unchecked: boolean
  onRemove: () => void
}) {
  const listed = skills.find((entry) => entry.id === skill.id && (skill.path === undefined || entry.path === skill.path))
  const label = [listed?.name ?? skill.id, skill.path].filter(Boolean).join(' · ')
  const unavailable = !unchecked && skill.path !== undefined && !listed
  const status = unavailable ? ' (unavailable)' : unchecked || !listed ? ' (unchecked)' : ''
  return (
    <button type="button" data-slot="gh-skill-chip" data-skill={skill.id} onClick={onRemove}
      title={`Remove skill ${label}`} aria-label={`Remove skill ${label}`}
      className="inline-flex min-h-tap items-center gap-2 rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground transition-colors hover:bg-danger/10 hover:text-danger">
      {label}{status}<XIcon size={16} aria-hidden="true" className="size-3" />
    </button>
  )
}

/** Selecting the chosen workflow again leaves the skills, or quick-task, to drive the run. */
function WorkflowPicker({
  workflows,
  value,
  onChange,
}: {
  workflows: readonly WorkflowDef[]
  value: string | null
  onChange: (workflow: string | null) => void
}) {
  const { open, setOpen, search, setSearch, onOpenChange } = usePickerPopover()
  const listRef = useRef<HTMLDivElement>(null)
  // #484: rank matches in JS rather than trusting cmdk's built-in score-sort.
  const matched = searchWorkflows(workflows, search)
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-slot="gh-workflow-trigger"
          aria-label="Choose a workflow"
          className={cn(chipClass, value && 'border-foreground/60 font-mono text-xs font-semibold text-foreground')}
        >
          <WorkflowIcon size={16} aria-hidden="true" className="size-3 shrink-0 text-accent-icon" />
          <span className="min-w-0 max-w-44 truncate">{value ?? 'workflow'}</span>
          <ChevronDownIcon size={16} aria-hidden="true" className="size-2.5 shrink-0 text-soft-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={8} className="w-[320px] max-w-[calc(100vw-2rem)] p-0">
        <Command shouldFilter={false}>
          <CommandInput
            placeholder="Search workflows…"
            value={search}
            onValueChange={setSearch}
            onInput={() => listRef.current?.scrollTo(0, 0)}
          />
          <CommandList ref={listRef} data-slot="gh-workflow-menu" className="max-h-[min(16rem,calc(var(--radix-popover-content-available-height)-3rem))]">
            {matched.length === 0 ? <CommandEmpty>Nothing matches.</CommandEmpty> : null}
            <CommandGroup>
              {matched.map((workflowDef) => {
                const selected = value === workflowDef.name
                return (
                  <CommandItem
                    key={workflowDef.name}
                    value={`workflow ${workflowDef.name}`}
                    keywords={skillKeywords(workflowDef.name, workflowDef.description)}
                    data-slot="gh-workflow-option"
                    data-workflow={workflowDef.name}
                    onSelect={() => {
                      onChange(selected ? null : workflowDef.name)
                      setOpen(false)
                    }}
                  >
                    <span className="shrink-0 font-mono text-xs">{workflowDef.name}</span>
                    {workflowDef.description ? (
                      <span className="min-w-0 flex-1 truncate text-xs text-soft-foreground">
                        {workflowDef.description}
                      </span>
                    ) : null}
                    {selected ? (
                      <CheckIcon size={16} aria-hidden="true" className="ml-auto size-3.5 shrink-0 text-link-foreground" />
                    ) : null}
                  </CommandItem>
                )
              })}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

/**
 * The per-task agent account (#262): the panel's pill grammar — icon, value, right-side
 * chevron, the Model/Runner/Effort chrome — replacing the bare native select. The display
 * follows the repo's selection until overridden (the old select's resolution, verbatim) and
 * the run body still carries the override as `agentProfile` via `engineRunBody`.
 */
function AccountPicker({
  resolved,
  disabled,
  onPick,
}: {
  resolved: ResolvedEngine
  disabled: boolean
  onPick: (account: string) => void
}) {
  const logins = resolved.accounts.filter((a) => a.provider === resolved.runner)
  // Only a zero-config host needs a synthetic default. A filtered-out login is not a choice.
  const options = logins.length === 0 && resolved.canRun
    ? [{ value: DEFAULT_AGENT_ACCOUNT_ID, label: 'Default' }]
    : logins.map((a) => ({ value: a.id, label: a.label, ...(a.configDir ? { desc: a.configDir } : {}) }))
  const value = resolved.account ?? resolved.repoAccount?.[resolved.runner] ?? DEFAULT_AGENT_ACCOUNT_ID
  return (
    <PickerPill
      icon={<UserRoundIcon aria-hidden="true" className="size-[18px] shrink-0 text-accent-text" />}
      slot="account-pill"
      ariaLabel="Account"
      label={options.find((option) => option.value === value)?.label ?? 'Not connected'}
      value={value}
      options={options}
      disabled={disabled}
      onPick={onPick}
    />
  )
}

/**
 * The skills dropdown: multi-select — toggling keeps it open, because picking a chain is
 * several toggles — grouped Most used (#519), then Project skills (bold) before Global, per
 * #377. Every row carries a read-only "View skill" eye (spec §Skills): it opens the SAME
 * detail component the Settings catalog renders, as a dialog, without toggling the row.
 */
function SkillsPicker({
  skills,
  skillUsage,
  selected,
  onToggle,
}: {
  skills: readonly RunnerSkill[]
  skillUsage: Readonly<Record<string, number>> | undefined
  selected: readonly PickedSkill[]
  onToggle: (skill: PickedSkill) => void
}) {
  const { open, search, setSearch, onOpenChange } = usePickerPopover()
  const [preview, setPreview] = useState<RunnerSkill | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const { mostUsed, project, global, ranked } = searchSkillsForDisplay(skills, search, skillUsage)

  const skillItem = (skill: RunnerSkill, emphasized: boolean) => {
    const isSelected = selected.some((entry) => skillKey(entry) === skillKey(skill))
    return (
      <CommandItem
        key={skillKey(skill)}
        value={skillKey(skill)}
        keywords={skillKeywords(skill.name, skill.description)}
        data-slot="gh-skill-option"
        data-skill={skill.id}
        data-selected={isSelected ? 'true' : undefined}
        onSelect={() => onToggle(pickSkill(skill))}
      >
        <span className={cn('shrink-0 font-mono text-xs', emphasized && 'font-semibold')}>{skill.name}</span>
        {skill.path ? <span className="min-w-0 truncate text-xs">{skill.path}</span> : null}
        {skill.description ? (
          <span className="min-w-0 flex-1 truncate text-xs text-soft-foreground">{skill.description}</span>
        ) : null}
        <button
          type="button"
          data-slot="gh-skill-view"
          aria-label={`View skill ${skill.name}`}
          title="View skill"
          // stopPropagation: the eye must never toggle the row it sits on.
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            setPreview(skill)
          }}
          className="ml-auto shrink-0 rounded-sm p-0.5 text-soft-foreground transition-colors hover:text-foreground"
        >
          <EyeIcon aria-hidden="true" className="size-3.5" />
        </button>
        {isSelected ? <CheckIcon size={16} aria-hidden="true" className="size-3.5 shrink-0 text-link-foreground" /> : null}
      </CommandItem>
    )
  }

  return (
    <>
      <SkillPreviewDialog skill={preview} onClose={() => setPreview(null)} />
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-slot="gh-skills-trigger"
            aria-label="Choose skills"
            className={cn(chipClass, selected.length > 0 && 'border-foreground/60 font-semibold text-foreground')}
          >
            <SparklesIcon size={16} aria-hidden="true" className="size-3 shrink-0 text-accent-icon" />
            skills{selected.length > 0 ? ` · ${selected.length}` : ''}
            <ChevronDownIcon size={16} aria-hidden="true" className="size-2.5 shrink-0 text-soft-foreground" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" sideOffset={8} className="w-[336px] max-w-[calc(100vw-2rem)] p-0">
          <Command shouldFilter={false}>
            <CommandInput
              placeholder="Search skills…"
              value={search}
              onValueChange={setSearch}
              onInput={() => listRef.current?.scrollTo(0, 0)}
            />
            <CommandList ref={listRef} data-slot="gh-skill-menu" className="max-h-[min(16rem,calc(var(--radix-popover-content-available-height)-3rem))]">
              {search.trim() && !skills.some((skill) => skill.id === search.trim()) ? <CommandGroup><CommandItem value="typed-skill" onSelect={() => onToggle({ id: search.trim() })}>Use skill id “{search.trim()}” (unchecked)</CommandItem></CommandGroup> : null}
              {(ranked ? ranked.length === 0 : mostUsed.length === 0 && project.length === 0 && global.length === 0) ? (
                <CommandEmpty>Nothing matches.</CommandEmpty>
              ) : null}
              {ranked ? (
                ranked.length > 0 ? (
                  <CommandGroup>
                    {ranked.map((skill) => skillItem(skill, isProjectSkill(skill)))}
                  </CommandGroup>
                ) : null
              ) : (
                <>
                  {mostUsed.length > 0 ? (
                    <CommandGroup heading="Most used">
                      {mostUsed.map((skill) => skillItem(skill, isProjectSkill(skill)))}
                    </CommandGroup>
                  ) : null}
                  {project.length > 0 ? (
                    <CommandGroup heading="Project skills">{project.map((skill) => skillItem(skill, true))}</CommandGroup>
                  ) : null}
                  {global.length > 0 ? (
                    <CommandGroup heading="Global">{global.map((skill) => skillItem(skill, false))}</CommandGroup>
                  ) : null}
                </>
              )}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </>
  )
}
