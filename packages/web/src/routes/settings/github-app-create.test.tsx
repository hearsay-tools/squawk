import { Fragment, StrictMode } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GithubAppOwnerResponse, GithubLoginResponse } from '@open-mercato/cezar-api-client/contract/github-login-requests'
import { ApiError, finishGithubAppRegistration, getGithubAppOwner, getGithubAppPermissions, getGithubLogin, startGithubApp } from '@/api/client'
import { useHealth } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'
import { captureGithubAppReturn, forgetGithubAppReturn } from '@/lib/github-app-return'
import { hasUnsavedPageInput } from '@/lib/version-reload'
import { chooseOption, openOptions } from '@/test/option-select.testkit'
import { GithubLoginSection } from './github-login-section'

vi.mock('@/api/queries', async importOriginal => ({ ...await importOriginal<object>(), useHealth: vi.fn() }))
vi.mock('@/api/client', async importOriginal => ({
  ...await importOriginal<object>(), getGithubLogin: vi.fn(), getGithubAppOwner: vi.fn(), getGithubAppPermissions: vi.fn(), startGithubApp: vi.fn(), finishGithubAppRegistration: vi.fn(),
}))
const PAGE = '/p/demo/settings/github-login'
afterEach(() => { cleanup(); forgetGithubAppReturn(); vi.restoreAllMocks(); vi.resetAllMocks(); window.history.replaceState(null, '', '/') })

const NONE: GithubLoginResponse = { cockpit: null, agents: null, logins: [] }
const ADDED: GithubLoginResponse = { ...NONE, logins: [{ id: 'app-123', account: { login: 'acme[bot]', id: 9 }, appId: 123 }] }

function show(address = PAGE, { settingsAdmin = true, Mode = Fragment as typeof StrictMode } = {}) {
  window.history.replaceState(null, '', address)
  captureGithubAppReturn()
  vi.mocked(useHealth).mockReturnValue({ data: { capabilities: { settingsAdmin } } } as ReturnType<typeof useHealth>)
  if (!vi.mocked(getGithubLogin).getMockImplementation()) vi.mocked(getGithubLogin).mockResolvedValue(NONE)
  const client = createQueryClient()
  render(<Mode><QueryClientProvider client={client}><GithubLoginSection /></QueryClientProvider></Mode>)
  return client
}

