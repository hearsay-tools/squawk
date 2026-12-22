import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import type { CardField } from '@open-mercato/cezar-api-client'
import { emptyCardViewPropsSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { CardFieldControl } from '@/components/supervisor-card-fields'
import { advancedFieldsSummary, drawsAsSelect, hasMissingRequiredField, layoutCardFields } from '@/lib/supervisor-cards'
import { cn } from '@/lib/utils'
import { CardOptions } from './card-options'
import type { CardViewDefinition, CardViewProps } from './types'

/**
 * Allows a `frame: 'dock'` view to tell the shared dock shell whether its controls are ready
 * to submit (used by `engine` fields while provider status settles).
 */
export const CardDockReadyContext = createContext<((ready: boolean) => void) | undefined>(undefined)

const WIDE_FIELD_TYPES: ReadonlySet<CardField['type']> = new Set(['display', 'multi_select', 'engine'])

/** A field that spans the grid from `sm`; a choice drawn as the shared select takes one column. */
function isWideField(field: CardField): boolean {
  if (field.type === 'single_select') return !drawsAsSelect(field)
  return WIDE_FIELD_TYPES.has(field.type) || (field.type === 'text' && field.multiline === true)
}

/** The disclosure's label when the descriptor names none. */
const DEFAULT_ADVANCED_LABEL = 'More options'

/**
 * The `fields` view's grid. Fields without `advanced` draw in order; a run of toggles sits side
 * by side from `sm`. Every `advanced` field goes into one disclosure after them, closed unless
 * a required advanced field is empty when the card opens.
 */
export function CardFieldsGrid({
  cardId,
  fields,
  advancedLabel,
  values,
  disabled,
  projectId,
  onFieldChange,
  onEngineReady,
}: {
  cardId?: string | undefined
  fields: readonly CardField[]
  advancedLabel?: string | undefined
  values: Record<string, unknown>
  disabled: boolean
  projectId: string | undefined
  onFieldChange: (fieldId: string, next: unknown) => void
  onEngineReady: (fieldId: string, ready: boolean) => void
}) {
  const renderControl = (field: CardField) => (
    <div key={field.id} data-field-id={field.id} className="min-w-0">
      <CardFieldControl
        field={field}
        value={values[field.id]}
        disabled={disabled}
        projectId={projectId}
        engineDraftKey={cardId ? `${cardId}:${field.id}:${field.label}` : undefined}
        onChange={(next) => onFieldChange(field.id, next)}
        onReadyChange={(ready) => onEngineReady(field.id, ready)}
      />
    </div>
  )
  const folded = fields.filter((field) => field.advanced === true)
  return (
    <div data-slot="card-fields" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {layoutCardFields(fields.filter((field) => field.advanced !== true)).map((item) => {
        if (item.kind === 'toggles') {
          return (
            <div key={`toggles:${item.fields[0]!.id}`} data-slot="card-toggles" className="grid min-w-0 grid-cols-1 gap-x-4 divide-y divide-border sm:col-span-2 sm:grid-cols-2 sm:divide-y-0">
              {item.fields.map((field) => renderControl(field))}
            </div>
          )
        }
        return (
          <div key={item.field.id} className={cn('min-w-0', isWideField(item.field) && 'sm:col-span-2')}>
            {renderControl(item.field)}
          </div>
        )
      })}
      {folded.length > 0 ? (
        <AdvancedFields label={advancedLabel} fields={folded} values={values} renderControl={renderControl} />
      ) : null}
    </div>
  )
}

function AdvancedFields({
  label,
  fields,
  values,
  renderControl,
}: {
  label: string | undefined
  fields: readonly CardField[]
  values: Record<string, unknown>
  renderControl: (field: CardField) => ReactNode
}) {
  const [openAtMount] = useState(() => hasMissingRequiredField(fields, values))
  return (
    <CardOptions
      slot="card-options"
      summarySlot="card-options-summary"
      label={label ?? DEFAULT_ADVANCED_LABEL}
      summary={advancedFieldsSummary(fields, values)}
      open={openAtMount}
      className="sm:col-span-2"
      bodyClassName="grid grid-cols-1 gap-2 sm:grid-cols-2"
    >
      {fields.map((field) => (
        <div key={field.id} className={cn('min-w-0', isWideField(field) && 'sm:col-span-2')}>
          {renderControl(field)}
        </div>
      ))}
    </CardOptions>
  )
}

function FieldsCardView({
  card,
  fields,
  advancedLabel,
  values,
  setValue,
  busy,
  projectId,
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
      fields={fields}
      advancedLabel={advancedLabel}
      values={values}
      disabled={busy}
      projectId={projectId}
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
