import { BUILT_IN_RUNNER_IDS } from '../../core/built-in-runner-ids.testkit.ts';
import { readFileSync } from 'node:fs';
import { runnerGolden } from '../../core/runner-golden.testkit.ts';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { activityToolSchema } from '@open-mercato/cezar-contract/activity';
import type { UiEvent } from '../../core/ui-events.ts';
import { z } from 'zod';
import { createClaudeUiState, mapClaudeMessage } from '../../runners/claude/claude-ui-mapper.ts';
import { createOpencodeUiState, mapOpencodeEvent, opencodeSessionStarted, opencodeTurnStarted, STATUS_MAP as OPENCODE_TOOL_STATUS_MAP, type OpencodeUiMapperState } from '../../runners/opencode/opencode-ui-mapper.ts';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { fileTool } from '../../runs/stage-files.ts';
import { RunLifecycle } from '../../runs/lifecycle.ts';
import { UiEventSink } from '../../runs/ui-event-sink.ts';
import { ToolActivityTracker } from './tool-activity.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'runners');
const NOW = Date.parse('2026-11-05T12:00:00.000Z');
const AT = new Date(NOW).toISOString();
/** The contract's tool statuses, named through the schema. */
const TOOL_STATUS = activityToolSchema.shape.status.enum;
/** OpenCode's own tool states on the wire. */
const WIRE_TOOL_STATUS = z.enum(Object.keys(OPENCODE_TOOL_STATUS_MAP)).enum;

/**
 * One golden for each runner (`runnerGolden(runner, 'toolActivity')`): the fixture whose events its
 * mapper emits (each mapper's own test holds the replay equal to `<fixture>.expected.json`), and what
 * the tracker must show after them.
 */
function golden(runner: string) {
  const { fixture, calls, latest } = runnerGolden(runner, 'toolActivity');
  return { fixture: `${runner}/__fixtures__/${fixture}`, calls, latest };
}

function events(fixture: string): UiEvent[] {
  return JSON.parse(readFileSync(join(FIXTURES, `${fixture}.expected.json`), 'utf8')) as UiEvent[];
}

/**
 * `tracker`, attached to a run store whose run `runId` runs. `publish` sends one event as the store
 * does: a persisted or an ephemeral event, on its lifecycle.
 */
function attached(tracker: ToolActivityTracker, runId = 'run-1', now = () => NOW) {
  const lifecycle = new RunLifecycle();
  tracker.attach({ lifecycle, getRun: (id: string) => makeRunRecord({ id, status: RUN_STATUS.running }) } as never);
  let seq = 0;
  const publish = (event: UiEvent | Parameters<ConstructorParameters<typeof UiEventSink>[0]['persist']>[0]) => lifecycle.publish('run.event', { runId, event: { ...event, seq: ++seq, ts: new Date(now()).toISOString() } as never });
  /** A UI event sink as a run's session builds it, writing through that store. */
  const sink = () => new UiEventSink({ persist: publish, emitLive: publish });
  return { publish, sink };
}

/** Feed `fixture` through a UI event sink as a run's session does, the tracker reading the store. */
function track(fixture: string, runId = 'run-1'): ToolActivityTracker {
  const tracker = new ToolActivityTracker({ now: () => NOW });
  const sink = attached(tracker, runId).sink();
  for (const event of events(fixture)) sink.handle(event);
  sink.sessionEnded('end_turn');
  return tracker;
}

/** Flush each chunk on its own tick so neither a prior start nor a later completion can mask a missed delta. */
function checkDeltas(input: UiEvent[]): number {
  let now = NOW;
  const tracker = new ToolActivityTracker({ now: () => now });
  const sink = attached(tracker, 'run-1', () => now).sink();
  let count = 0;
  for (const event of input) {
    now++;
    sink.handle(event);
    if (event.type !== 'item.delta') continue;
    const lines = tracker.output('run-1')?.lines;
    sink.flushAll();
    expect(tracker.output('run-1'), `${event.itemId} (${event.field})`).toEqual({ at: new Date(now).toISOString(), lines });
    count++;
  }
  return count;
}

