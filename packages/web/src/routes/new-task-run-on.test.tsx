import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HostProjectsEntry } from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { reportHostConnected, reportHostGatewayError, resetHostConnectionForTests } from '@/api/host-connection'
import { mainQueryKeys } from '@/api/hosts'
import { resetToasts } from '@/components/ui/toaster'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { hostScopedStorageKey } from '@/lib/host-storage'
import { addNewTaskAttachment, newTaskContentKey } from '@/lib/new-task-content'

import {
  clearForeignHostDraftHandoffs,
  clearHostDraftHandoff,
  clearRootDraftIfUnchanged,
  peekHostDraftHandoff,
  readDraft,
  resetDraft,
  writeVerifiedHostDraftHandoff,
} from './new-task-draft'
import { CHECK_IN_FLIGHT } from './new-task-request'
import {
  resolveRunOnTargets,
  setHostBackNavigatorForTests,
  setHostNavigatorForTests,
} from './new-task-run-on'
import {
  handoffKeysInSession,
  makeHost,
  makeProject,
  openRunOnMenu,
  pickRunOnOption,
  readDraftStorage,
  renderComposerAt,
  seedDraftStorage,
  serveRunOn,
  SHARED_IDENTITY,
  waitForRunOnPill,
} from './new-task-run-on.testkit'
import { heldJson, pillReady, PROVIDERS_NONE, sourcePill, textarea, WORKFLOWS } from './new-task.testkit'

beforeEach(() => {
  resetDraft()
  resetHostContextForTests()
  setHostNavigatorForTests(null)
  setHostBackNavigatorForTests(null)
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
  setHostBackNavigatorForTests(null)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('resolveRunOnTargets', () => {
  const local = makeProject('local-app', 'squawk')

  it.each([
    { key: 'zero saved hosts hides control', current: local, hosts: [], visible: false, connectedLabels: [], unavailableIds: [] },
    { key: 'local project without repoIdentity hides control', current: makeProject('local-only', 'local-only', { repoIdentity: undefined }), hosts: [makeHost('remote-b', 'Remote Lab', 'connected', [makeProject('p1', 'squawk')])], visible: false, connectedLabels: [], unavailableIds: [] },
    { key: 'only disconnected hosts hides control', current: local, hosts: [makeHost('offline-box', 'Offline Box', 'unreachable', null)], visible: false, connectedLabels: [], unavailableIds: [] },
    { key: 'connected host with unreadable projects (null) is omitted', current: local, hosts: [makeHost('bad-read', 'Bad Read', 'connected', null)], visible: false, connectedLabels: [], unavailableIds: [] },
    { key: 'connected host with only its saved projects is listed', current: local, hosts: [{ ...makeHost('bad-read', 'Bad Read', 'connected', [makeProject('p1', 'squawk')]), projectsSaved: true as const }], visible: true, connectedLabels: ['Bad Read:p1'], unavailableIds: [] },
    { key: 'does not match by project id or folder name when repoIdentity differs', current: local, hosts: [makeHost('other', 'Other Box', 'connected', [makeProject('local-app', 'squawk', { repoIdentity: 'gitlab.example.com/other/squawk' })])], visible: false, connectedLabels: [], unavailableIds: [] },
    { key: 'omits missing checkouts on connected hosts', current: local, hosts: [makeHost('missing-box', 'Missing Box', 'connected', [makeProject('p1', 'squawk', { status: 'missing' })])], visible: false, connectedLabels: [], unavailableIds: [] },
    {
      key: 'lists matching connected checkouts and keeps disconnected hosts disabled',
      current: local,
      hosts: [
        makeHost('remote-b', 'Remote Lab', 'connected', [makeProject('remote-proj', 'squawk-remote', { branch: 'feat/x' }), makeProject('other-proj', 'unrelated', { repoIdentity: 'github.com/other/repo' })]),
        makeHost('bad-read', 'Bad Read', 'connected', null),
        makeHost('offline-box', 'Offline Box', 'unreachable', null),
      ],
      visible: true,
      connectedLabels: ['Remote Lab:remote-proj'],
      unavailableIds: ['offline-box'],
    },
    {
      key: 'emits one row per matching checkout when one host has two checkouts of the same repo',
      current: local,
      hosts: [
        makeHost('remote-b', 'Remote Lab', 'connected', [
          makeProject('co-main', 'squawk-main', { branch: 'main' }),
          makeProject('co-exp', 'squawk-exp', { branch: 'experiment' }),
        ]),
      ],
      visible: true,
      connectedLabels: ['Remote Lab:co-main', 'Remote Lab:co-exp'],
      unavailableIds: [],
    },
  ])('$key', ({ current, hosts, visible, connectedLabels, unavailableIds }) => {
    const result = resolveRunOnTargets(current, hosts)
    expect(result.visible).toBe(visible)
    expect(result.connected.map((t) => `${t.hostLabel}:${t.project.id}`)).toEqual(connectedLabels)
    expect(result.unavailable.map((h) => h.id)).toEqual(unavailableIds)
  })
})

describe('host draft handoff storage', () => {
  it('writes under hostScopedStorageKey, verifies read-back, clears foreign keys, and rejects failed writes', () => {
    const handoff = { text: 'Move me', rootProjectId: null, rootUrlProjectId: 'local-app' }
    expect(writeVerifiedHostDraftHandoff('other-host', 'p0', handoff)).toBe(true)
    expect(writeVerifiedHostDraftHandoff('remote-b', 'proj-1', handoff)).toBe(true)
    expect(handoffKeysInSession()).toEqual([hostScopedStorageKey('remote-b', 'cez-new-task-handoff:proj-1')])
    expect(peekHostDraftHandoff('remote-b', 'proj-1')).toEqual(handoff)

    clearForeignHostDraftHandoffs('remote-b', 'proj-2')
    expect(handoffKeysInSession()).toEqual([])

    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })
    expect(writeVerifiedHostDraftHandoff('remote-b', 'proj-1', handoff)).toBe(false)
    setSpy.mockRestore()
    expect(peekHostDraftHandoff('remote-b', 'proj-1')).toBeNull()
  })

  it('clears the root draft only if unchanged and keeps the root source', () => {
    seedDraftStorage(null, null, { text: 'Original', source: { source: 'skill', ref: 'om-fix' } })
    clearRootDraftIfUnchanged(null, 'Different text')
    expect(readDraftStorage(null, null)).toMatchObject({ text: 'Original', source: { source: 'skill', ref: 'om-fix' } })

    clearRootDraftIfUnchanged(null, 'Original')
    expect(readDraftStorage(null, null)).toMatchObject({ text: '', source: { source: 'skill', ref: 'om-fix' } })
  })
})

