import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_SOURCE, makeHumanWait } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { AgentInput, ConversationState } from '@open-mercato/cezar-contract';
import {
  redactText, stageArchiveFields, stageCommit, stageConversation,
  stageDebouncedUpdate, stageDurableUpdate, stageLoaded, stagePullRequests, stageStepUpdate,
} from './record-write-rules.ts';
import { RunWriteRefusedError } from './run-claims-topic.ts';
import { RunConflictError } from './run-database.ts';
import { readPersistedRuns } from './run-store.testkit.ts';
import { RunStore, type RunRecord } from './store.ts';

const at = '2026-10-30T12:00:00.000Z';
const url = 'https://github.com/example/project/pull/42';
const issue = 'https://github.com/example/project/issues/7';
const redact = (text: string) => text.replaceAll('secret', '[REDACTED]');
function hooks(log: string[] = []): Parameters<typeof stageDebouncedUpdate>[2] {
  return {
    redact,
    restore: () => { log.push('restore'); },
    archive: (run: RunRecord, archived: boolean) => { log.push('archive'); stageArchiveFields(run, archived, at); },
    touch: () => { log.push('touch'); },
  };
}
function commit(run: RunRecord, previous?: RunRecord, blocker?: string) {
  return stageCommit(new Map([[run.id, run]]), {
    peek: () => previous, held: () => previous, completionArchiveBlocker: () => blocker,
    stageArchive: (staged, next, archived) => { stageArchiveFields(next, archived, at); staged.set(next.id, next); },
  }).get(run.id)!;
}

/** The two update saves, each answering the record it wrote: the durable save's staged copy, or
 *  the held record the debounced save changed. */
type Update = (run: RunRecord, patch: Parameters<typeof stageDurableUpdate>[1], callbacks: Parameters<typeof stageDurableUpdate>[2]) => RunRecord;
const durableUpdate: Update = (run, patch, callbacks) => stageDurableUpdate(run, patch, callbacks).run;
const debouncedUpdate: Update = (run, patch, callbacks) => { stageDebouncedUpdate(run, patch, callbacks); return run; };

afterEach(() => vi.unstubAllEnvs());

