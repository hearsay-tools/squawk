import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useArtifact } from '@/api/queries'
import { HtmlReportFrame } from '@/components/html-report-frame'
import { Button } from '@/components/ui/button'
import { ArrowLeftIcon } from '@/components/design-icons'
import { useLeaveReader } from '@/routes/task-git/report-reader'
import type { ListDetailItem, ListDetailScreenProps } from './public'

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

export function ListDetailReader<T extends ListDetailItem>(props: Detail<T>) {
  const leave = useLeaveReader()
  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3 p-4" data-slot="list-detail-reader">
      <div className="flex items-center gap-3">
        <Button variant="outline" onClick={leave}><ArrowLeftIcon aria-hidden="true" />Back</Button>
        <h1 className="truncate text-lg font-semibold">{props.item.title}</h1>
      </div>
      <DetailBody {...props} reader />
    </section>
  )
}
