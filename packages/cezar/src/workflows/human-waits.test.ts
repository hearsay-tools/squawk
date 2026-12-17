import '../built-in-run-slots.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { fireCapturedTimer } from './waits.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { squawkDoneAnswerSchema } from '@open-mercato/cezar-contract/wait-tools';
import { deriveAttention } from '@open-mercato/cezar-contract/attention';
import { toRunSummary } from '@open-mercato/cezar-contract/runs';
import type { AskQuestion, HumanWaitEntry } from '@open-mercato/cezar-contract';
import { questionMessage } from '../features/conversations/questions.ts';
import '../core/created-runners.testkit.ts';
import { HARNESS_ADAPTERS } from '../core/harness-parity-core.testkit.ts';
import { handoffInstructions } from '../handoff.ts';
import { PROSE_HUMAN_GATE } from '../runs/transcript-facts.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { eventCheckpoint, manager, parent, restart, root, store, until, delegatingParent, useWorkerWaitFixture, worker, work, toolGenerationOf, fixtureUpdateRun } from './worker-wait-core.testkit.ts';
import { MAX_AUTO_CONTINUES } from './run.ts';
import { QUICK_TASK_WORKFLOW } from './types.ts';
import { stateOf } from './run-states.ts';
import { toolCall } from './waits-parity.testkit.ts';

sealTestRunners(claudeRunner);

// hearsay-tools/cezarion#1234: the human kind of the wait list on the Claude wire. The rules are
// runner-neutral (BUILT_IN_RUNNER_IDS coverage is U7h and U9h in `waits-parity-asks-cells.testkit.ts`); the runner,
// store, tool handlers and scheduler stay real.

const card = (question: string) => [{ header: 'Choice', question, options: [{ label: 'Parser' }, { label: 'Runner' }] }];

function claudeWire() {
  process.env.HSQ_DRY_RUN = '0';
  process.env.HSQ_CLAUDE_BIN = HARNESS_ADAPTERS.claude!.mockBin;
}

/** A turn the mock holds until `release()`: registrations in it land mid-turn. */
async function heldTurn(options: { autonomous?: boolean } = {}) {
  claudeWire();
  const gate = join(root, 'release');
  process.env.HSQ_MOCK_RELEASE_FILE = gate;
  const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS.claude!.scenarios['hold-gated']!, runner: 'claude', ...options });
  await until(() => manager.isActive(run.id) && turnStarted(run.id));
  return { run, release: () => writeFileSync(gate, '') };
}

const tools = (id: string) => manager.squawkToolHandlers(id, toolGenerationOf(id));
const ask = (id: string, questions: AskQuestion[], context = '## Draft\n\nThe plan.') => tools(id).ask({ context, questions }, new AbortController().signal);
const turnStarted = (id: string) => store.eventLog.readEvents(id).some(event => event.type === 'turn.started');
const asks = (id: string) => store.eventLog.readEvents(id).filter(event => event.type === 'ask.requested');
const gates = (id: string) => store.eventLog.readEvents(id).filter(event => event.type === 'note' && event.code === PROSE_HUMAN_GATE);
const humanOpen = (id: string) => store.getRun(id)?.waits?.filter((wait): wait is HumanWaitEntry => wait.kind === 'human') ?? [];
const questionCards = (id: string) => store.getRun(id)?.cards?.filter(entry => entry.kind === 'question') ?? [];
// oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
const openQuestions = (id: string) => questionCards(id).filter(entry => entry.phase === 'open');
const settled = (id: string, waitId: string) => store.getRun(id)?.lastWaits?.find(wait => wait.id === waitId);
// A card sets `hasPendingHumanAsk`; the gate (no card) reads Needs you from the park alone.
const needsYou = (id: string) => store.getRun(id)?.status === 'waiting' && deriveAttention(store.getRun(id)!).rung === 'needs-you';

