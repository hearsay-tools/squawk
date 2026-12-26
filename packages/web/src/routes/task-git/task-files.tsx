import { FileTextIcon, FolderTreeIcon } from 'lucide-react'
import { ChevronRightIcon, RefreshCwIcon, SearchIcon, TriangleAlertIcon } from '@/components/design-icons'
import { RelativeTime } from '@/components/data-primitives'
import { Pill } from '@/components/pill'
import { Button } from '@/components/ui/button'
import { DisclosureButton } from '@/components/ui/disclosure'
import { Input } from '@/components/ui/input'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useLocation, useNavigationType, useParams, useSearchParams } from 'react-router'
import { Redirect } from '@/lib/project-router'

import { groupArtifacts, type ArtifactGroup, type PublishedArtifact } from '@open-mercato/cezar-api-client/contract/artifacts'

import { ApiError } from '@/api/client'
import { useArtifact, useFileLink, useRun, useRunFile, useArtifacts } from '@/api/queries'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { CodeWorkbench } from '@/components/code-workbench/code-workbench'
import { DisclosureCount, MobileDisclosure } from '@/components/code-workbench/mobile-disclosure'
import { ReadingPage } from '@/components/page-shell'
import { ownScrollRootOf } from '@/lib/scroll-root'
import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { worktreeRelative } from '../task-thread/file-links'
import { TaskFileScope } from '../task-thread/task-file-scope'
import { LinkedFilePreview } from './linked-file-preview'
import { reportTabPath, usePublicationKind } from './publication-link'
import { FilesTree } from './files-tree'
import { FolderMemoryContext, useFilesViewGeneration, useFilesViewMemory } from './files-view-memory'
import { GitTabLoadError, GitTabLoading } from './git-tab-loading'
import { selectedFile, setSelectedFile } from './selected-file'

/** URL selection is the source of truth: bookmarks, reload and Back select the same file. */
export function TaskFilesRoute() {
  const { id } = useParams<{ id: string }>()
  const run = useRun(id)
  const generation = useFilesViewGeneration()
  if (run.isPending) return <GitTabLoading tab="files" />
  if (run.isError) return <GitTabLoadError tab="files" error={run.error} />
  return <TaskFileScope runId={run.data.id}><FilesView key={`${run.data.id}:${generation}`} run={run.data} /></TaskFileScope>
}

/** Whether the selected file's preview has loaded or failed. It reads the same queries as
 *  LinkedFilePreview and PublicationGate (shared cache): a return to Files restores the main
 *  pane's offset against the loaded preview, so it waits for it as well as for the root listing. */
function usePreviewSettled(runId: string, path: string | null, artifactId: string | null, conflict: boolean): boolean {
  const live = useFileLink(runId, conflict || artifactId !== null ? null : path)
  const published = useArtifact(runId, conflict ? null : artifactId)
  const publication = usePublicationKind(runId, conflict ? null : artifactId || null)
  if (conflict || (path === null && artifactId === null)) return true
  return !(artifactId !== null ? published : live).isPending && publication !== 'pending'
}

/**
 * Files and the task's selected file (`selected-file.ts`) stay in step: the path the URL names
 * becomes the selected file (a published artifact does not), and a visit that names neither opens
 * the selected file, replacing the bare URL so Back skips it. Back or Forward to a bare entry
 * (`POP`) stays bare: the reader went there on purpose.
 */
function useSharedFileSelection(run: ApiRun, path: string | null, artifactId: string | null, conflict: boolean) {
  const runId = run.id
  const worktree = run.worktreePath
  const [, writeQuery] = useSearchParamsWriter()
  const arrival = useNavigationType()
  const opened = useRef(false)
  useEffect(() => {
    if (opened.current) return
    opened.current = true
    const stored = selectedFile(runId)
    if (arrival === 'POP' || path !== null || artifactId !== null || stored === null) return
    writeQuery((current) => {
      current.set('path', stored)
      return current
    })
  }, [arrival, artifactId, path, runId, writeQuery])
  useEffect(() => {
    // A file link may name the file by its absolute worktree path; the Git tabs compare relative ones.
    if (path !== null && !conflict) setSelectedFile(runId, worktreeRelative(path, worktree))
  }, [conflict, path, runId, worktree])
}

