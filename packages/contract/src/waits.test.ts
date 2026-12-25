import { describe, expect, it } from 'vitest';
import type { RunRecord } from './runs.ts';
import {
  processWaitEntrySchema,
  hasTaskDeadline,
  hasRequestDeadline,
  runningSubagents,
  waitingOnSchema,
  waitSchema,
  completionWaitView,
  completionWaitEntry,
  workerCompletionWaitProjection,
  workerWaitView,
  taskWaitEntrySchema,
  requestWaitEntrySchema,
  taskWaitExtraSchema,
  storedWorkerWaitEntrySchema,
  storedPeerWaitEntrySchema,
  workerWaitEntryToLegacy,
  openWaitSchema,
  peerWaitView,
  waitDisplayActionSchema,
  waitDisplayRowSchema,
  waitDisplaySchema,
  doneDeliveredInputSchema,
  type PrWaitEntry,
  type DeadlinedTaskWaitEntry,
  type DeadlinedRequestWaitEntry,
  type HumanWaitEntry,
  type ProcessWaitEntry,
  type TimerWaitEntry,
  type TaskWaitEntry,
  type RequestWaitEntry,
} from './waits.ts';
import {
  squawkAskAnswerSchema,
  squawkAskRequestSchema,
  squawkCancelWaitAnswerSchema,
  squawkDoneAnswerSchema,
  squawkDoneRequestSchema,
  squawkCancelWaitRequestSchema,
  squawkWaitAnswerSchema,
  squawkWaitRequestSchema,
  builtInSquawkWaitRequestSchema,
} from './wait-tools.ts';
import { asksQuestion, computeWaitingOn, questionWaits, resolveWaitingOn, requestsToPeers, withRootLedger } from './waiting-on.ts';
import { peerWaitViewSchema, workerCompletionWaitSchema, workerInspectionSchema, workerWaitSchema } from './delegation.ts';
import {
  makeRunRecord,
  RUN_STATUS,
  WORKER_OUTCOME_STATUS,
} from './test-factories.testkit.ts';
import {
  makePeerWait,
  makePluginWait,
  makeHumanWait,
  makePrWait,
  makeProcessWait,
  makeTimerWait,
  makeSubagentWait,
  WAIT_KIND,
  WAIT_PHASE,
  WAIT_SOURCE,
  WAIT_VIA,
} from './wait-factories.testkit.ts';
import { toRunSummary } from './runs.ts';
import { deriveAttention } from './attention.ts';

/**
 * The wait list (spec 2026-10-17-unified-waits, phase 1: hearsay-tools/cezarion#1233). The
 * schemas are the stored and model-facing shapes; `computeWaitingOn` is the one function that
 * names the run's top open wait, so its order is pinned here rather than in each reader.
 */

const CI_ID = '11111111-1111-4111-8111-111111111111';
const TIMER_ID = '22222222-2222-4222-8222-222222222222';
const HEAD = 'a'.repeat(40);

function openCi(over: Partial<PrWaitEntry> = {}): PrWaitEntry {
  return {
    kind: WAIT_KIND.pr,
    id: CI_ID,
    source: WAIT_SOURCE.agent,
    via: WAIT_VIA.squawk_wait,
    registeredAt: '2026-10-17T15:10:00.000Z',
    deadline: '2026-10-17T15:40:00.000Z',
    phase: WAIT_PHASE.open,
    turnId: 'turn-1',
    prUrl: 'https://github.com/o/r/pull/12',
    repository: 'o/r',
    prNumber: 12,
    headSha: HEAD,
    generation: 'gen-1',
    timeoutSeconds: 1800, until: 'checks' as const, wakeOnConflict: true,
    ...over,
  };
}

function openTimer(over: Partial<TimerWaitEntry> = {}): TimerWaitEntry {
  return {
    kind: WAIT_KIND.timer,
    id: TIMER_ID,
    source: WAIT_SOURCE.agent,
    via: WAIT_VIA.squawk_wait,
    registeredAt: '2026-10-17T15:00:00.000Z',
    deadline: '2026-10-17T15:05:00.000Z',
    phase: WAIT_PHASE.open,
    turnId: 'turn-1',
    seconds: 300,
    ...over,
  };
}

const PROCESS_ID = '77777777-7777-4777-8777-777777777777';

function openProcess(over: Partial<ProcessWaitEntry> = {}): ProcessWaitEntry {
  return {
    kind: WAIT_KIND.process,
    id: PROCESS_ID,
    source: WAIT_SOURCE.agent,
    via: WAIT_VIA.squawk_wait,
    registeredAt: '2026-10-17T15:00:00.000Z',
    deadline: '2026-10-17T15:30:00.000Z',
    phase: WAIT_PHASE.open,
    turnId: 'turn-1',
    timeoutSeconds: 1800,
    pid: 4242,
    ...over,
  };
}

const HUMAN_ID = '66666666-6666-4666-8666-666666666666';
const CARD = [{ header: 'Library', question: 'Which test library?', options: [{ label: 'Vitest' }, { label: 'Node test' }] }];

function openHuman(over: Partial<HumanWaitEntry> = {}): HumanWaitEntry {
  return {
    kind: WAIT_KIND.human,
    id: HUMAN_ID,
    source: WAIT_SOURCE.agent,
    via: WAIT_VIA.squawk_ask,
    registeredAt: '2026-10-17T15:20:00.000Z',
    phase: WAIT_PHASE.open,
    turnId: 'turn-1',
    ...over,
  };
}

/** An old row's completion wait in `delegation.wait`: never read since hearsay-tools/cezarion#1301. */
function parkedRootWait(): RunRecord['delegation'] {
  return {
    role: 'root', permissions: [], receipts: [],
    wait: {
      id: '33333333-3333-4333-8333-333333333333',
      workerIds: ['44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555'],
      deadline: '2026-10-17T16:00:00.000Z', phase: 'parked', outcomes: [],
    },
  } as unknown as RunRecord['delegation'];
}

/** Squawk's completion wait on two workers: a list entry with no deadline (hearsay-tools/cezarion#1301). */
function completionWaits(over: Record<string, unknown> = {}): TaskWaitEntry[] {
  return [taskWaitEntrySchema.parse({
    kind: WAIT_KIND.task, id: '33333333-3333-4333-8333-333333333333', source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion, registeredAt: '2026-10-17T15:00:00.000Z',
    phase: WAIT_PHASE.open, turnId: 'turn-1', mode: 'all', for: ['settled'], relation: 'supervised', revisions: [], outcomes: [],
    ids: ['44444444-4444-4444-8444-444444444444', '55555555-5555-4555-8555-555555555555'], ...over,
  })];
}

describe('waitSchema', () => {
  it('parses a ci and a timer entry and refuses unknown keys', () => {
    expect(waitSchema.parse(openCi())).toEqual(openCi());
    expect(waitSchema.parse(openTimer({ note: 'check the deploy' }))).toEqual(openTimer({ note: 'check the deploy' }));
    expect(waitSchema.safeParse({ ...openCi(), stray: true }).success).toBe(false);
    expect(waitSchema.safeParse({ ...openTimer(), prUrl: 'https://github.com/o/r/pull/1' }).success).toBe(false);
  });

  it('bounds timer seconds and the note', () => {
    expect(waitSchema.safeParse(openTimer({ seconds: 59 })).success).toBe(false);
    expect(waitSchema.safeParse(openTimer({ seconds: 604_800, closeSession: true })).success).toBe(true);
    expect(waitSchema.safeParse(openTimer({ seconds: 604_801 })).success).toBe(false);
    expect(waitSchema.safeParse({ ...openTimer(), closeSession: false }).success).toBe(false);
    expect(waitSchema.safeParse(openTimer({ note: 'x'.repeat(513) })).success).toBe(false);
    expect(waitSchema.safeParse(openTimer({ note: 'x'.repeat(512) })).success).toBe(true);
  });

  it('accepts every phase and alias origin, and nothing else', () => {
    for (const phase of ['open', 'resolved', 'delivered', 'cancelled'] as const) {
      expect(waitSchema.safeParse(openCi({ phase })).success).toBe(true);
    }
    expect(waitSchema.safeParse({ ...openCi(), phase: 'withdrawn' }).success).toBe(false);
    for (const via of ['squawk_wait', 'task_wait', 'cezar_wait', 'cezar_wait_for_ci', 'monitoring-line', 'schedule-wakeup'] as const) {
      expect(waitSchema.safeParse(openTimer({ via })).success).toBe(true);
    }
    // hearsay-tools/cezarion#1234: the user's question names the tool that asked it, or its alias.
    for (const via of ['squawk_ask', 'cezar_ask', 'ask-line', 'native-ask', 'no-wait', 'budget'] as const) {
      expect(waitSchema.safeParse(openHuman({ via })).success).toBe(true);
    }
    expect(waitSchema.safeParse(openHuman({ via: 'cezar_question' as never })).success).toBe(false);
  });
});

describe('computeWaitingOn', () => {
  it('orders waitingOn human > usage limit > workers > CI > timer', () => {
    const ci = openCi({ deadline: '2026-10-17T15:40:00.000Z' });
    const timer = openTimer({ deadline: '2026-10-17T15:05:00.000Z' });
    expect(computeWaitingOn({ waits: [timer, ci] })?.kind).toBe('pr');
    expect(computeWaitingOn({ waits: [timer] })?.kind).toBe('timer');
    expect(computeWaitingOn({ waits: [ci, ...completionWaits()] })?.kind).toBe('workers');
    expect(computeWaitingOn({ status: RUN_STATUS.waiting, waits: [ci], autoResumeAt: '2026-10-17T16:00:00.000Z' })?.kind).toBe('usage-limit');
    expect(computeWaitingOn({ waits: [ci, openHuman()] })).toEqual({ kind: WAIT_KIND.human });
    expect(computeWaitingOn({ waits: [ci, openHuman({ askSeq: 4 })] })).toEqual({ kind: WAIT_KIND.human, shown: true });
  });

  it('picks the PR wait that ends first, reading a standing watch by its 7-day expiry', () => {
    const base = Date.parse(openCi().deadline);
    const at = (hours: number) => new Date(base + hours * 3_600_000).toISOString();
    const watch = openCi({ id: 'w-watch', deadline: at(0), watchId: '00000000-0000-4000-8000-000000000001', watchExpiresAt: at(6 * 24) });
    const oneShot = openCi({ id: 'w-once', deadline: at(2) });
    expect(computeWaitingOn({ waits: [watch, oneShot] })).toMatchObject({ waitId: 'w-once', deadline: at(2) });
  });

  it('reads only open waits', () => {
    for (const phase of ['resolved', 'delivered', 'cancelled'] as const) {
      expect(computeWaitingOn({ waits: [openCi({ phase }), openTimer({ phase })] })).toBeUndefined();
    }
    expect(computeWaitingOn({})).toBeUndefined();
    expect(computeWaitingOn({ waits: [] })).toBeUndefined();
  });

  it('picks the earliest deadline among several waits of one kind', () => {
    const late = openCi({ id: '66666666-6666-4666-8666-666666666666', deadline: '2026-10-17T16:00:00.000Z', prNumber: 9 });
    const early = openCi({ deadline: '2026-10-17T15:30:00Z' });
    expect(computeWaitingOn({ waits: [late, early] })).toEqual({
      kind: WAIT_KIND.pr, until: 'checks', waitId: CI_ID, prUrl: early.prUrl, repository: 'o/r', prNumber: 12, deadline: '2026-10-17T15:30:00Z',
    });
    const laterTimer = openTimer({ id: '77777777-7777-4777-8777-777777777777', deadline: '2026-10-17T15:50:00.000Z' });
    expect(computeWaitingOn({ waits: [laterTimer, openTimer({ note: 'deploy' })] })).toEqual({
      kind: WAIT_KIND.timer, waitId: TIMER_ID, at: '2026-10-17T15:05:00.000Z', note: 'deploy',
    });
  });

  it('carries the usage-limit instant and the count of workers still owed', () => {
    expect(computeWaitingOn({ status: RUN_STATUS.waiting, autoResumeAt: '2026-10-17T16:00:00.000Z' })).toEqual({ kind: 'usage-limit', at: '2026-10-17T16:00:00.000Z' });
    expect(computeWaitingOn({ waits: completionWaits() })).toEqual({ kind: 'workers', count: 2 });
  });

  it('counts a worker wait that is still open, not one whose wake is already queued', () => {
    expect(computeWaitingOn({ waits: [...completionWaits({ phase: WAIT_PHASE.resolved }), openCi()] })?.kind).toBe('pr');
    expect(computeWaitingOn({ delegation: { role: 'invalid' }, waits: [openCi()] })?.kind).toBe('pr');
    // An old row's `delegation.wait` is not read: the store moves it into the list on open.
    expect(computeWaitingOn({ delegation: parkedRootWait(), waits: [openCi()] })?.kind).toBe('pr');
    expect(computeWaitingOn({ delegation: parkedRootWait() })).toBeUndefined();
  });

  it('produces values the waitingOn schema accepts', () => {
    for (const input of [
      { waits: [openHuman()] },
      { waits: [openHuman({ askSeq: 4 })] },
      { status: RUN_STATUS.waiting, autoResumeAt: '2026-10-17T16:00:00.000Z' },
      { waits: completionWaits() },
      { waits: [openCi()] },
      { waits: [openTimer({ note: 'deploy' })] },
      { waits: [openProcess()] },
    ]) {
      const waitingOn = computeWaitingOn(input);
      expect(waitingOnSchema.parse(waitingOn)).toEqual(waitingOn);
    }
  });
});

