# Skills (runner-native discovery)

Read/write ownership and worktree safety are enforced by `cez/skills-read-outside-enabled-skills`, `cez/skills-write-outside-load-run-skills`, `cez/runner-id-branch`, `cez/worktree-write-outside-manifest`, and [ADR 0066](../adr/0066-use-runner-native-skills.md).

## Irreducible rules

- **Native boundary:** Squawk never reads skill file bodies, injects skill bodies into prompts, copies git-ignored project skills, or installs/edits skills. Skill discovery always follows the step's runner account home.
- **Portable references:** Never add `skillPath` to portable references (workflows, automations, task CLI, worker spawn).
- **Ambiguity precedence (D8):** Rank matching skill names `repo > user > system`. Equal-best matches or unknown/`other` scopes (such as Codex `admin`) are ambiguous — never silently pick the first-arrived entry.
- **Slash-command interception:** Squawk intercepts only leading `/name` invocations (not mid-message runner syntax such as `omp`'s `/skill:<name>`).
- **Reader sweep on availability changes:** Check step open, Continue, input release, workers, planner, compose, auto-naming, and task CLI.
