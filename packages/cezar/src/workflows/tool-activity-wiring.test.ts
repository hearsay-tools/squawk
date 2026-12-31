import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../core/created-runners.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
// The fixture's runner mock must load before anything that imports the run manager.
import { runnerHook, setupMonitoringFixture } from './run-fixture.testkit.ts';
import { describe, expect, it, vi } from 'vitest';
import { activityToolSchema } from '@open-mercato/cezar-contract/activity';
import { isLiveStatus } from '@open-mercato/cezar-contract/run-predicates';
import type { AgentRunResult } from '../core/agent-runner.ts';
import { CLAUDE_SPEC_SUPPORT } from '../runners/claude/spec-support.ts';
import { ToolActivityTracker } from '../features/activity/tool-activity.ts';

sealTestRunners(claudeRunner);

const TOOL_STATUS = activityToolSchema.shape.status.enum;

/** A served store feeds the process's tool activity tracker through its redacted `run.event`, and
 *  drops a run from it when the run leaves the live set (spec 2026-11-05-live-activity-view; spec
 *  2026-12-12-empty-layer-baseline, S2). The engine carries no tracker: the store hook attaches it. */
describe('Activity from a real session through the store', () => {
  const fixture = setupMonitoringFixture();

  it('takes a live session’s tool items from the store, and drops the run when it is cancelled', async () => {
    const toolActivity = new ToolActivityTracker();
    const detach = toolActivity.attach(fixture.store);
    const record = fixture.manager.startRun(fixture.SINGLE_STEP, { task: 'mock:schedule-wakeup keep going', runner: 'claude', worktree: false });
    fixture.currentId = record.id;
    await fixture.waitFor(record.id, (run) => run?.status === 'waiting');

    runnerHook.uiEvent({ type: 'item.started', item: { kind: 'tool', id: 'tool-1', name: 'Bash', toolKind: 'execute', title: 'Ran npm test', status: TOOL_STATUS.running } });
    expect(toolActivity.read(record.id, Date.now())?.tool).toMatchObject({ title: 'Ran npm test', status: TOOL_STATUS.running });

    // The store redacts the whole title before it publishes the event; the tracker clamps after.
    const secret = 'Zq7-session-secret-0123456789';
    fixture.store.redaction.registerSessionSecret(secret);
    const title = `${'x'.repeat(150)}${secret}`;
    runnerHook.uiEvent({ type: 'item.started', item: { kind: 'tool', id: 'tool-2', name: 'Bash', toolKind: 'execute', title, status: TOOL_STATUS.running } });
    expect(toolActivity.read(record.id, Date.now())?.tool?.title).toBe(`${'x'.repeat(150)}[REDACTED]`);

    fixture.manager.cancel(record.id);
    await fixture.waitFor(record.id, (run) => run?.status === 'cancelled');
    expect(toolActivity.read(record.id, Date.now())).toBeUndefined();
    detach();
  }, 30_000);

  it('takes a live session’s hidden thinking as time only (hearsay-tools/squawk#6148)', async () => {
    const toolActivity = new ToolActivityTracker();
    const detach = toolActivity.attach(fixture.store);
    const record = fixture.manager.startRun(fixture.SINGLE_STEP, { task: 'mock:schedule-wakeup keep going', runner: 'claude', worktree: false });
    fixture.currentId = record.id;
    await fixture.waitFor(record.id, (run) => run?.status === 'waiting');
    const before = toolActivity.output(record.id);
    const saved = fixture.store.eventLog.readEvents(record.id);
    const published = vi.fn();
    const release = fixture.store.lifecycle.subscribe({ 'run.event': published, 'run.updated': published });

    runnerHook.thinkingProgress();
    const after = toolActivity.output(record.id);
    expect(Date.parse(after!.at)).toBeGreaterThan(Date.parse(before?.at ?? new Date(0).toISOString()));
    expect(after!.lines).toEqual(before?.lines ?? []);
    expect(fixture.store.eventLog.readEvents(record.id)).toEqual(saved);
    expect(published).not.toHaveBeenCalled();
    release();
    detach();
  }, 30_000);

  it.each(['result', 'error'] as const)('takes no hidden thinking once the session gave its %s, while it is still attached', async (end) => {
    let resolve!: (result: AgentRunResult) => void;
    let reject!: (error: Error) => void;
    const result = new Promise<AgentRunResult>((yes, no) => { resolve = yes; reject = no; });
    let ended = false;
    runnerHook.runner = {
      backend: 'claude', specSupport: CLAUDE_SPEC_SUPPORT, systemPromptOnResume: 'resent',
      run: async () => ({ text: '', toolCalls: [], tokensUsed: 0 }), interrupt: async () => {},
      startSession: () => ({
        result, get open() { return !ended; }, sendMessage: () => false, sendAgentMessage: () => false,
        discardQueuedMessages: () => {}, holdsHumanInput: () => false, end: () => {}, interrupt: () => {},
      }),
    };
    const progress = vi.fn();
    fixture.store.progress.subscribe(progress);
    const record = fixture.manager.startRun(fixture.SINGLE_STEP, { task: 'think', runner: 'claude', worktree: false });
    fixture.currentId = record.id;
    // bound: the engine starts the fake session after its launch steps.
    await vi.waitFor(() => { runnerHook.thinkingProgress(); }, { timeout: 10_000 });
    // bound: the run attaches the session it just started.
    await vi.waitFor(() => { expect(progress).toHaveBeenCalledTimes(1); }, { timeout: 10_000 });

    // The rate limit would hide a late signal: count what reaches the store, before the limit.
    const note = vi.spyOn(fixture.store.progress, 'note');
    let late = 0;
    fixture.store.lifecycle.subscribe({ 'run.event': ({ event }) => { if (event.type === 'session.ended') { late++; runnerHook.thinkingProgress(); } } });
    ended = true;
    if (end === 'result') resolve({ text: 'Done.', toolCalls: [], tokensUsed: 0 });
    else reject(new Error('provider failed'));
    await fixture.waitFor(record.id, (run) => run !== undefined && !isLiveStatus(run.status));
    expect(late).toBe(1);
    expect(note).not.toHaveBeenCalled();
    runnerHook.runner = undefined;
  }, 30_000);

  it('clears the store’s runs from the tracker on detach, and ignores the session’s later events', async () => {
    const toolActivity = new ToolActivityTracker();
    const detach = toolActivity.attach(fixture.store);
    const record = fixture.manager.startRun(fixture.SINGLE_STEP, { task: 'mock:schedule-wakeup keep going', runner: 'claude', worktree: false });
    fixture.currentId = record.id;
    await fixture.waitFor(record.id, (run) => run?.status === 'waiting');
    runnerHook.uiEvent({ type: 'item.started', item: { kind: 'tool', id: 'tool-1', name: 'Bash', toolKind: 'execute', title: 'Ran npm test', status: TOOL_STATUS.running } });
    expect(toolActivity.read(record.id, Date.now())).toBeDefined();

    detach();
    expect(toolActivity.read(record.id, Date.now())).toBeUndefined();
    // The session lives on; its later events no longer reach the tracker.
    runnerHook.uiEvent({ type: 'item.started', item: { kind: 'tool', id: 'tool-2', name: 'Bash', toolKind: 'execute', title: 'Ran ls', status: TOOL_STATUS.running } });
    expect(toolActivity.read(record.id, Date.now())).toBeUndefined();
  }, 30_000);
});
