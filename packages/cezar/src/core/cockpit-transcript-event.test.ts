import { expect, it, vi } from 'vitest';
import type { RunEvent } from '@open-mercato/cezar-contract';

const event = (seq: number, type = 'demo.sent'): RunEvent => ({ seq, ts: new Date(0).toISOString(), type, private: 'PRIVATE' });
const demo = {
  id: 'demo', eventTypes: ['demo.sent'], createTranslator: () => {
    let n = 0;
    return () => ({ text: `Sent ${++n}`, tone: 'dim' as const });
  },
};

it('rejects duplicate and core claims atomically, even for an impersonated bundled name', async () => {
  vi.resetModules();
  const { runPluginSetup } = await import('../plugin/api.ts');
  const { sealCockpitItems } = await import('./cockpit-items.ts');
  for (const type of ['card.opened', 'turn.started', 'text', 'cockpit.note', 'handoff', 'webhook.report', 'demo.sent']) {
    await expect(runPluginSetup(api => {
      api.registerCockpitTranscriptEvent(demo);
      api.registerCockpitTranscriptEvent({ ...demo, id: 'bad', eventTypes: [type] });
    }, { pluginName: 'webhooks' })).rejects.toThrow();
  }
  await runPluginSetup(api => api.registerCockpitTranscriptEvent(demo));
  await expect(runPluginSetup(api => api.registerCockpitTranscriptEvent({ ...demo, id: 'second' }))).rejects.toThrow();
  sealCockpitItems();
  await expect(runPluginSetup(api => api.registerCockpitTranscriptEvent({ ...demo, id: 'late', eventTypes: ['late.event'] }))).rejects.toThrow();
});

it('seeds only at a legacy hit, handles interleaved readers and drops bad translations', async () => {
  vi.resetModules();
  const { runPluginSetup } = await import('../plugin/api.ts');
  const { sealCockpitItems } = await import('./cockpit-items.ts');
  const { TranscriptProjection } = await import('./cockpit-transcript-event.ts');
  await runPluginSetup(api => {
    api.registerCockpitTranscriptEvent(demo);
    api.registerCockpitTranscriptEvent({ id: 'bad', eventTypes: ['bad.sent'], createTranslator: () => () => { throw Error('failed'); } });
  });
  sealCockpitItems();
  const history = [event(1), event(2, 'text'), event(3), event(4, 'note'), event(5)];
  const read = vi.fn(() => history);
  const projection = new TranscriptProjection(read);
  const project = (seq: number) => projection.event('r', history[seq - 1]!);
  expect(project(2)).toEqual(event(2, 'text'));
  expect(read).not.toHaveBeenCalled();
  expect(project(3)).toEqual({ type: 'cockpit.note', seq: 3, ts: event(3).ts, text: 'Sent 2', tone: 'dim' });
  project(4);
  expect(project(5)?.text).toBe('Sent 3');
  expect(read).toHaveBeenCalledTimes(1);
  expect(project(1)?.text).toBe('Sent 1');
  expect(project(5)?.text).toBe('Sent 3');
  expect(project(5)?.text).toBe('Sent 3');
  expect(projection.event('r', event(6, 'bad.sent'))).toBeNull();
  expect(projection.event('r', event(7, 'webhook.failed'))).toBeNull();
  expect(projection.event('other', event(1))?.text).toBe('Sent 1');
});

it('evicts the least recently used run, deletes one run, and clears the store', async () => {
  vi.resetModules();
  const { runPluginSetup } = await import('../plugin/api.ts');
  const { sealCockpitItems } = await import('./cockpit-items.ts');
  const { TranscriptProjection } = await import('./cockpit-transcript-event.ts');
  await runPluginSetup(api => api.registerCockpitTranscriptEvent(demo));
  sealCockpitItems();
  const read = vi.fn(() => [event(1)]);
  const projection = new TranscriptProjection(read);
  for (let i = 0; i <= 128; i++) projection.event(String(i), event(1));
  projection.event('128', event(2));
  expect(read).not.toHaveBeenCalled();
  projection.event('0', event(2));
  projection.delete('127');
  projection.event('127', event(2));
  projection.clear();
  projection.event('126', event(2));
  expect(read).toHaveBeenCalledTimes(3);
});
