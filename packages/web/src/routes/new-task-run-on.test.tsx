import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetToasts } from '@/components/ui/toaster'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { hostScopedStorageKey } from '@/lib/host-storage'

import {
  clearHostDraftHandoff,
  mergeHandoffIntoDraft,
  peekHostDraftHandoff,
  readDraft,
  resetDraft,
  writeDraft,
  writeVerifiedHostDraftHandoff,
} from './new-task-draft'
import {
  resolveRunOnTargets,
  setHostNavigatorForTests,
} from './new-task-run-on'
import {
  makeHost,
  makeProject,
  openRunOnMenu,
  renderComposerAt,
  serveRunOn,
  SHARED_IDENTITY,
  waitForRunOnPill,
} from './new-task-run-on.testkit'
import { PROVIDERS_NONE, textarea } from './new-task.testkit'

beforeEach(() => {
  resetDraft()
  resetHostContextForTests()
  setHostNavigatorForTests(null)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
})

afterEach(() => {
  cleanup()
  resetToasts()
  resetDraft()
  resetHostContextForTests()
  setHostNavigatorForTests(null)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('resolveRunOnTargets', () => {
  const local = makeProject('local-app', 'squawk')

  it.each([
    {
      key: 'hides with zero saved hosts',
      current: local,
      hosts: [],
      visible: false,
      connectedIds: [],
      unavailableIds: [],
    },
    {
      key: 'hides when local project has no repoIdentity',
      current: makeProject('local-only', 'local-only', { repoIdentity: undefined }),
      hosts: [makeHost('box-a', 'Box A', 'connected', [makeProject('p1', 'squawk')])],
      visible: false,
      connectedIds: [],
      unavailableIds: [],
    },
    {
      key: 'hides when no connected host matches repoIdentity (even if folder/id match)',
      current: local,
      hosts: [
        makeHost('box-a', 'Box A', 'connected', [
          makeProject('local-app', 'squawk', { repoIdentity: 'github.com/other/squawk' }),
        ]),
      ],
      visible: false,
      connectedIds: [],
      unavailableIds: [],
    },
    {
      key: 'hides when only disconnected hosts exist',
      current: local,
      hosts: [makeHost('box-off', 'Offline Box', 'unreachable', [])],
      visible: false,
      connectedIds: [],
      unavailableIds: [],
    },
    {
      key: 'omits connected host whose projects could not be read (null)',
      current: local,
      hosts: [makeHost('box-err', 'Unreadable Box', 'connected', null)],
      visible: false,
      connectedIds: [],
      unavailableIds: [],
    },
    {
      key: 'omits missing projects even when identity matches',
      current: local,
      hosts: [makeHost('box-a', 'Box A', 'connected', [makeProject('p1', 'squawk', { status: 'missing' })])],
      visible: false,
      connectedIds: [],
      unavailableIds: [],
    },
    {
      key: 'lists matching connected hosts alphabetically and keeps disconnected hosts unavailable while omitting unreadable hosts',
      current: local,
      hosts: [
        makeHost('box-z', 'Zulu', 'connected', [makeProject('z-proj', 'squawk-z')]),
        makeHost('box-err', 'Unreadable', 'connected', null),
        makeHost('box-off', 'Beta Offline', 'unreachable', []),
        makeHost('box-a', 'Alpha', 'connected', [makeProject('a-proj', 'squawk-a')]),
      ],
      visible: true,
      connectedIds: ['box-a:a-proj', 'box-z:z-proj'],
      unavailableIds: ['box-off'],
    },
    {
      key: 'emits one row per matching checkout when a host has two checkouts of the same repo',
      current: local,
      hosts: [
        makeHost('box-a', 'Alpha', 'connected', [
          makeProject('sq-1', 'squawk-main', { branch: 'main' }),
          makeProject('sq-2', 'squawk-work', { branch: 'feat' }),
        ]),
      ],
      visible: true,
      connectedIds: ['box-a:sq-1', 'box-a:sq-2'],
      unavailableIds: [],
    },
  ])('$key', ({ current, hosts, visible, connectedIds, unavailableIds }) => {
    const result = resolveRunOnTargets(current, hosts)
    expect(result.visible).toBe(visible)
    expect(result.connected.map((entry) => `${entry.hostId}:${entry.project.id}`)).toEqual(connectedIds)
    expect(result.unavailable.map((host) => host.id)).toEqual(unavailableIds)
  })
})

describe('host draft handoff storage', () => {
  it('writes under hostScopedStorageKey, verifies read-back, and rejects failed or mismatched writes', () => {
    const ok = writeVerifiedHostDraftHandoff('remote-b', 'p-1', {
      text: 'Long prompt',
      mode: 'replace',
      confirmedOverwrite: false,
    })
    expect(ok).toBe(true)
    const expectedKey = hostScopedStorageKey('remote-b', 'cez-new-task-handoff:p-1')
    expect(sessionStorage.getItem(expectedKey)).not.toBeNull()
    expect(peekHostDraftHandoff('remote-b', 'p-1')).toEqual({
      text: 'Long prompt',
      mode: 'replace',
      confirmedOverwrite: false,
    })
    clearHostDraftHandoff('remote-b', 'p-1')
    expect(peekHostDraftHandoff('remote-b', 'p-1')).toBeNull()

    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })
    expect(
      writeVerifiedHostDraftHandoff('remote-b', 'p-1', { text: 'kept', mode: 'replace', confirmedOverwrite: false }),
    ).toBe(false)
    setSpy.mockRestore()

    const getSpy = vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(null)
    expect(
      writeVerifiedHostDraftHandoff('remote-b', 'p-1', { text: 'mismatch', mode: 'replace', confirmedOverwrite: false }),
    ).toBe(false)
    getSpy.mockRestore()
  })

  it.each([
    {
      key: 'empty host draft takes moved text',
      existingText: '',
      mode: 'replace' as const,
      confirmedOverwrite: false,
      expectedText: 'moved text',
      preservedExisting: false,
    },
    {
      key: 'append keeps existing host draft followed by moved text',
      existingText: 'host draft',
      mode: 'append' as const,
      confirmedOverwrite: false,
      expectedText: 'host draft\n\nmoved text',
      preservedExisting: false,
    },
    {
      key: 'confirmed replace overwrites existing host draft',
      existingText: 'host draft',
      mode: 'replace' as const,
      confirmedOverwrite: true,
      expectedText: 'moved text',
      preservedExisting: false,
    },
    {
      key: 'unconfirmed replace preserves existing host draft by appending',
      existingText: 'host draft',
      mode: 'replace' as const,
      confirmedOverwrite: false,
      expectedText: 'host draft\n\nmoved text',
      preservedExisting: true,
    },
  ])('$key', ({ existingText, mode, confirmedOverwrite, expectedText, preservedExisting }) => {
    const existing = { ...readDraft(), text: existingText, runner: 'codex' as const, model: 'gpt-5', planFirst: true }
    const merged = mergeHandoffIntoDraft(existing, { text: 'moved text', mode, confirmedOverwrite })
    expect(merged.draft.text).toBe(expectedText)
    expect(merged.preservedExisting).toBe(preservedExisting)
    expect(merged.draft.runner).toBe('codex')
    expect(merged.draft.model).toBe('gpt-5')
    expect(merged.draft.planFirst).toBe(true)
  })
})

