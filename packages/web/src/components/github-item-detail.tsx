import { useQueryClient } from '@tanstack/react-query'
import { ChevronLeftIcon, ExternalLinkIcon, MessageSquareIcon } from 'lucide-react'
import { ArrowLeftIcon, ChevronRightIcon } from '@/components/design-icons'
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'

import { Link } from '@/lib/project-router'

import { getGithubPrChanges } from '@/api/client'
import { queryKeys, useGithubComments, useGithubPrChanges } from '@/api/queries'
import type {
  GithubComment,
  GithubItem,
  GithubTimelineEvent,
  GithubTimelineEventKind,
} from '@open-mercato/cezar-api-client'
import { RelativeTime, Sha } from '@/components/data-primitives'
import { Diff, type DiffFileChange } from '@/components/diff'
import { ChangeCounts } from '@/components/diff/change-counts'
import { GithubMergeBox } from '@/components/github-merge-box'
import { OptionSelect } from '@/components/option-select'
import { TabLink } from '@/components/tab-link'
import { Button } from '@/components/ui/button'
import { DisclosureButton } from '@/components/ui/disclosure'
import { Skeleton } from '@/components/ui/skeleton'
import { toast } from '@/components/ui/toaster'
import { cn, isHttpUrl } from '@/lib/utils'

import { MetaLine } from '@/components/meta-line'
import { Markdown } from '@/routes/task-thread/markdown'
import { labelChipStyle } from '@/routes/github/github-filter'
import { githubFilterPath, type GithubFilter } from '@/routes/github/github-sidebar-model'

/**
 * The label pill: the one way the cockpit draws a GitHub label. It is tinted with the label's
 * GitHub colour (neutral when unknown) and reads the same in a folded list row, the opened row and
 * the detail page. A label event in the thread shares its tint (`labelChipStyle`). Only a menu
 * option draws a label as a colour dot beside its name (`labelDotStyle`).
 */
export function LabelChip({ label, color, className }: { label: string; color: string | undefined; className?: string | undefined }) {
  return (
    <span
      data-slot="gh-label"
      data-label={label}
      title={label}
      style={labelChipStyle(color)}
      className={cn('rounded-full border px-1.5 py-px text-[12px] font-medium', className)}
    >
      {label}
    </span>
  )
}

function itemKindWord(kind: GithubItem['kind']): 'pull request' | 'issue' {
  return kind === 'pr' ? 'pull request' : 'issue'
}

function itemHasDiffStat(kind: GithubItem['kind'], additions: number | undefined, deletions: number | undefined): boolean {
  return kind === 'pr' && Boolean(additions || deletions)
}

/** The sticky Back line's height: a heading is out of view once it is under the line. */
const BACK_ROW_HEIGHT = 56

/**
 * The detail page's way back to its list; `null` renders nothing. The page's own actions (the
 * hand-off or its task, Refresh) share its line at the right end, so the page has no empty band
 * above the pane (hearsay-tools/squawk#4915).
 *
 * With `sticky`, from `md` up the line stays at the top of the pane while the page scrolls, so
 * Back and the actions are always in reach; `title` then names the item whose heading has
 * scrolled out of view. A phone inside the shell has no line: its top bar carries the same
 * controls (`GithubItemBar`).
 */
export function GithubItemBackLink({ backLink, actions, sticky = false, title }: {
  backLink: { to: string } | null
  actions?: ReactNode
  sticky?: boolean
  /** The item behind a heading that left the view; absent while the heading shows. */
  title?: { number: number; text: string } | undefined
}) {
  if (!backLink) return null
  const link = (
    <Link
      to={backLink.to}
      data-slot="gh-back"
      className={cn('inline-flex min-h-tap shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground', !actions && 'mb-3')}
    >
      <ArrowLeftIcon size={16} aria-hidden="true" className="size-3.5" />
      Back to the list
    </Link>
  )
  if (!actions) return link
  return (
    <div
      data-slot="gh-back-row"
      data-stuck={title ? '' : undefined}
      className={cn(
        'mb-3 flex flex-wrap items-center justify-between gap-2',
        // The line spans the pane, over its 24px inset, so nothing shows beside or above it.
        sticky && 'md:sticky md:top-0 md:z-10 md:-mx-6 md:-mt-6 md:flex-nowrap md:rounded-t-lg md:border-b md:border-transparent md:bg-card md:px-6 md:py-2 md:data-[stuck]:border-border',
      )}
    >
      {link}
      {title ? (
        <span data-slot="gh-back-title" className="hidden min-w-0 flex-1 items-center gap-2.5 text-[13px] md:flex">
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border" />
          <span className="shrink-0 font-medium text-muted-foreground tabular-nums">#{title.number}</span>
          <span className="truncate font-semibold text-foreground">{title.text}</span>
        </span>
      ) : null}
      {actions}
    </div>
  )
}

/** True once the element has scrolled out under the top of the shell's scroller. */
function useScrolledAbove(ref: RefObject<HTMLElement | null>, enabled: boolean): boolean {
  const [above, setAbove] = useState(false)
  useEffect(() => {
    const element = ref.current
    if (!enabled || !element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry) setAbove(!entry.isIntersecting && entry.boundingClientRect.bottom <= (entry.rootBounds?.top ?? 0))
      },
      { root: element.closest('main'), rootMargin: `-${BACK_ROW_HEIGHT}px 0px 0px 0px` },
    )
    observer.observe(element)
    return () => {
      observer.disconnect()
      setAbove(false)
    }
  }, [ref, enabled])
  return above
}

