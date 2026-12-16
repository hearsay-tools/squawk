export const REPORTS_QUERY_MAX = 1000;

export type ReportVersions = { id: string; versionIds: readonly string[] };

/** Find the grouped report whose latest snapshot or version history contains `reportId`. */
export function findReportById<T extends ReportVersions>(
  reports: readonly T[],
  reportId: string,
): T | undefined {
  return reports.find(report => report.id === reportId || (Array.isArray(report.versionIds) && report.versionIds.includes(reportId)));
}
