import type { RunnerSkill } from '@open-mercato/cezar-api-client/contract/runner-skills'
import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { useDraggable } from '@dnd-kit/core'
import type { WorkflowDef, WorkflowStepDef } from '@open-mercato/cezar-api-client'
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  FileCodeIcon,
  GripVerticalIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SparklesIcon,
  Trash2Icon,
  TriangleAlertIcon,
  UploadIcon,
  WandSparklesIcon,
  XIcon,
} from '@/components/design-icons'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { OptionSelect } from '@/components/option-select'
import { PageShellActionButton } from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { isProjectSkill, searchSkills } from '@/lib/skills'
import { cn } from '@/lib/utils'
import { WB_MAX_STEPS, type RetryLink, type StepRetry } from '@/lib/workflow-builder'

/**
 * The workflow builder's presentational sections and step-card helpers. Each section renders
 * exactly what it rendered inline in the builder route: same elements, classes, strings and
 * handlers, reached through props. The dnd-kit wiring, mutations and state stay in the route.
 */

export type Draft = {
  name: string
  description: string
  steps: WorkflowStepDef[]
}

export type DragItem = { type: 'palette'; skill: string } | { type: 'step'; step: WorkflowStepDef }

/** The header's workflow switcher: loads a saved workflow onto the canvas. */
export function WbWorkflowSwitcher({
  workflows,
  trimmedName,
  onLoadWorkflow,
}: {
  workflows: WorkflowDef[]
  trimmedName: string
  onLoadWorkflow: (workflow: WorkflowDef) => void
}) {
  return (
    <OptionSelect
      id="workflow-load"
      data-slot="wb-load-picker"
      // The page shell sizes every header action alike: 36px, 44px on phones and touch.
      data-page-shell-action=""
      aria-label="Workflow"
      value={workflows.some((w) => w.name === trimmedName) ? trimmedName : ''}
      placeholder="Choose a workflow"
      onValueChange={(next) => {
        const workflow = workflows.find((w) => w.name === next)
        if (workflow) onLoadWorkflow(workflow)
      }}
      options={workflows.map((workflow) => ({ value: workflow.name, label: workflow.name }))}
      className="w-56 max-w-full min-w-0 border-border bg-card font-medium text-foreground max-md:w-full"
    />
  )
}

/** The name and description lines below the header: the canvas's editable metadata. */
export function WbDetails({
  draft,
  trimmedName,
  nameRef,
  onDraft,
  renamedFrom,
}: {
  draft: Draft
  trimmedName: string
  nameRef: RefObject<HTMLInputElement | null>
  onDraft: (draft: Draft) => void
  /** The loaded workflow's name while the name field holds another one: Save then makes a new
   *  workflow, and the loaded one stays (hearsay-tools/squawk#4381). */
  renamedFrom?: string | undefined
}) {
  return (
    // Two lines, each a label and its field: Name, then Description across the full width.
    // The canvas reports its own unsaved edits, so a saved name or description holds no reload.
    <section data-slot="wb-details" data-reports-dirty="" className="flex min-w-0 flex-col gap-3">
      <div data-slot="wb-details-line" className="grid min-w-0 gap-1.5 @xl:grid-cols-[96px_minmax(0,1fr)] @xl:items-center @xl:gap-x-3">
        <label htmlFor="workflow-name" className="text-xs font-medium text-foreground">
          Name
        </label>
        <Input
          id="workflow-name"
          ref={nameRef}
          data-slot="wb-name"
          aria-label="Workflow name"
          spellCheck={false}
          value={draft.name}
          aria-describedby={renamedFrom === undefined ? undefined : 'workflow-rename-note'}
          onChange={(event) => onDraft({ ...draft, name: event.target.value })}
          className="h-10 bg-card text-sm max-md:h-11 @xl:max-w-sm"
        />
        <p id="workflow-rename-note" aria-live="polite" className="text-xs text-muted-foreground empty:hidden @xl:col-start-2">
          {renamedFrom === undefined ? null : (
            <span data-slot="wb-rename-note">
              Saving creates a new workflow “{trimmedName}”. “{renamedFrom}” stays as it is.
            </span>
          )}
        </p>
      </div>
      <div data-slot="wb-details-line" className="grid min-w-0 gap-1.5 @xl:grid-cols-[96px_minmax(0,1fr)] @xl:items-center @xl:gap-x-3">
        <label htmlFor="workflow-description" className="text-xs font-medium text-foreground">
          Description
        </label>
        <Textarea
          id="workflow-description"
          data-slot="wb-description"
          aria-label="Description"
          rows={1}
          placeholder="What this workflow does"
          value={draft.description}
          onChange={(event) => onDraft({ ...draft, description: event.target.value })}
          className="min-h-10 w-full bg-card px-3 py-2 text-sm max-md:min-h-11"
        />
      </div>
    </section>
  )
}

