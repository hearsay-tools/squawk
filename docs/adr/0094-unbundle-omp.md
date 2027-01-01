# 0094. Take OMP out of the package and let its plugin run saved OMP work

**Status:** Accepted

Amends [ADR 0093](0093-runner-bundling.md). It follows the pattern of [ADR 0088](0088-unbundle-webhooks.md).

## Context

OMP 19.8 refuses `--no-tools` together with an extension, so the bundled runner could not start a step
with an empty tool list. `hearsay-tools/squawk-plugin-omp` runs OMP through its SDK and does not have this
problem. Squawk then had two OMP adapters. The plugin registered the runner `omp-sdk`, so saved tasks,
workflows and defaults that name `omp` could not use it.

## Decision

1. Squawk does not bundle OMP. Claude Code, Codex, OpenCode, Pi and Antigravity stay bundled.
2. The OMP plugin, from 0.3.0, also registers the runner `omp` when Squawk does not bundle it. It keeps
   `omp-sdk` for the tasks saved on that id.
3. Saved data needs no migration. Squawk keeps the runner data of a task whose runner is not registered,
   and the task reads as before when a plugin registers the runner again. `omp` is not a retired id.
4. Squawk shows a notice when a registered project uses OMP and no runner has the id `omp`. A project uses
   OMP when its default runner, a step of a workflow file or a task that is not archived names it. The
   cockpit and `hsq serve` show the notice, and it gives the command to install or update the plugin.
   Squawk does not install the plugin: a person must accept a package first.
5. Each process looks at a project once. The health answer has only the number of projects and the id of
   a plugin that needs an update.
6. The runner kit keeps its OMP helpers, because the plugin uses them.

## Consequences

- A user of OMP installs the plugin once. Until then, a workflow that names `omp` is not in the workflow
  list, a saved OMP task cannot continue on OMP, and a project whose default is OMP starts its tasks on
  Claude Code.
- The plugin includes the OMP runtime for Linux x64 (glibc) and Apple Silicon. On another platform the
  user must supply the plugin's companion program.
- The plugin does not use the `omp` program of the user, so `HSQ_OMP_BIN` has no effect.
- The plugin installs from Git, because npm refuses a package of its size.

## Considered options

- **Move the bundled adapter into the plugin unchanged.** Rejected. Two adapters stay, and so does the
  failure with an empty tool list.
- **Keep the plugin on `omp-sdk` only.** Rejected. Users must then edit each workflow and default, and no
  saved task can resume its session.