describe('human waits (hearsay-tools/cezarion#1234)', { timeout: 45_000 }, () => {
  useWorkerWaitFixture({ nudgeReply: 'card' });
  afterEach(() => vi.restoreAllMocks());

  // hearsay-tools/squawk#5226: `squawk_ask` opens its question card at once and no human wait. A
  // human message sent with `sendMessage` reaches the agent and never answers the card.
  it('a mid-turn human message reaches the agent and leaves the question card open', async () => {
    const { run, release } = await heldTurn();
    const registered = await ask(run.id, card('Which module?'));
    if (!registered.ok) throw Error('registration refused');
    expect(humanOpen(run.id)).toEqual([]);
    expect(openQuestions(run.id)).toMatchObject([{ id: registered.card_id, payload: { questions: card('Which module?') } }]);
    expect(manager.sendMessage(run.id, [{ type: 'text', text: 'Start with the parser.' }])).toBe(true);
    expect(openQuestions(run.id).map(question => question.id)).toEqual([registered.card_id]);
    release();
    // The held turn ends, then the message runs as its own turn and the run parks on the card again.
    await until(() => stateOf(store.getRun(run.id)!) === 'waiting:card' && store.eventLog.readEvents(run.id).filter(event => event.type === 'turn-end').length >= 2);
    expect(asks(run.id)).toMatchObject([{ cardId: registered.card_id, questions: card('Which module?') }]);
    expect(openQuestions(run.id).map(question => question.id)).toEqual([registered.card_id]);
    expect(gates(run.id)).toEqual([]);
  });

  // hearsay-tools/squawk#5226: a second, different ask opens its own card beside the first, shown
  // or not; an exact repeat returns the open card's ids.
  it('a second, different squawk_ask opens a second card and keeps the first; an exact repeat returns the same ids', async () => {
    const { run, release } = await heldTurn();
    const first = await ask(run.id, card('Which module?'), 'First draft');
    const second = await ask(run.id, card('Which runner?'), 'Second draft');
    if (!first.ok || !second.ok) throw Error('registration refused');
    expect(second.card_id).not.toBe(first.card_id);
    expect(second.wait_id).toBe(first.wait_id);
    // hearsay-tools/cezarion#1458: each card brings its own context.
    expect(openQuestions(run.id)).toMatchObject([
      { id: first.card_id, context: 'First draft', payload: { questions: card('Which module?') } },
      { id: second.card_id, context: 'Second draft', payload: { questions: card('Which runner?') } },
    ]);
    const repeat = await ask(run.id, card('Which runner?'), 'Second draft');
    expect(repeat).toMatchObject({ ok: true, wait_id: first.wait_id, card_id: second.card_id });
    release();
    await until(() => needsYou(run.id));
    expect(asks(run.id)).toMatchObject([
      { cardId: first.card_id, context: 'First draft', questions: card('Which module?') },
      { cardId: second.card_id, context: 'Second draft', questions: card('Which runner?') },
    ]);
    // An earlier turn's questions still pending: a new ask opens a third card beside them.
    const third = await ask(run.id, card('Which library?'));
    if (!third.ok) throw Error('registration refused');
    expect(openQuestions(run.id).map(question => question.id)).toEqual([first.card_id, second.card_id, third.card_id]);
    expect(asks(run.id)).toHaveLength(3);
    expect(humanOpen(run.id)).toEqual([]);
  });

  // hearsay-tools/squawk#5226 (spec R2): a shown question is a card the agent may clear.
  it('the agent withdraws a shown squawk_ask question with squawk_cancel_wait by card id', async () => {
    const { run, release } = await heldTurn();
    // Not yet shown (the same turn): the agent may withdraw it.
    const withdrawn = await ask(run.id, card('Which module?'));
    if (!withdrawn.ok) throw Error('registration refused');
    expect(await tools(run.id).cancelWait({ wait_id: withdrawn.card_id }, new AbortController().signal)).toMatchObject({ cancelled: true });
    const kept = await ask(run.id, card('Which runner?'));
    if (!kept.ok) throw Error('registration refused');
    release();
    await until(() => needsYou(run.id));
    expect(openQuestions(run.id).map(question => question.id)).toEqual([kept.card_id]);
    const cancelled = await tools(run.id).cancelWait({ wait_id: kept.card_id }, new AbortController().signal);
    expect(cancelled).toMatchObject({ cancelled: true });
    expect(questionCards(run.id)).toMatchObject([
      { id: withdrawn.card_id, phase: 'cleared', resolvedBy: 'agent' },
      { id: kept.card_id, phase: 'cleared', resolvedBy: 'agent' },
    ]);
    expect(openQuestions(run.id)).toEqual([]);
    expect(humanOpen(run.id)).toEqual([]);
  });

  // hearsay-tools/cezarion#1234: a question without options reaches the user as an open question.
  it('an open question is shown as a card question without options', async () => {
    const { run, release } = await heldTurn();
    const open = [{ header: 'Name', question: 'What should the command be called?' }];
    expect(await ask(run.id, [...card('Which module?'), ...open])).toMatchObject({ ok: true });
    release();
    await until(() => needsYou(run.id));
    expect(asks(run.id)).toMatchObject([{ questions: [...card('Which module?'), ...open] }]);
    expect((asks(run.id)[0]!.questions as AskQuestion[])[1]).not.toHaveProperty('options');
  });

  it('an autonomous run refuses squawk_ask with autonomous_run until the budget is spent', async () => {
    const { run } = await heldTurn({ autonomous: true });
    const refused = await ask(run.id, card('Which module?'));
    expect(refused).toEqual({ ok: false, code: 'autonomous_run', open_waits: [],
      message: 'This is an autonomous run: do not wait for the user. Make a reasonable assumption and continue; the user can steer you at any time.' });
    expect(humanOpen(run.id)).toEqual([]);
    store.updateRun(run.id, { automaticWakes: MAX_AUTO_CONTINUES });
    expect(await ask(run.id, card('Which module?'))).toMatchObject({ ok: true });
    // hearsay-tools/squawk#5226: the ask opens a question card, not a human wait.
    expect(openQuestions(run.id)).toHaveLength(1);
    expect(humanOpen(run.id)).toEqual([]);
  });

  // The handlers return their refusals, so the MCP server and the `/api/v1/tools/ask` route carry
  // the code and its message to the agent unchanged; only a thrown non-wait error reads `unavailable`.
  it('a refusal reaches the agent through the wire with its own code and message', async () => {
    claudeWire();
    const answers = join(root, 'answers');
    process.env.HSQ_MOCK_CI_RESULT = answers;
    const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: toolCall('squawk_ask', { context: 'c', questions: card('Which module?') }), runner: 'claude', autonomous: true });
    await until(() => existsSync(answers));
    const answer = JSON.parse(JSON.parse(readFileSync(answers, 'utf8')).response.content[0].text.split('\n')[0]);
    expect(answer).toMatchObject({ ok: false, code: 'autonomous_run',
      message: 'This is an autonomous run: do not wait for the user. Make a reasonable assumption and continue; the user can steer you at any time.' });
    expect(humanOpen(run.id)).toEqual([]);
  });

  it('a worker\'s question routes to the parent and the parent reply settles the wait', async () => {
    claudeWire();
    const { p, service, callerFor, close } = await delegatingParent({ permissions: ['spawn', 'wait', 'steer'] });
    await until(() => store.getRun(p.id)?.status === 'waiting');
    const gate = join(root, 'release');
    process.env.HSQ_MOCK_RELEASE_FILE = gate;
    const w = await worker(p.id, HARNESS_ADAPTERS.claude!.scenarios['hold-gated']!);
    manager.enqueueOwnedRun(w.id);
    await until(() => manager.isActive(w.id) && turnStarted(w.id));
    const registered = await ask(w.id, card('Which module?'));
    if (!registered.ok) throw Error('registration refused');
    writeFileSync(gate, '');
    await until(() => store.eventLog.readEvents(w.id).some(event => event.type === 'supervisor-question-notified') && store.getRun(w.id)?.status === 'waiting');
    const routed = store.eventLog.readEvents(w.id).find(event => event.type === 'supervisor-question-notified')!;
    expect(routed).toMatchObject({ askSeq: asks(w.id)[0]!.seq, supervisorRunId: p.id });
    // hearsay-tools/cezarion#1458, hearsay-tools/squawk#4779: the supervisor reads the worker's context in its lifecycle notice.
    const notice = store.getRun(p.id)!.agentInputs!.find(input => input.id === routed.noticeId)!;
    expect(notice.text).toContain('Context:\n## Draft\n\nThe plan.\n\n1. [Choice] Which module?');
    try {
      const caller = callerFor(p.id);
      await service.answer(caller, { workerId: w.id }, { askSeq: asks(w.id)[0]!.seq, text: 'Choice: Parser' });
      await until(() => settled(w.id, registered.wait_id)?.phase === 'delivered');
      expect(store.eventLog.readEvents(w.id).filter(event => event.type === 'human-input-delivered')).toMatchObject([{ askSeq: asks(w.id)[0]!.seq, source: 'parent' }]);
    } finally { close(); }
  });

  // hearsay-tools/squawk#5226: a mid-turn squawk_ask has no unsurfaced wait any more; its card and
  // barrier are open at once and survive the restart.
  it('recovery keeps a mid-turn question card open and the run needs you', async () => {
    const { run } = await heldTurn();
    const registered = await ask(run.id, card('Which module?'), '## Findings\n\n- one');
    if (!registered.ok) throw Error('registration refused');
    // The process dies mid-turn, after the registration and before its turn end.
    const events = eventCheckpoint();
    const disk = readPersistedRuns(join(root, '.ai/squawk'));
    await restart(false, disk, events);
    await until(() => needsYou(run.id));
    // hearsay-tools/cezarion#1458: the context survives the restart, read from the card.
    expect(asks(run.id)).toMatchObject([{ cardId: registered.card_id, context: '## Findings\n\n- one', questions: card('Which module?') }]);
    expect(openQuestions(run.id)).toMatchObject([{ id: registered.card_id, context: '## Findings\n\n- one', payload: { askSeq: asks(run.id)[0]!.seq } }]);
    expect(humanOpen(run.id)).toEqual([]);
    expect(stateOf(store.getRun(run.id)!)).toBe('waiting:card');
    expect(toRunSummary(store.getRun(run.id)!).waitingOn).toEqual({ kind: WAIT_KIND.card, count: 1 });
    expect(manager.isActive(run.id)).toBe(false);
  });

  it('a timer cancelled at the budget with nothing else open opens a budget human wait', async () => {
    claudeWire();
    const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: toolCall('squawk_wait', { kind: WAIT_KIND.timer, seconds: 60, note: 'recheck' }), runner: 'claude' });
    await until(() => store.getRun(run.id)?.status === 'waiting' && store.getRun(run.id)?.waits?.some(wait => wait.kind === 'timer') === true);
    const timer = store.getRun(run.id)!.waits!.find(wait => wait.kind === 'timer')!;
    store.updateRun(run.id, { automaticWakes: MAX_AUTO_CONTINUES });
    fireCapturedTimer(timer.id);
    await until(() => needsYou(run.id));
    expect(settled(run.id, timer.id)?.phase).toBe('cancelled');
    const [budget, ...more] = humanOpen(run.id);
    expect(more).toEqual([]);
    expect(budget).toMatchObject({ via: WAIT_VIA.budget, source: WAIT_SOURCE.cezar, phase: WAIT_PHASE.open });
    // Squawk's own wait is shown as its note and raises no human gate (hearsay-tools/cezarion#1234).
    expect(store.eventLog.readEvents(run.id).find(event => event.seq === budget!.askSeq))
      .toMatchObject({ type: 'note', message: `automatic-wake budget spent (${MAX_AUTO_CONTINUES}); waiting for you` });
    expect(gates(run.id)).toEqual([]);
    expect(toRunSummary(store.getRun(run.id)!).waitingOn).toEqual({ kind: WAIT_KIND.human, shown: true });
  });
});

