import type { RunLine } from './run-line.ts';
import { vi } from 'vitest';
import { unused } from '../unused.testkit.ts';
import { boundaryOrderFixture } from './boundary-order.testkit.ts';
import { InputDelivery, type InputDeliveryFacade, type InputDeliveryPeers } from './input-delivery.ts';
import { closeAsk } from './pending-question-answer.ts';

export function boundaryInputFixture(): ReturnType<typeof boundaryOrderFixture> & {
  delivery: InputDelivery;
  inputFacade: InputDeliveryFacade;
  inputPeers: InputDeliveryPeers;
} {
  const f = boundaryOrderFixture(true, 'resume');
  const call = <T>(label: string, value: T) => vi.fn(() => { f.log.push(label); return value; });
  const line = unused<RunLine>('input line', {
    isParked: () => false, isAdmitted: () => false, hasWake: () => false,
    unpark: call('unpark', undefined), retireAdmission: call('retire-admission', true), admissions: () => new Set(),
  });
  const inputFacade = unused<InputDeliveryFacade>('input facade', {
    active: f.active,
    unreadInputGraceMs: () => 0,
    reconcileWorkerWaits: call('reconcile', undefined),
  });
  const inputPeers = unused<InputDeliveryPeers>('input peers', {
    line,
    workerExecutions: unused<InputDeliveryPeers['workerExecutions']>('worker executions', {
      isStopped: () => false,
      trackDelivery: call('track', undefined),
    }),
    workerQuestions: unused<InputDeliveryPeers['workerQuestions']>('questions', {
      supersedeWorkerFallback: call('supersede', false),
      pendingAnswer: () => undefined,
      isWorkerFallbackAsk: () => false,
      retireQuestionNotice: () => {},
      closeAsk: (id, close) => closeAsk(f.store, () => undefined, id, close),
    }),
    attachments: unused<InputDeliveryPeers['attachments']>('attachments', { persistPastedAttachments: () => [] }),
    runSkills: unused<InputDeliveryPeers['runSkills']>('skills', { enabledSkills: () => [] }),
    humanWaits: unused<InputDeliveryPeers['humanWaits']>('human waits', { holdsAgentWaits: () => true }),
    subagentWaits: unused<InputDeliveryPeers['subagentWaits']>('subagent waits', { endParkHold: () => undefined }),
    turnNudges: unused<InputDeliveryPeers['turnNudges']>('turn nudges', { canAutoContinue: () => true }),
    turnSettler: unused<InputDeliveryPeers['turnSettler']>('turn settler', {
      settleTurn: call('settle', true),
      boundaryTurn: (_id, _state, _session, done) => ({ done, stepId: 'step', ask: null, nudgedLastTurn: false, humanGate: false, monitoring: false }),
    }),
    wakeAdmission: unused<InputDeliveryPeers['wakeAdmission']>('wake admission', {
      owesWake: call('owed', false),
      automaticWakes: () => 0,
      pendingConversationWakes: () => [],
    }),
  });
  const delivery = new InputDelivery(f.context, inputFacade, inputPeers, 40);
  vi.spyOn(delivery, 'flushAgentInputs').mockImplementation(() => { f.log.push('input-flush'); return false; });
  return { ...f, delivery, inputFacade, inputPeers };
}
