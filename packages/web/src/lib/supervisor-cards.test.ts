// @vitest-environment node
// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { describe, expect, it } from 'vitest'
import type { CardField, SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import { ApiError } from '@/api/client'
import {
  barrierCounterLabel,
  cardLinkPill,
  describeCardActionError,
  describeResumeRefusal,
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
    expect(submitButtonLabel(always('start_task'), 'review')).toBe('Start & continue')
    expect(submitButtonLabel(always('merge_pr'), 'failed')).toBe('Merge & continue')
    expect(submitButtonLabel(always('merge_pr'), 'done', { fields: [], submitLabel: 'Merge & continue' })).toBe('Merge & continue')
    expect(submitButtonLabel(always('question'), 'done')).toBe('Answer & continue')
    expect(submitButtonLabel(always('manual'), 'running')).toBe('Done')
    expect(submitButtonLabel(always('manual'), 'cancelled')).toBe('Done')
    expect(submitButtonLabel({ kind: 'manual', notify: 'while-open' }, 'done')).toBe('Done')
    expect(submittingButtonLabel(always('manual'), 'done')).toBe('Continuing…')
    expect(submittingButtonLabel({ notify: 'while-open' }, 'done')).toBe('Submitting…')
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

  it('lays out detail fields as one item on a phone and groups consecutive toggles', () => {
    const fields: CardField[] = [
      { id: 'task', type: 'text', label: 'Task', detail: true },
      { id: 'note', type: 'text', label: 'Note' },
      { id: 'title', type: 'text', label: 'Title', detail: true },
      { id: 'engine', type: 'engine', label: 'Agent' },
      { id: 'a', type: 'toggle', label: 'A' },
      { id: 'b', type: 'toggle', label: 'B' },
    ]
    expect(layoutCardFields(fields, false).map((item) => item.kind)).toEqual(['field', 'field', 'field', 'field', 'toggles'])
    const phone = layoutCardFields(fields, true)
    expect(phone.map((item) => item.kind)).toEqual(['detail', 'field', 'field', 'toggles'])
    expect(phone[0]).toEqual({ kind: 'detail', fields: [fields[0], fields[2]] })
    expect(phone[3]).toMatchObject({ kind: 'toggles', fields: [{ id: 'a' }, { id: 'b' }] })
  })
})
