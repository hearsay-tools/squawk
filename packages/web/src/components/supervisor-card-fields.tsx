import { createContext, type ChangeEvent, useContext, useEffect, useId, useState } from 'react'
import { CheckIcon, ExternalLinkIcon, XIcon } from 'lucide-react'
import type { CardField } from '@open-mercato/cezar-api-client'
import { EnginePills, engineRunBody, useResolvedEngine, type EnginePick } from '@/components/engine-pills'
import { OptionSelect } from '@/components/option-select'
import { SwitchRow } from '@/components/switch-row'
import { Textarea } from '@/components/ui/textarea'
import { drawsAsSelect, engineValueOf, sameEngineValue } from '@/lib/supervisor-cards'
import type { CustomChoice } from '@/lib/thread-card-drafts'
import { cn, isHttpUrl } from '@/lib/utils'

/**
 * Declarative field controls rendered inside `SupervisorCardStack` (`display`, `text`, `toggle`,
 * `engine`, `single_select`, `multi_select`), extracted to keep both components concise and maintainable.
 */

/** Engine picks and typed choices that cannot be reconstructed from the submission alone. */
export interface CardEngineDraftStore {
  custom: {
    read: (key: string) => CustomChoice | undefined
    write: (key: string, choice: CustomChoice) => void
  } | undefined
  picks: Readonly<Record<string, EnginePick>>
  setPick: (key: string, next: EnginePick) => void
}

export const CardEngineDraftContext = createContext<CardEngineDraftStore | undefined>(undefined)

type LabelledCardField = Extract<CardField, { type: 'text' | 'single_select' | 'multi_select' }>

/** A field's name: its `header` chip when that differs from the label, the label, and the required mark. */
function FieldCaption({ field }: { field: LabelledCardField }) {
  const showHeader = Boolean(field.header && field.header.trim().toLowerCase() !== field.label.trim().toLowerCase())
  return (
    <>
      {showHeader ? (
        <span className="inline-flex items-center rounded-sm bg-muted px-1.5 py-px text-xs font-semibold text-foreground">
          {field.header}
        </span>
      ) : null}
      <span className="break-words">{field.label}</span>
      {field.required ? <span className="text-semantic-amber" aria-hidden="true">*</span> : null}
    </>
  )
}

export function CardFieldControl({
  field,
  value,
  disabled,
  projectId,
  engineDraftKey,
  onChange,
  onReadyChange,
}: {
  field: CardField
  value: unknown
  disabled: boolean
  /** The project the card belongs to, when it is not the active one. */
  projectId?: string | undefined
  /** Stable `${cardId}:${fieldId}:${label}` key used to preserve edited engine picks across panel remounts. */
  engineDraftKey?: string | undefined
  /** An `engine` field reports false until its form value is what its pills show. */
  onReadyChange?: ((ready: boolean) => void) | undefined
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
            className="inline-flex items-center gap-1 font-medium text-link-foreground underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link-foreground pointer-hover:underline max-md:min-h-tap touch:min-h-tap"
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
    const textControlProps = {
      id: inputId,
      value: text,
      placeholder: field.placeholder,
      required: field.required,
      'aria-required': field.required || undefined,
      disabled,
      onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onChange(event.target.value),
    }
    return (
      <div className="flex flex-col gap-1">
        <label htmlFor={inputId} className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-foreground">
          <FieldCaption field={field} />
        </label>
        {field.multiline ? (
          <Textarea
            {...textControlProps}
            rows={2}
            className="min-h-tap bg-background text-base md:text-[13px]"
          />
        ) : (
          <input
            {...textControlProps}
            type="text"
            className="min-h-9 w-full rounded-md border border-border bg-background px-2.5 text-base text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link-foreground disabled:opacity-50 max-md:min-h-tap md:text-[13px] touch:min-h-tap"
          />
        )}
      </div>
    )
  }
  if (field.type === 'toggle') {
    return (
      <SwitchRow
        label={field.label}
        hint={field.description}
        on={Boolean(value)}
        disabled={disabled}
        onChange={onChange}
        dense
      />
    )
  }
  if (field.type === 'engine') {
    return (
      <CardEngineField
        field={field}
        value={value}
        disabled={disabled}
        projectId={projectId}
        draftKey={engineDraftKey}
        onChange={onChange}
        onReadyChange={onReadyChange}
      />
    )
  }
  if (field.type === 'single_select' || field.type === 'multi_select') {
    return (
      <CardSelectField
        draftKey={engineDraftKey}
        field={field}
        value={value}
        disabled={disabled}
        inputId={inputId}
        onChange={onChange}
      />
    )
  }
  return null
}

/**
 * Runner, model and effort pickers: the shared `EnginePills`. The pick starts from the field's
 * proposed defaults; once the provider data settles, the form value is what the pills show.
 */
