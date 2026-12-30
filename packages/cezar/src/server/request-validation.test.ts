import '../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunStore } from '../runs/store.ts';
import type { RunManager, StartRunInput } from '../workflows/run.ts';
import type { WorkflowDef } from '../workflows/types.ts';
import { createApp } from './server.ts';
import { apiRequest } from './loopback-request.testkit.ts';
import { observedResult } from '@open-mercato/cezar-contract/run-predicates';
import { workflowsResponseSchema } from '@open-mercato/cezar-contract/workflows';
import { createRunInputSchema } from '@open-mercato/cezar-contract/runs';
import { connectedProviderAuth } from './provider-auth.testkit.ts';
import { registerBundledRunners } from '../core/bundled-runners.testkit.ts';

await registerBundledRunners();
sealTestRunners();

/**
 * Tightened request validation (#429): the mutating routes now bound their
 * inputs and follow the safeParse→`{error}` 400 convention. These tests pin
 * the new bounds — over-limit is a 400, legitimate large-but-reasonable input
 * still passes — and the ui-state passthrough policy.
 */
describe('request validation bounds (#429)', () => {
  const savedRemote = process.env.HSQ_REMOTE;
  let repoRoot: string;
  let store: RunStore;
  let app: Hono;
  let captured: StartRunInput | undefined;
  let continueText: string | undefined;

  beforeEach(() => {
    delete process.env.HSQ_REMOTE;
    repoRoot = mkdtempSync(join(tmpdir(), 'cez-reqval-'));
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    captured = undefined;
    continueText = undefined;
    const manager = {
      startRun: (_workflow: WorkflowDef, input: StartRunInput) => {
        captured = input;
        return store.createRun({ title: 't', workflow: '(planned)', task: input.task, steps: [] });
      },
      // Options object since #401 (runner/model override rides alongside the resume text);
      // these bounds tests still only care about `text`.
      continueRun: (_id: string, opts: { text?: string } = {}) => {
        continueText = opts.text;
        return { ok: true };
      },
    } as unknown as RunManager;
    app = createApp({ home: testHome(),
      repoRoot,
      store,
      manager,
      version: '0.0.0-test',
      providerAuth: connectedProviderAuth(),
    });
  });

  afterEach(() => {
    store.persistence.flush();
    rmSync(repoRoot, { recursive: true, force: true });
    if (savedRemote === undefined) delete process.env.HSQ_REMOTE;
    else process.env.HSQ_REMOTE = savedRemote;
  });

  const postJson = (path: string, body: unknown) =>
    apiRequest(app, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('rejects malformed pin JSON and invalid run paths without mutating', async () => {
    const run = store.createRun({ title: 't', workflow: 'w', task: 't', steps: [] });
    const response = await apiRequest(app, `/api/v1/runs/${run.id}/pin`, {
      method: 'POST', body: '{"pinned":', headers: { 'content-type': 'application/json' },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toHaveProperty('error');
    expect(store.getRun(run.id)).not.toHaveProperty('pinned');
    expect((await postJson('/api/v1/runs/bad%20id/pin', {})).status).toBe(400);
  });

  it('ignores pin attempts on an archived run over the API', async () => {
    const run = store.createRun({ title: 't', workflow: 'w', task: 't', steps: [] });
    store.archive.setArchived(run.id, true);
    const response = await postJson(`/api/v1/runs/${run.id}/pin`, { pinned: true });
    expect(response.status).toBe(200);
    expect(await response.json()).not.toHaveProperty('pinned');
    store.archive.setArchived(run.id, false);
    expect(store.getRun(run.id)).not.toHaveProperty('pinnedAt');
  });

  // ---- createRunInputSchema.task -------------------------------------------------
  const stepsBody = { steps: [{ id: 'work', prompt: '{{task}}' }] };

  it('accepts a 100k-char task', async () => {
    const res = await postJson('/api/v1/runs', { ...stepsBody, task: 'x'.repeat(100_000) });
    expect(res.status).toBe(201);
    expect(captured?.task).toHaveLength(100_000);
  });

  it('rejects an over-cap task with a 400', async () => {
    const res = await postJson('/api/v1/runs', { ...stepsBody, task: 'x'.repeat(100_001) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('task');
    expect(captured).toBeUndefined();
  });

  // Preserve the route's pre-consolidation answers (hearsay-tools/cezarion#1792).
  // Field-by-field comparison found no differing bounds. These independent expected
  // answers guard the shared bounds, nested refinements and unknown-key stripping.
  const inlineBody = { ...stepsBody, task: 'work' };
  const agentStep = { id: 'work', prompt: '{{task}}' };
  const validationCases: { name: string; body: unknown; status: number; schemaValid?: boolean; forwarded?: Partial<StartRunInput> }[] = [
    { name: 'minimal inline chain', body: inlineBody, status: 201 },
    { name: 'catalog workflow', body: { workflow: 'quick-task', task: 'work' }, status: 201 },
    { name: 'neither workflow nor steps', body: { task: 'work' }, status: 400 },
    { name: 'both workflow and steps', body: { ...inlineBody, workflow: 'quick-task' }, status: 400 },
    { name: 'empty workflow', body: { workflow: '', task: 'work' }, status: 400 },
    { name: 'empty task', body: { ...inlineBody, task: '' }, status: 400 },
    { name: 'empty steps', body: { ...inlineBody, steps: [] }, status: 400 },
    { name: 'eight steps', body: { task: 'work', steps: Array.from({ length: 8 }, (_, i) => ({ ...agentStep, id: `s${i}` })) }, status: 201 },
    { name: 'nine steps', body: { task: 'work', steps: Array.from({ length: 9 }, (_, i) => ({ ...agentStep, id: `s${i}` })) }, status: 400 },
    { name: 'empty step id', body: { task: 'work', steps: [{ ...agentStep, id: '' }] }, status: 400 },
    { name: 'step without prompt or command', body: { task: 'work', steps: [{ id: 'work' }] }, status: 400 },
    { name: 'step with prompt and command', body: { task: 'work', steps: [{ ...agentStep, command: 'true' }] }, status: 400 },
    { name: 'step effort over cap', body: { task: 'work', steps: [{ ...agentStep, effort: 'x'.repeat(33) }] }, status: 400 },
    { name: 'step timeout at cap', body: { task: 'work', steps: [{ ...agentStep, timeoutMs: 2_147_483_647 }] }, status: 201 },
    { name: 'step timeout over cap', body: { task: 'work', steps: [{ ...agentStep, timeoutMs: 2_147_483_648 }] }, status: 400 },
    { name: 'negative timeout', body: { task: 'work', steps: [{ ...agentStep, timeoutMs: -1 }] }, status: 400 },
    { name: 'fractional timeout', body: { task: 'work', steps: [{ ...agentStep, timeoutMs: 0.5 }] }, status: 400 },
    { name: 'timeout on check', body: { task: 'work', steps: [{ id: 'check', command: 'true', timeoutMs: 0 }] }, status: 400 },
    // The contract takes any runner id; the route refuses one that no runner registered.
    { name: 'legacy runner', body: { ...inlineBody, runner: 'claude-cli' }, status: 400, schemaValid: true },
    { name: 'legacy step runner', body: { task: 'work', steps: [{ ...agentStep, runner: 'claude-cli' }] }, status: 400, schemaValid: true },
    { name: 'empty step profile', body: { task: 'work', steps: [{ ...agentStep, agentProfile: '' }] }, status: 400 },
    { name: 'step profile over cap', body: { task: 'work', steps: [{ ...agentStep, agentProfile: 'x'.repeat(65) }] }, status: 400 },
    { name: 'profile over cap', body: { ...inlineBody, agentProfile: 'x'.repeat(65) }, status: 400 },
    { name: 'empty task profile reaches account lookup', body: { ...inlineBody, agentProfile: '' }, status: 400, schemaValid: true },
    { name: 'effort at cap', body: { ...inlineBody, effort: 'x'.repeat(32) }, status: 201 },
    { name: 'effort over cap', body: { ...inlineBody, effort: 'x'.repeat(33) }, status: 400 },
    { name: 'trimmed system prompt at cap', body: { ...inlineBody, systemPrompt: ` ${'x'.repeat(20_000)} ` }, status: 201 },
    { name: 'system prompt over cap', body: { ...inlineBody, systemPrompt: 'x'.repeat(20_001) }, status: 400 },
    { name: 'malformed request id', body: { ...inlineBody, clientRequestId: 'bad' }, status: 400 },
    { name: 'invalid attachment media type', body: { ...inlineBody, images: [{ mediaType: 'audio/wav', data: 'x' }] }, status: 400 },
    { name: 'empty attachment data', body: { ...inlineBody, images: [{ mediaType: 'text/plain', data: '' }] }, status: 400 },
    { name: 'too many attachments', body: { ...inlineBody, images: Array.from({ length: 5 }, () => ({ mediaType: 'text/plain', data: 'eA==' })) }, status: 400 },
    { name: 'unknown keys stripped', body: { ...inlineBody, unknown: true }, status: 201 },
    { name: 'a timer wake-up limit', body: { ...inlineBody, wakeLimit: 'none' }, status: 201, forwarded: { wakeLimit: 'none' } },
    { name: 'timer wake-up limit over the maximum', body: { ...inlineBody, wakeLimit: 10_001 }, status: 400 },
    { name: 'invalid option value type', body: { ...inlineBody, pluginOptions: { pager: 1 } }, status: 400 },
    ...['model', 'worktree', 'autonomous', 'archiveWhenDone', 'autoMergePr', 'allowWorkers', 'allowMessaging', 'pluginOptions'].map((key) => ({
      name: `invalid ${key} type`, body: { ...inlineBody, [key]: 1 }, status: 400,
    })),
  ];

  it.each(validationCases)('POST /runs preserves $name', async ({ body, status, schemaValid, forwarded }) => {
    const response = await postJson('/api/v1/runs', body);
    expect(response.status).toBe(status);
    expect(createRunInputSchema.safeParse(body).success).toBe(schemaValid ?? (status === 201));
    if (status === 400) {
      expect(await response.json()).toHaveProperty('error');
      expect(captured).toBeUndefined();
    } else {
      expect(captured).toMatchObject({ task: 'work', ...forwarded });
    }
  });

  // ---- planSchema.task -----------------------------------------------------
  it('rejects an over-cap plan task with a 400 (before planChain runs)', async () => {
    const res = await postJson('/api/v1/plan', { task: 'x'.repeat(100_001) });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('task');
  });

  // ---- continue text -------------------------------------------------------
  it('accepts a 100k-char continue text', async () => {
    const run = store.createRun({ title: 't', workflow: 'w', task: 't', steps: [] });
    const res = await postJson(`/api/v1/runs/${run.id}/continue`, { text: 'y'.repeat(100_000) });
    expect(res.status).toBe(200);
    expect(continueText).toHaveLength(100_000);
  });

  it('rejects over-cap continue text with a 400', async () => {
    const run = store.createRun({ title: 't', workflow: 'w', task: 't', steps: [] });
    const res = await postJson(`/api/v1/runs/${run.id}/continue`, { text: 'y'.repeat(100_001) });
    expect(res.status).toBe(400);
    expect(continueText).toBeUndefined();
  });

  it('an empty continue body still resumes (text optional)', async () => {
    const run = store.createRun({ title: 't', workflow: 'w', task: 't', steps: [] });
    const res = await apiRequest(app, `/api/v1/runs/${run.id}/continue`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(continueText).toBeUndefined();
  });

  // ---- saveWorkflowSchema.description --------------------------------------
  it('accepts a workflow with a 2k-char description', async () => {
    const res = await postJson('/api/v1/workflows', {
      name: 'wf-ok',
      description: 'd'.repeat(2_000),
      skills: ['some-skill'],
    });
    expect(res.status).toBe(201);
  });

  it('rejects an over-cap workflow description with a 400', async () => {
    const res = await postJson('/api/v1/workflows', {
      name: 'wf-bad',
      description: 'd'.repeat(2_001),
      skills: ['some-skill'],
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('description');
  });

  it.each([0, 7_200_000])('preserves authored timeoutMs %i through workflow save and reload (#470)', async timeoutMs => {
    const response = await postJson('/api/v1/workflows', { name: 'timed-skill', steps: [
      { id: 'implement', skill: 'implement', prompt: '{{task}}', timeoutMs },
    ] });
    expect(response.status).toBe(201);
    const catalog = workflowsResponseSchema.parse(await (await apiRequest(app, '/api/v1/workflows')).json());
    expect(catalog.issues).toEqual([]);
    expect(catalog.workflows.find(w => w.name === 'timed-skill')?.steps).toEqual([
      { id: 'implement', skill: 'implement', prompt: '{{task}}', timeoutMs },
    ]);
  });

  it('round-trips workflow delegation config through save, catalog load, and YAML parse, and rejects 4-hop grants', async () => {
    const spawnGrant = {
      kinds: ['owned-isolated', 'shared'] as const,
      live: 16,
      children: {
        kinds: ['owned-isolated', 'shared'] as const,
        live: 8,
        children: { kinds: ['shared'] as const, live: 1 },
      },
    };
    const saveRes = await postJson('/api/v1/workflows', {
      name: 'campaign-flow',
      description: 'Three-hop campaign',
      allowWorkers: true,
      allowMessaging: false,
      wakeLimit: 'none',
      spawnGrant,
      skills: ['campaign'],
    });
    expect(saveRes.status).toBe(201);

    const catalog = workflowsResponseSchema.parse(await (await apiRequest(app, '/api/v1/workflows')).json());
    expect(catalog.issues).toEqual([]);
    expect(catalog.workflows.find(w => w.name === 'campaign-flow')).toMatchObject({
      name: 'campaign-flow',
      allowWorkers: true,
      allowMessaging: false,
      wakeLimit: 'none',
      spawnGrant,
    });

    const parseRes = await postJson('/api/v1/workflows/parse', {
      yaml: [
        'name: parsed-campaign',
        'allowWorkers: false',
        'allowMessaging: true',
        'wakeLimit: 250',
        'spawnGrant:',
        '  kinds: [shared]',
        '  live: 2',
        'skills:',
        '  - campaign',
      ].join('\n'),
    });
    expect(parseRes.status).toBe(200);
    expect(await parseRes.json()).toMatchObject({
      name: 'parsed-campaign',
      allowWorkers: false,
      allowMessaging: true,
      wakeLimit: 250,
      spawnGrant: { kinds: ['shared'], live: 2 },
    });

    const badRes = await postJson('/api/v1/workflows', {
      name: 'too-deep-flow',
      skills: ['campaign'],
      spawnGrant: {
        kinds: ['shared'],
        live: 1,
        children: {
          kinds: ['shared'],
          live: 1,
          children: { kinds: ['shared'], live: 1, children: { kinds: ['shared'], live: 1 } },
        },
      },
    });
    expect(badRes.status).toBe(400);
  });

  // ---- archive schema ------------------------------------------------------
  it('archives with no body', async () => {
    const run = store.createRun({ title: 't', workflow: 'w', task: 't', steps: [] });
    const res = await apiRequest(app, `/api/v1/runs/${run.id}/archive`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(store.getRun(run.id)?.archived).toBe(true);
  });

  it('rejects a wrong-typed archived flag with a 400', async () => {
    const run = store.createRun({ title: 't', workflow: 'w', task: 't', steps: [] });
    const res = await postJson(`/api/v1/runs/${run.id}/archive`, { archived: 'nope' });
    expect(res.status).toBe(400);
  });

  it('archive-finished accepts only a bounded list of named results alone and returns each archived root and pin once', async () => {
    const path = '/api/v1/p/default/runs/archive-finished';
    const finish = () => {
      const { id, createdAt } = store.createRun({ title: 'read', workflow: 'w', task: 't', steps: [] });
      setRunStatus(store, id, RUN_STATUS.done, { finishedAt: createdAt });
      store.readFlags.setRead(id);
      return id;
    };
    const shown = finish(), hidden = finish(), unread = finish();
    store.readFlags.setUnread(unread);
    store.readFlags.setPinned(shown, true);
    const named = (id: string) => ({ id, expectedResult: observedResult(store.getRun(id) ?? {}) });
    const results = [shown, unread, 'not-in-project', ...Array<string>(997).fill(shown)].map(named);
    // An id without the result that the user saw would archive a newer finish.
    for (const body of [{ ids: [shown] }, { results: [] }, { results: [{ id: shown }] }, { results: [{ ...named(shown), id: '' }] }, { results: [...results, named(shown)] },
      { results, scope: 'pinned' }, { results, filter: 'direct' }]) {
      expect((await postJson(path, body)).status).toBe(400);
    }
    const twice = [{ id: shown, expectedResult: 'id:older' }, named(shown)];
    expect(await (await postJson(path, { results: twice })).json()).toMatchObject({ archived: 0, ids: [], receipts: {}, skipped: [{ id: shown }] });
    expect(store.getRun(shown)).toMatchObject({ archived: false, pinned: true });
    const response = await postJson(path, { results });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ archived: 1, ids: [shown], pinnedIds: [shown], receipts: { [shown]: expect.any(String) }, skipped: [{ id: unread }, { id: 'not-in-project' }] });
    expect(store.getRun(hidden)?.archived).toBe(false);
    expect(store.getRun(unread)?.archived).toBe(false);
    expect(store.getRun(shown)?.archived).toBe(true);
  });

  // ---- archive-finished scope (#780) --------------------------------------------------------
  it.each(['/api/v1/runs/archive-finished', '/api/v1/p/default/runs/archive-finished'])(
    'archive-finished on %s: absent body sweeps, a scope narrows, an unknown scope is a 400',
    async (path) => {
      const mk = (pinned: boolean) => {
        const run = store.createRun({ title: 't', workflow: 'w', task: 't', steps: [] });
        setRunStatus(store, run.id, RUN_STATUS.done);
        if (pinned) store.readFlags.setPinned(run.id, true);
        return run.id;
      };
      const loose = mk(false);
      const pinned = mk(true);

      const bad = await postJson(path, { scope: 'nope' });
      expect(bad.status).toBe(400);
      expect(store.getRun(loose)?.archived).toBe(false);

      const scoped = await postJson(path, { scope: 'pinned' });
      expect(scoped.status).toBe(200);
      expect(await scoped.json()).toMatchObject({ archived: 1, ids: [pinned], pinnedIds: [pinned], skipped: [] });

      const mal = await apiRequest(app, path, {
        method: 'POST', body: '{"scope":', headers: { 'content-type': 'application/json' },
      });
      expect(mal.status).toBe(400);

      const unpinnedRes = await postJson(path, { scope: 'unpinned' });
      expect(unpinnedRes.status).toBe(200);
      expect(await unpinnedRes.json()).toMatchObject({ archived: 1, ids: [loose], pinnedIds: [], skipped: [] });
      store.archive.setArchived(loose, false);

      const all = await apiRequest(app, path, { method: 'POST' });
      expect(all.status).toBe(200);
      expect(await all.json()).toMatchObject({ archived: 1, ids: [loose], pinnedIds: [], skipped: [] });

      // Generic task-filter sweep: rejects legacy automation key, wrong types, and unknown filters.
      store.archive.setArchived(loose, false);
      expect((await postJson(path, { automation: true })).status).toBe(400);
      expect((await postJson(path, { filter: 123 })).status).toBe(400);
      const unknown = await postJson(path, { scope: 'unpinned', filter: 'unknown' });
      expect(unknown.status).toBe(400);
      expect(await unknown.json()).toMatchObject({ code: 'unknown_filter' });
      const manual = await postJson(path, { scope: 'unpinned', filter: 'direct' });
      expect(manual.status).toBe(200);
      expect(await manual.json()).toMatchObject({ archived: 1, ids: [loose], pinnedIds: [], skipped: [] });
    },
  );

  // ---- pin schema (#935) — the archive route's twin, so the same three cases ---------------
  it('pins with no body, and answers the updated record', async () => {
    const run = store.createRun({ title: 't', workflow: 'w', task: 't', steps: [] });
    const res = await apiRequest(app, `/api/v1/runs/${run.id}/pin`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect((await res.json()) as { pinned?: boolean }).toMatchObject({ id: run.id, pinned: true });
    expect(store.getRun(run.id)?.pinned).toBe(true);
  });

  it('unpins on {pinned:false}, leaving the record with no pin keys at all', async () => {
    const run = store.createRun({ title: 't', workflow: 'w', task: 't', steps: [] });
    await apiRequest(app, `/api/v1/runs/${run.id}/pin`, { method: 'POST' });
    const res = await postJson(`/api/v1/runs/${run.id}/pin`, { pinned: false });
    expect(res.status).toBe(200);
    // Absent, not `false`: the shape a Squawk that never heard of pins would have written.
    expect(await res.json()).not.toHaveProperty('pinned');
    expect(store.getRun(run.id)).not.toHaveProperty('pinned');
  });

  it('rejects a wrong-typed pinned flag with a 400', async () => {
    const run = store.createRun({ title: 't', workflow: 'w', task: 't', steps: [] });
    const res = await postJson(`/api/v1/runs/${run.id}/pin`, { pinned: 'nope' });
    expect(res.status).toBe(400);
  });

  it('answers 404 for a run that does not exist', async () => {
    const res = await apiRequest(app, '/api/v1/runs/no-such-run/pin', { method: 'POST' });
    expect(res.status).toBe(404);
  });

  // ---- open-in schema ------------------------------------------------------
  it('rejects an open-in with no target (400)', async () => {
    const run = store.createRun({ title: 't', workflow: 'w', task: 't', steps: [] });
    const res = await apiRequest(app, `/api/v1/runs/${run.id}/open-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  // ---- ui-state passthrough policy -----------------------------------------
  const putJson = (path: string, body: unknown) =>
    apiRequest(app, path, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it.each([0, -1, 1.5, '2', ''])('rejects invalid sidebar budgets at middleware: %j', async value => {
    const response = await putJson('/api/v1/ui-state', { sidebarLimits: { overall: value } });
    expect(response.status).toBe(400);
    expect(await (await apiRequest(app, '/api/v1/ui-state')).json()).not.toHaveProperty('sidebarLimits');
  });

  it('persists sidebar budgets on disk and reloads them through the default alias', async () => {
    const sidebarLimits = { overall: null, needsYou: 3, finished: 2, working: null };
    expect((await putJson('/api/v1/ui-state', { sidebarLimits })).status).toBe(200);
    expect(JSON.parse(readFileSync(join(repoRoot, '.ai/squawk/ui-state.json'), 'utf8')).sidebarLimits).toEqual(sidebarLimits);
    const reopened = createApp({ home: testHome(), repoRoot, store, manager: {} as RunManager, version: 'test', providerAuth: connectedProviderAuth() });
    expect(await (await apiRequest(reopened, '/api/v1/p/default/ui-state')).json()).toMatchObject({ sidebarLimits });
  });

  it('passes an unknown ui-state key through and persists it', async () => {
    const res = await putJson('/api/v1/ui-state', { someFuturePref: 'keep-me' });
    expect(res.status).toBe(200);
    const merged = (await res.json()) as Record<string, unknown>;
    expect(merged.someFuturePref).toBe('keep-me');
    const onDisk = JSON.parse(readFileSync(join(repoRoot, '.ai/squawk/ui-state.json'), 'utf8'));
    expect(onDisk.someFuturePref).toBe('keep-me');
  });

  it('rejects a ui-state body with too many top-level keys (400)', async () => {
    const body: Record<string, number> = {};
    for (let i = 0; i < 201; i++) body[`k${i}`] = i;
    const res = await putJson('/api/v1/ui-state', body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('too many keys');
  });

  it('accepts a valid known ui-state field', async () => {
    const res = await putJson('/api/v1/ui-state', { runsView: 'table' });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { runsView: string }).runsView).toBe('table');
  });

  // ---- how the body is parsed, not just what the schema says ----------------
  /**
   * These routes moved from parsing inline (`await c.req.json().catch(() => …)`) to Hono's
   * `validator('json')`, so that `hc` can typecheck request bodies. Hono's validator is stricter
   * than the old code in two ways that reach the wire: it answers a PLAIN-TEXT 400 for malformed
   * JSON, and it ignores a body sent without a JSON content-type. `jsonBody` exists to paper over
   * exactly that — the first two cases below fail against a bare `validator('json')`. The bodyless create-run case and the archive test above
   * pin the `absent` fallback, which a bare validator happens to satisfy today only because
   * Hono's stand-in `{}` agrees with these schemas; they are here so a change to either one
   * is a deliberate act.
   */
  describe('body parsing stays as tolerant as the inline parse it replaced', () => {
    it('answers malformed JSON with the {error} shape, not Hono plain text', async () => {
      const res = await apiRequest(app, '/api/v1/runs', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{ this is not json',
      });
      expect(res.status).toBe(400);
      expect(res.headers.get('content-type')).toContain('application/json');
      // The schema's own complaint about the fallback — the same text as before the move.
      expect(await res.json()).toHaveProperty('error');
      expect(captured).toBeUndefined();
    });

    it('still reads a body sent without a JSON content-type', async () => {
      const res = await apiRequest(app, '/api/v1/runs', {
        method: 'POST',
        body: JSON.stringify({ ...stepsBody, task: 'no content-type here' }),
      });
      expect(res.status).toBe(201);
      expect(captured?.task).toBe('no content-type here');
    });

    it('treats a body-less request as the route’s own fallback, not as {}', async () => {
      // `POST /runs` required a body before; a bodyless request must still 400 rather than
      // sail through on the `{}` Hono hands a validator when there is nothing to parse.
      const res = await apiRequest(app, '/api/v1/runs', { method: 'POST' });
      expect(res.status).toBe(400);
      expect(await res.json()).toHaveProperty('error');
      expect(captured).toBeUndefined();
    });

  });
});
