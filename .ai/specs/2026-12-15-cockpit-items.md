# Let plugins contribute navigation and task activity as data
Status: active

## Goal

A host operator can add a link and a task line after the cockpit ships. A plugin describes each item on the server. The cockpit draws both with its own components. This is the first part of [roadmap step 6](2026-11-18-plugin-core-roadmap.md#step-6-cockpit-slots), hearsay-tools/squawk#5382.

## Out of scope

Pages stay built in. See hearsay-tools/squawk#5381 for rich screens and lists. No plugin React, HTML rendering, frames, new actions, settings, task filters or installation changes. GitHub keeps its forge check. The Workers roster stays core.

## Done when

- Outcome: Reports, Activity and Automations own their links. Automations owns the task origin line. A default install keeps the desktop and phone layouts.
- Proof: browser tests open Reports from a host copy, see both items from another host plugin and find no items from absent plugins. Close the children, record the decision and update the roadmap.
- Failure: a bad registration leaves no partial plugin. One failing task line cannot hide another plugin's line or the task.

## Evidence

`components/nav-items.ts` supplies the project list, but `more-sheet.tsx` also fixes its own order. `project-rail.tsx`, `sidebar-workspace-nav.tsx` and `settings-sidebar.tsx` repeat the workspace link. A single order for every surface would move Automations on phones. `run-activity-dock.tsx` omits Workflow without a name or active step. A plugin line must count as content too.

## Registration and targets

Stage items alongside the plugin's HTTP routes. Validate the whole setup before committing. Reject malformed or duplicate IDs and conflicting navigation destinations within a scope. Report the plugin and reason through the loader. Seal at boot. Bundled and host plugins use the same public API. Restarting without a plugin removes its items, not saved task facts.

A target selects a built-in page or references a literal GET handler registered by the same plugin. Resolve handler identity at setup, not from an arbitrary URL supplied by a line. Reject dynamic or wildcard paths, other methods, other owners and arbitrary URLs. A page opens in place through the existing router. A handler opens in a separate tab without opener access. Resolve both against the owning host and the applicable project or workspace. Render all strings as text.

## Navigation

Each item has an ID, a nonblank label of at most 80 characters, an icon name, a target, a project or workspace scope, and an integer order. Break ties by ID. Map names to shipped icons with a generic fallback. A phone placement selects a tab, a normal More row (default), or a row after the divider. Do not displace existing tabs. Preserve these placements:

| Scope | Label | Page | Icon | Position |
| --- | --- | --- | --- | --- |
| Project | Activity | `/activity` | Activity | After Tasks, also a phone tab |
| Workspace | All activity | `/activity` | Activity | After All tasks in workspace links |
| Project | Automations | `/automations` | Zap | After GitHub, after the divider in More |
| Project | Reports | `/reports` | FileText | After Workflows, before Settings |

Use the owning server's health snapshot for both HTTP and live updates. Start with core links. Preserve a last good answer only for that host during refresh. An authoritative empty list clears previous links. Derive project palette entries, mobile titles, selected areas and workspace links from the same data. Match nested pages by the longest path prefix at a segment boundary. Page code may still check its own feature before reading data.

### State restore cases

| Path or trigger | Restored value | Displayed value |
| --- | --- | --- |
| Reopen without selection | None | Normal home |
| Switch between projects or hosts | Destination's saved location | Destination's available page, never the source host's items |
| Plugin absent or unknown | Saved plugin page | Home rather than a stale page; do not overwrite saved state on an unknown answer |
| Saved nested route | Full path and query | Verified destination with the owning item selected, not the raw path as a title |

## Task activity

Register a line provider with a stable ID. A provider reads a small read-only task summary and returns no line or plain text with an optional linked label and target. Limit combined visible text to 240 characters. Resolve the task from the project and run ID at `GET /runs/:id/cockpit-items` under the existing run read rules. Do not persist the result. Omit a throwing or invalid line. A missing or unreadable task does not run providers.

Use the typed client. Key results by host, project and run. Refresh on task changes and reconnect. Ignore late replies for a previous task. Render lines inside Workflow even without steps. Without lines keep the existing empty-section behavior. Use existing touch targets, focus indications and themes; no new art or animation.

| Task | Automations plugin | Workflow line |
| --- | --- | --- |
| Manual or no saved origin | Any | None |
| Automated | Enabled | Launched by Automation, with Automation linked to that automation's log |
| Automated | Installed but disabled | Same text without a link; no navigation item |
| Automated | Absent | None |
