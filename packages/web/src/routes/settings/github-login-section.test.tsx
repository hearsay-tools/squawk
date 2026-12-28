import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GithubLoginResponse } from '@open-mercato/cezar-api-client/contract/github-login-requests'
import { getGithubLogin, putGithubLogin } from '@/api/client'
import { useHealth } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'
import { queryKeys } from '@/api/query-keys'
import { hasUnsavedPageInput } from '@/lib/version-reload'
import { chooseOption, openOptions } from '@/test/option-select.testkit'
import { GithubLoginSection } from './github-login-section'

vi.mock('@/api/queries', async importOriginal => ({ ...await importOriginal<object>(), useHealth: vi.fn() }))
vi.mock('@/api/client', async importOriginal => ({ ...await importOriginal<object>(), getGithubLogin: vi.fn(), putGithubLogin: vi.fn() }))
afterEach(() => { cleanup(); vi.resetAllMocks() })

const host = { id: 'host', account: { login: 'Host', id: 5 }, configDir: '/srv/gh-host' }
const bot = { id: 'bot', account: { login: 'acme-bot', id: 6 }, configDir: '/srv/gh-bot' }
const NONE: GithubLoginResponse = { cockpit: null, agents: null, logins: [host] }

async function show(data: GithubLoginResponse, settingsAdmin = true) {
  vi.mocked(useHealth).mockReturnValue({ data: { capabilities: { settingsAdmin } } } as ReturnType<typeof useHealth>)
  vi.mocked(getGithubLogin).mockResolvedValue(data)
  const client = createQueryClient()
  render(<QueryClientProvider client={client}><GithubLoginSection /></QueryClientProvider>)
  const cockpit = await screen.findByRole('combobox', { name: 'Cockpit login' })
  return { client, cockpit, agents: screen.getByRole('combobox', { name: 'Agents login' }) }
}
const sent = () => vi.mocked(putGithubLogin).mock.calls.map(([body]) => body)

describe('the two logins of a project', () => {
  it('shows the Cockpit login before the Agents login, each with its own choice', async () => {
    const { cockpit, agents } = await show({ cockpit: bot, agents: host, logins: [host, bot] })
    expect(screen.getAllByRole('combobox')).toEqual([cockpit, agents])
    expect([cockpit.textContent, agents.textContent]).toEqual(['acme-bot · /srv/gh-bot', 'Host · /srv/gh-host'])
    expect(screen.getByText('Squawk uses this login when you click Commit, Push, Draft PR or Merge, and to read issues, pull requests and checks. A change applies at the next action.')).toBeTruthy()
    expect(document.body.textContent).toContain('the cockpit, which acts with the Cockpit login')
    expect(document.body.textContent).toContain('It does not lock the agent in.')
    expect(document.body.textContent).toContain('It does not cover a command that starts its own login shell, or the MCP servers of Codex.')
  })

  it.each([['Cockpit login', 'cockpit'], ['Agents login', 'agents']] as const)('saves a choice of the %s, and the host login again', async (name, setting) => {
    await show(NONE)
    vi.mocked(putGithubLogin).mockResolvedValueOnce({ ...NONE, [setting]: host }).mockResolvedValueOnce(NONE)
    const field = screen.getByRole('combobox', { name })
    // The saved login has the id `host`, and the field still shows the host login.
    expect(field.textContent).toBe('Host login')
    await chooseOption(field, /^Host ·/)
    await waitFor(() => expect(field.textContent).toContain('/srv/gh-host'))
    await chooseOption(field, 'Host login')
    await waitFor(() => expect(field.textContent).toBe('Host login'))
    expect(sent()).toEqual([{ setting, loginId: 'host' }, { setting, loginId: null }])
  })

  it('shows why a login was refused at its own field, and keeps the choice', async () => {
    const { cockpit } = await show(NONE)
    vi.mocked(putGithubLogin).mockRejectedValue(new Error('GitHub answered as someone'))
    await chooseOption(cockpit, /^Host ·/)
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('GitHub answered as someone')
    expect(alert.closest('section')).toBe(cockpit.closest('section'))
    expect(cockpit.textContent).toBe('Host login')
  })

  it('holds each other change while one is saved, because each answer has both logins', async () => {
    const { cockpit, agents } = await show(NONE)
    fireEvent.change(screen.getByRole('textbox', { name: 'Add a login' }), { target: { value: '/srv/gh-bot' } })
    const add = screen.getByRole('button', { name: 'Add login' })
    const states = () => [cockpit, agents, add].map(control => (control as HTMLButtonElement).disabled)
    let answer!: (response: GithubLoginResponse) => void
    vi.mocked(putGithubLogin).mockReturnValue(new Promise(resolve => { answer = resolve }))
    await chooseOption(cockpit, /^Host ·/)
    await waitFor(() => expect(states()).toEqual([true, true, true]))
    answer({ ...NONE, cockpit: host })
    await waitFor(() => expect(states()).toEqual([false, false, false]))
    expect(cockpit.textContent).toContain('/srv/gh-host')
  })

  it.each([['cockpit', true], ['agents', false]] as const)('reads GitHub again after a change of the %s login: %s', async (setting, again) => {
    const { client } = await show(NONE)
    const list = queryKeys.github()
    client.setQueryData(list, {})
    vi.mocked(putGithubLogin).mockResolvedValue({ ...NONE, [setting]: host })
    const field = screen.getByRole('combobox', { name: setting === 'cockpit' ? 'Cockpit login' : 'Agents login' })
    await chooseOption(field, /^Host ·/)
    await waitFor(() => expect(field.textContent).toContain('/srv/gh-host'))
    expect(client.getQueryState(list)?.isInvalidated).toBe(again)
  })
})

