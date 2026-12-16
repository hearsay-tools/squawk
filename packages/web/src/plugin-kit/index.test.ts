import { afterEach, expect, it, vi } from 'vitest'
import React from 'react'
import { jsx } from 'react/jsx-runtime'
import { Link } from 'react-router'
import * as kit from './index'
import * as shim from './react-shim'
import * as jsxShim from './jsx-runtime-shim'
import * as router from './react-router-shim'
import { Button } from '@/components/ui/button'
import { useActiveProjectId } from '@/lib/project-router'

it('shares the source runtime, router, project context and cockpit components', () => {
  expect(shim.default).toBe(React)
  for (const [name, value] of Object.entries(React)) {
    if (!/^(?:_|unstable_)/.test(name)) expect(Reflect.get(shim, name), name).toBe(value)
  }
  expect(jsxShim.jsx).toBe(jsx)
  expect(router.Link).toBe(Link)
  expect(kit.Button).toBe(Button)
  expect(kit.useActiveProjectId).toBe(useActiveProjectId)
  expect(Object.keys(router).sort()).toEqual(['Link', 'Navigate', 'Outlet', 'Route', 'Routes', 'useLocation', 'useNavigate', 'useParams', 'useSearchParams'])
  expect(Object.keys(kit)).toHaveLength(64)
  expect(kit.pluginApiUrl('/demo', 'workspace', { q: 'a b', missing: undefined })).toBe('/api/v1/demo?q=a+b')
})

it('implements every declared public value without leaking extra runtime helpers', () => {
  const surface: typeof import('./public') = kit
  expect(true satisfies (keyof typeof kit extends keyof typeof surface ? true : false)).toBe(true)
})

afterEach(() => { vi.unstubAllGlobals() })

it('uses cockpit credentials and errors for plugin requests, including offline and empty responses', async () => {
  const request = vi.fn().mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(Response.json({ error: 'Missing note' }, { status: 404 }))
    .mockResolvedValueOnce(new Response('not json'))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', request)
  await expect(kit.pluginApiRequest('/notes')).rejects.toMatchObject({ name: 'ApiError', status: 0 })
  await expect(kit.pluginApiRequest('/notes')).rejects.toMatchObject({ status: 404, message: 'Missing note' })
  await expect(kit.pluginApiRequest('/notes')).rejects.toMatchObject({ name: 'ApiError', status: 200 })
  await expect(kit.pluginApiRequest('/notes', { method: 'DELETE', scope: 'workspace' })).resolves.toBeUndefined()
  expect(request).toHaveBeenLastCalledWith('/api/v1/notes', expect.objectContaining({ method: 'DELETE', credentials: 'include' }))
})
