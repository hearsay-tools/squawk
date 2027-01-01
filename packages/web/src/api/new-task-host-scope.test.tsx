import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { useWorkersAvailability } from '@/lib/capabilities'
import { getActiveHostId } from '@/lib/host-context'
import { jsonResponse, makeHealthResponse } from '@/test/multi-host.testkit'
import { RUNNERS_RESPONSE } from '@/test/runners.testkit'
import { useRunnerAvailability } from './agent-accounts'
import { createRun, createWorkflow, postPlan, putConfig } from './client'
import { useNewTaskOptions } from './cockpit-new-task-options'
import { BesideProjectScope } from './project-scope-context'
import { useConfig, useRepo, useRunnerModels, useRunnerSkills, useUiState, useWorkflows, useWorkspaceConfig, workspaceQueryKeys } from './queries'
import { createQueryClient } from './query-client'
import { setApiTransport } from './transport'

const gateway = '/api/v1/hosts/remote/api/v1'

afterEach(cleanup)

function formResponses(host: string) {
  const health = makeHealthResponse('shared')
  const runner = host === 'local' ? 'claude' : 'codex'
  return {
    '/runners': { runners: RUNNERS_RESPONSE.runners.filter(entry => entry.id === runner) },
    '/providers/status': { providers: [{ provider: runner, enabled: true, status: 'disconnected' }] },
    '/workspace/agent-profiles': { profiles: [{ provider: runner, id: 'named', label: host, isDefault: false }] },
    '/workspace/agent-profiles/named/status': { status: { status: 'connected' } },
    [`/models?runner=${runner}&projectId=shared`]: { runner, models: [{ id: host }] },
    [`/p/shared/runner-skills?runner=${runner}`]: { runner, skills: [{ name: host }] },
    '/health': { ...health, capabilities: { ...health.capabilities, workers: host === 'local' } },
    '/workspace/config': { homeDir: host },
    '/p/shared/config': { configPath: host },
    '/p/shared/repo': { baseBranch: host },
    '/p/shared/ui-state': { promptTemplates: [{ id: 'template', label: host, text: host }] },
    '/p/shared/workflows': { workflows: [{ name: host }] },
    '/p/shared/cockpit/new-task-options': [{ id: 'option', order: 1, label: host, kind: 'toggle', group: 'run', defaultValue: false }],
  }
}

it('switches the form between identical project ids without sharing settings, choices or last known capabilities', async () => {
  const client = createQueryClient()
  const responses = new Map<string, unknown>()
  for (const [prefix, host] of [['/api/v1', 'local'], [gateway, 'remote']] as const) {
    for (const [path, body] of Object.entries(formResponses(host))) responses.set(prefix + path, body)
  }
  setApiTransport(async url => jsonResponse(responses.get(url)))
  let hostId: string | undefined
  const { result, rerender } = renderHook(() => {
    const options = useNewTaskOptions(hostId ? 'page-project' : 'shared')
    const availability = useRunnerAvailability()
    const runner = availability.runners[0]
    return {
      runner, account: availability.accounts[0]?.label,
      model: useRunnerModels(runner ?? 'claude', !!runner).data?.models[0]?.id,
      skill: useRunnerSkills(runner, null, !!runner).data?.[0]?.name,
      workers: useWorkersAvailability(),
      workspace: useWorkspaceConfig().data?.homeDir,
      config: useConfig().data?.configPath,
      base: useRepo().data?.baseBranch,
      template: useUiState().data?.promptTemplates?.[0]?.label,
      workflow: useWorkflows().data?.workflows[0]?.name,
      option: options.confirmed() && options.options[0]?.label,
    }
  }, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <BesideProjectScope projectId="shared" hostId={hostId}>{children}</BesideProjectScope>
      </QueryClientProvider>
    ),
  })
  const expected = (host: string) => ({
    runner: host === 'local' ? 'claude' : 'codex', account: host, model: host, skill: host,
    workers: host === 'local' ? 'available' : 'absent',
    workspace: host, config: host, base: host, template: host, workflow: host, option: host,
  })
  await waitFor(() => expect(result.current).toEqual(expected('local')))
  hostId = 'remote'
  rerender()
  expect(result.current.workers).toBe('unknown')
  await waitFor(() => expect(result.current).toEqual(expected('remote')))
  expect(client.getQueryData(workspaceQueryKeys.config)).toMatchObject({ homeDir: 'local' })
  expect(client.getQueryData(['shared', 'workflows'])).toEqual({ workflows: [{ name: 'local' }] })
  expect(getActiveHostId()).toBeNull()
})

it.each([undefined, 'remote'])('writes the plan, chain, branch and run only to the selected host (%s)', async hostId => {
  const requests: unknown[] = []
  setApiTransport(async (url, init) => {
    requests.push([init?.method, url, JSON.parse(String(init?.body))])
    return jsonResponse({})
  })
  const base = `${hostId ? gateway : '/api/v1'}/p/shared`
  const chain = { name: 'chain', skills: ['review'] }
  const run = { task: 'check', workflow: 'chain' }
  await postPlan('check', 'shared', 'account', hostId)
  await createWorkflow(chain, 'shared', hostId)
  await putConfig({ baseBranch: 'main' }, 'shared', hostId)
  await createRun(run, 'shared', hostId)
  expect(requests).toEqual([
    ['POST', `${base}/plan`, { task: 'check', agentProfile: 'account' }],
    ['POST', `${base}/workflows`, chain],
    ['PUT', `${base}/config`, { baseBranch: 'main' }],
    ['POST', `${base}/runs`, run],
  ])
})