describe('a commit of a run this store does not hold (hearsay-tools/squawk#5912)', () => {
  // A live run belongs to the process that opened it, so its commit is refused before the revision check.
  it.each([
    ['in a plain reply wait', { status: RUN_STATUS.waiting, waits: [], replySince: at }, RunWriteRefusedError],
    ['in a plain reply wait an older version opened', { status: RUN_STATUS.waiting, waits: [] }, RunWriteRefusedError],
    ['finished', { status: RUN_STATUS.done }, RunConflictError],
  ] as const)('is refused for a run %s that another store changed after the read', (_name, over, refusal) => {
    const dir = mkdtempSync(join(tmpdir(), 'hsq-write-rules-'));
    const store = RunStore.open(dir, { keepLive: true });
    try {
      const change = (write: (other: RunStore) => void) => { const other = RunStore.open(dir, { keepLive: true }); try { write(other); } finally { other.close(); } };
      const run = makeRunRecord(over as Partial<RunRecord>);
      change(other => other.persistence.commitIndex(new Map([[run.id, run]])));
      const before = store.getRun(run.id)!;
      change(other => { other.updateRun(run.id, { title: 'changed by the other store' }); other.persistence.flush(); });
      expect(() => store.persistence.commitIndex(new Map([[run.id, { ...before, titleSummary: 'mine' }]]), undefined, { before: new Map([[run.id, before]]) }))
        .toThrow(refusal);
      expect(readPersistedRuns(dir)[0]).toMatchObject({ title: 'changed by the other store' });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('record write paths without a database', () => {
  // One rule on every path (hearsay-tools/cezarion#2322): a resume time stays only on a `waiting`
  // run. A `waiting` run with a time is a usage-limit hold, so no waiting run keeps a time without one.
  const throughLoad = (run: RunRecord) => { stageLoaded(run); return run; };
  const throughDebounced = (run: RunRecord) => { stageDebouncedUpdate(run, {}, hooks()); return run; };
  it.each([
    ['load', throughLoad], ['debounced update', throughDebounced], ['commit', (run: RunRecord) => commit(run)],
  ] as const)('applies the one stale-resume rule on %s', (_path, stage) => {
    const cases = [
      [RUN_STATUS.waiting, at, at],
      [RUN_STATUS.waiting, undefined, undefined],
      [RUN_STATUS.running, at, undefined],
      [RUN_STATUS.done, at, undefined],
    ] as const;
    for (const [status, autoResumeAt, kept] of cases) {
      const staged = stage(makeRunRecord({ status, autoResumeAt, autoResumeAttempts: 2 }));
      expect(staged.autoResumeAt, `${status} with ${autoResumeAt ?? 'no time'}`).toBe(kept);
      expect(staged.autoResumeAttempts).toBe(2);
    }
  });

  it.each([['debounced update', throughDebounced], ['commit', (run: RunRecord) => commit(run)]] as const)(
    'keeps a permission start exactly while its flag is up on %s', (_path, stage) => {
      vi.useFakeTimers({ now: Date.parse('2026-12-20T09:00:00.000Z'), toFake: ['Date'] });
      try {
        const cases = [
          [true, undefined, '2026-12-20T09:00:00.000Z'], [true, at, at], [false, at, undefined], [undefined, at, undefined], [false, undefined, undefined],
        ] as const;
        for (const [hasPendingPermission, permissionSince, kept] of cases) {
          expect(stage(makeRunRecord({ hasPendingPermission, permissionSince })).permissionSince).toBe(kept);
        }
      } finally { vi.useRealTimers(); }
    });

  it.each([
    ['debounced update', (held: RunRecord, next: RunRecord) => { stageDebouncedUpdate(held, next, hooks()); return held; }],
    ['commit', (held: RunRecord, next: RunRecord) => commit(next, held)],
  ] as const)('dates a plain reply wait at the write that enters it, and only there, on %s', (_path, write) => {
    const now = '2026-12-20T09:00:00.000Z';
    vi.useFakeTimers({ now: Date.parse(now), toFake: ['Date'] });
    try {
      const running = { status: RUN_STATUS.running }, plain = { status: RUN_STATUS.waiting, waits: [] };
      const asked = { status: RUN_STATUS.waiting, waits: [makeHumanWait({ askSeq: 1 })] };
      const held = { status: RUN_STATUS.waiting, autoResumeAt: at }, permission = { ...plain, hasPendingPermission: true };
      const cases: Array<[string, Partial<RunRecord>, Partial<RunRecord>, string | undefined]> = [
        ['the turn ends', running, plain, now], ['the last wait goes', asked, plain, now], ['a hold is withdrawn', held, { ...plain, autoResumeAt: undefined }, now],
        ['another write', { ...plain, replySince: at }, plain, at], ['another write on an older record', plain, plain, undefined],
        ['a permission is answered', { ...permission, replySince: at }, { ...plain, hasPendingPermission: false }, at],
        ['the run goes on', { ...plain, replySince: at }, running, undefined], ['a wait opens', { ...plain, replySince: at }, asked, undefined],
      ];
      for (const [name, before, after, kept] of cases) {
        const record = makeRunRecord(before);
        expect(write(record, { ...record, ...after }).replySince, name).toBe(kept);
      }
    } finally { vi.useRealTimers(); }
  });

  it('loads no run to date its reply wait, and adds no time when the run is not held', () => {
    const run = makeRunRecord({ status: RUN_STATUS.waiting, waits: [] }), peek = vi.fn(() => makeRunRecord({ status: RUN_STATUS.running }));
    const staged = stageCommit(new Map([[run.id, run]]), { peek, held: () => undefined, completionArchiveBlocker: () => undefined, stageArchive: vi.fn() });
    expect(peek).not.toHaveBeenCalled();
    expect(staged.get(run.id)?.replySince).toBeUndefined();
  });

  it('stages commit on a copy and leaves the held record untouched', () => {
    const original = makeRunRecord({ status: RUN_STATUS.done, autoResumeAt: at });
    expect(commit(original).autoResumeAt).toBeUndefined();
    expect(original.autoResumeAt).toBe(at);
  });

  it('preserves deletions and unchanged records during commit staging', () => {
    const run = makeRunRecord();
    const staged = stageCommit(new Map([[run.id, run], ['deleted', null]]), {
      peek: () => run, held: () => run, completionArchiveBlocker: () => undefined, stageArchive: vi.fn(),
    });
    expect(staged.get(run.id)).toBe(run);
    expect(staged.get('deleted')).toBeNull();
  });

  it.each([
    [true, false, undefined, 'complete', true],
    [true, false, 'attention', 'blocked', false],
    [false, true, undefined, 'pending', false],
  ] as const)('prepares completion archive=%s merge=%s blocker=%s', (archiveWhenDone, autoMergePr, blocker, phase, archived) => {
    const run = makeRunRecord({ status: RUN_STATUS.done, archiveWhenDone, autoMergePr });
    const staged = commit(run, undefined, blocker);
    expect(staged.completionAction).toMatchObject({ phase });
    expect(staged.archived).toBe(archived);
    expect(run.completionAction).toBeUndefined();
  });

  it.each([RUN_STATUS.running, RUN_STATUS.done])('retires unused completion intent on %s', status => {
    const run = makeRunRecord({ status, completionAction: { id: randomUUID(), phase: 'pending' } });
    expect(commit(run).completionAction).toBeUndefined();
  });

  it.each([['durable', durableUpdate], ['debounced', debouncedUpdate]] as const)('redacts patches and accumulates PRs on the %s update', (_save, stage) => {
    const run = makeRunRecord({ referencedIssueNumberSeeded: true });
    const next = stage(run, { title: 'secret', titleSummary: 'secret', error: 'secret', issueNumber: 7, pullRequestUrl: url }, hooks());
    expect(next).toMatchObject({ title: '[REDACTED]', titleSummary: '[REDACTED]', error: '[REDACTED]', issueNumber: 7 });
    expect(next.referencedIssueNumberSeeded).toBeUndefined();
    expect(next.pullRequests).toEqual([{ number: 42, url, source: 'created' }]);
  });

  it.each([['durable', durableUpdate], ['debounced', debouncedUpdate]] as const)('restores before patch mutation on the %s update', (_save, stage) => {
    const run = makeRunRecord({ archived: true });
    const before = { ...run };
    const callbacks = hooks();
    callbacks.restore = () => { throw Error('restore failed'); };
    expect(() => stage(run, { status: RUN_STATUS.done, archived: false }, callbacks)).toThrow('restore failed');
    expect(run).toEqual(before);
  });

  it.each([true, false])('resolves task refs on both paths, debounced=%s (hearsay-tools/cezarion#2323)', debounced => {
    const run = makeRunRecord({ referencedPrCandidates: [url], referencedIssueCandidates: [issue], autoResumeAt: at });
    const before = structuredClone(run);
    const log: string[] = [];
    const stage = debounced ? debouncedUpdate : durableUpdate;
    const next = stage(run, { task: `edited ${url} ${issue}`, status: RUN_STATUS.running }, hooks(log));
    expect(log).toEqual(debounced ? ['touch'] : []);
    expect(next.referencedPullRequestUrl).toBe(url);
    expect(next.referencedIssueUrl).toBe(issue);
    expect(next.issueNumber).toBe(7);
    expect(next.referencedIssueNumberSeeded).toBe(true);
    // The durable path stages a copy: the commit retires the stale resume and replaces the held record.
    expect(next.autoResumeAt).toBe(debounced ? undefined : at);
    if (!debounced) expect(run).toEqual(before);
  });

  it.each([undefined, issue])('revokes or updates a number seeded by task resolution: %s', resolved => {
    // Two candidates: the edited task picks one by its URL, or names neither and resolves none.
    const run = makeRunRecord({ referencedIssueCandidates: [issue, issue.replace(/7$/, '8')], issueNumber: 3, referencedIssueNumberSeeded: true });
    stageDebouncedUpdate(run, { task: resolved ? `edited ${resolved}` : 'edited' }, hooks());
    expect(run.issueNumber).toBe(resolved ? 7 : undefined);
    expect(run.referencedIssueNumberSeeded).toBe(resolved ? true : undefined);
  });

  it.each([true, false])('sets archive fields and retires appointments only on archive=%s', archived => {
    const run = makeRunRecord({ status: RUN_STATUS.waiting, autoResumeAt: at, autoResumeAttempts: 2, pinned: true, pinnedAt: at });
    stageArchiveFields(run, archived, at);
    expect(run.archived).toBe(archived);
    expect(run.archivedAt).toBe(archived ? at : undefined);
    // Archiving withdraws the usage-limit hold: the run settles failed, its appointment gone.
    expect(run.status).toBe(archived ? RUN_STATUS.failed : RUN_STATUS.waiting);
    expect(run.autoResumeAt).toBe(archived ? undefined : at);
    expect(run.autoResumeAttempts).toBe(archived ? undefined : 2);
    expect(run.pinned).toBe(archived ? undefined : true);
    expect(run.manualUnarchivedAt).toBe(archived ? undefined : at);
  });

  // hearsay-tools/cezarion#2325: the redact hook owns the opt-out, so patches always reach it.
  it.each(['0', '1'])('leaves the opt-out to the redact hook on text and patch paths with opt-out=%s', setting => {
    vi.stubEnv('HSQ_REDACT_SECRETS', setting);
    const host = vi.fn(() => ['host-secret-value']);
    const text = redactText('session-secret-value host-secret-value', ['session-secret-value'], host);
    expect(text).not.toContain('session-secret-value');
    expect(text.includes('host-secret-value')).toBe(setting === '0');
    const run = makeRunRecord();
    stageDebouncedUpdate(run, { error: 'secret' }, hooks());
    expect(run.error).toBe('[REDACTED]');
    expect(stageStepUpdate({ error: 'secret', name: 'secret' }, redact)).toEqual({ error: '[REDACTED]', name: 'secret' });
  });

  it.each([{ initial: [] }, { initial: [{ number: 42, url, source: 'created' as const }] }])('merges PRs without duplicate entries: %j', ({ initial }) => {
    const run = makeRunRecord({ pullRequests: initial });
    stagePullRequests(run, [{ number: 42, url, source: 'created' }]);
    expect(run.pullRequests).toEqual([{ number: 42, url, source: 'created' }]);
    expect(stagePullRequests(run, [{ number: 42, url, source: 'created' }])).toBe(false);
  });

  it.each([true, false])('stages redacted conversation and input with same recipient=%s', same => {
    const root = makeRunRecord({ id: randomUUID(), delegation: { role: 'root', permissions: [], receipts: [] } });
    const recipient = same ? root : makeRunRecord({ id: randomUUID() });
    const state: ConversationState = { messages: [{ id: randomUUID(), senderRunId: root.id, recipientRunId: recipient.id, kind: 'progress', text: 'secret', createdAt: at, requestHash: 'a'.repeat(64), state: 'accepted' }], outcomes: [] };
    const input: AgentInput = { id: randomUUID(), source: WAIT_SOURCE.agent, parentRunId: root.id, text: 'secret', createdAt: at };
    const staged = new Map<string, RunRecord>();
    stageConversation(staged, root, state, { recipientRunId: recipient.id, input }, () => recipient, redact);
    expect(staged.get(root.id)?.delegation).toMatchObject({ conversation: { messages: [{ ...state.messages[0], text: '[REDACTED]' }], outcomes: [] } });
    expect(staged.get(recipient.id)?.agentInputs?.[0]?.text).toBe('[REDACTED]');
    expect(recipient.agentInputs).toBeUndefined();
  });

});