export function CardEngineField({
  field,
  value,
  disabled,
  projectId,
  draftKey,
  onChange,
  onReadyChange,
}: {
  field: Extract<CardField, { type: 'engine' }>
  value: unknown
  disabled: boolean
  projectId: string | undefined
  draftKey: string | undefined
  onChange: (next: unknown) => void
  onReadyChange: ((ready: boolean) => void) | undefined
}) {
  // Until the operator picks, the pills follow the field's proposed defaults, so an updated
  // card shows its new proposal. When inside a dock stack, persist the touched pick in context
  // so folding or switching tabs does not reset it back to defaults on remount.
  const draftStore = useContext(CardEngineDraftContext)
  const [localTouched, setLocalTouched] = useState<EnginePick | null>(null)
  const touched = draftStore && draftKey ? (draftStore.picks[draftKey] ?? null) : localTouched
  const setTouched = (next: EnginePick) => {
    if (draftStore && draftKey) draftStore.setPick(draftKey, next)
    else setLocalTouched(next)
  }
  const pick: EnginePick = touched ?? {
    runner: field.runner ?? null,
    model: field.model ?? null,
    effort: field.effort ?? null,
    account: null,
  }
  const resolved = useResolvedEngine(pick, projectId)
  // The runner is always named, so the task starts on the runner the pills show.
  const shown = engineValueOf({ ...engineRunBody(resolved), runner: resolved.runner })
  const settled = resolved.canRun
  useEffect(() => {
    if (settled && !sameEngineValue(value, shown)) onChange(shown)
  }, [settled, value, shown.runner, shown.model, shown.effort])
  const ready = settled && sameEngineValue(value, shown)
  useEffect(() => {
    onReadyChange?.(ready)
  }, [ready])
  return (
    <div data-slot="card-engine" className="flex min-w-0 flex-col gap-1">
      <span className="sr-only">{field.label}</span>
      <EnginePills pick={pick} onChange={setTouched} disabled={disabled} projectId={projectId} />
    </div>
  )
}

function updateMultiSelectCustom(
  selected: readonly string[],
  prevApplied: string,
  prevAdded: boolean,
  raw: string,
): { next: string[]; added: boolean } {
  let base = selected
  if (prevAdded && prevApplied.length > 0) {
    const idx = selected.indexOf(prevApplied)
    if (idx >= 0) base = [...selected.slice(0, idx), ...selected.slice(idx + 1)]
  }
  if (raw.length === 0) return { next: [...base], added: false }
  if (base.includes(raw)) return { next: [...base], added: false }
  return { next: [...base, raw], added: true }
}

function sameSelectValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => String(item) === String(b[index]))
  }
  return Object.is(a, b)
}

function initialCustomSelection(
  fieldType: 'single_select' | 'multi_select',
  value: unknown,
  selected: readonly string[],
  optionValues: ReadonlySet<string>,
): string {
  return fieldType === 'single_select'
    ? (typeof value === 'string' && !optionValues.has(value) ? value : '')
    : (selected.find((item) => !optionValues.has(item)) ?? '')
}

type SelectCardField = Extract<CardField, { type: 'single_select' | 'multi_select' }>

/**
 * The shared way to draw a card choice. A `single_select` whose options carry no `description` and
 * that takes no free text is the shared select (`OptionSelect`), with its label above and its value
 * the option's `value`. Every other choice (options with a `description`, `allowFreeText`, every
 * `multi_select`) is a row of option buttons, so a descriptor picks the form by its data and no view
 * draws a choice of its own, except `review-threads`: its one fixed question for each thread is the
 * shared `SegmentedControl`.
 */
function CardSelectField({
  draftKey,
  field,
  value,
  disabled,
  inputId,
  onChange,
}: {
  draftKey: string | undefined
  field: SelectCardField
  value: unknown
  disabled: boolean
  inputId: string
  onChange: (next: unknown) => void
}) {
  if (drawsAsSelect(field)) {
    return <CardSingleSelect field={field} value={value} disabled={disabled} inputId={inputId} onChange={onChange} />
  }
  return <CardOptionButtons draftKey={draftKey} field={field} value={value} disabled={disabled} inputId={inputId} onChange={onChange} />
}

function CardSingleSelect({
  field,
  value,
  disabled,
  inputId,
  onChange,
}: {
  field: Extract<CardField, { type: 'single_select' }>
  value: unknown
  disabled: boolean
  inputId: string
  onChange: (next: unknown) => void
}) {
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={inputId} className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-foreground">
        <FieldCaption field={field} />
      </label>
      <OptionSelect
        id={inputId}
        data-field-control="select"
        aria-required={field.required || undefined}
        value={typeof value === 'string' ? value : ''}
        onValueChange={onChange}
        options={field.options.map((option) => ({ value: option.value, label: option.label }))}
        disabled={disabled}
        placeholder="Choose one"
        className="w-full min-w-0 bg-background md:text-[13px] data-[size=default]:h-9 max-md:data-[size=default]:h-tap touch:data-[size=default]:h-tap"
      />
    </div>
  )
}

