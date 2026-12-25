import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_COCKPIT_TASK_FILTERS, MAX_COCKPIT_TASK_ROW_LABELS } from './cockpit-items.ts';
import { runDelegationSummarySchema } from './delegation.ts';
import {
  isAutomationTask,
  runIndexEntrySchema,
  runSummariesResponseSchema,
  runSummarySchema,
  toRunSummary,
  type RunRecord,
} from './runs.ts';
import {
  RUN_STATUS,
  STEP_KIND,
  STEP_STATUS,
  WORKER_OUTCOME_STATUS,
  makeRunRecord,
  makeStepState,
} from './test-factories.testkit.ts';
import {
  WAIT_KIND,
  WAIT_PHASE,
  WAIT_SOURCE,
  makeHumanWait,
  makePrWait,
  makeTimerWait,
} from './wait-factories.testkit.ts';

/**
 * The slim list row (#817). `toRunSummary` is the ONE projection the list route, the workspace
 * runs-index and the cockpit's stream patches share, so what it drops and what it keeps is pinned
 * here rather than in each reader.
 */

const PARENT = '11111111-1111-4111-8111-111111111111';
const REQUEST = '22222222-2222-4222-8222-222222222222';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-27T10:00:00.000Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

function record(over: Partial<RunRecord> = {}): RunRecord {
  return makeRunRecord({
    id: 'run-1',
    title: 'Fix the thing',
    task: 'a very long prompt '.repeat(100),
    status: RUN_STATUS.running,
    createdAt: '2026-10-04T10:00:00.000Z',
    tokensUsed: 12,
    steps: [makeStepState({ id: 's1', name: 'Implement', status: STEP_STATUS.running, tokensUsed: 12 })],
    ...over,
  });
}

