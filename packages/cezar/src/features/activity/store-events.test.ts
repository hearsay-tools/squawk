import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { activityToolSchema } from '@open-mercato/cezar-contract/activity';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { UiToolItem } from '../../core/ui-events.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { RunStore } from '../../runs/store.ts';
import { recordCutOffWork } from '../../workflows/run/cut-off-work.ts';
import { ToolActivityTracker } from './tool-activity.ts';

const TOOL_STATUS = activityToolSchema.shape.status.enum;
/** A running run in `store`; returns its id. */
const runningRun = (store: RunStore, title = 'Task'): string => {
  const run = store.createRun({ title, workflow: 'build', task: 't', steps: [] });
  setRunStatus(store, run.id, RUN_STATUS.running);
  return run.id;
};
const tool = (id: string, over: Partial<UiToolItem> = {}): UiToolItem =>
  ({ kind: 'tool', id, name: 'Bash', toolKind: 'execute', title: `Ran ${id}`, status: TOOL_STATUS.running, ...over });
/** A fixed time 3 ms before a second ends (epoch ms): the tracker records and every read stays in that second. */
const NOW = 1_797_847_256_997;
/** A tracker that records on the fixed clock; tests read it at `NOW` too. */
const fixedTracker = () => new ToolActivityTracker({ now: () => NOW });
const calls = (tracked: ToolActivityTracker, runId: string) => tracked.read(runId, NOW)?.rate.reduce((sum, count) => sum + count, 0);

/** Activity reads a real store's published events (spec 2026-12-12-empty-layer-baseline, S2):
 *  the redacted `run.event`, persisted and live-only, never the session and never history. */
describe('tool activity from a real run store', () => {
  let dataDir: string;
  let store: RunStore;
  let RUN: string;
  let OTHER: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'cez-activity-store-'));
    store = RunStore.open(dataDir);
    RUN = runningRun(store);
    OTHER = runningRun(store, 'Other');
  });
  afterEach(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('takes persisted and live-only tool events, redacted before the clamp, so no part of a secret at the boundary stays', () => {
    const tracked = fixedTracker();
    tracked.attach(store);
    const secret = 'Zq7-session-secret-0123456789';
    store.redaction.registerSessionSecret(secret);
    store.eventLog.appendEvent(RUN, { type: 'item.started', item: tool('a', { title: `${'x'.repeat(150)}${secret} tail` }) });
    expect(tracked.read(RUN, NOW)?.tool?.title).toBe(`${'x'.repeat(150)}[REDACTED]`);
    // A streamed update whose shape did not change goes out live only; it still names the tool.
    store.eventLog.emitEphemeral(RUN, { type: 'item.updated', item: tool('a', { title: `Ran curl -H ${secret}` }) });
    expect(tracked.read(RUN, NOW)?.tool?.title).toBe('Ran curl -H [REDACTED]');
    expect(calls(tracked, RUN)).toBe(1);
  });

  it('counts a declined end the session sent, never the declined ends a restart writes for cut-off work', () => {
    const tracked = fixedTracker();
    tracked.attach(store);
    store.eventLog.appendEvent(RUN, { type: 'item.started', stepId: 's1', item: tool('cut') });
    store.eventLog.appendEvent(RUN, { type: 'item.completed', stepId: 's1', item: tool('refused', { status: TOOL_STATUS.declined }) });
    expect(tracked.read(RUN, NOW)?.tool).toMatchObject({ title: 'Ran refused', status: TOOL_STATUS.declined });
    expect(calls(tracked, RUN)).toBe(2);

    const before = tracked.read(RUN, NOW);
    expect(recordCutOffWork(store, RUN)).toEqual({ tools: ['Bash: Ran cut'] });
    // The saved end is the same as any other: only the published event says Squawk wrote it.
    expect(store.eventLog.readEvents(RUN).at(-1)).toMatchObject({ type: 'item.completed', item: { id: 'cut', status: TOOL_STATUS.declined } });
    expect(store.eventLog.readEvents(RUN).at(-1)).not.toHaveProperty('synthetic');
    expect(tracked.read(RUN, NOW)).toEqual(before);
  });

  it('starts empty after a restart: no replay of the saved log and no count of its cut-off ends', () => {
    store.eventLog.appendEvent(RUN, { type: 'item.started', stepId: 's1', item: tool('a') });
    store.close();
    store = RunStore.open(dataDir);
    const tracked = fixedTracker();
    tracked.attach(store);
    setRunStatus(store, RUN, RUN_STATUS.running);
    expect(tracked.read(RUN, NOW)).toBeUndefined();
    recordCutOffWork(store, RUN);
    expect(tracked.read(RUN, NOW)).toBeUndefined();
    store.eventLog.appendEvent(RUN, { type: 'item.started', stepId: 's2', item: tool('b') });
    expect(tracked.read(RUN, NOW)?.tool?.title).toBe('Ran b');
  });

  it('keeps two stores apart and drops only the closed store’s runs; later events of that store change nothing', () => {
    const otherDir = mkdtempSync(join(tmpdir(), 'cez-activity-store-'));
    const other = RunStore.open(otherDir);
    const elsewhere = runningRun(other, 'Elsewhere');
    try {
      const tracked = fixedTracker();
      tracked.attach(store);
      tracked.attach(other);
      store.eventLog.appendEvent(RUN, { type: 'item.started', item: tool('a') });
      other.eventLog.appendEvent(elsewhere, { type: 'item.started', item: tool('b') });
      store.eventLog.appendEvent(OTHER, { type: 'item.started', item: tool('c') });

      other.close();
      expect(tracked.read(elsewhere, NOW)).toBeUndefined();
      expect(tracked.read(RUN, NOW)?.tool?.title).toBe('Ran a');
      expect(tracked.read(OTHER, NOW)?.tool?.title).toBe('Ran c');
    } finally {
      other.close();
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it('hides a delayed tool event of a stopped run, and shows a resumed run only its new tools', () => {
    const tracked = fixedTracker();
    tracked.attach(store);
    store.eventLog.appendEvent(RUN, { type: 'item.started', item: tool('a') });
    setRunStatus(store, RUN, RUN_STATUS.cancelled);
    // The cancelled session still reports a tool after the stop.
    store.eventLog.appendEvent(RUN, { type: 'item.started', item: tool('late') });
    expect(tracked.read(RUN, NOW)).toBeUndefined();
    setRunStatus(store, RUN, RUN_STATUS.running);
    expect(tracked.read(RUN, NOW)).toBeUndefined();
    store.eventLog.appendEvent(RUN, { type: 'item.started', item: tool('new') });
    expect(tracked.read(RUN, NOW)?.tool?.title).toBe('Ran new');
    expect(calls(tracked, RUN)).toBe(1);
  });
});