describe('resolveWaitingOn', () => {
  it('prefers a summary\'s waitingOn and derives it from a record without one', () => {
    expect(resolveWaitingOn({ waitingOn: { kind: WAIT_KIND.human }, waits: [openCi()] })).toEqual({ kind: WAIT_KIND.human });
    expect(resolveWaitingOn({ waits: [openCi()] })?.kind).toBe('pr');
    expect(resolveWaitingOn({})).toBeUndefined();
  });
});

describe('squawk_wait request', () => {
  it('accepts the ci and timer request shapes and refuses the rest', () => {
    expect(squawkWaitRequestSchema.parse({ kind: WAIT_KIND.pr, pr: 'https://github.com/o/r/pull/1' })).toMatchObject({ timeout_seconds: 1800 });
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.timer, seconds: 59 }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.timer, seconds: 604_801 }).success).toBe(false);
    expect(squawkWaitRequestSchema.parse({ kind: WAIT_KIND.timer, seconds: 604_800, close_session: true })).toEqual({ kind: WAIT_KIND.timer, seconds: 604_800, close_session: true });
  });

  it('keeps the ci bounds of cezar_wait_for_ci and refuses stray keys', () => {
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.pr, pr: 'https://github.com/o/r/pull/1', timeout_seconds: 0 }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.pr, pr: 'https://github.com/o/r/pull/1', timeout_seconds: 7201 }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.pr, pr: 'https://example.com/nope' }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.timer, seconds: 60, pr: 'https://github.com/o/r/pull/1' }).success).toBe(false);
    expect(squawkWaitRequestSchema.parse({ kind: WAIT_KIND.timer, seconds: 7200, note: 'deploy' })).toEqual({ kind: WAIT_KIND.timer, seconds: 7200, note: 'deploy' });
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.timer, seconds: 60, note: 'x'.repeat(513) }).success).toBe(false);
  });

  it('cancels by uuid only', () => {
    expect(squawkCancelWaitRequestSchema.parse({ wait_id: CI_ID })).toEqual({ wait_id: CI_ID });
    expect(squawkCancelWaitRequestSchema.safeParse({ wait_id: 'w1' }).success).toBe(false);
    expect(squawkCancelWaitRequestSchema.safeParse({ wait_id: CI_ID, extra: 1 }).success).toBe(false);
  });
});

describe('answers', () => {
  const openWait = { wait_id: CI_ID, kind: WAIT_KIND.pr, deadline: '2026-10-17T15:40:00.000Z', summary: 'CI on o/r#12' };

  it('parses accepted and refused squawk_wait answers', () => {
    expect(squawkWaitAnswerSchema.parse({ ok: true, wait_id: CI_ID, kind: WAIT_KIND.pr, deadline: openWait.deadline, open_waits: [openWait] }).ok).toBe(true);
    expect(squawkWaitAnswerSchema.parse({ ok: false, code: 'timers_disabled', message: 'no timers' }).ok).toBe(false);
    expect(squawkWaitAnswerSchema.safeParse({ ok: false, code: 'not_a_code', message: 'x' }).success).toBe(false);
    expect(squawkWaitAnswerSchema.safeParse({ ok: true, wait_id: CI_ID, kind: WAIT_KIND.pr, deadline: openWait.deadline }).success).toBe(false);
  });

  it.each([undefined, 'applied', 'unchanged', 'refused', 'unknown'] as const)('ties wait answer effect %s to success or failure', effect => {
    const fields = effect === undefined ? {} : { effect };
    const success = { ok: true, wait_id: CI_ID, kind: WAIT_KIND.pr, deadline: openWait.deadline, open_waits: [openWait], ...fields };
    const failure = { ok: false, code: 'timers_disabled', message: 'no timers', ...fields };
    expect(squawkWaitAnswerSchema.safeParse(success).success).toBe(effect === undefined || effect === 'applied' || effect === 'unchanged');
    expect(squawkWaitAnswerSchema.safeParse(failure).success).toBe(effect === undefined || effect === 'refused' || effect === 'unknown');
  });

  // hearsay-tools/cezarion#1234: a CI or timer wait always carries its deadline; a human wait never does.
  it('ties the deadline to the kind, in the answer and in every open wait', () => {
    const human = { wait_id: HUMAN_ID, kind: WAIT_KIND.human, summary: 'human: Which module?' };
    expect(squawkWaitAnswerSchema.parse({ ok: true, wait_id: CI_ID, kind: WAIT_KIND.pr, deadline: openWait.deadline, open_waits: [openWait, human] }).ok).toBe(true);
    for (const kind of ['pr', 'timer'] as const) {
      expect(squawkWaitAnswerSchema.safeParse({ ok: true, wait_id: CI_ID, kind, open_waits: [] }).success).toBe(false);
      expect(squawkWaitAnswerSchema.safeParse({ ok: true, wait_id: CI_ID, kind, deadline: openWait.deadline, open_waits: [{ ...openWait, kind, deadline: undefined }] }).success).toBe(false);
    }
    expect(squawkWaitAnswerSchema.safeParse({ ok: true, wait_id: CI_ID, kind: WAIT_KIND.pr, deadline: openWait.deadline, open_waits: [{ ...human, deadline: openWait.deadline }] }).success).toBe(false);
    expect(squawkCancelWaitAnswerSchema.safeParse({ cancelled: true, wait_id: CI_ID, open_waits: [{ ...human, deadline: openWait.deadline }] }).success).toBe(false);
  });

  it('parses cancel answers, with the open waits on either branch', () => {
    expect(squawkCancelWaitAnswerSchema.parse({ cancelled: true, wait_id: CI_ID, open_waits: [] }).cancelled).toBe(true);
    expect(squawkCancelWaitAnswerSchema.parse({ cancelled: false, code: 'already_resolved', message: 'delivered with the next wake', open_waits: [openWait] }).cancelled).toBe(false);
    expect(squawkCancelWaitAnswerSchema.safeParse({ cancelled: false, code: 'capacity', message: 'x' }).success).toBe(false);
    expect(squawkCancelWaitAnswerSchema.safeParse({ cancelled: true, wait_id: CI_ID, open_waits: [{ ...openWait, summary: 'x'.repeat(257) }] }).success).toBe(false);
  });
});

// hearsay-tools/cezarion#1234: the human wait and `squawk_done` (unified waits, phase 2).
describe('human waits', () => {
  it('a human wait parses without a deadline; ci and timer still require one', () => {
    expect(waitSchema.safeParse(openHuman()).success).toBe(true);
    expect(waitSchema.safeParse(openHuman({ questions: CARD, askSeq: 7 })).success).toBe(true);
    const { deadline: _ci, ...ciWithoutDeadline } = openCi();
    const { deadline: _timer, ...timerWithoutDeadline } = openTimer();
    expect(waitSchema.safeParse(ciWithoutDeadline).success).toBe(false);
    expect(waitSchema.safeParse(timerWithoutDeadline).success).toBe(false);
    expect(waitSchema.safeParse({ ...openHuman(), deadline: '2026-10-17T15:40:00.000Z' }).success).toBe(false);
  });

  it('an open human wait outranks usage limit, workers, ci and timer', () => {
    expect(computeWaitingOn({ status: RUN_STATUS.waiting, waits: [openCi(), openTimer(), ...completionWaits(), openHuman()], autoResumeAt: '2026-10-17T16:00:00.000Z' }))
      .toEqual({ kind: WAIT_KIND.human });
    for (const phase of ['delivered', 'cancelled'] as const) {
      expect(computeWaitingOn({ waits: [openCi(), openHuman({ phase })] })?.kind).toBe('pr');
    }
  });

  it('lists an open human wait without a deadline in every answer', () => {
    const human = { wait_id: HUMAN_ID, kind: WAIT_KIND.human, summary: 'human: Which test library?' };
    expect(squawkCancelWaitAnswerSchema.parse({ cancelled: false, code: 'human_question', message: 'm', open_waits: [human] }).cancelled).toBe(false);
  });
});

// hearsay-tools/cezarion#1234: the user is asked with its own tool, which always carries a card.
describe('squawk_ask', () => {
  // hearsay-tools/squawk#5226: the ask opens a question card; wait_id is the card barrier.
  it('answers the card id beside the barrier wait id', () => {
    const barrier = { wait_id: CI_ID, kind: WAIT_KIND.card, summary: 'blocking card barrier (1 open)' };
    const answer = { ok: true, wait_id: CI_ID, card_id: HUMAN_ID, open_waits: [barrier] };
    expect(squawkAskAnswerSchema.parse(answer)).toEqual(answer);
    expect(squawkAskAnswerSchema.safeParse({ ok: true, wait_id: CI_ID, open_waits: [barrier] }).success).toBe(false);
  });

  it('requires a card within the ask bounds and takes nothing else', () => {
    expect(squawkAskRequestSchema.parse({ context: 'c', questions: CARD })).toEqual({ context: 'c', questions: CARD });
    expect(squawkAskRequestSchema.safeParse({}).success).toBe(false);
    expect(squawkAskRequestSchema.safeParse({ questions: CARD }).success).toBe(false);
    expect(squawkAskRequestSchema.safeParse({ context: 'c', questions: [] }).success).toBe(false);
    const five = Array.from({ length: 5 }, (_, n) => ({ ...CARD[0]!, question: `Question ${n}?` }));
    expect(squawkAskRequestSchema.safeParse({ context: 'c', questions: five }).success).toBe(false);
    expect(squawkAskRequestSchema.safeParse({ stray: true, context: 'c', questions: CARD }).success).toBe(false);
  });

  it('takes an open question as a question without options', () => {
    const open = [{ header: 'Name', question: 'What should the command be called?' }];
    expect(squawkAskRequestSchema.parse({ context: 'c', questions: open })).toEqual({ context: 'c', questions: open });
    expect(squawkAskRequestSchema.parse({ context: 'c', questions: [...CARD, ...open] }).questions).toHaveLength(2);
    // A list of options keeps its bounds: an empty or one-option list is not an open question.
    expect(squawkAskRequestSchema.safeParse({ context: 'c', questions: [{ ...open[0], options: [] }] }).success).toBe(false);
    expect(squawkAskRequestSchema.safeParse({ context: 'c', questions: [{ ...open[0], options: [{ label: 'Only' }] }] }).success).toBe(false);
  });

  it('answers with the wait id and the open waits, or a refusal the agent can act on', () => {
    expect(squawkAskAnswerSchema.safeParse({ ok: true, wait_id: HUMAN_ID, deadline: '2026-10-17T15:40:00.000Z', open_waits: [] }).success).toBe(false);
    expect(squawkAskAnswerSchema.parse({ ok: false, code: 'autonomous_run', message: 'm' }).ok).toBe(false);
  });
});

