// @vitest-environment jsdom -- uses Testing Library renderHook, localStorage
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { ApiRun, PreviewServer } from '@open-mercato/cezar-api-client'
import type { ThreadPreviewServer } from '../thread-state'
import { PREVIEW_MEMORY_STORAGE_KEY, readPanePercent, readPreviewMemory, rememberPreview } from './preview-memory'
import { entryFor, opensDirectly, registrationEntry, restoredRequest, serverScript, serverStatus, usePreviewPane, usePreviewPaneState, worktreeRemoved, type PreviewPlace } from './preview-state'

const server: PreviewServer = {
  port: 5173, command: 'npm run dev -- --port 5173', cwd: '.', label: 'web',
  registeredAt: '2026-10-02T10:00:00.000Z', answeredAtRegistration: false,
}

function entry(state: ThreadPreviewServer['state'], extra: Partial<ThreadPreviewServer> = {}): ThreadPreviewServer {
  return { ...registrationEntry(server), state, ...extra }
}

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('preview server presentation', () => {
  it.each([
    ['registered', 'neutral', true, false, 'registered · not started'],
    ['adopted', 'neutral', false, false, 'was running when registered'],
    ['starting', 'pending', false, true, 'starting'],
    ['stalled', 'pending', false, false, 'stalled · port silent 2 min'],
    ['stopped', 'neutral', true, false, 'stopped'],
    ['unavailable', 'neutral', true, false, 'unavailable'],
  ] as const)('describes %s with its dot and text', (state, tone, ring, pulse, text) => {
    expect(serverStatus(entry(state))).toEqual({ tone, ring, pulse, text })
  })

  it('distinguishes a running registration, exit codes, idle stops and uptime', () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-02T10:02:00.000Z'))
    expect(serverStatus(entry('registered', { server: { ...server, answeredAtRegistration: true } }))).toEqual({ tone: 'neutral', ring: false, pulse: false, text: 'was running when registered' })
    expect(serverStatus(entry('exited', { stateAt: '' }))).toEqual({ tone: 'danger', ring: false, pulse: false, text: 'exited' })
    expect(serverStatus(entry('exited', { exitCode: 0 })).text).toBe('exited · code 0')
    expect(serverStatus(entry('stopped', { reason: 'idle' })).text).toBe('stopped after 15 min idle')
    expect(serverStatus(entry('up'))).toEqual({ tone: 'success', ring: false, pulse: false, text: 'up · 2m' })
    expect(serverStatus(entry('up', { stateAt: '' })).text).toBe('up')
  })

  it.each(['registered', 'adopted', 'starting', 'up', 'stalled', 'exited', 'stopped', 'unavailable'] as const)('opens %s directly only when it can load', state => {
    expect(opensDirectly(entry(state))).toBe(['adopted', 'starting', 'up'].includes(state))
    expect(opensDirectly(entry(state, { server: { ...server, answeredAtRegistration: true } }))).toBe(['registered', 'adopted', 'starting', 'up'].includes(state))
  })

  it('uses the matching event entry or the complete registration fallback', () => {
    const registered = { kind: 'preview-server', id: 'preview-server:5173', server, state: 'registered', stateAt: server.registeredAt }
    expect(registrationEntry(server)).toEqual(registered)
    expect(entryFor(server, undefined)).toEqual(registered)
    expect(entryFor(server, new Map([[3000, entry('up')]]))).toEqual(registered)
    const up = entry('up')
    expect(entryFor(server, new Map([[5173, up]]))).toBe(up)
    expect(serverScript('  npm run dev -- --port 5173 -- other ')).toBe('npm run dev')
    expect(serverScript('  node app.js  ')).toBe('node app.js')
  })
})

function run(extra: Partial<ApiRun> = {}): ApiRun {
  return makeRunRecord({ worktreePath: '/repo/task', ...extra })
}

