import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { createQueryClient } from '@/api/query-client'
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
  })
})
