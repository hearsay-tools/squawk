import { useEffect, useId, useState } from 'react'
import { CheckIcon, CircleIcon, ExternalLinkIcon, Loader2Icon, ShieldAlertIcon, SparklesIcon, XIcon } from 'lucide-react'
import type { ApiRun, CardField, SupervisorCard } from '@open-mercato/cezar-api-client'
import { useDismissRunCard, useSubmitRunCard } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toaster'
import {
  barrierCounterLabel,
  cardFieldsOf,
  cardLinkPill,
  describeCardActionError,
  describeResumeRefusal,
  groupOpenCards,
  hasMissingRequiredField,
  initialCardValues,
  submitButtonLabel,
  submittingButtonLabel,
} from '@/lib/supervisor-cards'
import { cn, isHttpUrl } from '@/lib/utils'
import { Markdown } from '@/routes/task-thread/markdown'

/**
 * Shared grouped Supervisor Card stack rendered above the task-thread composer and inside the
 * Activity triage drawer (`.ai/specs/2026-12-06-supervisor-cards.md` §5, Recorded Decision D1).
 *
 * Groups open/submitting cards into:
 *  (1) blocking cards (with barrier counter header when >1 open),
 *  (2) non-blocking `operator` cards,
 *  (3) non-blocking `supervisor` / `manual` compact checklist rows.
 */
export interface SupervisorCardStackProps {
  run: Pick<ApiRun, 'id' | 'status' | 'cards'>
  projectId?: string | undefined
  hostId?: string | undefined
  surface?: 'thread' | 'drawer'
  /** Fired after the last open card settles cleanly without a resume refusal. */
  onAllResolved?: (() => void) | undefined
}

interface RefusalNotice {
  id: string
  message: string
}

