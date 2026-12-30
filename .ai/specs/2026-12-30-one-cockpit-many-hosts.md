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
- **The repository is known:** each server sends `repoIdentity` from the Git remote (`remoteRepositoryIdentity`, `packages/cezar/src/core/forge-registry.ts`). Both copies had the same value in `GET /hosts/projects`. It is absent without a readable remote. **Run on** already matches with it.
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
- A copy whose folder is missing stays part of the project but cannot take a new task.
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

**One rule for every total:** a total counts the tasks of connected hosts only. When rows of another host are on the page, the line under the heading gives their number and names the host: "3 more on build-box, not confirmed". When a host has no loaded rows, the line says "night-owl is offline, so its tasks are not counted".

| Part | Change |
| --- | --- |
| Tower | Lists the decisions of all copies in scope, the longest wait first, as today. The open decision reads, answers and drafts on the host of its task. Decisions of an offline host come last, cannot be answered and are not in the count |
| Tower, Today | Sums the answers of all connected hosts. No line while one of them has not answered, as today for a project |
| In flight | One list, no "On other hosts" group. Every row can be selected and has stage, last output and lock panel. The scope shows them all. A queued task names the queue: "2nd in the queue of build-box" |
| Hangar | One list for the unread and one for the read results. The archive rules of [Hangar §4](2026-12-27-hangar-intake-new-task.md) stay |
| Intake | Reads one copy: the first copy if its forge answers, else the next copy in the order of §1. Every write from the page goes to the same copy. The task badges look at the tasks of all copies, so an issue shows its task wherever it runs |
| Project switch | No host sections. The groups that ask for the user stay first, then the projects, then one **All projects**. A row names its hosts in the second line. The order is that of This server; projects that are only on other hosts follow in the order of the hosts |
| Elsewhere chip | Counts the other projects on all connected hosts. Absent on **All projects**, because nothing is elsewhere |
| Command palette | Finds the tasks and projects of every host from every page |
| Notifications | A task of another host notifies as a local one does |

Reorder by drag stays for projects that have a copy on This server, because the order is stored in its project list.

Times of two hosts are compared as the hosts sent them. A host with a wrong clock can sort wrong; Squawk does not correct it.

### 5. New task

- **Run on** shows when the project has two or more copies. It is a setting of the form, as Model is. A change loads nothing and moves nothing.
- The menu lists each copy with its number of tasks in flight, and its CPU load when that host samples it. Hosts without the project follow: "does not have parcel-pilot", with **Add it there**, which opens **Add project** for that host. Offline hosts come last and cannot be chosen.
- The default is the host of the last start of this project in this browser, if it is connected. Else the first copy on a connected host.
- Text, files and settings stay on a change. Runner, account, model, skill, workflow and template come from the chosen host. When it does not have the current choice, the form uses the host's default and says so: "fix-bug is not on build-box". The earlier choice comes back when the user returns to the first host before the start.
- Files stay in the browser until the start and then go only to the chosen host.
- A project has one draft, not one for each copy.
- A failed start never tries another host. After a lost connection the form says that the start could not be confirmed on that host, as today.
- **Add project** asks for the host when more than one is connected.

### 6. How the cockpit addresses a host

The host becomes part of the project address. It is never taken from the page.

- `ProjectAddress` becomes `{ hostId: string | null, projectId: string }`. `hostId` is required; `null` is This server. So the compiler finds a call that forgets the host.
- The active scope holds this pair and keeps one writer, the project scope provider. `queryScope()` splits in two: one function gives the first segment of a cache key, which differs for each host, and one gives the project id of a request. For This server the key segment does not change.
- The typed client takes its base from the scope at the time of the request, as today. Reads on a page of one copy need no other change.
- **A write takes its address when the user acts**, not when the request is sent. Today a page load separates two hosts. After this change a late request could meet the scope of the next page. A lint rule refuses a write that reads the active scope.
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
- One action at a time for a host. The main server holds this in memory. A second one is refused while the first runs; after a restart nothing is held. The state change arrives as today, so another browser sees it too.
- Update never replaces a server that Squawk did not start, as today.
- **Update the other hosts when this server updates** is one setting, on by default. When a host has an older version, was started by this server and has no task in flight, the main server updates it at its regular check. It never installs an older version. A host with tasks waits; the row says "waits for 2 tasks" and offers **Update now**.
- While a host waits for its update it is cut off (ADR 0077 §3), and after the restart of the main server its rows are not loaded. The page and the stations say this. This spec does not solve it.
- Settings that differ for each host (runners and accounts, plugins, limits, projects) have the same **Host** picker as §2. Appearance and notifications have none.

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

