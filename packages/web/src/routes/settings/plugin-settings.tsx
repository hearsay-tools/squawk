import { useId, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  cockpitSettingsReadSchema, validSettingsNumber,
  type CockpitSettingsField as Field, type CockpitSettingsSection as Section, type CockpitSettingsEmbeddedField as Embedded,
} from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { getApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'
import { ApiError, errorFor, fetchOrThrow } from '@/api/client-core'
import { useHealth } from '@/api/queries'
import { OptionSelect } from '@/components/option-select'
import { Button } from '@/components/ui/button'
import { Disclosure, DisclosureContent, DisclosureTrigger } from '@/components/ui/disclosure'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toaster'
import { useSettingsFields } from '@/lib/capabilities'
import { PluginComponentHost } from '../plugin-screens/plugin-component-host'
import { useActiveProjectId } from '@/lib/project-router'
import { REMOTE_SETTINGS_ENABLE_COMMAND, RemoteSettingsNotice, useSettingsAdminRefresh } from './remote-settings-notice'
import { useSavedCue } from './save-cue'
import { SettingsField } from './settings-field'
import { ComponentDraftGate, useSettingsDraft } from './settings-save-bar'

type Values = Record<string, string | boolean | number | null>
// A number editor reports '' for both an incomplete number and an intentional
// clear. Keep validity alongside the text until the next input or Discard.
type Draft = { value: string; badInput: boolean }
type Drafts = Record<string, Draft>
type TypedField = Extract<Field, { type: 'number' | 'text' }>
type Place = Section | Embedded
type Source = { section: Extract<Place, { kind: 'fields' }>; read: string; write: string }
type Frame = { section: Place; projectId: string | null }

export function ProjectSettingsFields() {
  const fields = useSettingsFields()
  return fields?.map(field => <PluginSettings key={field.id} section={field} />) ?? null
}

export function PluginSettings({ section }: { section: Place }) {
  const active = useActiveProjectId()
  const global = 'scope' in section && section.scope === 'global'
  if (!global && !active) return null
  const frame = { section, projectId: global ? null : active }
  const key = JSON.stringify([getApiBaseUrl(), frame])
  return section.requiresSettingsAdmin
    ? <GuardedSettings key={key} {...frame} />
    : <SettingsBody key={key} {...frame} allowed />
}

function GuardedSettings(frame: Frame) {
  const refresh = useSettingsAdminRefresh()
  const allowed = useHealth().data?.capabilities?.settingsAdmin === true
  return <>
    {allowed ? <RemoteSettingsNotice risk="These settings affect the host" /> : (
      <p role="note">Read only. Run <code>{REMOTE_SETTINGS_ENABLE_COMMAND}</code> on the host to edit these settings.</p>
    )}
    <SettingsBody {...frame} allowed={allowed} refresh={refresh} />
  </>
}

function SettingsBody({ section, projectId, allowed, refresh }: Frame & { allowed: boolean; refresh?: (() => Promise<void>) | undefined }) {
  if (section.kind === 'component') {
    const component = <PluginComponentHost componentId={section.componentId} projectId={projectId}
      place={'scope' in section ? 'settings-section' : 'settings-field'} />
    if (!refresh) return component
    const rejected = (error: unknown) => { if (error instanceof ApiError && error.status === 409) void refresh() }
    return <ComponentDraftGate.Provider value={{ allowed, rejected }}>
      <fieldset disabled={!allowed} className="min-w-0">{component}</fieldset>
    </ComponentDraftGate.Provider>
  }
  // Bind both requests at render, not after a promise resolves in a different scope.
  const url = (path: string) => getApiBaseUrl() + path.replace(':projectId', encodeURIComponent(projectId ?? ''))
  return <SettingsLoader section={section} read={url(section.readRoute)} write={url(section.writeRoute)} allowed={allowed} refresh={refresh} />
}

async function request(url: string, init: RequestInit) {
  const result = await fetchOrThrow(url, { ...init, redirect: 'error' })
  if (!result.ok) throw errorFor(result.status, result.statusText, await result.text())
  return result
}

function SettingsLoader({ section, read, write, allowed, refresh }: Source & { allowed: boolean; refresh?: (() => Promise<void>) | undefined }) {
  const client = useQueryClient()
  const queryKey = ['plugin-settings', read, section] as const
  const query = useQuery({
    queryKey, gcTime: 0, retry: false,
    queryFn: async ({ signal }) => {
      const response = await request(read, { signal })
      const result = cockpitSettingsReadSchema(section.fields).safeParse(await response.json())
      if (!result.success) throw new Error('The plugin returned invalid settings.')
      return result.data
    },
  })
  if (!query.data) return query.error
    ? <div role="alert">{query.error.message} <Button onClick={() => void query.refetch()}>Retry</Button></div>
    : <p role="status">Loading settings…</p>
  const disabled = !allowed || query.data.editable === false
  async function save(values: Values) {
    if (disabled) throw new Error('These settings are read only.')
    const source = client.getQueryCache().find({ queryKey })
    try {
      await request(write, { method: section.writeMethod, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ values }) })
      if (!('scope' in section) || section.scope === 'project') {
        void client.invalidateQueries({ predicate: (entry) => entry.queryKey.length === 2 && entry.queryKey[1] === 'config' })
      }
      // A reconnect may have started a read before this acknowledgement. Cancel it
      // before merging the patch; never update a replacement query after navigation.
      if (!source || client.getQueryCache().find({ queryKey }) !== source) return
      void client.cancelQueries({ queryKey, exact: true })
      client.setQueryData<typeof query.data>(queryKey, current => current && ({
        ...current, values: { ...current.values, ...values },
      }))
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) void refresh?.()
      throw error
    }
  }
  return <SettingsForm fields={section.fields} saved={query.data.values} disabled={disabled} save={save} />
}

