/** What the server test kit saves on a seeded task and on its project, in the forms the product saves. */
import { randomUUID } from 'node:crypto';
import { askRequestSchema, type AskQuestion } from '@open-mercato/cezar-contract/ask-schema';
import { CARD_OPEN_LIMIT, openCardCountOf } from '@open-mercato/cezar-contract/cards';
import { initialRunOptions, type RegisteredNewTaskOptionEntry } from '../core/cockpit-places/run-options.ts';
import type { Home } from '../home/home.ts';
import type { CreateRunInput } from '../runs/ports.ts';
import type { RunRecord, RunStore } from '../runs/store.ts';
import { spawnCapacityRefusal } from '../runs/task-capacity.ts';
import { DEFAULT_GRANTS } from '../runs/task-rights.ts';
import { waitCapacityAvailable } from '../runs/wait-capacity.ts';
import { barrierRefusal, newCardBarrier, openCardBarrierWait, settleSubmittedBlockingCard, type CardBarrierResolvePayload } from '../workflows/run/card-barrier.ts';
import { askCardKey, buildQuestionCard, closeQuestionCard } from '../workflows/run/question-cards.ts';
import type { WaitEngine } from '../workflows/run/wait-engine.ts';
import { loadWorkspaceConfig, mergeWriteWorkspaceConfig } from '../workspace/config.ts';

/** The project of a test host is no git repository, and no request created its workers. */
const NO_COMMIT = '0'.repeat(40);
const NO_REQUEST_HASH = '0'.repeat(64);

export interface AskQuestionInput {
  /** One to four questions, each with a header of at most 12 characters. */
  readonly questions: readonly AskQuestion[];
  /** The Markdown shown above the questions. */
  readonly context?: string | undefined;
}

/** An open question of a seeded task. */
export interface PluginTestQuestion {
  readonly id: string;
  /** Closes the question with the user's text answer. */
  answer(text: string): void;
}

/** Puts the card on the task's one open card wait, as `squawk_ask` does. */
function joinCardWait(store: RunStore, run: RunRecord, cardId: string): string {
  const open = openCardBarrierWait(run);
  const wait = open ? { ...open, cardIds: [...open.cardIds, cardId] } : newCardBarrier(run, undefined, cardId).wait;
  store.commitWait(run.id, wait);
  return wait.id;
}

/** Settles the card wait without a run engine: nothing continues the task after its last answer. */
function settleCardWait(store: RunStore, runId: string, cardId: string): void {
  const run = store.getRun(runId);
  const wait = openCardBarrierWait(run);
  const card = run?.cards?.find(item => item.id === cardId);
  if (!wait || !card) return;
  const engine = {
    resolveWait: (_runId: string, _waitId: string, { cardIds, outcomes }: CardBarrierResolvePayload) => {
      store.commitWait(runId, { ...wait, phase: 'resolved', resolvedAt: new Date().toISOString(), cardIds: [...cardIds ?? []], outcomes: [...outcomes ?? []] });
    },
  } as unknown as WaitEngine;
  settleSubmittedBlockingCard(store, engine, runId, card);
}

export function openQuestion(store: RunStore, run: RunRecord, input: AskQuestionInput): PluginTestQuestion {
  const { questions, context } = askRequestSchema.parse(input);
  if (openCardCountOf(run) >= CARD_OPEN_LIMIT) throw new Error(`At most ${CARD_OPEN_LIMIT} open supervisor cards are allowed per task.`);
  const [id, askRequestId] = [randomUUID(), randomUUID()];
  const refusal = barrierRefusal(run, { hasRoom: waitCapacityAvailable }, id);
  if (refusal) throw new Error(refusal);
  const key = askCardKey({ questions, context });
  const waitId = joinCardWait(store, run, id);
  const { seq: askSeq } = store.eventLog.appendEvent(run.id, { type: 'ask.requested', requestId: askRequestId, cardId: id, questions, context });
  const card = buildQuestionCard({ id, key, runId: run.id, questions, context, askSeq, askRequestId, waitId, now: new Date().toISOString() });
  store.updateRun(run.id, { cards: [...(store.getRun(run.id)?.cards ?? []), card] });
  store.eventLog.appendEvent(run.id, { type: 'card.created', cardId: id, kind: 'question', title: card.title, key });
  return {
    id,
    answer(text) {
      const closed = closeQuestionCard(store, undefined, run.id, id, { phase: 'submitted', resolvedBy: 'operator', answer: text, barrier: 'outcome' });
      if (!closed) throw new Error(`Question ${id} is not open.`);
      settleCardWait(store, run.id, id);
      store.persistence.flush();
    },
  };
}

/**
 * Creates a worker of `parent` in the project folder `path`, as a task's own spawn does. The seed's
 * options are checked against `taskOptions` first, so a refused worker leaves its parent unchanged.
 */
export function createWorker(store: RunStore, seed: CreateRunInput, parent: RunRecord, path: string, taskOptions: readonly RegisteredNewTaskOptionEntry[]): RunRecord {
  if (parent.delegation?.role === 'worker') throw new Error(`Task ${parent.id} is a worker; seed a worker of the task that started it.`);
  initialRunOptions(seed.pluginOptions, taskOptions);
  if (!parent.delegation) store.updateRun(parent.id, { delegation: { role: 'root', permissions: [...DEFAULT_GRANTS.root.operate], receipts: [] } });
  return store.createOwnedRun(seed, parent.id, randomUUID(), {
    role: 'worker',
    permissions: [...DEFAULT_GRANTS.worker.operate],
    parentRunId: parent.id,
    workspace: { kind: 'shared', ownerRunId: randomUUID(), resourceId: randomUUID(), path, hostRunId: parent.id, baselineSha: NO_COMMIT },
  }, NO_REQUEST_HASH, spawnCapacityRefusal);
}

/** The project's registry entry as a plugin reads it, with the keys plugins saved on it. */
export async function readProjectKeys(home: Home, projectId: string): Promise<Record<string, unknown>> {
  const { projects } = await loadWorkspaceConfig(home.workspaceConfig);
  return structuredClone(projects.find(project => project.id === projectId) ?? {});
}

export async function writeProjectKeys(home: Home, projectId: string, keys: Readonly<Record<string, unknown>>): Promise<void> {
  const reserved = ['id', 'root'].find(key => Object.hasOwn(keys, key));
  if (reserved) throw new Error(`The plugin test host owns the project key '${reserved}'.`);
  await mergeWriteWorkspaceConfig(config => {
    const project = config.projects.find(item => item.id === projectId) as Record<string, unknown> | undefined;
    if (!project) throw new Error(`Project ${projectId} is not registered.`);
    Object.assign(project, structuredClone(keys));
  }, home);
}