export function SupervisorCardStack({
  run,
  projectId,
  hostId,
  surface = 'thread',
  onAllResolved,
}: SupervisorCardStackProps) {
  const submitMutation = useSubmitRunCard(run.id, projectId, hostId)
  const dismissMutation = useDismissRunCard(run.id, projectId, hostId)
  const [inFlight, setInFlight] = useState<Record<string, 'submit' | 'dismiss'>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [formValues, setFormValues] = useState<Record<string, Record<string, unknown>>>({})
  const [notices, setNotices] = useState<RefusalNotice[]>([])

  useEffect(() => {
    setInFlight({})
    setErrors({})
    setFormValues({})
    setNotices([])
  }, [run.id])

  const grouped = groupOpenCards(run.cards)
  const openCount = grouped.blocking.length + grouped.operator.length + grouped.supervisor.length
  if (openCount === 0 && notices.length === 0) return null

  const getValues = (card: SupervisorCard, fields: readonly CardField[]): Record<string, unknown> =>
    formValues[card.id] ?? initialCardValues(fields)

  const setFieldValue = (card: SupervisorCard, fields: readonly CardField[], fieldId: string, next: unknown) => {
    setFormValues((prev) => ({
      ...prev,
      [card.id]: { ...(prev[card.id] ?? initialCardValues(fields)), [fieldId]: next },
    }))
  }

  const clearInFlight = (cardId: string) => {
    setInFlight((prev) => {
      const next = { ...prev }
      delete next[cardId]
      return next
    })
  }

  const clearError = (cardId: string) => {
    setErrors((prev) => {
      if (!(cardId in prev)) return prev
      const next = { ...prev }
      delete next[cardId]
      return next
    })
  }

  const handleSubmit = async (card: SupervisorCard, fields: readonly CardField[]) => {
    if (inFlight[card.id] !== undefined || card.phase === 'submitting') return
    clearError(card.id)
    setInFlight((prev) => ({ ...prev, [card.id]: 'submit' }))
    const values = fields.length > 0 ? getValues(card, fields) : undefined
    try {
      const response = await submitMutation.mutateAsync({ cardId: card.id, values })
      if (!response.resumed && response.resumeRefusal) {
        const message = describeResumeRefusal(response.resumeRefusal, card.title)
        setNotices((prev) => [...prev.filter((item) => item.id !== card.id), { id: card.id, message }])
        if (surface === 'drawer') toast(message)
      } else if (openCount <= 1) {
        onAllResolved?.()
      }
    } catch (error) {
      setErrors((prev) => ({ ...prev, [card.id]: describeCardActionError(error, 'submit') }))
    } finally {
      clearInFlight(card.id)
    }
  }

  const handleDismiss = async (card: SupervisorCard) => {
    if (card.blocking || inFlight[card.id] !== undefined || card.phase === 'submitting') return
    clearError(card.id)
    setInFlight((prev) => ({ ...prev, [card.id]: 'dismiss' }))
    try {
      await dismissMutation.mutateAsync(card.id)
      if (openCount <= 1) onAllResolved?.()
    } catch (error) {
      setErrors((prev) => ({ ...prev, [card.id]: describeCardActionError(error, 'dismiss') }))
    } finally {
      clearInFlight(card.id)
    }
  }

  const barrierHeader = barrierCounterLabel(grouped.blocking.length)

  return (
    <section
      data-slot="supervisor-card-stack"
      data-surface={surface}
      aria-label="Action items"
      className={cn(
        'flex min-w-0 flex-col gap-2',
        surface === 'thread' && 'max-h-[min(45dvh,22rem)] overflow-y-auto',
      )}
    >
      {notices.map((notice) => (
        <div
          key={notice.id}
          data-slot="card-resume-notice"
          role="status"
          className="flex items-start gap-2 rounded-lg border border-pending/40 bg-card px-3 py-2 text-xs text-semantic-amber"
        >
          <p className="min-w-0 flex-1 leading-relaxed break-words">{notice.message}</p>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Dismiss notice"
            onClick={() => setNotices((prev) => prev.filter((item) => item.id !== notice.id))}
          >
            <XIcon aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      ))}

      {grouped.blocking.length > 0 ? (
        <div
          data-slot="card-group-blocking"
          className="flex flex-col overflow-clip rounded-xl border border-pending/45 bg-card"
        >
          {barrierHeader ? (
            <div
              data-slot="card-barrier-header"
              className="flex items-center gap-2 border-b border-pending/30 bg-pending/[0.08] px-3 py-2 text-xs font-semibold text-semantic-amber"
            >
              <ShieldAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="min-w-0 break-words">{barrierHeader}</span>
            </div>
          ) : null}
          <div className="divide-y divide-border">
            {grouped.blocking.map((card) => (
              <SupervisorCardItem
                key={card.id}
                card={card}
                runStatus={run.status}
                variant="blocking"
                inFlight={inFlight[card.id]}
                error={errors[card.id]}
                values={getValues(card, cardFieldsOf(card))}
                onFieldChange={(fields, fieldId, value) => setFieldValue(card, fields, fieldId, value)}
                onSubmit={(fields) => void handleSubmit(card, fields)}
                onDismiss={() => void handleDismiss(card)}
              />
            ))}
          </div>
        </div>
      ) : null}

      {grouped.operator.length > 0 ? (
        <div data-slot="card-group-operator" className="flex flex-col gap-2">
          {grouped.operator.map((card) => (
            <div key={card.id} className="overflow-clip rounded-xl border border-accent-strong/35 bg-card">
              <SupervisorCardItem
                card={card}
                runStatus={run.status}
                variant="operator"
                inFlight={inFlight[card.id]}
                error={errors[card.id]}
                values={getValues(card, cardFieldsOf(card))}
                onFieldChange={(fields, fieldId, value) => setFieldValue(card, fields, fieldId, value)}
                onSubmit={(fields) => void handleSubmit(card, fields)}
                onDismiss={() => void handleDismiss(card)}
              />
            </div>
          ))}
        </div>
      ) : null}

      {grouped.supervisor.length > 0 ? (
        <div
          data-slot="card-group-supervisor"
          className="flex flex-col divide-y divide-border overflow-clip rounded-xl border border-border bg-card"
        >
          {grouped.supervisor.map((card) => (
            <SupervisorCardItem
              key={card.id}
              card={card}
              runStatus={run.status}
              variant="checklist"
              inFlight={inFlight[card.id]}
              error={errors[card.id]}
              values={getValues(card, cardFieldsOf(card))}
              onFieldChange={(fields, fieldId, value) => setFieldValue(card, fields, fieldId, value)}
              onSubmit={(fields) => void handleSubmit(card, fields)}
              onDismiss={() => void handleDismiss(card)}
            />
          ))}
        </div>
      ) : null}
    </section>
  )
}

interface SupervisorCardItemProps {
  card: SupervisorCard
  runStatus: ApiRun['status']
  variant: 'blocking' | 'operator' | 'checklist'
  inFlight: 'submit' | 'dismiss' | undefined
  error: string | undefined
  values: Record<string, unknown>
  onFieldChange: (fields: readonly CardField[], fieldId: string, value: unknown) => void
  onSubmit: (fields: readonly CardField[]) => void
  onDismiss: () => void
}