/** Compact single-box styling for Streamdown code fences inside GitHub bodies and comments:
 *  removes the nested double border, collapses empty language headers, and floats the copy
 *  action in the top-right corner so single-line fences have no blank vertical band above them. */
const GH_MARKDOWN_CLASS = cn(
  'max-w-[var(--measure)] text-sm',
  '[&_[data-streamdown="code-block"]]:relative [&_[data-streamdown="code-block"]]:my-2.5 [&_[data-streamdown="code-block"]]:gap-0 [&_[data-streamdown="code-block"]]:overflow-hidden [&_[data-streamdown="code-block"]]:rounded-lg [&_[data-streamdown="code-block"]]:border [&_[data-streamdown="code-block"]]:border-border [&_[data-streamdown="code-block"]]:bg-background [&_[data-streamdown="code-block"]]:p-0 [&_[data-streamdown="code-block"]]:![content-visibility:visible] [&_[data-streamdown="code-block"]]:![contain-intrinsic-size:auto]',
  '[&_[data-streamdown="code-block-header"]]:h-7 [&_[data-streamdown="code-block-header"]]:border-b [&_[data-streamdown="code-block-header"]]:border-border [&_[data-streamdown="code-block-header"]]:bg-muted/40 [&_[data-streamdown="code-block-header"]]:px-3 [&_[data-streamdown="code-block-header"]]:text-xs',
  '[&_[data-streamdown="code-block-header"][data-language=""]]:hidden [&_[data-streamdown="code-block-header"]:not([data-language])]:hidden [&_[data-streamdown="code-block-header"]:has(>span:empty)]:hidden',
  '[&_[data-streamdown="code-block"]>*:has([data-streamdown="code-block-actions"])]:absolute [&_[data-streamdown="code-block"]>*:has([data-streamdown="code-block-actions"])]:top-1 [&_[data-streamdown="code-block"]>*:has([data-streamdown="code-block-actions"])]:right-1.5 [&_[data-streamdown="code-block"]>*:has([data-streamdown="code-block-actions"])]:mt-0 [&_[data-streamdown="code-block"]>*:has([data-streamdown="code-block-actions"])]:h-auto',
  '[&_[data-streamdown="code-block-actions"]]:border-0 [&_[data-streamdown="code-block-actions"]]:bg-transparent [&_[data-streamdown="code-block-actions"]]:p-0 [&_[data-streamdown="code-block-actions"]]:backdrop-blur-none',
  // Streamdown's own failed-image line (private attachments need a GitHub session): a calm box
  // that says where the picture can still be seen, instead of a bare italic "Image not available".
  '[&_[data-streamdown="image-fallback"]]:inline-flex [&_[data-streamdown="image-fallback"]]:rounded-md [&_[data-streamdown="image-fallback"]]:border [&_[data-streamdown="image-fallback"]]:border-dashed [&_[data-streamdown="image-fallback"]]:border-border [&_[data-streamdown="image-fallback"]]:bg-muted/40 [&_[data-streamdown="image-fallback"]]:px-3 [&_[data-streamdown="image-fallback"]]:py-2 [&_[data-streamdown="image-fallback"]]:not-italic [&_[data-streamdown="image-fallback"]]:after:content-["_—_open_on_GitHub_to_view"]',
  '[&_[data-streamdown="code-block-body"]]:rounded-none [&_[data-streamdown="code-block-body"]]:border-0 [&_[data-streamdown="code-block-body"]]:bg-transparent [&_[data-streamdown="code-block-body"]]:px-3.5 [&_[data-streamdown="code-block-body"]]:py-2.5 [&_[data-streamdown="code-block-body"]]:pr-10',
)

/** The full local date and time behind a compact age. */
function fullDateTime(iso: string): string {
  const time = Date.parse(iso)
  return Number.isFinite(time) ? new Date(time).toLocaleString() : iso
}

function GithubItemMeta({
  item,
  kindWord,
  commentCount,
  hasDiffStat,
  additions,
  deletions,
}: {
  item: GithubItem
  kindWord: string
  commentCount: number | undefined
  hasDiffStat: boolean
  additions: number | undefined
  deletions: number | undefined
}) {
  return (
    // One metadata voice with the list rows: sans at text-xs; only SHAs and code stay mono. The
    // facts wrap on a phone, so the dots come from MetaLine, which never strands one at a line end.
    <MetaLine data-slot="gh-meta" className="text-xs text-muted-foreground">
      <span className="tabular-nums">#{item.number}</span>
      <span>{kindWord}</span>
      <span>opened by {item.author}</span>
      <RelativeTime iso={item.createdAt} title={fullDateTime(item.createdAt)} />
      {commentCount ? <CommentCount count={commentCount} /> : null}
      {hasDiffStat ? <span data-slot="gh-diffstat"><ChangeCounts adds={additions ?? 0} dels={deletions ?? 0} /></span> : null}
      {/* href protocol guard (#431): link only for http(s) URLs. */}
      {isHttpUrl(item.url) ? (
        <a
          href={item.url}
          target="_blank"
          rel="noopener noreferrer"
          data-slot="gh-open-link"
          className="inline-flex items-center gap-0.5 text-muted-foreground hover:text-foreground hover:underline"
        >
          open on GitHub
          <ExternalLinkIcon aria-hidden="true" className="size-2.5" />
        </a>
      ) : (
        <span data-slot="gh-open-link" className="text-muted-foreground">
          open on GitHub
        </span>
      )}
    </MetaLine>
  )
}

/** The PR tabs' state. `replace` swaps the history entry on a pushed phone screen, so its Back
 *  returns to the list instead of stepping through the tabs. */
