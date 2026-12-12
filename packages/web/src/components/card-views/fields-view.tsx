import { createContext, useContext, useEffect, useState } from 'react'
import type { CardField } from '@open-mercato/cezar-api-client'
import { emptyCardViewPropsSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { CardFieldControl } from '@/components/supervisor-card-fields'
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

export function CardFieldsGrid({
  cardId,
  fields,
  values,
  disabled,
  projectId,
  onFieldChange,
  onEngineReady,
}: {
  cardId?: string | undefined
  fields: readonly CardField[]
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
        engineDraftKey={cardId ? `${cardId}:${field.id}` : undefined}
        onChange={(next) => onFieldChange(field.id, next)}
        onReadyChange={(ready) => onEngineReady(field.id, ready)}
      />
    </div>
  )
  return (
    <div data-slot="card-fields" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {layoutCardFields(fields).map((item) => {
        if (item.kind === 'toggles') {
          return (
            <div key={`toggles:${item.fields[0]!.id}`} data-slot="card-toggles" className="min-w-0 divide-y divide-border sm:col-span-2">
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
