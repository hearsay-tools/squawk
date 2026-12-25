import './section-page.css'
import type { ReactNode } from 'react'

/** On a page's in-page section picker: hidden while the page is wide enough to draw its list as
 *  the first column (`section-page.css`), so only one of the two is ever reachable. */
export const SECTION_PICKER_CLASS = 'section-picker'

/**
 * A page that draws its own section list: Settings, Git and GitHub. A layout route renders it
 * around the page's routes, so the list keeps its place and its scroll position from one section
 * to the next, and shows while a section still loads. Without a `list` the page takes the full
 * width and its picker always shows.
 */
export function SectionPage({ list, children }: { list: ReactNode; children: ReactNode }) {
  return (
    <div data-slot="section-page">
      {list ? <div data-slot="section-page-list">{list}</div> : null}
      <div data-slot="section-page-content">{children}</div>
    </div>
  )
}
