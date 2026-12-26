import type { RunnerSkill } from '@open-mercato/cezar-api-client/contract/runner-skills'
import { useId } from 'react'
import {
  CheckIcon,
  MessagesSquareIcon,
  NotebookPenIcon,
  SparklesIcon,
  TerminalIcon,
} from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'
import { WB_MAX_STEPS } from '@/lib/workflow-builder'
import type { TextStepKind } from '@/lib/workflow-builder'

/**
 * Authoring Skill, Prompt and Command steps (hearsay-tools/squawk#4451): the Add step dialog and
 * the inline text editor on Prompt and Command cards. State stays in the builder route.
 */

export type AddStepKind = 'skill' | TextStepKind

const KINDS = [
  { value: 'skill', label: 'Skill', icon: SparklesIcon },
  { value: 'prompt', label: 'Prompt', icon: MessagesSquareIcon },
  { value: 'command', label: 'Command', icon: TerminalIcon },
] as const

/** The label, placeholder and add button of each text kind. */
const TEXT_COPY = {
  prompt: { field: 'Prompt the agent runs', placeholder: 'Review the change for {{task}}…', add: 'Add prompt step', blank: 'A prompt step needs text.' },
  command: { field: 'Shell command', placeholder: 'npm test', add: 'Add command step', blank: 'A command step needs text.' },
} as const

/** Skill · Prompt · Command — native radios, so arrow keys move the choice. */
function KindPicker({ kind, onKindChange }: { kind: AddStepKind; onKindChange: (kind: AddStepKind) => void }) {
  return (
    <div role="radiogroup" aria-label="Step kind" data-slot="wb-add-kind" className="grid grid-cols-3 gap-0.5 rounded-lg border border-border bg-muted/60 p-1 sm:inline-flex sm:w-fit">
      {KINDS.map((option) => (
        <label
          key={option.value}
          className={cn(
            'flex min-h-tap cursor-pointer items-center justify-center gap-2 rounded-md border border-transparent px-2 py-1.5 sm:px-3 text-[13px] font-medium transition-colors has-[:focus-visible]:outline-2',
            kind === option.value ? 'border-border bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <input type="radio" name="workflow-add-kind" className="sr-only" value={option.value} checked={kind === option.value} onChange={() => onKindChange(option.value)} />
          <option.icon aria-hidden="true" className="size-3.5 max-sm:hidden" />
          {option.label}
        </label>
      ))}
    </div>
  )
}

/** The Skill kind's body: filter → radio list, with a typed id as the unchecked fallback. */
function SkillPicker({
  query,
  onQueryChange,
  matches,
  skillsCount,
  error,
  selectedSkill,
  onSelectSkill,
}: {
  query: string
  onQueryChange: (query: string) => void
  matches: RunnerSkill[]
  skillsCount: number
  error: string | null
  selectedSkill: string | null
  onSelectSkill: (skill: string | null) => void
}) {
  return (
    <>
      <Input data-search-field="" aria-label="Filter skills" placeholder="Filter skills…" value={query} onChange={(event) => onQueryChange(event.target.value)} />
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
    </>
  )
}

/** The Add step picker dialog: kind → skill list or text → append to the canvas. */
export function WbAddStepDialog({
  open,
  onOpenChange,
  kind,
  onKindChange,
  text,
  onTextChange,
  stepsCount,
  onCloseAutoFocus,
  onCancel,
  onAdd,
  onAddText,
  ...skillPicker
}: Parameters<typeof SkillPicker>[0] & {
  open: boolean
  onOpenChange: (open: boolean) => void
  kind: AddStepKind
  onKindChange: (kind: AddStepKind) => void
  text: string
  onTextChange: (text: string) => void
  stepsCount: number
  onCloseAutoFocus: (event: Event) => void
  onCancel: () => void
  onAdd: (skill: string) => void
  onAddText: (kind: TextStepKind, text: string) => void
}) {
  const full = stepsCount >= WB_MAX_STEPS
  const selectedSkill = skillPicker.selectedSkill
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-slot="wb-add-dialog" onCloseAutoFocus={onCloseAutoFocus} className="max-h-[85dvh] overflow-y-auto sm:max-w-[660px] [&_button:not([data-button-size])]:min-h-tap">
        <DialogHeader>
          <DialogTitle className="text-xl font-normal">Add step</DialogTitle>
          <DialogDescription className="sr-only">Choose a skill, write a prompt or a shell command to append to this workflow.</DialogDescription>
        </DialogHeader>
        <KindPicker kind={kind} onKindChange={onKindChange} />
        {kind === 'skill' ? <SkillPicker {...skillPicker} /> : (
          <Textarea
            aria-label={TEXT_COPY[kind].field}
            placeholder={TEXT_COPY[kind].placeholder}
            value={text}
            rows={4}
            className={cn(kind === 'command' && 'font-mono')}
            onChange={(event) => onTextChange(event.target.value)}
          />
        )}
        <div className="flex flex-wrap gap-3">
          <Button variant="outline" onClick={onCancel}>Cancel</Button>
          {kind === 'skill' ? (
            <Button variant="primary" disabled={!selectedSkill || full} onClick={() => { if (selectedSkill) onAdd(selectedSkill) }}>Add selected skill</Button>
          ) : (
            <Button variant="primary" disabled={!text.trim() || full} onClick={() => onAddText(kind, text)}>{TEXT_COPY[kind].add}</Button>
          )}
        </div>
        <p className="text-xs text-muted-foreground">Append the new step, then reorder it in the existing canvas.</p>
        {full ? <p role="status" className="text-sm text-muted-foreground">A workflow can contain up to {WB_MAX_STEPS} steps. Remove a step before adding another.</p> : null}
      </DialogContent>
    </Dialog>
  )
}

/** The inline textarea on a Prompt or Command card, shown while it is being edited, and the
 *  blank-text error. Each keystroke reaches the draft, so the YAML preview and Save follow at once. */
export function StepTextField({
  kind,
  text,
  index,
  editing,
  onTextChange,
}: {
  kind: TextStepKind
  text: string
  index: number
  editing: boolean
  onTextChange: (text: string) => void
}) {
  const errorId = useId()
  const blank = !text.trim()
  return (
    <>
      {editing ? (
        <Textarea
          data-slot="wb-step-text"
          aria-label={`Step ${index + 1} ${kind}`}
          aria-invalid={blank || undefined}
          aria-describedby={blank ? errorId : undefined}
          value={text}
          rows={3}
          className={cn('mt-2', kind === 'command' && 'font-mono')}
          onChange={(event) => onTextChange(event.target.value)}
        />
      ) : null}
      {blank ? <p id={errorId} data-slot="wb-step-text-error" className="mt-1 text-xs text-danger">{TEXT_COPY[kind].blank}</p> : null}
    </>
  )
}

/** Edit prompt / Edit command, then Done: opens and closes the card's text field. */
export function StepEditToggle({
  kind,
  index,
  editing,
  onEditingChange,
}: {
  kind: TextStepKind
  index: number
  editing: boolean
  onEditingChange: (editing: boolean) => void
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      data-slot="wb-step-edit"
      aria-label={editing ? `Done editing step ${index + 1}` : `Edit ${kind} of step ${index + 1}`}
      aria-expanded={editing}
      onClick={() => onEditingChange(!editing)}
    >
      {editing ? <CheckIcon aria-hidden="true" className="size-4" /> : <NotebookPenIcon aria-hidden="true" className="size-4" />}
      {editing ? 'Done' : `Edit ${kind}`}
    </Button>
  )
}
