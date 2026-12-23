import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pluginOptionsSchema } from '@open-mercato/cezar-contract/runs';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../core-registries.testkit.ts';
import { prepareRunHookPlaces, type CockpitNewTaskOptionDefinition } from '../core/cockpit-places/run-hooks-staging.ts';
import { newTaskOptionProviders, TaskOptionError } from '../core/cockpit-places/run-options.ts';
import { readPersistedRuns, seedRuns } from './run-store.testkit.ts';
import { RunStore } from './store.ts';
import { acceptTaskOptions, setTaskOption } from './task-options.ts';

const define = (id: string): CockpitNewTaskOptionDefinition => ({ id, order: 10, group: 'run', describe: () => null });
const mine = define('mine');
prepareRunHookPlaces([mine], [], 'my-plugin')();
prepareRunHookPlaces([define('theirs')], [], 'another-plugin')();
newTaskOptionProviders.seal();

const LIMIT = 32;
/** `count` options that other plugins left on the task. */
const others = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`other-${index}`, true]));

describe('setTaskOption', () => {
  let dir: string;
  let store: RunStore | undefined;

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'task-options-')); });
  afterEach(() => {
    if (store && !store.isClosed) store.close();
    store = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  /** A finished task that has `pluginOptions`, in an open store. */
  const open = (pluginOptions?: Record<string, boolean>): RunStore => {
    seedRuns(dir, [{ id: 'task', title: 'Saved', workflow: 'quick-task', task: 'work', status: RUN_STATUS.done,
      createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(), tokensUsed: 0, archived: false, steps: [], pluginOptions }]);
    return store = RunStore.open(dir);
  };
  const saved = (from: RunStore) => {
    from.persistence.flush();
    return (readPersistedRuns(dir)[0] as { pluginOptions?: unknown }).pluginOptions;
  };

  it('turns an option on and off on a finished task, and leaves the other options', () => {
    const runs = open({ theirs: true });
    expect(setTaskOption(runs, 'task', mine, true)).toMatchObject({ ok: true, run: { pluginOptions: { theirs: true, mine: true } } });
    expect(saved(runs)).toEqual({ theirs: true, mine: true });
    expect(setTaskOption(runs, 'task', mine, false)).toMatchObject({ ok: true, run: { pluginOptions: { theirs: true, mine: false } } });
    expect(saved(runs)).toEqual({ theirs: true, mine: false });
  });

  it('turns an option on for a running task that has none', () => {
    const runs = store = RunStore.open(dir);
    const { id } = runs.createRun({ title: 'Live', workflow: 'quick-task', task: 'work', steps: [] });
    expect(setTaskOption(runs, id, mine, true)).toMatchObject({ ok: true, run: { id, pluginOptions: { mine: true } } });
    expect(runs.getRun(id)?.pluginOptions).toEqual({ mine: true });
  });

  it('changes an option that the task has when the map is full', () => {
    const full = { ...others(LIMIT - 1), mine: true };
    const runs = open(full);
    expect(setTaskOption(runs, 'task', mine, false)).toMatchObject({ ok: true });
    expect(saved(runs)).toEqual({ ...full, mine: false });
  });

  it('takes the last free place and refuses one option more', () => {
    expect(pluginOptionsSchema.safeParse(others(LIMIT)).success).toBe(true);
    expect(pluginOptionsSchema.safeParse(others(LIMIT + 1)).success).toBe(false);
    const almost = open(others(LIMIT - 1));
    expect(setTaskOption(almost, 'task', mine, true)).toMatchObject({ ok: true });
    almost.close();
    const full = open(others(LIMIT));
    const update = vi.spyOn(full, 'updateRun');
    expect(setTaskOption(full, 'task', mine, true)).toEqual({ ok: false, reason: 'full',
      error: "This task already has 32 options, the most a task can have, so it cannot take 'mine'." });
    expect(update).not.toHaveBeenCalled();
    expect(saved(full)).toEqual(others(LIMIT));
  });

  it.each([
    { options: undefined, value: false, why: 'the task has no options' },
    { options: others(LIMIT), value: false, why: 'the full map does not have it' },
    { options: { mine: false }, value: false, why: 'it is off' },
    { options: { mine: true }, value: true, why: 'it is on' },
  ])('writes nothing when it sets $value and $why', ({ options, value }) => {
    const runs = open(options);
    const update = vi.spyOn(runs, 'updateRun');
    expect(setTaskOption(runs, 'task', mine, value)).toEqual({ ok: true, run: runs.getRun('task') });
    expect(update).not.toHaveBeenCalled();
    expect(runs.getRun('task')?.pluginOptions).toEqual(options);
  });

  it('refuses a definition with the id of an option that another plugin registered', () => {
    const runs = open({ theirs: true });
    expect(() => setTaskOption(runs, 'task', define('theirs'), false)).toThrow(new TaskOptionError("Task option 'theirs' belongs to another plugin."));
    expect(runs.getRun('task')?.pluginOptions).toEqual({ theirs: true });
  });

  it('refuses a definition that no plugin registered, also when the task has an option of that id', () => {
    const runs = open({ stranger: true });
    expect(() => setTaskOption(runs, 'task', define('stranger'), false)).toThrow(new TaskOptionError("Task option 'stranger' is not registered."));
    expect(() => setTaskOption(runs, 'task', define('constructor'), true)).toThrow('is not registered');
    expect(runs.getRun('task')?.pluginOptions).toEqual({ stranger: true });
  });

  it('refuses a value that is not a boolean', () => {
    expect(() => setTaskOption(open(), 'task', mine, 'yes' as unknown as boolean)).toThrow("Task option 'mine' takes true or false.");
  });

  it('answers not-found for a task this server cannot write', () => {
    const runs = open();
    const missing = (id: string) => ({ ok: false, reason: 'not-found', error: `This server cannot change task ${id}: it does not have it.` });
    expect(setTaskOption(runs, 'gone', mine, true)).toEqual(missing('gone'));
    vi.spyOn(runs, 'updateRun').mockReturnValueOnce(undefined); // another process owns the task
    expect(setTaskOption(runs, 'task', mine, true)).toEqual(missing('task'));
    runs.close();
    expect(setTaskOption(runs, 'task', mine, true)).toEqual(missing('task'));
  });

  it('accepts exactly the options a host names for its store', () => {
    const runs = open();
    const staged = define('staged');
    acceptTaskOptions(runs, [staged]);
    expect(setTaskOption(runs, 'task', staged, true)).toMatchObject({ ok: true });
    expect(() => setTaskOption(runs, 'task', define('staged'), false)).toThrow('belongs to another plugin');
    expect(() => setTaskOption(runs, 'task', mine, true)).toThrow('is not registered');
  });
});