describe('Create a GitHub App', () => {
  async function open(owner: GithubAppOwnerResponse) {
    vi.mocked(getGithubAppOwner).mockResolvedValue(owner)
    show(`${PAGE}?private=1#private`)
    fireEvent.click(await screen.findByRole('button', { name: 'Create an App' }))
    return await screen.findByRole('textbox', { name: 'Name' }) as HTMLInputElement
  }
  /** What the browser would post, at the time of the post. */
  function posts() {
    const sent: Array<{ action: string; method: string; fields: Array<[string, unknown]> }> = []
    vi.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(function (this: HTMLFormElement) {
      sent.push({ action: this.action, method: this.method, fields: [...new FormData(this)].map(([name, value]) => [name, JSON.parse(String(value))]) })
    })
    return sent
  }
  const next = () => screen.getByRole('button', { name: 'Continue on GitHub' }) as HTMLButtonElement

  it('asks who owns the repository only when the user opens it, and starts with that organization and Contribute', async () => {
    const name = await open({ owner: 'acme', repository: 'acme/a-very-long.repository_name-for-a-test', ownerType: 'organization' })
    expect(getGithubAppOwner).toHaveBeenCalledTimes(1)
    expect(name.value).toBe('squawk-acme-a-very-long-repository')
    expect(name.value.length).toBeLessThanOrEqual(34)
    expect((screen.getByRole('textbox', { name: 'Organization' }) as HTMLInputElement).value).toBe('acme')
    expect(screen.getByText(/works only in repositories of its owner\. acme\/a-very-long\.repository_name-for-a-test belongs to acme\.$/)).toBeTruthy()
    expect(screen.getByText('GitHub gets the address of this cockpit, so that it can send you back to this page.')).toBeTruthy()
    const level = screen.getByRole('combobox', { name: 'The most that the App may do' })
    expect(level.textContent).toBe('Contribute')
    expect(screen.getByText(/Each project can give the App less\./)).toBeTruthy()
    await openOptions(level)
    expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual(['Read', 'Review', 'Contribute', 'Contribute and workflows'])
  })

  it('does not ask on the load of the page', async () => {
    show()
    await screen.findByRole('button', { name: 'Create an App' })
    expect(getGithubAppOwner).not.toHaveBeenCalled()
  })

  it('posts the prepared App to GitHub with the address of this page, without its query and fragment', async () => {
    await open({ owner: 'acme', repository: 'acme/demo', ownerType: 'organization' })
    const sent = posts()
    const action = 'https://github.com/organizations/acme/settings/apps/new?state=st4te'
    vi.mocked(startGithubApp).mockResolvedValue({ action, manifest: { name: 'n', public: false } })
    fireEvent.click(next())
    await waitFor(() => expect(sent).toEqual([{ action, method: 'post', fields: [['manifest', { name: 'n', public: false, redirect_url: `${window.location.origin}${PAGE}` }]] }]))
    expect(startGithubApp).toHaveBeenCalledWith({ name: 'squawk-acme-demo', organization: 'acme', level: 'contribute' })
    expect(document.querySelector('input[name="manifest"]')).toBeNull()
    // The user comes back with Back: the form still works.
    await waitFor(() => expect(next().disabled).toBe(false))
  })

  it('starts with the own account for the repository of a user, and refuses a name that is no organization', async () => {
    await open({ owner: 'someone', repository: 'someone/demo', ownerType: 'user' })
    const sent = posts()
    const account = screen.getByRole('combobox', { name: 'Owner of the App' })
    expect(account.textContent).toBe('My own account')
    expect(screen.queryByRole('textbox', { name: 'Organization' })).toBeNull()
    vi.mocked(startGithubApp).mockResolvedValue({ action: 'https://github.com.example.com/', manifest: {} })
    fireEvent.click(next())
    expect((await screen.findByRole('alert')).textContent).toBe('The address of the form is not on GitHub')
    expect([sent, vi.mocked(startGithubApp).mock.calls]).toEqual([[], [[{ name: 'squawk-someone-demo', level: 'contribute' }]]])
    await chooseOption(account, 'An organization')
    const organization = screen.getByRole('textbox', { name: 'Organization' })
    for (const [value, disabled] of [['', true], ['a/b', true], ['a..b', true], ['other-org', false]] as const) {
      fireEvent.change(organization, { target: { value } })
      expect(next().disabled).toBe(disabled)
    }
  })

  it.each([
    ['the name', () => screen.getByRole('textbox', { name: 'Name' }), 'squawk-acme-demo'],
    ['the organization', () => screen.getByRole('textbox', { name: 'Organization' }), 'acme'],
  ])('reports an edit of %s as unsaved until the page leaves for GitHub', async (_field, field, prefilled) => {
    await open({ owner: 'acme', repository: 'acme/demo', ownerType: 'organization' })
    const sent = posts()
    expect(hasUnsavedPageInput()).toBe(false)
    fireEvent.change(field(), { target: { value: 'other' } })
    expect(hasUnsavedPageInput()).toBe(true)
    fireEvent.change(field(), { target: { value: prefilled } })
    expect(hasUnsavedPageInput()).toBe(false)
    fireEvent.change(field(), { target: { value: 'other' } })

    vi.mocked(startGithubApp).mockRejectedValueOnce(new ApiError(400, 'refused')).mockResolvedValue({ action: 'https://github.com/settings/apps/new', manifest: {} })
    fireEvent.click(next())
    expect(hasUnsavedPageInput()).toBe(false)
    expect((await screen.findByRole('alert')).textContent).toBe('refused')
    expect(hasUnsavedPageInput()).toBe(true)

    fireEvent.click(next())
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(hasUnsavedPageInput()).toBe(false)
    // The user comes back with Back and edits again.
    fireEvent.change(field(), { target: { value: 'another' } })
    expect(hasUnsavedPageInput()).toBe(true)
  })

  it('reports a chosen owner or level as unsaved, and nothing after Cancel', async () => {
    await open({ owner: 'acme', repository: 'acme/demo', ownerType: 'organization' })
    await chooseOption(screen.getByRole('combobox', { name: 'The most that the App may do' }), 'Read')
    expect(hasUnsavedPageInput()).toBe(true)
    await chooseOption(screen.getByRole('combobox', { name: 'The most that the App may do' }), 'Contribute')
    expect(hasUnsavedPageInput()).toBe(false)
    await chooseOption(screen.getByRole('combobox', { name: 'Owner of the App' }), 'My own account')
    expect(hasUnsavedPageInput()).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(hasUnsavedPageInput()).toBe(false)
  })

  it('lets the user choose when GitHub does not say what the owner is', async () => {
    await open({ owner: 'acme', repository: 'acme/demo' })
    expect(next().disabled).toBe(true)
    await chooseOption(screen.getByRole('combobox', { name: 'Owner of the App' }), 'An organization')
    expect((screen.getByRole('textbox', { name: 'Organization' }) as HTMLInputElement).value).toBe('acme')
    expect(next().disabled).toBe(false)
  })
})

