import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useNavigate, useSearchParams } from 'react-router'
import { getApiBaseUrl, queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { ArrowLeftIcon } from '@/components/design-icons'
import { HtmlReportFrame } from '@/components/html-report-frame'
import { Button } from '@/components/ui/button'

export function GeneralReaderRoute({ screenId }: { screenId: string }) {
  const scope = queryScope()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const contentPath = params.get('path') ?? ''
  const title = params.get('title') ?? 'Document'
  const downloadPath = params.get('download')
  const [source, setSource] = useState(false)

  const safePath = contentPath.startsWith('/') && !contentPath.startsWith('//') ? contentPath : ''
  const doc = useQuery({
    queryKey: [scope, 'general-detail', screenId, safePath],
    enabled: safePath !== '',
    queryFn: async ({ signal }) => {
      const res = await fetch(`${getApiBaseUrl()}/api/v1/p/${encodeURIComponent(scope)}${safePath}`, { signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return (await res.json()) as { type?: string; binary?: boolean; content?: string; size?: number }
    },
  })

  return (
    <div data-route="general-reader" className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex min-h-14 shrink-0 items-center gap-2 border-b border-border bg-card px-4 py-1">
        <Button variant="ghost" className="gap-1.5 px-2" onClick={() => void navigate(-1)} aria-label="Back">
          <ArrowLeftIcon size={18} aria-hidden="true" />
          <span>Back</span>
        </Button>
        <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h1>
        {doc.data?.type === 'file' && !doc.data.binary ? (
          <Button variant="ghost" className="px-3 text-accent-text" onClick={() => setSource((v) => !v)}>
            {source ? 'Preview' : 'Source'}
          </Button>
        ) : null}
        {downloadPath && downloadPath.startsWith('/') && !downloadPath.startsWith('//') ? (
          <a
            className="inline-flex min-h-tap items-center rounded-md px-3 text-sm text-accent-text underline"
            href={`${getApiBaseUrl()}/api/v1/p/${encodeURIComponent(scope)}${downloadPath}`}
          >
            Download
          </a>
        ) : null}
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-auto">
        {!safePath ? (
          <p className="p-6 text-sm text-muted-foreground">No item selected.</p>
        ) : doc.isPending ? (
          <p role="status" className="p-6 text-sm text-muted-foreground">Loading…</p>
        ) : doc.isError ? (
          <div role="alert" className="flex flex-col items-start gap-2 p-6 text-sm">
            <p className="font-medium text-foreground">Could not load document</p>
            <p className="text-muted-foreground">{doc.error.message}</p>
            <Button variant="outline" size="sm" onClick={() => void doc.refetch()}>Retry</Button>
          </div>
        ) : doc.data?.type === 'file' && !doc.data.binary && typeof doc.data.content === 'string' ? (
          source ? (
            <pre className="p-4 font-mono text-xs whitespace-pre-wrap text-foreground">{doc.data.content}</pre>
          ) : (
            <HtmlReportFrame html={doc.data.content} title={title} className="min-h-0 flex-1" />
          )
        ) : (
          <p className="p-6 text-sm text-muted-foreground">Preview unavailable.</p>
        )}
      </div>
    </div>
  )
}
