import type { TaskResult } from '@open-mercato/cezar-api-client'
import { TASK_RESULT_DIFF_MAX_CHARS } from '@open-mercato/cezar-api-client/contract/task-result'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useId, useMemo, useState } from 'react'

import { useHostScope } from '@/api/project-scope-context'
import { queryKeys, useRunDiff, useRunResult } from '@/api/queries'
import { hostScopedKey } from '@/api/query-keys'
import { isWorktreeRemovedResult, StoredDiffBanner } from '@/components/stored-diff-banner'
import { Button } from '@/components/ui/button'
import { Disclosure, DisclosureContent, DisclosureTrigger } from '@/components/ui/disclosure'
import { highlight, highlightSync, type SynToken } from '@/lib/highlighter'
import { diffTotals, parseUnifiedDiff, type DiffFile } from '@/lib/unified-diff'
import { cn } from '@/lib/utils'

/**
 * A run's worktree diff (`GET /api/runs/:id/diff`) as collapsible per-file sections — shared by
 * the review gate (R3 2.2), extracted from review-panel
 * so "the same diff rendering" is one component rather than a convention.
 *
 * Rendering is the honest R3 interim: unified text parsed by `parseUnifiedDiff`, lines
 * highlighted through the ONE Shiki singleton (`diff` grammar) with add/del backgrounds from
 * the `--diff-*` tokens. R5's Changes tab (word-level/split view, @pierre/diffs) replaces
 * `DiffFileBody` — that component is the named boundary, exactly like `InlineDiffPreview`.
 */

/** Sections beyond this many start hidden behind "Show N more files". */
const FILE_CAP = 20
/** Per-file line cap — a generated lockfile must not wedge the page. */
const DIFF_CLAMP_LINES = 300

/** Matches the server's plain-text missing-worktree reply from `GET /runs/:id/diff`. */
function isMissingWorktreeDiffText(text: string | undefined): boolean {
  return Boolean(text && text.trim().startsWith('(no worktree'))
}

interface StoredBannerMeta {
  observedAt: string
  headSha?: string | undefined
  truncated: boolean
  worktreeRemoved: boolean
}

interface StoredDiffData {
  patch: string
  banner: StoredBannerMeta
}

function readStoredDiff(result: TaskResult | undefined): StoredDiffData | null {
  if (!result || result.diff.state !== 'available' || result.diff.patch === undefined) {
    return null
  }
  return {
    patch: result.diff.patch,
    banner: {
      observedAt: result.observedAt,
      headSha: result.head.sha,
      truncated: result.diff.truncated || Boolean(result.diff.patchTruncated),
      worktreeRemoved: isWorktreeRemovedResult(result),
    },
  }
}

function useRunDiffSource(
  runId: string,
  projectId?: string | undefined,
  resultVersion?: string | number | undefined,
) {
  const diff = useRunDiff(runId, projectId)
  const liveFiles = useMemo(() => parseUnifiedDiff(diff.data ?? ''), [diff.data])
  const needsStoredFallback =
    diff.isError || (diff.isSuccess && liveFiles.length === 0 && isMissingWorktreeDiffText(diff.data))
  const storedResult = useRunResult(runId, {
    includeDiff: true,
    projectId,
    enabled: needsStoredFallback,
    version: resultVersion,
  })
  const stored = needsStoredFallback ? readStoredDiff(storedResult.data) : null
  const storedFiles = useMemo(() => (stored ? parseUnifiedDiff(stored.patch) : []), [stored])

  return {
    pending: diff.isPending || (needsStoredFallback && storedResult.isPending),
    error: !stored && diff.isError ? diff.error : null,
    files: stored ? storedFiles : liveFiles,
    storedBanner: stored ? stored.banner : null,
    emptyText: stored
      ? 'No changes recorded in stored snapshot'
      : (diff.data?.trim() || '(no changes)'),
  }
}

export function RunDiff({
  runId,
  projectId,
  resultVersion,
}: {
  runId: string
  projectId?: string | undefined
  resultVersion?: string | number | undefined
}) {
  const queryClient = useQueryClient()
  const hostId = useHostScope()
  // Legacy parity (web/app.js: the review panel "(re)loads the diff on each entry"): both
  // consumers mount this exactly when the reader enters the surface — marking the cached diff
  // stale here refetches it on every re-entry, never showing a pre-send-back diff after the
  // agent worked again.
  useEffect(() => {
    const key = projectId ? [projectId, 'runs', 'diff', runId] as const : queryKeys.runs.diff(runId)
    void queryClient.invalidateQueries({ queryKey: hostScopedKey(hostId, key) })
    void queryClient.invalidateQueries({
      queryKey: hostScopedKey(hostId, queryKeys.runs.result(runId, true, TASK_RESULT_DIFF_MAX_CHARS, projectId, resultVersion)),
    })
  }, [hostId, projectId, queryClient, resultVersion, runId])

  const source = useRunDiffSource(runId, projectId, resultVersion)
  const [showAllFiles, setShowAllFiles] = useState(false)

  if (source.pending) {
    return <p className="px-1 text-xs text-soft-foreground">Loading diff…</p>
  }
  if (source.error) {
    return <p className="px-1 text-xs text-danger">{source.error.message}</p>
  }

  const banner = source.storedBanner ? <StoredDiffBanner {...source.storedBanner} variant="card" /> : null
  if (source.files.length === 0) {
    if (!banner) {
      return (
        <p data-slot="run-diff-empty" className="px-1 font-mono text-xs text-soft-foreground">
          {source.emptyText}
        </p>
      )
    }
    return (
      <div data-slot="run-diff" className="flex min-w-0 flex-col gap-2">
        {banner}
        <p data-slot="run-diff-empty" className="px-1 font-mono text-xs text-soft-foreground">
          {source.emptyText}
        </p>
      </div>
    )
  }

  const totals = diffTotals(source.files)
  const shown = showAllFiles ? source.files : source.files.slice(0, FILE_CAP)
  return (
    <div data-slot="run-diff" className="flex min-w-0 flex-col gap-2">
      {banner}
      <p className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
        <span>
          {totals.files} {totals.files === 1 ? 'file' : 'files'} changed
        </span>
        <span className="font-mono font-semibold tabular-nums">
          <span className="text-semantic-green">+{totals.additions}</span>{' '}
          <span className="text-semantic-red">−{totals.deletions}</span>
        </span>
      </p>
      {shown.map((file) => (
        <DiffFileSection key={`${file.oldPath ?? ''}→${file.path}`} file={file} />
      ))}
      {source.files.length > shown.length ? (
        <Button variant="ghost" size="sm" className="self-start" onClick={() => setShowAllFiles(true)}>
          Show {source.files.length - shown.length} more files
        </Button>
      ) : null}
    </div>
  )
}