export type GithubItemSubNavState = { filter: GithubFilter | null; narrows: string; changes: boolean; replace?: boolean | undefined }

function GithubItemSubNav({
  item,
  subNav,
  changes,
}: {
  item: GithubItem
  subNav: GithubItemSubNavState | null
  changes: boolean
}) {
  if (item.kind !== 'pr') return null
  if (subNav) {
    return (
      <nav aria-label="Pull request detail" className="mt-4 flex border-b border-border">
        <TabLink to={githubFilterPath('prs', subNav.filter, item.number, '', subNav.narrows)} active={!changes} replace={subNav.replace}>Conversation</TabLink>
        <TabLink to={githubFilterPath('prs', subNav.filter, item.number, '/changes', subNav.narrows)} active={changes} replace={subNav.replace}>Changes</TabLink>
      </nav>
    )
  }
  return (
    <Link
      to={githubFilterPath('prs', null, item.number, '/changes')}
      data-slot="gh-files-changed"
      className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground hover:underline"
    >
      Files changed
    </Link>
  )
}

function GithubItemLabels({
  item,
  colors,
  checks,
}: {
  item: GithubItem
  colors: Record<string, string>
  checks: GithubItem['checks']
}) {
  if (!(item.labels.length > 0 || checks)) return null
  return (
    <div className="mt-3 flex flex-wrap items-center gap-1.5">
      {item.labels.map((label) => (
        <LabelChip key={label} label={label} color={colors[label]} />
      ))}
      {checks ? <ChecksBadge checks={checks} url={item.url} /> : null}
    </div>
  )
}

function GithubItemConversation({
  item,
  colors,
  body,
}: {
  item: GithubItem
  colors: Record<string, string>
  body: string | undefined
}) {
  return (
    <>
      <div data-slot="gh-body" className={cn('mt-5', GH_MARKDOWN_CLASS)}>
        {body ? (
          <Markdown>{body}</Markdown>
        ) : (
          <p className="text-muted-foreground">(no description)</p>
        )}
      </div>
      <GithubThread item={item} colors={colors} />
    </>
  )
}

/**
 * One issue or PR in full — description, labels, checks, thread, merge box — shared by the GitHub
 * view and the task page's item tabs (#692). The GitHub view passes its list as `backLink` and its
 * Conversation/Changes state as `subNav`; a task tab passes `null` for both, so it always shows the
 * conversation and links a PR's diff out to the GitHub view instead.
 */
export function GithubItemDetail({
  item,
  heading: Heading = 'h2',
  colors,
  checks,
  comments,
  backLink,
  subNav,
  onRunAgent,
  afterHeading,
  headerAction,
  pageActions,
  flushOnPhone = false,
  children,
}: {
  item: GithubItem
  colors: Record<string, string>
  /** Standalone pages own H1; task tabs use H2 beneath the task title. */
  heading?: 'h1' | 'h2'
  /** Resolved checks glyph — the lazily-hydrated value overrides the list's `null` (#664). */
  checks?: GithubItem['checks']
  /** Resolved comment count — the hydrated value overrides a deferred list row's placeholder
   *  `0` (hearsay-tools/cezarion#1183). */
  comments?: number | undefined
  /** The "Back to the list" target; `null` renders no back link. */
  backLink: { to: string } | null
  /** The PR Conversation/Changes tabs, keeping the list's `?filter=`; `null` renders a
   *  "Files changed" link to the GitHub view instead and always shows the conversation. */
  subNav: GithubItemSubNavState | null
  /** The merge box's "Run agent on this PR" on a conflicting PR; absent renders no button, so a
   *  surface with no agent panel never offers an inert control. */
  onRunAgent?: (() => void) | undefined
  /** Optional context beneath the heading, supplied by the owning surface. */
  afterHeading?: ReactNode
  /** The primary action. With a back link it sits on the Back to the list line, which stays in
   *  view; without one, at the right end of the pane's first line (the PR title, the issue's
   *  `#142 · issue …` line). */
  headerAction?: ReactNode
  /** The owning page's actions, on the Back to the list line after the primary action; drawn
   *  only with a back link. */
  pageActions?: ReactNode
  /** The pane sits straight on the page below `md`, so the page gutter is its only inset. */
  flushOnPhone?: boolean
  children?: ReactNode
}) {
  const changes = subNav?.changes ?? false
  const kindWord = itemKindWord(item.kind)
  // The detail tier (hearsay-tools/cezarion#1183): the thread request also carries the item's own
  // body and diffstat, so the pane no longer depends on the list row having shipped them. The same
  // query `GithubThread` reads; on the Changes tab it serves only what is already cached.
  const detail = useGithubComments(item.kind, item.number, !changes).data?.detail
  const body = detail?.body ?? item.body
  const additions = detail?.additions ?? item.additions
  const deletions = detail?.deletions ?? item.deletions
  const hasDiffStat = itemHasDiffStat(item.kind, additions, deletions)
  const commentCount = comments ?? item.comments
  const meta = (
    <GithubItemMeta
      item={item}
      kindWord={kindWord}
      commentCount={commentCount}
      hasDiffStat={hasDiffStat}
      additions={additions}
      deletions={deletions}
    />
  )
  const headingRef = useRef<HTMLHeadingElement>(null)
  const rowActions = backLink && (headerAction || pageActions) ? (
    <div data-slot="gh-back-actions" className="flex shrink-0 items-center gap-2">{headerAction}{pageActions}</div>
  ) : undefined
  const headingGone = useScrolledAbove(headingRef, rowActions !== undefined)
  const inHeader = backLink ? undefined : headerAction
  return (
    <article data-slot="gh-detail-inner" className={cn('min-w-0 py-4 md:px-7 md:py-5', flushOnPhone ? 'max-md:px-0' : 'px-4')}>
      <GithubItemBackLink
        backLink={backLink}
        actions={rowActions}
        sticky
        title={headingGone ? { number: item.number, text: item.title } : undefined}
      />

      {/* Below md the card frame goes: a phone has no width for a second inset around the code
       *  and prose of a description. */}
      <div data-slot="gh-description-card" className={item.kind === 'pr' ? 'md:rounded-xl md:border md:border-border md:bg-card md:p-6' : undefined}>
      {item.kind === 'pr' ? (
        <>
          <GithubItemHeaderRow action={inHeader} className="mb-4">
            <Heading ref={headingRef} className="min-w-0 text-[22px] leading-snug font-semibold tracking-tight">#{item.number} {item.title}</Heading>
          </GithubItemHeaderRow>
          {meta}
        </>
      ) : (
        <GithubIssueHeader heading={<Heading ref={headingRef} className="text-[22px] leading-snug font-semibold tracking-tight max-md:order-first md:mt-2">{item.title}</Heading>} action={inHeader}>
          {meta}
        </GithubIssueHeader>
      )}

      {afterHeading}

      <GithubItemSubNav item={item} subNav={subNav} changes={changes} />

      <GithubItemLabels item={item} colors={colors} checks={checks} />

      {changes && item.kind === 'pr' ? <GithubPrChanges item={item} /> : (
        <GithubItemConversation item={item} colors={colors} body={body} />
      )}
      </div>
      {item.kind === 'pr' ? <GithubMergeBox number={item.number} onRunAgent={onRunAgent} /> : null}
      {children}
    </article>
  )
}

