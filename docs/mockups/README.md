# UI redesign mockups

High-fidelity static HTML mockups for the cockpit UI redesign — spec: [`.ai/specs/2026-07-14-cockpit-ui-redesign.md`](../../.ai/specs/2026-07-14-cockpit-ui-redesign.md).

Built on real Squawk data (run `2d012907`'s actual NDJSON events, real skill names, real `packages/cezar/src/server/git.ts` content) and a shared token sheet ([`tokens.css`](tokens.css)) implementing the Mercato design system (neutral ramp, lime/violet accents, Inter + JetBrains Mono, shadcn-style primitives). No JavaScript, no external assets besides the fonts import — open any file directly in a browser. Dark is default; add `class="light"` to `<html>` for the light theme.

| Page | Shows | Issues |
|---|---|---|
| [`thread.html`](thread.html) | Task thread: tool cards, context groups, reasoning, plan dock, step rail, composer with Dictation | #381 #382 #380 |
| [`new-task.html`](new-task.html) | Full-screen composer: skill picker dropdown, plan-mode toggle, variants | #386 #383 #377 |
| [`git-changes.html`](git-changes.html) | Session Changes tab: file tree, word-level diff, commit/push/Create PR action bar | #390 |
| [`tasks-home.html`](tasks-home.html) | Task table with editable titles, ± stats, live CPU/Mem; sidebar quick-list with variant groups | #389 |
| [`settings-skills.html`](settings-skills.html) | Settings tab with registry sub-nav; skills project-first/bold | #377 |

Screenshots (Playwright, 2× scale) in [`screenshots/`](screenshots/): `*-desktop.png` 1440×900 dark, `*-iphone.png` 390×844, `*-light.png` light theme, plus `thread-desktop-tools.png` (tool cards in view) and `new-task-desktop-clean.png` (dropdown closed).

These are design targets for visual approval — the implementation is React + shadcn/ui per the spec, not these static files.

## Cockpit concepts

[`cockpit-concepts/fable/`](cockpit-concepts/fable/) holds the "four stations" shell concept: one bar with a project switch and four stations in place of the project rail and the sidebar. Spec: [`.ai/specs/2026-12-18-four-stations-shell.md`](../../.ai/specs/2026-12-18-four-stations-shell.md). Open `index.html` from disk; [`NOTES.md`](cockpit-concepts/fable/NOTES.md) lists every screen and its page.

[`cockpit-concepts/fable-easy/`](cockpit-concepts/fable-easy/) is the second drawing of that concept, with ease of use first. The owner adopted it on 2026-12-25. It is the target for every screen it draws; `fable/` stays the target for the rest. Its [`NOTES.md`](cockpit-concepts/fable-easy/NOTES.md) lists the twelve refinements and the cost of each. Unlike the page mockups above, both concept sets use a small script for screen switching.
