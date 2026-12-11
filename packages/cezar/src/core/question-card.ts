import { z } from 'zod';
import {
  ASK_LIMITS,
  askRequestSchema,
  type AskQuestion,
} from '@open-mercato/cezar-contract/ask-schema';
import {
  CARD_OUTCOME_SUMMARY_MAX,
  type CardField,
  type CardUiDescriptor,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import {
  CardSubmitRefusalError,
  registerCardKind,
  type CardExecuteContext,
  type CardKindDefinition,
  type CardUiContext,
} from './card-kind-registry.ts';

/**
 * Built-in `question` supervisor card kind (`.ai/specs/2026-12-06-supervisor-cards.md` §1, §4, §5, Slice 4).
 *
 * Reuses `askRequestSchema` / `ASK_LIMITS` so structured questions asked via `squawk_ask` or
 * `squawk_action` share one validation schema, declarative field projection, and canonical
 * `<header>: <answer>` formatting.
 */

const SETTLED_CONTINUABLE_STATUSES = new Set(['done', 'review', 'failed']);

export const questionCardInputSchema = z.object({
  context: askRequestSchema.shape.context,
  questions: askRequestSchema.shape.questions,
  askSeq: z.number().int().positive().optional(),
  askRequestId: z.string().min(1).max(128).optional(),
  /** A runner-native ask (`AskUserQuestion`, `requestUserInput`): its live tool call takes the answer. */
  native: z.literal(true).optional(),
}).strict();
export type QuestionCardInput = z.infer<typeof questionCardInputSchema>;

const questionAnswerValueSchema = z.union([
  z.string().max(ASK_LIMITS.context),
  z.array(z.string().max(ASK_LIMITS.context)).max(ASK_LIMITS.maxOptions + 2),
]);

export const questionCardSubmitSchema = z.record(
  z.string().min(1).max(ASK_LIMITS.id),
  questionAnswerValueSchema,
);
export type QuestionCardSubmit = z.infer<typeof questionCardSubmitSchema>;

/** Return the positive `askSeq` stored on an ask-linked `question` card, if any. */
export function questionCardAskSeq(card: Pick<SupervisorCard, 'kind' | 'payload'>): number | undefined {
  if (card.kind !== 'question') return undefined;
  const raw = card.payload?.askSeq;
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined;
}

/** A runner-native ask's card: its answer goes to the live tool call (hearsay-tools/squawk#5233). */
export function isNativeQuestionCard(card: Pick<SupervisorCard, 'kind' | 'payload'>): boolean {
  return card.kind === 'question' && card.payload?.native === true;
}

/** Collision-free positional form field identifier for one question in a `question` card. */
export function questionFieldId(index: number): string {
  return `q_${index}`;
}

/** Project one `AskQuestion` onto the shared declarative `CardField` union (§5). */
export function questionToCardField(question: AskQuestion, index: number): CardField {
  const id = questionFieldId(index);
  if (!question.options) {
    return {
      id,
      type: 'text',
      label: question.question,
      header: question.header,
      placeholder: 'Write your answer…',
      multiline: true,
      required: true,
    };
  }
  const options = question.options.map((option) => ({
    value: option.label,
    label: option.label,
    ...(option.description !== undefined ? { description: option.description } : {}),
  }));
  if (question.multiSelect) {
    return {
      id,
      type: 'multi_select',
      label: question.question,
      header: question.header,
      options,
      allowFreeText: question.allowFreeText !== false,
      required: true,
    };
  }
  return {
    id,
    type: 'single_select',
    label: question.question,
    header: question.header,
    options,
    allowFreeText: question.allowFreeText !== false,
    required: true,
  };
}

function lookupRawAnswer(
  submit: QuestionCardSubmit,
  questions: readonly AskQuestion[],
  question: AskQuestion,
  index: number,
): string | string[] | undefined {
  const fieldId = questionFieldId(index);
  if (submit[fieldId] !== undefined) return submit[fieldId];
  const uniqueId = question.id !== undefined && questions.filter((entry) => entry.id === question.id).length === 1;
  if (uniqueId && submit[question.id!] !== undefined) return submit[question.id!];
  const uniqueHeader = questions.filter((entry) => entry.header === question.header).length === 1;
  if (uniqueHeader && submit[question.header] !== undefined) return submit[question.header];
  if (submit[String(index)] !== undefined) return submit[String(index)];
  return undefined;
}

function normalizeQuestionAnswer(
  question: AskQuestion,
  raw: string | string[] | undefined,
): string | string[] {
  const optionLabels = question.options ? new Set(question.options.map((option) => option.label)) : undefined;
  const allowFreeText = question.allowFreeText !== false;

  if (question.options && question.multiSelect) {
    const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
    const cleaned = [...new Set(
      list
        .map((item) => (optionLabels?.has(item) ? item : item.trim()))
        .filter((item) => item.length > 0),
    )];
    if (cleaned.length === 0) {
      throw new CardSubmitRefusalError('invalid_request', `Answer is required for "${question.header}".`, { status: 400 });
    }
    if (!allowFreeText && optionLabels) {
      const invalid = cleaned.find((item) => !optionLabels.has(item));
      if (invalid !== undefined) {
        throw new CardSubmitRefusalError('invalid_request', `Option "${invalid}" is not allowed for "${question.header}".`, { status: 400 });
      }
    }
    return cleaned;
  }

  const text = typeof raw === 'string'
    ? (optionLabels?.has(raw) ? raw : raw.trim())
    : Array.isArray(raw)
      ? raw.map((item) => (optionLabels?.has(item) ? item : item.trim())).filter(Boolean).join(', ')
      : '';
  if (!text) {
    throw new CardSubmitRefusalError('invalid_request', `Answer is required for "${question.header}".`, { status: 400 });
  }
  if (question.options && !allowFreeText && optionLabels && !optionLabels.has(text)) {
    throw new CardSubmitRefusalError('invalid_request', `Option "${text}" is not allowed for "${question.header}".`, { status: 400 });
  }
  return text;
}

/** Format structured answers as canonical `<header>: <answer>` lines matching `formatAskPayload` / `worker answer`. */
export function formatQuestionCardAnswers(
  questions: readonly AskQuestion[],
  answers: Readonly<Record<string, string | string[]>>,
  additionalComment?: string,
): string {
  const lines = questions.map((question, index) => {
    const key = questionFieldId(index);
    const value = answers[key];
    const formatted = Array.isArray(value) ? value.join(', ') : (value ?? '');
    return `${question.header}: ${formatted}`;
  });
  const note = additionalComment?.trim();
  return note ? `${lines.join('\n')}\n\nAdditional comments:\n${note}` : lines.join('\n');
}

function submitLabelFor(ctx: CardUiContext): string {
  return ctx.card.notify === 'always' && SETTLED_CONTINUABLE_STATUSES.has(ctx.run.status)
    ? 'Answer & continue'
    : 'Answer';
}

/** Validate and format a `question` card submission synchronously (shared by execute and crash recovery). */
export function resolveQuestionCardOutcome(
  input: QuestionCardInput,
  submit: QuestionCardSubmit,
): { outcomeSummary: string; outcomeData: Record<string, unknown> } {
  const answers: Record<string, string | string[]> = {};
  for (const [index, question] of input.questions.entries()) {
    const key = questionFieldId(index);
    answers[key] = normalizeQuestionAnswer(question, lookupRawAnswer(submit, input.questions, question, index));
  }
  const rawComment = submit.additionalComment;
  const additionalComment = typeof rawComment === 'string' && rawComment.trim().length > 0
    ? rawComment.trim()
    : undefined;
  const formatted = formatQuestionCardAnswers(input.questions, answers, additionalComment);
  return {
    outcomeSummary: formatted.slice(0, CARD_OUTCOME_SUMMARY_MAX),
    outcomeData: {
      answers,
      ...(formatted.length > CARD_OUTCOME_SUMMARY_MAX ? { formattedAnswer: formatted } : {}),
      ...(additionalComment !== undefined ? { additionalComment } : {}),
      ...(input.askSeq !== undefined ? { askSeq: input.askSeq } : {}),
    },
  };
}

export const questionCardKind: CardKindDefinition<QuestionCardInput, QuestionCardSubmit> = {
  kind: 'question',
  authority: 'supervisor',
  allowBlocking: true,
  allowNonBlocking: true,
  allowedNotify: ['while-open', 'always'],
  defaultBlocking: true,
  defaultNotify: 'while-open',
  closeOnFinish: true,
  inputSchema: questionCardInputSchema,
  submitSchema: questionCardSubmitSchema,
  describeUi(input: QuestionCardInput, ctx: CardUiContext): CardUiDescriptor {
    return {
      fields: input.questions.map((question, index) => questionToCardField(question, index)),
      ...(input.askRequestId !== undefined ? { view: { id: 'question' } } : {}),
      tabLabel: 'Question',
      submitLabel: submitLabelFor(ctx),
      dismissLabel: 'Dismiss',
    };
  },
  async execute(ctx: CardExecuteContext<QuestionCardInput, QuestionCardSubmit>) {
    const outcome = resolveQuestionCardOutcome(ctx.input, ctx.submit);
    if (ctx.input.native !== true || ctx.input.askRequestId === undefined || !ctx.services?.answerNativeQuestion) {
      return outcome;
    }
    const formatted = typeof outcome.outcomeData.formattedAnswer === 'string'
      ? outcome.outcomeData.formattedAnswer
      : outcome.outcomeSummary;
    const delivery = ctx.services.answerNativeQuestion(ctx.runId, ctx.input.askRequestId, formatted);
    if (delivery.status === 'delivered') return { ...outcome, immediateDelivery: true as const };
    if (delivery.status === 'no_live_session') return outcome;
    if (delivery.status === 'stale') {
      throw new CardSubmitRefusalError('stale_question', 'Native question is no longer active on this session.', { status: 409 });
    }
    throw new CardSubmitRefusalError('incompatible_state', delivery.error, { status: 409 });
  },
};

export function registerQuestionCardKind(): void {
  registerCardKind(questionCardKind);
}
