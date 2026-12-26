import {
  ApiError,
  useConfig,
  useRunnerModels,
  useWorkflows,
  runnerPickerLabel,
  useResolvedRunner,
  useRunners,
  CpuIcon,
  SlidersHorizontalIcon,
  TerminalIcon,
  WorkflowIcon,
  CompletionControls,
  FormPage,
  PageShellActionButton,
  TaskAccessControls,
  SegmentedControl,
  PickerPill,
  PickerPillGroup,
  UnavailableRunnerLinks,
  Button,
  Input,
  Label,
  Switch,
  Textarea,
  useCapabilityAvailability,
  useUnsentDraft,
  Link,
  useRunnerAvailability,
  modelsForRunner,
  RUNNER_DEFAULT_LABEL,
  spawnGrantDraft,
} from '@hearsay-tools/squawk/cockpit-kit'
import type { Runner } from '@hearsay-tools/squawk/plugin/contract/runner'
import type { ConfiguredSpawnGrant } from '@hearsay-tools/squawk/plugin/contract/spawn-grant'
import { useId, useState, type FormEvent, type ReactNode } from 'react'
import type { AutomationDefinition, AutomationKind } from '@hearsay-tools/squawk/plugin/contract/automations'

import { createAutomation, deleteAutomation, setAutomationEnabled, updateAutomation } from './automation-api'
import { CopyAsCliCard } from './copy-as-cli-card'
import { fromDefinition, resolveAccessDefaults, toCreateBody, toUpdateBody, type AutomationDraft, type TaskAccessDefaults, type TaskAccessSelection } from './editor-draft'
import { GithubFields, historySentence, pollSentence } from './editor-github-fields'
import { ScheduleFields } from './editor-schedule-fields'
import { NextRunsPreview } from './next-runs-preview'

type Section = 'name' | 'when' | 'run' | 'execution' | 'form'
type Failure = { section: Section; message: string; conflict?: boolean }

const KIND_LABEL: Record<AutomationKind, string> = { schedule: 'On a schedule', github: 'When GitHub changes' }

/** Which section a server message belongs under. The server answers one `{ error }` string, not a
 *  field path, so the section is read off the words it uses; anything unplaceable sits above Save. */
function sectionOf(message: string): Section {
  // A one-time schedule's own refusals name a zone or the due time, whatever else they say.
  if (/time zone|due time/i.test(message)) return 'when'
  if (/autonomous/i.test(message)) return 'execution'
  if (/placeholder|prompt|workflow|runner|model|task/i.test(message)) return 'run'
  if (/\bname\b/i.test(message)) return 'name'
  if (/schedule|github|event|filter|label|interval|remote|forge|lookback|records?|hour|minute|poll|kind|archived/i.test(message)) return 'when'
  return 'form'
}

function Section({
  title,
  icon,
  hideLegend = false,
  failure,
  section,
  children,
}: {
  title: string
  /** A rail card's heading: an icon and the rail's larger type, as New Task's settings card. */
  icon?: ReactNode
  hideLegend?: boolean
  failure?: Failure | undefined
  section: Section
  children: ReactNode
}) {
  const headingId = useId()
  return (
    <section
      role={hideLegend ? undefined : 'group'}
      aria-labelledby={hideLegend ? undefined : headingId}
      className="grid min-w-0 gap-3 rounded-xl border border-card-edge bg-card shadow-card p-4 md:gap-3.5 md:p-5"
    >
      {hideLegend ? null : icon ? (
        <h2 id={headingId} className="flex items-center gap-2 text-base font-semibold text-foreground">{icon}{title}</h2>
      ) : <h2 id={headingId} className="text-sm font-semibold text-foreground">{title}</h2>}
      {children}
      {failure?.section === section && !failure.conflict ? <p role="alert" className="text-sm break-words text-destructive">{failure.message}</p> : null}
    </section>
  )
}

