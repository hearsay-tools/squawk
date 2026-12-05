# Agent runner protocol

Normative runner contract lives in code (`packages/cezar/src/core/runner-definition.ts`, `packages/cezar/src/core/agent-runner.ts`, `packages/cezar/src/core/ui-events.ts`, `.ai/specs/2026-09-04-harness-parity-matrix.md`).

## Removing a runner

Append `<id>` to `REMOVED_RUNNER_IDS` (in `legacy-run-rows.ts`) so queued and saved runs for that runner retire cleanly, and run `node scripts/readers.mjs --runner <id>` to inspect every reader. Pinned readers (`scripts/readers.test.mjs`):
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
