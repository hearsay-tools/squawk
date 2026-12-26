import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { hasUnsavedPageInput, hasUnsentInput } from '@/lib/version-reload'
import { useComposerDraft } from './composer-draft'

afterEach(cleanup)

describe('useComposerDraft (hearsay-tools/squawk#4730)', () => {
  it('keeps the composer text when Session unmounts and mounts again for the same run; another run starts empty', () => {
    const client = createQueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const first = renderHook(({ runId }) => useComposerDraft(runId), { wrapper, initialProps: { runId: 'r1' } })
    act(() => first.result.current.setText('Half a reply'))
    first.unmount()
    const again = renderHook(({ runId }) => useComposerDraft(runId), { wrapper, initialProps: { runId: 'r1' } })
    expect(again.result.current.text).toBe('Half a reply')
    again.rerender({ runId: 'r2' })
    expect(again.result.current.text).toBe('')
    again.rerender({ runId: 'r1' })
    expect(again.result.current.text).toBe('Half a reply')
    act(() => again.result.current.setText(''))
    expect(hasUnsentInput()).toBe(false)
  })
  it('holds a reload for the attachments, also while Session is not mounted, and never the page', () => {
    const client = createQueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const first = renderHook(() => useComposerDraft('r1'), { wrapper })
    act(() => first.result.current.setAttachments([{ name: 'shot.png', mediaType: 'image/png', data: 'AAAA', isImage: true }]))
    expect([hasUnsentInput(), hasUnsavedPageInput()]).toEqual([true, false])
    first.unmount()
    expect(hasUnsentInput()).toBe(true)
    const again = renderHook(() => useComposerDraft('r1'), { wrapper })
    expect(again.result.current.attachments.map(({ name }) => name)).toEqual(['shot.png'])
    act(() => again.result.current.setAttachments([]))
    expect(hasUnsentInput()).toBe(false)
  })
})
