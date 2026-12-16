import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS, makeRunRecord } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, makePluginWait } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { WaitRowActionRequest } from '@open-mercato/cezar-contract/run-requests';
import type { WaitDisplayAction, WaitDisplayRow } from '@open-mercato/cezar-contract/waits';
import { registerBuiltInWaitKinds, sealBuiltInWaitKinds } from '../../built-in-wait-kinds.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import { unused } from '../unused.testkit.ts';
import type { RunModuleContext } from './types.ts';
import { WaitEngine } from './wait-engine.ts';
import { BUILT_IN_WAIT_ROWS } from './wait-kinds.ts';
import { projectWaitDisplay } from './wait-display.ts';
import { registerWaitKind, type WaitKindRegistration, type WaitRowActionContext } from './wait-kind-registry.ts';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const RUN_ID = uuid(1);
const FIXED_NOW = '2026-09-22T12:00:00.000Z';
const { humanOnly: _humanOnly, ...pluginBase } = BUILT_IN_WAIT_ROWS.plugin;

const calls: Array<{ waitId: string; request: WaitRowActionRequest; context: WaitRowActionContext }> = [];

function closeAction(n: number): WaitDisplayAction {
  return { id: `close-${n}`, label: `Close ${n}` };
}

function twoRows(waitId: string, kind: string): WaitDisplayRow[] {
  return [1, 2].map(n => ({
    id: `${waitId}:r${n}`, waitId, icon: WAIT_KIND.plugin, slot: 'plugin-wait-status', kind, label: `Row ${n}`, actions: [closeAction(n)],
  }));
}

function pluginKind(kind: string, over: Partial<WaitKindRegistration>): WaitKindRegistration {
  return { ...pluginBase, kind, isPlugin: true, requestKinds: [kind], answerKind: () => kind, displayLastSettled: { order: 9 }, ...over };
}

registerBuiltInWaitKinds();
registerWaitKind(pluginKind('multi.plugin', {
  describe: wait => twoRows(wait.id, 'multi.plugin'),
  act: (wait, request, context) => { calls.push({ waitId: wait.id, request, context }); return { ok: true }; },
}));
registerWaitKind(pluginKind('plain.plugin', { describe: wait => twoRows(wait.id, 'plain.plugin') }));
registerWaitKind(pluginKind('broken.plugin', {
  describe: wait => twoRows(wait.id, 'broken.plugin'),
  act: () => { throw new Error('plugin act crashed with a private detail'); },
}));
registerWaitKind(pluginKind('refusing.plugin', {
  describe: wait => twoRows(wait.id, 'refusing.plugin'),
  act: () => ({ ok: false, status: 409, code: 'plugin_refused', error: 'The plugin refused.' }),
}));
sealBuiltInWaitKinds();

const multi = makePluginWait({ id: uuid(10), pluginKind: 'multi.plugin', summary: 'Multi' });
const plain = makePluginWait({ id: uuid(11), pluginKind: 'plain.plugin', summary: 'Plain' });
const broken = makePluginWait({ id: uuid(12), pluginKind: 'broken.plugin', summary: 'Broken' });
const refusing = makePluginWait({ id: uuid(13), pluginKind: 'refusing.plugin', summary: 'Refusing' });

function runWith(over: Partial<RunRecord> = {}): RunRecord {
  return makeRunRecord({ id: RUN_ID, status: RUN_STATUS.waiting, waits: [multi, plain, broken, refusing], ...over });
}

function engineFor(run: RunRecord | undefined): WaitEngine {
  const context = unused<RunModuleContext>('context', { store: unused<RunStore>('store', { getRun: (id: string) => (id === RUN_ID ? run : undefined) }) });
  return new WaitEngine(context, unused<ConstructorParameters<typeof WaitEngine>[1]>('engine host', {}), 10);
}

