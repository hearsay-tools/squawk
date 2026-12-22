import { describe, expect, it } from 'vitest';
import type { AgentRunner, AgentRunSpec, AgentSession } from '../../core/agent-runner.ts';
import { openingInput } from '../../core/skill-trigger.ts';
import { store, useScratchCleanupFixture } from '../../runs/scratch-cleanup.testkit.ts';
import { unused } from '../unused.testkit.ts';
import { reportBriefDelivery, withBriefPointer } from './session-events.ts';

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
  const runner = (systemPromptOnResume: AgentRunner['systemPromptOnResume'], honored: boolean) => ({
    systemPromptOnResume, specSupport: { resumeFallbackSystemPrompt: honored ? { honored, via: 'test' } : { honored, reason: 'test' } } as AgentRunner['specSupport'],
  });
  const DIVIDER = '\n\n---\n\n';
  const POINTER = 'This task did work before this session. Run `hsq task brief run-1` before you act.';

  it('is added to the system prompt of a fresh session only for a slash command', () => {
    const resent = runner('resent', false);
    expect(withBriefPointer('run-1', 'system', { form: 'pointer' }, false, resent)).toEqual({ systemPrompt: `system${DIVIDER}${POINTER}` });
    expect(withBriefPointer('run-1', 'system', { form: 'block', bytes: 1 }, false, resent)).toEqual({ systemPrompt: 'system' });
    expect(withBriefPointer('run-1', 'system', undefined, false, resent)).toEqual({ systemPrompt: 'system' });
  });

  it('reaches only the session that replaces a resumed one', () => {
    const launch = (one: ReturnType<typeof runner>) => withBriefPointer('run-1', 'system', { form: 'pointer' }, true, one);
    expect(launch(runner('in-thread', true))).toEqual({ systemPrompt: 'system', resumeFallbackSystemPrompt: `system${DIVIDER}${POINTER}` });
    expect(launch(runner('resent', false))).toEqual({ systemPrompt: `system${DIVIDER}If this conversation has no earlier messages: ${POINTER}` });
    expect(launch(runner('in-thread', false))).toEqual({ systemPrompt: 'system' });
  });
});
