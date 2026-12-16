import { Button, Link, ListDetailScreen, pluginApiRequest, productCommand, type ListDetailItem } from '@hearsay-tools/squawk/cockpit-kit'
import type { Report, ReportsResponse } from '@hearsay-tools/squawk/plugin/contract/reports'
import { REPORTS_QUERY_MAX } from '@hearsay-tools/squawk/plugin/contract/reports-constants'

type ReportItem = ListDetailItem & { runId: string }

function toItem(report: Report): ReportItem {
  const { id, runId, createdAt, versionCount } = report
  return {
    id, runId, createdAt, versionCount,
    title: report.title || report.name.replace(/(.+)\.[^.]+$/, '$1'),
    subtitle: report.taskTitle,
    subtitleTo: `/tasks/${runId}`,
    previewKey: `${runId}\0${report.groupKey || id}`,
    artifactRef: { runId, artifactId: id },
  }
}

async function fetchPage(q: string, before: string | undefined, signal: AbortSignal) {
  const { reports, nextCursor } = await pluginApiRequest<ReportsResponse>('/reports', {
    query: { q: q.slice(0, REPORTS_QUERY_MAX), before }, signal,
  })
  return { items: reports.map(toItem), nextCursor }
}

function sparseSummary(count: number, canPreview: boolean) {
  const lead = `${count} published ${count === 1 ? 'report' : 'reports'}.`
  return canPreview ? `${lead} Select a row to open full screen or preview beside the list.` : `${lead} Select a report to open full screen.`
}

export default function ReportsScreen() {
  return (
    <ListDetailScreen<ReportItem>
      route="reports"
      title="Reports"
      subtitle="Published HTML snapshots from tasks in this project."
      capability="reports"
      fetchPage={fetchPage}
      openTo={item => `/tasks/${item.runId}/report/${item.id}`}
      openState={item => ({ reportTitle: item.title })}
      liveTopicPrefix="reports:project:"
      liveStatePath="/reports/state"
      patchItemMetadata={(item, { runs }) => {
        const run = Array.isArray(runs) && runs.find(row => row?.runId === item.runId)
        return typeof run?.taskTitle === 'string' ? { ...item, subtitle: run.taskTitle } : item
      }}
      slots={{
        content: 'reports-content', list: 'reports-list', row: 'report-row', title: 'report-title',
        versionCount: 'report-version-count', clearSearch: 'reports-clear-search', previewPane: 'reports-preview-pane',
        previewSelect: 'report-preview-select', previewOpen: 'reports-preview-open', previewMeta: 'report-preview-meta',
        previewVersionCount: 'report-preview-version-count', openCue: 'report-open-cue',
      }}
      itemIdAttribute="data-report-id"
      subtitleLinkClassName="reports-task"
      listAriaLabel="Reports"
      loadMoreLabel="Load more reports"
      searchAriaLabel="Search reports"
      searchPlaceholder="Search reports or source tasks…"
      searchMaxLength={REPORTS_QUERY_MAX}
      timePrefix="Published "
      errorTitle="Could not load reports"
      loadingText="Loading reports…"
      noMatchesTitle="No matching reports"
      previewErrorTitle="Could not load report preview"
      sparseSummary={sparseSummary}
      emptyState={{
        title: 'No published reports yet',
        description: (
          <>
            Publish an HTML snapshot with{' '}
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
              {productCommand()} artifact publish
            </code>{' '}
            to list it here.
          </>
        ),
        actions: <Button variant="outline" asChild><Link to="/new">Start a task</Link></Button>,
      }}
    />
  )
}
