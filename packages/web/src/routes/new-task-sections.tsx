import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ChevronDownIcon, CpuIcon, GaugeIcon, SlidersHorizontalIcon, TerminalIcon } from '@/components/design-icons'
import { useEffect, useState, type ReactNode, type RefObject } from 'react'
import { useIsDesktop } from '@/lib/use-desktop'

import { Link } from '@/lib/project-router'

import { putConfig } from '@/api/client'
import { hasAccountChoice } from '@/api/agent-accounts'
import { runnerDisplayName, useRunners } from '@/api/runners'
import { queryKeys } from '@/api/queries'
import type { RepoResponse } from '@open-mercato/cezar-api-client'
import { CompletionControls } from '@/components/completion-controls'
import { TaskAccessControls } from '@/components/task-access-controls'
import { PickerPill, PickerPillGroup, RunnerPill } from '@/components/picker-pill'
import { Switch } from '@/components/ui/switch'
import { toast } from '@/components/ui/toaster'
import { useConversationsAvailability, useWorkersAvailability } from '@/lib/capabilities'
import type { PromptTemplate } from '@/lib/prompt-templates'
import { submitShortcutHint } from '@/lib/use-submit-shortcut'
import { webhookLabel, webhookNames, type TaskWebhookTarget } from '@/lib/webhook'
import { cn } from '@/lib/utils'
import { readStoredRunnerPillShown, writeStoredRunnerPillShown } from '@/lib/runner-pill-shown'

import type { useAccountSelection, useEngineSelection } from './new-task-controller'
import type { NewTaskDraft } from './new-task-draft'
import { effortOptionsForModel, catalogQueryStatus, resolveEffort } from './new-task-form'
import { RUNNER_DEFAULT_LABEL } from '@/lib/default-labels'

/** The `/new` route's layout sections (hearsay-tools/cezarion#1598), each with explicit inputs. */

type Engine = ReturnType<typeof useEngineSelection>
type Accounts = ReturnType<typeof useAccountSelection>
type DraftUpdate = (patch: Partial<NewTaskDraft>) => void

const STARTER_PROMPTS = [
  { id: 'fix-bug', label: 'Fix a bug', body: 'Investigate and fix the issue, adding a regression test that reproduces it first.' },
  { id: 'add-tests', label: 'Add tests', body: 'Add focused unit tests covering the edge cases and verify the suite passes.' },
  { id: 'review-changes', label: 'Review changes', body: 'Review the recent changes for bugs, edge cases, and missing test coverage.' },
] as const

/** Compact starter-prompts and saved-templates strip rendered in the Form template's sparse state
 *  when the composer draft is empty (hearsay-tools/squawk#4373). */
export function NewTaskQuickPrompts({
  templates,
  onInsert,
}: {
  templates: readonly PromptTemplate[]
  onInsert: (text: string) => void
}) {
  const items = templates.length > 0
    ? templates.slice(0, 4).map((template) => ({
        id: template.id,
        label: template.label,
        body: template.text,
      }))
    : STARTER_PROMPTS
  const heading = templates.length > 0 ? 'Saved templates' : 'Quick start prompts'
  return (
    <section
      data-slot="new-task-quick-prompts"
      aria-label={heading}
      className="mt-5 flex flex-col gap-2.5 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-xs font-semibold text-foreground">{heading}</h2>
        <span className="text-xs text-muted-foreground">Insert a starting prompt into the composer</span>
      </div>
      <div className="flex flex-wrap gap-2">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            data-slot="new-task-quick-prompt"
            onClick={() => onInsert(item.body)}
            className="inline-flex min-h-9 max-md:min-h-tap no-hover:min-h-tap items-center rounded-lg border border-border bg-background px-3 py-1.5 text-left text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
          >
            {item.label}
          </button>
        ))}
      </div>
    </section>
  )
}

/** Runner (with its accounts), model and effort. Controls stay with the editor; the compact
 *  layout puts effort before model, and the DOM order follows that visual order. */
