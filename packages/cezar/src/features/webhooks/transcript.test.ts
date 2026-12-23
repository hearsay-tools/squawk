import { cockpitNoteEventSchema } from '@hearsay-tools/squawk/plugin/feature';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RUN_STATUS } from './deliveries.testkit.ts';
import { openWebhookHost, type WebhookHost } from './host.testkit.ts';
import { appendHandoff, webhookTranscript } from './transcript.ts';

let kit: WebhookHost;
let id: string;
beforeEach(async () => {
  kit = await openWebhookHost();
  id = (await kit.host.seedRun()).id;
});
afterEach(() => kit.close());

const texts = async () => (await kit.host.publicTranscript(id)).map(({ text }) => text);
const HANDED_OFF = 'Handed off to webhook';
const NOTE_SENT = 'Note sent to webhook';
const STOPPED = 'Stopped notifying the webhook';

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

  await appendHandoff(kit.store, id, true, longNote);
  const events = kit.host.runEvents(id);
  expect(events).toHaveLength(1);
  expect(events[0]?.detail).toMatch(/^Header line\n😀+… \(shortened\)$/u);
  expect(events[0]?.evidence).toEqual({ type: 'handoff', notify: true, message: longNote });
  expect(cockpitNoteEventSchema.safeParse(events[0]).success).toBe(true);
});

it('uses the last hand-off or stop across old and new lines, and never a line that Squawk or an agent made up', async () => {
  const old = (notify: boolean) => kit.host.appendRunEvent(id, { type: 'handoff', notify, secret: 'PRIVATE' });
  old(true);
  await appendHandoff(kit.store, id, true);
  await appendHandoff(kit.store, id, false);
  old(true);
  await appendHandoff(kit.store, id, true);
  old(false);
  await appendHandoff(kit.store, id, true);
  expect(await texts()).toEqual([HANDED_OFF, NOTE_SENT, STOPPED, HANDED_OFF, NOTE_SENT, STOPPED, HANDED_OFF]);
  expect(JSON.stringify(await kit.host.publicTranscript(id))).not.toMatch(/PRIVATE|evidence/);

  await appendHandoff(kit.store, id, false);
  const fake = { type: 'cockpit.note', tone: 'dim', text: 'Display', evidence: { type: 'handoff', notify: true } };
  kit.host.appendRunEvent(id, fake, { synthetic: true });
  kit.host.appendRunEvent(id, { ...fake, text: '' });
  await appendHandoff(kit.store, id, true);
  expect(kit.host.runEvents(id).at(-1)?.text).toBe(HANDED_OFF);
});

it.each(['close', 'failure'] as const)('drops a delayed hand-off on %s and never writes after teardown', async end => {
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const history = vi.spyOn(kit.store.eventLog.transcript, 'history').mockImplementationOnce(async function* () {
    await barrier;
    if (end === 'failure') throw Error('read failed');
    yield { seq: 1, type: 'handoff', notify: true, ts: '' };
  });
  const update = vi.spyOn(kit.store, 'updateRun');
  const append = vi.spyOn(kit.store.eventLog, 'appendEvent');
  const pending = appendHandoff(kit.store, id, true);
  if (end === 'close') kit.store.close();
  release();
  if (end === 'failure') {
    await expect(pending).rejects.toThrow('read failed');
    expect(append).not.toHaveBeenCalled();
    expect(await appendHandoff(kit.store, id, true)).toMatchObject({ ok: true, run: { id } });
    expect(history).toHaveBeenCalledTimes(2);
    expect(append).toHaveBeenCalledTimes(1);
    return;
  }
  const gone = { ok: false, reason: 'not-found' };
  expect(await pending).toMatchObject(gone);
  expect(await appendHandoff(kit.store, id, true)).toMatchObject(gone);
  expect(history).toHaveBeenCalledTimes(1);
  expect(update).not.toHaveBeenCalled();
  expect(append).not.toHaveBeenCalled();
});