beforeEach(() => {
  calls.length = 0;
  vi.useFakeTimers({ now: new Date(FIXED_NOW) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('row actions in the projection', () => {
  it('keeps the actions a kind with `act` declares on each open row', () => {
    const open = projectWaitDisplay(runWith())?.open ?? [];
    expect(open.filter(row => row.waitId === multi.id).map(row => [row.id, row.actions])).toEqual([
      [`${multi.id}:r1`, [closeAction(1)]],
      [`${multi.id}:r2`, [closeAction(2)]],
    ]);
  });

  it('drops the actions of a kind that has no `act`', () => {
    const rows = (projectWaitDisplay(runWith())?.open ?? []).filter(row => row.waitId === plain.id);
    expect(rows).toHaveLength(2);
    expect(rows.every(row => !('actions' in row))).toBe(true);
  });

  it('drops the actions of every settled row', () => {
    const run = runWith({ waits: [], status: RUN_STATUS.done, lastWaits: [{ ...multi, phase: WAIT_PHASE.resolved, resolvedAt: FIXED_NOW }] });
    const settled = projectWaitDisplay(run)?.settled ?? [];
    expect(settled).toHaveLength(2);
    expect(settled.every(row => !('actions' in row))).toBe(true);
  });

  it('drops the actions of a stored plugin wait whose kind is no longer registered', () => {
    const orphan = makePluginWait({ id: uuid(14), pluginKind: 'removed.plugin', summary: 'Orphan' });
    const rows = projectWaitDisplay(runWith({ waits: [orphan] }))?.open ?? [];
    expect(rows).toHaveLength(1);
    expect(rows[0]).not.toHaveProperty('actions');
  });
});

describe('WaitEngine.performRowAction', () => {
  it('calls `act` with the row the request names: row 2 of a wait that projects two rows', async () => {
    const run = runWith();
    const result = await engineFor(run).performRowAction(RUN_ID, multi.id, { rowId: `${multi.id}:r2`, actionId: 'close-2' });
    expect(result).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.waitId).toBe(multi.id);
    expect(calls[0]!.request).toEqual({ rowId: `${multi.id}:r2`, actionId: 'close-2' });
    expect(calls[0]!.context).toMatchObject({ runId: RUN_ID, run, row: { id: `${multi.id}:r2`, label: 'Row 2' } });
    // A plugin wait has no operator withdrawal: the engine refuses, and names no engine operation.
    expect(calls[0]!.context.withdraw()).toEqual({ ok: false, status: 409, code: 'action_not_available', error: 'This action is no longer available.' });
  });

  it('returns what `act` refused, unchanged', async () => {
    expect(await engineFor(runWith()).performRowAction(RUN_ID, refusing.id, { rowId: `${refusing.id}:r1`, actionId: 'close-1' }))
      .toEqual({ ok: false, status: 409, code: 'plugin_refused', error: 'The plugin refused.' });
  });

  it('refuses a run that does not exist', async () => {
    expect(await engineFor(undefined).performRowAction(RUN_ID, multi.id, { rowId: `${multi.id}:r1`, actionId: 'close-1' }))
      .toEqual({ ok: false, status: 404, code: 'run_not_found', error: 'Task not found.' });
    expect(calls).toEqual([]);
  });

  it('refuses a wait the run never held with 404, and one that ended with 409', async () => {
    const ended = makePluginWait({ id: uuid(20), pluginKind: 'multi.plugin', phase: WAIT_PHASE.resolved });
    const engine = engineFor(runWith({ lastWaits: [ended] }));
    expect(await engine.performRowAction(RUN_ID, uuid(99), { rowId: `${uuid(99)}:r1`, actionId: 'close-1' }))
      .toMatchObject({ ok: false, status: 404, code: 'wait_not_found' });
    expect(await engine.performRowAction(RUN_ID, ended.id, { rowId: `${ended.id}:r1`, actionId: 'close-1' }))
      .toMatchObject({ ok: false, status: 409, code: 'wait_already_ended' });
    expect(calls).toEqual([]);
  });

  it.each([
    ['a row the wait does not project', 'rX', 'close-1'],
    ['an action of another row of the same wait', 'r1', 'close-2'],
    ['an action nobody offered', 'r1', 'delete-everything'],
  ])('refuses %s with 409 action_not_available', async (_name, row, actionId) => {
    expect(await engineFor(runWith()).performRowAction(RUN_ID, multi.id, { rowId: `${multi.id}:${row}`, actionId }))
      .toEqual({ ok: false, status: 409, code: 'action_not_available', error: 'This action is no longer available.' });
    expect(calls).toEqual([]);
  });

  it('refuses an action on a kind that has no `act`, even when the row declared it', async () => {
    expect(await engineFor(runWith()).performRowAction(RUN_ID, plain.id, { rowId: `${plain.id}:r1`, actionId: 'close-1' }))
      .toMatchObject({ ok: false, status: 409, code: 'action_not_available' });
  });

  it('refuses a wait that is no longer open', async () => {
    const run = runWith({ waits: [{ ...multi, phase: WAIT_PHASE.cancelled, cancelledAt: FIXED_NOW }], status: RUN_STATUS.done });
    expect(await engineFor(run).performRowAction(RUN_ID, multi.id, { rowId: `${multi.id}:r1`, actionId: 'close-1' }))
      .toMatchObject({ ok: false, status: 409, code: 'action_not_available' });
    expect(calls).toEqual([]);
  });

  it('turns a throw of `act` into 500 action_failed, without its message or stack', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await engineFor(runWith()).performRowAction(RUN_ID, broken.id, { rowId: `${broken.id}:r1`, actionId: 'close-1' });
    expect(result).toEqual({ ok: false, status: 500, code: 'action_failed', error: 'The action failed. Try again.' });
    expect(warn).toHaveBeenCalledOnce();
  });
});