export function AgentOptions({
  groupRef,
  compact,
  runOn,
  engine,
  accounts,
  draftEffort,
  update,
}: {
  groupRef: RefObject<HTMLDivElement | null>
  compact: boolean
  runOn?: ReactNode
  engine: Engine
  accounts: Accounts
  draftEffort: string | null
  update: DraftUpdate
}) {
  // A missing CLI is listed too (greyed, linking to its Settings card), so a host with one
  // installed runner still sees where to install another.
  const choice = engine.runners.length > 1
    || engine.uninstalled.length > 0
    || engine.signedOut.length > 0
    || engine.runners.some((id) => hasAccountChoice(accounts.accountChoices, id))
  // While providers or accounts load, the pill shows only where it showed when both last settled
  // on this host, so Model and Effort do not move when the answers arrive
  // (hearsay-tools/squawk#4944). Accounts count because a second login is a choice too.
  const pending = engine.providers.isPending || !accounts.accountsSettled
  const settled = !pending && !engine.providers.isError
  const [lastShown] = useState(readStoredRunnerPillShown)
  useEffect(() => {
    if (settled) writeStoredRunnerPillShown(choice)
  }, [settled, choice])
  const showRunnerPill = pending ? lastShown : choice
  const runnerPill = showRunnerPill
    ? <RoutedRunnerPill key="runner" engine={engine} accounts={accounts} update={update} />
    : null
  const modelPill = <ModelPill key="model" engine={engine} draftEffort={draftEffort} update={update} />
  const effortPill = <EffortPill key="effort" engine={engine} update={update} />
  return (
    <div ref={groupRef} data-slot="agent-options" role="group" aria-label="Agent settings" aria-busy={pending || undefined} className="new-task-agent-options">
      <PickerPillGroup>
        {compact ? [runOn, runnerPill, effortPill, modelPill] : [runOn, runnerPill, modelPill, effortPill]}
      </PickerPillGroup>
    </div>
  )
}

function RoutedRunnerPill({ engine, accounts, update }: { engine: Engine; accounts: Accounts; update: DraftUpdate }) {
  return (
    <RunnerPill
      icon={<TerminalIcon aria-hidden="true" className="size-[18px] shrink-0 text-accent-text" />}
      fieldLabel
      runners={engine.runners}
      uninstalled={engine.uninstalled}
      signedOut={engine.signedOut}
      value={engine.displayRunner}
      accounts={accounts.accountChoices}
      account={accounts.agentProfile}
      repoAccount={accounts.repoAccount}
      onPick={(next, picked) =>
        update({
          runner: next,
          agentProfile: picked,
          ...(next === engine.displayRunner ? {} : { model: null }),
        })
      }
      // Until the account list answers, the menu has no login rows: a pick would clear a saved
      // account override.
      disabled={!engine.providersReady || !accounts.accountsSettled}
    />
  )
}

function ModelPill({ engine, draftEffort, update }: { engine: Engine; draftEffort: string | null; update: DraftUpdate }) {
  const { catalog, displayRunner } = engine
  return (
    <PickerPill
      icon={<CpuIcon aria-hidden="true" className="size-[18px] shrink-0 text-accent-text" />}
      fieldLabel
      slot="model-pill"
      ariaLabel="Model"
      label={engine.models.find((m) => m.id === engine.model)?.label ?? RUNNER_DEFAULT_LABEL}
      value={engine.model}
      disabled={!engine.providersReady}
      readOnly={engine.modelsLocked}
      disabledHint={engine.modelsLocked ? 'Model selection is locked to native coding-agent settings.' : undefined}
      onPick={(next) => {
        const nextOptions = effortOptionsForModel(next, catalog.data)
        update({
          model: next,
          effort: draftEffort === null ? null : resolveEffort(draftEffort, nextOptions),
        })
      }}
      options={engine.models.map((m) => ({ value: m.id, label: m.label, desc: m.desc }))}
      status={catalogQueryStatus(displayRunner, engine.registered.data, catalog)}
    />
  )
}