describe('Run on at the root composer', () => {
  it('stays absent with zero saved hosts without extra host requests or handoff writes', async () => {
    const requests = serveRunOn({ hosts: [] })
    renderComposerAt('/p/local-app/new')
    await waitFor(() => expect(textarea().disabled).toBe(false))

    expect(document.querySelector('[data-slot="run-on-pill"]')).toBeNull()
    expect(requests.filter((r) => r.url === '/api/v1/hosts/projects')).toHaveLength(1)
    expect(requests.filter((r) => r.url.startsWith('/api/v1/hosts/remote'))).toEqual([])
    expect(handoffKeysInSession()).toEqual([])
  })

  it('lists matching connected hosts and disabled offline hosts, writes handoff without clearing root, and navigates', async () => {
    const navigated: string[] = []
    setHostNavigatorForTests((href) => navigated.push(href))
    serveRunOn({
      hosts: [
        makeHost('remote-b', 'Remote Lab', 'connected', [makeProject('remote-proj', 'squawk-remote', { branch: 'feat/run-on' })]),
        makeHost('offline-box', 'Offline Box', 'unreachable', null),
      ],
    })

    renderComposerAt('/p/local-app/new')
    await waitFor(() => expect(textarea().disabled).toBe(false))
    const longDraft = `Investigate multi-host composer ${'x'.repeat(2500)}`
    fireEvent.change(textarea(), { target: { value: longDraft } })

    const menu = await openRunOnMenu()
    const options = await screen.findAllByRole('menuitemradio')
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining('This server'),
      expect.stringContaining('Remote Lab'),
    ])
    const offlineRow = menu.querySelector<HTMLElement>('[data-slot="run-on-host-unavailable"][data-host-id="offline-box"]')
    expect(offlineRow?.getAttribute('aria-disabled')).toBe('true')
    expect(offlineRow?.querySelector('[data-slot="host-state-pill"]')?.textContent).toBe('Offline')

    fireEvent.click(options[1]!)
    expect(navigated).toEqual(['/h/remote-b/p/remote-proj/new'])
    expect(navigated[0]).not.toContain('?')
    // Root keeps its draft until the host durably stores it.
    expect(readDraft().text).toBe(longDraft)
    expect(peekHostDraftHandoff('remote-b', 'remote-proj')).toEqual({
      text: longDraft,
      rootProjectId: null,
      rootUrlProjectId: 'local-app',
    })
  })

  it('keeps root draft, skips navigation, and alerts when sessionStorage fails', async () => {
    const navigated: string[] = []
    setHostNavigatorForTests((href) => navigated.push(href))
    serveRunOn({ hosts: [makeHost('remote-b', 'Remote Lab', 'connected', [makeProject('remote-proj', 'squawk-remote')])] })

    renderComposerAt('/p/local-app/new')
    await waitFor(() => expect(textarea().disabled).toBe(false))
    fireEvent.change(textarea(), { target: { value: 'Must not be lost' } })

    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })
    await pickRunOnOption('Remote Lab')
    setSpy.mockRestore()

    expect(navigated).toEqual([])
    expect(readDraft().text).toBe('Must not be lost')
    expect((await screen.findByRole('alert')).textContent).toContain('Could not move your draft to Remote Lab')
  })

  it('stays enabled with no local provider and skips handoff when draft is empty or whitespace-only', async () => {
    const navigated: string[] = []
    setHostNavigatorForTests((href) => navigated.push(href))
    serveRunOn({
      providerStatus: PROVIDERS_NONE,
      hosts: [makeHost('remote-b', 'Remote Lab', 'connected', [makeProject('remote-proj', 'squawk-remote')])],
    })
    renderComposerAt('/p/local-app/new')
    const pill = await waitForRunOnPill()
    expect((pill as HTMLButtonElement).disabled).toBe(false)
    await pickRunOnOption('Remote Lab')
    expect(navigated).toEqual(['/h/remote-b/p/remote-proj/new'])
    expect(handoffKeysInSession()).toEqual([])
  })

  it('warns when attachments or a skill stay behind, reads live text on confirm, and re-resolves disconnected targets', async () => {
    const navigated: string[] = []
    setHostNavigatorForTests((href) => navigated.push(href))
    let hosts: HostProjectsEntry[] = [makeHost('remote-b', 'Remote Lab', 'connected', [makeProject('remote-proj', 'squawk-remote')])]
    serveRunOn({ getHosts: () => hosts })
    const { client } = renderComposerAt('/p/local-app/new')
    await waitFor(() => expect(textarea().disabled).toBe(false))
    fireEvent.change(textarea(), { target: { value: 'Initial text' } })

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!
    fireEvent.change(fileInput, { target: { files: [new File(['log'], 'notes.txt', { type: 'text/plain' })] } })
    await screen.findByRole('button', { name: 'Remove notes.txt' })

    await pickRunOnOption('Remote Lab')
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('1 attached file does not move and must be attached again on Remote Lab')
    expect(document.activeElement).toBe(dialog.querySelector('[data-slot="run-on-cancel"]'))

    // Cancel keeps text and files intact.
    fireEvent.click(dialog.querySelector('[data-slot="run-on-cancel"]')!)
    expect(navigated).toEqual([])
    expect(screen.getByRole('button', { name: 'Remove notes.txt' })).not.toBeNull()

    // Open again, then host disconnects before confirm -> refuses navigation and shows composer error.
    await pickRunOnOption('Remote Lab')
    const secondDialog = await screen.findByRole('alertdialog')
    hosts = [makeHost('remote-b', 'Remote Lab', 'unreachable', null)]
    await client.invalidateQueries({ queryKey: mainQueryKeys.hostsProjects, exact: true })
    await waitFor(() => expect(client.getQueryData<{ hosts: HostProjectsEntry[] }>(mainQueryKeys.hostsProjects)?.hosts[0]?.state).toBe('unreachable'))
    fireEvent.click(secondDialog.querySelector('[data-slot="run-on-move"]')!)
    expect(navigated).toEqual([])
    expect((await screen.findByRole('alert')).textContent).toContain('no longer connected')
  })

  it('warns when a skill is chosen at the root and moves live text written while the dialog is open', async () => {
    const navigated: string[] = []
    setHostNavigatorForTests((href) => navigated.push(href))
    seedDraftStorage(null, null, { text: 'Start', source: { source: 'skill', ref: 'om-fix' } })
    serveRunOn({ hosts: [makeHost('remote-b', 'Remote Lab', 'connected', [makeProject('remote-proj', 'squawk-remote')])] })
    renderComposerAt('/p/local-app/new')
    await waitFor(() => expect(textarea().disabled).toBe(false))

    await pickRunOnOption('Remote Lab')
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('Only the text moves. The chosen skill stays here; choose it again on Remote Lab.')

    fireEvent.change(textarea(), { target: { value: 'Start plus live dictation' } })
    fireEvent.click(dialog.querySelector('[data-slot="run-on-move"]')!)
    expect(navigated).toEqual(['/h/remote-b/p/remote-proj/new'])
    expect(peekHostDraftHandoff('remote-b', 'remote-proj')?.text).toBe('Start plus live dictation')
  })

  it('disables Run on while a Start task request is in flight (S1)', async () => {
    let resolveRun!: (value: Response) => void
    serveRunOn({
      hosts: [makeHost('remote-b', 'Remote Lab', 'connected', [makeProject('remote-proj', 'squawk-remote')])],
      onCreateRun: () => new Promise<Response>((resolve) => { resolveRun = resolve }),
    })
    renderComposerAt('/p/local-app/new')
    await waitFor(() => expect(textarea().disabled).toBe(false))
    fireEvent.change(textarea(), { target: { value: 'Run locally' } })
    const pill = await waitForRunOnPill()
    expect((pill as HTMLButtonElement).disabled).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
    await waitFor(() => expect((document.querySelector('[data-slot="run-on-pill"]') as HTMLButtonElement).disabled).toBe(true))
    expect(handoffKeysInSession()).toEqual([])
    resolveRun(new Response(JSON.stringify({ id: 'run-1', status: RUN_STATUS.queued }), { status: 201 }))
  })

  it('keeps Run on mounted while its menu is open if the only matching host disconnects (S2)', async () => {
    let hosts: HostProjectsEntry[] = [makeHost('remote-b', 'Remote Lab', 'connected', [makeProject('remote-proj', 'squawk-remote')])]
    serveRunOn({ getHosts: () => hosts })
    const { client } = renderComposerAt('/p/local-app/new')
    await openRunOnMenu()

    hosts = [makeHost('remote-b', 'Remote Lab', 'unreachable', null)]
    await client.invalidateQueries({ queryKey: mainQueryKeys.hostsProjects, exact: true })
    await waitFor(() => expect(client.getQueryData<{ hosts: HostProjectsEntry[] }>(mainQueryKeys.hostsProjects)?.hosts[0]?.state).toBe('unreachable'))
    // Pill and menu stay mounted while open so focus does not drop to body.
    expect(document.querySelector('[data-slot="run-on-pill"]')).not.toBeNull()
    expect(screen.getByTestId('run-on-pill-menu')).not.toBeNull()

    fireEvent.keyDown(screen.getByTestId('run-on-pill-menu'), { key: 'Escape' })
    await waitFor(() => expect(document.querySelector('[data-slot="run-on-pill"]')).toBeNull())
  })
})