// hearsay-tools/cezarion#1234, hearsay-tools/cezarion#2397: every session is taught the tools,
// and a monitoring wake speaks them.
describe('the lifecycle prompt teaches the Squawk tools', { timeout: 45_000 }, () => {
  useWorkerWaitFixture({ nudgeReply: 'card' });
  afterEach(() => vi.restoreAllMocks());

  /** The `--append-system-prompt` of every Claude process the mock started, oldest first. */
  const prompts = () => existsSync(join(root, 'args')) ? readFileSync(join(root, 'args'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as string[]).filter(argv => argv.includes('--append-system-prompt'))
    .map(argv => argv[argv.indexOf('--append-system-prompt') + 1]!) : [];
  function wire() {
    claudeWire();
    process.env.HSQ_MOCK_ARGS_FILE = join(root, 'args');
  }
  const opened = async () => {
    const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS.claude!.scenarios.baseline!, runner: 'claude' });
    await until(() => store.getRun(run.id)?.status === 'waiting');
    return run;
  };

  it('a timer wake speaks the tools', async () => {
    wire();
    const run = await opened();
    expect(manager.sendMessage(run.id, [{ type: 'text', text: toolCall('squawk_wait', { kind: WAIT_KIND.timer, seconds: 120, note: 'recheck' }) }])).toBe(true);
    await until(() => store.getRun(run.id)?.status === 'waiting' && store.getRun(run.id)?.waits?.some(wait => wait.kind === 'timer') === true);
    const timer = store.getRun(run.id)!.waits!.find(wait => wait.kind === 'timer')!;
    fireCapturedTimer(timer.id);
    await until(() => store.getRun(run.id)?.agentInputs?.some(input => input.id === timer.id) === true);
    expect(store.getRun(run.id)!.agentInputs!.find(input => input.id === timer.id)!.text)
      .toBe(`Timer ${timer.id} fired: recheck. Continue toward the task goal; register another wait if you are still waiting.`);
  });

  it('a session is taught the tools when it opens and when it continues', async () => {
    wire();
    const run = await opened();
    expect(work.liveSessions.size).toBe(1);
    [...work.liveSessions][0]!.end();
    // The run waits on the card the mock answered the no-wait nudge with; Continue answers it.
    await until(() => !manager.isActive(run.id) && store.getRun(run.id)?.status === 'waiting');
    expect(manager.continueRun(run.id, { text: 'carry on' }).ok).toBe(true);
    await until(() => prompts().length === 2 && store.getRun(run.id)?.status === 'waiting');
    const [opening, resumed] = prompts();
    expect(opening).toContain(handoffInstructions({ handoffInjected: true, nativeSubagents: true }));
    expect(resumed).toContain(handoffInstructions({ handoffInjected: false, nativeSubagents: true }));
  });
});