function SupervisorCardItem({
  card,
  runStatus,
  variant,
  inFlight,
  error,
  values,
  onFieldChange,
  onSubmit,
  onDismiss,
}: SupervisorCardItemProps) {
  const fields = cardFieldsOf(card)
  const link = cardLinkPill(card)
  const serverSubmitting = card.phase === 'submitting'
  const busy = inFlight !== undefined || serverSubmitting
  const submitting = inFlight === 'submit' || serverSubmitting
  const dismissing = inFlight === 'dismiss'
  const missingRequired = hasMissingRequiredField(fields, values)
  const submitLabel = submitting ? submittingButtonLabel(card, runStatus) : submitButtonLabel(card, runStatus)
  const allowDismiss = !card.blocking

  return (
    <article
      data-slot="supervisor-card"
      data-card-id={card.id}
      data-card-kind={card.kind}
      data-card-authority={card.authority}
      data-card-blocking={String(card.blocking)}
      data-card-phase={busy ? 'submitting' : card.phase}
      aria-busy={busy || undefined}
      className={cn(
        'flex min-w-0 flex-col gap-2 px-3 py-2.5',
        variant === 'checklist' && 'gap-2',
      )}
    >
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <CardLeadingGlyph variant={variant} busy={submitting} />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {variant === 'blocking' ? (
                <span className="inline-flex shrink-0 items-center rounded-sm bg-inbox-count px-1.5 py-px text-xs font-semibold text-inbox-count-foreground">
                  Required
                </span>
              ) : variant === 'operator' ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded-sm border border-accent-strong/35 bg-accent-strong/10 px-1.5 py-px text-xs font-semibold text-accent-text">
                  <SparklesIcon aria-hidden="true" className="size-3" />
                  Operator
                </span>
              ) : null}
              <h3 className="min-w-0 text-[13px] leading-snug font-medium break-words text-foreground">
                {card.title}
              </h3>
              {link ? (
                <a
                  href={link.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-slot="card-link-pill"
                  className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-sm border border-border bg-muted px-2 py-0.5 text-xs font-medium text-link-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link-foreground pointer-hover:bg-sidebar-row-hover touch:min-h-tap"
                >
                  <span className="truncate">{link.label}</span>
                  <ExternalLinkIcon aria-hidden="true" className="size-3 shrink-0" />
                </a>
              ) : null}
            </div>
            {card.context ? (
              <div data-slot="card-context" className="min-w-0 text-xs leading-relaxed break-words text-muted-foreground">
                <Markdown breaks>{card.context}</Markdown>
              </div>
            ) : null}
          </div>
        </div>
        {variant === 'checklist' && fields.length === 0 ? (
          <CardActionButtons
            cardTitle={card.title}
            submitLabel={submitLabel}
            allowDismiss={allowDismiss}
            busy={busy}
            submitting={submitting}
            dismissing={dismissing}
            missingRequired={missingRequired}
            onSubmit={() => onSubmit(fields)}
            onDismiss={onDismiss}
          />
        ) : null}
      </div>

      {fields.length > 0 ? (
        <div data-slot="card-fields" className="flex flex-col gap-2">
          {fields.map((field) => (
            <CardFieldControl
              key={field.id}
              field={field}
              value={values[field.id]}
              disabled={busy}
              onChange={(next) => onFieldChange(fields, field.id, next)}
            />
          ))}
        </div>
      ) : null}

      {variant !== 'checklist' || fields.length > 0 ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          <CardActionButtons
            cardTitle={card.title}
            submitLabel={submitLabel}
            allowDismiss={allowDismiss}
            busy={busy}
            submitting={submitting}
            dismissing={dismissing}
            missingRequired={missingRequired}
            onSubmit={() => onSubmit(fields)}
            onDismiss={onDismiss}
          />
        </div>
      ) : null}

      {error ? (
        <p data-slot="card-error" role="alert" className="text-xs leading-snug break-words text-semantic-red">
          {error}
        </p>
      ) : null}
    </article>
  )
}

function CardLeadingGlyph({ variant, busy }: { variant: 'blocking' | 'operator' | 'checklist'; busy: boolean }) {
  if (busy) {
    return (
      <span className="flex size-5 shrink-0 items-center justify-center text-semantic-amber" aria-hidden="true">
        <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
      </span>
    )
  }
  if (variant === 'checklist') {
    return (
      <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground" aria-hidden="true">
        <CircleIcon className="size-3.5" />
      </span>
    )
  }
  return null
}

