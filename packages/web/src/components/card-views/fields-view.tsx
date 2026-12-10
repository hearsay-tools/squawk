import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from 'react'
import { PencilIcon } from 'lucide-react'
import type { CardField } from '@open-mercato/cezar-api-client'
import { emptyCardViewPropsSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { CardFieldControl } from '@/components/supervisor-card-fields'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { layoutCardFields } from '@/lib/supervisor-cards'
import { cn } from '@/lib/utils'
import type { CardViewDefinition, CardViewProps } from './types'

/**
 * Allows a `frame: 'dock'` view to tell the shared dock shell whether its controls are ready
 * to submit (used by `engine` fields while provider status settles).
 */
export const CardDockReadyContext = createContext<((ready: boolean) => void) | undefined>(undefined)

const WIDE_FIELD_TYPES: ReadonlySet<CardField['type']> = new Set(['display', 'single_select', 'multi_select', 'engine'])

function isWideField(field: CardField): boolean {
  return WIDE_FIELD_TYPES.has(field.type) || (field.type === 'text' && field.multiline === true)
}

function isMissingText(field: Extract<CardField, { type: 'text' }>, values: Record<string, unknown>): boolean {
  const value = values[field.id]
  return field.required === true && (typeof value !== 'string' || value.trim().length === 0)
}

/** Phone: one preview row for the detail fields; the fields themselves are edited in a bottom sheet. */
function CardDetailSheet({
  cardTitle,
  fields,
  values,
  disabled,
  renderControl,
}: {
  cardTitle: string
  fields: Extract<CardField, { type: 'text' }>[]
  values: Record<string, unknown>
  disabled: boolean
  renderControl: (field: CardField, multilineRows?: number) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const previewRef = useRef<HTMLButtonElement>(null)
  const first = fields[0]!
  const firstValue = values[first.id]
  const preview = typeof firstValue === 'string' && firstValue.trim().length > 0 ? firstValue : undefined
  const missing = fields.some((field) => isMissingText(field, values))
  return (
    <>
      <button
        type="button"
        ref={previewRef}
        data-slot="card-detail-preview"
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => setOpen(true)}
        className="flex min-h-tap w-full min-w-0 items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-start focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link-foreground disabled:opacity-50"
      >
        <span className="min-w-0 flex-1">
          <span className="block text-xs leading-tight font-normal text-muted-foreground">
            {first.label}
            {missing ? <span className="text-semantic-amber" aria-hidden="true"> *</span> : null}
          </span>
          <span className={cn('line-clamp-2 text-xs leading-snug font-normal break-words', preview ? 'text-foreground' : 'text-muted-foreground')}>
            {preview ?? first.placeholder ?? 'Empty'}
          </span>
        </span>
        <PencilIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side="bottom"
          showCloseButton={false}
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            // The preview row is a plain button, not a SheetTrigger: Radix has no trigger to refocus.
            if (previewRef.current?.isConnected) {
              event.preventDefault()
              previewRef.current.focus()
            }
          }}
          className="max-h-[88dvh] gap-0 rounded-t-2xl pt-2"
        >
          <div className="px-4 pt-2 pb-3">
            <SheetTitle className="text-[15px]">{cardTitle}</SheetTitle>
          </div>
          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-4 pb-3">
            {fields.map((field) => renderControl(field, field.multiline ? 8 : undefined))}
          </div>
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-3">
            <Button type="button" size="sm" variant="outline" onClick={() => setOpen(false)}>Done</Button>
          </div>
        </SheetContent>
      </Sheet>
    </>
  )
}

export function CardFieldsGrid({
  cardId,
  cardTitle,
  fields,
  values,
  disabled,
  projectId,
  compact,
  onFieldChange,
  onEngineReady,
}: {
  cardId?: string | undefined
  cardTitle: string
  fields: readonly CardField[]
  values: Record<string, unknown>
  disabled: boolean
  projectId: string | undefined
  compact: boolean
  onFieldChange: (fieldId: string, next: unknown) => void
  onEngineReady: (fieldId: string, ready: boolean) => void
}) {
  const renderControl = (field: CardField, multilineRows?: number) => (
    <div key={field.id} data-field-id={field.id} className="min-w-0">
      <CardFieldControl
        field={field}
        value={values[field.id]}
        disabled={disabled}
        multilineRows={multilineRows}
        projectId={projectId}
        engineDraftKey={cardId ? `${cardId}:${field.id}` : undefined}
        onChange={(next) => onFieldChange(field.id, next)}
        onReadyChange={(ready) => onEngineReady(field.id, ready)}
      />
    </div>
  )
  return (
    <div data-slot="card-fields" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {layoutCardFields(fields, compact).map((item) => {
        if (item.kind === 'toggles') {
          return (
            <div key={`toggles:${item.fields[0]!.id}`} data-slot="card-toggles" className="min-w-0 divide-y divide-border sm:col-span-2">
              {item.fields.map((field) => renderControl(field))}
            </div>
          )
        }
        if (item.kind === 'detail') {
          return (
            <div key={`detail:${item.fields[0]!.id}`} className="min-w-0 sm:col-span-2">
              <CardDetailSheet
                cardTitle={cardTitle}
                fields={item.fields}
                values={values}
                disabled={disabled}
                renderControl={renderControl}
              />
            </div>
          )
        }
        return (
          <div key={item.field.id} className={cn('min-w-0', isWideField(item.field) && 'sm:col-span-2')}>
            {renderControl(item.field)}
          </div>
        )
      })}
    </div>
  )
}

function FieldsCardView({
  card,
  fields,
  values,
  setValue,
  busy,
  projectId,
  compact,
}: CardViewProps<Record<string, never>>) {
  const reportReady = useContext(CardDockReadyContext)
  const [engineReady, setEngineReady] = useState<Record<string, boolean>>({})
  const allReady = !fields.some((field) => field.type === 'engine' && engineReady[field.id] !== true)

  useEffect(() => {
    reportReady?.(allReady)
    return () => reportReady?.(true)
  }, [reportReady, allReady])

  if (fields.length === 0) return null
  return (
    <CardFieldsGrid
      cardId={card.id}
      cardTitle={card.title}
      fields={fields}
      values={values}
      disabled={busy}
      projectId={projectId}
      compact={compact}
      onFieldChange={setValue}
      onEngineReady={(fieldId, ready) =>
        setEngineReady((prev) => (prev[fieldId] === ready ? prev : { ...prev, [fieldId]: ready }))
      }
    />
  )
}

export const fieldsView: CardViewDefinition<Record<string, never>> = {
  id: 'fields',
  propsSchema: emptyCardViewPropsSchema,
  frame: 'dock',
  Open: FieldsCardView,
}
