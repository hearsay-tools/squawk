# One cockpit for all hosts
Status: draft

## Goal

A user with several hosts works with projects and tasks, not with hosts. A task on another host opens as fast as a local one, every total covers every connected host, and a repository that is on two hosts is one project. The host is a small tag on a task.

The servers keep the shape of [ADR 0077](../../docs/adr/0077-run-remote-tasks-on-full-squawk-servers-behind-a-gateway.md): one full Squawk server on each host, and the main server as the gateway. The change is in the cockpit.

The owner chose on 2026-12-30: one project for each repository (H1), and a spec only. **No part starts before the owner says so**, because other work on the same pages is in progress.

Visual target: [`docs/mockups/one-cockpit/`](../../docs/mockups/one-cockpit/). Where a drawing and this spec differ, this spec wins. The words "This server" and "host" keep their meaning. A **copy** is a project on one host.

## Out of scope

- Workers, task messages, automations and schedules across hosts. Each stays on the host that started it.
- Logins. No credential moves between hosts.
- Live preview on another host, and plugin screens that the main server does not have. Both keep today's behavior.
- A choice of host by Squawk ("least busy"). **Run on** shows the load and the user chooses.
- Moving a task from one host to another.
- Different Squawk versions that work together. ADR 0077 §3 stays.
- An index of remote tasks that survives a restart of the main server.

## Done when

- **Outcome:** With two connected hosts, Tower, In flight and Hangar show the tasks of both in one list with one total. A click on a task of the other host opens it with no page load, and its new messages appear as they are written. A repository on both hosts is one row in the project switch.
- **Proof:** Browser E2E with a main server and two remote servers, where two servers have a project with the same id and the same Git remote. One test answers a decision of another host in Tower. One opens a remote task, checks that the document did not load again, and sees a new message in less than one second. One starts a task on each copy from the same form, with a file, and checks which server has it. Screenshots at 1440 × 900 and 390 × 844, light and dark.
- **Failure:** While a host is offline, its tasks stay visible and are not counted, and an action on them is refused with the reason. An action never goes to the other copy instead. With no saved host, every page and every request is as before.

## Evidence

Code read at `35b03a7f1`. Observed on 2026-12-30 with three real servers with mock agents and one unreachable host, on one machine, so with no network delay.

- **Totals are wrong:** Tower on All projects said "2 decisions need you" while six tasks waited. In flight said "2 tasks in flight" with three more under "On other hosts", without stage and last output.
- **The cost of a host switch:** a page load, 173 to 174 requests, last response after 830 to 850 ms (three runs). A switch on the same host took 28 ms (one run).
- **Two copies have one id:** a project id comes from the folder name (`allocateProjectSlug`, `packages/cezar/src/workspace/projects.ts`). `parcel-pilot` had the same id on two servers.
- **The repository is known:** each server sends `repoIdentity` from the Git remote (`remoteRepositoryIdentity`, `packages/cezar/src/core/forge-registry.ts`). Both copies had the same value in `GET /hosts/projects`. It is absent without a readable remote, for a missing folder and while details are pending. **Run on** already matches with it.
- **The main server has the rows:** `HostRunsIndexManager` keeps the task index of each connected host and sends its changes on the workspace stream (`packages/cezar/src/features/hosts/runs-index.ts`). Rows stay as `stale` when a host disconnects. They are gone after a restart of the main server.
- **The gateway already streams.** `POST /hosts/build-box/api/v1/workspace/run-events` answered `text/event-stream`. The first frame came after 15 ms, and a message sent through the gateway was on the stream about 1 ms after its request. `GET …/workspace/activity` answered with stage, last output and waits. The browser does not use the stream for another host, because the live worker has the main server's paths in its code (`packages/web/src/api/live-worker.ts`) and an API base with a path selects polling (`usesFiniteTransport`, `live-coordinator.ts`). A remote task is read every 2 s, lists every 5 s (`live-fallback.ts`).
- **One host for each page:** the API base, the router basename, `queryScope()` and the browser's online state each hold one value (`packages/api-client/src/utils/project-scope.ts`, `packages/web/src/lib/host-context.ts`, `packages/web/src/api/host-connection.ts`). `queryScope()` has 181 uses outside tests; 88 of them are the project id of a request, the others are mostly cache keys. `clientForHost` can already address one host for each call. Run history context and permission answers do not use it.
- **Load is optional:** `GET /workspace/resources` answered `{"state":"disabled"}` with default settings.
- **Host actions:** add, change and remove have routes. Stop, start and update are functions that only the CLI calls (`packages/cezar/src/features/hosts/host-actions.ts`).

