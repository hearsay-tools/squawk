// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import '../../core-registries.testkit.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CARD_OPEN_LIMIT, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import type { CardAttachment } from '@open-mercato/cezar-contract/card-attachments';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { cardKind, cardKindsSealed, registerCardKind, type CardKindDefinition, type CardStartTaskInput, type CardStartTaskResult } from '../../core/card-kind-registry.ts';
import { OPERATOR_ACTOR } from '../../core/task-actor-policy.ts';
import { startTaskCardKind } from '../../server/start-task-card.ts';
import { INBOX_LIMIT } from '../../core/uuid-from.ts';
import { Home } from '../../home/home.ts';
import { isLiveRecord } from '../../runs/run-row.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { RunStore, type RunRecord } from '../../runs/store.ts';
import { artifactDirectory, publishArtifact } from '../../task-files/artifact-kind.ts';
import { createActiveRun, type ActiveRun } from '../active-run.ts';
import {
  CardActionError,
  CardController,
  cardOutcomeNoticeId,
  supervisorCardNoticeId,
} from './card-controller.ts';
import { formatCardBarrierResultText, openCardBarrierWait } from './card-barrier.ts';
import { clearBlockingCardsOnStop } from './card-exit-apply.ts';
import { MaintenanceClaims } from './maintenance-claims.ts';
import { RunMemory } from './run-memory.ts';
import { TrackedWork } from './tracked-work.ts';
import { WaitEngine } from './wait-engine.ts';
import { submitAsShown } from './submit-card.testkit.ts';
import { unsupervisedSettlement } from './unsupervised-settlement.testkit.ts';

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CARD_OPEN: SupervisorCard['phase'] = 'open';
const CARD_SUBMITTED: SupervisorCard['phase'] = 'submitted';

