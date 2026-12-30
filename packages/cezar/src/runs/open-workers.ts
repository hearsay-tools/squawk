import { isOpenWorkerStatus } from '@open-mercato/cezar-contract/run-predicates';
import type { RunRecord } from './run-decode.ts';

interface OpenWorkerLink { id: string; parentId: string }

export function openWorkerLinks(runs: Iterable<RunRecord>): OpenWorkerLink[] {
  return [...runs].flatMap(({ id, delegation, archived, status }) =>
    delegation?.role === 'worker' && !archived && isOpenWorkerStatus(status) ? [{ id, parentId: delegation.parentRunId }] : []);
}

/** The worker ids of each root, sorted, so equal facts give equal answers. */
export function openWorkersByRoot(links: readonly OpenWorkerLink[]): Record<string, string[]> {
  const roots = new Map<string, string[]>();
  for (const { id, parentId } of links) {
    const ids = roots.get(parentId);
    if (ids) ids.push(id);
    else roots.set(parentId, [id]);
  }
  for (const ids of roots.values()) ids.sort();
  return Object.fromEntries(roots);
}