/**
 * An issue's facts line with its action, then its title. On a desktop the action ends the facts
 * line; below md the title leads, the facts follow and the action comes last, so a phone reads
 * what the issue is before the button that hands it on.
 */
function GithubIssueHeader({ heading, action, children }: { heading: ReactNode; action: ReactNode; children: ReactNode }) {
  return (
    <div data-slot="gh-issue-header" className="flex flex-col gap-2 md:block">
      <GithubItemHeaderRow action={action} className="max-md:contents">{children}</GithubItemHeaderRow>
      {heading}
    </div>
  )
}

/**
 * A header line with the pane's primary action at its right end; just the line without one. On a
 * phone the line takes the full width and the action wraps below it, so the facts do not squeeze
 * into a narrow column beside the button.
 */
function GithubItemHeaderRow({ action, className, children }: { action: ReactNode; className?: string | undefined; children: ReactNode }) {
  if (!action) return className ? <div className={className}>{children}</div> : <>{children}</>
  return (
    <div data-slot="gh-header-row" className={cn('flex flex-wrap items-center gap-x-3 gap-y-2', className)}>
      <div data-slot="gh-header-text" className="min-w-0 basis-full sm:basis-0 sm:flex-1">{children}</div>
      <div data-slot="gh-header-action" className="flex shrink-0 items-center gap-2">{action}</div>
    </div>
  )
}

