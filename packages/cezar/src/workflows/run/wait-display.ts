import {
  waitDisplayRowSchema,
  type PluginWaitEntry,
  type Wait,
  type WaitDisplay,
  type WaitDisplayRow,
} from '@open-mercato/cezar-contract/waits';
import type { RunLookup } from '../../runs/ports.ts';
import type { RunRecord } from '../../runs/store.ts';
import { waitKindForWait, waitKindsSealed, type WaitDisplayContext, type WaitKindRow } from './wait-kind-registry.ts';

const IN_FLIGHT_STATUSES = new Set<RunRecord['status']>(['running', 'queued', 'waiting']);
const DISPLAY_LABEL_MAX = 240;
const DISPLAY_ERROR_MAX = 1024;
/** Covers `WAIT_LIMIT` (16) open waits × 32 targets each without dropping built-in targets. */
const DISPLAY_OPEN_MAX = 512;
const DISPLAY_SETTLED_MAX = 8;

/** Clip display text to schema bounds, trimming whitespace and appending an ellipsis when truncated. */
export function clipDisplayText(text: string, max = DISPLAY_LABEL_MAX): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

/** Owed result wording shared across wait kinds. */
export function owedDisplayLabel(prefix: string, run: Pick<RunRecord, 'status'>): string {
  const owed = run.status === 'failed'
    ? 'not delivered; Continue delivers it, Stop discards it'
    : run.status === 'running'
      ? 'current turn still working'
      : 'waiting for capacity';
  return clipDisplayText(`${prefix} — ${owed}`);
}

/** Display title of a run, matching the cockpit's `runTitle` rule (hearsay-tools/squawk#5421). */
export function displayRunTitle(run: Pick<RunRecord, 'title' | 'titleSummary' | 'titleOrigin'>): string {
  const summary = run.titleSummary;
  if (summary === undefined) return run.title;
  const protectedTitle = run.titleOrigin === 'user' || run.titleOrigin === 'marker';
  return !protectedTitle && /[.!?][A-Z]/.test(summary) ? run.title : summary;
}

/** Default projection for a plugin wait (used both by plugins without a custom `describe` and by
 *  unregistered stored plugin waits whose plugin is no longer loaded). */
export function describePluginWait(wait: PluginWaitEntry, context: WaitDisplayContext): WaitDisplayRow[] {
  if (context.settled) return [];
  const rawSummary = wait.summary.trim() || `${wait.pluginKind} wait`;
  const summary = clipDisplayText(rawSummary);
  return [{
    id: wait.id,
    waitId: wait.id,
    icon: 'plugin',
    slot: 'plugin-wait-status',
    kind: 'plugin',
    label: context.owed ? owedDisplayLabel(summary, context.run) : summary,
    ...(context.owed ? { owed: true } : wait.deadline ? { at: wait.deadline } : {}),
  }];
}

function isStoredPluginWait(wait: Wait): wait is PluginWaitEntry {
  return 'pluginKind' in wait;
}

function owesResult(wait: Wait): boolean {
  const row = waitKindForWait(wait);
  if (!row) return isStoredPluginWait(wait);
  return row.displayOwesResult ?? row.isPlugin === true;
}

function describeOne(wait: Wait, context: WaitDisplayContext): WaitDisplayRow[] {
  const row = waitKindForWait(wait);
  const describe = row?.describe ?? (isStoredPluginWait(wait) ? (entry, ctx) => describePluginWait(entry as PluginWaitEntry, ctx) : undefined);
  if (!describe) return [];
  try {
    const raw = describe(wait, context);
    if (!Array.isArray(raw)) return [];
    const performed = !context.settled && row?.act !== undefined;
    const valid: WaitDisplayRow[] = [];
    for (const item of raw) {
      const parsed = waitDisplayRowSchema.safeParse(item);
      if (!parsed.success) continue;
      const { actions: _actions, ...bare } = parsed.data;
      valid.push(performed ? parsed.data : bare);
    }
    return valid;
  } catch {
    // Isolate a broken plugin descriptor so one wait never breaks run reads.
    return [];
  }
}

