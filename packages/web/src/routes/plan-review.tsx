import './task-flows.css'
import { useQueryClient } from '@tanstack/react-query'
import { PlayIcon } from 'lucide-react'
import { GripVerticalIcon, XIcon } from '@/components/design-icons'
import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode, type RefObject } from 'react'

import { ApiError, createWorkflow } from '@/api/client'
import { hostScopedKey } from '@/api/query-keys'
import { useHostScope, useQueryScope } from '@/api/project-scope-context'
import type { WorkflowStepDef } from '@open-mercato/cezar-api-client'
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
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { toast } from '@/components/ui/toaster'
import { cn } from '@/lib/utils'

import { moveStep, planTaskLine, removeStep, stepHint, type PendingPlan } from './new-task-plan'

/**
 * The plan review page (design22): a centered card inside a desktop page canvas, and an
 * edge-to-edge card below the mobile shell. The draft stays mounted in NewTask while hidden.
 * Numbered draggable step cards (grip / name / skill·check badges / prompt-or-command
 * hint / ✕), then ▶ Start · Save as chain · Discard.
 *
 * Reordering: HTML5 drag-and-drop, exactly the legacy mechanism — nothing heavier is installed
 * (no dnd-kit in the tree) and a ≤5-item list doesn't justify a new dependency. HTML5 DnD never
 * fires on touch, so every card also carries ↑/↓ move buttons — the touch- and keyboard-honest
 * path, and the one the e2e drives.
 */
export interface PlanReviewProps {
  plan: PendingPlan
  /** True while ▶ Start's POST is in flight: the plan cannot change until it ends. */
  starting: boolean
  startLabel?: string | undefined
  /** Why the plan cannot change or start now, while no start is in flight. */
  lockedReason?: string | undefined
  /** Provider status has confirmed at least one backend can start the reviewed plan. */
  startAvailable: boolean
  startUnavailableReason?: string
  startUnavailableAction?: ReactNode
  onStepsChange: (steps: WorkflowStepDef[]) => void
  onStart: () => void
  /** Also fired by Escape and the ×. The parent keeps the draft — discard loses nothing. */
  onDiscard: () => void
  /** The section, for a host that puts the focus back in the review. */
  ref?: RefObject<HTMLElement | null>
}

