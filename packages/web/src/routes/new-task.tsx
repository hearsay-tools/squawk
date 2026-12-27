import { SkillOptionLabel } from '@/components/skill-option-label'
import type { RunnerSkill } from '@open-mercato/cezar-api-client/contract/runner-skills'
import { EyeIcon, XIcon } from 'lucide-react'
import { CheckIcon, CircleSlashIcon, FolderOpenIcon, SparklesIcon, WorkflowIcon } from '@/components/design-icons'
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useParams, useSearchParams } from 'react-router'

import { Link, useNavigate } from '@/lib/project-router'
import { getActiveHostId } from '@/lib/host-context'

import { useProjectScope } from '@/api/project-scope-context'
import { useConfig, useRepo, useUiState, useWorkspaceConfig } from '@/api/queries'
import { useRunners } from '@/api/runners'
import type { AttachmentInput, ProjectListEntry, WorkflowDef } from '@open-mercato/cezar-api-client'
import { Composer, type ComposerHandle } from '@/components/composer/composer'
import { toast } from '@/components/ui/toaster'
import type { PendingAttachment } from '@/components/composer/composer-attachments'
import { FormPage } from '@/components/page-shell'
import { chevron, chipClass, usePickerPopover } from '@/components/picker-pill'
import { PromptTemplateMenu } from '@/components/prompt-template-menu'
import { SkillPreviewDialog } from '@/components/skill-detail'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import type { PromptTemplate } from '@/lib/prompt-templates'
import {
  isProjectSkill,
  queryScore,
  searchSkillsForDisplay,
  searchWorkflows,
  skillKeywords,
  skillKey,
} from '@/lib/skills'
import { orderProjects } from '@/lib/project-order'
import { useProjectOrder } from '@/lib/use-project-order'
import { cn } from '@/lib/utils'

import {
  providerUnavailableReason,
  routeRunMode,
  useAccountSelection,
  useEngineSelection,
  useNewTaskDeepLink,
  useNewTaskDraft,
  useNewTaskSubmit,
  useComposerOptions,
  usePromptTemplates,
  useProviderReadyFocus,
  useSourceSelection,
} from './new-task-controller'
import { composerRunModeNote, draftStored, resolveComposerTaskAccess, resolveComposerWakeLimit, workflowForComposerRun } from './new-task-draft'
import { QUICK_TASK, startedRunPath, type DraftTaskSource as TaskSource } from './new-task-form'
import type { PendingPlan } from './new-task-plan'
import { parseNewTaskParams } from './new-task-params'
import {
  AgentOptions,
  ComposerFooterEnd,
  ExecutionSettings,
} from './new-task-sections'
import { RunOnArrivalDialog, RunOnLeaveBehindDialog, RunOnPill, useRunOnHost } from './new-task-run-on'
import { PlanReview } from './plan-review'
import { readNewTaskPanel, readNewTaskPanelAttachments, subscribeNewTaskPanel, updateNewTaskPanel, type NewTaskPanelScope } from '@/lib/new-task-panel-state'
import './new-task.css'

const TASK_PLACEHOLDER = 'Describe a task — / for skills, @ for tasks and files…'

/** What the composer says and does in each run mode (`Start | Plan first`, #383). */
const COMPOSER_MODE = {
  start: {
    pendingLabel: 'Starting task…',
    failureHint: undefined,
    clearOnSuccess: true,
    sendAriaLabel: 'Start task',
  },
  plan: {
    pendingLabel: 'Planning task…',
    failureHint: 'Could not create the plan. Your draft is kept. Please retry.',
    clearOnSuccess: false,
    sendAriaLabel: 'Plan task',
  },
} as const

/**
 * `/new` — Start from design.pen 1A–1D: page intro, editor + model/effort, then the 330px
 * execution panel on desktop. Mobile keeps those controls in document flow under the draft.
 * In plan-first mode (#383, the `Start | Plan first` segment) submit runs `POST /api/plan`
 * and opens the review page (plan-review.tsx) instead of starting a run.
 *
 * `/new?skill=&ref=` prefills the composer (new-task-params.ts); it never starts a task.
 *
 * State and effects live in new-task-controller.ts, layout sections in new-task-sections.tsx.
 */