function GithubPrChanges({ item }: { item: GithubItem }) {
  const queryClient = useQueryClient()
  const query = useGithubPrChanges(item.number)
  const [filter, setFilter] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const data = query.data
  const matching = (text: string) => data?.available
    ? data.files.filter((file) => file.path.toLowerCase().includes(text.toLowerCase()))
    : []
  const files = matching(filter)
  // Derived during render, so the first frame that shows the files already has one selected.
  const activePath = files.some((file) => file.path === selected) ? selected : (files[0]?.path ?? null)
  const current = files.findIndex((file) => file.path === activePath)
  const changeFilter = (text: string) => {
    setFilter(text)
    const next = matching(text)
    // Store the shown file, so a wider filter keeps it. An empty match list shows none and
    // keeps the reader's choice for when the filter widens again.
    const chosen = activePath ?? selected
    const keep = next.some((file) => file.path === chosen) ? chosen : (next[0]?.path ?? chosen)
    if (keep !== selected) setSelected(keep)
  }
  const refresh = async () => {
    const oldHead = data?.available ? data.headSha : null
    // Taken before the await: `queryKeys` reads the live project scope, and a refresh that lands
    // after the reader switched projects belongs to the project it was pressed in.
    const key = queryKeys.githubPrChanges(item.number)
    const next = await getGithubPrChanges(item.number, { refresh: true })
    queryClient.setQueryData(key, next)
    if (next.available && oldHead && oldHead !== next.headSha) {
      setSelected(next.files[0]?.path ?? null)
      toast('The reviewed revision changed.')
    }
  }
  if (query.isPending) return <p aria-live="polite" className="mt-6 text-sm text-muted-foreground">Loading changed files…</p>
  if (query.isError || !data) return <p className="mt-6 text-sm text-danger">Changed files could not be loaded.</p>
  if (!data.available) return <p className="mt-6 text-sm text-muted-foreground">{data.reason}</p>
  const diffFiles: DiffFileChange[] = files.map((file) => ({
    path: file.path,
    ...(file.previousPath ? { oldPath: file.previousPath } : {}),
    status: file.status === 'removed' ? 'deleted' : file.status === 'changed' ? 'modified' : file.status,
    adds: file.additions,
    dels: file.deletions,
    binary: file.patchUnavailableReason === 'binary',
    patch: file.patch ?? '',
  }))
  const fallback = isHttpUrl(item.url) ? `${item.url}/files` : null
  const active = files.find((file) => file.path === activePath)
  return (
    <section data-slot="gh-pr-changes" className="mt-5 min-w-0">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <strong>{data.files.length} changed files</strong>
        <ChangeCounts adds={data.additions} dels={data.deletions} />
        <Sha sha={data.headSha} variant="inline" prefix="head " className="text-muted-foreground" />
        <Button type="button" variant="outline" size="sm" className="ml-auto" onClick={() => void refresh()}>Refresh</Button>
      </div>
      {data.truncated ? <p role="status" className="mt-3 rounded-md border border-pending-strong/40 bg-pending/10 p-3 text-xs">{data.reason ?? 'This response is incomplete.'} {fallback ? <a href={fallback} target="_blank" rel="noopener noreferrer" className="underline">Open all files on GitHub</a> : null}</p> : null}
      <div className="mt-4 grid min-w-0 gap-4 lg:grid-cols-[240px_minmax(0,1fr)]">
        <aside className="min-w-0">
          <input aria-label="Filter changed files" value={filter} onChange={(e) => changeFilter(e.target.value)} placeholder="Filter files…" className="min-h-tap w-full rounded-md border border-input bg-background px-3 text-sm" />
          <OptionSelect aria-label="Select changed file" value={activePath ?? ''} onValueChange={setSelected}
            options={files.map((file) => ({ value: file.path, label: file.path }))}
            className="mt-2 w-full min-w-0 bg-background lg:hidden" contentClassName="max-w-[calc(100vw-2rem)]" />
          <ul className="mt-2 hidden max-h-[60vh] overflow-auto lg:block">
            {files.map((file) => <li key={file.path}><button type="button" onClick={() => setSelected(file.path)} className={cn('min-h-tap w-full truncate rounded px-2 text-left text-xs', activePath === file.path && 'bg-muted font-medium')} title={file.path}>{file.status} · {file.path} <ChangeCounts adds={file.additions} dels={file.deletions} /></button></li>)}
          </ul>
        </aside>
        <div className="min-w-0">
          <div className="mb-2 flex justify-end gap-1">
            <Button aria-label="Previous file" variant="outline" size="icon" disabled={current <= 0} onClick={() => setSelected(files[current - 1]?.path ?? null)}><ChevronLeftIcon /></Button>
            <Button aria-label="Next file" variant="outline" size="icon" disabled={current < 0 || current >= files.length - 1} onClick={() => setSelected(files[current + 1]?.path ?? null)}><ChevronRightIcon size={16} /></Button>
          </div>
          {files.length === 0 ? <p className="text-sm text-muted-foreground">No changed files match this filter.</p> : <>
            <Diff files={diffFiles.filter((file) => file.path === activePath)} wrap className="min-w-0" />
            {active && !active.patch ? <p className="rounded-b border border-border p-3 text-xs text-muted-foreground">Patch unavailable: {active.patchUnavailableReason ?? 'not-provided'}.</p> : null}
          </>}
        </div>
      </div>
    </section>
  )
}

/** The thread heading's counts: comments, then reviews when there are any, each named. */
export function threadCountLabel(comments: readonly { kind: 'comment' | 'review' }[]): string {
  const reviews = comments.filter((comment) => comment.kind === 'review').length
  const plain = comments.length - reviews
  const commentText = `${plain} comment${plain === 1 ? '' : 's'}`
  return reviews === 0 ? commentText : `${commentText} · ${reviews} review${reviews === 1 ? '' : 's'}`
}

/** The conversation thread (#499): comments (+ PR review summaries) rendered under the body, each
 *  body through the shared `Markdown` component so images and code fences render exactly as the
 *  issue body does. Lazy — only fetched while this detail view is mounted. Everything degrades:
 *  loading → skeleton, unreachable → one-line reason + "open on GitHub", empty → nothing (the
 *  count badge already said there were none). */
