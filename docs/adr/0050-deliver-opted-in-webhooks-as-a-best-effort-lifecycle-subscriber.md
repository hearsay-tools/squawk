# Deliver opted-in webhooks as a best-effort lifecycle subscriber

Task webhooks are explicit per-run subscriptions. A run with the task option `webhooks` on reports to every
project webhook that has task notifications on, for the states that webhook selects. A project once had one webhook target;
hearsay-tools/cezarion#1639 replaced it with a list. A legacy single `webhook` key reads as one
webhook in that list. One subscriber to the store's run lifecycle (`store.lifecycle`) derives
selected attention-state transitions rather than observing every lifecycle call site: it compares
the state of each `run.updated`'s `before` with the record's, and a run created opted in announces
itself on `run.created`. The lifecycle replays nothing and a load publishes nothing, so a restart
reports no run that did not change. Attach it before recovery so the transitions recovery writes
are not missed.

## Consequences

Deliveries use an ordered queue per run and per webhook, with a timeout and bounded retries.
A slow or failing webhook does not delay another. Failure records
an outcome but never drives task settlement. The queue is in memory; a restart can lose pending
deliveries. This is best-effort notification, not a durable outbox or exactly-once guarantee.

The API exposes whether a token is set, not its value. The settings form omits an empty token
field, so the stored token stays. In the API, an omitted token keeps the stored one and
`token: ""` removes it. A webhook can also be exposed to agents. An agent report is a
separate on-demand delivery through such a webhook; agents never see its URL or token. Selected-state filters belong to the plugin, and the question projection comes from
core; a raw waiting status does not alone mean a reportable human question.

Webhooks is an external plugin ([ADR 0088](0088-unbundle-webhooks.md)). Implementation and coverage: [hearsay-tools/squawk-plugin-webhooks](https://github.com/hearsay-tools/squawk-plugin-webhooks), in `src/webhook.ts`, `src/saved.ts` and `src/screen/webhooks-section.tsx`, with `test/webhook.test.ts` and `test/settings-api.test.ts`. The task states that a delivery reports come from core: [attention.ts](../../packages/contract/src/attention.ts).
