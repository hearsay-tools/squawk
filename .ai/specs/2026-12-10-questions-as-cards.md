# Questions as ordinary Supervisor Cards
Status: active

Approved 2026-12-10 at the design gate of hearsay-tools/squawk#5226. Slice 1 ships with it; slices 2 and 3 are hearsay-tools/squawk#5232 and hearsay-tools/squawk#5233.
Completes Supervisor Cards Slice 4 (`.ai/specs/2026-12-06-supervisor-cards.md`): "`question` joins
the `card` barrier automatically". Depends on the dock of `.ai/specs/2026-12-09-supervisor-card-views.md`
(5207, 5208) for the cockpit slice only. Replaces the rule "One human wait per run" in
`.ai/specs/2026-10-17-unified-waits.md`.

Owner decisions so far (2026-12-10): several open questions, not a refusal; no question-only
state (`pendingAsk` → `pendingAsks` rejected); a plain message answers a question only when it is
the only one open; with several open, the agent reads the message and decides what to clear.

## 1. Problem

A run holds one open agent question. A second `squawk_ask` while one is open is lost without an
error.

| Case | Today | Live probe (claude, worker `5adffe90`, `origin/main` `383e1003e`) |
|---|---|---|
| Second ask, same turn, card not shown | Replaces the first card, same `wait_id`, `ok:true` | `squawk_ask` A, then B: one card (B); only `Probe B: B1` arrived. A lost |
| Second ask after the card was shown | Returns the open wait unchanged, `ok:true`, "Asked." | `squawk_wait timer 60` + `squawk_ask` D; timer wakes; `squawk_ask` E → D's `wait_id`. E dropped |
| Native ask after a `squawk_ask` | Replaces `pendingAsk` with no close event; `supersedeOlderAskCards` auto-clears the older card | code read only |

