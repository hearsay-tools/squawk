/**
 * Supervisor cards topic of the run store (spec 2026-12-06-supervisor-cards).
 * `RunStore` exposes this narrow topic as `store.cards`.
 */
import { CARD_LIMITS, supervisorCardSchema, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import type { RunRecord } from '@open-mercato/cezar-contract';
import { redactDeepWith } from '../core/secret-redaction.ts';
import type { CommitSource } from './run-persistence.ts';

export interface CardsState {
  record(id: string): RunRecord | undefined;
  missingRunError(id: string): Error;
  redactText(text: string): string;
  commitIndex(staged: Map<string, RunRecord | null>, source?: CommitSource): void;
}

/** Scrub secrets from a supervisor card's free-text and payload fields before persistence. */
export function redactSupervisorCard(card: SupervisorCard, redact: (text: string) => string): SupervisorCard {
  const title = redact(card.title).slice(0, CARD_LIMITS.title);
  const key = card.key !== undefined ? redact(card.key).slice(0, CARD_LIMITS.key) : undefined;
  const context = card.context !== undefined ? redact(card.context).slice(0, CARD_LIMITS.context) : undefined;
  const outcomeSummary = card.outcomeSummary !== undefined ? redact(card.outcomeSummary).slice(0, CARD_LIMITS.outcomeSummary) : undefined;
  const payload = redactDeepWith(card.payload, redact);
  const submittedValues = card.submittedValues !== undefined ? redactDeepWith(card.submittedValues, redact) : undefined;
  const outcomeData = card.outcomeData !== undefined ? redactDeepWith(card.outcomeData, redact) : undefined;
  return {
    ...card,
    title,
    ...(key !== undefined ? { key } : {}),
    ...(context !== undefined ? { context } : {}),
    ...(outcomeSummary !== undefined ? { outcomeSummary } : {}),
    payload,
    ...(submittedValues !== undefined ? { submittedValues } : {}),
    ...(outcomeData !== undefined ? { outcomeData } : {}),
  };
}

export class RunCardsTopic {
  constructor(private readonly state: CardsState) {}

  /** Atomic durable write for a run's supervisor cards, scrubbing secrets before persistence. */
  commit(id: string, cards: readonly SupervisorCard[]): SupervisorCard[] {
    const run = this.state.record(id);
    if (!run) throw this.state.missingRunError(id);
    const redact = (text: string) => this.state.redactText(text);
    const parsed = cards.map(card => supervisorCardSchema.parse(redactSupervisorCard(supervisorCardSchema.parse(card), redact)));
    this.state.commitIndex(new Map([[id, { ...run, cards: parsed.length > 0 ? parsed : undefined }]]));
    return parsed;
  }
}
