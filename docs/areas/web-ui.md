# Web UI (cockpit)

[AGENTS.md § Task routing](../../AGENTS.md#task-routing) points here. Read this page before you change or review this area.

## Read first

`packages/web/src/app.tsx`, then `packages/web/src/routes.tsx`, `packages/web/src/api/`, and the affected component/route

## Project-directory reads before P5

Skills use the target runner and account inventory; see [Skills](skills.md).
Missing-worktree previews recognize both managed tree names. Runtime reads use the server's winning run source; client API shapes and
tracked `.ai/skills/`, `.ai/qa/` and `.ai/specs/` paths stay unchanged.

## Rules

**Page shell templates (`PageShell`):** every main cockpit route renders through one of the five named templates in `packages/web/src/components/page-shell/` (`TablePage`, `SplitPage`, `ReadingPage`, `FormPage`, `BoardPage`; hearsay-tools/squawk#4373). The shared shell owns left-aligned content origin (`16px` mobile, `36px` desktop), template max-width (`Table` `84rem`, `Split` `none`, `Reading` `var(--measure)`, `Form` `68rem`, `Board` `96rem`), fixed header slots (`title`, `scope`, `subtitle`, `status`, one `primaryAction`, `secondaryActions`), header buttons at the `default` button size (`PageShellActionButton`; see **Button sizes**), and declared `empty` / `sparse` / `full` layouts (`PageShellEmptyState`, `PageShellSparseFooter`, `PageShellSplitPane`). Route-level width, gutter, or page-header overrides are blocked by `cez/page-shell-override` and `pageShellStyleProblems` (`npm run lint`).

**GitHub view (`/github`, `/github/prs`):** one full-width list inside `TablePage`, like Skills (hearsay-tools/squawk#4417). A row opens a compact summary in place: description, author, checks, `Hand to agent` and a link to the detail. `/github/issues/:n`, `/github/prs/:n` and `/github/prs/:n/changes` are full-width pages with a Back link to the same list. Do not add a detail pane beside the list.

**GitHub row (`GithubRow`, `packages/web/src/routes/github/github-row.tsx`):** the row speaks the task lists' grammar and draws each fact with the primitive the rest of the cockpit uses for it. Add no row-only variant of one.

| Fact | Primitive |
| --- | --- |
| Number and state | `ReferenceChip` (`compact`, `inert`), toned by the item's state. A row of the open list passes the state it knows (`rowReferenceStatus`); a cross-state search hit reads the batched reference status through `ReferenceStatusProvider`. The chip is inert inside the row's button, so the row adds the state in words: a `title` and hidden text. |
| State of the newest task that names the issue | `Pill` with a `StatusDot`, from `runStatusPresentation` (`useGithubRowTasks`). Colour stays in the dot. |
| Labels | The label pill, `LabelChip`. It stays in place when the row opens; the summary does not repeat it. |
| Assignees | `Avatar` of the GitHub thread, letter fallback, at most two and then a count. |
| Comments, checks, age | `CommentCount`, `ChecksGlyph`, `RelativeTime`. |

In a list at least `56rem` wide (the `@4xl` container query on the row), the facts keep fixed-width slots at the right, filled or not, so each fact is one column to scan. In a narrower list the facts wrap under the labels and an empty slot takes no room. A leading issue-template tag in a title, such as `[Task]:`, is drawn in the soft text colour (`splitTitlePrefix`); the title text stays whole.

**Label pill (`LabelChip`, `packages/web/src/components/github-item-detail.tsx`):** a GitHub label is one tinted pill everywhere: the folded list row, the opened row, the detail page. A label event in the thread shares its tint (`labelChipStyle`). Do not draw a label as plain text or as a second chip shape. The one exception is a menu option, which shows the label's colour as a dot beside its name (`gh-label-dot`, `labelDotStyle`).

**Task lists and data primitives (`<TaskTable />` and `data-primitives.tsx`):** Project Tasks, Global Tasks, and mobile task cards render from one `TaskRowModel` (`packages/web/src/lib/task-model.ts`) through `<TaskTable />` (`packages/web/src/components/task-table.tsx`, supporting `table`, `compact`, and `card` densities) with two-tier `<TablePage headerSpacing="compact">` chrome (`TaskViewTabs`, `TaskBulkActions`, `TaskColumnsPopover`, `TaskControlStrip` in `packages/web/src/routes/task-list-parts.tsx`) and an explicit per-row `Usage` popover (`TaskTelemetryPopover`) rather than hidden status-pill toggles (hearsay-tools/squawk#4377). Use the five shared data primitives in `packages/web/src/components/data-primitives.tsx` (`<Sha />` 8-char hash / `shortSha()`, `<DiffStat />`, `<Count />`, `<RelativeTime />`, `<Path />`) instead of ad-hoc SHA slicing or raw JSX `shortAge()` calls; `cez/use-data-primitives` (`npm run lint`) enforces this rule.

**Task header title row (`RunHeader`, `packages/web/src/routes/task-thread/run-header.tsx`):** on desktop the title takes the width of its text first. The status slot (`run-status-slot`) takes the width that is left and puts its content beside the actions. On the Session tab the slot holds the Activity trigger (`run-activity-header.tsx`), which takes only the width of what it shows. Its status and chevron always show. The facts after the status are an `ActivitySummary` with the slot as its `room`: when the slot is too narrow, whole facts leave in this order: step, cost, subagents, workers. A finished step is not a fact. The title wraps to its second line only after every fact has left. Put a new header fact in that summary with a priority; do not give it a width of its own in the row. The title row holds the same controls on Session, Activity, Changes, Commits and Files (hearsay-tools/squawk#4665), so the title keeps its width and line count across the tabs. The task layout (`TaskPreviewLayout`) renders the header above the split for every tab; Session portals its Activity trigger into the status slot (`SessionHeaderPortal` in `session-header.tsx`). The static chip shows where Session is not mounted, on another tab with the side pane off. It sits in the Activity trigger's box (same height, border and padding, no chevron). With the side pane on, Session is mounted beside the side tab, so the header shows the Activity trigger. The trigger opens the Activity popover at every desktop width (hearsay-tools/squawk#4726); no sidebar shows. While the side pane shows Activity, the status is the static chip and opens nothing. The title row holds the status, Archive (where it shows) and the run actions menu. Hand off, Send a note and Stop notifying are menu items at every width (`HandoffMenuItems`, hearsay-tools/squawk#4694). Rename stays a phone-only item. While the run notifies, the notifying mark (`NotifyingStatus`, a send icon with no text) follows the status; the mark shows at every width, and its accessible name lists the webhooks. The tab row lists Session and the fixed tabs (Activity, Changes, Commits, Files, Preview), then the open tab Question, then the linked items. The Question tab shows on every tab of the task while a question waits, whoever answers it (`taskWaitsOnQuestion` in `routes/task-thread/question-pane.tsx`: a question for the user, or a worker's question routed to its parent), and carries a `StatusDot` in the pending tone (hearsay-tools/squawk#4711). A permission request adds no tab. The end of the tab row (`run-tab-actions`) holds the side-pane switch and nothing else.

**Phone task header (`RunHeader` below 768px, hearsay-tools/squawk#4581):** the pushed task screen has two header rows, the shell's top bar and the tab row. Add no row under the tabs. The top bar holds back, the title with its status line, the compact parent link and the run actions menu. On the Session tab the status line is the Activity trigger (`MobileActivityHeaderControl`): the status pill, the same `ActivitySummary` facts as desktop with the status line's room as `room`, and the chevron. Its button box is the 44px hit area: negative margins take it 18px up over the title and 8px down into the bar's padding, so the line stays 18px high. On the other tabs the line is the static pill. Activity is a tab after Session (hearsay-tools/squawk#4726): it shows the popover's content as a page under the header, and the Session tab's trigger keeps its popover. Preview is a tab in the tab row, as on desktop: it carries the label of `previewTabLabel` and the live dot. While a question waits, the Question tab follows it, as on desktop. The Archived pill and the notifying mark follow the status. Rename is a run-actions-menu item on a phone. A new phone header control goes in the top bar or that menu.

React 19 + Vite + Tailwind v4 + shadcn/ui; source lives in `packages/web/` (its own npm workspace, `@open-mercato/cezar-web`, with the React/Vite/Tailwind deps in ITS manifest, not the root's), build output in ignored `packages/cezar/web/dist/`. Anything the server and the cockpit BOTH speak — the v2 protocol types, the `/api/v1/p/:projectId` scope helpers, and (as it grows) the typed API client — lives in the third workspace `packages/api-client/` (`@open-mercato/cezar-api-client`), which stays Node-free (AGENTS.md § Repository layout). Keep one global SSE connection and patch the TanStack Query cache in place; authoritative refetch happens on reconnect/visibility. Preserve light/dark/system theming, mobile safe areas, keyboard access, and unit coverage. The legacy vanilla web app was deleted in R7; when `packages/cezar/web/dist` is missing the server answers every shell route with a built-in "run `npm run build:web`" hint page (`packages/cezar/src/server/static-ui.ts`).

**Button sizes:** every `<Button>` (`packages/web/src/components/ui/button.tsx`) takes its height from its `size` prop, the one size contract (hearsay-tools/squawk#4550). The `touch:` variant (`styles/index.css`) is a viewport narrower than `48rem` or any coarse pointer, the same query as the page shell.

| Size | Desktop | Touch | Use |
| --- | --- | --- | --- |
| `default` | 36px high | 44px high, at least 44px wide | Page and task headers, dialogs, forms, cards, empty states |
| `sm` | 32px high | 44px high, at least 44px wide | Dense rows, toolbars, inline card actions, the sidebar |
| `icon` | 36×36 | 44×44 | An icon-only button in a `default` row |
| `icon-sm` | 32×32 | 44×44 | An icon-only button in a dense row |
| `block` | at least 36px, grows with the label | at least 44px | A label that wraps: the ask card's "Other", permission options |

A call site picks a size and sets no height of its own: width, spacing and text classes are fine, `h-*`, `min-h-*`, `max-h-*`, `size-*` and a height `style` are not. The oxlint AST rule `cez/button-size-override` (`npm run lint`) blocks them on `<Button>` and `<PageShellActionButton>`. It also blocks a container rule that sizes the buttons inside it (`[&>button]:h-11`) unless it skips Buttons with `:not([data-button-size])`; a caller's `data-slot` replaces the Button's own, so `data-button-size` is the mark that always reaches the element. It reads class strings written at the call site and string constants of the same file; a class from an import, a helper function or a prop is the author's to keep clean. A list row that opens a menu (the rail's and the drawer's Add project row) is a row, not a button: it renders a plain `<button>` and the row class owns its height. A header control that is not a `<Button>` (the Workflows picker) sets `data-page-shell-action` to match the header size.

**Touch and phone rules:** these come from the iOS checklist in `.ai/specs/2026-07-14-cockpit-ui-redesign.md`. Every control a finger can reach on a touch device has a hit area of at least 44×44 CSS pixels. Editable text is at least 16px, so iOS does not zoom on focus. Chrome clears the safe-area insets. Check these in a real browser (`packages/web/e2e/touch-targets.e2e.ts` and the spec for the view). One exception (hearsay-tools/squawk#4666): a diff line-number note button (`button[data-slot='diff-gutter']`, excluded from the touch floor in `styles/accessibility.css`) is 44px wide but only as tall as its code row, at least 24px, so a phone shows many code lines above the review strip; WCAG 2.5.8 AA asks 24×24. The hunk header's note button, the expand rows, file headers and every other diff control keep 44×44. Write a touch-target size with the `tap` spacing key (`min-h-tap`, `min-w-tap`, `size-tap`, `h-tap`, `w-tap`; `--spacing-tap` in `styles/index.css`), or in fixed CSS px such as `min-h-[44px]`, never in spacing units such as `min-h-11` (hearsay-tools/squawk#4683). Appearance → density changes `--spacing` at every width and pointer, so `min-h-11` is 38.5px under Compact and 33px under Ultra. `tap` is a fixed 44px under the `touch:` query (narrower than `48rem` or any coarse pointer); with a fine pointer on a wide screen it is 11 spacing units and follows density like other desktop sizes. `cez/touch-target-spacing` fails a `min-h|min-w|size|h|w-11` class token in the cockpit. Check each size with its own lower bound (`>= 44` for a hit area, `>= 16` for editable text), never with an exact value. jsdom has no layout, so a unit test that asserts a size class such as `min-h-11` proves nothing about the hit area. Test what the user can do, not the classes that style it.

**Composer tools:** Attach and the mic sit together at the start edge of the composer's tool row, on New task and in a task thread, at every width and in every run state. The end edge holds only Stop, Finish and the main button. `ComposerToolbar` (`components/composer/composer-parts.tsx`) draws both tools, the mic directly after Attach; a host's own pills (New task's Template and Skill) follow them, and a host does not move a tool.

**Phone task composer:** below 768 px the task thread's composer stays one row until someone uses it (hearsay-tools/squawk#4583). At rest it shows the field, the mic and the main button (Stop, Continue or Send); Attach waits for use. Focus on the field, Attach, a picker or a picker's menu, text, an attachment, dictation or composer feedback makes it the full two-row composer. `useComposerEngaged` (`components/composer/composer-rest.ts`) decides this from the DOM, not from `:focus-within`: a picker menu lives in a portal, and a phone focuses a tapped button late or never. A press on a control that shows at rest never unfolds the composer, so the first tap on Stop or the mic does its action. The composer sets `data-rest`; the phone rules in `routes/task-thread/session-layout.css` fold it and keep every element mounted, so a draft and the focus survive. The runner, model and effort pickers fold into the engine summary line on a phone in every state, and the running and paused status lines above the composer are hidden there because the top bar shows the status. Phone placeholders are short enough for one line at 320 px; below a 360 px dock Stop shows its icon only and a labelled main button drops its icon. The New task composer and every other caller keep the full composer (`phoneRest` defaults to off). `packages/web/e2e/phone-composer.e2e.ts` measures the rest heights, the hit areas and the taps.

**Phone question card:** below 768 px the pending question pinned in the thread dock folds (hearsay-tools/squawk#4584). The chevron in its header folds it to one button row (`data-slot="ask-folded-row"`, `aria-expanded`): the question's tag, its text on one line and, for a stepped question, its position ("2 of 3"). A tap opens it again. The fold state belongs to one question id (`usePendingAskFold` in `routes/task-thread/decision-zone.tsx`), so a new question arrives open. The card's state lives above the fold and the reply composer stays mounted while hidden, so chosen answers, a comment and a reply draft survive it. Every path that moves to the pending question calls `open` first, which opens the card synchronously, so the focus that follows finds the first option: "Go to the question" and Jump to latest do this. Open, the card takes at most 70 % of the screen and the transcript keeps at least 96 px; the `data-compact-viewport` keyboard rule still overrides that. Its header is one row (mode switch, "Context", which goes to the Question tab at `/tasks/:id/question` and opens no sheet, fold chevron; a question with no context shows "Show where it was asked" as a 44 px icon button there) and a single question's footer is one row ("+ Add comment", then Finish and Stop); the "Needs your answer" label and the "Tap an option to send." hint are not shown. A stepped footer may wrap, but Back, the dots and Next or Send keep the first row; Finish and Stop wrap first. Only the decision zone passes `fold` to `AskCard`, and the transcript card never folds. On desktop the pinned card is the folded row while the side pane shows the Question view, and only then: the view's card is the one answer form, and a click on the row moves focus to its first option. A routed question's read-only card does not fold. The Question view's card never folds: its context scrolls above it. On a phone it has the same one-row header and footer, with no fold chevron (spec frame P7). On a phone Jump to latest is a round 44 px icon button at the end edge with its label as its accessible name, and the Thinking row is one truncated line. `packages/web/e2e/phone-ask-card.e2e.ts` measures the heights, rows, hit areas and taps.

**Accessibility rules:** these come from the Accessibility line in `.ai/specs/2026-07-14-cockpit-ui-redesign.md`.

- **Contrast.** Text has at least 4.5:1 contrast against its surface, in both themes. Small text on card-2 follows the [token table and lint rule](../../packages/web/docs/card-2-contrast.md). A hover, selected, translucent or overlay surface needs a rendered sample (`contrastSampleExpression` in `packages/web/e2e/contrast.ts`).
- **Focus.** Keyboard focus shows a ring: a solid outline at least 2px wide, or a box-shadow ring, with at least 3:1 contrast against its surface. In forced-colors mode the outline stays solid, so the system draws it in its Highlight colour.
- **Reduced motion.** With `prefers-reduced-motion: reduce`, nothing slides, zooms, pulses or moves through a transition. Gate movement with Tailwind's `motion-safe:` or `motion-reduce:` variant.

Guard each rule at the cheapest layer that can see it. Tailwind compiles a `motion-safe:` class into the media query, so a unit test that reads the class is the whole proof. A lint rule guards a class that must never appear. A browser spec is for what needs layout, hit testing or a computed colour, such as hit areas, rendered contrast and motion that a CSS file declares. Sample a rule once per state that changes it: theme changes colour, not size; density changes size, not colour.

**Needs you:** a view decides whether a run sits under Needs you, or counts toward a Needs you dot or count, with `needsYou(run)` from `packages/contract/src/attention.ts` (`rungNeedsYou(rung)` when it holds only the rung). It counts a pending permission request, a waiting reply and a review gate, and never an archived run (hearsay-tools/squawk#2275). Notifications (`wantsAttention`) and `hsq task wait` keep their wider rule. The oxlint AST rule `cez/attention-bucket-compare-outside-owner` fails a new comparison of an attention bucket with a bucket name in `packages/web/src` or `packages/cezar/src`.

**Review strip:** while `showsReviewGate(run)` holds (`routes/task-thread/review-gate.ts`: the run is at `review` and no question waits), `TaskPreviewLayout` pins one `ReviewStrip` (`routes/task-thread/review-strip.tsx`) to the bottom of every task tab except the report reader (hearsay-tools/squawk#4375). It holds the evidence (diff size from `run.diffStat`, finished `check` steps) and the gate's exits; below `md` only the exits show. The Session decision zone draws no review bar of its own, and the Git toolbar's primary is an outline button at `review`, so Accept is the only gold button. The accept celebration also lives in the layout.

**Side pane:** from 1280 px (`SIDE_PANE_QUERY`), the side-pane switch at the end of the tab row shows Session on the left and a side tab on the right, in `PreviewSplit` (hearsay-tools/squawk#4695). The side tabs are Activity, Changes and Preview (`SIDE_TABS` in `routes/task-thread/preview/task-page.ts`). Two values are saved per browser: `cez-side-pane` (`on`, or absent) and `cez-side-tab`. `deriveTaskPage` derives what the page shows from the route, those two values, the viewport and the run; no component masks its result. With the switch on, `/tasks/:id` shows the saved side tab, a side tab's route shows that tab beside Session and becomes the saved side tab, and Session stays mounted when the side tab changes. Turning the switch on changes no URL; turning it off goes to `/tasks/:id`. Below 1280 px, and on a tab with no side-pane layout, the route's tab takes the whole page, no switch shows and the saved values stay. A saved side tab this task cannot show (Preview with no worktree or a host that cannot preview) or an unknown string shows Changes and stays saved. `/tasks/:id/preview` where Preview cannot show goes to `/tasks/:id` and replaces the history entry. A report covers the side tab until it closes; the side tab keeps its mount under it. A move that changes state and the URL together runs in one `startTransition`, so the page never renders the new state on the old route. Activity keeps its own width, one per browser, keyed by the side tab (`readTabPanePercent` in `preview-memory.ts`), and starts at the pane's minimum; Changes, Preview and the report share the task's width. Activity's route is `/tasks/:id/activity/*`: its view (`TaskActivityView` in `activity-tab.tsx`) reads its own sub-path. Until hearsay-tools/squawk#4712, a subagent row in the Activity tab goes to `/tasks/:id` and opens the subagent sheet there (`useRequestSessionAgent` in `session-header.tsx`). While the side pane shows Changes (`useSplitPaneKind()` is `changes`), Session drops its inline review diff, and a transcript link to a changed file reveals it in the pane (`revealInWorkbench` in `task-link.tsx`); other links open Files. The side pane scrolls on its own and marks itself `data-scroll-root`, so the diff virtualizes on it instead of the shell's main. Question is an open tab (hearsay-tools/squawk#4711): its route `/tasks/:id/question` shows the Question view (`QuestionView` in `question-view.tsx`) beside Session with the switch on, and on the whole page with it off, below 1280 px and on a phone (`TaskQuestionRoute` in `question-tab.tsx`), bounded like Session so the context scrolls and the card stays pinned under it. It never becomes the saved side tab. Beside Session, Session portals the view into the side pane (`QuestionPanePortal`), so the view shares Session's reply delivery and reveals the question's place in Session's transcript. `Show context` on the pinned card goes to the route for a question for the user and for a routed question; no sheet opens. On the whole page that unmounts Session, so the composer's text and staged attachments live in the run's composer draft (`useComposerDraft` in `composer-draft.ts`) and show again when Session mounts. The Question view's `Write a reply` shows the same text and attachments, sends both, and clears what it sent. The view's card is `AskCard`: for a routed question, the read-only `RoutedAsk` body, so a change of the routed card touches only the card. `/tasks/:id/question` with no pending question goes to `/tasks/:id` once the run has loaded and replaces the history entry; an answer sent from the view does the same, and with the side pane on the saved side tab then shows.

**Diff line notes and the selected file:** at the review gate each diff line number and hunk header on Changes takes a note; Save appends one list item naming the file and line (`line-notes.ts`) to the task's Send back draft (`review-notes-drafts.ts`) and opens the strip's notes box. Changes, Files and Commits share one selected file per task (`routes/task-git/selected-file.ts`), kept in memory for the browser tab.

**Query strings:** write query updates through `useSearchParamsWriter`, never the raw `useSearchParams` setter: render-bound setters can lose earlier writes before a transition renders, and unchanged late navigation can return the reader to a page they left. Read-only `useSearchParams` is valid. The sole approved exception is file selection in `routes/task-git/task-files.tsx`: it pushes history so Back restores the previous file; the writer always replaces history. The lint rule `cez/raw-query-setter` (`npm run lint`) guards raw setter bindings (including aliases) against a reasoned baseline, `packages/web/src/test/search-params-discipline.baseline.json`, that may only shrink.

**Virtualized lists (`virtua`):** `Virtualizer` wraps each child, so put row styling and flags on the rendered item element, never on `ul > li` or `li + li` selectors. The GitHub examples (hearsay-tools/cezarion#1189) are `gh-row-item` in `packages/web/src/routes/github/github.tsx` and `github-layout.css`. In jsdom unit tests, supply scroll-element geometry through a `ResizeObserver` stub and a non-null `offsetParent`; see `packages/web/src/routes/github/github-geometry.testkit.ts`. In browser specs, scroll and collect rows (`allRowNumbersJs` in `packages/web/e2e/github-sidebar.e2e.ts`), or wait for one row, never a total DOM row count. Before virtualizing a list, grep `packages/web/e2e/*.e2e.ts` for `> li` and the list's `data-slot`. Small text on card-2: follow the [measured token table and lint rule](../../packages/web/docs/card-2-contrast.md).

**Automations availability:** every Automations entry (the nav item, the ⌘K view, the sidebar tab, the Tasks-page origin chip, prompt templates, automation names and the Automations page) asks `packages/web/src/lib/capabilities.ts`. Only a health payload with `capabilities.automations: true` makes them available; no payload yet reads as unavailable, and each hook keeps the last payload it saw (hearsay-tools/squawk#1401). While automations are off, the sidebar has no Automations tab and its Active tab lists automation tasks too; a picked or linked Automations origin reads as All. The oxlint AST rule `cez/automations-capability-read-outside-owner` fails a new `capabilities.automations` read in `packages/web/src` outside the owner and tests.

**Reports and webhooks availability:** every gated Reports surface (`NavAvailability`, sidebar view tabs, More sheet, ⌘K views, page title, and `/reports`) and webhook surface (project settings Webhooks section, new-task Notify webhook toggle, and task handoff action in the run header and sidebar quick list) asks `packages/web/src/lib/capabilities.ts` through `reportsAvailability` / `useReportsAvailability` and `webhooksAvailability` / `useWebhooksAvailability` (hearsay-tools/squawk#4570). Neither feature has an off switch: each reader distinguishes `unknown` (before health answers), `available` (`true`), and `absent` (any payload without `true`), keeping the last committed health payload across refetches. Default-on surfaces stay visible while `unknown` and hide on `absent`; `/reports` stays on its loading state while `unknown` and renders `<NotFoundRoute />` on `absent` without requesting `/reports` or subscribing to `reports:project:`.

**Runner data comes from `GET /api/v1/runners`:** the cockpit holds no table keyed by runner id
(hearsay-tools/squawk#3898). The runner list, each runner's name, picker label and line, model
presets and retired ids, install hint, login command, account folder example, icon key and Agent
config pane read the `useRunners()` query (`packages/web/src/api/runners.ts`; helpers there read one
entry). A picker or list that needs the runners shows nothing, or stays disabled, until the query
answers. A runner that registers appears with no cockpit edit; a runner the list does not name is not
offered, and a saved id it does not name falls to `resolveRunner`'s pick
(`routes/new-task-form.ts`; the six state restore cases of
`.ai/specs/2026-11-18-runner-definitions.md`). An icon is code: a map keyed by icon key
(`OPEN_IN_ICONS`) turns the route's `icon` into a component, and an unknown key shows the generic
glyph. `useRunnerModelCatalogs(runnerIds)` makes one catalog query for each listed runner.

**Settings saves one way.** A picker, switch or segmented control saves on change and shows the
quiet `Saved` cue (`useSavedCue` and `SavedCue` in `routes/settings/save-cue.tsx`); it gets no
success toast. A typed field (a number, path, command, prompt or config file) registers its draft
with `useSettingsDraft` (`routes/settings/settings-save-bar.tsx`), and the page's one sticky
"Unsaved changes — Discard / Save" bar saves every dirty field in turn. Give a field no Save button
of its own. A draft obeys three rules, which reviews otherwise find one at a time:

- **One scope per page.** The shell keys `SettingsDraftScope` by project and section
  (`settings-shell.tsx`), so a page change drops its drafts. The bar's save batch checks
  `queryScope()` before each write: a project switch moves the API scope during render, before the
  old page unmounts, so a write must not leave under the new project.
- **Report `busy`.** A field that writes on its own, outside the bar (an "Overwrite it" after a
  conflict), reports `busy` in its draft. The bar then shows Saving… and turns Save and Discard off
  until that write ends.
- **Ignore a late result.** A save result that arrives after its field unmounted sets no state and
  starts no refetch: a refetch would read the new scope and cache it under the old key. Call
  `mutateAsync` and check a mounted ref, as `session-context-section.tsx` does. Per-call `mutate`
  callbacks are skipped on unmount, and the bar would wait forever.

`settings-save-bar.test.tsx` pins the first two rules and the bar's half of the third;
`session-context-section.test.tsx` pins the field's half. An item action (rename, create, remove) stays inline in the secondary style. A list of
editable records uses `SettingsListDetail` (`routes/settings/settings-list-detail.tsx`). A hint does
not say "Saves automatically"; the cue says it. Every field renders through `SettingsField`
(`routes/settings/settings-field.tsx`), so title and hint sit left of the control from `md` up, and
every Settings page, Agent config included, is a `FormPage`, so all settings cards share one width.
The desktop breadcrumb and the browser title name the section: `Settings / <section>`
(`lib/page-title.ts`).

**Runner setup lives on one page.** Global Settings → Agents (`/settings/global/agents`) has one
card per registered runner: install state and version from health checks, managed install, accounts,
sign-in and the defaults for new projects. Each card has the id `agent-<runner>`; link to it with
`agentCardPath` (`packages/web/src/lib/agents-settings-path.ts`) and the plain react-router `Link`.
The project page Settings → Agent defaults (`/p/<id>/settings/agent-defaults`) holds the repo's
runner, models, system prompt and providers. A model selector disabled because its runner is not
installed or not connected says so beside it and links to that runner's card. The provider-status row describes the DEFAULT account
only, so a start picker reads `useRunnerAvailability` (`packages/web/src/api/agent-accounts.ts`): a
runner is a choice when it is enabled, installed and at least one of its accounts (default or named)
is connected. A signed-out account is never a row, and when the account a start would use is signed
out, the start names a connected account instead. A runner picker lists a runner whose provider
status is `not-installed` (`uninstalledRunners`), or that is installed with no connected account
(`signedOutRunners`), after its choices, greyed out, as a link to that card; it is never a radio
choice, so picking it starts nothing. A disabled runner pill (no runner connected) still opens when
it lists such a link; its choices stay locked (`choicesDisabled`). The server start gate checks the
same account (`namedRunAccounts` in `packages/cezar/src/server/run-accounts.ts`).

**Reload on server upgrade.** `VersionReloadNotice` (in the shell's banner row) reloads the page
when health reports a `version` other than the first one this page's query client saw, because the
code and the runners list (`staleTime: Infinity`) belong to the old server. It records the target
in `sessionStorage` and never reloads twice for one version. It waits while unsent input exists,
and says so in the notice (`packages/web/src/lib/version-reload.ts`). A message composer reports
its own state through `useUnsentDraft`: text, attachments and a dictation in progress, which change
React state with no input event. Text the host stores (`draftPersisted`, true on /new only while the
last draft write reached localStorage) does not count; attachments always do. An explicit-save form
reports its own dirty state through `useUnsentDraft` and marks its container `[data-reports-dirty]`
so the generic DOM check skips its fields (`hearsay-tools/squawk#4096`). Any other field counts
when the user typed into it and its text differs from what it showed at first focus (clearing a saved
value counts), except inside `[data-persisted-draft]` (a draft store that writes on every change).

**Multi-host cockpit (`/h/<hostId>/…`, [Remote hosts](hosts.md), hearsay-tools/squawk#4540):** `packages/web/src/lib/host-context.ts`
owns the active host parsed once from `window.location.pathname`, setting the API base to
`/api/v1/hosts/<hostId>` and the router `basename` to `/h/<hostId>`. Per-server browser state
(including reference-status session caches) uses `hostStorageKey` (`packages/web/src/lib/host-storage.ts`,
derived from `getApiBaseUrl()`, keeping bare keys for the local server). Under a host prefix, topic
and preview WebSockets stay closed, preview chrome hides through `previewAvailable`
(`packages/web/src/lib/capabilities.ts`), `CopyAsCliCard` shows a remote note instead of copying a
main-server command, and appearance plus version/update notices read the main server (`mainCez` in
`packages/web/src/api/client-core.ts`). Cross-host UI reuses existing primitives: `HostStatePill`
(`packages/web/src/components/host-state-pill.tsx`, built on `Pill` + `StatusDot` via
`hostStatePresentation`), `HostOfflineBanner` (`packages/web/src/components/host-offline-banner.tsx`,
same banner chrome as `ProviderBanner`, with a `Not live` `Pill` in `RunHeader`, shared pulse
suppression in `StatusDot` under an offline host, and `data-host-live="false"` on the shell),
`UnknownHostRoute` (`packages/web/src/routes/unknown-host.tsx`, `ReadingPage` + `CenteredState`),
and `RailHostsContent` / `DrawerHostsContent` (`packages/web/src/components/rail-hosts.tsx`, showing
`"This server"` first and saved hosts alphabetically with plain `<a>` links across hosts; zero saved
hosts keeps the local rail unchanged while still surfacing a corrupt `hosts.json` warning).
On the root All tasks page (`/tasks`, hearsay-tools/squawk#4541), remote host rows merge into the
same list keyed by `(host, project, runId)` (`taskRowKey`), link with plain `<a>` tags to
`/h/<hostId>/p/<projectId>/tasks/<runId>`, identify their host with `HostBadge` (`Pill` +
`ServerIcon`), mark disconnected cached rows with `HostStalePill` (`Pill` with `dot="neutral"`
`shape="ring"`, matching `Not live`, plus non-pulsing `StatusDot` and `data-host-stale="true"`),
and show offline/loading/stale host states in `HostIndexStatusStrip`. Root server search across
hosts (`GET /api/v1/hosts/runs-search`, disabled with zero hosts and under `/h/<hostId>/…`)
merges into `CommandPalette` (with `HostBadge`, `HostStalePill`, and plain `<a>` links to
`/h/<hostId>/p/<projectId>/tasks/<runId>`) and renders outside-index remote hits on `/tasks` in
a read-only `HostSearchMoreMatches` list (`"More matches on hosts"`, computed once per search
answer), sharing `HostSearchUnansweredNotice`
(`packages/web/src/components/host-search-unanswered.tsx`) to name every host that did not answer.
At the root cockpit, `useWorkspaceSignals` also reads connected, loaded, non-stale remote host
counts through incremental `WeakMap`-cached `host-signals.ts` (`O(1)` across `host-usage` ticks) so
the desktop rail, mobile menu button (`elsewhereSignal`), and mobile drawer count needs-you tasks
across connected hosts while skipping `stale` hosts. Where the root cockpit holds
the main workspace SSE feed (`topics` transport), `hosts-changed` replaces the 30 s `/api/v1/hosts`
and `/api/v1/hosts/projects` polls; under a host prefix (`/h/<hostId>/…`), the cockpit keeps the
30 s finite HTTP read per `docs/areas/realtime-events.md` rather than opening a second permanent
SSE stream.
Non-admin surfaces never show `sshAlias`, `reason`, `port`, or `installId`.
In the root new-task composer (`/p/:projectId/new`, hearsay-tools/squawk#4542), **Run on** (`RunOnPill` in `packages/web/src/routes/new-task-run-on.tsx`) reuses `PickerPill` inside `AgentOptions` (`PickerPillGroup`, `ServerIcon`, `fieldLabel`, `slot="run-on-pill"`) and renders only when at least one connected saved host has a project with the exact same server-computed `repoIdentity` as the selected local project (hidden under a host prefix, with zero saved hosts, or when only disconnected hosts exist; kept mounted while its menu is open so focus does not drop if a host disconnects). When `Run on` is rendered on desktop, `.new-task-agent-options` uses `flex-wrap: wrap` so every pill keeps its field label (`Run on · …`, `Runner · …`, `Model · …`, `Effort · …`) and wraps onto a second row when the container width is short. It lists `"This server"` and one row per matching checkout on connected hosts, omits connected hosts whose projects could not be read (`projects: null`), and lists disconnected saved hosts below a separator as disabled rows with `HostStatePill` (`data-[disabled]:opacity-100` + `text-muted-foreground` to keep 4.5:1 contrast). Choosing a host transfers only draft text through a verified one-shot `sessionStorage` handoff key built with `hostScopedStorageKey` (`lib/host-storage.ts`) and opens `/h/<hostId>/p/<projectId>/new` via a full page load without clearing the root draft first. A root-side `AlertDialog` (`RunOnLeaveBehindDialog`, default focus on Cancel) warns when attached files or a chosen skill/workflow stay behind; on arrival, the host composer owns merging into its own draft key (opening `RunOnArrivalDialog` with Cancel/Append/Replace when the host already holds an unsent draft) and removes the handoff and clears the unchanged root draft only after the host draft is durably stored in `localStorage`. Any non-target composer mount clears stale handoff keys.

## Activity view

The Activity tab is a live supervision decision queue (`hearsay-tools/squawk#4376`): `/p/:projectId/activity` for one project and `/activity` for all projects. The original live-transport spec is `.ai/specs/2026-11-05-live-activity-view.md`; the code is in `packages/web/src/routes/activity/`. Keep these rules when you change it:

- **Two-tier supervision layout.** Human-blocking decisions (`Needs permission`, `Needs answer`, `Needs you`, `Needs review`, `Failed`) lead in a top `Needs your decision` queue with unwrapped previews, project badges, waiting age, and right-hand triage drawer (`ActivityTriageDrawer`) so operators resolve asks, reviews, and failures without leaving Activity or losing scroll position. Live non-blocking tasks (`Running`, non-human `Waiting`, `Queued`, and retained roots with live workers) render below as compact live rows with step, active tool or wait summary, heartbeat, elapsed time, and an indented worker tree.
- **Explicit project grouping and header legend.** Both project and global Activity default to flat priority order with a project badge on each row and offer an explicit `Group by project` toggle (`GroupByProjectToggle`). The legend sits in a header `Popover` (`ActivityLegendTrigger`); zero-item `Open requests` and `Just now` rail panels do not render when empty.
- **Collapsible margin arcs and open requests/waits.** On `md:`+ viewports, `ActivityMarginArcs` draws same-project open peer requests (marching dashes + reply comets) and open peer waits (drifting dots + hollow ring) in a collapsible left gutter spanning Attention and Working rows; the gutter collapses to `0px` when no peer edges connect visible rows and hides below `md` where inline `PeerLinks` take over. A settled request or an ended wait leaves the view. The view keeps no message history.
- **Text form of the lines.** The SVG lines are `aria-hidden`. Each row and each worker row carries the same facts as text: "Waiting for a reply from <task>" and "<task> waits for your reply"; for a peer wait, "Waiting for a message from <task>" and "<task> waits for you to write". Tests and screen readers read that text, not the line geometry.
- **Reduced motion.** With `prefers-reduced-motion: reduce`, nothing pulses, breathes, sweeps, marches, drifts or slides, and no comet flies. Changes apply at once. Ages still tick.
- **No motion on the first snapshot.** The client derives every animation from the difference between two snapshots. The first snapshot after a mount has nothing to compare with, so it draws at once, with no motion. This holds after a service restart too: open requests return in the first snapshot without a comet.
- **Hidden tab.** A hidden tab pauses every animation and releases the topic. When the tab is visible again, the view reconciles from a fresh snapshot.
- **Motion cost.** Animate only `transform` and `opacity`, with one named exception: the marching dashes on open lines, stubs and arcs, and the drifting dots on wait lines, animate `stroke-dashoffset` in CSS, with no JavaScript loop. Both pause on a hidden tab and are static with reduced motion. Measure line geometry on layout change (`ResizeObserver`), never on every frame.
- **Live region and non-shifting arrivals.** Summary chips and newly arriving Attention item announcements use polite live regions (`aria-live="polite"`); new items never steal focus, shift drawer selection, or jump scroll. Cards and the Just now feed are not live regions, so a busy project does not flood a screen reader.

Build-time `VITE_HSQ_E2E` (`VITE_CEZ_E2E` fallback) and
`VITE_HSQ_API_BASE` (`VITE_CEZ_API_BASE` fallback) take precedence, including
defined empty values. The Vite build marker
uses the same E2E decision as the browser. The dev proxy accepts `HSQ_API_PORT` (`CEZ_API_PORT` fallback)
first; the root dev launcher pins both port names to the port it selected.