export function PlanReview({
  plan,
  starting,
  startLabel = 'Start',
  lockedReason,
  startAvailable: providerAvailable,
  startUnavailableReason,
  startUnavailableAction,
  onStepsChange,
  onStart,
  onDiscard,
  ref,
}: PlanReviewProps) {
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [overIndex, setOverIndex] = useState<number | null>(null)
  const ownRef = useRef<HTMLElement>(null)
  const reviewRef = ref ?? ownRef
  const titleId = useId()
  const locked = lockedReason !== undefined
  const frozen = starting || locked
  const startAvailable = providerAvailable && !locked
  const guidance = lockedReason ?? startUnavailableReason
  useLayoutEffect(() => {
    // A disabled button drops the focus, and Escape would then not reach the review after the lock.
    const review = reviewRef.current
    if (locked && review?.contains(document.activeElement)) review.focus({ preventScroll: true })
  }, [locked, reviewRef])
  useEffect(() => {
    reviewRef.current?.focus({ preventScroll: true })
    const main = reviewRef.current?.closest('[data-slot="main"], [data-slot="new-task-panel-body"]')
    if (main) main.scrollTop = 0
  }, [reviewRef])

  const endDrag = () => {
    setDragIndex(null)
    setOverIndex(null)
  }
  const drop = (event: DragEvent, to: number) => {
    event.preventDefault()
    if (!frozen && dragIndex !== null && dragIndex !== to) onStepsChange(moveStep(plan.steps, dragIndex, to))
    endDrag()
  }

  const empty = plan.steps.length === 0

  return (
    <div data-slot="plan-page">
      <div data-slot="plan-canvas">
      <section
        ref={reviewRef}
        tabIndex={-1}
        aria-labelledby={titleId}
        data-slot="plan-review"
        className="flex flex-col outline-none"
        onKeyDown={(event) => {
          // The Save and Overwrite dialogs own Escape. They are in a portal, so React sends their
          // events here, but they are not inside this element.
          if (frozen || event.key !== 'Escape' || event.defaultPrevented ||
            !event.currentTarget.contains(event.target as Node)) return
          event.preventDefault()
          onDiscard()
        }}
      >
        <header data-slot="dialog-header" className="flex flex-col gap-1 px-5 pt-4 pb-3.5 text-left">
          <div className="flex items-start justify-between gap-3">
            <h2 id={titleId} data-slot="dialog-title" className="text-xs font-semibold tracking-[0.08em] text-muted-foreground uppercase">
              Proposed chain
            </h2>
            <button
              type="button"
              onClick={onDiscard}
              aria-label="Discard the plan"
              disabled={frozen}
              className="-mt-1 -mr-1 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50"
            >
              <XIcon aria-hidden="true" className="size-4" />
            </button>
          </div>
          <p
            data-slot="plan-task"
            title={plan.task}
            className="text-[18px] font-medium text-foreground"
          >
            {planTaskLine(plan.task)}
          </p>
          {plan.fallback ? (
            <p data-slot="plan-fallback" className="text-xs text-soft-foreground italic">
              planner unavailable — single-step plan
            </p>
          ) : plan.rationale !== '' ? (
            <p data-slot="plan-rationale" className="text-xs text-muted-foreground">
              {plan.rationale}
            </p>
          ) : null}
        </header>

        <ol data-slot="plan-steps" className="flex-1 space-y-2 overflow-y-auto px-5 py-4">
          {empty ? (
            <li className="py-6 text-center text-sm text-muted-foreground">
              (no steps left — discard and plan again)
            </li>
          ) : (
            plan.steps.map((step, index) => (
              <li
                key={step.id}
                data-slot="plan-step"
                data-step-id={step.id}
                draggable={!frozen}
                onDragStart={() => setDragIndex(index)}
                onDragOver={(event) => {
                  event.preventDefault()
                  setOverIndex(index)
                }}
                onDragLeave={() => setOverIndex((current) => (current === index ? null : current))}
                onDrop={(event) => drop(event, index)}
                onDragEnd={endDrag}
                className={cn(
                  'flex items-center gap-2.5 rounded-lg border border-border bg-card-2 px-3 py-2.5',
                  dragIndex === index && 'opacity-50',
                  overIndex === index && dragIndex !== null && dragIndex !== index && 'border-ring',
                )}
              >
                <GripVerticalIcon
                  aria-hidden="true"
                  className="size-3.5 shrink-0 cursor-grab text-soft-foreground"
                />
                <span className="w-5 shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
                  {String(index + 1).padStart(2, '0')}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[13px] font-medium">
                      {step.name ?? step.id}
                    </span>
                    {step.skill ? (
                      <span
                        data-slot="plan-badge-skill"
                        title="skill"
                        className="shrink-0 rounded-full bg-accent-strong/15 px-1.5 py-px font-mono text-xs font-medium text-accent-text"
                      >
                        {step.skill}
                      </span>
                    ) : null}
                    {step.command ? (
                      <span
                        data-slot="plan-badge-check"
                        className="shrink-0 rounded-full bg-muted px-1.5 py-px text-xs font-medium text-muted-foreground"
                      >
                        check
                      </span>
                    ) : null}
                  </div>
                  <p className="mt-3 whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">
                    {stepHint(step)}
                  </p>
                </div>
                <span data-slot="plan-step-actions" className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-slot="plan-step-up"
                    aria-label={`Move step ${index + 1} up`}
                    disabled={frozen || index === 0}
                    className="text-muted-foreground"
                    onClick={() => onStepsChange(moveStep(plan.steps, index, index - 1))}
                  >
                    Move up
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-slot="plan-step-down"
                    aria-label={`Move step ${index + 1} down`}
                    disabled={frozen || index === plan.steps.length - 1}
                    className="text-muted-foreground"
                    onClick={() => onStepsChange(moveStep(plan.steps, index, index + 1))}
                  >
                    Move down
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-slot="plan-step-remove"
                    aria-label={`Remove step ${index + 1}`}
                    disabled={frozen}
                    className="text-muted-foreground hover:text-semantic-red"
                    onClick={() => onStepsChange(removeStep(plan.steps, index))}
                  >
                    Remove
                  </Button>
                </span>
              </li>
            ))
          )}
        </ol>

        {!startAvailable && guidance ? (
          <p
            id="plan-start-guidance"
            className="flex flex-wrap items-center gap-1.5 border-t border-border px-5 pt-3 text-xs text-muted-foreground"
          >
            <span role={locked ? 'status' : undefined}>{guidance}</span>
            {locked ? null : startUnavailableAction}
          </p>
        ) : null}
        <div data-slot="plan-actions" className="flex flex-wrap items-center gap-3 px-6 pt-3 pb-6">
          <Button
            type="button"
            data-slot="plan-start"
            disabled={empty || frozen || !startAvailable}
            title={!startAvailable ? guidance : undefined}
            aria-describedby={
              !startAvailable && guidance ? 'plan-start-guidance' : undefined
            }
            onClick={onStart}
          >
            <PlayIcon aria-hidden="true" className="size-3.5" />
            {starting ? 'Starting…' : startLabel}
          </Button>
          <SaveAsChain steps={plan.steps} disabled={empty} review={reviewRef} />
          <Button type="button" variant="outline" disabled={frozen} onClick={onDiscard}>
            Discard
          </Button>
        </div>
        <p className="px-6 pb-6 text-xs text-muted-foreground">
          No steps left? Start is disabled. A planner failure shows a single-step fallback.
        </p>
      </section>
      </div>
    </div>
  )
}

