# Agent runner protocol

Normative contract for Squawk agent runners and wire parity. When this document and code disagree, code wins (`packages/cezar/src/core/runner-definition.ts`, `packages/cezar/src/core/agent-runner.ts`, `packages/cezar/src/core/runner-facts.ts`, `packages/cezar/src/core/ui-events.ts`).

## 1. Runner seam and events

- Every runner is a self-contained folder under `packages/cezar/src/runners/<id>/`, importing core only through `@hearsay-tools/squawk/plugin` (enforced by `cez/runner-core-import`, `cez/runner-folder-escape`, `cez/layer-import`).
- New consumers read v2 `UiEvent` (`packages/cezar/src/core/ui-events.ts`, kept identical across packages by `packages/cezar/src/server/api-types.test.ts` and `packages/cezar/src/core/shipped-event-types.test.ts`). Use ACP names for arbitrary choices.
- Always format tool titles through `toolDisplay(name, input)` in the cockpit, never ad-hoc in components.
- `.ai/scripts/probe-steering.ts` and `.ai/scripts/probe-approvals.ts` run live paid sessions; use only when verifying real CLI wire behavior.

## 2. Parity and golden fixtures

- A missing implementation is never a wire gap (`packages/cezar/src/core/ui-parity.test.ts`). Only genuine upstream protocol limits qualify for exemptions (`packages/cezar/src/core/harness-parity-cells.testkit.ts`, `.ai/specs/2026-09-04-harness-parity-matrix.md`).
- Inspect parity rows with `node packages/cezar/scripts/parity-rows.ts`.
- **Red cell = runner bug:** never relax an assertion or add an exemption without real-wire evidence.
- **Wire-faithful mocks:** every offline mock imports `packages/cezar/scripts/mock-scenario.mjs` (`cez/mock-scenario-boundary`), emits authentic wire frames, and strips opening context via `packages/cezar/scripts/mock-session-context.mjs`.
- **Golden fixture provenance:** never encode an assumed wire shape. Cite the upstream CLI version/capture source in the runner's fixture `README.md`, and label any constructed frames.
- **Plan channel (`plan.updated`):** full-replacement snapshots, not incremental patches; bind to the runner's actual wire channel (not always a todo tool).

## 3. Waits, transport, and supervision

- A wait result is an observation; it grants no merge, review, or completion authority.
- Never write `CEZ_TOOL_TOKEN`, `HSQ_TOOL_TOKEN`, `CEZ_TOOL_SOCKET`, or `HSQ_TOOL_SOCKET` into prompts, run records, descriptors, or user settings; pass only in child environment.
- Explicit denial stays denial; real-wire transport proof is required before shipping a new tool/wait transport.
- Delegation and runner supervision are cooperative same-user controls, not process isolation. Never mutate a user's persistent MCP, plugin, or tool settings.
- `provider-auth-required` events never carry raw vendor error text or credentials.

## 4. Adding a runner

Most structural constraints are enforced automatically by `cez/*` lints, `packages/cezar/src/core/model-discovery-guard.test.ts`, `packages/cezar/test/e2e/runner-copy-out.test.ts`, `packages/cezar/src/pack-check.test.ts`, and `.ai/scripts/simulate-sixth-runner.mjs`. Non-mechanical requirements:

1. Probe the live CLI for `inputDelivery` and `systemPromptOnResume`; never copy facts from another runner.
2. Implement `model-discovery` using the CLI's listing surface without reading private caches/configs or starting a model turn.
3. Never widen another runner's credential environment variable prefixes.
4. **Live acceptance before merge:** offline mock parity alone misses real CLI bugs (see `hearsay-tools/squawk#4011`). Exercise a real local run covering: fresh prompt + streaming events, tool call + permission/ask round-trip, mid-turn steering, `Continue` / session resume (verifying system prompt handling), `cezar_wait` / `cezar_done` tool calls, usage-limit/auth-error classification, clean stop + orphan-process check, and model discovery with an isolated account home. Record observed CLI version and wire findings in the PR or runner fixture `README.md`.

## 10a. Removing a runner

Run `node scripts/readers.mjs --runner <id>` to find every runner-id reader. Saved runs from a removed runner must still open, render history, and refuse new execution cleanly.

Readers pinned by `scripts/readers.test.mjs`:
- `packages/cezar/src/core/execution-identity.ts`
- `packages/cezar/src/runs/legacy-run-rows.ts`
- `packages/cezar/src/runs/run-decode.ts`
- `packages/cezar/src/runs/run-summary-page.ts`
- `packages/cezar/src/runs/task-results.ts`
- `packages/cezar/src/server/runs-routes.ts`
- `packages/cezar/src/workflows/continuation-admission.ts`
- `packages/cezar/src/workflows/execution-account.ts`
- `packages/cezar/src/workflows/run-scheduling.ts`
- `packages/cezar/src/workflows/run.ts`
- `packages/cezar/src/workflows/run/launch-read-resolver.ts`
- `packages/cezar/src/workflows/run/queued-revival.ts`
- `packages/cezar/src/workflows/run/run-line.ts`
- `packages/contract/src/run-predicates.ts`
- `packages/contract/src/runs.ts`
- `packages/web/src/routes/task-thread/continuation-provider.ts`
- `packages/web/src/routes/task-thread/run-actions.ts`
- `packages/web/src/routes/task-thread/run-agent-identity.ts`
- `packages/web/src/routes/task-thread/task-thread.tsx`

## Related documents

- [docs/areas/runners.md](docs/areas/runners.md)
- [docs/areas/runs-store.md](docs/areas/runs-store.md)
- [docs/plugins.md](docs/plugins.md)
- [.ai/specs/2026-09-04-harness-parity-matrix.md](.ai/specs/2026-09-04-harness-parity-matrix.md)
