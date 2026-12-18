import { describe, expect, it } from 'vitest';
import { agentEventLog } from './agent-event-log.testkit.ts';

describe('agentEventLog', () => {
  it('resolves a wait on the event that satisfies it', async () => {
    const log = agentEventLog();
    const ended = log.until(() => log.events.some(event => event.type === 'turn-end'), 'the turn end');
    log.push({ type: 'text', text: 'hi' });
    log.push({ type: 'turn-end' });
    await expect(ended).resolves.toBeUndefined();
  });

  it('rejects an open wait when the session settles, naming the events seen', async () => {
    const log = agentEventLog();
    const ended = log.until(() => log.events.some(event => event.type === 'turn-end'), 'the turn end');
    log.push({ type: 'text', text: 'hi' });
    log.settle();
    await expect(ended).rejects.toThrow('the session settled before the turn end; events: text');
  });

  it('rejects a wait that starts after the session settled', async () => {
    const log = agentEventLog();
    log.settle();
    await expect(log.until(() => false, 'the tool call')).rejects.toThrow('the session settled before the tool call; events: none');
  });

  it('resolves a wait that is already satisfied after the session settled', async () => {
    const log = agentEventLog();
    log.push({ type: 'text', text: 'hi' });
    log.settle();
    await expect(log.until(() => log.events.length === 1, 'the text')).resolves.toBeUndefined();
  });
});

describe('agentEventLog wakes', () => {
  it('rechecks open waits on wake, for state the events do not carry', async () => {
    const log = agentEventLog();
    let sent = 0;
    const posted = log.until(() => sent === 1, 'the post');
    sent = 1;
    log.wake();
    await expect(posted).resolves.toBeUndefined();
  });

  it('wakes after a wrapped session callback, and keeps calling the caller\'s callback', async () => {
    const log = agentEventLog();
    const consumed: string[] = [];
    const options = log.options({ onAgentInputConsumed: ids => consumed.push(...ids) });
    const read = log.until(() => consumed.includes('in-1'), 'the read');
    options.onAgentInputConsumed!(['in-1']);
    await expect(read).resolves.toBeUndefined();
    expect(options.onUiEvent).toBeUndefined();
  });

  it('rechecks once more when the session settles before it fails a wait', async () => {
    const log = agentEventLog();
    let open = true;
    const closed = log.until(() => !open, 'the close');
    open = false;
    log.settle();
    await expect(closed).resolves.toBeUndefined();
  });

  it('never runs a condition again while that condition is running', async () => {
    const log = agentEventLog();
    let calls = 0;
    const offered = log.until(() => {
      calls += 1;
      log.push({ type: 'note', message: 'offer refused' });
      return calls === 2;
    }, 'the accepted offer');
    log.wake();
    await expect(offered).resolves.toBeUndefined();
    expect(calls).toBe(2);
  });
});
