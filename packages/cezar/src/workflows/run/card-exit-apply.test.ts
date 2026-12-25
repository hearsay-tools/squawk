// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import '../../core-registries.testkit.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makeCardWait } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { CARD_EXITS, type CardExit, type CardExitId } from '../../runs/card-exits.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { RunStore } from '../../runs/store.ts';
import { applyBlockedClearToRun } from '../../server/card-auto-clear.ts';
import { detachBlockingCardFromBarrier, openCardBarrierWait, reconcileCardBarrier } from './card-barrier.ts';
import { applyCardExit } from './card-exit-apply.ts';
import type { WaitEngine } from './wait-engine.ts';

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CREATED = '2026-12-25T10:00:00.000Z';
const WAIT_ID = UUID(50);
const [LEAVING, STAYING] = [UUID(1), UUID(2)];
const DETACHING = (Object.keys(CARD_EXITS) as CardExitId[]).filter((id) => CARD_EXITS[id].barrier === 'detach');

/** The other card keeps the barrier open, so no exit here resolves or cancels it. */
const engine = {
  resolveWait: () => { throw new Error('the barrier must stay open'); },
  cancel: () => { throw new Error('the barrier must stay open'); },
} as unknown as WaitEngine;

function makeCard(id: string, phase: SupervisorCard['phase']): SupervisorCard {
  return {
    id, kind: 'manual', authority: 'supervisor', blocking: true, notify: 'while-open', phase, title: 'Card',
    payload: {}, waitId: WAIT_ID, createdAt: CREATED, updatedAt: CREATED, createdByRunId: UUID(90),
  };
}

describe('card exits on a live run (hearsay-tools/squawk#5859)', () => {
  let dir: string;
  let store: RunStore;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hsq-card-exit-'));
    store = RunStore.open(dir, { keepLive: true });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A waiting run with two blocking cards on one barrier. */
  function seedBarrier(phase: SupervisorCard['phase']): string {
    const { id } = store.createRun({ title: 'run', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(id, { cards: [makeCard(LEAVING, phase), makeCard(STAYING, 'open')] });
    store.commitWait(id, makeCardWait({ id: WAIT_ID, cardIds: [LEAVING, STAYING] }));
    setRunStatus(store, id, RUN_STATUS.waiting);
    return id;
  }

  function expectDetachedAfterRestart(runId: string): void {
    store.close();
    store = RunStore.open(dir, { keepLive: true });
    reconcileCardBarrier(store, engine, runId);
    const run = store.getRun(runId);
    expect(openCardBarrierWait(run)).toMatchObject({ id: WAIT_ID, cardIds: [STAYING] });
    expect(openCardBarrierWait(run)?.outcomes ?? []).toEqual([]);
    expect(run?.cards?.map(({ id, waitId }) => [id, waitId])).toEqual([[LEAVING, undefined], [STAYING, WAIT_ID]]);
  }

  it.each(DETACHING)('%s: a restart does not attach the card to the barrier again', (id) => {
    const runId = seedBarrier(CARD_EXITS[id].from[0]);
    const exit = { cardId: LEAVING, exit: id, ...('resolvedBy' in CARD_EXITS[id] ? {} : { resolvedBy: 'operator' }) } as CardExit;
    expect(applyCardExit(store, engine, runId, exit)?.card.phase).toBe(CARD_EXITS[id].to);
    expectDetachedAfterRestart(runId);
  });

  const liveManager = {
    deliverConversationInput: () => {},
    reconcileAutoClearedCards: (runId: string, ids: readonly string[]) => { for (const id of ids) detachBlockingCardFromBarrier(store, engine, runId, id); },
  };

  it.each([['cold', undefined], ['live', liveManager]] as const)('a %s sweep detaches the card for good too', (_name, manager) => {
    const runId = seedBarrier('open');
    const card = store.getRun(runId)!.cards![0]!;
    expect(applyBlockedClearToRun(store, runId, [{ runId, card, prKey: 'o/r#1', reason: 'closed' }], manager)).toBe(1);
    expectDetachedAfterRestart(runId);
  });

  it('writes the cards, then the event, then the caller\'s records, then the barrier effect', () => {
    const runId = seedBarrier('open');
    const order: string[] = [];
    const { updateRun, commitWait } = store;
    const { appendEvent } = store.eventLog;
    vi.spyOn(store, 'updateRun').mockImplementation((...args) => { order.push('cards'); return updateRun.apply(store, args); });
    vi.spyOn(store, 'commitWait').mockImplementation((...args) => { order.push('barrier'); return commitWait.apply(store, args); });
    vi.spyOn(store.eventLog, 'appendEvent').mockImplementation((...args) => { order.push(String(args[1].type)); return appendEvent.apply(store.eventLog, args); });
    applyCardExit(store, engine, runId, { cardId: LEAVING, exit: 'agent-clear' }, { beforeBarrier: () => { order.push('records'); } });
    expect(order).toEqual(['cards', 'card.cleared', 'records', 'barrier']);
  });

  it('leaves a card in another phase alone', () => {
    const runId = seedBarrier('submitting');
    expect(applyCardExit(store, engine, runId, { cardId: LEAVING, exit: 'agent-clear' })).toBeUndefined();
    expect(openCardBarrierWait(store.getRun(runId))?.cardIds).toEqual([LEAVING, STAYING]);
    expect(store.eventLog.readEvents(runId).filter(({ type }) => type.startsWith('card.'))).toEqual([]);
  });
});
