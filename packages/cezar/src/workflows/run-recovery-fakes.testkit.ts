import '../built-in-wait-kinds.testkit.ts';
import { vi } from 'vitest';
import type { RunStore } from '../runs/store.ts';
import { RecoveryGate, RunRecovery, type RunRecoveryFacade, type RunRecoveryPeers } from './run/run-recovery.ts';
import type { RunModuleContext } from './run/types.ts';
import { unused } from './unused.testkit.ts';

/**
 * `RunRecovery` over a real store and no engine: no run is active or stopped, and the
 * collaborators a restart pass always calls are no-op spies. Any other read throws.
 */
export function recoveryOver(
  store: RunStore,
  overrides: { facade?: Partial<RunRecoveryFacade>; peers?: Partial<RunRecoveryPeers> } = {},
): { recovery: RunRecovery; facade: RunRecoveryFacade; peers: RunRecoveryPeers } {
  const facade = unused<RunRecoveryFacade>('RunRecovery.facade', {
    isActive: () => false,
    reconcileWorkerWaits: vi.fn(),
    deliverConversationInput: vi.fn(),
    ...overrides.facade,
  });
  const peers = unused<RunRecoveryPeers>('RunRecovery.peers', {
    recoveryGate: new RecoveryGate(store),
    familyReconciler: unused<RunRecoveryPeers['familyReconciler']>('FamilyReconciler', {
      setRecoveryFactsPending: vi.fn(), reconcileRecoveryWorkerFamilies: vi.fn(async () => undefined),
      reapDeferredScratch: vi.fn(), liveFamilyMembers: () => [], familyMembers: () => [],
    }),
    workerQuestions: unused<RunRecoveryPeers['workerQuestions']>('WorkerQuestions', {
      recoverWorkerMessages: vi.fn(), closeRoutedQuestions: vi.fn(), supersedeWorkerFallback: () => false,
    }),
    autoResumeScheduler: unused<RunRecoveryPeers['autoResumeScheduler']>('AutoResumeScheduler', { reconcileAutoResumes: vi.fn() }),
    waitEngine: unused<RunRecoveryPeers['waitEngine']>('WaitEngine', { rearm: vi.fn(), cancelAll: vi.fn() }),
    workerScratchCleanup: unused<RunRecoveryPeers['workerScratchCleanup']>('TaskScratchCleanup', { recover: vi.fn(), schedule: vi.fn() }),
    humanWaits: unused<RunRecoveryPeers['humanWaits']>('HumanWaits', { unsurfacedHumanWait: () => undefined, settleClosedQuestionWaits: () => false }),
    inboxClaims: unused<RunRecoveryPeers['inboxClaims']>('InboxClaims', { armInboxClaimExpiry: vi.fn() }),
    workerExecutions: unused<RunRecoveryPeers['workerExecutions']>('TaskExecutions', { isStopped: () => false }),
    runControl: unused<RunRecoveryPeers['runControl']>('RunControl', {
      reviveQueuedRun: vi.fn<RunRecoveryPeers['runControl']['reviveQueuedRun']>(async () => undefined),
    }),
    inputDelivery: unused<RunRecoveryPeers['inputDelivery']>('InputDelivery', { answerRoutedQuestion: vi.fn() }),
    wakeAdmission: unused<RunRecoveryPeers['wakeAdmission']>('WakeAdmission', { owesWake: () => false, queueWaitWake: vi.fn() }),
    runFinish: unused<RunRecoveryPeers['runFinish']>('RunFinish', {
      settleSuccess: vi.fn<RunRecoveryPeers['runFinish']['settleSuccess']>(async () => undefined),
    }),
    cardController: unused<NonNullable<RunRecoveryPeers['cardController']>>('CardController', {
      reconcileAll: vi.fn(async () => undefined),
    }),
    line: unused<RunRecoveryPeers['line']>('RunLine', {
      pump: vi.fn(async () => undefined),
      reorderRecoveredQueue: vi.fn(),
    }),
    ...overrides.peers,
  });
  const context = unused<RunModuleContext>('RunModuleContext', { store, disposed: () => false });
  return { recovery: new RunRecovery(context, facade, peers, ''), facade, peers };
}
