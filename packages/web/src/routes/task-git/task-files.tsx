import { FileTextIcon, FolderTreeIcon } from 'lucide-react'
import { ChevronRightIcon, RefreshCwIcon, SearchIcon, TriangleAlertIcon } from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useEffect, useRef, useState } from 'react'
import { useNavigationType, useParams, useSearchParams } from 'react-router'

import { ApiError } from '@/api/client'
import { isHostGatewayOfflineError, shouldShowQueryError } from '@/api/host-connection'
import { useArtifact, useFileLink, useRun, useRunFile, useArtifacts } from '@/api/queries'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { CodeWorkbench } from '@/components/code-workbench/code-workbench'
import { ReadingPage } from '@/components/page-shell'
import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { RunHeader } from '../task-thread/run-header'
import { worktreeRelative } from '../task-thread/file-links'
import { TaskFileScope } from '../task-thread/task-file-scope'
import { LinkedFilePreview } from './linked-file-preview'
import { FilesTree } from './files-tree'
import { FolderMemoryContext, useFilesViewGeneration, useFilesViewMemory } from './files-view-memory'
import { gitTabRunFallback } from './git-tab-loading'
import { selectedFile, setSelectedFile } from './selected-file'

/** URL selection is the source of truth: bookmarks, reload and Back select the same file. */
export function TaskFilesRoute() {
  const { id } = useParams<{ id: string }>()
  const run = useRun(id)
  const generation = useFilesViewGeneration()
  const fallback = gitTabRunFallback('files', run)
  if (fallback || !run.data) return fallback
  return <TaskFileScope runId={run.data.id}><FilesView key={`${run.data.id}:${generation}`} run={run.data} /></TaskFileScope>
}

/** Whether the selected file's preview has loaded or failed. It reads the same queries as
 *  LinkedFilePreview (shared cache): a return to Files restores the main pane's offset against the
 *  loaded preview, so it waits for it as well as for the root listing. */
function usePreviewSettled(runId: string, path: string | null, artifactId: string | null, conflict: boolean): boolean {
  const live = useFileLink(runId, conflict || artifactId !== null ? null : path)
  const published = useArtifact(runId, conflict ? null : artifactId)
  if (conflict || (path === null && artifactId === null)) return true
  return !(artifactId !== null ? published : live).isPending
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
  const select = (key: 'path' | 'artifact', value: string) => {
    const next = new URLSearchParams(query)
    next.delete('path'); next.delete('artifact'); next.set(key, value)
    setQuery(next)
  }
  const rootShowError = root.isError && (!root.data || !isHostGatewayOfflineError(root.error))
  const refused = rootShowError && root.error instanceof ApiError && root.error.status === 409 && !isHostGatewayOfflineError(root.error)
  const previewSettled = usePreviewSettled(run.id, selected, artifactId, conflict)
  const memory = useFilesViewMemory(run.id, !root.isPending && previewSettled)
  return <ReadingPage route="task-files" density={filesDensity(rootShowError)} flushPadding>
    <RunHeader run={run} tab="files" />
    <form className="flex min-w-0 gap-2 px-4 pt-[22px] md:px-9" onSubmit={event => { event.preventDefault(); if (filePath.trim()) select('path', filePath.trim()) }}>
      <label className="relative min-w-0 flex-1">
        <SearchIcon size={16} aria-hidden="true" className="pointer-events-none absolute left-3 top-3.5 size-4 text-muted-foreground" />
        <Input aria-label="File path in the worktree" placeholder="Open a file by path…" value={filePath} onChange={event => setFilePath(event.target.value)} className="h-11 min-w-0 bg-card pl-10" />
      </label>
      <Button type="submit" variant="outline" className="shrink-0" disabled={!filePath.trim()}>Open file</Button>
    </form>
    <CodeWorkbench
      className="flex-none gap-5 px-4 py-[22px] [--diff-sticky-top:1rem] md:gap-0 md:px-9"
      treeRef={memory.tree}
      treeSlot="files-tree-pane"
      treeClassName="rounded-xl border border-border bg-card p-3.5 md:sticky md:top-[var(--diff-sticky-top)] md:max-h-[calc(100dvh_-_64px_-_var(--diff-sticky-top)_-_1rem)] md:overflow-y-auto md:overscroll-contain"
      tree={<>
        <h2 className="sr-only">Worktree files</h2>
        {root.isPending ? <p data-slot="files-loading" className="py-4 text-xs">Loading files…</p> : rootShowError ? <CenteredState icon={refused ? <FolderTreeIcon /> : <TriangleAlertIcon size={16} />} tone={refused ? 'neutral' : 'danger'} heading="h2" title={refused ? 'No files to browse' : 'Could not load the files'} subtitle={root.error.message} /> : <FolderMemoryContext.Provider value={memory.folders}><FilesTree runId={run.id} selected={selected} onSelect={path => select('path', path)} /></FolderMemoryContext.Provider>}
        <PublishedArtifactsSection artifacts={artifacts} artifactId={artifactId} onSelect={id => select('artifact', id)} />
      </>}
    >
      {conflict ? <p role="alert" className="p-4">Invalid file link: choose either a path or a published artifact.</p> : selected !== null || artifactId !== null || root.isSuccess ? <LinkedFilePreview runId={run.id} path={selected} artifactId={artifactId} worktreePath={run.worktreePath} /> : null}
    </CodeWorkbench>
    <p className="px-4 pb-6 text-xs text-muted-foreground md:px-9">Browsing files is read-only. Worktree contents may differ from your main checkout. Published files are snapshots.</p>
  </ReadingPage>
}

function filesDensity(isError: boolean) {
  return isError ? 'empty' : 'full'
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
  return (
    <section className="mt-4 border-t border-border pt-3" aria-label="Published artifacts">
      <h2 className="text-sm font-medium">Published artifacts</h2>
      {artifacts.isPending ? <p className="py-2 text-xs">Loading published files…</p> : shouldShowQueryError(artifacts) || !artifacts.data ? <p role="alert" className="py-2 text-xs">Could not load published files.</p> : artifacts.data.artifacts.length === 0 ? <p className="py-2 text-xs text-muted-foreground">No published files yet.</p> : <ul>{artifacts.data.artifacts.map(artifact => <li key={artifact.id}><button type="button" data-slot="artifact-row" aria-current={artifact.id === artifactId ? 'true' : undefined} className="group flex min-h-11 w-full items-center gap-2 rounded px-2 py-2 text-left text-xs text-foreground hover:bg-muted focus-visible:ring-2 aria-[current=true]:bg-muted aria-[current=true]:font-medium" onClick={() => onSelect(artifact.id)}><FileTextIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" /><span className="min-w-0 flex-1 wrap-anywhere underline-offset-2 group-hover:underline">{artifact.name}</span><ChevronRightIcon size={16} aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground" /></button></li>)}</ul>}
      <Button variant="outline" size="sm" data-action="refresh-artifacts" className="mt-2" onClick={() => void artifacts.refetch()}><RefreshCwIcon aria-hidden="true" />Refresh published files</Button>
    </section>
  )
}