const statusBadge: Partial<Record<DiffFile['status'], string>> = {
  added: 'added',
  deleted: 'deleted',
  renamed: 'renamed',
}

/** One file of the diff as a collapsible card: path (with rename lineage), ± counts, body. */
function DiffFileSection({ file }: { file: DiffFile }) {
  const [open, setOpen] = useState(true)
  const badge = statusBadge[file.status]
  const fullPath = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path
  return (
    <Disclosure
      open={open}
      onOpenChange={setOpen}
      data-slot="diff-file"
      className="min-w-0 overflow-hidden rounded-md border border-card-edge bg-card shadow-card"
    >
      {/* Top-aligned, so a wrapped path keeps the chevron on its first line; 1px centres it there. */}
      <DisclosureTrigger className="w-full items-start px-3 py-2 hover:bg-muted/50 [&>[data-slot=disclosure-chevron]]:mbs-[1px]">
        <span data-slot="diff-file-path" title={fullPath} className="min-w-0 wrap-anywhere font-mono text-xs font-medium">
          {file.oldPath ? (
            <>
              <span className="text-soft-foreground">{file.oldPath} → </span>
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
        {file.binary ? (
          <span className="shrink-0 rounded-sm bg-muted px-1.5 py-px text-[12px] font-medium text-muted-foreground">
            binary
          </span>
        ) : null}
        <span className="ml-auto shrink-0 font-mono text-xs font-semibold tabular-nums">
          <span className="text-semantic-green">+{file.additions}</span>{' '}
          <span className="text-semantic-red">−{file.deletions}</span>
        </span>
      </DisclosureTrigger>
      <DisclosureContent>
        <div className="border-t border-border/50">
          {file.binary ? (
            <p className="px-4 py-2.5 text-xs text-soft-foreground">Binary file — no text diff.</p>
          ) : file.lines.length === 0 ? (
            <p className="px-4 py-2.5 text-xs text-soft-foreground">No content changes (metadata only).</p>
          ) : (
            <DiffFileBody lines={file.lines} />
          )}
        </div>
      </DisclosureContent>
    </Disclosure>
  )
}

/**
 * NAMED BOUNDARY for R5 (like `InlineDiffPreview`): @pierre/diffs' word-level `<Diff>`
 * replaces this body without touching the section chrome. Until then: the hunk lines through
 * the Shiki singleton's `diff` grammar, backgrounds from the `--diff-*` tokens, clamped with
 * an explicit "Show all" for huge files.
 */
function DiffFileBody({ lines }: { lines: string[] }) {
  const [expanded, setExpanded] = useState(false)
  const bodyId = useId()
  const shown = expanded ? lines : lines.slice(0, DIFF_CLAMP_LINES)
  const text = shown.join('\n')

  // Sync when the grammar is already resident (every file after the first), async once.
  const [loaded, setLoaded] = useState<{ text: string; tokens: SynToken[][] } | null>(null)
  useEffect(() => {
    let cancelled = false
    void highlight(text, 'diff').then((result) => {
      if (!cancelled) setLoaded({ text, tokens: result.tokens })
    })
    return () => {
      cancelled = true
    }
  }, [text])
  const tokens = loaded?.text === text ? loaded.tokens : (highlightSync(text, 'diff')?.tokens ?? null)

  return (
    <>
      <pre
        id={bodyId}
        data-slot="diff-file-body"
        className="overflow-x-auto py-2 font-mono text-xs leading-[1.7] whitespace-pre"
      >
        {shown.map((line, index) => (
          <span
            key={index}
            data-line={line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : undefined}
            className={cn(
              'block px-4',
              line.startsWith('+') && 'bg-diff-add',
              line.startsWith('-') && 'bg-diff-del',
              line.startsWith('@@') && 'text-soft-foreground',
            )}
          >
            {tokens?.[index] !== undefined
              ? tokens[index].map((token, i) => (
                  <span key={i} style={token.color !== undefined ? { color: token.color } : undefined}>
                    {token.content}
                  </span>
                ))
              : line}
            {/* An empty context line must still occupy its row. */}
            {line === '' ? ' ' : ''}
          </span>
        ))}
      </pre>
      {lines.length > DIFF_CLAMP_LINES ? (
        <button
          type="button"
          data-slot="diff-file-toggle"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={() => setExpanded((value) => !value)}
          className="block w-full border-t border-border/50 px-4 py-1.5 text-left text-xs font-medium text-soft-foreground hover:text-foreground"
        >
          {expanded ? 'Show less' : `Show all ${lines.length} lines`}
        </button>
      ) : null}
    </>
  )
}