function EffortPill({ engine, update }: { engine: Engine; update: DraftUpdate }) {
  return (
    <PickerPill
      icon={<GaugeIcon aria-hidden="true" className="size-[18px] shrink-0 text-accent-text" />}
      fieldLabel
      slot="effort-pill"
      ariaLabel="Effort"
      label={engine.effortOptions.find((option) => option.value === engine.effort)?.label ?? RUNNER_DEFAULT_LABEL}
      value={engine.effort}
      disabled={!engine.providersReady}
      readOnly={engine.modelsLocked}
      disabledHint={engine.modelsLocked ? 'Effort selection is locked to native coding-agent settings.' : undefined}
      onPick={(next) => update({ effort: next })}
      options={engine.effortOptions.map((option) => ({
        value: option.value,
        label: option.label,
        desc: option.desc,
      }))}
    />
  )
}

/** Run and completion settings in one native disclosure (hearsay-tools/cezarion#1596). */
export function ExecutionSettings({
  engine,
  draft,
  update,
  repo,
  hasGit,
  runMode,
  webhook,
  completionDisabled,
}: {
  engine: Engine
  draft: NewTaskDraft
  update: DraftUpdate
  repo: RepoResponse | undefined
  hasGit: boolean
  runMode: { worktree: boolean; autonomous: boolean }
  webhook: { targets: readonly TaskWebhookTarget[]; on: boolean; onChange: (on: boolean) => void }
  completionDisabled: boolean
}) {
  const { displayRunner } = engine
  const registered = useRunners().data
  const workers = useWorkersAvailability()
  const conversations = useConversationsAvailability()
  const desktop = useIsDesktop()
  const [expanded, setExpanded] = useState<boolean | undefined>()
  const open = expanded ?? desktop
  // The browser also fires `toggle` when React sets `open` itself: on mount and on a
  // viewport switch. Only a change away from the rendered state is the reader's choice.
  return (
    <details data-slot="execution-options" open={open} onToggle={(event) => { if (event.currentTarget.open !== open) setExpanded(event.currentTarget.open) }} className="group rounded-xl border border-border bg-card xl:self-start">
      <summary className="flex min-h-[44px] cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-xs text-muted-foreground pointer-hover:bg-muted/50 active:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-foreground [&::-webkit-details-marker]:hidden">
        <SlidersHorizontalIcon aria-hidden="true" className="size-[18px] shrink-0 text-accent-text" />
        <span className="font-medium text-foreground">Execution settings</span>
        <span data-slot="execution-summary" className="order-last min-w-0 basis-full truncate pl-[26px]">
          {runnerDisplayName(registered, displayRunner)}
          {' · '}{engine.models.find((item) => item.id === engine.model)?.label ?? RUNNER_DEFAULT_LABEL}
          {hasGit && !runMode.worktree ? ' · no worktree' : ''}
          {runMode.autonomous ? ' · autonomous' : ''}
        </span>
        <ChevronDownIcon aria-hidden="true" className="new-task-settings-chevron size-4 shrink-0" />
      </summary>
      <div className="new-task-settings-body">
        <p className="new-task-settings-description">Control this run and what happens after Done.</p>
        <div role="group" aria-label="Run settings" className="new-task-run-settings">
          {/* Worktree opt-out (#worktree-toggle): any ordinary run in a git repo may use the
              current checkout. Workflows may run in place when the user opts out. */}
          {hasGit ? (
            <WorktreeToggle
              on={runMode.worktree}
              onChange={(on) => update({ worktree: on })}
            />
          ) : null}
          <BaseBranchRow repo={repo} worktree={runMode.worktree || !hasGit} />
          <AutonomousToggle
            on={runMode.autonomous}
            disabled={draft.planFirst}
            onChange={(on) => update({ autonomous: on })}
          />
          {webhook.targets.length > 0 ? (
            <NotifyWebhookToggle on={webhook.on} targets={webhook.targets} onChange={webhook.onChange} />
          ) : null}
        </div>
        <CompletionControls embedded archiveWhenDone={draft.archiveWhenDone} autoMergePr={draft.autoMergePr} onChange={update} disabled={completionDisabled} disabledReason="Unavailable while starting the task or preparing its plan." />
        <TaskAccessControls embedded allowWorkers={draft.allowWorkers} allowMessaging={draft.allowMessaging} onChange={update} disabled={completionDisabled} workers={workers} conversations={conversations} />
      </div>
    </details>
  )
}