it('detects absent and reclaimed worktrees without treating an ordinary run as removed', () => {
  expect(worktreeRemoved(run())).toBe(false)
  expect(worktreeRemoved(run({ worktreePath: undefined }))).toBe(true)
  expect(worktreeRemoved(run({ worktreeReclaimedAt: server.registeredAt }))).toBe(true)
  expect(worktreeRemoved(run({ delegation: { role: 'root', permissions: [], receipts: [] } }))).toBe(false)
})

it.each([false, true])('checks whether a destroyed worker retains its worktree: %s', kept => {
  const remaining = kept ? ['worktree' as const] : []
  const delegation: NonNullable<ApiRun['delegation']> = {
    role: 'worker', parentRunId: 'parent', permissions: [],
    workspace: { ownerRunId: 'worker', resourceId: 'workspace', kind: 'owned-isolated', path: '/repo/worker', branch: 'worker', baselineSha: 'a'.repeat(40) },
    destroy: { requestedAt: server.registeredAt, phase: 'complete', remaining: [...remaining] },
  }
  expect(worktreeRemoved(run({ delegation }))).toBe(!kept)
  const { destroy: _destroy, ...alive } = delegation
  expect(worktreeRemoved(run({ delegation: alive }))).toBe(false)
})

it('has no pane outside its provider', () => {
  expect(renderHook(() => usePreviewPane()).result.current).toBeNull()
})

