// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse } from '@babel/parser'
import { expect, it, vi } from 'vitest'
import React from 'react'
import { jsx } from 'react/jsx-runtime'
import { Link } from 'react-router'
import * as kit from './index'
import { pluginApiUrl } from './plugin-api'
import * as shim from './react-shim'
import * as jsxShim from './jsx-runtime-shim'
import * as router from './react-router-shim'
import { setApiTransport, type ApiTransport } from '@/api/transport'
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
  expect(Object.keys(kit)).toHaveLength(78)
  expect(pluginApiUrl('/demo', 'workspace', { q: 'a b', missing: undefined })).toBe('/api/v1/demo?q=a+b')
})

function firstPartyScreenKitImports(repoRoot: string): Set<string> {
  const featuresRoot = join(repoRoot, 'packages/cezar/src/features')
  const imported = new Set<string>()
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (/\.tsx?$/.test(entry.name) && !/\.(?:test|testkit)\.tsx?$/.test(entry.name)) {
        const ast = parse(readFileSync(full, 'utf8'), {
          sourceType: 'module',
          plugins: ['typescript', 'jsx'],
        })
        for (const node of ast.program.body) {
          if (node.type !== 'ImportDeclaration' || node.importKind === 'type') continue
          if (node.source.value !== '@hearsay-tools/squawk/cockpit-kit') continue
          for (const spec of node.specifiers) {
            if (spec.type === 'ImportSpecifier' && spec.importKind !== 'type') {
              const name = spec.imported.type === 'Identifier' ? spec.imported.name : spec.imported.value
              imported.add(name)
            }
          }
        }
      }
    }
  }
  for (const feature of readdirSync(featuresRoot, { withFileTypes: true })) {
    if (!feature.isDirectory()) continue
    const screenSrc = join(featuresRoot, feature.name, 'screen-src')
    try {
      walk(screenSrc)
    } catch {
      // Feature has no screen-src folder.
    }
  }
  for (const plugin of readdirSync(join(repoRoot, 'plugins'))) walk(join(repoRoot, 'plugins', plugin, 'src/screen'))
  return imported
}

function specKeptExports(specPath: string): string[] {
  const names: string[] = []
  for (const line of readFileSync(specPath, 'utf8').split('\n')) {
    if (!line.startsWith('|') || !line.includes('| **Keep** |')) continue
    const cells = line.split('|').map((cell) => cell.trim())
    const exportCell = cells[4] ?? ''
    for (const match of exportCell.matchAll(/`([^`]+)`/g)) {
      if (match[1]) names.push(match[1])
    }
  }
  return names.sort()
}

/** Exports that only the screens of hearsay-tools/squawk-plugin-webhooks import. That published
 *  first-party plugin loads on this Squawk, so removing one breaks its screens. */
const WEBHOOKS_PLUGIN_ONLY = ['InfoIcon', 'SendIcon', 'useUnsentDraft']

it('exports only symbols imported by a first-party screen and matches the spec table', () => {
  const repoRoot = resolve(import.meta.dirname, '../../../..')
  const kitExports = Object.keys(kit).sort()
  const imported = firstPartyScreenKitImports(repoRoot)
  const unused = kitExports.filter((name) => !imported.has(name))
  expect(unused).toEqual(WEBHOOKS_PLUGIN_ONLY)
  expect(specKeptExports(join(repoRoot, '.ai/specs/2026-12-15-plugin-screen-components.md'))).toEqual(kitExports)
})

it('implements every declared public value without leaking extra runtime helpers', () => {
  const surface: typeof import('./public') = kit
  expect(true satisfies (keyof typeof kit extends keyof typeof surface ? true : false)).toBe(true)
})

it('uses cockpit credentials and errors for plugin requests, including offline and empty responses', async () => {
  const request = vi.fn<ApiTransport>().mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(Response.json({ error: 'Missing note' }, { status: 404 }))
    .mockResolvedValueOnce(new Response('not json'))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
  setApiTransport(request)
  await expect(kit.pluginApiRequest('/notes')).rejects.toMatchObject({ name: 'ApiError', status: 0 })
  await expect(kit.pluginApiRequest('/notes')).rejects.toMatchObject({ status: 404, message: 'Missing note' })
  await expect(kit.pluginApiRequest('/notes')).rejects.toMatchObject({ name: 'ApiError', status: 200 })
  await expect(kit.pluginApiRequest('/notes', { method: 'DELETE', scope: 'workspace' })).resolves.toBeUndefined()
  expect(request).toHaveBeenLastCalledWith('/api/v1/notes', expect.objectContaining({ method: 'DELETE', credentials: 'include' }))
})
