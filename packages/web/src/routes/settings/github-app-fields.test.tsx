import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GithubAppLevel, GithubAppPermissions, GithubLoginResponse } from '@open-mercato/cezar-api-client/contract/github-login-requests'
import { deleteGithubApp, finishGithubApp, getGithubAppPermissions, getGithubLogin, putGithubLogin } from '@/api/client'
import { useHealth } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'
import { queryKeys } from '@/api/query-keys'
import { hasUnsavedPageInput } from '@/lib/version-reload'
import { chooseOption, openOptions } from '@/test/option-select.testkit'
import { GithubLoginSection } from './github-login-section'

vi.mock('@/api/queries', async importOriginal => ({ ...await importOriginal<object>(), useHealth: vi.fn() }))
vi.mock('@/api/client', async importOriginal => ({
  ...await importOriginal<object>(), getGithubLogin: vi.fn(), putGithubLogin: vi.fn(), finishGithubApp: vi.fn(), deleteGithubApp: vi.fn(), getGithubAppPermissions: vi.fn(),
}))
afterEach(() => { cleanup(); vi.resetAllMocks() })

const KEY = '-----BEGIN RSA PRIVATE KEY-----\nMIIEtestkey\n-----END RSA PRIVATE KEY-----\n'
const app = { id: 'app-123', account: { login: 'acme[bot]', id: 9 }, appId: 123 }
const READ: GithubAppPermissions = { metadata: 'read', contents: 'read' }
const HOST_ONLY: GithubLoginResponse = { cockpit: null, agents: null, logins: [app] }
const using = (level: GithubAppLevel, permissions: GithubAppPermissions = READ, missing?: GithubAppPermissions): GithubLoginResponse =>
  ({ ...HOST_ONLY, cockpit: { ...app, level, permissions, ...(missing ? { missing } : {}) } })

async function show(data: GithubLoginResponse, settingsAdmin = true) {
  vi.mocked(useHealth).mockReturnValue({ data: { capabilities: { settingsAdmin } } } as ReturnType<typeof useHealth>)
  vi.mocked(getGithubLogin).mockResolvedValue(data)
  const client = createQueryClient()
  render(<QueryClientProvider client={client}><GithubLoginSection /></QueryClientProvider>)
  return { client, cockpit: await screen.findByRole('combobox', { name: 'Cockpit login' }) }
}
const sent = () => vi.mocked(putGithubLogin).mock.calls.map(([body]) => body)
const RULE = /^GitHub has no permission to push without the right to merge\./
const SECRETS = /can change workflow files, and a workflow can use the secrets/