/** Import / Export / Auto-build / Delete: the file actions in the page header. */
export function WbHeaderActions({
  savedFile,
  autoOpen,
  onImportToggle,
  onExport,
  onAutoToggle,
  onDeleteRequest,
}: {
  savedFile: WorkflowDef | undefined
  autoOpen: boolean
  onImportToggle: () => void
  onExport: () => void
  onAutoToggle: () => void
  onDeleteRequest: () => void
}) {
  return (
    <div data-slot="wb-actions" className="contents">
      <PageShellActionButton type="button" variant="outline" data-slot="wb-import" onClick={onImportToggle}>
        <UploadIcon aria-hidden="true" className="size-4" />
        Import
      </PageShellActionButton>
      <PageShellActionButton
        type="button"
        variant="outline"
        data-slot="wb-export"
        title="Download workflow.yaml"
        onClick={onExport}
      >
        <DownloadIcon aria-hidden="true" className="size-4" />
        Export
      </PageShellActionButton>
      <PageShellActionButton
        type="button"
        variant="outline"
        data-slot="wb-auto"
        aria-expanded={autoOpen}
        aria-describedby="wb-auto-hint"
        title="Auto-build: describe the chain in words and an agent drafts its steps for you to review"
        onClick={onAutoToggle}
      >
        <WandSparklesIcon aria-hidden="true" className="size-4" />
        Auto-build
      </PageShellActionButton>
      <span id="wb-auto-hint" className="sr-only">Describe the chain in words and an agent drafts its steps for you to review.</span>
      {savedFile ? (
        <PageShellActionButton
          type="button"
          variant="outline"
          data-slot="wb-delete"
          className="text-danger hover:text-danger"
          title="Delete the saved workflow file"
          onClick={onDeleteRequest}
        >
          <Trash2Icon aria-hidden="true" className="size-4" />
          Delete
        </PageShellActionButton>
      ) : null}
    </div>
  )
}

/** The auto chain creator's prompt panel (open-mercato/cezar#414). */
export function WbAutoPanel({
  text,
  onTextChange,
  pending,
  onRun,
  onCancel,
}: {
  text: string
  onTextChange: (text: string) => void
  pending: boolean
  onRun: () => void
  onCancel: () => void
}) {
  return (
    <div
      data-slot="wb-auto-panel"
      className="rounded-xl border border-border bg-card p-5 [&_button]:min-h-11"
    >
      <h2 className="text-lg font-normal">Build a chain from a prompt</h2>
      <p className="mt-4 text-[13px] leading-relaxed text-muted-foreground">
        Describe the outcome. An agent proposes a title and ordered skill/check steps. Review the result, edit it, then Save.
      </p>
      <Textarea
        data-slot="wb-auto-text"
        aria-label="Describe the chain to build"
        rows={3}
        autoFocus
        placeholder="e.g. Fix the bug, run the tests, then review the diff for regressions."
        value={text}
        onChange={(event) => onTextChange(event.target.value)}
        onKeyDown={(event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault()
            onRun()
          }
        }}
        className="mt-4 min-h-[108px] bg-background p-4 text-sm"
      />
      <div className="mt-3 flex items-center gap-1.5">
        <Button
          type="button"
          variant="primary"
          size="sm"
          data-slot="wb-auto-run"
          disabled={pending || text.trim() === ''}
          onClick={onRun}
        >
          <WandSparklesIcon aria-hidden="true" className="size-3" />
          {pending ? 'Building…' : 'Build chain'}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-slot="wb-auto-cancel"
          onClick={onCancel}
        >
          <XIcon aria-hidden="true" className="size-4" />
          Cancel
        </Button>
      </div>
      <p className="mt-4 text-xs text-muted-foreground">
        Creates an editable draft. Review the generated name and steps before saving.
      </p>
    </div>
  )
}

