import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { PluginOperationRequest, PluginReview } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { TRUST_WARNING as CLI_TRUST_WARNING } from '../../../../../cezar/src/plugin/installer.ts'
import { jsonResponse } from '@/test/fetch-routes'
import { digestOf, NOTES, NOTES_REVIEW, OFFICIAL_REVIEW, WEBHOOKS_INSTALLED } from './installed.testkit'
import { SOURCE_ONLY, TOO_NEW, UNCHECKED, WEBHOOKS } from './marketplace.testkit'
import {
  button, describedBy, dialog, inDialog, isOff, nextRead, openPlugins, PluginServer, press, reviewSource, settle, status,
} from './plugins-page.testkit'
import { PLUGINS_MARKETPLACE_PATH } from './plugins-tab'
import { TRUST_WARNING } from './review-details'

vi.mock('@/api/queries', async importOriginal => ({ ...await importOriginal<object>(), useHealth: vi.fn() }))

let server: PluginServer
beforeEach(() => { server = new PluginServer().listen() })
afterEach(() => server.close())

const openMarketplace = () => openPlugins(PLUGINS_MARKETPLACE_PATH)
const trust = () => screen.getByRole<HTMLInputElement>('checkbox', { name: 'I trust the author of this plugin' })
const finish = async (review: Partial<PluginReview> = {}) => { server.succeed({ kind: 'review', review: { ...NOTES_REVIEW, ...review } }); await nextRead() }
const fail = async (...error: Parameters<PluginServer['fail']>) => { server.fail(...error); await nextRead() }
const value = (name: string) => within(dialog()).getByText(name, { selector: 'dt' }).nextElementSibling!.textContent

/** Review `source`, trust it, and start the install. */
async function installReviewed(source = '@ann/notes', review: Partial<PluginReview> = {}) {
  await reviewSource(source)
  await finish(review)
  fireEvent.click(trust())
  await press('Install')
}