- Read this spec again against `main`. hearsay-tools/squawk#6266 gave each server its own **All projects** row, and hearsay-tools/squawk#6274 (open on 2026-12-30) adds a group **Unread results** to the project switch. Part a keeps the groups and replaces the **All projects** rows of hearsay-tools/squawk#6266 with one.
- hearsay-tools/squawk#4642 (files with **Run on**) is solved by part d. Do not build it separately.

With part a, amend nothing. With part b, amend ADR 0077 §1 and ADR 0029. With part c, amend ADR 0077 §1 and ADR 0027. Each part updates `docs/remote-access.md` and `docs/mobile.md` where they describe its pages.

## Case tables

### State of a host and what the pages show

| Host | Rows | In the totals | Actions on its tasks |
| --- | --- | --- | --- |
| Connected | Live | Yes | On |
| First connection, no rows yet | None; "Loading tasks of build-box" | No | – |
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
| Click Stop on a build-box task and leave the page at once | The stop goes to build-box |
| A task address with the id of a task on the other copy | "Task not found" on the named host, with a link to the task when the index has it. No redirect |
| Change **Run on** while a start is on its way | The form is locked until the start ends, as today |
| The chosen host goes offline before Start | The choice stays, Start is off and says why. The user may choose another |
| The host is removed while its task is open | The page of today for an unknown host |
| Host or project added, so two single projects become one | The next project list joins them. Open pages keep their address; §2 redirects at the next visit |
| A Git remote changes, so a project splits | Two rows. Both addresses stay valid |
| A second checkout of the repository is added on one host | §1: all copies become single rows |

### State restore

| Path or trigger | Restored value | Displayed value |
| --- | --- | --- |
| Open `/` | The last page, with its host | That page. On an offline host, the page with its last known data |
| Choose a joined project | The last page of the project, from the newest record of its copies | A task page keeps its host; a station opens at the first copy |
| Return to a task of another host | Its message draft, by host and task | The draft of that task |
| New task, drafts of both copies from before this change | The draft of the first copy | That draft. If it is empty, the other. If both have text, a notice offers the other one; neither is deleted |
| New task after a reload | Text and **Run on**; files are gone, as today | The host if connected, else the default of §5 and a line that says so |
| Same task id on two hosts | Cannot happen in practice: a random UUID. The host is in the key anyway | – |

### Actions on the Hosts page

| Case | Result |
| --- | --- |
| Update while tasks work | Refused with their number, as the CLI does; **Update now** needs a second confirmation |
| The main server stops during an update | Nothing is stored. The next check reads the state of the host and starts again |
| The SSH connection drops during an update | The host shows the reason; the next check tries again |
| Two main servers manage one host | Only the one that started it updates it |
| The host has a newer version | No update. The row says to update this server |
| A user without `settingsAdmin` calls a route | 403, no change |

## Removed rule text

| Paragraph | Disposition |
| --- | --- |
| ADR 0077 §1: at startup the cockpit reads `/h/<hostId>` and sets the API base and the basename; switching hosts is a full page load | Dropped because of §6 with part b |
| ADR 0077 §1: topic and preview WebSockets stay off under a host prefix, live updates use finite HTTP | The WebSocket half stays. The rest is dropped because of §7 with part c |
| ADR 0077 §1: **Run on** moves only draft text across the host switch with a one-shot handoff | Dropped because of §5 with part d |
| ADR 0029: the active scope is a project | Moved to §6 and extended to host and project |
| [Shell spec](2026-12-18-four-stations-shell.md) §1 and D19: on **All projects** the elsewhere chip counts other hosts | Dropped because of §4: the stations count them |
| Shell spec §4: projects grouped by host; one **All projects** for each server; another host is a full page load | Dropped because of §4 and §6 |
| Shell spec §4 and D23: **Manage hosts** opens the guide | Dropped because of §8. The guide stays and is linked from the page |
| [In flight](2026-12-28-in-flight-page.md), Out of scope, §4 and §6: tasks of other hosts come last, have no stage and cannot be selected | Dropped because of §4 |
| [Hangar](2026-12-27-hangar-intake-new-task.md) §4: results of other hosts come under "On other hosts" | Dropped because of §4 |
| Hangar spec, New task: **Run on** opens the full page of that host | Dropped because of §5 |
| [Tower](2026-12-25-tower-page.md): In flight and Hangar say how many more tasks are on other hosts | Dropped because of the rule for totals in §4 |

## Differences from the drawing

| Drawing | This spec |
| --- | --- |
| The project switch has no **Unread results** group | The groups follow `main` when part a starts |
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