function rowSortKey(row: WaitDisplayRow): number {
  if (row.owed) return Number.NEGATIVE_INFINITY;
  if (!row.at) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(row.at);
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

function selectSettledWaits(open: readonly Wait[], settledPool: readonly Wait[], hasError: boolean): Wait[] {
  const openKinds = new Set(open.map(wait => waitKindForWait(wait)?.kind).filter((kind): kind is string => kind !== undefined));
  const latestByKind = new Map<string, { order: number; wait: Wait }>();
  for (const wait of settledPool) {
    const kindRow: WaitKindRow | undefined = waitKindForWait(wait);
    const policy = kindRow?.displayLastSettled;
    if (!kindRow || !policy) continue;
    if (openKinds.has(kindRow.kind)) continue;
    if (hasError && policy.clearedByError) continue;
    latestByKind.set(kindRow.kind, { order: policy.order, wait });
  }
  return [...latestByKind.values()].sort((a, b) => a.order - b.order).map(item => item.wait);
}

function selectWaitsForDisplay(run: RunRecord) {
  const listed = Array.isArray(run.waits) ? run.waits : [];
  const inFlight = IN_FLIGHT_STATUSES.has(run.status);
  const open = listed.filter(wait =>
    wait.phase === 'open'
      ? inFlight
      : wait.phase === 'resolved' && owesResult(wait) && (inFlight || run.status === 'failed'),
  );
  const suppressError = open.some(wait => waitKindForWait(wait)?.displayLastSettled?.clearedByError === true);
  const error = suppressError ? undefined : run.lastWaitsError;
  const settledPool = [
    ...(Array.isArray(run.lastWaits) ? run.lastWaits : []),
    ...listed.filter(wait => !open.includes(wait) && wait.phase !== 'open'),
  ];
  const settled = selectSettledWaits(open, settledPool, Boolean(error));
  return { open, settled, error };
}

interface OpenRow {
  readonly wait: Wait;
  readonly row: WaitDisplayRow;
}

function displayContext(run: RunRecord, store: RunLookup | undefined) {
  return {
    run,
    store,
    clip: clipDisplayText,
    owedLabel: (prefix: string) => owedDisplayLabel(prefix, run),
    titleOf: displayRunTitle,
  };
}

/** Every open row with the wait that described it, in display order and before the wire cap. */
function describeOpenRows(run: RunRecord, store: RunLookup | undefined, open: readonly Wait[]): OpenRow[] {
  const shared = displayContext(run, store);
  return open
    .flatMap(wait => describeOne(wait, { ...shared, settled: false, owed: wait.phase === 'resolved' }).map(row => ({ wait, row })))
    .sort((a, b) => rowSortKey(a.row) - rowSortKey(b.row));
}

/**
 * The rows `run.waitDisplay` lists as open for the wait `waitId`, as its own kind described them.
 * Empty when the display does not list that wait as open. A row action runs only against these.
 */
export function openRowsOfWait(run: RunRecord, waitId: string, store?: RunLookup): WaitDisplayRow[] {
  if (!waitKindsSealed()) return [];
  return describeOpenRows(run, store, selectWaitsForDisplay(run).open)
    .slice(0, DISPLAY_OPEN_MAX)
    .filter(entry => entry.wait.id === waitId)
    .map(entry => entry.row);
}

/**
 * Project a run's open waits, owed results, last settled results, and retained error into
 * schema-validated display rows at read time (hearsay-tools/squawk#5421). Never persisted.
 */
export function projectWaitDisplay(run: RunRecord, store?: RunLookup): WaitDisplay | undefined {
  if (!waitKindsSealed()) return undefined;
  const { open, settled, error } = selectWaitsForDisplay(run);
  const allOpenRows = describeOpenRows(run, store, open).map(entry => entry.row);
  const openRows = allOpenRows.slice(0, DISPLAY_OPEN_MAX);
  const openTruncated = allOpenRows.length > DISPLAY_OPEN_MAX ? allOpenRows.length - DISPLAY_OPEN_MAX : undefined;
  const shared = displayContext(run, store);
  const settledRows = settled
    .flatMap(wait => describeOne(wait, { ...shared, settled: true, owed: false }))
    .slice(0, DISPLAY_SETTLED_MAX);
  const clippedError = error ? clipDisplayText(error, DISPLAY_ERROR_MAX) : undefined;
  if (openRows.length === 0 && settledRows.length === 0 && !clippedError) return undefined;
  return {
    open: openRows,
    ...(openTruncated !== undefined ? { openTruncated } : {}),
    settled: settledRows,
    ...(clippedError ? { error: clippedError } : {}),
  };
}
