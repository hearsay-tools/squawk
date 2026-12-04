# Domain glossary

Canonical terms, their code owner, and forbidden synonyms. When prose and code disagree, code wins.

| Term | Owner | Distinguishing rule | Avoid |
| --- | --- | --- | --- |
| **Turn** | `packages/cezar/src/core/agent-runner.ts` | One unit of agent work ending with the runner's turn-end signal. | — |
| **Turn settlement** | `packages/cezar/src/workflows/run/turn-settler.ts` | Post-turn accounting of owed inputs, asks, waits, completion and workflow progression; distinct from process termination. | — |
| **Nudge** | `packages/cezar/src/workflows/run/turn-nudges.ts` | Automatic turn sent after a turn ends without done or wait (budgeted). | reminder, poke |
| **Native failure control** | `packages/cezar/src/core/harness-parity-core.testkit.ts` | Fixture controlling when a native mock fails an admitted turn. | — |
| **Native delivery control** | `packages/cezar/src/core/harness-parity-core.testkit.ts` | Fixture controlling mock rejection or held ack/response before/around admission (timing only, not turn failure). | delayed command, patched mock |
| **Attention rung** | `packages/contract/src/attention.ts` | Derived priority step (`id` for logic, `label` for display only). | attention label (as id), status |
| **Usage-limit hold** | `packages/cezar/src/runs/run-exits.ts` | `waiting` run with `autoResumeAt`, no slot/session; cleared on leaving `waiting`. | scheduled run, failed with a resume |
| **Run exit** | `packages/cezar/src/runs/run-exits.ts` | Named run-status transition table entry owned by `RunStore`. | transition (as noun), status patch |
| **Wait kind** | `packages/cezar/src/workflows/wait-kind-ids.ts` | Row key in the wait-kind table (`BUILT_IN_WAIT_KINDS` / `LEGACY_WAIT_KINDS`). | wait type, `merge` as a kind |
| **Wait engine** | `packages/cezar/src/workflows/run/wait-engine.ts` | Executes wait-kind rows (open/resolve/re-arm/cancel); wake admission and budget stay outside. | wait registry, wait manager |
| **No-progress stall** | `packages/cezar/scripts/mock-scenario.mjs` | `mock:no-progress-*` stall variants; writes `watchdog.pid` only after arming. | hang, freeze |
| **Mock scenario / Wire encoder** | `packages/cezar/scripts/mock-scenario.mjs` | Scenario defines steps; each runner mock encodes native wire frames. | — |
| **Run checkout** | `packages/cezar/src/server/run-checkout.ts` | Worktree or repo root (`worktree: false`) resolved by one module. | worktree (when `worktree: false` included), working directory |
| **Checkout intent** | `packages/cezar/src/server/run-checkout.ts` | Route operation (`read`, `mutate`, `publish`, `remove`, `open`); `read` never takes a claim or rebuilds. | mode, access level |