describe('a start on a host that does not answer', () => {
  afterEach(() => resetHostConnectionForTests())

  it('still warns that the task may be there when the host is back', async () => {
    initHostContext({ pathname: '/h/remote-b/p/remote-proj/new' })
    serveRunOn({
      hostPrefix: 'remote-b', localProjects: [makeProject('remote-proj', 'squawk-remote')],
      onCreateRun: () => Promise.reject(new TypeError('Failed to fetch')),
    })
    renderComposerAt('/p/remote-proj/new', { draftScopeProjectId: null })
    await waitFor(() => expect(textarea().disabled).toBe(false))
    await pillReady()
    fireEvent.change(textarea(), { target: { value: 'Fix the header' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
    const warning = async () => (await screen.findByRole('alert')).textContent
    expect(await warning()).toContain(CHECK_IN_FLIGHT)
    act(() => { reportHostGatewayError('remote-b', 'host-unreachable'); reportHostGatewayError('remote-b', 'host-unreachable') })
    act(() => { reportHostConnected('remote-b') })
    expect(await warning()).toContain(CHECK_IN_FLIGHT)
    expect(textarea().value).toBe('Fix the header')
    fireEvent.change(textarea(), { target: { value: 'Fix the footer' } })
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  })
})

describe('Run on arrival at the host composer', () => {
  it('hides Run on under a host prefix with zero /api/v1/hosts/projects calls, auto-takes handoff once in StrictMode, and clears unchanged root draft', async () => {
    initHostContext({ pathname: '/h/remote-b/p/remote-proj/new' })
    seedDraftStorage(null, null, { text: 'Moved from root', source: { source: 'skill', ref: 'om-fix' } })
    seedDraftStorage('remote-b', 'remote-proj', { text: '', runner: 'codex', model: 'gpt-5', effort: 'high', source: { source: 'skill', ref: 'stale-host-skill' } })
    writeVerifiedHostDraftHandoff('remote-b', 'remote-proj', { text: 'Moved from root', rootProjectId: null, rootUrlProjectId: 'local-app' })
    const requests = serveRunOn({ hostPrefix: 'remote-b', localProjects: [makeProject('remote-proj', 'squawk-remote', { repoIdentity: SHARED_IDENTITY })] })

    renderComposerAt('/p/remote-proj/new', { strictMode: true, draftScopeProjectId: 'remote-proj' })
    await waitFor(() => expect(textarea().value).toBe('Moved from root'))

    expect(document.querySelector('[data-slot="run-on-pill"]')).toBeNull()
    expect(requests.filter((r) => r.url === '/api/v1/hosts/projects')).toEqual([])
    expect(peekHostDraftHandoff('remote-b', 'remote-proj')).toBeNull()
    expect(readDraftStorage('remote-b', 'remote-proj')).toMatchObject({ text: 'Moved from root', runner: 'codex', model: 'gpt-5', effort: 'high', source: null })
    expect(readDraftStorage(null, null)).toMatchObject({ text: '', source: { source: 'skill', ref: 'om-fix' } })
  })

  it.each([
    { key: 'Append keeps host draft and source and clears root draft', action: 'run-on-append', expectedHostText: 'Live host draft\n\nMoved text', expectedHostSource: { source: 'skill', ref: 'om-fix' }, expectedRootText: '', shouldGoBack: false },
    { key: 'Replace replaces host text, resets host source, and clears root draft', action: 'run-on-replace', expectedHostText: 'Moved text', expectedHostSource: null, expectedRootText: '', shouldGoBack: false },
    { key: 'Cancel discards handoff, keeps both drafts, and goes back', action: 'run-on-cancel', expectedHostText: 'Live host draft', expectedHostSource: { source: 'skill', ref: 'om-fix' }, expectedRootText: 'Moved text', shouldGoBack: true },
  ])('arrival dialog: $key', async ({ action, expectedHostText, expectedHostSource, expectedRootText, shouldGoBack }) => {
    const wentBack: string[] = []
    setHostBackNavigatorForTests((fallback) => wentBack.push(fallback))
    initHostContext({ pathname: '/h/remote-b/p/remote-proj/new' })
    seedDraftStorage(null, null, { text: 'Moved text', source: { source: 'skill', ref: 'root-skill' } })
    // Unmanaged boot project uses bare host key (draftScopeProjectId: null) — arrival still sees it.
    seedDraftStorage('remote-b', null, { text: 'Live host draft', runner: 'codex', source: { source: 'skill', ref: 'om-fix' } })
    writeVerifiedHostDraftHandoff('remote-b', 'remote-proj', { text: 'Moved text', rootProjectId: null, rootUrlProjectId: 'local-app' })
    serveRunOn({
      hostPrefix: 'remote-b',
      localProjects: [makeProject('remote-proj', 'squawk-remote')],
      hosts: [makeHost('remote-b', 'Remote Lab', 'connected', [])],
    })

    const first = renderComposerAt('/p/remote-proj/new', { strictMode: true, draftScopeProjectId: null })
    const dialog = await screen.findByRole('alertdialog')
    await waitFor(() => expect(dialog.textContent).toContain('squawk-remote'))
    expect(dialog.textContent).toContain('Remote Lab')
    expect(dialog.textContent).toContain('Draft on Remote Lab')
    expect(dialog.textContent).toContain('Live host draft')
    expect(document.activeElement).toBe(dialog.querySelector('[data-slot="run-on-cancel"]'))

    fireEvent.click(dialog.querySelector(`[data-slot="${action}"]`)!)
    expect(peekHostDraftHandoff('remote-b', 'remote-proj')).toBeNull()
    expect(readDraftStorage('remote-b', null)).toMatchObject({ text: expectedHostText, runner: 'codex', source: expectedHostSource })
    expect(readDraftStorage(null, null)?.text).toBe(expectedRootText)
    expect(wentBack).toEqual(shouldGoBack ? ['/p/local-app/new'] : [])

    if (action === 'run-on-append') {
      // Remount after Append must apply the handoff only once.
      first.unmount()
      renderComposerAt('/p/remote-proj/new', { draftScopeProjectId: null })
      await waitFor(() => expect(textarea().value).toBe('Live host draft\n\nMoved text'))
    }
  })

  it.each([
    { name: 'taken without a question', own: '', action: null, files: 0 },
    { name: 'that replaces the draft', own: 'Live host draft', action: 'run-on-replace', files: 0 },
    { name: 'that is appended', own: 'Live host draft', action: 'run-on-append', files: 1 },
  ])('an arrival $name goes with $files files of the earlier task', async ({ own, action, files }) => {
    initHostContext({ pathname: '/h/remote-b/p/remote-proj/new' })
    seedDraftStorage('remote-b', 'remote-proj', { text: own })
    writeVerifiedHostDraftHandoff('remote-b', 'remote-proj', { text: 'Moved text', rootProjectId: null, rootUrlProjectId: 'local-app' })
    serveRunOn({ hostPrefix: 'remote-b', localProjects: [makeProject('remote-proj', 'squawk-remote')] })
    addNewTaskAttachment(newTaskContentKey('remote-proj'), { name: 'notes.txt', isImage: false, mediaType: 'text/plain', data: 'bm90ZXM=' })

    renderComposerAt('/p/remote-proj/new', { strictMode: true, draftScopeProjectId: 'remote-proj' })
    if (action) fireEvent.click((await screen.findByRole('alertdialog')).querySelector(`[data-slot="${action}"]`)!)
    await waitFor(() => expect(textarea().value).toContain('Moved text'))
    expect(screen.queryAllByRole('button', { name: 'Remove notes.txt' })).toHaveLength(files)
    expect(screen.queryAllByText('The file of your earlier task was removed.')).toHaveLength(1 - files)
  })

  it.each([
    ['cleared', ''],
    ['typed', 'My own text'],
  ])('a moved text that the user %s stays so when the skills and workflows land late', async (_name, text) => {
    initHostContext({ pathname: '/h/remote-b/p/remote-proj/new' })
    seedDraftStorage('remote-b', null, { text: 'Live host draft', source: { source: 'skill', ref: 'om-fix' } })
    writeVerifiedHostDraftHandoff('remote-b', 'remote-proj', { text: 'Moved text', rootProjectId: null, rootUrlProjectId: 'local-app' })
    const workflows = heldJson(WORKFLOWS)
    serveRunOn({
      hostPrefix: 'remote-b', localProjects: [makeProject('remote-proj', 'squawk-remote')], workflows: workflows.fetch,
      uiState: { promptTemplates: [{ id: 'fix', label: 'Fix rules', text: 'Follow the fix rules.', skills: ['om-fix'] }] },
    })
    renderComposerAt('/p/remote-proj/new', { draftScopeProjectId: null })
    fireEvent.click((await screen.findByRole('alertdialog')).querySelector('[data-slot="run-on-append"]')!)
    await waitFor(() => expect(textarea().value).toBe('Live host draft\n\nMoved text'))
    await waitFor(() => expect(textarea().disabled).toBe(false))
    fireEvent.change(textarea(), { target: { value: text } })
    expect((sourcePill() as HTMLButtonElement).disabled).toBe(true)
    workflows.release()
    await pillReady('om-fix')
    expect(textarea().value).toBe(text)
    expect(readDraftStorage('remote-b', null)?.text).toBe(text)
  })

  it('keeps handoff and root draft and shows an error when host localStorage write fails on arrival', async () => {
    initHostContext({ pathname: '/h/remote-b/p/remote-proj/new' })
    seedDraftStorage(null, null, { text: 'Do not lose me' })
    seedDraftStorage('remote-b', 'remote-proj', { text: 'Existing on host' })
    writeVerifiedHostDraftHandoff('remote-b', 'remote-proj', { text: 'Do not lose me', rootProjectId: null, rootUrlProjectId: 'local-app' })
    serveRunOn({ hostPrefix: 'remote-b', localProjects: [makeProject('remote-proj', 'squawk-remote')] })

    renderComposerAt('/p/remote-proj/new', { draftScopeProjectId: 'remote-proj' })
    const dialog = await screen.findByRole('alertdialog')
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })
    fireEvent.click(dialog.querySelector('[data-slot="run-on-append"]')!)
    setSpy.mockRestore()

    expect((await screen.findByRole('alert')).textContent).toContain('still kept on the main server')
    expect(peekHostDraftHandoff('remote-b', 'remote-proj')?.text).toBe('Do not lose me')
    expect(readDraftStorage(null, null)?.text).toBe('Do not lose me')
    expect(readDraftStorage('remote-b', 'remote-proj')?.text).toBe('Existing on host')
  })

  it('preserves later in-memory edits across a same-project remount after a failed auto-take save (B3)', async () => {
    initHostContext({ pathname: '/h/remote-b/p/remote-proj/new' })
    seedDraftStorage(null, null, { text: 'Initial moved text' })
    writeVerifiedHostDraftHandoff('remote-b', 'remote-proj', { text: 'Initial moved text', rootProjectId: null, rootUrlProjectId: 'local-app' })
    serveRunOn({ hostPrefix: 'remote-b', localProjects: [makeProject('remote-proj', 'squawk-remote')] })

    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })
    const first = renderComposerAt('/p/remote-proj/new', { draftScopeProjectId: 'remote-proj' })
    await waitFor(() => expect(textarea().value).toBe('Initial moved text'))
    fireEvent.change(textarea(), { target: { value: 'Edited after failed save' } })
    expect(textarea().value).toBe('Edited after failed save')

    // Remount the same composer without reloading: cached edits survive, handoff stays for full reload.
    first.unmount()
    renderComposerAt('/p/remote-proj/new', { draftScopeProjectId: 'remote-proj' })
    await waitFor(() => expect(textarea().value).toBe('Edited after failed save'))
    setSpy.mockRestore()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(peekHostDraftHandoff('remote-b', 'remote-proj')?.text).toBe('Initial moved text')
    expect(readDraftStorage(null, null)?.text).toBe('Initial moved text')
  })

  it('removes a foreign handoff for another project or host without applying it', async () => {
    initHostContext({ pathname: '/h/remote-b/p/other-proj/new' })
    writeVerifiedHostDraftHandoff('remote-b', 'remote-proj', { text: 'Wrong target', rootProjectId: null, rootUrlProjectId: 'local-app' })
    serveRunOn({ hostPrefix: 'remote-b', localProjects: [makeProject('other-proj', 'other')] })

    renderComposerAt('/p/other-proj/new', { draftScopeProjectId: 'other-proj' })
    await waitFor(() => expect(handoffKeysInSession()).toEqual([]))
    expect(textarea().value).toBe('')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    clearHostDraftHandoff('remote-b', 'remote-proj')
  })

  it('discards a pending handoff without clearing the root draft when opened with a ref deep link', async () => {
    initHostContext({ pathname: '/h/remote-b/p/remote-proj/new' })
    seedDraftStorage(null, null, { text: 'Original root draft' })
    writeVerifiedHostDraftHandoff('remote-b', 'remote-proj', { text: 'Original root draft', rootProjectId: null, rootUrlProjectId: 'local-app' })
    serveRunOn({ hostPrefix: 'remote-b', localProjects: [makeProject('remote-proj', 'squawk-remote')] })

    renderComposerAt('/p/remote-proj/new?ref=Deep+link+prompt', { draftScopeProjectId: 'remote-proj' })
    await waitFor(() => expect(textarea().value).toBe('Deep link prompt'))
    await waitFor(() => expect(peekHostDraftHandoff('remote-b', 'remote-proj')).toBeNull())
    expect(readDraftStorage(null, null)?.text).toBe('Original root draft')
    expect(readDraftStorage('remote-b', 'remote-proj')?.text).toBe('Deep link prompt')
  })

  it('refuses a move with a storage error when root localStorage cannot persist the draft', async () => {
    const navigated: string[] = []
    setHostNavigatorForTests((href) => navigated.push(href))
    const local = makeProject('local-app', 'squawk')
    const remote = makeProject('remote-proj', 'squawk-remote')
    serveRunOn({ localProjects: [local], hosts: [makeHost('remote-b', 'Remote Lab', 'connected', [remote])] })

    renderComposerAt('/p/local-app/new')
    const origSetItem = Storage.prototype.setItem
    const setSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (this === localStorage) throw new DOMException('Quota exceeded', 'QuotaExceededError')
      origSetItem.call(this, key, value)
    })
    fireEvent.change(textarea(), { target: { value: 'Unsaved root text' } })
    const pill = await screen.findByRole('button', { name: /Run on/ })
    fireEvent.pointerDown(pill)
    fireEvent.click(pill)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /Remote Lab/ }))
    setSpy.mockRestore()

    expect((await screen.findByRole('alert')).textContent).toContain('Could not move your draft to Remote Lab')
    expect(navigated).toEqual([])
    expect(handoffKeysInSession()).toEqual([])
    expect(textarea().value).toBe('Unsaved root text')
  })
})

