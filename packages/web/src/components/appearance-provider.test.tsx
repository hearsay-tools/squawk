import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { workspaceQueryKeys } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'
import { serveUiState } from '@/test/ui-state-server.testkit'
import { AppearanceProvider, useAppearance } from './appearance-provider'

const STORED = { accent: 'cezarion', density: 'comfortable', width: 'wide' }

function Controls() {
  const { density, width, setDensity, setWidth } = useAppearance()
  return (
    <>
      <output>{`${density}/${width}`}</output>
      <button type="button" onClick={() => void setDensity('compact')}>Compact</button>
      <button type="button" onClick={() => void setWidth('narrow')}>Narrow</button>
    </>
  )
}

function mount() {
  const client = createQueryClient()
  render(
    <QueryClientProvider client={client}>
      <AppearanceProvider>
        <Controls />
      </AppearanceProvider>
    </QueryClientProvider>,
  )
  return client
}

const shown = () => screen.getByRole('status').textContent
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

afterEach(() => {
  cleanup()
  localStorage.clear()
  delete document.documentElement.dataset.density
  delete document.documentElement.dataset.width
})

describe('AppearanceProvider', () => {
  it('keeps the stored width when density changes before the first read answers', async () => {
    const server = serveUiState({ appearance: STORED })
    const answerRead = server.hold('GET')
    mount()

    press('Compact')
    expect(shown()).toBe('compact/narrow')
    expect(document.documentElement.dataset.density).toBe('compact')

    answerRead()
    await waitFor(() => expect(server.puts).toEqual([{ appearance: { ...STORED, density: 'compact' } }]))
    await waitFor(() => expect(shown()).toBe('compact/wide'))
    expect(document.documentElement.dataset.width).toBe('wide')
    expect(localStorage.getItem('cez-width')).toBe('wide')
  })

  it('draws the browser mirror and saves nothing while the first read fails', async () => {
    localStorage.setItem('cez-width', 'wide')
    const server = serveUiState({ appearance: STORED })
    server.status.GET = 403
    const client = mount()
    await waitFor(() => expect(client.getQueryState(workspaceQueryKeys.uiState)?.status).toBe('error'))
    expect(shown()).toBe('comfortable/wide')

    press('Compact')
    expect(shown()).toBe('compact/wide')
    await waitFor(() => expect(shown()).toBe('comfortable/wide'))
    expect(server.puts).toEqual([])
    expect(localStorage.getItem('cez-density')).toBe('comfortable')
  })

  it('returns to the stored value after a failed write', async () => {
    const server = serveUiState({ appearance: STORED })
    server.status.PUT = 500
    mount()
    await waitFor(() => expect(shown()).toBe('comfortable/wide'))

    press('Compact')
    expect(shown()).toBe('compact/wide')
    await waitFor(() => expect(shown()).toBe('comfortable/wide'))
    expect(document.documentElement.hasAttribute('data-density')).toBe(false)
    expect(localStorage.getItem('cez-density')).toBe('comfortable')
  })

  it('keeps both of two quick changes', async () => {
    const server = serveUiState({ appearance: STORED })
    mount()
    await waitFor(() => expect(shown()).toBe('comfortable/wide'))
    const answerWrite = server.hold('PUT')

    press('Compact')
    press('Narrow')
    expect(shown()).toBe('compact/narrow')

    await waitFor(() => expect(server.puts).toHaveLength(1))
    answerWrite()
    await waitFor(() => expect(server.puts).toHaveLength(2))
    expect(server.file.appearance).toEqual({ accent: 'cezarion', density: 'compact', width: 'narrow' })
    expect(shown()).toBe('compact/narrow')
  })

  it('keeps a saved change when a read from before the write answers after it', async () => {
    const server = serveUiState({ appearance: STORED })
    const client = mount()
    await waitFor(() => expect(shown()).toBe('comfortable/wide'))
    const answerRead = server.hold('GET')
    act(() => void client.invalidateQueries({ queryKey: workspaceQueryKeys.uiState }))
    await waitFor(() => expect(server.reads).toBe(2))

    press('Compact')
    await waitFor(() =>
      expect(client.getQueryData(workspaceQueryKeys.uiState)).toEqual({ appearance: { ...STORED, density: 'compact' } }))
    await act(async () => answerRead())
    await waitFor(() => expect(client.isFetching()).toBe(0))
    expect(client.getQueryData(workspaceQueryKeys.uiState)).toEqual({ appearance: { ...STORED, density: 'compact' } })
    expect(shown()).toBe('compact/wide')
  })
})
