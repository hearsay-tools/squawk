import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { expect, it } from 'vitest';
import { webhookTranscript } from './transcript.ts';

it('translates historical handoffs, failures, dry runs and reports without private metadata', () => {
  const translate = webhookTranscript.createTranslator();
  const line = (seq: number, type: string, extra: object) => ({ seq, type, ts: new Date(0).toISOString(), ...extra });
  const send = { icon: 'send', iconSlot: 'handoff', tone: 'dim', showClock: true };
  expect(translate(line(1, 'handoff', { notify: true, message: 'Take over from here' }))).toEqual({ ...send, text: 'Handed off to webhook', detail: 'Take over from here' });
  expect(translate(line(2, 'handoff', { notify: true, message: 'PR is up' }))).toEqual({ ...send, text: 'Note sent to webhook', detail: 'PR is up' });
  expect(translate(line(3, 'handoff', { notify: false }))).toEqual({ ...send, text: 'Stopped notifying the webhook' });
  expect(translate(line(1, 'webhook.failed', { event: 'task.status', attempts: 3, error: 'HTTP 503' }))).toEqual({ tone: 'danger', text: 'Webhook delivery failed (task.status) after 3 attempts: HTTP 503' });
  expect(translate(line(2, 'webhook.dry-run', { event: 'task.status', payload: { status: RUN_STATUS.waiting } }))).toEqual({ tone: 'dim', text: 'Webhook (dry run, nothing sent): task.status · waiting' });
  expect(translate(line(1, 'webhook.failed', { event: 'task.status', attempts: 1, error: 'HTTP 500', webhookId: 'w1', webhookName: 'Team bot' }))).toEqual({ tone: 'danger', text: 'Delivery to Team bot failed (task.status) after 1 attempt: HTTP 500' });
  expect(translate(line(1, 'webhook.report', { webhookId: 'w1', webhookName: 'Team bot', deliveryId: 'd1', ok: true, title: 'Release 0.17 is out' }))).toEqual({ ...send, text: 'Sent report to Team bot', detail: 'Release 0.17 is out' });
  expect(translate(line(2, 'webhook.report', { webhookId: 'w1', webhookName: 'Team bot', deliveryId: 'd2', ok: false, error: 'HTTP 503' }))).toEqual({ tone: 'danger', text: 'Report to Team bot failed: HTTP 503' });
  expect(translate(line(3, 'webhook.report', { webhookId: 'w1', webhookName: 'Team bot', deliveryId: 'd3', ok: true, dryRun: true }))).toEqual({ tone: 'dim', text: 'Report to Team bot (dry run, nothing sent)', showClock: true });
  expect(translate(line(10, 'handoff', { notify: true }))).toEqual({ ...send, text: 'Handed off to webhook' });
});

it('uses the last handoff or stop across mixed logs, interleaved pages, reconnect and restart', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { RunStore } = await import('../../runs/store.ts');
  const { readFiniteRunFeed } = await import('../../server/run-event-feed.ts');
  const { prepareTranscriptEvents } = await import('../../core/cockpit-transcript-event.ts');
  const { sealCockpitItems } = await import('../../core/cockpit-items.ts');
  const { appendHandoff } = await import('./transcript.ts');
  prepareTranscriptEvents([webhookTranscript], 'webhooks')();
  sealCockpitItems();
  const dataDir = mkdtempSync(join(tmpdir(), 'mixed-events-'));
  let store = RunStore.open(dataDir);
  try {
    const runId = store.createRun({ title: 'Mixed', workflow: 'quick-task', task: 'Mixed', steps: [] }).id;
    const read = (afterSeq: number, cursor?: string) => readFiniteRunFeed({ dataDir, store }, { projectId: 'boot', runId, afterSeq, cursor }, new AbortController().signal);
    const legacy = (notify: boolean) => store.eventLog.appendEvent(runId, { type: 'handoff', notify, secret: 'PRIVATE' });
    const first = 'Handed off to webhook';
    const next = 'Note sent to webhook';
    const stop = 'Stopped notifying the webhook';
    legacy(true);
    const offset = (await read(0)).cursor;
    await appendHandoff(store, runId, true);
    await appendHandoff(store, runId, false);
    legacy(true);
    store.close();
    const { compressHistory } = await import('../../runs/history-file.ts');
    expect(await compressHistory(dataDir, runId, () => true)).toBe('compressed');
    store = RunStore.open(dataDir);
    expect((await read(3)).events.map(e => e.text)).toEqual([first]);
    await appendHandoff(store, runId, true);
    legacy(true);
    expect((await read(3)).events.map(e => e.text)).toEqual([first, next, next]);
    expect((await read(0, offset)).events.map(e => e.text)).toEqual([next, stop, first, next, next]);
    const all = await read(0);
    expect(all.events.map(e => e.text)).toEqual([first, next, stop, first, next, next]);
    expect(JSON.stringify(all)).not.toMatch(/PRIVATE|evidence/);
    legacy(false);
    await appendHandoff(store, runId, true);
    expect((await read(6)).events.map(e => e.text)).toEqual([stop, first]);
    expect(store.eventLog.readEvents(runId)).toHaveLength(8);
    for (const restart of [false, true]) {
      await appendHandoff(store, runId, false);
      const fake = { type: 'cockpit.note', tone: 'dim', text: 'Display', evidence: { type: 'handoff', notify: true } };
      store.eventLog.appendEvent(runId, fake, { synthetic: true });
      store.eventLog.appendEvent(runId, { ...fake, text: '' });
      if (restart) {
        store.close();
        store = RunStore.open(dataDir);
      }
      await appendHandoff(store, runId, true);
      expect(store.eventLog.readEvents(runId).at(-1)?.text).toBe(first);
      await appendHandoff(store, runId, false);
      store.eventLog.appendEvent(runId, fake, { synthetic: true });
      store.eventLog.appendEvent(runId, { ...fake, text: '' });
      const hit = legacy(true);
      expect((await read(hit.seq - 1)).events[0]?.text).toBe(first);
    }
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
