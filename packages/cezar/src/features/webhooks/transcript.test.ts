import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunStore } from '../../runs/store.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { expect, it, vi } from 'vitest';
import { appendHandoff, webhookTranscript } from './transcript.ts';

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

it('keeps hand-off note line breaks, marks shortened notes within 2000 chars, and preserves full evidence', async () => {
  const { cockpitNoteEventSchema } = await import('@hearsay-tools/squawk/plugin/contract/events');
  const translate = webhookTranscript.createTranslator();
  const line = (seq: number, message: string) => ({ seq, type: 'handoff', ts: new Date(0).toISOString(), notify: true, message });

  const multiline = translate(line(1, 'Line one\r\nLine two\rLine three\u2028Line four\tcol'));
  expect(multiline?.detail).toBe('Line one\nLine two\nLine three\nLine four col');
  expect(cockpitNoteEventSchema.safeParse({ type: 'cockpit.note', seq: 1, ts: new Date(0).toISOString(), ...multiline }).success).toBe(true);

  const blank = translate(line(2, ' \r\n\t\n '));
  expect(blank?.detail).toBeUndefined();

  const longNote = `Header line\n${'😀'.repeat(2050)}`;
  const shortened = translate(line(3, longNote));
  expect(shortened?.detail).toMatch(/^Header line\n😀+… \(shortened\)$/u);
  expect([...shortened!.detail!].length).toBeLessThanOrEqual(2000);
  expect(cockpitNoteEventSchema.safeParse({ type: 'cockpit.note', seq: 3, ts: new Date(0).toISOString(), ...shortened }).success).toBe(true);

  const dataDir = mkdtempSync(join(tmpdir(), 'handoff-multiline-'));
  const store = RunStore.open(dataDir);
  try {
    const runId = store.createRun({ title: 'Note', workflow: 'quick-task', task: 'Note', steps: [] }).id;
    await appendHandoff(store, runId, true, longNote);
    const events = store.eventLog.readEvents(runId);
    expect(events).toHaveLength(1);
    expect(events[0]?.detail).toMatch(/^Header line\n😀+… \(shortened\)$/u);
    expect((events[0]?.evidence as { message?: string })?.message).toBe(longNote);
    expect(cockpitNoteEventSchema.safeParse(events[0]).success).toBe(true);
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it('uses the last handoff or stop across mixed logs, interleaved pages, reconnect and restart', async () => {
  const { readFiniteRunFeed } = await import('../../server/run-event-feed.ts');
  const { prepareCockpitPlaces, sealCockpitPlaces } = await import('../../core/cockpit-places/index.ts');
  prepareCockpitPlaces({ cockpitTranscriptEvents: [webhookTranscript] }, { bundledFeature: 'webhooks' })();
  sealCockpitPlaces();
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


it.each(['delete', 'close', 'failure'])('invalidates delayed writers on %s and never writes after teardown', async end => {
  await import('../../built-in-run-slots.testkit.ts');
  const dataDir = mkdtempSync(join(tmpdir(), 'delayed-writes-'));
  const store = RunStore.open(dataDir);
  try {
    const { id } = store.createRun({ title: 'Cold', workflow: 'quick-task', task: 'Cold', steps: [] });
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const history = vi.spyOn(store.eventLog.transcript, 'history').mockImplementationOnce(async function* () {
      await barrier;
      if (end === 'failure') throw Error('read failed');
      yield { seq: 1, type: 'handoff', notify: true, ts: '' };
    });
    const update = vi.spyOn(store, 'updateRun');
    const append = vi.spyOn(store.eventLog, 'appendEvent');
    const pending = appendHandoff(store, id, true);
    if (end === 'delete') expect(store.retention.deleteRun(id)).toBe(true);
    if (end === 'close') store.close();
    release();
    if (end === 'failure') {
      await expect(pending).rejects.toThrow('read failed');
    } else {
      expect(await pending).toBeUndefined();
      expect(await appendHandoff(store, id, true)).toBeUndefined();
    }
    expect(update).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(history).toHaveBeenCalledTimes(1);
    if (end === 'failure') {
      expect((await appendHandoff(store, id, true))?.id).toBe(id);
      expect(history).toHaveBeenCalledTimes(2);
      expect(append).toHaveBeenCalledTimes(1);
    }
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