describe('toRunSummary', () => {
  it('matches the slim Zod projection across roles and malformed wait fields', () => {
    const ids = [PARENT, REQUEST];
    const waits: unknown[] = [undefined, null, [], {}];
    for (const phase of ['registered', 'parked', 'wake-pending', 'bad']) {
      for (const workerIds of [undefined, [], ids, [PARENT, PARENT], ['bad'], Array(1), Array(33).fill(PARENT), null]) {
        for (const requestIds of [undefined, [], ids, [PARENT, PARENT], ['bad'], Array(1), null]) {
          for (const outcomes of [undefined, [], [{ workerId: PARENT, secret: 'drop' }], [{ workerId: 'bad' }], Array(1), null]) {
            waits.push({ phase, workerIds, requestIds, outcomes, secret: 'drop' });
          }
        }
      }
    }
    for (const role of ['root', 'worker', 'invalid', 'bad']) {
      for (const wait of waits) {
        const delegation = { role, parentRunId: PARENT, supervisorRunId: undefined, wait, secret: 'drop' };
        const expected = runDelegationSummarySchema.safeParse(delegation);
        const summary = toRunSummary(record({ delegation: delegation as RunRecord['delegation'] }));
        expect(summary.delegation).toStrictEqual(expected.success ? expected.data : { role: 'invalid' });
      }
    }
    for (const parentRunId of [undefined, '', 'bad', null, PARENT, '00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff']) {
      const delegation = { role: 'worker', parentRunId };
      const expected = runDelegationSummarySchema.safeParse(delegation);
      expect(toRunSummary(record({ delegation: delegation as RunRecord['delegation'] })).delegation)
        .toStrictEqual(expected.success ? expected.data : { role: 'invalid' });
    }
  });

  it('preserves every PR in the summary and workspace index', () => {
    const entries = Array.from({ length: 10 }, (_, i) => ({ number: 812 + i, source: 'declared' as const }));
    const summary = toRunSummary(record({ pullRequests: entries } as Partial<RunRecord>));
    expect(summary).toHaveProperty('pullRequests', entries);
    expect(runSummarySchema.parse(summary)).toHaveProperty('pullRequests', entries);
    expect(runIndexEntrySchema.parse({ projectId: 'p1', ...summary })).toHaveProperty('pullRequests', entries);
    expect('pullRequests' in toRunSummary(record())).toBe(false);
    expect(toRunSummary(record({ pullRequests: [] } as Partial<RunRecord>))).toHaveProperty('pullRequests', []);
  });

  it('carries automation origin from either origin field, and only from those (#1332)', () => {
    const github = toRunSummary(record({
      automation: { automationId: 'gh-1', automationRevision: 2, receiptId: 'r1', event: 'issue.opened', githubUrl: 'https://github.com/o/r/issues/1' },
    }));
    expect(github).toHaveProperty('automationId', 'gh-1');
    for (const trigger of ['schedule', 'catch-up', 'manual'] as const) {
      const scheduled = toRunSummary(record({
        automationTrigger: { automationId: 'sched-1', automationRevision: 1, receiptId: 'r2', trigger, occurrenceAt: '2026-10-04T09:00:00.000Z' },
      }));
      expect(scheduled).toHaveProperty('automationId', 'sched-1');
      expect(isAutomationTask(scheduled)).toBe(true);
    }
    expect(runSummarySchema.parse(github)).toHaveProperty('automationId', 'gh-1');
    const manual = toRunSummary(record({ autonomous: true }));
    expect('automationId' in manual).toBe(false);
    expect(isAutomationTask(manual)).toBe(false);
  });

  it('carries top-level supervisorRunId when present and omits it when absent', () => {
    const withSupervisor = toRunSummary(record({ supervisorRunId: PARENT }));
    expect(withSupervisor).toHaveProperty('supervisorRunId', PARENT);
    expect(runSummarySchema.parse(withSupervisor)).toHaveProperty('supervisorRunId', PARENT);
    expect(runIndexEntrySchema.parse({ projectId: 'p1', ...withSupervisor })).toHaveProperty('supervisorRunId', PARENT);
    expect('supervisorRunId' in toRunSummary(record())).toBe(false);
  });

  it('carries the start of a permission wait to the index row, and omits it when the record has none', () => {
    const permissionSince = '2026-11-27T09:00:00.000Z';
    const waiting = toRunSummary(record({ hasPendingPermission: true, permissionSince }));
    expect(runIndexEntrySchema.parse({ projectId: 'p1', ...waiting })).toHaveProperty('permissionSince', permissionSince);
    expect('permissionSince' in toRunSummary(record({ hasPendingPermission: true }))).toBe(false);
  });

  it('carries the start of a plain reply wait to the index row, and omits it when the record has none', () => {
    const replySince = '2026-11-27T09:00:00.000Z';
    const waiting = toRunSummary(record({ replySince }));
    expect(runIndexEntrySchema.parse({ projectId: 'p1', ...waiting })).toHaveProperty('replySince', replySince);
    expect('replySince' in toRunSummary(record())).toBe(false);
  });

  it('omits detail-only fields', () => {
    const summary = toRunSummary(record({
      systemPrompt: 'be brief',
      queuedMessages: [{ id: 'q1', text: 'more', createdAt: '2026-10-04T10:01:00.000Z' }],
      taskImages: ['/api/v1/runs/run-1/images/a.png'],
      workflowDef: { name: '(planned)', steps: [] } as unknown as RunRecord['workflowDef'],
      agentInputs: [] as RunRecord['agentInputs'],
    }));
    for (const key of ['task', 'steps', 'systemPrompt', 'agentInputs', 'workflowDef', 'queuedMessages', 'taskImages']) {
      expect(Object.keys(summary)).not.toContain(key);
    }
    expect(runSummarySchema.parse(summary)).toEqual(summary);
  });

  it('slims delegation and keeps the worker parent', () => {
    const delegation = {
      role: 'worker',
      parentRunId: PARENT,
      permissions: { anything: true },
      workspace: { path: '/secret/worktree' },
      wait: { phase: 'parked', requestIds: [REQUEST], outcomes: [], deadline: '2026-10-04T10:10:00.000Z' },
    } as unknown as RunRecord['delegation'];
    expect(toRunSummary(record({ delegation })).delegation).toEqual({
      role: 'worker',
      parentRunId: PARENT,
      wait: { phase: 'parked', requestIds: [REQUEST] },
    });
  });

  it('keeps a root wait\'s worker ids and reported ids for the counted label', () => {
    const worker = '33333333-3333-4333-8333-333333333333';
    const delegation = {
      role: 'root', permissions: [], receipts: [],
      wait: { id: REQUEST, workerIds: [PARENT, worker], deadline: '2026-10-04T10:10:00.000Z', phase: 'parked',
        outcomes: [{ workerId: worker, status: WORKER_OUTCOME_STATUS.done, observedAt: '2026-10-04T10:05:00.000Z', summary: 'secret' }] },
    } as unknown as RunRecord['delegation'];
    expect(toRunSummary(record({ delegation })).delegation).toEqual({
      role: 'root',
      wait: { phase: 'parked', workerIds: [PARENT, worker], outcomes: [{ workerId: worker }] },
    });
  });

  it('keeps an invalid delegation role-only', () => {
    expect(toRunSummary(record({ delegation: { role: 'invalid' } })).delegation).toEqual({ role: 'invalid' });
  });

  it('quarantines a delegation that does not parse instead of throwing', () => {
    const delegation = { role: 'worker' } as unknown as RunRecord['delegation'];
    expect(toRunSummary(record({ delegation })).delegation).toEqual({ role: 'invalid' });
  });

  it('derives workflowLabel from the first agent step of a planned chain', () => {
    const planned = (steps: RunRecord['steps']) => toRunSummary(record({ workflow: '(planned)', steps })).workflowLabel;
    const lint = makeStepState({ id: 'c', name: 'Lint', kind: STEP_KIND.check, status: STEP_STATUS.pending, iterations: 0 });
    const fix = makeStepState({ id: 'a', name: 'Fix bug', kind: STEP_KIND.agent, status: STEP_STATUS.pending, iterations: 0 });
    expect(planned([lint, fix])).toBe('Fix bug');
    expect(planned([lint])).toBe('(planned)');
    expect(toRunSummary(record()).workflowLabel).toBe('quick-task');
  });

  it('names the current step backend and keeps the worktree path', () => {
    const summary = toRunSummary(record({
      currentStepId: 's1',
      worktreePath: '/repo/.ai/cezar/worktrees/run-1',
      steps: [makeStepState({ id: 's1', name: 'Implement', status: STEP_STATUS.running, backend: 'codex' })],
    }));
    expect(summary.currentStepBackend).toBe('codex');
    expect(summary.worktreePath).toBe('/repo/.ai/cezar/worktrees/run-1');
    expect('currentStepBackend' in toRunSummary(record())).toBe(false);
  });

  it('carries live usage when present and omits the key when absent', () => {
    const usage = { cpuPct: 5, rssBytes: 100, procCount: 2 };
    expect(toRunSummary({ ...record(), usage }).usage).toEqual(usage);
    expect('usage' in toRunSummary(record())).toBe(false);
  });

  it('names the top open wait as waitingOn and leaves the wait list on the record', () => {
    const waits = [makePrWait({
      id: '33333333-3333-4333-8333-333333333333',
      registeredAt: '2026-10-04T10:00:00.000Z', deadline: '2026-10-04T10:30:00.000Z',
      prUrl: 'https://github.com/o/r/pull/12', repository: 'o/r', prNumber: 12, generation: 'gen-1',
    })];
    const summary = toRunSummary(record({ status: RUN_STATUS.waiting, waits, lastWaits: waits }));
    expect(summary.waitingOn).toEqual({
      kind: WAIT_KIND.pr, until: 'checks', waitId: '33333333-3333-4333-8333-333333333333', prUrl: 'https://github.com/o/r/pull/12',
      repository: 'o/r', prNumber: 12, deadline: '2026-10-04T10:30:00.000Z',
    });
    expect(Object.keys(summary)).not.toContain('waits');
    expect(Object.keys(summary)).not.toContain('lastWaits');
    expect(runSummarySchema.parse(summary)).toEqual(summary);
    expect('waitingOn' in toRunSummary(record())).toBe(false);
  });

  it('a summary of a run with an open human wait reads waitingOn human', () => {
    const waits = [makeHumanWait({ id: '66666666-6666-4666-8666-666666666666', registeredAt: '2026-10-04T10:00:00.000Z' })];
    const summary = toRunSummary(record({ status: RUN_STATUS.waiting, waits }));
    expect(summary.waitingOn).toEqual({ kind: WAIT_KIND.human });
    expect(runSummarySchema.parse(summary).humanWaitSince).toBe(waits[0]!.registeredAt);
    expect(runSummarySchema.parse(summary)).toEqual(summary);
  });

  it('omits a malformed human wait timestamp from a streamed summary', () => {
    const waits = [{ ...makeHumanWait(), registeredAt: 123 }] as unknown as RunRecord['waits'];
    const summary = toRunSummary(record({ status: RUN_STATUS.waiting, waits }));
    expect(summary.waitingOn).toEqual({ kind: WAIT_KIND.human });
    expect(summary).not.toHaveProperty('humanWaitSince');
    expect(runSummarySchema.parse(summary)).toEqual(summary);
  });

  it('flags a resolved wait as an owed wake, and only then', () => {
    const resolved = [makeTimerWait({
      id: '44444444-4444-4444-8444-444444444444', source: WAIT_SOURCE.cezar,
      registeredAt: '2026-10-04T10:00:00.000Z', deadline: '2026-10-04T10:05:00.000Z', phase: WAIT_PHASE.resolved,
      resolvedAt: '2026-10-04T10:05:00.000Z', seconds: 300,
    })];
    const summary = toRunSummary(record({ status: RUN_STATUS.waiting, waits: resolved }));
    expect(summary.waitWakePending).toBe(true);
    expect('waitingOn' in summary).toBe(false);
    expect(runSummarySchema.parse(summary)).toEqual(summary);
    expect('waitWakePending' in toRunSummary(record({ status: RUN_STATUS.waiting, waits: [{ ...resolved[0]!, phase: WAIT_PHASE.delivered }] }))).toBe(false);
    expect('waitWakePending' in toRunSummary(record())).toBe(false);
  });

  it('derives waitingOn without throwing from a streamed record whose waits or delegation are malformed', () => {
    expect(() => toRunSummary(record({ waits: 'nope' as unknown as RunRecord['waits'] }))).not.toThrow();
    expect(() => toRunSummary(record({ waits: [null] as unknown as RunRecord['waits'] }))).not.toThrow();
    const delegation = { role: 'root', wait: { phase: 'parked', workerIds: [PARENT], outcomes: 5 } } as unknown as RunRecord['delegation'];
    const summary = toRunSummary(record({ status: RUN_STATUS.waiting, delegation }));
    expect(summary.delegation).toEqual({ role: 'invalid' });
    expect('waitingOn' in summary).toBe(false);
  });

  it('carries the headline of the last report, and no key without one', () => {
    const report = { headline: 'Half done', state: 'Long text', updatedAt: '2026-10-04T10:05:00.000Z', fingerprint: { pullRequests: [], workers: [] } };
    const summary = toRunSummary(record({ report }));
    expect(summary.reportHeadline).toBe('Half done');
    expect(summary).not.toHaveProperty('report');
    expect(runSummarySchema.parse(summary)).toEqual(summary);
    expect(toRunSummary(record())).not.toHaveProperty('reportHeadline');
  });

  it('never writes an undefined-valued key', () => {
    const summary = toRunSummary(record());
    expect(Object.values(summary).every((value) => value !== undefined)).toBe(true);
  });

  it('derives concise 1-line statePreview for urgent and failed runs', () => {
    const perm = toRunSummary(record({ status: RUN_STATUS.running, hasPendingPermission: true }));
    expect(perm.statePreview).toEqual({ kind: 'permission', text: 'Permission requested' });

    const ask = toRunSummary(record({
      status: RUN_STATUS.waiting,
      waits: [makeHumanWait({
        id: '66666666-6666-4666-8666-666666666666',
        registeredAt: '2026-10-04T10:00:00.000Z',
        questions: [{ header: 'Scope', question: 'Keep\n  multiline   question?' }],
      })],
    }));
    expect(ask.statePreview).toEqual({ kind: 'ask', text: 'Keep multiline question?' });

    const plainWait = toRunSummary(record({
      status: RUN_STATUS.waiting,
      waits: [makeHumanWait({ id: '66666666-6666-4666-8666-666666666667', registeredAt: '2026-10-04T10:00:00.000Z' })],
    }));
    expect(plainWait.statePreview).toEqual({ kind: 'ask', text: 'Waiting for your reply' });

    const review = toRunSummary(record({
      status: RUN_STATUS.review,
      doneAccepted: { session: 's1', at: '2026-10-04T10:05:00.000Z', seq: 5, openWaits: [], settledWaits: [], summary: 'Shipped unified table\nwith tests.' },
    }));
    expect(review.statePreview).toEqual({ kind: 'review', text: 'Shipped unified table with tests.' });

    const reviewFallback = toRunSummary(record({ status: RUN_STATUS.review }));
    expect(reviewFallback.statePreview).toEqual({ kind: 'review', text: 'Ready for review' });

    const failed = toRunSummary(record({ status: RUN_STATUS.failed, error: 'Build failed\nstack trace' }));
    expect(failed.statePreview).toEqual({ kind: 'error', text: 'Build failed stack trace' });

    const archivedReview = toRunSummary(record({ status: RUN_STATUS.review, archived: true }));
    expect('statePreview' in archivedReview).toBe(false);

    const running = toRunSummary(record({ status: RUN_STATUS.running }));
    expect('statePreview' in running).toBe(false);
    expect(runSummarySchema.parse(ask)).toEqual(ask);
    expect(runIndexEntrySchema.parse({ projectId: 'p1', ...review })).toHaveProperty('statePreview', review.statePreview);
  });
});

