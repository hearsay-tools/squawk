// real-clock: the event's fixed date is passed on, never compared with now.
import '../../core/register-all-runners.testkit.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunner, AgentRunSpec, AgentSession } from '../../core/agent-runner.ts';
import { runnersWhere } from '../../core/runner-facts.ts';
import { openingInput } from '../../core/skill-trigger.ts';
import { root, store, useScratchCleanupFixture } from '../../runs/scratch-cleanup.testkit.ts';
import type { RunEvent } from '../../runs/store.ts';
import { createActiveRun } from '../active-run.ts';
import { unused } from '../unused.testkit.ts';
import * as launchContext from './launch-context.ts';
import { launchPreamble, reportBriefDelivery, withBriefPointer, type LaunchPreambleDeps, type LaunchTarget } from './session-events.ts';
import * as squawkTools from './squawk-tools.ts';
import * as taskBriefOpening from './task-brief-opening.ts';
import type { RunModuleContext } from './types.ts';

useScratchCleanupFixture();

// hearsay-tools/squawk#5701: the event says that the runner sent the block, not that Squawk rendered it.
describe('the lifecycle event of a brief', () => {
  const spec = (over: Partial<AgentRunSpec> = {}): AgentRunSpec => ({ systemPrompt: 'system', userPrompt: 'go', cwd: '/', ...over }) as AgentRunSpec;
  const settle = () => new Promise<void>(resolve => { setImmediate(resolve); });

  function delivery(over: Partial<AgentRunSpec> = {}, disposed = () => false) {
    const run = store.createRun({ title: 'A task', task: 'Build', workflow: 'quick-task', steps: [] });
    let accept!: () => void;
    let refuse!: (error: Error) => void;
    const openingReady = new Promise<void>((resolve, reject) => { accept = resolve; refuse = reject; });
    openingReady.catch(() => undefined);
    const launched = spec(over);
    reportBriefDelivery({ store, disposed }, run.id, 'task', unused<AgentSession>('session', { openingReady }), launched, { form: 'block', bytes: 321 });
    const lines = () => store.eventLog.readEvents(run.id).filter(event => event.type === 'lifecycle').map(event => ({ message: event.message, stepId: event.stepId }));
    return { accept, refuse, launched, lines };
  }
  const APPLIED = [{ message: 'session context: brief applied (321 B)', stepId: 'task' }];

  it('waits until the runner accepted the opening', async () => {
    const { accept, lines } = delivery();
    await settle();
    expect(lines()).toEqual([]);
    accept();
    await settle();
    expect(lines()).toEqual(APPLIED);
  });

  it('is not written when the opening is refused, or when the manager is gone', async () => {
    const refused = delivery();
    refused.refuse(new Error('closed'));
    const gone = delivery({}, () => true);
    gone.accept();
    await settle();
    expect(refused.lines()).toEqual([]);
    expect(gone.lines()).toEqual([]);
  });

  it.each([[true, []], [false, APPLIED]])('on a resumed launch follows what the adapter opened (native resume: %s)', async (resumed, expected) => {
    const { accept, launched, lines } = delivery({ resume: true, sessionId: 'session-1', resumeFallbackContextPrefix: 'BRIEF ' });
    expect(openingInput(launched, resumed).userPrompt).toBe(resumed ? 'go' : 'BRIEF go');
    accept();
    await settle();
    expect(lines()).toEqual(expected);
  });
});