describe('Run on in NewTaskRoute', () => {
  it('renders no Run on control when no hosts are saved', async () => {
    serveRunOn({ hosts: [] })
    renderComposerAt('/p/local-app/new')
    await waitFor(() => expect(textarea().disabled).toBe(false))
    expect(document.querySelector('[data-slot="run-on-pill"]')).toBeNull()
  })

  it('hides Run on under a host prefix and consumes a pending handoff once without overwriting host settings', async () => {
    initHostContext({ pathname: '/h/remote-b/p/remote-app/new' })
    writeDraft({ ...readDraft(), runner: 'codex', model: 'gpt-5', effort: 'high', planFirst: true })
    expect(
      writeVerifiedHostDraftHandoff('remote-b', 'remote-app', {
        text: 'Moved from root',
        mode: 'replace',
        confirmedOverwrite: false,
      }),
    ).toBe(true)
    serveRunOn({
      localProjects: [makeProject('remote-app', 'squawk')],
      bootProject: 'remote-app',
      hosts: [makeHost('other', 'Other', 'connected', [makeProject('o-1', 'squawk')])],
      hostPrefix: 'remote-b',
    })

    const { unmount } = renderComposerAt('/p/remote-app/new')
    await waitFor(() => expect(textarea().value).toBe('Moved from root'))
    expect(document.querySelector('[data-slot="run-on-pill"]')).toBeNull()
    expect(peekHostDraftHandoff('remote-b', 'remote-app')).toBeNull()
    expect(readDraft()).toMatchObject({
      text: 'Moved from root',
      runner: 'codex',
      model: 'gpt-5',
      effort: 'high',
      planFirst: true,
    })
    unmount()
  })

  it('lists matching connected hosts and disabled offline hosts with HostStatePill, and moves a long draft cleanly', async () => {
    const navigated: string[] = []
    setHostNavigatorForTests((href) => navigated.push(href))
    serveRunOn({
      hosts: [
        makeHost('remote-b', 'Remote Lab', 'connected', [
          makeProject('remote-proj', 'squawk-remote', { branch: 'develop', repoIdentity: SHARED_IDENTITY }),
        ]),
        makeHost('offline-box', 'Build Box', 'unreachable', []),
        makeHost('unreadable-box', 'Broken Box', 'connected', null),
      ],
    })

    renderComposerAt('/p/local-app/new')
    await waitFor(() => expect(textarea().disabled).toBe(false))
    const longDraft = `Investigate memory growth:\n${'x'.repeat(12_000)}`
    fireEvent.change(textarea(), { target: { value: longDraft } })

    const menu = await openRunOnMenu()
    expect(menu.textContent).toContain('This server')
    expect(menu.textContent).toContain('Remote Lab')
    expect(menu.textContent).toContain('Build Box')
    expect(menu.textContent).toContain('Offline')
    expect(menu.textContent).not.toContain('Broken Box')
    const offlineRow = menu.querySelector('[data-slot="run-on-host-unavailable"][data-host-id="offline-box"]')
    expect(offlineRow?.getAttribute('aria-disabled')).toBe('true')
    expect(offlineRow?.querySelector('[data-slot="host-state-pill"]')?.textContent).toBe('Offline')

    const options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((o) => o.textContent?.includes('Remote Lab'))!)

    expect(navigated).toEqual(['/h/remote-b/p/remote-proj/new'])
    expect(peekHostDraftHandoff('remote-b', 'remote-proj')).toEqual({
      text: longDraft,
      mode: 'replace',
      confirmedOverwrite: false,
    })
    expect(readDraft().text).toBe('')
    expect(textarea().value).toBe('')
  })

  it('offers one row per checkout when a host has two checkouts of the same repository', async () => {
    const navigated: string[] = []
    setHostNavigatorForTests((href) => navigated.push(href))
    serveRunOn({
      hosts: [
        makeHost('remote-b', 'Remote Lab', 'connected', [
          makeProject('sq-a', 'squawk-a', { branch: 'main' }),
          makeProject('sq-b', 'squawk-b', { branch: 'feat' }),
        ]),
      ],
    })
    renderComposerAt('/p/local-app/new')
    await openRunOnMenu()
    const options = await screen.findAllByRole('menuitemradio')
    const labels = options.map((o) => o.textContent ?? '')
    expect(labels.some((t) => t.includes('Remote Lab · squawk-a'))).toBe(true)
    expect(labels.some((t) => t.includes('Remote Lab · squawk-b'))).toBe(true)
    fireEvent.click(options.find((o) => o.textContent?.includes('squawk-b'))!)
    expect(navigated).toEqual(['/h/remote-b/p/sq-b/new'])
  })

  it.each([
    { key: 'Cancel keeps both drafts', action: 'run-on-cancel', navigated: false, expectedMode: null },
    { key: 'Append preserves host draft', action: 'run-on-append', navigated: true, expectedMode: 'append' },
    { key: 'Replace overwrites host draft', action: 'run-on-replace', navigated: true, expectedMode: 'replace' },
  ])('existing host draft dialog: $key', async ({ action, navigated: shouldNavigate, expectedMode }) => {
    const navigated: string[] = []
    setHostNavigatorForTests((href) => navigated.push(href))
    localStorage.setItem(
      hostScopedStorageKey('remote-b', 'cez-new-task-draft:remote-proj'),
      JSON.stringify({ text: 'Existing draft on host' }),
    )
    serveRunOn({
      hosts: [makeHost('remote-b', 'Remote Lab', 'connected', [makeProject('remote-proj', 'squawk-remote')])],
    })

    renderComposerAt('/p/local-app/new')
    await waitFor(() => expect(textarea().disabled).toBe(false))
    fireEvent.change(textarea(), { target: { value: 'New root draft' } })

    await openRunOnMenu()
    const options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((o) => o.textContent?.includes('Remote Lab'))!)

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('Remote Lab')
    expect(dialog.textContent).toContain('squawk-remote')
    expect(dialog.textContent).toContain('Existing draft on host')
    expect(dialog.textContent).toContain('Attached files do not move')
    expect(document.activeElement).toBe(dialog.querySelector('[data-slot="run-on-cancel"]'))

    fireEvent.click(dialog.querySelector(`[data-slot="${action}"]`)!)
    if (!shouldNavigate) {
      expect(navigated).toEqual([])
      expect(readDraft().text).toBe('New root draft')
      expect(peekHostDraftHandoff('remote-b', 'remote-proj')).toBeNull()
    } else {
      expect(navigated).toEqual(['/h/remote-b/p/remote-proj/new'])
      expect(readDraft().text).toBe('')
      expect(peekHostDraftHandoff('remote-b', 'remote-proj')).toEqual({
        text: 'New root draft',
        mode: expectedMode,
        confirmedOverwrite: expectedMode === 'replace',
      })
    }
  })

  it('keeps root draft, skips navigation, and shows an alert in the composer when storage fails', async () => {
    const navigated: string[] = []
    setHostNavigatorForTests((href) => navigated.push(href))
    serveRunOn({
      hosts: [makeHost('remote-b', 'Remote Lab', 'connected', [makeProject('remote-proj', 'squawk-remote')])],
    })

    renderComposerAt('/p/local-app/new')
    await waitFor(() => expect(textarea().disabled).toBe(false))
    fireEvent.change(textarea(), { target: { value: 'Must not be lost' } })

    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })

    await openRunOnMenu()
    const options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((o) => o.textContent?.includes('Remote Lab'))!)
    setSpy.mockRestore()

    expect(navigated).toEqual([])
    expect(readDraft().text).toBe('Must not be lost')
    expect(textarea().value).toBe('Must not be lost')
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('Could not move your draft to Remote Lab')
  })

  it('stays enabled when no local provider is connected so the user can still switch to a remote host', async () => {
    const navigated: string[] = []
    setHostNavigatorForTests((href) => navigated.push(href))
    serveRunOn({
      providerStatus: PROVIDERS_NONE,
      hosts: [makeHost('remote-b', 'Remote Lab', 'connected', [makeProject('remote-proj', 'squawk-remote')])],
    })
    renderComposerAt('/p/local-app/new')
    const pill = await waitForRunOnPill()
    expect((pill as HTMLButtonElement).disabled).toBe(false)
    await openRunOnMenu()
    const options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((o) => o.textContent?.includes('Remote Lab'))!)
    expect(navigated).toEqual(['/h/remote-b/p/remote-proj/new'])
  })

  it('warns when attachments are staged and Cancel keeps both draft text and attached files intact', async () => {
    const navigated: string[] = []
    setHostNavigatorForTests((href) => navigated.push(href))
    serveRunOn({
      hosts: [makeHost('remote-b', 'Remote Lab', 'connected', [makeProject('remote-proj', 'squawk-remote')])],
    })
    renderComposerAt('/p/local-app/new')
    await waitFor(() => expect(textarea().disabled).toBe(false))
    fireEvent.change(textarea(), { target: { value: 'Check this log' } })

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    const file = new File(['hello log'], 'notes.txt', { type: 'text/plain' })
    fireEvent.change(fileInput, { target: { files: [file] } })
    await screen.findByRole('button', { name: 'Remove notes.txt' })

    await openRunOnMenu()
    const options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((o) => o.textContent?.includes('Remote Lab'))!)

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('Remote Lab')
    expect(dialog.textContent).toContain('1 attached file does not move and must be attached again on Remote Lab')
    expect(document.activeElement).toBe(dialog.querySelector('[data-slot="run-on-cancel"]'))

    fireEvent.click(dialog.querySelector('[data-slot="run-on-cancel"]')!)
    expect(navigated).toEqual([])
    expect(textarea().value).toBe('Check this log')
    expect(screen.getByRole('button', { name: 'Remove notes.txt' })).not.toBeNull()
  })

  it.each([
    { label: 'empty', value: '' },
    { label: 'whitespace-only', value: '   \n\t  ' },
  ])('navigates directly without touching an existing host draft when the root draft is $label', async ({ value }) => {
    const navigated: string[] = []
    setHostNavigatorForTests((href) => navigated.push(href))
    const hostKey = hostScopedStorageKey('remote-b', 'cez-new-task-draft:remote-proj')
    localStorage.setItem(hostKey, JSON.stringify({ text: 'Keep me on host' }))
    serveRunOn({
      hosts: [makeHost('remote-b', 'Remote Lab', 'connected', [makeProject('remote-proj', 'squawk-remote')])],
    })
    renderComposerAt('/p/local-app/new')
    if (value !== '') {
      await waitFor(() => expect(textarea().disabled).toBe(false))
      fireEvent.change(textarea(), { target: { value } })
    }
    await openRunOnMenu()
    const options = await screen.findAllByRole('menuitemradio')
    fireEvent.click(options.find((o) => o.textContent?.includes('Remote Lab'))!)

    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(navigated).toEqual(['/h/remote-b/p/remote-proj/new'])
    expect(peekHostDraftHandoff('remote-b', 'remote-proj')).toBeNull()
    expect(JSON.parse(localStorage.getItem(hostKey)!).text).toBe('Keep me on host')
  })
})
