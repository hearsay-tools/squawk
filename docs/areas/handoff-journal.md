# Task handoff journal (`packages/cezar/src/handoff.ts`)

Write ownership is enforced by `cez/handoff-write-outside-writers` and `cez/handoff-written-outside-handoff-module`.

## Irreducible rules

- **Agent ownership:** The handoff file belongs to the agent (`buildPrBody` and task-row previews read the top of `## Progress log` as the agent's own summary).
- **No lifecycle or heartbeat lines:** Squawk writes only the initial skeleton and its managed `Squawk records` block (backed by `RunRecord.handoffRecords` first — never file-only). Never append lifecycle or heartbeat lines to the handoff file.
