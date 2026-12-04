# Code review rules

Review the diff against its accepted scope and user-visible behavior. Read area rules via [AGENTS.md § Task routing](AGENTS.md#task-routing) and verify against current code.

## Review priorities (in order)

1. **Run lifecycle correctness.** Preserve user work across runs, steps, worktrees and sessions.
2. **Working defaults and graceful degradation.** Keep zero-config paths working when optional tools, network or config are absent.
3. **Saved data.** Upgrades must open or migrate saved runs, transcripts and home config. Do not ask for command/route/flag/env aliases or deprecation windows ([AGENTS.md](AGENTS.md#core-product-rules)).
4. **Security.** Check local/hosted HTTP and WebSocket trust ([ADR 0046](docs/adr/0046-guard-local-http-and-websocket-authority.md)), path containment, secret handling, shell quoting, and effective process/tool access (a tool list alone is not process isolation).
5. **Simplicity.** Challenge unnecessary dependencies, abstractions and browser/runtime cost ([docs/areas/packages.md](docs/areas/packages.md)).

## Review checklist

- **Scope & guarantees:** Compare with spec *Done when* / *Out of scope* and preserved guarantees.
- **Schemas & boundaries:** Check actual inputs/outputs; never widen a schema to hide a disagreement.
- **Saved state:** Check old data, unknown fields, write ordering, crash recovery, and atomic replacement vs exclusive creation.
- **Cockpit & test evidence:** Check affected flows, themes, keyboard, mobile and accessibility. A cockpit flake fix or retry requires a failure bundle or local reproduction ([packages/web/e2e/README.md](packages/web/e2e/README.md)); request changes without one. A shrunk product budget must apply only to its step and never race fixture startup.

## Changing working behavior

- Before replacing, removing or merging a timer, lock, cap, timeout, state, handler, queue or default, name the load-bearing guarantee it held.
- Before changing an existing test's expected outcome, name the guarantee it pinned and its replacement or authorized reason to drop it.
- Diff the shipped-default path: a replacement that ships off is not a replacement.
- Test paths reading `this.active.get(runId)` with no live session, and test fail-open helpers on empty/absent input.
- Require [regression proof](docs/sdlc/regression-proof.md) that a regression test fails without the fix (distinguish guard tests that pass both ways).
- When changing a shared name, value or default, sweep every reader and state why any stays:
  ```sh
  node scripts/readers.mjs '<old form>' '<new form>'
  ```
  Removing a runner also runs `node scripts/readers.mjs --runner <id>`. For ignored records outside Git, run targeted `rg --hidden --no-ignore`.
- Find construction sites by grepping the type, not a field, and use one factory so new required fields fail typecheck. Edit active spec rules directly rather than appending dated notes.
- Changes to run states/exits, holds/parks/resumes, cross-run relations, ToolGrant mapping, running task worktree files, detached processes, locks/ownership, or restored client state require the matching [case tables](.ai/specs/TEMPLATE.md#case-tables) before implementation. Retiring rule text requires the Removed rule text table.

## Verification & severity

- Reuse passing evidence for unchanged inputs; CI owns the exhaustive gate.
- Report concrete defects with triggering input/sequence, violated guarantee, consequence, file:line, fix, and catching test.
- Set severity from consequence; optional style/refactor suggestions do not block. Approval does not grant merge authority ([SDLC.md](SDLC.md#merge-authority)).
