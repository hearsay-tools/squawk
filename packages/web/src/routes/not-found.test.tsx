import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'

import { NotFoundRoute } from './not-found'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('names the dead end once: the header says not found, the card says what to check', () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))))
  render(<QueryClientProvider client={createQueryClient()}><MemoryRouter><NotFoundRoute /></MemoryRouter></QueryClientProvider>)
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Page not found')
  expect(screen.getByRole('region', { name: 'Check the link' })).not.toBeNull()
  expect(screen.getByRole('link', { name: 'Back to tasks' })).not.toBeNull()
  const text = document.body.textContent ?? ''
  expect(text.match(/not found/gi)).toHaveLength(1)
  expect(text).not.toContain('Nothing lives at this address')
})