/** The trigger picker for a new automation; an existing one keeps its kind and says which it is. */
function TriggerFields({ draft, patch, forge, automation }: {
  draft: AutomationDraft
  patch: (next: Partial<AutomationDraft>) => void
  forge: { available: boolean; reason?: string | undefined }
  automation?: AutomationDefinition | undefined
}) {
  return (
    <>
      {automation ? (
        <p className="text-sm"><span className="text-muted-foreground">Trigger · </span>{KIND_LABEL[draft.kind]}</p>
      ) : (
        <div className="grid justify-items-start gap-2">
          <SegmentedControl<AutomationKind>
            slot="automation-kind"
            label="Trigger"
            size="touch"
            value={draft.kind}
            onChange={(kind) => patch({ kind })}
            options={[
              { value: 'schedule', label: KIND_LABEL.schedule },
              { value: 'github', label: KIND_LABEL.github, disabled: !forge.available, ...(forge.available ? {} : { title: forge.reason ?? 'GitHub is unavailable' }) },
            ]}
          />
          {forge.available ? null : <p className="text-xs break-words text-muted-foreground">{`GitHub unavailable · ${forge.reason ?? 'no GitHub access'}`}</p>}
        </div>
      )}
    </>
  )
}

/** The schedule the trigger fires on, or the GitHub events and filters it polls. */
function KindFields({ draft, patch, forge, timeZone, automation }: {
  draft: AutomationDraft
  patch: (next: Partial<AutomationDraft>) => void
  forge: { available: boolean; reason?: string | undefined }
  timeZone: string
  automation?: AutomationDefinition | undefined
}) {
  return draft.kind === 'schedule'
    ? <ScheduleFields value={draft.schedule} stored={automation?.schedule} onChange={(schedule) => patch({ schedule })} timeZone={timeZone} />
    : <GithubFields draft={draft} onChange={patch} {...(forge.available ? {} : { disabledReason: forge.reason ?? 'no GitHub access' })} />
}

/** The task a run launches: the prompt with its placeholders and the engine pills. */
function TaskFields({ draft, patch }: {
  draft: AutomationDraft
  patch: (next: Partial<AutomationDraft>) => void
}) {
  const allowed = draft.kind === 'schedule'
    ? ['date', 'time', 'project', 'automation']
    : ['github.kind', 'github.number', 'github.title', 'github.url', 'github.author', 'github.assignees', 'github.labels', 'github.event']
  const unsupported = [...new Set([...draft.prompt.matchAll(/\{\{([^{}]+)\}\}/g)].map((match) => match[1]!))].filter((name) => !allowed.includes(name))
  return (
    <>
      <div className="grid gap-1.5">
        <Label htmlFor="automation-prompt">Prompt</Label>
        <Textarea
          id="automation-prompt"
          value={draft.prompt}
          onChange={(event) => patch({ prompt: event.target.value })}
          rows={3}
          className="[field-sizing:fixed] min-h-[88px] resize-none border-border bg-background"
          required
        />
        <p className="text-xs break-words text-muted-foreground">
          {draft.kind === 'schedule'
            ? <>Available: {'{{date}}'} {'{{time}}'} {'{{project}}'} {'{{automation}}'}. A run-context block is appended automatically.</>
            : <>Available: {'{{github.number}}'} {'{{github.title}}'} {'{{github.url}}'} {'{{github.labels}}'}. GitHub content is appended as untrusted context.</>}
        </p>
      </div>
      {unsupported.length ? <p role="alert" className="text-sm break-words text-destructive">{`Unavailable for this trigger: ${unsupported.map((name) => `{{${name}}}`).join(', ')}`}</p> : null}
      <EnginePills draft={draft} patch={patch} />
    </>
  )
}

/** One rail row in the embedded settings style: label and help on the left, the switch on the
 *  right. The row is a `<label>`, so a click on its text flips the switch. */
function ToggleRow({ label, help, checked, onChange }: {
  label: string
  help: string
  checked: boolean
  onChange: (checked: boolean) => void
}) {
  const id = useId()
  return (
    <label htmlFor={id} className="completion-control flex min-h-tap min-w-0 items-center justify-between gap-3 rounded-md text-sm">
      <span className="min-w-0 break-words">
        <span id={`${id}-label`}>{label}</span>
        <span id={`${id}-help`} className="completion-control-help">{help}</span>
      </span>
      <Switch id={id} className="completion-switch shrink-0" checked={checked}
        aria-labelledby={`${id}-label`} aria-describedby={`${id}-help`} onCheckedChange={onChange} />
    </label>
  )
}

function useTaskAccess(name: 'workers' | 'conversations') {
  const availability = useCapabilityAvailability(name)
  return availability === 'disabled' ? 'absent' : availability
}

/** The right rail's switches, as New Task's Execution settings card holds them: how a run goes,
 *  what happens after Done, what its agents may use, and whether the automation is on. */
