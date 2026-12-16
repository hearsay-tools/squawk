/**
 * Workspace event publisher for the multi-host task index (`runs-index-events.ts`,
 * hearsay-tools/squawk#4541).
 *
 * - Emits `host-run-summary`, `host-run-deleted` (with a dedicated monotonic `seq`), and
 *   `host-usage` (unnumbered) exclusively to `?runs=summary` clients via
 *   `ServerWorkspaceSummaryFeedPort`.
 * - Emits `hosts-changed` on `workspaceEvents` for state/stale/loaded/membership transitions
 *   immediately and coalesces bursts of project changes and full-host snapshot replacements in one non-restarting
 *   window.
 */
import { randomUUID } from 'node:crypto';
import {
  HOSTS_CHANGED_EVENT,
  HOST_RUN_DELETED_EVENT,
  HOST_RUN_SUMMARY_EVENT,
  HOST_USAGE_EVENT,
  type HostsChangedEvent,
} from '@hearsay-tools/squawk/plugin/contract/hosts';
import type { ProcessUsage } from '@hearsay-tools/squawk/plugin/contract/runs';
import type {
  ServerWorkspaceEventsPort,
  ServerWorkspaceSummaryFeedPort,
} from '../../core/server-hook-registry.ts';
import type { HostIndexChange } from './runs-index-patch.ts';

function flattenAscii(value: string): string {
  // Flatten V8 ConsString (e.g. from `randomUUID()`) into a sequential 1-byte string once so
  // `JSON.stringify` of large index snapshots stays on V8's FastJsonStringifier path.
  return Buffer.from(value, 'utf8').toString('utf8');
}

function createNoopSummaryFeed(): ServerWorkspaceSummaryFeedPort {
  return {
    generation: flattenAscii(randomUUID()),
    emitSummary: () => undefined,
    hasSummarySubscribers: () => false,
  };
}

export class HostIndexEventPublisher {
  private readonly workspaceEvents: ServerWorkspaceEventsPort;
  private readonly summaryFeed: ServerWorkspaceSummaryFeedPort;
  private readonly flatGeneration: string;
  private readonly coalesceMs: number;

  private hostEventSeq = 0;
  private pendingHostIds = new Set<string>();
  private pendingStateChanged = false;
  private pendingIndexChanged = false;
  private pendingProjectsChanged = false;
  private coalesceTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    workspaceEvents: ServerWorkspaceEventsPort,
    coalesceMs: number,
    summaryFeed?: ServerWorkspaceSummaryFeedPort,
  ) {
    this.workspaceEvents = workspaceEvents;
    this.coalesceMs = coalesceMs;
    this.summaryFeed = summaryFeed ?? createNoopSummaryFeed();
    this.flatGeneration = flattenAscii(this.summaryFeed.generation);
  }

  get generation(): string {
    return this.flatGeneration;
  }

  currentEventSeq(): number {
    return this.hostEventSeq;
  }

  stop(): void {
    if (this.coalesceTimer !== undefined) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = undefined;
    }
    this.pendingHostIds.clear();
    this.pendingStateChanged = false;
    this.pendingIndexChanged = false;
    this.pendingProjectsChanged = false;
  }

  publishRowDelta(hostId: string, change: HostIndexChange): void {
    this.hostEventSeq += 1;
    if (!this.summaryFeed.hasSummarySubscribers()) return;
    if (change.type === 'run') {
      this.summaryFeed.emitSummary(
        HOST_RUN_SUMMARY_EVENT,
        JSON.stringify({ hostId, project: change.project, seq: this.hostEventSeq, run: change.run }),
      );
    } else {
      this.summaryFeed.emitSummary(
        HOST_RUN_DELETED_EVENT,
        JSON.stringify({ hostId, project: change.project, seq: this.hostEventSeq, id: change.id }),
      );
    }
  }

  publishUsageDelta(hostId: string, project: string, usage: Readonly<Record<string, ProcessUsage>>): void {
    if (!this.summaryFeed.hasSummarySubscribers()) return;
    this.summaryFeed.emitSummary(
      HOST_USAGE_EVENT,
      JSON.stringify({ hostId, project, usage }),
    );
  }

  emitImmediately(hostId: string, stateChanged: boolean, indexChanged: boolean): void {
    if (!stateChanged && !indexChanged) return;
    this.pendingHostIds.add(hostId);
    if (stateChanged) this.pendingStateChanged = true;
    if (indexChanged) this.pendingIndexChanged = true;
    this.flushPending();
  }

  scheduleCoalescedIndexEvent(hostId: string): void {
    this.pendingIndexChanged = true;
    this.scheduleFlush(hostId);
  }

  scheduleProjectsChanged(hostId: string): void {
    this.pendingProjectsChanged = true;
    this.scheduleFlush(hostId);
  }

  private scheduleFlush(hostId: string): void {
    this.pendingHostIds.add(hostId);
    if (this.coalesceMs <= 0) {
      this.flushPending();
      return;
    }
    if (this.coalesceTimer !== undefined) return;
    this.coalesceTimer = setTimeout(() => {
      this.coalesceTimer = undefined;
      this.flushPending();
    }, this.coalesceMs);
    this.coalesceTimer.unref();
  }

  private flushPending(): void {
    if (this.coalesceTimer !== undefined) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = undefined;
    }
    if (this.pendingHostIds.size === 0) return;
    const payload: HostsChangedEvent = {
      hostIds: [...this.pendingHostIds],
      stateChanged: this.pendingStateChanged,
      indexChanged: this.pendingIndexChanged,
      ...(this.pendingProjectsChanged ? { projectsChanged: true } : {}),
    };
    this.pendingHostIds.clear();
    this.pendingStateChanged = false;
    this.pendingIndexChanged = false;
    this.pendingProjectsChanged = false;
    this.workspaceEvents.emit(HOSTS_CHANGED_EVENT, payload);
  }
}
