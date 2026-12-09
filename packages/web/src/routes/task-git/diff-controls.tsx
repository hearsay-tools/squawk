import { FileTextIcon, Rows2Icon, WrapTextIcon } from 'lucide-react'
import { ChevronDownIcon, Columns2Icon, GitBranchIcon, SlidersHorizontalIcon } from '@/components/design-icons'

import type { DiffMode } from '@/components/diff'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'

/**
 * The diff view's local controls, extracted from the Changes toolbar (R5 1.7) so the repo
 * view renders the SAME unified/split + wrap toggles and branch chip rather than a fork.
 * Layout preferences, not git actions — no policy involvement. `DiffViewToggles` is the desktop
 * set: the unified/split group and a labelled wrap switch, hidden below `md`. A phone gets one
 * `View` menu instead (`DiffViewMenu`, hearsay-tools/squawk#4378): wrap and the Markdown preview
 * as checkable items. Phones force unified, so the menu has no layout choice.
 */
export function DiffViewToggles({
  mode,
  wrap,
  onModeChange,
  onWrapChange,
  disabled = false,
}: {
  mode: DiffMode
  wrap: boolean
  onModeChange: (mode: DiffMode) => void
  onWrapChange: (wrap: boolean) => void
  /** True while the full-document Markdown preview is on: these toggles shape the diff only. */
  disabled?: boolean
}) {
  return (
    <span className="flex items-center gap-1.5 max-md:hidden">
      <span
        data-slot="diff-mode-toggle"
        role="group"
        aria-label="Diff layout"
        className="inline-flex items-center rounded-lg border border-border bg-card p-0.5"
      >
        <ModeButton current={mode} value="unified" onModeChange={onModeChange} disabled={disabled} />
        <ModeButton current={mode} value="split" onModeChange={onModeChange} disabled={disabled} />
      </span>
      <WrapToggle wrap={wrap} onWrapChange={onWrapChange} disabled={disabled} labelled className="gap-1.5 rounded-lg px-3 text-xs font-medium" />
    </span>
  )
}

/**
 * A phone's diff controls in one labelled `View` menu: wrap, and the Markdown preview when the
 * diff holds Markdown (`onPreviewChange` present). Hidden from `md` up, where the toggles show.
 */