describe('a setting that names a login Squawk cannot use', () => {
  const REASON = "'gone' is missing from the saved logins"
  const gone = { id: 'gone', unusable: REASON }
  const lost = { id: 'lost', unusable: "'lost' is missing from the saved logins" }
  const alerts = () => screen.queryAllByRole('alert').map(alert => alert.textContent)
  const text = (reason: string) => `Squawk cannot use this login: ${reason}. Choose another login or the host login.`

  it('names each one at its own field, never shows the host login, and repairs one at a time', async () => {
    const { cockpit, agents } = await show({ cockpit: gone, agents: lost, logins: [host] })
    expect([cockpit.textContent, agents.textContent]).toEqual(['gone (cannot be used)', 'lost (cannot be used)'])
    expect(alerts()).toEqual([text(REASON), text(lost.unusable)])
    vi.mocked(putGithubLogin).mockResolvedValueOnce({ cockpit: null, agents: lost, logins: [host] }).mockResolvedValueOnce({ cockpit: null, agents: host, logins: [host] })
    await chooseOption(cockpit, 'Host login')
    await waitFor(() => expect(cockpit.textContent).toBe('Host login'))
    expect(alerts()).toEqual([text(lost.unusable)])
    await chooseOption(agents, /^Host ·/)
    await waitFor(() => expect(agents.textContent).toContain('/srv/gh-host'))
    expect(alerts()).toEqual([])
    expect(sent()).toEqual([{ setting: 'cockpit', loginId: null }, { setting: 'agents', loginId: 'host' }])
  })

  it('saves the same login again', async () => {
    const { agents } = await show({ ...NONE, agents: { id: 'host', unusable: "'host' is a folder login, which cannot have a level" } })
    vi.mocked(putGithubLogin).mockResolvedValue({ ...NONE, agents: host })
    await chooseOption(agents, /^Host ·/)
    await waitFor(() => expect(agents.textContent).toContain('/srv/gh-host'))
    expect(sent()).toEqual([{ setting: 'agents', loginId: 'host' }])
  })

  it('gives only the reason without settings access', async () => {
    const { cockpit } = await show({ ...NONE, cockpit: gone }, false)
    expect((cockpit as HTMLButtonElement).disabled).toBe(true)
    expect(cockpit.textContent).toBe('gone (cannot be used)')
    expect(alerts()).toEqual([`Squawk cannot use this login: ${REASON}.`])
  })
})