/**
 * Save as chain: a Dialog asks for the name (never a native prompt), `POST /api/workflows`
 * saves; a 409 (`exists`) opens the overwrite confirm and a Yes retries with `overwrite: true`.
 * The review stays open afterwards — saving and starting are independent decisions.
 */
function SaveAsChain({ steps, disabled, review }: { steps: WorkflowStepDef[]; disabled: boolean; review: RefObject<HTMLElement | null> }) {
  const button = useRef<HTMLButtonElement>(null)
  const queryClient = useQueryClient()
  const projectId = useQueryScope()
  const hostId = useHostScope()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [confirmOverwrite, setConfirmOverwrite] = useState(false)
  const [saving, setSaving] = useState(false)

  const save = async (overwrite: boolean) => {
    const trimmed = name.trim()
    if (trimmed === '' || saving) return
    setSaving(true)
    try {
      const saved = await createWorkflow({
        name: trimmed,
        steps,
        ...(overwrite ? { overwrite: true } : {}),
      }, projectId, hostId)
      toast(`Saved — ${saved.path.split('/').pop() ?? saved.path}`)
      // The picker on /new lists workflows from this cache — the new chain must appear.
      void queryClient.invalidateQueries({ queryKey: hostScopedKey(hostId, [projectId, 'workflows']) })
      setConfirmOverwrite(false)
      setOpen(false)
      setName('')
    } catch (error) {
      if (error instanceof ApiError && error.exists === true) {
        setConfirmOverwrite(true)
      } else {
        toast(error instanceof Error ? error.message : String(error), { tone: 'danger' })
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <Button
        ref={button}
        type="button"
        variant="outline"
        data-slot="plan-save"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        Save as chain
      </Button>

      <Dialog open={open} onOpenChange={(next) => (next ? setOpen(true) : setOpen(false))}>
        <DialogContent
          data-slot="plan-save-dialog" className="sm:max-w-sm" showCloseButton={false}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            const target = button.current?.disabled ? review.current : button.current
            target?.focus()
          }}
        >
          <DialogHeader>
            <DialogTitle>Save as chain</DialogTitle>
            <DialogDescription>
              Saves these steps as a reusable workflow — it joins the picker like any other chain.
            </DialogDescription>
          </DialogHeader>
          <form
            onSubmit={(event) => {
              event.preventDefault()
              void save(false)
            }}
          >
            <label htmlFor="plan-chain-name" className="mb-2 block text-xs text-muted-foreground">Chain name</label>
            <Input
              id="plan-chain-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              aria-label="Chain name"
              placeholder="e.g. fix-and-verify-v2"
              maxLength={80}
              autoFocus
            />
            <DialogFooter className="mt-4">
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={name.trim() === '' || saving}>
                {saving ? 'Saving…' : 'Save chain'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={confirmOverwrite}
        onOpenChange={(next) => (next ? undefined : setConfirmOverwrite(false))}
      >
        <AlertDialogContent data-slot="plan-overwrite-dialog">
          <AlertDialogHeader>
            <AlertDialogTitle>Overwrite “{name.trim()}”?</AlertDialogTitle>
            <AlertDialogDescription>
              A chain with this name already exists. Overwriting replaces its steps with this
              plan.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void save(true)}>Overwrite chain</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
