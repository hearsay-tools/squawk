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
to open the project switch: your projects and hosts, **All projects** and
**Add project**. The projects that need you are first. When other projects need
you, their counts are beside the name.

The tab bar has the pages of your tasks, with one count at most on each tab:

| Tab | Page | Count |
| --- | --- | --- |
| **Tower** | Needs you | The decisions that wait for you |
| **In flight** | Working | The tasks that run or hold |
| **Hangar** | Finished | The failed results you have not opened, or the finished ones when none failed |
| **Intake** | GitHub, for a project on GitHub | None |
| **Ground** | Opens a sheet with every other page: Git, Skills, Workflows, Settings, Tools and the pages of plugins. The theme and the version are there too. | None |

A plugin page can have its own tab while a place is free.

In a window of 768 px or more, for example on a tablet, the cockpit has the
desktop bar in place of the top bar and the tab bar.

An open task has no tab bar. When other tasks of the project need you, their
number is beside the back button. Tap it to open Tower. It is hidden while the
keyboard is open.

## Gestures

| Gesture | Where | What it does |
| --- | --- | --- |
| Pull down | A list screen, scrolled to the top | Refreshes the live data without a page reload. |
| Swipe right from the left edge | An open task or one of its commits, in the home-screen app | Goes back. In a browser tab, use the browser's own back gesture. |
| Swipe down | A bottom sheet, such as **Ground** | Closes the sheet. |
| Swipe left | A finished task in the task list of a project or of **All projects** | Shows **Archive**. A long swipe archives the task. |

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
