import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { reportsHttpRoute } from '@hearsay-tools/squawk-plugin-reports';
import { createProjectRoutes } from '@hearsay-tools/squawk/plugin/feature';
import { REPORTS_QUERY_MAX } from '../src/constants.ts';
import { RUN_STATUS, reportsHost } from './reports-host.testkit.ts';

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterEach(() => { vi.restoreAllMocks(); });
const ids = (page: { reports: { id: string }[] }) => page.reports.map(report => report.id);

it('lists a settled task\'s HTML report with its title and source task, and no other file', async () => {
  const { host, task, publish, page } = await reportsHost();
  const run = await task();
  const artifact = await publish(run.id);
  await publish(run.id, 'notes.txt');
  await host.setRunStatus(run.id, RUN_STATUS.done);
  expect(await page()).toEqual({ total: 1, nextCursor: null, reports: [expect.objectContaining({
    id: artifact.id, runId: run.id, name: 'analysis.html', title: 'Quarterly results', taskTitle: 'Source task', taskStatus: RUN_STATUS.done, versionCount: 1,
  })] });
});

it('answers the project state twin of the live topic', async () => {
  const { get, topic } = await reportsHost();
  const response = await get('/state');
  expect(response.status).toBe(200);
  expect(await (await topic()).next()).toEqual({ type: 'snapshot', ...await response.json() as object });
});

it('paginates newest first with stable ties and searches title, file name, and the shared source-task predicate', async () => {
  const { task, publish, page } = await reportsHost();
  const run = await task('Distinct task');
  const a = await publish(run.id, 'budget.html', 'Income');
  const b = await publish(run.id, 'plan.html', 'Forecast');
  const first = await page('?limit=1');
  expect(first).toMatchObject({ total: 2, nextCursor: expect.any(String) });
  const second = await page(`?limit=1&before=${first.nextCursor}`);
  expect(second.nextCursor).toBeNull();
  expect([...ids(first), ...ids(second)]).toEqual(ids(await page()));
  expect(new Set(ids(await page()))).toEqual(new Set([a.id, b.id]));
  expect(ids(await page('?q=forecast'))).toEqual([b.id]);
  expect(ids(await page('?q=budget'))).toEqual([a.id]);
  for (const [q, total] of [['distinct', 2], ['quick-task', 2], ['absent', 0]] as const) expect((await page(`?q=${q}`)).total).toBe(total);
});

it('fills a page past missing content', async () => {
  const { host, task, publish, page, artifact } = await reportsHost();
  const run = await task();
  for (const name of ['first.html', 'second.html', 'third.html']) await publish(run.id, name);
  await host.setRunStatus(run.id, RUN_STATUS.done);
  const [missing] = ids(await page('?limit=1'));
  rmSync(join(artifact(run.id, missing!), 'content'));
  const next = await page('?limit=1');
  expect(next).toMatchObject({ total: 3, nextCursor: expect.any(String), reports: [expect.anything()] });
  expect(ids(next)).not.toContain(missing);
  expect((await page('?limit=1')).total).toBe(2);
});

it('skips an unreadable summary with one warning, then lists it after repair', async () => {
  const { host, task, publish, page, sql } = await reportsHost();
  const broken = await task('Broken'), good = await task('Readable');
  const cached = await publish(broken.id, 'broken.html');
  await publish(broken.id, 'second.html');
  const readable = await publish(good.id, 'good.html');
  for (const run of [broken, good]) await host.setRunStatus(run.id, RUN_STATUS.done);
  await page();
  const summary = sql(db => db.prepare('SELECT summary FROM runs WHERE id = ?').get(broken.id)!.summary!);
  sql(db => db.prepare('UPDATE runs SET summary = ? WHERE id = ?').run('{broken', broken.id));
  warn.mockClear();
  expect(await page('?limit=1')).toMatchObject({ total: 1, nextCursor: null, reports: [{ id: readable.id, taskTitle: 'Readable' }] });
  expect(warn).toHaveBeenCalledExactlyOnceWith(`[hsq] Report source task could not be read: ${broken.id}`);
  sql(db => db.prepare('UPDATE runs SET summary = ? WHERE id = ?').run(summary, broken.id));
  expect(ids(await page())).toContain(cached.id);
});