export function DiffViewMenu({
  wrap,
  onWrapChange,
  preview = false,
  onPreviewChange,
  disabled = false,
}: {
  wrap: boolean
  onWrapChange: (wrap: boolean) => void
  preview?: boolean
  onPreviewChange?: ((preview: boolean) => void) | undefined
  /** True while the Markdown preview is on: wrap shapes the diff only. */
  disabled?: boolean
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" data-slot="diff-view-menu" className="gap-1.5 rounded-lg px-3 text-xs font-medium md:hidden">
          <SlidersHorizontalIcon size={16} aria-hidden="true" className="size-4" />
          View
          <ChevronDownIcon size={16} aria-hidden="true" className="size-3.5 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-slot="diff-view-menu-content">
        <DropdownMenuCheckboxItem
          data-slot="diff-view-wrap"
          className="min-h-tap"
          checked={wrap}
          disabled={disabled}
          onCheckedChange={(checked) => onWrapChange(checked === true)}
        >
          Wrap long lines
        </DropdownMenuCheckboxItem>
        {onPreviewChange ? (
          <DropdownMenuCheckboxItem
            data-slot="diff-view-preview"
            className="min-h-tap"
            checked={preview}
            onCheckedChange={(checked) => onPreviewChange(checked === true)}
          >
            Preview Markdown
          </DropdownMenuCheckboxItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const PREVIEW_ON_TITLE = 'Unavailable while Markdown preview is on'

/** The one pressed look every diff toggle shares, so the active layout button and an active
 *  Wrap beside it read as the same kind of state: a muted fill, accent text and an accent edge.
 *  Outline buttons draw the edge with their border; the layout group's borderless buttons draw
 *  it inside. */
export const DIFF_TOGGLE_PRESSED = 'bg-muted text-accent-text'
const PRESSED_OUTLINE = cn('border-accent-text/40', DIFF_TOGGLE_PRESSED)
const PRESSED_INSET = cn('inset-ring inset-ring-accent-text/40', DIFF_TOGGLE_PRESSED)

/** The hint beside the Markdown preview switch while it is on: it says why the layout and wrap
 *  toggles are disabled. Callers render it only while `preview` is true. */
export function MarkdownPreviewHint() {
  return (
    <span data-slot="markdown-preview-hint" role="status" className="text-xs text-muted-foreground max-sm:sr-only">
      Full-document preview — layout and wrap are off
    </span>
  )
}

/** The wrap switch on its own: the diff toolbars and the Files viewer header share one button.
 *  `labelled` adds the visible "Wrap" text the desktop diff toolbars show and takes the `default`
 *  size beside the toolbar's other 36px controls; the Files viewer header keeps the `icon-sm`
 *  square (Button sizes in components/ui/button.tsx). */
export function WrapToggle({ wrap, onWrapChange, className = 'rounded-lg', disabled = false, labelled = false }: {
  wrap: boolean
  onWrapChange: (wrap: boolean) => void
  className?: string
  disabled?: boolean
  labelled?: boolean
}) {
  return (
    <Button
      variant="outline"
      size={labelled ? 'default' : 'icon-sm'}
      data-slot="wrap-toggle"
      aria-pressed={wrap}
      aria-label="Wrap long lines"
      title={disabled ? PREVIEW_ON_TITLE : 'Wrap long lines'}
      disabled={disabled}
      className={cn(
        className,
        wrap ? PRESSED_OUTLINE : 'text-muted-foreground hover:text-foreground',
      )}
      onClick={() => onWrapChange(!wrap)}
    >
      <WrapTextIcon aria-hidden="true" />
      {labelled ? <span aria-hidden="true">Wrap</span> : null}
    </Button>
  )
}

/**
 * The Markdown preview switch (hearsay-tools/cezarion#1012): every previewable Markdown file in
 * the diff at once, and pressing it clears the per-file choices made in the cards. Like the
 * wrap switch it shows at every width: a rendered document reads better on a phone than
 * anywhere. Callers render it only when the diff holds a file `canPreviewMarkdown`
 * accepts, so the button never sits there doing nothing. It carries a document icon and, from
 * `sm` up, a visible "Preview MD" label, so it never reads as a twin of the per-file eye
 * `Preview` switch inside each Markdown card below it.
 */
export function MarkdownPreviewToggle({
  preview,
  onPreviewChange,
}: {
  preview: boolean
  onPreviewChange: (preview: boolean) => void
}) {
  const label = preview ? 'Show Markdown as a diff' : 'Preview Markdown'
  return (
    <Button
      variant="outline"
      size="default"
      data-slot="markdown-preview-toggle"
      aria-pressed={preview}
      aria-label="Preview Markdown"
      title={label}
      className={cn(
        'gap-1.5 rounded-lg px-0 text-xs font-medium sm:px-3',
        preview ? PRESSED_OUTLINE : 'text-muted-foreground hover:text-foreground',
      )}
      onClick={() => onPreviewChange(!preview)}
    >
      <FileTextIcon aria-hidden="true" className="size-4" />
      <span aria-hidden="true" className="max-sm:hidden">Preview MD</span>
    </Button>
  )
}

function ModeButton({
  current,
  value,
  onModeChange,
  disabled,
}: {
  current: DiffMode
  value: DiffMode
  onModeChange: (mode: DiffMode) => void
  disabled: boolean
}) {
  const active = current === value
  return (
    <button
      type="button"
      data-mode={value}
      aria-pressed={active}
      disabled={disabled}
      title={disabled ? PREVIEW_ON_TITLE : undefined}
      onClick={() => onModeChange(value)}
      className={cn(
        'inline-flex h-[30px] items-center gap-1.5 rounded-md px-3 text-xs font-medium capitalize transition-colors outline-hidden focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50',
        active ? PRESSED_INSET : 'text-muted-foreground pointer-hover:text-foreground',
      )}
    >
      {value === 'unified' ? (
        <Rows2Icon aria-hidden="true" className="size-4" />
      ) : (
        <Columns2Icon size={16} aria-hidden="true" className="size-4" />
      )}
      {value}
    </button>
  )
}

/** The mono branch chip both git toolbars lead with. */
export function BranchChip({ branch }: { branch: string }) {
  return (
    <span
      data-slot="branch-chip"
      className="flex min-w-0 items-center gap-1 rounded-sm border border-border bg-card px-1.5 py-px font-mono text-xs font-medium"
    >
      <GitBranchIcon size={16} aria-hidden="true" className="size-3 shrink-0" />
      <span className="truncate">{branch}</span>
    </span>
  )
}