describe('a review for an install', () => {
  it('shows what the package is, and installs exactly that after the consent', async () => {
    await openMarketplace()
    await reviewSource(' @ann/notes ')
    expect(server.started).toEqual([{ action: 'review-install', source: '@ann/notes' }])
    expect(dialog().textContent).toContain('This installs nothing and runs no code of the plugin.')
    expect(isOff('Install')).toBe(true)
    await finish()
    expect(inDialog().getByRole('heading', { name: '@ann/notes' })).toBeTruthy()
    expect(inDialog().getByText('Third-party')).toBeTruthy()
    expect(['Version', 'Plugin ID', 'Source', 'Integrity', 'Digest', 'Works with Squawk'].map(value)).toEqual(
      ['1.0.0', 'notes', 'npm: @ann/notes', 'sha512-notes', digestOf('a'), '>=0.19.0. This cockpit runs 0.20.0.'])
    expect(dialog().textContent).toContain(`Warning: ${TRUST_WARNING}`)
    expect(describedBy(button('Install'))).toBe('Install is off until you select “I trust the author of this plugin”.')
    await press('Install')
    expect(server.started).toHaveLength(1)
    fireEvent.click(trust())
    await press('Install')
    expect(server.started[1]).toEqual({ action: 'install', source: '@ann/notes', expectDigest: digestOf('a') })
    expect(dialog().textContent).toContain('Installing @ann/notes… This can take some minutes.')

    server.installed = { plugins: [{ ...NOTES, state: 'pending-install', loadedVersion: null }] }
    server.succeed({ kind: 'installed', id: 'notes', version: '1.0.0', digest: digestOf('a') })
    await nextRead()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(status()).toBe('Installed notes 1.0.0. New hsq commands use this change now. This cockpit uses it after you restart hsq serve.')
  })

  it('starts from an entry, and an official package needs no consent', async () => {
    await openMarketplace()
    button(`Review and install ${WEBHOOKS.name}`).focus()
    await press(`Review and install ${WEBHOOKS.name}`)
    expect(server.started).toEqual([{ action: 'review-install', source: WEBHOOKS.installSource }])
    await finish(OFFICIAL_REVIEW)
    expect(inDialog().getByText('Official')).toBeTruthy()
    expect(dialog().textContent).toContain('npm’s public registry confirms that Hearsay Tools published this package.')
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(isOff('Install')).toBe(false)
    await press('Cancel')
    expect(document.activeElement).toBe(button(`Review and install ${WEBHOOKS.name}`))
  })

  it.each(['open', 'closed'])('leaves the focus on the tab when its button goes away, with the window %s until the end', async window => {
    await openMarketplace()
    const opener = button(`Review and install ${WEBHOOKS.name}`)
    opener.focus()
    await press(`Review and install ${WEBHOOKS.name}`)
    await finish(OFFICIAL_REVIEW)
    await press('Install')
    if (window === 'closed') {
      await press('Close')
      expect(document.activeElement).toBe(opener)
    }
    server.installed = { plugins: [{ ...WEBHOOKS_INSTALLED, state: 'pending-install', loadedVersion: null }] }
    server.succeed({ kind: 'installed', id: 'webhooks', version: '1.2.0', digest: OFFICIAL_REVIEW.digest })
    await nextRead()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(opener.isConnected).toBe(false)
    expect(document.activeElement).toBe(screen.getByRole('tabpanel'))
  })

  it('shows the commit of a git source', async () => {
    await openMarketplace()
    await reviewSource('https://github.com/ann/notes#v1')
    await finish({ source: { kind: 'git', url: 'https://github.com/ann/notes', ref: 'v1', commit: 'c0ffee' } })
    expect(value('Commit')).toBe('c0ffee')
    expect(value('Source')).toBe('GitHub: https://github.com/ann/notes#v1')
  })

  it.each([
    ['failed', 'npm’s public registry does not confirm these files. Squawk treats it as third-party.'],
    ['unavailable', 'npm’s public registry did not answer, so Squawk could not check who published it.'],
  ] as const)('says that the proof of an official name is %s', async (officialProof, text) => {
    await openMarketplace()
    await reviewSource(WEBHOOKS.name)
    await finish({ ...OFFICIAL_REVIEW, tier: 'third-party', officialProof })
    const provenance = document.querySelector('[data-slot="plugin-provenance"]')!.textContent
    expect(provenance).toContain('This package has an official name, but')
    expect(provenance).toContain(text)
    expect(provenance).toContain('After the install, the Installed tab shows “Official”, because it reads only the name.')
    expect(trust().checked).toBe(false)
  })

  it('starts without the consent of the review before', async () => {
    await openMarketplace()
    await reviewSource('@ann/notes')
    await finish()
    fireEvent.click(trust())
    expect(isOff('Install')).toBe(false)
    await press('Cancel')
    await reviewSource('@ann/notes')
    await finish()
    expect(trust().checked).toBe(false)
    expect(isOff('Install')).toBe(true)
  })

  it('offers a review for an entry that Squawk could not check, and none for one that is installed, not compatible or not built', async () => {
    server.marketplace = { ...server.marketplace, entries: [UNCHECKED, WEBHOOKS, TOO_NEW, SOURCE_ONLY] }
    server.installed = { plugins: [WEBHOOKS_INSTALLED] }
    await openMarketplace()
    expect(screen.getAllByRole('button', { name: /^Review and install/ })).toEqual([button(`Review and install ${UNCHECKED.name}`)])
    expect(within(screen.getByRole('heading', { name: WEBHOOKS.name }).closest('li')!).getByText('Installed')).toBeTruthy()
  })

  it('gives the command for a source that the cockpit does not take', async () => {
    await openMarketplace()
    await reviewSource('git@example.test:ann/my notes')
    expect(server.started).toEqual([])
    expect(screen.getByRole('alert').textContent).toContain('The cockpit installs only npm packages and https://github.com repositories.')
    expect(screen.getByText("hsq plugins install 'git@example.test:ann/my notes'").tagName).toBe('CODE')
  })

  it('uses the warning of the command line', async () => {
    await openMarketplace()
    await reviewSource('@ann/notes')
    await finish()
    expect(TRUST_WARNING).toBe(CLI_TRUST_WARNING)
    expect(dialog().querySelector('[data-slot="plugin-trust-warning"]')?.textContent).toBe(`Warning: ${CLI_TRUST_WARNING}`)
  })
})