it('counts readable matching summaries beyond the lookahead the same on each cursor page', async () => {
  const { host, task, publish, page, sql } = await reportsHost();
  const broken = await task('Broken'), good = await task('Readable');
  await publish(broken.id, 'old.html', 'Matching report');
  const first = await publish(good.id, 'first.html', 'Matching report'), second = await publish(good.id, 'second.html', 'Matching report');
  for (const run of [broken, good]) await host.setRunStatus(run.id, RUN_STATUS.done);
  await page();
  // The unreadable summary sorts strictly after the first page's lookahead.
  sql(db => db.prepare('UPDATE artifacts SET created_at = ? WHERE run_id = ?').run(new Date(0).toISOString(), broken.id));
  sql(db => db.prepare('UPDATE runs SET summary = ? WHERE id = ?').run('{broken', broken.id));
  for (const search of ['', '&q=matching', '&q=readable']) {
    const one = await page(`?limit=1${search}`);
    const two = await page(`?limit=1${search}&before=${one.nextCursor}`);
    expect([one.total, two.total, two.nextCursor]).toEqual([2, 2, null]);
    expect(new Set([...ids(one), ...ids(two)])).toEqual(new Set([first.id, second.id]));
  }
  expect((await page('?q=first.html')).total).toBe(1);
  expect((await page('?q=broken')).total).toBe(0);
});

it('keeps a row whose content cannot be checked reachable on complete cursor pages, before and after repair', async () => {
  const { host, task, publish, page, artifact } = await reportsHost();
  const run = await task();
  for (const name of ['first.html', 'second.html', 'third.html']) await publish(run.id, name);
  await host.setRunStatus(run.id, RUN_STATUS.done);
  const baseline = ids(await page());
  const content = join(artifact(run.id, baseline[0]!), 'content'), saved = `${content}-saved`;
  renameSync(content, saved); symlinkSync(saved, content);
  const walk = async () => {
    const seen: string[] = [];
    for (let before: string | null = ''; before !== null;) {
      const next = await page(`?limit=1${before && `&before=${before}`}`);
      expect(next).toMatchObject({ total: 3, reports: [expect.anything()] });
      seen.push(...ids(next)); before = next.nextCursor;
    }
    return seen;
  };
  expect(await walk()).toEqual(baseline);
  rmSync(content); renameSync(saved, content);
  expect(await walk()).toEqual(baseline);
});

it('answers 404 for a project it does not know', async () => {
  const { get } = await reportsHost();
  expect((await get('', 'other')).status).toBe(404);
});

it('refuses an unavailable store instead of an empty project', async () => {
  const app = createProjectRoutes()
    .use(async (c, next) => { c.set('project', { store: { unavailable: new Error('Run history is damaged') } } as never); await next(); })
    .route('/', reportsHttpRoute.createRoutes({} as never));
  for (const path of ['/reports', '/reports/state']) {
    const response = await app.request(path);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Run history is damaged' });
  }
});

it('accepts the shared maximum search length and refuses other query shapes', async () => {
  const { get } = await reportsHost();
  expect((await get(`?q=${'a'.repeat(REPORTS_QUERY_MAX)}`)).status).toBe(200);
  for (const query of [`q=${'a'.repeat(REPORTS_QUERY_MAX + 1)}`, 'limit=0', 'limit=101', 'limit=no', 'extra=1', 'before=invalid', 'runId=', 'runId=not-a-task', 'runId=run-1']) {
    expect((await get(`?${query}`)).status, query).toBe(400);
  }
});

