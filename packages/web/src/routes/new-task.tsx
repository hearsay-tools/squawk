import { SkillOptionLabel } from '@/components/skill-option-label'
import type { RunnerSkill } from '@open-mercato/cezar-api-client/contract/runner-skills'
import { EyeIcon } from 'lucide-react'
import { CheckIcon, CircleSlashIcon, FolderOpenIcon, SparklesIcon, WorkflowIcon } from '@/components/design-icons'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useLocation, useParams, useSearchParams } from 'react-router'

import { Link, Redirect, useNavigate } from '@/lib/project-router'

import { useProjectScope } from '@/api/project-scope-context'
import { isProjectListUnavailable, useConfig, useProjects, useRepo, useUiState, useWorkspaceConfig } from '@/api/queries'
import { useRunners } from '@/api/runners'
import type { ProjectListEntry, WorkflowDef } from '@open-mercato/cezar-api-client'
import { Composer, type ComposerHandle } from '@/components/composer/composer'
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
import {
  showNewTaskForm,
  updateNewTaskContent,
  useNewTaskContent,
  type NewTaskContent,
} from '@/lib/new-task-content'
import type { NewTaskItem } from '@/lib/new-task-item'
import { orderProjects } from '@/lib/project-order'
import { useProjectOrder } from '@/lib/use-project-order'
import { cn } from '@/lib/utils'

import {
  providerUnavailableReason,
  routeRunMode,
  useAccountSelection,
  useEngineSelection,
  useFormDraft,
  useNewTaskDeepLink,
  usePageFormKey,
  useNewTaskDraft,
  isAccountPending,
  shownAccess,
  shownAccount,
  shownRunFacts,
  useHeldStart,
  useNewTaskSubmit,
  useComposerOptions,
  usePromptTemplates,
  holdFiles,
  takeFiles,
  useFocusAfterRequest,
  useFormUse,
  useProviderReadyFocus,
  useSourceSelection,
} from './new-task-controller'
import { composerRunModeNote, resolveComposerTaskAccess, resolveComposerWakeLimit, workflowForComposerRun } from './new-task-draft'
import { isFormDraftKept, taskText } from './new-task-item-draft'
import { QUICK_TASK, type DraftTaskSource as TaskSource } from './new-task-form'
import { parseNewTaskParams } from './new-task-params'
import {
  AgentOptions,
  ComposerFooterEnd,
  ExecutionSettings,
} from './new-task-sections'
import { RunOnArrivalDialog, RunOnLeaveBehindDialog, RunOnPill, useRunOnHost } from './new-task-run-on'
import { CHECK_IN_FLIGHT, useNoAnswerYet } from './new-task-request'
import { PlanReview } from './plan-review'
import './new-task.css'

const TASK_PLACEHOLDER = 'Describe a task — / for skills, @ for tasks and files…'