function validation(field: TypedField, value: string) {
  if (value.trim() === '' && field.required) return 'Enter a value.'
  if (field.type === 'text') return value.length > field.maxLength ? `Use at most ${field.maxLength} characters.` : undefined
  if (value !== '' && !validSettingsNumber(field, Number(value))) {
    return `Enter ${field.integer ? 'a whole number' : 'a number'} from ${field.min} to ${field.max}${field.step ? ` in steps of ${field.step}` : ''}.`
  }
  return undefined
}

function typedChanges(fields: Field[], saved: Values, drafts: Drafts) {
  const values: Values = {}
  const errors: Record<string, string> = {}
  for (const field of fields) {
    if (field.type !== 'number' && field.type !== 'text') continue
    const draft = drafts[field.id]
    if (!draft) continue
    if (draft.badInput) {
      errors[field.id] = 'Enter a valid number.'
      continue
    }
    const { value } = draft
    if (value === String(saved[field.id] ?? '')) continue
    const error = validation(field, value)
    if (error) errors[field.id] = error
    values[field.id] = field.type === 'text' ? value : value === '' ? null : Number(value)
  }
  return { values, errors }
}

function DraftRegistration(props: Parameters<typeof useSettingsDraft>[0]) {
  useSettingsDraft(props)
  return null
}

function SettingsForm({ fields, saved, disabled, save }: {
  fields: Field[]; saved: Values; disabled: boolean; save: (values: Values) => Promise<void>
}) {
  const [drafts, setDrafts] = useState<Drafts>({})
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  // Only edits that still differ from the latest read are drafts. Otherwise a
  // later reconnect could turn an already clean field back into an unsaved edit.
  const clean = Object.keys(drafts).filter(id => !drafts[id]?.badInput && drafts[id]?.value === String(saved[id] ?? ''))
  if (clean.length) {
    const remaining = { ...drafts }
    for (const id of clean) delete remaining[id]
    setDrafts(remaining)
  }
  const { values, errors } = typedChanges(fields, saved, drafts)
  const discard = () => { setDrafts({}); setFailure('') }
  // One write at a time. An instant change never sends, clears or resets typed fields.
  async function persist(patch: Values) {
    setBusy(true)
    try {
      await save(patch)
    } finally { setBusy(false) }
  }
  async function submit() {
    try { await persist(values); discard() } catch (error) {
      setFailure(error instanceof Error ? error.message : 'Could not save settings.')
      throw error
    }
  }
  const row = (field: Field) => {
    const locked = disabled || busy
    if (field.type === 'toggle' || field.type === 'select') {
      return <Instant key={field.id} field={field} disabled={locked} saved={saved} save={persist} />
    }
    return <Typed key={field.id} field={field} disabled={locked} value={drafts[field.id]?.value ?? String(saved[field.id] ?? '')}
      error={errors[field.id]} edit={value => { setDrafts({ ...drafts, [field.id]: value }); setFailure('') }} />
  }
  const advanced = fields.filter(f => f.advanced)
  return <div className="flex flex-col gap-4 md:gap-5">
    {fields.some(f => f.type === 'number' || f.type === 'text') && (
      <DraftRegistration dirty={Object.keys(values).length > 0 || Object.keys(errors).length > 0} busy={busy} invalid={disabled || Object.keys(errors).length > 0} save={submit} discard={discard} />
    )}
    {fields.filter(f => !f.advanced).map(row)}
    {advanced.length > 0 && <Disclosure>
      <DisclosureTrigger className="min-h-tap text-sm font-medium">More options</DisclosureTrigger>
      <DisclosureContent className="flex flex-col gap-6 pt-3">{advanced.map(row)}</DisclosureContent>
    </Disclosure>}
    {failure && <p role="alert" className="text-sm text-danger">{failure}</p>}
  </div>
}

