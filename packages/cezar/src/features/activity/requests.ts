import {
  activityRequestReadersSealed,
  registeredActivityRequestReaders,
  type ActivityRequestOptions,
  type ActivityRequestRead,
  type ActivityRequestStore,
} from '../../core/activity-requests-registry.ts';
import { runPluginSeam } from '../../core/registry.ts';

export type { ActivityRequestOptions, ActivityRequestRead, ActivityRequestStore };

/**
 * Open and recently closed requests (spec 2026-11-05-live-activity-view; spec 2026-12-03-task-actors
 * Decision 4). Delegates to registered `ActivityRequestReaderDefinition`s (`features/conversations/`).
 * When no reader is registered, returns an empty snapshot without importing any feature.
 */
export function readActivityRequests(store: ActivityRequestStore, options: ActivityRequestOptions): ActivityRequestRead {
  const read: ActivityRequestRead = { requests: [], closed: [], openLedgers: new Set() };
  if (!activityRequestReadersSealed()) return read;
  for (const reader of registeredActivityRequestReaders()) {
    const part = runPluginSeam('Activity request reader', reader.id, () => reader.read(store, options), undefined);
    if (!part) continue;
    read.requests.push(...part.requests);
    read.closed.push(...part.closed);
    for (const id of part.openLedgers) read.openLedgers.add(id);
  }
  read.requests.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.requestId.localeCompare(b.requestId));
  read.closed.sort((a, b) => a.observedAt.localeCompare(b.observedAt) || a.requestId.localeCompare(b.requestId));
  return read;
}