// The route intentionally keeps the existing form composition; the panel reuses this single instance.
// eslint-disable-next-line complexity
export function NewTaskRoute({ panelProjectId, onClose }: { panelProjectId?: string; onClose?: () => void } = {}) {
  const navigate = useNavigate()
  const [routeSearch] = useSearchParams()
  const search = panelProjectId ? new URLSearchParams() : routeSearch
  const agentOptionsRef = useRef<HTMLDivElement>(null)
  const composerRef = useRef<ComposerHandle>(null)
  const draftPanelRef = useRef<HTMLDivElement>(null)

  // The composer's project (multi-project spec, step 3.4):
  //  - `urlProjectId` is what the URL names — always a real project, boot included. It is the
  //    pill's selected value and what a swap navigates away from.
  //  - `scope.projectId` is the API/cache scope — the real project id for every routed project
  //    (boot included), or `null` when rendered unmounted in a standalone component test. It keys
  //    the draft (`cez-new-task-draft:<projectId>` when mounted, bare `'cez-new-task-draft'` when unmounted).
  const { projectId: routeProjectId } = useParams()
  const projectScope = useProjectScope().projectId
  const draftProjectId = scopedDraftProject(projectScope, panelProjectId)
  const urlProjectId = resolveUrlProjectId(routeProjectId, panelProjectId)
  const panelScope = panelScopeOf(panelProjectId)
  const { attachmentCount, panelAttachments, setPageAttachmentCount, setAttachments } = useNewTaskAttachments(panelScope)
  const panelError = useSyncExternalStore(subscribeNewTaskPanel, () => panelScope ? readNewTaskPanel(panelScope).error : null, () => null)

  // The deep-link params, captured ONCE: the prefill hook strips them from the URL, so live
  // search params would vanish under us.
  const registered = useRunners().data
  const [linkSearch] = useState(() => search.toString())
  const [deepLink] = useState(() => parseNewTaskParams(linkSearch, registered))
  const linkedRunner = parseNewTaskParams(linkSearch, registered).runner

  const repo = useRepo()
  const uiState = useUiState()
  // Settings → Agent defaults runner/model policy for this project. `/api/health` is boot-bound and
  // cannot answer these per-project defaults when another project is active (#699).
  const config = useConfig()
  const workspaceConfig = useWorkspaceConfig()

  const {
    draft,
    update,
    clearStarted,
    submissionPending,
    submittingDraft,
    onPendingChange,
    mounted,
    pendingArrival,
    arrivalError,
    clearArrivalError,
    confirmArrival,
    cancelArrival,
  } = useNewTaskDraft(draftProjectId, deepLink, linkedRunner, urlProjectId)
  // `update` writes the draft before it sets state, so this render sees the latest write.
  const persisted = draftStored(draftProjectId)
  const engine = useEngineSelection(draft, config)
  const accounts = useAccountSelection(engine.displayRunner, draft.agentProfile)
  const sources = useSourceSelection(draft.source, uiState, engine.displayRunner, accounts.agentProfile)
  const { source, sourcesReady, skillList } = sources
  const composer = useComposerOptions(urlProjectId, draft.planFirst, panelScope)
  const runOn = useRunOnHost({
    draftProjectId,
    urlProjectId,
    localProjects: composer.projectList,
    bootProject: composer.bootProject,
    draftText: draft.text,
    draftSource: source,
    attachmentCount,
    submissionPending,
  })
  const templates = usePromptTemplates({ uiState, source, sourcesReady, draftText: draft.text, submissionPending, update })
  useProviderReadyFocus(engine.providersReady)

  const hasGit = repo.data === undefined || repo.data.info !== null
  const runMode = routeRunMode({ hasGit, draft, selectedSkill: sources.selectedSkill, workspaceConfig, source })
  const runWorkflow = workflowForComposerRun(draft.planFirst, sources.selectedWorkflow)
  const taskAccess = resolveComposerTaskAccess(draft, config.data, runWorkflow)
  const onPanelStarted = (created: Parameters<typeof startedRunPath>[0], sentImages: AttachmentInput[]) => {
    if (panelScope) {
      const remaining = [...readNewTaskPanel(panelScope).attachments]
      for (const sent of sentImages) {
        const index = remaining.findIndex((attachment) => attachment.data === sent.data && attachment.mediaType === sent.mediaType)
        if (index >= 0) remaining.splice(index, 1)
      }
      updateNewTaskPanel(panelScope, { attachments: remaining, plan: null, error: null })
    }
    if (onClose) onClose()
    toast('Task started', { action: { label: 'Open task', onAction: () => void navigate(startedRunPath(created)) } })
  }
  const { plan, setPlan, planning, starting, submit, startPlanned } = useNewTaskSubmit({
    draft,
    draftProjectId,
    engine,
    agentProfile: accounts.agentProfile,
    accountsSettled: accounts.accountsSettled,
    sourcesReady,
    source,
    runMode,
    pluginOptions: composer.pluginOptions,
    uiState,
    mounted,
    clearStarted,
    panelScope,
    onPanelStarted,
  })
  useNewTaskDeepLink({ deepLink, search, sourcesReady: sourcesReady && sources.skillsSettled && !engine.providers.isPending && accounts.accountsSettled, listUnchecked: sources.listUnchecked, skillList, update })

  const { providers, providersReady } = engine
  const mode = composerMode(draft.planFirst)
  // A pending check is not a reason to hide the prompt: the textarea keeps its normal placeholder
  // and only a settled "not ready" answer replaces it (hearsay-tools/squawk#4944).
  const unavailableReason = unavailableReasonOf(providers)
  const runModeNote = composerRunModeNote({ worktree: runMode.worktree, hasGit })
  const view = newTaskViewState({
    starting,
    planning,
    submittingDraft,
    arrivalError,
    moveError: runOn.moveError,
    panelError,
  })

  return (
    <FormPage
      {...surfaceProps(onClose, plan)}
    >
      <OptionReview {...composer.review} />
      <div
        data-slot="new-task-layout"
        data-persisted-draft={persisted || undefined}
        ref={draftPanelRef}
        style={plan !== null ? { display: 'none' } : undefined}
        className="relative z-[1] w-full"
      >
        <Composer
          taskMentions
          ref={composerRef}
          onSubmit={submit}
          retainDraftUntilSuccess
          idleFeedback={
            // Inside the composer grid, quiet for the safe isolated-worktree default; surfaces
            // only when the run will edit the checkout directly or has no git repository.
            runModeNote ? (
              <p
                data-slot="run-mode-note"
                className={cn('text-xs', hasGit ? 'text-semantic-amber' : 'text-muted-foreground')}
              >
                {runModeNote}
              </p>
            ) : undefined
          }
          pendingLabel={mode.pendingLabel}
          failureHint={mode.failureHint}
          externalError={view.externalError}
          onAttachmentsChange={panelScope ? () => {} : setPageAttachmentCount}
          {...panelAttachmentProps(onClose, panelAttachments, setAttachments)}
          clearOnSuccess={mode.clearOnSuccess}
          onPendingChange={(pending) => { onPendingChange(pending); clearOnPending(pending, runOn.clearMoveError) }}
          value={draft.text}
          onValueChange={(text) => { clearArrivalError(); runOn.clearMoveError(); update({ text }) }}
          draftPersisted={persisted}
          autoFocus
          placeholder={TASK_PLACEHOLDER}
          ariaLabel="Describe a task for the agent"
          sendAriaLabel={mode.sendAriaLabel}
          disabled={!providersReady || starting}
          disabledReason={unavailableReason}
          autocompleteSkills
          skillRunner={engine.displayRunner}
          skillAccount={accounts.agentProfile}
          footerStart={
            <ComposerFooterStart
              projects={composer.projectList}
              urlProjectId={urlProjectId}
              templates={templates}
              onInsertTemplate={(text) => composerRef.current?.insertAtCaret(text)}
              sources={sources}
              onPickSource={(next) => update({ source: next })}
            />
          }
          agentOptions={
            <AgentOptions
              groupRef={agentOptionsRef}
              runOn={
                <RunOnPill
                  key="run-on"
                  targets={runOn.targets}
                  currentProject={runOn.currentProject}
                  disabled={view.submitting}
                  onSelectHost={runOn.selectHost}
                />
              }
              engine={engine}
              accounts={accounts}
              draftEffort={draft.effort}
              update={update}
            />
          }
          executionOptions={
            <ExecutionSettings
              engine={engine}
              draft={draft}
              update={update}
              repo={repo.data}
              hasGit={hasGit}
              runMode={runMode}
              taskAccess={taskAccess}
              inheritedWakeLimit={resolveComposerWakeLimit(config.data, runWorkflow)}
              selectedWorkflow={runWorkflow}
              options={composer.rows}
              completionDisabled={starting || planning}
            />
          }
          footerEnd={
            <ComposerFooterEnd
              showConfigureProviders={!providersReady && !providers.isPending}
              planFirst={draft.planFirst}
              planning={planning}
              onModeChange={(planFirst) => update({ planFirst })}
            />
          }
        />
      </div>

      {plan !== null ? (
        <PlanReview
          plan={plan}
          starting={starting}
          startAvailable={providersReady && !composer.review.blocked}
          startUnavailableReason={composer.review.blocked ? 'Review your task options above.' : unavailableReason}
          startUnavailableAction={
            !providersReady && !providers.isPending ? (
              <Link to="/settings/agent-defaults#providers">Configure providers</Link>
            ) : undefined
          }
          onStepsChange={(steps) => setPlan((current) => (current ? { ...current, steps } : current))}
          onStart={() => void startPlanned()}
          onDiscard={() => {
            setPlan(null)
            requestAnimationFrame(() => draftPanelRef.current?.querySelector('textarea')?.focus())
          }}
        />
      ) : null}
      <RunOnLeaveBehindDialog
        pending={runOn.pendingLeaveBehind}
        draftText={draft.text}
        attachmentCount={attachmentCount}
        draftSource={source}
        onCancel={runOn.cancelLeaveBehind}
        onConfirm={runOn.confirmLeaveBehind}
      />
      <RunOnArrivalDialog
        pending={pendingArrival}
        draftProjectId={draftProjectId}
        projects={composer.projectList}
        onCancel={cancelArrival}
        onConfirm={confirmArrival}
      />
    </FormPage>
  )
}

