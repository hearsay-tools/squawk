# Cockpit concept "four stations": ease-of-use variant (fable-easy)

**Status: adopted.** The owner adopted the refinements E1 to E12 on 2026-12-25, with two corrections: the Hangar count (E1) and the default-open width of the task list (E3). This file describes the adopted design.

This directory is a second drawing of the concept in [`../fable/`](../fable/NOTES.md).
It keeps the earlier decisions: one bar, four stations in a fixed order with their names, Ground, the look, the scope, the new-task panel, the card family and the command palette.
It changes what a person must read, learn and remember before the first click.
It changes no product code, no spec and no issue.

Open `index.html` for the live mockup. The **Easy** control at the bottom right reaches every screen and flips the theme.
A URL selects a screen: `<page>.html?theme=light&shot=1#<id>` (`shot=1` hides the control and freezes the arrival glow).
The mockup is static and opens from `file://` with no server and no network. All content is invented and is the same as in `../fable/`.

For the comparison with `../fable/`, generate the gallery: `node gallery.mjs <out.html>`.
It writes one self-contained page with each refinement and the earlier and the refined screenshot side by side.
The page is about 2 MiB of generated data and is not in the repository. Do not commit it.

## The test

Each screen was judged by one question: can a person who has never seen the cockpit say within five seconds what needs them, and where to click?

## Refinements

"Earlier" means the mockup in `../fable/`.

