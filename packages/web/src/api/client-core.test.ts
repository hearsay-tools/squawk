// @vitest-environment node
import { expect, it } from 'vitest'
import { installApiRoutes } from '@/test/fetch-routes'
import { getRunDiff } from './client-runs'
import { hostApiBase, resolveTaskApiUrl } from './client-core'

const remote = { projectId: 'acme', hostId: 'build-box' }

it('sends a saved image address of a task to the host of that task, once', () => {
  const there = '/api/v1/hosts/build-box/api/v1/p/acme/runs/r/images/a.png'
  for (const saved of ['/api/runs/r/images/a.png', '/api/v1/p/acme/runs/r/images/a.png', `${hostApiBase(remote)}/runs/r/images/a.png`]) {
    expect(resolveTaskApiUrl(saved, remote)).toBe(there)
  }
  expect(resolveTaskApiUrl('/api/runs/r/images/a.png', { projectId: 'acme' })).toBe('/api/v1/p/acme/runs/r/images/a.png')
  for (const other of ['https://example.com/a.png', 'data:image/png;base64,AA==']) expect(resolveTaskApiUrl(other, remote)).toBe(other)
})

it('reads the diff of a task of another host from that host, also without a named project', async ({ onTestFinished }) => {
  const routes = installApiRoutes([{ path: /./, respond: () => new Response('diff') }])
  onTestFinished(routes.restore)
  await getRunDiff('r', { hostId: 'build-box' })
  await getRunDiff('r', remote)
  await getRunDiff('r')
  expect(routes.requests.map(({ url }) => url)).toEqual([
    expect.stringMatching(/^\/api\/v1\/hosts\/build-box\/api\/v1\/p\/[^/]+\/runs\/r\/diff$/),
    '/api/v1/hosts/build-box/api/v1/p/acme/runs/r/diff',
    '/api/v1/runs/r/diff',
  ])
})
