# Let a plugin wrap a task's commands through an execution policy

Some operators want an agent to run in a sandbox. The sandbox depends on the host (bubblewrap on
Linux, something else on macOS), so it belongs in a plugin. A plugin could not add one: only a
runner decides how its CLI starts, and `worktreeSetup`, `check` steps, teardown and the preview
server start in core.

## Decision

**A plugin registers an execution provider, and a task names one.** `registerExecutionProvider`
fills a register-then-seal registry in `core/`. A task holds
`executionPolicy: { provider, config? }`. One provider wraps a task. Providers do not chain, because
the order of two sandboxes changes what each one protects.

**A provider has two functions.** `prepare` may be asynchronous. It runs before each agent launch,
after Squawk builds the runner's curated child environment and granted folders, with an abort
signal and a bounded wait (`30 s`) so a stalled provider cannot block Stop. `wrap` is synchronous,
because a spawn is, and turns a command into another command. `dispose` on the prepared state runs
once, best-effort, when the launch ends, is refused, or settles after cancellation.

**`wrap` is part of the task's `SpawnScope`.** Every process of a task already starts through its
scope (ADR 0032), so the scope of a task with a policy carries `wrap`. Setup, checks, agent sessions,
their tool servers, teardown and previews apply it. Teardown commands now start in the scope too.
They run after the removal has begun, so teardown takes a scope that still starts processes then.

**The host's placement stays outside the wrapper.** `wrap` runs first. The cgroup shell or the Windows
job helper then starts its result. A sandbox may hide the cgroup filesystem, and the scope must hold
the wrapper itself to stop it.

**Every failure refuses.** An unknown provider, a throw in `prepare` or `wrap`, an invalid result, and a
task that can own no process scope each stop the launch or the command. Nothing falls back to the
bare command. A CLI that is missing still reports `ENOENT`: Squawk checks the original command
before the wrapper can turn that into an exit code.

**The policy is core data, and only the operator sets it.** It is a field of the run, not a plugin
option, because a task must keep it when the plugin is gone. `POST /runs` refuses an unregistered
provider, and refuses the field from a task. No write changes it later. A worker takes its
supervisor's policy, and a task started from a card takes the policy of the task that proposed it. A
stored policy that does not parse makes the run unreadable, not free of its policy.

**A task under a policy cannot start work through automations.** An automation's definition holds no
policy, so its tasks would run outside the sandbox. The agent tools refuse to create, change or enable
one from such a task.

**Runners name the paths they need.** `RunnerAccounts.sandboxPaths` lists the host paths of a CLI
beside its home, and `runnerSandboxPaths` reads them. A runner that lists none gets its home.

## Consequences

- Core has no sandbox, and a policy is only as strong as its provider. The provider must keep the
  agent from the cockpit's API, where a request as the operator can start a task without a policy.
- `prepare` does not run for setup, check, teardown and preview commands. Their `wrap` has the
  policy's `config` only.
- A refused teardown command gives a warning and the removal goes on, as for a failed one. A refused
  setup is a failed setup; the agent launch after it refuses by itself.
- Under a policy, Squawk checks the original CLI path on the host before calling `wrap` so missing
  CLIs still report `ENOENT` (a non-executable file also reports `ENOENT`, not `EACCES`, and a
  provider cannot supply a CLI path that exists only inside its sandbox).
- `dispose` runs best-effort without blocking the next launch, so a slow `dispose` can overlap the
  next `prepare` on a fast Continue.
- A Squawk version from before this decision ignores the field and starts the task's commands without
  the wrapper.
