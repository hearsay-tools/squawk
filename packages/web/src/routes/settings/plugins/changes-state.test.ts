// @vitest-environment jsdom -- a reload reads sessionStorage
// real-clock: the reducer reads no clock
import { afterEach, describe, expect, it } from 'vitest'
import type { PluginOperation, PluginOperationRequest, PluginReview } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { changeRequest, finishedReview, loadChanges, reduceChanges, reviewRequest, saveChanges, type ChangesEvent, type ChangesState } from './changes-state'
import { subjectOf } from './operation-text'
import { digestOf, NOTES_REVIEW } from './installed.testkit'

const AT = '2026-12-25T10:00:00.000Z'
const EMPTY: ChangesState = { operation: null, watched: null, lost: null, flow: null }

const running = (id: string, request: PluginOperationRequest): PluginOperation => ({ state: 'running', id, request, startedAt: AT })
const reviewed = (id: string, request: PluginOperationRequest, review: Partial<PluginReview> = {}): PluginOperation =>
  ({ state: 'succeeded', id, request, startedAt: AT, endedAt: AT, result: { kind: 'review', review: { ...NOTES_REVIEW, ...review } } })
const removed = (id: string, plugin = 'notes'): PluginOperation =>
  ({ state: 'succeeded', id, request: { action: 'remove', id: plugin }, startedAt: AT, endedAt: AT, result: { kind: 'removed', id: plugin } })

const failed = (id: string, request: PluginOperationRequest): PluginOperation =>
  ({ state: 'failed', id, request, startedAt: AT, endedAt: AT, error: { code: 'failed', text: 'no' } })

const after = (state: ChangesState, ...events: ChangesEvent[]) => events.reduce(reduceChanges, state)
const answered = (operation: PluginOperation | null): ChangesEvent => ({ type: 'answered', operation })
/** This tab asked for `request`, and the server accepted it as `id`. */
const start = (id: string, request: PluginOperationRequest): ChangesEvent[] => [{ type: 'requested', request }, { type: 'started', operation: running(id, request) }]

const A = { action: 'review-install', source: '@ann/a' } as const
const B = { action: 'review-install', source: 'https://github.com/ann/b', name: 'bee' } as const
const INSTALL = { action: 'install', source: '@ann/a', expectDigest: digestOf('a') } as const

afterEach(() => sessionStorage.clear())

describe('the digest of a change', () => {
  it.each([
    ['a, then b', [A, 'a'], [B, 'b'], { action: 'install', source: B.source, name: 'bee', expectDigest: digestOf('b') }],
    ['b, then a', [B, 'b'], [A, 'a'], { action: 'install', source: A.source, expectDigest: digestOf('a') }],
  ] as const)('comes from the last review with its source and ID: %s', (_order, [first, firstDigest], [second, secondDigest], expected) => {
    const { flow } = after(EMPTY,
      ...start('1', first), answered(reviewed('1', first, { digest: digestOf(firstDigest) })), { type: 'closed' },
      ...start('2', second), answered(reviewed('2', second, { digest: digestOf(secondDigest) })))
    expect(changeRequest(finishedReview(flow!.operation)!)).toEqual(expected)
  })

  it('of an update names the installed plugin', () => {
    const request = { action: 'review-update', id: 'notes' } as const
    expect(changeRequest(finishedReview(reviewed('1', request))!)).toEqual({ action: 'update', id: 'notes', expectDigest: digestOf('a') })
  })

  it('never comes from another operation than a finished review', () => {
    expect(finishedReview(running('1', A))).toBeNull()
    expect(finishedReview(removed('1'))).toBeNull()
    expect(() => changeRequest(finishedReview(reviewed('1', INSTALL))!)).toThrow('install is not a review')
  })
})

describe('a new review', () => {
  it('keeps the chosen ID, and takes another one', () => {
    expect(reviewRequest({ action: 'install', source: '@ann/a', name: 'chosen' })).toEqual({ action: 'review-install', source: '@ann/a', name: 'chosen' })
    expect(reviewRequest({ action: 'install', source: '@ann/a', name: 'chosen' }, 'other')).toEqual({ action: 'review-install', source: '@ann/a', name: 'other' })
    expect(reviewRequest({ action: 'install', source: '@ann/a' })).toEqual(A)
    expect(reviewRequest({ action: 'update', id: 'notes' })).toEqual({ action: 'review-update', id: 'notes' })
  })
})

