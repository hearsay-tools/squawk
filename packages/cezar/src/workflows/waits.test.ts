import '../features/pull-requests/boot.testkit.ts';
import { ciWatchRequest } from '../features/pull-requests/pr-wait-kind.ts';
import '../features/conversations/boot.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { makeCardWait, makePluginWait, WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { describe, expect, it } from 'vitest';
import { ciWaitSchema } from '@open-mercato/cezar-contract/ci-wait';
import type { PrWaitEntry, HumanWaitEntry, ProcessWaitEntry, RequestWaitEntry, TaskWaitEntry, TimerWaitEntry, Wait } from '@open-mercato/cezar-contract';
import { chargesBudget, identicalWait, isSquawkHumanWait, isMonitoringTimer, MONITORING_WAKE_NUDGE, openWaitList, openWaits, openWaitsFooter, resolvedWaits, waitResultText } from './waits.ts';
import { normalizePrUrl } from '../features/pull-requests/pr-wait-kind.ts';

// hearsay-tools/cezarion#1233: the wait list's pure helpers. RunManager behaviour lives in
// the ci-wait*.test.ts files and the U-cells in the waits-parity-<part>-cells.testkit.ts modules.
const ci = (over: Partial<PrWaitEntry> = {}): PrWaitEntry => ({
  id: '11111111-1111-4111-8111-111111111111', kind: WAIT_KIND.pr, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, generation: 'gen', turnId: 'turn-1',
  timeoutSeconds: 1800, until: 'checks' as const, wakeOnConflict: true, checks: 'required' as const, prUrl: 'https://github.com/Acme/Repo/pull/12', repository: 'Acme/Repo', prNumber: 12, headSha: 'a'.repeat(40),
  registeredAt: '2026-10-17T10:00:00.000Z', deadline: '2026-10-17T10:30:00.000Z', phase: WAIT_PHASE.open, ...over,
});
const timer = (over: Partial<TimerWaitEntry> = {}): TimerWaitEntry => ({
  id: '22222222-2222-4222-8222-222222222222', kind: WAIT_KIND.timer, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, turnId: 'turn-1', seconds: 120,
  registeredAt: '2026-10-17T10:00:00.000Z', deadline: '2026-10-17T10:02:00.000Z', phase: WAIT_PHASE.open, ...over,
});
const result = { outcome: 'passed' as const, headSha: 'a'.repeat(40), observedAt: '2026-10-17T10:05:00.000Z', checks: [], totalChecks: 1, truncated: false };

