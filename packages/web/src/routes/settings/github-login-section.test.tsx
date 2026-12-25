import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { putGithubLogin } from '@/api/client'
import { useGithubLogin, useHealth } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'
import { chooseOption, selectedValue } from '@/test/option-select.testkit'
import { GithubLoginSection } from './github-login-section'

vi.mock('@/api/queries', async importOriginal => ({ ...await importOriginal<object>(), useGithubLogin: vi.fn(), useHealth: vi.fn() }))
vi.mock('@/api/client', async importOriginal => ({ ...await importOriginal<object>(), putGithubLogin: vi.fn() }))
afterEach(() => { cleanup(); vi.resetAllMocks() })

const login = { id: 'host', account: { login: 'Host', id: 5 }, configDir: '/srv/gh-host' }

it('keeps a saved login with the id "host" apart from the host login', async () => {
  vi.mocked(useHealth).mockReturnValue({ data: { capabilities: { settingsAdmin: true } } } as ReturnType<typeof useHealth>)
  vi.mocked(useGithubLogin).mockReturnValue({ isPending: false, isError: false, data: { agents: null, logins: [login] } } as unknown as ReturnType<typeof useGithubLogin>)
  vi.mocked(putGithubLogin).mockResolvedValue({ agents: login, logins: [login] })
  render(<QueryClientProvider client={createQueryClient()}><GithubLoginSection /></QueryClientProvider>)
  const field = screen.getByRole('combobox', { name: 'Agents login' })
  expect(selectedValue(field)).not.toBe('host')
  await chooseOption(field, /^Host ·/)
  await waitFor(() => expect(vi.mocked(putGithubLogin).mock.calls[0]?.[0]).toEqual({ loginId: 'host' }))
})
