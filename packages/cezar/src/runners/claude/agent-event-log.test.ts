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
