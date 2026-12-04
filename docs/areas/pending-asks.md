# Pending asks

[AGENTS.md § Task routing](../../AGENTS.md#task-routing) points here. Read this page before you change or review this area.

## Read first

`packages/contract/src/pending-ask.ts`, then `packages/cezar/src/workflows/run.ts` and `workflows/run/`

## Rules

`AskQuestion.allowFreeText` defaults to true when absent. A native question that accepts only
option IDs sets it to false; its card hides Other. The answer path must visibly refuse an
unmatched answer and close the native request. Unsupported native option counts are cancelled
with a visible notice, never changed into an open question. The field stays inside `questions`
through both `askStatusFields` and `askCardOf`.

The pending ask is built once from a run's `ask.requested` events by `pending-ask.ts`. Worker routing, the cockpit card, `hsq task status` and the task webhook read it from there; the oxlint AST rule `cez/ask-requested-read-outside-projection` checks equality comparisons and case labels with `ask.requested` in `.ts` files. It does not detect a direct `event.questions` read from an already typed event without a type comparison. Callers must still use the projection; the guard cannot catch every bypass. A new field goes in the projection's two output maps, `askStatusFields` and `askCardOf`, and `pending-ask.test.ts` stops compiling until it is placed. `hsq task status` and the webhook read the `ask.requested` event, not the human wait, so a design that follows the wait misses them. `workflows/run.ts` only writes the event and opens the human wait (hearsay-tools/cezarion#1471: `context` missed the CLI and webhook).

A human wait belongs to the question its `askSeq` names (`run/human-waits.ts`). `openHumanAlias` reuses only a wait with the caller's owner: Squawk's alias shares Squawk's own wait, and an agent's question shares an agent wait not shown yet or shown for the current question. An `answered` outcome with an `askSeq` settles Squawk's own waits and leaves open only an agent's wait shown for a later question. Code that asks whether a question is pending calls `isQuestionPending`, which reads the open human wait rows (hearsay-tools/squawk#1293).

A supervised task's question stays a pending ask on the asking task and notifies its direct supervisor (`supervisorIdOf`) via an existing `source: 'lifecycle'` inbox notice (`supervisor-question-notified`, hearsay-tools/squawk#4779). Both operators (`POST /runs/:id/messages`, `POST /runs/:id/continue` with optional `askSeq`) and supervisors (`POST /:workerId/answer`, `hsq worker answer <worker-id> --ask <askSeq>`) answer through the shared core `answerPendingQuestion` operation in `workflows/run/input-delivery.ts`, which refuses a stale `askSeq` with `stale_question` and retires any unread supervisor notice once answered or closed. A supervisor's answer has no `user-message`, so its `human-input-delivered` event (`source: 'parent'`) carries the answer text in `answer`, and the asking task's card shows it.

The event that closes an ask (`human-input-delivered` or `human-ask-closed`) also records which input closed it, in its `projectionId` (`ask-closed:<askSeq>:<inputId>`; empty after an unanswered close or a live operator message). One guard, `retireStaleQueuedAnswers` in `workflows/run/pending-question-answer.ts`, applies one rule: a queued answer is stale when its ask closed and another input closed it. The close runs the guard at once; recovery, queue flushes and continuation launches run it again, so a crash between the close and its cleanup loses nothing. A stale answer is retired with one `question-answer-retired` outcome and is never delivered. The same record retires the supervisor's unread notice of a closed ask: the close does it, and recovery does it again for a notice that a crash left unread. An ask that is still open is never stale. The input that closed the ask is never stale: when a restart before its read replays it, it is delivered once as an ordinary message. A close saved before the record existed keeps its queued answer, which is delivered once. An ask-bound `POST /runs/:id/messages` that the live session does not take returns 409 `session closed` and is never queued or deferred; the cockpit then answers through `POST /runs/:id/continue` with the same `askSeq`.
