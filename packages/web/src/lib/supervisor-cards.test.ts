// @vitest-environment node
// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { describe, expect, it } from 'vitest'
import type { CardField, SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import { ApiError } from '@/api/client'
import {
  advancedFieldsSummary,
  barrierCounterLabel,
  cardFormValues,
  cardLinkPill,
  describeCardActionError,
  describeResumeRefusal,
  drawsAsSelect,
  groupOpenCards,
  hasMissingRequiredField,
  engineFieldDefaults,
  initialCardValues,
  layoutCardFields,
  sameEngineValue,
  submitButtonLabel,
  submittingButtonLabel,
} from './supervisor-cards'

const CARD_OPEN: SupervisorCard['phase'] = 'open'
const makeCard = (over: Partial<SupervisorCard> = {}): SupervisorCard => ({
  id: '00000000-0000-4000-8000-000000000001',
  kind: 'manual',
  authority: 'supervisor',
  blocking: false,
  notify: 'while-open',
  phase: CARD_OPEN,
  title: 'Verify rollout',
  payload: {},
  createdAt: '2025-12-06T10:00:00.000Z',
  updatedAt: '2025-12-06T10:00:00.000Z',
  createdByRunId: 'run-1',
  ...over,
})

describe('cardFormValues', () => {
  const options = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]
  const newOptions = [{ value: 'a', label: 'Not A' }, { value: 'c', label: 'C' }]
  const text = { type: 'text', id: 'f', label: 'Name', defaultValue: 'old' } satisfies CardField
  const single = { type: 'single_select', id: 'f', label: 'Target', options, defaultValue: 'a' } satisfies CardField
  const multi = { type: 'multi_select', id: 'f', label: 'Checks', options, defaultValues: ['a'] } satisfies CardField
  const toggle = { type: 'toggle', id: 'f', label: 'Delete the branch', defaultValue: false } satisfies CardField
  const engine = { type: 'engine', id: 'f', label: 'Engine', runner: 'claude' } satisfies CardField

  const rows: Array<[string, CardField, unknown, CardField, unknown]> = [
    ['typed text, when the label and default change', text, 'typed', { ...text, label: 'Task name', defaultValue: 'new' }, 'typed'],
    ['text typed back to the old default', text, 'old', { ...text, defaultValue: 'new' }, 'old'],
    ['cleared text', text, '', { ...text, defaultValue: 'new' }, ''],
    ['a choice, when only the default changes', single, 'b', { ...single, defaultValue: 'b' }, 'b'],
    ['typed text in a choice whose options change', { ...single, allowFreeText: true }, 'mine', { ...single, options: newOptions, allowFreeText: true }, 'mine'],
    ['typed text in a list whose options change', { ...multi, allowFreeText: true }, ['b', 'mine'], { ...multi, options: newOptions, defaultValues: ['c'], allowFreeText: true }, ['c', 'mine']],
    ['an emptied list', multi, [], { ...multi, defaultValues: ['b'] }, []],
    ['a toggle, when only the default changes', toggle, true, { ...toggle }, true],
    ['an engine pick', engine, { runner: 'codex' }, { ...engine, runner: 'pi' }, { runner: 'codex' }],
  ]
  it.each(rows)('keeps %s', (_name, was, value, now, expected) => {
    expect(cardFormValues([now], { f: { field: was, value } })).toEqual({ f: expected })
  })

  const replaced: Array<[string, CardField, unknown, CardField, unknown]> = [
    ['an engine that only reports its old default', engine, { runner: 'claude' }, { ...engine, runner: 'pi' }, { runner: 'pi' }],
    ['a choice with other options', single, 'b', { ...single, options: newOptions, defaultValue: 'c' }, 'c'],
    ['a choice with another label', single, 'b', { ...single, label: 'Source' }, 'a'],
    ['typed text in a choice that takes no text now', { ...single, allowFreeText: true }, 'mine', { ...single, options: newOptions, defaultValue: 'c' }, 'c'],
    ['a list with other options', multi, ['b'], { ...multi, options: newOptions, defaultValues: ['c'] }, ['c']],
    ['a toggle with another label', toggle, true, { ...toggle, label: 'Skip the tests' }, false],
    ['a toggle with another description', toggle, true, { ...toggle, description: 'Also on the remote' }, false],
    ['an engine pick under another label', engine, { runner: 'codex' }, { ...engine, label: 'Reviewer' }, { runner: 'claude' }],
    ['a field of another type', text, 'typed', { ...toggle, defaultValue: true }, true],
  ]
  it.each(replaced)('takes the new default for %s', (_name, was, value, now, expected) => {
    expect(cardFormValues([now], { f: { field: was, value } })).toEqual(initialCardValues([now]))
    expect(cardFormValues([now], { f: { field: was, value } })).toMatchObject({ f: expected })
  })

  it('leaves out an edit whose field is gone', () => {
    expect(cardFormValues([{ ...text, id: 'g' }], { f: { field: text, value: 'typed' } })).toEqual({ g: 'old' })
  })
})

