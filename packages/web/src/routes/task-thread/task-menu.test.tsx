import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { queryKeys } from '@/api/query-keys'
import { mainQueryKeys } from '@/api/hosts'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { FileTextIcon, PencilIcon, Trash2Icon } from 'lucide-react'
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { BUNDLED_FEATURE_CAPABILITIES, seedHealthCapabilities } from '@/test/capabilities.testkit'

import { TaskMenu, afterDoneSummary, taskSettingsItem, type TaskMenuGroup } from './task-menu'

/** The task menu (hearsay-tools/squawk#4962): one list of action items in two containers, with
 *  the task's settings behind one row. The items a task shows are pinned in run-header.test.tsx. */
// real-clock: createdAt is fixture data; no assertion reads a date.

afterEach(() => {
  act(() => resetToasts())
  cleanup()
  vi.unstubAllGlobals()
  setApiScope(null)
  resetHostContextForTests()
})

const run = (extra: Partial<ApiRun> = {}): ApiRun => ({
  id: 'r1',
  title: 'Fix flaky e2e shard',
  workflow: 'quick-task',
  task: 'Fix it',
  status: RUN_STATUS.running,
  createdAt: '2026-09-25T12:00:00.000Z',
  tokensUsed: 0,
  archived: false,
  steps: [],
  ...extra,
})

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Answers every PATCH with the run plus the patch, and records the patch bodies. */
function servePatches(answer: (body: unknown) => Response = (body) => json({ ...run(), ...(body as object) })) {
  const patches: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== 'PATCH') return json({})
    const body = JSON.parse(init.body as string) as unknown
    patches.push(body)
    return answer(body)
  }))
  return patches
}

function Harness({ desktop, groups, task = run() }: { desktop: boolean; groups: (task: ApiRun) => TaskMenuGroup[]; task?: ApiRun }) {
  const trigger = useRef<HTMLButtonElement | null>(null)
  const client = createQueryClient()
  seedHealthCapabilities(client, BUNDLED_FEATURE_CAPABILITIES)
  client.setQueryData(queryKeys.health, (current: object | undefined) => ({ ...current, cockpitComponents: [{
    id: 'notes', place: 'task-dialog', title: 'Notes', exportName: 'default', entryUrl: '/api/v1/cockpit/components/notes/entry.mjs',
  }] }))
  client.setQueryData(mainQueryKeys.health, { cockpitComponents: [] })
  return (
    <QueryClientProvider client={client}>
      <TaskMenu desktop={desktop} run={task} groups={groups(task)} triggerRef={trigger} title="Fix flaky e2e shard" />
      <Toaster />
    </QueryClientProvider>
  )
}

const notes = vi.fn()
const remove = vi.fn()
const rename = vi.fn()
const groups = (task: ApiRun): TaskMenuGroup[] => [
  [
    { key: 'rename-task', label: 'Rename', icon: PencilIcon, afterClose: rename },
    { key: 'notes', label: 'Notes / handoff', icon: FileTextIcon, onSelect: notes },
  ],
  [],
  [taskSettingsItem(task)],
  [{ key: 'delete-task', label: 'Delete task…', icon: Trash2Icon, destructive: true, onSelect: remove }],
]

const kebab = () => screen.getByRole('button', { name: 'Run actions' })
const openDesktop = () => {
  fireEvent.pointerDown(kebab(), { button: 0 })
  return within(document.querySelector('[data-slot="run-actions-menu"]') as HTMLElement)
}
const openPhone = () => {
  fireEvent.click(kebab())
  return within(document.querySelector('[data-slot="run-actions-menu"]') as HTMLElement)
}
const labels = (selector: string) => [...document.querySelectorAll(selector)].map((row) => row.querySelector('span')?.textContent)

describe('afterDoneSummary', () => {
  it.each([
    [{}, undefined],
    [{ archiveWhenDone: true }, 'Archive on'],
    [{ autoMergePr: true }, 'Auto-merge on'],
    [{ archiveWhenDone: true, autoMergePr: true }, 'Archive, auto-merge on'],
  ] as const)('names the After Done settings that are on: %j', (settings, summary) => {
    expect(afterDoneSummary(settings)).toBe(summary)
  })
})