function OptionReview({ blocked, changes, choose, failed, retry, planFirst }: ReturnType<typeof useComposerOptions>['review']) {
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // The selection may have been below the fold in Execution settings. Keep keyboard focus.
    if (changes.length || failed) panel.current?.scrollIntoView({ block: 'nearest' })
  }, [changes.length, failed])
  if (!blocked) return null
  return (
    <div ref={panel} role="alert" className="mb-4 grid gap-3 rounded-lg border border-border bg-card p-4 text-sm [overflow-wrap:anywhere]">
      {changes.length === 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          {failed ? <>Could not check your task options. <Button type="button" variant="outline" onClick={retry}>Retry</Button></> : 'Checking your task options…'}
        </div>
      ) : null}
      {changes.map(({ id, label, next }) => (
        <div key={id} role="group" aria-label={label} className="grid gap-2">
          <p className="font-semibold">{label} {next ? 'changed.' : 'is no longer available.'}</p>
          {next ? <p>{next.label}: {next.titleOn ?? next.title ?? next.hint ?? 'Review this option before starting.'}</p> : null}
          <div className="flex flex-wrap gap-2">
            {next && !(planFirst && next.disabledWhenPlanFirst) ? (
              <Button type="button" variant="outline" onClick={() => choose(id, next, true)}>Use updated option</Button>
            ) : null}
            <Button type="button" variant="outline" onClick={() => choose(id, next, false)}>Continue without it</Button>
          </div>
        </div>
      ))}
    </div>
  )
}