describe('squawk_done', () => {
  it('takes an optional bounded summary and nothing else', () => {
    expect(squawkDoneRequestSchema.parse({})).toEqual({});
    expect(squawkDoneRequestSchema.parse({ summary: 'shipped' })).toEqual({ summary: 'shipped' });
    expect(squawkDoneRequestSchema.safeParse({ summary: 'x'.repeat(2001) }).success).toBe(false);
    expect(squawkDoneRequestSchema.safeParse({ force: true }).success).toBe(false);
  });

  it('squawk_done answers round-trip', () => {
    expect(squawkDoneAnswerSchema.parse({ ok: true, finishes: 'at_turn_end', completes: 'task', open_waits: [] }).ok).toBe(true);
    // hearsay-tools/cezarion#1620: a step's done names the step it starts; a task's names none.
    const step = { ok: true, finishes: 'at_turn_end', completes: 'step', next_step: 'Review', open_waits: [] };
    expect(squawkDoneAnswerSchema.parse(step)).toEqual(step);
    const pendingFinish = { ok: true, finishes: 'on_merge', completes: 'task', watch_id: '77777777-7777-4777-8777-777777777777', pr_key: 'acme/repo#12', open_waits: [] };
    expect(squawkDoneAnswerSchema.parse(pendingFinish)).toEqual(pendingFinish);
    expect(squawkDoneAnswerSchema.safeParse({ ...pendingFinish, watch_id: undefined }).success).toBe(false);
    expect(squawkDoneAnswerSchema.parse({ ok: false, code: 'process_wait_active', message: 'm' }).ok).toBe(false);
    expect(squawkDoneAnswerSchema.parse({ ok: false, code: 'native_subagent', message: 'm' }).ok).toBe(false);
    expect(squawkDoneAnswerSchema.parse({ ok: false, code: 'pr_watch_active', message: 'm' }).ok).toBe(false);
    expect(squawkDoneAnswerSchema.parse({ ok: false, code: 'pr_unwatched_open', message: 'm' }).ok).toBe(false);
    expect(squawkDoneAnswerSchema.safeParse({ ...step, next_step: undefined }).success).toBe(false);
    expect(squawkDoneAnswerSchema.safeParse({ ...step, completes: 'task' }).success).toBe(false);
    expect(squawkDoneAnswerSchema.safeParse({ ok: true, finishes: 'at_turn_end', open_waits: [] }).success).toBe(false);
    const refused = { ok: false, code: 'workers_outstanding', message: 'm', workers: [{ worker_id: 'w', reason: 'outstanding' }] };
    expect(squawkDoneAnswerSchema.parse(refused)).toEqual(refused);
    const deliveredRefusal = {
      ok: false as const,
      code: 'input_pending' as const,
      message: 'Pending input was delivered.',
      open_waits: [],
      delivered: [
        { kind: 'wait_result' as const, wait_id: 'w-1', wait_kind: 'pr', text: 'PR checks passed.' },
        { kind: 'queued' as const, input_id: 'm-1', source: 'peer', text: 'Peer note' },
      ],
      owed: [{ kind: 'unread' as const, input_id: 'u-1' }],
    };
    expect(squawkDoneAnswerSchema.parse(deliveredRefusal)).toEqual(deliveredRefusal);
    expect(doneDeliveredInputSchema.safeParse({ kind: 'wait_result', wait_id: 'w-1', wait_kind: 'pr' }).success).toBe(false);
    expect(doneDeliveredInputSchema.safeParse({ kind: 'queued', input_id: 'm-1', source: 'peer', text: 'hi', extra: 1 }).success).toBe(false);
    expect(doneDeliveredInputSchema.safeParse({ kind: 'unread', input_id: 'u-1', text: 'hi' }).success).toBe(false);
    expect(squawkDoneAnswerSchema.safeParse({ ok: false, code: 'not_a_code', message: 'm' }).success).toBe(false);
    expect(squawkDoneAnswerSchema.safeParse({ ok: true, finishes: 'now', open_waits: [] }).success).toBe(false);
  });
});

// ---- task & request waits (E3, hearsay-tools/squawk#4704) ------------------------------------

const WORKER_WAIT_ID = '88888888-8888-4888-8888-888888888888';
const W1 = '99999999-9999-4999-8999-999999999991';
const W2 = '99999999-9999-4999-8999-999999999992';
const R1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const WAKE_INPUT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const TASK_REGISTERED_AT = '2026-10-19T10:00:00.000Z';
const TASK_DEADLINE = '2026-10-19T10:10:00.000Z';

function taskBase(over: Record<string, unknown> = {}) {
  return {
    kind: WAIT_KIND.task,
    id: WORKER_WAIT_ID,
    source: WAIT_SOURCE.agent,
    via: WAIT_VIA.squawk_wait,
    registeredAt: TASK_REGISTERED_AT,
    deadline: TASK_DEADLINE,
    phase: WAIT_PHASE.open,
    turnId: 'turn-1',
    timeoutSeconds: 600,
    ids: [W1],
    mode: 'any',
    for: ['settled'],
    relation: 'supervised',
    revisions: [],
    outcomes: [],
    ...over,
  };
}

function requestBase(over: Record<string, unknown> = {}) {
  return {
    kind: WAIT_KIND.request,
    id: WORKER_WAIT_ID,
    source: WAIT_SOURCE.agent,
    via: WAIT_VIA.squawk_wait,
    registeredAt: TASK_REGISTERED_AT,
    deadline: TASK_DEADLINE,
    phase: WAIT_PHASE.open,
    turnId: 'turn-1',
    timeoutSeconds: 600,
    requestIds: [R1],
    requestOutcomes: [],
    ...over,
  };
}

function deadlinedTask(entry: TaskWaitEntry): DeadlinedTaskWaitEntry {
  if (!hasTaskDeadline(entry)) throw new Error('task wait fixture lost its deadline');
  return entry;
}

function deadlinedRequest(entry: RequestWaitEntry): DeadlinedRequestWaitEntry {
  if (!hasRequestDeadline(entry)) throw new Error('request wait fixture lost its deadline');
  return entry;
}

function openWorkerWait(over: Partial<TaskWaitEntry> = {}): DeadlinedTaskWaitEntry {
  return deadlinedTask(taskWaitEntrySchema.parse(taskBase({ mode: 'all', ids: [W1, W2], revisions: [{ taskId: W1, revision: 1 }], outcomes: [], ...over })));
}

function openRequestWait(over: Record<string, unknown> = {}): DeadlinedRequestWaitEntry {
  return deadlinedRequest(requestWaitEntrySchema.parse(requestBase(over)));
}

