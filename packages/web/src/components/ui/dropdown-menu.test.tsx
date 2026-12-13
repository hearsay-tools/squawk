import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem } from './dropdown-menu'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('shows a solid dot only on the checked radio item', () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  render(
    <DropdownMenu open>
      <DropdownMenuContent>
        <DropdownMenuRadioGroup value="second">
          <DropdownMenuRadioItem value="first">First</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="second">Second</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>,
  )

  // The design circle is a ring even with fill-current. Paint the dot with a background.
  const dot = '.rounded-full.bg-current'
  expect(screen.getByRole('menuitemradio', { checked: true }).querySelector(dot)).not.toBeNull()
  expect(screen.getByRole('menuitemradio', { checked: false }).querySelector(dot)).toBeNull()
})
