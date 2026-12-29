import { DecisionPane } from '../task-thread/preview/decision-pane'
import { useContext, useMemo } from 'react'
import { useLocation } from 'react-router'
import { useArtifact, useFileLink } from '@/api/queries'
import { artifactUrl, fileLinkImageUrl } from '@/api/client'
import { RelativeTime } from '@/components/data-primitives'
import { Button } from '@/components/ui/button'
import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { TaskFileContext } from '../task-thread/file-links'
import { ArtifactVersionControls, useArtifactVersions } from './artifact-version-controls'
import { FileEntryView, FilePreview, formatDisplayFilePath } from './file-preview'

function ThreadFallback() {
  const thread = useContext(DecisionPane)?.target?.thread
  return thread ? <a href={thread} rel="noopener noreferrer" target="_blank" className="block py-2 text-sm text-link-foreground underline">Open thread on GitHub</a> : null
}

export function LinkedFilePreview({
  runId,
  path,
  artifactId,
  worktreePath,
  onSelectArtifact,
}: {
  runId: string
  path: string | null
  artifactId: string | null
  worktreePath?: string | undefined
  onSelectArtifact?: ((id: string) => void) | undefined
}) {
  const live = useFileLink(runId, artifactId ? null : path)
  const published = useArtifact(runId, artifactId)
  const query = artifactId ? published : live
  const parentContext = useContext(TaskFileContext)
  const location = useLocation()
  const [, writeQuery] = useSearchParamsWriter()
  // The side pane also shows Files at the task's base URL (hearsay-tools/squawk#4729).
  const readerHref = parentContext?.projectId
    ? `/p/${encodeURIComponent(parentContext.projectId)}/tasks/${encodeURIComponent(runId)}/report${location.search}`
    : undefined
  const data = query.data
  const artifact = data?.type === 'file' ? data.artifact : undefined
  const versions = useArtifactVersions(runId, artifact)
  const context = useMemo(() => data?.type === 'file' && data.source !== 'artifact'
    ? { runId, ...parentContext, basePath: data.path } : null, [data, parentContext, runId])
  if (!path && !artifactId) return <FilePreview runId={runId} path={null} className="min-w-0 flex-1" />
  if (query.isPending) return <p role="status" className="p-4">Loading file…</p>
  if (query.isError) return <section data-slot="file-preview" className="min-w-0 flex-1 rounded-lg border p-4"><h2>Could not load this file</h2><p className="wrap-anywhere text-sm">{query.error.message}</p><Button variant="outline" onClick={() => void query.refetch()}>Retry</Button><ThreadFallback /></section>
  if (!data) return <p role="alert" className="p-4">No file data was returned.<ThreadFallback /></p>
  const displayPath = formatDisplayFilePath(data.path, worktreePath, path)
  if (data.type !== 'file') return <section data-slot="file-preview" className="min-w-0 flex-1 rounded-lg border p-4"><h2>{data.type === 'unpublished' ? 'File not published' : 'Cannot preview this file'}</h2><p className="wrap-anywhere py-2 font-mono text-xs">{displayPath}</p><p className="text-sm">{data.reason}</p><Button variant="outline" onClick={() => void query.refetch()}>Retry</Button><ThreadFallback /></section>
  const selectVersion = (nextId: string) => {
    if (onSelectArtifact) { onSelectArtifact(nextId); return }
    writeQuery(current => {
      current.delete('path')
      current.set('artifact', nextId)
      return current
    })
  }
  const versionControls = artifact && versions.length > 1
    ? <ArtifactVersionControls versions={versions} currentId={artifact.id} onSelect={selectVersion} />
    : undefined
  return <TaskFileContext.Provider value={context}><FileEntryView key={artifact?.id ?? data.path} runId={runId} entry={data} displayPath={displayPath} documentPreview readerHref={readerHref}
    className="min-w-0 flex-1" imageUrl={artifact ? artifactUrl(runId, artifact.id, 'image') : fileLinkImageUrl(runId, path!)}
    {...(artifact ? { downloadUrl: artifactUrl(runId, artifact.id, 'download'), snapshot: <RelativeTime iso={artifact.createdAt} />, versionControls } : {})} />
  </TaskFileContext.Provider>
}