/** The YAML import dialog: paste → `POST /api/workflows/parse` → the canvas. */
export function WbImportDialog({
  open,
  onOpenChange,
  text,
  onTextChange,
  error,
  pending,
  onRun,
  onCancel,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  text: string
  onTextChange: (text: string) => void
  error: string
  pending: boolean
  onRun: () => void
  onCancel: () => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false}
        data-slot="wb-import-panel"
        className="max-md:translate-x-0 max-md:translate-y-0 sm:max-w-[660px] rounded-xl border border-border bg-card p-5 [&_button]:min-h-11"
      >
        <DialogTitle className="text-xl font-normal">Import workflow YAML</DialogTitle>
        <DialogDescription className="sr-only">Paste a portable workflow definition to import.</DialogDescription>
        <Textarea
          data-slot="wb-import-text"
          aria-label="Workflow YAML to import"
          rows={4}
          spellCheck={false}
          placeholder={'name: my-flow\nskills:\n  - test-conventions\n  - commit-style'}
          value={text}
          onChange={(event) => onTextChange(event.target.value)}
          className="mt-4 min-h-[124px] bg-background p-4 font-mono text-[13px] leading-relaxed"
        />
        <p className="mt-4 text-[13px] text-muted-foreground">Paste a portable workflow definition. Imported steps appear in execution order.</p>
        {error !== '' ? (
          <p data-slot="wb-import-error" role="alert" className="mt-2 text-xs text-danger">
            {error}
          </p>
        ) : null}
        <div className="mt-3 flex items-center gap-1.5">
          <Button
            type="button"
            variant="primary"
            size="sm"
            data-slot="wb-import-run"
            disabled={pending}
            onClick={onRun}
          >
            Import
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-slot="wb-import-cancel"
            onClick={onCancel}
          >
            Cancel
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** The skill palette + the disclosed `workflow.yaml` preview. */
export function WbAside({
  paletteSkills,
  query,
  onQueryChange,
  error,
  inFlow,
  onAdd,
  yaml,
}: {
  paletteSkills: RunnerSkill[]
  query: string
  onQueryChange: (query: string) => void
  error: string | null
  inFlow: ReadonlySet<string>
  onAdd: (skill: string) => void
  yaml: string
}) {
  return (
    <aside data-slot="wb-aside" className="min-w-0 rounded-xl border border-border bg-card p-5">
      <h2 className="text-[16px] font-semibold">Available skills</h2>
      <div className="sw-search relative mt-4"><SearchIcon aria-hidden="true" className="pointer-events-none absolute left-3 top-3.5 size-4 text-muted-foreground" />
      <Input
        data-slot="wb-filter"
        placeholder="Find a skill…"
        aria-label="Filter skills"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        className="h-11 pl-9 text-xs"
      />
      </div>
      <Palette
        skills={paletteSkills}
        query={query}
        error={error}
        inFlow={inFlow}
        onAdd={onAdd}
      />

      <h3 className="mt-5 text-sm font-semibold">workflow.yaml</h3>
      <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
        Export the workflow to use this chain in another project.
      </p>
      <details className="mt-4 min-w-0">
        <summary
          data-slot="wb-yaml-toggle"
          className="inline-flex min-h-[44px] cursor-pointer items-center rounded-lg border border-border px-3 text-xs font-medium focus-visible:outline-2 focus-visible:outline-ring"
        >
          <FileCodeIcon aria-hidden="true" className="mr-2 size-4" />
          View YAML
        </summary>
        <div className="mt-3 flex justify-end">
          <CopyYamlButton yaml={yaml} />
        </div>
        <pre
          data-slot="wb-yaml"
          className="mt-2 max-h-96 overflow-auto rounded-lg border border-border bg-background p-3 font-mono text-xs leading-relaxed whitespace-pre text-muted-foreground"
        >
          {yaml}
        </pre>
      </details>
    </aside>
  )
}

/** What the pointer carries mid-drag: a copy of the pill/card, per dnd-kit. */
export function WbDragPreview({
  dragging,
  steps,
  skills,
}: {
  dragging: DragItem | null
  steps: WorkflowStepDef[]
  skills: readonly RunnerSkill[]
}) {
  if (dragging?.type === 'palette') {
    return (
      <div className="flex items-center gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 font-mono text-[13px] font-medium shadow-md">
        <SparklesIcon aria-hidden="true" className="size-3.5 text-link-foreground" />
        {dragging.skill}
      </div>
    )
  }
  if (dragging?.type === 'step') {
    return (
      <StepCardBody
        step={dragging.step}
        index={steps.findIndex((s) => s.id === dragging.step.id)}
        skills={skills}
        overlay
      />
    )
  }
  return null
}

/** The Add step picker dialog: filter → radio list → append to the canvas. */
export function WbAddStepDialog({
  open,
  onOpenChange,
  query,
  onQueryChange,
  matches,
  skillsCount,
  error,
  selectedSkill,
  onSelectSkill,
  stepsCount,
  onCloseAutoFocus,
  onCancel,
  onAdd,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  query: string
  onQueryChange: (query: string) => void
  matches: RunnerSkill[]
  skillsCount: number
  error: string | null
  selectedSkill: string | null
  onSelectSkill: (skill: string | null) => void
  stepsCount: number
  onCloseAutoFocus: (event: Event) => void
  onCancel: () => void
  onAdd: (skill: string) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-slot="wb-add-dialog" onCloseAutoFocus={onCloseAutoFocus} className="max-h-[85dvh] overflow-y-auto sm:max-w-[660px] [&_button]:min-h-11">
        <DialogHeader>
          <DialogTitle className="text-xl font-normal">Add step</DialogTitle>
          <DialogDescription className="sr-only">Choose a skill to append to this workflow.</DialogDescription>
        </DialogHeader>
        <Input aria-label="Filter skills" placeholder="Filter skills…" value={query} onChange={(event) => onQueryChange(event.target.value)} />
        {error !== null ? <p role="alert" className="text-sm text-danger">Could not load skills: {error}</p> : (
          <div role="radiogroup" aria-label="Available skills" className="grid max-h-80 gap-2 overflow-y-auto">
            {matches.map((skill) => (
              <label key={JSON.stringify([skill.id, skill.path])} className="flex cursor-pointer items-start gap-3 rounded-lg py-2 has-[:checked]:bg-accent-strong/10 has-[:focus-visible]:outline-2">
                <input type="radio" name="workflow-add-skill" className="sr-only" value={skill.id} checked={selectedSkill === skill.id} onChange={() => onSelectSkill(skill.id)} />
                <span className="min-w-0 break-words text-sm"><span className="block">{skill.name}</span><span className="mt-2 block text-xs text-muted-foreground">{skill.description}</span>{skill.path ? <span className="block break-all text-xs">{skill.path}</span> : null}</span>
              </label>
            ))}
            {matches.length === 0 ? <p className="text-sm text-muted-foreground">{skillsCount === 0 ? 'No skills available in this project.' : 'No matching skills.'}</p> : null}
          </div>
        )}
        {query.trim() && !matches.some((skill) => skill.id === query.trim()) ? <Button onClick={() => onSelectSkill(query.trim())}>Use skill id “{query.trim()}” (unchecked)</Button> : null}
        <div className="flex flex-wrap gap-3">
          <Button variant="outline" onClick={onCancel}>Cancel</Button>
          <Button variant="primary" disabled={!selectedSkill || stepsCount >= WB_MAX_STEPS} onClick={() => { if (selectedSkill) onAdd(selectedSkill) }}>Add selected skill</Button>
        </div>
        <p className="text-xs text-muted-foreground">Append the selected skill, then reorder it in the existing canvas.</p>
        {stepsCount >= WB_MAX_STEPS ? <p role="status" className="text-sm text-muted-foreground">A workflow can contain up to {WB_MAX_STEPS} steps. Remove a step before adding another.</p> : null}
      </DialogContent>
    </Dialog>
  )
}

/** Save-over (409 `exists`) and delete confirms — legacy `confirm()`, as dialogs. */
export function WbConfirmDialogs({
  trimmedName,
  savedFile,
  overwriteOpen,
  onOverwriteDismiss,
  deleteOpen,
  onDeleteDismiss,
  onOverwrite,
  onDelete,
}: {
  trimmedName: string
  savedFile: WorkflowDef | undefined
  overwriteOpen: boolean
  onOverwriteDismiss: () => void
  deleteOpen: boolean
  onDeleteDismiss: () => void
  onOverwrite: () => void
  onDelete: () => void
}) {
  return (
    <>
      <AlertDialog open={overwriteOpen} onOpenChange={(open) => !open && onOverwriteDismiss()}>
        <AlertDialogContent data-slot="wb-overwrite-dialog" className="sw-workflow-confirm sm:max-w-[660px]">
          <AlertDialogHeader>
            <AlertDialogTitle>&ldquo;{trimmedName}&rdquo; already exists</AlertDialogTitle>
            <AlertDialogDescription>
              Saving overwrites the existing workflow file. There is no undo.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep the file</AlertDialogCancel>
            <AlertDialogAction data-slot="wb-overwrite-confirm" className="bg-danger text-danger-foreground" onClick={onOverwrite}>
              Overwrite
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={deleteOpen} onOpenChange={(open) => !open && onDeleteDismiss()}>
        <AlertDialogContent data-slot="wb-delete-dialog" className="sw-workflow-confirm sm:max-w-[660px]">
          <AlertDialogHeader>
            <AlertDialogTitle>Delete workflow &ldquo;{trimmedName}&rdquo;?</AlertDialogTitle>
            <AlertDialogDescription>
              Removes {savedFile?.path?.split('/').pop() ?? 'the saved file'} from{' '}
              <span className="font-mono">.ai/cezar/workflows/</span>. There is no undo.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep the file</AlertDialogCancel>
            <AlertDialogAction
              data-slot="wb-delete-confirm"
              className="bg-danger text-danger-foreground hover:brightness-[0.96]"
              onClick={onDelete}
            >
              Delete workflow
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

/** `name ?? skill ?? id` — the card title, the legacy fallback chain. */
function stepTitle(step: WorkflowStepDef): string {
  return step.name ?? step.skill ?? step.id
}

/** The bound skill id, shown under a skill step's title whenever the name hides it. */
function stepSkillId(step: WorkflowStepDef): string | undefined {
  return step.skill && step.name && step.name !== step.skill ? step.skill : undefined
}

/** The prompt the step really runs: the plain `{{task}}` placeholder is not worth showing. */
function stepSpecificPrompt(step: WorkflowStepDef): string | undefined {
  return step.prompt?.trim() === '{{task}}' ? undefined : step.prompt?.trim()
}

/** The `$ command` summary. The retry loop shows as its own cue, not in this text. */
function stepCommandSummary(step: WorkflowStepDef): string {
  return `$ ${step.command}`
}

/** A skill step's summary: its specific prompt, else the skill catalog's description. */
function stepSkillSummary(step: WorkflowStepDef, known: RunnerSkill | undefined): string {
  return (
    stepSpecificPrompt(step) ||
    known?.description ||
    'Not listed by this runner and account. Step open will check the skill id.'
  )
}

/** The card's summary line: the command, the skill description, or the raw prompt. */
function stepDescription(step: WorkflowStepDef, known: RunnerSkill | undefined): string {
  if (step.command) return stepCommandSummary(step)
  if (step.skill) return stepSkillSummary(step, known)
  return step.prompt ?? ''
}

/** The `unknown` badge for a skill step whose skill the catalog does not know. */
function stepBadge(step: WorkflowStepDef, known: RunnerSkill | undefined): 'unknown' | null {
  return step.skill && !known ? 'unknown' : null
}

/** The one-word kind line under the summary. */
function stepKindLabel(step: WorkflowStepDef): string {
  if (step.command) return 'Command step'
  return step.skill ? 'Skill step' : 'Prompt step'
}

/** A step number as the cards show it: `02`. */
function stepNumber(index: number): string {
  return String(index + 1).padStart(2, '0')
}

/** The loop cue on a step with `onFail`: where it retries from, or why the link is broken. */
function StepRetryCue({ link }: { link: RetryLink }) {
  const broken = link.kind !== 'ok'
  return (
    <p
      data-slot="wb-step-retry"
      data-state={link.kind}
      className={cn(
        'mt-2 inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium [overflow-wrap:anywhere]',
        broken ? 'border-danger/40 text-danger' : 'border-accent-strong/40 bg-accent-strong/10 text-link-foreground',
      )}
    >
      {broken ? (
        <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
      ) : (
        <RefreshCwIcon aria-hidden="true" className="size-3.5 shrink-0" />
      )}
      {link.kind === 'ok'
        ? `Retry from ${stepNumber(link.targetIndex)} · up to ×${link.max}`
        : link.kind === 'missing'
          ? `Retry target “${link.target}” is missing`
          : `Retry target “${link.target}” must come before this step`}
    </p>
  )
}

/** The marker on a step that one or more later steps retry from. */
function StepRetryTarget({ sources }: { sources: readonly number[] }) {
  return (
    <p
      data-slot="wb-step-retry-target"
      className="mt-2 inline-flex max-w-full items-center gap-1.5 rounded-full border border-dashed border-accent-strong/40 px-2.5 py-1 text-xs text-link-foreground"
    >
      <RefreshCwIcon aria-hidden="true" className="size-3.5 shrink-0 -scale-x-100" />
      Retry target of {sources.map(stepNumber).join(', ')}
    </p>
  )
}

/** The card's heading row: the drag grip, the title, the unknown badge, the actions menu. */
function StepCardHeading({
  index,
  title,
  badge,
  onRemove,
  gripProps,
}: {
  index: number
  title: string
  badge: 'unknown' | null
  onRemove?: (() => void) | undefined
  gripProps?: Record<string, unknown> | undefined
}) {
  return (
    <div data-slot="wb-step-heading" className="flex min-w-0 items-center gap-2.5">
      <button
        type="button"
        data-slot="wb-step-grip"
        aria-label={`Reorder step ${index + 1}: ${title}`}
        className="group/grip inline-flex h-[26px] shrink-0 cursor-grab items-center justify-center gap-0.5 rounded-md text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 active:cursor-grabbing"
        {...gripProps}
      >
        {/* The handle says the card moves before anyone tries to drag it. */}
        <GripVerticalIcon aria-hidden="true" className="size-4 opacity-70 transition-opacity group-hover/grip:opacity-100" />
        <span className="rounded bg-accent-strong/10 px-2 py-1 font-mono text-[12px] text-link-foreground">{stepNumber(index)}</span>
      </button>
      <div className="min-w-0 flex-1 break-words text-sm font-medium [overflow-wrap:anywhere]">{title}</div>
      {badge ? (
        <span
          data-slot="wb-step-badge"
          className={cn(
            'shrink-0 rounded-full border px-2 py-px font-mono text-xs',
            badge === 'unknown' && 'border-danger/35 text-danger',
          )}
        >
          {badge}
        </span>
      ) : null}
      {onRemove ? (
        <Button
          data-slot="wb-step-remove"
          variant="ghost"
          size="sm"
          className="shrink-0"
          aria-label={`Remove step ${index + 1}: ${title}`}
          onClick={onRemove}
        >
          <Trash2Icon aria-hidden="true" /> Remove
        </Button>
      ) : null}
    </div>
  )
}

/** Move up/down for narrow screens — the no-drag reorder path. */
function StepMoveButtons({
  index,
  onMoveUp,
  onMoveDown,
}: {
  index: number
  onMoveUp?: (() => void) | undefined
  onMoveDown?: (() => void) | undefined
}) {
  return (
    <div className="mt-3 flex flex-wrap gap-2 @min-[900px]:hidden">
      <Button
        variant="outline"
        size="sm"
        className="min-h-11"
        aria-label={`Move step ${index + 1} up`}
        disabled={!onMoveUp}
        onClick={onMoveUp}
      >
        <ArrowUpIcon aria-hidden="true" className="size-4" />
        Move up
      </Button>
      <Button
        variant="outline"
        size="sm"
        className="min-h-11"
        aria-label={`Move step ${index + 1} down`}
        disabled={!onMoveDown}
        onClick={onMoveDown}
      >
        <ArrowDownIcon aria-hidden="true" className="size-4" />
        Move down
      </Button>
    </div>
  )
}

/**
 * The card itself, shared with the DragOverlay (which renders it detached — no sortable hooks).
 * `gripProps` carries dnd-kit's `attributes` (role, tabIndex, aria) onto the grip button so the
 * keyboard path lifts from a real focusable control.
 */
export function StepCardBody({
  step,
  index,
  skills,
  onRemove,
  gripProps,
  onMoveUp,
  onMoveDown,
  retry,
  overlay = false,
}: {
  step: WorkflowStepDef
  index: number
  skills: readonly RunnerSkill[]
  onRemove?: (() => void) | undefined
  onMoveUp?: (() => void) | undefined
  onMoveDown?: (() => void) | undefined
  gripProps?: Record<string, unknown>
  /** This step's retry link and the steps that retry from it (`retryLinks`). */
  retry?: StepRetry | undefined
  overlay?: boolean
}) {
  const known = skills.find((skill) => skill.id === step.skill)
  const title = stepTitle(step)
  const description = stepDescription(step, known)
  const badge = stepBadge(step, known)

  return (
    <div
      data-slot="wb-step"
      data-id={step.id}
      data-index={index}
      className={cn(
        // `bg-card-2` + a slightly stronger border: a white-on-white card with a `#ebebeb`
        // border all but vanished on the light page (the workflows low-contrast finding).
        'rounded-lg border border-border bg-background p-4',
        overlay && 'shadow-md',
      )}
    >
      <StepCardHeading index={index} title={title} badge={badge} onRemove={onRemove} gripProps={gripProps} />
      {description ? (
        <div
          data-slot="wb-step-summary"
          className="mt-1.5 break-words text-xs leading-relaxed text-muted-foreground"
        >
          {description}
        </div>
      ) : null}
      <p data-slot="wb-step-kind" className="mt-1.5 text-xs text-link-foreground">
        {stepKindLabel(step)}
      </p>
      {stepSkillId(step) ? (
        <p data-slot="wb-step-skill" className="mt-1 font-mono text-xs text-muted-foreground">
          {stepSkillId(step)}
        </p>
      ) : null}
      {retry?.link || retry?.sources.length ? (
        <div className="flex flex-wrap gap-2">
          {retry.link ? <StepRetryCue link={retry.link} /> : null}
          {retry.sources.length > 0 ? <StepRetryTarget sources={retry.sources} /> : null}
        </div>
      ) : null}
      {!overlay ? (
        <StepMoveButtons index={index} onMoveUp={onMoveUp} onMoveDown={onMoveDown} />
      ) : null}
    </div>
  )
}

function Palette({
  skills,
  query,
  error,
  inFlow,
  onAdd,
}: {
  skills: readonly RunnerSkill[]
  query: string
  error: string | null
  inFlow: ReadonlySet<string>
  onAdd: (skill: string) => void
}) {
  if (error !== null) {
    return (
      <p data-slot="wb-palette" className="mt-2.5 text-xs text-danger">
        Could not load skills: {error}
      </p>
    )
  }
  const shown = searchSkills(skills, query)
  return (
    <div data-slot="wb-palette" className="mt-2.5 flex flex-col gap-1">
      {shown.length > 0 ? (
        shown.map((skill) => (
          <PaletteSkill key={JSON.stringify([skill.id, skill.path])} skill={skill} inFlow={inFlow.has(skill.id)} onAdd={onAdd} />
        ))
      ) : (
        <p className="py-1 text-xs leading-relaxed text-soft-foreground">
          {skills.length > 0 ? 'No skills match.' : 'This runner reports no skills.'}
        </p>
      )}
    </div>
  )
}

/** A palette pill: a dnd-kit drag source that COPIES into the flow, plus an explicit add
 *  button — the same insert without a pointer (and what tests exercise deterministically). */
function PaletteSkill({
  skill,
  inFlow,
  onAdd,
}: {
  skill: RunnerSkill
  inFlow: boolean
  onAdd: (skill: string) => void
}) {
  const { listeners, setNodeRef, isDragging } = useDraggable({
    id: `palette:${JSON.stringify([skill.id, skill.path])}`,
    data: { type: 'palette', skill: skill.id } satisfies DragItem,
  })
  return (
    <div
      ref={setNodeRef}
      data-slot="wb-skill"
      data-skill={skill.id}
      data-in-flow={inFlow || undefined}
      title={skill.description ?? ''}
      className={cn(
        'flex min-h-11 cursor-grab items-center gap-2 rounded-md py-1 transition-colors hover:bg-muted',
        isDragging && 'opacity-40',
      )}
      {...listeners}
    >
      <span
        className={cn(
          'min-w-0 flex-1 break-words text-xs',
          isProjectSkill(skill) ? 'font-semibold text-foreground' : 'font-medium text-muted-foreground',
        )}
      >
        {skill.name}
        {skill.path ? <span className="block break-all text-xs text-soft-foreground">{skill.path}</span> : null}
      </span>
      <button
        type="button"
        data-slot="wb-skill-add"
        aria-label={`Add ${skill.name} to the flow`}
        title="Add to the flow"
        onClick={() => onAdd(skill.id)}
        className="inline-flex size-11 shrink-0 items-center justify-center rounded-md text-link-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <PlusIcon aria-hidden="true" className="size-3.5" />
      </button>
    </div>
  )
}

/** Copy flips to "✓ Copied" for a beat — the legacy `wbCopy` affordance. */
function CopyYamlButton({ yaml }: { yaml: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => {
      return () => {
        if (timer.current !== null) clearTimeout(timer.current)
      }
    },
    [],
  )
  return (
    <button
      type="button"
      data-slot="wb-copy"
      title="Copy the YAML"
      onClick={() => {
        void navigator.clipboard?.writeText(yaml).catch(() => {})
        setCopied(true)
        if (timer.current !== null) clearTimeout(timer.current)
        timer.current = setTimeout(() => setCopied(false), 1600)
      }}
      className="flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
    >
      {copied ? (
        <>
          <CheckIcon aria-hidden="true" className="size-3 text-success" />
          Copied
        </>
      ) : (
        <>
          <CopyIcon aria-hidden="true" className="size-3" />
          Copy
        </>
      )}
    </button>
  )
}