describe('the task menu at desktop width', () => {
  it('lists the items in order, and an empty group leaves no divider', () => {
    servePatches()
    render(<Harness desktop groups={groups} />)
    const menu = openDesktop()
    expect(labels('[data-slot="run-actions-menu"] [role="menuitem"]')).toEqual(['Rename', 'Notes / handoff', 'Task settings…', 'Delete task…'])
    // Four groups, one of them empty: two dividers between the three that show.
    expect(menu.getAllByRole('separator')).toHaveLength(2)
    expect(document.querySelector('[data-slot="run-actions-sheet"]')).toBeNull()
  })

  it('holds no switch, check item, heading or help text', () => {
    servePatches()
    render(<Harness desktop groups={groups} task={run({ autoMergePr: true })} />)
    const menu = openDesktop()
    expect(menu.queryAllByRole('menuitemcheckbox')).toHaveLength(0)
    expect(menu.queryAllByRole('switch')).toHaveLength(0)
    expect(document.querySelector('[data-slot="run-actions-menu"] p, [data-slot="dropdown-menu-label"]')).toBeNull()
  })

  it('colours only a destructive item red', () => {
    servePatches()
    render(<Harness desktop groups={groups} />)
    openDesktop()
    const variants = [...document.querySelectorAll('[data-slot="run-actions-menu"] [role="menuitem"]')].map((row) => row.getAttribute('data-variant'))
    expect(variants).toEqual(['default', 'default', 'default', 'destructive'])
  })

  it('names the After Done settings that are on beside "Task settings"', () => {
    servePatches()
    render(<Harness desktop groups={groups} task={run({ autoMergePr: true })} />)
    const row = openDesktop().getByRole('menuitem', { name: /Task settings/ })
    expect(row.querySelector('[data-slot="task-menu-meta"]')?.textContent).toBe('Auto-merge on')
    // The name keeps the label and the note apart.
    expect(row.getAttribute('aria-label')).toBe('Task settings…, Auto-merge on')
  })

  it('opens the settings in a dialog, saves a switch, and returns focus to the menu button', async () => {
    const patches = servePatches()
    render(<Harness desktop groups={groups} />)
    fireEvent.click(openDesktop().getByRole('menuitem', { name: /Task settings/ }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Task settings' }))
    expect(dialog.getAllByRole('switch').map((control) => control.getAttribute('aria-checked'))).toEqual(['false', 'false', 'true', 'true'])
    // The session note describes both access switches, after each switch's own help.
    const note = document.querySelector('[data-slot="task-access-session-note"]') as HTMLElement
    for (const name of ['Allow Squawk workers', 'Allow task messaging']) {
      expect(dialog.getByRole('switch', { name }).getAttribute('aria-describedby')?.split(' ')[1]).toBe(note.id)
    }
    fireEvent.click(dialog.getByRole('switch', { name: 'Auto-merge PR' }))
    await waitFor(() => expect(patches).toEqual([{ autoMergePr: true }]))
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Task settings' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Task settings' })).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(kebab()))
  })

  it('shows a refused save as a toast', async () => {
    servePatches(() => json({ error: 'The task is finished.' }, 409))
    render(<Harness desktop groups={groups} />)
    fireEvent.click(openDesktop().getByRole('menuitem', { name: /Task settings/ }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Task settings' })).getByRole('switch', { name: 'Archive when Done' }))
    expect(await screen.findByText(/The task is finished\./)).toBeTruthy()
  })

  it('shows a refused save as a toast after the settings closed', async () => {
    let refuse = () => {}
    const held = new Promise<Response>((resolve) => { refuse = () => resolve(json({ error: 'The task is finished.' }, 409)) })
    servePatches(() => held as unknown as Response)
    render(<Harness desktop groups={groups} />)
    fireEvent.click(openDesktop().getByRole('menuitem', { name: /Task settings/ }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Task settings' })).getByRole('switch', { name: 'Archive when Done' }))
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Task settings' }), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Task settings' })).toBeNull())
    refuse()
    expect(await screen.findByText(/The task is finished\./)).toBeTruthy()
  })

  it('shows a worker the After Done settings only', async () => {
    servePatches()
    const worker = run({ delegation: { role: 'worker', parentRunId: 'p1' } as ApiRun['delegation'] })
    render(<Harness desktop groups={groups} task={worker} />)
    fireEvent.click(openDesktop().getByRole('menuitem', { name: /Task settings/ }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Task settings' }))
    expect(dialog.getAllByRole('switch').map((control) => control.getAttribute('aria-labelledby')).length).toBe(2)
    expect(dialog.queryByRole('switch', { name: 'Allow Squawk workers' })).toBeNull()
    expect(document.querySelector('[data-slot="task-access-session-note"]')).toBeNull()
  })

  it('runs an item', () => {
    servePatches()
    render(<Harness desktop groups={groups} />)
    fireEvent.click(openDesktop().getByRole('menuitem', { name: 'Notes / handoff' }))
    expect(notes).toHaveBeenCalledOnce()
  })
})

