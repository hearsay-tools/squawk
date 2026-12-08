import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DARK_FALLBACK } from '@/lib/html-report'
import { REPORT_SURFACE_STORAGE_KEY } from '@/lib/report-surface'
import { THEME_STORAGE_KEY } from '@/lib/theme'
import { HtmlReportFrame } from './html-report-frame'
import { ThemeProvider } from './theme-provider'

const loaded = vi.hoisted(() => ({ fail: false, release: () => {} }))
vi.mock('@/lib/report-libraries', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/report-libraries')>()
  return {
    ...actual,
    loadLibraries: (ids: string[]) => new Promise(done => {
      loaded.release = () => done(loaded.fail ? {} : Object.fromEntries(ids.map(id => [id, `/* ${id} code */`])))
    }),
  }
})

afterEach(() => { cleanup(); loaded.fail = false; localStorage.clear() })

const frame = () => document.querySelector<HTMLIFrameElement>('[data-slot="html-report-frame"]')
const reportOf = (wrapper: string) => new DOMParser().parseFromString(new DOMParser().parseFromString(wrapper, 'text/html').querySelector('iframe')!.getAttribute('srcdoc')!, 'text/html')

describe('HtmlReportFrame', () => {
  it('renders a report that names no library at once', () => {
    render(<HtmlReportFrame html="<script>tabs()</script>" title="R" />)
    expect(reportOf(frame()!.getAttribute('srcdoc')!).querySelector('script')!.textContent).toBe('tabs()')
  })

  it('frames the report in a padded viewport with a bordered iframe', () => {
    render(<HtmlReportFrame html="<p>x</p>" title="R" />)
    const viewport = document.querySelector('[data-slot="html-report-viewport"]')!
    expect(viewport.className).toMatch(/\bp-2\b.*md:p-4/)
    expect(viewport.contains(frame())).toBe(true)
    expect(frame()!.className).toMatch(/border/)
  })

  it('waits for the library code, then puts it in place of the CDN tag', async () => {
    const { container } = render(<HtmlReportFrame html={'<script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script><p class="p-4">x</p>'} title="R" />)
    expect(frame()).toBeNull()
    expect(container.querySelector('[data-slot="html-report"]')!.getAttribute('aria-busy')).toBe('true')
    await act(async () => loaded.release())
    await waitFor(() => expect(frame()).not.toBeNull())
    expect(reportOf(frame()!.getAttribute('srcdoc')!).querySelector('script')!.textContent).toBe('/* tailwind code */')
    expect(document.querySelector('[data-slot="html-report-blocked"]')).toBeNull()
  })

  it('blocks and counts a library whose code failed to load', async () => {
    loaded.fail = true
    render(<HtmlReportFrame html={'<script src="https://cdn.tailwindcss.com"></script><p>x</p>'} title="R" />)
    await act(async () => loaded.release())
    await waitFor(() => expect(document.querySelector('[data-slot="html-report-blocked"]')?.textContent).toContain('1 remote script'))
    expect(reportOf(frame()!.getAttribute('srcdoc')!).querySelector('script')).toBeNull()
  })

  describe('report page in the Dark theme (hearsay-tools/squawk#4837)', () => {
    const themed = (theme: 'dark' | 'light', html: string) => {
      localStorage.setItem(THEME_STORAGE_KEY, theme)
      return render(<ThemeProvider><HtmlReportFrame html={html} title="R" /></ThemeProvider>)
    }
    const fallback = () => reportOf(frame()!.getAttribute('srcdoc')!).querySelector('style[data-squawk-surface]')
    const pressed = () => screen.getAllByRole('button').filter(button => button.getAttribute('aria-pressed') === 'true').map(button => button.textContent)

    it('keeps the report\'s own page and shows no switch in the Light theme', () => {
      themed('light', '<p>x</p>')
      expect(screen.queryByRole('group', { name: 'Report page' })).toBeNull()
      expect(frame()!.dataset.surface).toBe('paper')
      expect(fallback()).toBeNull()
    })

    it('puts a report with no colours of its own on the dark page, and one with colours on dimmed paper', () => {
      themed('dark', '<p>x</p>')
      expect(pressed()).toEqual(['Dark'])
      expect(frame()!.dataset.surface).toBe('dark')
      expect(frame()!.className).toMatch(/\bbg-report-canvas\b/)
      expect(document.querySelector('[data-slot="html-report-dim"]')).toBeNull()
      expect(fallback()!.textContent).toBe(DARK_FALLBACK)
      cleanup()
      themed('dark', '<style>body{color:#111827}</style><p>x</p>')
      expect(pressed()).toEqual(['Paper'])
      expect(frame()!.className).toMatch(/\bbg-report-paper\b/)
      expect(frame()!.className).not.toContain('filter')
      expect(document.querySelector('[data-slot="html-report-dim"]')!.className).toMatch(/\bpointer-events-none\b.*\bbg-report-paper-dim\b/)
      expect(fallback()).toBeNull()
    })

    it('stores the chosen page and applies it to every report', () => {
      themed('dark', '<p>x</p>')
      fireEvent.click(screen.getByRole('button', { name: 'Paper' }))
      expect(localStorage.getItem(REPORT_SURFACE_STORAGE_KEY)).toBe('paper')
      expect(pressed()).toEqual(['Paper'])
      expect(fallback()).toBeNull()
      cleanup()
      themed('dark', '<style>body{color:#111827}</style><p>y</p>')
      expect(pressed()).toEqual(['Paper'])
      fireEvent.click(screen.getByRole('button', { name: 'Dark' }))
      expect(localStorage.getItem(REPORT_SURFACE_STORAGE_KEY)).toBe('dark')
      expect(fallback()!.textContent).toBe(DARK_FALLBACK)
      expect(new DOMParser().parseFromString(frame()!.getAttribute('srcdoc')!, 'text/html').head.querySelector('style')!.textContent).toContain('color-scheme:dark')
    })
  })
})
