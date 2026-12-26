# Cockpit e2e specs

The specs in this directory drive the built cockpit in a real Chrome through the
`agent-browser` seam (`agent-browser.ts`). Agents get their results through
`squeal run browser [<spec paths>] --wait 60000` and never run the `npm run test:e2e`
commands on this page by hand ([AGENTS.md § Validation](../../../AGENTS.md#validation));
those commands are for humans and CI. The wait-discipline baseline update and
§ Forcing a race with a delayed route are named tools, not verdicts.
The root Vitest config exposes the browser project.
Its `environment.ts` reporter prepares the environment, with the same bootstrap as the
wrapper, at the start of each test run and releases it, with the lease, when that run
ends. A long-lived host such as the Squeal daemon holds no lease between runs, so the
app's idle watcher can stop the app.
`npm test` and `npm run test:watch` select only the four unit projects. Browser results
are keyed by the server, cockpit and e2e sources that `squeal.config.json` lists as their
inputs, not by built output; CI owns the full gate.
Workers load `scripts/test-browser-home-env.mjs`, which uses the same script-only
home setup as both unit runners and node:test. Each worker gets a marked test
HSQ_HOME and private XDG config, data, state and cache paths. XDG_RUNTIME_DIR is
unset. The P0b exception keeps host HOME and USERPROFILE so installed browser
discovery still works; the shared test server keeps its separate fixture home.
This page is about one thing: how a spec waits. Most red shards on `main`
and on unrelated pull requests have been sampling races, not product bugs (hearsay-tools/squawk#369, hearsay-tools/squawk#393, hearsay-tools/squawk#394,
hearsay-tools/squawk#405, hearsay-tools/squawk#409), and every one of them looked like a flake until the page state was in hand.

## Plugin installations

Add the spec basename (without `.e2e.ts`) once in `.ai/scripts/browser-plugins.mjs`.
Use `[]` for core, a list of feature IDs for a private server, or `null` for
shared servers, host plugins, variable sets and uncertain cases. Declare optional
interactions explicitly. The resolver adds dependencies (for example, GitHub for
pull requests). Run `node scripts/browser-inputs.mjs` and commit the updated
`squeal.config.json`. Unknown specs use the default build; the declaration and
generated-input tests require a decision before merge.

A focused run compiles the union of the selected installations and bundles only
their screens. A default spec or an ambiguous wrapper filter requires a full
build. Each isolated spec uses its own set's CLI, not the shared server. The
private fixture checks the loaded bundled features and runners against that set.
Use `browserProvider()` for the browser tool, not `readTestEnv()` in isolated specs.

## Shard duration weights

CI uses eight duration-weighted browser shards. The sequencer discovers every
spec from Vitest and uses `.github/cockpit-test-durations.json` only to balance
the shards. Unknown specs get the upper quartile of known durations, with a
positive fallback even when no measurement exists. Removed specs are ignored.

The daily **Refresh test durations** workflow takes per-spec medians from three
recent successful full eight-shard CI runs on `main` or its merge queue. It opens
a normal PR for added or removed specs, or a duration change of at least 25% and
5 seconds. Each manifest records its source runs and any estimates. Updates use bounded
batches with a baseline commit so GitHub can return every patch. The
[CI guide](../../../docs/sdlc/ci.md) describes the sample rules and read-only
dispatch proof. Browser spec count, shard count and test behavior stay unchanged.

## QA screenshots of one element

Use `browser.screenshotElement(selector, path)` for viewport evidence of a specific
CSS-selected element. It centres the element in its scroll containers, waits for fonts,
finite animations and stable geometry, and checks that the whole box is in the viewport
with uncovered edges before taking the screenshot. This keeps a middle transcript card
away from the sticky task header (hearsay-tools/cezarion#1135).

```ts
browser.screenshotElement('[data-slot="hook-card"][data-status="completed"]', evidencePath)
```

The element must fit in the available viewport. Missing, oversized or covered targets
fail with the usual diagnostic bundle instead of producing misleading evidence. This
captures the viewport around the element, not a cropped element or a full-page image.
Use `browser.screenshot(path)` when the current viewport itself is the evidence.

## Wait, then read — as one step

agent-browser gives no implicit waits. `click`, `hover` and `fill` act at once, `eval`
reads at once, and the cockpit renders from requests that are still in flight when the
command lands. The seam closes that gap in two places:

| Primitive | What it waits for | What it returns |
| --- | --- | --- |
| `click` / `hover` / `fill` | The selector is attached with a non-zero box (`wait <selector>`, hearsay-tools/squawk#405) | nothing |
| `click` / `fill` | Then the target is enabled: it does not match `:disabled` and has no `aria-disabled="true"`. Then a target not fully inside the viewport is scrolled to the centre. A target that stays disabled fails with a message that names its state. Pass `{ allowDisabled: true }` to act on a disabled control on purpose; the scroll still runs (hearsay-tools/squawk#3820) | nothing |
| `click` / `hover` | Then the target's centre point hits the target, a part of it, an ancestor or its label. A box inside the window can still be clipped by its scroller or covered by docked chrome: the phone top bar, the docked Session tabs. Each poll scrolls a covered target to the centre again; a target that stays covered fails with a message that names the cover. `hover` skips the enabled check | nothing |
| `setViewport` | An animation frame at the new size, so every native `matchMedia`/`resize` listener has run and its tree switch has committed (hearsay-tools/squawk#794). `ResizeObserver`-driven state may still lag: wait on the DOM you read | nothing |
| `waitForFunction(js)` | A predicate becomes truthy | nothing — **the read that follows is a second call** |
| `waitForValue(js, matcher?)` | An expression yields a value the matcher accepts (hearsay-tools/squawk#409) | **that sample** |
| `waitForSettledSample(browser, js)` | Fonts, native rendering, finite animations and stable geometry/focus, independently of the assertion (hearsay-tools/squawk#795) | **the held measurement**, including `false` / `0` |
| `waitForStable(js, { holdMs })` | The matcher holds across consecutive polls spanning `holdMs` (hearsay-tools/squawk#415). `waitForValue` is this with `holdMs: 0`. | **the held sample** |

`waitForValue` is the one to reach for whenever a test needs a value the page has to reach
first. The value it hands back is the very sample the matcher accepted, so the state checked
and the state read are the same one. Use `waitForStable` when that first truth can leave
again inside one CLI round-trip — the hold is what `hearsay-tools/squawk#409` could not see. The suite build
(`.ai/scripts/build-e2e.sh`, into the ignored `.ai/qa/build/cezar`, never the production
`packages/cezar/dist`) sets `VITE_HSQ_E2E=1` so `useNow` and every `refetchInterval` stay off, and the cockpit
exposes `window.__cezIdle` (false while a query is fetching or its results await
React subscriber delivery, while an SSE reconcile is in flight, or while a topic the page subscribed
to has not had its first answer from the live SharedWorker — that answer follows the worker's
socket `subscribe` frame). `hoverVisiblePoint` in `contrast.ts` is the worked
example: scroll, hit-test and the point come from one polled expression, and the pointer
moves to that point. Its predecessor polled a predicate and then recomputed the point in a
second `eval`, and any layout shift between the two failed as `no visible hover point`.

The default matcher accepts anything but `null`, `undefined` and `false`, so an expression
answers "not yet" with `null` and can still return `0` or `''` as a real value. A sample whose
expression throws (`querySelector(...)` was `null`) is a miss and is retried. On timeout it
fails through the failure bundle described below, with the expression and the last sample in
`probe.json`.

An overlay closed with Escape is not settled when its content is gone. Radix keeps a popover,
menu or dialog mounted through its exit animation and refocuses the trigger from a
`setTimeout(0)` scheduled when the content finally unmounts, so
`waitForFunction(\`querySelector(content) === null\`)` resolves one task BEFORE focus moves.
A scripted `.focus()` in that gap is undone a millisecond later, which is how the row-rename
pencil's Tab started from the Columns trigger and landed on "New task" (hearsay-tools/squawk#410).
`dismissWithEscape(browser, { content, focus })` in `contrast.ts` presses Escape and waits for
both the absence and the returned focus; use it wherever a keyboard step or a focus assertion
follows a dismissal.

## What the seam cannot do

- **A scale factor set after load.** `setViewport(w, h, 2)` changes `devicePixelRatio`, but
  it does not fire a `(resolution: …)` media query's `change` event, so a hook that follows
  the ratio keeps the old value. Set the scale factor before `goto`, or reload the page after
  you set it.
- **Popups.** agent-browser attaches to each new tab, and it cannot drive a
  `target="_blank" rel="noopener noreferrer"` popup opened from a sandboxed iframe: the
  attach times out. Assert the link's `href`, `target` and `rel` instead of the opened tab.
  The e2e Chrome also runs without a popup blocker, so a `window.open` without a user
  gesture opens a real tab and agent-browser switches to it. A spec must not open a popup
  without a click, and it cannot assert "no popup without a click".
- **`evaluate` returns by value.** The result goes back as JSON. An expression must return
  JSON-serializable data, never a DOM node or `window` ("Object reference chain is too
  long"). Return a field of the node, or compare it (`… === window`).
- **`scrollTop` inside a wheel listener.** Chrome applies the wheel before the listener reads
  `scrollTop`, so the read already includes the delta. Read `scrollTop` immediately before
  you dispatch the wheel, and compare `final === before + delta`.

## Diagnosing flake causes

1. **Search the tracker first.** A flake that failed before may already have an issue, a
   cause or a fix in review. Search open and closed issues and pull requests for the spec
   and the failing test:
   `gh search issues --repo hearsay-tools/squawk --include-prs "<spec name> <test name>"`.
2. **Repeat the spec in CI when it does not reproduce locally.** A merge-queue flake can
   need CI's load to show. Dispatch `repeat-e2e.yml` on your branch:
   `gh workflow run repeat-e2e.yml --ref <branch> -f spec=<name>.e2e.ts -f count=10 -f slots=10`.
   It runs the spec `count` times in each of `slots` parallel jobs (at most 30 and 20), and
   it keeps going after a failed run. Add `-f preceding='<a>.e2e.ts <b>.e2e.ts'` (at most 8)
   when the flake needs the specs a shard ran before it: they run first, in that order, in
   each run. Each job uploads `repeat-e2e-slot-<n>`: one log per run and, for a failed
   run, its failure bundles under `run-<n>/`. The step summary counts the failed runs per
   job. A job fails when any of its runs failed.
3. **Find the cause.** Use the failure bundles and the table below.

| Cause | How to confirm it |
| --- | --- |
| A late mount shifts the layout under a click | Use the [hearsay-tools/cezarion#1255 probe](https://github.com/hearsay-tools/cezarion/issues/1255): gate the request that mounts the late piece, log `pointerdown`, `focusin` and `click` targets together with its mount time, and release the gate in each gap of the click sequence described below. Compare event targets with the intended target and its original centre. |

The pinned agent-browser release (`agentBrowserVersion` in `.ai/scripts/test-env.inputs.json`;
the binary a run uses is `browser.command` in `.ai/qa/test-env.json`) reads the target's
centre once, then sends separate CDP `mouseMoved`, `mousePressed` and `mouseReleased` events
at that point. It checks for interception while resolving the centre, but does not hit-test
again before the press: on 0.43.0, an overlay mounted on the first `mousemove` receives the
`mousedown`, `mouseup` and `click`, and `click` still reports success. When you bump the pin,
check this again. For the probe, hold `/api/v1/workspace/runs-index` while the stations
appear, with a task that needs you in another project, and record the centre of a station
link. Release the gate, which mounts the elsewhere chip before the stations and moves them,
between the centre read and move, between move and press, and between press and release in
separate trials. Split the
sequence through `browser.withCdp` so the gate can be released at each boundary;
observe the stations mount before sending the next event, rather than sleeping. A press
can focus another control at the old centre while the intended trigger receives no
click. Wait for the layout-changing mount before the real click; target existence
alone cannot close this race.

## The rules the ratchet enforces

Before each case, the shared setup restores every open browser to the viewport, DPR, colour scheme, reduced motion and resolved route set by
`beforeAll` (defaults: the session viewport and `about:blank`), with zero document scroll.
Each session retains its launch arguments, including hover and pointer settings.
It loads a fresh document. Each case prepares the UI and task state it needs.

`packages/web/src/test/e2e-wait-discipline.test.ts` scans every `.ts` file here (the seam and
the vitest config excepted) on every `npm test` and compares what it finds with
`e2e-wait-discipline.baseline.json`. The baseline holds the sites that existed when the ratchet
landed and it can only shrink. A new site fails the unit gate with the file, the rule and the
line; the fix is a wait, never a baseline entry.

The scan also flags a one-shot `click`, `press` or `fill` followed by a wait on focus,
value, checked, selected or selection state. Retry that action inside the wait so a render
cannot undo it. This rule excludes durable submission and navigation effects; repeating those
can submit twice. A click followed only by a value wait and Enter/Space keys are excluded
for the same reason. A DOM element saved on `window` or another holder must be queried again after
scroll or refresh. The scan reports a saved handle used after that change.

1. **No one-shot read right after an action.** An `expect(browser.evaluate|count|isVisible|
   text|url(...))` within two lines after `click`, `hover`, `fill`, `press`, `goto`,
   `setViewport`, `moveTo`, `dragTo`, `tapAt`, `wheel`, `applyContrastQaVariant`,
   `dismissWithEscape`, `focusWithKeyboard` or `hoverVisiblePoint`, with no `waitFor…`/`settle…`
   call between
   them, is a sample of a page that is still loading. Put a `waitForFunction` on the state the
   assertion depends on, or read the value through `waitForValue` and assert on what it returns.
2. **No `:hover` inside a wait.** agent-browser moves the pointer over CDP, and that move does
   not set CSS `:hover` on wrapping inline elements (hearsay-tools/squawk#369, hearsay-tools/squawk#394). A wait on
   `matches(':hover')` times out at 25 s and proves nothing. Hover-revealed affordances are
   asserted through what they reveal (the pencil is in the DOM, its opacity resolved), never
   through the pseudo-class.
3. **No `scrollIntoView` inside a `waitForFunction` predicate.** A predicate that scrolls moves
   the layout that the read after it depends on. Scroll inside a `waitForValue` expression
   instead, where the same call reads the result, or scroll once in an `evaluate` and then wait.
4. **No sleep, anywhere in a spec.** `setTimeout` stands in for a condition nobody named. Name
   it. Waiting on the browser is `waitForFunction`/`waitForValue`; waiting on the SERVER is
   `poll.ts` — the shared module of HTTP polls (`waitForHealth`, `waitForStatus`,
   `waitForConfig`, `waitForServerAppearance`) built on one `pollFor` loop. It is the only file
   under `e2e/` the scan skips, and the only place a spec-side poll sleeps. Need a condition it
   does not cover? Call `pollFor` with your own probe; do not re-copy the loop (hearsay-tools/squawk#416). The rule
   used to exempt any looping function whose name began `waitFor` or `poll`, which trusted a
   name rather than a mechanism.

5. **No write into a node React rendered.** A spec that rewrites a title, a status pill or a
   metric to reach a state is measuring something the product never produced — and `use-now.ts`
   re-renders those rows every 30 s, so the write races a re-render that puts the real value
   back under the measurement (hearsay-tools/squawk#416). Build the state with `seedRuns` from `seed-runs.ts`; the real store parses the
   fixture. Where the state genuinely has no data path,
   stub the ROUTE the surface reads (`smoke.e2e.ts`'s nightly version, `github.e2e.ts`'s long
   titles) or add the seam in the product — never in the rendered DOM. Provenance decides what
   is exempt, not naming: a receiver rooted in `querySelector` is a rendered node, while
   `document.documentElement` (theme, density, width, accent) and anything bound to
   `document.createElement` or `.cloneNode` are the spec's own.
6. **No positional index into a rendered list, in a spec that addresses rows by `data-run-id`.**
   `rows[0]` and `links[1]` depend on a sort the fixture never pinned — two runs sharing a
   `createdAt` decide the order by V8's stable sort of the read order. Address the row by its id,
   the way the rest of the file already does; if the order itself is the subject, assert the whole
   order outright. Only in-page code counts: indexing an array `evaluate` RETURNED is reading a
   result, not addressing a row.

7. **No keyboard step or focus read after a bare `press('Escape')`.** A Radix overlay closed
   with Escape returns focus to its trigger one task after its content unmounts, so a wait for the
   content to be `null` settles inside that gap and the next `Tab` starts from the trigger
   (hearsay-tools/squawk#410). Within twelve lines of a bare Escape, a `press('Tab'|'Enter'|'Space')`, a
   `focusWithKeyboard`, or a read of `activeElement`/`:focus` is flagged unless something settled
   focus first: `dismissWithEscape`, a wait that names `activeElement`, or a click, fill, tap or
   navigation that moves focus on its own. A dismissal in one helper and a Tab in another test are
   beyond a line scan; that case is why the helper exists, so use it for every dismissal a keyboard
   step follows.

8. **Stop fixture servers before removing their directories.** In an async `afterAll`, call
   `await stopFixtureServer(server)` before `rmSync(dataRoot, ...)`. The server flushes state after
   SIGTERM, so `kill()` alone does not settle cleanup. The helper waits for `exit` and sends
   SIGKILL if graceful shutdown takes more than five seconds. The unit check rejects bare
   fixture-server kills in e2e specs. A spec that starts its own fixture server declares the
   count on one line after its imports, `// fixture-server starts: N`, and a unit guard checks
   it (see `fixture-server.md`).

One more rule is enforced by review, not by the scan: **a wait added or changed to fix a flake
cites its evidence in the PR description.** A code comment at the wait may say in one line why
the wait exists. Use this template in the PR:

```md
**Flake evidence.** <spec> failed with "<headline>". Bundle:
`.ai/qa/failures/<spec>/<test>-<n>/` (<CI run id and `cockpit-failures-shard-<n>` artifact>;
probe.json <key fact>). Reproduce: `npm run test:e2e -- <spec>.e2e.ts -t '<name>'` (or the
env-gated delay). Before: <failed> of <runs> failed. After: <passed> of <runs> passed.
```

Write the full bundle leaf directory, not the `<spec>/` parent and not a path shortened with
`…`. The test segment is the test name with each run of characters other than letters, digits,
`.`, `_` and `-` turned into one `-`, cut to 80 characters, then `-<n>`. `.ai/qa/failures/` is
gitignored and gets deleted, so for a CI bundle cite the run and its artifact (see
[Reading a failure bundle](#reading-a-failure-bundle)). For a local bundle, write what its
`probe.json` showed. A reproduction stands in for a bundle. Give both totals for the counts: "2
of 6" is not "2 of 200".

One site to know about: `selection-states.e2e.ts` asserts `matches(':hover')` after
`hoverVisiblePoint`. That is a one-shot assertion, not a wait, and it holds because that spec adds
`--blink-settings=primaryHoverType=2` to `AGENT_BROWSER_ARGS` before it attaches. Rule 1
lists it in the baseline as an unwaited read; rule 2 does not apply to it.

Shrinking the baseline after fixing a site:

```bash
E2E_WAIT_DISCIPLINE_UPDATE=1 npm test -- e2e-wait-discipline
```

That rewrites the file to what the suite has now and refuses to add anything. A site keyed by
its line text moves with a moved line; an edited line is a new site, and gets a wait.

## Reading a failure bundle

A red spec leaves `.ai/qa/failures/<spec>/<test>-<n>/` behind (hearsay-tools/squawk#408), and CI uploads the
directory as the `cockpit-failures-shard-<n>` artifact and lists it in the job's step summary.
In a merge group whose first run fails, the shard runs again, and the first run's bundles
upload first as `cockpit-failures-first-run-shard-<n>`
([docs/sdlc/ci.md § Rerun of a failed queue shard](../../../docs/sdlc/ci.md#rerun-of-a-failed-queue-shard)):

| File | What it holds |
| --- | --- |
| `screenshot.png` | The viewport at the moment the wait gave up. Not full-page: stitching scrolls the document and moves what is being captured |
| `snapshot.txt` | The accessibility tree (`snapshot -i`) |
| `probe.json` | `kind` (`wait-selector`, `wait-fn`, `wait-value` or `test`), the selector, predicate or expression that timed out, the last sample for `wait-value`, the URL, `navigator.onLine`, `window.__cezIdle` (`idle`), the focused element's path, open dialogs, and for a selector its match count, rect, computed style and the element under its centre |
| `network.json` | Only for a page a local server serves. `unanswered`: this document's requests without a response (a request the page cancelled has none either). `server` and `page`: the status or error and the duration of `/api/v1/projects` and `/api/v1/health`, read by the test process and by the page over the same seconds (`at` is the start of each read) |

Each selected spec clears its own old bundle directory before its setup starts. Bundles from
unselected specs remain. Archive evidence you need before rerunning its spec. All captures and
retries from the current spec execution remain, with increasing `-<n>` suffixes. Cleanup errors
fail setup rather than mix revisions. Parallel local lanes use separate worktrees; do not run
independent browser suites concurrently in the same checkout and shared test environment.
Plain assertion failures print `(failure bundle: <dir>)` alongside the original assertion.

For layout assertions, record named CSS selectors immediately before the assertion block:

```ts
browser.recordLayout('expanded', {
  card: '[data-slot="run-activity-dock"]',
  meta: '[data-slot="run-activity-meta-keep"]',
})
expect(expanded.metaCut).toEqual([])
```

A failure bundle then also contains `layout.json`, with every labelled sample from that test
attempt. Each sample records its time, session, URL, viewport, selector match counts, element
rectangles, scroll/client widths and heights, and nearest overflow-clipping ancestor box and
axes (or `null`). Missing selectors have zero matches; invalid selectors and failed reads have
an error. Measurements are read-only and are not assertion retries. They precede the assertion;
they are not an atomic snapshot of an earlier `evaluate()` result. Reuse labels such as
`folded` and `expanded` to distinguish states. Samples reset for each test and retry, and no
layout file is written for tests that did not request measurements. Capture failures remain
best-effort and never replace the assertion failure.

For a test that waits on a live topic, name the topic and the REST route that answers the same
state, before the waits:

```ts
browser.watchLiveTopic({ topic: 'home:recovery', restUrl: `${origin}/api/v1/home/recovery`, traceFile })
```

A failure bundle then also contains `live-topics.json`. For each watched topic it holds `rest`,
the server's REST answer read from the test process; `page`, the page's own `fetch` of the same
URL; and `trace`, the hub's last 100 lines for the topic and every `dropped` line, ordered by `seq`. The e2e servers
write that trace because the fixtures set `HSQ_LIVE_TRACE`: the shared test env writes
`.ai/qa/live-trace.ndjson` (the default `traceFile`), and a server from `fixtureServeEnv`
writes `live-trace.ndjson` in its `.server-home`. Each line is one of `attach`,
`snapshot-start`, `snapshot-sent` (with the publishes it released), `snapshot-failed`,
`snapshot-discarded`, `publish` (with the clients it reached and those that held it),
`detach` or `dropped` (how many lines a burst over the size limit lost), with the client number and a payload digest (`sha256`, `bytes`, a 200-character
`preview`). Compare them: a REST answer and a trace `publish` with the new value, while the page
shows the old one, point at the page; a `snapshot-sent` with an older digest after that
`publish` points at the hub. Watches reset for each test.

When a page stays on its loading state, read `network.json`. A `server` read that fails points at
the server. A `server` read that answers while the `page` read times out points at the browser. When
both answer but `unanswered` lists an old request, only that request got stuck: the server stall has
ended, or the browser lost the request. When both answer and `unanswered` is empty, no request is pending: the page did not ask, or it got its
answer and did not render it. Check `onLine` in `probe.json`, because React Query holds its requests
while the browser is offline.

Read `probe.json` first. `target.count: 0` is a render that never happened; `count: 1` with
`elementUnderCentre.coversTarget: true` is an overlay; `inViewport: false` is a scroll that
did not happen; a `visibility: hidden` or `opacity: 0` in `style` is a transition mid-flight.
`activeElement` is what a `focusWithKeyboard` failure is about. A bundle from a wait inside
the test is the only bundle for that test; the `onTestFailed` hook writes one only for a
plain `expect` failure.

A flake fix that arrives without a bundle or a local reproduction is a guess, and the review
rules (`CODE_REVIEW.md`) send it back.

## Reproducing one test locally

Run serially, the whole suite takes about 30 minutes of spec time: the per-spec durations in
`.github/cockpit-test-durations.json` add up to that. One test takes seconds.

```bash
npm run test:e2e -- <spec>.e2e.ts -t '<test name>'
# Multiple spec filters and Vitest options work too:
npm run test:e2e -- smoke.e2e.ts composer.e2e.ts --force-rebuild
# Boot the shared server with a feature flag set (repeatable):
npm run test:e2e -- smoke.e2e.ts --server-env=HSQ_PREVIEW=0
```

No ambient `HSQ_*` variable reaches an e2e cockpit (hearsay-tools/cezarion#1045), so a run from
an agent's shell, which inherits the live cockpit's `HSQ_PREVIEW=0` or `HSQ_AUTOMATIONS=0`,
boots what CI boots. The shared server takes flags only from `--server-env=HSQ_NAME=value`,
and a running server booted with a different set is replaced rather than reused. A spec that
boots its own server passes its flags in `fixtureServeEnv(root, { … })`.
The wrapper boots or reuses the environment, installs Chrome if needed, and exports
the browser's temporary-directory settings from `.ai/qa/test-env.json` (including
the socket-path workaround). `--force`, `--force-rebuild` and `--server-env` go only to bootstrap;
other arguments, including `--shard=N/M`, spec paths and quoted test-name patterns,
are passed intact to Vitest. A literal `--` ends wrapper option parsing.
With no arguments the full sequential suite still runs. A filtered run's
`TEST_E2E_STATUS=passed` verifies only that selection, not the full browser gate.

Local exit contract of `npm run test:e2e`:

| Exit     | Marker                    | Meaning                                                                                                           |
| -------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 0        | `TEST_E2E_STATUS=passed`  | every selected spec passed; a filtered run is not a full-suite pass                                                                                                 |
| 3        | `TEST_E2E_STATUS=skipped` | agent-browser could not be provisioned (no network / unsupported platform); prints a loud banner — **not** a pass |
| 0        | `TEST_E2E_STATUS=skipped` | same skip, explicitly permitted with `npm run test:e2e -- --allow-skip` |
| non-zero | `TEST_E2E_STATUS=failed`  | a spec failed, or the env could not boot                                                                          |

`npm run test:e2e:local` prints the same marker but exits nonzero on `skipped` as well as
`failed` (§ Full local suite in four lanes). Pull request CI passes `--allow-skip` to keep log collection successful, then pipes the `test:e2e` log through
`.github/scripts/require-e2e-passed.cjs` and fails on skipped or failed.

The server boots on a free port with `HSQ_DRY_RUN=1` (agent CLIs mocked — no login, no network) from the
`VITE_HSQ_E2E=1` build, never `packages/cezar/dist` or `packages/cezar/web/dist`, which stay the
production build. It reuses an already-healthy instance instead of double-booting and writes
`.ai/qa/test-env.json` so QA skills attach to the same instance.

That descriptor is runtime state: a pid, a port, timestamps and a status, rewritten by every
boot and stop. `squeal.config.json` declares it in `runtimeFiles`, so a restart does not
queue the browser specs again (hearsay-tools/cezarion#1977). The same rule names `.ai/qa/cez-home/config/.migrating` and
`.ai/qa/cez-home/config/install.json`: `HomeStore` reads them, the boot writes them, and a clean
`squeal ci export` checkout has neither (hearsay-tools/squawk#4768). Settings that can change a
result live in the tracked `.ai/scripts/test-env.inputs.json`: the server's default
`--server-env` set and the pinned agent-browser release. The bootstrap uses an agent-browser
on `PATH` only when it is that release. Otherwise it downloads the pinned release into
`~/.cache/agent-tools/agent-browser/<version>/`, and a release it cannot get leaves the
browser unavailable. The descriptor records the inputs' digest: a changed input
cold-boots the server, and `readTestEnv()` refuses an environment booted from other inputs.
Edit that file, never the descriptor, to change what the specs run against. Stop the server with
`.ai/scripts/test-env-down.sh`. When another process holds the test-env lease, the
timeout message names the holder's executable and interpreter script, with other arguments
omitted so no credentials reach the log. It reuses the diagnostic snapshot taken when the wait
began and starts no more command probes after the acquisition deadline.

The launcher waits up to 180 elapsed seconds for app health after starting the server.
Set `TEST_ENV_HEALTH_TIMEOUT_SECONDS` to a positive integer to override that budget
(for example, `TEST_ENV_HEALTH_TIMEOUT_SECONDS=5 npm run test:e2e -- smoke.e2e.ts`).
Unset or empty values use the default; malformed values fail before boot. Each HTTP
probe is bounded by the remaining budget. On timeout the launcher prints elapsed
seconds and the last 20 lines of `.ai/qa/test-env-app.log`, then stops the app.
This budget covers the health wait, excluding build and browser preparation.

The server stays up after the run so the next run can reuse it, but it does not stay up for
ever (hearsay-tools/cezarion#1448). A watcher process next to it stops it when the checkout or
the served clone is deleted, or after `TEST_ENV_IDLE_EXIT_MINUTES` (default 30) with no
test-env lease holder; `0` turns the idle exit off. A run killed with SIGKILL leaves dead
holder rows, which the watcher removes, so the idle period still runs out.
`TEST_ENV_WATCH_INTERVAL_SECONDS` (default 30, from 0.1 to 3600) sets how often it checks. Malformed values fail
before boot; unset or empty values use the defaults. The watcher reads them once, when the server
boots, so a run with different values does not reuse the running server: it boots a new one
under the new values. The watcher logs why it stopped a server to `.ai/qa/test-env-watch.log`.

## When browser specs run in CI

Pull request CI (`pull_request`), merge-group jobs, `main` pushes without queue
proof, and manual dispatches run all eight full cockpit browser E2E shards and require
`TEST_E2E_STATUS=passed`. Only merge groups keep the whole-shard rerun and flake reports. For local iteration on
specific specs, run `squeal run browser <spec paths> --wait 60000`. See
[Selected PR tests](../../../docs/sdlc/ci.md#selected-pr-tests).

## The project the shared env serves

The shared server never serves this checkout. Each cold boot serves a fresh isolated clone at
`.ai/qa/served/<checkout name>`, made by `.ai/scripts/e2e-served-repo.mjs` with the same
construction as a local lane: own objects and refs, current `HEAD`, plus this checkout's tracked
edits and untracked source files, except the [fixed project catalogs](#fixed-project-catalogs). The descriptor records it as `servedRoot`. The server's runs,
task worktrees and `.ai/squawk` state live there. Serving the checkout put them in the checkout's
own `.ai/squawk`, and in the main checkout that is the live cockpit's data dir: the cockpit refused
the second server (`A cockpit already serves …`), and a boot that got through would have written
test runs into it. A lane is already such a clone and serves itself. A reused server keeps
reading the clone live, as it read the checkout: each `test-env-up.sh` that reuses it first
syncs the clone to the checkout's current edits (`--sync`), and a moved `HEAD` cold-boots
with a fresh clone.

A spec that seeds state for the server to read — skills, workflows, `.ai/squawk/config.json`,
a registry root for the boot project — writes it under `servedRoot()` from `served-project.ts`,
never under a path derived from `import.meta.dirname`. The server never reads those paths.
State in the served project's data folder (`config.json`, saved workflows) goes under
`servedDataDir()`, which the descriptor names. Never derive that folder from `servedRoot()`
with `project-paths.ts`: it reads the clone's `.git`, which a clean `squeal ci export`
checkout lacks, so Squeal leaves the spec out of the shared results
(hearsay-tools/squawk#4768). Evidence and artifacts stay in this checkout's `.ai/qa`.

A spec that renders one component through Vite starts the page with
`spawnViteFixture({ name, html, tsx })` from `vite-fixture.ts`, opens
`viteFixturePath({ name })` and stops it with `stopViteFixture`. Give each
fixture a fixed `name` per spec (never `process.pid` or another per-run
value): a changing virtual path stops Squeal from recording results
(hearsay-tools/squawk#5100). The files stay in a temp folder; nothing is
written under `packages/web/`. `.github/scripts/e2e-squeal-export-patterns.test.cjs`
keeps those patterns out, and the merge-group `squeal-export` job names any
browser spec the export still leaves out.

A cold boot deletes the previous descriptor before it starts anything. If the boot then fails,
specs report that no env exists and point at `.ai/qa/test-env-app.log`. Before this change they
attached to the old env's dead `baseUrl` and repeated its browser notes.

Seeded NDJSON transcripts must go through `seedTranscript` from `seed-transcript.ts`; every nonblank line needs `seq` and `ts` (and `type`), and validation reports the line number and event type before writing.

## Fixed project catalogs

Fresh served clones, reused clones and local lanes use a recorded runner list in
`.mock-runner-skills.json` and workflows from `packages/web/e2e/fixtures/catalogs`.
Checkout skill files do not change the served list. Specs use `writeMockSkills`
from `runner-skills-fixture.ts` to set runner metadata, then re-read the list.
The mock CLIs never read `.ai/skills`. Spec-owned servers seed their own fixture
repositories before the first commit so task worktrees receive the same list.
Built-in workflows remain available.

The shared server pins `HOME` and `USERPROFILE` to `.ai/qa/server-home`;
`fixtureServeEnv` pins both to `.server-home` under its fixture root after caller
overrides. Cold boot starts empty; healthy shared-server reuse preserves that home.

## A plain dry-run reply parks on a "Next step" card

A dry-run task whose reply has no marker does not park with the composer alone. Squawk's no-wait
nudge (hearsay-tools/cezarion#1234) asks the mock again, and every native mock answers the nudge
with a "Next step" question card. `packages/cezar/scripts/mock-nudge.mjs` is the source of that
card. A spec that needs a task parked `waiting` with no question card sets
`HSQ_MOCK_NUDGE_REPLY=plain` on its fixture server: the mocks then answer the nudge in plain text,
and the run reaches the no-wait fallback. A spec that boots its own server passes
`fixtureServeEnv(root, { HSQ_MOCK_NUDGE_REPLY: 'plain' })`. On the shared
server, pass `--server-env=HSQ_MOCK_NUDGE_REPLY=plain`.

## Full local suite in four lanes

Run `npm run test:e2e:local` for the complete suite on a machine with roughly **8 GiB
of free RAM**. It builds the E2E cockpit once, then runs four duration-weighted Vitest
shards (`--shard=1/4` through `4/4`) at the same time. The existing `npm run test:e2e`
command remains the single-environment runner used by CI and focused local runs.

Each lane is a temporary checkout at the current `HEAD`, with independent Git administration
and owned objects, plus this checkout's tracked edits and untracked source files copied in. It gets a private `.ai/qa` directory, `HSQ_HOME`,
port, environment descriptor, and agent-browser namespace. Dependencies are installed inside each lane from the frozen lockfile, using the shared
pnpm store offline when available. The E2E build (`.ai/qa/build`) is linked to the source
checkout; the lane bootstrap checks its marker and cannot rebuild through that link. Do not edit source or rebuild the
shared assets while a four-lane run is active.

Remote projection reads only repository-local and enabled worktree configuration. Global
and system remote declarations are not copied. If an inherited declaration shares a local
remote's name, setup refuses it before construction because Git's effective URL lookup
would mix the scopes. Safe inherited URL rewrite rules still apply without copying their
configuration. A checkout that declares no remote at all (an isolated Squeal checkout) gets
CI's `origin`, `https://github.com/hearsay-tools/squawk.git` (`FALLBACK_ORIGIN` in
`.ai/scripts/e2e-lanes.mjs`), so its served repo is on the GitHub forge. A checkout that
declares remotes keeps them as they are, for example a GitLab origin. GitHub data is mocked under `HSQ_DRY_RUN`; nothing fetches through it. The
served clone from `.ai/scripts/e2e-served-repo.mjs` uses the same projection.

Specs that gate on the forge read it through `bootProjectForge` (`boot-project.ts`). It throws
when health and the boot project's registry row disagree, so a gap between them fails the spec
instead of silently dropping its GitHub assertions.

The command stops all four test servers and removes the temporary checkouts when it finishes.
Shard output, boot logs, descriptors, app logs, and failure bundles remain under
`.ai/qa/local-runs/<run-id>/`. A failed lane makes the command exit nonzero and print
`TEST_E2E_STATUS=failed`; an unavailable browser prints `TEST_E2E_STATUS=skipped`.
Both statuses exit nonzero for this final local gate.

## Checking a UI change by hand

To check a UI change by hand in a real browser, run `node .ai/scripts/qa-fixture.mjs up`
(hearsay-tools/cezarion#1406). It builds the `VITE_HSQ_E2E=1` cockpit into a temporary root
and serves it under `HSQ_DRY_RUN=1` on a new Git repository with its own `HSQ_HOME`. That
repository is a registered project, so project settings and project routes work from a task
worktree too; the clone the shared test env serves is not registered there. It prints
`QA_FIXTURE_BASE_URL`, `QA_FIXTURE_PROJECT_ID` and `QA_FIXTURE_PROJECT_URL`; drive that URL
with the agent-browser operations in `.ai/browsers/agent-browser.md`. Opt-ins use
`--server-env=HSQ_NAME=value`, as for `test-env-up.sh`. It takes no test-env lease, so a
Squeal browser run does not block it. One fixture runs per worktree, and `up` replaces it.
`node .ai/scripts/qa-fixture.mjs down` stops the server's process group and removes the
temporary root. A forgotten fixture stops on its own when its worktree, its `.ai/qa` or its
temporary root is deleted, and so does a server whose `up` was interrupted during boot.
Linux and macOS only.

For a check that needs seeded state, run `node .ai/scripts/qa-fixture.mjs up --seed=audit`.
It serves the state that `.ai/scripts/cockpit-audit-screenshots/capture.mjs` takes its
screenshots of, but keeps the server up until `down`. The projects are `acme-api` (served, so
`QA_FIXTURE_PROJECT_URL` opens it) and `acme-web`. They hold tasks with transcripts, a waiting
question, a review task with a diff and commits, a parent task with a worker, automations,
prompt templates and published HTML reports. The task ids are fixed: `RUN_IDS` in
`.ai/scripts/cockpit-audit-screenshots/manifest.mjs` names them, and `SHOTS` there lists a
route for each screen. `HOME` and the XDG directories are inside the temporary root, and mock
`claude` and `gh` binaries come first on `PATH`, so no personal skill or setting shows.

The shared test env is not a fixed address. A boot after a source edit, an input change or
an idle exit starts a new server on a new port. A script that drives it reads `baseUrl` from
`.ai/qa/test-env.json` again at the start of each run, and never keeps a port from an
earlier run.

**Screenshots in both themes.** The cockpit theme is the `cez-theme` key in `localStorage`
(`dark` by default). `agent-browser set media light` changes nothing unless that key is
`system`. Set the key and reload, as `.ai/browsers/agent-browser.md` says. In a spec, use
`clickAppearanceControl(browser, 'theme', 'light')` from `appearance-control.ts`. A capture
taken right after the class changes shows colours half-way through the transition, so wait
first. For one element, `settleVisual(browser, target, { theme: 'light' })` waits for the
`light` class and for running animations on the target, its descendants and its ancestors.
For the whole page, `waitForVisibleTransitions(browser)` (`visual-ready.ts`) waits for every
`CSSTransition` on a rendered element. It skips elements in a skipped `content-visibility:
auto` subtree, where Chromium keeps a transition running until the element is shown again.

**Seeded screenshots.** `node .ai/scripts/cockpit-audit-screenshots/capture.mjs` builds an
isolated cockpit, seeds fixed multi-project state (repos with commits, runs, waits,
automations, skills, workflows and HTML reports) and captures the fixed shot list in
`manifest.mjs`. Each shot there has one theme and one viewport, and most are dark: a light
or mobile capture exists only where the list names one. `--only <pattern>`, `--group`,
`--theme` and `--viewport` select from that list and create no other variant; `--help`
lists them. It exits after the capture. For the same state in a cockpit that stays up, run
`qa-fixture.mjs up --seed=audit` ([Checking a UI change by hand](#checking-a-ui-change-by-hand)).

## Selectors and DOM moves

A spec selector such as `[data-slot="projects-section"] > button` breaks when the button
moves out of its parent, and a grep for the button does not find it. Before you move an
element, grep `packages/web/e2e` for its old parent's slot with a child combinator, for
example `grep -rn 'data-slot="projects-section"\] >' packages/web/e2e`. In new specs, select
the element by its own `data-action` or `data-slot`, not by its position under a parent.

## Touch gestures and focus need a real browser

A session that `AgentBrowser` opens is a device that cannot hover and has no pointer:
`(hover: none)` matches and `(pointer: fine)` does not. The seam sets this with
`NO_HOVER_POINTER_ARGS` at launch, because headless Chrome 160 and later report a fine
hover mouse by default (hearsay-tools/squawk#5214). A spec that needs a hover pointer opens
its session with `HOVER_POINTER_ARGS`; Chrome keeps the last `--blink-settings`, so that flag
replaces the default.

Each CDP `Input.dispatchTouchEvent` round trip takes tens of milliseconds, so touch events
sent 16 ms apart arrive much further apart and a fast fling reads as a slow drag. CDP sets
the event's `timeStamp` from the `timestamp` it is sent with. A fling spec passes
`inputGapMs` to `browser.touchDrag`, which stamps each event that many ms after the one
before it, as `phone-sheet-swipe.e2e.ts` does. Gesture code reads `event.timeStamp`, not
`Date.now()`: code that reads `Date.now()` measures the CDP delay instead of the gesture, so
stamped events do not control its velocity. `use-swipe-to-close.ts`, `use-edge-swipe.ts` and
`use-swipe-to-archive.ts` read `event.timeStamp`.

Radix moves focus into a portal menu during React's commit, so React fires no `onFocus` for
it, and a phone focuses a tapped button late or never. jsdom shows neither. Code that must
see focus inside a portal uses native `document` listeners and `aria-controls` ownership
(`components/composer/composer-rest.ts`), and a browser spec, not a jsdom test, proves it.

## Forcing a race with a delayed route

To force a race that CI hits and your machine does not, delay the built route that the
spec races. The shared env and specs that boot their own Squawk (`squawkCli`) both run
`.ai/qa/build/cezar`, but the environment-variable delay below reaches only the shared
server. For a spec that boots its own server, use
[the file-read delay](#specs-that-boot-their-own-server). Use the shared env in this order,
from the repository root:

1. Boot once so the build exists:

   ```bash
   sh .ai/scripts/test-env-up.sh
   ```

2. Patch the handler in `.ai/qa/build/cezar/dist/server/server.js`, before it answers
   (make the handler `async` if needed):

   ```js
   if (process.env.HSQ_E2E_DELAY_MS) {
     await new Promise((r) => setTimeout(r, Number(process.env.HSQ_E2E_DELAY_MS)))
   }
   ```

3. Restart the shared server with the explicit variable, then run the focused test:

   ```bash
   sh .ai/scripts/test-env-up.sh --force --server-env=HSQ_E2E_DELAY_MS=1500
   npm run test:e2e -- <spec>.e2e.ts -t '<test name>' --server-env=HSQ_E2E_DELAY_MS=1500
   ```

   Pass the same `--server-env` on the test command and on every rerun. The test command
   boots the env with its own set: without the flag the set differs, so it replaces the
   delayed server with one that has no delay, and the test passes without the race.

   `--force` restarts the server and preserves the cached build when its source inputs
   have not changed. Do not use `--force-rebuild` here: it erases the patch. The first
   boot also builds when needed, which is why it must precede patching. Editing a loaded
   module does not change the running server. Setting the variable only on the test
   command does not change that server's environment; ambient `HSQ_*` variables are
   scrubbed at boot, so pass the value through `--server-env`.

4. Watch the test fail at the intended race, fix its wait, then rerun it against the
   delayed route. When finished, rebuild and restart without the variable:

   ```bash
   sh .ai/scripts/test-env-up.sh --force --force-rebuild
   ```

   This removes the patch and the explicit server variable. The build is ignored, so
   `git checkout` cannot restore it. Source edits that invalidate the build cache also
   remove the patch on the next boot; reapply it after rebuilding if needed.

For a chosen release moment instead of a fixed delay, use a file gate as in
hearsay-tools/cezarion#1255. Remove the gate file before boot, then replace the delay
snippet with this bounded wait in the handler:

```js
if (process.env.HSQ_E2E_GATE_FILE) {
  const { access } = await import('node:fs/promises')
  const deadline = Date.now() + 30_000
  while (true) {
    try { await access(process.env.HSQ_E2E_GATE_FILE); break } catch {}
    if (Date.now() >= deadline) throw new Error('E2E file gate timed out')
    await new Promise((r) => setTimeout(r, 25))
  }
}
```

Restart with `--force --server-env=HSQ_E2E_GATE_FILE=/tmp/cez-e2e-1276.ready`
(use a unique absolute path for your run), and pass the same `--server-env` on each
`npm run test:e2e` command, as step 3 says. Trigger the request, observe or capture the
loading state, then `touch /tmp/cez-e2e-1276.ready` from another shell to release the
response and mount the late UI piece. Choose a route other than health so bootstrap can
finish before release. Remove the file afterwards and use step 4's rebuild to drop the
patch. This variable is temporary instrumentation in the ignored build, not a Squawk setting.

### Specs that boot their own server

The recipes above reach only the shared server. A spec that boots its own Squawk with
`spawnFixtureServer` and `fixtureServeEnv(...)`, such as `composer-defaults.e2e.ts`, gives
that server no ambient `HSQ_*` variable: `fixtureServeEnv` removes them all and adds back
only the values the spec passes in its `extra` argument. `--server-env` sets only the shared
server's environment. So `process.env.HSQ_E2E_DELAY_MS` and `process.env.HSQ_E2E_GATE_FILE`
are unset in the fixture server, the patch never waits, and the test passes without
reproducing anything. Read the delay from a file instead. The same patch works for the
shared env and for fixture servers, and the spec stays unchanged.

The tab fixture's control listener (`createTabFixture(...).control`, served by
`packages/web/scripts/tab-fixture-server.mjs`) refuses a request body longer than 16,384 UTF-16 code units (JavaScript string `length`;
a character outside the Basic Multilingual Plane, such as an emoji, counts as two).
It answers `413` with `{"error":"control body over 16384 characters"}`, and `control` throws
an error that contains it.
Send large updates in batches, as `finishRuns` in `task-list-virtualization.e2e.ts` does.

1. Boot once so the build exists, as in step 1 above. Keep a copy of the built module, and
   print the absolute path of a directory for the delay file in this checkout's ignored
   `.ai/qa`:

   ```bash
   mkdir -p .ai/qa/<issue>
   cp .ai/qa/build/cezar/dist/server/server.js .ai/qa/<issue>/server.js.orig
   realpath .ai/qa/<issue>
   ```

2. Patch the handler in `.ai/qa/build/cezar/dist/server/server.js`, before it answers
   (make the handler `async` if needed). Write the delay file's absolute path into the
   patch: the server's working directory depends on how it was started, so a relative path
   can miss the file.

   ```js
   {
     const { readFile } = await import('node:fs/promises')
     const ms = Number(await readFile('/abs/path/.ai/qa/<issue>/delay-ms', 'utf8').catch(() => '0'))
     if (ms > 0) await new Promise((r) => setTimeout(r, ms))
   }
   ```

   The handler reads the file on every request. A missing file means no delay, and a new
   value applies to the next request without a restart. While the file exists, every server
   that runs this build gets the delay, Squeal's browser runs in this checkout included. For
   a file gate, put the gate file's absolute path in the gate snippet above, in place of
   `process.env.HSQ_E2E_GATE_FILE`.

3. Write a delay, then run the focused test:

   ```bash
   echo 100 > .ai/qa/<issue>/delay-ms
   npm run test:e2e -- <spec>.e2e.ts -t '<test name>'
   ```

   A fixture server loads the patched module when the spec boots it. The shared server
   loads it only after one restart, `sh .ai/scripts/test-env-up.sh --force`, with no
   `--server-env`.

4. Sweep the delay in small steps, because a race window can be narrow. In
   hearsay-tools/cezarion#1605, `/repo` delayed 75–125 ms failed about 1 run in 4, while
   0 ms and 150–3000 ms all passed, so a sweep in large steps missed the window. Step
   through the time between the two spec actions that the race falls between, for example
   25 ms at a time, and run each value several times before you move on.

5. When finished, restore the module and delete the delay file:

   ```bash
   cp .ai/qa/<issue>/server.js.orig .ai/qa/build/cezar/dist/server/server.js
   rm .ai/qa/<issue>/delay-ms
   ```

   If the shared server loaded the patch, restart it with
   `sh .ai/scripts/test-env-up.sh --force`. Instead of the copy,
   `sh .ai/scripts/test-env-up.sh --force --force-rebuild` also removes the patch, because
   it rebuilds.

## Observable completion and budgets (hearsay-tools/squawk#764)

`settleVisual(browser, target, { theme, width, idle })` waits for the intended appearance,
loaded fonts, non-zero target geometry, and completion of finite animations, then holds the
same target/descendant geometry and text across samples. Use it **before** overflow reads and
screenshots. Pair `idle: true` with the named route/target for ordinary completed navigation;
held loading fixtures must omit idle. Infinite loading spinners remain valid loading state.
For transition regressions, arm frame sampling before the trigger, observe the named loading
state and actual rendered frames before releasing the response, and keep sampling until the
ready/unavailable target settles. Final-state assertions alone cannot detect a transient jump.

`waitForSettledSample` composes the same visual readiness with the measured expression in
one browser task. Keep expected line heights, contrast, viewport coverage and focus-visible
results in assertions, not readiness matchers. For lazy transcript geometry, observe
`checkVisibility({ contentVisibilityAuto: true })` before any box read, scroll the target
into view, and reject the sample until native rendering is observable on a later frame.
See [the exhaustive hearsay-tools/squawk#795 audit](https://github.com/hearsay-tools/squawk/blob/37a06d142ce08d085db7da6bc7271eb237d6a3f5/packages/web/e2e/settle-wait-audit-795.md) for sites and red/green evidence.

HTTP `pollFor` probes receive an `AbortSignal`. Pass it through `fetch` and body reads (or use
`pollJson`); a cancelled probe must not leave a request running. `timeoutMs` bounds wall-clock
work, `requestTimeoutMs` bounds each probe, and `deadline` shares a test's remaining budget
between sequential polls. `tries` remains an additional cap for existing callers. The default
budgets remain 10 seconds for general polls, 15 for health, and 60 for status. Reserve part of
the enclosing test for browser actions, capture and cleanup; diagnostics consume a bounded
reserve inside the poll budget. Browser value polls also kill a CLI invocation within their
remaining monotonic deadline and reject late matching samples. Fixture teardown has a five
second grace and a five second kill acknowledgement bound, so hooks need at least that plus
browser close and filesystem cleanup (the suite's 60-second hook budget covers it).

The ratchet also scans packaged CLI E2E specs and helpers. It rejects elapsed-clock-only
`waitForFunction`/`waitForValue`/`waitForStable` calls, and permits reject-only observer deadlines.
Packaged fixtures' audited polling, shutdown simulation and process escalation timers carry
an adjacent `// e2e-wait: condition-poll|shutdown-grace|process-deadline — reason` annotation.
These annotations describe fixture mechanisms, never readiness; do not exempt an observation
sleep. HTTP request socket deadlines (`request.setTimeout`) are not unconditional sleeps.

## Screenshots capture the viewport (hearsay-tools/cezarion#1046)

`browser.screenshot(path)` captures the viewport. agent-browser's full-page capture resizes
the window to 1x1 and back, so the `md` breakpoint flips for a frame and any subtree that
switches on it can remount, losing an open dialog, popover, menu or focus
(hearsay-tools/cezarion#979). A cockpit page never needs it: `html, body` are
`overflow: hidden` and the shell is `h-dvh`, so the document is exactly the viewport.
`{ full: true }` exists for a page whose document really scrolls, and the seam refuses it
while an overlay is open. `{ viewport: true }` on older call sites is now redundant.

## Driving dnd-kit sortables (hearsay-tools/cezarion#1001)

A dnd-kit sortable measures, attaches and announces asynchronously, and agent-browser sends a
whole drag in a few milliseconds. The reorder of projects (hearsay-tools/cezarion#438) took
about 40 single-spec runs to stabilize against four races. The next sortable will meet the same
four; each has a fix already in the tree:

| Race | What happens | What handles it |
| --- | --- | --- |
| Drop targets measured only after the lift | dnd-kit's default `MeasuringStrategy.WhileDragging` measures droppables in an effect after the drag starts, so a quick pointer release or an early arrow key resolves to no target and the drop silently does nothing | Product side: the project switch passes `measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}` (`MEASURING` in [`sortable-projects.tsx`](../src/components/project-switch/sortable-projects.tsx)). Spec side: [`AgentBrowser.dragHeld`](agent-browser.ts) waits for the drop to resolve before releasing |
| The keyboard listener attaches late | `@dnd-kit/core` 6.3.1 `KeyboardSensor.attach` adds its keydown listener in a `setTimeout` after the lift. The row is marked lifted at once, so an arrow sent as soon as `data-dragging` appears is dropped | `liftWithSpace` in [`project-order.e2e.ts`](project-order.e2e.ts): press Space, then `waitForStable` on `data-dragging` with `holdMs: 150`. A held sample spans a poll interval, which the zero-delay timer has always run inside |
| The live region holds only the newest announcement | The `DndLiveRegion-*` element renders one string that each announcement replaces, so the "Picked up …" text can be gone before a poll reads it and a wait on it never matches | Wait for the lift on `data-dragging` (above), and wait for each move on its OWN announcement (below), never on an earlier one |
| Keys sent back to back lose moves | A second arrow lands before the sortable has processed the first move, and one step is lost | `pressAndHear` in [`project-order.e2e.ts`](project-order.e2e.ts): press one key, then wait until a `[id^="DndLiveRegion"]` element contains that key's announcement (`"<id> moved to position 3 of 4."`, `"<id> dropped at position 2 of 4."`) before the next |

For a pointer drag use `dragHeld(from, to, { lifted, over })` instead of `dragTo`: it presses,
moves ten pixels, waits for `lifted`, moves through the midpoint to the target, waits for `over`,
then releases (in a `finally`, so a timed-out wait never leaves the button down). In the project switch,
`lifted` is the mark's `data-dragging` attribute and `over` is the live region announcing the
target position, which proves the targets were measured. Take both points from one
`waitForValue` that also checks the rows are laid out, as `project-order.e2e.ts` does.

For a keyboard drag: focus the activator with `focusWithKeyboard`, `liftWithSpace`, one
`pressAndHear` per arrow, and a final `pressAndHear` for the drop key. Then read the order from
the DOM and from the server, not from the announcement. A sortable whose lift key is not Space,
or whose announcements differ, needs its own pair of helpers in the same shape. If a second spec
needs them, move them into a shared module rather than copying them.


## Browser-tab connection benchmark

`tab-coordination.e2e.ts` uses one agent-browser profile and real HTTP/1.1 tabs/windows.
Its private fixture boots production server modules and exposes test control on a
separate loopback listener. CDP observation stays inside `AgentBrowser.withCdp`.

CDP work on the session's own tab goes through `browser.withOwnPage`. Never pick "the first
page target": Chrome also starts a `chrome://newtab/` tab, and fronting or navigating it hides
the agent-browser tab. The next frame wait then hangs, and every later agent-browser command
times out behind it (hearsay-tools/squawk#5379). The helper picks the tab by its URL, turns
browser-wide auto-attach off and releases paused workers on exit, and fails when the tab is no
longer visible.

For an additional tab that a separate CDP connection will navigate, `browser.newTab()`
returns the target ID after the provider initializes it. The provider pauses new targets
until its daemon enables their domains and resumes them; raw `Target.createTarget` can
race that work and leave `Page.navigate` waiting on a paused target. The live-preview
spec uses the native tab operation, and `agent-browser-tabs.e2e.ts` holds a private
daemon's background drain to pin this ordering without a sleep.

Run the performance harness against a **production** build (omit `VITE_HSQ_E2E`):

```sh
npm run build
node --import tsx packages/web/scripts/benchmark-tabs.ts --output .ai/qa/tabs-after.json
```

The default matrix is overview/repeated task/distinct projects × 1/3/6/10 tabs ×
idle/20 events per second per run, with 5 s warmup and 20 s samples. `--build-root DIR`
uses an independently installed/built baseline checkout; the same fixture drives both
versions. `--windows` uses simultaneous native windows. `--quick` is a short harness
smoke, not performance evidence. Keep raw failed requests and actual visibility states.
See [the report](../../../docs/performance/browser-tab-coordination.md).


For a smaller full-duration visible-window supplement, use
`--windows --workload distinct --counts 1,10`. Unlike `--quick`, these selectors
retain the five-second warmup and 20-second sample. The measured report and raw
samples live in [`docs/performance/browser-tab-coordination.md`](../../../docs/performance/browser-tab-coordination.md).

### Runner skill fixtures

Skills come from the mock CLIs' recorded native list replies. Use `writeMockSkills` from
`runner-skills-fixture.ts` to replace their metadata through `.mock-runner-skills.json`.
The mocks never read `.ai/skills` files. Write the fixture before committing a temporary
repository when a task worktree needs it. In a shared server, save the returned restore
callback and call `refreshMockSkills` after writing and restoring a fixture; the server
caches runner/account lists. The fixed lane catalog supplies `lint-fix` and `spec-writer`
through this same hook.
