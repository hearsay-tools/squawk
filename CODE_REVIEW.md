# Code review rules

Review the actual diff against its accepted scope and the behavior users depend
on. Read the relevant [architecture decisions](docs/adr/) and the rule comments at the code site.
Check current code and evidence before applying an old example or assumption.

## Review priorities (in order)

1. **Run lifecycle correctness.** Runs, steps, worktrees and sessions must preserve
   user work and reach their required outcomes.
2. **Working defaults and graceful degradation.** Keep the zero-config path and
   supported behavior when optional tools, network or configuration are absent.
3. **Saved data.** An upgrade still opens or migrates saved runs, transcripts and home
   config. Commands, routes, flags, env vars, URLs and formats may change freely: do not
   ask for aliases, fallbacks, deprecation windows or compatibility notes
   ([AGENTS.md § Zero config](AGENTS.md#zero-config)).
4. **Security.** Review the actual local or hosted deployment boundary, including
   access to agent processes, files and task content.
5. **Simplicity.** Challenge dependencies and abstractions the change does not need.
   Check package ownership and runtime or browser cost.

## Checklist

Apply the checks relevant to the changed mechanism.

- **Scope and preserved behavior:** compare the diff with the spec's *Done when*
  and *Out of scope* sections, or with the accepted outcome when there is no spec.
  Check the guarantees the old mechanism provided, shipped defaults, failure paths
  and applicable case tables. Follow [Changing working behavior](#changing-working-behavior)
  and require the relevant [regression proof](docs/sdlc/regression-proof.md).
- **Types and boundaries:** preserve the changed package's compiler checks and
  narrow uncertain values. For HTTP changes, use shared contract schemas, chained
  routes and validation middleware. Check actual inputs and outputs; do not widen
  a schema to hide a disagreement.
- **Saved state:** check old data, unknown fields, write ordering, crash recovery
  and intentional overwrite behavior. A new RunRecord field is optional or
  defaulted, so rows written by an older version still parse. An unreadable
  store is never treated as empty. Atomic replacement and exclusive creation serve
  different purposes; check the guarantee the write needs.
- **Security boundaries:** check Host and Origin authority, WebSocket trust,
  path containment, secret handling and process arguments. Use
  [ADR 0046](docs/adr/0046-guard-local-http-and-websocket-authority.md) for local
  and hosted HTTP security, `shellQuote` (`packages/cezar/src/core/shell-env.ts`) for
  shell quoting, and each runner's `spec-support.ts` for effective tool access. A tool
  list alone does not establish process isolation.
- **Degradation:** check expected absence and malformed optional configuration
  against the current helper's contract.
- **Cockpit behavior:** check affected
  user flows, themes, keyboard access, mobile layout and accessibility. Inspect
  the browser specs selected by the reader sweep.
- **Test evidence:** check that tests protect the changed behavior and exercise
  the relevant boundary. Read the PR's `### New tests` note: a new test without
  a clear protected behavior, or one whose behavior an existing test already
  covers, is a finding. Prefer extending an existing test for the same capability
  before adding a new file. Flag these eight bad-test classes on new or edited
  tests:
  1. *Tautological, helper-echo or formula-copy assertions* with no oracle
     independent of production code.
  2. *Mock-echo or stub-echo assertions* that only verify a stub returned its
     configured value.
  3. *Vanished-copy or dead-filter absences* (`.not.toContain*`, `queryBy*`) on
     strings or fields production can no longer emit. Repair a lost guard before
     deleting it.
  4. *Cannot-fail or vacuous tests* (assertions in possibly empty loops,
     swallowed errors, or checks that pass on inverted product logic).
  5. *Brittle implementation pins* (arbitrary CSS tokens, private-internals
     casts, SQLite plan strings, or incidental help text).
  6. *Pure duplicates* where a surviving test already falsifies the exact same
     invariant.
  7. *Timing and absence-window faults* (real-time "nothing happened in N ms"
     windows, mutating wait predicates, or disguised retry loops).
  8. *Order and isolation faults* (chained `it()` state, missing cleanup, or
     unreset shared caches).
  A cockpit flake fix or retry needs a failure bundle or
  local reproduction in the PR or review thread, as the
  [e2e guide](packages/web/e2e/README.md) requires. Request changes when it has
  neither. Keep durable intent in source comments and investigation evidence
  with the PR. A shrunk product budget applies only to its step and never races
  its fixture startup; review checks this because the scan cannot. Size a bound
  per step, or use a window that restarts on progress.

## Changing working behavior

Before replacing, removing or merging a timer, lock, cap, timeout, state, handler,
queue or default, name the guarantee the old mechanism was load-bearing for.
Before changing an existing test's expected outcome, name the guarantee it pinned
and explain its replacement or the authorized reason to drop it.

Diff the shipped-default path: with every new setting at its shipped default,
what does the old scenario do now? A replacement that ships off is not a replacement.
Test paths that read `this.active.get(runId)` with no live session: the absent
entry still reaches the required durable outcome and a usable next step. A
fail-open helper needs a test of empty or absent input.

A regression test must fail without the fix: require
[regression proof](docs/sdlc/regression-proof.md). Guard tests that pass both ways
may stay; say which is which.

A change to a shared name, value or default finds and updates every reader, or
states why a reader stays. Sweep both literal forms with the reader script; it searches
every file of the checkout that Git does not ignore, groups the readers by tree, and
lists a reader that imports a path through a relative specifier:

```sh
node scripts/readers.mjs '<old form>' '<new form>'
```

Removing a runner also runs `node scripts/readers.mjs --runner <id>`; see
[AGENT_PROTOCOL.md § Removing a runner](AGENT_PROTOCOL.md#removing-a-runner).
Also search each reader's actual record paths, including paths outside the
checkout. For ignored records, use a targeted `--no-ignore` search; for example:

```sh
rg --hidden --no-ignore -n -F -e '<old form>' -e '<new form>' -g '*.ndjson' .ai/squawk/runs
```

A search cannot find a caller that omits a newly required field: keep executable
fixtures in typed modules and use the root typecheck, including its coverage guard.
Review active spec rules and case-table rows for semantic changes; edit the rules
themselves. A dated note alone preserves old rules only in a superseded spec.
Find every construction site of a shared in-memory
object by grepping its type, not its field, and give it one factory where a new
required field fails to compile. For saved data and user-facing messages, search both
the old and new form. When changing a control's HTML element type or ARIA role, also
grep browser specs in `packages/web/e2e/` for its visible labels and role or tag
selectors.

Changes to a run state or how a run leaves an existing state (an exit trigger or
recovery path), a hold, park or resume, cross-run relationship, ToolGrant mapping,
running task's worktree files, detached process, lock or ownership check, or restored
client state need the applicable
[case tables](.ai/specs/TEMPLATE.md#case-tables) in the spec or plan before implementation.
A spec or plan that deletes or retires rule text needs the Removed rule text table.

## Instruction prose escalation

When a second review round on agent-instruction prose finds another unhandled
state of the same product object, stop expanding the prose. Propose a product-side
check that enforces the invariant, and keep only the durable rule in text. Get the
required scope and design approval before implementing the product check.

## CI surface rules

[AGENTS.md § Validation](AGENTS.md#validation) owns local validation. The
[CI guide](docs/sdlc/ci.md#ci-verification),
[workflow](.github/workflows/ci.yml) and
[change classifier](.github/scripts/change-surface.cjs) define the checks and
permitted skips. Use those sources for review rounds, finding settlement and
readiness. Required checks must pass on the current head before merge.

Reuse successful evidence for unchanged tested inputs. Later code edits need
checks of the affected behavior. A targeted run or permitted skip is not a full
pass. CI owns the exhaustive gate; a new commit or review round alone does not
require another full local run.

## Severity guidance

Report concrete defects introduced or exposed by the diff. Each finding names
the triggering input or sequence, the violated behavior or explicit repository
guarantee, the consequence, and the supporting file and line. Give a useful
correction and describe the test that would catch it.

Set severity from the consequence. Optional style, wording or refactor advice
does not justify blocking a change. Missing tests alone are not a product defect;
explicit repository verification requirements still apply.

Request changes for material unresolved defects or unmet required verification.
A review approval does not grant merge authority; follow
[SDLC.md](SDLC.md#merge-authority) for landing.

## Answering a reviewer

Before overruling a review finding with a spec decision, compare the trust
boundaries in two sentences:

1. Name what the finding moves and between which two parties.
2. Name what the spec decision forbids.

Ask the owner whenever the two sentences do not clearly match.
