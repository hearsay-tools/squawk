# Workflows

## Task stages

In a workflow with several steps, the current step gives the task its stage. Set `stage` on
any agent, check or plugin step. Use `steps` rather than the `skills` shorthand. For example:

```yaml
name: implement-and-check
steps:
  - id: implement
    stage: build
    prompt: '{{task}}'
  - id: check
    stage: verify
    command: npm run typecheck
```

The values are `plan`, `build`, `verify` and `deliver`. A step with no `stage` gives no stage.
Squawk ignores an unrecognized stage so older workflows still open.

For a **one-step task**, Squawk uses the task's work instead. A task with its own worktree starts
in Plan and moves to Build when files change. A shared worker gets neither stage from files.
A pull request the task created moves it to Verify until all such pull requests pass checks,
then Land (value `deliver`). A merged pull request counts as passed. Squawk ignores a pull request closed
without a merge. If the task created a pull request in another repository, Squawk cannot read
its checks and keeps the task in Verify. A task in review also stays in Verify. If the worktree
points at another branch, Squawk derives no stage.

An agent can declare a stage in its [task report](waits.md). The declaration wins until the
derived stage changes, including a change to no stage. A wait or a step change that leaves
the derived stage unchanged does not displace the declaration.
