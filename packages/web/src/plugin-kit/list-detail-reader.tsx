import { useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { useQuery } from '@tanstack/react-query'
import { useArtifact } from '@/api/queries'
import { HtmlReportFrame } from '@/components/html-report-frame'
import { Button } from '@/components/ui/button'
import { ArrowLeftIcon } from '@/components/design-icons'
import { useLeaveReader } from '@/routes/task-git/report-reader'
import type { ListDetailItem, ListDetailScreenProps } from './public'
import { usePageHistory } from '@/lib/new-task-panel'

type Detail<T extends ListDetailItem> = { item: T; config: ListDetailScreenProps<T>; base: readonly string[]; reader?: boolean }

export function DetailBody<T extends ListDetailItem>({ item, config, base, reader }: Detail<T>) {
  const [source, setSource] = useState(false)
  const ref = item.artifactRef
  const artifact = useArtifact(ref?.runId ?? '', ref?.artifactId ?? null)
  const detail = useQuery({
    queryKey: [...base, 'detail', item.id],
    enabled: !ref && Boolean(config.fetchDetail),
    queryFn: ({ signal }) => config.fetchDetail!(item, signal),
  })
  const result = ref ? artifact : detail
  const file = artifact.data
  const html = !ref ? detail.data : file?.type === 'file' && !file.binary ? file.content : undefined
  if (result.isPending && (ref || config.fetchDetail)) return <p role="status" className="p-6 text-xs text-muted-foreground">Loading preview…</p>
  if (result.isError) return (
    <div role="alert" className="flex flex-col items-start gap-2 p-6 text-xs text-muted-foreground">
      <p className="font-medium text-foreground">{config.previewErrorTitle ?? 'Could not load preview'}</p>
      <p>{result.error.message}</p>
      <Button variant="outline" size="sm" onClick={() => void result.refetch()}>Retry</Button>
    </div>
  )
  if (html == null) return <p className="p-6 text-xs text-muted-foreground">Preview unavailable for this artifact.</p>
  return <>
    {reader && <Button variant="outline" className="self-end" aria-pressed={source} onClick={() => setSource(!source)}>Source</Button>}
    {source ? <pre className="min-h-0 flex-1 overflow-auto p-4 text-sm">{html}</pre>
      : <HtmlReportFrame html={html} title={item.title} className="min-h-0 flex-1" />}
  </>
}

export function ReaderBack() {
  const leave = useLeaveReader()
  const location = useLocation()
  const { isFirst } = usePageHistory()
  const navigate = useNavigate()
  const back = () => {
    // A cold reader has no previous list. Keep the route and filters, dropping only its selection.
    if (!isFirst()) return leave()
    const params = new URLSearchParams(location.search)
    params.delete('reader')
    void navigate({ pathname: location.pathname, search: params.toString() }, { replace: true })
  }
  return <Button variant="outline" onClick={back}><ArrowLeftIcon aria-hidden="true" />Back</Button>
}

export function ListDetailReader<T extends ListDetailItem>(props: Detail<T>) {
  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3 p-4" data-slot="list-detail-reader">
      <div className="flex items-center gap-3">
        <ReaderBack />
        <h1 className="truncate text-lg font-semibold">{props.item.title}</h1>
      </div>
      <DetailBody {...props} reader />
    </section>
  )
}
