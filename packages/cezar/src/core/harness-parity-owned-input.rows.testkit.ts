import type { CellBody, HarnessGroup, HarnessRegistrar } from './harness-parity-registrar.testkit.ts';

export type DurableOpeningOutcome = 'rejected' | 'finished' | 'cancelled';
export type DurableInputMode = 'fresh' | 'continuation';

/** The owned-input part's cell bodies, which `harness-parity-owned-input.cells.testkit.ts` holds, by row id. */
export type OwnedInputCells = {
  readonly R6: (backend: string) => CellBody;
  readonly R131: (backend: string) => CellBody;
  readonly R7: (backend: string) => CellBody;
  readonly refusedAnswer: (backend: string) => CellBody;
  readonly R10: (backend: string) => CellBody;
  readonly R11: (backend: string) => CellBody;
  readonly R9: (backend: string) => CellBody;
  readonly R8: (backend: string) => CellBody;
  readonly durableOpeningAnswer: (backend: string, outcome: DurableOpeningOutcome) => CellBody;
  readonly durableLateReplyDone: (backend: string, mode: DurableInputMode) => CellBody;
  readonly durableRejectedHumanPost: (backend: string) => CellBody;
  readonly durableRejectedAgentPost: (backend: string, mode: DurableInputMode) => CellBody;
};

/** The owned-input part's groups, apart from its bodies so a registration guard loads no run engine. */
export function ownedInputGroups(cells: OwnedInputCells) {
  return {
    owned(r: HarnessRegistrar) {
      const { describeRunners, runners, it, scope } = r;
      describeRunners('owned', 'harness parity — owned input run tier', () => {
        for (const backend of runners) {
          // hearsay-tools/squawk#5226: a question card holds no delivery, so the parent's input
          // reaches the agent beside it; a live native ask still takes nothing but its answer.
          it(`${backend} R6 delivers parent input beside a question card and holds it behind a live native ask until the parent's answer`, cells.R6(backend), 60_000);

          // hearsay-tools/squawk#5226: input queued after squawk_ask opens its question card in the
          // same turn is delivered beside the open card; the card stays open for the parent's answer.
          it(`${backend} R131 input queued after squawk_ask in the same turn reaches the agent beside the open question card`, cells.R131(backend), 60_000);

          it(`${backend} R7 restart retains pending asks and input; only the parent's answer drains it`, cells.R7(backend), 60_000);

          // hearsay-tools/squawk#5226: a squawk_ask answer submits its question card at once; what a
          // refused delivery keeps owed is the card barrier's wake that carries it.
          it(`${backend} refused answer delivery keeps the answer owed live and delivers it after restart`, cells.refusedAnswer(backend), 60_000);

          it(`${backend} R10 accepted input precedes DONE but explicit termination is never prolonged`, cells.R10(backend), 60_000);

          it(`${backend} R11 post-send checkpoint failure interrupts and reports failure without dropping input`, cells.R11(backend), 60_000);

          it(`${backend} R9 continuation asks keep input queued through delayed native reply acknowledgement`, cells.R9(backend), 60_000);

          it(`${backend} R8 queued restart/starting inputs persist; disk failure emits and delivers nothing`, cells.R8(backend), 60_000);

          // HTTP server wires acknowledge prompts with HTTP replies apart from SSE turn frames.
          if (scope !== 'once' && scope.runner.facts.transport === 'http') {
            for (const outcome of ['rejected', 'finished', 'cancelled'] as const) {
              it(`${backend} ${outcome} opening answer never checkpoints an unanswered ask`, cells.durableOpeningAnswer(backend, outcome), 60_000);
            }
            for (const mode of ['fresh', 'continuation'] as const) {
              it(`${backend} ${mode} late reply acknowledgement plus DONE retries accepted input`, cells.durableLateReplyDone(backend, mode), 60_000);
            }
            it(`${backend} rejected mid-session human POST remains nonfatal`, cells.durableRejectedHumanPost(backend), 60_000);
            for (const mode of ['fresh', 'continuation'] as const) {
              it(`${backend} ${mode} rejected agent POST fails without draining more accepted input`, cells.durableRejectedAgentPost(backend, mode), 60_000);
            }
          }
        }
      });
    },
  } satisfies Readonly<Record<string, HarnessGroup>>;
}