it('filters by task, alone and with search, limit and cursor; an unknown or report-less task is empty', async () => {
  const { task, publish, page } = await reportsHost();
  const mine = await task('Mine'), other = await task('Other'), empty = await task('No reports');
  const a = await publish(mine.id, 'budget.html', 'Income');
  const b = await publish(mine.id, 'plan.html', 'Forecast');
  await publish(other.id, 'forecast.html', 'Forecast elsewhere');
  const filtered = await page(`?runId=${mine.id}`);
  expect(filtered).toEqual({ total: 2, nextCursor: null, reports: (await page()).reports.filter(row => row.runId === mine.id) });
  expect(ids(await page(`?runId=${mine.id}&q=forecast`))).toEqual([b.id]);
  expect(ids(await page(`?runId=${other.id}&q=income`))).toEqual([]);
  const first = await page(`?runId=${mine.id}&limit=1`);
  const second = await page(`?runId=${mine.id}&limit=1&before=${first.nextCursor}`);
  expect([first.total, second.nextCursor]).toEqual([2, null]);
  expect(new Set([...ids(first), ...ids(second)])).toEqual(new Set([a.id, b.id]));
  for (const id of [randomUUID(), empty.id]) expect(await page(`?runId=${id}`)).toEqual({ reports: [], total: 0, nextCursor: null });
});

it('groups versions by source file and by key, and lists the newest with its history', async () => {
  const { task, publish, page } = await reportsHost();
  const run = await task();
  const v1 = await publish(run.id, 'plan.html', 'Plan v1'), v2 = await publish(run.id, 'plan.html', 'Plan v2');
  const k1 = await publish(run.id, 'plan-a.html', 'Keyed v1', 'release-plan'), k2 = await publish(run.id, 'plan-b.html', 'Keyed v2', 'release-plan');
  const listed = await page(`?runId=${run.id}`);
  expect(listed.total).toBe(2);
  expect(listed.reports).toContainEqual(expect.objectContaining({ id: v2.id, title: 'Plan v2', versionCount: 2, versionIds: [v1.id, v2.id], groupKey: expect.stringMatching(/^path:.*\/plan\.html$/) }));
  expect(listed.reports).toContainEqual(expect.objectContaining({ id: k2.id, title: 'Keyed v2', versionCount: 2, versionIds: [k1.id, k2.id], groupKey: 'key:release-plan' }));
});

it('recounts a search when the only matching title disappears on promotion', async () => {
  const { host, task, publish, stamp, page, artifact } = await reportsHost();
  const { id } = await task();
  const old = await publish(id, 'plan.html', 'Draft');
  stamp(id, old.id, new Date(Date.parse(old.createdAt) - 1_000).toISOString());
  const latest = await publish(id, 'plan.html', 'Needle');
  await host.setRunStatus(id, RUN_STATUS.done);
  expect((await page('?q=needle')).total).toBe(1);
  rmSync(join(artifact(id, latest.id), 'content'));
  expect(await page('?q=needle')).toEqual({ reports: [], total: 0, nextCursor: null });
  expect(ids(await page())).toEqual([old.id]);
});

it('keeps page order when a missing newest version promotes an older one behind another group', async () => {
  const { host, task, publish, stamp, page, artifact } = await reportsHost();
  const run = await task();
  const now = Date.now();
  const at = async (name: string, seconds: number) => {
    const { id } = await publish(run.id, name);
    stamp(run.id, id, new Date(now + seconds * 1_000).toISOString());
    return id;
  };
  const a10 = await at('a.html', 10), b20 = await at('b.html', 20), a30 = await at('a.html', 30);
  await host.setRunStatus(run.id, RUN_STATUS.done);
  expect(ids(await page())).toEqual([a30, b20]);
  rmSync(join(artifact(run.id, a30), 'content'));
  const first = await page('?limit=1');
  expect(ids(first)).toEqual([b20]);
  const second = await page(`?limit=1&before=${first.nextCursor}`);
  expect(ids(second)).toEqual([a10]);
  expect(second.nextCursor).toBeNull();
});

it('filters non-HTML versions before it groups, counts and notifies', async () => {
  const { task, publish, page, topic } = await reportsHost();
  const run = await task();
  const html = await publish(run.id, 'first.HTM', 'Mixed', 'mixed');
  await page();
  const before = await (await topic()).next();
  await publish(run.id, 'second.txt', 'Mixed', 'mixed');
  expect(await page('?limit=1')).toMatchObject({ total: 1, nextCursor: null, reports: [{ id: html.id, versionIds: [html.id], versionCount: 1 }] });
  expect(await (await topic()).next()).toEqual(before);
});
