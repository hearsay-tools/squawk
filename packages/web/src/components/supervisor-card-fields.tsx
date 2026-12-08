import { type ChangeEvent, useId, useState } from 'react'
import { CheckIcon, ExternalLinkIcon, XIcon } from 'lucide-react'
import type { CardField } from '@open-mercato/cezar-api-client'
import { Textarea } from '@/components/ui/textarea'
import { cn, isHttpUrl } from '@/lib/utils'

/**
 * Declarative field controls rendered inside `SupervisorCardStack` (`display`, `text`, `toggle`,
 * `single_select`, `multi_select`), extracted to keep both components concise and maintainable.
 */

export function CardFieldControl({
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
    const showHeader = Boolean(
      field.header && field.header.trim().toLowerCase() !== field.label.trim().toLowerCase(),
    )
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
          {showHeader ? (
            <span className="inline-flex items-center rounded-sm bg-muted px-1.5 py-px text-xs font-semibold text-foreground">
              {field.header}
            </span>
          ) : null}
          <span className="break-words">{field.label}</span>
          {field.required ? <span className="text-semantic-amber" aria-hidden="true">*</span> : null}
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
    const checked = Boolean(value)
    return (
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className="flex min-h-9 w-full items-center justify-between gap-3 rounded-md border border-border bg-background px-2.5 py-1.5 text-start text-xs focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link-foreground disabled:opacity-50 max-md:min-h-tap touch:min-h-tap"
      >
        <span className="min-w-0 flex-1">
          <span className="block font-medium text-foreground">{field.label}</span>
          {field.description ? <span className="block text-muted-foreground">{field.description}</span> : null}
        </span>
        <span className={cn('inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 motion-safe:transition-colors', checked ? 'bg-accent-strong' : 'bg-muted')}>
          <span className={cn('size-4 rounded-full bg-card motion-safe:transition-transform', checked && 'translate-x-4')} />
        </span>
      </button>
    )
  }
  if (field.type === 'single_select' || field.type === 'multi_select') {
    return (
      <CardSelectField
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

function updateMultiSelectCustom(
  selected: readonly string[],
  prevApplied: string,
  prevAdded: boolean,
  raw: string,
): { next: string[]; applied: string; added: boolean } {
  let base = selected
  if (prevAdded && prevApplied.length > 0) {
    const idx = selected.indexOf(prevApplied)
    if (idx >= 0) base = [...selected.slice(0, idx), ...selected.slice(idx + 1)]
  }
  if (raw.length === 0) return { next: [...base], applied: '', added: false }
  if (base.includes(raw)) return { next: [...base], applied: raw, added: false }
  return { next: [...base, raw], applied: raw, added: true }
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

function CardSelectField({
  field,
  value,
  disabled,
  inputId,
  onChange,
}: {
  field: Extract<CardField, { type: 'single_select' | 'multi_select' }>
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
  const [lastSynced, setLastSynced] = useState<unknown>(value)
  const [customDraft, setCustomDraft] = useState(initialCustom)
  const [customApplied, setCustomApplied] = useState(initialCustom)
  const [customAdded, setCustomAdded] = useState(initialCustom.length > 0)
  if (!sameSelectValue(value, lastSynced)) {
    setLastSynced(value)
    setCustomDraft(initialCustom)
    setCustomApplied(initialCustom)
    setCustomAdded(initialCustom.length > 0)
  }
  const emit = (next: unknown) => {
    setLastSynced(next)
    onChange(next)
  }
  const extraCustoms = field.type === 'multi_select'
    ? selected.filter((item) => !optionValues.has(item) && item !== customApplied)
    : []

  const toggleOption = (optionValue: string) => {
    if (field.type === 'single_select') {
      setCustomDraft('')
      setCustomApplied('')
      setCustomAdded(false)
      emit(optionValue)
      return
    }
    const removing = selected.includes(optionValue)
    if (removing && optionValue === customApplied) {
      setCustomDraft('')
      setCustomApplied('')
      setCustomAdded(false)
    }
    emit(removing ? selected.filter((item) => item !== optionValue) : [...selected, optionValue])
  }

  return (
    <fieldset className="flex flex-col gap-1.5" disabled={disabled} aria-required={field.required || undefined}>
      <legend className="flex flex-wrap items-center gap-1.5 text-xs font-medium text-foreground">
        {field.header && field.header.trim().toLowerCase() !== field.label.trim().toLowerCase() ? (
          <span className="inline-flex items-center rounded-sm bg-muted px-1.5 py-px text-xs font-semibold text-foreground">
            {field.header}
          </span>
        ) : null}
        <span className="break-words">{field.label}</span>
        {field.required ? <span className="text-semantic-amber" aria-hidden="true">*</span> : null}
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
          value={customDraft}
          placeholder="Custom value…"
          disabled={disabled}
          onChange={(event) => {
            const raw = event.target.value
            setCustomDraft(raw)
            if (field.type === 'single_select') {
              setCustomApplied(raw)
              setCustomAdded(raw.length > 0)
              emit(raw)
            } else {
              const updated = updateMultiSelectCustom(selected, customApplied, customAdded, raw)
              setCustomApplied(updated.applied)
              setCustomAdded(updated.added)
              emit(updated.next)
            }
          }}
          className="min-h-9 w-full rounded-md border border-border bg-background px-2.5 text-base text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link-foreground disabled:opacity-50 max-md:min-h-tap md:text-[13px] touch:min-h-tap"
        />
      ) : null}
    </fieldset>
  )
}
