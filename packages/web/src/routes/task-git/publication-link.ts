import { useArtifactMetadata } from '@/api/queries'
import { isHtmlPath } from '@/lib/html-report'

/** What a publication link (`?artifact=<id>` on `/report` or `/files`) names. A report is what the
 *  Reports index lists: an artifact whose name ends in `.html` or `.htm` (`isHtmlPath`). `unread`:
 *  the metadata read failed, so the kind is not known. */
export type PublicationKind = 'pending' | 'report' | 'file' | 'unread'

/** The kind of the artifact a publication link names; `null` when it names none. Both routes read
 *  the same cached metadata, so they agree on every artifact (hearsay-tools/squawk#4801). */
export function usePublicationKind(runId: string, artifactId: string | null): PublicationKind | null {
  const metadata = useArtifactMetadata(runId, artifactId)
  if (artifactId === null) return null
  if (metadata.isPending) return 'pending'
  const name = metadata.data?.artifact.name
  if (name === undefined) return 'unread'
  return isHtmlPath(name) ? 'report' : 'file'
}

/** A report's tab, `[/p/<project>]/tasks/<id>/report/<reportId>`, from any path of its task. */
export function reportTabPath(pathname: string, reportId: string): string {
  const task = /^(?:\/p\/[^/]+)?\/tasks\/[^/]+/.exec(pathname)?.[0] ?? pathname
  return `${task}/report/${encodeURIComponent(reportId)}`
}