describe('the task menu on a phone', () => {
  it('opens as a bottom sheet with the same items and the task title', () => {
    servePatches()
    render(<Harness desktop={false} groups={groups} />)
    const menu = openPhone()
    const sheet = document.querySelector('[data-slot="run-actions-sheet"]') as HTMLElement
    expect(sheet.getAttribute('role')).toBe('dialog')
    expect(sheet.querySelector('[data-slot="task-menu-task"]')?.textContent).toBe('Fix flaky e2e shard')
    expect(labels('[data-slot="run-actions-menu"] [role="menuitem"]')).toEqual(['Rename', 'Notes / handoff', 'Task settings', 'Delete task…'])
    expect(menu.getAllByRole('separator')).toHaveLength(2)
    expect(menu.queryAllByRole('switch')).toHaveLength(0)
  })

  it('runs an item and closes the sheet', async () => {
    servePatches()
    render(<Harness desktop={false} groups={groups} />)
    fireEvent.click(openPhone().getByRole('menuitem', { name: 'Delete task…' }))
    expect(remove).toHaveBeenCalledOnce()
    await waitFor(() => expect(document.querySelector('[data-slot="run-actions-sheet"]')).toBeNull())
  })

  it('runs an after-close action once the sheet has closed', async () => {
    servePatches()
    rename.mockClear()
    render(<Harness desktop={false} groups={groups} />)
    fireEvent.click(openPhone().getByRole('menuitem', { name: 'Rename' }))
    await waitFor(() => expect(rename).toHaveBeenCalledOnce())
    expect(document.querySelector('[data-slot="run-actions-sheet"]')).toBeNull()
  })

  it('moves between rows with the arrow keys, Home and End', () => {
    servePatches()
    render(<Harness desktop={false} groups={groups} />)
    const menu = openPhone()
    const rows = menu.getAllByRole('menuitem')
    rows[0]!.focus()
    const list = document.querySelector('[data-slot="run-actions-menu"]') as HTMLElement
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rows[1])
    fireEvent.keyDown(list, { key: 'End' })
    expect(document.activeElement).toBe(rows[3])
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(rows[0])
    fireEvent.keyDown(list, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(rows[3])
    fireEvent.keyDown(list, { key: 'Home' })
    expect(document.activeElement).toBe(rows[0])
  })

  it('opens the settings as a second page, saves a switch, and goes back to the menu', async () => {
    const patches = servePatches()
    render(<Harness desktop={false} groups={groups} />)
    fireEvent.click(openPhone().getByRole('menuitem', { name: 'Task settings' }))
    const sheet = within(document.querySelector('[data-slot="run-actions-sheet"]') as HTMLElement)
    const back = sheet.getByRole('button', { name: 'Back to task actions' })
    await waitFor(() => expect(document.activeElement).toBe(back))
    expect(sheet.queryByRole('menu')).toBeNull()
    fireEvent.click(sheet.getByRole('switch', { name: 'Allow task messaging' }))
    await waitFor(() => expect(patches).toEqual([{ allowMessaging: false }]))
    fireEvent.click(back)
    await waitFor(() => expect(document.activeElement).toBe(sheet.getByRole('menuitem', { name: 'Task settings' })))
  })

  it('starts on the menu page each time it opens', async () => {
    servePatches()
    render(<Harness desktop={false} groups={groups} />)
    fireEvent.click(openPhone().getByRole('menuitem', { name: 'Task settings' }))
    fireEvent.keyDown(document.querySelector('[data-slot="run-actions-sheet"]') as HTMLElement, { key: 'Escape' })
    await waitFor(() => expect(document.querySelector('[data-slot="run-actions-sheet"]')).toBeNull())
    expect(openPhone().getByRole('menuitem', { name: 'Task settings' })).toBeTruthy()
  })

  it('closes when the window crosses to desktop width', async () => {
    servePatches()
    const view = render(<Harness desktop={false} groups={groups} />)
    openPhone()
    view.rerender(<Harness desktop groups={groups} />)
    await waitFor(() => expect(document.querySelector('[data-slot="run-actions-sheet"], [data-slot="run-actions-menu"]')).toBeNull())
  })
  it('does not reopen the settings dialog after the window went to phone width and back', async () => {
    servePatches()
    const view = render(<Harness desktop groups={groups} />)
    fireEvent.click(openDesktop().getByRole('menuitem', { name: /Task settings/ }))
    await screen.findByRole('dialog', { name: 'Task settings' })
    view.rerender(<Harness desktop={false} groups={groups} />)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Task settings' })).toBeNull())
    view.rerender(<Harness desktop groups={groups} />)
    expect(screen.queryByRole('dialog', { name: 'Task settings' })).toBeNull()
  })
})