function CardActionButtons({
  cardTitle,
  submitLabel,
  allowDismiss,
  busy,
  submitting,
  dismissing,
  missingRequired,
  onSubmit,
  onDismiss,
}: {
  cardTitle: string
  submitLabel: string
  allowDismiss: boolean
  busy: boolean
  submitting: boolean
  dismissing: boolean
  missingRequired: boolean
  onSubmit: () => void
  onDismiss: () => void
}) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2">
      {allowDismiss ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-action="card-dismiss"
          aria-label={`Dismiss ${cardTitle}`}
          disabled={busy}
          onClick={onDismiss}
        >
          {dismissing ? 'Dismissing…' : 'Dismiss'}
        </Button>
      ) : null}
      <Button
        type="button"
        size="sm"
        variant="primary"
        data-action="card-submit"
        aria-label={`${submitLabel}: ${cardTitle}`}
        disabled={busy || missingRequired}
        onClick={onSubmit}
      >
        {submitting ? (
          <Loader2Icon aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
        ) : (
          <CheckIcon aria-hidden="true" className="size-3.5" />
        )}
        <span>{submitLabel}</span>
      </Button>
    </div>
  )
}

function CardFieldControl({
  field,
  value,
  disabled,
  onChange,
}: {
  field: CardField
  value: unknown
  disabled: boolean
  onChange: (next: unknown) => void
}) {
  const inputId = useId()
  if (field.type === 'display') {
    const safeHref = field.href && isHttpUrl(field.href) ? field.href : undefined
    return (
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className="font-medium text-muted-foreground">{field.label}:</span>
        {safeHref ? (
          <a
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-medium text-link-foreground underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link-foreground pointer-hover:underline touch:min-h-tap"
          >
            <span className="break-all">{field.value}</span>
            <ExternalLinkIcon aria-hidden="true" className="size-3 shrink-0" />
          </a>
        ) : (
          <span className="break-words text-foreground">{field.value}</span>
        )}
      </div>
    )
  }
  if (field.type === 'text') {
    const text = typeof value === 'string' ? value : ''
    return (
      <div className="flex flex-col gap-1">
        <label htmlFor={inputId} className="text-xs font-medium text-foreground">
          {field.label}
          {field.required ? <span className="ms-1 text-semantic-amber" aria-hidden="true">*</span> : null}
        </label>
        {field.multiline ? (
          <Textarea
            id={inputId}
            rows={2}
            value={text}
            placeholder={field.placeholder}
            required={field.required}
            disabled={disabled}
            onChange={(event) => onChange(event.target.value)}
            className="bg-background text-base md:text-[13px]"
          />
        ) : (
          <input
            id={inputId}
            type="text"
            value={text}
            placeholder={field.placeholder}
            required={field.required}
            disabled={disabled}
            onChange={(event) => onChange(event.target.value)}
            className="min-h-9 w-full rounded-md border border-border bg-background px-2.5 text-base text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link-foreground disabled:opacity-50 md:text-[13px] touch:min-h-tap"
          />
        )}
      </div>
    )
  }
  if (field.type === 'toggle') {
    const checked = Boolean(value)
    return (
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className="flex min-h-9 items-center justify-between gap-3 rounded-md border border-border bg-background px-2.5 py-1.5 text-start text-xs focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link-foreground disabled:opacity-50 touch:min-h-tap"
      >
        <span className="min-w-0 flex-1">
          <span className="block font-medium text-foreground">{field.label}</span>
          {field.description ? <span className="block text-muted-foreground">{field.description}</span> : null}
        </span>
        <span className={cn('inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors', checked ? 'bg-accent-strong' : 'bg-muted')}>
          <span className={cn('size-4 rounded-full bg-card transition-transform', checked && 'translate-x-4')} />
        </span>
      </button>
    )
  }
  if (field.type === 'single_select' || field.type === 'multi_select') {
    const selected = field.type === 'multi_select'
      ? (Array.isArray(value) ? value.map(String) : [])
      : (typeof value === 'string' && value ? [value] : [])
    const toggleOption = (optionValue: string) => {
      if (field.type === 'single_select') {
        onChange(optionValue)
      } else {
        onChange(selected.includes(optionValue) ? selected.filter((item) => item !== optionValue) : [...selected, optionValue])
      }
    }
    return (
      <fieldset className="flex flex-col gap-1.5" disabled={disabled}>
        <legend className="text-xs font-medium text-foreground">{field.label}</legend>
        <div className="flex flex-wrap gap-1.5">
          {field.options.map((option) => {
            const active = selected.includes(option.value)
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                disabled={disabled}
                onClick={() => toggleOption(option.value)}
                className={cn(
                  'inline-flex min-h-8 items-center rounded-md border px-2.5 py-1 text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link-foreground disabled:opacity-50 touch:min-h-tap',
                  active
                    ? 'border-accent-strong bg-accent-strong/15 text-accent-text'
                    : 'border-border bg-background text-foreground pointer-hover:bg-muted',
                )}
              >
                {option.label}
              </button>
            )
          })}
        </div>
      </fieldset>
    )
  }
  return null
}