function GithubThread({ item, colors }: { item: GithubItem; colors: Record<string, string> }) {
  const thread = useGithubComments(item.kind, item.number)
  const data = thread.data

  // Interleave client-side (#525): the server returns comments and events as two independently
  // capped arrays and deliberately does NOT merge them — ordering is presentation, and a
  // server-side merge would either reshape the §2-protected response or force a combined cap.
  const entries = useMemo(() => {
    const merged: ThreadRow[] = [
      ...(data?.comments ?? []).map((comment) => ({ row: 'comment' as const, comment })),
      ...(data?.events ?? []).map((event) => ({ row: 'event' as const, event })),
    ]
    // Compare parsed instants, not the raw strings. Both streams are UTC, but at DIFFERENT
    // precisions: events go through `toISOString()` (always milliseconds, `…00.000Z`) while
    // comments keep GitHub's second-precision `…00Z`. A string compare puts `.` (46) before `Z`
    // (90), so an event would always sort above a comment made in the same second — not a
    // tie-break, a systematic bias. Array.prototype.sort is stable, so equal instants keep
    // insertion order (comments first, matching pre-#525 behavior).
    //
    // `normalizeReviews` emits `createdAt: ''` for a review with no `submitted_at` (a pending
    // one), and `Date.parse('')` is NaN. An NaN comparator result coerces to +0, which makes the
    // sort inconsistent rather than crashing — so those rows are pinned to the top explicitly
    // instead of landing wherever the engine happens to leave them.
    const key = (entry: ThreadRow): number => {
      const parsed = Date.parse(at(entry))
      return Number.isNaN(parsed) ? -Infinity : parsed
    }
    return merged.sort((a, b) => key(a) - key(b))
  }, [data?.comments, data?.events])

  if (thread.isPending) {
    return (
      <section data-slot="gh-thread-loading" className="mt-6 border-t border-border pt-5">
        <Skeleton className="mb-3 h-3 w-24" />
        <div className="flex flex-col gap-3">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      </section>
    )
  }

  if (!data || !data.available) {
    const reason = data?.reason ?? (thread.error instanceof Error ? thread.error.message : 'could not load comments')
    return (
      <section data-slot="gh-thread-error" className="mt-6 border-t border-border pt-5 text-xs text-muted-foreground">
        <span>Couldn’t load comments — {reason}. </span>
        <a
          href={item.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-0.5 text-muted-foreground hover:text-foreground hover:underline"
        >
          open on GitHub
          <ExternalLinkIcon aria-hidden="true" className="size-2.5" />
        </a>
      </section>
    )
  }

  // An empty thread renders nothing: the count badge already communicated "no discussion", and an
  // empty "Activity" section would be noise on the many quiet issues/PRs. Counts BOTH streams
  // (#525) — keyed on comments alone this would hide the whole feature on its motivating case, a
  // merged PR with commits, labels and a merge event but no conversation.
  if (entries.length === 0) return null

  return (
    <section data-slot="gh-thread" className="mt-6 border-t border-border pt-5">
      <h3
        data-slot="gh-thread-header"
        className="mb-4 text-xs font-semibold tracking-wide text-muted-foreground uppercase"
      >
        {/* "Activity", not "Comments": heading a twenty-row list `Comments · 2` would be
            incoherent once events render. The comment count counts comments only, as the row
            badge does; PR review summaries are named apart (hearsay-tools/squawk#4390). */}
        Activity · {threadCountLabel(data.comments)}
      </h3>
      <ul className="flex flex-col gap-5">
        {groupCommitRuns(entries).map((grouped) =>
          grouped.group === 'commits' ? (
            <CommitGroup key={grouped.commits[0]!.id} commits={grouped.commits} colors={colors} />
          ) : grouped.entry.row === 'comment' ? (
            <ThreadEntry
              key={`${grouped.entry.comment.kind}-${grouped.entry.comment.id}`}
              comment={grouped.entry.comment}
            />
          ) : (
            <EventRow key={grouped.entry.event.id} event={grouped.entry.event} colors={colors} />
          ),
        )}
      </ul>
      {data.truncated ? (
        <a
          href={item.url}
          target="_blank"
          rel="noopener noreferrer"
          data-slot="gh-thread-truncated"
          className="mt-4 inline-flex items-center gap-0.5 text-xs text-muted-foreground hover:text-foreground hover:underline"
        >
          thread truncated — open on GitHub
          <ExternalLinkIcon aria-hidden="true" className="size-2.5" />
        </a>
      ) : null}
    </section>
  )
}

/** One row in the interleaved thread (#525) — a conversation comment/review, or a timeline event.
 *  A discriminated union rather than a widened `GithubComment['kind']`, so each branch keeps its
 *  own narrowing. */
export type ThreadRow =
  | { row: 'comment'; comment: GithubComment }
  | { row: 'event'; event: GithubTimelineEvent }

/** Sort key for either row shape. */
const at = (entry: ThreadRow): string =>
  entry.row === 'comment' ? entry.comment.createdAt : entry.event.createdAt

/** A rendered row after commit-run grouping: either a single row, or a run of consecutive commits
 *  by one author that collapses behind an expander. */
export type GroupedRow =
  | { group: 'single'; entry: ThreadRow }
  | { group: 'commits'; commits: GithubTimelineEvent[] }

/**
 * Collapse runs of consecutive `committed` events by the same author (#525), the way github.com
 * does — otherwise a 40-commit PR buries the discussion.
 *
 * Entirely client-side and purely presentational: the wire stays a flat list where every commit
 * keeps its own message and CI glyph, so nothing is lost to a collapse and the heuristic can
 * change without a §2 conversation.
 *
 * A run ends at an author change or at any non-commit row. A run of one is not a group — a lone
 * commit should render as a plain row, not a "1 commit" expander. Exported for unit tests.
 */
export function groupCommitRuns(entries: ThreadRow[]): GroupedRow[] {
  const out: GroupedRow[] = []
  let run: GithubTimelineEvent[] = []

  const flush = () => {
    if (run.length === 0) return
    // A single commit is not a group.
    if (run.length === 1) out.push({ group: 'single', entry: { row: 'event', event: run[0]! } })
    else out.push({ group: 'commits', commits: run })
    run = []
  }

  for (const entry of entries) {
    const isCommit = entry.row === 'event' && entry.event.kind === 'committed'
    if (isCommit && entry.row === 'event') {
      const prev = run[run.length - 1]
      if (prev && prev.actor !== entry.event.actor) flush() // author change ends the run
      run.push(entry.event)
      continue
    }
    flush() // any non-commit row interrupts the run
    out.push({ group: 'single', entry })
  }
  flush()
  return out
}

/** A collapsed run of consecutive commits — `{actor} added {n} commits`, expanding to the
 *  individual rows, each of which keeps its own message and CI glyph. */
function CommitGroup({ commits, colors }: { commits: GithubTimelineEvent[]; colors: Record<string, string> }) {
  const [open, setOpen] = useState(false)
  const actor = commits[0]?.actor ?? '?'
  return (
    <>
      <li data-slot="gh-commit-group" data-open={String(open)} className="min-w-0">
        <DisclosureButton
          open={open}
          onClick={() => setOpen((value) => !value)}
          className="gap-1.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <span aria-hidden="true">{EVENT_GLYPH.committed}</span>
          <span className="font-sans font-medium text-foreground">{actor}</span>
          <span>added {commits.length} commits</span>
          {open ? null : <RelativeTime iso={commits[commits.length - 1]!.createdAt} className="shrink-0" />}
        </DisclosureButton>
      </li>
      {open ? commits.map((commit) => <EventRow key={commit.id} event={commit} colors={colors} />) : null}
    </>
  )
}

/** Per-kind glyph. Deliberately text glyphs rather than icon components: `EventRow` is a single
 *  muted line and an icon set would pull it visually level with the comment cards it sits
 *  between. */
const EVENT_GLYPH: Record<GithubTimelineEventKind, string> = {
  committed: '⚙',
  labeled: '◆',
  unlabeled: '◇',
  assigned: '◍',
  unassigned: '◌',
  merged: '⑃',
  closed: '⊘',
  reopened: '⊙',
  head_ref_force_pushed: '↻',
  'cross-referenced': '↗',
  renamed: '✎',
}

/**
 * One timeline event — deliberately NOT a `ThreadEntry`: single line, muted, no card, no avatar
 * block, so events read as connective tissue between comments rather than competing with them.
 * Mirrors github.com's density.
 */
function EventRow({ event, colors }: { event: GithubTimelineEvent; colors: Record<string, string> }) {
  return (
    <li
      data-slot="gh-event-row"
      data-kind={event.kind}
      className={cn(
        'flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground',
        event.kind === 'merged' && 'text-accent-foreground',
      )}
    >
      <span aria-hidden="true" className="shrink-0">
        {EVENT_GLYPH[event.kind]}
      </span>
      <span className="font-sans font-medium text-foreground">{event.actor}</span>
      <EventPhrase event={event} colors={colors} />
      <RelativeTime iso={event.createdAt} className="shrink-0" />
      {event.url ? (
        <a
          href={event.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`open ${event.kind} on GitHub`}
          className="ml-auto shrink-0 text-muted-foreground hover:text-foreground"
        >
          <ExternalLinkIcon aria-hidden="true" className="size-2.5" />
        </a>
      ) : null}
    </li>
  )
}

function CommittedPhrase({ event }: { event: GithubTimelineEvent }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="shrink-0">committed</span>
      {event.sha ? <Sha sha={event.sha} variant="inline" className="shrink-0 text-xs text-muted-foreground" /> : null}
      {event.message ? (
        <span className="truncate font-sans text-foreground">{event.message}</span>
      ) : null}
      <CommitChecks checks={event.checks} />
    </span>
  )
}