describe('a review for an update', () => {
  const review = async (changes: Partial<PluginReview> = {}) => {
    await openPlugins()
    await press('Update notes')
    await finish({ version: '1.1.0', digest: digestOf('c'), previous: { version: '1.0.0', digest: digestOf('a') }, ...changes })
  }

  it('shows the installed version and sends the digest of the new one', async () => {
    await review()
    expect(dialog().textContent).toContain('Review the update of notes')
    expect([value('Version'), value('Installed version')]).toEqual(['1.1.0', '1.0.0'])
    fireEvent.click(trust())
    await press('Update')
    expect(server.started).toEqual([{ action: 'review-update', id: 'notes' }, { action: 'update', id: 'notes', expectDigest: digestOf('c') }])
  })

  it('offers nothing when nothing would change', async () => {
    await review({ version: '1.0.0', unchanged: true })
    expect(dialog().textContent).toContain('notes 1.0.0 is up to date. There is nothing to update.')
    expect(inDialog().queryByRole('button', { name: 'Update' })).toBeNull()
  })

  it.each([
    ['other files', digestOf('a'), 'The version is the same, but the files are different.'],
    ['the files that were installed', digestOf('c'), 'This update restores the files of the installed version.'],
  ])('says that the same version has %s', async (_name, digest, text) => {
    await review({ version: '1.0.0', previous: { version: '1.0.0', digest } })
    expect(inDialog().getByText(text)).toBeTruthy()
  })
})

const TAKEN = 'Another plugin has this ID. Choose another ID.'

describe('a refused change', () => {
  it('asks for a new review when the package changed', async () => {
    await openMarketplace()
    await installReviewed()
    await fail('digest-mismatch', 'The package changed after your review. Review it again.')
    expect(dialog().textContent).toContain('The package changed after your review. Review it again.')
    expect(inDialog().queryByRole('button', { name: 'Install' })).toBeNull()
    await press('Review again')
    await finish({ version: '1.0.1', digest: digestOf('d') })
    expect(trust().checked).toBe(false)
    fireEvent.click(trust())
    await press('Install')
    expect(server.started.at(-1)).toEqual({ action: 'install', source: '@ann/notes', expectDigest: digestOf('d') })
  })

  it.each([
    ['id-taken', TAKEN, 'Another plugin ID'],
    ['id-required', 'The package name gives no valid plugin ID. Choose an ID.', 'Plugin ID'],
  ] as const)('takes an ID after %s, and the install sends it', async (code, text, label) => {
    await openMarketplace()
    await reviewSource('@bob/notes')
    await fail(code, text)
    expect(dialog().textContent).toContain(text)
    expect(dialog().textContent).not.toContain('installed already')
    const field = inDialog().getByRole<HTMLInputElement>('textbox', { name: label })
    fireEvent.change(field, { target: { value: 'Not valid' } })
    await press('Review with this ID')
    expect(field.getAttribute('aria-invalid')).toBe('true')
    expect(server.started).toHaveLength(1)
    fireEvent.change(field, { target: { value: 'my-notes' } })
    await press('Review with this ID')
    await finish({ id: 'my-notes' })
    fireEvent.click(trust())
    await press('Install')
    expect(server.started.slice(1)).toEqual<PluginOperationRequest[]>([
      { action: 'review-install', source: '@bob/notes', name: 'my-notes' },
      { action: 'install', source: '@bob/notes', name: 'my-notes', expectDigest: digestOf('a') },
    ])
  })

  it('says that the same package is installed already, not that another plugin has the ID', async () => {
    await openMarketplace()
    await reviewSource('@ann/notes@2')
    await fail('id-taken', TAKEN, 'notes exists already.')
    const installed = 'This plugin is installed already as notes. To update it, use the Installed tab.'
    expect(inDialog().getByText(installed)).toBeTruthy()
    expect(inDialog().getByText('To install it a second time, choose another ID.')).toBeTruthy()
    expect(status()).toBe(`Reviewing @ann/notes@2 failed. ${installed}`)
    expect(document.body.textContent).not.toContain('Another plugin has')
    expect(document.body.textContent).not.toContain('exists already')
  })

  it('says that another plugin has the ID that was chosen for a second copy', async () => {
    server.installed = { plugins: [NOTES, { ...NOTES, id: 'charts', packageName: '@ann/charts', source: { kind: 'npm', spec: '@ann/charts', packageName: '@ann/charts', integrity: 'sha512-charts' } }] }
    await openMarketplace()
    await reviewSource('@ann/notes')
    await fail('id-taken', TAKEN)
    fireEvent.change(inDialog().getByRole('textbox', { name: 'Another plugin ID' }), { target: { value: 'charts' } })
    await press('Review with this ID')
    await fail('id-taken', TAKEN)
    expect(inDialog().getByText(TAKEN)).toBeTruthy()
    expect(dialog().textContent).not.toContain('installed already')
  })

  it.each([
    ['usage', false], ['task-context', false], ['legacy-home', false], ['source-invalid', false], ['fetch-failed', true], ['package-refused', false],
    ['engine-mismatch', false], ['not-installed', false], ['trust-required', true], ['declined', true], ['locked', true], ['manifest-invalid', false],
    ['release-in-use', true], ['failed', true], ['timeout', true],
  ] as const)('shows the text and the message of %s', async (code, again) => {
    await openMarketplace()
    await reviewSource('@ann/notes')
    await fail(code, `Text of ${code}.`, 'a line\nof the command')
    expect(inDialog().getByText(`Text of ${code}.`)).toBeTruthy()
    expect(dialog().textContent).toContain('Message of the command:a line\nof the command')
    expect(inDialog().queryByRole('button', { name: 'Review again' }) !== null).toBe(again)
    expect(screen.queryByRole('textbox', { name: /plugin ID/i })).toBeNull()
  })

  it('shows why the server did not start it, and tries again', async () => {
    await openMarketplace()
    server.refusal = jsonResponse({ error: 'another operation runs' }, 409)
    await reviewSource('@ann/notes')
    expect(dialog().textContent).toContain('another operation runs')
    await press('Review again')
    await finish()
    expect(value('Version')).toBe('1.0.0')
  })
})

