// real-clock: a fixed ISO `sentAt` only; no clock-dependent assertions.
import { createElement, type ComponentProps } from 'react'
import { MemoryRouter } from 'react-router'
import { TaskFileScope } from './task-file-scope'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Markdown } from './markdown'
import { TaskFileContext } from './file-links'

const streamdownProps = vi.hoisted(() => vi.fn())
vi.mock('streamdown', async (importOriginal) => {
  const actual = await importOriginal<typeof import('streamdown')>()
  return {
    ...actual,
    Streamdown: (props: ComponentProps<typeof actual.Streamdown>) => {
      streamdownProps(props)
      return createElement(actual.Streamdown, props)
    },
  }
})

afterEach(cleanup)

/**
 * Streamdown + the Shiki singleton, rendered for real in jsdom (the JS regex engine needs no
 * browser API, so nothing is stubbed). What matters: a fence becomes a code block with the
 * copy button and language chip, tokens get their color from the `--syn-*` variables (the
 * dual-theme contract), and an unknown fence language degrades to plaintext instead of
 * crashing the message.
 */
describe('Markdown', () => {
  it('keeps streaming props and completed DOM blocks stable as text appends', () => {
    streamdownProps.mockClear()
    const prefix = 'Completed paragraph.\n\n```text\nCompleted code\n```\n\n'
    const view = (text: string) => (
      <MemoryRouter><TaskFileScope runId="streaming-task"><Markdown>{prefix + text}</Markdown></TaskFileScope></MemoryRouter>
    )
    const { container, rerender } = render(view('Partial'))
    const firstProps = streamdownProps.mock.calls.at(-1)![0]
    const paragraph = screen.getByText('Completed paragraph.')
    const code = container.querySelector('[data-streamdown="code-block"]')
    expect(code).not.toBeNull()
    rerender(view('Partial response appended.'))
    const nextProps = streamdownProps.mock.calls.at(-1)![0]
    for (const key of ['rehypePlugins', 'plugins', 'shikiTheme', 'controls']) {
      expect(firstProps[key]).toBeDefined()
      expect(nextProps[key]).toBe(firstProps[key])
    }
    expect(screen.getByText('Completed paragraph.')).toBe(paragraph)
    expect(container.querySelector('[data-streamdown="code-block"]')).toBe(code)
    expect(firstProps.mode).toBeUndefined()
    expect(nextProps.mode).toBeUndefined()
    expect(nextProps.isAnimating).toBeUndefined()
  })

  it('updates file links when task scope changes without a text change', () => {
    const view = (runId: string) => <TaskFileScope projectId="owner" runId={runId}><Markdown>{'[file](/tmp/a.md)'}</Markdown></TaskFileScope>
    const { rerender } = render(view('task-a'))
    expect(screen.getByRole('link', { name: 'file' }).getAttribute('href')).toBe('/p/owner/tasks/task-a/files?path=%2Ftmp%2Fa.md')
    rerender(view('task-b'))
    expect(screen.getByRole('link', { name: 'file' }).getAttribute('href')).toBe('/p/owner/tasks/task-b/files?path=%2Ftmp%2Fa.md')
  })

  it('updates hard breaks without a text change', () => {
    const { container, rerender } = render(<Markdown>{'one\ntwo'}</Markdown>)
    expect(container.querySelector('br')).toBeNull()
    rerender(<Markdown breaks>{'one\ntwo'}</Markdown>)
    expect(container.querySelector('br')).not.toBeNull()
  })

  it('updates a document image resolver without a text change', () => {
    const { container, rerender } = render(<Markdown document imageSrc={() => '/raw/one.png'}>{'![shot](shot.png)'}</Markdown>)
    expect(container.querySelector('img')?.getAttribute('src')).toBe(new URL('/raw/one.png', window.location.href).href)
    rerender(<Markdown document imageSrc={() => '/raw/two.png'}>{'![shot](shot.png)'}</Markdown>)
    expect(container.querySelector('img')?.getAttribute('src')).toBe(new URL('/raw/two.png', window.location.href).href)
  })

  it('shows a published screenshot inline in the original task response, not the Files page', () => {
    const id = '791fdeb4-1dcd-425d-81ab-f6f0a76b8cb3'
    const text = `**Desktop**\n\n![Finished page on desktop](/p/owner/tasks/task-a/files?artifact=${id})`
    const view = (runId: string, document = false) => <TaskFileScope projectId="owner" runId={runId}>
      <Markdown breaks document={document}>{text}</Markdown>
    </TaskFileScope>
    const { container, rerender } = render(view('task-a'))
    const image = screen.getByRole('img', { name: 'Finished page on desktop' })
    expect(image.getAttribute('src')).toBe(new URL(`/api/v1/p/owner/runs/task-a/artifacts/${id}/image`, window.location.href).href)
    rerender(view('task-b'))
    expect(container.querySelector('img')?.src ?? '').not.toContain('/artifacts/')
    rerender(view('task-a', true))
    expect(container.querySelector('img')).toBeNull()
  })

  it('opens absolute and file URL links in this task Files view', () => {
    render(<TaskFileContext.Provider value={{ runId: 'task-one', projectId: 'other' }}>
      <Markdown>{'[ADR](/tmp/decision.md) and [spaced](file:///tmp/a%20b.md)'}</Markdown>
    </TaskFileContext.Provider>)
    expect(screen.getByRole('link', { name: 'ADR' }).getAttribute('href')).toBe('/p/other/tasks/task-one/files?path=%2Ftmp%2Fdecision.md')
    expect(screen.getByRole('link', { name: 'spaced' }).getAttribute('href')).toBe('/p/other/tasks/task-one/files?path=file%3A%2F%2F%2Ftmp%2Fa%2520b.md')
  })

  it.each([
    { runId: 'owner-task', projectId: 'owner' },
    { runId: 'another-task', projectId: 'other' },
  ])('opens a scoped publication in its owner\'s reader from the $projectId task context', context => {
    const href = '/p/owner/tasks/owner-task/files?artifact=4c15e25b-a08c-438d-a32b-fd1a8c6c90e2'
    render(<TaskFileContext.Provider value={context}><Markdown>{`[Report](${href})`}</Markdown></TaskFileContext.Provider>)
    expect(screen.getByRole('link', { name: 'Report' }).getAttribute('href')).toBe('/p/owner/tasks/owner-task/report?artifact=4c15e25b-a08c-438d-a32b-fd1a8c6c90e2')
  })

  it('stamps each task its own Files route, not the first task rendered (processor cache)', () => {
    // Streamdown caches its unified processors module-wide, keyed by plugin NAME + JSON options.
    // A link plugin that captured its context in a closure was reused for every later task, so
    // task B's links opened task A's Files tab.
    render(<TaskFileContext.Provider value={{ runId: 'run-a', projectId: 'one' }}><Markdown>{'[first](/tmp/a.md)'}</Markdown></TaskFileContext.Provider>)
    expect(screen.getByRole('link', { name: 'first' }).getAttribute('href')).toBe('/p/one/tasks/run-a/files?path=%2Ftmp%2Fa.md')
    cleanup()
    render(<TaskFileContext.Provider value={{ runId: 'run-b', projectId: 'two', basePath: 'docs/guide.md' }}><Markdown>{'[second](next.md)'}</Markdown></TaskFileContext.Provider>)
    const second = screen.getByRole('link', { name: 'second' })
    expect(second.getAttribute('href')).toBe('/p/two/tasks/run-b/files?path=docs%2Fnext.md')
    // Still recognised as this task's own file: it navigates without the link-safety confirm.
    fireEvent.click(second)
    expect(document.querySelector('[data-slot="link-safety-dialog"]')).toBeNull()
  })

  it('keeps rewrite trust separate across messages and literal links in the same message', () => {
    const literal = '/p/cache/tasks/shared/files?path=%2Ftmp%2Fsafe.md'
    render(<TaskFileContext.Provider value={{ runId: 'shared', projectId: 'cache' }}>
      <Markdown>{'[rewritten](/tmp/safe.md)'}</Markdown>
      <Markdown>{`[literal](${literal}) and [rewritten again](/tmp/safe.md)`}</Markdown>
    </TaskFileContext.Provider>)
    fireEvent.click(screen.getByRole('link', { name: 'rewritten again' }))
    expect(document.querySelector('[data-slot="link-safety-dialog"]')).toBeNull()
    fireEvent.click(screen.getByRole('link', { name: 'literal' }))
    expect(document.querySelector('[data-slot="link-safety-dialog"]')).not.toBeNull()
  })

  it('opens a publication link without the confirm: the read-only reader is its only destination', () => {
    const href = '/p/owner/tasks/owner-task/files?artifact=4c15e25b-a08c-438d-a32b-fd1a8c6c90e2'
    render(<TaskFileContext.Provider value={{ runId: 'owner-task', projectId: 'owner' }}><Markdown>{`[Report](${href})`}</Markdown></TaskFileContext.Provider>)
    fireEvent.click(screen.getByRole('link', { name: 'Report' }))
    expect(document.querySelector('[data-slot="link-safety-dialog"]')).toBeNull()
  })

  it.each([
    '/p/owner/tasks/owner-task/changes',
    '/p/owner/tasks/owner-task/files?path=report.html',
    '/p/owner/tasks/owner-task/report?artifact=4c15e25b-a08c-438d-a32b-fd1a8c6c90e2',
  ])('confirms any other cockpit URL the author wrote, which only a rewrite skips: %s', href => {
    render(<TaskFileContext.Provider value={{ runId: 'owner-task', projectId: 'owner' }}><Markdown>{`[Link](${href})`}</Markdown></TaskFileContext.Provider>)
    fireEvent.click(screen.getByRole('link', { name: 'Link' }))
    expect(document.querySelector('[data-slot="link-safety-dialog"]')).not.toBeNull()
  })

  it('retains external link semantics and confirmation inside task context', () => {
    render(<TaskFileContext.Provider value={{ runId: 'task-one' }}><Markdown>{'[Website](https://example.com)'}</Markdown></TaskFileContext.Provider>)
    fireEvent.click(screen.getByRole('link', { name: 'Website' }))
    expect(document.querySelector('[data-slot="link-safety-dialog"]')).not.toBeNull()
  })

  it('does not embed active HTML or remote media in document previews', () => {
    const { container } = render(<Markdown document>{'<iframe src="https://example.com"></iframe>\n<video src="https://example.com/movie" autoplay></video>\n<script>window.bad = true</script>\n<object data="https://example.com"></object>'}</Markdown>)
    expect(container.querySelector('iframe, video, script, object')).toBeNull()
  })

  it('keeps snapshot-relative paths inert without losing their labels', () => {
    const { container } = render(<Markdown document>{'[Sibling](next.md) and [absolute](/tmp/report.txt)'}</Markdown>)
    expect(container.querySelector('a, button')).toBeNull()
    expect(container.textContent).toContain('Sibling')
    expect(container.textContent).toContain('absolute')
  })

  it('does not fetch embedded images when previewing a document', () => {
    const { container } = render(<Markdown document>{'![private](https://example.com/tracker.png)'}</Markdown>)
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toContain('private')
  })

  it('loads a document image only through the imageSrc resolver, and keeps refused ones as text', () => {
    const imageSrc = vi.fn((src: string) => (src === 'img/ok.png' ? '/raw/docs/img/ok.png' : null))
    const { container } = render(
      <Markdown document imageSrc={imageSrc}>
        {'![allowed](img/ok.png)\n\n![refused](../../escape.png)\n\n![remote](https://example.com/tracker.png)'}
      </Markdown>,
    )
    const images = container.querySelectorAll('img')
    expect(images).toHaveLength(1)
    expect(images[0]?.getAttribute('src')).toBe(new URL('/raw/docs/img/ok.png', window.location.href).href)
    expect(images[0]?.getAttribute('alt')).toBe('allowed')
    expect(imageSrc).toHaveBeenCalledWith('img/ok.png')
    expect(imageSrc).toHaveBeenCalledWith('../../escape.png')
    expect(container.textContent).toContain('[Image: refused]')
    expect(container.textContent).toContain('[Image: remote]')
  })

  it('gives every document its own image resolver, never an earlier one (processor cache)', () => {
    render(<Markdown document imageSrc={() => '/raw/one.png'}>{'![shot](shot.png)'}</Markdown>)
    cleanup()
    const { container } = render(<Markdown document imageSrc={() => '/raw/two.png'}>{'![shot](shot.png)'}</Markdown>)
    expect(container.querySelector('img')?.getAttribute('src')).toBe(new URL('/raw/two.png', window.location.href).href)
  })

  it('renders a ts fence as a code block with language chip and copy button, tokens on --syn-*', async () => {
    render(<Markdown>{'Before.\n\n```ts\nconst answer: number = 42;\n```'}</Markdown>)

    const block = document.querySelector('[data-streamdown="code-block"]')
    expect(block).not.toBeNull()
    expect(block?.getAttribute('data-language')).toBe('ts')
    expect(document.querySelector('[data-streamdown="code-block-header"]')?.textContent).toBe('ts')
    expect(document.querySelector('[data-streamdown="code-block-copy-button"]')).not.toBeNull()
    // Download is deliberately off — a chat reply is not a file manager.
    expect(document.querySelector('[data-streamdown="code-block-download-button"]')).toBeNull()

    // The singleton loads shiki/core + the grammar lazily; the keyword token lands colored
    // with the CSS variable (never a hex literal — the theme IS the variables).
    await waitFor(
      () => {
        const spans = [...document.querySelectorAll('[data-streamdown="code-block-body"] span')]
        const colors = spans.map((s) => (s as HTMLElement).style.getPropertyValue('--sdm-c')).filter(Boolean)
        expect(colors).toContain('var(--syn-key)')
        expect(colors.some((c) => /#[0-9a-f]{3,8}/i.test(c))).toBe(false)
      },
      { timeout: 10_000 },
    )
    expect(document.querySelector('[data-diff-line]')).toBeNull()
  }, 15_000)

  it.each(['diff', 'patch'])('styles %s fences with diff colors and add/del line markers only on changed lines', async (fence) => {
    const patch = [
      `\`\`\`${fence}`,
      '--- a/app.sql',
      '+++ b/app.sql',
      '@@ -1,2 +1,2 @@',
      ' select 1;',
      '--- note',
      '+++ value',
      '--- a/other.sql',
      '+++ b/other.sql',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      '```',
    ].join('\n')
    render(<Markdown>{patch}</Markdown>)

    await waitFor(
      () => {
        const added = [...document.querySelectorAll('[data-diff-line="add"]')]
        const deleted = [...document.querySelectorAll('[data-diff-line="del"]')]
        expect(added.map((el) => el.parentElement?.textContent)).toEqual(['+++ value', '+new'])
        expect(deleted.map((el) => el.parentElement?.textContent)).toEqual(['--- note', '-old'])
        expect((added[0] as HTMLElement).style.getPropertyValue('--sdm-c')).toBe('var(--syn-str)')
        expect((deleted[0] as HTMLElement).style.getPropertyValue('--sdm-c')).toBe('var(--syn-num)')
        const spans = [...document.querySelectorAll('[data-streamdown="code-block-body"] span')]
        const colors = spans.map((s) => (s as HTMLElement).style.getPropertyValue('--sdm-c')).filter(Boolean)
        expect(colors).toContain('var(--syn-str)')
        expect(colors).toContain('var(--syn-num)')
        expect(colors).toContain('var(--syn-fn)')
        expect(colors).toContain('var(--syn-com)')
      },
      { timeout: 10_000 },
    )
  }, 15_000)

  it('renders an unknown fence language as plaintext — no crash, chip kept honest', async () => {
    render(<Markdown>{'```wat-lang\nsome opaque output\n```'}</Markdown>)
    const block = document.querySelector('[data-streamdown="code-block"]')
    expect(block).not.toBeNull()
    expect(block?.getAttribute('data-language')).toBe('wat-lang')
    await waitFor(() => {
      expect(document.querySelector('[data-streamdown="code-block-body"]')?.textContent).toContain(
        'some opaque output',
      )
    })
  })

  it('renders streaming-typical markdown (emphasis, lists, inline code) as elements', () => {
    render(<Markdown>{'A **bold** claim with `code`.\n\n- one\n- two'}</Markdown>)
    expect(document.querySelector('[data-streamdown="strong"]')?.textContent).toBe('bold')
    expect(document.querySelector('[data-streamdown="inline-code"]')?.textContent).toBe('code')
    expect(document.querySelectorAll('[data-streamdown="list-item"]')).toHaveLength(2)
  })

  it('inline mode keeps formatting but unwraps links and block structure for compact previews', () => {
    const { container } = render(
      <Markdown inline>{'**bold** with `code` and [docs](https://example.com)\n\n- detail'}</Markdown>,
    )
    expect(container.querySelector('[data-streamdown="strong"]')?.textContent).toBe('bold')
    expect(container.querySelector('[data-streamdown="inline-code"]')?.textContent).toBe('code')
    expect(container.querySelector('a')).toBeNull()
    expect(container.querySelector('p, ul, li')).toBeNull()
    expect(container.textContent).toContain('docs')
    expect(container.textContent).toContain('detail')
  })

  it('repairs an unterminated fence while streaming instead of leaking backticks', () => {
    render(<Markdown>{'Look:\n\n```ts\nconst part = "still stre'}</Markdown>)
    // The half-open fence renders as a code block (Streamdown's unterminated-block repair);
    // the raw ``` never shows as text.
    expect(document.querySelector('[data-streamdown="code-block"]')).not.toBeNull()
    expect(document.body.textContent).not.toContain('```')
  })

  // `breaks` — hard line breaks for chat text: user (#524) and assistant (#730) messages.
  describe('GitHub alerts', () => {
    const quote = (container: HTMLElement) => container.querySelector('blockquote')!
    const variants = [['plain', {}], ['literal HTML and breaks', { document: true, literalHtml: true, breaks: true }], ['a chat message', { breaks: true, sentAt: '2026-12-25T00:00:00.000Z' }]] as const

    it.each(variants)('draws one line without the marker or a type word (%s)', (_name, props) => {
      const { container } = render(<Markdown {...props}>{'> [!NOTE]\n> Sent for **ada**.'}</Markdown>)
      expect(quote(container).getAttribute('data-alert')).toBe('note')
      expect(quote(container).textContent!.trim()).toBe('Sent for ada.')
      expect(quote(container).querySelector('[data-alert-type]')).toBeNull()
    })

    it.each(variants)('says the type of a longer quote (%s)', (_name, props) => {
      const { container } = render(<Markdown {...props}>{'> [!WARNING]\n> First line.\n> Second line.'}</Markdown>)
      expect(quote(container).querySelector('[data-alert-type]')!.textContent).toBe('Warning')
      expect(quote(container).textContent).not.toContain('[!WARNING]')
    })

    it.each(['TIP', 'IMPORTANT', 'CAUTION'])('takes a %s marker that stands in its own paragraph', (type) => {
      const { container } = render(<Markdown>{`> [!${type}]\n>\n> Body.`}</Markdown>)
      expect(quote(container).getAttribute('data-alert')).toBe(type.toLowerCase())
      expect(quote(container).textContent!.trim()).toBe('Body.')
      expect(quote(container).querySelectorAll('p')).toHaveLength(1)
    })

    it.each(['> [!NOTE] on the same line', '> [!NOTE] **bold** on the same line', '> [!NOTE]', '> [!OTHER]\n> Body.', '> Read this.\n> [!NOTE]'])('leaves an ordinary quote as written: %j', (text) => {
      const { container } = render(<Markdown>{text}</Markdown>)
      expect(quote(container).hasAttribute('data-alert')).toBe(false)
      expect(quote(container).textContent).toContain('[!')
    })
  })

  describe('breaks', () => {
    it('off by default (documents, previews): a single newline is CommonMark paragraph glue', () => {
      const { container } = render(<Markdown>{'line one\nline two'}</Markdown>)
      expect(container.querySelector('br')).toBeNull()
    })

    it('on: a single newline becomes a hard break, so a chat message keeps its shape', () => {
      const { container } = render(<Markdown breaks>{'line one\nline two'}</Markdown>)
      expect(container.querySelectorAll('br')).toHaveLength(1)
      expect(container.querySelectorAll('p')).toHaveLength(1)
    })

    it('on: blank lines still start a new paragraph', () => {
      const { container } = render(<Markdown breaks>{'one\n\ntwo'}</Markdown>)
      expect(container.querySelectorAll('p')).toHaveLength(2)
    })

    it('on: markdown still parses — the breaks plugin only splits text nodes', () => {
      render(<Markdown breaks>{'A **bold** claim\nand `code`.'}</Markdown>)
      expect(document.querySelector('[data-streamdown="strong"]')?.textContent).toBe('bold')
      expect(document.querySelector('[data-streamdown="inline-code"]')?.textContent).toBe('code')
    })

    it('on: GFM survives — remarkPlugins must EXTEND streamdown’s defaults, not replace them', () => {
      // Streamdown's `remarkPlugins` prop replaces its defaults, so a bare [remarkHardBreaks]
      // would silently drop remark-gfm: bare links would stop autolinking and tables/strike
      // would render as literal text — on the USER side only, which is the exact inconsistency
      // #524 set out to remove.
      const { container } = render(
        <Markdown breaks>{'see https://github.com/acme/demo/issues/142 and ~~gone~~'}</Markdown>,
      )
      expect(container.querySelector('[data-streamdown="link"]')).not.toBeNull()
      expect(container.querySelector('del')).not.toBeNull()
    })

    it('on: a trailing newline adds no dangling break', () => {
      const { container } = render(<Markdown breaks>{'ends in enter\n'}</Markdown>)
      expect(container.querySelector('br')).toBeNull()
    })

    it('on: CRLF is treated as one break, not two', () => {
      const { container } = render(<Markdown breaks>{'one\r\ntwo'}</Markdown>)
      expect(container.querySelectorAll('br')).toHaveLength(1)
    })

    it('sanitizes hostile markup rather than trusting it', () => {
      const { container } = render(
        <Markdown breaks>{'<script>pwn(1)</script>\n\n<img src=x onerror="pwn(2)">'}</Markdown>,
      )
      expect(container.querySelector('script')).toBeNull()
      expect(container.innerHTML).not.toContain('onerror')
    })

    it('keeps a javascript: destination inert while a safe link still asks for confirmation', () => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null)
      try {
        const { container } = render(<Markdown breaks>{'[unsafe](javascript:pwn(1)) and [safe](https://example.com/docs)'}</Markdown>)
        const safe = screen.getByRole('button', { name: 'safe' })
        expect([...container.querySelectorAll('a[href], button')]).toEqual([safe])
        fireEvent.click(screen.getByText(/^unsafe/))
        expect(screen.queryByRole('alertdialog')).toBeNull()
        expect(open).not.toHaveBeenCalled()

        fireEvent.click(safe)
        expect(screen.getByRole('alertdialog').textContent).toContain('https://example.com/docs')
        fireEvent.click(screen.getByRole('button', { name: 'Open link' }))
        expect(open).toHaveBeenCalledTimes(1)
        expect(open).toHaveBeenCalledWith('https://example.com/docs', '_blank', 'noreferrer')
      } finally { open.mockRestore() }
    })

    it('an unknown bare tag is dropped — the accepted cost of parsing user text as markdown', () => {
      // Pinned deliberately: rendering user messages as markdown (#524) means the sanitizer
      // strips unknown tags, so `Array<string>` loses its `<string>`. This matches the assistant
      // side and every markdown chat surface; it is a trade-off, not an oversight. If it ever
      // needs to change, escape bare `<` in USER text — do not disable sanitization.
      const { container } = render(<Markdown breaks>{'use Array<string> here'}</Markdown>)
      expect(container.textContent).toBe('use Array here')
    })

    it('on: a fenced block keeps its own newlines, blank lines and all', () => {
      render(<Markdown breaks>{'```js\na\n\nb\n```'}</Markdown>)
      const body = document.querySelector('[data-streamdown="code-block-body"]')
      expect(body?.querySelector('br')).toBeNull()
      expect(body?.textContent).toContain('a')
      expect(body?.textContent).toContain('b')
    })
  })

  /**
   * Link safety. Streamdown enables it by default and renders its own modal INLINE, next to the
   * link — a `fixed inset-0` box with no portal. Thread rows carry `content-visibility: auto`
   * (⇒ `contain: paint`), which makes the row the containing block and clip rect for exactly
   * such a box, so that modal rendered *inside the message* as an unreachable blurred rectangle.
   * These tests pin the fix: the confirm is ours, and it leaves the contained subtree.
   */
  describe('link safety', () => {
    const openMock = vi.fn()

    beforeEach(() => {
      vi.stubGlobal('open', openMock)
    })

    afterEach(() => {
      openMock.mockReset()
      vi.unstubAllGlobals()
    })

    /** Renders one link inside a paint-CONTAINED wrapper — the thread row, in miniature. */
    function renderLink(markdown = '[docs](https://example.com/a/very/long/path?q=1)') {
      return render(
        <div style={{ contentVisibility: 'auto' }} data-testid="contained-row">
          <Markdown>{markdown}</Markdown>
        </div>,
      )
    }

    it('confirms before following a link, in OUR dialog and not Streamdown’s inline one', () => {
      const { container } = renderLink()

      fireEvent.click(container.querySelector('[data-streamdown="link"]') as HTMLElement)

      expect(document.querySelector('[data-slot="link-safety-dialog"]')).not.toBeNull()
      expect(document.querySelector('[data-streamdown="link-safety-modal"]')).toBeNull()
      // Not followed yet — the whole point of the confirm.
      expect(openMock).not.toHaveBeenCalled()
    })

    it('portals the dialog OUT of the contained row — the regression this fix exists for', () => {
      const { container } = renderLink()
      const row = container.querySelector('[data-testid="contained-row"]') as HTMLElement

      fireEvent.click(container.querySelector('[data-streamdown="link"]') as HTMLElement)

      const dialog = document.querySelector('[data-slot="link-safety-dialog"]') as HTMLElement
      expect(dialog).not.toBeNull()
      // Inside the row it would resolve `position: fixed` against the row's paint-contained
      // box instead of the viewport, and be clipped to it.
      expect(row.contains(dialog)).toBe(false)
      expect(document.body.contains(dialog)).toBe(true)
    })

    it('shows the full destination address, untruncated', () => {
      const { container } = renderLink()

      fireEvent.click(container.querySelector('[data-streamdown="link"]') as HTMLElement)

      expect(document.querySelector('[data-slot="link-safety-url"]')?.textContent).toBe(
        'https://example.com/a/very/long/path?q=1',
      )
    })

    it('announces the address as part of the dialog’s description, not just visually', () => {
      // The address is the whole reason the prompt exists; announcing only the sentence would
      // leave a screen-reader user with exactly the question the dialog was opened to answer.
      const { container } = renderLink()

      fireEvent.click(container.querySelector('[data-streamdown="link"]') as HTMLElement)

      const dialog = document.querySelector('[data-slot="link-safety-dialog"]') as HTMLElement
      const describedBy = dialog.getAttribute('aria-describedby')
      expect(describedBy).toBeTruthy()
      expect(document.getElementById(describedBy as string)?.textContent).toContain(
        'https://example.com/a/very/long/path?q=1',
      )
    })

    it('opens the link in a new tab only once confirmed', () => {
      const { container } = renderLink()
      fireEvent.click(container.querySelector('[data-streamdown="link"]') as HTMLElement)

      fireEvent.click(screen.getByRole('button', { name: 'Open link' }))

      expect(openMock).toHaveBeenCalledWith(
        'https://example.com/a/very/long/path?q=1',
        '_blank',
        'noreferrer',
      )
    })

    it('cancelling closes the dialog and follows nothing', async () => {
      const { container } = renderLink()
      fireEvent.click(container.querySelector('[data-streamdown="link"]') as HTMLElement)

      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

      await waitFor(() => {
        expect(document.querySelector('[data-slot="link-safety-dialog"]')).toBeNull()
      })
      expect(openMock).not.toHaveBeenCalled()
    })
  })
})
