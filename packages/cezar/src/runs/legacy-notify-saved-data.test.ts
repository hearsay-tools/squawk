// real-clock: fixed fixture dates only; no assertion compares them with the current time.
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createRunInputSchema } from '@open-mercato/cezar-contract/runs';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { RUNS_DB_FILE } from './run-database.ts';
import { readRunIndexFromDisk } from './run-index.ts';
import { parseStoredSummary } from './run-summary-page.ts';
import { readPersistedRuns, seedRuns } from './run-store.testkit.ts';
import { RunStore } from './store.ts';

/**
 * hearsay-tools/squawk#5745: `notify: true` of an older Squawk reads as the task option `webhooks`.
 * A saved task holds two copies of the flag, one in its record and one in its stored summary, and
 * three readers open them.
 */
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'legacy-notify-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const ID = 'saved';
const database = <T>(use: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(dir, RUNS_DB_FILE));
  try { return use(db); } finally { db.close(); }
};
const row = () => database(db => ({ ...db.prepare('SELECT * FROM runs WHERE id = ?').get(ID) })) as { data: string; summary: string };

/** A finished task as an older Squawk stored it: the same `fields` in the record and the summary. */
function save(fields: Record<string, unknown>) {
  seedRuns(dir, [{ id: ID, title: 'Saved', workflow: 'quick-task', task: 'work', status: RUN_STATUS.done,
    createdAt: '2026-09-01T00:00:00Z', finishedAt: '2026-09-01T01:00:00Z', tokensUsed: 0, archived: false, steps: [], ...fields }]);
  const summary = { ...JSON.parse(row().summary) as object, ...fields };
  database(db => db.prepare('UPDATE runs SET summary = ? WHERE id = ?').run(JSON.stringify(summary), ID));
}

/** The options each reader gives: the record, the stored summary of an open project, and the
 *  summary of a project that is not open. */
function readOptions() {
  const closedProject = readRunIndexFromDisk(dir).runs[0];
  const store = RunStore.open(dir);
  try {
    const record = store.getRun(ID);
    const summary = parseStoredSummary(row().summary);
    const listed = store.queries.listRunSummaries().runs[0];
    for (const read of [record, summary, listed, closedProject]) expect(read).not.toHaveProperty('notify');
    expect(listed?.pluginOptions).toEqual(summary?.pluginOptions);
    return { record: record?.pluginOptions, summary: summary?.pluginOptions, closedProject: closedProject?.pluginOptions };
  } finally { store.close(); }
}
const everywhere = (options: Record<string, boolean> | undefined) => ({ record: options, summary: options, closedProject: options });

it('reads the subscription of a finished task alike in all three readers, without a write', () => {
  save({ notify: true });
  const before = row();
  expect(before.summary).toContain('"notify":true');
  expect(readOptions()).toEqual(everywhere({ webhooks: true }));
  expect(row()).toEqual(before);
});

it.each([
  ['a task that never subscribed', {}, undefined],
  ['a task with the old flag off', { notify: false }, undefined],
  ['a task whose new option is off', { notify: true, pluginOptions: { webhooks: false } }, { webhooks: false }],
  ['a stopped task of a preview build', { pluginOptions: { notify: true } }, { notify: true }],
  ['a stopped task of a preview build beside other options', { pluginOptions: { notify: true, notes: false } }, { notify: true, notes: false }],
  ['a subscribed task of a preview build', { notify: true, pluginOptions: { notify: true } }, { notify: true, webhooks: true }],
])('reads %s', (_name, fields, options) => {
  save(fields);
  expect(readOptions()).toEqual(everywhere(options));
});

it('opens an old task that has 16 options and the old flag with 17 options', () => {
  const sixteen = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`option-${i}`, i % 2 === 0]));
  save({ notify: true, pluginOptions: sixteen });
  expect(readOptions()).toEqual(everywhere({ ...sixteen, webhooks: true }));

  const start = { task: 'work', workflow: 'quick-task' };
  expect(createRunInputSchema.safeParse({ ...start, pluginOptions: sixteen }).success).toBe(true);
  expect(createRunInputSchema.safeParse({ ...start, pluginOptions: { ...sixteen, webhooks: true } }).success).toBe(false);
});

it('keeps a stop after the upgrade, while the old flag stays on disk for an older Squawk', () => {
  save({ notify: true });
  const store = RunStore.open(dir);
  try { store.updateRun(ID, { pluginOptions: { webhooks: false } }); } finally { store.close(); }
  expect(readPersistedRuns(dir)[0]).toMatchObject({ notify: true, pluginOptions: { webhooks: false } });
  expect(readOptions()).toEqual(everywhere({ webhooks: false }));
});

it('opens a task that holds the saved outcome of its last delivery, and drops that outcome', () => {
  save({ notify: true, webhook: { lastDeliveredAt: '2026-12-01T10:00:00.000Z', lastError: 'HTTP 503', lastErrorWebhookId: 'team' } });
  expect(readOptions()).toEqual(everywhere({ webhooks: true }));
  const store = RunStore.open(dir);
  try {
    expect(store.getRun(ID)).toMatchObject({ id: ID, pluginOptions: { webhooks: true } });
    expect(store.getRun(ID)).not.toHaveProperty('webhook');
  } finally { store.close(); }
});