describe('task and request wait entries', () => {
  it('parses supervised task, peer task, and request wait entries and rejects invalid combinations', () => {
    expect(waitSchema.safeParse(taskBase()).success).toBe(true);
    expect(waitSchema.safeParse(taskBase({ relation: 'peer', for: ['message', 'settled'] })).success).toBe(true);
    expect(waitSchema.safeParse(requestBase()).success).toBe(true);
    // Supervised task waits never allow 'message'; duplicate `for` entries are refused.
    expect(waitSchema.safeParse(taskBase({ relation: 'supervised', for: ['message'] })).success).toBe(false);
    expect(waitSchema.safeParse(taskBase({ relation: 'peer', for: ['settled', 'settled'] })).success).toBe(false);
    expect(waitSchema.safeParse(taskBase({ for: [] })).success).toBe(false);
    // Stored schema-16 entries parse with their stored schemas, never the in-memory waitSchema.
    expect(storedWorkerWaitEntrySchema.safeParse({ ...requestBase(), kind: 'worker' }).success).toBe(true);
    expect(waitSchema.safeParse({ ...requestBase(), kind: 'worker' }).success).toBe(false);
  });

  it('validates taskWaitExtraSchema location/operationId and basis hex digest', () => {
    const basis = 'a'.repeat(64);
    expect(taskWaitExtraSchema.safeParse({ waitId: WORKER_WAIT_ID, location: 'wait', basis, for: ['attention', 'settled'] }).success).toBe(true);
    expect(taskWaitExtraSchema.safeParse({ waitId: WORKER_WAIT_ID, location: 'receipt', operationId: 'op-1', basis, mode: 'all' }).success).toBe(true);
    expect(taskWaitExtraSchema.safeParse({ waitId: WORKER_WAIT_ID, location: 'receipt', basis }).success).toBe(false);
    expect(taskWaitExtraSchema.safeParse({ waitId: WORKER_WAIT_ID, location: 'wait', operationId: 'op-1', basis }).success).toBe(false);
    expect(taskWaitExtraSchema.safeParse({ waitId: WORKER_WAIT_ID, location: 'wait', basis: 'short' }).success).toBe(false);
  });

  it('bounds the ids, the timeout and the result, and refuses unknown keys', () => {
    expect(waitSchema.safeParse(taskBase({ ids: [] })).success).toBe(false);
    expect(waitSchema.safeParse(taskBase({ ids: [W1, W1] })).success).toBe(false);
    expect(waitSchema.safeParse(requestBase({ requestIds: [R1, R1] })).success).toBe(false);
    expect(waitSchema.safeParse(requestBase({ requestIds: Array.from({ length: 33 }, (_, i) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`) })).success).toBe(false);
    expect(waitSchema.safeParse(requestBase({ timeoutSeconds: 0 })).success).toBe(false);
    expect(waitSchema.safeParse(requestBase({ timeoutSeconds: 7201 })).success).toBe(false);
    expect(waitSchema.safeParse(requestBase({ deadline: undefined })).success).toBe(false);
    expect(waitSchema.safeParse(requestBase({ stray: true })).success).toBe(false);
    expect(waitSchema.safeParse(requestBase({ phase: WAIT_PHASE.resolved, result: { reason: 'outcome' } })).success).toBe(true);
    expect(waitSchema.safeParse(requestBase({ wakeInputId: WAKE_INPUT })).success).toBe(true);
    expect(waitSchema.safeParse(requestBase({ wakeInputId: 'nope' })).success).toBe(false);
  });

  it('a persisted entry with mode one needs exactly one id, of either kind', () => {
    const W3 = '99999999-9999-4999-8999-999999999993';
    const R2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
    expect(waitSchema.safeParse(taskBase({ mode: 'one', ids: [W1, W2] })).success).toBe(false);
    expect(waitSchema.safeParse(taskBase({ mode: 'one', ids: [W1, W2, W3] })).success).toBe(false);
    expect(waitSchema.safeParse(requestBase({ mode: 'one', requestIds: [R1, R2] })).success).toBe(false);
    expect(waitSchema.safeParse(taskBase({ mode: 'one', ids: [W1] })).success).toBe(true);
    expect(waitSchema.safeParse(requestBase({ mode: 'one', requestIds: [R1] })).success).toBe(true);
    expect(waitSchema.safeParse(taskBase({ mode: 'all', ids: [W1, W2] })).success).toBe(true);
  });

  it('takes the cez-worker-wait origin', () => {
    expect(waitSchema.safeParse(requestBase({ via: WAIT_VIA['cez-worker-wait'] })).success).toBe(true);
  });
});

describe('squawk_wait request requests and removed task kind', () => {
  it('accepts a two-hour request wait and refuses the next second', () => {
    const request = { kind: WAIT_KIND.request, request_ids: [R1] };
    expect(squawkWaitRequestSchema.parse({ ...request, timeout_seconds: 7200 })).toMatchObject({ timeout_seconds: 7200 });
    expect(squawkWaitRequestSchema.safeParse({ ...request, timeout_seconds: 7201 }).success).toBe(false);
  });

  it('squawk_wait request: mode one needs one id; timeout defaults to 600', () => {
    expect(squawkWaitRequestSchema.parse({ kind: WAIT_KIND.request, request_ids: [R1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'], mode: 'all', timeout_seconds: 1800 }))
      .toMatchObject({ mode: 'all', timeout_seconds: 1800 });
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.request, request_ids: [R1], timeout_seconds: 0 }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.request, request_ids: [R1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'], mode: 'one' }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.request, request_ids: [R1], mode: 'one' }).success).toBe(true);
  });

  it('drops kind task, worker, and peer from squawk_wait with no aliases', () => {
    for (const removed of [
      { kind: WAIT_KIND.task, ids: [W1] },
      { kind: WAIT_KIND.task, ids: [W1], mode: 'any', for: ['settled'], timeout_seconds: 600 },
      { kind: 'worker', worker_ids: [W1] },
      { kind: 'peer', peer_ids: [W1] },
    ]) {
      const result = squawkWaitRequestSchema.safeParse(removed);
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues[0]?.path).toEqual(['kind']);
    }
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.request, ids: [W1] }).success).toBe(false);
    expect(squawkWaitRequestSchema.parse({ kind: WAIT_KIND.request, request_ids: [R1] })).toEqual({ kind: WAIT_KIND.request, request_ids: [R1], timeout_seconds: 600 });
  });

  it('bounds request_ids to 1..32 unique UUIDs and rejects stray fields', () => {
    const ids = Array.from({ length: 33 }, (_, i) => `99999999-9999-4999-8999-${String(i).padStart(12, '0')}`);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.request, request_ids: ids.slice(0, 32) }).success).toBe(true);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.request, request_ids: ids }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.request }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.request, request_ids: [] }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.request, request_ids: [R1, R1] }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.request, request_ids: [R1], mode: 'some' }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.request, request_ids: [R1], seconds: 60 }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.timer, seconds: 60, ids: [W1] }).success).toBe(false);
  });
});

describe('task waits in the answers', () => {
  const taskOpen = { wait_id: WORKER_WAIT_ID, kind: WAIT_KIND.task, deadline: '2026-10-19T10:10:00.000Z', summary: 'worker wait on 2 workers' };

  it('lists a task wait with its deadline and answers its registration', () => {
    expect(openWaitSchema.parse(taskOpen)).toEqual(taskOpen);
    expect(openWaitSchema.safeParse({ ...taskOpen, deadline: undefined }).success).toBe(false);
    expect(squawkWaitAnswerSchema.parse({ ok: true, wait_id: WORKER_WAIT_ID, kind: WAIT_KIND.task, deadline: taskOpen.deadline, open_waits: [taskOpen] }).ok).toBe(true);
    expect(squawkWaitAnswerSchema.safeParse({ ok: true, wait_id: WORKER_WAIT_ID, kind: WAIT_KIND.task, open_waits: [] }).success).toBe(false);
  });

  it('refuses a target the caller does not own with denied_scope', () => {
    expect(squawkWaitAnswerSchema.parse({ ok: false, code: 'denied_scope', message: 'not your worker' }).ok).toBe(false);
  });
});

describe('workerWaitEntryToLegacy', () => {
  const observedAt = '2026-10-19T10:03:00.000Z';
  const taskOutcome = { taskId: W1, revision: 1, reason: 'settled' as const, relation: 'supervised' as const, status: WORKER_OUTCOME_STATUS.done, observedAt };
  const legacyOutcome = { workerId: W1, revision: 1, status: WORKER_OUTCOME_STATUS.done, observedAt };

  it('workerWaitEntryToLegacy projects each phase', () => {
    const table: ReadonlyArray<[string, Partial<TaskWaitEntry>, { phase: string; reason?: string }]> = [
      ['open', {}, { phase: 'registered' }],
      ['resolved by outcome', { phase: WAIT_PHASE.resolved, result: { reason: 'outcome' } }, { phase: 'wake-pending', reason: 'outcome' }],
      ['resolved by timeout', { phase: WAIT_PHASE.resolved, result: { reason: 'timeout' } }, { phase: 'wake-pending', reason: 'timeout' }],
      ['delivered', { phase: WAIT_PHASE.delivered, result: { reason: 'outcome' } }, { phase: 'wake-pending', reason: 'outcome' }],
      ['cancelled', { phase: WAIT_PHASE.cancelled }, { phase: 'wake-pending', reason: 'cancelled' }],
    ];
    for (const [name, over, expected] of table) {
      const legacy = workerWaitEntryToLegacy(openWorkerWait(over));
      expect(legacy, name).toMatchObject({ id: WORKER_WAIT_ID, workerIds: [W1, W2], mode: 'all', deadline: '2026-10-19T10:10:00.000Z', ...expected });
      if (expected.reason === undefined) expect(legacy.reason, name).toBeUndefined();
      expect(workerWaitSchema.safeParse(legacy).success, name).toBe(true);
    }
  });

  it('carries the ledger and revisions, and wakes with the queued input when an upgrade kept one', () => {
    const entry = openWorkerWait({ outcomes: [taskOutcome] });
    expect(workerWaitEntryToLegacy(entry)).toMatchObject({ outcomes: [legacyOutcome], revisions: [{ workerId: W1, revision: 1 }], wakeId: WORKER_WAIT_ID });
    expect(workerWaitEntryToLegacy({ ...entry, wakeInputId: WAKE_INPUT }).wakeId).toBe(WAKE_INPUT);
  });

  it('projects a request wait with no worker ids', () => {
    const requestOutcomes = [{ requestId: R1, status: 'replied' as const, observedAt: '2026-10-19T10:02:00.000Z' }];
    const legacy = workerWaitEntryToLegacy(openRequestWait({ requestOutcomes }));
    expect(legacy).toMatchObject({ workerIds: [], requestIds: [R1], requestOutcomes, outcomes: [], phase: 'registered' });
    expect(workerWaitSchema.safeParse(legacy).success).toBe(true);
  });
});

describe('deadline-less cezar completion entries (hearsay-tools/cezarion#1301)', () => {
  it('a cezar completion entry may omit both deadline and timeoutSeconds, or carry both', () => {
    const cezar = { ...taskBase(), source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion };
    expect(taskWaitEntrySchema.safeParse({ ...cezar, deadline: undefined, timeoutSeconds: undefined }).success).toBe(true);
    expect(taskWaitEntrySchema.safeParse(cezar).success).toBe(true);
    // A non-completion cezar wait still requires deadline and timeoutSeconds.
    expect(taskWaitEntrySchema.safeParse({ ...taskBase(), source: WAIT_SOURCE.cezar, via: WAIT_VIA.squawk_wait, deadline: undefined, timeoutSeconds: undefined }).success).toBe(false);
    expect(requestWaitEntrySchema.safeParse({ ...requestBase(), source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion, deadline: undefined, timeoutSeconds: undefined }).success).toBe(true);
  });

  it('an agent task entry still requires deadline and timeoutSeconds', () => {
    const result = taskWaitEntrySchema.safeParse({ ...taskBase(), source: WAIT_SOURCE.agent, deadline: undefined, timeoutSeconds: undefined });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path[0])).toContain('deadline');
  });

  it.each(['deadline', 'timeoutSeconds'] as const)('reports the missing agent task field %s independently', (field) => {
    const result = taskWaitEntrySchema.safeParse({ ...taskBase(), [field]: undefined });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map(({ code, path }) => ({ code, path }))).toEqual([
      { code: 'custom', path: [field] },
    ]);
  });

  it.each(['deadline', 'timeoutSeconds'] as const)('identifies the missing partner %s in a cezar completion task entry', (field) => {
    const cezar = { ...taskBase(), source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion };
    const result = taskWaitEntrySchema.safeParse({ ...cezar, [field]: undefined });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map(({ code, path }) => ({ code, path }))).toEqual([
      { code: 'custom', path: [field] },
    ]);
  });

  it('a deadline-less task entry is reported without a deadline, and the CI deadline stands alone', () => {
    const bare = taskWaitEntrySchema.parse({ ...taskBase(), source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion, deadline: undefined, timeoutSeconds: undefined });
    const ci = openCi();
    expect(resolveWaitingOn({ waits: [bare, ci] })).toEqual({ kind: 'workers', count: 1 });
    expect(resolveWaitingOn({ waits: [bare] })).toEqual({ kind: 'workers', count: 1 });
    expect(computeWaitingOn({ waits: [ci] })).toMatchObject({ kind: WAIT_KIND.pr, deadline: ci.deadline });
  });

  it('the legacy WorkerWait shape still requires a deadline, and renders only deadlined entries', () => {
    const legacy = { id: WORKER_WAIT_ID, workerIds: [W1], phase: 'registered', outcomes: [] };
    expect(workerWaitSchema.safeParse({ ...legacy, deadline: '2026-10-19T10:10:00.000Z' }).success).toBe(true);
    expect(workerWaitSchema.safeParse(legacy).success).toBe(false);
    const bare = taskWaitEntrySchema.parse({ ...taskBase(), source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion, deadline: undefined, timeoutSeconds: undefined });
    expect(hasTaskDeadline(bare)).toBe(false);
    expect(workerWaitView({ waits: [bare], delegation: { role: 'root' } as never })).toBeUndefined();
  });

  it('projects a deadline-less completion entry for inspection and the relationships view', () => {
    const bare = taskWaitEntrySchema.parse({ ...taskBase(), source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion, mode: 'all', deadline: undefined, timeoutSeconds: undefined });
    const root = { role: 'root' } as never;
    const view = completionWaitView({ waits: [bare], delegation: root });
    expect(view).toEqual({ id: bare.id, via: WAIT_VIA.completion, workerIds: [W1], mode: 'all', phase: 'registered', outcomes: [], wakeId: bare.id });
    expect(workerCompletionWaitSchema.safeParse(view).success).toBe(true);
    expect(completionWaitView({ status: RUN_STATUS.waiting, waits: [bare], delegation: root })?.phase).toBe('parked');
    expect(completionWaitView({ status: RUN_STATUS.waiting, waits: [bare, openHuman()], delegation: root })?.phase).toBe('registered');
    expect(completionWaitView({ waits: [{ ...bare, phase: WAIT_PHASE.resolved, result: { reason: 'outcome' } }], delegation: root })).toMatchObject({ phase: 'wake-pending', reason: 'outcome' });
    expect(completionWaitView({ waits: [taskWaitEntrySchema.parse(taskBase())], delegation: root })).toBeUndefined();
    expect(completionWaitView({ waits: [bare] })).toBeUndefined();
    const worker = { role: 'worker', spawnGrant: { kinds: ['shared'], live: 1 } } as never;
    expect(completionWaitView({ status: RUN_STATUS.waiting, waits: [bare], delegation: worker })).toMatchObject({ id: bare.id, phase: 'parked', workerIds: [W1] });
    expect(completionWaitView({ waits: [bare], delegation: { role: 'worker' } as never })).toBeUndefined();
    expect(workerCompletionWaitSchema.safeParse({ ...view, deadline: '2026-10-19T10:10:00.000Z' }).success).toBe(false);
    const inspection = { workerId: W1, parentRunId: WORKER_WAIT_ID, settled: false, status: RUN_STATUS.running,
      workspace: { ownerRunId: W1, resourceId: W1, kind: 'owned-isolated', path: '/w', branch: 'cez/w', baselineSha: 'a'.repeat(40) } };
    expect(workerInspectionSchema.safeParse({ ...inspection, completionWait: view }).success).toBe(true);
    expect(workerInspectionSchema.safeParse({ ...inspection, wait: view }).success).toBe(false);
  });
});

describe('computeWaitingOn with worker entries', () => {
  it('an open worker entry names workers, above CI and timer, below usage limit', () => {
    const waits = [openCi(), openTimer(), openWorkerWait()];
    expect(computeWaitingOn({ waits })).toEqual({ kind: 'workers', count: 2 });
    expect(computeWaitingOn({ waits: [openWorkerWait({ phase: WAIT_PHASE.resolved })] })).toBeUndefined();
    expect(computeWaitingOn({ status: RUN_STATUS.waiting, waits, autoResumeAt: '2026-10-19T12:00:00.000Z' })?.kind).toBe('usage-limit');
  });

  it("counts a request wait by the requests without an outcome, and adds Cezar's completion wait", () => {
    const answered = [{ requestId: R1, status: 'replied' as const, observedAt: '2026-10-19T10:02:00.000Z' }];
    // Only request entries open: `replies` lets a summary say "worker replies" (hearsay-tools/cezarion#1235).
    expect(computeWaitingOn({ waits: [openRequestWait()] })).toEqual({ kind: 'workers', count: 1, replies: true });
    expect(computeWaitingOn({ waits: [openRequestWait({ requestOutcomes: answered })] })).toEqual({ kind: 'workers', count: 0, replies: true });
    expect(computeWaitingOn({ waits: [openWorkerWait(), ...completionWaits()] })).toEqual({ kind: 'workers', count: 4 });
    expect(computeWaitingOn({ waits: [openRequestWait(), ...completionWaits()] })).toEqual({ kind: 'workers', count: 3 });
  });
});

// Review of #1437: Squawk's worker fallback is a real question (it carries `questions`), so
// `cez task status` and a plugin's lifecycle listener must see it; its other waits ask nothing.
describe('asksQuestion', () => {
  const human = (over: Record<string, unknown>) => ({ id: '00000000-0000-4000-8000-0000000000ac', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask,
    registeredAt: '2026-10-21T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 't', ...over }) as unknown as NonNullable<RunRecord['waits']>[number];
  it('is true for the agent\'s question and for Cezar\'s fallback question, false for Cezar\'s plain waits', () => {
    expect(asksQuestion({ waits: [human({})] })).toBe(true);
    expect(asksQuestion({ waits: [human({ source: WAIT_SOURCE.cezar, via: WAIT_VIA['no-wait'], questions: [{ header: 'Worker', question: 'What next?' }] })] })).toBe(true);
    expect(asksQuestion({ waits: [human({ source: WAIT_SOURCE.cezar, via: WAIT_VIA['no-wait'] })] })).toBe(false);
    expect(asksQuestion({ waits: [human({ source: WAIT_SOURCE.cezar, via: WAIT_VIA.budget })] })).toBe(false);
    expect(asksQuestion({ waits: [human({ phase: WAIT_PHASE.resolved })] })).toBe(false);
    expect(asksQuestion({})).toBe(false);
  });
});

// hearsay-tools/squawk#4711, planner decision 2026-12-03 on hearsay-tools/squawk#4759: only a wait
// whose card the transcript shows is a question for the Question tab; asksQuestion keeps counting
// the others. The shapes are the ones the server writes: a shown wait has its `askSeq`.
describe('questionWaits', () => {
  const human = (over: Partial<HumanWaitEntry>) => makeHumanWait({ source: WAIT_SOURCE.agent, phase: WAIT_PHASE.open, askSeq: 4, ...over });
  const card = [{ header: 'Rows', question: 'Which rows?', options: [{ label: 'Newest' }, { label: 'First' }] }];
  it.each([
    { name: 'the agent\'s squawk_ask card', wait: human({ questions: card }), expected: true },
    { name: 'a native ask whose questions parse', wait: human({ via: WAIT_VIA['native-ask'], questions: card }), expected: true },
    { name: 'Squawk\'s fallback question a worker routes to its parent', wait: human({ source: WAIT_SOURCE.cezar, via: WAIT_VIA['no-wait'], questions: card }), expected: true },
    { name: 'a monitoring-line wait', wait: human({ via: WAIT_VIA['monitoring-line'] }), expected: false },
    { name: 'a schedule gate', wait: human({ via: WAIT_VIA['schedule-wakeup'] }), expected: false },
    { name: 'a native ask with no parsable questions', wait: human({ via: WAIT_VIA['native-ask'] }), expected: false },
    { name: 'a squawk_ask wait before its turn end shows the card', wait: makeHumanWait({ source: WAIT_SOURCE.agent, phase: WAIT_PHASE.open, questions: card }), expected: false },
    { name: 'an answered card', wait: human({ questions: card, phase: WAIT_PHASE.delivered }), expected: false },
  ])('$name: $expected', ({ wait, expected }) => {
    expect(questionWaits({ waits: [wait] })).toBe(expected);
  });
  it('leaves asksQuestion counting a card-less agent wait', () => {
    const monitoring = human({ via: WAIT_VIA['monitoring-line'] });
    expect(asksQuestion({ waits: [monitoring] })).toBe(true);
    expect(questionWaits({ waits: [monitoring] })).toBe(false);
    expect(questionWaits({})).toBe(false);
  });
  // hearsay-tools/squawk#5226: a squawk_ask question lives only in its card, which records its ask.
  // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
  const OPEN = 'open';
  it.each([
    { name: 'an open question card that records its ask', card: { phase: OPEN, payload: { askSeq: 4 } }, expected: true },
    { name: 'a submitting question card', card: { phase: 'submitting', payload: { askSeq: 4 } }, expected: true },
    { name: 'a question card with no ask', card: { phase: OPEN, payload: {} }, expected: false },
    { name: 'a submitted question card', card: { phase: 'submitted', payload: { askSeq: 4 } }, expected: false },
    { name: 'a non-blocking question card', card: { phase: OPEN, blocking: false, payload: { askSeq: 4 } }, expected: false },
    { name: 'a blocking manual card', card: { kind: 'manual', phase: OPEN, payload: { askSeq: 4 } }, expected: false },
  ])('$name: $expected', ({ card, expected }) => {
    expect(questionWaits({ waits: [], cards: [{ kind: 'question', blocking: true, ...card }] })).toBe(expected);
  });
});

// hearsay-tools/cezarion#1446: a background command the agent started, watched by its PID.
describe('process waits', () => {
  it('parses a full entry and refuses a PID below 2 or a stray key', () => {
    const full = openProcess({ startToken: 'boot:123', exitFile: '/tmp/x/build.exit', note: 'build',
      phase: WAIT_PHASE.resolved, resolvedAt: '2026-10-17T15:10:00.000Z', result: { outcome: 'exit_file', observedAt: '2026-10-17T15:10:00.000Z', exitCode: 0 } });
    expect(processWaitEntrySchema.parse(full)).toEqual(full);
    expect(waitSchema.parse(openProcess())).toEqual(openProcess());
    expect(processWaitEntrySchema.safeParse(openProcess({ pid: 1 })).success).toBe(false);
    expect(processWaitEntrySchema.safeParse({ ...openProcess(), extra: 1 }).success).toBe(false);
    expect(processWaitEntrySchema.safeParse(openProcess({ result: { outcome: 'exited', observedAt: '2026-10-17T15:10:00.000Z', exitCode: 2 ** 31 } })).success).toBe(false);
  });

  it('defaults the timeout to 1800 and bounds it to 7200', () => {
    expect(squawkWaitRequestSchema.parse({ kind: WAIT_KIND.process, pid: 42 })).toEqual({ kind: WAIT_KIND.process, pid: 42, timeout_seconds: 1800 });
    expect(squawkWaitRequestSchema.parse({ kind: WAIT_KIND.process, pid: 42, exit_file: 'x.exit', note: 'n', timeout_seconds: 7200 }))
      .toEqual({ kind: WAIT_KIND.process, pid: 42, exit_file: 'x.exit', note: 'n', timeout_seconds: 7200 });
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.process, pid: 42, timeout_seconds: 7201 }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.process, pid: 1 }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.process, pid: 42, exit_file: 'x'.repeat(4097) }).success).toBe(false);
  });

  it('ranks after a PR wait and before a timer in waitingOn', () => {
    const ci = { ...openCi(), kind: WAIT_KIND.pr, until: 'checks' as const, wakeOnConflict: true };
    const timer = openTimer();
    const process = openProcess({ note: 'build' });
    expect(computeWaitingOn({ waits: [timer, process, ci] })?.kind).toBe('pr');
    expect(computeWaitingOn({ waits: [timer, process] })).toEqual({ kind: WAIT_KIND.process, waitId: PROCESS_ID, pid: 4242, deadline: process.deadline, note: 'build' });
  });

  it('answers with the process kind, its deadline and its refusals', () => {
    expect(squawkWaitAnswerSchema.safeParse({ ok: true, wait_id: PROCESS_ID, kind: WAIT_KIND.process, deadline: '2026-10-17T15:30:00.000Z', open_waits: [
      { wait_id: PROCESS_ID, kind: WAIT_KIND.process, deadline: '2026-10-17T15:30:00.000Z', summary: 'process 4242' }] }).success).toBe(true);
    for (const code of ['exit_file_outside', 'process_not_allowed', 'process_not_owned']) {
      expect(squawkWaitAnswerSchema.safeParse({ ok: false, code, message: 'no' }).success).toBe(true);
    }
  });
});

// hearsay-tools/cezarion#1425: kind "pr" replaces kind "ci" and adds the merge target.
describe('PR waits', () => {
  const pr = 'https://github.com/o/r/pull/1';
  const openPr = (over: Record<string, unknown> = {}) => ({ ...openCi(), kind: WAIT_KIND.pr, until: 'checks' as const, wakeOnConflict: true, ...over });

  it('defaults a pr request to the checks target, conflicts waking, the required checks, 1800 seconds', () => {
    expect(squawkWaitRequestSchema.parse({ kind: WAIT_KIND.pr, pr })).toEqual({ kind: WAIT_KIND.pr, pr, until: 'checks', wake_on_conflict: true, checks: 'required', timeout_seconds: 1800 });
    expect(squawkWaitRequestSchema.parse({ kind: WAIT_KIND.pr, pr, until: 'merge', wake_on_conflict: false, checks: 'all', timeout_seconds: 7200 }))
      .toEqual({ kind: WAIT_KIND.pr, pr, until: 'merge', wake_on_conflict: false, checks: 'all', timeout_seconds: 7200 });
  });

  it('refuses an unknown target and merge waits past 7200 seconds', () => {
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.pr, pr, until: 'land' }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.pr, pr, until: 'merge', timeout_seconds: 7201 }).success).toBe(false);
  });

  it('stores until and wakeOnConflict on a pr entry, both required', () => {
    expect(waitSchema.parse(openPr({ until: 'merge', wakeOnConflict: false }))).toMatchObject({ kind: WAIT_KIND.pr, until: 'merge', wakeOnConflict: false });
    const { until: _until, ...noTarget } = openPr();
    expect(waitSchema.safeParse(noTarget).success).toBe(false);
  });

  it('accepts merged and closed outcomes with the merge facts', () => {
    const result = { outcome: 'merged', headSha: HEAD, observedAt: '2026-10-17T15:20:00.000Z', checks: [], totalChecks: 0, truncated: false,
      mergedAt: '2026-10-17T15:19:00Z', mergeCommitSha: 'b'.repeat(40) };
    expect(waitSchema.parse(openPr({ until: 'merge', phase: WAIT_PHASE.resolved, result }))).toMatchObject({ result: { outcome: 'merged' } });
    expect(waitSchema.safeParse(openPr({ phase: WAIT_PHASE.resolved, result: { ...result, outcome: 'closed', mergedAt: undefined, mergeCommitSha: undefined } })).success).toBe(true);
  });

  it('names the target in waitingOn', () => {
    expect(computeWaitingOn({ waits: [openPr({ until: 'merge' }) as never] })).toMatchObject({ kind: WAIT_KIND.pr, until: 'merge', prNumber: 12 });
  });

  it('reads a stored ci waitingOn as a pr checks wait', () => {
    expect(waitingOnSchema.parse({ kind: 'ci', waitId: CI_ID, prUrl: 'https://github.com/o/r/pull/12', repository: 'o/r', prNumber: 12, deadline: '2026-10-17T15:40:00.000Z' }))
      .toEqual({ kind: WAIT_KIND.pr, until: 'checks', waitId: CI_ID, prUrl: 'https://github.com/o/r/pull/12', repository: 'o/r', prNumber: 12, deadline: '2026-10-17T15:40:00.000Z' });
  });
});

// hearsay-tools/cezarion#1995, spec 2026-10-27-task-communication-protocol § 7.
describe('peer task waits and stored schema-16 peer waits', () => {
  const P1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
  const P2 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
  const storedPeerBase = (over: Record<string, unknown> = {}) => ({
    kind: 'peer', id: WORKER_WAIT_ID, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait, registeredAt: '2026-10-19T10:00:00.000Z',
    deadline: '2026-10-19T10:10:00.000Z', phase: WAIT_PHASE.open, turnId: 'turn-1', timeoutSeconds: 600, peerIds: [P1], ...over,
  });
  const peerTaskBase = (over: Record<string, unknown> = {}) => taskBase({
    relation: 'peer',
    for: ['message', 'settled'],
    ids: [P1],
    revisions: [{ taskId: P1, revision: 0 }],
    ...over,
  });

  it('stores 1 to 32 named peers with a required deadline of 1 to 7200 seconds and a reason once resolved', () => {
    expect(storedPeerWaitEntrySchema.safeParse(storedPeerBase()).success).toBe(true);
    expect(storedPeerWaitEntrySchema.safeParse(storedPeerBase({ via: WAIT_VIA['cez-message-wait'] })).success).toBe(true);
    expect(storedPeerWaitEntrySchema.safeParse(storedPeerBase({ deadline: undefined })).success).toBe(false);
    expect(storedPeerWaitEntrySchema.safeParse(storedPeerBase({ peerIds: [] })).success).toBe(false);
    expect(storedPeerWaitEntrySchema.safeParse(storedPeerBase({ timeoutSeconds: 7201 })).success).toBe(false);
    for (const result of [{ reason: 'message', peerRunId: P1, messageId: R1 }, { reason: 'settled', peerRunId: P1 }, { reason: 'timeout' }]) {
      expect(storedPeerWaitEntrySchema.safeParse(storedPeerBase({ phase: WAIT_PHASE.resolved, resolvedAt: '2026-10-19T10:05:00.000Z', result })).success).toBe(true);
    }
    expect(storedPeerWaitEntrySchema.safeParse(storedPeerBase({ result: { reason: 'outcome' } })).success).toBe(false);
  });

  it('refuses a result that does not fit its reason, and a phase that does not fit its result', () => {
    const resolved = (result: unknown) => storedPeerBase({ phase: WAIT_PHASE.resolved, resolvedAt: '2026-10-19T10:05:00.000Z', result });
    for (const result of [{ reason: 'message' }, { reason: 'message', peerRunId: P1 }, { reason: 'settled' }, { reason: 'timeout', peerRunId: P1 }, { reason: 'timeout', messageId: R1 }]) {
      expect(storedPeerWaitEntrySchema.safeParse(resolved(result)).success).toBe(false);
    }
    expect(storedPeerWaitEntrySchema.safeParse(storedPeerBase({ phase: WAIT_PHASE.resolved, resolvedAt: '2026-10-19T10:05:00.000Z' })).success).toBe(false);
    expect(storedPeerWaitEntrySchema.safeParse(storedPeerBase({ result: { reason: 'timeout' } })).success).toBe(false);
    expect(storedPeerWaitEntrySchema.safeParse(storedPeerBase({ phase: WAIT_PHASE.cancelled, cancelledAt: '2026-10-19T10:05:00.000Z' })).success).toBe(true);
    const view = { id: WORKER_WAIT_ID, peerIds: [P1], deadline: '2026-10-19T10:10:00.000Z' };
    expect(peerWaitViewSchema.safeParse({ ...view, phase: WAIT_PHASE.resolved }).success).toBe(false);
    expect(peerWaitViewSchema.safeParse({ ...view, phase: WAIT_PHASE.open, result: { reason: 'timeout' } }).success).toBe(false);
    expect(peerWaitViewSchema.safeParse({ ...view, phase: WAIT_PHASE.delivered, result: { reason: 'message', peerRunId: P1 } }).success).toBe(false);
    expect(peerWaitViewSchema.safeParse({ ...view, phase: WAIT_PHASE.delivered, result: { reason: 'settled', peerRunId: P1 } }).success).toBe(true);
  });

  it('reads as waiting on peers, counted once each, below workers and above a PR', () => {
    const peers = peerTaskBase({ ids: [P1, P2] }) as never;
    const again = peerTaskBase({ id: WAKE_INPUT, ids: [P2] }) as never;
    expect(computeWaitingOn({ waits: [peers, again] })).toEqual({ kind: 'peers', count: 2 });
    expect(computeWaitingOn({ waits: [openCi(), openTimer(), peers] })?.kind).toBe('peers');
    expect(computeWaitingOn({ waits: [peers, ...completionWaits()] })?.kind).toBe('workers');
    expect(computeWaitingOn({ waits: [peers, openHuman()] })?.kind).toBe('human');
    expect(waitingOnSchema.parse({ kind: 'peers', count: 1 })).toEqual({ kind: 'peers', count: 1 });
  });

  it('marks a request wait on a peer request, read from the root ledger', () => {
    const wait = requestBase({ requestIds: [R1], requestOutcomes: [] }) as never;
    // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
    const message = { id: R1, senderRunId: W1, recipientRunId: W2, kind: 'request', text: 'q', createdAt: '2026-10-19T10:00:00.000Z', requestHash: 'a'.repeat(64), state: 'accepted' };
    const root = (relationship?: 'peer') => { return { role: 'root', receipts: [], permissions: [], conversation: { messages: [{ ...message, ...(relationship ? { relationship } : {}) }], outcomes: [] } } as never; };
    expect(computeWaitingOn({ waits: [wait], delegation: root('peer') })).toEqual({ kind: 'workers', count: 1, replies: true, peers: true });
    expect(computeWaitingOn({ waits: [wait], delegation: root() })).toEqual({ kind: 'workers', count: 1, replies: true });
  });

  it('keeps the peer marker and its label through toRunSummary, and reads a malformed ledger as none', () => {
    const wait = requestBase({ requestIds: [R1], requestOutcomes: [] }) as never;
    // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
    const message = { id: R1, senderRunId: W1, recipientRunId: W2, kind: 'request', relationship: 'peer', text: 'q', createdAt: '2026-10-19T10:00:00.000Z', requestHash: 'a'.repeat(64), state: 'accepted' };
    const record = (conversation: unknown) => makeRunRecord({ status: RUN_STATUS.waiting, waits: [wait],
      delegation: { role: 'root', receipts: [], permissions: [], conversation } as never });
    const summary = toRunSummary(record({ messages: [message], outcomes: [] }));
    expect(summary.waitingOn).toEqual({ kind: 'workers', count: 1, replies: true, peers: true });
    expect(deriveAttention(summary).label).toBe('waiting on replies');
    for (const malformed of [{ messages: [null, 7] }, { messages: 'none' }, 'ledger']) {
      expect(toRunSummary(record(malformed)).waitingOn).toEqual({ kind: 'workers', count: 1, replies: true });
    }
  });

  it('answers hsq message wait --peer with its phase and result', () => {
    const at = '2026-10-19T10:05:00.000Z';
    const entry = deadlinedTask(taskWaitEntrySchema.parse(peerTaskBase({
      phase: WAIT_PHASE.resolved,
      resolvedAt: at,
      result: { reason: 'outcome' },
      outcomes: [{ taskId: P1, revision: 0, reason: 'message', relation: 'peer', messageId: R1, observedAt: at }],
    })));
    expect(peerWaitView(entry)).toEqual({ id: WORKER_WAIT_ID, peerIds: [P1], deadline: '2026-10-19T10:10:00.000Z', phase: WAIT_PHASE.resolved, result: { reason: 'message', peerRunId: P1, messageId: R1 } });
  });

  it('lists an open task wait with its deadline and answers its registration', () => {
    const open = { wait_id: WORKER_WAIT_ID, kind: WAIT_KIND.task, deadline: '2026-10-19T10:10:00.000Z', summary: 'peer wait on 1 task' };
    expect(openWaitSchema.parse(open)).toEqual(open);
    for (const kind of [WAIT_KIND.task, WAIT_KIND.request] as const) {
      expect(squawkWaitAnswerSchema.parse({ ok: true, wait_id: WORKER_WAIT_ID, kind, deadline: open.deadline, open_waits: [open] }).ok).toBe(true);
    }
  });
});

// Callers render the newest eligible wait, rather than a delivered or cancelled entry.
describe('worker wait guard selection', () => {
  const delegation = makeRunRecord().delegation ?? { role: 'root' as const, permissions: [], receipts: [] };

  it('requires valid delegation and an eligible entry', () => {
    const waits = [openWorkerWait()];
    expect(workerWaitView({ waits })).toBeUndefined();
    expect(workerWaitView({ waits, delegation: { role: 'invalid' } })).toBeUndefined();
    expect(workerWaitView({ delegation })).toBeUndefined();
    expect(workerWaitView({ waits: [], delegation })).toBeUndefined();
  });

  it('keeps the newest open or resolved worker entry with a deadline', () => {
    const first = openWorkerWait();
    const newest = openRequestWait({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', phase: WAIT_PHASE.resolved, result: { reason: 'timeout' } });
    const ignored = [openTimer(), openWorkerWait({ phase: WAIT_PHASE.delivered }), openWorkerWait({ phase: WAIT_PHASE.cancelled }), ...completionWaits()];
    expect(workerWaitView({ waits: [first, newest, ...ignored], delegation }))
      .toEqual(workerWaitEntryToLegacy(newest));
    expect(workerWaitView({ waits: ignored, delegation })).toBeUndefined();
  });

  it('parks only open waits on a waiting run without a human wait', () => {
    const entry = openWorkerWait();
    const legacy = workerWaitEntryToLegacy(entry);
    expect(workerWaitView({ waits: [entry], delegation, status: RUN_STATUS.waiting })).toEqual({ ...legacy, phase: 'parked' });
    expect(workerWaitView({ waits: [entry], delegation, status: RUN_STATUS.running })).toEqual(legacy);
    expect(workerWaitView({ waits: [entry, openHuman()], delegation, status: RUN_STATUS.waiting })).toEqual(legacy);
    const resolved = openWorkerWait({ phase: WAIT_PHASE.resolved, result: { reason: 'outcome' } });
    expect(workerWaitView({ waits: [resolved], delegation, status: RUN_STATUS.waiting })).toEqual(workerWaitEntryToLegacy(resolved));
  });
});

describe('wait guard outputs', () => {
  it('names the mode error for a multi-id request wait', () => {
    const target = { request_ids: [R1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'] };
    const result = squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.request, ...target, mode: 'one' });
    expect(result.error?.issues).toContainEqual({ code: 'custom', message: 'one mode requires exactly one id', path: ['mode'] });
    for (const mode of [undefined, 'all', 'any']) {
      expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.request, ...target, mode }).success).toBe(true);
    }
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.request, request_ids: [R1], mode: 'one' }).success).toBe(true);
  });

  it('counts only matching outcomes, including fully answered and sparse streamed entries', () => {
    const observedAt = '2026-10-19T10:02:00.000Z';
    const wait = openWorkerWait({ outcomes: [
      { taskId: W1, revision: 0, reason: 'settled', relation: 'supervised', status: RUN_STATUS.done, observedAt },
      { taskId: '99999999-9999-4999-8999-999999999993', revision: 0, reason: 'settled', relation: 'supervised', status: RUN_STATUS.done, observedAt },
    ] });
    expect(computeWaitingOn({ waits: [wait] })).toEqual({ kind: 'workers', count: 1 });
    expect(computeWaitingOn({ waits: [openRequestWait({ requestIds: [R1, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'], requestOutcomes: [{ requestId: R1, status: 'replied', observedAt }] })] }))
      .toEqual({ kind: 'workers', count: 1, replies: true });
    expect(computeWaitingOn({ waits: [openWorkerWait({ outcomes: [W1, W2].map(taskId => ({ taskId, revision: 0, reason: 'settled' as const, relation: 'supervised' as const, status: RUN_STATUS.done, observedAt })) })] }))
      .toEqual({ kind: 'workers', count: 0 });
    expect(computeWaitingOn({ waits: [{ ...wait, outcomes: undefined as never }] })).toEqual({ kind: 'workers', count: 2 });
    expect(computeWaitingOn({ waits: [{ ...wait, ids: undefined as never, outcomes: undefined as never }] })).toEqual({ kind: 'workers', count: 0 });
    expect(computeWaitingOn({ waits: [{ ...openRequestWait(), requestOutcomes: undefined as never }] })).toEqual({ kind: 'workers', count: 1, replies: true });
  });

  it('ignores malformed wait collections and exposes the complete earliest process or timer', () => {
    expect(computeWaitingOn({ waits: 'unparsed' as never })).toBeUndefined();
    expect(computeWaitingOn({ waits: [null, undefined] as never })).toBeUndefined();
    const process = openProcess({ note: '' });
    const later = openProcess({ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2', deadline: '2026-10-18T00:00:00.000Z', pid: 9999 });
    expect(computeWaitingOn({ waits: [later, process] })).toEqual({ kind: WAIT_KIND.process, waitId: process.id, pid: process.pid, deadline: process.deadline, note: '' });
    const timer = openTimer({ note: '' });
    expect(computeWaitingOn({ waits: [openTimer({ deadline: later.deadline }), timer] })).toEqual({ kind: WAIT_KIND.timer, waitId: timer.id, at: timer.deadline, note: '' });
    expect(computeWaitingOn({ waits: [openHuman({ askSeq: 0 })] })).toEqual({ kind: WAIT_KIND.human, shown: true });
  });
});

describe('completion projection boundaries', () => {
  it('selects only the newest eligible completion entry for the requested worker', () => {
    const first = completionWaits()[0]!;
    const newest = { ...first, id: R1, ids: [W1] };
    const excluded = [openTimer(), openWorkerWait({ via: WAIT_VIA.completion }),
      { ...newest, via: WAIT_VIA.squawk_wait }, { ...newest, phase: WAIT_PHASE.delivered }, { ...newest, phase: WAIT_PHASE.cancelled }];
    expect(completionWaitEntry([first, newest, ...excluded])).toEqual(newest);
    expect(completionWaitEntry([first, newest], W1)).toEqual(newest);
    expect(completionWaitEntry([first, newest], W2)).toBeUndefined();
    expect(completionWaitEntry(undefined)).toBeUndefined();
    expect(completionWaitEntry([{ ...newest, phase: WAIT_PHASE.resolved }])).toEqual({ ...newest, phase: WAIT_PHASE.resolved });
  });

  it('preserves completion evidence and omits absent optional fields', () => {
    const observedAt = '2026-10-30T12:00:00Z';
    const entry = {
      ...completionWaits()[0]!,
      ids: [W1],
      mode: 'any' as const,
      revisions: [{ taskId: W1, revision: 3 }],
      outcomes: [{ taskId: W1, revision: 3, reason: 'settled' as const, relation: 'supervised' as const, status: RUN_STATUS.done, observedAt }],
      wakeInputId: WAKE_INPUT,
    };
    const expected = {
      id: entry.id,
      via: WAIT_VIA.completion,
      workerIds: [W1],
      mode: 'any',
      revisions: [{ workerId: W1, revision: 3 }],
      outcomes: [{ workerId: W1, revision: 3, status: RUN_STATUS.done, observedAt }],
      wakeId: WAKE_INPUT,
      phase: 'registered',
    };
    expect(workerCompletionWaitProjection(entry, {})).toEqual(expected);
    expect(workerCompletionWaitProjection(entry, { status: RUN_STATUS.waiting })).toEqual({ ...expected, phase: 'parked' });
    expect(workerCompletionWaitProjection(entry, { status: RUN_STATUS.waiting, waits: [openHuman()] })).toEqual(expected);
    expect(workerCompletionWaitProjection({ ...entry, phase: WAIT_PHASE.cancelled }, {})).toEqual({ ...expected, phase: 'wake-pending', reason: 'cancelled' });
    expect(workerCompletionWaitProjection({ ...entry, phase: WAIT_PHASE.resolved, result: { reason: 'timeout' } }, {}))
      .toEqual({ ...expected, phase: 'wake-pending', reason: 'timeout' });
    const sparse = { ...entry, ids: undefined as never, outcomes: undefined as never, mode: undefined as never, revisions: undefined as never, wakeInputId: undefined };
    expect(workerCompletionWaitProjection(sparse, {})).toEqual({ id: entry.id, via: WAIT_VIA.completion, workerIds: [], outcomes: [], wakeId: entry.id, phase: 'registered' });
  });
});

describe('peer request ledger boundaries', () => {
  it('uses only string ids on peer requests and retains only a root ledger', () => {
    const slim = { role: 'root' as const };
    const conversation = { messages: [
      null, 7,
      // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
      { id: R1, kind: 'request', relationship: 'peer' },
      { id: W1, kind: 'progress', relationship: 'peer' },
      // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
      { id: W2, kind: 'request', relationship: 'family' },
      // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
      { id: 7, kind: 'request', relationship: 'peer' },
    ] };
    const root = withRootLedger(slim, { role: 'root', conversation });
    expect(root).toEqual({ ...slim, conversation });
    expect(requestsToPeers(root, [R1])).toBe(true);
    expect(requestsToPeers(root, [W1, W2, '7'])).toBe(false);
    expect(requestsToPeers(root, undefined)).toBe(false);
    for (const raw of [undefined, null, 'root', { role: 'worker', conversation }]) {
      expect(withRootLedger(slim, raw)).toEqual(slim);
      expect(requestsToPeers(withRootLedger(slim, raw), [R1])).toBe(false);
    }
    expect(withRootLedger(undefined, { role: 'root', conversation })).toBeUndefined();
    const invalid = { role: 'invalid' as const };
    expect(withRootLedger(invalid, { role: 'root', conversation })).toEqual(invalid);
  });
});

describe('waiting-on mixed entries', () => {
  it('shows a human card if any open human wait has been shown', () => {
    expect(computeWaitingOn({ waits: [openHuman(), openHuman({ id: R1, askSeq: 0 })] }))
      .toStrictEqual({ kind: WAIT_KIND.human, shown: true });
  });

  it('keeps reply markers when other wait kinds or family requests are beside peer requests', () => {
    const delegation = { role: 'root', permissions: [], receipts: [], conversation: {
      // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
      messages: [{ id: R1, senderRunId: W1, recipientRunId: W2, kind: 'request', relationship: 'peer', text: 'inspect',
        createdAt: '2026-10-30T12:00:00Z', requestHash: 'a'.repeat(64), state: 'accepted' }], outcomes: [],
    } } as RunRecord['delegation'];
    const peer = openRequestWait();
    const family = openRequestWait({ id: W1, requestIds: [W2] });
    expect(computeWaitingOn({ waits: [openTimer(), peer], delegation }))
      .toStrictEqual({ kind: 'workers', count: 1, replies: true, peers: true });
    expect(computeWaitingOn({ waits: [peer, family], delegation }))
      .toStrictEqual({ kind: 'workers', count: 2, replies: true, peers: true });
    expect(computeWaitingOn({ waits: [openRequestWait({ requestIds: [R1, W2] })], delegation }))
      .toStrictEqual({ kind: 'workers', count: 2, replies: true, peers: true });
  });

  it('omits absent notes from timer and process projections', () => {
    const timer = openTimer();
    expect(computeWaitingOn({ waits: [timer] })).toStrictEqual({ kind: WAIT_KIND.timer, waitId: timer.id, at: timer.deadline });
    const process = openProcess();
    expect(computeWaitingOn({ waits: [process] })).toStrictEqual({ kind: WAIT_KIND.process, waitId: process.id, pid: process.pid, deadline: process.deadline });
  });

  it('ignores unknown streamed wait kinds rather than presenting them as timers', () => {
    // Streamed records are checked only for their id before projection; the reader tolerates
    // unknown kinds just as it tolerates a malformed wait collection.
    const unknown = { ...openTimer(), kind: 'future-kind' } as never;
    expect(computeWaitingOn({ waits: [unknown] })).toBeUndefined();
    const timer = openTimer();
    expect(computeWaitingOn({ waits: [unknown, timer] })).toStrictEqual({ kind: WAIT_KIND.timer, waitId: timer.id, at: timer.deadline });
  });
});

// hearsay-tools/cezarion#2431: Squawk's wait on native subagents a turn left running.
describe('subagent waits', () => {
  const child = (id: string, status: 'running' | 'completed' | 'failed' | 'cancelled' = 'running') => ({ id, status });

  it('counts only running subagents in a wait with mixed child states', () => {
    const wait = makeSubagentWait({ children: [child('a'), child('b', 'completed'), child('c', 'failed'), child('d', 'cancelled')] });
    expect(runningSubagents(wait)).toBe(1);
    expect(runningSubagents({ children: wait.children.slice(1) })).toBe(0);
  });

  it('is Cezar\'s own entry with a required deadline, 1 to 32 children and a reason once settled', () => {
    expect(waitSchema.safeParse(makeSubagentWait()).success).toBe(true);
    expect(waitSchema.safeParse(makeSubagentWait({ source: WAIT_SOURCE.agent as never })).success).toBe(false);
    expect(waitSchema.safeParse(makeSubagentWait({ via: WAIT_VIA.squawk_wait as never })).success).toBe(false);
    expect(waitSchema.safeParse({ ...makeSubagentWait(), deadline: undefined }).success).toBe(false);
    expect(waitSchema.safeParse(makeSubagentWait({ children: [] })).success).toBe(false);
    expect(waitSchema.safeParse(makeSubagentWait({ children: Array.from({ length: 32 }, (_, n) => child(`c${n}`)) })).success).toBe(true);
    expect(waitSchema.safeParse(makeSubagentWait({ children: Array.from({ length: 33 }, (_, n) => child(`c${n}`)) })).success).toBe(false);
    expect(waitSchema.safeParse(makeSubagentWait({ children: [{ id: 'c', status: 'declined' as never }] })).success).toBe(false);
    for (const reason of ['settled', 'timeout', 'interrupted', 'superseded'] as const) {
      expect(waitSchema.safeParse(makeSubagentWait({ phase: WAIT_PHASE.resolved, resolvedAt: '2026-10-26T00:01:00.000Z', result: { reason } })).success).toBe(true);
    }
    expect(waitSchema.safeParse(makeSubagentWait({ result: { reason: 'message' as never } })).success).toBe(false);
  });

  it('counts the running children over every open subagent wait, below peers and above a PR wait', () => {
    const two = makeSubagentWait({ children: [child('a'), child('b'), child('c', 'completed')] });
    const one = makeSubagentWait({ children: [child('d'), child('e', 'failed')] });
    expect(computeWaitingOn({ status: RUN_STATUS.waiting, waits: [two, one] })).toStrictEqual({ kind: 'subagents', count: 3 });
    expect(computeWaitingOn({ status: RUN_STATUS.waiting, waits: [two, makeSubagentWait({ phase: WAIT_PHASE.resolved })] })).toStrictEqual({ kind: 'subagents', count: 2 });
    expect(computeWaitingOn({ status: RUN_STATUS.waiting, waits: [two, makePeerWait()] })?.kind).toBe('peers');
    expect(waitingOnSchema.safeParse({ kind: 'subagents', count: 0 }).success).toBe(true);
  });

  it('lists back to the agent with its deadline', () => {
    expect(openWaitSchema.safeParse({ wait_id: makeSubagentWait().id, kind: WAIT_KIND.subagent, summary: 'subagent wait on 1 native subagent', deadline: '2026-10-26T00:05:00.000Z' }).success).toBe(true);
    expect(openWaitSchema.safeParse({ wait_id: makeSubagentWait().id, kind: WAIT_KIND.subagent, summary: 'no deadline' }).success).toBe(false);
  });
});

describe('open plugin waits', () => {
  it('preserves unknown plugin data and custom via strings after restart', () => {
    const wait = makePluginWait({ payload: { nested: { value: 1 } }, result: { accepted: true } });
    expect(waitSchema.parse(wait)).toEqual(wait);
    expect(waitingOnSchema.parse({ kind: WAIT_KIND.plugin, pluginKind: wait.pluginKind, waitId: wait.id, summary: wait.summary }))
      .toEqual({ kind: WAIT_KIND.plugin, pluginKind: wait.pluginKind, waitId: wait.id, summary: wait.summary });
    expect(openWaitSchema.parse({ kind: WAIT_KIND.plugin, wait_id: wait.id, pluginKind: wait.pluginKind, summary: wait.summary }))
      .toEqual({ kind: WAIT_KIND.plugin, wait_id: wait.id, pluginKind: wait.pluginKind, summary: wait.summary });
    expect(waitSchema.safeParse(makeTimerWait({ via: wait.via as TimerWaitEntry['via'] })).success).toBe(false);
  });

  it.each([makeHumanWait, makePrWait, makeProcessWait])('keeps higher-priority built-in waits ahead of plugins', (makeWait) => {
    const higher = makeWait();
    const waitingOn = computeWaitingOn({ waits: [makePluginWait(), higher] });
    expect(waitingOn?.kind).toBe(higher.kind);
  });

  it('ranks plugins before timers and returns the selected summary and deadline', () => {
    const plugin = makePluginWait({ deadline: '2026-11-23T12:00:00Z' });
    expect(computeWaitingOn({ waits: [makeTimerWait(), plugin] })).toEqual({
      kind: WAIT_KIND.plugin, waitId: plugin.id, pluginKind: plugin.pluginKind, summary: plugin.summary, deadline: plugin.deadline,
    });
  });

  it('orders plugins by deadline then registration time, with no deadline last', () => {
    const noDeadline = makePluginWait({ registeredAt: '2026-11-23T09:00:00Z' });
    const early = makePluginWait({ deadline: '2026-11-23T12:00:00Z', registeredAt: '2026-11-23T10:00:00Z' });
    const tie = makePluginWait({ deadline: early.deadline, registeredAt: '2026-11-23T11:00:00Z' });
    const late = makePluginWait({ deadline: '2026-11-23T13:00:00Z' });
    expect(computeWaitingOn({ waits: [noDeadline, late, tie, early] })).toMatchObject({ waitId: early.id });
    expect(computeWaitingOn({ waits: [makePluginWait({ registeredAt: '2026-11-23T11:00:00Z' }), noDeadline] }))
      .toMatchObject({ waitId: noDeadline.id });
  });

  it('ignores resolved and delivered plugin waits when selecting the open wait', () => {
    expect(computeWaitingOn({ waits: [makePluginWait({ phase: WAIT_PHASE.resolved })] })).toBeUndefined();
    expect(computeWaitingOn({ waits: [makePluginWait({ phase: WAIT_PHASE.delivered })] })).toBeUndefined();
  });

  it.each([
    { pluginKind: '' }, { pluginKind: 'x'.repeat(65) }, { via: '' }, { via: 'x'.repeat(65) },
    { summary: 'x'.repeat(257) }, { deadline: 'tomorrow' }, { payload: [] }, { result: [] },
  ])('rejects malformed plugin fields %j', (over) => {
    expect(waitSchema.safeParse({ ...makePluginWait(), ...over }).success).toBe(false);
  });

  it('accepts custom request fields and deadline-less registration answers', () => {
    const request = { kind: 'example.check', remoteId: 42, payload: { nested: true } };
    expect(squawkWaitRequestSchema.parse(request)).toEqual(request);
    expect(squawkWaitAnswerSchema.safeParse({ ok: true, kind: request.kind, wait_id: CI_ID, open_waits: [] }).success).toBe(true);
  });

  it.each([WAIT_KIND.pr, WAIT_KIND.task, WAIT_KIND.request, WAIT_KIND.timer, WAIT_KIND.process])('still requires a deadline on built-in %s answers', (kind) => {
    const result = squawkWaitAnswerSchema.safeParse({ ok: true, kind, wait_id: CI_ID, open_waits: [] });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues).toEqual([
      { code: 'invalid_type', expected: 'string', path: ['deadline'], message: 'Invalid input: expected string, received undefined' },
    ]);
  });

  it.each([
    { kind: WAIT_KIND.pr, pr: 'bad' },
    { kind: WAIT_KIND.request, request_ids: [] },
    { kind: WAIT_KIND.timer, seconds: 0 }, { kind: WAIT_KIND.process, pid: -1 },
  ])('does not admit invalid built-in requests through the plugin arm: %j', (request) => {
    const result = squawkWaitRequestSchema.safeParse(request);
    const builtIn = builtInSquawkWaitRequestSchema.safeParse(request);
    expect(result.success).toBe(false);
    if (!result.success && !builtIn.success) {
      expect(result.error.issues).toEqual(builtIn.error.issues);
    }
    expect(squawkWaitRequestSchema.safeParse({ ...request, extra: 'plugin field' }).success).toBe(false);
  });

  it('does not admit reserved kind task through the plugin arm', () => {
    const result = squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.task, ids: [W1], extra: 'plugin field' });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0]?.path).toEqual(['kind']);
  });
});

describe('waitDisplaySchema', () => {
  const validTaskRow = {
    id: `${WORKER_WAIT_ID}:${CI_ID}`,
    waitId: WORKER_WAIT_ID,
    icon: WAIT_KIND.task,
    slot: 'worker-wait-status',
    kind: WAIT_KIND.task,
    label: 'Fix review for #5382',
    link: { kind: 'run' as const, runId: CI_ID, inActivity: true },
    at: TASK_DEADLINE,
  };

  const validExternalRow = {
    id: CI_ID,
    waitId: CI_ID,
    icon: WAIT_KIND.pr,
    slot: 'ci-wait-status',
    kind: WAIT_KIND.pr,
    label: 'PR merged',
    link: { kind: 'external' as const, label: 'owner/repo#474', url: 'https://github.com/owner/repo/pull/474' },
    at: TASK_REGISTERED_AT,
    tone: 'success' as const,
  };

  it('accepts valid run-linked, external-linked, owed, and settled rows', () => {
    const parsed = waitDisplaySchema.parse({
      open: [validTaskRow, { ...validExternalRow, owed: true, tone: undefined, at: undefined }],
      settled: [validExternalRow],
      error: 'GitHub rate limited',
    });
    expect(parsed.open).toHaveLength(2);
    expect(parsed.settled[0]?.tone).toBe('success');
  });

  it.each([
    { label: '' },
    { label: 'x'.repeat(241) },
    { detail: 'x'.repeat(241) },
    { icon: 'unknown' },
    { at: 'not-a-date' },
    { link: { kind: 'run', runId: 'not-a-uuid' } },
    { link: { kind: 'external', url: '' } },
    { extra: true },
  ])('rejects malformed wait display row %j', (over) => {
    expect(waitDisplayRowSchema.safeParse({ ...validTaskRow, ...over }).success).toBe(false);
  });

  it('accepts one to four actions on a row, each with a lowercase id and a label', () => {
    const actions = [{ id: 'stop-watching', label: 'Stop watching PR' }, { id: 'a1', label: 'Another' }];
    expect(waitDisplayRowSchema.parse({ ...validTaskRow, actions }).actions).toEqual(actions);
  });

  it.each([
    { actions: [] },
    { actions: [1, 2, 3, 4, 5].map(n => ({ id: `act-${n}`, label: `Action ${n}` })) },
    { actions: [{ id: 'Stop', label: 'Stop' }] },
    { actions: [{ id: '-stop', label: 'Stop' }] },
    { actions: [{ id: 'a'.repeat(65), label: 'Stop' }] },
    { actions: [{ id: 'stop', label: '' }] },
    { actions: [{ id: 'stop', label: 'x'.repeat(81) }] },
    { actions: [{ id: 'stop', label: 'Stop', url: 'https://example.com' }] },
    { actions: [{ id: 'stop', label: 'Stop' }, { id: 'stop', label: 'Stop again' }] },
  ])('rejects malformed row actions %j', (over) => {
    expect(waitDisplayRowSchema.safeParse({ ...validTaskRow, ...over }).success).toBe(false);
  });

  it('bounds an action on its own', () => {
    expect(waitDisplayActionSchema.safeParse({ id: 'x'.repeat(64), label: 'x'.repeat(80) }).success).toBe(true);
    expect(waitDisplayActionSchema.safeParse({ id: 'stop watching', label: 'Stop' }).success).toBe(false);
  });
});