describe('CardController, registry, and durability', () => {
  let dir: string;
  let store: RunStore;
  let memory: RunMemory;
  let active: Map<string, ActiveRun>;
  let deliverMock: ReturnType<typeof vi.fn<(runId: string) => void>>;
  let continueMock: ReturnType<typeof vi.fn<(runId: string, opts: { text?: string }, defer: boolean) => { ok: boolean; error?: string }>>;
  let queueWaitWakeMock: ReturnType<typeof vi.fn<(runId: string) => void>>;
  let createTaskMock: ReturnType<typeof vi.fn<(input: CardStartTaskInput) => Promise<CardStartTaskResult>>>;
  let waitEngine: WaitEngine;
  let controller: CardController;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hsq-cards-'));
    store = RunStore.open(dir, { keepLive: true });
    memory = new RunMemory();
    active = new Map();
    deliverMock = vi.fn();
    continueMock = vi.fn(() => ({ ok: true }));
    queueWaitWakeMock = vi.fn();
    createTaskMock = vi.fn(async (input: CardStartTaskInput): Promise<CardStartTaskResult> => {
      const existing = store.queries.findRunByClientRequestId(input.clientRequestId);
      if (existing) {
        return { taskId: existing.id, title: existing.title, workflow: existing.workflow, created: false };
      }
      const created = store.createRun({
        title: input.title ?? input.task.slice(0, 60),
        workflow: input.workflow ?? 'quick-task',
        task: input.task,
        runner: input.runner,
        model: input.model,
        effort: input.effort,
        worktree: input.worktree === false ? false : undefined,
        autonomous: input.autonomous,
        clientRequestId: input.clientRequestId,
        proposedByRunId: input.proposedByRunId,
        steps: [],
      });
      return { taskId: created.id, title: created.title, workflow: created.workflow, created: true };
    });
    const ctx = {
      home: Home.sandbox(dir),
      createRunner: () => { throw new Error('unused'); },
      store,
      repoRoot: dir,
      dataDir: dir,
      semaphore: {} as never,
      disposed: () => false,
      work: new TrackedWork(),
    };
    waitEngine = new WaitEngine(ctx, { logins: () => undefined,
      active: (id) => active.get(id),
      isActive: (id) => active.has(id),
      canProceedWithRun: (_id, run): run is RunRecord => Boolean(run),
      ciSupervisor: () => ({
        resolve: async () => { throw new Error('unused'); },
        watch: async () => { throw new Error('unused'); },
        close: () => {},
      }),
      reconcileWorkerWaits: () => {},
      noticeParkedWorkers: () => {},
      subagentSessionLive: () => false,
      interruptSubagentWait: () => {},
      countAutomaticWakes: () => 0,
      wakeCapReached: () => {},
      queueWaitWake: queueWaitWakeMock,
      retryWaitAdmission: () => {},
      isParked: () => false,
      parkOnWaits: () => false,
      abortRegistrations: () => {},
      forgetWakes: () => {},
    }, 40);
    controller = new CardController(
      ctx,
      memory,
      {
        active,
        waitEngine,
        createTask: createTaskMock,
        questionSettlement: unsupervisedSettlement(store, active, waitEngine),
        deliverConversationInput: deliverMock,
        continueRun: continueMock,
      },
    );
    store.lifecycle.subscribe({
      'run.updated': ({ run }) => {
        controller.onRunUpdated(run);
        memory.releaseIfEnded(run.id, () => store.getRun(run.id), () => active.has(run.id));
      },
    });
  });

  afterEach(() => {
    waitEngine.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function activateRun(run: RunRecord, gen = 'gen-1'): string {
    setRunStatus(store, run.id, RUN_STATUS.running);
    const state = createActiveRun({ cwd: dir, pendingHumanAsk: false, autonomous: false });
    state.liveSession.attachSession({ open: true } as never);
    state.liveSession.beginCiGeneration(gen);
    active.set(run.id, state);
    return gen;
  }

  function expectSubmittedDelivery(runId: string, id: string, pending: SupervisorCard['deliveryPending']): void {
    const card = store.getRun(runId)?.cards?.find((c) => c.id === id);
    expect(card).toMatchObject({ id, phase: CARD_SUBMITTED });
    expect(card!.deliveryPending).toBe(pending);
  }

  it('registers manual kind on sealed registry and supports plugin registration', async () => {
    expect(cardKindsSealed()).toBe(true);
    const manual = cardKind('manual');
    expect(manual).toMatchObject({ kind: 'manual', authority: 'supervisor', defaultBlocking: false, defaultNotify: 'while-open' });
    const manualUi = manual!.describeUi({ url: 'https://example.com/pr/1' }, {} as never);
    expect(manualUi.fields).toHaveLength(1);
    expect(manualUi.view).toEqual({ id: 'checklist' });

    vi.resetModules();
    const { runPluginSetup } = await import('../../plugin/api.ts');
    const reg = await import('../../core/card-kind-registry.ts');
    const custom: CardKindDefinition = {
      kind: 'plugin_check', authority: 'operator', defaultBlocking: false, defaultNotify: 'never',
      inputSchema: z.object({}).strict(), submitSchema: z.object({}).strict(),
      describeUi: () => ({ fields: [] }), execute: async () => ({ outcomeSummary: 'ok' }),
    };
    const res = await runPluginSetup((api) => { api.registerCardKind(custom); });
    expect(res.cardKinds).toEqual(['plugin_check']);
    reg.sealCardKinds();
    expect(reg.cardKind('plugin_check')?.authority).toBe('operator');
    expect(() => reg.registerCardKind({ ...custom, kind: 'late_check' })).toThrow(/sealed/);
    expect(reg.cardKind('late_check')).toBeUndefined();
  });

  it('handles squawk_action set/clear, 5-card cap, key dedup, policy validation, and clear', async () => {
    const run = store.createRun({ title: 'root', workflow: 'quick-task', task: 't', steps: [] });
    const gen = activateRun(run);

    expect(await controller.handleAction(run.id, { action: 'set', kind: 'manual', title: 'Bad 1', blocking: true, notify: 'never' }, gen)).toMatchObject({ ok: false, code: 'invalid_card_policy' });
    expect(await controller.handleAction(run.id, { action: 'set', kind: 'manual', title: 'Bad 2', blocking: true, notify: 'always' }, gen)).toMatchObject({ ok: false, code: 'invalid_card_policy' });

    const blocking = await controller.handleAction(run.id, { action: 'set', kind: 'manual', key: 'blk', title: 'Blocking gate', blocking: true, notify: 'while-open' }, gen);
    expect(blocking).toMatchObject({ ok: true, card: { blocking: true, waitId: expect.any(String) } });
    expect(openCardBarrierWait(store.getRun(run.id))?.cardIds).toEqual([blocking.ok ? blocking.card.id : '']);
    expect(await controller.handleAction(run.id, { action: 'clear', key: 'blk' }, gen)).toMatchObject({ ok: true, action: 'clear' });
    expect(openCardBarrierWait(store.getRun(run.id))).toBeUndefined();

    const created = await controller.handleAction(run.id, { action: 'set', kind: 'manual', key: 'k1', title: 'First' }, gen);
    expect(created.ok).toBe(true);
    const updated = await controller.handleAction(run.id, { action: 'set', kind: 'manual', key: 'k1', title: 'Updated' }, gen);
    expect(updated).toMatchObject({ ok: true, updated: true });
    const openAfterUpdate = (store.getRun(run.id)?.cards ?? []).filter((c) => c.phase === CARD_OPEN);
    expect(openAfterUpdate).toHaveLength(1);
    expect(openAfterUpdate[0]?.title).toBe('Updated');

    for (let i = 2; i <= CARD_OPEN_LIMIT; i++) {
      expect((await controller.handleAction(run.id, { action: 'set', kind: 'manual', title: `Item ${i}` }, gen)).ok).toBe(true);
    }
    expect(await controller.handleAction(run.id, { action: 'set', kind: 'manual', title: 'Item 6' }, gen)).toMatchObject({ ok: false, code: 'cards_full' });

    const cleared = await controller.handleAction(run.id, { action: 'clear', key: 'k1' }, gen);
    expect(cleared).toMatchObject({ ok: true, action: 'clear' });
    expect(store.getRun(run.id)?.cards?.find((c) => c.key === 'k1')).toMatchObject({ phase: 'cleared', resolvedBy: 'agent' });
  });

  async function publish(run: RunRecord, name: string) {
    const source = join(dir, name);
    writeFileSync(source, 'content');
    const { id } = await publishArtifact(artifactDirectory(store.claims.sourceDataDir(run.id), run.id), run.id, source);
    return { runId: run.id, artifactId: id };
  }

  it('attaches an artifact of the task or of its worker, and refuses any other one with attachment_not_found', async () => {
    const run = store.createRun({ title: 'root', workflow: 'quick-task', task: 't', steps: [] });
    const worker = store.createRun({ title: 'worker', workflow: 'quick-task', task: 't', steps: [] });
    store.updateRun(worker.id, { supervisorRunId: run.id, delegation: { role: 'worker', parentRunId: run.id, permissions: [], workspace: { ownerRunId: worker.id, resourceId: UUID(7), kind: 'owned-isolated', path: dir, branch: 'b', baselineSha: 'a'.repeat(40) } } });
    const other = store.createRun({ title: 'other', workflow: 'quick-task', task: 't', steps: [] });
    const gen = activateRun(run);
    const set = (attachments: CardAttachment[]) => controller.handleAction(run.id, { action: 'set', kind: 'manual', key: 'k', title: 'Check', attachments }, gen);

    const report = await publish(worker, 'report.html');
    const attachments: CardAttachment[] = [
      { type: 'image', artifact: await publish(run, 'own.png'), alt: 'Before' },
      { type: 'artifact', artifact: report, label: 'Worker report' },
    ];
    expect(await set(attachments)).toMatchObject({ ok: true });
    expect(store.getRun(run.id)?.cards?.[0]?.attachments).toEqual(attachments);

    const note: CardAttachment = { type: 'markdown', text: 'Note' };
    for (const artifact of [await publish(other, 'other.png'), { runId: run.id, artifactId: UUID(99) }]) {
      const refused = await set([note, { type: 'artifact', artifact, label: 'Missing' }]);
      expect(refused).toMatchObject({ ok: false, code: 'attachment_not_found', message: expect.stringContaining('`attachments.1.artifact`') });
    }
    expect(await set([{ type: 'image', artifact: report, alt: 'Page' }]))
      .toMatchObject({ ok: false, code: 'invalid_request', message: expect.stringContaining('`attachments.0.artifact`') });
    // A refused update leaves the open card as it was.
    expect(store.getRun(run.id)?.cards).toHaveLength(1);
    expect(store.getRun(run.id)?.cards?.[0]?.attachments).toEqual(attachments);
  });

  it('replaces the attachments of a keyed card on each set, and clears them when a set has none', async () => {
    const run = store.createRun({ title: 'root', workflow: 'quick-task', task: 't', steps: [] });
    const gen = activateRun(run);
    const set = (attachments?: CardAttachment[]) => controller.handleAction(run.id, { action: 'set', kind: 'manual', key: 'k', title: 'Check', ...(attachments ? { attachments } : {}) }, gen);
    await set([{ type: 'markdown', text: 'First' }]);
    await set([{ type: 'markdown', text: 'Second' }]);
    expect(store.getRun(run.id)?.cards?.[0]?.attachments).toEqual([{ type: 'markdown', text: 'Second' }]);
    expect(await set()).toMatchObject({ ok: true, updated: true });
    expect(store.getRun(run.id)?.cards?.[0]).not.toHaveProperty('attachments');
  });

  it('routes deterministic worker-to-parent lifecycle notice, replays on recovery, and retries worker continuation when parent resumes', async () => {
    const parent = store.createRun({ title: 'parent', workflow: 'quick-task', task: 'p', steps: [] });
    setRunStatus(store, parent.id, RUN_STATUS.running);
    const existingInput = { id: UUID(600), source: 'lifecycle' as const, parentRunId: parent.id, text: 'keep me', createdAt: '2026-12-06T10:00:00.000Z' };
    store.commitAgentInputs(parent.id, [existingInput]);
    const worker = store.createRun({ title: 'worker', workflow: 'quick-task', task: 'w', steps: [] });
    store.updateRun(worker.id, { supervisorRunId: parent.id, delegation: { role: 'worker', parentRunId: parent.id, permissions: [], workspace: { ownerRunId: worker.id, resourceId: UUID(7), kind: 'owned-isolated', path: dir, branch: 'b', baselineSha: 'a'.repeat(40) } } });
    const gen = activateRun(worker);

    const ans = await controller.handleAction(worker.id, { action: 'set', kind: 'manual', title: 'Merge check' }, gen);
    expect(ans.ok).toBe(true);
    const cardId = ans.ok ? ans.card.id : '';
    const noticeId = supervisorCardNoticeId(worker.id, cardId);
    expect(store.getRun(parent.id)?.agentInputs?.map((i) => i.id)).toEqual([existingInput.id, noticeId]);
    expect(deliverMock).toHaveBeenCalledWith(parent.id);

    // Settled parent gets no notice; restarting with an open worker card replays its missing notice once parent is live
    setRunStatus(store, parent.id, RUN_STATUS.done);
    const ans2 = await controller.handleAction(worker.id, { action: 'set', kind: 'manual', title: 'Second' }, gen);
    expect(ans2.ok).toBe(true);
    const secondId = ans2.ok ? ans2.card.id : '';
    expect(store.getRun(parent.id)?.agentInputs).toHaveLength(2);
    setRunStatus(store, parent.id, RUN_STATUS.running);
    await controller.reconcileAll();
    expect(store.getRun(parent.id)?.agentInputs?.map((i) => i.id)).toContain(supervisorCardNoticeId(worker.id, secondId));

    // Settled worker notify:always refused while parent is done retries when parent resumes
    const setAlwaysCard = (id: string, cid: string, title: string) => store.updateRun(id, { cards: [{ id: cid, kind: 'manual', authority: 'supervisor', blocking: false, notify: 'always', phase: CARD_OPEN, title, payload: {}, createdAt: '2026-12-06T10:00:00.000Z', updatedAt: '2026-12-06T10:00:00.000Z', createdByRunId: id }] });
    active.delete(worker.id);
    setRunStatus(store, worker.id, RUN_STATUS.done);
    setRunStatus(store, parent.id, RUN_STATUS.done);
    setAlwaysCard(worker.id, UUID(620), 'Wake worker');
    continueMock.mockImplementation(() => store.getRun(parent.id)?.status === 'running' ? { ok: true } : { ok: false, error: `Parent task ${parent.id} is done; continue the parent before its worker.` });
    await submitAsShown(controller, store, worker.id, UUID(620), {}, OPERATOR_ACTOR);
    expectSubmittedDelivery(worker.id, UUID(620), 'continue');
    setRunStatus(store, parent.id, RUN_STATUS.running);
    await new Promise<void>((r) => queueMicrotask(r));
    expectSubmittedDelivery(worker.id, UUID(620), undefined);

    // Nested worker child C (parentRunId=R, supervisorRunId=W) retries when only W resumes or W releases maintenance
    const child = store.createRun({ title: 'child', workflow: 'quick-task', task: 'c', steps: [] });
    store.updateRun(child.id, { supervisorRunId: worker.id, delegation: { role: 'worker', parentRunId: parent.id, supervisorRunId: worker.id, permissions: [], workspace: { ownerRunId: worker.id, resourceId: UUID(7), kind: 'shared', path: dir, hostRunId: worker.id, baselineSha: 'a'.repeat(40) } } });
    setRunStatus(store, child.id, RUN_STATUS.done);
    setAlwaysCard(child.id, UUID(621), 'Wake child');
    continueMock.mockImplementation(() => store.getRun(worker.id)?.status === 'running' ? { ok: true } : { ok: false, error: `Parent task ${worker.id} is done; continue the parent before its worker.` });
    await submitAsShown(controller, store, child.id, UUID(621), {}, OPERATOR_ACTOR);
    expectSubmittedDelivery(child.id, UUID(621), 'continue');
    setRunStatus(store, worker.id, RUN_STATUS.running);
    await new Promise<void>((r) => queueMicrotask(r));
    expectSubmittedDelivery(child.id, UUID(621), undefined);
    let held = true;
    setAlwaysCard(child.id, UUID(622), 'After W maint');
    continueMock.mockImplementation(() => held ? { ok: false, error: 'workspace is held for maintenance' } : { ok: true });
    await submitAsShown(controller, store, child.id, UUID(622), {}, OPERATOR_ACTOR);
    expectSubmittedDelivery(child.id, UUID(622), 'continue');
    held = false;
    controller.onMaintenanceReleased(worker.id);
    await new Promise<void>((r) => queueMicrotask(r));
    expectSubmittedDelivery(child.id, UUID(622), undefined);
    continueMock.mockImplementation(() => ({ ok: true }));
  });

  it('handles notify policies: never, while-open, always on done/review/failed/cancelled and 409 race', async () => {
    const run = store.createRun({ title: 'root', workflow: 'quick-task', task: 't', steps: [] });
    const gen = activateRun(run);
    const mk = async (notify: SupervisorCard['notify'], title: string, useGen = gen) => {
      const r = await controller.handleAction(run.id, { action: 'set', kind: 'manual', title, notify }, useGen);
      if (!r.ok) throw new Error(r.message);
      return r.card.id;
    };
    const idNever = await mk('never', 'Never');
    const idWhileOpen = await mk('while-open', 'WhileOpen');
    const idAlwaysDone = await mk('always', 'AlwaysDone');
    const idAlwaysNoSession = await mk('always', 'NoSession');
    const idAlwaysRace = await mk('always', 'Race');

    const priorInput = { id: UUID(601), source: 'lifecycle' as const, parentRunId: run.id, text: 'prior', createdAt: '2026-12-06T10:00:00.000Z' };
    store.commitAgentInputs(run.id, [priorInput]);
    const sessionSecret = 'session_secret_token_9876543210';
    store.redaction.registerSessionSecret(sessionSecret);

    await submitAsShown(controller, store, run.id, idNever, {}, OPERATOR_ACTOR);
    expect(store.getRun(run.id)?.agentInputs?.map((i) => i.id)).toEqual([priorInput.id]);

    await submitAsShown(controller, store, run.id, idWhileOpen, { note: `token=${sessionSecret}` }, OPERATOR_ACTOR);
    const afterWhileOpen = store.getRun(run.id)!;
    expect(afterWhileOpen.agentInputs?.map((i) => i.id)).toEqual([priorInput.id, cardOutcomeNoticeId(run.id, idWhileOpen)]);
    expect(JSON.stringify(afterWhileOpen.cards?.find((c) => c.id === idWhileOpen))).not.toContain(sessionSecret);
    expect(afterWhileOpen.agentInputs?.[1]?.text).not.toContain(sessionSecret);

    // Settled done + notify: always -> Continue
    active.delete(run.id);
    setRunStatus(store, run.id, RUN_STATUS.done);
    expect(isLiveRecord(store.getRun(run.id)!)).toBe(false);
    const resDone = await submitAsShown(controller, store, run.id, idAlwaysDone, { note: 'Shipped' }, OPERATOR_ACTOR);
    expect(resDone).toMatchObject({ submitted: true, resumed: true });
    expect(continueMock).toHaveBeenCalledWith(run.id, { text: expect.stringContaining('Shipped') }, false);

    // No session / removed runner fallback clears deliveryPending
    continueMock.mockReturnValueOnce({ ok: false, error: 'The Legacy runner is no longer supported. Pick another runner to continue this task in a new session.' });
    const resNoSession = await submitAsShown(controller, store, run.id, idAlwaysNoSession, {}, OPERATOR_ACTOR);
    expect(resNoSession).toMatchObject({ submitted: true, resumed: false, resumeRefusal: 'no_session' });
    expectSubmittedDelivery(run.id, idAlwaysNoSession, undefined);

    // Active race 409 fallback -> lifecycle notice
    continueMock.mockImplementationOnce(() => {
      setRunStatus(store, run.id, RUN_STATUS.running);
      return { ok: false, error: 'cannot continue a running run' };
    });
    const resRace = await submitAsShown(controller, store, run.id, idAlwaysRace, {}, OPERATOR_ACTOR);
    expect(resRace).toMatchObject({ submitted: true, resumed: false });
    expect(store.getRun(run.id)?.agentInputs?.map((i) => i.id)).toContain(cardOutcomeNoticeId(run.id, idAlwaysRace));

    // Transient Continue refusal during branch/worktree maintenance retains deliveryPending and retries on real MaintenanceClaims release
    setRunStatus(store, run.id, RUN_STATUS.running);
    const genTransient = activateRun(run, 'gen-t');
    const idTransient = await mk('always', 'Transient', genTransient);
    active.delete(run.id);
    setRunStatus(store, run.id, RUN_STATUS.done);
    const claims: MaintenanceClaims = new MaintenanceClaims(
      { store, disposed: () => false } as never,
      {
        isActive: () => false,
        autosaveCleanupBlocker: () => undefined,
        hasExecution: () => false,
        scheduleScratchCleanup: () => {},
        onMaintenanceReleased: (id) => controller.onMaintenanceReleased(id),
      },
    );
    const releaseMaintenance = claims.holdForMaintenance([run.id]);
    expect(releaseMaintenance).not.toBeNull();
    continueMock.mockImplementation((id) =>
      claims.blocksStart(id)
        ? { ok: false, error: 'its worktree or branch is being cleaned up — retry in a moment' }
        : { ok: true },
    );
    const resTransient = await submitAsShown(controller, store, run.id, idTransient, {}, OPERATOR_ACTOR);
    expect(resTransient).toMatchObject({ submitted: true, resumed: false, resumeRefusal: 'unavailable' });
    expectSubmittedDelivery(run.id, idTransient, 'continue');
    releaseMaintenance!();
    await new Promise<void>((r) => queueMicrotask(r));
    expectSubmittedDelivery(run.id, idTransient, undefined);
    continueMock.mockImplementation(() => ({ ok: true }));

    // Cancelled never auto-resumes
    setRunStatus(store, run.id, RUN_STATUS.running);
    const gen2 = activateRun(run, 'gen-2');
    const idCancelled = await mk('always', 'Cancelled', gen2);
    active.delete(run.id);
    setRunStatus(store, run.id, RUN_STATUS.cancelled);
    continueMock.mockClear();
    const resCancelled = await submitAsShown(controller, store, run.id, idCancelled, {}, OPERATOR_ACTOR);
    expect(resCancelled).toMatchObject({ submitted: true, resumed: false, resumeRefusal: 'cancelled' });
    expect(continueMock).not.toHaveBeenCalled();
    expect(store.getRun(run.id)?.status).toBe(RUN_STATUS.cancelled);
    expectSubmittedDelivery(run.id, idCancelled, undefined);
  });

  it('retains deliveryPending when inbox is full and reconciles once inbox drains', async () => {
    const run = store.createRun({ title: 'full', workflow: 'quick-task', task: 't', steps: [] });
    const gen = activateRun(run);
    const created = await controller.handleAction(run.id, { action: 'set', kind: 'manual', title: 'Full inbox', notify: 'while-open' }, gen);
    if (!created.ok) throw new Error(created.message);

    const fullInputs = Array.from({ length: INBOX_LIMIT }, (_, i) => ({
      id: UUID(500 + i), source: 'lifecycle' as const, parentRunId: run.id,
      text: `msg ${i}`, createdAt: '2026-12-06T10:00:00.000Z',
    }));
    store.commitAgentInputs(run.id, fullInputs);

    await submitAsShown(controller, store, run.id, created.card.id, {}, OPERATOR_ACTOR);
    expectSubmittedDelivery(run.id, created.card.id, 'notify');

    // Drain one input -> run.updated triggers delivery reconciliation
    store.updateRun(run.id, { agentInputs: fullInputs.slice(1) });
    await new Promise<void>((r) => queueMicrotask(r));
    expectSubmittedDelivery(run.id, created.card.id, undefined);
    expect(store.getRun(run.id)?.agentInputs?.some((i) => i.id === cardOutcomeNoticeId(run.id, created.card.id))).toBe(true);
  });

  it('reconciles stale submitting cards on startup and holds RunMemory guards on settled runs', async () => {
    const settled = store.createRun({ title: 'settled', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, settled.id, RUN_STATUS.done);
    const staleCard: SupervisorCard = {
      id: UUID(801), kind: 'manual', authority: 'supervisor', blocking: false, notify: 'always',
      phase: 'submitting', title: 'Crashed mid-submit', payload: {},
      createdAt: '2026-12-06T10:00:00.000Z', updatedAt: '2026-12-06T10:00:00.000Z', createdByRunId: settled.id,
      submitToken: UUID(802), submitStartedAt: '2026-12-06T10:01:00.000Z',
    };
    store.updateRun(settled.id, { cards: [staleCard] });
    expect(isLiveRecord(store.getRun(settled.id)!)).toBe(false);
    expect(store.queries.listCardReconcileIds()).toContain(settled.id);

    await controller.reconcileAll();
    expect(store.getRun(settled.id)?.cards?.[0]).toMatchObject({ phase: CARD_OPEN, updatedAt: staleCard.updatedAt });
    expect(store.getRun(settled.id)?.cards?.[0]?.submitToken).toBeUndefined();

    // Recovery after Continue accepted but before clearDeliveryPending clears deliveryPending idempotently without re-delivering
    const acceptedId = UUID(804);
    const acceptedCard: SupervisorCard = { ...staleCard, id: acceptedId, phase: 'submitted', deliveryPending: 'continue', resolvedAt: '2026-12-06T10:02:00.000Z', resolvedBy: 'operator', outcomeSummary: 'Done', submitToken: undefined, submitStartedAt: undefined };
    store.updateRun(settled.id, {
      cards: [store.getRun(settled.id)!.cards![0]!, acceptedCard],
      continuationMessage: { id: 'continue-1', text: `Supervisor card "Crashed mid-submit" (manual, id: ${acceptedId}) was submitted by the operator: Done`, createdAt: '2026-12-06T10:02:00.000Z', origin: 'human' },
    });
    continueMock.mockClear();
    await controller.reconcileAll();
    expectSubmittedDelivery(settled.id, acceptedId, undefined);
    expect(continueMock).not.toHaveBeenCalled();
    expect(store.getRun(settled.id)?.agentInputs ?? []).toHaveLength(0);

    // Concurrent submits on a settled run keep a dedicated 'card-submit' pin until every submit finishes
    const secondCard: SupervisorCard = { ...staleCard, id: UUID(803), phase: CARD_OPEN, submitToken: undefined, submitStartedAt: undefined };
    store.updateRun(settled.id, { cards: [store.getRun(settled.id)!.cards![0]!, secondCard] });
    const pinSpy = vi.spyOn(store.runPins, 'pin');
    const unpinSpy = vi.spyOn(store.runPins, 'unpin');
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const manual = cardKind('manual')!;
    const executeSpy = vi.spyOn(manual, 'execute')
      .mockImplementationOnce(() => new Promise((resolve) => { releaseFirst = () => resolve({ outcomeSummary: 'First' }); }))
      .mockImplementationOnce(() => new Promise((resolve) => { releaseSecond = () => resolve({ outcomeSummary: 'Second' }); }));
    const first = submitAsShown(controller, store, settled.id, UUID(801), {}, OPERATOR_ACTOR);
    const second = submitAsShown(controller, store, settled.id, UUID(803), {}, OPERATOR_ACTOR);
    await Promise.resolve();
    expect(memory.read(settled.id, 'activeCardSubmits')?.has(UUID(801))).toBe(true);
    expect(pinSpy).toHaveBeenCalledWith(settled.id, 'card-submit');
    await expect(submitAsShown(controller, store, settled.id, UUID(801), {}, OPERATOR_ACTOR)).rejects.toThrow(CardActionError);
    releaseFirst();
    await first;
    expect(unpinSpy).not.toHaveBeenCalledWith(settled.id, 'card-submit');
    releaseSecond();
    await second;
    expect(unpinSpy).toHaveBeenCalledWith(settled.id, 'card-submit');
    expect(memory.holds(settled.id)).toBe(false);
    pinSpy.mockRestore();
    unpinSpy.mockRestore();
    executeSpy.mockRestore();
  });

  it('enforces multi-card blocking barrier ordering, eviction exemption, and Stop cleanup', async () => {
    const run = store.createRun({ title: 'barrier', workflow: 'quick-task', task: 't', steps: [] });
    const gen = activateRun(run);
    const setCard = async (req: { title: string; blocking?: boolean; notify?: SupervisorCard['notify'] }) => {
      const res = await controller.handleAction(run.id, { action: 'set', kind: 'manual', ...req }, gen);
      if (!res.ok) throw new Error(res.message);
      return res.card;
    };
    const b1 = await setCard({ title: 'Gate A', blocking: true, notify: 'while-open' });
    const b2 = await setCard({ title: 'Gate B', blocking: true, notify: 'while-open' });
    const nb = await setCard({ title: 'Optional check', blocking: false, notify: 'never' });

    expect(b1.waitId).toBe(b2.waitId);
    expect(openCardBarrierWait(store.getRun(run.id))?.cardIds).toEqual([b1.id, b2.id]);
    await expect(controller.dismissCard(run.id, b1.id, OPERATOR_ACTOR)).rejects.toMatchObject({ status: 409, code: 'blocking_card' });

    // Submitting Gate B first keeps barrier open and records submission order (B before A)
    expect(await submitAsShown(controller, store, run.id, b2.id, { note: 'B ok' }, OPERATOR_ACTOR)).toMatchObject({ submitted: true, resumed: false });
    expect(openCardBarrierWait(store.getRun(run.id))?.cardIds).toEqual([b1.id]);
    expect(openCardBarrierWait(store.getRun(run.id))?.outcomes?.map((o) => o.cardId)).toEqual([b2.id]);
    expect(queueWaitWakeMock).not.toHaveBeenCalled();

    // 18 closed non-blocking cards never evict barrier-referenced submitted card b2
    for (let i = 0; i < 18; i++) {
      const c = await setCard({ title: `Filler ${i}`, notify: 'never' });
      await submitAsShown(controller, store, run.id, c.id, {}, OPERATOR_ACTOR);
    }
    expect(store.getRun(run.id)?.cards?.some((c) => c.id === b2.id)).toBe(true);

    // Submitting final blocking card resolves the barrier wait once with outcomes in submission order
    expect(await submitAsShown(controller, store, run.id, b1.id, { note: 'A ok' }, OPERATOR_ACTOR)).toMatchObject({ submitted: true, resumed: true });
    expect(queueWaitWakeMock).toHaveBeenCalledWith(run.id);
    const resolvedBarrier = store.getRun(run.id)?.waits?.find((w) => w.id === b1.waitId);
    expect(resolvedBarrier).toMatchObject({ kind: WAIT_KIND.card, phase: WAIT_PHASE.resolved, cardIds: [] });
    const text = resolvedBarrier?.kind === WAIT_KIND.card ? formatCardBarrierResultText(resolvedBarrier) : '';
    expect(text.indexOf('Gate B')).toBeGreaterThan(-1);
    expect(text.indexOf('Gate B')).toBeLessThan(text.indexOf('Gate A'));

    // Operator Stop clears open blocking cards (resolvedBy: 'stop') while keeping non-blocking cards intact
    const b3 = await setCard({ title: 'Gate C', blocking: true, notify: 'while-open' });
    clearBlockingCardsOnStop(store, run.id);
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === b3.id)).toMatchObject({ phase: 'cleared', resolvedBy: 'stop' });
    expect(store.getRun(run.id)?.cards?.find((c) => c.id === nb.id)).toMatchObject({ phase: CARD_OPEN });
  });

  it('executes start_task with edited fields, proposedByRunId, fresh submitToken retries, and crash recovery', async () => {
    // Register start_task in an isolated module boot to verify end-to-end kind behavior & reconciliation
    if (!cardKindsSealed()) registerCardKind(startTaskCardKind);
    const ui = startTaskCardKind.describeUi(
      { task: 'Ship hotfix', title: 'Initial title', workflow: 'quick-task', effort: 'high', worktree: true },
      {} as never,
    );
    expect(ui.fields.map((f) => f.id)).toEqual(['task', 'title', 'workflow', 'engine', 'worktree', 'autonomous']);
    expect(ui.tabLabel).toBe('Start task');
    expect(ui.submitLabel).toBe('Start task');
    expect(ui.view).toEqual({ id: 'task-launch' });
    expect(ui.fields.find((f) => f.id === 'engine')).toEqual({ id: 'engine', type: 'engine', label: 'Agent', effort: 'high' });
    expect(ui.fields.filter((f) => f.type === 'toggle').map((f) => f.label)).toEqual(['Worktree', 'Autonomous']);

    const run = store.createRun({ title: 'proposer', workflow: 'quick-task', task: 'propose', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.running);
    const cardId = UUID(901);
    const token1 = UUID(902);
    const token2 = UUID(903);

    // Direct execute verifies edited values, proposedByRunId, and operator-only guard
    const services = {
      createTask: createTaskMock,
      findRunByClientRequestId: (clientRequestId: string) => {
        const found = store.queries.findRunByClientRequestId(clientRequestId);
        return found ? { id: found.id, title: found.title, workflow: found.workflow } : undefined;
      },
    };
    const fakeCard: SupervisorCard = {
      id: cardId, kind: 'start_task', authority: 'operator', blocking: false, notify: 'while-open', phase: 'submitting',
      title: 'Launch follow-up', payload: { task: 'Old prompt', title: 'Old title', worktree: true },
      createdAt: '2026-12-06T10:00:00.000Z', updatedAt: '2026-12-06T10:00:00.000Z', createdByRunId: run.id,
      submitToken: token1, submitStartedAt: '2026-12-06T10:01:00.000Z',
    };
    // oxlint-disable-next-line cez/test-enum-literal -- TaskSessionActor kind, not Wait kind
    const taskActor = { kind: 'task' as const, runId: run.id, projectId: 'p', generation: 'g' };
    await expect(startTaskCardKind.execute({
      runId: run.id, card: fakeCard, input: { task: 'Old prompt' }, submit: {},
      actor: taskActor, submitToken: token1, services,
    })).rejects.toThrow(/operator/i);

    const execResult = await startTaskCardKind.execute({
      runId: run.id,
      card: fakeCard,
      input: { task: 'Old prompt', title: 'Old title', worktree: true },
      submit: { task: 'Edited prompt', title: 'Edited title', engine: { effort: 'high' }, worktree: false },
      actor: OPERATOR_ACTOR,
      submitToken: token1,
      services,
    });
    const launchedId = String(execResult.outcomeData?.taskId);
    const launched = store.getRun(launchedId);
    expect(launched).toMatchObject({ title: 'Edited title', task: 'Edited prompt', proposedByRunId: run.id, clientRequestId: token1, worktree: false });

    // Crash recovery: submitting card whose submitToken matches existing run -> commits submitted with taskId
    const foundRec = await startTaskCardKind.reconcileSubmitting!(fakeCard, { runId: run.id, services });
    expect(foundRec).toMatchObject({ state: 'submitted', result: { outcomeData: { taskId: launchedId } } });

    // Crash recovery: submitting card with unmatched submitToken -> reverts cleanly to open for fresh-token retry
    const missingRec = await startTaskCardKind.reconcileSubmitting!({ ...fakeCard, submitToken: token2 }, { runId: run.id, services });
    expect(missingRec).toEqual({ state: CARD_OPEN });

    // Engine defaults come from the input, the submitted engine object replaces them, and effort "auto" normalizes to unset
    const engineUi = startTaskCardKind.describeUi({ task: 'Run', runner: 'Default', model: 'opus', effort: 'auto' }, {} as never);
    expect(engineUi.fields.find((f) => f.id === 'engine')).toEqual({ id: 'engine', type: 'engine', label: 'Agent', runner: 'Default', model: 'opus' });
    expect(startTaskCardKind.resolveEffectiveTarget!({ task: 'Run', runner: 'Default', effort: 'auto' }, {})).toMatchObject({ runner: 'Default' });
    expect(startTaskCardKind.resolveEffectiveTarget!({ task: 'Run', effort: 'auto' }, {})).not.toHaveProperty('effort');
    expect(startTaskCardKind.resolveEffectiveTarget!({ task: 'Run', runner: 'claude', model: 'opus', effort: 'high' }, { engine: { runner: 'codex' } })).toEqual({
      task: 'Run', runner: 'codex', worktree: true, autonomous: false,
    });
    expect(startTaskCardKind.resolveEffectiveTarget!({ task: 'Run', runner: 'claude' }, { engine: {} })).not.toHaveProperty('runner');
    expect(startTaskCardKind.resolveEffectiveTarget!({ task: 'Run', runner: 'claude' }, { engine: { effort: 'auto' } })).not.toHaveProperty('runner');
    expect(startTaskCardKind.submitSchema.safeParse({ runner: 'claude' }).success).toBe(false);
    expect(startTaskCardKind.submitSchema.safeParse({ engine: { runner: 'claude', extra: 1 } }).success).toBe(false);

    // Optional skill support (mutually exclusive with workflow)
    expect(startTaskCardKind.inputSchema.safeParse({ task: 'Run flow', skill: 'dev-flow' }).success).toBe(true);
    expect(startTaskCardKind.inputSchema.safeParse({ task: 'Run flow', workflow: 'quick-task', skill: 'dev-flow' }).success).toBe(false);
    expect(startTaskCardKind.submitSchema.safeParse({ workflow: 'quick-task', skill: 'dev-flow' }).success).toBe(false);
    const skillUi = startTaskCardKind.describeUi({ task: 'Run flow', skill: 'dev-flow' }, {} as never);
    expect(skillUi.fields.map((f) => f.id)).toEqual(['task', 'title', 'skill', 'engine', 'worktree', 'autonomous']);
    expect(skillUi.fields.find((f) => f.id === 'skill')).toMatchObject({ type: 'text', label: 'Skill', defaultValue: 'dev-flow' });
    expect(startTaskCardKind.resolveEffectiveTarget!({ task: 'Run flow', skill: 'dev-flow' }, {})).toEqual({
      task: 'Run flow', skill: 'dev-flow', worktree: true, autonomous: false,
    });
    expect(startTaskCardKind.resolveEffectiveTarget!({ task: 'Run flow', skill: 'dev-flow' }, { skill: 'plan-issue' })).toEqual({
      task: 'Run flow', skill: 'plan-issue', worktree: true, autonomous: false,
    });
    expect(startTaskCardKind.resolveEffectiveTarget!({ task: 'Run flow', skill: 'dev-flow' }, { workflow: 'quick-task' })).toEqual({
      task: 'Run flow', workflow: 'quick-task', worktree: true, autonomous: false,
    });
    expect(startTaskCardKind.resolveEffectiveTarget!({ task: 'Run flow', skill: 'dev-flow' }, { skill: '' })).toEqual({
      task: 'Run flow', worktree: true, autonomous: false,
    });
    const skillToken = UUID(905);
    const skillExec = await startTaskCardKind.execute({
      runId: run.id,
      card: { ...fakeCard, submitToken: skillToken, payload: { task: 'Run flow', skill: 'dev-flow' } },
      input: { task: 'Run flow', skill: 'dev-flow' },
      submit: {},
      actor: OPERATOR_ACTOR,
      submitToken: skillToken,
      services,
    });
    expect(createTaskMock).toHaveBeenLastCalledWith(expect.objectContaining({ task: 'Run flow', skill: 'dev-flow', workflow: undefined }));
    expect(skillExec.outcomeData?.taskId).toBeTruthy();

    // Clear on Stop preserves a submitting blocking card whose task already exists in store
    const stopRun = store.createRun({ title: 'stop-submitting', workflow: 'quick-task', task: 't', steps: [] });
    const subCard: SupervisorCard = { ...fakeCard, id: UUID(904), blocking: true, createdByRunId: stopRun.id, submitToken: token1 };
    store.updateRun(stopRun.id, { cards: [subCard] });
    clearBlockingCardsOnStop(store, stopRun.id);
    expect(store.getRun(stopRun.id)?.cards?.find((c) => c.id === subCard.id)).toMatchObject({ phase: 'submitting', submitToken: token1 });
  });

  it('recovers orphaned open card barrier waits (D1) and allows >5 replenished barrier outcomes (B1)', async () => {
    const run = store.createRun({ title: 'barrier-edge', workflow: 'quick-task', task: 't', steps: [] });
    const gen = activateRun(run);
    setRunStatus(store, run.id, RUN_STATUS.waiting);
    const keep = await controller.handleAction(run.id, { action: 'set', kind: 'manual', title: 'Hold', blocking: true, notify: 'while-open' }, gen);
    if (!keep.ok) throw new Error(keep.message);
    for (let i = 1; i <= 5; i++) {
      const extra = await controller.handleAction(run.id, { action: 'set', kind: 'manual', title: `Extra ${i}`, blocking: true, notify: 'while-open' }, gen);
      if (!extra.ok) throw new Error(extra.message);
      await submitAsShown(controller, store, run.id, extra.card.id, { note: `ok-${i}` }, OPERATOR_ACTOR);
    }
    // D1: simulate crash right after final card commits submitted before barrier resolves
    const beforeFinal = store.getRun(run.id)!;
    const committedFinal: SupervisorCard = { ...keep.card, phase: CARD_SUBMITTED, resolvedAt: '2026-12-06T12:00:00.000Z', resolvedBy: 'operator', outcomeSummary: 'Done' };
    store.updateRun(run.id, { cards: (beforeFinal.cards ?? []).map((c) => (c.id === keep.card.id ? committedFinal : c)) });
    expect(store.queries.listCardReconcileIds()).toContain(run.id);
    await controller.reconcileAll();
    const resolvedWait = store.getRun(run.id)?.waits?.find((w) => w.kind === WAIT_KIND.card);
    expect(resolvedWait?.phase).toBe('resolved');
    expect(resolvedWait?.kind === WAIT_KIND.card ? resolvedWait.outcomes : []).toHaveLength(6);

    // Aggregate barrier text stays within agentInputSchema's 100,000-character bound while retaining stored outcomes
    if (resolvedWait?.kind !== WAIT_KIND.card) throw new Error('expected card wait');
    const huge = 'x'.repeat(60_000);
    const oversized = {
      ...resolvedWait,
      outcomes: [
        { ...resolvedWait.outcomes![0]!, title: 'Big A', outcomeData: { blob: huge } },
        { ...resolvedWait.outcomes![1]!, title: 'Big B', outcomeData: { blob: huge } },
      ],
    };
    const bounded = formatCardBarrierResultText(oversized);
    expect(bounded.length).toBeLessThanOrEqual(100_000);
    expect(bounded).toContain('Big A');
    expect(bounded).toContain('Big B');
    expect(oversized.outcomes[0]!.outcomeData).toEqual({ blob: huge });

    // Downgrading the last blocking card persists the card change BEFORE detaching the barrier; a failed
    // persist leaves the barrier intact, and a crash after persist reconciles the orphaned barrier cleanly.
    const dRun = store.createRun({ title: 'downgrade-crash', workflow: 'quick-task', task: 't', steps: [] });
    const dGen = activateRun(dRun);
    const createdBlk = await controller.handleAction(dRun.id, { action: 'set', key: 'gate', kind: 'manual', title: 'Gate', blocking: true, notify: 'while-open' }, dGen);
    if (!createdBlk.ok) throw new Error(createdBlk.message);
    const failPersist = vi.spyOn(store, 'updateRun').mockImplementationOnce(() => { throw new Error('disk write failed'); });
    await expect(controller.handleAction(dRun.id, { action: 'set', key: 'gate', kind: 'manual', title: 'Gate', blocking: false, notify: 'never' }, dGen)).rejects.toThrow('disk write failed');
    failPersist.mockRestore();
    expect(openCardBarrierWait(store.getRun(dRun.id))?.cardIds).toEqual([createdBlk.card.id]);
    const downgraded: SupervisorCard = { ...createdBlk.card, blocking: false, notify: 'never' };
    delete downgraded.waitId;
    store.updateRun(dRun.id, { cards: [downgraded] });
    await controller.reconcileAll();
    expect(openCardBarrierWait(store.getRun(dRun.id))).toBeUndefined();
  });
});