function ExecutionFields({ draft, patch, saving, automation, workflowSpawnGrant }: {
  draft: AutomationDraft
  patch: (next: Partial<AutomationDraft>) => void
  saving: boolean
  automation?: AutomationDefinition | undefined
  workflowSpawnGrant?: ConfiguredSpawnGrant | undefined
}) {
  const workers = useTaskAccess('workers')
  const conversations = useTaskAccess('conversations')
  const isSchedule = draft.kind === 'schedule'
  const enableLabel = automation ? 'Enabled' : 'Enable after saving'
  const enableHelp = isSchedule && draft.schedule.type === 'once'
    ? 'It runs once at the time set under When, then moves to Archived with its task.'
    : isSchedule ? 'The first run is the next occurrence in Next 5 runs.' : historySentence(draft.filters.includeExisting)
  return (
    <>
      <p className="text-xs break-words text-muted-foreground">Each run is an ordinary task in its own worktree, queued behind the parallel cap.</p>
      {/* One gap-free stack, so every row sits between the same dividers. */}
      <div data-embedded="" className="grid min-w-0">
        <ToggleRow label="Autonomous" help="Runs without waiting for answers." checked={draft.autonomous} onChange={(autonomous) => patch({ autonomous })} />
        <CompletionControls embedded archiveWhenDone={draft.archiveWhenDone} autoMergePr={draft.autoMergePr} onChange={patch} disabled={saving} />
        <TaskAccessControls embedded allowWorkers={draft.allowWorkers} allowMessaging={draft.allowMessaging} onChange={patch} disabled={saving} workers={workers} conversations={conversations}>
          {workers === 'available' && workflowSpawnGrant ? (
            <p
              data-slot="workflow-delegation-summary"
              className="border-t border-border py-2.5 text-xs leading-relaxed text-muted-foreground"
            >
              Workflow delegation: <span className="font-medium text-foreground">{spawnGrantDraft.effectiveDepthSummary(workflowSpawnGrant)}</span>
            </p>
          ) : null}
        </TaskAccessControls>
        <ToggleRow label={enableLabel} help={enableHelp} checked={draft.enabled} onChange={(enabled) => patch({ enabled })} />
      </div>
      {automation ? <p className="text-xs break-words text-muted-foreground">These settings apply to future tasks. Existing tasks keep their settings.</p> : null}
    </>
  )
}

function useTaskAccessDefaults(workflowName: string | undefined): {
  allowWorkers: boolean
  allowMessaging: boolean
  workflowSpawnGrant?: ConfiguredSpawnGrant | undefined
} {
  const config = useConfig()
  const workflows = useWorkflows()
  const workflow = workflowName ? workflows.data?.workflows.find((item) => item.name === workflowName) : undefined
  return {
    ...resolveAccessDefaults({
      allowWorkers: workflow?.allowWorkers ?? config.data?.effectiveAllowWorkers,
      allowMessaging: workflow?.allowMessaging ?? config.data?.effectiveAllowMessaging,
    }),
    ...(workflow?.spawnGrant ? { workflowSpawnGrant: workflow.spawnGrant } : {}),
  }
}

function resolveEffectiveDraft(
  draft: AutomationDraft,
  automation: AutomationDefinition | undefined,
  touched: { allowWorkers?: boolean; allowMessaging?: boolean },
  defaults: TaskAccessDefaults,
): AutomationDraft {
  const fallback = resolveAccessDefaults(defaults)
  const keepWorkers = Boolean(touched.allowWorkers) || automation?.task.allowWorkers !== undefined
  const keepMessaging = Boolean(touched.allowMessaging) || automation?.task.allowMessaging !== undefined
  return {
    ...draft,
    allowWorkers: keepWorkers ? draft.allowWorkers : fallback.allowWorkers,
    allowMessaging: keepMessaging ? draft.allowMessaging : fallback.allowMessaging,
  }
}

function accessSelection(
  automation: AutomationDefinition | undefined,
  touched: { allowWorkers?: boolean; allowMessaging?: boolean },
): TaskAccessSelection {
  return {
    allowWorkers: Boolean(touched.allowWorkers) || automation?.task.allowWorkers !== undefined,
    allowMessaging: Boolean(touched.allowMessaging) || automation?.task.allowMessaging !== undefined,
  }
}

