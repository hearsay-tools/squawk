# Empty the layer-import baseline: delivery plan
Status: active

[Approved spec and cases](2026-12-12-empty-layer-baseline.md) · hearsay-tools/squawk#5014 · 2026-12-12 · Extends

## Sequence and ownership

S0 publishes these two documents only. The coordinator checks the epic's
sub-issues and files any missing children, one per S1–S5. Match by scope,
not title alone. Check the five distinct numbers against the tracker before
S1, then check **all** are closed as completed after S5:

```sh
gh api --paginate --slurp repos/hearsay-tools/squawk/issues/5014/sub_issues |
  jq 'add | map([.number, .title, .state, .state_reason])'
```

Start each slice from accepted, merged `main`, never a pending branch. The
worker owns **every** check in its row below, the corresponding spec cases
and the [structural check](2026-12-12-empty-layer-baseline.md#structural-check). Record head, commands, results, limitations and
artifacts on the PR. The coordinator repeats the structural checks and
verifies each row on integrated `main` at its SHA before releasing the next
slice. Reuse evidence only for unchanged inputs. A failure holds successors.
The owner merges. Get approval for protected paths before work starts.

| Slice | Exceptions | Exit on its own and evidence required |
| --- | ---: | --- |
| S1 Preview | 17 → 12 | Default on; off and absent degrade cleanly. Launch parity, socket refusals, lifecycle, process and removal race tests; browser screenshots and real runner proof below. |
| S2 Activity | 12 → 10 | Both views update when loaded. Store, HTTP and live topic tests; browser and task proof with both folders absent. S1 still works. |
| S3 Core | 10 → 4 | Autosave, config and old-data fixtures give the same outputs with and without both plugins. No new import through a helper. |
| S4 Shell | 4 → 0 | All migration entry points and fault fixtures pass; empty exception list still present. |
| S5 Strict lint | 0 → deleted | Negative lint fixtures fail as intended; positive fixtures pass. ADR, roadmap, counts, finished spec and tracker reconcile with the integrated checks below. |

For every slice run `node scripts/readers.mjs '<old>' '<new>'` on changed
names, paths and defaults. Follow the [validation rules](../../AGENTS.md#validation):
Squeal for tests, `npm run prepr` on the committed head, CI including browser
and package checks where applicable. Open changed UI in a browser; inspect
screenshots at desktop and phone widths, light and dark. Record QA before merge.

## S1 — Move Preview and its transports

1. Move `preview/` and `server/preview-{socket,cdp-socket,sockets}.ts` into
   `features/preview/`. Register at `index.ts`. Update the layer map, loader
   fixtures and launch guard paths. Move feature-only test helpers inside or
   inject from tests; keep the shared harness parity cells independent.
2. Replace `built-in-tools.ts` wiring with ordered `registerAgentTool` entries
   and `registerLaunchPart` with revocation. Give handlers narrow, trusted
   session/run context, not a manager. Exercise MCP and native extension
   discovery **and calls** for each runner, default, legacy-only, off, empty,
   malformed, absent and restricted. Compare other prompt parts and child env.
   Check headless, invalid origin, stale grant, abort during probe and port zero
   binding. Update `docs/configuration.md` and the old opt-in expectations.
3. Transfer the reserved Preview capability to registration with false fallback.
   Extend `registerServerHook` for early shared startup and routed upgrades;
   `onServerStart` alone is too late for boot recovery. Cover boot, lazy and
   workspace-only serve, failed setup and shutdown. Test collision rejection,
   pane and CDP authority, marker repair and crash sweeps even with the bit off.
4. Subscribe before recovery to settled execution ends and deletion. Add an
   awaited, best-effort pre-removal slot: a synchronous history cleanup is too
   late and a vetoing reclaim preparation has the wrong failure semantics.
   Call it at the checked removal callbacks for owned and legacy trees, including
   retention and worker cleanup. Preserve the already-absent legacy branch path.
   Remove host plumbing through `RunManager`, compose, settlement, workspaces,
   workers, retention, serve and routes. Exercise refusal before release,
   changed proof during release, double stop, replacement and late browser exit.
5. Update the typed viewer state and prevent reconnect after settlement. Capture
   the spec message, explicit reopen, distinct removal and stale-link Session.
   On an isolated served project with a **real runner CLI**, exercise both unset
   and `HSQ_PREVIEW=1`: register a pinned port, approve Run, verify a response,
   park and wake, settle and verify closed browser and freed port. Check an
   adopted control still responds. Record runner, run, outcome and screenshots
   without credentials. Cover all four final statuses in automated cases.

## S2 — Move Activity and remove the feed

1. Update the layer map. Move `activity/` and `server/activity-{routes,sources,topic,project-topic}.ts`
   into `features/activity/`. Register store hook, lifecycle listeners, HTTP
   route, live topics and capability at `index.ts`. Remove `ToolActivityFeed`, manager and
   server tracker arguments and the `session-events.ts` observer path. Test
   both event kinds, secrets across the clamp boundary, genuine vs synthetic
   declines, interleaved stores, close, restart and delayed events.
2. Extend `registerLiveTopic` beyond project-only success: support workspace
   and project under one id, release the `activity` reservation and reject
   duplicate scopes. Keep the hub private. Test cold reads, missing vs known
   unavailable, remove/re-add, concurrent subscribers, last unsubscribe and
   close during resolution. Compare CI demand and check no extra polling.
3. Gate desktop, mobile, settings and direct global and project Activity routes
   on `capabilities.activity`. Test loaded updates and absent Not Found with
   **no** Activity HTTP or subscription traffic. Keep task Overview independent.
   Use the isolated bundle pattern from `workers-conversations-absent.e2e.ts`,
   not stubbed health: omit each plugin alone and both together. Verify boot,
   health, tools, routes, navigation and task completion. Capture both absent,
   including stale Preview links. Keep these fixtures as regression checks.

## S3 — Reclassify only mandatory code

Map `autosave-*` to core. Keep the commit, cleanup and removal paths; compare
turn end, settlement, Continue, draft push, recovery and cleanup against existing
commit messages, refs, index and dirty-tree fixtures. Move `agent-config/models.ts`
and `seed.ts` to core by layer. Extract the shared runner-derived catalog inputs
needed by seed (`listConfigFiles`, shared file identity and last-listing order).
Keep Settings service, editing, validation and presentation outside core. Trace
runner model readers through `model-settings/shared.ts`; do not move the editor
in by transitive dependency. Test saved settings, provider precedence, tracked
and ignored files, explicit attachments and manifest protection on re-seed.
No change to the files written or how the manifest resolves ownership.

## S4 — Supply install operations at the shell boundary

Keep synchronous orchestration in `home/`. Inject narrow operations from shell
adapters: managed `launcherFile`, `pathHook`, `writeLaunchers`, `readManifest`
and `PACKAGE_NAME`; installed, non-dry-run servers on `MIGRATABLE_PLATFORM_IDS`
from `listServerInstances`. Do not relabel the migration engine, duplicate the
algorithm or import shell defaults from core. Wire before use, including cold
CLI boot, `home/entry.ts`, explicit migration, serve and `server-migrate` group
stage, commit and rollback. Check fresh, read-only, empty, prior, staged and
interrupted homes with `home/migrat*.test.ts` and `server-install/*migr*.test.ts`.
Compare recovery, pending and committed markers, archive, private permissions,
launcher and PATH edits, live writer refusal and group health failure rollback.

## S5 — Remove the exception mechanism

Remove the file, exception type, reader, cache, counts, parameters, stale check
in `lint/run.ts`, tests of allowances and obsolete fixtures (including lint
plugin and reader tests). Keep unrelated baseline gates. Exercise both the AST
scanner and oxlint visitors against a first forbidden import, including type,
re-export and literal dynamic imports, a runner target and a legal shell import.
Keep missing, duplicate, stale and ambiguous map checks and the independent
`cez/bundled-feature-import` guard. Search tracked code for remaining support:

```sh
git grep -nE 'layer-import\.baseline\.json|[Ll]ayerImport(Baseline|Exception)|readLayerImportExceptions|staleLayerImports' -- ':!*.md'
```

Expect no lines (exit 1, not a Git error). Record the six decisions in an ADR,
amend ADR 0065 and reconcile active layer rules. Mark **step 5**, not the whole
roadmap, done. Name remaining layers from the final map, including partial ones
such as hosts and MCP. Report before/after counts there. Mark the spec done,
remove its plan link and retire this plan in the same change; preserve the scan
for final acceptance in the spec. Verify no links remain to the deleted plan.

**Removed rule text** (keep historical measurements as history). Before
retiring any additional rule, add its paragraph and disposition here.

| Paragraph | Disposition |
| --- | --- |
| Configuration: Preview requires `1` | Dropped because the owner approved default-on with explicit opt-out. |
| ADR 0065: feature examples include autosave | Dropped because autosave is required in every install. |
| ADR 0065: imports on a shrinking list | Enforced by unconditional `cez/layer-import` after S4. |
| ADR 0065: `compose.ts` wires features until registration | Dropped because S1 and S2 remove that wiring. |
| Core layer map spec: existing exceptions in Goal | Enforced by strict lint with no exceptions. |
| Core layer map spec: autosave feature row | Dropped because autosave belongs in core. |
| Core layer map spec: directory feature row | Moved to the final layer map. |
| Roadmap step 5: Preview and Activity proposal | Moved to the six-decision ADR. |
| Roadmap step 5: autosave and config classification | Moved to the six-decision ADR. |
| Roadmap step 5: misplaced install imports | Moved to the six-decision ADR. |
| Roadmap step 5: delete the baseline | Enforced by strict lint and the integrated scan. |
| Core layer map spec, Product decision 1: temporary `delegation/` and `worker-scope/` placement | Dropped because task supervision split them into core primitives, workers and conversations (ADR 0078). |
| Core layer map spec, Product decision 2: `pr` in forge, `worker` and `peer` in workers, the engine's listed supervisor import and worker branch pending a core task wait | Dropped because the sealed registry, bundled PR watcher and core `task` wait supersede that arrangement. The engine stays in core. |
| Core layer map spec, Layers: core paths and exclusions | Moved to `layers.json`, including launch configuration, task files and scope. |
| Core layer map spec, Layers: shell paths and forge exclusion | Moved to `layers.json`, including shell migration and the runner install route override. |
| Core layer map spec, Layers: workers row | Moved to the map and ADR 0078. |
| Core layer map spec, Layers: forge row | Moved to the map under GitHub and pull requests. |
| Core layer map spec, Layers: skills row | Moved to the roadmap inventory. |
| Core layer map spec, Layers: webhooks row | Moved to the bundled folder in the map (ADR 0075). |
| Core layer map spec, Layers: server install row | Moved to the runner and server install rows of the roadmap inventory. |
| Core layer map spec, Layers: migration row | Moved to the roadmap inventory. |
| Core layer map spec, Layers: other root files | Moved to the roadmap inventory for the surviving paths. |
| Core layer map spec: split `ci-wait/` paragraph | Dropped because the PR watcher moved out; the directory is core. Keep the original measurement as history. |
| Core layer map spec, Plan: stale-entry gate | Dropped because S5 deletes the list. Map checks stay. |
| Core layer map spec, Plan: 145 reasoned entries | Moved to historical Evidence. |
| Core layer map spec, Plan: lint guide and baseline maintenance | Dropped because ADR 0079 replaces that procedure. |
| Core layer map spec, Plan: future reduction and follow-ups | Moved to the roadmap and the spec's Enforcement section. |
| ADR 0065: core tool names and example layers | Moved to the current layer examples. Both import rules and all three binding rules remain. |
| Roadmap rule 3: name deletions from the layer list or another shrinking list | Dropped the layer option because no entries remain. Keep the requirement for remaining lists. |
| Roadmap step 5: rollout order | Moved to the completed step and the epic histories. |
| Roadmap step 5: launch imports | Moved to historical context for the first epic. |
| Roadmap step 5: remaining feature examples | Moved to the final map inventory. |
| Roadmap step 5: future Preview split | Moved to After step 5. Keep step 6 and installation open. |
| Empty baseline spec, Done when: plan exits | Moved to the integrated acceptance evidence and executable scan. |
| Empty baseline spec, Plan: implementation link | Dropped because delivery ends at S5. Keep the spec, decision and roadmap links. |
| Delivery sequence and individual slice instructions | Dropped because the procedures apply only to this delivery. Results stay in the epic and roadmap. |
| Measurement instructions | Moved to the roadmap report. |
| Integrated acceptance | Moved to the epic and spec. The coordinator still verifies the merged SHA and all five completed children before closing the epic. |
| Rollback | Moved to the PR. |

## Measurements, final acceptance and rollback

Before each move retain `squeal status --json <paths>` for the source files,
including server modules, split helpers and the jobs control. Record SHA and
`.selection.paths[].selects` only for complete selections. For a single path
cross-check `.selection.testFiles | length`. Keep the spec's original snapshot
as the reference. Pair every old file with its destination(s) and report each
count, delta and SHA, including increases and unchanged files. Do not sum
splits or compare unlike browser coverage. Resolve incomplete selections before
claiming the report. S5 records the last measured implementation SHA and its
own head evidence on the PR; the coordinator confirms the merged SHA separately.

On merged S5 the coordinator runs the scan at stage 5 and both tracker and
support queries, checks every row on the integrated tree, including live,
absent and upgrade evidence, and records the SHA and results on the epic.
Only then may the epic close. A closed issue is not proof of acceptance.

Roll back a failed slice by reverting its merge, newest dependent first.
Restore the matching map, lint and exceptions together. Stop the affected
server cleanly before replacing it. `HSQ_PREVIEW=0` disables Preview without
reverting other work. No data rewrite or rollback of saved work. A revert
does not restart processes already stopped. Recheck the previous exit before
resuming delivery.