| Id | Problem in the earlier mockup | The adopted rule | What it costs, or what the owner gives up |
| --- | --- | --- | --- |
| **E1** The bar | About 13 count pills in three groups that look alike. The reader cannot tell "here" from "other projects". | Each station has its state glyph and one count at most. Tower: an amber pill "3 · 14m". In flight: a plain number. Hangar: while a failed result is unread, the failed count in red with the cross ("✕ 1"); when no failed result is unread, the unread count in green with the check ("✓ 3"). Intake: none. Other projects are one chip inside the project switch: "◆ 2 ✕ 1 elsewhere". Search is a visible 280 px field. The lock chip, the key hints, the branch and the healthy host are gone. | The bar no longer shows how many tasks work in other projects, the number of ready issues, the last opened task, the branch, or a host that is healthy. While a failed result is unread, the bar does not say how many finished results are unread; the Hangar page does. Key hints are in tooltips only. The search field needs width: all parts need 1,397 px, the field shrinks to 150 px down to about 1,200 px, and below that it is a button. |
| **E2** The edge | Two edge tabs with rotated text, one on a side that moves. The wide amber gradient stays for as long as a decision waits, so the user learns to ignore it. | One 4 px amber line on the left edge while tasks need the user, on every page but Tower. When a decision arrives, the edge glows once for about 2 s, then settles to the line. No rotated tab and no red edge. The words and the click target are the Tower station in the bar. | The edge is not a button any more and carries no number. A failed result has no edge signal: it shows on the Hangar station only. |
| **E3** Task list in a thread | The 56 px rack lists marks and four-digit codes. People know a task by its title. | A 248 px task list: Needs you, Working, Finished (unread first). A row has the state glyph, the title, one muted fact and the code as secondary text. The list is open by default only when the reading column keeps 820 px beside it while the instruments are open: from a window width of **1,404 px** (248 list + 24 + 820 + 24 column with its gutters + 288 instruments). Below 1,404 px it is closed by default. A header button and `[` toggle it, and the user's choice wins over the default; closed, it takes no width. `J` `K` move to the next and previous task. | 192 px more than the rack when open. Between 1,280 px and 1,403 px the user sees no task list until they open it; if they open it there, the reading column is narrower than 820 px until they close the list or the instruments. |
| **E4** Tower | A second column repeats the bar's counts in six lines. The page says "calls". The keys `1` `2` answer, but `1`–`4` also switch stations. | One focus column: "3 tasks need you", the first decision open, the others one row each. Answers are a list: `↑` `↓` move, `Enter` answers. Digits switch stations and do nothing else, everywhere. The right side has the small scope and two plain lines. After the last answer the calm state shows "Back to Rate shopping: add zone tables", which replaces the lock chip. | The second answer takes two keys (`↓`, `Enter`), not one. Tower no longer shows the In flight, Hangar, Intake and Hosts lines. The return link exists only on calm Tower; from other pages the way back to a task is the palette or In flight. |
| **E5** In flight | The scope is the default and the list is behind a switch. The scope has two encodings and a legend to learn before a task can be found. | The list and the scope together, no switch. A row has the title, a four-segment stage bar, the last output line and the time since the last output; the quietest task is first. The scope is 400 px on the right. Hover or select a row and its dot is marked, and the reverse. The selected task's detail sits under the scope with the title **Lock**. With 30 tasks a row is one line, the list scrolls and the scope clusters. | The scope shrinks from 590 px to 400 px and labels only the selected task, by its title. It needs the same new contract data as before (stage, time of the last output) and one more field, the last output line. |
| **E6** Ground pages | Three navigation levels: the bar, a 44 px tab row, the section list. The row's "‹ Tower Esc" link repeats the stations. | No tab row. A Ground page is the bar, with Ground marked as current, and the page. The Ground menu moves between Ground pages. A station click or `Esc` leaves. Settings keeps its section list as the first column. | From one Ground page to another is two clicks (menu, page), not one. 44 px of height come back. |
| **E7** Words | Too many new words at once: calls, strips, blips, airborne, landed, Apron, Departures, Arrivals, Autopilot. | An aviation word names a place (Tower, In flight, Hangar, Intake, Ground), the squawk code, the scope or the lock. All else is plain: task, decision, running, holding, finished, failed, unread results, issues, pull requests, automations. Each station page has the station name as an eyebrow and a plain heading under it. Each station's tooltip gives the plain meaning. | Less flavour. The words that §3 of the spec reserves (Apron, Departures, Arrivals, Autopilot) and the word Strip have no use in this design. |
| **E8** Project switch | It lists projects by host and does not lead with what needs the user. | The first group is **Need you**: the other projects with a decision or an unread failed result, most urgent first. Then the other projects by host. A row shows one fact. The search field has focus when the panel opens. | A project that needs the user is not under its host; its host is in the second line. "All projects" moves to the end. Digits do not choose a project (see E4). |
| **E9** Phone | The tab bar repeats the desktop pill groups. | The tab bar follows E1: one count for each tab, with the same Hangar rule. The top bar has the project switch with the chip "◆ 2 ✕ 1", search and New task. Tower follows E4 and E7. | The tab bar no longer shows finished and failed counts together, or the issue count. |
| **E10** Arrival note | The glow of E2 says that something arrived, not what. The user must leave the page to find out if it can wait. | For about 6 s a note hangs from the Tower station: the task title, the kind of decision and "Open in Tower". It never takes focus. `tower-arrival` shows it. | It covers part of the page for a few seconds, here the thread header. It is one more transient part to build and to test with a screen reader. |
| **E11** One page skeleton | Earlier Tower moves the main column from the left (alert) to the right (calm), and each station opens with a different kind of heading. | Every station page has the same start: the station name as an eyebrow, a heading that states the count in plain words, one sentence. The main column is on the left in every state; the scope is on the right. The key hints of a page are one muted line under its list. | The scope on calm Tower shrinks from 560 px to 440 px. |
| **E12** The title leads everywhere | E3 fixes the thread list only. Tower rows, Hangar rows, the palette and the scope labels still start with the code. | A row starts with the state glyph and the title. The code is the last, muted part of the second line. The scope labels the selected task by its title. Issue and pull request numbers stay in front: people do know those. | A user who thinks in codes must look at the end of a row. The palette still finds a task by its code. |

E1 to E9 came from the owner's brief; E10 to E12 are the designer's additions.

Two small changes have no id. The "Unsaved changes" dot in Settings is neutral, not amber, because amber means "needs you" and nothing else. The second line of a phone thread header holds the code, after the title.

**Why the Hangar count is the failed count.** The brief asked for the unread count, red with a cross when a failed result is unread: 1 failed and 3 finished results showed as "✕ 4". That is also what `withCount` does today. A red cross beside a 4 reads as "4 failed". The number and its glyph must tell the same fact, so the owner adopted the rule in the E1 row.

## Open questions

