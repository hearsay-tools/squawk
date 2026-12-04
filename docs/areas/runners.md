# Agent runners (`packages/cezar/src/runners/`)

Structural isolation, registries, and parity matrices are enforced by `cez/layer-import`, `cez/runner-core-import`, `cez/runner-folder-escape`, `cez/runner-class-outside-factory`, `cez/runner-id-branch`, `cez/runner-roster-literal`, `cez/runner-fact-combination`, `cez/parity-runner-subset`, `packages/cezar/src/core/parity-classes.test.ts`, `packages/cezar/src/core/runner-closure.test.ts`, and `packages/cezar/test/e2e/runner-copy-out.test.ts`. See also [AGENT_PROTOCOL.md](../../AGENT_PROTOCOL.md).

## Irreducible rules

- **Parity ship rule:** Any lifecycle, input-delivery, Needs-you, pending-ask, or completion fix must ship with a parity matrix row and red proof in the same PR (runner-class behavior goes in seam contracts; shared behavior goes in parity fixtures and `FACT_VALUE_TESTS`).
- **Definition circularity:** `runners/<id>/definition.ts` must not be imported by its own runner adapters.
- **Cancel re-check after async factory:** After `await createRunner(id)`, re-check whether the run was stopped or cancelled before spawning.
- **Managed CLI lease:** Bind managed-CLI leases to the child PID before spawn so cleanup never races an active child.
- **Containment boundary:** Linux cgroup v2 and Windows Job Objects provide process containment; `observed-tree` runners (such as Antigravity) cannot guarantee descendant containment.

## External CLI wire quirks

- **Claude:** `--bare` rejects subscription auth, so minimal sessions use `--safe-mode`.
- **Codex / OpenCode:** Ignore `allowedTools` on the wire (enforced as a known parity fact).
- **Antigravity:** CLI 1.5.14 skips permission prompts on `read_file`, ignores `GEMINI_HOME`, requires `SSH_CONNECTION` to avoid OS keyring collisions in isolated homes, drops MCP tool names over 64 chars (hence server alias `squawk`), appends resent system prompts on `session/resume`, writes private `transcript_full.jsonl`, and uses `catalogAtAdmission: false`. Wire capture evidence lives in [docs/runners/antigravity-wire.md](../runners/antigravity-wire.md).
