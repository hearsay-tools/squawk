/**
 * Supervisor cards topic of the run store (spec 2026-12-06-supervisor-cards).
 * `RunStore` exposes this narrow topic as `store.cards`.
 */
import { supervisorCardSchema, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import type { RunRecord } from '@open-mercato/cezar-contract';
import type { CommitSource } from './run-persistence.ts';

export interface CardsState {
  record(id: string): RunRecord | undefined;
  missingRunError(id: string): Error;
  commitIndex(staged: Map<string, RunRecord | null>, source?: CommitSource): void;
}

export class RunCardsTopic {
  constructor(private readonly state: CardsState) {}

  /** Atomic durable write for a run's supervisor cards. */
  commit(id: string, cards: readonly SupervisorCard[]): void {
    const run = this.state.record(id);
    if (!run) throw this.state.missingRunError(id);
    const parsed = cards.map(card => supervisorCardSchema.parse(card));
    this.state.commitIndex(new Map([[id, { ...run, cards: parsed.length > 0 ? parsed : undefined }]]));
  }
}
