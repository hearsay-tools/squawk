import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import { SlidersHorizontalIcon } from '@/components/design-icons'
import type { CardField, SupervisorCard } from '@open-mercato/cezar-api-client'
import { emptyCardViewPropsSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { useUiState } from '@/api/queries'
import { Composer, type ComposerHandle } from '@/components/composer/composer'
import { PromptTemplateMenu } from '@/components/prompt-template-menu'
import { CardEngineField, CardFieldControl } from '@/components/supervisor-card-fields'
import { DisclosureSummary } from '@/components/ui/disclosure'
import { normalizePromptTemplates } from '@/lib/prompt-templates'
import { hasMissingRequiredField } from '@/lib/supervisor-cards'
import { CardDetailSheet } from './card-detail-sheet'
import { CardDockReadyContext } from './fields-view'
import type { CardViewDefinition, CardViewProps } from './types'

/**
 * The `task-launch` view of a `start_task` card (`.ai/specs/2026-12-09-supervisor-card-views.md`
 * §2): the New Task editor for the task text, the shared runner, model and effort pickers, and
 * one small **Execution settings** disclosure. The dock draws the header, **Dismiss** and the
 * submit button (`frame: 'dock'`). The view submits only the values the card's `fields` name, so
 * it adds no skill pick, **Plan first** or attachments. On a phone the editor sits in a bottom
 * sheet behind one preview row (`hearsay-tools/squawk#5197`).
 */

type TextField = Extract<CardField, { type: 'text' }>
type ToggleField = Extract<CardField, { type: 'toggle' }>
type EngineField = Extract<CardField, { type: 'engine' }>

const TASK_FIELD = 'task'
const TITLE_FIELD = 'title'
const WORKFLOW_FIELD = 'workflow'
const WORKTREE_FIELD = 'worktree'
const AUTONOMOUS_FIELD = 'autonomous'

function textField(fields: readonly CardField[], id: string): TextField | undefined {
  const field = fields.find((entry) => entry.id === id)
  return field?.type === 'text' ? field : undefined
}

function toggleField(fields: readonly CardField[], id: string): ToggleField | undefined {
  const field = fields.find((entry) => entry.id === id)
  return field?.type === 'toggle' ? field : undefined
}

function engineFields(fields: readonly CardField[]): EngineField[] {
  return fields.filter((field): field is EngineField => field.type === 'engine')
}

function textValue(values: Record<string, unknown>, id: string): string {
  const value = values[id]
  return typeof value === 'string' ? value : ''
}

/** What the folded disclosure says: the values a reader would otherwise have to open it to see. */
function settingsSummary(values: Record<string, unknown>): string {
  const workflow = textValue(values, WORKFLOW_FIELD).trim()
  return [
    workflow,
    values[WORKTREE_FIELD] === false ? 'no worktree' : undefined,
    values[AUTONOMOUS_FIELD] === true ? 'autonomous' : undefined,
  ].filter((part): part is string => Boolean(part)).join(' · ')
}

/** The task's name: the Title field when it holds text, else the card title without a leading `Start: `. */
export function taskLaunchName(card: Pick<SupervisorCard, 'title'>, values: Record<string, unknown>): string {
  const typed = textValue(values, TITLE_FIELD).trim()
  if (typed) return typed
  return card.title.replace(/^\s*Start:\s*/i, '').trim() || card.title.trim()
}

function ExecutionSettings({
  fields,
  values,
  disabled,
  projectId,
  onChange,
}: {
  fields: readonly CardField[]
  values: Record<string, unknown>
  disabled: boolean
  projectId: string | undefined
  onChange: (fieldId: string, next: unknown) => void
}) {
  const control = (field: CardField | undefined) => field ? (
    <div key={field.id} data-field-id={field.id} className="min-w-0">
      <CardFieldControl
        field={field}
        value={values[field.id]}
        disabled={disabled}
        projectId={projectId}
        onChange={(next) => onChange(field.id, next)}
      />
    </div>
  ) : null
  const title = textField(fields, TITLE_FIELD)
  const workflow = textField(fields, WORKFLOW_FIELD)
  const toggles = [toggleField(fields, WORKTREE_FIELD), toggleField(fields, AUTONOMOUS_FIELD)]
  if (!title && !workflow && toggles.every((toggle) => toggle === undefined)) return null
  const summary = settingsSummary(values)
  return (
    <details data-slot="execution-options" className="group rounded-lg border border-border bg-background">
      <DisclosureSummary className="min-h-9 gap-2 px-2.5 py-1 text-xs text-muted-foreground max-md:min-h-tap pointer-hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-link-foreground">
        <SlidersHorizontalIcon aria-hidden="true" className="size-4 shrink-0 text-accent-text" />
        <span className="font-medium text-foreground">Execution settings</span>
        {summary ? <span data-slot="execution-summary" className="min-w-0 flex-1 truncate">{summary}</span> : null}
      </DisclosureSummary>
      <div className="flex flex-col gap-2 border-t border-border px-2.5 py-2">
        {title || workflow ? (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {control(title)}
            {control(workflow)}
          </div>
        ) : null}
        <div data-slot="card-toggles" className="grid min-w-0 grid-cols-1 gap-x-4 divide-y divide-border sm:grid-cols-2 sm:divide-y-0">
          {toggles.map(control)}
        </div>
      </div>
    </details>
  )
}

function TaskLaunchOpen({
  card,
  fields,
  values,
  setValue,
  submit,
  busy,
  error,
  projectId,
  compact,
}: CardViewProps<Record<string, never>>) {
  const reportReady = useContext(CardDockReadyContext)
  const engines = engineFields(fields)
  const [engineReady, setEngineReady] = useState<Record<string, boolean>>({})
  const allReady = !engines.some((field) => engineReady[field.id] !== true)
  useEffect(() => {
    reportReady?.(allReady)
    return () => reportReady?.(true)
  }, [reportReady, allReady])

  // The templates are those of the card's project, which is not the active one in the Activity drawer.
  const uiState = useUiState(true, projectId)
  const templates = useMemo(
    () => normalizePromptTemplates(uiState.data?.promptTemplates),
    [uiState.data?.promptTemplates],
  )
  const composerRef = useRef<ComposerHandle>(null)

  // The submit shortcut in the editor follows the same gate as the dock's submit button.
  const canSubmit = !busy && allReady && !hasMissingRequiredField(fields, values)
  const canSubmitRef = useRef(canSubmit)
  canSubmitRef.current = canSubmit
  const submitFromEditor = async () => {
    if (canSubmitRef.current) await submit()
  }

  const task = textField(fields, TASK_FIELD)
  const editor = task ? (
    <Composer
      ref={composerRef}
      onSubmit={submitFromEditor}
      retainDraftUntilSuccess
      clearOnSuccess={false}
      compactFeedback
      allowAttachments={false}
      showSend={false}
      // The agent's prefilled text is the card's own; only an edit of it is input a reload would lose.
      draftPersisted={textValue(values, TASK_FIELD) === (task.defaultValue ?? '')}
      externalError={error}
      autocompleteSkills={false}
      value={textValue(values, TASK_FIELD)}
      onValueChange={(next) => setValue(TASK_FIELD, next)}
      disabled={busy}
      placeholder={task.placeholder ?? 'Describe the task to launch'}
      ariaLabel={task.label}
      footerStart={
        <PromptTemplateMenu
          label="Template"
          templates={templates}
          disabled={busy}
          onInsert={(text) => composerRef.current?.insertAtCaret(text)}
        />
      }
    />
  ) : null

  return (
    <div data-slot="task-launch" className="flex min-w-0 flex-col gap-2">
      {task && editor ? (
        compact ? (
          <CardDetailSheet
            sheetTitle={taskLaunchName(card, values)}
            label={task.label}
            value={textValue(values, TASK_FIELD)}
            placeholder={task.placeholder}
            missing={task.required === true && textValue(values, TASK_FIELD).trim().length === 0}
            disabled={busy}
          >
            {editor}
          </CardDetailSheet>
        ) : editor
      ) : null}
      {engines.map((field) => (
        <div key={field.id} data-field-id={field.id} className="min-w-0">
          <CardEngineField
            field={field}
            value={values[field.id]}
            disabled={busy}
            projectId={projectId}
            draftKey={`${card.id}:${field.id}`}
            onChange={(next) => setValue(field.id, next)}
            onReadyChange={(ready) =>
              setEngineReady((prev) => (prev[field.id] === ready ? prev : { ...prev, [field.id]: ready }))
            }
          />
        </div>
      ))}
      <ExecutionSettings
        fields={fields}
        values={values}
        disabled={busy}
        projectId={projectId}
        onChange={setValue}
      />
    </div>
  )
}

export const taskLaunchView: CardViewDefinition<Record<string, never>> = {
  id: 'task-launch',
  propsSchema: emptyCardViewPropsSchema,
  frame: 'dock',
  cardName: taskLaunchName,
  Open: TaskLaunchOpen,
}