/** What the composer says and does in each run mode (`Start | Plan first`, open-mercato/cezar#383). */
const COMPOSER_MODE = {
  start: {
    pendingLabel: 'Starting task…',
    failureHint: 'Your draft is kept.',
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

const LIST_READING = 'Reading the project list. You can edit again if it fails.'

/** `/p/default` shows its own draft while nobody names the start project. When the list arrives, the
 *  address changes and the draft of that project shows. So during the read the user
 *  can change nothing here, and what arrives late waits. */
function useDefaultDraftLock(projectId: string | undefined): { reading: boolean; locked: boolean } {
  // Never read a failed list again on mount: see `useComposerOptions`.
  const projects = useProjects({ retryOnMount: false })
  // With a list this page always leaves, so a start that waits must not go out just before that.
  const reading = projectId === 'default'
    && (projects.data !== undefined || (isProjectListUnavailable(projects) && projects.isFetching))
  // The lock ends one render after the read. The late runner of a link comes in first: it decides
  // which skills the other late answers are checked against.
  const [wasReading, setWasReading] = useState(reading)
  useEffect(() => setWasReading(reading), [reading])
  return { reading, locked: reading || wasReading }
}

/** What can change a locked draft without a press in the editor. The menu of a picker is outside the
 *  editor, so one that is open stays in use. A late answer (link, template) waits until the lock ends. */
function draftWrites<Update extends (...change: never[]) => void>(locked: boolean, update: Update, sourcesReady: boolean) {
  return { edit: locked ? () => {} : update, answersReady: sourcesReady && !locked }
}

/** Which project a form is for, and what its surface does with it. */
interface NewTaskFormProps {
  surface: 'page' | 'panel'
  /** The project by name. Undefined only in a test of the form without one. */
  projectId: string | undefined
  /** The issue or pull request that the task is for. Null for the general draft. */
  item: NewTaskItem | null
  /** The query of `/new?skill=&ref=`. It prefills the composer; it never starts a task. */
  link: URLSearchParams
  replacing?: boolean
  previousHolding?: boolean
  onHolding?: (holding: boolean) => void
  onPickProject: (projectId: string) => void
}

/** The full page: direct links, links from another host, a reload and Run on. */
export function NewTaskRoute() {
  const [search] = useSearchParams()
  const { projectId } = useParams()
  const navigate = useNavigate()
  const form = useFormDraft(projectId)
  const { plan } = useNewTaskContent(form.contentKey)
  const { key, pathname } = useLocation()
  const [holding, setHolding] = useState(false)
  const { key: formKey, replacing } = usePageFormKey(form.id, key, search)
  return (
    <FormPage
      route="new"
      density="full"
      rootProps={{ 'data-plan-review': plan !== null ? 'true' : undefined }}
      className="relative isolate overflow-x-clip pb-16"
      header={newTaskHeader(plan !== null)}
    >
      {search.size > 0 && <Redirect to={pathname} replace />}
      <NewTaskForm
        key={formKey}
        replacing={replacing}
        previousHolding={holding}
        onHolding={setHolding}
        surface="page"
        projectId={projectId}
        item={null}
        link={search}
        // An explicit `/p/<id>` target: the scoped navigate wrapper passes already
        // scoped paths through untouched, so this is a genuine cross-project jump.
        onPickProject={(next) => navigate(`/p/${encodeURIComponent(next)}/new`, { replace: true })}
      />
    </FormPage>
  )
}

const NO_LINK = new URLSearchParams()

/** The form beside the page. The host gives it the scope of `projectId`. */
export function NewTaskPanelForm({ projectId, item, onPickProject }: Pick<NewTaskFormProps, 'item' | 'onPickProject'> & { projectId: string }) {
  return <NewTaskForm surface="panel" projectId={projectId} item={item} link={NO_LINK} onPickProject={onPickProject} />
}

/** The focus of the form: on the plan while the user reviews it, else on the prompt. */
function useFormFocus(contentKey: string) {
  const composerRef = useRef<ComposerHandle>(null)
  const planRef = useRef<HTMLElement>(null)
  const focusPrompt = useCallback((options?: FocusOptions) => composerRef.current?.focus(options), [])
  useLayoutEffect(
    () => showNewTaskForm(contentKey, () => planRef.current ? planRef.current.focus() : focusPrompt()),
    [contentKey, focusPrompt],
  )
  return { composerRef, planRef, focusPrompt }
}

/**
 * The New task form: the editor with its model and effort, and the execution settings, beside it
 * where the width allows. In plan-first mode (open-mercato/cezar#383, the `Start | Plan first` segment) submit runs
 * `POST /api/plan` and opens the review (plan-review.tsx) instead of starting a run.
 *
 * State and effects live in new-task-controller.ts, layout sections in new-task-sections.tsx, and
 * what outlives the form in lib/new-task-content.ts.
 */
function NewTaskForm({ surface, projectId: urlProjectId, item, link, onPickProject, replacing, previousHolding, onHolding }: NewTaskFormProps) {
  const [replacingOpenForm] = useState(replacing === true)
  const agentOptionsRef = useRef<HTMLDivElement>(null)

  // The form's project (multi-project spec, step 3.4):
  //  - `urlProjectId` is the project by name, boot included: the pill's value and what a swap leaves.
  //  - `draftProjectId` is the API/cache scope — the same project, or `null` when rendered
  //    unmounted in a standalone component test. It keys the draft
  //    (`cez-new-task-draft:<projectId>` when mounted, bare `'cez-new-task-draft'` when unmounted).
  const draftProjectId = useProjectScope().projectId
  //  - `form` is the draft that the two show: the general one, or that of the item.
  const form = useFormDraft(urlProjectId, item)
  const { contentKey } = form
  const { attachments, task } = useNewTaskContent(contentKey)
  const { composerRef, planRef, focusPrompt } = useFormFocus(contentKey)
  const { used, onUse } = useFormUse()

  // Each link opens a fresh form. Keep the query while the page removes it from the address.
  const registered = useRunners().data
  const [linkSearch] = useState(() => link.toString())
  const [deepLink] = useState(() => parseNewTaskParams(linkSearch, registered))
  const { reading, locked } = useDefaultDraftLock(urlProjectId)
  // A layout effect: its cleanup adds the files before a start that waits compares the form.
  useLayoutEffect(() => locked ? holdFiles(contentKey) : undefined, [locked, contentKey])
  const linkedRunner = parseNewTaskParams(linkSearch, unlessLocked(reading, registered, undefined)).runner

  const repo = useRepo()
  const uiState = useUiState()
  // Settings → Agent defaults runner/model policy for this project. `/api/health` is boot-bound and
  // cannot answer these per-project defaults when another project is active (#699).
  const config = useConfig()
  const workspaceConfig = useWorkspaceConfig()

  const {
    draft,
    update,
    edits,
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
  } = useNewTaskDraft(form, deepLink, linkedRunner, urlProjectId, useNewTaskContent(contentKey), replacingOpenForm)
  // `update` writes the draft before it sets state, so this render sees the latest write.
  const persisted = isFormDraftKept(form)
  const engine = useEngineSelection(draft, config)
  const accounts = useAccountSelection(engine.displayRunner, draft.agentProfile)
  const sources = useSourceSelection(draft.source, uiState, engine.displayRunner, accounts.agentProfile)
  const { source, sourcesReady, skillList } = sources
  const { edit, answersReady } = draftWrites(locked, update, sourcesReady)
  const composer = useComposerOptions(urlProjectId, draft.planFirst, item)
  // The other host does not know the item, so its reference goes with the text.
  const movedText = taskText(item, draft.text)
  const runOn = useRunOnHost({
    draftId: form.id,
    urlProjectId,
    localProjects: composer.projectList,
    bootProject: composer.bootProject,
    draftText: movedText,
    draftSource: source,
    attachmentCount: attachments.length,
    submissionPending,
  })
  useProviderReadyFocus(engine.providersReady, focusPrompt)

  const hasGit = repo.data === undefined || repo.data.info !== null
  const runMode = routeRunMode({ hasGit, draft, selectedSkill: sources.selectedSkill, workspaceConfig, source })
  const runWorkflow = workflowForComposerRun(draft.planFirst, sources.selectedWorkflow)
  const taskAccess = resolveComposerTaskAccess(draft, config.data, runWorkflow)
  const inheritedWakeLimit = resolveComposerWakeLimit(config.data, runWorkflow)
  const { plan, setPlan, running, error, clearError, submit, startPlanned } = useNewTaskSubmit({
    form,
    surface,
    draft,
    engine,
    agentProfile: accounts.agentProfile,
    accountsSettled: accounts.accountsSettled,
    source,
    runMode,
    pluginOptions: composer.pluginOptions,
    uiState,
    mounted,
    clearStarted,
  })
  useFocusAfterRequest(running)
  useNewTaskDeepLink({ deepLink, sourcesReady: answersReady && sources.skillsSettled && !engine.providers.isPending && accounts.accountsSettled, listUnchecked: sources.listUnchecked, skillList, edits, used, update })
  const { hold, holding, notice, changed, release } = useHeldStart({
    cancelledByLink: replacingOpenForm && previousHolding === true,
    form,
    surface,
    planFirst: draft.planFirst,
    sources,
    accountPending: isStartWaiting(draft, accounts, locked),
    providersReady: engine.providersReady,
    unavailableReason: providerUnavailableReason(engine.providers),
    repo: repo.data,
    shown: [source, engine.runner, engine.modelsLocked, engine.model, engine.effort, shownAccount(draft, engine, accounts), runMode, shownAccess(draft, taskAccess, inheritedWakeLimit), ...shownRunFacts(repo.data, runWorkflow), composer.switchedOn],
    submit: () => composerRef.current?.submit(),
  })
  useLayoutEffect(() => onHolding?.(holding), [holding, onHolding])
  const templates = usePromptTemplates({ uiState, source, sourcesReady: answersReady, draftText: draft.text, item, submissionPending, holding, edits, update })

  const { providers, providersReady } = engine
  const view = newTaskViewState({ running, planFirst: draft.planFirst, submittingDraft, arrivalError, moveError: runOn.moveError, error, notice, locked })
  const { mode } = view
  // A pending check is not a reason to hide the prompt: the textarea keeps its normal placeholder
  // and only a settled "not ready" answer replaces it (hearsay-tools/squawk#4944).
  const unavailableReason = providers.isPending ? TASK_PLACEHOLDER : providerUnavailableReason(providers)

  return (
    <div data-new-task-form={surface} {...onUse}>
      <OptionReview {...composer.review} locked={view.busy} />
      <NoAnswerYet running={running} />
      <div
        data-slot="new-task-layout"
        data-persisted-draft={persisted || undefined}
        style={plan !== null ? { display: 'none' } : undefined}
        className="relative z-[1] w-full"
      >
        <Composer
          taskMentions
          ref={composerRef}
          onSubmit={submit}
          hold={hold}
          retainDraftUntilSuccess
          idleFeedback={runModeNote({ worktree: runMode.worktree, hasGit })}
          pendingLabel={view.pendingLabel}
          failureHint={error?.unconfirmed ? `${CHECK_IN_FLIGHT} Your draft is kept.` : mode.failureHint}
          externalError={view.externalError}
          attachments={attachments}
          onAttachmentsValueChange={(next) => updateNewTaskContent(contentKey, { attachments: next })}
          onAttachmentRead={(file) => takeFiles({ key: contentKey, task }, [file])}
          clearOnSuccess={mode.clearOnSuccess}
          pending={view.busy}
          onPendingChange={(pending) => { onPendingChange(pending); clearOnPending(pending, runOn.clearMoveError, release) }}
          value={draft.text}
          onValueChange={(text) => { clearArrivalError(); runOn.clearMoveError(); clearError(); update({ text }) }}
          draftPersisted={persisted}
          autoFocus
          placeholder={TASK_PLACEHOLDER}
          ariaLabel="Describe a task for the agent"
          sendAriaLabel={mode.sendAriaLabel}
          disabled={!providersReady}
          disabledReason={unavailableReason}
          autocompleteSkills
          skillRunner={engine.displayRunner}
          skillAccount={accounts.agentProfile}
          // The project pill leads the row (mockup new-task-project.html): everything to its right is
          // resolved against it. With one project it offers nothing, and an item has one project.
          footerScope={item === null ? <ProjectPill projects={composer.projectList} projectId={urlProjectId} onPick={onPickProject} /> : null}
          footerStart={
            <ComposerFooterStart
              templates={templates}
              onInsertTemplate={(text) => composerRef.current?.insertAtCaret(text)}
              sources={sources}
              onPickSource={(next) => edit({ source: next })}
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
                  onSelectHost={(host) => { if (locked) return; release(); runOn.selectHost(host) }}
                />
              }
              engine={engine}
              accounts={accounts}
              draftEffort={draft.effort}
              update={edit}
            />
          }
          executionOptions={
            <ExecutionSettings
              engine={engine}
              draft={draft}
              update={edit}
              repo={repo.data}
              hasGit={hasGit}
              runMode={runMode}
              taskAccess={taskAccess}
              inheritedWakeLimit={inheritedWakeLimit}
              selectedWorkflow={runWorkflow}
              options={composer.rows}
              locked={locked}
              onPickBase={changed}
            />
          }
          footerEnd={
            <ComposerFooterEnd
              showConfigureProviders={!providersReady && !providers.isPending}
              planFirst={draft.planFirst}
              planning={running?.kind === 'plan'}
              onModeChange={(planFirst) => edit({ planFirst })}
            />
          }
        />
      </div>

      {plan !== null ? (
        <PlanReview
          ref={planRef}
          plan={plan}
          starting={running?.kind === 'start'}
          lockedReason={view.lockedReason}
          startAvailable={providersReady && !composer.review.blocked}
          startUnavailableReason={composer.review.blocked ? 'Review your task options above.' : unavailableReason}
          startUnavailableAction={
            !providersReady && !providers.isPending ? (
              <Link to="/settings/agent-defaults#providers">Configure providers</Link>
            ) : undefined
          }
          onStepsChange={(steps) => setPlan({ ...plan, steps })}
          onStart={() => void startPlanned()}
          onDiscard={() => {
            setPlan(null)
            requestAnimationFrame(() => focusPrompt())
          }}
        />
      ) : null}
      <RunOnLeaveBehindDialog
        pending={unlessLocked(locked, runOn.pendingLeaveBehind, null)}
        draftText={movedText}
        attachmentCount={attachments.length}
        draftSource={source}
        onCancel={runOn.cancelLeaveBehind}
        onConfirm={runOn.confirmLeaveBehind}
      />
      <RunOnArrivalDialog
        pending={unlessLocked(locked, pendingArrival, null)}
        draftProjectId={draftProjectId}
        projects={composer.projectList}
        onCancel={cancelArrival}
        onConfirm={confirmArrival}
      />
    </div>
  )
}

/** Inside the composer grid, quiet for the safe isolated-worktree default; shows only when the run
 *  will edit the checkout directly or has no git repository. */
function runModeNote({ worktree, hasGit }: { worktree: boolean; hasGit: boolean }): ReactNode {
  const note = composerRunModeNote({ worktree, hasGit })
  if (!note) return undefined
  return (
    <p data-slot="run-mode-note" className={cn('text-xs', hasGit ? 'text-semantic-amber' : 'text-muted-foreground')}>
      {note}
    </p>
  )
}

/** The way out of a request that the server does not answer. */
function NoAnswerYet({ running }: { running: NewTaskContent['running'] }) {
  const overdue = useNoAnswerYet(running)
  return (
    <div role="status">
      {running && overdue ? (
        <div data-slot="no-answer-yet" className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card p-4 text-sm">
          No answer yet.
          <Button type="button" variant="outline" onClick={running.stop}>Stop waiting</Button>
        </div>
      ) : null}
    </div>
  )
}

function OptionReview({ blocked, changes, choose, failed, retry, planFirst, locked }: ReturnType<typeof useComposerOptions>['review'] & { locked: boolean }) {
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // The selection may have been below the fold in Execution settings. Keep keyboard focus.
    if (changes.length || failed) panel.current?.scrollIntoView({ block: 'nearest' })
  }, [changes.length, failed])
  if (!blocked) return null
  return (
    <div ref={panel} role="alert" inert={locked} className="mb-4 grid gap-3 rounded-lg border border-border bg-card p-4 text-sm [overflow-wrap:anywhere]">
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

function unlessLocked<Value, Off>(locked: boolean, value: Value, off: Off): Value | Off {
  return locked ? off : value
}

/** A start that waits for the accounts, or for the list that can change the project, does not go out. */
function isStartWaiting(draft: Parameters<typeof isAccountPending>[0], accounts: Parameters<typeof isAccountPending>[1], locked: boolean): boolean {
  return locked || isAccountPending(draft, accounts)
}

function newTaskViewState({ running, planFirst, submittingDraft, arrivalError, moveError, error, notice, locked }: {
  running: NewTaskContent['running']
  planFirst: boolean
  submittingDraft: boolean
  arrivalError: string | null
  moveError: string | null
  error: NewTaskContent['error']
  notice: string | null
  locked: boolean
}) {
  const submitting = running !== null || submittingDraft
  const mode = planFirst ? COMPOSER_MODE.plan : COMPOSER_MODE.start
  return {
    submitting,
    /** Nothing in the form can change. Only `submitting` says that a request for a task runs. */
    busy: running !== null || locked,
    pendingLabel: locked && !submitting ? LIST_READING : mode.pendingLabel,
    lockedReason: locked ? LIST_READING : undefined,
    externalError: arrivalError ?? moveError ?? (error?.unconfirmed ? `${CHECK_IN_FLIGHT} (${error.message})` : error?.message ?? notice),
    mode,
  }
}

function clearOnPending(pending: boolean, ...clear: (() => void)[]) {
  if (pending) for (const run of clear) run()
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

/** Template and source pickers at the head of the composer footer. */
function ComposerFooterStart({
  templates,
  onInsertTemplate,
  sources,
  onPickSource,
}: {
  templates: readonly PromptTemplate[]
  onInsertTemplate: (text: string) => void
  sources: ReturnType<typeof useSourceSelection>
  onPickSource: (source: TaskSource | null) => void
}) {
  return (
    <>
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
  projectId: string | undefined
  onPick: (projectId: string) => void
}) {
  const { open, setOpen, search, setSearch, onOpenChange } = usePickerPopover()
  const { order } = useProjectOrder()
  const selected = projects.find((project) => project.id === projectId)
  const matched = matchProjects(orderProjects(projects, order), search)
  if (projects.length <= 1 || projectId === undefined) return null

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
        <span className="max-w-44 truncate">{skillLabel ?? source.ref}</span>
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
 * head of the list, picking the selected row again, and Backspace or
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

