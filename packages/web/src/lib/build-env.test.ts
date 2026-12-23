// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { e2eBuildEnabled, resolveBuildApiBase } from './build-env'
import { isCockpitE2e } from './e2e-mode'

afterEach(() => vi.unstubAllEnvs())

it.each([undefined, '', '0', 'true', '1'])('only VITE_HSQ_E2E enables a test build (%s)', value => {
  vi.stubEnv('VITE_HSQ_E2E', value)
  vi.stubEnv('VITE_CEZ_E2E', '1')
  const enabled = value === '1' || value === 'true'
  expect(e2eBuildEnabled(value)).toBe(enabled)
  expect(isCockpitE2e()).toBe(enabled)
})

it('API origin keeps deployment overrides and preferred empty same-origin values', () => {
  expect(resolveBuildApiBase(' https://meta.example ', 'https://new.example')).toBe('https://meta.example')
  expect(resolveBuildApiBase(null, 'https://new.example')).toBe('https://new.example')
  expect(resolveBuildApiBase(null, '')).toBe('')
  expect(resolveBuildApiBase('', undefined)).toBe('')
})
