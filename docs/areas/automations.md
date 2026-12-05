# Automations (GitHub polls and schedules)

[AGENTS.md § Task routing](../../AGENTS.md#task-routing) points here. Read this page before you change or review this area.

## Read first

`packages/cezar/src/features/automations/`, then `packages/contract/src/automations.ts`, `packages/contract/src/automation-schedule.ts`, `packages/api-client/src/automations-routes.ts`, `packages/web/src/routes/automations/`, [ADR 0073](../adr/0073-add-server-slots-and-load-automations-as-a-bundled-feature.md), and `.ai/specs/2026-10-02-scheduled-automations.md`

## Rules

Automations loads as a bundled feature plugin (`packages/cezar/src/features/automations/index.ts`, hearsay-tools/squawk#4420), registering its CLI command (`automation`), project and workspace HTTP route bundles (`automations`, `automation-checks`), server lifecycle hook (`automations`), capability (`automations`), three agent tools (`squawk_schedule_task`, `squawk_automation`, `squawk_scheduled_tasks`), and launch part (`automations`, order `10`) solely through `SquawkPluginApi`. No non-test source file outside `packages/cezar/src/features/automations/` may import it (`cez/bundled-feature-import`). When the feature folder is absent, `capabilities.automations` is omitted from `/api/v1/health`, automation routes answer `404`, `hsq automation` fails with `unknown command: automation`, the sidebar hides the link, and direct `/automations*` renders cockpit Not Found. When the feature is loaded, it is on by default; only exact `HSQ_AUTOMATIONS=0` (`CEZ_AUTOMATIONS` fallback) opts out, emitting `capabilities.automations: false`, answering `409` on routes, and rendering `"Automations are off"`. Restart after changing the flag. New definitions remain paused; existing enabled definitions resume unless opted out. Two kinds: `github` polls, `schedule` fires on the clock and needs no remote. A schedule fire takes the hearsay-tools/cezarion#651 store lease (recording its in-process hold via `holdProjectLease` in `project-fence.ts` so automatic project migration pauses while active), reserves one receipt per occurrence (`<id>:schedule:<iso>`), launches an ordinary task, and never advances `nextRunAt` on a lost lease. At most one catch-up inside 24 h, auto-pause after 3 consecutive launch failures. `setState` is a read-modify-write against a fresh disk read. No `task.dispatch`. Stage 2 (hearsay-tools/cezarion#774): `hsq automation` (`features/automations/automation-cli.ts`) reaches the cockpit through `HSQ_COCKPIT_URL` (`CEZ_COCKPIT_URL` fallback)/`HSQ_PROJECT_ID` (`CEZ_PROJECT_ID` fallback), which the boot manager receives at construction (`serve` binds its listener before it recovers, so recovered runs carry it) and every other project's manager receives from `startServer` via `RunManager.setCockpitAddress`; it never starts a server or probes ports on its own. The prompt part registers via `features/automations/launch-part.ts` (`order: 10`), gated on cockpit attachment and `automationsEnabled()`. `squawk_automation` replaces the built-in automation skill. Templates, calendars and stats are stage 3.

## Agent tool

`squawk_automation` creates, shows, previews and enables repeating automations through
`features/automations/tool-adapter.ts` (bound onto each project's `RunManager` via generic
`setToolService(AUTOMATION_TOOL_SERVICE_KEY, ...)`). The tool is offered behind `automationsToolEnabled`,
the same gate as the one-time schedule tools. Creation always stays paused and
refuses enable fields. Enabling requires `explicit: true`, which the agent supplies
only for the user's explicit request. A GitHub poll also needs a successful preview
of its current revision in that capability's session. Continue and recovery get new
capabilities and must preview again. Preview calls the existing scheduler without a
launcher; it cannot create tasks, reserve receipts or move the execution cursor.
The answer includes the cockpit URL when reachable, and a repeating schedule's next
occurrence in UTC even while paused. The one-time tools still see only one-time
schedules.

`squawk_schedule_task` and the `update` action of `squawk_scheduled_tasks` take an
optional `autonomous` boolean. A create without it stores `true`; an update without
it keeps the stored value. With `false`, the launched task may call `squawk_ask` and
wait in Needs You, and its Scheduled run context tells it to ask instead of
deciding alone (hearsay-tools/squawk#4547). Every answer reports `autonomous`; a
schedule stored without the field reports `false`, because it launches that way. The CLI remains available; there is no built-in automation skill.

The preview deadline includes admission and the shared GitHub request queue. It
allows two bounded poll scans for a canonical-name retry, plus one GitHub command
budget for discovery and queueing. The private client allows one more command
budget so the server can return its timeout diagnostic. An expired preview cannot
authorize enable, even if the provider later answers.

## Repository name and failing polls

A GitHub poll reads under the canonical `owner/name` that `gh repo view
github.com/<origin owner>/<origin name>` reports (`features/automations/github-repository.ts`),
not the `origin` URL text, because the issue search answers `422` for a renamed
repository's old name. It names `origin` explicitly: an unqualified `gh repo view`
picks gh's default repository, which is `upstream` in a fork. The name is memoized
per project (`server/github-repo-handle.ts`). A `404` or `422` forgets it,
resolves again, and retries once, with a fresh acceptor, when the name changed.
Receipts match without the repository name (issues by node ID, pull requests by
the rest of the event ID), so a rename does not relaunch an old item.

A failed check stores `lastError` and `lastErrorAt`; a success or a re-arm clears
them, and a backed-off skip keeps the last real error. From
`AUTOMATION_FAILURE_NOTICE_AFTER` (3) consecutive failures, `automationFailureNotice`
gives the cockpit card's alert and the `failing` key of `hsq automation list`.

A GitHub rate limit is a pause, not a failure. The poller's requests go through the
shared GitHub request gate (see [GitHub integration § One request gate for the
pollers](github.md#one-request-gate-for-the-pollers)). During a pause the gate refuses a
check at once. The check logs `rate-limited` and moves `nextCheckAt` to the end of the
pause. It adds no failure count, no `backoffUntil` and no `lastError`. A pause that stops a launch
before the task exists releases the item's receipt, so the next check launches it. The
repository-name lookup of a poll goes through the gate too.

## Project directory log reads

Both log sources and both receipt sources merge through `mergeAppendOnly`
(`merged-streams.ts`): a duplicate key (automation and sequence for log rows;
receipt, status and update time for receipts) keeps the legacy row, then the
survivors replay in recorded time (`ts`, `updatedAt`), so the latest receipt and
the newest log row are the newest events whichever directory holds them. With
both log sources present, a page read numbers the merged rows 1..n in that order
and uses that number as the positive cursor; a later append (newest time, highest
raw sequence) only extends it, so existing cursors stay stable. Compaction that
drops the oldest legacy rows can shift merged cursors down, which repeats rows on
an open page but never skips one. Legacy-only pages keep their stored sequences.
The projection is read-only: appends and compaction retain original positive
legacy sequences. Compaction rewrites legacy receipts and logs only. Fallback
records remain readable from their source and are never copied by compaction.

Log compaction retains the newest 10,000 legacy rows plus durable retry rows.
`AutomationStoreOptions.logRetentionCount` is a test-only override so paging
regressions can cross the compaction boundary with small fixtures.

## Project moves at startup

The boot context resolves its automation store when used. It must not retain a
store opened before automatic project preparation. The coordinator compares each
cached store's directory with `projectPaths(root).write`, both during refresh and
at lookup, and replaces a handle whose directory changed. Initial discovery and
late registration prepare projects before braking idle polls and arming schedules.
A busy project keeps its legacy write root and its existing automation state.
Baselines, cursors, schedule state, receipts and logs follow the same write root.
