import { render } from '@testing-library/react'
import { useRef } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { useStickyRunHeader } from './sticky-run-header'

function Page({ sticky }: { sticky: boolean }) {
  const ref = useRef<HTMLElement>(null)
  useStickyRunHeader(ref, sticky)
  return <main data-slot="main"><header ref={ref} /></main>
}

const main = (container: HTMLElement) => container.querySelector<HTMLElement>('[data-slot="main"]')!

describe('useStickyRunHeader', () => {
  it('gives the main the header height while the header sticks, and clears it on unmount', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ height: 96.4 } as DOMRect)
    const { container, unmount } = render(<Page sticky />)
    const scroller = main(container)
    expect(scroller.style.getPropertyValue('--run-header-h')).toBe('96px')
    expect(scroller.style.scrollPaddingTop).toBe('96px')
    unmount()
    expect(scroller.style.getPropertyValue('--run-header-h')).toBe('')
    expect(scroller.style.scrollPaddingTop).toBe('')
    vi.restoreAllMocks()
  })

  it('sets nothing on a bounded page, where the header does not stick', () => {
    const { container, rerender } = render(<Page sticky />)
    rerender(<Page sticky={false} />)
    expect(main(container).style.getPropertyValue('--run-header-h')).toBe('')
    expect(main(container).style.scrollPaddingTop).toBe('')
  })
})