describe('other hosts in the New task project picker', () => {
  const remote = makeProject('local-app', 'Reports', { repoIdentity: 'example.com/team/reports' })
  const build = makeHost('build', 'Build box', 'connected', [remote])

  beforeEach(() => {
    // cmdk scrolls the selected item into view; jsdom has no scrollIntoView.
    Element.prototype.scrollIntoView = vi.fn()
  })

  async function openProjects() {
    fireEvent.click(await screen.findByRole('button', { name: 'Project' }))
    return screen.findByPlaceholderText('search projects…')
  }

  it('finds a joined local row by host and moves text to a remote-only project with the same id', async () => {
    const navigate = vi.fn()
    setHostNavigatorForTests(navigate)
    serveRunOn({ hosts: [build, makeHost('lab', 'Lab', 'connected', [makeProject('copy', 'Copy')])] })
    renderComposerAt('/p/local-app/new')
    await waitFor(() => expect(textarea().disabled).toBe(false))
    fireEvent.change(textarea(), { target: { value: 'Count invoices' } })
    const search = await openProjects()
    expect(screen.getAllByRole('option')).toHaveLength(2)
    fireEvent.change(search, { target: { value: 'lab' } })
    expect(screen.getByRole('option').textContent).toContain('squawk')
    fireEvent.change(search, { target: { value: 'build' } })
    fireEvent.click(screen.getByRole('option', { name: /Reports.*Build box/ }))
    expect(navigate).toHaveBeenCalledWith('/h/build/p/local-app/new')
    expect(peekHostDraftHandoff('build', 'local-app')?.text).toBe('Count invoices')
  })

  it('lets the user go back and choose a different checkout by keyboard', async () => {
    const navigate = vi.fn()
    setHostNavigatorForTests(navigate)
    serveRunOn({ hosts: [build, makeHost('lab', 'Lab', 'connected', [{ ...remote, id: 'report-copy' }])] })
    renderComposerAt('/p/local-app/new')
    const search = await openProjects()
    fireEvent.change(search, { target: { value: 'reports' } })
    fireEvent.click(screen.getByRole('option', { name: /Reports.*Build box.*Lab/ }))
    fireEvent.click(screen.getByRole('button', { name: /Back/ }))
    expect(screen.getByPlaceholderText<HTMLInputElement>('search projects…').value).toBe('reports')
    fireEvent.click(screen.getByRole('option'))
    const first = screen.getByRole('button', { name: 'Build box' })
    expect(document.activeElement).toBe(first)
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Lab' }))
    fireEvent.click(document.activeElement!)
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/h/lab/p/report-copy/new')
  })

  it('keeps the draft and file when a host disconnects before confirmation', async () => {
    const navigate = vi.fn()
    setHostNavigatorForTests(navigate)
    let hosts = [build]
    serveRunOn({ getHosts: () => hosts })
    const { client } = renderComposerAt('/p/local-app/new')
    await waitFor(() => expect(textarea().disabled).toBe(false))
    fireEvent.change(textarea(), { target: { value: 'Please keep this' } })
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['log'], 'log.txt', { type: 'text/plain' })] } })
    await screen.findByRole('button', { name: 'Remove log.txt' })
    await openProjects()
    fireEvent.click(screen.getByRole('option', { name: /Reports/ }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('1 attached file does not move')
    hosts = [{ ...build, state: 'unreachable' }]
    await client.invalidateQueries({ queryKey: mainQueryKeys.hostsProjects, exact: true })
    await waitFor(() => expect(client.getQueryData<{ hosts: HostProjectsEntry[] }>(mainQueryKeys.hostsProjects)?.hosts[0]?.state).toBe('unreachable'))
    fireEvent.click(screen.getByRole('button', { name: 'Move draft' }))
    expect((await screen.findByRole('alert')).textContent).toContain('no longer connected')
    expect(textarea().value).toBe('Please keep this')
    expect(screen.getByRole('button', { name: 'Remove log.txt' })).toBeTruthy()
    await openProjects()
    expect(screen.getByRole('option', { name: /Reports.*Build box.*Offline/ }).getAttribute('aria-disabled')).toBe('true')
    expect(navigate).not.toHaveBeenCalled()
  })

  it('refuses to leave when the browser cannot store the draft', async () => {
    const navigate = vi.fn()
    setHostNavigatorForTests(navigate)
    serveRunOn({ hosts: [build] })
    renderComposerAt('/p/local-app/new')
    await waitFor(() => expect(textarea().disabled).toBe(false))
    fireEvent.change(textarea(), { target: { value: 'Keep me' } })
    await openProjects()
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError') })
    fireEvent.click(screen.getByRole('option', { name: /Reports/ }))
    expect((await screen.findByRole('alert')).textContent).toContain('Could not move your draft to Build box')
    expect(textarea().value).toBe('Keep me')
    expect(navigate).not.toHaveBeenCalled()
  })
})
