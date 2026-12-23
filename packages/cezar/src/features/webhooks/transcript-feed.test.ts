import '../../built-in-run-slots.testkit.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { RunStore } from '../../runs/store.ts';
import { notifyOption } from './new-task-option.ts';
import { appendHandoff, webhookTranscript } from './transcript.ts';

/** The pages, reconnects, restarts and deletes of a saved task, which the plugin test host does not have. */
it('uses the last handoff or stop across mixed logs, interleaved pages, reconnect and restart', async () => {
  const { readFiniteRunFeed } = await import('../../server/run-event-feed.ts');
  const { prepareCockpitPlaces, sealCockpitPlaces } = await import('../../core/cockpit-places/index.ts');
  prepareCockpitPlaces({ cockpitTranscriptEvents: [webhookTranscript], cockpitNewTaskOptions: [notifyOption] })();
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

it('drops a delayed hand-off of a deleted task', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'delayed-writes-'));
  const store = RunStore.open(dataDir);
  try {
    const { id } = store.createRun({ title: 'Cold', workflow: 'quick-task', task: 'Cold', steps: [] });
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(store.eventLog.transcript, 'history').mockImplementationOnce(async function* () {
      await barrier;
      yield { seq: 1, type: 'handoff', notify: true, ts: '' };
    });
    const append = vi.spyOn(store.eventLog, 'appendEvent');
    const pending = appendHandoff(store, id, true);
    expect(store.retention.deleteRun(id)).toBe(true);
    release();
    expect(await pending).toMatchObject({ ok: false, reason: 'not-found' });
    expect(append).not.toHaveBeenCalled();
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