function FilesView({ run }: { run: ApiRun }) {
  const root = useRunFile(run.id, '')
  const artifacts = useArtifacts(run.id)
  // Query-writer exception (hearsay-tools/cezarion#1649): file selection pushes history so
  // Back restores the previous file. useSearchParamsWriter always replaces that history.
  const [query, setQuery] = useSearchParams()
  const selected = query.get('path')
  const artifactId = query.get('artifact')
  const conflict = query.getAll('path').length > 1 || query.getAll('artifact').length > 1 || (selected !== null && artifactId !== null)
  useSharedFileSelection(run, selected, artifactId, conflict)
  const [filePath, setFilePath] = useState(selected ?? '')
  useEffect(() => setFilePath(selected ?? ''), [selected])
  // Below md the tree folds into one bar while a file is open, so the file starts high on a phone.
  // With nothing open the tree stays open: it is the only way to pick a file.
  const [treeChoice, setTreeChoice] = useState<boolean | null>(null)
  const treeOpen = treeChoice ?? (selected === null && artifactId === null)
  const select = (key: 'path' | 'artifact', value: string) => {
    setTreeChoice(false)
    const next = new URLSearchParams(query)
    next.delete('path'); next.delete('artifact'); next.set(key, value)
    setQuery(next)
  }
  const previewSettled = usePreviewSettled(run.id, selected, artifactId, conflict)
  const memory = useFilesViewMemory(run.id, !root.isPending && previewSettled)
  const fitsOwnRoot = useOwnScrollRootFit(memory.tree)
  return <ReadingPage route="task-files" density={filesDensity(root.isError)} flushPadding>
    <form className="flex min-w-0 gap-2 px-4 pt-[22px] md:px-9" onSubmit={event => { event.preventDefault(); if (filePath.trim()) select('path', filePath.trim()) }}>
      <label className="relative min-w-0 flex-1">
        <SearchIcon size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-3.5 size-4 text-muted-foreground" />
        <Input data-search-field="" aria-label="File path in the worktree" placeholder="Open a file by path…" value={filePath} onChange={event => setFilePath(event.target.value)} className="h-tap min-w-0 bg-card pl-10" />
      </label>
      <Button type="submit" variant="outline" className="shrink-0" disabled={!filePath.trim()}>Open file</Button>
    </form>
    <CodeWorkbench
      className="flex-none gap-5 px-4 py-[22px] [--diff-sticky-top:calc(var(--run-header-h,0px)_+_1rem)] md:gap-0 md:px-9"
      treeRef={memory.tree}
      treeSlot="files-tree-pane"
      treeClassName={fitsOwnRoot ? TREE_CHROME_IN_OWN_ROOT : TREE_CHROME}
      tree={<MobileDisclosure
        slot="files-tree-toggle"
        open={treeOpen}
        onOpenChange={setTreeChoice}
        title="Worktree files"
        detail={selected ?? artifacts.data?.artifacts.find(artifact => artifact.id === artifactId)?.name}
      >
        <FilesTreeBody runId={run.id} root={root} folders={memory.folders} selected={selected} onSelect={path => select('path', path)} />
        <PublishedArtifactsSection artifacts={artifacts} artifactId={artifactId} onSelect={id => select('artifact', id)} />
      </MobileDisclosure>}
    >
      {conflict ? <p role="alert" className="p-4">Invalid file link: choose either a path or a published artifact.</p> : selected !== null || artifactId !== null || root.isSuccess ? <PublicationGate runId={run.id} artifactId={artifactId}><LinkedFilePreview runId={run.id} path={selected} artifactId={artifactId} worktreePath={run.worktreePath} onSelectArtifact={id => select('artifact', id)} /></PublicationGate> : null}
    </CodeWorkbench>
    <p className="px-4 pb-6 text-xs text-muted-foreground md:px-9">Browsing files is read-only. Worktree contents may differ from your main checkout. Published files are snapshots.</p>
  </ReadingPage>
}