function composerMode(planFirst: boolean) {
  return planFirst ? COMPOSER_MODE.plan : COMPOSER_MODE.start
}

function unavailableReasonOf(providers: ReturnType<typeof useEngineSelection>['providers']): string {
  return providers.isPending ? TASK_PLACEHOLDER : providerUnavailableReason(providers)
}

function surfaceProps(onClose: (() => void) | undefined, plan: PendingPlan | null) {
  const surface = newTaskSurface(onClose)
  return { route: surface.route, density: 'full' as const, rootProps: surface.rootProps(plan), className: surface.className, header: surface.header(plan !== null, onClose) }
}

function resolveUrlProjectId(routeProjectId: string | undefined, panelProjectId: string | undefined): string | undefined {
  return routeProjectId || panelProjectId
}

function scopedDraftProject(scopeProject: string | null, panelProjectId: string | undefined): string | null {
  return scopeProject ?? panelProjectId ?? null
}

function panelScopeOf(projectId: string | undefined): NewTaskPanelScope | null {
  return projectId === undefined ? null : { hostId: getActiveHostId(), projectId }
}

const EMPTY_ATTACHMENTS: PendingAttachment[] = []

function storePanelAttachments(scope: NewTaskPanelScope | null, attachments: PendingAttachment[]): void {
  if (scope !== null) updateNewTaskPanel(scope, { attachments })
}

function panelAttachmentProps(
  panel: (() => void) | undefined,
  attachments: PendingAttachment[],
  onChange: (attachments: PendingAttachment[]) => void,
): { attachments?: PendingAttachment[]; onAttachmentsValueChange?: (attachments: PendingAttachment[]) => void } {
  return panel === undefined ? {} : { attachments, onAttachmentsValueChange: onChange }
}


function useNewTaskAttachments(scope: NewTaskPanelScope | null) {
  const [pageAttachmentCount, setPageAttachmentCount] = useState(0)
  const panelAttachments = useSyncExternalStore(
    subscribeNewTaskPanel,
    () => scope ? readNewTaskPanelAttachments(scope) : EMPTY_ATTACHMENTS,
    () => EMPTY_ATTACHMENTS,
  )
  return {
    attachmentCount: scope ? panelAttachments.length : pageAttachmentCount,
    panelAttachments,
    setPageAttachmentCount,
    setAttachments: (attachments: PendingAttachment[]) => storePanelAttachments(scope, attachments),
  }
}

function newTaskSurface(onClose: (() => void) | undefined) {
  const panel = onClose !== undefined
  return {
    route: panel ? 'new-task-panel' : 'new',
    rootProps: (plan: PendingPlan | null) => ({ 'data-plan-review': plan !== null ? 'true' : undefined, 'data-new-task-surface': panel ? 'panel' : 'page' }),
    className: cn('relative isolate overflow-x-clip pb-16', panel && 'new-task-panel-form'),
    header: (plan: boolean, close: (() => void) | undefined) => panel && close ? panelHeader(plan, close) : newTaskHeader(plan),
  } as const
}

function newTaskViewState(input: {
  starting: boolean
  planning: boolean
  submittingDraft: boolean
  arrivalError: string | null
  moveError: string | null
  panelError?: string | null
}) {
  return {
    submitting: input.starting || input.planning || input.submittingDraft,
    externalError: input.arrivalError ?? input.moveError ?? input.panelError ?? null,
  }
}

function clearOnPending(pending: boolean, clearMoveError: () => void) {
  if (pending) clearMoveError()
}

function panelHeader(reviewingPlan: boolean, onClose: () => void) {
  const header = newTaskHeader(reviewingPlan)
  return {
    ...header,
    headerSlot: 'new-task-panel-header',
    headerExtra: (
      <Button type="button" variant="ghost" size="icon" aria-label="Close new task panel" onClick={onClose}>
        <XIcon aria-hidden="true" className="size-4" />
      </Button>
    ),
  }
}

function newTaskHeader(reviewingPlan: boolean) {
  if (reviewingPlan) {
    return {
      title: 'New task / Plan first',
      subtitle: 'Review the proposed chain before launching.',
      headerSlot: 'plan-page-header',
      hideSubtitleOnMobile: true,
    }
  }
  return {
    title: 'What should the agent work on?',
    subtitle: 'Describe the outcome, then configure the run.',
    subtitleSlot: 'page-description',
    hideSubtitleOnMobile: true,
  }
}