const requestKind = 'request' as const
const fixtureActions = [
  { id: 'edit', order: 1, label: 'Edit note', icon: 'file-text', action: { kind: 'dialog', providerId: 'notes', title: 'Edit note', componentId: 'notes' } },
  { id: 'send', order: 2, label: 'Send', icon: 'send', action: { kind: requestKind, actionId: 'publish', providerId: 'notes', payload: { count: 2 }, successToast: 'Sent' } },
]

function serveActions(ok = true) {
  const posts: Array<{ url: string; body: unknown }> = []
  let reads = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/cockpit-items')) {
      reads++
      return json({ lines: [], actions: fixtureActions })
    }
    if (init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(String(init.body)) })
      return ok ? json({ ok: true }) : json({ error: 'Publish failed' }, 500)
    }
    return json({})
  }))
  return { posts, reads: () => reads }
}

it.each([true, false])('places actions before settings and refreshes after a fixed request (desktop=%s)', async desktop => {
  setApiScope('demo')
  if (!desktop) initHostContext({ pathname: '/h/remote/' })
  const { posts, reads } = serveActions()
  render(<Harness desktop={desktop} groups={groups} />)
  const menu = desktop ? openDesktop() : openPhone()
  const send = await menu.findByRole('menuitem', { name: 'Send' })
  expect(menu.getAllByRole('menuitem').map(item => item.dataset.action)).toEqual([
    'rename-task', 'notes', 'edit', 'send', 'task-settings', 'delete-task',
  ])
  expect(menu.getAllByRole('separator')).toHaveLength(3)
  fireEvent.click(send)
  expect(await screen.findByText('Sent')).toBeTruthy()
  const prefix = desktop ? '' : '/api/v1/hosts/remote'
  expect(posts).toEqual([{ url: `${prefix}/api/v1/p/demo/runs/r1/cockpit-actions/publish`, body: { providerId: 'notes', payload: { count: 2 } } }])
  await waitFor(() => expect(reads()).toBeGreaterThan(1))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('reports a refused request without opening a dialog', async () => {
  serveActions(false)
  render(<Harness desktop groups={groups} />)
  fireEvent.click(await openDesktop().findByRole('menuitem', { name: 'Send' }))
  expect(await screen.findByText(/Publish failed/)).toBeTruthy()
})

it.each([true, false])('keeps a remote-only dialog dismissible outside the menu (desktop=%s)', async desktop => {
  initHostContext({ pathname: '/h/remote/' })
  serveActions()
  render(<Harness desktop={desktop} groups={groups} />)
  const menu = desktop ? openDesktop() : openPhone()
  fireEvent.click(await menu.findByRole('menuitem', { name: 'Edit note' }))
  const notice = await screen.findByText(/only installed on the remote host/)
  expect(notice.closest('[data-slot="plugin-task-dialog"]')).not.toBeNull()
  expect(screen.queryByRole('menu')).toBeNull()
  expect(document.querySelector('link[href*="cockpit/components"]')).toBeNull()
  if (desktop) fireEvent.keyDown(document, { key: 'Escape' })
  else fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  await waitFor(() => expect(document.activeElement).toBe(kebab()))
  expect(screen.queryByRole('dialog')).toBeNull()
})