/** The worktree tree, or why it cannot show. */
function FilesTreeBody({ runId, root, folders, selected, onSelect }: {
  runId: string
  root: ReturnType<typeof useRunFile>
  folders: ReturnType<typeof useFilesViewMemory>['folders']
  selected: string | null
  onSelect: (path: string) => void
}) {
  const refused = root.isError && root.error instanceof ApiError && root.error.status === 409
  return <>
    <h2 className="sr-only">Worktree files</h2>
    {root.isPending ? <p data-slot="files-loading" className="py-4 text-xs">Loading files…</p> : root.isError ? <CenteredState icon={refused ? <FolderTreeIcon /> : <TriangleAlertIcon size={16} />} tone={refused ? 'neutral' : 'danger'} heading="h2" title={refused ? 'No files to browse' : 'Could not load the files'} subtitle={root.error.message} /> : <FolderMemoryContext.Provider value={folders}><FilesTree runId={runId} selected={selected} onSelect={onSelect} /></FolderMemoryContext.Provider>}
  </>
}

/**
 * A publication link for a report goes to the report's tab and replaces the entry, from any source:
 * a pasted `/files?artifact=` link, or a report row in the published list (hearsay-tools/squawk#4801).
 * Another artifact stays in Files. So does one whose metadata read failed: Files shows the
 * artifact's own read, and never sends a link back to `/report?artifact=`, so the two routes
 * cannot loop. The preview waits for the read, so a report never renders in Files on its way to
 * its tab; the tree stays mounted, so a selection in Files keeps its place.
 */
function PublicationGate({ runId, artifactId, children }: { runId: string; artifactId: string | null; children: ReactNode }) {
  const location = useLocation()
  const kind = usePublicationKind(runId, artifactId || null)
  if (kind === 'pending') return <p role="status" className="p-4">Loading file…</p>
  if (kind === 'report' && artifactId) return <Redirect replace to={{ pathname: reportTabPath(location.pathname, artifactId), hash: location.hash }} />
  return children
}

/** The tree sticks beside the preview and scrolls on its own, sized to the viewport under the
 *  shell's header. Under a pane that scrolls on its own it fits that pane's measured height. */
const treeChrome = (maxHeight: string) => `rounded-xl border border-border bg-card md:sticky md:top-[var(--diff-sticky-top)] ${maxHeight} md:overflow-y-auto md:overscroll-contain md:p-3.5`
const TREE_CHROME = treeChrome('md:max-h-[calc(100dvh_-_64px_-_var(--diff-sticky-top)_-_1rem)]')
const TREE_CHROME_IN_OWN_ROOT = treeChrome('md:max-h-[calc(var(--scroll-root-height)_-_var(--diff-sticky-top)_-_1rem)]')

/** Whether the tree sits in a pane that scrolls on its own (`data-scroll-root`). While it does, the
 *  tree carries that pane's visible height, without its padding, as `--scroll-root-height`. With
 *  no such pane the shell's main scrolls and the tree keeps its viewport-sized chrome. */
function useOwnScrollRootFit(tree: RefObject<HTMLElement | null>): boolean {
  const [inOwnRoot, setInOwnRoot] = useState(false)
  useLayoutEffect(() => {
    const node = tree.current
    const root = ownScrollRootOf(node)
    setInOwnRoot(root !== null)
    if (!node || !root) return
    const measure = () => {
      const style = getComputedStyle(root)
      const padding = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0)
      node.style.setProperty('--scroll-root-height', `${Math.max(0, root.clientHeight - padding)}px`)
    }
    measure()
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    observer?.observe(root)
    return () => observer?.disconnect()
  }, [tree])
  return inOwnRoot
}

function filesDensity(isError: boolean) {
  return isError ? 'empty' : 'full'
}