/** Project, template and source pickers at the head of the composer footer. */
function ComposerFooterStart({
  projects,
  urlProjectId,
  templates,
  onInsertTemplate,
  sources,
  onPickSource,
}: {
  projects: readonly ProjectListEntry[]
  urlProjectId: string | undefined
  templates: readonly PromptTemplate[]
  onInsertTemplate: (text: string) => void
  sources: ReturnType<typeof useSourceSelection>
  onPickSource: (source: TaskSource | null) => void
}) {
  const navigate = useNavigate()
  return (
    <>
      {/* The project pill LEADS the row (mockup new-task-project.html): everything to
          its right is resolved against it, so it reads left-to-right as "in this
          project, run this skill, with this model". Rendered only once the workspace
          actually holds more than one project — with a single one the control offers
          nothing and the composer keeps the shape it has always had, the same rule the
          sidebar's project groups follow. */}
      {projects.length > 1 && urlProjectId !== undefined ? (
        <ProjectPill
          projects={projects}
          projectId={urlProjectId}
          // An explicit `/p/<id>` target: the scoped navigate wrapper passes already
          // scoped paths through untouched, so this is a genuine cross-project jump.
          onPick={(next) => navigate(`/p/${encodeURIComponent(next)}/new`, { replace: true })}
        />
      ) : null}
      <PromptTemplateMenu label="Template" templates={templates} onInsert={onInsertTemplate} />
      <SourcePill
        source={sources.source}
        unchecked={sources.unchecked}
        ready={sources.sourcesReady}
        skillsLoading={!sources.skillsSettled}
        skills={sources.skillList}
        skillUsage={sources.skillUsage}
        workflows={sources.workflowList}
        onPick={onPickSource}
      />
    </>
  )
}

/**
 * Rank the projects against the pill's search box.
 *
 * Ranked in JS with cmdk's own filtering off (#484 — cmdk's score-sort does not re-order these
 * pickers reliably). `projects` arrive in the rail's order (`orderProjects`), so an empty search
 * shows the order the rail does; a typed query floats name/id PREFIX matches above mid-string
 * ones, each group still in rail order.
 */
function matchProjects(
  projects: readonly ProjectListEntry[],
  search: string,
): ProjectListEntry[] {
  const query = search.trim().toLowerCase()
  if (query === '') return [...projects]
  const rank = (project: ProjectListEntry): number => {
    const name = project.name.toLowerCase()
    const id = project.id.toLowerCase()
    if (name.startsWith(query) || id.startsWith(query)) return 0
    if (name.includes(query) || id.includes(query)) return 1
    return 2
  }
  return projects
    .map((project, index) => ({ project, rank: rank(project), index }))
    .filter((entry) => entry.rank < 2)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.project)
}

/**
 * The project pill (multi-project spec §"New task"; mockup new-task-project.html) — the
 * composer's scope selector, preselected from the URL.
 *
 * Picking a project NAVIGATES to that project's composer rather than swapping local state:
 * `/p/<id>/new` is the single place the scope is decided (the step-3.2 route gate), and every
 * part of this screen that must re-resolve already keys off it — the skill/workflow picker and
 * `/`-autocomplete (`/api/p/<id>/runner-skills`), the runner and model probes, the base-branch pill,
 * the per-project draft, and the `POST /api/p/<id>/runs` submit target. Doing it any other way
 * would mean a second, parallel notion of "the active project" living in this component.
 *
 * `replace`: a scope swap corrects where you are, it is not a place to go Back to — Back stays
 * whatever brought you to the composer.
 */
