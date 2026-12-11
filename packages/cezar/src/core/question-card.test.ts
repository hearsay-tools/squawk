// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import '../core-registries.testkit.ts';
import { describe, expect, it } from 'vitest';
import { ASK_LIMITS } from '@open-mercato/cezar-contract/ask-schema';
import { cardUiDescriptorSchema, validateCardPolicy, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { cardKind, CardSubmitRefusalError } from './card-kind-registry.ts';
import {
  formatQuestionCardAnswers,
  questionCardInputSchema,
  questionCardKind,
  questionFieldId,
} from './question-card.ts';
import { OPERATOR_ACTOR } from './task-actor-policy.ts';

const CARD_OPEN: SupervisorCard['phase'] = 'open';

const baseCard = (over: Partial<SupervisorCard> = {}): SupervisorCard => ({
  id: '00000000-0000-4000-8000-000000000101',
  kind: 'question',
  authority: 'supervisor',
  blocking: true,
  notify: 'while-open',
  phase: CARD_OPEN,
  title: 'Deploy target',
  payload: {},
  createdAt: '2026-12-08T00:00:00.000Z',
  updatedAt: '2026-12-08T00:00:00.000Z',
  createdByRunId: 'run-1',
  ...over,
});

describe('questionCardKind', () => {
  it('registers on CardKindRegistry with supervisor authority and rejects notify: never', () => {
    const def = cardKind('question');
    expect(def).toBe(questionCardKind);
    expect(def?.authority).toBe('supervisor');
    expect(def?.defaultBlocking).toBe(true);
    expect(def?.defaultNotify).toBe('while-open');
    expect(validateCardPolicy({ blocking: true, notify: 'while-open' }, def)).toEqual({ ok: true });
    expect(validateCardPolicy({ blocking: false, notify: 'while-open' }, def)).toEqual({ ok: true });
    expect(validateCardPolicy({ blocking: false, notify: 'always' }, def)).toEqual({ ok: true });
    expect(validateCardPolicy({ blocking: false, notify: 'never' }, def)).toMatchObject({ ok: false, code: 'invalid_card_policy' });
    expect(validateCardPolicy({ blocking: true, notify: 'never' }, def)).toMatchObject({ ok: false, code: 'invalid_card_policy' });
    expect(validateCardPolicy({ blocking: true, notify: 'always' }, def)).toMatchObject({ ok: false, code: 'invalid_card_policy' });
  });

  it('preserves ASK_LIMITS validation for 1..4 dynamic questions', () => {
    const valid = questionCardInputSchema.safeParse({
      questions: [
        { header: 'Env', question: 'Where should we deploy?', options: [{ label: 'Staging' }, { label: 'Prod' }] },
        { header: 'Checks', question: 'Which checks?', options: [{ label: 'Unit' }, { label: 'E2E' }], multiSelect: true },
        { header: 'Owner', question: 'Who is on call?' },
      ],
      askSeq: 4,
    });
    expect(valid.success).toBe(true);

    expect(questionCardInputSchema.safeParse({ questions: [] }).success).toBe(false);
    expect(questionCardInputSchema.safeParse({
      questions: [{ header: 'HeaderTooLongForLimit', question: 'Q?' }],
    }).success).toBe(false);
    expect(questionCardInputSchema.safeParse({
      questions: [{ header: 'OneOpt', question: 'Q?', options: [{ label: 'Only' }] }],
    }).success).toBe(false);
    expect(questionCardInputSchema.safeParse({
      questions: Array.from({ length: ASK_LIMITS.questions + 1 }, (_, i) => ({ header: `Q${i}`, question: `Question ${i}?` })),
    }).success).toBe(false);
    expect(questionCardInputSchema.safeParse({
      questions: [{ header: 'Long', question: 'x'.repeat(ASK_LIMITS.question + 1) }],
    }).success).toBe(false);
  });

  it('projects single_select, multi_select, and open text CardFields and D1 submit labels', () => {
    const input = questionCardInputSchema.parse({
      questions: [
        { id: 'env', header: 'Env', question: 'Target environment?', options: [{ label: 'Staging', description: 'Safe' }, { label: 'Prod' }] },
        { header: 'Checks', question: 'Which suites?', options: [{ label: 'Unit' }, { label: 'E2E' }], multiSelect: true, allowFreeText: false },
        { header: 'Notes', question: 'Any rollout notes?' },
      ],
    });
    const blockingUi = questionCardKind.describeUi(input, {
      run: { id: 'run-1', status: RUN_STATUS.waiting, archived: false, branch: undefined },
      card: baseCard({ blocking: true, notify: 'while-open' }),
    });
    expect(cardUiDescriptorSchema.safeParse(blockingUi).success).toBe(true);
    expect(blockingUi.submitLabel).toBe('Answer');
    expect(blockingUi.tabLabel).toBe('Question');
    expect(blockingUi.view).toBeUndefined();
    expect(blockingUi.fields).toMatchObject([
      { id: 'q_0', type: 'single_select', header: 'Env', allowFreeText: true, required: true },
      { id: 'q_1', type: 'multi_select', header: 'Checks', allowFreeText: false, required: true },
      { id: 'q_2', type: 'text', header: 'Notes', multiline: true, required: true },
    ]);

    const linkedInput = questionCardInputSchema.parse({
      questions: input.questions,
      askSeq: 4,
      askRequestId: 'ask-req-4',
    });
    const linkedUi = questionCardKind.describeUi(linkedInput, {
      run: { id: 'run-1', status: RUN_STATUS.waiting, archived: false, branch: undefined },
      card: baseCard({ blocking: true, notify: 'while-open' }),
    });
    expect(cardUiDescriptorSchema.safeParse(linkedUi).success).toBe(true);
    expect(linkedUi.view).toEqual({ id: 'question' });
    expect(linkedUi.tabLabel).toBe('Question');

    const settledUi = questionCardKind.describeUi(input, {
      run: { id: 'run-1', status: RUN_STATUS.done, archived: false, branch: undefined },
      card: baseCard({ blocking: false, notify: 'always' }),
    });
    expect(settledUi.submitLabel).toBe('Answer & continue');
  });

  it('formats canonical <header>: <answer> lines and rejects missing or disallowed answers', async () => {
    const input = questionCardInputSchema.parse({
      questions: [
        { id: 'q_1', header: 'Env', question: 'Target?', options: [{ label: 'Staging' }, { label: 'Prod' }], allowFreeText: false },
        { id: 'q_1', header: 'Suites', question: 'Suites?', options: [{ label: 'Unit' }, { label: 'E2E' }], multiSelect: true },
        { header: 'Owner', question: 'Who owns it?' },
      ],
      askSeq: 9,
    });
    const result = await questionCardKind.execute({
      runId: 'run-1',
      card: baseCard({ payload: input }),
      input,
      submit: { q_0: 'Staging', q_1: ['Unit', 'E2E'], q_2: 'Alice', additionalComment: 'Roll out at 10:00' },
      actor: OPERATOR_ACTOR,
      submitToken: '00000000-0000-4000-8000-000000000102',
    });
    expect(result.outcomeSummary).toBe('Env: Staging\nSuites: Unit, E2E\nOwner: Alice\n\nAdditional comments:\nRoll out at 10:00');
    expect(result.outcomeData).toMatchObject({
      answers: { q_0: 'Staging', q_1: ['Unit', 'E2E'], q_2: 'Alice' },
      additionalComment: 'Roll out at 10:00',
      askSeq: 9,
    });
    expect(formatQuestionCardAnswers(input.questions, { [questionFieldId(0)]: 'Prod', q_1: ['Unit'], q_2: 'Bob' }))
      .toBe('Env: Prod\nSuites: Unit\nOwner: Bob');

    await expect(questionCardKind.execute({
      runId: 'run-1',
      card: baseCard({ payload: input }),
      input,
      submit: { q_0: 'Staging', q_1: ['Unit'] },
      actor: OPERATOR_ACTOR,
      submitToken: '00000000-0000-4000-8000-000000000103',
    })).rejects.toMatchObject({ code: 'invalid_request', status: 400 } satisfies Partial<CardSubmitRefusalError>);

    await expect(questionCardKind.execute({
      runId: 'run-1',
      card: baseCard({ payload: input }),
      input,
      submit: { q_0: 'Canary', q_1: ['Unit'], q_2: 'Alice' },
      actor: OPERATOR_ACTOR,
      submitToken: '00000000-0000-4000-8000-000000000104',
    })).rejects.toMatchObject({ code: 'invalid_request', status: 400 } satisfies Partial<CardSubmitRefusalError>);

    // Preserve exact whitespace-bearing option labels when allowFreeText is false.
    const wsInput = questionCardInputSchema.parse({
      questions: [
        { header: 'Mode', question: 'Pick?', options: [{ label: ' Fast ' }, { label: 'Safe' }], allowFreeText: false },
        { header: 'Tags', question: 'Tags?', options: [{ label: ' alpha ' }, { label: 'beta' }], multiSelect: true, allowFreeText: false },
      ],
    });
    const wsResult = await questionCardKind.execute({
      runId: 'run-1',
      card: baseCard({ payload: wsInput }),
      input: wsInput,
      submit: { q_0: ' Fast ', q_1: [' alpha ', 'beta'] },
      actor: OPERATOR_ACTOR,
      submitToken: '00000000-0000-4000-8000-000000000105',
    });
    expect(wsResult.outcomeData?.answers).toEqual({ q_0: ' Fast ', q_1: [' alpha ', 'beta'] });
  });

  it('delivers live native question answers immediately and maps stale/refused/closed states', async () => {
    const input = questionCardInputSchema.parse({
      questions: [{ header: 'Env', question: 'Target?', options: [{ label: 'Staging' }, { label: 'Prod' }] }],
      askSeq: 3,
      askRequestId: 'native-req-1',
      native: true,
    });
    const runExecute = (answerNativeQuestion: NonNullable<NonNullable<Parameters<typeof questionCardKind.execute>[0]['services']>['answerNativeQuestion']>) =>
      questionCardKind.execute({
        runId: 'run-1',
        card: baseCard({ payload: input }),
        input,
        submit: { q_0: 'Prod' },
        actor: OPERATOR_ACTOR,
        submitToken: '00000000-0000-4000-8000-000000000106',
        services: {
          createTask: () => { throw new Error('unused'); },
          findRunByClientRequestId: () => undefined,
          answerNativeQuestion,
        },
      });

    const deliveredCalls: Array<[string, string, string]> = [];
    const delivered = await runExecute((runId, reqId, answer) => {
      deliveredCalls.push([runId, reqId, answer]);
      return { status: 'delivered' };
    });
    expect(deliveredCalls).toEqual([['run-1', 'native-req-1', 'Env: Prod']]);
    expect(delivered.immediateDelivery).toBe(true);
    expect(delivered.outcomeSummary).toBe('Env: Prod');

    const closed = await runExecute(() => ({ status: 'no_live_session' }));
    expect(closed.immediateDelivery).toBeUndefined();
    expect(closed.outcomeSummary).toBe('Env: Prod');

    await expect(runExecute(() => ({ status: 'stale' }))).rejects.toMatchObject({
      code: 'stale_question',
      status: 409,
      mutated: false,
    } satisfies Partial<CardSubmitRefusalError>);

    await expect(runExecute(() => ({ status: 'refused', error: 'busy' }))).rejects.toMatchObject({
      code: 'incompatible_state',
      status: 409,
      mutated: false,
    } satisfies Partial<CardSubmitRefusalError>);
  });
});
