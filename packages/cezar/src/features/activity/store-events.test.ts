import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activitySnapshotSchema, activityToolSchema } from '@open-mercato/cezar-contract/activity';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { UiToolItem } from '../../core/ui-events.ts';
import { readPersistedRuns, setRunStatus } from '../../runs/run-store.testkit.ts';
import type { RunLifecycle } from '../../runs/lifecycle.ts';
import { RunStore } from '../../runs/store.ts';
import { createClaudeUiState, mapClaudeMessage } from '../../runners/claude/claude-ui-mapper.ts';
import { makeUiSink } from '../../workflows/run/session-events.ts';
import { recordCutOffWork } from '../../workflows/run/cut-off-work.ts';
import { buildActivitySnapshot } from './read-model.ts';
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
    vi.restoreAllMocks();
    vi.useRealTimers();
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const shown = (tools: ToolActivityTracker, id = RUN) => {
    const snapshot = buildActivitySnapshot([{ projectId: 'shop', name: 'Shop', loaded: { store, isActive: () => true } }], { tools });
    return activitySnapshotSchema.parse(snapshot).projects[0]!.tasks.find(task => task.runId === id)!;
  };
  const message = (id: string, text: string) => ({ kind: 'message', role: 'assistant', id, text });

  it('times agent items and live deltas without writing the run or publishing a summary change', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const tracked = fixedTracker();
    tracked.attach(store);
    const changed = vi.fn();
    store.lifecycle.subscribe({ 'run.updated': changed });
    const secret = 'Zq7-session-secret-0123456789';
    store.redaction.registerSessionSecret(secret);
    const log = store.eventLog;
    const start = log.appendEvent(RUN, { type: 'item.started', item: message('m', '') });
    expect(shown(tracked).lastOutputAt).toBe(start.ts);
    vi.setSystemTime(NOW + 1);
    for (const delta of [secret.slice(0, 9), secret.slice(9)]) log.emitEphemeral(RUN, { type: 'item.delta', itemId: 'm', field: 'text', delta });
    expect(shown(tracked).lastOutputAt).toBe(new Date(NOW + 1).toISOString());
    expect(shown(tracked).outputs).toBeUndefined();
    vi.setSystemTime(NOW + 2);
    const text = `  \r\n ${'x'.repeat(150)}${secret} tail`;
    const reply = log.appendEvent(RUN, { type: 'item.completed', item: message('m', text) });
    const lines = [`${'x'.repeat(150)}[REDACTED]`];
    expect(shown(tracked)).toMatchObject({ lastOutputAt: reply.ts, outputs: lines });
    vi.setSystemTime(NOW + 3);
    const thought = log.appendEvent(RUN, { type: 'item.started', item: { kind: 'reasoning', id: 'r', text: 'private' } });
    expect(shown(tracked)).toMatchObject({ lastOutputAt: thought.ts, outputs: lines });
    vi.setSystemTime(NOW + 4);
    const call = log.emitEphemeral(RUN, { type: 'item.updated', item: tool('child', { parentItemId: 'spawn', title: 'Search' }) });
    expect(shown(tracked)).toMatchObject({ lastOutputAt: call.ts, outputs: ['Search', ...lines] });
    expect(store.getRun(RUN)?.lastOutput).toBeUndefined();
    expect(changed).not.toHaveBeenCalled();
  });

  describe('hidden thinking (hearsay-tools/squawk#6148)', () => {
    const at = (ms: number) => new Date(NOW + ms).toISOString();
    /** Both clocks are the test's: the wall clock and the monotonic one behind the rate limit. */
    const clocks = () => { vi.useFakeTimers({ toFake: ['Date', 'performance'] }); vi.setSystemTime(NOW); };

    it('moves the time of a task with no output by a recorded stream, and adds nothing else', () => {
      clocks();
      const tracked = fixedTracker();
      tracked.attach(store);
      const live = vi.fn();
      const wrote = vi.fn();
      tracked.onChange(live);
      store.lifecycle.subscribe({ 'run.event': wrote, 'run.updated': wrote });
      const seq = store.eventLog.appendEvent(OTHER, { type: 'note' }).seq;
      const seqOfRun = store.eventLog.emitEphemeral(RUN, { type: 'note' }).seq;
      wrote.mockClear();
      const history = store.eventLog.readEvents(RUN);
      const write = vi.spyOn(store, 'updateRun');

      let state = createClaudeUiState();
      let signals = 0;
      const recorded = readFileSync(new URL('../../runners/claude/__fixtures__/partial-thinking.ndjson', import.meta.url), 'utf8');
      const thinking = recorded.trim().split('\n').map(line => JSON.parse(line) as { type: string }).filter(frame => frame.type === 'stream_event');
      for (const frame of thinking) {
        const mapped = mapClaudeMessage(frame, state);
        state = mapped.state;
        if (mapped.thinking) { signals++; store.progress.note(RUN); }
      }
      expect(signals).toBeGreaterThan(1);
      expect(live).toHaveBeenCalledTimes(1);
      expect(shown(tracked).lastOutputAt).toBe(at(0));
      expect(shown(tracked).outputs).toBeUndefined();
      expect(shown(tracked, OTHER).lastOutputAt).toBeUndefined();
      expect(wrote).not.toHaveBeenCalled();
      store.eventLog.emitEphemeral(RUN, { type: 'turn.completed' });
      expect(write).not.toHaveBeenCalled();
      expect(store.eventLog.readEvents(RUN)).toEqual(history);
      expect(store.eventLog.emitEphemeral(RUN, { type: 'note' }).seq).toBe(seqOfRun + 2); // Only the turn end counted.
      expect(store.eventLog.appendEvent(OTHER, { type: 'note' }).seq).toBe(seq + 1);
    });

    it('leaves each checkpoint to the ordinary output around it', () => {
      clocks();
      const tracked = fixedTracker();
      tracked.attach(store);
      const log = store.eventLog;
      const saved = () => readPersistedRuns(dataDir).find(row => row.id === RUN)?.lastOutput;
      store.progress.note(RUN);
      vi.advanceTimersByTime(1_000);
      log.appendEvent(RUN, { type: 'item.completed', item: message('m', 'Hello') });
      vi.advanceTimersByTime(5_000);
      store.progress.note(RUN);
      expect(shown(tracked)).toMatchObject({ lastOutputAt: at(6_000), outputs: ['Hello'] });
      log.appendEvent(RUN, { type: 'turn.completed' });
      expect(saved()).toEqual({ at: at(1_000), lines: ['Hello'] });
      expect(shown(tracked).lastOutputAt).toBe(at(6_000));
      // A turn of hidden thinking alone saves nothing; the next output saves its own time.
      vi.advanceTimersByTime(5_000);
      store.progress.note(RUN);
      log.appendEvent(RUN, { type: 'turn.completed' });
      expect(saved()).toEqual({ at: at(1_000), lines: ['Hello'] });
      vi.advanceTimersByTime(1_000);
      log.appendEvent(RUN, { type: 'item.completed', item: tool('t') });
      log.appendEvent(RUN, { type: 'turn.completed' });
      expect(saved()).toEqual({ at: at(12_000), lines: ['Ran t', 'Hello'] });
    });

    it('never moves the time back when the wall clock does, and still takes ordinary output', () => {
      clocks();
      const tracked = fixedTracker();
      tracked.attach(store);
      store.eventLog.appendEvent(RUN, { type: 'item.completed', item: message('m', 'Hello') });
      vi.advanceTimersByTime(10_000);
      store.progress.note(RUN);
      vi.setSystemTime(NOW + 2_000);
      vi.advanceTimersByTime(5_000);
      store.progress.note(RUN);
      expect(shown(tracked).lastOutputAt).toBe(at(10_000));
      store.eventLog.appendEvent(RUN, { type: 'item.completed', item: message('next', 'Later') });
      expect(shown(tracked)).toMatchObject({ lastOutputAt: at(10_000), outputs: ['Later', 'Hello'] });
      vi.setSystemTime(NOW + 60_000);
      vi.advanceTimersByTime(5_000);
      store.progress.note(RUN);
      expect(shown(tracked).lastOutputAt).toBe(at(65_000));
    });

    it('is gone after a restart and starts nothing for a stopped, foreign or detached run', () => {
      clocks();
      const tracked = fixedTracker();
      const detach = tracked.attach(store);
      store.eventLog.appendEvent(RUN, { type: 'item.completed', item: message('m', 'Hello') });
      store.eventLog.appendEvent(RUN, { type: 'turn.completed' });
      vi.advanceTimersByTime(5_000);
      store.progress.note(RUN);
      const reader = RunStore.open(dataDir);
      try {
        const local = fixedTracker();
        local.attach(reader);
        reader.progress.note(RUN);
        expect(local.output(RUN)).toBeUndefined();
      } finally { reader.close(); }
      store.move(OTHER, 'cancel', {});
      store.progress.note(OTHER);
      expect(tracked.output(OTHER)).toBeUndefined();
      detach();
      vi.advanceTimersByTime(5_000);
      store.progress.note(RUN);
      expect(tracked.output(RUN)).toBeUndefined();
      store.close();
      store = RunStore.open(dataDir, { keepLive: true });
      const next = fixedTracker();
      next.attach(store);
      expect(shown(next)).toMatchObject({ lastOutputAt: at(0), outputs: ['Hello'] });
    });
  });

  it('times deltas by their open agent item, never by field, before start or after completion', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let now = NOW;
    const tracked = fixedTracker();
    tracked.attach(store);
    const log = store.eventLog;
    const delta = (itemId: string, field: string) => {
      vi.setSystemTime(++now);
      return log.emitEphemeral(RUN, { type: 'item.delta', itemId, field, delta: 'private' });
    };
    for (const item of [tool('t'), message('m', 'Hello'), { kind: 'reasoning', id: 'r', text: 'private' }]) {
      const before = tracked.output(RUN);
      delta(item.id, 'text');
      expect(tracked.output(RUN)).toEqual(before);
      log.appendEvent(RUN, { type: 'item.started', item });
      const lines = tracked.output(RUN)?.lines;
      for (const field of ['text', 'reasoning', 'output']) {
        const { ts } = delta(item.id, field);
        expect(tracked.output(RUN)).toEqual({ at: ts, lines });
      }
      const end = log.appendEvent(RUN, { type: 'item.completed', item });
      delta(item.id, 'text');
      expect(tracked.output(RUN)?.at).toBe(end.ts);
    }
  });

  it('promotes one line per item, even if an older tool ends last, and keeps only three valid lines', () => {
    const tracked = new ToolActivityTracker();
    tracked.attach(store);
    const log = store.eventLog;
    log.appendEvent(RUN, { type: 'item.started', item: tool('old', { title: 'Start\rhidden' }) });
    log.appendEvent(RUN, { type: 'item.started', item: { ...message('m', 'Hello\u2028hidden'), parentItemId: 'spawn' } });
    expect(shown(tracked).outputs).toEqual(['Hello', 'Start']);
    log.emitEphemeral(RUN, { type: 'item.updated', item: tool('old', { title: 'Renamed\u2029hidden' }) });
    log.appendEvent(RUN, { type: 'item.completed', item: message('m', 'Final\rhidden') });
    log.appendEvent(RUN, { type: 'item.started', item: tool('new') });
    log.appendEvent(RUN, { type: 'item.completed', item: tool('old', { title: '', status: TOOL_STATUS.completed }) });
    expect(shown(tracked)).toMatchObject({ outputs: ['Renamed', 'Ran new', 'Final'], tool: { title: 'Ran new' } });
    log.appendEvent(RUN, { type: 'item.completed', item: message('other', 'More') });
    log.appendEvent(RUN, { type: 'item.completed', item: message('blank', '  \n ') });
    expect(shown(tracked).outputs).toEqual(['More', 'Renamed', 'Ran new']);
  });

  it('ignores user items and their deltas, hooks, usage, lifecycle, conversation and synthetic or late events', () => {
    const tracked = fixedTracker();
    tracked.attach(store);
    const log = store.eventLog;
    log.appendEvent(RUN, { type: 'item.started', item: { ...message('u', 'Question'), role: 'user' } });
    log.emitEphemeral(RUN, { type: 'item.delta', field: 'text', itemId: 'u', delta: 'more' });
    log.appendEvent(RUN, { type: 'item.completed', item: { kind: 'hook', id: 'h' } });
    log.appendEvent(RUN, { type: 'item.updated', item: tool('late'), late: true });
    log.appendEvent(RUN, { type: 'item.completed', item: tool('cut') }, { synthetic: true });
    for (const type of ['usage.updated', 'lifecycle', 'conversation', 'text', 'tool-call']) log.appendEvent(RUN, { type, text: 'ignore' });
    expect(shown(tracked).lastOutputAt).toBeUndefined();
    expect(shown(tracked).outputs).toBeUndefined();
  });

  it('keeps quiet output while waiting without extending the tool or its rate', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const tracked = fixedTracker();
    tracked.attach(store);
    const end = store.eventLog.appendEvent(RUN, { type: 'item.completed', item: tool('old', { status: TOOL_STATUS.completed }) });
    setRunStatus(store, RUN, RUN_STATUS.waiting);
    vi.setSystemTime(NOW + 120_000);
    const task = shown(tracked);
    expect(task).toMatchObject({ lastOutputAt: end.ts, outputs: ['Ran old'] });
    expect(task.tool).toBeUndefined();
    expect(task.rate.every(n => n === 0)).toBe(true);
  });

  it('prefers newer saved output and carries its lines into subsequent live reasoning', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const tracked = fixedTracker();
    tracked.attach(store);
    const log = store.eventLog;
    log.appendEvent(RUN, { type: 'item.started', item: message('m', 'Local') });
    const at = new Date(NOW + 1).toISOString();
    store.updateRun(RUN, { lastOutput: { at, lines: ['Newer'] } });
    log.appendEvent(RUN, { type: 'item.completed', item: message('m', 'Old') });
    expect(shown(tracked)).toMatchObject({ lastOutputAt: at, outputs: ['Newer'] });
    vi.setSystemTime(NOW + 2);
    const thought = log.appendEvent(RUN, { type: 'item.started', item: { kind: 'reasoning', id: 'r' } });
    expect(shown(tracked)).toMatchObject({ lastOutputAt: thought.ts, outputs: ['Newer'] });
  });

  it('keeps the previous session’s line when the new session reuses an item id', () => {
    const tracked = fixedTracker();
    tracked.attach(store);
    const log = store.eventLog;
    log.appendEvent(RUN, { type: 'item.completed', item: message('m', 'First') });
    log.appendEvent(RUN, { type: 'session.started' });
    log.appendEvent(RUN, { type: 'item.completed', item: message('m', 'Second') });
    expect(shown(tracked).outputs).toEqual(['Second', 'First']);
  });

  it.each(['turn-end', 'turn.completed'])('commits once on %s, keeps the stream open and skips empty turns', type => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const tracked = fixedTracker();
    tracked.attach(store);
    const changed = vi.fn();
    store.lifecycle.subscribe({ 'run.updated': changed });
    const log = store.eventLog;
    const first = log.appendEvent(RUN, { type: 'item.started', item: message('m', 'Hello') });
    log.appendEvent(RUN, { type });
    const persisted = () => readPersistedRuns(dataDir).find(row => row.id === RUN)?.lastOutput;
    expect(persisted()).toEqual({ at: first.ts, lines: ['Hello'] });
    for (const boundary of ['turn-end', 'turn.completed', 'turn.started', 'turn.completed']) log.appendEvent(RUN, { type: boundary });
    expect(changed).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW + 100);
    const delta = log.emitEphemeral(RUN, { type: 'item.delta', field: 'text', itemId: 'm', delta: ' more' });
    expect(shown(tracked)).toMatchObject({ lastOutputAt: delta.ts, outputs: ['Hello'] });
    expect(changed).toHaveBeenCalledTimes(1);
    log.appendEvent(RUN, { type });
    expect(persisted()).toEqual({ at: delta.ts, lines: ['Hello'] });
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('restores waiting and running tasks and checkpoints reasoning alone without losing the saved lines', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const tracked = fixedTracker();
    tracked.attach(store);
    for (const id of [RUN, OTHER]) {
      store.eventLog.appendEvent(id, { type: 'item.completed', item: message('m', 'Saved') });
      store.eventLog.appendEvent(id, { type: 'turn.completed' });
    }
    setRunStatus(store, OTHER, RUN_STATUS.waiting);
    store.eventLog.appendEvent(RUN, { type: 'item.started', item: message('next', 'Unfinished') });
    store.close();
    expect(tracked.output(RUN)).toBeUndefined();
    store = RunStore.open(dataDir, { keepLive: true });
    tracked.attach(store);
    const saved = { lastOutputAt: new Date(NOW).toISOString(), outputs: ['Saved'] };
    expect(shown(tracked)).toMatchObject({ ...saved, status: RUN_STATUS.running });
    expect(shown(tracked, OTHER)).toMatchObject({ ...saved, status: RUN_STATUS.waiting });
    vi.setSystemTime(NOW + 1);
    const thought = store.eventLog.appendEvent(RUN, { type: 'item.started', item: { kind: 'reasoning', id: 'r' } });
    expect(shown(tracked)).toMatchObject({ lastOutputAt: thought.ts, outputs: ['Saved'] });
    store.eventLog.appendEvent(RUN, { type: 'turn-end' });
    expect(store.getRun(RUN)?.lastOutput).toEqual({ at: thought.ts, lines: ['Saved'] });
  });

  it('reads the other owner’s checkpoint but never writes for that owner', () => {
    const tracked = fixedTracker();
    tracked.attach(store);
    store.eventLog.appendEvent(RUN, { type: 'item.completed', item: message('m', 'Owner') });
    store.eventLog.appendEvent(RUN, { type: 'turn-end' });
    store.persistence.flush();
    const reader = RunStore.open(dataDir);
    try {
      const local = fixedTracker();
      local.attach(reader);
      expect(reader.claims.runOwnership(RUN)).toBe('foreign');
      const write = vi.spyOn(reader, 'updateRun');
      reader.eventLog.emitEphemeral(RUN, { type: 'item.updated', item: message('m', 'Not ours') });
      reader.eventLog.emitEphemeral(RUN, { type: 'turn-end' });
      expect(write).not.toHaveBeenCalled();
      const snapshot = buildActivitySnapshot([{ projectId: 'shop', name: 'Shop', loaded: { store: reader, isActive: () => false } }], { tools: local });
      expect(snapshot.projects[0]?.tasks.find(task => task.runId === RUN)?.outputs).toEqual(['Owner']);
    } finally { reader.close(); }
  });

  it.each(['end_turn', 'error'] as const)('saves the last flushed delta on session close (%s) even without a turn boundary', reason => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const tracked = fixedTracker();
    tracked.attach(store);
    const sink = makeUiSink({ store }, RUN, 'task');
    const changed = vi.fn();
    store.lifecycle.subscribe({ 'run.updated': changed });
    sink.handle({ type: 'item.started', item: { kind: 'message', role: 'assistant', id: 'm', text: 'Start' } });
    sink.handle({ type: 'item.delta', itemId: 'm', field: 'text', delta: ' text' });
    vi.setSystemTime(NOW + 1);
    sink.sessionEnded(reason, reason === 'error' ? 'failed' : undefined);
    expect(store.getRun(RUN)?.lastOutput).toEqual({ at: new Date(NOW + 1).toISOString(), lines: ['Start'] });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('tracks live output after a conflict but never writes a quarantined run', () => {
    const tracked = fixedTracker();
    tracked.attach(store);
    store.eventLog.emitEphemeral(RUN, { type: 'item.started', item: message('m', 'Before') });
    const run = store.getRun(RUN)!;
    vi.spyOn(store.claims, 'runOwnership').mockReturnValue('quarantined');
    (store.lifecycle as RunLifecycle).publish('run.updated', { run, before: run, source: 'conflict' });
    const write = vi.spyOn(store, 'updateRun');
    const after = store.eventLog.emitEphemeral(RUN, { type: 'item.updated', item: tool('after') });
    store.eventLog.emitEphemeral(RUN, { type: 'turn-end' });
    expect(shown(tracked)).toMatchObject({ lastOutputAt: after.ts, outputs: ['Ran after'], tool: { title: 'Ran after' } });
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['thrown', 'refused'])('warns once for a %s write without retrying on the second boundary or blocking a stop', failure => {
    const tracked = fixedTracker();
    tracked.attach(store);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const write = vi.spyOn(store, 'updateRun').mockImplementation(() => {
      if (failure === 'thrown') throw new Error('unavailable');
      return undefined;
    });
    store.eventLog.appendEvent(RUN, { type: 'item.completed', item: message('m', 'Visible') });
    store.eventLog.appendEvent(RUN, { type: 'turn.completed' });
    store.eventLog.appendEvent(RUN, { type: 'turn-end' });
    expect(write).toHaveBeenCalledTimes(1);
    expect(shown(tracked).outputs).toEqual(['Visible']);
    store.eventLog.appendEvent(RUN, { type: 'item.started', item: tool('a') });
    store.move(RUN, 'cancel', {});
    expect(write).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(RUN));
    expect(store.getRun(RUN)?.status).toBe(RUN_STATUS.cancelled);
    expect(tracked.output(RUN)).toBeUndefined();
    expect(tracked.read(RUN, NOW)).toBeUndefined();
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
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const tracked = fixedTracker();
    tracked.attach(store);
    store.eventLog.appendEvent(RUN, { type: 'item.started', item: tool('a') });
    store.move(RUN, 'cancel', {});
    expect(store.getRun(RUN)?.lastOutput?.lines).toEqual(['Ran a']);
    expect(tracked.output(RUN)).toBeUndefined();
    // The cancelled session still reports a tool after the stop.
    store.eventLog.appendEvent(RUN, { type: 'item.started', item: tool('late') });
    expect(tracked.read(RUN, NOW)).toBeUndefined();
    setRunStatus(store, RUN, RUN_STATUS.running);
    expect(tracked.read(RUN, NOW)).toBeUndefined();
    expect(shown(tracked).outputs).toEqual(['Ran a']);
    store.eventLog.appendEvent(RUN, { type: 'item.started', item: tool('new') });
    expect(shown(tracked).outputs).toEqual(['Ran new', 'Ran a']);
    expect(tracked.read(RUN, NOW)?.tool?.title).toBe('Ran new');
    expect(calls(tracked, RUN)).toBe(1);
  });
});