// hearsay-tools/cezarion#1234: a refusal that lists every blocking worker still fits the contract's
// message bound at worker capacity, so the controller never turns it into `unavailable`.
describe('squawk_done refusals at worker capacity', { timeout: 45_000 }, () => {
  useWorkerWaitFixture({ nudgeReply: 'card' });
  afterEach(() => vi.restoreAllMocks());

  const done = (id: string) => tools(id).finishTurn({}, new AbortController().signal);

  it('every refusal naming 32 workers parses as a SquawkDoneAnswer', async () => {
    claudeWire();
    // A parent parked on a timer, not on a question of its own: the worker checks decide.
    const p = await parent(toolCall('squawk_wait', { kind: WAIT_KIND.timer, seconds: 600, note: 'recheck' }), 'claude');
    await until(() => store.getRun(p.id)?.status === 'waiting');
    const workers = [];
    const messages = [];
    for (let index = 0; index < 32; index++) {
      const w = await worker(p.id);
      workers.push(w);
      const requested = store.eventLog.appendEvent(w.id, { type: 'ask.requested', requestId: randomUUID(), context: 'A worker decision.', questions: card('Which module?') });
      const message = questionMessage({ workerRunId: w.id, parentRunId: p.id, askSeq: requested.seq,
        request: { context: 'A worker decision.', questions: card('Which module?') }, now: new Date().toISOString() });
      messages.push(message);
      store.eventLog.appendEvent(w.id, { type: 'worker-question-routed', askSeq: requested.seq, messageId: message.id, parentRunId: p.id });
    }
    store.commitConversation(p.id, { messages, outcomes: [] });
    const questions = await done(p.id);
    expect(squawkDoneAnswerSchema.safeParse(questions).success).toBe(true);
    expect(questions).toMatchObject({ ok: false, code: 'worker_questions' });
    expect(questions.ok === false && questions.workers).toHaveLength(32);
    // Each routed question now has a durable answer. The same live workers still block completion.
    store.commitConversation(p.id, { messages, outcomes: messages.map(message => ({ requestId: message.id,
      status: 'replied', observedAt: new Date().toISOString(), replyId: randomUUID() })) });
    const outstanding = await done(p.id);
    expect(squawkDoneAnswerSchema.safeParse(outstanding).success).toBe(true);
    expect(outstanding).toMatchObject({ ok: false, code: 'workers_outstanding' });
    expect(outstanding.ok === false && outstanding.workers).toHaveLength(32);
    for (const w of workers) fixtureUpdateRun(w.id, { status: RUN_STATUS.done });
    const uncollected = await done(p.id);
    expect(squawkDoneAnswerSchema.safeParse(uncollected).success).toBe(true);
    expect(uncollected).toMatchObject({ ok: false, code: 'workers_uncollected' });
    expect(uncollected.ok === false && uncollected.workers).toHaveLength(32);
  });
});
