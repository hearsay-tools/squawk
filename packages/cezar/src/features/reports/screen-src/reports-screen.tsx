import { useCallback } from 'react';
import {
  FileTextIcon,
  ListDetailScreen,
  pluginApiUrl,
  productCommand,
  type ListDetailItem,
} from '@hearsay-tools/squawk/cockpit-kit';
import type { Report, ReportsResponse } from '../contract.ts';

function titleOf(report: Report): string {
  return report.title || report.name.replace(/(.+)\.[^.]+$/, '$1');
}

function toListItem(report: Report): ListDetailItem {
  return {
    id: report.id,
    title: titleOf(report),
    subtitle: report.taskTitle,
    subtitleTo: `/tasks/${report.runId}`,
    timestamp: report.createdAt,
    badge: report.versionCount > 1 ? `${report.versionCount} versions` : undefined,
    previewUrl: pluginApiUrl(`/runs/${encodeURIComponent(report.runId)}/artifacts/${encodeURIComponent(report.id)}`),
    openTo: `/tasks/${report.runId}/report/${report.id}`,
    versionIds: report.versionIds,
  };
}

/** Reports screen implemented as one ready-made kit component (spike hearsay-tools/squawk#5394). */
export default function ReportsScreen() {
  const parseList = useCallback((json: unknown) => {
    const page = json as ReportsResponse;
    return { items: (page.reports ?? []).map(toListItem), nextCursor: page.nextCursor };
  }, []);

  const versionContentUrl = useCallback((item: ListDetailItem, versionId: string) => {
    const runId = item.subtitleTo?.replace(/^\/tasks\//, '') ?? '';
    return pluginApiUrl(`/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(versionId)}`);
  }, []);

  return (
    <ListDetailScreen
      route="reports"
      title="Reports"
      subtitle="Published HTML snapshots from tasks in this project."
      listLabel="Reports"
      listPath="/reports"
      cursorParam="before"
      searchParam="q"
      searchPlaceholder="Search reports or source tasks…"
      searchAriaLabel="Search reports"
      searchMaxLength={1000}
      parseList={parseList}
      liveTopicPrefix="reports:project:"
      liveStatePath="/reports/state"
      timestampPrefix="Published "
      itemIcon={<FileTextIcon />}
      emptyTitle="No published reports yet"
      emptyDescription={`Publish an HTML snapshot with ${productCommand()} artifact publish to list it here.`}
      emptyAction={{ label: 'Start a task', to: '/new' }}
      emptySearchTitle="No matching reports"
      emptySearchDescription="Try a different keyword or clear the search filter."
      loadMoreLabel="Load more reports"
      sparseSummary={(count, canPreview) =>
        `${count} published ${count === 1 ? 'report' : 'reports'}. ${canPreview ? 'Select a row to open full screen or preview beside the list.' : 'Select a report to open full screen.'}`}
      versionContentUrl={versionContentUrl}
    />
  );
}