export function AutomationEditor({ automation, forge, timeZone, onSaved, onReload }: {
  automation?: AutomationDefinition
  forge: { available: boolean; reason?: string | undefined }
  timeZone: string
  onSaved: () => void
  onReload?: () => void
}) {
  const [draft, setDraft] = useState<AutomationDraft>(() => fromDefinition(automation))
  const [opened] = useState(draft)
  useUnsentDraft(JSON.stringify(draft) !== JSON.stringify(opened))
  const accessDefaults = useTaskAccessDefaults(draft.workflow)
  const [touchedAccess, setTouchedAccess] = useState<{ allowWorkers?: boolean; allowMessaging?: boolean }>({})
  const [revision, setRevision] = useState(automation?.revision)
  const [failure, setFailure] = useState<Failure>()
  const [saving, setSaving] = useState(false)
  const patch = (next: Partial<AutomationDraft>) => {
    if (next.allowWorkers !== undefined || next.allowMessaging !== undefined) {
      setTouchedAccess((current) => ({
        ...current,
        ...(next.allowWorkers !== undefined ? { allowWorkers: true } : {}),
        ...(next.allowMessaging !== undefined ? { allowMessaging: true } : {}),
      }))
    }
    setDraft((current) => ({ ...current, ...next }))
  }
  const effectiveDraft = resolveEffectiveDraft(draft, automation, touchedAccess, accessDefaults)
  const selectedAccess = accessSelection(automation, touchedAccess)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (saving) return
    // A field holding text it has not committed (an hour of "24") sets a custom validity; a
    // submit that skipped the browser's own check must not save the stale committed value.
    const form = event.currentTarget
    if (form instanceof HTMLFormElement && !form.checkValidity()) {
      form.reportValidity()
      return
    }
    setSaving(true)
    setFailure(undefined)
    let step: 'save' | 'enable' = 'save'
    try {
      if (automation && revision !== undefined) {
        // `enabled` rides the PUT unchanged: turning a paused automation ON is the enable route's
        // job, because only that route establishes the baseline (or arms the first run).
        const { automation: next } = await updateAutomation(
          automation.id,
          toUpdateBody({ ...effectiveDraft, enabled: automation.enabled }, revision, selectedAccess),
        )
        setRevision(next.revision)
        if (effectiveDraft.enabled !== automation.enabled) {
          step = 'enable'
          await setAutomationEnabled(automation.id, effectiveDraft.enabled)
        }
      } else {
        await createAutomation(toCreateBody(effectiveDraft, accessDefaults, selectedAccess))
      }
      onSaved()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      // Only the store's revision conflict means "edited elsewhere"; the other 409s (a kind switch,
      // automations switched off) say their own thing, and Reload could not fix them.
      if (step === 'save' && automation && cause instanceof ApiError && cause.status === 409 && /revision conflict/i.test(message)) {
        setFailure({ section: 'form', message: 'Edited elsewhere — reload to see the latest version', conflict: true })
      } else {
        setFailure({ section: step === 'enable' ? 'execution' : sectionOf(message), message })
      }
    } finally {
      setSaving(false)
    }
  }

  const formId = useId()
  const saveHintId = useId()
  const isSchedule = draft.kind === 'schedule'
  return (
    <FormPage
      route="automations"
      density={draft.name.trim() === '' && draft.prompt.trim() === '' ? 'sparse' : 'full'}
      header={automationEditorHeader({ automation, draft, formId, saveHintId, saving })}
    >
      {/* One column on a phone stacks the rail between the fields and the form's own end (its
          error and Delete); from md the rail spans both rows beside them. */}
      <form id={formId} className="automation-editor grid min-w-0 gap-3 md:gap-4 md:grid-cols-[minmax(0,1fr)_320px] md:grid-rows-[auto_1fr] md:items-start" onSubmit={submit}>
        <div className="grid min-w-0 gap-3 md:gap-3.5">
          <Section title="Name" hideLegend section="name" failure={failure}>
            <div className="grid gap-1.5">
              <Label htmlFor="automation-name" className="text-sm font-semibold text-foreground">Name</Label>
              <Input id="automation-name" className="border-border" value={draft.name} placeholder="Daily dependency audit" onChange={(event) => patch({ name: event.target.value })} required />
            </div>
          </Section>

          <Section title="When" section="when" failure={failure}>
            <TriggerFields draft={draft} patch={patch} forge={forge} automation={automation} />
            <KindFields draft={draft} patch={patch} forge={forge} timeZone={timeZone} automation={automation} />
          </Section>

          <Section title="What to run" section="run" failure={failure}>
            <TaskFields draft={draft} patch={patch} />
          </Section>
        </div>

        <aside className="grid min-w-0 max-w-full grid-cols-[minmax(0,1fr)] gap-3 md:gap-4 md:sticky md:top-4 md:col-start-2 md:row-span-2 md:row-start-1">
          <Section title="Execution settings" icon={<SlidersHorizontalIcon aria-hidden="true" className="size-[18px] shrink-0 text-accent-text" />} section="execution" failure={failure}>
            <ExecutionFields draft={effectiveDraft} patch={patch} saving={saving} automation={automation} workflowSpawnGrant={accessDefaults.workflowSpawnGrant} />
          </Section>
          {isSchedule
            ? <NextRunsPreview schedule={draft.schedule} timeZone={timeZone} />
            : (
              <section className="min-w-0 rounded-xl border border-card-edge bg-card shadow-card p-4 md:p-5">
                <h2 className="mb-2 text-base font-semibold">How it polls</h2>
                <p className="text-sm break-words text-muted-foreground">{pollSentence(draft)}</p>
              </section>
            )}
          <CopyAsCliCard draft={effectiveDraft} saveLabel={saveLabelOf(automation, effectiveDraft)} editing={automation !== undefined} accessDefaults={accessDefaults} accessSelection={selectedAccess} />
        </aside>

        {failure?.section === 'form' || automation ? (
          <div className="grid min-w-0 gap-3.5 md:col-start-1">
            {failure?.section === 'form' ? (
              <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
                <span className="break-words">{failure.message}</span>
                {failure.conflict && onReload ? <Button type="button" variant="outline" onClick={onReload}>Reload</Button> : null}
              </div>
            ) : null}
            {automation ? <DeleteAutomation automation={automation} onDeleted={onSaved} /> : null}
          </div>
        ) : null}
      </form>
    </FormPage>
  )
}

