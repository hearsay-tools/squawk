# Give each task short, writable scratch space

Each task normally receives its own `TMPDIR`, `TEMP` and `TMP`. Prefer a directory on the
run-state disk to limit dependence on shared host temp space. Probe it with actual bytes
before starting the agent; creating an empty file alone does not test a data write.

The directory must also fit the Unix socket path budget. Use the short repo-local `t/<id8>`
name when it fits, then a digest name under suitable temp roots. Ownership markers protect
against short-id collisions and cleanup across projects.

The repo-local directory is inside the checkout, so a tool that looks upward from it finds the
checkout or the boundary repository Squawk puts at `t/`. An absolute path in `HSQ_AGENT_TMPDIR`
names a base outside the checkout: each task then gets a digest name under that base, with the
same ownership markers, and no other location is tried.

## Consequences

The resolver can refuse a spawn when no candidate fits or accepts writes. `HSQ_AGENT_TMPDIR=0`
disables isolation, path selection and the probe together. A value that is neither `0` nor an
absolute path, or a base too long for the socket budget, refuses the spawn.

Session close does not end scratch ownership. Continue needs the files. Terminal cleanup and
startup sweeps retain paths required by live runs, by a worker whose process scope still holds a
process ([ADR 0032](0032-prove-process-and-workspace-ownership-before-cleanup.md)), or by
autosave holders, and do not remove paths with uncertain ownership. Cleanup failures must not break terminal settlement.

## Considered Options

- **Inherit the host temp directory.** Available through the opt-out; it shares capacity and scratch with other processes.
- **Move the default out of the checkout.** A base outside the checkout stops every upward lookup. The system temp directory does not survive a reboot, and any other location is a choice only the user can make. The default stays repo-local; the base is a setting.
- **Use a full run UUID below every repo.** The shorter name preserves more repo-local paths within the socket budget; full ownership remains in a marker.

Implementation: [agent-tmpdir.ts](../../packages/cezar/src/runs/agent-tmpdir.ts), [.env.example](../../.env.example).

Coverage: [agent-tmpdir.test.ts](../../packages/cezar/src/runs/agent-tmpdir.test.ts), [agent-tmpdir.test.ts](../../packages/cezar/src/workflows/agent-tmpdir.test.ts).
