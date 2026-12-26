import '../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationMessage } from '@open-mercato/cezar-contract';
import { RunStore } from '../runs/store.ts';
import { RunManager } from './run.ts';
import { acquireInertCiResources } from '../ci-wait/inert-ci-resources.testkit.ts';
import { seedSettledFamily } from './delegation-reconcile.testkit.ts';
import { createRunner } from '../core/runner-registry.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { projectConversationEvents } from '../features/conversations/conversations.ts';
import { attachConversationReconciler } from '../features/conversations/conversation-reconciler.ts';

sealTestRunners(claudeRunner);

/** Successful `decodeRunRow` calls, by run id: the store calls `collectRawExtras` once per decode. */
const decodes = vi.hoisted(() => new Map<string, number>());
vi.mock('../runs/raw-record.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runs/raw-record.ts')>();
  return { ...actual, collectRawExtras: (raw: unknown, parsed: unknown) => {
    const id = (parsed as { id?: unknown } | undefined)?.id;
    if (typeof id === 'string') decodes.set(id, (decodes.get(id) ?? 0) + 1);
    return actual.collectRawExtras(raw, parsed);
  } };
});

/** One family reconcile pass decodes each cold member once (hearsay-tools/cezarion#2378). */
describe('family reconcile decodes each cold run once per pass', () => {
  let root: string;
  let store: RunStore;
  let manager: RunManager;
  let detachReconciler: (() => void) | undefined;
  let family: ReturnType<typeof seedSettledFamily>;

  beforeEach(() => {

    root = mkdtempSync(join(tmpdir(), 'cez-reconcile-decodes-'));
    const seeding = RunStore.open(join(root, '.ai/squawk'));
    family = seedSettledFamily(seeding, root);
    const conversation = seeding.getRun(family.parentId)!.delegation;
    if (conversation?.role !== 'root' || !conversation.conversation) throw new Error('expected a conversation root');
    const messages: ConversationMessage[] = [...conversation.conversation.messages];
    for (let i = 0; i < 60; i++) {
      const [senderRunId, recipientRunId] = i % 2 ? [family.workerId, family.parentId] : [family.parentId, family.workerId];
      messages.push({ id: randomUUID(), senderRunId, recipientRunId, kind: 'progress', text: `progress ${i}`,
        createdAt: new Date(Date.now() + i).toISOString(), requestHash: 'c'.repeat(64), state: 'accepted' });
    }
    seeding.commitConversation(family.parentId, { messages, outcomes: [] });
    seeding.close();
    // Reopened, nothing is held: every member of the settled family is a cold row.
    store = RunStore.open(join(root, '.ai/squawk'));
    manager = new RunManager(store, root, { acquireCiResources: acquireInertCiResources, createRunner, home: testHome() });
    detachReconciler = attachConversationReconciler({ store, manager });
    decodes.clear();
  });
  afterEach(() => {
    detachReconciler?.(); detachReconciler = undefined;
    manager.dispose(); store.close(); vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const memberDecodes = () => [family.parentId, family.workerId].map((id) => decodes.get(id) ?? 0);

  it('a standalone projection shares cold reads only until the pass ends', () => {
    const parent = store.getRun(family.parentId)!;
    decodes.clear();
    projectConversationEvents(store, parent);
    expect(memberDecodes()).toEqual([1, 1]);
    store.persistence.flush();
    projectConversationEvents(store, parent);
    expect(memberDecodes()).toEqual([2, 2]);
    expect(store.eventLog.readEvents(family.workerId).filter(event => event.type === 'conversation-message')).toHaveLength(61);
  });

  it('a pass that projects the conversation decodes each member once', () => {
    manager.reconcileWorkerWaits(family.parentId);
    expect(store.eventLog.readEvents(family.workerId).filter((event) => event.type === 'conversation-message')).toHaveLength(61);
    expect(memberDecodes()).toEqual([1, 1]);
  });

  it('a pass with nothing to repair decodes each member once', () => {
    manager.reconcileWorkerWaits(family.parentId);
    store.persistence.flush(); // the written members leave memory: the next pass reads cold rows again
    decodes.clear();
    manager.reconcileWorkerWaits(family.parentId);
    expect(memberDecodes()).toEqual([1, 1]);
  });
});