## Design

### 1. Which copies are one project

- Copies with the same `repoIdentity` on different hosts are one project.
- A copy without `repoIdentity` is a project alone.
- When one host has two copies with the same identity, no copy with that identity is joined. Each is its own row and names its host. A guess here could mix two checkouts that the user keeps apart on purpose.
- `repoIdentity` leaves out an SSH or Git port, so two Git servers on one host name with the same repository path look like one. **Run on** has this limit today. The project rows still name the host of each copy, and an action always goes to the copy it names.
- **Unknown is not none.** Today a server sends no `repoIdentity` for a project whose folder is missing (`computeProbe`, `packages/cezar/src/workspace/projects.ts`) or whose details are still pending. So part d saves the last known `repoIdentity` with the project in the list of its server, and the server sends that value in both cases. Only a folder that is there and has no readable remote clears it. A copy that never had a known value is a single row until it has one.
- So a copy whose folder is missing stays part of the project, but cannot take a new task.
- The saved project list of an offline host counts for the join, so a project does not split when a host goes offline.
- The **first copy** gives the project its name, its place in the list and its address: the copy on This server, else the copy on the first host in the saved order. The state of a host does not change which copy is first.

### 2. Addresses

- `/p/<project>/…` and `/h/<host>/p/<project>/…` stay valid. A task address names one copy, and never redirects to another.
- The station pages of a joined project live at the address of the first copy. The station address of another copy redirects there and keeps its search parameters.
- `/h/<host>/needs-you` redirects to `/needs-you`. `/h/<host>/working` and `/finished` redirect to the page with the filter `host=<host>`, which both pages have.
- Ground pages of a project (Git, Skills, Workflows, Automations, project settings) are about one copy. With two or more copies a **Host** picker stands beside the title. It changes the address.
- The station pages of a project whose first copy is on an offline host still open. They need the project list and the index of the main server, not an answer of that host.

### 3. The host tag

A small server mark and the host name, in muted text.

- It shows only for a host that is not This server. No tag means This server.
- It is on task rows, on the open decision, in the lock panel, in the thread header and in search results.
- While the host does not answer, the tag reads "build-box offline" in the danger color.
- It is never a link. The host chip in the bar and **Hosts** lead to the Hosts page (§8).

### 4. Stations and the bar

**One rule for every total:** a total counts only the tasks of hosts whose index is current: the host is connected, its index is loaded and the index is not `stale`. This is `known` in `getSignalsSnapshot` (`runs-index.ts`). A connected host can have a stale index, when the reader of its index ended. In this spec, "not confirmed" means every host with rows that are not current. When rows of another host are on the page, the line under the heading gives their number and names the host: "3 more on build-box, not confirmed". When a host has no loaded rows, the line says "Tasks of night-owl are not counted: offline".

