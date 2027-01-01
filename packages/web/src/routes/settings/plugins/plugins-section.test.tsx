import { act, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InstalledPlugin } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { jsonResponse } from '@/test/fetch-routes'
import { initHostContext } from '@/lib/host-context'
import { PLUGINS_SETTINGS_PATH } from '../registry'
import { BUNDLED, MANUAL, NOTES, NOTES_REVIEW, WEBHOOKS_INSTALLED } from './installed.testkit'
import { WEBHOOKS } from './marketplace.testkit'
import {
  address, button, describedBy, isOff, nextRead, openPlugins, plugin, PluginServer, press, settle, status,
} from './plugins-page.testkit'
import { PLUGINS_MARKETPLACE_PATH } from './plugins-tab'

vi.mock('@/api/queries', async importOriginal => ({ ...await importOriginal<object>(), useHealth: vi.fn() }))

let server: PluginServer
beforeEach(() => { server = new PluginServer() })
afterEach(() => server.close())

const AFTER = 'New hsq commands use this change now. This cockpit uses it after you restart hsq serve.'
const tab = (name: string) => screen.getByRole('tab', { name })
/** Radix changes the tab on the press of the button. */
const show = async (name: string) => { fireEvent.mouseDown(tab(name)); await settle() }
const changeButtons = () => screen.queryAllByRole('button', { name: /^(Update|Remove|Review|Install from)/ })

describe('the tabs', () => {
  it('open on Installed, and the address keeps the Marketplace and its search', async () => {
    server.listen()
    await openPlugins(PLUGINS_SETTINGS_PATH)
    expect(tab('Installed').getAttribute('aria-selected')).toBe('true')
    expect(plugin('notes')).not.toBeNull()
    await show('Marketplace')
    expect(address()).toBe(PLUGINS_MARKETPLACE_PATH)
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search plugins' }), { target: { value: 'web' } })
    await show('Installed')
    expect(address()).toMatch(/^\/settings\/global\/plugins\??$/)
    await show('Marketplace')
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search plugins' }).value).toBe('web')
  })

  it('open the Marketplace from its address', async () => {
    server.listen()
    await openPlugins(PLUGINS_MARKETPLACE_PATH)
    expect(tab('Marketplace').getAttribute('aria-selected')).toBe('true')
    expect(screen.getByRole('heading', { name: WEBHOOKS.name })).toBeTruthy()
  })
})

