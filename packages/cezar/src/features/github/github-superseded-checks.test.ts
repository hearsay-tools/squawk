// real-clock: fixed ISO check-run start times compared as strings; no clock read.
import { describe, expect, it } from 'vitest';
import {
  SUPERSEDED_NAME_LIMIT,
  isSupersededRun,
  parseSupersededRuns,
  supersededChecksArgs,
  type CheckRun,
} from './github-superseded-checks.ts';

/** hearsay-tools/squawk#5425: one rule says when a later run of a check replaced a cancelled one. */
const run = (over: Partial<CheckRun> = {}): CheckRun =>
  ({ name: 'signal', workflow: 'Review signal', startedAt: '2026-12-12T09:00:00Z', cancelled: true, ...over });
const later = (over: Partial<CheckRun> = {}): CheckRun => run({ startedAt: '2026-12-12T09:01:00Z', cancelled: false, ...over });

describe('isSupersededRun', () => {
  it('replaces a cancelled run by a later run, whatever event started it', () => {
    const cancelled = run();
    expect(isSupersededRun(cancelled, [cancelled, later()])).toBe(true);
  });

  it('counts a later run that is still pending', () => {
    const cancelled = run();
    expect(isSupersededRun(cancelled, [cancelled, later({ cancelled: false })])).toBe(true);
  });

  it('keeps a cancelled run when the later run was cancelled too', () => {
    const cancelled = run();
    expect(isSupersededRun(cancelled, [cancelled, later({ cancelled: true })])).toBe(false);
  });

  it('keeps a cancelled run that is the latest, or that no run replaces', () => {
    const cancelled = run({ startedAt: '2026-12-12T09:05:00Z' });
    expect(isSupersededRun(cancelled, [cancelled, later()])).toBe(false);
    expect(isSupersededRun(cancelled, [cancelled])).toBe(false);
  });

  it('keeps a cancelled run that another workflow or another check name could replace', () => {
    const cancelled = run();
    expect(isSupersededRun(cancelled, [cancelled, later({ workflow: 'Other' })])).toBe(false);
    expect(isSupersededRun(cancelled, [cancelled, later({ name: 'build' })])).toBe(false);
  });

  it.each<[string, Partial<CheckRun>]>([
    ['name', { name: '' }], ['workflow', { workflow: '' }], ['start', { startedAt: '' }],
  ])('never supersedes a run that misses its %s', (_label, missing) => {
    const cancelled = run(missing);
    // The later run shares the gap where it is part of the key, so only the cancelled run's own gap decides.
    const sameKey = { name: missing.name ?? 'signal', workflow: missing.workflow ?? 'Review signal' };
    expect(isSupersededRun(cancelled, [cancelled, later(sameKey)])).toBe(false);
  });

  it('keeps a cancelled run when the later run has no start time', () => {
    const cancelled = run();
    expect(isSupersededRun(cancelled, [cancelled, later({ startedAt: '' })])).toBe(false);
  });

  it('never supersedes a run that was not cancelled', () => {
    const passed = run({ cancelled: false });
    expect(isSupersededRun(passed, [passed, later()])).toBe(false);
  });
});

describe('supersededChecksArgs', () => {
  const pr = { repository: 'org/repo', headSha: 'a'.repeat(40) };

  it('sends every name as a string variable and keeps the names out of the query text', () => {
    const args = supersededChecksArgs(pr, ['signal', 'build "x"} { evil', 'signal'])!;
    const query = args[args.indexOf('-f') + 1]!;
    expect(args.slice(0, 4)).toEqual(['api', 'graphql', '--hostname', 'github.com']);
    expect(query).toContain('c0:checkRuns(first:100,filterBy:{checkName:$n0})');
    expect(query).toContain('c1:checkRuns(first:100,filterBy:{checkName:$n1})');
    expect(query).not.toContain('c2:');
    expect(query).not.toContain('evil');
    expect(args).toEqual(expect.arrayContaining(['n0=signal', 'n1=build "x"} { evil', 'owner=org', 'repo=repo', `sha=${pr.headSha}`]));
    expect(args).not.toContain('-F');
  });

  it('asks about no name or too many names', () => {
    expect(supersededChecksArgs(pr, [])).toBeUndefined();
    expect(supersededChecksArgs(pr, Array.from({ length: SUPERSEDED_NAME_LIMIT + 1 }, (_, index) => `check-${index}`))).toBeUndefined();
    expect(supersededChecksArgs(pr, Array.from({ length: SUPERSEDED_NAME_LIMIT }, (_, index) => `check-${index}`))).toBeDefined();
  });
});

describe('parseSupersededRuns', () => {
  it('reads each tuple, with a cancelled conclusion or status as cancelled', () => {
    const text = JSON.stringify([
      ['signal', 'Review signal', 'COMPLETED', 'CANCELLED', '2026-12-12T09:00:00Z'],
      ['signal', 'Review signal', 'IN_PROGRESS', '', '2026-12-12T09:01:00Z'],
    ]);
    expect(parseSupersededRuns(text)).toEqual([
      { name: 'signal', workflow: 'Review signal', startedAt: '2026-12-12T09:00:00Z', cancelled: true },
      { name: 'signal', workflow: 'Review signal', startedAt: '2026-12-12T09:01:00Z', cancelled: false },
    ]);
  });

  it.each(['', '{bad', '{}', '[["a"]]', '[[1,2,3,4,5]]'])('gives nothing for malformed data %j', (text) => {
    expect(parseSupersededRuns(text)).toBeUndefined();
  });
});