describe('the pointer in place of a brief block', () => {
  const runner = (honored: boolean) => ({
    specSupport: { resumeFallbackSystemPrompt: honored ? { honored, via: 'test' } : { honored, reason: 'test' } } as AgentRunner['specSupport'],
  });
  const DIVIDER = '\n\n---\n\n';
  const POINTER = 'This task did work before this session. Run `hsq task brief run-1` before you act.';

  it('is added to the system prompt of a fresh session only for a slash command', () => {
    const launch = (delivery: Parameters<typeof withBriefPointer>[2]) => withBriefPointer('run-1', 'system', delivery, false, runner(false));
    expect(launch({ form: 'pointer' })).toEqual({ systemPrompt: `system${DIVIDER}${POINTER}` });
    expect(launch({ form: 'block', bytes: 1 })).toEqual({ systemPrompt: 'system' });
    expect(launch(undefined)).toEqual({ systemPrompt: 'system' });
  });

  it('reaches only the session that replaces a resumed one', () => {
    const launch = (honored: boolean) => withBriefPointer('run-1', 'system', { form: 'pointer' }, true, runner(honored));
    expect(launch(true)).toEqual({ systemPrompt: 'system', resumeFallbackSystemPrompt: `system${DIVIDER}${POINTER}` });
    expect(launch(false)).toEqual({ systemPrompt: `system${DIVIDER}If this conversation has no earlier messages: ${POINTER}` });
  });
});

describe('the brief read of a launch', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  /** What the launch asked the brief reader for, and what it got. */
  async function launched(runnerId: string, opening?: LaunchTarget) {
    vi.spyOn(launchContext, 'launchParts').mockImplementation(async (_context, _settings, _runId, _env, _runner, cleanup) => (
      { env: {}, prompts: [], restrictCrossSessionMessaging: false, revokeAll: cleanup!.revokeAll, revokeSession: () => {} }));
    vi.spyOn(squawkTools, 'provisionCiSession').mockResolvedValue(undefined);
    const read = vi.spyOn(taskBriefOpening, 'readOpeningBrief').mockResolvedValue('BRIEF');
    const run = store.createRun({ title: 'A task', task: 'Build', workflow: 'quick-task', steps: [] });
    const state = createActiveRun({ cwd: root, pendingHumanAsk: false, autonomous: false });
    const deps: LaunchPreambleDeps = {
      facade: unused<LaunchPreambleDeps['facade']>('launch facade', { active: new Map([[run.id, state]]) }),
      launchSettings: unused<LaunchPreambleDeps['launchSettings']>('launch settings', { cockpit: undefined }),
      workerExecutions: unused<LaunchPreambleDeps['workerExecutions']>('worker executions', { isStopped: () => false }),
    };
    const { brief } = await launchPreamble(unused<RunModuleContext>('launch context', { store, repoRoot: root }), deps, run.id, state, {}, runnerId, opening);
    return { brief, reads: read.mock.calls.map(([sources, , sent]) => ({ forgeMs: sources.forgeMs, sent })) };
  }
  const fails = runnersWhere(facts => facts.missingSessionOnResume === 'fails');
  const replaces = runnersWhere(facts => facts.missingSessionOnResume === 'replaced');

  it('does not happen for a resume on a runner that never replaces a missing session', async () => {
    expect(fails).toEqual(expect.arrayContaining(['claude', 'codex']));
    for (const id of fails) expect(await launched(id, { resume: true }), id).toEqual({ brief: undefined, reads: [] });
  });

  it('waits a short time for the forge on a resume that can open a replacement session', async () => {
    expect(replaces).toEqual(expect.arrayContaining(['antigravity', 'opencode', 'pi', 'omp']));
    for (const id of replaces) {
      expect(await launched(id, { resume: true }), id).toEqual({ brief: 'BRIEF', reads: [{ forgeMs: 300, sent: undefined }] });
      vi.restoreAllMocks();
    }
  });

  it('happens for a fresh session on every runner, with the message that the launch sends', async () => {
    const message: RunEvent = { type: 'user-message', text: 'go on', seq: 1, ts: '2098-01-01T00:00:00.000Z' };
    for (const id of [...fails, ...replaces]) {
      expect(await launched(id, { resume: false, message }), id).toEqual({ brief: 'BRIEF', reads: [{ forgeMs: undefined, sent: message }] });
      vi.restoreAllMocks();
    }
  });
});
