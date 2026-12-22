import { REPORTS_QUERY_MAX } from './constants.ts';
import { z } from '@hearsay-tools/squawk/plugin';
import type { RunSummary } from '@hearsay-tools/squawk/plugin/feature';

/** The plugin owns the wire format. The cockpit checks parity without importing plugin code. */
export const reportsQuerySchema = z.object({
  q: z.string().max(REPORTS_QUERY_MAX).optional(),
  before: z.string().min(1).max(1024).optional(),
  limit: z.string().regex(/^(?:[1-9]|[1-9][0-9]|100)$/).transform(Number).optional(),
  runId: z.uuid().optional(),
}).strict();
export type ReportsQuery = z.infer<typeof reportsQuerySchema>;
export type ReportsMetadata = { runId: string; taskTitle: string; taskStatus: RunSummary['status'] };
export type Report = ReportsMetadata & {
  id: string; name: string; title: string; createdAt: string; size: number;
  groupKey: string; versionCount: number; versionIds: string[];
};
export type ReportsResponse = { reports: Report[]; nextCursor: string | null; total: number };
export type ReportsState = { epoch: string; generation: number; metadataGeneration: number };
export type ReportsFrame = ReportsState & (
  | { type: 'snapshot' }
  | { type: 'content' }
  | { type: 'metadata'; runs: ReportsMetadata[] }
);

export function reportTitle(row: { name: string; title?: string | undefined }): string {
  return row.title || row.name.replace(/(.+)\.[^.]+$/, '$1');
}