function LabeledPhrase({ event, colors }: { event: GithubTimelineEvent; colors: Record<string, string> }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="shrink-0">{event.kind === 'labeled' ? 'added the' : 'removed the'}</span>
      {event.label ? (
        <span
          data-slot="gh-event-label"
          style={labelChipStyle(event.label.color ?? colors[event.label.name])}
          className="max-w-[12rem] truncate rounded-full border px-1.5 py-px font-sans text-[12px]"
        >
          {event.label.name}
        </span>
      ) : null}
      <span className="shrink-0">label</span>
    </span>
  )
}

function AssignedPhrase({ event }: { event: GithubTimelineEvent }) {
  return (
    <span className="truncate">
      {event.kind === 'assigned' ? 'assigned' : 'unassigned'} {event.subject ?? 'someone'}
    </span>
  )
}

function CrossReferencedPhrase({ event }: { event: GithubTimelineEvent }) {
  return (
    <span className="truncate">
      referenced this in {event.refNumber ? `#${event.refNumber}` : 'another thread'}
      {event.refTitle ? ` ${event.refTitle}` : ''}
    </span>
  )
}

const EVENT_PHRASE: Record<GithubTimelineEventKind, (event: GithubTimelineEvent, colors: Record<string, string>) => ReactNode> = {
  committed: (event) => <CommittedPhrase event={event} />,
  labeled: (event, colors) => <LabeledPhrase event={event} colors={colors} />,
  unlabeled: (event, colors) => <LabeledPhrase event={event} colors={colors} />,
  assigned: (event) => <AssignedPhrase event={event} />,
  unassigned: (event) => <AssignedPhrase event={event} />,
  merged: () => <span>merged this</span>,
  closed: () => <span>closed this</span>,
  reopened: () => <span>reopened this</span>,
  head_ref_force_pushed: () => <span>force-pushed</span>,
  renamed: (event) => <span className="truncate">renamed this to {event.subject ?? '—'}</span>,
  'cross-referenced': (event) => <CrossReferencedPhrase event={event} />,
}

/** The kind-specific middle of an event row. Split out so `EventRow` stays a layout shell and
 *  each phrase can be asserted on its own in tests. */
function EventPhrase({ event, colors }: { event: GithubTimelineEvent; colors: Record<string, string> }) {
  return EVENT_PHRASE[event.kind]?.(event, colors) ?? null
}

/** The rolled-up CI glyph on a commit row (#525) — reuses `CHECKS_GLYPH`/`CHECKS_TONE`, the same
 *  source of truth as the list row's indicator and the detail pane's badge.
 *
 *  Renders nothing for BOTH `null` (the commit has no CI configured) and `undefined` (the rollup
 *  query failed or was skipped). The two are deliberately distinct values on the wire even though
 *  they look identical here — absence of a glyph should not have to mean "we know there is no CI". */
function CommitChecks({ checks }: { checks: GithubTimelineEvent['checks'] }) {
  if (!checks) return null
  return (
    <span
      data-slot="gh-commit-checks"
      data-checks={checks}
      aria-label={`checks ${checks}`}
      className={cn('shrink-0', CHECKS_TONE[checks])}
    >
      {CHECKS_GLYPH[checks]}
    </span>
  )
}