Three campaign runs lost ~55 minutes to this (friction reports in hearsay-tools/squawk#3624,
hearsay-tools/squawk#4657, hearsay-tools/squawk#4825).

The cause is structural. Every other blocking request is a card: one record (`RunRecord.cards[]`),
one barrier wait (`kind: 'card'`, `cardIds[]`, `outcomes[]`), a kind that registers only schema,
authority, policy and submit handler. A question is a parallel model: a `human` wait per ask,
`ask.requested` with `askSeq`, the transcript fold `pendingAsk` (one slot), routing by `askSeq`,
and `question-card-bridge.ts` mirroring it into a card. The one slot is what drops questions.

## 2. Outcome

- `squawk_ask` opens one blocking `question` card through the card controller, the same path as
  `squawk_action set`. A second call opens a second card. Nothing replaces or drops a question.
- "Open questions" is the open `question` cards in `run.cards`. No question-only state.
- The agent wakes once, when the last blocking card closes, with every outcome bundled (the
  barrier rule).
- The user answers each card in the dock in any order. A parent answers each worker card.

## 3. Rules

**R1 Opening.** `squawk_ask {context, questions}` → `CardController` opens a `question` card,
`blocking: true`, `notify: 'while-open'`, with `key = ask:<hash(context, questions)>`.
- An open card with the same key → returns it (exact repeat is retry-safe). It never edits an open card.
- `CARD_OPEN_LIMIT` (5, shared with other kinds) reached → refuse `cards_full`, with `open_cards`.
- Answer shape keeps `{ ok, wait_id, open_waits }`; `wait_id` is the barrier wait. It adds `card_id`.
- The card shows at once, like every card (today a question waits for the turn end).
- Opening the card appends `ask.requested` (as today: transcript, `task.question` webhook, parent
  notice). Its `seq` is stored in the card payload as `askSeq`, so `--ask N` keeps working.

**R2 Withdraw.** The agent clears any open question card, shown or not, with `squawk_action clear`
(`cardId` or `key`) or `squawk_cancel_wait` on its card. This is the card rule; today a shown
question cannot be withdrawn (§6). A same-turn draft is revised by clear, then ask.

**R3 Answers are card submits.** Every answer closes one card and records its outcome on the barrier:
- cockpit Options and **Write a reply** on a card;
- `task_send {askSeq: N}` / `hsq worker answer <id> --ask N` → the open card with `askSeq` N;
  `stale_question` only when that card is closed;
- `task_send {cardId}` / card submit route for any card.
An answer does not wake the agent while another blocking card is open.
A human's answer restarts the automatic-wake budget, as a human message does.

**R4 Plain message** (no card, no `askSeq`: composer with no card open, `hsq task send`, Continue text):
- exactly one open blocking card and it is a `question` → submits that card with the text (today's behaviour);
- otherwise → a plain message. It closes no card and is delivered to the agent at once (human
  messages already pass the barrier). The agent decides which questions it answers, clears those
  (R2), and ends its turn; the run parks again on the remaining cards.

**R5 Native asks.** A runner-native ask (`AskUserQuestion`, Codex `requestUserInput`, OpenCode,
Antigravity) holds a live tool call that only an immediate answer ends. It opens a `question`
card with `payload.native: true`. The `question` kind's submit handler delivers a native answer at
once through the runner seam, instead of holding it for the barrier. A second native ask on a
runner with one native slot clears the first card with `resolvedBy: 'agent'` and a visible note
("replaced by a newer question"). This is the only question-specific runtime rule.

**R6 Turn end and completion.** The run parks on the barrier like for any blocking card.
`squawk_done` refuses with `blocking_card_pending` (replaces `human_question_pending` for new runs).
An open question card, like every blocking card, holds no delivery (owner decision 2026-12-10): a
worker or peer message, a routed parent answer, a parent's steer to its worker and a resolved wait
result are delivered beside it.
The agent runs a turn, the card stays open and answerable, and the run parks on the barrier again.
Only a live native ask (R5) takes nothing but its answer.

**R7 Finish and Stop** follow the card rules, with one kind policy: `question` declares
`closeOnFinish: true`, so operator Finish closes open question cards unanswered (today's question
behaviour, U18) instead of refusing. Stop clears blocking cards (`resolvedBy: 'stop'`), as for every card (§6).
A step's authored deadline closes its open question cards unanswered (`human-ask-closed`,
`reason: 'step-timeout'`), and the step fails.

**R8 Removed.** The per-ask `human` wait (`via: squawk_ask` / native), `pendingQuestion` for agent
asks, the `pendingAsk` / `pendingGateSeq` transcript fold for runtime decisions,
`supersedeOlderAskCards`, `syncQuestionCardForAsk` as a mirror, the `answeredBy <=` rule, and the
ask-card exemptions in `hasNonAskBlockingOpenCard` / `continuation-admission.ts`. Squawk's own
no-wait wait and the prose gate (a question in prose, no tool call) are not questions and keep
their `human` wait.

**R9 Projections.** Status, `task.question` webhook, parent notices, `unansweredQuestions` and the
completion gate read open `question` cards (`openCards`). The single fields (`question`,
`questionContext`) stay and name the oldest open question card.

## 4. Load-bearing guarantees

Kept:
- No open question is replaced or dropped without a record the user sees.
- The answer a turn's opening carries does not block a new question (cezarion#2397).
- The prose gate and Squawk's no-wait wait behave as today (parity U5d).
- Worker and peer messages, routed parent answers and wait results are delivered beside an open
  question, which stays open and answerable, as today (parity U19, U19p; `human.beside`).
- `--ask N` and `task_send askSeq` address the same question as today.
- Saved runs open and finish (§7).

## 5. Transitions out — an open `question` card

| From | Trigger | To | Agent wake |
|---|---|---|---|
| open | card submit / `--ask N` / Write a reply | submitted; outcome on barrier | when the barrier's last card closes |
| open, only blocking card | plain message | submitted with the text | at once |
| open, other blocking cards open | plain message | stays open | at once, with the message |
| open | worker or peer message, routed parent answer, or wait result | stays open; run parks again | at once, beside the card |
| open | parent's steer to its worker (parent decision 2026-12-10; main held it, hearsay-tools/squawk#2444) | stays open; run parks again | at once, beside the card |
| open | agent clear / `squawk_cancel_wait` | cleared (`agent`) | none |
| open | exact repeat `squawk_ask` | unchanged; same ids | none |
| open (native) | second native ask, one-slot runner | cleared, visible note | none |
| open | operator Finish | closed unanswered (`closeOnFinish`) | none |
| open | Stop | cleared (`stop`) | none |
| open | authored step deadline passes | cleared (`auto-clear`), `step-timeout` | none; the step fails |
| open | restart with no session | stays open; barrier wait re-armed; run `waiting`; an answer or Continue resumes | on answer, per above |
| open | card limit reached by other kinds | unchanged (limit only refuses new cards) | — |
| any | run history deleted | removed with the run | none |

## 6. Behaviour that changes (visible)

| Today | After | Why |
|---|---|---|
| A second ask replaces or is dropped | A second card | The issue |
| A shown question cannot be withdrawn by the agent | The agent can clear it | R4 needs it; same as every card |
| A question shows at the turn end | It shows at once | Card rule; the user may answer mid-turn, delivered at the next model step (cards §Table 1a) |
| Stop leaves the question pending | Stop clears it | Card rule |
| `human_question_pending` | `blocking_card_pending` | One completion obligation |

## 7. Saved data

- `RunRecord.cards` and the `card` wait already exist; no new fields except `payload.native`
  (optional) and the `question` kind's `closeOnFinish` (code, not data).
- **A run saved with an open ask** (an agent `human` wait with `askSeq`, or a transcript
  `ask.requested` with no close): at load or recovery, convert it once into an open `question`
  card on the barrier (the bridge's builder does this today) and close the old wait with
  `reason: 'converted'`. An ask whose accepted answer is still owed to the agent is answered, not
  open: it stays on its path, and recovery delivers that answer. The `pendingAsk` fold stays only as the reader for this conversion.
- The conversion survives an interruption at any step: the card is saved on its barrier before
  the old wait closes (in a full wait list, one commit closes the wait and opens the barrier in
  its slot), and its id is deterministic, so a later pass finds it. A card an older version saved
  as `submitting` is settled first: `submitted` when its answer reached the agent, else open on
  the barrier.
- Old transcripts where a newer ask silently replaced an older one: the conversion takes the fold's
  answer (the newest), as today. No question is resurrected.
- No compatibility aliases beyond reading saved runs (repo rule).

## 8. Defaults, cost, authority

No new settings. Authority unchanged: `question` is `supervisor` (human on roots, direct parent on
workers). Cost: no extra wakes (answers are bundled; a plain message wakes once, as today).

## 9. Alternatives rejected

- Refuse a second ask — forces one question at a time; the card model already holds several.
- `pendingAsk` → `pendingAsks` — keeps the parallel model and widens it (owner, 2026-12-10).
- An ask-less second card — two answer paths for one tool.
- Append to the open card — changes a card the user is reading; 4-question cap.

## 10. Slices

1. **Server.** R1–R9 and §7: `squawk_ask` on the controller, `question` kind policy
   (`closeOnFinish`, native submit), answers and `--ask N` by card, R4 plain message, removal of
   the per-ask wait and the mirror, saved-run conversion, `squawk_ask` / `squawk_cancel_wait`
   descriptions, unified-waits and supervisor-cards spec rule lines.
   Tests: the issue's two cases, exact repeat, clear then ask, bundled wake, R4 both branches,
   Finish, Stop, recovery with no session, saved-run conversion, parent `--ask N` on either card,
   `cards_full`. Parity cells that pin the old rule are rewritten.
2. **Cockpit** (after 5208). One dock link and one answer draft per question card; Write a reply
   submits its card; a composer message with several open goes as a plain message (R4). Browser
   E2E: two questions, desktop and 360 × 640, light and dark.
3. **Native runners.** R5 on claude, codex, opencode, antigravity: answers routed by card;
   visible supersede; live acceptance on each runner (repo rule for runner changes).

Slice 1 fixes the silent loss. Until slice 2, the cockpit card stack shows every question card
(Supervisor Cards §5 today).

## 11. Acceptance criteria (replace the issue's)

- A second `squawk_ask` with different questions, before or after the first is shown, opens a
  second open `question` card; neither is replaced or dropped.
- An exact repeat returns the open card's ids.
- With two open question cards, the agent wakes once with both answers.
- A plain message answers the only open question; with several open it reaches the agent as a
  message and the cards stay open; the agent can clear a shown question card.
- No question-only open-state remains: open questions are read from `run.cards`.
- A run saved with an open ask opens and is answerable after the upgrade.
- Unit tests in `packages/cezar/src/workflows/run/` cover the cases above and fail on the parent commit.
- The `squawk_ask` description says several questions may be open and the agent wakes when all are answered or cleared.
- `npm run prepr` passes on each slice.