describe('the return from GitHub', () => {
  const RETURN = `${PAGE}?code=c0de-secret&state=st4te`

  it('gets the key once, then shows how to install the App', async () => {
    vi.mocked(getGithubLogin).mockResolvedValueOnce(NONE).mockResolvedValue(ADDED)
    vi.mocked(finishGithubAppRegistration).mockResolvedValue({ appId: 123, login: 'acme[bot]', owner: 'Acme', repository: 'acme/demo' })
    const client = show(RETURN, { Mode: StrictMode })
    expect(await screen.findByText('Squawk added acme[bot]. Now install it on acme/demo, then choose it below.')).toBeTruthy()
    expect((screen.getByRole('link', { name: 'Install on GitHub' }) as HTMLAnchorElement).href).toBe('https://github.com/apps/acme/installations/new')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(vi.mocked(finishGithubAppRegistration).mock.calls).toEqual([[{ code: 'c0de-secret', state: 'st4te' }]])
    // The list has the App, with the same link for a later visit.
    expect(screen.getByText('acme[bot] · App 123')).toBeTruthy()
    expect((screen.getByRole('link', { name: 'Choose repositories' }) as HTMLAnchorElement).href).toBe('https://github.com/apps/acme/installations/new')
    await waitFor(() => expect(JSON.stringify(client.getMutationCache().getAll().map(mutation => mutation.state))).not.toContain('c0de-secret'))
    expect(document.body.innerHTML + JSON.stringify({ ...localStorage })).not.toContain('c0de-secret')

    cleanup()
    show()
    await screen.findByText('acme[bot] · App 123')
    expect(finishGithubAppRegistration).toHaveBeenCalledTimes(1)
  })

  it('warns when the App belongs to another account than the repository', async () => {
    vi.mocked(finishGithubAppRegistration).mockResolvedValue({ appId: 123, login: 'acme[bot]', owner: 'someone', repository: 'acme/demo' })
    show(RETURN)
    expect((await screen.findByRole('alert')).textContent).toBe('The App belongs to someone, but acme/demo belongs to acme. GitHub does not let you install a private App there. Create another App that belongs to acme.')
  })

  describe('and the installation in another tab', () => {
    const install = () => screen.getByRole('link', { name: 'Install on GitHub' })
    const comeBack = () => { fireEvent.focus(window); fireEvent(document, new Event('visibilitychange')) }

    it('is asked for only after the click, each time the user comes back, until the App is installed', async () => {
      vi.mocked(finishGithubAppRegistration).mockResolvedValue({ appId: 123, login: 'acme[bot]', owner: 'acme', repository: 'acme/demo' })
      vi.mocked(getGithubAppPermissions).mockRejectedValueOnce(new ApiError(400, 'not installed')).mockResolvedValue({ permissions: { contents: 'write' } })
      show(RETURN)
      await screen.findByText(/^Squawk added acme\[bot\]/)
      comeBack()
      expect(getGithubAppPermissions).not.toHaveBeenCalled()

      fireEvent.click(install())
      expect(getGithubAppPermissions).not.toHaveBeenCalled()
      comeBack()
      await waitFor(() => expect(getGithubAppPermissions).toHaveBeenCalledTimes(1))
      await vi.mocked(getGithubAppPermissions).mock.results[0]!.value.catch(() => undefined)
      expect(install()).toBeTruthy()
      expect(screen.queryByRole('alert')).toBeNull()

      await waitFor(() => { comeBack(); expect(screen.getByText('acme[bot] is installed on acme/demo. Choose it below as the Cockpit login or the Agents login.')).toBeTruthy() })
      expect(screen.queryByRole('link', { name: 'Install on GitHub' })).toBeNull()
      const asked = vi.mocked(getGithubAppPermissions).mock.calls.length
      comeBack()
      expect(getGithubAppPermissions).toHaveBeenCalledTimes(asked)
      expect(vi.mocked(getGithubAppPermissions).mock.calls[0]![0]).toBe(123)
    })

    it('is not asked for when the App belongs to another account', async () => {
      vi.mocked(finishGithubAppRegistration).mockResolvedValue({ appId: 123, login: 'acme[bot]', owner: 'someone', repository: 'acme/demo' })
      show(RETURN)
      await screen.findByText(/^Squawk added acme\[bot\]/)
      fireEvent.click(install())
      comeBack()
      expect(getGithubAppPermissions).not.toHaveBeenCalled()
      expect(install()).toBeTruthy()
    })
  })

  it.each([
    ['the server says that GitHub gave no answer', new ApiError(503, 'no answer')],
    ['the request did not reach the server', new ApiError(0, 'no answer')],
    ['the host of the project is not ready', new ApiError(409, 'no answer')],
  ])('can be tried again with the same code when %s', async (_case, error) => {
    vi.mocked(finishGithubAppRegistration).mockRejectedValueOnce(error).mockResolvedValue({ appId: 123, login: 'acme[bot]', repository: 'acme/demo' })
    show(RETURN)
    expect((await screen.findByRole('alert')).textContent).toBe('no answer')
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText(/^Squawk added acme\[bot\]/)).toBeTruthy()
    expect(vi.mocked(finishGithubAppRegistration).mock.calls).toEqual([[{ code: 'c0de-secret', state: 'st4te' }], [{ code: 'c0de-secret', state: 'st4te' }]])
  })

  it('stays when the list of logins does not load', async () => {
    vi.mocked(getGithubLogin).mockRejectedValue(new ApiError(400, 'no list'))
    vi.mocked(finishGithubAppRegistration).mockRejectedValueOnce(new ApiError(503, 'no answer')).mockResolvedValue({ appId: 123, login: 'acme[bot]', repository: 'acme/demo' })
    show(RETURN)
    expect(await screen.findByText('GitHub login did not load')).toBeTruthy()
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    expect(await screen.findByText(/^Squawk added acme\[bot\]/)).toBeTruthy()
    expect(screen.getByText('GitHub login did not load')).toBeTruthy()
  })

  it('stays above a setting that names a login Squawk cannot use', async () => {
    vi.mocked(getGithubLogin).mockResolvedValue({ ...ADDED, cockpit: { id: 'gone', unusable: "'gone' is missing from the saved logins" } })
    vi.mocked(finishGithubAppRegistration).mockResolvedValue({ appId: 123, login: 'acme[bot]', repository: 'acme/demo' })
    show(RETURN)
    expect(await screen.findByText(/^Squawk added acme\[bot\]/)).toBeTruthy()
    expect((await screen.findByRole('alert')).textContent).toContain("Squawk cannot use this login: 'gone' is missing")
  })

  it('stays when the list of logins fails after it was there', async () => {
    vi.mocked(getGithubLogin).mockResolvedValueOnce(NONE).mockRejectedValue(new ApiError(400, 'no list'))
    vi.mocked(finishGithubAppRegistration).mockRejectedValue(new ApiError(503, 'no answer'))
    show(RETURN)
    expect(await screen.findByText('GitHub login did not load')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
  })

  it('shows the way out after a refusal, and an unfinished App in the list', async () => {
    vi.mocked(getGithubLogin).mockResolvedValueOnce(NONE).mockResolvedValue({ ...NONE, unfinishedApps: [{ appId: 123 }] })
    vi.mocked(finishGithubAppRegistration).mockRejectedValue(new ApiError(400, 'not finished'))
    show(RETURN)
    expect((await screen.findByRole('alert')).textContent).toBe('not finished')
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect((screen.getByRole('link', { name: 'Open your Apps on GitHub' }) as HTMLAnchorElement).href).toBe('https://github.com/settings/apps')
    expect(screen.getByRole('button', { name: 'Finish' })).toBeTruthy()
    expect(screen.queryByRole('link', { name: 'Choose repositories' })).toBeNull()
  })

  it('sends nothing without settings access', async () => {
    show(RETURN, { settingsAdmin: false })
    await screen.findByRole('combobox', { name: 'Cockpit login' })
    await new Promise(resolve => setTimeout(resolve, 20)) // bound: longer than the timer of the request
    expect(finishGithubAppRegistration).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Create an App' })).toBeNull()
  })
})