describe('supervisor-cards helpers', () => {
  it('groups open and submitting cards into blocking, operator, and supervisor buckets and drops closed cards', () => {
    const grouped = groupOpenCards([
      makeCard({ id: '00000000-0000-4000-8000-000000000001', phase: 'submitted' }),
      makeCard({ id: '00000000-0000-4000-8000-000000000002', authority: 'supervisor', blocking: false }),
      makeCard({ id: '00000000-0000-4000-8000-000000000003', kind: 'start_task', authority: 'operator', blocking: false, phase: 'submitting' }),
      makeCard({ id: '00000000-0000-4000-8000-000000000004', blocking: true }),
    ])
    expect(grouped.blocking.map((c) => c.id)).toEqual(['00000000-0000-4000-8000-000000000004'])
    expect(grouped.operator.map((c) => c.id)).toEqual(['00000000-0000-4000-8000-000000000003'])
    expect(grouped.supervisor.map((c) => c.id)).toEqual(['00000000-0000-4000-8000-000000000002'])
  })

  it('enforces Decision D1 button copy safety for notify: always on settled runs only', () => {
    const always = (kind: string) => ({ kind, notify: 'always' as const })
    expect(submitButtonLabel(always('manual'), 'done')).toBe('Done & continue')
    expect(submitButtonLabel(always('start_task'), 'review')).toBe('Start task & continue')
    expect(submitButtonLabel(always('merge_pr'), 'failed')).toBe('Merge & continue')
    expect(submitButtonLabel(always('merge_pr'), 'done', { fields: [], submitLabel: 'Merge & continue' })).toBe('Merge & continue')
    expect(submitButtonLabel(always('question'), 'done')).toBe('Answer & continue')
    expect(submitButtonLabel(always('manual'), 'running')).toBe('Done')
    expect(submitButtonLabel(always('manual'), 'cancelled')).toBe('Done')
    expect(submitButtonLabel({ kind: 'manual', notify: 'while-open' }, 'done')).toBe('Done')
    expect(submittingButtonLabel(always('manual'), 'done')).toBe('Continuing…')
    expect(submittingButtonLabel({ notify: 'while-open' }, 'done')).toBe('Submitting…')
  })

  it('only offers to continue a settled review when the operator returns work to the agent', () => {
    const card = makeCard({ kind: 'review_threads', notify: 'always' })
    const resolve = { 'choice:A': 'resolve', 'reply:A': 'return', 'choice:B': 'leave' }
    expect(submitButtonLabel(card, 'done', undefined, resolve)).toBe('Send choices')
    expect(submittingButtonLabel(card, 'done', resolve)).toBe('Submitting…')
    const mixed = { ...resolve, 'choice:B': 'return' }
    expect(submitButtonLabel(card, 'done', undefined, mixed)).toBe('Send choices & continue')
    expect(submittingButtonLabel(card, 'done', mixed)).toBe('Continuing…')
  })

  it('shows barrier counter only when more than one blocking card is open', () => {
    expect(barrierCounterLabel(0)).toBeUndefined()
    expect(barrierCounterLabel(1)).toBeUndefined()
    expect(barrierCounterLabel(2)).toBe('2 required before the task resumes')
    expect(barrierCounterLabel(3)).toBe('3 required before the task resumes')
  })

  it('extracts only safe HTTP(S) link pills', () => {
    expect(cardLinkPill({ payload: { url: 'https://github.com/hearsay-tools/squawk/pull/5073', linkLabel: 'PR #5073' } }))
      .toEqual({ href: 'https://github.com/hearsay-tools/squawk/pull/5073', label: 'PR #5073' })
    expect(cardLinkPill({ payload: { url: 'javascript:void(0)' } })).toBeUndefined()
    expect(cardLinkPill({ payload: {} })).toBeUndefined()
  })

  it('formats resume refusals, 409/offline errors, and required field validation', () => {
    expect(describeResumeRefusal('no_session', 'Deploy')).toContain('no resumable agent session')
    expect(describeResumeRefusal('cancelled', 'Deploy')).toContain('Cancelled tasks')
    expect(describeResumeRefusal('unavailable', 'Deploy')).toContain('currently unavailable')
    expect(describeCardActionError(new ApiError(409, 'busy', { code: 'card_already_submitting' }), 'submit')).toContain('already being submitted')
    expect(describeCardActionError(new ApiError(409, 'done', { code: 'card_already_submitted' }), 'submit')).toContain('already completed elsewhere')
    expect(describeCardActionError(new ApiError(409, 'blocked', { code: 'blocking_card' }), 'dismiss')).toContain('Required items cannot be dismissed')
    expect(describeCardActionError(new ApiError(409, 'Card is already dismissed.', { code: 'incompatible_state' }), 'dismiss')).toContain('Refreshing the task state now')
    expect(describeCardActionError(new ApiError(0, 'offline'), 'submit')).toContain('Your input is kept')
    const fields = [{ id: 'branch', type: 'text' as const, label: 'Branch', required: true }]
    expect(hasMissingRequiredField(fields, initialCardValues(fields))).toBe(true)
    expect(hasMissingRequiredField(fields, { branch: 'main' })).toBe(false)
  })

  it('seeds an engine field with its proposed defaults and compares engine values by key', () => {
    expect(initialCardValues([{ id: 'engine', type: 'engine', label: 'Agent', runner: 'codex', effort: 'high' }])).toEqual({ engine: { runner: 'codex', effort: 'high' } })
    expect(initialCardValues([{ id: 'engine', type: 'engine', label: 'Agent' }])).toEqual({ engine: {} })
    expect(engineFieldDefaults({ runner: 'claude', model: undefined, effort: undefined })).toEqual({ runner: 'claude' })
    expect(sameEngineValue({ runner: 'a' }, { runner: 'a' })).toBe(true)
    expect(sameEngineValue({ runner: 'a' }, { runner: 'a', model: 'm' })).toBe(false)
    expect(sameEngineValue(undefined, {})).toBe(true)
  })

  it('groups consecutive toggle fields into one item', () => {
    const fields: CardField[] = [
      { id: 'task', type: 'text', label: 'Task' },
      { id: 'engine', type: 'engine', label: 'Agent' },
      { id: 'a', type: 'toggle', label: 'A' },
      { id: 'b', type: 'toggle', label: 'B' },
    ]
    const items = layoutCardFields(fields)
    expect(items.map((item) => item.kind)).toEqual(['field', 'field', 'toggles'])
    expect(items[2]).toMatchObject({ kind: 'toggles', fields: [{ id: 'a' }, { id: 'b' }] })
  })

  it('draws a single_select as the shared select only without option descriptions and free text', () => {
    const options = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]
    expect(drawsAsSelect({ id: 's', type: 'single_select', label: 'Pick', options })).toBe(true)
    expect(drawsAsSelect({ id: 's', type: 'single_select', label: 'Pick', options, allowFreeText: false })).toBe(true)
    expect(drawsAsSelect({ id: 's', type: 'single_select', label: 'Pick', options, allowFreeText: true })).toBe(false)
    expect(drawsAsSelect({ id: 's', type: 'single_select', label: 'Pick', options: [{ value: 'a', label: 'A', description: 'First' }, options[1]!] })).toBe(false)
    expect(drawsAsSelect({ id: 'm', type: 'multi_select', label: 'Pick', options })).toBe(false)
    expect(drawsAsSelect({ id: 't', type: 'text', label: 'Pick' })).toBe(false)
  })

  it('summarizes the folded fields by their current non-empty values and shortens a git SHA and a pull request URL by shape', () => {
    const sha = 'abcdef0123456789abcdef0123456789abcdef01'
    const fields: CardField[] = [
      { id: 'one', type: 'text', label: 'One' },
      { id: 'two', type: 'text', label: 'Two' },
      { id: 'three', type: 'text', label: 'Three' },
      { id: 'four', type: 'text', label: 'Four' },
      { id: 'five', type: 'text', label: 'Five' },
    ]
    expect(advancedFieldsSummary(fields, {
      one: ' https://github.com/open-mercato/cezar/pull/5381 ',
      two: 'feature/fold',
      three: '   ',
      four: sha,
      five: sha.slice(0, 39),
    })).toBe(`open-mercato/cezar#5381 · feature/fold · ${sha.slice(0, 8)} · ${sha.slice(0, 39)}`)
    expect(advancedFieldsSummary(fields, {})).toBe('')
    expect(advancedFieldsSummary(fields, { one: 'https://github.com/open-mercato/cezar/issues/9' })).toBe('https://github.com/open-mercato/cezar/issues/9')
  })

  it('summarizes folded choices, toggles and display fields by what the reader sees', () => {
    const fields: CardField[] = [
      { id: 'pick', type: 'single_select', label: 'Pick', options: [{ value: 'squash', label: 'Squash' }] },
      { id: 'many', type: 'multi_select', label: 'Many', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
      { id: 'on', type: 'toggle', label: 'Is on' },
      { id: 'off', type: 'toggle', label: 'Is off' },
      { id: 'note', type: 'display', label: 'Note', value: 'Read me' },
      { id: 'agent', type: 'engine', label: 'Agent' },
    ]
    expect(advancedFieldsSummary(fields, { pick: 'squash', many: ['a', 'b'], on: true, off: false, agent: { runner: 'claude' } }))
      .toBe('Squash · A, B · Is on · Read me')
    expect(advancedFieldsSummary(fields, { pick: 'custom', many: ['b', 'own words'] })).toBe('custom · B, own words · Read me')
    expect(advancedFieldsSummary(fields, { pick: ' ', many: ['a', '  '] })).toBe('A · Read me')
  })
})