function Instant({ field, saved, disabled, save }: {
  field: Extract<Field, { type: 'toggle' | 'select' }>; saved: Values; disabled: boolean; save: (patch: Values) => Promise<void>
}) {
  const cue = useSavedCue()
  const hintId = useId()
  const [pending, setPending] = useState<boolean | string>()
  const [confirmed, setConfirmed] = useState(false)
  const current = pending ?? saved[field.id]
  async function change(value: boolean | string) {
    setConfirmed(false)
    setPending(value)
    try { await save({ [field.id]: value }); setConfirmed(true); cue.flash() } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not save settings.', { tone: 'danger' })
    } finally { setPending(undefined) }
  }
  const common = { title: field.label, hint: field.hint, hintId, more: field.more, saved: confirmed && cue.saved }
  const control = { 'aria-label': field.label, 'aria-describedby': hintId, disabled }
  if (field.type === 'toggle') return <SettingsField {...common} toggle={
    <Switch {...control} checked={current === true} onCheckedChange={change} />
  } />
  return <SettingsField {...common}>
    <OptionSelect {...control} value={String(current ?? '')} options={field.options} onValueChange={change} placeholder="Choose an option" className="settings-select max-w-full" />
    {field.options.find(o => o.value === current)?.description}
  </SettingsField>
}

type NumberField = Extract<Field, { type: 'number' }>

// Use the decimal values the browser sees, including scientific notation.
function decimal(value: number) {
  const [mantissa = '', exponent = '0'] = String(value).split('e')
  const places = (mantissa.split('.')[1]?.length ?? 0) - Number(exponent)
  return { coefficient: BigInt(mantissa.replace('.', '')), places }
}

// For integer x, solve scale*x = anchor (mod step). Extended Euclid finds
// the stride and offset without walking the range or enumerating tiny steps.
function integerGrid(field: NumberField) {
  const low = BigInt(Math.max(Number.MIN_SAFE_INTEGER, Math.ceil(field.min)))
  const high = BigInt(Math.min(Number.MAX_SAFE_INTEGER, Math.floor(field.max)))
  if (low > high) return
  if (field.step === undefined) return { min: Number(low), max: Number(high), step: 1 }
  const anchor = decimal(field.min)
  const step = decimal(field.step)
  const places = Math.max(0, anchor.places, step.places)
  const scale = 10n ** BigInt(places)
  const start = anchor.coefficient * 10n ** BigInt(places - anchor.places)
  const increment = step.coefficient * 10n ** BigInt(places - step.places)
  let [gcd, remainder] = [scale, increment]
  let [inverse, next] = [1n, 0n]
  while (remainder !== 0n) {
    const quotient = gcd / remainder
    ;[gcd, remainder] = [remainder, gcd % remainder]
    ;[inverse, next] = [next, inverse - quotient * next]
  }
  if (start % gcd !== 0n) return
  const stride = increment / gcd
  const offset = (start / gcd * inverse - low) % stride
  const first = low + (offset + stride) % stride
  if (first > high) return
  const last = high - (high - first) % stride
  const min = Number(first)
  const max = Number(last)
  if (!validSettingsNumber(field, min) || !validSettingsNumber(field, max)) return
  if (min !== max && !Number.isSafeInteger(Number(stride))) return
  return { min, max, step: min === max ? 1 : Number(stride) }
}

function numberAttributes(field: NumberField) {
  if (!field.integer) return { min: field.min, max: field.max, step: field.step ?? 'any' }
  // No representable grid: keep manual entry and clearing, not a misleading spinner.
  return integerGrid(field) ?? {
    min: field.min, max: field.max, step: 'any',
    className: '[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none',
    onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') event.preventDefault()
    },
  }
}

function Typed({ field, disabled, value, error, edit }: {
  field: TypedField; disabled: boolean; value: string; error: string | undefined; edit: (draft: Draft) => void
}) {
  const id = useId()
  const hintId = `${id}-hint`
  const props = {
    id, value, disabled, required: field.required, placeholder: field.placeholder, 'aria-invalid': !!error,
    'aria-describedby': error ? `${hintId} ${id}-error` : hintId,
    // onChange misses invalid to cleared: the DOM value did not change.
    onInput: ({ currentTarget }: { currentTarget: HTMLInputElement | HTMLTextAreaElement }) =>
      edit({ value: currentTarget.value, badInput: currentTarget.validity.badInput }),
  }
  return <SettingsField title={field.label} hint={field.hint} more={field.more} controlId={id} hintId={hintId} reportsDirty>
    {field.type === 'number'
      ? <Input {...props} type="number" {...numberAttributes(field)} />
      : field.multiline ? <Textarea {...props} maxLength={field.maxLength} /> : <Input {...props} maxLength={field.maxLength} />}
    {error && <p id={`${id}-error`} className="text-xs text-danger">{error}</p>}
  </SettingsField>
}