function CardOptionButtons({
  draftKey,
  field,
  value,
  disabled,
  inputId,
  onChange,
}: {
  draftKey: string | undefined
  field: SelectCardField
  value: unknown
  disabled: boolean
  inputId: string
  onChange: (next: unknown) => void
}) {
  const selected = field.type === 'multi_select'
    ? (Array.isArray(value) ? value.map(String) : [])
    : (typeof value === 'string' ? [value] : [])
  const optionValues = new Set(field.options.map((option) => option.value))
  const initialCustom = initialCustomSelection(field.type, value, selected, optionValues)
  const store = useContext(CardEngineDraftContext)?.custom
  const [local, setLocal] = useState<CustomChoice>()
  const saved = store && draftKey ? store.read(draftKey) : local
  const { text: customApplied, added: customAdded } = saved && sameSelectValue(value, saved.value)
    ? saved : { text: initialCustom, added: initialCustom.length > 0 }
  const emit = (next: unknown, text = customApplied, added = customAdded) => {
    if (field.allowFreeText) {
      const initial = field.type === 'single_select' ? field.defaultValue : field.defaultValues
      const proposed = initialCustomSelection(field.type, initial, Array.isArray(initial) ? initial : [], optionValues)
      const choice = { value: next, text, added, dirty: text !== proposed }
      if (store && draftKey) store.write(draftKey, choice)
      else setLocal(choice)
    }
    onChange(next)
  }
  const extraCustoms = field.type === 'multi_select'
    ? selected.filter((item) => !optionValues.has(item) && item !== customApplied)
    : []

  const toggleOption = (optionValue: string) => {
    if (field.type === 'single_select') return emit(optionValue, '', false)
    if (!selected.includes(optionValue)) return emit([...selected, optionValue])
    const next = selected.filter(item => item !== optionValue)
    if (optionValue === customApplied) emit(next, '', false)
    else emit(next)
  }

  return (
    <fieldset className="flex flex-col gap-1.5" disabled={disabled} aria-required={field.required || undefined}>
      <legend className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-foreground">
        <FieldCaption field={field} />
      </legend>
      <div className="flex flex-wrap gap-1.5">
        {field.options.map((option) => {
          const active = selected.includes(option.value)
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={active}
              title={option.description}
              disabled={disabled}
              onClick={() => toggleOption(option.value)}
              className={cn(
                'inline-flex min-h-8 flex-col items-start justify-center rounded-md border px-2.5 py-1 text-start text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link-foreground disabled:opacity-50 max-md:min-h-tap max-md:min-w-tap touch:min-h-tap touch:min-w-tap',
                active
                  ? 'border-accent-strong bg-accent-strong/15 text-foreground'
                  : 'border-border bg-background text-foreground pointer-hover:bg-muted',
              )}
            >
              <span className="inline-flex items-center gap-1.5">
                {active ? <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-accent-text" /> : null}
                <span>{option.label}</span>
              </span>
              {option.description ? (
                <span className="text-xs font-normal text-muted-foreground">{option.description}</span>
              ) : null}
            </button>
          )
        })}
        {extraCustoms.map((item) => (
          <button
            key={`custom:${item}`}
            type="button"
            aria-pressed
            disabled={disabled}
            onClick={() => emit(selected.filter((entry) => entry !== item))}
            className="inline-flex min-h-8 items-center gap-1 rounded-md border border-accent-strong bg-accent-strong/15 px-2.5 py-1 text-xs font-medium text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link-foreground disabled:opacity-50 max-md:min-h-tap max-md:min-w-tap touch:min-h-tap touch:min-w-tap"
          >
            <span>{item}</span>
            <XIcon className="size-3 text-accent-text" aria-hidden="true" />
          </button>
        ))}
      </div>
      {field.allowFreeText ? (
        <input
          id={inputId}
          type="text"
          aria-label={`Custom value for ${field.header ?? field.label}`}
          value={customApplied}
          placeholder="Custom value…"
          disabled={disabled}
          onChange={(event) => {
            const raw = event.target.value
            if (field.type === 'single_select') return emit(raw, raw, raw.length > 0)
            const updated = updateMultiSelectCustom(selected, customApplied, customAdded, raw)
            emit(updated.next, raw, updated.added)
          }}
          className="min-h-9 w-full rounded-md border border-border bg-background px-2.5 text-base text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link-foreground disabled:opacity-50 max-md:min-h-tap md:text-[13px] touch:min-h-tap"
        />
      ) : null}
    </fieldset>
  )
}