/** Delete behind an inline confirm; a failed delete keeps the editor open and says why. */
function DeleteAutomation({ automation, onDeleted }: { automation: AutomationDefinition; onDeleted: () => void }) {
  const [confirming, setConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const remove = async () => {
    if (deleting) return
    setDeleting(true)
    setError('')
    try {
      await deleteAutomation(automation.id)
      onDeleted()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setDeleting(false)
    }
  }
  return (
    <div className="grid justify-items-start gap-2 border-t pt-4">
      {confirming ? (
        <>
          <p className="text-sm break-words">{`Delete “${automation.name}”? It will stop running and cannot be restored.`}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="danger-ghost" data-action="automation-delete-confirm" disabled={deleting} onClick={() => void remove()}>Delete automation</Button>
            <Button type="button" variant="outline" disabled={deleting} onClick={() => { setConfirming(false); setError('') }}>Keep</Button>
          </div>
        </>
      ) : (
        <Button type="button" variant="outline" data-action="automation-delete" onClick={() => setConfirming(true)}>Delete</Button>
      )}
      {error ? <p role="alert" className="text-sm break-words text-destructive">{error}</p> : null}
    </div>
  )
}

/** The primary button's label; the Copy as CLI card names the same action. */
function saveLabelOf(automation: AutomationDefinition | undefined, draft: AutomationDraft): string {
  return automation ? 'Save changes' : draft.enabled ? 'Save and enable' : 'Save paused'
}

/** The cue under a disabled Save: which of the two required fields still need text. */
function saveHintOf(draft: AutomationDraft): string {
  const fields = [!draft.name.trim() && 'a name', !draft.prompt.trim() && 'a prompt'].filter(Boolean)
  return fields.length ? `Add ${fields.join(' and ')} to save.` : ''
}

function automationEditorHeader({
  automation,
  draft,
  formId,
  saveHintId,
  saving,
}: {
  automation: AutomationDefinition | undefined
  draft: AutomationDraft
  formId: string
  saveHintId: string
  saving: boolean
}) {
  // Like Start task on New task: nothing to save until the two required fields hold text.
  const missing = !draft.name.trim() ? 'Name' : !draft.prompt.trim() ? 'Prompt' : ''
  const saveHint = saveHintOf(draft)
  const saveLabel = saveLabelOf(automation, draft)
  return {
    title: automation ? 'Edit automation' : 'New automation',
    subtitle: 'Define when it runs and the ordinary task it launches.',
    hideSubtitleOnMobile: true,
    status: (
      <p id={saveHintId} data-slot="automation-save-hint" className="min-h-[1lh] text-xs text-muted-foreground">
        {saveHint}
      </p>
    ),
    secondaryActions: (
      <PageShellActionButton type="button" variant="outline" asChild>
        <Link to="/automations">Cancel</Link>
      </PageShellActionButton>
    ),
    primaryAction: (
      <PageShellActionButton
        type="submit"
        form={formId}
        variant="primary"
        disabled={saving || missing !== ''}
        title={missing ? `${missing} is required` : undefined}
        aria-describedby={saveHint ? saveHintId : undefined}
      >
        {saving ? 'Saving…' : saveLabel}
      </PageShellActionButton>
    ),
  }
}

/** Workflow / runner / model, from the composer's own sources. An unset runner or model means
 *  "whatever the project defaults to when the run starts", so the options start with that. */
function EnginePills({ draft, patch }: { draft: AutomationDraft; patch: (next: Partial<AutomationDraft>) => void }) {
  const workflows = useWorkflows()
  // A scheduled run sends no account: it runs on the project's selection (hearsay-tools/squawk#4116).
  const availability = useRunnerAvailability()
  const { runners: usable, signedOut } = availability.runnersOn((runner) => availability.repoAccount?.[runner])
  const config = useConfig()
  const registered = useRunners()
  // A stored default whose plugin did not load resolves to the runner the server runs instead. The
  // catalog waits for the runners list, so an unknown id is not sent to /models.
  const { runner: effectiveRunner, ready } = useResolvedRunner(draft.runner ?? config.data?.defaultRunner ?? 'claude')
  // The model list comes from the account the scheduled run uses: the project's selection.
  const catalog = useRunnerModels(effectiveRunner, ready, availability.repoAccount?.[effectiveRunner])
  const names = [...new Set([...(workflows.data?.workflows ?? []).map((workflow) => workflow.name), ...(draft.workflow ? [draft.workflow] : [])])]
  const runners = [...new Set([...usable, ...(draft.runner ? [draft.runner] : [])])]
  const models = modelsForRunner(effectiveRunner, registered.data, catalog.data, [draft.model])
  const modelLabel = models.find((model) => model.id === (draft.model ?? ''))?.label ?? draft.model ?? RUNNER_DEFAULT_LABEL
  const icon = (Icon: typeof CpuIcon) => <Icon aria-hidden="true" className="size-[18px] shrink-0 text-accent-text" />
  return (
    <PickerPillGroup>
      <div className="flex flex-wrap gap-2">
        <PickerPill
          slot="automation-workflow-pill"
          icon={icon(WorkflowIcon)}
          fieldLabel
          ariaLabel="Workflow"
          label={draft.workflow ?? 'inline steps'}
          value={draft.workflow ?? ''}
          disabled={draft.workflow === undefined}
          disabledHint="This automation carries its own steps."
          options={names.map((name) => ({ value: name, label: name }))}
          onPick={(workflow) => patch({ workflow })}
        />
        <PickerPill
          slot="automation-runner-pill"
          icon={icon(TerminalIcon)}
          fieldLabel
          ariaLabel="Runner"
          label={draft.runner ? runnerPickerLabel(registered.data, draft.runner) : 'default'}
          value={draft.runner ?? ''}
          disabled={!registered.data}
          options={[{ value: '', label: 'default', desc: 'The project’s default runner' }, ...runners.map((id) => ({ value: id, label: runnerPickerLabel(registered.data, id) }))]}
          // A runner that is not installed or not signed in stays visible as a link to its Settings card.
          footer={<UnavailableRunnerLinks uninstalled={availability.uninstalled} signedOut={signedOut.filter((id) => id !== draft.runner)} />}
          onPick={(runner) => {
            // A model id belongs to its runner, so picking another runner clears it.
            patch({ runner: runner ? (runner as Runner) : undefined, model: undefined })
          }}
        />
        <PickerPill
          slot="automation-model-pill"
          icon={icon(CpuIcon)}
          fieldLabel
          ariaLabel="Model"
          label={modelLabel}
          value={draft.model ?? ''}
          options={models.map((model) => ({ value: model.id, label: model.label, desc: model.desc }))}
          onPick={(model) => patch({ model: model || undefined })}
        />
      </div>
    </PickerPillGroup>
  )
}
