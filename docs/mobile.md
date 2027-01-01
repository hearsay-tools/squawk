# Squawk on your phone

Use your phone's browser. The cockpit has a mobile layout with a tab bar, two
sheets and swipe actions. It shows the same tasks,
conversations, questions and reviews as the desktop browser. Agents keep running
on your server.

Squawk has no native iPhone or Android app. The earlier personal-install apps
were removed: they only showed the same cockpit in a web view.

## Before you start

The phone must reach your Squawk server over HTTPS. When the server is private,
connect the phone to the same VPN first. To host Squawk on a server, see
[Remote access](remote-access.md#remote-access-host-squawk-on-a-server) and the
[server install guides](server-install/README.md). Your server's remote-mode
restrictions apply to the phone too.

## Open the cockpit

1. Open your cockpit address, for example `https://squawk.example.com`, in the
   phone's browser.
2. Sign in as you do on a computer, including MFA if your server asks for it.

## Add it to the home screen

An icon on the home screen opens the cockpit in one tap.

- **iPhone (Safari):** tap **Share**, then **Add to Home Screen**, then **Add**.
- **Android (Chrome):** tap the **⋮** menu, then **Add to Home screen** or
  **Install app**, then confirm.

The browser keeps your sign-in session, as it does for any other site. When you
come back to the cockpit after you switch apps or lock the phone, it updates its
live stream. If a list looks out of date, pull it down to refresh it. A refresh
never runs a task again.

## Move around

The top bar has the project switch, search and **New task**, which opens over the page and keeps its text when you close it. Tap the project name
to open the project switch: your projects and hosts, **All projects** for each
server, and **Add project**. With connected hosts, **All hosts** combines their tasks
with those of the main server. The projects that need you are first and open Tower. The projects
with unread results are next and open Hangar. The counts of other projects are
beside the name: tasks that need you, failed results and finished results.

Tap **Manage hosts** in the switch or **Ground → Hosts** to return to the main server.
Each host has a row. With settings administration, compare CPU and memory side by side,
add a host or use the actions under its details. **Remove** on the host row forgets the connection only.
Tap **Plugins** to expand one server. Check its name and ID at the top of the review sheet.
**Remove** inside this panel asks before deleting a plugin. If the connection changes, reopen
the panel and check what is installed. [Restart the named server](plugins.md#change-plugins-on-a-connected-server)
to load changes.

The tab bar has the pages of your tasks, with one count at most on each tab:

| Tab | Page | Count |
| --- | --- | --- |
| **Tower** | Needs you | The decisions that wait for you. In **All hosts**, also those of your connected hosts |
| **In flight** | Working | The tasks that run or hold |
| **Hangar** | Finished | The unread failed results, or the unread finished ones when none failed |
| **Intake** | GitHub, for a project on GitHub | None |
| **Ground** | Opens a sheet with every other page: Git, Skills, Workflows, Settings, Tools and the pages of plugins. The theme and the version are there too. | None |

A plugin page can have its own tab while a place is free.

In a window of 768 px or more, for example on a tablet, the cockpit has the
desktop bar in place of the top bar and the tab bar.

An open task has no tab bar. When other tasks of the project need you, their
number is beside the back button. Tap it to open Tower. It is hidden while the
keyboard is open.

## Read results on Hangar

Hangar puts unread results first. Below them, **Read results** lists pinned tasks
first, then the most recent finishes. Cancelled tasks appear here too. Tap a
row to open the task, or tap **⋯** on the row to pin it, mark it unread or
archive it. You cannot mark a cancelled task unread.

Search and **Filter** narrow both lists. The count on the tab stays the same.
To archive the matching read results, tap **⋯** beside search, then **Archive
read results**. A task that has become unread stays. So does one with an open
card or a card answer still on its way. The action skips offline hosts. If one
project fails, the notice names it. **Undo** restores the tasks that the other
projects confirmed, with their pins. Archiving or restoring a parent also
archives or restores its workers.

Tap **Archive** beside **Read results** to see the archived tasks. **Results**
takes you back.

## Gestures

| Gesture | Where | What it does |
| --- | --- | --- |
| Pull down | A list screen, scrolled to the top | Refreshes the live data without a page reload. |
| Swipe right from the left edge | An open task or one of its commits, in the home-screen app | Goes back. In a browser tab, use the browser's own back gesture. |
| Swipe down | A bottom sheet, such as **Ground** | Closes the sheet. |
| Swipe left or right | A station list, including its rows | Opens the next or previous station in the tab bar. Stop at the first or last station. |

Start away from the screen edges. The name shows which station will open.
Release after a long swipe or a quick flick. A short, slow swipe stays on the page.
To archive a read result on Hangar, tap **⋯**, then **Archive**. Tap **Undo** in
the notice to restore the task and its pin. This works in one project and on
**All projects**, also after you open another project.

A gesture that starts in a text field or in an area that scrolls sideways does
nothing.

## Task actions

On a task, tap **⋯** to open its actions as a sheet at the bottom of the screen:
rename, notes, pin, mark unread, archive and delete. The sheet shows only the
actions the task allows. **Open in…** shows on a task that has a place to open;
without one, **Copy resume command** shows on a task that has a command. With the
[Webhooks plugin](https://github.com/hearsay-tools/squawk-plugin-webhooks), its
rows show when the project has a webhook. **Task settings** in that
sheet holds what happens after Done and what the task's agents may do.

## Limits

- No push notifications.
- No offline cockpit: the phone must reach the server.
- Agents never run on the phone.