function ProjectPill({
  projects,
  projectId,
  onPick,
}: {
  projects: readonly ProjectListEntry[]
  projectId: string
  onPick: (projectId: string) => void
}) {
  const { open, setOpen, search, setSearch, onOpenChange } = usePickerPopover()
  const { order } = useProjectOrder()
  const selected = projects.find((project) => project.id === projectId)
  const matched = matchProjects(orderProjects(projects, order), search)

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-slot="project-pill"
          aria-label="Project"
          title="Which project this task runs in — its skills, workflows, settings and draft"
          className={cn(chipClass, 'border-foreground/60 font-semibold text-foreground')}
        >
          <FolderOpenIcon aria-hidden="true" className="size-3 shrink-0 text-soft-foreground" />
          {/* The registry is authoritative for the display name; the raw id is the fallback
              while it is still loading, so the pill never renders an empty label. */}
          <span className="max-w-40 truncate">{selected?.name ?? projectId}</span>
          {chevron}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={8}
        className="w-[300px] max-w-[calc(100vw-2rem)] p-0"
      >
        <Command shouldFilter={false}>
          <CommandInput placeholder="search projects…" value={search} onValueChange={setSearch} />
          {/* Same 3rem headroom rule as the source picker: the list must not eat the search box. */}
          <CommandList
            data-slot="project-menu"
            className="max-h-[min(18rem,calc(var(--radix-popover-content-available-height)-3rem))]"
          >
            {matched.length === 0 ? <CommandEmpty>Nothing matches.</CommandEmpty> : null}
            {matched.map((project) => (
              <CommandItem
                key={project.id}
                value={project.id}
                keywords={[project.name]}
                data-slot="project-option"
                data-project-id={project.id}
                // A `missing` folder has nothing to run a task in. The entry stays listed (the
                // sidebar owns removing it) but cannot be picked — better than navigating into
                // a project whose every request 4xxs.
                disabled={project.status === 'missing'}
                onSelect={() => {
                  onPick(project.id)
                  setOpen(false)
                }}
              >
                <span className="min-w-0 flex-1 truncate text-xs font-medium">{project.name}</span>
                {project.status === 'missing' ? (
                  <span className="shrink-0 text-xs text-soft-foreground">folder not found</span>
                ) : project.branch !== undefined ? (
                  <span className="shrink-0 font-mono text-xs text-soft-foreground">
                    {project.branch}
                  </span>
                ) : null}
                {project.id === projectId ? (
                  <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-link-foreground" />
                ) : null}
              </CommandItem>
            ))}
          </CommandList>
          {/* The mockup's `dd-note`. Worth the two lines: picking here does far more than
              relabel a pill, and nothing else on screen says so. */}
          <p className="border-t border-border px-3 py-2 text-xs leading-snug text-soft-foreground">
            Skills, workflows, settings and the draft re-resolve against the selected project.
          </p>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

/** True when no row — the none-row, every skill tier, every workflow — misses the query. */
function nothingMatchesOf(noneMatches: boolean, groups: {
  ranked: RunnerSkill[] | null
  mostUsed: readonly RunnerSkill[]
  project: readonly RunnerSkill[]
  global: readonly RunnerSkill[]
}, matchedWorkflows: readonly WorkflowDef[]): boolean {
  return (
    !noneMatches
    && (groups.ranked ? groups.ranked.length === 0 : groups.mostUsed.length === 0 && groups.project.length === 0 && groups.global.length === 0)
    && matchedWorkflows.length === 0
  )
}

/** The "No skill" row's match signal: "none" and the built-in workflow's own name. */
function noneMatchesFor(quickTask: WorkflowDef | undefined, search: string): boolean {
  return queryScore('no skill', `none plain ${QUICK_TASK} ${quickTask?.description ?? ''}`, search) > 0
}

/** The empty pill's two honest labels (hearsay-tools/squawk#263). The longer one sizes the pill while it loads too. */
const EMPTY_SOURCE_LABELS = { workflows: 'Skill or workflow', skills: 'Skill' } as const

/** The pill's trigger button: icon, honest label, token-clear keys, and the disabled ink.
 *  A plain element, not a component: `PopoverTrigger asChild` merges its props into it. */
function triggerFor({ source, ready, offersWorkflows, onPick, skillLabel }: {
  skillLabel?: string | undefined
  source: TaskSource | null
  ready: boolean
  offersWorkflows: boolean
  onPick: (source: TaskSource | null) => void
}) {
  const SourceIcon = source === null || source.source === 'skill' ? SparklesIcon : WorkflowIcon
  return (
    <button
      type="button"
      data-slot="source-pill"
      data-source-kind={source?.source ?? 'none'}
      aria-label="Choose a skill or workflow"
      title={
        source === null
          ? 'No skill — the task runs as one plain agent step. Pick a skill or workflow to change that.'
          : `Runs the ${source.source} "${source.ref}" — pick it again, or pick "No skill", to run without it`
      }
      disabled={!ready}
      aria-busy={!ready || undefined}
      onKeyDown={(event) => {
        // A filled pill clears like a token in a tag field. Modifiers stay out of it: ⌘⌫ is a
        // text gesture in the composer this row belongs to, not a picker one.
        if (source === null || event.metaKey || event.ctrlKey || event.altKey) return
        if (event.key !== 'Backspace' && event.key !== 'Delete') return
        event.preventDefault()
        onPick(null)
      }}
      className={cn(
        chipClass,
        source === null
          ? 'text-muted-foreground'
          : 'border-foreground/60 font-semibold text-foreground',
      )}
    >
      <SourceIcon
        aria-hidden="true"
        className={cn('size-3 shrink-0', source === null ? 'text-muted-foreground' : 'text-accent-icon')}
      />
      {source === null ? (
        // The empty pill keeps one width from first paint: the widest empty label sizes a
        // hidden pseudo-element in the same grid cell, so "…" settling into either label moves
        // nothing that wraps after it (hearsay-tools/squawk#4621). A pseudo-element, not a
        // node: the sizer stays out of the pill's text.
        <span
          data-sizer={EMPTY_SOURCE_LABELS.workflows}
          className="grid max-w-44 before:invisible before:whitespace-nowrap before:content-[attr(data-sizer)] before:[grid-area:1/1]"
        >
          <span className="truncate text-start [grid-area:1/1]">{!ready ? '…' : offersWorkflows ? EMPTY_SOURCE_LABELS.workflows : EMPTY_SOURCE_LABELS.skills}</span>
        </span>
      ) : (
        <span className="max-w-44 truncate">{!ready ? '…' : (skillLabel ?? source.ref)}</span>
      )}
      {chevron}
    </button>
  )
}

/** The head "No skill" group: run it plain, with the built-in's own description. */
function NoneGroup({ source, quickTask, onPick }: {
  source: TaskSource | null
  quickTask: WorkflowDef | undefined
  onPick: (source: TaskSource | null) => void
}) {
  return (
    <CommandGroup>
      <CommandItem
        value="none no-skill"
        keywords={['none', 'plain', ...skillKeywords(QUICK_TASK)]}
        data-slot="source-option"
        data-source-kind="none"
        onSelect={() => onPick(null)}
      >
        <CircleSlashIcon aria-hidden="true" className="size-3.5 shrink-0 text-soft-foreground" />
        <span className="shrink-0 text-xs font-medium">No skill</span>
        <span className="min-w-0 flex-1 truncate text-xs text-soft-foreground">
          {quickTask?.description ?? 'One agent run on your task — no ceremony.'}
        </span>
        {source === null ? (
          <CheckIcon aria-hidden="true" className="ml-auto size-3.5 shrink-0 text-link-foreground" />
        ) : null}
      </CommandItem>
    </CommandGroup>
  )
}

/** The skill rows: one ranked flat list under a query, or Most used then Project skills. */
function SkillGroups({ ranked, mostUsed, project, skillItem }: {
  ranked: RunnerSkill[] | null
  mostUsed: readonly RunnerSkill[]
  project: readonly RunnerSkill[]
  skillItem: (skill: RunnerSkill, emphasized: boolean) => ReactNode
}) {
  return (
    <>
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
            <CommandGroup heading="Project skills">
              {project.map((skill) => skillItem(skill, true))}
            </CommandGroup>
          ) : null}
        </>
      )}
    </>
  )
}