1. **Station glyphs: muted or in the state colour?** They are drawn muted, so that the only colour in the bar is a count that asks for something. In colour they match the task rows better, but an amber diamond on a calm Tower would mean "needs you" when nothing does. A side effect: an alert Tower shows two diamonds, the glyph and the one in the pill.
2. **What does "2 elsewhere" count?** Decisions are drawn, as `scopedSignal` sums today. "2 projects" is the other reading.
3. **The task list of E3: one stored choice, or one for each project?** The default-open rule assumes the instruments are open. With the instruments closed the list fits from 1,116 px (248 + 868); should the default follow the instruments?
4. **`J` `K`.** They move between decisions on Tower, results in Hangar and tasks in a thread: "the next item of the list at hand". Is that one rule, or three?
5. **The arrival note (E10).** Is 6 s right? Should it offer the one safe action of the row ("Allow once")? It is left out: an answer given from a note has no evidence beside it.
6. **The return link.** "The task you came from" is taken to be the last opened thread, the same record as the lock chip. It shows only on calm Tower. Should it also show when the user opened Tower from a station?
7. **In flight order.** The quietest task is first, because "is anything stuck?" is the first question on that page. The other choice is the order of the task list in a thread.
8. **Narrow windows.** With a host offline at 900 px the bar needs 1,042 px, so New task must lose its label there. That state is not drawn.

## What did not work

- **Tooltips.** The key hints and the plain names of E1 and E7 are in `title` attributes. A static screenshot cannot show them.
- **The glow.** A screenshot shows it frozen at its peak. Open `thread.html#tower-arrival` without `shot=1` to see it play once.
- **The gallery is not in the repository.** It embeds 36 screenshots as data URIs and is about 2 MiB, which is too large for a text file here. `gallery.mjs` generates it.
- **The earlier bar at 900 px** was never drawn. `bar` draws it with the drop order of the spec; in the fullest state it still needs 1,231 px and clips.
- **The default-open rule in a screenshot.** The screenshots are 1440 px wide, so `thread` shows the list open. Open `thread.html#thread` in a window narrower than 1,404 px to see the closed default.

## Screens

| Id | Page | Shows |
| --- | --- | --- |
| `bar` | `bar.html` | E1. The earlier and the refined bar, one above the other: decisions wait; calm; a failed result is unread; a host is offline; the window is 900 px wide. |
| `tower-alert` | `index.html` | E4. One focus column, answers as a list, the small scope and two lines. |
| `tower-calm` | `index.html` | E4. "Nothing needs you" and the return link to the task the user came from. |
| `tower-arrival` | `thread.html` | E2, E10. A thread at the moment a decision arrives: the edge glow and the arrival note. |
| `flight`, `flight-30` | `index.html` | E5. The list and the scope together; the Lock panel under the scope. 30 tasks: one-line rows, a scrolling list, clusters. |
| `thread`, `thread-closed` | `thread.html` | E3. `thread` follows the default rule and the user's toggle: open from 1,404 px. `thread-closed` is the list closed. |
| `settings`, `ground-menu` | `ground.html` | E6. Settings with no tab row; the Ground menu open over it. |
| `switch` | `index.html` | E8. "Need you" first, the search field with focus. |
| `hangar`, `intake` | `index.html` | E7. Plain words under the refined bar. |
| `phone-tower`, `phone-thread` | `phone.html` | E9. |
| `palette`, `new-task` | `index.html` | The earlier overlays under the refined bar, with titles first (E12). |

Not redrawn, and unchanged from `../fable/`: `thread-call`, `cards`, `cards-thread`, `empty`, `map`, `vocabulary`, the slice screens and the other phone screens.
A build applies E1, E2, E7 and E12 to them.

## Files

- `concept.css` is an unchanged copy of the earlier stylesheet. `easy.css` holds every change, so a diff of the two variants is one file.
- `easy.js` replaces `concept.js`: the bar, the edge line, the arrival note, the scope, the lists and the routing.
- `bar.html`, `index.html`, `thread.html`, `ground.html`, `phone.html` are the pages.
- `shots.mjs` renders the screenshots: `CHROME=<chromium binary> node shots.mjs`. It needs ffmpeg with libwebp.
- `gallery.mjs` writes the gallery from `screenshots/` and `../fable/screenshots/`: `node gallery.mjs <out.html>`. With no argument it writes `four-stations-gallery.html` in the temp directory.

## Screenshots

`screenshots/<nn>-<screen>-<desktop|phone>-<dark|light>.webp`, desktop 1440 × 900, phone 390 × 844 at 2×, WebP quality 55.
01 bar · 02 tower-alert · 03 tower-calm · 04 tower-arrival · 05 flight · 06 flight-30 · 07 thread · 08 thread-closed · 09 settings · 10 ground-menu · 11 switch · 12 hangar · 13 intake · 14 phone-tower · 15 phone-thread · 16 palette.
Light variants exist for 01, 02, 05 and 07.