const DAMAGED = '`plugins.json` on the host is damaged.'
const RUNNING = { action: 'remove', id: 'other' } as const

describe('a review that is ready behind its button', () => {
  beforeEach(async () => {
    server.installed = { plugins: [NOTES, WEBHOOKS_INSTALLED] }
    await openPlugins()
    await press('Update notes')
    await press('Close')
    await finish({ version: '1.1.0' })
  })
  const remove = async (id: string) => { await press(`Remove ${id}`); await press('Remove plugin') }
  const openReview = async () => { await press('Open the review'); expect(value('Version')).toBe('1.1.0') }

  it('waits there while the person removes another plugin', async () => {
    await remove('webhooks')
    expect(status()).toBe('Removing webhooks…')
    expect(button('Open the review')).toBeTruthy()
    server.succeed({ kind: 'removed', id: 'webhooks' })
    await nextRead()
    expect(status()).toContain('Removed webhooks.')
    await openReview()
  })

  it.each(['webhooks', 'notes'])('waits there when the server refuses to remove %s', async id => {
    server.refusal = jsonResponse({ error: `${id} waits` }, 409)
    await remove(id)
    expect(screen.getByText(`${id} waits`)).toBeTruthy()
    await openReview()
  })

  it.each(['closed', 'open'])('goes when the person removes its plugin, with its window %s at the end', async window => {
    await remove('notes')
    if (window === 'open') await openReview()
    server.succeed({ kind: 'removed', id: 'notes' })
    await nextRead()
    expect(status()).toContain('Removed notes.')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open the review' })).toBeNull()
  })

  it('goes from the page without the right to change plugins, and comes back with it', async () => {
    server.allow({ settingsAdmin: false })
    expect(document.querySelector('[data-slot="plugin-operation"]')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open the review' })).toBeNull()
    server.allow({ settingsAdmin: true })
    await openReview()
  })
})

describe('an open review', () => {
  it('comes back with the reason and the consent when the server refuses its install', async () => {
    await openMarketplace()
    await reviewSource('@ann/notes')
    await finish()
    fireEvent.click(trust())
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
    const reveal = vi.fn()
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: reveal })
    onTestFinished(() => {
      if (original) Object.defineProperty(Element.prototype, 'scrollIntoView', original)
      else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
    })
    server.refusal = jsonResponse({ error: 'another operation runs' }, 409)
    await press('Install')
    expect(reveal.mock.contexts).toEqual([inDialog().getByText('another operation runs').closest('div')!.parentElement])
    expect(value('Version')).toBe('1.0.0')
    expect(trust().checked).toBe(true)
    await press('Install')
    const install = { action: 'install', source: '@ann/notes', expectDigest: digestOf('a') }
    expect(server.started.slice(1)).toEqual([install, install])
    expect(dialog().textContent).not.toContain('another operation runs')
  })

  it.each([
    ['Install', () => finish(OFFICIAL_REVIEW)],
    ['Review again', () => fail('timeout', 'too long')],
    ['Review with this ID', () => fail('id-taken', TAKEN)],
  ] as const)('turns "%s" off while another operation runs, and for a damaged plugins.json', async (name, end) => {
    await openMarketplace()
    await reviewSource(WEBHOOKS.name)
    await end()
    expect(isOff(name)).toBe(false)
    expect(describedBy(button(name))).toBe('')
    server.run(RUNNING)
    await settle(5_100)
    expect(isOff(name)).toBe(true)
    expect(describedBy(button(name))).toBe(`${name} is off until this ends: Removing other.`)
    server.installed = { plugins: [], manifestError: DAMAGED }
    server.succeed({ kind: 'removed', id: 'other' })
    await nextRead()
    expect(isOff(name)).toBe(true)
    expect(describedBy(button(name))).toBe('plugins.json on the host is damaged.')
    await press(name)
    expect(server.started).toHaveLength(1)
  })

  it.each(['running', 'ready'])('closes while it is %s when this cockpit loses the right to change plugins, and does not open again by itself', async state => {
    await openMarketplace()
    await reviewSource('@ann/notes')
    if (state === 'ready') await finish()
    server.allow({ settingsAdmin: false })
    await settle()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.querySelector('[data-slot="plugin-operation"]')).toBeNull()
    if (state === 'running') server.succeed({ kind: 'review', review: NOTES_REVIEW })
    server.allow({ settingsAdmin: true })
    await nextRead()
    expect(screen.queryByRole('dialog')).toBeNull()
    await press('Open the review')
    expect(value('Version')).toBe('1.0.0')
  })

  it('stays when another tab changes a plugin, and its install waits', async () => {
    await openMarketplace()
    await reviewSource('@ann/notes')
    await finish()
    fireEvent.click(trust())
    server.run({ action: 'remove', id: 'other' })
    await settle(5_100)
    expect(value('Version')).toBe('1.0.0')
    expect(describedBy(button('Install'))).toBe('Install is off until this ends: Removing other.')
    server.succeed({ kind: 'removed', id: 'other' })
    await nextRead()
    await press('Install')
    expect(server.started.at(-1)).toEqual({ action: 'install', source: '@ann/notes', expectDigest: digestOf('a') })
  })

  it('says that it is gone when Squawk restarts before its end', async () => {
    await openMarketplace()
    await reviewSource('@ann/notes')
    server.operation = null
    await nextRead()
    expect(dialog().textContent).toContain('This review is gone, because Squawk restarted or another operation started. Review the plugin again.')
    await press('Review again')
    expect(server.started).toHaveLength(2)
  })

  it('waits behind a button after the window closes, and never opens by itself', async () => {
    await openMarketplace()
    await reviewSource('@ann/notes')
    await press('Close')
    await finish()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(status()).toBe('The review of @ann/notes is ready.')

    // Another tab reviews a package, then the server restarts.
    server.run({ action: 'review-install', source: 'other' })
    await settle(5_100)
    expect(status()).toContain('Another tab or person started this.')
    await finish({ packageName: 'other' })
    expect(status()).toBe('The review of @ann/notes is ready.')
    server.operation = null
    await settle(5_100)
    expect(status()).toBe('The review of @ann/notes is ready.')
    await press('Open the review')
    expect(value('Version')).toBe('1.0.0')
  })

  it('installs the second of two packages with the digest of the second, also after a late answer', async () => {
    await openMarketplace()
    await reviewSource('@ann/notes')
    await finish()
    let release!: () => void
    server.heldRead = new Promise(resolve => { release = resolve })
    await settle(5_100)
    await press('Cancel')
    server.heldRead = null
    await reviewSource('@ann/other')
    release()
    await settle()
    expect(dialog().textContent).toContain('Review @ann/other')
    expect(inDialog().queryByRole('heading', { name: '@ann/notes' })).toBeNull()
    await finish({ packageName: '@ann/other', digest: digestOf('e') })
    fireEvent.click(trust())
    await press('Install')
    expect(server.started.at(-1)).toEqual({ action: 'install', source: '@ann/other', expectDigest: digestOf('e') })
  })

  it('comes back after a reload of the page', async () => {
    await openMarketplace()
    await reviewSource('@ann/notes')
    await finish()
    cleanup()
    await openMarketplace()
    expect(value('Digest')).toBe(digestOf('a'))
    expect(trust().checked).toBe(false)
  })
})