/** The workflow rows: matched definitions, the built-in quick-task excluded. */
function WorkflowGroup({ source, matchedWorkflows, toggle }: {
  source: TaskSource | null
  matchedWorkflows: readonly WorkflowDef[]
  toggle: (next: TaskSource) => void
}) {
  return matchedWorkflows.length > 0 ? (
    <CommandGroup heading="Workflows">
      {matchedWorkflows.map((workflow) => {
        const selected = source?.source === 'workflow' && source.ref === workflow.name
        return (
          <CommandItem
            key={workflow.name}
            value={`workflow ${workflow.name}`}
            keywords={skillKeywords(workflow.name, workflow.description)}
            data-slot="source-option"
            data-source-kind="workflow"
            data-source-ref={workflow.name}
            onSelect={() => toggle({ source: 'workflow', ref: workflow.name })}
          >
            <span className="shrink-0 font-mono text-xs">{workflow.name}</span>
            {workflow.description ? (
              <span className="min-w-0 flex-1 truncate text-xs text-soft-foreground">
                {workflow.description}
              </span>
            ) : null}
            {selected ? (
              <CheckIcon aria-hidden="true" className="ml-auto size-3.5 shrink-0 text-link-foreground" />
            ) : null}
          </CommandItem>
        )
      })}
    </CommandGroup>
  ) : null
}

/** The global skills tail group. */
function GlobalGroup({ global, skillItem }: {
  global: readonly RunnerSkill[]
  skillItem: (skill: RunnerSkill, emphasized: boolean) => ReactNode
}) {
  return global.length > 0 ? (
    <CommandGroup heading="Global">{global.map((skill) => skillItem(skill, false))}</CommandGroup>
  ) : null
}

/**
 * The workflow/skill picker (#385's searchable cmdk dropdown, #519's tier ordering): ONE pill
 * for both kinds of source — and one that can be EMPTY.
 *
 * `null` — no skill, no workflow — is a first-class state rather than a hidden default. It is
 * what a fresh `/new` opens on, and there are three ways back to it: the "No skill" row at the
 * head of the list, picking the selected row again (the toggle the GitHub hand-off's workflow
 * row already had — this picker was the one that swallowed the second click), and Backspace or
 * Delete on the focused pill. Before that the only exit was picking the `quick-task`
 * WORKFLOW, which reads as a third mode to learn rather than as "none of the above" — the
 * report this fixes was a user hunting for it. The pill has no clear button of its own: like
 * every other pill in the composer, it changes its value in its menu.
 *
 * `quick-task` is therefore not a row of its own: it IS the run an empty picker performs, and
 * one run behind two names is what made the exit invisible. The "No skill" row carries the
 * catalog's own description for it, so a workspace whose file shadows the built-in still
 * describes what it will actually run.
 *
 * Groups render No skill, Most used (skills picked before, frequency descending), Project
 * skills (bold), Workflows, then Global. The menu can open before the runner's skills arrive;
 * until then a "Loading skills…" row stands where they will appear and the list is `aria-busy`.
 */
