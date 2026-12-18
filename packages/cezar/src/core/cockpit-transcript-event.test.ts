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
  expect((await project(2))).toEqual(event(2, 'text'));
  expect(read).not.toHaveBeenCalled();
  expect((await project(3))).toEqual({ type: 'cockpit.note', seq: 3, ts: event(3).ts, text: 'Sent 2', tone: 'dim' });
  await project(4);
  expect((await project(5))?.text).toBe('Sent 3');
  expect(read).toHaveBeenCalledTimes(1);
  expect((await project(1))?.text).toBe('Sent 1');
  expect((await project(5))?.text).toBe('Sent 3');
  expect((await project(5))?.text).toBe('Sent 3');
  expect((await projection.event('r', event(6, 'bad.sent')))).toBeNull();
  expect((await projection.event('r', event(7, 'webhook.failed')))).toBeNull();
  expect((await projection.event('other', event(1)))?.text).toBe('Sent 1');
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
  for (let i = 0; i <= 128; i++) await projection.event(String(i), event(1));
  await projection.event('128', event(2));
  expect(read).not.toHaveBeenCalled();
  await projection.event('0', event(2));
  projection.delete('127');
  await projection.event('127', event(2));
  projection.clear();
  await projection.event('126', event(2));
  expect(read).toHaveBeenCalledTimes(3);
});

it('seeds once across ephemeral gaps in a complete slice, but never assumes another slice is contiguous', async () => {
  vi.resetModules();
  const { runPluginSetup } = await import('../plugin/api.ts');
  const { sealCockpitItems } = await import('./cockpit-items.ts');
  const { TranscriptProjection } = await import('./cockpit-transcript-event.ts');
  await runPluginSetup(api => api.registerCockpitTranscriptEvent(demo));
  sealCockpitItems();
  const lines = [1, 4, 17, 26, 87, 100].map(seq => event(seq));
  const read = vi.fn(() => lines);
  const projection = new TranscriptProjection(read);
  const page = await projection.events('r', lines.slice(1, 4));
  expect(page.map(e => e.text)).toEqual(['Sent 2', 'Sent 3', 'Sent 4']);
  expect(read).toHaveBeenCalledTimes(1);
  expect((await projection.events('r', lines.slice(-1)))[0]?.text).toBe('Sent 6');
  expect(read).toHaveBeenCalledTimes(2);
});
