# Empty the layer-import baseline
Status: done

## Goal

Finish [roadmap step 5](2026-11-18-plugin-core-roadmap.md#step-5-move-features-out)
(hearsay-tools/squawk#5014). Make the core run without Preview and Activity.
Keep everything that protects a task's work in every install. Remove the
last 17 exceptions to [ADR 0065](../../docs/adr/0065-define-the-core-by-a-layer-map.md).

## Out of scope

No new runtime dependency, saved format, data move, change to grants, task exits,
waits or recovery policy. No other feature moves, Browser split, turn-end plugin
hook, external feature kit, stable plugin API or plugin UI. Views stay in the
cockpit until step 6. Keep opening old homes, runs, transcripts and profiles.

## Done when

- Outcome: core imports no feature or runner. Tasks finish with both plugins absent. A default install offers Preview and Activity and preserves other launch instructions, routes, autosaves and agent settings.
- Proof: the integrated scan, absent-folder browser test, live runner session through settlement, saved-data checks and per-file selection report meet the acceptance criteria of hearsay-tools/squawk#5014 on `main`.
- Failure: even a type-only core import of a feature fails lint. Preview cannot stop an adopted server, including at settlement.

## Decisions

Approved 2026-12-12, **Extends**. Paths below start at `packages/cezar/src/`.
The original counts below follow the target in `lint/layers.json`. The two
`managed-install/` entries named server install but targeted runner install.

| Target (exceptions) | Decision | Why |
| --- | --- | --- |
| Preview (5) | Optional bundled `features/preview/` | A task can run without a browser or server. |
| Activity (2) | Optional bundled `features/activity/` | A projection of events, not a launch dependency. |
| Autosave (4) | Map all `autosave-*` to core | Every install must save uncommitted work. |
| Agent config (2) | Core model lookup, seed and shared catalog inputs; Settings service stays a feature | Launch cannot depend on the editor. |
| Runner install (2) | Shell supplies managed launcher and layout operations to `home/migrate.ts` | Installation policy does not belong in the migration engine. |
| Server install (2) | Shell supplies installed-server detection to `home/migration-boot.ts` | The shell knows which platforms support group migration. |

Use the same `SquawkPluginApi` as outside plugins. Extend a registration only
with its first user. Validate before committing contributions, reject collisions,
seal at boot and support empty registries. No private feature callbacks in the
engine. Keep typed contracts and client parity, including failure responses.

### Preview at launch

Replace the exact-`1` opt-in. Resolve once for the served environment. Use
`HSQ_PREVIEW` first, `CEZ_PREVIEW` only when the former is unset. Do not trim.
Register the capability without allowing an unrelated plugin to override it.
`GET /api/v1/health` always includes a boolean `capabilities.preview`.

| Plugin | Effective input | Health and session |
| --- | --- | --- |
| Loaded | Both unset (default) or `1` | True; offer `squawk_preview_serve` and `squawk_preview_stop` subject to existing tool grants. |
| Loaded | `0`, empty or any other value | False; no Preview tools, address or UI. Explicit empty wins over legacy `1`. |
| Missing | Any, even `1` | False; same absence. No plugin hooks or sockets. |

Pass the **effective** `1` or `0` to children under both prefixes. An omitted
off bit would re-enable tools in a default-on child. Clear inherited CDP URLs
under both names even without the plugin. Only the launch part may add a fresh
session address: require the host, bound origin and worktree; revoke on session
end, failed launch or late completion after cancellation. Preserve headless and
missing-worktree refusals, body limits, tool order (core, Preview, session task
tools), runner parity and all other launch parts. Keep the remote-host UI guard.
Enabling alone starts no browser, download or dev server. Keep sandboxing on
by default. Disabled upgrades return 404. Bad authority still gets 403.

Keep one host across projects, ready before manager recovery. Keep Browser
(Chromium, CDP, grants, stream and markers) separate from server registration,
process control and tools. Add no coupling to `host.ts`. Use the one upgrade
router. Preserve both pane paths (`/api/v1/runs/:id/preview/ws` and its
`/api/v1/p/:projectId/runs/:id/preview/ws` form), pane authority and project
admission. `/api/v1/preview/cdp/:token` still requires a live grant, loopback
or bound Host and **no** Origin. Revocation closes agent sockets.

### Preview lifetime at shipped defaults

A registration is saved data, not proof of ownership. Track the host entry by
project/store and target run, the current execution by revision/generation and
each resource by its actual handle. A port is global. Session end revokes that
session's grant; only **settled** `run.execution-ended` releases the task's
Preview. Lifecycle notification is not an awaited pre-removal barrier.

| State or event | Owner and transition |
| --- | --- |
| Absent entry, unknown run or unreadable checkout | No inferred process or grant. Release is safe with no entry. Refuse new work without a valid target. No active session is required to clean up a known entry. |
| Registered, idle | Validate cwd, limit, project, worktree and port. Probe and recheck after awaits. Record without starting. An answering external port can be adopted for viewing only. |
| Starting, streaming, stalled or idle with resources | Run only on owner approval. Reuse approval for agent restart only for that unchanged owned command, cwd and path. Replacement invalidates it. Retain existing idle limits and task scope. |
| Waiting, held, between steps, session closes or `settled: false` | No settlement release. Do not use status updates, loss of a session or a Finish request as proof. |
| Review, Done, Failed or Cancelled with `settled: true` | Fence this entry before awaiting. Cancel timers, disconnect agents, close the browser, stop only Squawk-owned servers. Detach from adopted servers. Tell the viewer **Task settled. Preview stopped.** Keep registrations and profile. |
| Probe, download, upgrade, start or restart in flight | Recheck entry, authority, port and checkout before publishing or starting. Discard stale callbacks, close late launches, remove this download watcher. A stopping server holds its port until teardown completes. |
| Duplicate end, stop, crash or release | Join pending cleanup; a terminal process can still have group cleanup pending. Do not signal a successor or repeat the viewer transition. Failure of one stop must not skip the others. |
| Settled, explicitly reopened | No automatic reconnect that restarts Preview. After cleanup, admit a fresh entry only while the checkout remains usable. Apply normal approval rules. An old end or close cannot tear down the new entry, including after Continue. |
| Worktree removal races settlement or reopen | Block new opens through removal; join cleanup. Show the distinct `worktree-removed` state, not a settlement message for removal. Keep the profile. Recheck ownership after awaits. If removal fails, revalidate before a later explicit open. |
| History deleted | `run.deleted` also removes the profile, even without a live entry. Wait for browser exit and pending launch before deletion. A concurrent settlement cannot drop this stronger cleanup. |
| Project disposed, startup fails or server closes | Release affected resources, pending upgrades and subscriptions. Shutdown closes viewers. Do not erase kept profiles. A replacement context owns its own resources. |
| Restart | No restored live approvals or grants. With plugin present, even when disabled, reconcile agent markers before connections and sweep proven leftovers once per eligible data dir, including unopened registered projects. Spare live host entries and respect other cockpits, migration fences and legacy paths. |

### Activity at shipped defaults

Attach once per served store in `onProjectStoreOpened`, before recovery, including
lazy projects. Consume the store's redacted `run.event` for persistent and
ephemeral tool items. Redact before clamping. Start empty on restart: no replay
and no synthetic declined completions from `cut-off-work.ts`. Distinguish those
from real declines at the event source without changing saved events. Preserve
late and duplicate handling, stopped-run suppression, resume reset, conflict
ordering, expiry and deletion. On close unsubscribe and drop only that store's
state; an in-flight read cannot reattach it.

Register `capabilities.activity` when loaded. Keep `GET /api/v1/workspace/activity` with optional `project`, and both live
topics, `activity:workspace` and `activity:project:<id>`. A global read never
opens a cold project. Preserve unavailable snapshots, unknown-topic errors,
removal notification and rebind on rebuild or re-add. Share demand, coalescing
and teardown; neither topic is loopback-readable. Keep CI progress in core,
read each manager's registry on demand and add no polling. Keep registered
request readers and empty results without Conversations. No feed or sink
injection into the engine.

## Case tables

**Lock and ownership cases.** Preserve existing admission and lock order. No
new cross-process lock. Never take the git lock again from a release callback.

| Path | Locks or claims taken, in order | Owner check and missing or unreadable result |
| --- | --- | --- |
| Open, grant, register, Run or restart | Existing project admission where required → target task entry → host port check → task scope for spawn | Bind the run from the session or resolved project, never tool input. Reject another run's port, the bound cockpit port or unknown bound port during registration. No authority from a missing record. |
| Settlement | Store event → matching run/execution → entry release | Ignore stale or unknown execution; never target the supervisor or another project. No git claim. |
| Owned task removal and retry | Worker serialization when applicable → target task removal serialization → scheduled retry serialization when applicable → worker cleanup claim when required → repository mutation lock → release for `workspace.ownerRunId` | Require current proof, receipt, protection and hold checks. Refusal before the callback releases nothing. Preserve post-await checks and refuse changed ownership. |
| Legacy removal and retention | Existing task gates → repository mutation lock → checked `beforeRemove` for target run id | Preserve `onlyClean`, protected paths and branch checks. No unproved deletion. For a verified already absent path keep legacy release before prune. Shared or project workspaces confer no ownership of another checkout. |
| Sweep | Check cockpit ownership and admission → inspect per-run process identity | Skip missing projects and foreign owners. Never infer ownership from a listening port. |
| Home migration or commit | Legacy migration claim → legacy root lock → target config → target state, synchronously | Preserve stale-claim handling under root lock, live-holder refusal, malformed-claim grace and read errors. No target marker means no commit. |
| Fresh home or rollback | Fresh marker: target config → state. Rollback: target config only. | Keep deferred fresh writes. Only a pending migration may roll back. |

**Process exits.** Reuse the existing detached helper, scope and crash records.
No new detached service, name claim, lock file or takeover scheme.

| Case | What stops it | Behavior at shipped defaults |
| --- | --- | --- |
| Normal stop | Host and process helper | Preserve explicit stop, idle, settlement, removal and shutdown paths. Never stop an adoption. |
| SIGINT before start | Abort or shutdown | No new launch from a cancelled request. |
| SIGINT after start | Host shutdown | Drain owned handles including late launches; sweep crash records if interrupted. |
| SIGKILL before start | OS ends starter | Nothing new to stop. |
| SIGKILL after start | Task containment and next eligible sweep | Use verified records only. A crash before recording leaves no PID proof; do not guess. |
| Deleted handle | Live owner if still held | No signal from a missing disk record. |
| Forged, unreadable or reused handle | Reject unverified sweep target | Require exact live start token and dev group leader match. A record is not a trusted signature. Preserve helper cases for early leader exit, ignored TERM and zombies. |

**State restore cases.** Derive display from the selected task and current host
health, not a second selection hidden in a provider.

| Path or trigger | Restored value | Displayed value |
| --- | --- | --- |
| Reopen without selection | None | Session; no implicit launch. |
| Switch between tasks | Each task's own tab and registrations | Only that task's available view. |
| Preview link or saved tab unavailable | Preview | Session without opening a socket. Unknown health exposes no controls. |
| Activity link, health pending | Global or project Activity | Wait for health without an Activity request or subscription. |
| Activity absent | Either Activity link | Not Found. Hide all navigation. Task Overview still works. |
| Remote host prefix | Preview requested, health true | Session; local-only Preview stays hidden. |

No new run exit, resume, cross-run notification, `ToolGrant` mapping or
worktree writer. The tables govern reactions to existing transitions, not
changes to them.

## Evidence

At `99fd6cf23` after hearsay-tools/squawk#5302 the whole-source scan matched
17 entries of count one. That alone did not prove removability: at that revision
`core/harness-parity-session.cells.testkit.ts` imported Preview twice and
`server/project-context.ts` imported both features. Structural injection through
`workspaces/task-cleanup.ts` also left no import of the feature to count.

Before counts from Squeal `status --json` at
`9ddcaf454477460d00b83710231a991277f227a2` (`selection.complete: true`):

| Representative path | Test files selected |
| --- | ---: |
| `preview/registration.ts` | 702 |
| `preview/host.ts` | 190 |
| `server/preview-sockets.ts` | 188 |
| `activity/tool-activity.ts` | 172 |
| `server/activity-routes.ts` | 321 |
| `autosave-commit.ts` | 779 |
| `agent-config/catalog.ts` | 895 |
| `agent-config/models.ts` | 821 |
| `agent-config/seed.ts` | 579 |
| `home/migrate.ts`, `home/migration-boot.ts` | 368 each |
| `features/jobs/command.ts` (control) | 180 |

Counts are per path, overlap and are **not test verdicts**. No reduction target.

### Integrated acceptance

[ADR 0079](../../docs/adr/0079-enforce-the-core-layer-without-exceptions.md) records the six
decisions. The [roadmap](2026-11-18-plugin-core-roadmap.md#squeal-selections-for-the-final-epic)
records the per-file measurements. See hearsay-tools/squawk#5014 for the acceptance
record on `main`. Reuse prior evidence only for unchanged inputs.

| Check | Evidence |
| --- | --- |
| Live Preview and launch parity | hearsay-tools/squawk#5324: Claude tasks `3aabde68` (unset) and `aee51ce0` (`HSQ_PREVIEW=1`) served HTTP 200 while waiting. After Done the browser exited, the owned port was free and the adopted server still answered. Automated cases cover the other final states, opt-out and tool grants. |
| Activity and actual folder omission | hearsay-tools/squawk#5334: both live views updated. `packages/web/e2e/activity-preview-absent.e2e.ts` exercises each folder absent and both absent. Tasks complete without the plugins, Activity routes show Not Found without Activity traffic, and stale Preview links show Session without controls. |
| Saved work and configuration | hearsay-tools/squawk#5335: `workflows/core-launch-autosave.test.ts` compares both plugins present and absent, including Continue, restart, draft push, cleanup, settings and seed ownership. The saved-runs fixture checks old data independently. |
| Home upgrade | hearsay-tools/squawk#5336: boot, staged and interrupted migrations, rollback, restart and group health failures passed with shell-supplied install operations. |
| Strict imports | `lint/layer-import.test.ts` checks the scanner and oxlint visitors. The scan below requires an exact empty set and no list file. `cez/bundled-feature-import` independently guards outside imports, including shared testkits. |

## Structural check

Run this from the repository root at stage 5. For a historical checkout,
set `stage` to its completed slice (0–4) before running the command. Each
group lists the exact **one-count** pairs removed by that slice. Compare
both source and remaining exceptions to the list, not just to each other.
Check every layered source and include shared testkits for outside imports.
The AST pass covers literal relative imports, not computed paths. Keep
repository lint for package specifiers, `require`, scripts and other packages.
Inspect renamed dependencies too; the wiring checks catch old names only.

```sh
node --input-type=module <<'JS'
import { deepStrictEqual as same, ok } from 'node:assert'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { isLayeredSource, layerCrossings, layerImports, layerMapProblems, layerOf, readLayerMap } from './packages/cezar/src/lint/layer-import.ts'
const stage = 5
const root = 'packages/cezar/src/', file = root + 'lint/layer-import.baseline.json'
const map = readLayerMap(), actual = [], outside = [], wiring = []
const read = p => readFileSync(p, 'utf8')
const edge = (from, to) => [root + from + '.ts', root + to + '.ts']
const run = 'workflows/run', home = 'home/migration-boot'
const groups = [
  [...['git-worktree-release', run, run+'/compose', run+'/run-settlement'].map(p => edge(p,'preview/registration')),
   edge(run+'/compose','preview/run-tools')],
  [run, run+'/types'].map(p => edge(p,'activity/tool-activity')),
  [...['continuation-session','run-settlement','worktree-autosave'].map(p => edge(run+'/'+p,'autosave-commit')),
   edge(run+'/worktree-autosave','autosave-cleanup'), edge(run+'/launch-read-resolver','agent-config/models'),
   edge(run+'/step-loop','agent-config/seed')],
  [edge('home/migrate','managed-install/launcher'), edge('home/migrate','managed-install/layout'),
   edge(home,'server-install/state'), edge(home,'server-install/types')]
]
const expected = groups.slice(stage).flat().sort()
const plugins = ['preview', 'activity'].slice(0, stage)
same(layerMapProblems(), [])
for (const path of readdirSync(root, {recursive:true})) {
  const prod = isLayeredSource(path)
  if (!prod && !/\.testkit\.[cm]?[jt]sx?$/.test(path)) continue
  const text = read(root + path)
  if (stage >= 3 && prod && /^(autosave-|agent-config\/(models|seed)\.ts$)/.test(path)) same(layerOf(path,map),'core')
  if (prod) for (const {target} of layerCrossings(path,text,map)) actual.push([root + path, root + target])
  const imports = layerImports(path,text)
  for (const id of plugins) {
    const dir = `features/${id}/`
    if (path.startsWith(dir)) continue
    for (const {target} of imports) if (target.startsWith(dir) || target === `features/${id}`) outside.push([path,target])
    const old = id === 'preview' ? /\b(PreviewHostLike|PreviewHost|previewHost|decoratePreviewSession|registerPreviewServer|stopPreviewServer)\b/
      : /\b(ToolActivityFeed|ToolActivityTracker|toolActivity)\b/
    if (prod && old.test(text)) wiring.push(path)
  }
}
console.log({crossings:actual.length, outside, wiring})
same(actual.length, [17,12,10,4,0,0][stage])
same(actual.sort(), expected)
same(outside, [])
same(wiring, [])
for (const id of plugins) {
  same(layerOf(`features/${id}/index.ts`,map), `feature:${id}`)
  ok(existsSync(root + `features/${id}/index.ts`))
  ok(!existsSync(root + id))
}
same(layerOf('agent-config/service.ts',map), 'feature:agent-config')
for (const path of ['home/migrate.ts','home/migration-boot.ts']) same(layerOf(path,map), 'core')
if (stage === 5) ok(!existsSync(file))
else same(JSON.parse(read(file)).entries.map(e => { same(e.count,1); return [e.file,e.target] }).sort(), expected)
JS
```
