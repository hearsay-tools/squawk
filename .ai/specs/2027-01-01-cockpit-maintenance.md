# Restart and update Squawk from Hosts
Status: active

## Goal

An operator changes a plugin, restarts **one named server** on the same build,
reconnects and sees whether that process loaded the change. An online badge
cannot answer that question. A separate review lets a registered service
change builds. [ADR 0095](../../docs/adr/0095-cockpit-maintenance.md) assigns
ownership. These are requirements, not a list of shipped capabilities.

## Out of scope

With no saved hosts, keep local use independent of SSH and host discovery.
No second host directory, package manager, SSH installer or managed updater.
No general Settings host picker dependency, remote shell, cross-host task
coordination, new run state or automatic Continue policy. Never overwrite a
global npm install, npx cache or checkout. No required service, proxy, saved
host, network, new native dependency, config file, wizard or external database
for normal startup. Never load `.env`. Missing tools, offline discovery or a
read-only home must not prevent ordinary startup.

## Done when

- **Outcome:** An authorized operator can maintain the selected instance on each supported setup and tell restart success from plugin failure.
- **Proof:** Browser captures, native logs and recovery records on integrated `main` identify the target, old and new processes, exact build and package results.
- **Failure:** A replacement listener on the same port, even at the same version, invalidates a pending confirmation and cannot prove success.

## Evidence

**1A must add** these commands and `scripts/maintenance-gaps.json` before
feature work. Record each existing gap with an ID, owner and due slice.

| Command | Compare independently; prove the check fails on a negative fixture |
| --- | --- |
| `node scripts/check-maintenance.mjs --scope routes` | Registered routes and gateway forwarding vs permitted operations and channel checks. Add an unguarded entry. |
| `node scripts/check-maintenance.mjs --scope admission` | Task entry points and package writers vs calls through the shared gate. Bypass each in turn. |
| `node scripts/check-maintenance.mjs --scope coverage` | Required platform, owner, action and channel cases vs named automated tests and signed-off native evidence. Omit a required case. |

At each exit run all three on integrated `main`. Reject new and overdue gaps;
carry remaining assignments forward. Require zero gaps at 5C. Record start and
exit SHAs; use the phase start, not the current tip, as the base for range
checks. A source scan cannot establish the following runtime results.

| Exit and evidence owner | Required proof in addition to the slice results below |
| --- | --- |
| 1 · Web and API leads | 1440×900 and 390×844, light and dark, keyboard, deep links, no saved hosts, duplicate labels, offline, stale reply, grant loss, unchanged polling. Missing, invalid, `0` and `1` Dev flags; Stable default. |
| 2 · Runtime lead | Squeal lifecycle tests and browser evidence for direct and managed activation. Race two tabs, CLI, automatic update and a package write. Close the tab, kill the owner at each boundary, recover twice, reuse the port, account for each queued ID exactly once. |
| 3 · Platform leads | Native Linux systemd, macOS and Windows logs: install, sign-in, logout, cold boot before sign-in, account, runner credentials and PATH, restart, denied permissions, migration and uninstall. Unit checks and plist parsing alone do not count. |
| 4 · Release lead | Stage all three channels. Test locked Dev, flag removal, PR snapshots, moved tags, bad signatures, offline startup, full disk, old Node, incompatible plugins, previous-version homes, failed trial, refused rollback and successful recovery. No follow before commit. |
| 5 · Campaign lead | OS × terminal/service/managed × direct/hosted/SSH where applicable. Install, update and remove a plugin, restart, change version or verify manual guidance. Mix busy, paused, newer, external and unreachable peers. Check channel ownership and listed effects. Name unsupported combinations; a missing required cell blocks completion. |

## Plan

### Reuse Hosts