function SourcePill({
  source,
  unchecked,
  ready,
  skillsLoading,
  skills,
  skillUsage,
  workflows,
  onPick,
}: {
  source: TaskSource | null
  ready: boolean
  unchecked?: boolean
  /** The runner's skill list is still on its way: the menu can open on its workflows first. */
  skillsLoading: boolean
  skills: readonly RunnerSkill[]
  skillUsage: Readonly<Record<string, number>> | undefined
  workflows: readonly WorkflowDef[]
  onPick: (source: TaskSource | null) => void
}) {
  const { open, setOpen, search, setSearch, onOpenChange } = usePickerPopover()
  const [preview, setPreview] = useState<RunnerSkill | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const { mostUsed, project, global, ranked } = searchSkillsForDisplay(skills, search, skillUsage)
  const quickTask = workflows.find((workflow) => workflow.name === QUICK_TASK)
  const matchedWorkflows = searchWorkflows(workflows, search).filter((w) => w.name !== QUICK_TASK)
  // The empty label must announce what the picker actually offers (#263): "Skill" alone hid the
  // workflow rows behind it. Query-independent on purpose — the label states the catalog, not the
  // current filter. No pickable workflow (only the built-in) and the honest label is just "Skill".
  const offersWorkflows = workflows.some((workflow) => workflow.name !== QUICK_TASK)
  // The empty row answers to what people type when they mean "none of these" — including the
  // built-in's own name, which is no longer a row of its own. Same match signal as every other
  // row, so one query ranks the whole list.
  const noneMatches = noneMatchesFor(quickTask, search)
  const nothingMatches = nothingMatchesOf(noneMatches, { ranked, mostUsed, project, global }, matchedWorkflows)
  const pick = (next: TaskSource | null) => {
    onPick(next)
    setOpen(false)
  }
  /** Picking what is already picked CLEARS it — the gesture every other toggle in the cockpit
   *  answers to, and the one the report asked for by name. */
  const toggle = (next: TaskSource) =>
    pick(source?.source === next.source && source.ref === next.ref && (source.source !== 'skill' || next.source !== 'skill' || source.path === next.path) ? null : next)

  const skillItem = (skill: RunnerSkill, emphasized: boolean) => {
    const selected = source?.source === 'skill' && source.ref === skill.id && source.path === skill.path
    return (
      <CommandItem
        key={skillKey(skill)}
        value={skillKey(skill)}
        keywords={skillKeywords(skill.name, skill.description)}
        data-slot="source-option"
        data-source-kind="skill"
        data-source-ref={skill.id}
        onSelect={() => toggle({ source: 'skill', ref: skill.id, ...(skill.path !== undefined ? { path: skill.path } : {}) })}
      >
        <SkillOptionLabel skill={skill} emphasized={emphasized} />
        {/* Read-only "View skill" (spec §Skills) — the Settings catalog's detail component
            as a dialog. stopPropagation: viewing must not pick the source. */}
        <button
          type="button"
          data-slot="source-skill-view"
          aria-label={`View skill ${skill.name}`}
          title="View skill"
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            setPreview(skill)
          }}
          className="ml-auto shrink-0 rounded-sm p-0.5 text-soft-foreground transition-colors hover:text-foreground"
        >
          <EyeIcon aria-hidden="true" className="size-3.5" />
        </button>
        {selected ? <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-link-foreground" /> : null}
      </CommandItem>
    )
  }

  // The generic label distinguishes an empty choice. Keep its enabled boundary and ink
  // consistent with the other selectors; dashed boundaries mark disabled pills (#171).
  const trigger = triggerFor({ source, ready, offersWorkflows, onPick, skillLabel: source?.source === 'skill' ? skills.find((skill) => skill.id === source.ref && (source.path === undefined || source.path === skill.path))?.name : undefined })

  return (
    <>
      <SkillPreviewDialog skill={preview} onClose={() => setPreview(null)} />
      <Popover open={open} onOpenChange={onOpenChange}>
        <span className="inline-flex items-center">
          <PopoverTrigger asChild>{trigger}</PopoverTrigger>
          {source?.source === 'skill' && unchecked ? <span role="status">Unchecked</span> : null}
        </span>
        <PopoverContent
          align="start"
          sideOffset={8}
          className="w-[336px] max-w-[calc(100vw-2rem)] p-0"
        >
          <Command shouldFilter={false}>
            <CommandInput
              placeholder="search skills & workflows…"
              value={search}
              onValueChange={setSearch}
              onInput={() => listRef.current?.scrollTo(0, 0)}
            />
            {/* The 3rem headroom is the CommandInput row: the popper's available-height var
                covers the whole popover, and the list must leave the search box visible. */}
            <CommandList
              ref={listRef}
              data-slot="source-menu"
              aria-busy={skillsLoading}
              className="max-h-[min(18rem,calc(var(--radix-popover-content-available-height)-3rem))]"
            >
              {search.trim() && !skills.some((skill) => skill.id === search.trim()) ? (
                <CommandGroup><CommandItem value="typed-skill" onSelect={() => pick({ source: 'skill', ref: search.trim(), typed: true })}>
                  Use skill id “{search.trim()}” (unchecked)
                </CommandItem></CommandGroup>
              ) : null}
              {nothingMatches && !skillsLoading ? <CommandEmpty>Nothing matches.</CommandEmpty> : null}
              {/* Heading-less and first: "run it plain" is not a kind of skill, and the way out
                  of a selection has to be the thing you see when the list opens. */}
              {noneMatches ? <NoneGroup source={source} quickTask={quickTask} onPick={pick} /> : null}
              {skillsLoading ? (
                <div data-slot="source-skills-loading" role="status" className="px-2 py-1.5 text-xs text-muted-foreground">
                  Loading skills…
                </div>
              ) : null}
              <SkillGroups ranked={ranked} mostUsed={mostUsed} project={project} skillItem={skillItem} />
              <WorkflowGroup source={source} matchedWorkflows={matchedWorkflows} toggle={toggle} />
              <GlobalGroup global={global} skillItem={skillItem} />
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </>
  )
}