describe('tool activity from each runner’s mapper output', () => {
  it.each(BUILT_IN_RUNNER_IDS)('%s: the first-file probe sees completed edits or commands by kind', runner => {
    const finished = events(golden(runner).fixture).filter(event => event.type === 'item.completed');
    const kinds = finished.flatMap(event => fileTool(event)?.toolKind ?? []);
    expect(kinds).toContain(runner === 'omp' ? 'edit' : 'execute');
    expect(kinds.every(kind => kind === 'edit' || kind === 'execute')).toBe(true);
  });

  it.each(BUILT_IN_RUNNER_IDS)('%s: its tool items reach the tracker through the UI event sink and the store', (runner) => {
    const { fixture, calls, latest } = golden(runner);
    const tracker = track(fixture);
    const read = tracker.read('run-1', NOW);
    expect(tracker.output('run-1')?.at).toBe(AT);
    expect(tracker.output('run-1')?.lines.length).toBeGreaterThan(0);
    expect(read?.tool).toEqual({ ...latest, startedAt: AT, endedAt: AT });
    expect(read?.rate.at(-1)).toBe(calls);
    expect(read?.rate.slice(0, -1).every((count) => count === 0)).toBe(true);
  });

  it.each(BUILT_IN_RUNNER_IDS)('%s: each replayed delta advances output time without changing the lines', runner => {
    // Two tool fixtures have no streams. Replay those runners' text fixtures too.
    let count = checkDeltas(events(golden(runner).fixture));
    if (runner === 'claude') count += checkDeltas(events('claude/__fixtures__/partial-text'));
    if (runner === 'opencode') count += checkDeltas(events('opencode/__fixtures__/text-turn'));
    expect(count).toBeGreaterThan(0);
  });

  it('claude: visible thinking starts a reasoning item and streams on its text field', () => {
    // The recorded partial-thinking fixture contains only blank thinking.
    let state = createClaudeUiState();
    const frames = [
      { type: 'message_start', message: { id: 'm' } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'reason' } },
    ];
    const mapped = frames.flatMap(event => {
      const next = mapClaudeMessage({ type: 'stream_event', parent_tool_use_id: null, event }, state);
      state = next.state;
      return next.events;
    });
    expect(checkDeltas(mapped)).toBe(1);
  });

  it('omp: an edit’s final title arrives with its completion', () => {
    const tracker = new ToolActivityTracker({ now: () => NOW });
    const all = events('omp/__fixtures__/rpc-edit-todo');
    const end = all.findIndex((event) => event.type === 'item.completed' && event.item.id === 'toolu_edit_1');
    const { publish } = attached(tracker);
    for (const event of all.slice(0, end + 1)) publish(event);
    expect(tracker.read('run-1', NOW)?.tool).toMatchObject({ title: 'Edit src/greet.ts', status: TOOL_STATUS.completed });
  });

  /**
   * OpenCode completes a task tool item twice: at its child session's idle, and again when the task
   * result arrives. The second completion is not a new call.
   */
  describe('opencode: a task completed twice', () => {
    const MAIN = 'ses_main';
    /** Wire frames as the opencode server sends them, run through the real mapper and a sink. */
    function replay(withNewerTool: boolean) {
      const clock = { now: NOW };
      const tracker = new ToolActivityTracker({ now: () => clock.now });
      const sink = attached(tracker).sink();
      let state: OpencodeUiMapperState = opencodeTurnStarted(opencodeSessionStarted(MAIN, createOpencodeUiState()).state).state;
      const send = (frame: unknown) => {
        const mapped = mapOpencodeEvent(frame, state);
        state = mapped.state;
        for (const event of mapped.events) sink.handle(event);
      };
      const part = (fields: Record<string, unknown>) => ({ type: 'message.part.updated', properties: { part: { messageID: 'msg_a', sessionID: MAIN, ...fields } } });
      send({ type: 'message.updated', properties: { info: { id: 'msg_a', sessionID: MAIN, role: 'assistant' } } });
      send(part({ id: 'prt_task', type: 'tool', tool: 'task', state: { status: WIRE_TOOL_STATUS.running, input: { description: 'Dig in' } } }));
      send({ type: 'message.updated', properties: { info: { id: 'msg_child', sessionID: 'ses_child', role: 'assistant' } } });
      send(part({ id: 'prt_c', messageID: 'msg_child', sessionID: 'ses_child', type: 'text', text: 'found it' }));
      clock.now += 2_000;
      send({ type: 'session.idle', properties: { sessionID: 'ses_child' } });
      const afterIdle = tracker.read('run-1', clock.now);
      if (withNewerTool) {
        clock.now += 1_000;
        send(part({ id: 'prt_bash', type: 'tool', tool: 'bash', state: { status: WIRE_TOOL_STATUS.running, input: { command: 'npm test', description: 'npm test' } } }));
      }
      clock.now += 1_000;
      send(part({ id: 'prt_task', type: 'tool', tool: 'task', state: { status: WIRE_TOOL_STATUS.completed, input: { description: 'Dig in' }, output: 'the answer' } }));
      return { afterIdle, after: tracker.read('run-1', clock.now), sum: (rate: readonly number[] | undefined) => rate?.reduce((a, b) => a + b, 0) };
    }

    it('counts the task once and keeps its times', () => {
      const { afterIdle, after, sum } = replay(false);
      expect(afterIdle?.tool).toMatchObject({ toolKind: 'task', status: TOOL_STATUS.completed, startedAt: AT, endedAt: new Date(NOW + 2_000).toISOString() });
      expect(after?.tool).toEqual(afterIdle?.tool);
      expect(sum(after?.rate)).toBe(1);
    });

    it('keeps a newer tool as the latest', () => {
      const { after, sum } = replay(true);
      expect(after?.tool).toMatchObject({ toolKind: 'execute', status: TOOL_STATUS.running, startedAt: new Date(NOW + 3_000).toISOString() });
      expect(sum(after?.rate)).toBe(2);
    });
  });
});