| Part | Change |
| --- | --- |
| Tower | Lists the decisions of all copies in scope in one order: required ones first, then the longest wait. Decisions of one task stay together. The open decision reads, answers and drafts on the host of its task. Decisions of an offline host come last, cannot be answered and are not in the count. Decisions of a stale index keep their place and can be answered, but are not in the count |
| Tower, Today | Sums the answers of all connected hosts. It is a read of its own, so a stale index does not stop it. No line while one of them has not answered, as today for a project |
| In flight | One list, no "On other hosts" group. Every row can be selected and has stage, last output and lock panel. The scope shows them all. A queued task names the queue: "2nd in the queue of build-box" |
| Hangar | One list for the unread and one for the read results. The archive rules of [Hangar §4](2026-12-27-hangar-intake-new-task.md) stay |
| Intake | Reads one copy: the first copy if its forge answers, else the next copy in the order of §1. Every write from the page goes to the same copy. The task badges look at the tasks of all copies, so an issue shows its task wherever it runs |
| Project switch | No host sections. **Need you** and **Unread results** stay first, with their rules for order and for the page that a row opens. Every project follows, also one that a group lists, then one **All projects**. A joined project has one row in each part, with the counts of all its copies whose index is current; its place in a group comes from the copy with the oldest time. A row names its hosts in the second line. The order is that of This server; projects that are only on other hosts follow in the order of the hosts |
| Elsewhere chip | Counts the other projects on all connected hosts. Absent on **All projects**, because nothing is elsewhere |
| Command palette | Finds the tasks and projects of every host from every page |
| Notifications | A task of another host notifies as a local one does |

Reorder by drag stays for projects that have a copy on This server, because the order is stored in its project list.

The time since an output or a wait is measured on the clock of the host that sent it. The start times of two hosts are compared as the hosts sent them. A host with a wrong clock can sort wrong; Squawk does not correct it.

### 5. New task

- **Run on** shows when the project has two or more copies. It is a setting of the form, as Model is. A change loads nothing and moves nothing.
- The menu lists each copy with its number of tasks in flight, and its CPU load when that host samples it. Hosts without the project follow: "does not have parcel-pilot", with **Add it there**, which opens **Add project** for that host. Offline hosts come last and cannot be chosen.
- The default is the host of the last start of this project in this browser, if that copy can take a task. Else the first copy that can. A copy can take a task when its host is connected and its folder is there. With no such copy, Start is off and the form gives the reason for each copy.
- Text, files and settings stay on a change. Runner, account, model, skill, workflow and template come from the chosen host. When it does not have the current choice, the form uses the host's default and says so: "fix-bug is not on build-box". The earlier choice comes back when the user returns to the first host before the start.
- Files stay in the browser until the start and then go only to the chosen host.
- A project has one draft, not one for each copy. **The key of the draft is the `repoIdentity`**, for a joined project and for a single copy. So a copy that is added or removed, or a new first copy, changes no key. A copy without `repoIdentity`, or with two checkouts on one host (§1), uses its address, as today. While the server has never sent the value and the details are pending, the text is under the address too. When the value arrives, the open form keeps its text and the draft moves to the new key; if that key has a draft, the rule for two drafts applies.
- **A draft follows its repository.** The key changes only in three cases. (1) Upgrade: State restore has the rule. (2) A second checkout appears, so the repository no longer joins: the draft goes to the copy that **Run on** named in it, else to the first copy; the others start empty. When the second checkout goes away, the drafts of the copies join as in the upgrade. (3) The Git remote of a copy changes: the draft stays with the old repository while a copy of it is left, else it goes with the copy, and if the new repository has a draft too, the rule for two drafts under State restore applies. Text that no project can show stays saved; it is never deleted by a change of the project list.
- Files and a plan are in the memory of the page under the same key and move with the text.
- A failed start never tries another host. After a lost connection the form says that the start could not be confirmed on that host, as today.
- **Add project** asks for the host when more than one is connected.

### 6. How the cockpit addresses a host

The host becomes part of the project address. It is never taken from the page.

- `ProjectAddress` becomes `{ hostId: string | null, projectId: string }`. `hostId` is required; `null` is This server. So the compiler finds a call that forgets the host.
- The active scope holds this pair and keeps one writer, the project scope provider. `queryScope()` splits in two: one function gives the first segment of a cache key, which differs for each host, and one gives the project id of a request. For This server the key segment does not change.
- **A read takes its address together with its cache key.** Today the client reads the API base when it sends the request (`withApiBase`, `client-core.ts`), and a page load separates two hosts. Without that load, a retry or a refetch of the first host's query could go to the second host and fill the first host's cache. So the query function gets the address that made its key, and passes it to the client for the first request, each retry and each refetch.
- **A write takes its address when the user acts**, not when the request is sent.
- The global API base goes away. A client without an address reaches the main server only. A lint rule refuses a read or a write that takes the active scope inside its query or mutation function.
- Workspace reads split into two lists. The main server owns hosts, appearance, notifications and the project order. Each host owns its health, capabilities, accounts, limits and plugins, and their cache keys include the host.
- **One router for all hosts.** A small wrapper around `Router` derives the basename from the current address at each render, so links inside one host stay as they are written today. A link to another host uses one link component that takes an address. Both change the page without a load.
- One offline host stops only its own reads. The browser-wide online state follows the browser and the main server. When the host is back, its reads run again.
- Saved browser state keeps its keys (`cez-host:<host>:…`). The key comes from the address, not from the page.
- `isHostPrefixed` of the plugin kit keeps its name and means "this screen is about another host".