function PublishedArtifactGroupRow({
  group,
  artifactId,
  onSelect,
}: {
  group: ArtifactGroup<PublishedArtifact>
  artifactId: string | null
  onSelect: (id: string) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const versionsId = useId()
  const hasHistory = group.versions.length > 1
  const selectedInGroup = artifactId !== null && group.versions.some(version => version.id === artifactId)
  const newestFirst = useMemo(
    () => group.versions.map((version, index) => ({ version, number: index + 1 })).reverse(),
    [group.versions],
  )
  return (
    <li data-slot="artifact-group" data-group-key={group.groupKey}>
      <button
        type="button"
        data-slot="artifact-row"
        aria-current={selectedInGroup ? 'true' : undefined}
        className="group flex min-h-tap w-full min-w-0 items-center gap-2 rounded px-2 py-2 text-left text-xs text-foreground hover:bg-muted focus-visible:ring-2 aria-[current=true]:bg-muted aria-[current=true]:font-medium"
        onClick={() => onSelect(group.latest.id)}
      >
        <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 wrap-anywhere underline-offset-2 group-hover:underline">{group.latest.name}</span>
        {hasHistory ? (
          <Pill data-slot="artifact-version-badge" className="shrink-0 px-1.5 py-0.5 leading-4 tabular-nums">
            v{group.versions.length}
          </Pill>
        ) : null}
        <ChevronRightIcon size={16} aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground" />
      </button>
      {hasHistory ? (
        <DisclosureButton
          data-slot="artifact-versions-toggle"
          open={expanded}
          controls={versionsId}
          className="min-h-8 w-full rounded py-1 pr-2 pl-7 text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 touch:min-h-tap"
          onClick={() => setExpanded(value => !value)}
        >
          <span>
            Versions <DisclosureCount count={group.versions.length} />{' '}
            <span className="sr-only">of {group.latest.name}</span>
          </span>
        </DisclosureButton>
      ) : null}
      {hasHistory && expanded ? (
        <ul id={versionsId} data-slot="artifact-versions-list" className="ml-5 border-l border-border pl-2">
          {newestFirst.map(({ version, number }) => {
            const isLatest = version.id === group.latest.id
            const active = version.id === artifactId
            return (
              <li key={version.id}>
                <button
                  type="button"
                  data-slot="artifact-version-row"
                  data-version-id={version.id}
                  aria-current={active ? 'true' : undefined}
                  className="flex min-h-tap w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 aria-[current=true]:bg-muted aria-[current=true]:font-medium aria-[current=true]:text-foreground"
                  onClick={() => onSelect(version.id)}
                >
                  <span className="tabular-nums">v{number}{isLatest ? ' (Latest)' : ''}</span>{' '}
                  <RelativeTime iso={version.createdAt} className="shrink-0 text-xs tabular-nums" />
                </button>
              </li>
            )
          })}
        </ul>
      ) : null}
    </li>
  )
}

function PublishedArtifactsSection({
  artifacts,
  artifactId,
  onSelect,
}: {
  artifacts: ReturnType<typeof useArtifacts>
  artifactId: string | null
  onSelect: (id: string) => void
}) {
  const groups = useMemo(() => (artifacts.data ? groupArtifacts(artifacts.data.artifacts) : []), [artifacts.data])
  return (
    <section className="mt-4 border-t border-border pt-3" aria-label="Published artifacts">
      <h2 className="text-sm font-medium">Published artifacts</h2>
      {artifacts.isPending ? <p className="py-2 text-xs">Loading published files…</p> : artifacts.isError ? <p role="alert" className="py-2 text-xs">Could not load published files.</p> : groups.length === 0 ? <p className="py-2 text-xs text-muted-foreground">No published files yet.</p> : <ul>{groups.map(group => <PublishedArtifactGroupRow key={group.groupKey} group={group} artifactId={artifactId} onSelect={onSelect} />)}</ul>}
      <Button variant="outline" size="sm" data-action="refresh-artifacts" className="mt-2" onClick={() => void artifacts.refetch()}><RefreshCwIcon aria-hidden="true" />Refresh published files</Button>
    </section>
  )
}