describe('Add a login', () => {
  it('reports a typed folder as unsaved until it is added', async () => {
    await show(NONE)
    vi.mocked(putGithubLogin).mockResolvedValue({ ...NONE, logins: [host, bot] })
    expect(hasUnsavedPageInput()).toBe(false)
    fireEvent.change(screen.getByRole('textbox', { name: 'Add a login' }), { target: { value: '/srv/gh-bot' } })
    expect(hasUnsavedPageInput()).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Add login' }))
    await waitFor(() => expect(hasUnsavedPageInput()).toBe(false))
  })

  it('puts the new login in both lists, selects nothing, and says so', async () => {
    const { cockpit, agents } = await show(NONE)
    vi.mocked(putGithubLogin).mockResolvedValue({ ...NONE, logins: [host, bot] })
    const folder = screen.getByRole('textbox', { name: 'Add a login' })
    fireEvent.change(folder, { target: { value: ' /srv/gh-bot ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add login' }))
    expect(await screen.findByText('Login added. You can now choose it above.')).toBeTruthy()
    expect(sent()).toEqual([{ configDir: '/srv/gh-bot' }])
    expect((folder as HTMLInputElement).value).toBe('')
    for (const field of [cockpit, agents]) {
      expect(field.textContent).toBe('Host login')
      await openOptions(field)
      const options = await screen.findAllByRole('option')
      expect(options.map(option => option.textContent)).toEqual(['Host login', 'Host · /srv/gh-host', 'acme-bot · /srv/gh-bot'])
      fireEvent.keyDown(options[0]!, { key: 'Escape' })
    }
  })
})

it('is read-only without settings access', async () => {
  const { cockpit, agents } = await show({ cockpit: host, agents: null, logins: [host] }, false)
  for (const field of [cockpit, agents]) expect((field as HTMLButtonElement).disabled).toBe(true)
  expect(screen.queryByRole('button', { name: 'Add login' })).toBeNull()
  expect(screen.getByText(/^You can change these logins only on the host/)).toBeTruthy()
})

describe('while the page does not know yet what the user can change', () => {
  const mockHealth = (answer: object) => vi.mocked(useHealth).mockReturnValue(answer as ReturnType<typeof useHealth>)
  const page = (client: ReturnType<typeof createQueryClient>) => <QueryClientProvider client={client}><GithubLoginSection /></QueryClientProvider>

  it.each([true, false])('keeps the loading line, then shows the whole form at once (settings access: %s)', async settingsAdmin => {
    mockHealth({ data: undefined, error: null })
    vi.mocked(getGithubLogin).mockResolvedValue(NONE)
    const client = createQueryClient()
    const { rerender } = render(page(client))
    await waitFor(() => expect(client.getQueryData(queryKeys.githubLogin)).toEqual(NONE))
    expect(document.body.textContent).toBe('Loading GitHub login…')
    mockHealth({ data: { capabilities: { settingsAdmin } }, error: null })
    rerender(page(client))
    expect(screen.queryByText('Loading GitHub login…')).toBeNull()
    expect((screen.getByRole('combobox', { name: 'Cockpit login' }) as HTMLButtonElement).disabled).toBe(!settingsAdmin)
    expect(screen.queryByRole('button', { name: 'Add login' }) !== null).toBe(settingsAdmin)
    expect(screen.queryByText(/^You can change these logins only on the host/) !== null).toBe(!settingsAdmin)
  })

  it('says why the page did not load, and keeps a loaded form when a later read fails', async () => {
    mockHealth({ data: undefined, error: new Error('Squawk did not answer') })
    vi.mocked(getGithubLogin).mockResolvedValue(NONE)
    const client = createQueryClient()
    const { rerender } = render(page(client))
    expect(await screen.findByText('Squawk did not answer')).toBeTruthy()
    expect(screen.queryByRole('combobox')).toBeNull()
    mockHealth({ data: { capabilities: { settingsAdmin: true } }, error: new Error('Squawk did not answer') })
    rerender(page(client))
    expect(await screen.findByRole('button', { name: 'Add login' })).toBeTruthy()
    expect(screen.queryByText('Squawk did not answer')).toBeNull()
  })
})
