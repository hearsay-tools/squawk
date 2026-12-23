import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { chooseOption, selectedValue } from '@/test/option-select.testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { createQueryClient } from '@/api/query-client'
import { ArchiveOnMergeField, GlobalArchiveOnMergeField } from './archive-on-merge-field'
import { useConfig, useWorkspaceConfig } from '@/api/queries'
import { putConfig, putWorkspaceConfig } from '@/api/client'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { queryKeys } from '@/api/queries'

vi.mock('@/api/queries', async importOriginal => ({ ...await importOriginal<object>(), useConfig: vi.fn(), useWorkspaceConfig: vi.fn() }))
vi.mock('@/api/client', async importOriginal => ({ ...await importOriginal<object>(), putConfig: vi.fn(), putWorkspaceConfig: vi.fn() }))
const config = {
  archiveOnMerge: null, effectiveArchiveOnMerge: false, archiveOnMergeSource: 'default',
  baseBranch: null, defaultRunner: 'claude', systemPrompt: null, defaultModels: {}, modelsLocked: false,
  maxParallel: 2, memoryLimitMb: null, worktreeRetention: 10, liveTitleUpdates: null,
  reviewGate: null, worktreeSetup: null, worktreeSetupIssue: null, worktreeTeardown: null, worktreeTeardownIssue: null, configPath: '/repo/.ai/squawk/config.json',
  allowWorkers: null, effectiveAllowWorkers: true, allowMessaging: null, effectiveAllowMessaging: true,
  spawnGrant: null, effectiveSpawnGrant: { kinds: ['owned-isolated', 'shared'], live: 32, children: { kinds: ['shared'], live: 1 } }, wakeLimit: null,
} satisfies Awaited<ReturnType<typeof putConfig>>
function mount(global = false) {
  vi.mocked(useConfig).mockReturnValue({ isPending: false, isError: false, data: config } as ReturnType<typeof useConfig>)
  vi.mocked(useWorkspaceConfig).mockReturnValue({ isPending: false, isError: false, data: {
    archiveOnMerge: config.archiveOnMerge, effectiveArchiveOnMerge: config.effectiveArchiveOnMerge, archiveOnMergeSource: config.archiveOnMergeSource,
  } } as ReturnType<typeof useWorkspaceConfig>)
  return render(<QueryClientProvider client={createQueryClient()}>{global ? <GlobalArchiveOnMergeField /> : <ArchiveOnMergeField />}</QueryClientProvider>)
}
afterEach(() => { cleanup(); vi.resetAllMocks(); setApiScope(null) })
it('shows effective inheritance and saves explicit project false and reset', async () => {
  vi.mocked(putConfig).mockResolvedValue(config as Awaited<ReturnType<typeof putConfig>>)
  const view = mount()
  const field = () => screen.getByLabelText('Archive tasks after PRs merge')
  expect(screen.getByText(/Currently disabled.*default/i)).not.toBeNull()
  await chooseOption(field(), 'Disabled')
  await waitFor(() => expect(putConfig).toHaveBeenCalledWith({ archiveOnMerge: false }, 'default'))
  await waitFor(() => expect((field() as HTMLButtonElement).disabled).toBe(false))
  // The saved answer is what the field shows next; a select reports only a change of value.
  vi.mocked(useConfig).mockReturnValue({ isPending: false, isError: false, data: { ...config, archiveOnMerge: false } } as ReturnType<typeof useConfig>)
  view.rerender(<QueryClientProvider client={createQueryClient()}><ArchiveOnMergeField /></QueryClientProvider>)
  await waitFor(() => expect(selectedValue(field())).toBe('disabled'))
  await chooseOption(field(), 'Inherit global setting')
  await waitFor(() => expect(putConfig).toHaveBeenLastCalledWith({ archiveOnMerge: null }, 'default'))
})
it('saves global preference and reports a failed write without changing selection or a Saved cue', async () => {
  vi.mocked(putWorkspaceConfig).mockRejectedValue(new Error('disk is read-only'))
  mount(true)
  await chooseOption(screen.getByLabelText('Archive tasks after PRs merge'), 'Enabled')
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('disk is read-only'))
  expect(selectedValue(screen.getByLabelText('Archive tasks after PRs merge'))).toBe('inherit')
  expect(putWorkspaceConfig).toHaveBeenCalledWith({ archiveOnMerge: true })
  expect(document.querySelector('[data-slot="settings-saved-cue"]')?.textContent).toBe('')
})
it('disables the control until a save settles', async () => {
  vi.mocked(putConfig).mockReturnValue(new Promise(() => {}))
  mount()
  await chooseOption(screen.getByLabelText('Archive tasks after PRs merge'), 'Enabled')
  await waitFor(() => expect((screen.getByLabelText('Archive tasks after PRs merge') as HTMLButtonElement).disabled).toBe(true))
  expect(screen.getByText('Saving…')).not.toBeNull()
})
it('shows a quiet Saved cue once an instant save lands, and none after a failure', async () => {
  vi.mocked(putConfig).mockResolvedValue(config as Awaited<ReturnType<typeof putConfig>>)
  mount()
  const cue = () => document.querySelector('[data-slot="settings-saved-cue"]')?.textContent
  expect(cue()).toBe('')
  await chooseOption(screen.getByLabelText('Archive tasks after PRs merge'), 'Enabled')
  await waitFor(() => expect(cue()).toBe('Saved'))
})
it('keeps a delayed project save in its originating cache after switching projects', async () => {
  setApiScope('a')
  const originKey = queryKeys.config
  const client = createQueryClient()
  vi.mocked(useConfig).mockReturnValue({ isPending: false, isError: false, data: config } as ReturnType<typeof useConfig>)
  let finish!: (value: Awaited<ReturnType<typeof putConfig>>) => void
  vi.mocked(putConfig).mockReturnValue(new Promise(resolve => { finish = resolve }))
  render(<QueryClientProvider client={client}><ArchiveOnMergeField /></QueryClientProvider>)
  await chooseOption(screen.getByLabelText('Archive tasks after PRs merge'), 'Enabled')
  setApiScope('b')
  const destinationKey = queryKeys.config
  client.setQueryData(destinationKey, { ...config, baseBranch: 'b' })
  const saved = { ...config, archiveOnMerge: true, baseBranch: 'a' }
  finish(saved)
  await waitFor(() => expect(client.getQueryData(originKey)).toEqual(saved))
  expect(client.getQueryData(destinationKey)).toEqual({ ...config, baseBranch: 'b' })
  expect(putConfig).toHaveBeenCalledWith({ archiveOnMerge: true }, 'a')
})
it('renders loading and load failure explicitly', () => {
  vi.mocked(useWorkspaceConfig).mockReturnValue({ isPending: true } as ReturnType<typeof useWorkspaceConfig>)
  const client = createQueryClient()
  const result = render(<QueryClientProvider client={client}><GlobalArchiveOnMergeField /></QueryClientProvider>)
  expect(screen.getByRole('status').textContent).toContain('Loading')
  vi.mocked(useWorkspaceConfig).mockReturnValue({ isPending: false, isError: true, error: new Error('offline') } as ReturnType<typeof useWorkspaceConfig>)
  result.rerender(<QueryClientProvider client={client}><GlobalArchiveOnMergeField /></QueryClientProvider>)
  expect(screen.getByRole('alert').textContent).toContain('offline')
})
