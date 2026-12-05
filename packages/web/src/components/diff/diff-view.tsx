import { ChevronRightIcon, EyeIcon } from 'lucide-react'
import { Fragment, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { Virtualizer, type VirtualizerHandle } from 'virtua'

import type { DiffStat } from '@open-mercato/cezar-api-client'
import { DiffStatLabel } from '@/components/diff-stat'
import { highlight, highlightSync, langForPath, type SynToken } from '@/lib/highlighter'
import { observeLayoutShift, scrollRootOf } from '@/lib/scroll-root'
import { cn } from '@/lib/utils'

import {
  diffRenderMode,
  diffRowCount,
  estimateFileHeight,
  fileKey,
  widestLineChars,
} from './diff-scroll'
import { DiffTotals } from './diff-totals'
import { ImagePreview, shouldPreviewImage } from './image-preview'
import {
  hunkNoteAnchor,
  LineNoteEditor,
  lineNoteAnchor,
  NOTE_BUTTON_CLASS,
  NOTE_GUTTER_CLASS,
  noteAnchorKey,
  noteButtonLabel,
  useLineNotes,
  type LineNotes,
} from './line-note'
import { canPreviewMarkdown } from './markdown'
import { MarkdownPreview } from './markdown-preview'

import {
  buildSplitRows,
  buildUnifiedRows,
  contextGaps,
  contextLinesForGap,
  parsePatch,
  type ContextGap,
  type DiffCell,
  type ExpandedGaps,
  type Hunk,
  type HunkLine,
  type SplitRow,
  type UnifiedRow,
} from './parse-patch'
import type { DiffFileChange, DiffNoteAnchor, DiffProps } from './types'
import { overlaySegments } from './word-diff'


/**
 * The default `<Diff>` renderer (R5 Step 1.4) — our own implementation of the facade
 * contract, loaded lazily by `diff.tsx`. Unified and split layouts over the pure row
 * builders in `parse-patch.ts`, word-level marks from `word-diff.ts`, syntax highlighting
 * through the ONE Shiki singleton (`lib/highlighter.ts` — the same instance the chat's code
 * blocks use; a second highlighter anywhere is a bug by that module's contract).
 *
 * All color goes through the theme tokens: `--diff-*` tints for line backgrounds and word
 * marks, `--syn-*` (via the singleton's theme) for code, status tokens for ± numbers.
 */

/** Past this many patch lines a file skips syntax highlighting — plaintext beats jank. */
const HIGHLIGHT_MAX_LINES = 1500

/** Stable empty map, so a file with no expanded gaps keeps prop identity across renders. */
const NO_GAPS: ExpandedGaps = new Map()

/**
 * The card element for a path, matched on `dataset` rather than an attribute selector: a
 * repository path may contain any of `"`, `[`, `]` or a backslash, and `CSS.escape` — the
 * only correct way to embed one in a selector — is absent in some DOM implementations.
 * Comparing the property sidesteps both problems.
 */
export function findFileElement(root: ParentNode | null, path: string): HTMLElement | undefined {
  if (!root) return undefined
  for (const element of root.querySelectorAll<HTMLElement>('[data-slot="diff-file"]')) {
    if (element.dataset.path === path) return element
  }
  return undefined
}

export function DiffView({
  files,
  mode = 'unified',
  wrap = false,
  preview,
  loadFileText,
  imageSrc,
  onOpenInApp,
  onNote,
  viewRef,
  totals = true,
  actions,
  className,
}: DiffProps) {
  const stat: DiffStat = useMemo(
    () => ({
      adds: files.reduce((sum, file) => sum + file.adds, 0),
      dels: files.reduce((sum, file) => sum + file.dels, 0),
      files: files.length,
    }),
    [files],
  )

  // PER-FILE STATE LIVES HERE, not in the card. Virtualization unmounts off-screen cards, and
  // a collapsed file or an expanded context gap must survive scrolling away and back — state
  // inside the card would silently reset. Keyed by `fileKey`, so a refetch that returns the
  // same files (the Changes tab polls every 4s while a run is active) keeps both.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const [expandedByFile, setExpandedByFile] = useState<ReadonlyMap<string, ExpandedGaps>>(() => new Map())

  // Per-file Markdown preview choices, overriding the shared `preview` default. A change of that
  // default clears them: the toolbar switch means "all Markdown files", every time it is pressed.
  const [previewOverrides, setPreviewOverrides] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const [previewDefault, setPreviewDefault] = useState(preview)
  if (previewDefault !== preview) {
    setPreviewDefault(preview)
    setPreviewOverrides(new Map())
  }
  const setFilePreview = useCallback((key: string, value: boolean) => {
    setPreviewOverrides((previous) => new Map(previous).set(key, value))
  }, [])

  const toggleFile = useCallback((key: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (!next.delete(key)) next.add(key)
      return next
    })
  }, [])

  const expandGap = useCallback(
    async (file: DiffFileChange, gap: ContextGap) => {
      if (!loadFileText) return
      const text = await loadFileText(file.path)
      if (text === null) return // unavailable (binary/too large/deleted) — the gap stays honest
      const lines = contextLinesForGap(gap, text.split('\n'))
      setExpandedByFile((previous) => {
        const key = fileKey(file)
        const next = new Map(previous)
        return next.set(key, new Map(previous.get(key) ?? NO_GAPS).set(gap.beforeHunk, lines))
      })
    },
    [loadFileText],
  )

  // Open note boxes, keyed by anchor — here for the same reason as `collapsed` above.
  const notes = useLineNotes(onNote)

  const rowCount = useMemo(() => diffRowCount(files), [files])
  // The `?diff=` override is a measurement/debugging seam, not reactive state — read once so
  // this module stays router-free (it renders in tests and in the repo view alike).
  const [search] = useState(() => (typeof window === 'undefined' ? '' : window.location.search))
  const renderMode = diffRenderMode(search, rowCount)

  const scrollElRef = useRef<HTMLElement | null>(null)
  const virtualizerRef = useRef<VirtualizerHandle | null>(null)
  const syncMarginRef = useRef<(() => void) | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)

  useImperativeHandle(
    viewRef,
    () => ({
      scrollToPath: (path: string) => {
        const index = files.findIndex((file) => file.path === path)
        if (index === -1) return
        const handle = virtualizerRef.current
        // Virtualized: the target may not be mounted, so the scroll goes through the index.
        // Flat: the element is always there, and scrollIntoView keeps the smooth behavior.
        if (handle) {
          syncMarginRef.current?.()
          // A sticky page header declares its height as the scroller's scroll padding, which
          // scrollIntoView honors and virtua does not.
          const scroller = scrollElRef.current
          const inset = scroller ? Number.parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0 : 0
          handle.scrollToIndex(index, { align: 'start', offset: -inset })
        }
        else findFileElement(rootRef.current, path)?.scrollIntoView({ block: 'start', behavior: 'smooth' })
      },
    }),
    [files],
  )

  const card = (file: DiffFileChange) => {
    const key = fileKey(file)
    const previewable = preview !== undefined && canPreviewMarkdown(file)
    const previewed = previewable && (previewOverrides.get(key) ?? preview)
    return (
      <DiffFileCard
        file={file}
        open={!collapsed.has(key)}
        onToggle={() => toggleFile(key)}
        preview={previewed}
        onPreviewChange={previewable ? (value) => setFilePreview(key, value) : undefined}
        loadFileText={loadFileText}
        expanded={expandedByFile.get(key) ?? NO_GAPS}
        onExpand={(gap) => void expandGap(file, gap)}
        mode={mode}
        wrap={wrap}
        canExpand={loadFileText !== undefined}
        imageSrc={imageSrc}
        onOpenInApp={onOpenInApp}
        notes={notes}
      />
    )
  }

  return (
    <div
      ref={(el) => {
        rootRef.current = el
        if (el) scrollElRef.current = scrollRootOf(el)
      }}
      data-slot="diff"
      data-mode={mode}
      className={cn('flex min-w-0 flex-col', className)}
    >
      <div data-slot="diff-header" hidden={!totals && !actions} className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1.5 px-1 pb-3">
        <DiffTotals stat={stat} hidden={!totals} />
        {actions ? <div data-slot="diff-actions" className="ms-auto flex items-center gap-1.5">{actions}</div> : null}
      </div>
      {renderMode === 'virtual' ? (
        <VirtualFiles files={files} handleRef={virtualizerRef} syncMarginRef={syncMarginRef} scrollElRef={scrollElRef} card={card} />
      ) : (
        <div data-slot="diff-files" data-virtualized="false">
          {files.map((file) => (
            // content-visibility skips style/layout/paint for off-screen cards; the
            // intrinsic-size hint keeps the scrollbar stable before a skipped card is first
            // measured. The card spacing that used to be the column's `gap` is this wrapper's
            // bottom padding, so flat and virtualized modes measure identically.
            <div
              key={fileKey(file)}
              data-slot="diff-file-slot"
              style={{ containIntrinsicBlockSize: `auto ${estimateFileHeight(file)}px` }}
              className="pb-3 [content-visibility:auto]"
            >
              {card(file)}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * The file cards through virtua, on the app shell's scroller (`[data-slot="main"]`) — the one
 * scroll owner, exactly as the thread does it — or on a pane that scrolls on its own
 * (`scrollRootOf`, lib/scroll-root.ts). No `shift`: a diff only ever changes in place,
 * so start-anchored offsets stay correct.
 *
 * No measurement cache (the thread's `CacheSnapshot` trick): virtua's snapshot is only valid
 * at the item count it was taken at, and a diff's file list changes under an active run's
 * 4s poll. Re-estimating a few dozen cards costs nothing next to mis-applying a stale one.
 */
function VirtualFiles({
  files,
  handleRef,
  syncMarginRef,
  scrollElRef,
  card,
}: {
  files: DiffFileChange[]
  handleRef: React.RefObject<VirtualizerHandle | null>
  /** Renders the start margin the layout has now, before a scroll. */
  syncMarginRef: React.RefObject<(() => void) | null>
  scrollElRef: React.RefObject<HTMLElement | null>
  card: (file: DiffFileChange) => React.ReactNode
}) {
  const containerRef = useRef<HTMLDivElement | null>(null)

  // virtua needs the distance between the scroller's content start and the virtualizer (the
  // run header, toolbar and totals line above it). Measured, not assumed — header height
  // varies by breakpoint and content. A stale value only shifts the overscan window
  // (buffered), so it re-measures on a viewport resize and when its own box or one above it
  // resizes.
  //
  // The scroller is resolved from THIS component's own element, not handed down from the
  // parent's ref callback: React attaches refs child-first, so a parent element's callback
  // runs AFTER this layout effect: the ref would still be null here, `measure()` would bail,
  // and with stable deps it would never run again — pinning startMargin at 0 forever.
  const [startMargin, setStartMargin] = useState(0)
  // The margin the layout has now, which can run ahead of the rendered one: a scroll asked in the
  // same step as a layout change (a phone file tree that folds on a pick) first renders it, so
  // every retry virtua makes after it measures cards uses the margin the reader sees.
  const marginNow = () => {
    const container = containerRef.current
    const scroller = scrollElRef.current
    if (!container || !scroller) return null
    return Math.max(
      0,
      Math.round(container.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop),
    )
  }
  useLayoutEffect(() => {
    syncMarginRef.current = () => {
      const margin = marginNow()
      if (margin !== null && margin !== startMargin) flushSync(() => setStartMargin(margin))
    }
  })
  useLayoutEffect(() => {
    const measure = () => {
      const margin = marginNow()
      if (margin !== null) setStartMargin(margin)
    }
    measure()
    window.addEventListener('resize', measure)
    // Content above can grow without a window resize: a folded phone file tree that opens.
    const stopObserving = observeLayoutShift(containerRef.current, scrollElRef.current, measure)
    return () => {
      window.removeEventListener('resize', measure)
      stopObserving()
    }
  }, [scrollElRef])

  return (
    <div
      ref={(el) => {
        containerRef.current = el
        if (el) scrollElRef.current = scrollRootOf(el)
      }}
      data-slot="diff-files"
      data-virtualized="true"
    >
      <Virtualizer ref={handleRef} scrollRef={scrollElRef} startMargin={startMargin}>
        {files.map((file) => (
          <div key={fileKey(file)} data-slot="diff-file-slot" className="pb-3">
            {card(file)}
          </div>
        ))}
      </Virtualizer>
    </div>
  )
}

const STATUS_BADGE: Partial<Record<DiffFileChange['status'], string>> = {
  added: 'added',
  deleted: 'deleted',
  renamed: 'renamed',
  copied: 'copied',
}

/**
 * One file: sticky header (path, status, ±, collapse) over the row grid.
 *
 * Fully controlled — `open` and `expanded` live in {@link DiffView} so they survive the
 * unmount virtualization performs when this card scrolls off screen.
 */
function DiffFileCard({
  file,
  open,
  onToggle,
  expanded,
  onExpand,
  mode,
  wrap,
  preview,
  onPreviewChange,
  loadFileText,
  canExpand,
  imageSrc,
  onOpenInApp,
  notes,
}: DiffFileBodyProps & {
  open: boolean
  onToggle: () => void
  /** Render this (Markdown) file as a document — already narrowed by `canPreviewMarkdown`. */
  preview: boolean
  /** Present only on a previewable Markdown card of a diff that offers the preview. */
  onPreviewChange?: ((preview: boolean) => void) | undefined
  loadFileText?: ((path: string) => Promise<string | null>) | undefined
}) {
  const badge = STATUS_BADGE[file.status]
  const fullPath = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path
  return (
    <section
      data-slot="diff-file"
      data-path={file.path}
      className="min-w-0 overflow-clip rounded-md border border-border bg-card"
    >
      {/* Sticky within the consumer's scroll container — the reader always knows which file.
          The offset is a consumer-set CSS var so the file header parks BELOW a sticky page
          header (Git / run header) rather than colliding with it; `z-10` keeps it beneath the
          page header's higher layer. Defaults to 0 for consumers without a sticky header. */}
      <header className="sticky top-[var(--diff-sticky-top,0px)] z-10 flex items-center rounded-t-md border-b border-border bg-card">
        <button
          type="button"
          data-slot="diff-file-header"
          aria-expanded={open}
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-start gap-2 px-3 py-2 text-left hover:bg-muted/50"
        >
          <ChevronRightIcon
            className={cn('mbs-[1px] size-3.5 shrink-0 text-muted-foreground motion-safe:transition-transform', open && 'rotate-90')}
            aria-hidden="true"
          />
          <span data-slot="diff-file-path" title={fullPath} className="min-w-0 wrap-anywhere font-mono text-xs font-medium">
            {file.oldPath ? (
              <>
                <span className="text-muted-foreground">{file.oldPath} → </span>
                {file.path}
              </>
            ) : (
              file.path
            )}
          </span>
          {badge ? (
            <span className="shrink-0 rounded-sm bg-muted px-1.5 py-px text-[12px] font-medium text-muted-foreground">
              {badge}
            </span>
          ) : null}
          {file.image ? (
            <span className="shrink-0 rounded-sm bg-muted px-1.5 py-px text-[12px] font-medium text-muted-foreground">
              image
            </span>
          ) : file.binary ? (
            <span className="shrink-0 rounded-sm bg-muted px-1.5 py-px text-[12px] font-medium text-muted-foreground">
              binary
            </span>
          ) : null}
          <span className="ml-auto shrink-0">
            <DiffStatLabel stat={{ adds: file.adds, dels: file.dels, files: 1 }} className="text-xs" />
          </span>
        </button>
        {/* A sibling of the collapse button, never inside it: one button cannot hold another.
            Compact beside the path on a desktop mouse, a full 44px target on a phone-width
            screen or any touch pointer. */}
        {onPreviewChange ? (
          <button
            type="button"
            data-slot="diff-file-preview-toggle"
            aria-pressed={preview}
            aria-label={`Preview ${file.path} as a document`}
            title={preview ? 'Show this file as a diff' : 'Preview this file as a document'}
            onClick={() => onPreviewChange(!preview)}
            className={cn(
              'mr-1.5 inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[12px] font-medium max-md:h-tap max-md:px-3 pointer-coarse:h-tap pointer-coarse:px-3',
              'focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring',
              preview ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground',
            )}
          >
            <EyeIcon aria-hidden="true" className="size-3.5" />
            Preview
          </button>
        ) : null}
      </header>
      {open && preview ? (
        <MarkdownPreview file={file} loadFileText={loadFileText} imageSrc={imageSrc} />
      ) : open ? (
        <DiffFileBody
          file={file}
          expanded={expanded}
          onExpand={onExpand}
          mode={mode}
          wrap={wrap}
          canExpand={canExpand}
          imageSrc={imageSrc}
          onOpenInApp={onOpenInApp}
          notes={notes}
        />
      ) : null}
    </section>
  )
}

type DiffFileBodyProps = {
  file: DiffFileChange
  expanded: ExpandedGaps
  onExpand: (gap: ContextGap) => void
  mode: 'unified' | 'split'
  wrap: boolean
  canExpand: boolean
  imageSrc?: ((path: string) => string) | undefined
  onOpenInApp?: ((path: string) => void) | undefined
  notes: LineNotes | undefined
}

function DiffFileBody({
  file,
  expanded,
  onExpand,
  mode,
  wrap,
  canExpand,
  imageSrc,
  onOpenInApp,
  notes,
}: DiffFileBodyProps) {
  const parsed = useMemo(() => parsePatch(file.patch), [file.patch])
  // The trailing (after-last-hunk) region has an unknown length — only offer it when a
  // loader can actually materialize it, and never for fully-new or deleted files.
  const expandable = canExpand && file.status !== 'added' && file.status !== 'deleted'
  const gaps = useMemo(() => contextGaps(parsed.hunks, expandable), [parsed.hunks, expandable])

  // One ordered list of every displayed line (hunks + expanded context) — the highlighting
  // unit. Both layouts reference the same HunkLine objects, so tokens map by identity.
  const lineList = useMemo(() => {
    const out: HunkLine[] = []
    parsed.hunks.forEach((hunk, index) => {
      const expansion = expanded.get(index)
      if (expansion) out.push(...expansion)
      out.push(...hunk.lines)
    })
    const trailing = expanded.get(parsed.hunks.length)
    if (trailing) out.push(...trailing)
    return out
  }, [parsed.hunks, expanded])
  const lineIndex = useMemo(() => new Map(lineList.map((line, index) => [line, index])), [lineList])
  const tokens = useFileTokens(file.path, lineList)

  const rows = useMemo(
    () => (mode === 'unified' ? buildUnifiedRows(parsed.hunks, gaps, expanded) : null),
    [mode, parsed.hunks, gaps, expanded],
  )
  const splitRows = useMemo(
    () => (mode === 'split' ? buildSplitRows(parsed.hunks, gaps, expanded) : null),
    [mode, parsed.hunks, gaps, expanded],
  )

  // The horizontal-scroll floor for `content-visibility` (see `widestLineChars`). Unified
  // no-wrap only: that is the one layout where the body scrolls horizontally on the widest
  // LINE. Wrapped rows never exceed the box, and split mode's two columns are a grid sized by
  // the container, so neither can have its scrollWidth pulled in by a size-contained row.
  // `7rem` is the gutters (old/new line numbers + marker + the content's right padding).
  const widthFloor = useMemo(
    () =>
      mode === 'unified' && !wrap
        ? { minInlineSize: `calc(${widestLineChars(file.patch)}ch + 7rem)` }
        : undefined,
    [mode, wrap, file.patch],
  )

  // Only images with no text diff to lose take the preview branch — see `shouldPreviewImage`.
  // An SVG git reports as text keeps its rows below, exactly as `DiffFallback` renders it.
  if (shouldPreviewImage(file)) {
    return <ImagePreview file={file} imageSrc={imageSrc} onOpenInApp={onOpenInApp} />
  }
  if (file.binary) {
    return <Note>Binary file — no text diff.</Note>
  }
  if (parsed.hunks.length === 0) {
    return <Note>{parsed.truncated ? 'Patch truncated by the server.' : 'No content changes (metadata only).'}</Note>
  }

  const tokensFor = (line: HunkLine): SynToken[] | null => {
    if (!tokens) return null
    const index = lineIndex.get(line)
    return index === undefined ? null : (tokens[index] ?? null)
  }

  return (
    <div
      data-slot="diff-file-body"
      data-wrap={wrap || undefined}
      className={cn('py-1 font-mono text-xs leading-[1.7]', !wrap && 'overflow-x-auto', notes && '@container')}
    >
      {/* Every row gets `content-visibility: auto` — the tier that bounds the cost of ONE
          enormous file, which card-level virtualization cannot (its rows are a single item).
          Applied through a child selector rather than a wrapper element per row: an extra
          node per line is the very cost this is here to remove. The intrinsic-size hint is
          DIFF_ROW_ESTIMATE_PX; `auto` lets a once-rendered row remember its real height.
          `min-inline-size` is the horizontal-scroll floor — see `widestLineChars`. */}
      <div
        data-slot="diff-rows"
        style={widthFloor}
        className="[&>*]:[contain-intrinsic-block-size:auto_20px] [&>*]:[content-visibility:auto]"
      >
        {rows
          ? rows.map((row, index) => (
              <Fragment key={index}>
                <UnifiedRowView row={row} wrap={wrap} tokensFor={tokensFor} onExpand={expandable ? onExpand : undefined} path={file.path} notes={notes} />
                <NoteEditors anchors={unifiedRowAnchors(file.path, row)} notes={notes} />
              </Fragment>
            ))
          : null}
        {splitRows
          ? splitRows.map((row, index) => (
              <Fragment key={index}>
                <SplitRowView row={row} wrap={wrap} tokensFor={tokensFor} onExpand={expandable ? onExpand : undefined} path={file.path} notes={notes} />
                <NoteEditors anchors={splitRowAnchors(file.path, row)} notes={notes} />
              </Fragment>
            ))
          : null}
      </div>
      {parsed.truncated ? <Note>Patch truncated by the server — counts above remain exact.</Note> : null}
    </div>
  )
}

/** Load-and-cache this file's syntax tokens through the shared singleton (never rejects). */
function useFileTokens(path: string, lineList: HunkLine[]): SynToken[][] | null {
  const text = useMemo(
    () => (lineList.length > HIGHLIGHT_MAX_LINES ? null : lineList.map((line) => line.text).join('\n')),
    [lineList],
  )
  const lang = useMemo(() => langForPath(path), [path])
  const [loaded, setLoaded] = useState<{ text: string; tokens: SynToken[][] } | null>(null)
  useEffect(() => {
    if (text === null || lang === null) return
    let cancelled = false
    void highlight(text, lang).then((result) => {
      if (!cancelled) setLoaded({ text, tokens: result.tokens })
    })
    return () => {
      cancelled = true
    }
  }, [text, lang])
  if (text === null || lang === null) return null
  if (loaded?.text === text) return loaded.tokens
  return highlightSync(text, lang)?.tokens ?? null
}

function Note({ children }: { children: React.ReactNode }) {
  return <p className="px-4 py-2.5 text-xs text-muted-foreground">{children}</p>
}

// ---- rows ---------------------------------------------------------------------------------

const LINE_BG: Record<HunkLine['kind'], string | undefined> = {
  add: 'bg-diff-add',
  del: 'bg-diff-del',
  context: undefined,
}
const MARKER: Record<HunkLine['kind'], string> = { add: '+', del: '−', context: ' ' }

/** The hunk's `@@ … @@` line: a band with a hairline above and below, legible in both themes.
 *  Each row paints inside `content-visibility: auto`, which clips overflow, so the header
 *  never runs past the card edge: it wraps with the body lines, or ends in an ellipsis
 *  (full text in the tooltip) when wrap is off. */
function HunkHeaderRow({ hunk, wrap, onNote }: { hunk: Hunk; wrap: boolean; onNote?: (() => void) | undefined }) {
  const className = cn(
    'border-y border-border/70 bg-muted/60 px-4 py-0.5 text-muted-foreground max-sm:px-2',
    wrap ? 'break-words whitespace-pre-wrap' : 'truncate',
  )
  if (onNote) {
    return (
      <button
        type="button"
        data-slot="diff-hunk"
        aria-label="Add a note on this hunk"
        title={hunk.header}
        onClick={onNote}
        className={cn(className, NOTE_BUTTON_CLASS, 'block w-full text-left hover:bg-muted hover:no-underline')}
      >
        {hunk.header}
      </button>
    )
  }
  return (
    <div data-slot="diff-hunk" title={wrap ? undefined : hunk.header} className={className}>
      {hunk.header}
    </div>
  )
}

/** "⋯ N unchanged lines" — a button when expansion is wired, a separator otherwise. */
function GapRow({ gap, onExpand }: { gap: ContextGap; onExpand?: ((gap: ContextGap) => void) | undefined }) {
  const label = gap.count === undefined ? '⋯ unchanged lines to end of file' : `⋯ ${gap.count} unchanged ${gap.count === 1 ? 'line' : 'lines'}`
  if (!onExpand) {
    return (
      <div data-slot="diff-gap" className="border-y border-border/70 bg-muted/40 px-4 py-1 text-xs text-muted-foreground">
        {label}
      </div>
    )
  }
  return (
    <button
      type="button"
      data-slot="diff-gap"
      aria-label={gap.count === undefined ? 'Expand unchanged lines to end of file' : `Expand ${gap.count} unchanged ${gap.count === 1 ? 'line' : 'lines'}`}
      onClick={() => onExpand(gap)}
      className="block w-full border-y border-border/70 bg-muted/40 px-4 py-1 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
    >
      {label} — expand
    </button>
  )
}

/** A line's content: syntax tokens × word marks, empty lines kept one row tall. */
function LineContent({ cell, tokens, wrap }: { cell: DiffCell; tokens: SynToken[] | null; wrap: boolean }) {
  const segments = overlaySegments(tokens, cell.spans, cell.line.text)
  const markClass = cell.line.kind === 'add' ? 'bg-diff-add-strong' : 'bg-diff-del-strong'
  return (
    <span className={cn('min-w-0 flex-1 pr-4 max-sm:pr-1 max-sm:pl-1.5', wrap ? 'break-words whitespace-pre-wrap' : 'whitespace-pre')}>
      {segments.map((segment, index) => (
        <span
          key={index}
          data-word={segment.changed ? cell.line.kind : undefined}
          style={segment.color !== undefined ? { color: segment.color } : undefined}
          className={segment.changed ? cn('rounded-[2px]', markClass) : undefined}
        >
          {segment.text}
        </span>
      ))}
      {cell.line.text === '' ? ' ' : ''}
    </span>
  )
}

/** A line-number cell. Below `sm` (a phone held upright) it narrows to 28px with a 6px gap,
 *  still room for a three-digit number at 12px mono, so the code column keeps the width a long
 *  line needs to wrap in a few rows, not six. */
function Gutter({ value, className, onNote }: { value: number | undefined; className?: string; onNote?: NoteTarget | undefined }) {
  if (onNote && value !== undefined) {
    return (
      <button
        type="button"
        data-slot="diff-gutter"
        aria-label={noteButtonLabel(onNote.anchor)}
        onClick={() => onNote.notes.open(onNote.anchor)}
        // A button centres its content; a number belongs on its line's first row, as in the
        // plain column, so the content starts at the top.
        className={cn('flex w-10 shrink-0 items-start justify-end pr-2 text-right text-muted-foreground tabular-nums select-none max-sm:w-7 max-sm:pr-1.5', NOTE_GUTTER_CLASS, className)}
      >
        {value}
      </button>
    )
  }
  return (
    <span
      data-slot="diff-gutter"
      className={cn('w-10 shrink-0 pr-2 text-right text-muted-foreground tabular-nums select-none max-sm:w-7 max-sm:pr-1.5', className)}
    >
      {value ?? ''}
    </span>
  )
}

/** The +/− marker column: 16px. Below `sm` it centres the sign, and the code cell adds a 6px
 *  lead, so the number, the sign and the code never touch. */
function Marker({ kind }: { kind: HunkLine['kind'] }) {
  return <span data-slot="diff-marker" className="w-4 shrink-0 text-muted-foreground select-none max-sm:text-center">{MARKER[kind]}</span>
}

type DiffRowViewProps<R> = {
  row: R
  wrap: boolean
  tokensFor: (line: HunkLine) => SynToken[] | null
  onExpand?: ((gap: ContextGap) => void) | undefined
  path: string
  notes: LineNotes | undefined
}

/** A line-number button's anchor and the note boxes it opens. */
type NoteTarget = { anchor: DiffNoteAnchor; notes: LineNotes }

function hunkNote(path: string, hunk: Hunk, notes: LineNotes | undefined): (() => void) | undefined {
  return notes ? () => notes.open(hunkNoteAnchor(path, hunk)) : undefined
}

/** The note target of one number column: only the column a line's note counts in is a button,
 *  so each line has one button — a kept line's old number stays plain text. */
function noteTarget(path: string, line: HunkLine, side: 'old' | 'new', notes: LineNotes | undefined): NoteTarget | undefined {
  if (!notes) return undefined
  const anchor = lineNoteAnchor(path, line)
  return anchor.side === side ? { anchor, notes } : undefined
}

function unifiedRowAnchors(path: string, row: UnifiedRow): DiffNoteAnchor[] {
  if (row.type === 'hunk') return [hunkNoteAnchor(path, row.hunk)]
  if (row.type === 'gap') return []
  return [lineNoteAnchor(path, row.cell.line)]
}

function splitRowAnchors(path: string, row: SplitRow): DiffNoteAnchor[] {
  if (row.type === 'hunk') return [hunkNoteAnchor(path, row.hunk)]
  if (row.type === 'gap') return []
  const anchors = [row.left, row.right].flatMap((cell) => (cell ? [lineNoteAnchor(path, cell.line)] : []))
  return anchors.filter((anchor, index) => anchors.findIndex((other) => noteAnchorKey(other) === noteAnchorKey(anchor)) === index)
}

/** The open note boxes of one row, under it. */
function NoteEditors({ anchors, notes }: { anchors: DiffNoteAnchor[]; notes: LineNotes | undefined }) {
  if (!notes) return null
  return anchors.map((anchor) => {
    const key = noteAnchorKey(anchor)
    const draft = notes.drafts.get(key)
    return draft ? <LineNoteEditor key={key} noteKey={key} draft={draft} notes={notes} /> : null
  })
}

function UnifiedRowView({ row, wrap, tokensFor, onExpand, path, notes }: DiffRowViewProps<UnifiedRow>) {
  if (row.type === 'hunk') return <HunkHeaderRow hunk={row.hunk} wrap={wrap} onNote={hunkNote(path, row.hunk, notes)} />
  if (row.type === 'gap') return <GapRow gap={row.gap} onExpand={onExpand} />
  const { line } = row.cell
  return (
    <div data-slot="diff-line" data-line={line.kind} className={cn('flex', LINE_BG[line.kind])}>
      {/* Below `sm` one number column, not two: the new line's number, or the old one on a
          deleted line (the − marker says which). Two gutters ate a quarter of a 390px screen. */}
      <Gutter value={line.oldLine} className="max-sm:hidden" onNote={noteTarget(path, line, 'old', notes)} />
      <Gutter value={line.newLine} className="max-sm:hidden" onNote={noteTarget(path, line, 'new', notes)} />
      <Gutter value={line.newLine ?? line.oldLine} className="sm:hidden" onNote={notes ? { anchor: lineNoteAnchor(path, line), notes } : undefined} />
      <Marker kind={line.kind} />
      <LineContent cell={row.cell} tokens={tokensFor(line)} wrap={wrap} />
    </div>
  )
}

function SplitRowView({ row, wrap, tokensFor, onExpand, path, notes }: DiffRowViewProps<SplitRow>) {
  if (row.type === 'hunk') return <HunkHeaderRow hunk={row.hunk} wrap={wrap} onNote={hunkNote(path, row.hunk, notes)} />
  if (row.type === 'gap') return <GapRow gap={row.gap} onExpand={onExpand} />
  return (
    <div data-slot="diff-pair" className="grid grid-cols-2">
      <SplitCell cell={row.left} side="old" tokensFor={tokensFor} wrap={wrap} path={path} notes={notes} />
      <SplitCell cell={row.right} side="new" tokensFor={tokensFor} wrap={wrap} path={path} notes={notes} />
    </div>
  )
}

function SplitCell({
  cell,
  side,
  tokensFor,
  wrap,
  path,
  notes,
}: {
  cell?: DiffCell | undefined
  side: 'old' | 'new'
  tokensFor: (line: HunkLine) => SynToken[] | null
  wrap: boolean
  path: string
  notes: LineNotes | undefined
}) {
  if (!cell) {
    // The other side has no counterpart line — an honest hatch-free blank.
    return <div data-slot="diff-cell-empty" className={cn('bg-muted/20', side === 'new' && 'border-l border-border/70')} />
  }
  const { line } = cell
  return (
    <div
      data-slot="diff-cell"
      data-line={line.kind}
      className={cn('flex min-w-0 overflow-x-auto', LINE_BG[line.kind], side === 'new' && 'border-l border-border/70')}
    >
      <Gutter value={side === 'old' ? line.oldLine : line.newLine} onNote={noteTarget(path, line, side, notes)} />
      <Marker kind={line.kind} />
      <LineContent cell={cell} tokens={tokensFor(line)} wrap={wrap} />
    </div>
  )
}