describe('the level of a GitHub App', () => {
  it('starts with Read when the user chooses the App', async () => {
    const { cockpit } = await show(HOST_ONLY)
    vi.mocked(putGithubLogin).mockResolvedValue(using('read'))
    await chooseOption(cockpit, 'acme[bot] · App 123')
    expect((await screen.findByRole('combobox', { name: 'Level of the Cockpit login' })).textContent).toBe('Read')
    expect(sent()).toEqual([{ setting: 'cockpit', loginId: 'app-123', level: 'read' }])
    expect(getGithubAppPermissions).not.toHaveBeenCalled()
  })

  it('is another one for the Agents login, with a text about what an agent cannot do', async () => {
    const both = (level: GithubAppLevel): GithubLoginResponse => ({ ...using('contribute'), agents: { ...app, level, permissions: READ } })
    await show(using('contribute'))
    vi.mocked(putGithubLogin).mockResolvedValueOnce(both('read')).mockResolvedValueOnce(both('review'))
    await chooseOption(screen.getByRole('combobox', { name: 'Agents login' }), 'acme[bot] · App 123')
    const level = await screen.findByRole('combobox', { name: 'Level of the Agents login' })
    expect(screen.getByText(/It cannot push, open a pull request, merge or comment\./)).toBeTruthy()
    await chooseOption(level, 'Review')
    expect(await screen.findByText('Also writes comments and reviews. It cannot push or merge.')).toBeTruthy()
    expect([level.textContent, screen.getByRole('combobox', { name: 'Level of the Cockpit login' }).textContent]).toEqual(['Review', 'Contribute'])
    expect(sent()).toEqual([{ setting: 'agents', loginId: 'app-123', level: 'read' }, { setting: 'agents', loginId: 'app-123', level: 'review' }])
  })

  it('lists the levels in order, and says what a push and a workflow file can do', async () => {
    await show(using('read'))
    const level = screen.getByRole('combobox', { name: 'Level of the Cockpit login' })
    expect(screen.queryByText(RULE)).toBeNull()
    await openOptions(level)
    const options = await screen.findAllByRole('option')
    expect(options.map(option => option.textContent)).toEqual(['Read', 'Review', 'Contribute', 'Contribute and workflows', 'Own list'])
    fireEvent.keyDown(options[0]!, { key: 'Escape' })
    vi.mocked(putGithubLogin).mockResolvedValueOnce(using('contribute', { contents: 'write' }))
      .mockResolvedValueOnce(using('contribute-workflows', { contents: 'write', workflows: 'write' }))
    await chooseOption(level, 'Contribute')
    expect(await screen.findByText(RULE)).toBeTruthy()
    expect(screen.queryByText(SECRETS)).toBeNull()
    await chooseOption(level, 'Contribute and workflows')
    expect(await screen.findByText(SECRETS)).toBeTruthy()
    expect(screen.getByText(RULE)).toBeTruthy()
    expect(sent().map(body => 'level' in body && body.level)).toEqual(['contribute', 'contribute-workflows'])
  })

  it('shows a refused level at the field, keeps the saved one, and shows what GitHub took away', async () => {
    await show(using('review', READ, { checks: 'read', pull_requests: 'write' }))
    expect(screen.getByRole('alert').textContent).toBe('The App no longer has on GitHub: Checks (read), Pull requests (write)')
    vi.mocked(putGithubLogin).mockRejectedValue(new Error('The App acme[bot] does not have: contents (write)'))
    const level = screen.getByRole('combobox', { name: 'Level of the Cockpit login' })
    await chooseOption(level, 'Contribute')
    expect(await screen.findByText('The App acme[bot] does not have: contents (write)')).toBeTruthy()
    expect(level.textContent).toBe('Review')
  })

  it('keeps an App that lacks a Read permission on the page, not saved, so that the user can make an own list', async () => {
    const REASON = 'The App acme[bot] does not have: checks (read)'
    const { cockpit } = await show(HOST_ONLY)
    vi.mocked(putGithubLogin).mockRejectedValueOnce(new Error(REASON))
    await chooseOption(cockpit, 'acme[bot] · App 123')
    expect(await screen.findByText(/^Not saved\. Squawk still uses the host login\./)).toBeTruthy()
    expect(screen.getAllByRole('alert').map(alert => alert.textContent)).toEqual([REASON])
    expect(cockpit.textContent).toBe('acme[bot] · App 123')
    const level = screen.getByRole('combobox', { name: 'Level of the Cockpit login' })
    expect(level.textContent).toBe('Choose a level')

    // A second refusal takes the place of the first.
    vi.mocked(putGithubLogin).mockRejectedValueOnce(new Error('Second reason'))
    await chooseOption(level, 'Review')
    expect(await screen.findByText('Second reason')).toBeTruthy()
    expect(screen.queryByText(REASON)).toBeNull()

    vi.mocked(getGithubAppPermissions).mockResolvedValue({ permissions: READ })
    await chooseOption(level, 'Own list')
    await chooseOption(await screen.findByRole('combobox', { name: 'Contents' }), 'Read')
    vi.mocked(putGithubLogin).mockResolvedValueOnce(using('custom', { contents: 'read' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save the list' }))
    expect(await screen.findByText('Contents (read)')).toBeTruthy()
    expect(screen.queryByText(/^Not saved/)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(sent().at(-1)).toEqual({ setting: 'cockpit', loginId: 'app-123', level: 'custom', permissions: { contents: 'read' } })
  })

  it('keeps a refused App and its level on the page when the setting names the same App without a level', async () => {
    const { cockpit } = await show({ ...HOST_ONLY, cockpit: { id: 'app-123', unusable: "'app-123' is a GitHub App, which needs a level" } })
    expect(screen.queryByRole('combobox', { name: 'Level of the Cockpit login' })).toBeNull()
    vi.mocked(putGithubLogin).mockRejectedValueOnce(new Error('The App acme[bot] does not have: checks (read)'))
    await chooseOption(cockpit, 'acme[bot] · App 123')
    expect((await screen.findByText(/^Not saved\./)).textContent)
      .toBe("Not saved. The setting still names 'app-123', which Squawk cannot use. Choose another level or an own list for this App.")
    expect(cockpit.textContent).toBe('acme[bot] · App 123')
    expect(screen.getAllByRole('alert').map(alert => alert.textContent)).toEqual(['The App acme[bot] does not have: checks (read)'])
    vi.mocked(putGithubLogin).mockResolvedValueOnce(using('contribute'))
    await chooseOption(screen.getByRole('combobox', { name: 'Level of the Cockpit login' }), 'Contribute')
    await waitFor(() => expect(screen.queryByText(/^Not saved/)).toBeNull())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(sent().map(body => 'level' in body && body.level)).toEqual(['read', 'contribute'])
  })

  it('goes back from a refused App to the saved login without a request', async () => {
    const { cockpit } = await show(HOST_ONLY)
    vi.mocked(putGithubLogin).mockRejectedValueOnce(new Error('refused'))
    await chooseOption(cockpit, 'acme[bot] · App 123')
    await screen.findByText(/^Not saved/)
    await chooseOption(cockpit, 'Host login')
    expect(cockpit.textContent).toBe('Host login')
    expect(screen.queryByText(/^Not saved/)).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(sent()).toHaveLength(1)
  })

  it('makes an own list from the permissions that the App has, and saves it only then', async () => {
    await show(using('read'))
    vi.mocked(getGithubAppPermissions).mockResolvedValue({ permissions: { metadata: 'read', contents: 'write', administration: 'read', workflows: 'write' } })
    await chooseOption(screen.getByRole('combobox', { name: 'Level of the Cockpit login' }), 'Own list')
    const contents = await screen.findByRole('combobox', { name: 'Contents' })
    expect(sent()).toEqual([])
    expect(screen.queryByRole('combobox', { name: 'Metadata' })).toBeNull()
    expect([contents.textContent, screen.getByRole('combobox', { name: 'Administration' }).textContent]).toEqual(['Read', 'No access'])
    await openOptions(screen.getByRole('combobox', { name: 'Administration' }))
    const options = await screen.findAllByRole('option')
    expect(options.map(option => option.textContent)).toEqual(['No access', 'Read'])
    fireEvent.click(options[1]!)
    expect(hasUnsavedPageInput()).toBe(true)
    await chooseOption(screen.getByRole('combobox', { name: 'Administration' }), 'No access')
    expect(hasUnsavedPageInput()).toBe(false)
    await chooseOption(screen.getByRole('combobox', { name: 'Administration' }), 'Read')
    await chooseOption(contents, 'Write')
    expect(screen.getByText(RULE)).toBeTruthy()
    vi.mocked(putGithubLogin).mockResolvedValue(using('custom', { contents: 'write', administration: 'read' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save the list' }))
    expect(await screen.findByText('Administration (read), Contents (write)')).toBeTruthy()
    expect(hasUnsavedPageInput()).toBe(false)
    expect(sent()).toEqual([{ setting: 'cockpit', loginId: 'app-123', level: 'custom', permissions: { administration: 'read', contents: 'write' } }])
    fireEvent.click(screen.getByRole('button', { name: 'Change the list' }))
    await waitFor(() => expect(getGithubAppPermissions).toHaveBeenCalledTimes(2))
  })
})

describe('Add an existing GitHub App', () => {
  const fill = (appId: string, key: string) => {
    fireEvent.change(screen.getByRole('textbox', { name: 'App ID' }), { target: { value: appId } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Private key' }), { target: { value: key } })
  }
  const key = () => (screen.getByRole('textbox', { name: 'Private key' }) as HTMLTextAreaElement).value

  it.each([['accepts', true], ['refuses', false]])('keeps the key nowhere after GitHub %s it', async (_word, accepted) => {
    const { client } = await show({ ...HOST_ONLY, logins: [] })
    const button = screen.getByRole('button', { name: 'Add App' }) as HTMLButtonElement
    fill('12x', KEY)
    expect(button.disabled).toBe(true)
    fill('123', KEY)
    if (accepted) vi.mocked(putGithubLogin).mockResolvedValue(HOST_ONLY)
    else vi.mocked(putGithubLogin).mockRejectedValue(new Error('GitHub did not accept the App ID with this private key (HTTP 401)'))
    fireEvent.click(button)
    expect(await screen.findByText(accepted ? 'App added. You can now choose it above.' : /did not accept the App ID/)).toBeTruthy()
    expect(sent()).toEqual([{ appId: 123, privateKey: KEY }])
    expect(key()).toBe('')
    await waitFor(() => expect(JSON.stringify(client.getMutationCache().getAll().map(mutation => mutation.state))).not.toContain('MIIEtestkey'))
    expect(document.body.innerHTML).not.toContain('MIIEtestkey')
  })

  it.each([['an App ID', '123', ''], ['a key', '', KEY]])('reports %s as unsaved until the field is empty', async (_name, appId, privateKey) => {
    await show(HOST_ONLY)
    expect(hasUnsavedPageInput()).toBe(false)
    fill(appId, privateKey)
    expect(hasUnsavedPageInput()).toBe(true)
    fill('', '')
    expect(hasUnsavedPageInput()).toBe(false)
  })

  it('reads the key from a file', async () => {
    await show(HOST_ONLY)
    const file = new File([KEY], 'app.pem')
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [file] } })
    await waitFor(() => expect(key()).toBe(KEY))
  })
})

describe('the list of GitHub Apps', () => {
  it('finishes an App that has a key and no login', async () => {
    await show({ ...HOST_ONLY, logins: [], unfinishedApps: [{ appId: 123 }] })
    expect(screen.getByText('GitHub App · App 123')).toBeTruthy()
    expect(screen.getByText('Not finished')).toBeTruthy()
    vi.mocked(finishGithubApp).mockResolvedValue(HOST_ONLY)
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }))
    expect(await screen.findByText('acme[bot] · App 123')).toBeTruthy()
    expect(screen.queryByText('Not finished')).toBeNull()
    expect(vi.mocked(finishGithubApp).mock.calls[0]?.[0]).toBe(123)
  })

  it.each([
    ['makes the Cockpit login work again', true],
    ['changes only the list', false],
  ])('reads GitHub again only when Finish %s', async (_label, again) => {
    const before = { id: 'app-123', unusable: "'app-123' is missing from the saved logins" }
    const { client } = await show({ ...HOST_ONLY, cockpit: again ? before : null, logins: [], unfinishedApps: [{ appId: 123 }] })
    const list = queryKeys.github()
    client.setQueryData(list, {})
    vi.mocked(finishGithubApp).mockResolvedValue(again ? using('review') : HOST_ONLY)
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }))
    expect(await screen.findByText('acme[bot] · App 123', { selector: 'li span' })).toBeTruthy()
    expect(client.getQueryState(list)?.isInvalidated).toBe(again)
  })

  it('deletes an App after a question, and shows why it cannot', async () => {
    await show({ ...HOST_ONLY, logins: [{ ...app, keyMissing: true }] })
    expect(screen.getByText('Key missing')).toBeTruthy()
    vi.mocked(deleteGithubApp).mockRejectedValueOnce(new Error('in use')).mockResolvedValueOnce({ ...HOST_ONLY, logins: [] })
    for (const last of [false, true]) {
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
      const dialog = await screen.findByRole('alertdialog', { name: 'Delete the login acme[bot]?' })
      expect(dialog.textContent).toContain('The App stays on GitHub.')
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
      if (!last) expect((await screen.findByRole('alert')).textContent).toBe('in use')
    }
    await waitFor(() => expect(screen.queryByText('GitHub Apps')).toBeNull())
  })
})

it('shows the level and no controls for Apps without settings access', async () => {
  await show(using('custom', { contents: 'write' }), false)
  expect((screen.getByRole('combobox', { name: 'Level of the Cockpit login' }) as HTMLButtonElement).disabled).toBe(true)
  for (const name of ['Change the list', 'Add App', 'Delete']) expect(screen.queryByRole('button', { name })).toBeNull()
})