### 7. Live updates

- The rows of all hosts already come on the workspace stream of the main server. Nothing changes.
- **An open task of another host streams through the gateway.** The shared live worker opens `workspace/run-events` of that host while a page shows a task of it. The rules of [ADR 0027](../../docs/adr/0027-coordinate-browser-live-demand.md) for leases, attempts and generations apply to each stream.
- At most two such streams are open for one browser. A browser without HTTP/2 allows six connections to one server, and the main server uses two streams. A third host uses today's timed reads.
- Activity of another host is read every 5 s while a page that needs it is visible, one read for each host. That is the rate of a remote page today.
- When a stream ends, the page uses timed reads until it connects again.

### 8. The Hosts page

**Hosts** is a page in the Ground menu and the one place about hosts. It replaces the link to the guide.

- A row shows name, SSH alias, state in words, version, tasks in flight, projects, load when sampled, and the reason when the host is not connected.
- Actions: **Pause**, **Start**, **Update**, **Try again**, **Rename**, **Remove**, and **Add a host** from the SSH config. Add, change and remove use today's routes. Pause, start and update get routes that call the functions of the CLI.
- Every action needs `settingsAdmin`. Other users see names and states only, as `GET /hosts` answers today.
- **Start** and **Update** run one at a time for a host. **Pause** and **Remove** are never refused because of them (see Lock and ownership). The state change arrives as today, so another browser sees it too.
- Update never replaces a server that Squawk did not start, as today.
- **The check and the stop are one step on the host.** Today the CLI reads the active tasks and then sends a separate stop. An automation, a schedule, a worker or a CLI start on that host can begin a task between them. So the update sends the server of the host one request, **stop when idle**, and that server does all of it. It closes its admission for everything that makes a task run: a new start, **Continue**, a worker, an automation, a schedule and an automatic retry. Each is saved as queued and does not run. It counts the queued, running and waiting tasks that were there before. With none, it writes the pause record and ends; what it queued runs after the start of the new version. With one or more, it opens admission again, runs at once what it queued, and answers with the number; the update does not go on. No step waits for the caller.
- **Update now** and `--now` do not use this step. They stop tasks, as today, and the confirmation names the number.
- A host whose version does not have this step is not updated automatically. Its row offers **Update**, with today's check. So the first update after part e ships is by hand.
- **A pause for an update is not a pause by the user.** The pause record of the host gets a reason, `user` or `update`. **Pause** always writes `user`, also over `update`. Stop when idle writes `update` only if there is no `user` record, in the same transaction, so the order of the two does not matter. A check that finds `update` of its own server continues the update. A check never clears `user`. A record from before this change counts as `user`.
- **Update the other hosts when this server updates** is one setting, on by default. When a host has an older version, was started by this server and is not paused by the user, the main server asks it to stop when idle at its regular check, and updates it when it stopped. It never installs an older version. A host with tasks, holding ones too, waits; the row says "waits for 2 tasks" and offers **Update now**.
- While a host waits for its update it is cut off (ADR 0077 §3), and after the restart of the main server its rows are not loaded. The page and the stations say this. This spec does not solve it.
- Settings that differ for each host (runners and accounts, plugins, limits, projects) have the same **Host** picker as §2. Appearance and notifications have none.

### 9. Packages on one host (hearsay-tools/squawk#6343)

