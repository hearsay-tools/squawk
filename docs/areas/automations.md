# Automations (`packages/cezar/src/features/automations/`)

Feature isolation and schema rules follow `cez/bundled-feature-import`, `cez/automations-capability-read-outside-owner`, and [ADR 0073](../adr/0073-add-server-slots-and-load-automations-as-a-bundled-feature.md).

## Irreducible rules

- **Opt-out & paused-creation contract:** Automations are opt-out (`HSQ_AUTOMATIONS=0` disables). New definitions always create paused (never accept enable fields on create), and enabling requires `explicit: true` plus a current-revision preview for GitHub polls. Do not reintroduce `task.dispatch`.
- **GitHub fork & rename quirks:** Always query `gh repo view github.com/<origin owner>/<origin name>` (unqualified `gh repo view` resolves `upstream` in a fork). Renamed repositories return `422` on the old name; receipts key on GitHub node IDs so renames do not relaunch already-handled events.
- **Rate limits:** Rate limits pause the poll without incrementing failure counts and release any receipt if launch stopped before task creation.
