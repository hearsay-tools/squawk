import { markFreshProject } from '../../project-migration/fresh.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AutomationStore } from './store.ts';

const input = { name: 'Review', enabled: false, events: ['pull_request.opened'] as const,
  intervalSeconds: 300, filters: { lookbackDays: 7, maxRecords: 25 }, task: { prompt: 'Review {{github.url}}' } };

describe('project automation sources', () => {
  let repo: string;
  beforeEach(() => { repo = mkdtempSync(join(tmpdir(), 'project-automations-')); });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));
  const root = (name: string) => join(repo, '.ai', name);
  const open = () => AutomationStore.open(root('squawk'));
  function seed(name: string, ids: string[]) {
    // Build valid fixture definitions outside either project directory.
    const fixture = AutomationStore.open(join(repo, `fixture-${name}`));
    const definitions = ids.map(id => fixture.create({ ...input, name: `${name} ${id}` }, id));
    mkdirSync(root(name), { recursive: true });
    writeFileSync(join(root(name), 'automations.json'), JSON.stringify({ version: 1, future: name, automations: definitions }));
  }

  it('reads absent state without creating either directory', () => {
    expect(open().list()).toEqual([]);
    expect(existsSync(join(repo, '.ai'))).toBe(false);
  });

  it('does not merge old definitions, logs or receipts into a migrated project', () => {
    mkdirSync(join(repo, '.git'));
    markFreshProject(repo);
    seed('cezar', ['one', 'old']);
    seed('squawk', ['one']);
    const legacy = join(root('cezar'), 'automations.json');
    const before = readFileSync(legacy);
    const store = open();
    expect(store.get('one')?.name).toBe('squawk one');
    expect(store.get('old')).toBeUndefined();
    expect([...AutomationStore.readNames(root('squawk')).keys()]).toEqual(['one']);
    expect(store.delete('one')).toBe(true);
    expect(open().list()).toEqual([]);
    expect(readFileSync(legacy)).toEqual(before);
  });

  it('preserves runtime state and receipt transitions', () => {
    seed('squawk', ['one']);
    writeFileSync(join(root('squawk'), 'automation-state.json'), JSON.stringify({ version: 1, states: { one: { revision: 1 }, untouched: { revision: 4 } } }));
    const receipt = { receiptKey: 'one:event', receiptId: 'receipt', automationId: 'one', eventId: 'event', revision: 1,
      status: 'reserved' as const, observedAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z' };
    const bytes = `${JSON.stringify(receipt)}\n`;
    writeFileSync(join(root('squawk'), 'automation-receipts.ndjson'), bytes);
    const store = open();
    store.setState('one', current => ({ ...current, nextRunAt: '2026-11-10T00:00:00Z' }));
    store.appendReceipt({ ...receipt, status: 'launched', runId: 'run', updatedAt: '2026-11-02T00:00:00Z' });
    expect(open().state('untouched')).toMatchObject({ revision: 4 });
    expect(open().receipts().map(row => row.status)).toEqual(['reserved', 'launched']);
    expect(open().latestReceipts().get('one:event')?.status).toBe('launched');
  });

  it('never skips a log row when compaction drops the oldest rows between pages', async () => {
    seed('squawk', ['legacy']);
    const row = (automationId: string, seq: number, minute: number) => JSON.stringify({ automationId, revision: 1, seq,
      ts: new Date(Date.parse('2026-10-01T00:00:00.000Z') + minute * 60_000).toISOString(), result: 'skipped', reason: `${automationId}-${seq}` });
    // Scale down retention, not the boundary: compaction still drops the five oldest rows.
    const openCompactingStore = () => AutomationStore.open(root('squawk'), { logRetentionCount: 20 });
    writeFileSync(join(root('squawk'), 'automation-log.ndjson'), Array.from({ length: 25 }, (_, index) => row('legacy', index + 1, index * 2)).join('\n') + '\n');
    const store = openCompactingStore();
    const first = store.logs({ limit: 10 });
    await store.compact();
    const reopened = openCompactingStore();
    // Keep paging from page 1's cursor after compaction: rows may repeat, none may be missing.
    const later: Array<{ ts: string; reason?: string | undefined }> = [];
    for (let page = reopened.logs({ cursor: first.at(-1)!.seq, limit: 10 }); page.length; page = reopened.logs({ cursor: page.at(-1)!.seq, limit: 10 })) later.push(...page);
    const all: Array<{ ts: string; reason?: string | undefined }> = [];
    for (let page = reopened.logs({ limit: 10 }); page.length; page = reopened.logs({ cursor: page.at(-1)!.seq, limit: 10 })) all.push(...page);
    expect(first).toHaveLength(10);
    expect(all).toHaveLength(20);
    const seen = new Set([...first, ...later].map(entry => entry.reason));
    expect(all.map(entry => entry.reason).filter(reason => !seen.has(reason))).toEqual([]);
    expect(readFileSync(join(root('squawk'), 'automation-log.ndjson'), 'utf8').trim().split('\n')).toHaveLength(20);
  });
});
