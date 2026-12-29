import { DecisionPane } from '../task-thread/preview/decision-pane'
import { filesPath } from '../task-thread/decision-links'
import { useStoredDiffFallback } from './task-diff'
import { useNavigate, useActiveProjectId } from '@/lib/project-router'
import { useMutation, useQueryClient, type Query, type QueryKey } from '@tanstack/react-query'
import { FileDiffIcon, GitCommitHorizontalIcon } from '@/components/design-icons'
import { useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { useParams } from 'react-router'

import { ApiError, createRunPr, getRunFile, openRunFileInApp, openRunInCli, pushRun, runFileRawUrl } from '@/api/client'
import { queryKeys, useHealth, useProjectForge, useRepo, useRun, useRunChanges } from '@/api/queries'
import { engineOwnsRun } from '@open-mercato/cezar-api-client/contract/run-predicates'
import type { ApiRun, ChangedFile } from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { CodeWorkbench } from '@/components/code-workbench/code-workbench'
import { DisclosureCount, MobileDisclosure } from '@/components/code-workbench/mobile-disclosure'
import { fileTextOf } from '@/components/diff/file-text'
import { canPreviewMarkdown, Diff, type DiffHandle, type DiffMode, type DiffProps } from '@/components/diff'
import { pageShellDensity, ReadingPage } from '@/components/page-shell'
import { StoredDiffBanner } from '@/components/stored-diff-banner'
import { toast } from '@/components/ui/toaster'
import { gitActionPolicy, type GitActionId } from '@/lib/git-actions'
import { useIsDesktop } from '@/lib/use-desktop'

import { addLineNote } from '../task-thread/line-notes'
import { lastSessionId } from '../task-thread/run-actions'
import { showsReviewGate } from '../task-thread/review-gate'
import { ChangesTree } from './changes-tree'
import { CommitDialog } from './commit-dialog'
import { buildFileTree, type TreeDir } from './file-tree'
import { GitTabLoadError, GitTabLoading } from './git-tab-loading'
import { GitToolbar } from './git-toolbar'
import { setSelectedFile, useRevealSelectedFile, useSelectedFile } from './selected-file'

// A failed refresh leaves the previous payload in Query, even after a 404 or 409.
// Remember a definitive answer for that query only, until its next successful read.
const refusals = new WeakMap<Query, { revision: number; error: ApiError }>()

function isOutage(error: Error): boolean {
  return error instanceof ApiError && (error.status === 0 || error.status >= 500)
}

function useReadError(key: QueryKey, error: Error | null, hasData: boolean) {
  const cache = useQueryClient().getQueryCache()
  const query = cache.find({ queryKey: key, exact: true })
  useLayoutEffect(() => {
    if (!query) return
    // Observe settlements, not just renders: React can batch consecutive replies.
    const remember = () => {
      const { error, dataUpdateCount } = query.state
      if (!error) refusals.delete(query)
      else if (error instanceof ApiError && !isOutage(error)) refusals.set(query, { revision: dataUpdateCount, error })
    }
    remember()
    return cache.subscribe(event => {
      if (event.type === 'updated' && event.query === query) remember()
    })
  }, [cache, query])
  if (!error || !isOutage(error) || !query) return error
  const refused = refusals.get(query)
  if (refused?.revision === query.state.dataUpdateCount) return refused.error
  return hasData ? null : error
}

function useChangesDiff(run: ApiRun) {
  const changes = useRunChanges(run.id, engineOwnsRun(run))
  const error = useReadError(queryKeys.runs.changes(run.id), changes.error, changes.data !== undefined)
  const changesRefused = error instanceof ApiError && error.status === 409
  const stored = useStoredDiffFallback(run, changesRefused)
  const data = error ? undefined : changes.data
  const files = stored.available ? stored.files : data?.files
  return { data, error, changesRefused, stored, files, pending: changes.isPending, fetching: changes.isFetching }
}

/**
 * `/tasks/:id/changes` — the session git view's Changes tab (spec §"Session git view —
 * Changes & Files tabs (#390)", R5 Step 1.5), under the task layout's run header:
 * the git action toolbar (rendered VERBATIM from `gitActionPolicy` — the rules live there),
 * the collapsible file tree, and the `<Diff>` facade over `GET /api/runs/:id/changes`.
 *
 * Below `md` the view forces unified (wrap stays the reader's switch) and folds the tree
 * into a disclosure bar — the per-file sticky headers carry the file names, and a 360px phone
 * has no honest room for a second column.
 */
export function TaskChangesRoute() {
  const { id } = useParams<{ id: string }>()
  const run = useRun(id)

  const error = useReadError(queryKeys.runs.detail(id ?? ''), run.error, run.data !== undefined)
  if (run.isPending) return <GitTabLoading tab="changes" />
  if (run.isError && (!run.data || error)) return <GitTabLoadError tab="changes" error={error ?? run.error} />
  // One view per task: its line-note drafts and view toggles never carry over to another task.
  return <ChangesView key={run.data.id} run={run.data} />
}

/**
 * The Changes tab: the git toolbar, the Changes body and the commit dialog. The route renders it on
 * the whole page and the side pane beside Session (hearsay-tools/squawk#4729), so both show the
 * same actions. The side pane passes `revealRef` for the transcript's file links (see `ChangesPane`).
 */
export function ChangesView({ run, revealRef }: { run: ApiRun; revealRef?: { current: ((path: string) => boolean) | null } | undefined }) {
  const health = useHealth()
  // The remote that decides whether Push is offered comes from the PROJECT-scoped `/repo`, not
  // from `/api/health.repo`: health is bound to the boot folder, so a Squawk booted outside a git
  // repo reported no remote for every project (#791).
  const repo = useRepo()
  // Draft PR reads the task's own project forge, not health's boot-project one (hearsay-tools/squawk#4684).
  const projectForge = useProjectForge()
  // Poll while the run is active so writes appear as the agent makes them.
  const diff = useChangesDiff(run)
  const { data, changesRefused, stored, files: loadedFiles } = diff
  const desktop = useIsDesktop()

  const [mode, setMode] = useState<DiffMode>('unified')
  const [wrap, setWrap] = useState(true)
  const [preview, setPreview] = useState(false)
  const [commitOpen, setCommitOpen] = useState(false)

  const queryClient = useQueryClient()
  const invalidateRuns = () => queryClient.invalidateQueries({ queryKey: queryKeys.runs.all })
  const onError = (error: Error) => toast(error.message, { tone: 'danger' })

  const push = useMutation({
    mutationFn: () => pushRun(run.id),
    onSuccess: (result) =>
      toast(
        result.upstreamSet
          ? `Pushed ${result.branch} to ${result.remote} (upstream set)`
          : `Pushed ${result.branch} to ${result.remote}`,
      ),
    onError,
  })
  const createPr = useMutation({
    mutationFn: () => createRunPr(run.id),
    onSuccess: (result) => {
      toast(`Draft PR created — ${result.url}`)
      void invalidateRuns() // the record now carries pullRequestUrl → the policy flips to View PR
    },
    onError,
  })
  const terminal = useMutation({
    mutationFn: () => openRunInCli(run.id),
    onError: (error: Error) => {
      // Same 409 fallback as the header's Terminal: no emulator → the command goes to the
      // clipboard so the user stays one paste away.
      if (error instanceof ApiError && error.command) {
        void navigator.clipboard
          .writeText(error.command)
          .then(() => toast('No terminal found — command copied to clipboard.'))
          .catch(() => toast(`Run manually: ${error.command}`))
        return
      }
      onError(error)
    },
  })

  const bar = gitActionPolicy({
    run,
    cliHandoff: run.cliHandoff,
    hasWorktree: Boolean(run.worktreePath) && !changesRefused,
    worktreeUnavailable: Boolean(run.worktreeReclaimedAt) || stored.workspaceDeleted,
    branch: run.branch,
    changedFiles: data?.stat.files,
    remote: repo.data?.info?.remote,
    forge: projectForge.forge,
    localHandoff: health.data?.capabilities.localHandoff ?? false,
    hasSession: lastSessionId(run) !== undefined,
    prUrl: run.pullRequestUrl,
    // The task layout pins the review strip under this tab on the same rule.
    reviewStrip: showsReviewGate(run),
  })

  const onAction = (id: GitActionId) => {
    switch (id) {
      case 'commit':
        setCommitOpen(true)
        break
      case 'push':
        push.mutate()
        break
      case 'create-pr':
        createPr.mutate()
        break
      case 'open-terminal':
        terminal.mutate()
        break
      case 'view-pr':
        break // the toolbar renders it as an <a> (safe href) or disabled (unsafe) — never routed here
    }
  }

  const files = loadedFiles ?? []
  const stat = stored.available ? stored.stat : data?.stat
  const hasMarkdown = useMemo(() => files.some(canPreviewMarkdown), [files])

  // Phones force unified (the split toggle only exists ≥md); wrap is theirs to switch.
  const effectiveMode: DiffMode = desktop ? mode : 'unified'

  return (
    <ReadingPage route="task-changes" density={pageShellDensity(files.length)} flushPadding>

      <GitToolbar
        bar={bar}
        healthReady={health.data !== undefined && projectForge.ready}
        branch={run.branch}
        stat={stat}
        mode={effectiveMode}
        wrap={wrap}
        preview={preview}
        onModeChange={setMode}
        onWrapChange={setWrap}
        onPreviewChange={hasMarkdown ? setPreview : undefined}
        onAction={onAction}
      />

      <ChangesBody diff={diff} run={run} mode={effectiveMode} wrap={wrap} preview={preview} revealRef={revealRef} />

      <CommitDialog run={run} open={commitOpen} onOpenChange={setCommitOpen} />
    </ReadingPage>
  )
}

/**
 * The Changes body without the git toolbar: the repointed-HEAD note, the file
 * tree and the diff over `GET /api/runs/:id/changes` (or the read-only stored snapshot from
 * `GET /api/runs/:id/result` when `/changes` returns 409 because the worktree is gone). It reads
 * the same queries as the toolbar above it. The selected file is the task's own
 * (`selected-file.ts`): the diff scrolls to it once the changes load, and a tree pick updates it.
 * At the review gate each diff line takes a note for the Send back box (live worktrees only).
 * The side pane passes `revealRef` through `ChangesView`: while the pane is mounted it holds a function that
 * selects and reveals a changed file and answers false for any other path.
 */
interface ChangesPaneProps {
  run: ApiRun
  mode?: DiffMode
  wrap?: boolean
  preview?: boolean
  revealRef?: { current: ((path: string) => boolean) | null } | undefined
}

export function ChangesPane(props: ChangesPaneProps) {
  const diff = useChangesDiff(props.run)
  return <ChangesBody {...props} diff={diff} />
}

function ChangesBody({ run, mode = 'unified', wrap = true, preview = false, revealRef, diff }:
  ChangesPaneProps & { diff: ReturnType<typeof useChangesDiff> }) {
  const health = useHealth()
  const projectId = useActiveProjectId()
  const { data, error, stored, files: loadedFiles } = diff
  // Diff pane "open in default app" (#365, local mode only) — the mutation itself is safe to
  // wire unconditionally; only its trigger (the `onOpenInApp` prop below) is capability-gated.
  const openImage = useMutation({
    mutationFn: (path: string) => openRunFileInApp(run.id, path),
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })
  const files = loadedFiles ?? []
  const tree = useMemo(() => buildFileTree(files), [files])
  const selected = useSelectedFile(run.id)
  const diffRef = useRevealSelectedFile(run.id, 'changes', loadedFiles)

  // Through the facade's handle, not the DOM: past `diff-scroll.ts`'s threshold the diff is
  // virtualized and the picked file may not be mounted to scroll to.
  const selectFile = (path: string) => {
    setSelectedFile(run.id, path)
    diffRef.reveal(path)
  }
  useEffect(() => {
    if (!revealRef) return
    revealRef.current = (path) => {
      if (!files.some((file) => file.path === path)) return false
      setSelectedFile(run.id, path)
      diffRef.reveal(path)
      return true
    }
    return () => {
      revealRef.current = null
    }
  }, [revealRef, files, run.id, diffRef])
  useRevealEvidence(revealRef, diff.pending || diff.fetching || stored.pending, Boolean(error) && !stored.available)

  return (
    <>
      {data?.repointedHead ? (
        <p data-slot="repointed-head-note" className="border-b px-4 py-2 text-xs text-soft-foreground md:px-9">
          HEAD is on <code>{data.repointedHead.headBranch}</code>, not this task&apos;s branch{' '}
          <code>{data.repointedHead.taskBranch}</code> — showing only what this task changed there.
        </p>
      ) : null}

      {stored.available && stored.observedAt ? (
        <StoredDiffBanner
          observedAt={stored.observedAt}
          headSha={stored.headSha}
          truncated={stored.truncated}
          worktreeRemoved={stored.worktreeRemoved}
          variant="bar"
        />
      ) : null}

      <ChangesState diff={diff} fileCount={files.length}>
        <ChangesLayout
          runId={run.id}
          files={files}
          tree={tree}
          selected={selected}
          selectFile={selectFile}
          diffRef={diffRef}
          effectiveMode={mode}
          effectiveWrap={wrap}
          preview={preview}
          stored={stored.available}
          localHandoff={health.data?.capabilities.localHandoff}
          onOpenInApp={openImage.mutate}
          // Line notes feed the review gate's Send back box, so they exist only on live worktrees.
          onNote={run.status === 'review' ? (anchor, note) => addLineNote(run.id, anchor, note, projectId) : undefined}
        />
      </ChangesState>
    </>
  )
}

/** The first click often precedes the pane, the live read and the stored patch. Wait for
 * those, then let the same lazy diff handle as the conversation reveal the selection. */
function useRevealEvidence(ref: { current: ((path: string) => boolean) | null } | undefined, waiting: boolean, failed: boolean) {
  const pane = useContext(DecisionPane)
  const navigate = useNavigate()
  useEffect(() => {
    const target = pane?.target
    if (!pane || !target?.path || !ref?.current || waiting) return
    if (!failed && ref.current(target.path)) return pane.revealed()
    const to = filesPath(pane.session, target.path)
    pane.go({ ...target, to }, () => void navigate(to, { replace: true }))
  }, [pane, ref, waiting, failed, navigate])
}

function ChangesState({ diff, fileCount, children }: {
  diff: ReturnType<typeof useChangesDiff>
  fileCount: number
  children: ReactNode
}) {
  const { error, changesRefused, stored } = diff
  if (diff.pending || stored.pending) {
    return (
      <p data-slot="changes-loading" className="px-4 py-6 text-center text-xs text-soft-foreground md:px-9">
        Loading changes…
      </p>
    )
  }
  if (stored.available) {
    return fileCount === 0 ? (
      <CenteredState
        icon={<FileDiffIcon size={16} />}
        tone="neutral"
        heading="h2"
        title="No changes recorded in stored snapshot"
        subtitle="The worktree matched its base branch when this snapshot was saved."
      />
    ) : (
      children
    )
  }
  if (error) {
    return (
      <CenteredState
        icon={changesRefused ? <FileDiffIcon size={16} /> : <GitCommitHorizontalIcon size={16} />}
        tone={changesRefused ? 'neutral' : 'danger'}
        heading="h2"
        title={changesRefused ? 'No changes to show' : 'Could not load the changes'}
        subtitle={error.message}
      />
    )
  }
  if (fileCount === 0) {
    return (
      <CenteredState
        icon={<FileDiffIcon size={16} />}
        tone="neutral"
        heading="h2"
        title="No changes yet"
        subtitle="The worktree matches its base branch. Changes appear here as the agent works."
      />
    )
  }
  return children
}

function ChangesLayout({
  runId, files, tree, selected, selectFile, diffRef, effectiveMode, effectiveWrap, preview, stored = false, localHandoff, onOpenInApp, onNote,
}: {
  runId: string
  files: ChangedFile[]
  tree: TreeDir
  selected: string | null
  selectFile: (path: string) => void
  diffRef: { current: DiffHandle | null }
  effectiveMode: DiffMode
  effectiveWrap: boolean
  preview: boolean
  stored?: boolean | undefined
  localHandoff: boolean | undefined
  onOpenInApp?: ((path: string) => void) | undefined
  onNote?: DiffProps['onNote']
}) {
  const [mobileTreeOpen, setMobileTreeOpen] = useState(false)
  // The tree column: sticky under the run header so long diffs scroll beside it, and its OWN
  // scroller. On mobile (<md), collapses into a compact disclosure bar so the diff starts high on
  // the screen.
  const treePane = (
    <MobileDisclosure
      slot="changes-tree-toggle"
      open={mobileTreeOpen}
      onOpenChange={setMobileTreeOpen}
      title={<>Changed files <DisclosureCount count={files.length} /></>}
      detail={selected}
    >
      <h2 className="mb-3 hidden border-b border-border pb-3 text-xs font-semibold md:block">Changed files</h2>
      <ChangesTree
        root={tree}
        selected={selected}
        onSelect={(path) => {
          // Fold first, so the scroll targets the layout the reader sees.
          flushSync(() => setMobileTreeOpen(false))
          selectFile(path)
        }}
      />
    </MobileDisclosure>
  )
  return (
    <CodeWorkbench
      className="px-4 pb-9 pt-0 [--diff-sticky-top:var(--run-header-h,0px)] md:px-9"
      treeSlot="changes-tree-pane"
      treeClassName="rounded-xl border border-border bg-card md:sticky md:top-[calc(var(--run-header-h,0px)_+_1rem)] md:max-h-[calc(100dvh_-_64px_-_2rem_-_var(--run-header-h,0px))] md:overflow-y-auto md:overscroll-contain md:p-3.5"
      tree={treePane}
    >
      <Diff
        files={files}
        viewRef={diffRef}
        mode={effectiveMode}
        wrap={effectiveWrap}
        // Phones included: a rendered document is the one view a narrow screen reads well.
        // The preview's full text reloads only when this diff's coordinated read changes a
        // file's patch, so it adds no polling of its own. Stored snapshots omit every live
        // worktree callback so no dead `/files` requests fire.
        preview={preview}
        loadFileText={stored ? undefined : (path) => fileTextOf(() => getRunFile(runId, path))}
        imageSrc={stored ? undefined : (path) => runFileRawUrl(runId, path)}
        onOpenInApp={!stored && localHandoff && onOpenInApp ? (path) => onOpenInApp(path) : undefined}
        onNote={stored ? undefined : onNote}
        // The toolbar above already shows the animated total; the diff does not repeat it.
        totals={false}
        className="min-w-0 flex-1"
      />
    </CodeWorkbench>
  )
}