export function ComposerFooterEnd({
  showConfigureProviders,
  planFirst,
  planning,
  onModeChange,
}: {
  showConfigureProviders: boolean
  planFirst: boolean
  planning: boolean
  onModeChange: (planFirst: boolean) => void
}) {
  return (
    <>
      {showConfigureProviders ? (
        <Link
          to="/settings/agent-defaults#providers"
          className="text-xs font-medium text-foreground underline underline-offset-4"
        >
          Configure providers
        </Link>
      ) : null}
      <ModeSegment planFirst={planFirst} planning={planning} onModeChange={onModeChange} />
      <kbd
        aria-hidden="true"
        className="hidden rounded-[5px] border border-b-2 border-border bg-card px-[5px] py-px font-mono text-xs font-medium text-muted-foreground md:inline"
      >
        {submitShortcutHint()}
      </kbd>
    </>
  )
}

/** One settings row: a label stack on the left, the shared Switch on the right. The row is a
 *  `<label>`, so a click on its text flips the switch. */
function SwitchRow({
  slot,
  label,
  hint,
  title,
  on,
  disabled,
  onChange,
  hintSlot,
  truncateHint,
}: {
  slot: string
  label: string
  hint: string
  title: string | undefined
  on: boolean
  disabled?: boolean | undefined
  onChange: (on: boolean) => void
  hintSlot?: string
  truncateHint?: boolean
}) {
  return (
    <label
      title={title}
      className={cn('flex min-h-tap items-center justify-between gap-3 px-0 py-3 text-left', disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer')}
    >
      <span className="min-w-0">
        <span className="block text-[13px] font-medium">{label}</span>
        <span data-slot={hintSlot} className={cn('block text-[12px] text-muted-foreground', truncateHint && 'truncate')}>{hint}</span>
      </span>
      <Switch data-slot={slot} aria-label={label} checked={on} disabled={disabled} onCheckedChange={onChange} />
    </label>
  )
}

/** Worktree opt-out toggle (#worktree-toggle) for ordinary runs.
 *  On = isolated worktree (the default); off = run in the repo working tree. */
function WorktreeToggle({
  on,
  onChange,
}: {
  on: boolean
  onChange: (on: boolean) => void
}) {
  return (
    <SwitchRow
      slot="worktree-toggle"
      label="Worktree"
      hint={on ? 'Changes stay in a separate working copy.' : 'Changes are made in the current working directory.'}
      title={on ? 'Runs in an isolated worktree — turn off to run in the repo working tree' : 'Runs in the repo working tree — turn on to isolate in a worktree'}
      on={on}
      onChange={onChange}
    />
  )
}

/** Autonomous toggle (#autonomous): on = the run never pauses for you, auto-continuing
 *  until the agent is done. No "needs you" is ever raised. */
function AutonomousToggle({
  on,
  disabled,
  onChange,
}: {
  on: boolean
  disabled?: boolean
  onChange: (on: boolean) => void
}) {
  return (
    <SwitchRow
      slot="autonomous-toggle"
      label="Autonomous"
      hint="Let the agent proceed without prompts"
      title={
        disabled
          ? 'Plan-first runs are interactive — autonomous is unavailable'
          : on
            ? 'Autonomous — the agent runs to completion without pausing for you'
            : 'Runs interactively — turn on to let the agent finish without pausing for you'
      }
      on={on}
      disabled={disabled}
      onChange={onChange}
    />
  )
}

/** Notify webhook toggle (#589): on = the project's task webhooks receive this task's
 *  status changes from the start. Rendered only when the project has one (#1576: every webhook
 *  with task notifications on; the tooltip names them). */
function NotifyWebhookToggle({
  on,
  targets,
  onChange,
}: {
  on: boolean
  targets: readonly TaskWebhookTarget[]
  onChange: (on: boolean) => void
}) {
  return (
    <SwitchRow
      slot="notify-webhook-toggle"
      label="Notify webhook"
      hint="Send status changes"
      hintSlot="notify-webhook-subtitle"
      truncateHint
      title={`${on ? 'Status changes go to' : "Turn on to send this task's status changes to"} ${webhookNames(targets)} (${targets.map((target) => webhookLabel(target.url)).join(', ')})`}
      on={on}
      onChange={onChange}
    />
  )
}

/** The Base branch row of the run settings. It stays while `/repo` loads and after it fails:
 *  it sits above Autonomous, so inserting or removing it moved that toggle under a pointer
 *  mid-click (hearsay-tools/cezarion#1605). Only the picker waits for the repo. */
function BaseBranchRow({ repo, worktree }: { repo: RepoResponse | undefined; worktree: boolean }) {
  return (
    <div
      data-slot="base-branch-row"
      data-inactive={worktree ? undefined : ''}
      className={cn('new-task-base-branch flex items-center justify-between gap-2 text-xs text-muted-foreground', !worktree && 'opacity-60')}
    >
      <span>
        Base branch
        {worktree ? null : <span data-slot="base-branch-hint" className="block text-[12px]">Not used while Worktree is off.</span>}
      </span>
      {repo ? <BaseBranchPill repo={repo} disabled={!worktree} /> : null}
    </div>
  )
}

/** Base-branch picker: worktrees fork from it and PRs target it. It is repo-level CONFIG
 *  (`PUT /api/config`, exactly the legacy Repo tab's picker), not a per-run flag — so it
 *  mutates the server and refetches, rather than living in the draft. Hidden without git. */
function BaseBranchPill({ repo, disabled }: { repo: RepoResponse; disabled: boolean }) {
  const queryClient = useQueryClient()
  const mutation = useMutation({
    mutationFn: (baseBranch: string | null) => putConfig({ baseBranch }),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.repo })
      toast(
        result.baseBranch
          ? `New tasks will branch off "${result.baseBranch}" (PRs target it too).`
          : 'Base branch cleared — new tasks fork from the checked-out branch.',
      )
    },
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })
  if (!repo.info) return null
  const current = repo.baseBranch ?? repo.info.branch
  return (
    <PickerPill
      searchPlaceholder="Search branches…"
      slot="base-pill"
      ariaLabel="Base branch"
      disabled={disabled}
      label={<span className="text-xs">{current}</span>}
      value={repo.baseBranch ?? ''}
      onPick={(value) => mutation.mutate(value === '' ? null : value)}
      options={[
        { value: '', label: `follow checked-out branch (${repo.info.branch})`, desc: 'New task worktrees fork from whatever branch is checked out' },
        ...repo.branches.map((branch) => ({ value: branch, label: branch })),
      ]}
    />
  )
}

