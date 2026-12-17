import { markFreshProject } from '../project-migration/fresh.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { readHandoff } from '../handoff.ts';
import { projectPaths } from '../project-paths.ts';
import { RUNS_IMPORT_COMPLETE_KEY, RunDatabase } from './run-database.ts';
import { encodeRunRow } from './run-row.ts';
import { readRunIndexFromDisk } from './run-index.ts';
import { RunStore, runRecordSchema, type RunRecord } from './store.ts';


describe('project run sources', () => {
  let repo: string;
  const stores: RunStore[] = [];
  beforeEach(() => { repo = mkdtempSync(join(tmpdir(), 'project-runs-')); });
  afterEach(() => {
    stores.splice(0).forEach(store => store.close());
    vi.restoreAllMocks();
    rmSync(repo, { recursive: true, force: true });
  });
  const root = (name: string) => join(repo, '.ai', name);
  const record = (title: string, extra: Partial<RunRecord> = {}) => runRecordSchema.parse({
    id: randomUUID(), title, task: title, workflow: 'quick-task', status: RUN_STATUS.done,
    createdAt: '2026-11-01T00:00:00Z', tokensUsed: 0, archived: false, steps: [], ...extra,
  });
  function seed(name: string, runs: RunRecord[], json = false) {
    const directory = root(name);
    mkdirSync(join(directory, 'runs'), { recursive: true });
    if (json) writeFileSync(join(directory, 'runs.json'), JSON.stringify(runs));
    else {
      const db = RunDatabase.open(join(directory, 'runs.db'));
      db.transaction({ upserts: runs.map(run => encodeRunRow(run)), deletes: [], meta: { [RUNS_IMPORT_COMPLETE_KEY]: 'fixture' } });
      db.close();
    }
    return directory;
  }
  function open() {
    const store = RunStore.open(projectPaths(repo).write, { keepLive: true });
    stores.push(store);
    return store;
  }

  it.each([false, true])('reads only the current history and its evidence (JSON=%s)', async json => {
    const run = record('current');
    const source = seed('squawk', [run], json);
    writeFileSync(join(source, 'runs', `${run.id}.ndjson`), '{"seq":1,"ts":"2026-11-01T00:00:00Z","type":"text","text":"source history"}\n');
    writeFileSync(join(source, 'runs', `${run.id}.handoff.md`), '# handoff');
    const store = open();
    expect(store.getRun(run.id)?.title).toBe('current');
    expect(store.queries.listRunIds()).toEqual([run.id]);
    expect((await store.eventLog.readEventsAsync(run.id))[0]?.text).toBe('source history');
    expect(readHandoff(store.claims.sourceDataDir(run.id), run.id)).toBe('# handoff');
    expect(existsSync(root('cezar'))).toBe(false);
  });

  it('does not attach a legacy database or fall back to its sidecars after migration', () => {
    mkdirSync(join(repo, '.git'));
    markFreshProject(repo);
    const run = record('current');
    seed('squawk', [run]);
    const old = seed('cezar', [record('old')]);
    const bytes = readFileSync(join(old, 'runs.db'));
    writeFileSync(join(old, 'runs', `${run.id}.handoff.md`), 'old handoff');
    const store = open();
    expect(store.queries.listRunIds()).toEqual([run.id]);
    expect(readRunIndexFromDisk(root('squawk')).runs.map(row => row.id)).toEqual([run.id]);
    expect(readHandoff(store.claims.sourceDataDir(run.id), run.id)).not.toBe('old handoff');
    expect(readFileSync(join(old, 'runs.db'))).toEqual(bytes);
  });
});