describe('an operation that the page followed', () => {
  it('is lost when the server restarts before its end', () => {
    const state = after(EMPTY, ...start('1', INSTALL), answered(null))
    expect(state.lost).toEqual({ cause: 'restart', subject: { action: 'install', source: '@ann/a' } })
    expect(state.flow?.gone).toBe('restart')
    expect(after(state, answered(null)).lost).toEqual(state.lost)
    expect(after(state, answered(running('2', A))).lost).toBeNull()
  })

  it('is lost when another operation replaced it before the page saw its end', () => {
    const state = after(EMPTY, ...start('1', INSTALL), answered(removed('2')))
    expect(state.lost?.cause).toBe('replaced')
    expect(state.flow?.gone).toBe('replaced')
  })

  it('leaves nothing when the server restarts after its end', () => {
    const remove = { action: 'remove', id: 'notes' } as const
    const state = after(EMPTY, ...start('1', remove), answered(removed('1')), answered(null))
    expect(state.lost).toBeNull()
    expect(state.operation).toBeNull()
  })

  it('counts when another tab started it, and an ended one that the page never saw run does not', () => {
    const remove = { action: 'remove', id: 'notes' } as const
    expect(after(EMPTY, answered(running('1', remove)), answered(removed('1'))).watched).toMatchObject({ id: '1', mine: false, ended: true })
    expect(after(EMPTY, answered(removed('1'))).watched).toBeNull()
  })

  it('keeps a review that ended while another tab changes a plugin', () => {
    const state = after(EMPTY, ...start('1', A), answered(reviewed('1', A)), answered(running('2', { action: 'remove', id: 'other' })))
    expect(finishedReview(state.flow!.operation)?.id).toBe('1')
    expect(state.flow?.gone).toBeNull()
  })
})

const REFUSED = { type: 'refused', text: 'busy' } as const
const removal = (id: string): ChangesEvent => ({ type: 'requested', request: { action: 'remove', id } })

describe('a refused start', () => {
  it('shows in the open review, and opens none for a removal', () => {
    expect(after(EMPTY, { type: 'requested', request: A }, REFUSED).flow?.refusal).toBe('busy')
    expect(after(EMPTY, removal('notes'), REFUSED).flow).toBeNull()
  })
})

const UPDATE_NOTES = { action: 'review-update', id: 'notes' } as const