describe('runIndexEntrySchema', () => {
  it('is the summary plus its project', () => {
    const entry = { projectId: 'p1', ...toRunSummary(record()) };
    expect(runIndexEntrySchema.parse(entry)).toEqual(entry);
  });
});

describe('runSummarySchema place bounds', () => {
  it('enforces cockpitFilters bounds and forbids reserved filter ids', () => {
    const base = toRunSummary(record());
    const valid = {
      ...base,
      cockpitFilters: Array.from({ length: MAX_COCKPIT_TASK_FILTERS }, (_, i) => `filter-${i}`),
    };
    expect(runSummarySchema.safeParse(valid).success).toBe(true);
    expect(runSummariesResponseSchema.safeParse([valid]).success).toBe(true);

    expect(runSummarySchema.safeParse({
      ...base,
      cockpitFilters: Array.from({ length: MAX_COCKPIT_TASK_FILTERS + 1 }, (_, i) => `filter-${i}`),
    }).success).toBe(false);

    for (const reservedId of ['all', 'direct']) {
      expect(runSummarySchema.safeParse({
        ...base,
        cockpitFilters: [reservedId],
      }).success).toBe(false);
    }
  });

  it('enforces cockpitRowLabels bounds and rejects malformed label text', () => {
    const base = toRunSummary(record());
    const makeLabel = (i: number) => ({ id: `label-${i}`, text: `Tag ${i}` });
    expect(runSummarySchema.safeParse({
      ...base,
      cockpitRowLabels: Array.from({ length: MAX_COCKPIT_TASK_ROW_LABELS }, (_, i) => makeLabel(i)),
    }).success).toBe(true);

    expect(runSummarySchema.safeParse({
      ...base,
      cockpitRowLabels: Array.from({ length: MAX_COCKPIT_TASK_ROW_LABELS + 1 }, (_, i) => makeLabel(i)),
    }).success).toBe(false);

    expect(runSummarySchema.safeParse({
      ...base,
      cockpitRowLabels: [{ id: 'too-long', text: 'a'.repeat(81) }],
    }).success).toBe(false);

    expect(runSummarySchema.safeParse({
      ...base,
      cockpitRowLabels: [{ id: 'ctrl', text: 'bad\u0007text' }],
    }).success).toBe(false);
  });
});