describe('wait list helpers (hearsay-tools/cezarion#1233)', () => {
  it('splits open from resolved waits and orders resolved ones oldest resolvedAt first', () => {
    const late = timer({ id: '33333333-3333-4333-8333-333333333333', phase: WAIT_PHASE.resolved, resolvedAt: '2026-10-17T10:09:00.000Z' });
    const early = ci({ phase: WAIT_PHASE.resolved, resolvedAt: '2026-10-17T10:05:00.000Z', result });
    const open = timer();
    const waits: Wait[] = [late, open, early];
    expect(openWaits({ waits })).toEqual([open]);
    expect(resolvedWaits({ waits }).map(wait => wait.id)).toEqual([early.id, late.id]);
    expect(openWaits({})).toEqual([]);
    expect(resolvedWaits({})).toEqual([]);
  });

  it('lists open waits with a CI or timer summary for the tool answers', () => {
    expect(openWaitList([ci(), timer(), timer({ id: '33333333-3333-4333-8333-333333333333', note: 'check the deploy' }), ci({ id: '44444444-4444-4444-8444-444444444444', phase: WAIT_PHASE.resolved, result })])).toEqual([
      { wait_id: ci().id, kind: WAIT_KIND.pr, deadline: ci().deadline, summary: 'CI for Acme/Repo#12' },
      { wait_id: timer().id, kind: WAIT_KIND.timer, deadline: timer().deadline, summary: 'timer' },
      { wait_id: '33333333-3333-4333-8333-333333333333', kind: WAIT_KIND.timer, deadline: timer().deadline, summary: 'timer: check the deploy' },
    ]);
    // The answer schema caps a summary at 256 characters, whatever the note holds.
    expect(openWaitList([timer({ note: 'x'.repeat(512) })])[0]!.summary).toHaveLength(256);
  });

  it('identical CI registration matches the same PR whatever its timeout or spelling', () => {
    const waits = [ci()];
    expect(identicalWait(waits, { kind: WAIT_KIND.pr, pr: 'https://github.com/acme/repo/pull/12', timeout_seconds: 60 }, 'turn-9')).toBe(waits[0]);
    expect(identicalWait(waits, { kind: WAIT_KIND.pr, pr: 'https://github.com/acme/repo/pull/13', timeout_seconds: 1800 }, 'turn-1')).toBeUndefined();
    // Only an open wait repeats: a resolved one is owed, and a new registration watches afresh.
    expect(identicalWait([ci({ phase: WAIT_PHASE.resolved, result })], { kind: WAIT_KIND.pr, pr: ci().prUrl, timeout_seconds: 1800 }, 'turn-1')).toBeUndefined();
    expect(normalizePrUrl('https://github.com/Acme/Repo/pull/12/')).toBe('https://github.com/acme/repo/pull/12');
  });

  // hearsay-tools/cezarion#1425: the target and the conflict switch are part of a PR wait's identity.
  it('identical PR registration also matches the target, the conflict switch and the checks scope', () => {
    const waits = [ci()];
    expect(identicalWait(waits, { kind: WAIT_KIND.pr, pr: ci().prUrl, checks: 'all' }, 'turn-1')).toBeUndefined();
    expect(identicalWait([ci({ checks: 'all' })], { kind: WAIT_KIND.pr, pr: ci().prUrl, checks: 'all' }, 'turn-1')).toBeDefined();
    expect(identicalWait(waits, { kind: WAIT_KIND.pr, pr: ci().prUrl, until: 'merge' }, 'turn-1')).toBeUndefined();
    expect(identicalWait(waits, { kind: WAIT_KIND.pr, pr: ci().prUrl, wake_on_conflict: false }, 'turn-1')).toBeUndefined();
    expect(identicalWait(waits, { kind: WAIT_KIND.pr, pr: ci().prUrl, until: 'checks', wake_on_conflict: true }, 'turn-1')).toBe(waits[0]);
    const merge = [ci({ until: 'merge' })];
    expect(identicalWait(merge, { kind: WAIT_KIND.pr, pr: ci().prUrl, until: 'merge' }, 'turn-2')).toBe(merge[0]);
    expect(identicalWait(merge, { kind: WAIT_KIND.pr, pr: ci().prUrl }, 'turn-2')).toBeUndefined();
    // Standing watches upsert in registerPrWait instead of matching one-shot waits via identicalWait.
    expect(identicalWait(merge, { kind: WAIT_KIND.pr, pr: ci().prUrl, watch: { wake_on: ['merge_blocked'] } }, 'turn-2')).toBeUndefined();
    const standing = ci({ until: 'merge', watchId: '11111111-1111-4111-8111-111111111111', wakeOn: ['merge_blocked'] });
    expect(identicalWait([standing], { kind: WAIT_KIND.pr, pr: ci().prUrl, until: 'merge' }, 'turn-2')).toBeUndefined();
  });

  it('names a standing PR watch and explains blocked as an observation, never merge authority', () => {
    const wait = ci({ until: 'merge', watchId: '11111111-1111-4111-8111-111111111111', wakeOn: ['merge_blocked'] });
    expect(openWaitList([wait])[0]!.summary).toBe('watching Acme/Repo#12 (merge_blocked)');
    expect(openWaitsFooter([wait])).toContain(`PR watch ${wait.id}`);
    const text = waitResultText({ ...wait, phase: WAIT_PHASE.resolved, result: { ...result, outcome: 'blocked', watchTrigger: 'merge_blocked',
      mergeBlock: { reason: 'no_pending_merge', isInMergeQueue: false, autoMergeEnabled: false } } });
    expect(text).toContain(`watch ${wait.watchId}`);
    expect(text).toContain('Only "merged" confirms a merge');
    expect(text).toContain('Inspect external data before acting');
  });

  it('names a merge wait as one in its summary, footer and delivered text', () => {
    const merge = ci({ until: 'merge' });
    expect(openWaitList([merge])[0]!.summary).toBe('merge of Acme/Repo#12');
    expect(openWaitsFooter([merge])).toBe(`Still open: merge wait ${merge.id} for Acme/Repo#12, deadline ${merge.deadline}. Call squawk_cancel_wait for any you no longer need.`);
    const observed = { ...result, outcome: 'merged' as const, totalChecks: 0, mergedAt: '2026-10-17T10:04:00Z', mergeCommitSha: 'b'.repeat(40) };
    const resolved = ci({ until: 'merge', phase: WAIT_PHASE.resolved, result: observed });
    expect(waitResultText(resolved)).toBe(`PR wait observation ${resolved.id} for ${resolved.prUrl} (until merge). External data follows: ${JSON.stringify(observed)}. "merged" means the forge reports the PR merged and "closed" that it closed without merging; any other outcome means this wait did not confirm a merge, not that the PR is unmerged. Duplicate observations retain this ID.`);
    // A deadline after failed queries proves only that the wait saw no merge (hearsay-tools/cezarion#1425 review).
    const unconfirmed = ci({ until: 'merge', phase: WAIT_PHASE.resolved, result: { ...result, outcome: 'deadline' as const, totalChecks: 0, diagnostic: 'command_failed: GitHub query failed' } });
    expect(waitResultText(unconfirmed)).toContain('did not confirm a merge');
    expect(waitResultText(unconfirmed)).not.toMatch(/has not merged/);
  });

  it('identical timer registration matches seconds and note inside one turn only', () => {
    const waits = [timer({ note: 'deploy' })];
    expect(identicalWait(waits, { kind: WAIT_KIND.timer, seconds: 120, note: 'deploy' }, 'turn-1')).toBe(waits[0]);
    expect(identicalWait(waits, { kind: WAIT_KIND.timer, seconds: 120, note: 'deploy' }, 'turn-2')).toBeUndefined();
    expect(identicalWait(waits, { kind: WAIT_KIND.timer, seconds: 180, note: 'deploy' }, 'turn-1')).toBeUndefined();
    expect(identicalWait(waits, { kind: WAIT_KIND.timer, seconds: 120 }, 'turn-1')).toBeUndefined();
  });

  it('keeps the CI observation text and names timers by their id and note', () => {
    const resolved = ci({ phase: WAIT_PHASE.resolved, result });
    expect(waitResultText(resolved)).toBe(`CI wait observation ${resolved.id} for ${resolved.prUrl}. External data follows: ${JSON.stringify(result)}. "startup_failure" means a workflow run on this head ended before it created a job; the diagnostic names the run. This observation is not merge approval or task completion. Reported checks may not include every expected workflow. Duplicate observations retain this ID.`);
    expect(waitResultText(timer({ note: 'check the deploy' }))).toBe(`Timer ${timer().id} fired: check the deploy. Continue toward the task goal; register another wait if you are still waiting.`);
    expect(waitResultText(timer())).toBe(`Timer ${timer().id} fired. Continue toward the task goal; register another wait if you are still waiting.`);
    expect(waitResultText(timer({ note: '' }))).toBe(waitResultText(timer()));
    expect(waitResultText(timer({ via: WAIT_VIA['monitoring-line'] }))).toBe(MONITORING_WAKE_NUDGE);
    expect(waitResultText({ ...resolved, note: 'merge it' })).toBe(`${waitResultText(resolved)}\nYour note: merge it`);
    expect(waitResultText({ ...resolved, note: '' })).toBe(waitResultText(resolved));
    expect(waitResultText(timer({ via: WAIT_VIA['schedule-wakeup'] }))).toBe(MONITORING_WAKE_NUDGE);
    expect(isMonitoringTimer(timer())).toBe(false);
    expect(isMonitoringTimer(ci())).toBe(false);
  });

  it('the footer lists every open wait and is absent when none is open', () => {
    expect(openWaitsFooter([])).toBeUndefined();
    expect(openWaitsFooter([ci({ phase: WAIT_PHASE.resolved, result })])).toBeUndefined();
    expect(openWaitsFooter([ci(), timer({ note: 'deploy' }), timer({ id: '33333333-3333-4333-8333-333333333333' })])).toBe(
      `Still open: CI wait ${ci().id} for Acme/Repo#12, deadline ${ci().deadline}; timer ${timer().id} at ${timer().deadline} (deploy); ` +
      `timer 33333333-3333-4333-8333-333333333333 at ${timer().deadline}. Call squawk_cancel_wait for any you no longer need.`);
  });

  // A card whose answer is being delivered is `submitting`: the message that answers it does not
  // list it as still open, and a barrier with no open card is left out.
  it('with the run\'s cards, a card barrier names only its open cards', () => {
    const [open, sending] = ['66666666-6666-4666-8666-666666666666', '77777777-7777-4777-8777-777777777777'];
    const barrier = makeCardWait({ id: '88888888-8888-4888-8888-888888888888', cardIds: [open, sending] });
    expect(openWaitsFooter([barrier])).toContain(`blocking card barrier ${barrier.id} (2 open)`);
    // oxlint-disable-next-line cez/test-enum-literal -- card phases; cards export no phase constants
    const cards = [{ id: open, phase: 'open' as const }, { id: sending, phase: 'submitting' as const }];
    expect(openWaitsFooter([barrier], cards)).toBe(`Still open: blocking card barrier ${barrier.id} (1 open). Use squawk_action clear for any blocking card you no longer need.`);
    expect(openWaitsFooter([barrier, ci()], cards.slice(1))).toBe(
      `Still open: CI wait ${ci().id} for Acme/Repo#12, deadline ${ci().deadline}. Call squawk_cancel_wait for any you no longer need.`);
    expect(openWaitsFooter([barrier], cards.slice(1))).toBeUndefined();
  });

  it('a question is answered by the reply; only the other waits are offered for cancel', () => {
    const human: HumanWaitEntry = { id: '55555555-5555-4555-8555-555555555555', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask,
      registeredAt: '2026-10-17T10:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'turn-1', askSeq: 4 };
    const hidden: HumanWaitEntry = { ...human, source: WAIT_SOURCE.cezar, via: WAIT_VIA['no-wait'] };
    expect(openWaitsFooter([human, ci()])).toBe(
      `Still open: your question ${human.id} to the user; CI wait ${ci().id} for Acme/Repo#12, deadline ${ci().deadline}. The user's reply answers your question; call squawk_cancel_wait for any CI, task, request, process or subagent wait or timer you no longer need.`);
    expect(openWaitsFooter([human])).toBe(`Still open: your question ${human.id} to the user. The user's reply answers it.`);
    expect(openWaitsFooter([hidden])).toBeUndefined();
  });

  it('footer lists an open worker wait', () => {
    const base = { id: '77777777-7777-4777-8777-777777777777', source: WAIT_SOURCE.agent, via: WAIT_VIA['cez-worker-wait'], turnId: 'turn-1', timeoutSeconds: 600, mode: 'any',
      registeredAt: '2026-10-17T10:00:00.000Z', deadline: '2026-10-17T10:10:00.000Z', phase: WAIT_PHASE.open } as const;
    const w = '88888888-8888-4888-8888-888888888888', x = '99999999-9999-4999-8999-999999999999';
    const byWorker: TaskWaitEntry = { ...base, kind: WAIT_KIND.task, ids: [w, x], for: ['settled'], relation: 'supervised', revisions: [], outcomes: [] };
    const byRequest: RequestWaitEntry = { ...base, kind: WAIT_KIND.request, id: '77777777-7777-4777-8777-777777777778', requestIds: [w], requestOutcomes: [] };
    expect(openWaitsFooter([byWorker])).toBe(`Still open: worker wait ${byWorker.id} on 2 workers, deadline ${base.deadline}. Call squawk_cancel_wait for any you no longer need.`);
    // hearsay-tools/cezarion#1995: a wait on replies never says "worker".
    expect(openWaitsFooter([byRequest])).toContain(`request wait ${byRequest.id} on 1 reply, deadline`);
    // The squawk_wait answer's open_waits summary reads the same.
    expect(openWaitList([byWorker, byRequest]).map(open => open.summary)).toEqual(['worker wait on 2 workers', 'request wait on 1 reply']);
    // Beside a question, the cancel guidance covers worker waits too.
    const human: HumanWaitEntry = { id: '55555555-5555-4555-8555-555555555555', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask,
      registeredAt: '2026-10-17T10:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'turn-1', askSeq: 4 };
    expect(openWaitsFooter([human, byWorker])).toContain('call squawk_cancel_wait for any CI, task, request, process or subagent wait or timer you no longer need.');
    // Squawk's completion wait has no deadline (hearsay-tools/cezarion#1301).
    const { deadline: _deadline, timeoutSeconds: _timeout, ...undated } = byWorker;
    const completion: TaskWaitEntry = { ...undated, source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion, mode: 'all' };
    expect(openWaitsFooter([completion])).toBe(`Still open: worker wait ${completion.id} on 2 workers, no deadline. Call squawk_cancel_wait for any you no longer need.`);
  });

  // Squawk's own wait stands in for a wait the agent never registered (hearsay-tools/cezarion#1234):
  // listing it back would tell the agent it asked the user something.
  it('leaves Squawk\'s own human wait out of the list and the footer the agent reads', () => {
    const noWait: HumanWaitEntry = { id: '66666666-6666-4666-8666-666666666666', kind: WAIT_KIND.human, source: WAIT_SOURCE.cezar, via: WAIT_VIA['no-wait'],
      registeredAt: '2026-10-17T10:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'no-wait', askSeq: 7 };
    expect(isSquawkHumanWait(noWait)).toBe(true);
    expect(isSquawkHumanWait({ ...noWait, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask })).toBe(false);
    expect(openWaitList([noWait])).toEqual([]);
    expect(openWaitsFooter([noWait])).toBeUndefined();
    expect(openWaitsFooter([noWait, ci()])).toBe(
      `Still open: CI wait ${ci().id} for Acme/Repo#12, deadline ${ci().deadline}. Call squawk_cancel_wait for any you no longer need.`);
  });

  it('hands the CI watcher a valid schema-3 wait', () => {
    expect(ciWaitSchema.safeParse(ciWatchRequest(ci())).success).toBe(true);
  });
});

// hearsay-tools/cezarion#1446: a background command the agent started, watched by its PID.
describe('process waits', () => {
  const proc = (over: Partial<ProcessWaitEntry> = {}): ProcessWaitEntry => ({
    id: '77777777-7777-4777-8777-777777777777', kind: WAIT_KIND.process, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, turnId: 'turn-1', timeoutSeconds: 1800,
    pid: 4242, startToken: 'boot:1', registeredAt: '2026-10-17T10:00:00.000Z', deadline: '2026-10-17T10:30:00.000Z', phase: WAIT_PHASE.open, ...over,
  });
  const observedAt = '2026-10-17T10:05:00.000Z';
  const settled = (result: ProcessWaitEntry['result'], over: Partial<ProcessWaitEntry> = {}) => proc({ phase: WAIT_PHASE.resolved, resolvedAt: observedAt, result, ...over });

  it('lists an open process wait with its deadline and PID', () => {
    expect(openWaitList([proc(), proc({ id: '88888888-8888-4888-8888-888888888888', note: 'build' })])).toEqual([
      { wait_id: proc().id, kind: WAIT_KIND.process, deadline: proc().deadline, summary: 'process 4242' },
      { wait_id: '88888888-8888-4888-8888-888888888888', kind: WAIT_KIND.process, deadline: proc().deadline, summary: 'process 4242: build' },
    ]);
  });

  it('a repeat matches the same PID, start token and exit file, whatever the timeout or note', () => {
    const open = proc({ exitFile: '/t/build.exit' });
    expect(identicalWait([open], { kind: WAIT_KIND.process, pid: 4242, exit_file: 'build.exit', timeout_seconds: 60, note: 'x' }, 'turn-2', { startToken: 'boot:1', exitFile: '/t/build.exit' })).toBe(open);
    expect(identicalWait([open], { kind: WAIT_KIND.process, pid: 4242, timeout_seconds: 60 }, 'turn-2', { startToken: 'boot:2', exitFile: '/t/build.exit' })).toBeUndefined();
    expect(identicalWait([open], { kind: WAIT_KIND.process, pid: 4242, timeout_seconds: 60 }, 'turn-2', { startToken: 'boot:1' })).toBeUndefined();
    expect(identicalWait([{ ...open, phase: WAIT_PHASE.resolved }], { kind: WAIT_KIND.process, pid: 4242, timeout_seconds: 60 }, 'turn-2', { startToken: 'boot:1', exitFile: '/t/build.exit' })).toBeUndefined();
  });

  it('wakes with the outcome, the PID and the note, and nothing read from the command', () => {
    const id = proc().id;
    expect(waitResultText(settled({ outcome: 'exit_file', observedAt, exitCode: 0 }, { note: 'build' }))).toBe(`Process wait ${id} for PID 4242 (build): exited with code 0. Read the command's output with your own tools.`);
    expect(waitResultText(settled({ outcome: 'exit_file', observedAt, exitFileNote: 'not-an-exit-code' }))).toBe(`Process wait ${id} for PID 4242: exit file present, not an exit code. Read the command's output with your own tools.`);
    expect(waitResultText(settled({ outcome: 'exited', observedAt }))).toBe(`Process wait ${id} for PID 4242: exited, code unknown. Read the command's output with your own tools.`);
    // hearsay-tools/cezarion#3097: a PID that was already gone at registration is not read as a finished command.
    const registeredAt = proc().registeredAt;
    expect(waitResultText(settled({ outcome: 'exited', observedAt: registeredAt }, { startToken: undefined }))).toBe(`Process wait ${id} for PID 4242: PID 4242 was not running when this wait was registered. If the command should still run, this is not its PID: find the command before you start it again. Read the command's output with your own tools.`);
    expect(waitResultText(settled({ outcome: 'exited', observedAt: registeredAt }))).toContain(': exited, code unknown.');
    expect(waitResultText(settled({ outcome: 'exited', observedAt }, { startToken: undefined }))).toContain(': exited, code unknown.');
    expect(waitResultText(settled({ outcome: 'exit_file', observedAt: registeredAt, exitCode: 0 }, { startToken: undefined }))).toContain(': exited with code 0.');
    expect(waitResultText(settled({ outcome: 'deadline', observedAt }))).toBe(`Process wait ${id} for PID 4242: still running at the deadline. Register another wait if you still need it.`);
    expect(waitResultText(settled({ outcome: 'error', observedAt, diagnostic: 'EACCES' }))).toBe(`Process wait ${id} for PID 4242: could not be checked (EACCES). Check it with your own tools.`);
  });

  it('the footer names the PID, the note and the deadline, and offers cancel', () => {
    const open = proc({ note: 'build' });
    expect(openWaitsFooter([open])).toBe(`Still open: process wait ${open.id} on PID 4242 (build), deadline ${open.deadline}. Call squawk_cancel_wait for any you no longer need.`);
  });

  it('a process wake is automatic, as a timer wake is; CI and worker wakes are not', () => {
    expect(chargesBudget(proc())).toBe(true);
    expect(chargesBudget(timer())).toBe(true);
    expect(chargesBudget(ci())).toBe(false);
  });
});

// The diagnostic crosses the same wake-text boundary as existing CI outcomes.
it('includes stuck checks and recovery in the model-facing wait result', () => {
  const diagnostic = 'build queued for at least 15 minutes. Close and reopen the PR.';
  const stuck = {...result,outcome:'stuck' as const,diagnostic};
  const text = waitResultText(ci({phase:WAIT_PHASE.resolved,result:stuck}));
  expect(text).toContain(JSON.stringify(stuck));
  expect(text).toContain(diagnostic);
  expect(text).toContain('not merge approval or task completion');
});

it('lists and describes stored plugin waits with and without deadlines', () => {
  for (const deadline of [undefined, '2026-10-17T10:30:00.000Z']) {
    const wait = makePluginWait({ deadline, summary: 'deployment readiness' });
    expect(openWaitList([wait])).toEqual([{ wait_id: wait.id, kind: WAIT_KIND.plugin, pluginKind: wait.pluginKind,
      summary: wait.summary, ...(deadline === undefined ? {} : { deadline }) }]);
    expect(openWaitsFooter([wait])).toContain(wait.summary);
    expect(waitResultText({ ...wait, phase: WAIT_PHASE.resolved, result: { ready: true } })).toContain('{"ready":true}');
  }
});