describe('a finished review', () => {
  const REMOVE_OTHER = { action: 'remove', id: 'other' } as const
  const REMOVE_NOTES = { action: 'remove', id: 'notes' } as const
  const closed = after(EMPTY, ...start('1', UPDATE_NOTES), { type: 'closed' }, answered(reviewed('1', UPDATE_NOTES)))
  const open = after(closed, { type: 'opened' })
  /** The operation whose end the flow shows, and why the last start was refused. */
  const shown = ({ flow }: ChangesState) => flow && { id: flow.operation?.id, open: flow.open, action: flow.subject.action, refusal: flow.refusal }
  const kept = { id: '1', open: false, action: 'review-update', refusal: null }

  it.each<[string, ChangesEvent[]]>([
    ['this tab asks for a removal', [removal('other')]],
    ['the server refuses a removal', [removal('other'), REFUSED]],
    ['a removal runs', start('2', REMOVE_OTHER)],
    ['a removal ends', [...start('2', REMOVE_OTHER), answered(removed('2', 'other'))]],
    ['a removal fails', [...start('2', REMOVE_OTHER), answered(failed('2', REMOVE_OTHER))]],
    ['the server refuses the removal of its own plugin', [removal('notes'), REFUSED]],
    ['the removal of its own plugin fails', [...start('2', REMOVE_NOTES), answered(failed('2', REMOVE_NOTES))]],
    ['another tab starts an operation', [answered(running('2', A))]],
    ['the operation of another tab ends', [answered(running('2', A)), answered(reviewed('2', A))]],
    ['the server restarts', [answered(null)]],
    ['the cockpit loses the right to change plugins', [{ type: 'opened' }, { type: 'hidden' }]],
  ])('waits closed while %s', (_event, events) => {
    expect(shown(after(closed, ...events))).toEqual(kept)
  })

  it.each<[string, ChangesEvent[]]>([
    ['another tab starts an operation', [answered(running('2', A))]],
    ['the server restarts', [answered(null)]],
  ])('stays open while %s', (_event, events) => {
    expect(shown(after(open, ...events))).toEqual({ ...kept, open: true })
  })

  it.each([['install', A], ['update', UPDATE_NOTES]] as const)('comes back with the reason after a refused %s, and a reload finds it', (_action, request) => {
    const review = reviewed('1', request)
    const ready = after(EMPTY, ...start('1', request), answered(review))
    const refused = after(ready, { type: 'requested', request: changeRequest(finishedReview(review)!) }, REFUSED)
    expect(shown(refused)).toEqual({ id: '1', open: true, action: request.action, refusal: 'busy' })
    expect(changeRequest(finishedReview(refused.flow!.operation)!)).toEqual(changeRequest(finishedReview(review)!))
    saveChanges(refused)
    const loaded = loadChanges()
    expect(loaded.flow).toMatchObject({ id: '1', subject: subjectOf(request), open: true })
    expect(shown(after(loaded, answered(review)))).toEqual({ id: '1', open: true, action: request.action, refusal: null })
  })

  it('comes back closed when its window closed before the refusal', () => {
    const change = { action: 'update', id: 'notes', expectDigest: digestOf('a') } as const
    expect(shown(after(open, { type: 'requested', request: change }, { type: 'closed' }, REFUSED))).toEqual({ ...kept, refusal: 'busy' })
  })

  it.each<[string, ChangesEvent[]]>([
    ['the person closes it', [{ type: 'opened' }, { type: 'closed' }]],
    ['the removal of its own plugin succeeds', [...start('2', REMOVE_NOTES), answered(removed('2'))]],
    ['another tab removes its plugin', [answered(removed('2'))]],
    ['its plugin is removed while it is open', [{ type: 'opened' }, answered(removed('2'))]],
  ])('goes when %s', (_event, events) => {
    expect(after(closed, ...events).flow).toBeNull()
  })

  it.each<[string, ChangesEvent[], string]>([
    ['another review', start('2', A), 'review-install'],
    ['an accepted update', start('2', { action: 'update', id: 'notes', expectDigest: digestOf('a') }), 'update'],
  ])('gives its place to %s', (_event, events, action) => {
    expect(shown(after(open, ...events))).toEqual({ id: '2', open: true, action, refusal: null })
  })
})

describe('a reload of the tab', () => {
  it('finds its operation again and saves no digest', () => {
    const state = after(EMPTY, ...start('1', A), answered(reviewed('1', A)), ...start('2', INSTALL))
    saveChanges(state)
    expect(JSON.stringify({ ...sessionStorage })).not.toContain('sha256')
    const loaded = loadChanges()
    expect(loaded.operation).toBeUndefined()
    expect(loaded.watched).toMatchObject({ id: '2', mine: true, ended: false })
    expect(after(loaded, answered(running('2', INSTALL))).flow).toMatchObject({ id: '2', open: true, review: null })
    expect(after(loaded, answered(null)).lost?.cause).toBe('restart')
  })

  it('starts empty without a saved value, or with one that it cannot read', () => {
    expect(loadChanges()).toMatchObject({ watched: null, flow: null })
    sessionStorage.setItem('hsq:plugin-changes', '{')
    expect(loadChanges()).toMatchObject({ watched: null, flow: null })
  })

  it('drops the saved value when nothing is left to follow', () => {
    saveChanges(after(EMPTY, ...start('1', A)))
    expect(sessionStorage).toHaveLength(1)
    saveChanges(EMPTY)
    expect(sessionStorage).toHaveLength(0)
  })
})

it('keeps the selected entry through another review and confirmation', () => {
  const request = { action: 'review-update', id: 'notes', expectEntry: digestOf('b') } as const
  expect(reviewRequest(subjectOf(request))).toEqual(request)
  expect(changeRequest(finishedReview(reviewed('r', request))!)).toEqual({ ...request, action: 'update', expectDigest: NOTES_REVIEW.digest })
})

it('does not attach a refused review to a later removal', () => {
  const state = after(EMPTY, { type: 'requested', request: A }, { type: 'refused', text: 'No' }, { type: 'hidden' }, ...start('remove', { action: 'remove', id: 'notes' }))
  expect(state.flow).toBeNull()
})