describe('the Installed tab', () => {
  const row = (changes: Partial<InstalledPlugin>): InstalledPlugin => ({ ...NOTES, ...changes })
  const state = (id: string) => [...plugin(id).querySelectorAll('[data-slot="plugin-state"], [data-slot="installed-state"]')].map(element => element.textContent)

  it('shows every origin with its tier, version, source and state', async () => {
    server.installed = { plugins: [NOTES, row({ id: 'webhooks', tier: 'official', source: { kind: 'git', url: 'https://github.com/hearsay-tools/webhooks', ref: 'v1', commit: 'c' } }), MANUAL, BUNDLED] }
    server.listen()
    await openPlugins()
    const notes = within(plugin('notes'))
    for (const text of ['Third-party', '@ann/notes', 'Version 1.0.0.', 'From npm: @ann/notes', 'Active']) expect(notes.getByText(text)).toBeTruthy()
    expect(within(plugin('webhooks')).getByText('Official')).toBeTruthy()
    expect(within(plugin('webhooks')).getByText('From GitHub: https://github.com/hearsay-tools/webhooks#v1')).toBeTruthy()
    expect(within(screen.getByRole('list', { name: 'Plugins in the host folder' })).getByText('Local')).toBeTruthy()
    expect(within(plugin('my-tool')).getByText('From a folder on the host')).toBeTruthy()
    expect(plugin('automations')).toBeNull()
    await press('Bundled with Squawk (1)')
    expect(within(plugin('automations')).getByText('Bundled')).toBeTruthy()
    expect(plugin('automations').querySelector('[data-slot="installed-version"]')).toBeNull()
  })

  it.each<[string, Partial<InstalledPlugin>, string[], string]>([
    ['active', {}, ['Active'], 'Version 1.0.0.'],
    ['pending-install', { state: 'pending-install', loadedVersion: null }, ['Restart needed', 'Loads in this cockpit after a restart.'], 'Version 1.0.0.'],
    ['pending-update', { state: 'pending-update', version: '1.1.0' }, ['Restart needed', 'This cockpit uses the new version after a restart.'], 'Version 1.1.0. This cockpit runs 1.0.0.'],
    ['pending-remove', { state: 'pending-remove', actions: [] }, ['Restart needed', 'Removed. This cockpit still runs it until a restart.'], 'Version 1.0.0.'],
    ['skipped', { state: 'skipped', loadedVersion: null, skipReason: 'incompatible; run `hsq plugins`' }, ['Skipped', 'Not loaded: incompatible; run hsq plugins'], 'Version 1.0.0.'],
    ['a version that nobody knows', { version: null, loadedVersion: null }, ['Active'], 'Version unknown.'],
  ])('tells the state %s', async (_name, changes, texts, version) => {
    server.installed = { plugins: [row(changes)] }
    server.listen()
    await openPlugins()
    expect(state('notes')).toEqual(texts)
    expect(plugin('notes').querySelector('[data-slot="installed-version"]')?.textContent).toBe(version)
  })

  it('shows only the changes that the server allows', async () => {
    server.installed = { plugins: [NOTES, row({ id: 'local', tier: 'local', source: { kind: 'folder' }, actions: ['remove'] }), row({ id: 'gone', state: 'pending-remove', actions: [] }), MANUAL] }
    server.listen()
    await openPlugins()
    expect(changeButtons().map(element => element.getAttribute('aria-label'))).toEqual(['Update notes', 'Remove notes', 'Remove local'])
    expect(within(plugin('local')).getByText('hsq plugins update local').tagName).toBe('CODE')
  })

  it('opens the bundled plugins when one was skipped', async () => {
    server.installed = { plugins: [{ ...BUNDLED, state: 'skipped', skipReason: 'broken' }] }
    server.listen()
    await openPlugins()
    expect(within(plugin('automations')).getByText('Not loaded: broken')).toBeTruthy()
  })

  it('leads to the Marketplace when nothing is installed', async () => {
    server.installed = { plugins: [BUNDLED] }
    server.listen()
    await openPlugins()
    expect(screen.getByRole('heading', { name: 'No plugins installed' })).toBeTruthy()
    await press('Find plugins')
    expect(tab('Marketplace').getAttribute('aria-selected')).toBe('true')
  })

  it('shows a damaged plugins.json above the list, with the way to repair it and no change', async () => {
    server.installed = { plugins: [NOTES], manifestError: '`plugins.json` on the host is damaged.' }
    server.listen()
    await openPlugins()
    const alert = screen.getByRole('alert')
    expect(alert.textContent).toContain('plugins.json on the host is damaged.')
    expect(within(alert).getByText('hsq backup restore plugins.json').tagName).toBe('CODE')
    expect(alert.compareDocumentPosition(plugin('notes')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(changeButtons()).toEqual([])
    await show('Marketplace')
    expect(changeButtons()).toEqual([])
  })

  it('retries a list that did not load, and keeps one that did', async () => {
    server.installed = jsonResponse({ error: 'no list' }, 500)
    server.listen()
    await openPlugins()
    expect(screen.getByRole('heading', { name: 'The installed plugins did not load' })).toBeTruthy()
    server.installed = { plugins: [NOTES] }
    button('Retry').focus()
    await press('Retry')
    expect(plugin('notes')).not.toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('tabpanel'))
    server.installed = jsonResponse({ error: 'no list' }, 500)
    await settle(30_100)
    expect(plugin('notes')).not.toBeNull()
    expect(screen.getByRole('alert').textContent).toBe('The list did not refresh: no list')
    server.installed = { plugins: [NOTES] }
    await settle(5_100)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reads a list that did not load again soon, and keeps its text and the focus until the answer', async () => {
    server.installed = jsonResponse({ error: 'no list' }, 503)
    server.listen()
    await openPlugins()
    const retry = button('Retry')
    retry.focus()
    let answer = () => {}
    server.heldList = new Promise(resolve => { answer = resolve })
    server.installed = { plugins: [NOTES] }
    await settle(5_100)
    expect(screen.getByRole('heading', { name: 'The installed plugins did not load' })).toBeTruthy()
    expect(document.activeElement).toBe(retry)
    expect(retry.textContent).toBe('Retrying…')
    answer()
    await settle()
    expect(plugin('notes')).not.toBeNull()
  })

  it('reads a failed list again soon on the Marketplace, where it marks the installed entries', async () => {
    server.installed = jsonResponse({ error: 'no list' }, 503)
    server.listen()
    await openPlugins(PLUGINS_MARKETPLACE_PATH)
    expect(screen.queryByRole('button', { name: `Review and install ${WEBHOOKS.name}` })).not.toBeNull()
    server.installed = { plugins: [WEBHOOKS_INSTALLED] }
    await settle(5_100)
    expect(screen.queryByRole('button', { name: `Review and install ${WEBHOOKS.name}` })).toBeNull()
  })
})

describe('a removal', () => {
  it('needs a confirmation that names the plugin, then tells its start and its end', async () => {
    server.listen()
    await openPlugins()
    button('Remove notes').focus()
    await press('Remove notes')
    const confirm = screen.getByRole('alertdialog', { name: 'Remove notes?' })
    expect(confirm.textContent).toContain('Squawk deletes the files of @ann/notes 1.0.0 from the host.')
    expect(confirm.textContent).toContain('This cockpit runs the plugin until you restart hsq serve.')
    fireEvent.click(within(confirm).getByRole('button', { name: 'Keep it' }))
    await settle()
    expect(server.started).toEqual([])
    expect(document.activeElement).toBe(button('Remove notes'))

    await press('Remove notes')
    await press('Remove plugin')
    expect(server.started).toEqual([{ action: 'remove', id: 'notes' }])
    expect(status()).toBe('Removing notes…')
    expect(isOff('Update notes')).toBe(true)
    expect(describedBy(button('Update notes'))).toBe('Removing notes…')
    await press('Update notes')
    expect(server.started).toHaveLength(1)

    server.installed = { plugins: [{ ...NOTES, state: 'pending-remove', actions: [] }] }
    server.succeed({ kind: 'removed', id: 'notes' })
    await nextRead()
    expect(status()).toBe(`Removed notes. ${AFTER}`)
    expect(within(plugin('notes')).getByText('Removed. This cockpit still runs it until a restart.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /restart/i })).toBeNull()
  })

  it('tells why it failed, with the message of the command', async () => {
    server.listen()
    await openPlugins()
    await press('Remove notes')
    await press('Remove plugin')
    server.fail('release-in-use', 'A running Squawk uses the files.', 'pid 42 uses 1.0.0')
    await nextRead()
    expect(status()).toBe('Removing notes failed. A running Squawk uses the files.')
    expect(screen.getByText('pid 42 uses 1.0.0')).toBeTruthy()
    expect(isOff('Remove notes')).toBe(false)
  })

  it('tells why the server did not start it', async () => {
    server.listen()
    await openPlugins()
    await press('Remove notes')
    server.refusal = jsonResponse({ error: 'another operation runs' }, 409)
    await press('Remove plugin')
    expect(screen.getByText('another operation runs')).toBeTruthy()
  })

  const openConfirmation = async () => {
    server.listen()
    await openPlugins()
    await press('Remove notes')
    expect(isOff('Remove plugin')).toBe(false)
    expect(describedBy(button('Remove plugin'))).toBe('')
  }
  const expectOff = async (reason: string) => {
    expect(isOff('Remove plugin')).toBe(true)
    expect(describedBy(button('Remove plugin'))).toBe(reason)
    await press('Remove plugin')
    expect(server.started).toEqual([])
    expect(screen.getByRole('alertdialog', { name: 'Remove notes?' })).toBeTruthy()
  }

  it('waits in its open confirmation while another tab changes a plugin', async () => {
    await openConfirmation()
    server.run({ action: 'review-install', source: 'other' })
    await settle(5_100)
    await expectOff('Remove plugin is off until this ends: Reviewing other.')
    server.fail('timeout', 'too long')
    await nextRead()
    await press('Remove plugin')
    expect(server.started).toEqual([{ action: 'remove', id: 'notes' }])
  })

  it('is off in its open confirmation when plugins.json becomes damaged', async () => {
    await openConfirmation()
    server.installed = { plugins: [NOTES], manifestError: '`plugins.json` on the host is damaged.' }
    await settle(30_100)
    await expectOff('plugins.json on the host is damaged.')
  })

  it('closes its confirmation when this cockpit loses the right to change plugins, and does not ask again by itself', async () => {
    await openConfirmation()
    server.allow({ settingsAdmin: false })
    await settle()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    server.allow({ settingsAdmin: true })
    await settle()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(button('Remove notes')).toBeTruthy()
  })
})

describe('the installed list after an operation', () => {
  const PENDING: InstalledPlugin = { ...NOTES, id: 'other', state: 'pending-install', loadedVersion: null }
  const install = { action: 'install', source: 'other', expectDigest: NOTES_REVIEW.digest } as const

  it('is not the answer to a read from before its end', async () => {
    server.run(install)
    server.listen()
    let answer = () => {}
    server.heldList = new Promise(resolve => { answer = resolve })
    await openPlugins()
    server.heldList = null
    server.installed = { plugins: [NOTES, PENDING] }
    server.succeed({ kind: 'installed', id: 'other', version: '1.0.0', digest: NOTES_REVIEW.digest })
    await nextRead()
    expect(plugin('other')).not.toBeNull()
    answer()
    await settle()
    expect(plugin('other')).not.toBeNull()
  })

  it('is read again when the next operation runs already', async () => {
    server.run(install)
    server.listen()
    await openPlugins()
    expect(plugin('other')).toBeNull()
    server.installed = { plugins: [NOTES, PENDING] }
    server.run({ action: 'review-install', source: 'third' })
    await nextRead()
    expect(status()).toContain('Reviewing third…')
    expect(plugin('other')).not.toBeNull()
  })
})

describe('an operation of another tab', () => {
  it('turns the changes off, is named, and its end shows until a restart', async () => {
    server.run({ action: 'update', id: 'other', expectDigest: NOTES_REVIEW.digest })
    server.listen()
    await openPlugins()
    expect(status()).toBe('Updating other… Another tab or person started this. You can change plugins when it ends.')
    expect(isOff('Remove notes')).toBe(true)
    server.succeed({ kind: 'updated', id: 'other', previousVersion: '1.0.0', version: '1.1.0', digest: NOTES_REVIEW.digest })
    await nextRead()
    expect(status()).toBe(`Updated other from 1.0.0 to 1.1.0. ${AFTER}`)
    expect(isOff('Remove notes')).toBe(false)
    server.operation = null
    await settle(5_100)
    expect(status()).toBe('')
  })

  it('does not show when it ended before the page opened', async () => {
    server.run({ action: 'remove', id: 'other' })
    server.succeed({ kind: 'removed', id: 'other' })
    server.listen()
    await openPlugins()
    expect(status()).toBe('')
    expect(isOff('Remove notes')).toBe(false)
  })

  it('shows the age of its result outside the live region', async () => {
    server.listen()
    await openPlugins()
    server.run({ action: 'remove', id: 'other' })
    await settle(5_100)
    server.succeed({ kind: 'removed', id: 'other' })
    await settle(120_000)
    const age = document.querySelector('[data-slot="plugin-operation"] time')!
    expect(age.textContent).toMatch(/ago$/)
    expect(age.closest('[aria-live]')).toBeNull()
  })
})

describe('a page that opens while the server restarts', () => {
  it('says why there is no list and no change, and has both soon after the start', async () => {
    server.installed = jsonResponse({ error: 'starting' }, 503)
    server.readFailure = jsonResponse({ error: 'starting' }, 503)
    server.listen()
    await openPlugins()
    const reason = 'Squawk did not answer. The plugin buttons are off until it answers.'
    expect(screen.getByRole('heading', { name: 'The installed plugins did not load' })).toBeTruthy()
    expect(status()).toBe(reason)
    expect(document.querySelector('[data-slot="plugin-operation-detail"]')!.textContent).toBe('starting')
    await show('Marketplace')
    const review = `Review and install ${WEBHOOKS.name}`
    expect(isOff(review)).toBe(true)
    expect(describedBy(button(review))).toBe(reason)

    let answer = () => {}
    server.heldRead = new Promise(resolve => { answer = resolve })
    server.installed = { plugins: [NOTES] }
    server.readFailure = null
    await settle(5_100)
    expect(status()).toBe(reason)
    answer()
    await settle()
    expect(status()).toBe('')
    expect(isOff(review)).toBe(false)
    await show('Installed')
    expect(isOff('Remove notes')).toBe(false)
  })
})

describe('a lost operation', () => {
  it('names a restart in the middle', async () => {
    server.listen()
    await openPlugins()
    await press('Remove notes')
    await press('Remove plugin')
    server.operation = null
    await nextRead()
    expect(status()).toBe('Squawk restarted during this operation: Removing notes. The Installed tab shows what is installed now.')
    expect(isOff('Remove notes')).toBe(false)
  })

  it('names an end that the page slept through', async () => {
    server.listen()
    await openPlugins()
    await press('Remove notes')
    await press('Remove plugin')
    server.run({ action: 'review-update', id: 'other' })
    server.fail('timeout', 'too long')
    await nextRead()
    expect(status()).toBe('This page missed the end of this operation: Removing notes. The Installed tab shows what is installed now.')
  })
})

describe('a cockpit without the right to change plugins', () => {
  it('gives the commands of the host and how to allow changes', async () => {
    server.listen({ settingsAdmin: false })
    await openPlugins()
    expect(changeButtons()).toEqual([])
    for (const command of ['hsq plugins update <id>', 'hsq plugins remove <id>']) expect(screen.getByText(command).tagName).toBe('CODE')
    expect(document.querySelector('[data-slot="plugins-no-grant"]')!.textContent).toContain('hsq remote-settings enable')
    expect(button('Copy the command that allows plugin changes')).toBeTruthy()
    await show('Marketplace')
    expect(changeButtons()).toEqual([])
    expect(screen.getByText(/^To install a plugin, run its command in a terminal/)).toBeTruthy()
    expect(button(`Copy the install command of ${WEBHOOKS.name}`)).toBeTruthy()
    expect(server.requests.filter(request => request.includes('operations'))).toEqual([])
  })

  it('warns about plugin changes when the host operator allowed them', async () => {
    server.listen({ settingsAdmin: true, remoteSettingsAdmin: true })
    await openPlugins(PLUGINS_MARKETPLACE_PATH)
    const notice = document.querySelector('[data-slot="remote-settings-notice"]')!
    expect(notice.textContent).toContain('Plugins run inside Squawk with all of its file access and agent logins, and anyone who can open this cockpit can change them.')
    expect(screen.queryByText(/^To install a plugin, run its command in a terminal/)).toBeNull()
    expect(button(`Review and install ${WEBHOOKS.name}`)).toBeTruthy()
  })
})

describe('a remote host', () => {
  it('is named, gets the command, and causes no plugin request', async () => {
    initHostContext({ pathname: '/h/builder/settings/global/plugins' })
    server.listen()
    await openPlugins()
    await settle(60_000)
    expect(document.querySelector('[data-slot="plugins-section"]')!.textContent).toContain('builder manages its own plugins.')
    expect(screen.getByRole('link', { name: 'Manage plugins on builder in Hosts' }).getAttribute('href')).toBe('/hosts#host-builder')
    expect(screen.getByText('hsq plugins install <source>').tagName).toBe('CODE')
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(server.requests).toEqual([])
  })
})

it('reads the operation again when the page gets the focus after a sleep', async () => {
  server.listen()
  await openPlugins()
  server.run({ action: 'remove', id: 'other' })
  await act(async () => { document.dispatchEvent(new Event('visibilitychange', { bubbles: true })) })
  await settle()
  expect(status()).toContain('Removing other…')
  expect(screen.queryByRole('dialog')).toBeNull()
})
