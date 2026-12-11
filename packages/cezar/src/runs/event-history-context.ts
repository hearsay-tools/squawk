import { advancePendingHumanAsk } from '@open-mercato/cezar-contract/ask';
import type { RunHistoryEvent } from '@open-mercato/cezar-contract/events';
import { askPayloadOf } from '@open-mercato/cezar-contract/pending-ask';
import { permissionRequestedSchema } from '@open-mercato/cezar-contract/permissions';

import { AgentItemsContextTracker } from './event-history-agent-context.ts';

interface ContextTracker {
  observe(event: RunHistoryEvent): void;
  events(): Iterable<RunHistoryEvent>;
}

class SnapshotContextTracker implements ContextTracker {
  private latest: RunHistoryEvent | undefined;

  constructor(private readonly matches: (event: RunHistoryEvent) => boolean) {}

  observe(event: RunHistoryEvent): void {
    if (this.matches(event)) this.latest = event;
  }

  events(): RunHistoryEvent[] {
    return this.latest ? [this.latest] : [];
  }
}

class AskContextTracker implements ContextTracker {
  pending: RunHistoryEvent | undefined;

  observe(event: RunHistoryEvent): void {
    // Agent/lifecycle input and refused human attempts do not answer a question.
    this.pending = advancePendingHumanAsk(this.pending, event);
  }

  events(): RunHistoryEvent[] {
    return this.pending ? [this.pending] : [];
  }
}

const ASK_SETTLE_TYPES: ReadonlySet<string> = new Set(['human-ask-closed', 'human-input-delivered']);

/** The `ask.requested` events of the run's open `question` cards (`squawk_ask` questions live in
 *  their cards, hearsay-tools/squawk#5226): the cockpit pins one even far above the newest page.
 *  Each retained ask keeps its settle events too (a recovery `converted` close moves a saved ask
 *  onto its card), so the cockpit folds the ask as it does over the full transcript. */
class QuestionCardAskContextTracker implements ContextTracker {
  private readonly retained: RunHistoryEvent[] = [];
  private readonly retainedAskSeqs = new Set<number>();

  constructor(private readonly askSeqs: ReadonlySet<number>) {}

  observe(event: RunHistoryEvent): void {
    if (this.askSeqs.has(event.seq) && askPayloadOf(event)) {
      this.retained.push(event);
      this.retainedAskSeqs.add(event.seq);
    } else if (ASK_SETTLE_TYPES.has(event.type) && typeof event.askSeq === 'number' && this.retainedAskSeqs.has(event.askSeq)) {
      this.retained.push(event);
    }
  }

  events(): RunHistoryEvent[] {
    return this.retained;
  }
}

class AskRoutingContextTracker implements ContextTracker {
  /** The pending ask's latest routing transition (hearsay-tools/cezarion#505). */
  private routing: RunHistoryEvent | undefined;

  constructor(private readonly ask: AskContextTracker) {}

  observe(event: RunHistoryEvent): void {
    if ((event.type === 'worker-question-routed' || event.type === 'supervisor-question-notified' || event.type === 'worker-question-fallback' || event.type === 'worker-question-undelivered') && event.askSeq === this.ask.pending?.seq) {
      this.routing = event;
    }
  }

  events(): RunHistoryEvent[] {
    return this.ask.pending && this.routing?.askSeq === this.ask.pending.seq ? [this.routing] : [];
  }
}

/** A resolution or a session or turn boundary ends a pending permission request. */
class PermissionContextTracker implements ContextTracker {
  private readonly pending = new Map<string, RunHistoryEvent>();

  observe(event: RunHistoryEvent): void {
    if (event.type === 'permission.requested') {
      const { seq: _seq, ts: _ts, stepId: _stepId, ...payload } = event;
      if (permissionRequestedSchema.safeParse(payload).success) this.pending.set(event.requestId as string, event);
    } else if (event.type === 'permission.resolved' && typeof event.requestId === 'string') {
      this.pending.delete(event.requestId);
    } else if (event.type === 'session.ended' || event.type === 'session.started' || event.type === 'turn.completed') {
      this.pending.clear();
    }
  }

  events(): Iterable<RunHistoryEvent> {
    return this.pending.values();
  }
}

export class BoundaryContextTracker implements ContextTracker {
  turn = 0;
  private readonly retained: RunHistoryEvent[] = [];

  observe(event: RunHistoryEvent): void {
    if (event.type === 'user-message' || event.type === 'turn.started') {
      this.turn += 1;
      this.retained.push(event);
    } else if (event.type === 'turn.completed' || event.type === 'session.ended' || event.type === 'session.error') {
      this.retained.push(event);
    }
  }

  pruneBefore(earliest: number): void {
    const firstRetained = this.retained.findIndex(({ seq }) => seq >= earliest);
    if (firstRetained === -1) this.retained.length = 0;
    else if (firstRetained > 0) this.retained.splice(0, firstRetained);
  }

  events(): RunHistoryEvent[] {
    return this.retained;
  }
}

/** Preserve observation and merge order, including pruning before boundaries are collected.
 *  `questionAskSeqs`: the `askSeq` of each open `question` card (`openQuestionCardAskSeqs`). */
export function createContextTrackers(questionAskSeqs: readonly number[] = []): ContextTracker {
  const ask = new AskContextTracker();
  const questionCards = new QuestionCardAskContextTracker(new Set(questionAskSeqs));
  const permissions = new PermissionContextTracker();
  const routing = new AskRoutingContextTracker(ask);
  const browser = new SnapshotContextTracker(event => event.type === 'preview.agent-browser');
  const plan = new SnapshotContextTracker(event => event.type === 'plan.updated' || (event.type === 'tool-call' && event.tool === 'TodoWrite'));
  const boundaries = new BoundaryContextTracker();
  const agents = new AgentItemsContextTracker(boundaries);
  const observers = [ask, questionCards, permissions, routing, browser, plan, boundaries, agents];
  const collectors = [plan, browser, ask, questionCards, permissions, routing, boundaries, agents];

  return {
    observe(event) {
      for (const tracker of observers) tracker.observe(event);
    },
    events() {
      agents.pruneSettledHistory();
      return collectors.flatMap(tracker => [...tracker.events()]);
    },
  };
}
