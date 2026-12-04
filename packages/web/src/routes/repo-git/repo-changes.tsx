import { FileDiffIcon, TriangleAlertIcon } from '@/components/design-icons'
import { useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'

import { ApiError } from '@/api/client'
import { getRepoFile } from '@/api/client'
import { useRepoChanges } from '@/api/queries'
import { CenteredState } from '@/components/centered-state'
import { CodeWorkbench } from '@/components/code-workbench/code-workbench'
import { DisclosureCount, MobileDisclosure } from '@/components/code-workbench/mobile-disclosure'
import { fileTextOf } from '@/components/diff/file-text'
import { canPreviewMarkdown, Diff, type DiffHandle, type DiffMode } from '@/components/diff'
import { useIsDesktop } from '@/lib/use-desktop'

import { ChangesTree } from '../task-git/changes-tree'
import { DiffViewMenu, DiffViewToggles, MarkdownPreviewHint, MarkdownPreviewToggle } from '../task-git/diff-controls'
import { buildFileTree } from '../task-git/file-tree'
import { AnimatedDiffStat } from '../task-git/git-toolbar'

/**
 * The repo view's Changes segment (R5 Step 1.7): the MAIN working tree's uncommitted diff
 * over `GET /api/repo/changes`, rendered by the exact components the task Changes tab uses —
 * `buildFileTree` + `ChangesTree` + the `<Diff>` facade — with the same unified/split + wrap
 * toggles. No git action bar here: committing on the main tree is the CLI's business; the
 * cockpit's commit/push flows belong to task worktrees (task-changes.tsx).
 *
 * Below `md` the same rule as the task tab applies: unified forced, wrap still switchable, and the
 * tree folds into a closed bar above the diff — the per-file sticky headers carry the names.
 */
export function RepoChangesSection() {
  const changes = useRepoChanges()
  const desktop = useIsDesktop()

  const [mode, setMode] = useState<DiffMode>('unified')
  const [wrap, setWrap] = useState(true)
  const [preview, setPreview] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  // Below md the tree folds into one bar, closed, so the diff starts high on a phone.
  const [mobileTreeOpen, setMobileTreeOpen] = useState(false)
  const diffRef = useRef<DiffHandle | null>(null)

  // A 409 is the server's answer ("not a git repository"), not an outage.
  const refused = changes.isError && changes.error instanceof ApiError && changes.error.status === 409

  const files = changes.data?.files ?? []
  const tree = useMemo(() => buildFileTree(files), [files])
  const hasMarkdown = useMemo(() => files.some(canPreviewMarkdown), [files])

  const effectiveMode: DiffMode = desktop ? mode : 'unified'

  // Through the facade's handle, not the DOM — see the task Changes tab's note.
  const selectFile = (path: string) => {
    // Fold first, so the scroll targets the layout the reader sees.
    flushSync(() => setMobileTreeOpen(false))
    setSelected(path)
    diffRef.current?.scrollToPath(path)
  }

  return (
    <section data-slot="repo-changes" className="flex min-h-0 flex-1 flex-col">
      {changes.isPending ? (
        <p data-slot="changes-loading" className="py-6 text-center text-xs text-muted-foreground">
          Loading changes…
        </p>
      ) : changes.isError ? (
        <CenteredState
          icon={refused ? <FileDiffIcon size={16} /> : <TriangleAlertIcon size={16} />}
          tone={refused ? 'neutral' : 'danger'}
          heading="h2"
          title={refused ? 'No changes to show' : 'Could not load the changes'}
          subtitle={changes.error.message}
        />
      ) : files.length === 0 ? (
        <CenteredState
          icon={<FileDiffIcon size={16} />}
          tone="neutral"
          heading="h2"
          title="Working tree clean"
          subtitle="No uncommitted changes in the main working tree. Edits show up here as they happen."
        />
      ) : (
        <>
          {/* Full width above both columns, like the task Changes toolbar: the Changed files card
              and the first diff card then start on one baseline. */}
          <div data-slot="repo-changes-toolbar" className="flex flex-wrap items-center gap-x-3 gap-y-2 pb-4 [&_button:not([data-button-size])]:min-h-tap">
            {changes.data ? <AnimatedDiffStat stat={changes.data.stat} /> : null}
            <span className="ml-auto flex items-center gap-2">
              {hasMarkdown && preview ? <MarkdownPreviewHint /> : null}
              {/* Same rule as the task toolbar: the toggles from md up, one View menu below. */}
              {hasMarkdown ? <span className="max-md:hidden"><MarkdownPreviewToggle preview={preview} onPreviewChange={setPreview} /></span> : null}
              <DiffViewToggles mode={mode} wrap={wrap} onModeChange={setMode} onWrapChange={setWrap} disabled={hasMarkdown && preview} />
              <DiffViewMenu wrap={wrap} onWrapChange={setWrap} preview={preview} onPreviewChange={hasMarkdown ? setPreview : undefined} disabled={hasMarkdown && preview} />
            </span>
          </div>
          {/* Same deal as the task Changes tab: sticky AND its own scroller, so a long file list
              never has to drag the diff to the bottom to show its last row. */}
          <CodeWorkbench
            className="gap-5 [--diff-sticky-top:0px] md:gap-0"
            treeSlot="changes-tree-pane"
            treeClassName="overflow-y-auto overscroll-contain rounded-xl border border-border bg-card md:sticky md:p-3.5 md:top-4 md:max-h-[calc(100dvh_-_64px_-_2rem)]"
            tree={
              <MobileDisclosure
                slot="changes-tree-toggle"
                open={mobileTreeOpen}
                onOpenChange={setMobileTreeOpen}
                title={<>Changed files <DisclosureCount count={files.length} /></>}
                detail={selected}
              >
                <h2 data-slot="changes-tree-heading" className="mb-3 hidden border-b border-border pb-3 text-xs font-semibold md:block">Changed files</h2>
                <ChangesTree root={tree} selected={selected} onSelect={selectFile} />
              </MobileDisclosure>
            }
          >
            <Diff
              files={files}
              viewRef={diffRef}
              mode={effectiveMode}
              wrap={wrap}
              // The main checkout's file text expands the unchanged-line gaps and fills the Markdown
              // preview. No raw route serves its images, so `imageSrc` stays unwired.
              preview={preview}
              loadFileText={(path) => fileTextOf(() => getRepoFile(path))}
              // The toolbar above shows the animated total; the diff does not repeat it.
              totals={false}
              className="min-w-0 flex-1"
            />
          </CodeWorkbench>
        </>
      )}
    </section>
  )
}