**Plugins** expands one administrator row, including **This server**. Use the
[marketplace review](2026-12-25-plugin-marketplace.md#http-routes), not a host-prefixed client.
The host label and ID stay in the review and confirmation. A change is sent only to that server,
but servers sharing its home share installed packages. The page names the server to restart.

| State or event | Result |
| --- | --- |
| Closed, or no main grant | No package reads. No controls without the main grant. |
| Open | Check the selected connection and process independently of capacity polling. |
| Target grant absent | Browse only. Show the enable command with the actual listener port. |
| Granted | Review an npm or GitHub source. Confirm the reviewed digest or explicitly confirm removal. |
| Unknown, absent, incompatible, disconnected, restarted or replaced | No fallback. Drop pending confirmations and ignore late answers. |
| Refused before start | No ownership of an operation. Check grants and installed state again. |
| Reply lost after submission | Report unknown. Read status and installed state again. Never replay. |
| Reopened or reloaded | Check again. Do not recover confirmation or ownership from another tab or storage. |

## Plan

Five parts, in this order. Each can ship alone.

| Part | Content | Needs |
| --- | --- | --- |
| a. Totals and lists | §3 and §4 for All projects. History context, permission answers and Activity take a host. A task of another host still opens with a page load | – |
| b. No page load | §2 and §6. Starts with the router wrapper and one E2E over two hosts; if the wrapper fails, stop and change this spec | – |
| c. Live tasks | §7 | b |
| d. One project | §1, §5 and §4 for a joined project | a, b |
| e. Hosts | §8 | The **Host** picker of settings needs b |

Before part a starts:

- Read this spec again against `main`. On 2026-12-30, hearsay-tools/squawk#6266 gave each server its own **All projects** row and hearsay-tools/squawk#6274 added the group **Unread results** to the project switch. Part a keeps the groups and replaces those **All projects** rows with one.
- hearsay-tools/squawk#4642 (files with **Run on**) is solved by part d. Do not build it separately.

With part a, amend nothing. With part b, amend ADR 0077 §1 and ADR 0029. With part c, amend ADR 0077 §1 and ADR 0027. Each part updates `docs/remote-access.md` and `docs/mobile.md` where they describe its pages.

## First delivery (2027-01-01)

The owner approved two parts of this spec on 2027-01-01. They ship before the plan above and do not change it. The rest of this spec is still a draft.

**The rule for hosts (owner, 2027-01-01):** a project is always on one host. Only **All projects** of the server that is open in the browser mixes hosts, and there each task of another host names its host.

| Issue | In scope | Not in scope |
| --- | --- | --- |
| hearsay-tools/squawk#6323 | Tower on **All projects** lists the decisions of all connected hosts, and the user answers them there. §3 for the host tag on a decision, and the totals rule of §4 for Tower, the bar and the **All projects** row of this server in the project switch. Each other host keeps its own row, which reads "All projects on build-box" | One list on In flight and Hangar, a task of another host without a page load (§6), its live transcript (§7), notifications. The radar and the Today line cover this server only and say so |
| hearsay-tools/squawk#6324 | The project picker of **New task** on this server lists each repository once, over this server and all connected hosts. Copies are one row by the same Git remote, as in §1 | **Run on** as a setting without a page load (§5), files that move with the draft (hearsay-tools/squawk#4642), **Add it there** |

The first slice of §8 (hearsay-tools/squawk#6342) also ships separately. Ground, the host
chip and Manage hosts open `/hosts` on the main server. The page links to the guide.
It counts This server and connected direct hosts. Administrators can add, edit, retry or
forget a connection and compare CPU and memory every three seconds. Sampling is independent
of scheduling. Other users see names and states. Pause, Start, Update and host-specific
settings remain out of scope for this slice.

How a decision of another host is addressed in this delivery:

- The part of the page that shows the decision has the host in its project scope. Every read and write, cache key, draft key and link in that part takes the host from there. Without a host, an address means the active host, as today. §6 makes the host a required part of the address later.
- A cache key of another host starts with `host` and the host id. The keys of this server do not change, so saved drafts stay.
- The live stream names a task by project and run id only. So an open task of another host is read on a timer and never through the stream.

**Open decisions:** H1 stays the direction of the owner, but no part of it ships here: a project page still shows one host. H5 is used by the picker in hearsay-tools/squawk#6324 and stays proposed for project pages. H6 stays proposed, and nothing here depends on it.

### Follow-up: scopes, radar and in-place starts

- **All hosts** is the combined station when hosts are configured. **All projects** is per server (`?scope=local` for the main server, `/h/<id>/` for another). The switch names the server beside the project. Omit the main server section when it has no projects. An idle startup project can be unregistered permanently without deleting its files or history.
- Both radars join current tasks to activity by host, project and task. Show unknown stages on the outer ring. Keep unconfirmed rows out of live totals. Today stays local.
- Project and Run on switch the destination of the open form in place. The draft stays with the opening form, including when a server has no local projects. Keep attachments in memory, reset checkout-specific options and never substitute another host for an unavailable choice. Start links to the remote task without redirecting. This does not merge drafts by repository or change project page addresses.

## Case tables

### State of a host and what the pages show

| Host | Rows | In the totals | Actions on its tasks |
| --- | --- | --- | --- |
| Connected, index current | Live | Yes | On |
| Connected, index stale (its reader ended; Squawk reads it again) | The last rows, with "not confirmed" | No, until the next full read | On; the host answers, and it refuses an action that no longer fits |
| First connection, no rows yet | None; "Loading tasks of build-box" | No | – |
| Connected, and the first read of the task index failed | None; the error with Retry, and "not confirmed" | No | – |
| Trying again after a loss | The last rows, dimmed, with the time they were true | No | Off, with the reason |
| Offline, rows loaded before | The same | No | Off, with the reason |
| Offline since the start of the main server | None; the line names the host | No | – |
| Another version, or an action by the user is needed | The last rows if loaded | No | Off; the reason links to **Hosts** |
| Paused by the user | The last rows if loaded; no host chip, as today | No | Off, with the reason |
| Removed | None | No | – |
| The browser lost the main server | All last rows; the banner of today | The last totals, marked as last known | Off |

### The wrong copy

Both copies have the project id `parcel-pilot`.

| Case | Result |
| --- | --- |
| Open a task of build-box, then the same project on This server; the first read answers late | It fills the cache of build-box only |
| The same, but the first read fails and runs again after the change of page | The retry goes to build-box, with the address of its key |
| Click Stop on a build-box task and leave the page at once | The stop goes to build-box |
| A task address with the id of a task on the other copy | "Task not found" on the named host, with a link to the task when the index has it. No redirect |
| Change **Run on** while a start is on its way | The form is locked until the start ends, as today |
| The chosen host goes offline before Start | The choice stays, Start is off and says why. The user may choose another |
| The host is removed while its task is open | The page of today for an unknown host |
| Host or project added, so two single projects become one | The next project list joins them. Open pages keep their address; §2 redirects at the next visit |
| The folder of one copy goes missing, or its details are still pending | The copy stays in the project by its saved `repoIdentity`. No split, no change of address or draft |
| A Git remote changes, so a project splits | Two rows. Both addresses stay valid |
| A second checkout of the repository is added on one host | §1: all copies become single rows |

### State restore

| Path or trigger | Restored value | Displayed value |
| --- | --- | --- |
| Open `/` | The last page, with its host | That page. On an offline host, the page with its last known data |
| Choose a joined project | The last page of the project, from the newest record of its copies | A task page keeps its host; a station opens at the first copy |
| Return to a task of another host | Its message draft, by host and task | The draft of that task |
| New task, drafts by address from before this change, for one copy or for both | The draft of the first copy | That draft. If it is empty, the other. If both have text, a notice offers the other one; neither is deleted |
| New task, the first copy is removed from its host | The draft, by `repoIdentity` | The draft. **Run on** goes to the default of §5 if it named that copy |
| New task, the last copy of a repository gets the remote of another repository, and both have a draft | Both drafts | As for two drafts from before this change |
| New task, a second checkout ends the join | The draft, now by the address of the copy that **Run on** named | The draft on that copy only |
| New task, two copies become one because a copy or its host is removed | The draft, by the same `repoIdentity` | The same draft on the copy that is left |
| New task, the draft of one issue or pull request | By the same project key and the number | As the draft of the project |
| New task after a reload | Text and **Run on**; files are gone, as today | The host if connected, else the default of §5 and a line that says so |
| Same task id on two hosts | Cannot happen in practice: a random UUID. The host is in the key anyway | – |

### Actions on the Hosts page

| Case | Result |
| --- | --- |
| Update while tasks work | Refused with their number, as the CLI does; **Update now** needs a second confirmation |
| The main server stops during an update | See Crash consistency |
| The SSH connection drops during an update | The host shows the reason; the next check tries again |
| Two main servers manage one host | Only the one that started it updates it |
| The host has a newer version | No update. The row says to update this server |
| A user without `settingsAdmin` calls a route | 409 with the reason, as the host routes answer today; no change |
| An automation starts a task on the host during an automatic update | It is queued. It runs on the new version, or at once if the update does not go on |
| The user selects **Pause** while an update runs | Accepted. It writes `user` on the host and stops its server. The update reads the record before its next step and ends. The host stays paused |
| The user selects **Pause** while the new server starts | The same. A starting server that finds a pause record ends, as today |
| The user removes the host while a start or an update runs | Accepted. **Remove** only forgets the host and never stops or starts its server, as today. The action reads the saved host before each step and ends when it is gone. A step that was already sent still completes, so the server can be running or stopped afterwards. The page says so before the user confirms. If the user adds the host again, a running server is used and an `update` record lets a stopped one start |
| The user removes an offline host | Removed at once. Nothing on the host is read or changed, as today |

### Crash consistency: an update of a host

The writes are on the host. The main server stores nothing about an update, so each check starts from the state of the host.

| Transition | Persisted writes in order | Interruption boundary | State left on disk | Recovery trigger and step | Recovered state |
| --- | --- | --- | --- | --- | --- |
| Install the new runtime | Temporary folder; rename to its version | Before the rename | A temporary folder; the old server works | Next check installs again (ADR 0077 §3) | Old server, then the update goes on |
| Stop when idle | Tasks queued by the closed admission, each a normal run record | Admission closed, no stop yet | Queued tasks; the old server works | The server goes on by itself: it ends or opens admission. If it crashed, its next start runs the queue | No task is lost |
| Stop | The server writes the pause record with reason `update`; then it ends and its start claim is dead | Record written, server still works | `update` and a live claim | The server ends by itself. If it hangs, the next check signals it, as the stop of today does; admission is closed, so no task runs | Stopped |
| Stop | The same | Server ended, record still there | `update` and no live claim | Next check, or **Start**: clears `update` and starts the new version | Connected |
| Start | Record deleted; then the new server writes its claim | Record deleted, no server | No record, no claim | Next check: the normal start of ADR 0077 | Connected |
| Any of these, interrupted again | – | Any | One of the rows above | The same step again. Each is safe to repeat | Connected, or paused when the user paused it |

No row needs a live session: agents' sessions are not part of an update of an idle host. When the main server never comes back, the host stays stopped until a user runs `hsq host start` or another start on that host.

### Lock and ownership

| Path | Locks or claims taken, in order | Owner check and its result for a missing or unreadable record |
| --- | --- | --- |
| Start or update from the cockpit | 1. The action slot of the host, in the memory of the main server. 2. The transaction on `host-server.db` of the host | The slot has no owner on disk; after a restart it is free. A second start or update gets 409 with the name of the first |
| Pause from the cockpit | Only the transaction on `host-server.db` | Writes `user` for this server, with or without a claim. Host not reachable or database unreadable: refused with the reason |
| Remove from the cockpit | Only the transaction on the saved hosts of the main server | No check on the host. An unreadable list of saved hosts: refused, as today |
| The automatic update | The same two as **Start**, in the same order. It does not wait for the slot; it tries again at the next check | The start claim must name this server. No claim and no `update` record: a normal start. Claim of another server: no action |
| The CLI on the main host, at the same time | Only the transaction on `host-server.db` | The transaction decides, as today. The slot does not protect against the CLI |
| Stop when idle | The admission of the server on the host, then the transaction on `host-server.db` | Only for the starter in the claim. Unreadable `host-server.db`: refused, admission opens, the row shows the reason |
| A start or **Continue** on the host while admission is closed | None; the task is queued | – |

## Removed rule text

| Paragraph | Disposition |
| --- | --- |
| ADR 0077 §1: at startup the cockpit reads `/h/<hostId>` and sets the API base and the basename; switching hosts is a full page load | Dropped because of §6 with part b |
| ADR 0077 §1: topic and preview WebSockets stay off under a host prefix, live updates use finite HTTP | The WebSocket half stays. The rest is dropped because of §7 with part c |
| ADR 0077 §1: **Run on** moves only draft text across the host switch with a one-shot handoff | Dropped because of §5 with part d |
| ADR 0077, Consequences: managed hosts stay in `version-mismatch` until `hsq host update <id>` | Dropped because of §8 with part e, for hosts that this server started. The command stays |
| ADR 0077 §4: a pause record has no reason | Moved to §8 with part e |
| ADR 0029: the active scope is a project | Moved to §6 and extended to host and project |
| [Shell spec](2026-12-18-four-stations-shell.md) §1 and D19: on **All projects** the elsewhere chip counts other hosts | Dropped because of §4: the stations count them |
| Shell spec §4: projects grouped by host; one **All projects** for each server; another host is a full page load | Dropped because of §4 and §6 |
| Shell spec §4 and D23: **Manage hosts** opens the guide | Dropped because of §8. The guide stays and is linked from the page |
| [In flight](2026-12-28-in-flight-page.md), Out of scope, §4 and §6: tasks of other hosts come last, have no stage and cannot be selected | Dropped because of §4 |
| [Hangar](2026-12-27-hangar-intake-new-task.md) §4: results of other hosts come under "On other hosts" | Dropped because of §4 |
| Hangar spec, New task: **Run on** opens the full page of that host | Dropped because of §5 |
| In flight §3: the scope uses the local rows with the server clock | Dropped because of §4. Each row uses the clock of its own host for its times |
| In flight §6: a move key starts at the first local row | Dropped because of §4. The first row of the list counts, on any host whose index is current |
| [Tower](2026-12-25-tower-page.md) §2: on All projects the order is project by project | Dropped because of §4: one order over all projects. Required decisions still come first, and decisions of one task stay together |
| Tower §5: Today reads the selected host | Dropped because of §4: it sums the connected hosts |
| Tower spec: In flight and Hangar say how many more tasks are on other hosts | Dropped because of the rule for totals in §4 |

## Differences from the drawing

| Drawing | This spec |
| --- | --- |
| The project switch has no **Unread results** group, and does not repeat a project of **Need you** in the list | Both as in shell spec §4 |
| **Intake** is in the bar on All projects | It stays absent there (shell spec §1) |
| The lock panel has **Hold**, and stages have fractions such as "3/5" | The panel and the stages of the In flight spec do not change |
| Today counts merged pull requests | Finished tasks and cost, as in the Tower spec |
| Hosts says that the default of **Run on** is stored on this server | It is stored in the browser (§5) |
| Hosts shows **Retry** | **Try again** |
| Phone screens are not drawn | The phone uses the same lists. Part a draws the tag on a phone row first |

## Decisions

| # | Decision | Choice | Who |
| --- | --- | --- | --- |
| H1 | One repository on two hosts | One project, joined by the Git remote | The owner, 2026-12-30 |
| H2 | When to build | Not now. Spec only | The owner, 2026-12-30 |
| H3 | **Manage hosts** | A page in the cockpit. This replaces D23 of the shell spec, which the owner chose on 2026-12-25 | The owner, 2026-12-30 |
| H4 | Update of the other hosts | On by default, only for hosts that this server started and only when idle | The owner, 2026-12-30 |
| H5 | Two checkouts on one host | No join for that repository | Proposed |
| H6 | "Least busy" | Not built. The menu shows the load | Proposed |
