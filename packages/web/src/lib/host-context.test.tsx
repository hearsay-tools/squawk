import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { setApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'
import { connectPreview } from '@/api/preview-socket'
import {
  __clearRememberedStatusesForTests, collectReferenceStatusEntries, refStatusKey,
  rememberConflict, rememberStatus, REMEMBERED_CONFLICTS_STORAGE_KEY, REMEMBERED_STORAGE_KEY,
} from '@/api/reference-status-memory'
import { createTopicSocket } from '@/api/topic-socket'
import { previewAvailable } from '@/lib/capabilities'
import {
  deriveHostIdFromApiBase, getActiveHostId, getMainApiBaseUrl, getRouterBasename,
  hostHomeHref, hostProjectHref, initHostContext, isHostPrefixed, parseHostFromPathname, resetHostContextForTests,
} from '@/lib/host-context'
import { hostStorageKey, matchesHostStorageKey } from '@/lib/host-storage'
import {
  LAST_LOCATION_STORAGE_KEY, PROJECT_LOCATIONS_STORAGE_KEY,
  readStoredLastLocation, readStoredProjectLocation, writeStoredLastLocation, writeStoredProjectLocation,
} from '@/lib/last-location'
import { readStoredCollapsed, SIDEBAR_COLLAPSED_STORAGE_KEY, SIDEBAR_SECTIONS_STORAGE_KEY, writeStoredCollapsed } from '@/lib/sidebar-collapse'
import { TASK_LIST_FOLDS_STORAGE_KEY } from '@/lib/use-task-list-folds'
import { alreadyReloadedFor, reloadForVersion } from '@/lib/version-reload'
import { CopyAsCliCard } from '@/routes/automations/copy-as-cli-card'
import { fromDefinition } from '@/routes/automations/editor-draft'
import { readFollowupPrompt, readFollowupSelection, writeFollowupPrompt, writeFollowupSelection } from '@/routes/github/hand-to-agent-draft'
import { readDraft, resetDraft, writeDraft } from '@/routes/new-task-draft'
import { FileEntryView } from '@/routes/task-git/file-preview'
import { TaskLink } from '@/routes/task-thread/task-link'

afterEach(() => {
  cleanup(); resetDraft(); __clearRememberedStatusesForTests(); resetHostContextForTests()
  localStorage.clear(); sessionStorage.clear(); vi.unstubAllGlobals()
})

describe('host-context derivation', () => {
  it.each([
    { label: 'local root', pathname: '/', expected: null },
    { label: 'local project', pathname: '/p/demo/tasks/1', expected: null },
    { label: 'lookalike prefix', pathname: '/hosts/remote-b', expected: null },
    { label: 'host root without slash', pathname: '/h/remote-b', expected: { hostId: 'remote-b', basename: '/h/remote-b' } },
    { label: 'host root with slash', pathname: '/h/remote-b/', expected: { hostId: 'remote-b', basename: '/h/remote-b' } },
    { label: 'host deep route', pathname: '/h/remote-b/p/demo/tasks/1', expected: { hostId: 'remote-b', basename: '/h/remote-b' } },
  ])('parses $label', ({ pathname, expected }) => {
    expect(parseHostFromPathname(pathname)).toEqual(expected)
  })

  it.each([
    { label: 'local default', pathname: '/p/demo/', mainApiBase: '', hostId: null, basename: undefined, apiBase: '', mainBase: '' },
    { label: 'remote host', pathname: '/h/remote-b/p/demo/', mainApiBase: '', hostId: 'remote-b', basename: '/h/remote-b', apiBase: '/api/v1/hosts/remote-b', mainBase: '' },
    { label: 'remote with origin', pathname: '/h/remote-b/', mainApiBase: 'https://ops.example/sub/', hostId: 'remote-b', basename: '/h/remote-b', apiBase: 'https://ops.example/sub/api/v1/hosts/remote-b', mainBase: 'https://ops.example/sub' },
  ])('initializes context for $label', ({ pathname, mainApiBase, hostId, basename, apiBase, mainBase }) => {
    expect(initHostContext({ pathname, mainApiBase })).toEqual({ hostId, basename, apiBase, mainApiBase: mainBase })
    expect(getActiveHostId()).toBe(hostId)
    expect(getRouterBasename()).toBe(basename)
    expect(getMainApiBaseUrl()).toBe(mainBase)
    expect(isHostPrefixed()).toBe(hostId !== null)
    expect(deriveHostIdFromApiBase(apiBase)).toBe(hostId)
  })

  it('formats host home and project hrefs', () => {
    expect(hostHomeHref(null)).toBe('/')
    expect(hostHomeHref('remote-b')).toBe('/h/remote-b/')
    expect(hostProjectHref(null, 'demo')).toBe('/p/demo/')
    expect(hostProjectHref('remote-b', 'demo')).toBe('/h/remote-b/p/demo/')
  })
})

describe('host-storage isolation', () => {
  it('keeps local keys bare and scopes remote keys (including folds, sidebar sections, and reference-status session memory)', () => {
    expect(hostStorageKey(LAST_LOCATION_STORAGE_KEY)).toBe(LAST_LOCATION_STORAGE_KEY)
    expect(hostStorageKey(REMEMBERED_STORAGE_KEY)).toBe(REMEMBERED_STORAGE_KEY)
    setApiBaseUrl('/api/v1/hosts/remote-b')
    expect(hostStorageKey(LAST_LOCATION_STORAGE_KEY)).toBe(`cez-host:remote-b:${LAST_LOCATION_STORAGE_KEY}`)
    expect(hostStorageKey(REMEMBERED_STORAGE_KEY)).toBe(`cez-host:remote-b:${REMEMBERED_STORAGE_KEY}`)
    expect(hostStorageKey(REMEMBERED_CONFLICTS_STORAGE_KEY)).toBe(`cez-host:remote-b:${REMEMBERED_CONFLICTS_STORAGE_KEY}`)
    expect(matchesHostStorageKey('cez-host:remote-b:cez-new-task-draft:demo', 'cez-new-task-draft', true)).toBe(true)
    expect(matchesHostStorageKey('cez-theme', 'cez-new-task-draft', true)).toBe(false)
  })

  it('isolates per-server client state across local, host a, and host b', () => {
    // Local
    writeStoredLastLocation({ projectId: 'demo', pathname: '/p/demo/git' }); writeStoredProjectLocation({ projectId: 'demo', pathname: '/p/demo/skills' })
    writeDraft({ ...readDraft('demo'), text: 'local draft', runner: 'claude', planFirst: true }, 'demo')
    writeStoredCollapsed({ demo: true }, SIDEBAR_COLLAPSED_STORAGE_KEY); writeStoredCollapsed({ active: true }, SIDEBAR_SECTIONS_STORAGE_KEY); writeStoredCollapsed({ review: true }, TASK_LIST_FOLDS_STORAGE_KEY)
    writeFollowupSelection({ workflow: 'local-wf', skills: [] }); writeFollowupPrompt('https://github.com/o/r/issues/1', 'local prompt'); reloadForVersion('0.19.0', () => {})

    // Host A
    setApiBaseUrl('/api/v1/hosts/host-a')
    expect(readStoredLastLocation()).toBeNull(); expect(readStoredProjectLocation('demo')).toBeNull(); expect(readDraft('demo')).toMatchObject({ text: '', planFirst: false })
    expect(readStoredCollapsed(SIDEBAR_COLLAPSED_STORAGE_KEY)).toEqual({}); expect(readStoredCollapsed(SIDEBAR_SECTIONS_STORAGE_KEY)).toEqual({}); expect(readStoredCollapsed(TASK_LIST_FOLDS_STORAGE_KEY)).toEqual({})
    expect(readFollowupSelection().workflow).toBeNull(); expect(readFollowupPrompt('https://github.com/o/r/issues/1')).toBe(''); expect(alreadyReloadedFor('0.19.0')).toBe(false)
    writeStoredLastLocation({ projectId: 'demo', pathname: '/p/demo/tasks/a1' })
    writeDraft({ ...readDraft('demo'), text: 'draft on a', runner: 'codex', model: 'gpt-5' }, 'demo')
    writeStoredCollapsed({ active: true }, SIDEBAR_SECTIONS_STORAGE_KEY); writeStoredCollapsed({ done: true }, TASK_LIST_FOLDS_STORAGE_KEY)
    writeFollowupSelection({ workflow: 'wf-a', skills: [{ id: 's-a' }] })
    const prKey = refStatusKey({ projectId: 'shop', kind: 'PR', number: 7 }); rememberStatus(prKey, 'merged'); rememberConflict(prKey, true)

    // Host B must not see Host A's drafts, folds, or remembered PR status/conflict for identical projectId
    setApiBaseUrl('/api/v1/hosts/host-b')
    expect(readStoredLastLocation()).toBeNull(); expect(readDraft('demo')).toMatchObject({ text: '', runner: null })
    expect(readStoredCollapsed(SIDEBAR_SECTIONS_STORAGE_KEY)).toEqual({}); expect(readStoredCollapsed(TASK_LIST_FOLDS_STORAGE_KEY)).toEqual({})
    expect(collectReferenceStatusEntries([{ projectId: 'shop', prs: [7], issues: [] }], [{ data: { available: false, reason: 'no forge', recheckAfterMs: null }, isError: false, error: null }]).get(prKey)).toEqual({ state: 'unavailable', reason: 'no forge' })

    // Local keys remained exact bare keys; Host A still holds its own values
    setApiBaseUrl('')
    expect(localStorage.getItem(LAST_LOCATION_STORAGE_KEY)).toContain('/p/demo/git'); expect(localStorage.getItem(PROJECT_LOCATIONS_STORAGE_KEY)).toContain('/p/demo/skills')
    expect(localStorage.getItem(SIDEBAR_SECTIONS_STORAGE_KEY)).toContain('"active":true'); expect(localStorage.getItem(TASK_LIST_FOLDS_STORAGE_KEY)).toContain('"review":true'); expect(readDraft('demo').text).toBe('local draft')
    setApiBaseUrl('/api/v1/hosts/host-a')
    expect(readDraft('demo')).toMatchObject({ text: 'draft on a', model: 'gpt-5' }); expect(readStoredCollapsed(TASK_LIST_FOLDS_STORAGE_KEY)).toEqual({ done: true }); expect(readFollowupSelection().workflow).toBe('wf-a')
  })
})

describe('sockets, preview, CLI copy, and router basename links under a host prefix', () => {
  it('blocks topic WebSocket, preview socket, and preview capability under a host prefix', () => {
    const wsCtor = vi.fn()
    vi.stubGlobal('WebSocket', wsCtor)
    expect(previewAvailable({ capabilities: { preview: true } })).toBe(true)
    // hearsay-tools/squawk#5312: Preview off or the feature absent hides it like a missing health.
    expect(previewAvailable({ capabilities: { preview: false } })).toBe(false)
    expect(previewAvailable({ capabilities: {} })).toBe(false)
    expect(previewAvailable(undefined)).toBe(false)

    setApiBaseUrl('/api/v1/hosts/remote-b')
    expect(previewAvailable({ capabilities: { preview: true } })).toBe(false)

    const onRefused = vi.fn()
    const release = createTopicSocket(undefined, { onRefused }).subscribe('health', () => {})
    expect(onRefused).toHaveBeenCalledTimes(1)
    expect(wsCtor).not.toHaveBeenCalled()
    release()

    const onTransport = vi.fn()
    const preview = connectPreview({ projectId: 'demo', runId: 'run-1' }, { onFrame: () => {}, onMessage: () => {}, onTransport })
    expect(onTransport).toHaveBeenCalledWith('blocked')
    expect(wsCtor).not.toHaveBeenCalled()
    preview.close()
  })

  it('prefixes TaskLink/ReaderLink hrefs with router basename and hides CopyAsCliCard command under a host prefix', () => {
    initHostContext({ pathname: '/h/remote-b/p/demo/tasks/run-1' })
    render(
      <MemoryRouter basename="/h/remote-b" initialEntries={['/h/remote-b/p/demo/tasks/run-1']}>
        <TaskLink href="/p/demo/tasks/run-1/files?path=README.md" internal>README.md</TaskLink>
        <FileEntryView
          runId="run-1" displayPath="report.html" documentPreview
          readerHref="/p/demo/tasks/run-1/report?path=report.html"
          entry={{ type: 'file', path: 'report.html', content: '<h1>hi</h1>', size: 11, binary: false, tooLarge: false }}
        />
        <CopyAsCliCard draft={fromDefinition()} saveLabel="Create automation" editing={false} />
      </MemoryRouter>,
    )
    expect(screen.getByRole('link', { name: 'README.md' }).getAttribute('href')).toBe('/h/remote-b/p/demo/tasks/run-1/files?path=README.md')
    expect(screen.getByRole('link', { name: 'Open reader' }).getAttribute('href')).toBe('/h/remote-b/p/demo/tasks/run-1/report?path=report.html')
    expect(screen.getByText('Run automation CLI commands on that machine.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
  })
})