describe('preview pane actions and restore', () => {
  it('asks for a server, saves its target, and drops the run when Preview leaves the screen', () => {
    const { result, rerender } = renderHook(({ place }: { place: PreviewPlace }) => usePreviewPaneState('a', place), { initialProps: { place: null as PreviewPlace } })
    expect(result.current).toMatchObject({ live: false, target: undefined, request: undefined, percent: 58 })
    act(() => result.current.ask({ port: 5173, run: true }))
    expect(result.current).toMatchObject({ port: 5173, target: { port: 5173 }, request: { port: 5173, run: true } })
    expect(readPreviewMemory('a')).toEqual({ target: { port: 5173 } })
    rerender({ place: 'main' })
    act(() => result.current.setLive(true))
    expect(result.current).toMatchObject({ live: true, request: { port: 5173, run: true } })
    rerender({ place: null })
    expect(result.current).toMatchObject({ live: false, port: 5173, request: { port: 5173, restored: true } })
    expect(result.current.request).not.toHaveProperty('run')
    rerender({ place: 'main' })
    expect(result.current.request).toEqual({ port: 5173, restored: true })
  })

  it.each([
    ['the whole page to the side pane', 'main', 'side'],
    ['the side pane to the whole page', 'side', 'main'],
  ] as const)('a move from %s remounts Preview: it drops the run and shows the target as it is now', (_name, from, to) => {
    const { result, rerender } = renderHook(({ place }: { place: PreviewPlace }) => usePreviewPaneState('a', place), { initialProps: { place: null as PreviewPlace } })
    act(() => result.current.ask({ port: 5173, run: true }))
    rerender({ place: from })
    expect(result.current.request).toEqual({ port: 5173, run: true })
    act(() => { result.current.setLive(true); result.current.setTarget({ url: 'http://localhost:5173/docs' }) })
    rerender({ place: to })
    expect(result.current).toMatchObject({ live: false, request: { url: 'http://localhost:5173/docs', restored: true } })
    expect(result.current.request).not.toHaveProperty('run')
  })

  it('keeps the target on an ask that names none, and leaving Preview restores what it shows', () => {
    const { result, rerender } = renderHook(({ place }: { place: PreviewPlace }) => usePreviewPaneState('a', place), { initialProps: { place: 'side' as PreviewPlace } })
    act(() => result.current.setTarget({ url: 'https://example.com' }))
    act(() => result.current.ask({}))
    expect(result.current.request).toEqual({})
    expect(result.current.target).toEqual({ url: 'https://example.com' })
    expect(result.current.port).toBeUndefined()
    expect(readPreviewMemory('a')?.target).toEqual({ url: 'https://example.com' })
    rerender({ place: null })
    expect(result.current.request).toEqual({ url: 'https://example.com', restored: true })
  })

  it('selects the agent, makes each request fresh, and saves target and width changes', () => {
    const { result } = renderHook(() => usePreviewPaneState('a', 'main'))
    act(() => result.current.ask({ agent: true }))
    expect(result.current.target).toEqual({ agent: true })
    expect(readPreviewMemory('a')).toEqual({ target: { agent: true } })
    const previous = result.current.request
    act(() => result.current.ask({ agent: true }))
    expect(result.current.request).not.toBe(previous)
    expect(result.current.request).toEqual(previous)
    act(() => result.current.setTarget(undefined))
    expect(result.current.target).toBeUndefined()
    expect(readPreviewMemory('a')).toEqual({})
    act(() => result.current.setPercent(41))
    expect(result.current.percent).toBe(41)
    expect(readPanePercent('a')).toBe(41)
    expect(readPanePercent('b')).toBe(41)
  })

  it('does not save an unscoped pane, but saves its width for new tasks', () => {
    const { result } = renderHook(() => usePreviewPaneState(undefined, 'main'))
    act(() => result.current.ask({ port: 5173 }))
    act(() => result.current.setPercent(43))
    expect(readPreviewMemory('undefined')).toBeUndefined()
    expect(readPanePercent(undefined)).toBe(43)
    expect(result.current.port).toBe(5173)
  })

  it.each([null, 'main', 'side'] as const)('restores the saved target and width with Preview at %s, without run approval', place => {
    rememberPreview('a', { target: { port: 5173 }, percent: 44 })
    const { result } = renderHook(() => usePreviewPaneState('a', place))
    expect(result.current).toMatchObject({ live: false, target: { port: 5173 }, port: 5173, request: { port: 5173, restored: true }, percent: 44 })
    expect(result.current.request).not.toHaveProperty('run')
  })

  it("restores an older entry's target whatever its open flag said: the route decides", () => {
    localStorage.setItem(PREVIEW_MEMORY_STORAGE_KEY, JSON.stringify({ a: { open: false, target: { agent: true }, at: 1 } }))
    const { result } = renderHook(() => usePreviewPaneState('a', null))
    expect(result.current).toMatchObject({ target: { agent: true }, request: { agent: true, restored: true } })
  })

  it('restores each task independently and resets live state on a scope switch', () => {
    rememberPreview('a', { target: { agent: true }, percent: 40 })
    rememberPreview('b', { target: { port: 3000 }, percent: 65 })
    rememberPreview('c', { percent: 50 })
    const { result, rerender } = renderHook(({ scope }) => usePreviewPaneState(scope, 'side'), { initialProps: { scope: 'a' } })
    act(() => { result.current.setLive(true); result.current.ask({ port: 5173, run: true }) })
    rerender({ scope: 'b' })
    expect(result.current).toMatchObject({ live: false, target: { port: 3000 }, port: 3000, request: { port: 3000, restored: true }, percent: 65 })
    rerender({ scope: 'c' })
    expect(result.current).toMatchObject({ live: false, target: undefined, port: undefined, request: undefined, percent: 50 })
    rerender({ scope: 'a' })
    expect(result.current).toMatchObject({ live: false, target: { port: 5173 }, request: { port: 5173, restored: true }, percent: 40 })
    expect(result.current.request).not.toHaveProperty('run')
  })
})

describe('restoredRequest', () => {
  it('shows a saved target again without run, and opens the chooser with none', () => {
    expect(restoredRequest(undefined)).toBeUndefined()
    expect(restoredRequest({ port: 5173 })).toEqual({ port: 5173, restored: true })
    expect(restoredRequest({ agent: true })).toEqual({ agent: true, restored: true })
    expect(restoredRequest({ url: 'https://example.com' })).toEqual({ url: 'https://example.com', restored: true })
  })
})
