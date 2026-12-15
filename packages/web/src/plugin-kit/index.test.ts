import { expect, it } from 'vitest'
import React from 'react'
import { jsx } from 'react/jsx-runtime'
import { Link } from 'react-router'
import * as kit from './index'
import shim, { useState } from './react-shim'
import * as jsxShim from './jsx-runtime-shim'
import * as router from './react-router-shim'
import { Button } from '@/components/ui/button'
import { useActiveProjectId } from '@/lib/project-router'

it('shares the source runtime, router, project context and cockpit components', () => {
  expect(shim).toBe(React)
  expect(useState).toBe(React.useState)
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
  const allKeys: keyof typeof kit extends keyof typeof surface ? true : false = true
  expect(allKeys).toBe(true)
})