/** Review-state chip tones — the same success/danger/muted vocabulary the checks badge uses, so
 *  approved reads green and changes-requested reads red without a new color system. */
const REVIEW_CHIP: Record<NonNullable<GithubComment['reviewState']>, { label: string; tone: string }> = {
  approved: { label: 'Approved', tone: 'border-success/40 text-semantic-green' },
  changes_requested: { label: 'Changes requested', tone: 'border-danger/40 text-semantic-red' },
  commented: { label: 'Commented', tone: 'border-border text-muted-foreground' },
  dismissed: { label: 'Dismissed', tone: 'border-border text-muted-foreground' },
}

/** One thread entry: avatar (letter fallback), author, age, an optional review-state chip, and the
 *  body via the shared `Markdown` component (images/code fences render as in the issue body). */
function ThreadEntry({ comment }: { comment: GithubComment }) {
  const chip = comment.reviewState ? REVIEW_CHIP[comment.reviewState] : null
  return (
    <li data-slot="gh-thread-entry" data-kind={comment.kind} className="min-w-0">
      <div className="mb-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
        <Avatar url={comment.avatarUrl} login={comment.author} />
        <span className="font-sans font-medium text-foreground">{comment.author}</span>
        <RelativeTime iso={comment.createdAt} />
        {chip ? (
          <span
            data-slot="gh-review-chip"
            data-review-state={comment.reviewState}
            className={cn('rounded-full border px-1.5 py-px font-sans text-[12px] font-medium', chip.tone)}
          >
            {chip.label}
          </span>
        ) : null}
        <a
          href={comment.url}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="open comment on GitHub"
          className="ml-auto shrink-0 text-muted-foreground hover:text-foreground"
        >
          <ExternalLinkIcon aria-hidden="true" className="size-2.5" />
        </a>
      </div>
      <div data-slot="gh-thread-body" className={GH_MARKDOWN_CLASS}>
        {comment.body ? <Markdown>{comment.body}</Markdown> : <p className="text-muted-foreground">(no body)</p>}
      </div>
    </li>
  )
}

/** A 20 px comment avatar. Falls back to a letter block when no URL is known or the image fails to
 *  load (private-repo attachments, deleted avatars) — never a broken-image glyph. */
export function Avatar({ url, login }: { url?: string | undefined; login: string }) {
  const [failed, setFailed] = useState(false)
  if (url && !failed) {
    return (
      <img
        src={url}
        alt=""
        width={20}
        height={20}
        loading="lazy"
        onError={() => setFailed(true)}
        data-slot="gh-avatar"
        className="size-5 shrink-0 rounded-full"
      />
    )
  }
  return (
    <span
      data-slot="gh-avatar-fallback"
      aria-hidden="true"
      className="flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold text-muted-foreground uppercase"
    >
      {login.slice(0, 1) || '?'}
    </span>
  )
}

/** Glyph + tone shared by the list row's compact indicator and the detail pane's full badge
 *  (#400) — one source of truth so the two surfaces can't drift out of sync. */
type Checks = NonNullable<GithubItem['checks']>
const CHECKS_GLYPH: Record<Checks, string> = { passing: '✓', failing: '✗', pending: '○' }
const CHECKS_TONE: Record<Checks, string> = {
  passing: 'text-semantic-green',
  failing: 'text-semantic-red',
  pending: 'text-semantic-amber',
}
const CHECKS_LABEL: Record<Checks, string> = {
  passing: 'Checks passing',
  failing: 'Checks failing',
  pending: 'Checks pending',
}

/** The comment-count badge (#499): a muted speech-bubble glyph + count, shown on issue/PR rows
 *  and in the detail meta line. Renders nothing for a zero (or absent) count, so quiet items look
 *  exactly as they did before real counts arrived. Shared so the row and detail can't drift. */
export function CommentCount({ count }: { count: number | undefined }) {
  if (!count) return null
  return (
    <span
      data-slot="gh-comment-count"
      data-count={count}
      aria-label={`${count} comment${count === 1 ? '' : 's'}`}
      className="inline-flex shrink-0 items-center gap-0.5"
    >
      <MessageSquareIcon aria-hidden="true" className="size-3" />
      {count}
    </span>
  )
}

/** The checks badge — the legacy tab's three phrases, tinted by outcome. Links out
 *  to the PR's checks tab on GitHub (issue #415) when a URL is available. */
export function ChecksBadge({ checks, url }: { checks: Checks; url?: string | undefined }) {
  const className = cn('text-xs font-medium', CHECKS_TONE[checks], url && 'hover:underline')
  const label = `${CHECKS_GLYPH[checks]} ${CHECKS_LABEL[checks]}`

  if (!url) {
    return (
      <span data-slot="gh-checks" data-checks={checks} className={className}>
        {label}
      </span>
    )
  }

  return (
    <a
      href={`${url}/checks`}
      target="_blank"
      rel="noopener noreferrer"
      data-slot="gh-checks"
      data-checks={checks}
      className={className}
    >
      {label}
    </a>
  )
}

/** The PR row's compact checks indicator (#400) — same tones as `ChecksBadge`, just the glyph
 *  (the row is too narrow for the full phrase). Issues never have `checks`, so this only ever
 *  shows up on PR rows. */
export function ChecksGlyph({ checks }: { checks: Checks }) {
  return (
    <span
      data-slot="gh-row-checks"
      data-checks={checks}
      title={CHECKS_LABEL[checks]}
      aria-label={CHECKS_LABEL[checks]}
      className={cn('shrink-0 font-sans text-xs font-semibold', CHECKS_TONE[checks])}
    >
      {CHECKS_GLYPH[checks]}
    </span>
  )
}
