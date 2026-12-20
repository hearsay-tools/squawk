# Keep RunManager a facade over workflows/run modules

`RunManager` stays the single public entry point to run execution: `workflows/run.ts` keeps its
export, its constructor and the public methods that shipped code calls. Execution and lifecycle
subsystems live in modules under `workflows/run/`. A module under `workflows/run/` never imports
`run.ts`.

Modules under `workflows/run/` read shared state from `RunModuleContext` and may call
`context.store`, pure helpers, their own methods, and peer module interfaces directly rather than
routing through `RunManager` or per-file `*Host` callback wrappers. `FacadeHost` carries only
`RunManager`-owned state/lifecycle (`active`, `dropActive`, `execute`, `runContinuation`,
`finishNonWorkerExecution`, launch/cockpit settings, `ciResources`, `cardForge`, timing getters)
and public `RunManager` methods that tests spy on.

## Consequences

`RunManager` still owns wait registration, resolution and result delivery, as ADR 0021 records.
It owns them at its public surface; the code lives in the modules behind it. `#activate` and
`#dropActive` stay in the facade as the only way into and out of the active-run map.

Public `RunManager` methods that tests spy on, wrap or replace continue to route through
`FacadeHost` so those tests still observe every call. Guards that read `run.ts` by path also cover
`workflows/run/` so moved code stays under every invariant that covered it.

The earlier 1,000-line per-file cap and mandatory per-file `*Host` callback rules are retired:
module boundaries follow cohesive ownership and clear interfaces rather than arbitrary file-size
splits or self-referential host wrappers.

Implementation: [run.ts](../../packages/cezar/src/workflows/run.ts), [compose.ts](../../packages/cezar/src/workflows/run/compose.ts), [2026-10-28-run-ts-decomposition.md](https://github.com/hearsay-tools/squawk/blob/39efa00d380dcaec8490a88ea8019d9a817bbec1/.ai/specs/2026-10-28-run-ts-decomposition.md).

Coverage: [run-states.test.ts](../../packages/cezar/src/workflows/run-states.test.ts), the [cez/active-run-map-write](../../packages/cezar/src/lint/active-run.ts) AST rule, [AST rule cases](../../packages/cezar/src/lint/ast-rules.test.ts).
