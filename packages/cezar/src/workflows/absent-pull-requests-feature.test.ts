import '../ci-wait/tools.testkit.ts';
import '../core-registries.testkit.ts';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { makePrWait, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { supervisorCardSchema, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { CardAutoClearCoordinator } from '../server/card-auto-clear.ts';
import { GENERATION, waitRegistryFixture } from './ci-wait-registration.testkit.ts';
import { CardController } from './run/card-controller.ts';
import { openWaitList } from './waits.ts';
import { RunMemory } from './run/run-memory.ts';
import { unsupervisedSettlement } from './run/unsupervised-settlement.testkit.ts';

it('refuses new PR waits but keeps saved waits cancellable without polling', async () => {
  const f = waitRegistryFixture();
  const saved = makePrWait({ generation: GENERATION });
  f.store.commitWait(f.run.id, saved);
  expect(openWaitList([saved])).toEqual([{ wait_id: saved.id, kind: saved.kind, deadline: saved.deadline, summary: 'pr wait' }]);
  f.engine.rearm(f.store.getRun(f.run.id)!);
  const result = await f.tools().registerWait({ kind: saved.kind, pr: saved.prUrl }, WAIT_VIA.squawk_wait, new AbortController().signal);
  expect(result.answer).toMatchObject({ ok: false, code: 'invalid_request' });
  expect(f.github.supervisor.resolve).not.toHaveBeenCalled();
  expect(f.github.supervisor.watch).not.toHaveBeenCalled();
  expect(f.registry.cancelWait(f.run.id, saved.id, GENERATION)).toEqual({ cancelled: true });
});

it('keeps saved cards clearable without looking up their pull requests', async () => {
  const { store, run, active } = waitRegistryFixture();
  const controller = new CardController({ store, disposed: () => false } as never, new RunMemory(), {
    active, questionSettlement: unsupervisedSettlement(store, new Map()), deliverConversationInput: vi.fn(), continueRun: vi.fn(),
  });
  const request = { action: 'set', kind: 'merge_pr', title: 'Merge' } as const;
  expect(await controller.handleAction(run.id, request, GENERATION)).toMatchObject({ ok: false, code: 'unknown_card_kind' });
  const phase: SupervisorCard['phase'] = 'open';
  const card = supervisorCardSchema.parse({
    id: randomUUID(), kind: request.kind, title: request.title, authority: 'operator', phase,
    blocking: false, notify: 'while-open', payload: {}, pr: { owner: 'o', repo: 'r', number: 42 },
    createdAt: run.createdAt, updatedAt: run.createdAt, createdByRunId: run.id,
  });
  store.updateRun(run.id, { cards: [card] });
  store.persistence.flush();
  const lookup = vi.fn(async () => []);
  const sweep = new CardAutoClearCoordinator({
    projects: async () => [{ id: 'p', root: '/' }], withStore: async (_, work) => work(store, () => true), lookup,
  });
  await sweep.tick();
  expect(lookup).not.toHaveBeenCalled();
  expect(await controller.handleAction(run.id, { action: 'clear', cardId: card.id }, GENERATION)).toMatchObject({ ok: true });
});