The three sequential deliveries under hearsay-tools/squawk#6278 are dependencies.
H1 is under review in hearsay-tools/squawk#6349 at design time. H2 and H3 are
not final. When each lands, record its merge SHA, actual route and schema,
screenshots and negative cases. Check [Hosts §8](2026-12-30-one-cockpit-many-hosts.md#8-the-hosts-page)
and its [action, crash and lock tables](2026-12-30-one-cockpit-many-hosts.md#actions-on-the-hosts-page)
against `main` with the Hosts owner. Drop duplicate work. Get approval for
changed behavior before sharing code. H1 alone does not unlock H2 or H3.

| Dependency | Hosts owns | Maintenance adds |
| --- | --- | --- |
| H1 · hearsay-tools/squawk#6342 | Ground, switch and chip links to `/hosts`; **This server** first and directly saved hosts only; load, projects, versions, connections and admin limits | Include the local row in selection. Extend the version cell and actions, outside remote-only controls. Link the update notice to the exact row, including `#host-local`. |
| H2 · hearsay-tools/squawk#6343 | Per-row Plugins, local and remote inspection, trust review and changes, both grants, reconnect invalidation, limited gateway exception and target restart notice | Turn that notice into **Review restart** and per-package results. Use the same action from Settings. |
| H3 · hearsay-tools/squawk#6344 | Saved-host Pause, Start, Update, default-on follow, confirmed override, idle check, starter claims, pause precedence and crash recovery | Add **Restart** to that queue. Reuse target admission. Show follow policy, affected hosts and individual outcomes in the main update review. |

Keep the connection form, guide, remote-only Edit and Remove, and metrics
cadence. Do not query packages in the three-second loop. Use one compact menu
and a full-width status line on phones, not a new column. Show directory
recovery. Read authority and blockers on demand. A saved revision detects
edits; a connection stamp invalidates drafts on reconnect. Neither identifies
a process. On grant loss clear privileged data and refuse further changes.

### Delivery and acceptance

D0 is this spec and decision. Land both before code. **After** means merged
and accepted on `main`; each phase also requires the preceding exit. Keep
changes independently landable. Overlap 1B and 1C only if their actual edits
and effects allow it. Keep one integration order for shared page, client,
gateway, startup, package, admission and installer changes. Native fixtures,
accounts and signing design can be prepared independently.

| Slice | After | Change and acceptance on main |
| --- | --- | --- |
| 1A | D0 | Establish the three inventories and owned gap list. Reject an added unguarded entry. |
| 1B | 1A | Extend `update-check.ts`, version comparison and the Ground notice. Give correct non-blocking guidance for all channels, locked Dev, pins, offline and unknown installs. Change no installation files. |
| 1C | 1A + H1 | Expose read-only launch capabilities through the typed client on the right row. Test stale identity and grant loss. No execution yet. |
| 2A | Phase 1 + H2 + H3 | Close remaining admission races, including CLI and in-flight package writes, with the Hosts owners. Concurrent work queues or prevents stop. No duplicate gate. |
| 2B | 2A | Add foreground owner, durable requests, direct restart and reconnect proof. Restart once for normal npx, hosted loopback and no-project boot. Ctrl-C stops. Guide unowned launches. |
| 2C | 2B | Connect H2 and Settings to direct restart. Verify install, upgrade, removal and grouped changes against the new process. |
| 2D | 2C | Repeat on a managed machine through H3 without changing version comparison. Reject a sibling process, pause, removal and stale grants. |
| 3A | Phase 2 | Introduce launcher ownership and service CLI install, status, restart and uninstall on Linux. Prove login and optional boot startup without a proxy. Preserve data on uninstall. |
| 3B | 3A | Add macOS login agent and optional boot daemon. Verify runner availability across logout and boot. Keep ngrok separate. |
| 3C | 3B | Add Windows login task and optional native service adapter. Verify sign-in, boot account, spaced paths, stop, process-tree cleanup and restart. |
| 3D | 3C | Explicitly adopt existing Ubuntu and Mac installs. Use the [installer journal](../../docs/adr/0040-journal-installation-and-respect-shared-artifacts.md). Dry run, interruption and undo preserve domains, ports, account, grants, separate proxy and saved state. No silent conversion. |
| 4A | Phase 3 + separate owner approval for protected workflows | Publish signed release metadata from `release.yml`, `nightly.yml` and `ci.yml`. Verify staged samples independently; reject tampered, stale and wrong-channel samples. Do not apply builds. |
| 4B | 4A | Add service preparation and CLI update. Serve the old build during staging. Preflight, switch and prove activation. Faults on either side leave a proven version or stop for repair. |
| 4C | 4B | Offer service update on **This server**, local and hosted. Gate H3 follow on committed activation. Prove managed Dev follow without flag inheritance and independent opt-in on the same machine. |
| 5A | Phase 4 | Allow explicit delegation to an independent remote service launcher. Restart or request a compatible verified build. Recover mixed versions without general gateway traffic. |
| 5B | 5A | Add native Windows SSH probe, paths, runtime transfer and persistent start. Disconnect, reconnect and repeat H2, H3, restart and delegation tests. A Windows service alone does not prove SSH support. |
| 5C | 5B | Verify the full matrix, recovery instructions, multi-host impact and partial results. Reconcile all gaps. |

### Review and result

| Target | Offer and limits |
| --- | --- |
| This server · normal terminal | Start a small foreground parent by default. **Restart this server** keeps the exact build. For an update, **Copy command** gives the exact version and where to run it. |
| This server · registered service | **Review update → Update and restart**. Name the build, blockers, plugin changes, affected hosts and fallback. Never update silently. Use a named non-privileged runtime account for login or optional unattended startup. |
| Managed SSH process | **Restart** names the host and keeps its build. A user pause requires explicit **Start** instead. **Update** remains H3's action. |
| Independent service over SSH | The target launcher must accept explicit delegation. Otherwise give instructions for that server. A connection is not ownership. |
| External, legacy, custom, PR preview or unknown | Keep allowed plugin operations. Explain the missing permission, owner or version. Give a manual update step only when known. Never guess a command, substitute the local server or claim success. |

Review each plugin install, update or removal on one target. Group pending changes into one
restart there. Warn about other instances sharing that home's packages;
never restart them. Compare `plugins.json` with the new generation's actual
load report. Show **Loaded** for the expected release, **Skipped** with a
safe reason, verified absence for removal, or **Still pending** for unproven
activation. Restart and package results are separate.

For main, warn that all connections will drop briefly. Keep the route and
unsent drafts. Track reconnect outside the table so lost health or row
unmount cannot erase progress. For a remote, reconnect only its row. Main
and siblings remain usable. Offer refresh after proof; never force reload.

### Channels and version mismatch

Stable is the default. Keep explicit pins. Nightly requires selection.
Only `HSQ_ENABLE_DEV_CHANNEL=1` in the server or registered launcher's
environment unlocks Dev **for that independent launcher**. Unlocking neither
selects nor subscribes. Require explicit Dev selection and exact build review. Without it, hide Dev, skip Dev lookups and reject
new Dev selections server-side, including stale plans and direct API calls.
Manual npm use is unchanged. Use only the [verified main snapshot](../../docs/publishing.md#preview-channels)
from `ci.yml` → `publish-snapshot` for Dev. Reject PR snapshots, branches
and arbitrary URLs. Resolve tags to an exact build. A changed resolution
requires fresh review. For service updates verify signed metadata, channel,
runtime, plugins, data compatibility and recovery on every channel. Block
known plugin incompatibility and unproven recovery.

Removing the flag on launcher restart invalidates pending Dev selections,
not the running build, same-build restart or reconciliation of committed
operations. Identify installed Dev and offer compatible Stable or Nightly
for explicit review. Never silently downgrade or swap equal-version artifacts.

H3 follow is on by default. Only a **strictly older**, idle, unpaused,
managed target started by this server can automatically follow its exact
verified, committed build. Compare full semantic versions including
prereleases. Equal, newer, incomparable and manual-only peers do not follow.
Never downgrade a managed peer. A follower neither resolves `dev` nor needs its own flag. Never forward the
flag or share opt-in with another service on the machine.

Before updating main, show disconnects, eligible followers and waiting work
with a way to resolve it first. Normal task traffic requires the exact same
version. Limit mixed-version control to versioned status and repair through
the existing control channel. Guide unsupported peers manually. Report each
follower failure separately after commit; do not roll back healthy siblings.

## Case tables

These are minimum boundaries. Before implementing each lifecycle, map them to
the actual writes, claims and fault tests on merged `main`. Keep host logic in
the Hosts feature. Never run `server-deploy` in a request handler.

### Authority and failure

The browser requests a plan, confirms it for one named target and reads
progress by operation ID. Bind review to the saved ID and revision if applicable, installation, actual
listener, process generation, starter or service, current and requested
builds, expected plugin releases and caller permissions. Recheck before each
irreversible step. Store no credentials. Keep Host, Origin and redaction rules.

| Case | Result at execution |
| --- | --- |
| Direct cockpit | Require `settingsAdmin` on this server. Hosted loopback needs the grant on its actual listen port. For port zero show the assigned target port in `hsq remote-settings enable --port …`, not the tunnel or a default. Non-loopback gets no grant. |
| New remote action: main and target admin | Also require matching starter or explicit independent delegation. Never transfer authority. |
| Main only | Target refuses. No change. |
| Target only | Main refuses. No forwarding. |
| Neither | Refuse and redact. No change. |
| Reconnect, changed entry, listener, grant, release or owner | Invalidate stale confirmation. Do not infer identity from port, PID, cached health or `up_to_date`. |
| Duplicate request ID | Same intent returns its operation; reject conflicting intent. Recheck access for reads. |
| Lost reply, timeout or closed tab | Read status by ID before offering another action. Re-read manifest and load report for package writes. Never replay a mutation or treat timeout as cancellation. |
| Busy | Show blockers and how to resolve waiting tasks. Wait for idle or cancel before stop. No force. Only H3's managed **Update now** retains its second confirmation and existing CLI override. |
| Unknown work or lost proof | Refuse to stop. Explain what the operator must verify. |

### Lock and ownership cases

Use short SQLite transactions and OS-released claims, not takeover files.
Never hold a database transaction across network or process waits. Serialize
by instance and shared package home, not run ID. Unknown is not idle.

| Path | Locks or claims in order | Owner check and missing or unreadable evidence |
| --- | --- | --- |
| Inspect or confirm | Resolve entry → check grants, identity, release and blockers → bind intent | Invalidate on uncertainty. No mutation. |
| Direct restart or service switch, including CLI | Claim target operation → exclude package writes → close admission → recheck owner and idle → record stop intent | No verified launcher, read-only state, unknown work or competing owner: refuse, reopen if closed here and drain. |
| Managed restart | H3 action slot → remote package exclusion → target admission → H3 host-server transaction | Check starter on target, including against CLI races. Missing or foreign claim: refuse. Never wait holding a conflicting lock. |
| Package mutation, cockpit or CLI | Take shared home exclusion before writing; honor it through completion | An in-flight writer blocks maintenance, including automatic stops for update. Maintenance blocks new writers through activation or recovery. Coordinate both directions with H2/H3 before sharing shutdown paths. Unreadable state blocks mutation. |
| Pause | H3 pause transaction independent of action slot | User intent wins, including during start. Never clear it on recovery. Unreachable or unreadable target: report failure. |
| Remove | Saved directory transaction only | Forget only; refuse unreadable directory. Recheck before each step. A sent step can finish. No implicit restart or re-add. |
| Admission closed | Save starts, workers, schedules, automations, Continue and retries through normal run storage | Count pre-existing queued, running and waiting work, not the page metric. If busy, reopen and drain. Waiting holds neither admission nor package exclusion. Cancellation or revocation before stop unwinds the attempt. |

### Process exits

The long-lived process claims its resource in one SQLite write transaction.
Use existing process helpers and their tests for leader-first exit, ignored
SIGTERM, zombies and unreadable or reused start identity.

| Case | What stops it | Default result |
| --- | --- | --- |
| Normal stop or Ctrl-C | Foreground parent stops its exact child | Exit without restart. |
| SIGINT before launch | Parent cancels launch | No child. |
| SIGKILL before launch | OS releases ownership | No child. |
| SIGINT after launch | Parent propagates stop; child also watches parent channel | No foreground child survives. |
| SIGKILL after launch | Foreground child exits on private channel loss | No orphan relaunch. |
| Service launcher dies | Service manager may restart the registered launcher | Reconcile any surviving child before acting. Never run two. |
| Deleted, forged, unreadable or reused stop handle | No signal on that evidence | Refuse termination and replacement without proof. |

### Crash consistency

Only the target persists restart or service facts. Keep H3's own managed
update recovery, starter claims and pause reasons; no mirror scheduler.
The launcher reconciles on start or status read without a browser or run
session. A same-build restart skips staging and never selects a new artifact.

| Transition | Persisted writes in order | Interruption | State on disk | Recovery trigger and step | Recovered state |
| --- | --- | --- | --- | --- | --- |
| Request | Intent → stage files | Before or during stage | Intent or incomplete stage | On read discard incomplete stage; revalidate before retry | Old build serving |
| Prepare | Verify stage → promote immutable build | Before or after promotion | Partial stage or inactive build | On start or read verify again; never activate by presence | Old build selected |
| Close admission | Queued arrivals → stop intent | Before intent | Ordinary queued records | Old process reopens or next normal boot drains | No lost arrivals |
| Stop | Stop intent → child exit | Old child live or dead | Intent and prior claim | Reconcile exact child and pause; never launch while it might live | Proven stop, pause or operator repair |
| Switch | Record candidate and previous build together → launch trial | After exit, before launch | Old pointer or chosen candidate | Owner reads recorded choice and proves no surviving child | One selected build |
| Trial | Trial claim → prove child, grants, queue and data → commit active build and result together | Before commit | Unproven trial | Owner checks private child channel plus uncached identity, new generation, exact build and data | Commit on proof, otherwise recover below |
| Release | Commit → reopen admission → drain | After commit, before or during drain | Terminal result and possible queued records | Start or read drains through existing task claims and verifies package report | Each queued ID executes once; no resend |
| Roll back | Prove trial exit → record recovery attempt → launch previous build → record result | Before or after recovery launch | Attempt absent or recorded, possible live child | Reconcile that attempt and verify child and data before reopening; never retry an uncertain launch | Proven rollback or stopped for repair |
| Recovery interrupted again | Repeat applicable step | Any boundary | One of the states above | Reconcile from target facts, including prior recovery attempts | Never repeat terminal completed, cancelled, failed or rolled-back operations |

No split candidate/previous or active/result state is possible: each pair
commits in one transaction. Keep execution and outgoing follow closed during
trial. A managed restart also needs the intended new starter claim; never
accept a sibling listener sharing the home.

### Rollback (one-way door)

On identity mismatch, failed readiness, missing saved data, incorrect grant
or unaccounted queued work, the launcher must prove ownership and stop the
trial before restoring anything. Record the single recovery attempt before
launching the previous verified build. After interruption reconcile that
attempt, never start another. Require compatible data and shared writers.
Otherwise keep the target stopped with the recovery record; on uncertain
ownership do not signal or relaunch.

The operator disables further changes and preserves the home and logs.
Reconcile later writes before restoring a consistent pre-change snapshot,
or repair forward. Verify account, port, projects, runs, transcripts, home
configuration, grants and plugin load before reopening. The maintainer
withdraws the bad release and notifies affected operators. A code revert
cannot undo migrations, plugin side effects, interrupted work or remote
updates already applied.