/** The `Run now | Plan first` segment (#383): a real toggle with one neutral selected fill, the
 *  same surface, border and active treatment as the diff view's Unified | Split toggle, so the
 *  gold Start task button stays the only loud control. The active plan segment doubles as the
 *  busy indicator while `POST /api/plan` is in flight. */
const modeSegmentClass = 'h-6 rounded-md px-3 text-xs font-medium transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-ring/50'
const modeSegmentActive = 'bg-muted text-foreground'
const modeSegmentIdle = 'text-muted-foreground pointer-hover:text-foreground'

function ModeSegment({
  planFirst,
  planning,
  onModeChange,
}: {
  planFirst: boolean
  planning: boolean
  onModeChange: (planFirst: boolean) => void
}) {
  return (
    <div
      data-slot="mode-seg"
      role="radiogroup"
      aria-label="Run mode"
      className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-card p-0.5"
    >
      <button
        type="button"
        role="radio"
        aria-checked={!planFirst}
        onClick={() => onModeChange(false)}
        className={cn(modeSegmentClass, !planFirst ? modeSegmentActive : modeSegmentIdle)}
      >
        Run now
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={planFirst}
        aria-busy={planning || undefined}
        data-slot="mode-plan"
        onClick={() => onModeChange(true)}
        className={cn(modeSegmentClass, planFirst ? modeSegmentActive : modeSegmentIdle, planning && 'animate-pulse')}
      >
        {planning ? 'Planning…' : 'Plan first'}
      </button>
    </div>
  )
}
