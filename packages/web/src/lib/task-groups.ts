import { deriveAttention, needsYou } from './attention'
import { hasBlockingOpenCard, openCardsOf } from '@open-mercato/cezar-api-client/contract/cards'
import { isUnread } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { isAutomationTask } from '@open-mercato/cezar-api-client/contract/runs'
import { isUsageLimitHold } from '@open-mercato/cezar-api-client/contract/waits'
import { normalizeSidebarLimits, type SidebarLimits } from '@open-mercato/cezar-api-client/contract/workspace'
import type { RunSummary } from '@open-mercato/cezar-api-client'

/**
 * How the task list is bucketed, sorted and collapsed — the pure half of the sidebar quick-list
 * and of the Tasks table. Each surface passes its own `ListView`; they do not share one.
 *
 * Pure on purpose: this is the behavior worth testing, and it is testable as a table because
 * nothing here touches React, the router or the clock. The component below it only paints.
 *
 * Behavior is ported from the legacy list (`web/app.js` → `sortedRuns` / `bucketOf` /
 * `renderRunList`), which was the parity bar for R1: same buckets, same order, same queue numbers.
 */

/** The Tasks table's Active/Archived. The sidebar asks a different question: `SidebarView`. */
export type ListView = 'active' | 'archived'

/** The sidebar's two tabs (hearsay-tools/cezarion#1332): unarchived tasks split by who started
 *  them. Archived history lives on the Tasks table, which keeps `ListView`. */
export type SidebarView = 'active' | 'automations'

export type BucketLabel = 'Needs you' | 'Working' | 'Finished' | 'Archived'

/** The section order every task list shares: the Tasks pages and the sidebar quick-list
 *  (hearsay-tools/squawk#4883, hearsay-tools/squawk#4911). Active work sits above finished work. `capBuckets` spends
 *  the row budget in this order. Also the exhaustive set — `groupRuns` emits a subset of these, in
 *  this order, unless the caller passes another order. */
export const BUCKET_ORDER: readonly BucketLabel[] = ['Needs you', 'Working', 'Finished', 'Archived']

/** The sidebar quick-list's order: the same as the Tasks pages. */
export const SIDEBAR_BUCKET_ORDER: readonly BucketLabel[] = BUCKET_ORDER

/**
 * Sort weight per status: needs-you first, then the pipeline in the order it will actually
 * happen — running now, resuming next, waiting for a slot — and finally the outcomes. Ties break
 * on recency. The top of the list therefore answers "what is happening, and what happens next?"
 * without reading a single row's detail.
 *
 * Grown from the legacy `STATUS_ORDER` (waiting/review/running/queued, everything else 9): the
 * terminal states are now ranked among themselves, and `scheduled` — a run waiting out a usage
 * limit — sits between running and queued, because it is work with an appointment rather than an
 * outcome (spec 2026-08-03-auto-resume-after-usage-limit).
 */
const STATUS_ORDER: Partial<Record<RunSummary['status'], number>> = {
  waiting: 0,
  review: 1,
  running: 2,
  queued: 4,
  done: 6,
  failed: 7,
  cancelled: 8,
}

/** Not a status of its own: `scheduled` is a usage-limit hold (`isUsageLimitHold`,
 *  hearsay-tools/cezarion#1236), the rule the status pill reads (`lib/attention.ts`). */
const SCHEDULED_WEIGHT = 3

/** Not a status either: an unread outcome (`isUnread`, done or failed) ranks above every read
 *  one, so the top of Finished is what the reader has not opened yet. It stays below all active
 *  work, and a pin still comes first. */
const UNREAD_WEIGHT = 5

export const statusWeight = (run: RunSummary): number =>
  isUsageLimitHold(run) ? SCHEDULED_WEIGHT : isUnread(run) ? UNREAD_WEIGHT : STATUS_ORDER[run.status] ?? 9

/**
 * Five priority tiers within the `Needs you` bucket (spec `.ai/specs/2026-12-06-supervisor-cards.md` §6):
 *  0: `needs-permission`
 *  1: `needs-you` or an open blocking card
 *  2: `needs-review`
 *  3: non-blocking `operator` card
 *  4: non-blocking `supervisor` card
 * Returns `null` when the run is not in `Needs you`.
 */
export function needsYouTier(run: RunSummary): number | null {
  if (!needsYou(run)) return null
  const { rung } = deriveAttention(run)
  if (rung === 'needs-permission') return 0
  if (rung === 'needs-you' || hasBlockingOpenCard(run)) return 1
  if (run.status === 'review' || rung === 'needs-review') return 2
  const cards = openCardsOf(run)
  if (cards.some((card) => card.authority === 'operator')) return 3
  return 4
}

/** One row of the quick-list: a single run. Historical variant runs are ordinary rows since the
 *  compare page was retired (hearsay-tools/cezarion#1760). */
export type QuickListRow = {
  kind: 'run'
  run: RunSummary
  /** 1-based position among queued runs, `null` unless the run is queued. */
  queuePosition: number | null
}

export interface QuickListBucket {
  label: BucketLabel
  rows: QuickListRow[]
}

/**
 * The label a run sits under.
 *
 * Archived collapses the whole list into one bucket regardless of status: in that view the
 * outcome is history, and "Needs you" over a run nobody will touch again would be a lie. It is
 * tested BEFORE the pin for the same reason: archiving retires the pin server-side
 * (`RunStore.setArchived`), so a pinned archived record is only reachable by hand-editing
 * `runs.json`, and even then history is what that view is showing.
 *
 * Pins change ordering within the status section, never the section itself (#811).
 * They retain their exemption from the sidebar row cap.
 */
export function bucketOf(run: RunSummary, view: ListView): BucketLabel {
  if (view === 'archived') return 'Archived'
  if (needsYou(run)) return 'Needs you'
  if (run.status === 'waiting') return 'Working'
  if (run.status === 'running' || run.status === 'queued') return 'Working'
  return 'Finished'
}

/**
 * What every surface calls a run — the R1-marked plug-in point, now wired (R2 Step 2.4).
 *
 * `titleSummary ?? title`, per the server's contract (`api/types.ts`), except (#623) for malformed
 * auto/legacy summaries whose sentence punctuation was persisted without following whitespace.
 * Those fall back to the honest raw title at display time; persisted state is never rewritten.
 * User and marker titles remain byte-for-byte authoritative.
 *
 * `??`, not `||`: the server never stores an empty summary (trimmed, 1–300 chars), so only
 * absence falls back — a falsy-but-present value would be a server bug worth seeing.
 *
 * Takes the three fields it reads rather than a whole `RunSummary`, for the same reason
 * `AttentionInput` does: the ⌘K palette's cross-project index (`RunIndexEntry`) is a slim row,
 * not a record, and it must name a task exactly as every other surface does. Widening the
 * parameter is what makes that a shared function instead of a second title rule.
 */
export type RunTitleInput = Pick<RunSummary, 'title' | 'titleSummary' | 'titleOrigin'>

export function runTitle(run: RunTitleInput): string {
  const summary = run.titleSummary
  if (summary === undefined) return run.title
  const protectedTitle = run.titleOrigin === 'user' || run.titleOrigin === 'marker'
  return !protectedTitle && /[.!?][A-Z]/.test(summary) ? run.title : summary
}

/**
 * The `NNN: ` reference prefix `postValidateTitle` writes onto every auto-named run
 * (`packages/cezar/src/runs/auto-name.ts`), split off the display title — issue #788, option C.
 *
 * RENDER-ONLY. The stored `title`/`titleSummary` keep the prefix: it is what makes a run findable
 * by number in search, in the Tasks table and in the page title. This only lets a surface that
 * ALREADY paints the number elsewhere — the sidebar row, whose leading chip is the reference —
 * stop spending five characters of a ~10-character title budget saying it twice.
 *
 * The shape is exactly what `postValidateTitle` produces (`^\d+: `) and nothing looser, so a title
 * that merely contains a colon (`"fix: the login bug"`) or a number in prose is left alone. The
 * caller decides whether the split is safe to use — see `refPrefixMatches`.
 */
export function splitRefPrefix(title: string): { ref: number | null; rest: string } {
  const match = /^(\d{1,9}): (.+)$/.exec(title)
  const digits = match?.[1]
  const rest = match?.[2]
  // Both groups are non-optional in the pattern, so this narrowing is only for the type system —
  // but it is the narrowing rather than a cast, so a future edit to the pattern is caught here
  // instead of producing an `undefined` that has been asserted to be a string.
  if (digits === undefined || rest === undefined) return { ref: null, rest: title }
  return { ref: Number(digits), rest }
}

/**
 * May the row drop the title's `NNN: ` prefix in favour of its reference chip?
 *
 * Only when the two numbers are the SAME number. A task opened on issue `#788` whose PR later
 * becomes `#790` shows `790` in its chip while its title still leads with `788: ` — two different
 * facts, and hiding one of them would be a lie rather than a saving. An unrelated leading number
 * (`"2026: the year in review"`) fails the same test, which is what keeps this from over-matching.
 */
export function refPrefixMatches(title: string, reference: number | undefined): boolean {
  return reference !== undefined && splitRefPrefix(title).ref === reference
}

/**
 * Queue positions: the `#2` a queued row shows instead of an age.
 *
 * Computed over the *active* queued runs by creation order, which is the order the engine will
 * actually start them in — never over the filtered/sorted view, or the number would change as
 * the sidebar re-sorted underneath it. Archived runs are excluded for the same reason: they are
 * not in the queue.
 */
const compareIso = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

export function queuePositions(runs: readonly RunSummary[]): Map<string, number> {
  const queued = runs
    .filter((run) => !run.archived && run.status === 'queued')
    .sort((a, b) => compareIso(a.createdAt, b.createdAt))
  return new Map(queued.map((run, index) => [run.id, index + 1]))
}

/**
 * Ordering between two runs in `view`: pins first (outside Archived), then status weight (an
 * unread outcome ranks above the read ones), then
 * appointment (`scheduled`), FIFO (`queued`) or recency (`createdAt` descending).
 *
 * ISO-8601 strings compare lexicographically because every timestamp Squawk writes is UTC
 * (`toISOString()` → trailing `Z`), the same reason `read-state.ts` compares them directly.
 */
export function compareRuns(a: RunSummary, b: RunSummary, view: ListView): number {
  // Pinned first (#935), ahead of every status weight — that IS what a pin asks for, and it
  // orders the flat Tasks table and rows within each bucket. Within each pin partition the
  // ordinary rules below apply unchanged.
  //
  // Ignored in the archived view, where `bucketOf` collapses everything into one bucket:
  // archiving unpins, so a pin there is a hand-edit, and history has no "what happens next".
  if (view !== 'archived') {
    const pin = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))
    if (pin !== 0) return pin
    const tierA = needsYouTier(a)
    const tierB = needsYouTier(b)
    if (tierA !== null || tierB !== null) {
      if (tierA === null) return 1
      if (tierB === null) return -1
      if (tierA !== tierB) return tierA - tierB
      return compareIso(b.createdAt, a.createdAt)
    }
  }
  const weight = statusWeight(a) - statusWeight(b)
  if (weight !== 0) return weight
  // Equal weights, and both are holds (nothing else earns the scheduled rank): the
  // appointment is the answer.
  if (isUsageLimitHold(a) && isUsageLimitHold(b)) {
    const order = compareIso(a.autoResumeAt, b.autoResumeAt)
    if (order !== 0) return order
  }
  if (a.status === 'queued' && b.status === 'queued') {
    return compareIso(a.createdAt, b.createdAt)
  }
  return compareIso(b.createdAt, a.createdAt)
}

/**
 * Runs in the view, ordered: status weight first, then whatever "next" means inside that rank.
 *
 * For most ranks that is recency — newest first, the historical rule. For the two ranks that are
 * genuinely a QUEUE it is the order they will actually happen in, because a list sorted by
 * "what happens next" that then shuffles its own waiting rows is only half the promise:
 *
 *  - `scheduled` — soonest appointment on top. A task resuming at 11:14 sits above one resuming
 *    at 11:40, whichever was created first.
 *  - `queued` — oldest first, which is FIFO and therefore exactly the `#1 in queue` position the
 *    row already prints beside itself. Newest-first rendered those positions backwards.
 */
export function sortRuns(runs: readonly RunSummary[], view: ListView): RunSummary[] {
  return runs
    .filter((run) => (view === 'archived' ? run.archived : !run.archived))
    .sort((a, b) => compareRuns(a, b, view))
}

/** Owned workers are not task-list rows — they live on the parent’s Session activity card (#312).
 *  The argument is role-only so a full `RunSummary` and a slim index row both type-check. */
export function isOwnedWorker(run: { delegation?: { role?: string } | null | undefined }): boolean {
  return run.delegation?.role === 'worker'
}

/**
 * Which sidebar row to paint as current. A `/tasks/:workerId` URL still opens the worker, but
 * the list has no worker row, so the parent lights instead. Missing parent → still the parent id
 * (the row simply will not highlight).
 */
export function sidebarActiveRunId(
  currentRunId: string | null | undefined,
  runs: readonly { id: string; delegation?: { role?: string; parentRunId?: string } | null | undefined }[],
): string | null {
  if (currentRunId == null) return null
  const current = runs.find((run) => run.id === currentRunId)
  if (!current || !isOwnedWorker(current)) return currentRunId
  return current.delegation?.parentRunId ?? currentRunId
}

/**
 * The whole list, ready to render: filtered to the view, sorted and bucketed.
 *
 * Empty buckets are omitted rather than rendered headerless-and-empty; a fully empty result is the
 * component's cue for the empty state.
 */
export function groupRuns(
  runs: readonly RunSummary[],
  view: ListView,
  /** Queue numbers from the FULL queue. A Tasks page that filters before grouping passes the
   *  positions of its unfiltered list, so a search or an origin filter never renumbers the queue
   *  (hearsay-tools/cezarion#1616). The sidebar groups the whole list and takes the default. */
  positions: ReadonlyMap<string, number> = queuePositions(runs),
  /** The section order; the sidebar passes `SIDEBAR_BUCKET_ORDER`. */
  order: readonly BucketLabel[] = BUCKET_ORDER,
): QuickListBucket[] {
  const sorted = sortRuns(runs, view).filter((run) => !isOwnedWorker(run))
  const byBucket = new Map<BucketLabel, QuickListRow[]>()
  const push = (label: BucketLabel, row: QuickListRow) => {
    const rows = byBucket.get(label)
    if (rows) rows.push(row)
    else byBucket.set(label, [row])
  }

  for (const run of sorted) {
    push(bucketOf(run, view), { kind: 'run', run, queuePosition: positions.get(run.id) ?? null })
  }

  return order.filter((label) => byBucket.has(label)).map((label) => ({
    label,
    rows: byBucket.get(label) as QuickListRow[],
  }))
}

/**
 * Apply the overall and per-section row budgets in bucket order. Missing preferences keep
 * ten rows overall with unlimited sections; null disables only its corresponding constraint.
 * Buckets emptied by the cap are dropped, like `groupRuns` drops empty ones.
 *
 * Pinned rows are EXEMPT, including attentive pins in Needs you.
 * They spend none of the budget the other rows share (#935). A pin is an
 * explicit request for that row to be on screen, so trimming one is the one thing this cap must
 * not do — and the alternative, letting pins eat the ten rows, would let three pins hide every
 * task that needs you. The pathological case (thirty pins in one project) is one the user built
 * themselves, one click at a time, and can undo the same way.
 */
export function capBuckets(buckets: readonly QuickListBucket[], limits: SidebarLimits | number = {}): QuickListBucket[] {
  const preferences: SidebarLimits = typeof limits === 'number' ? { overall: limits } : normalizeSidebarLimits(limits)
  const sectionKeys = { 'Needs you': 'needsYou', Finished: 'finished', Working: 'working' } as const
  const capped: QuickListBucket[] = []
  let remaining = preferences.overall === undefined ? 10 : preferences.overall ?? Infinity
  for (const bucket of buckets) {
    let sectionRemaining = bucket.label === 'Archived' ? Infinity : preferences[sectionKeys[bucket.label]] ?? Infinity
    const rows = bucket.rows.filter((row) => {
      const pinned = row.run.pinned
      // Archived records cannot use stale pin flags to escape the history cap.
      if (bucket.label !== 'Archived' && pinned) return true
      if (remaining <= 0 || sectionRemaining <= 0) return false
      remaining -= 1
      sectionRemaining -= 1
      return true
    })
    if (rows.length) capped.push({ label: bucket.label, rows })
  }
  return capped
}

/**
 * How many archived root runs the project's run list carries (#864): the server's `ARCHIVED_WINDOW`
 * (`packages/cezar/src/runs/store.ts`), which `GET /run-summaries?archived=recent` applies. A list
 * holding this many may have older archived runs past it, which page in from
 * `GET /run-summaries/archived`.
 */
export const ARCHIVED_WINDOW = 200

/**
 * The run list with older archived pages laid under it, one row per run. The list's own row wins
 * a duplicate: it is the one the stream patches, so a run unarchived since its page was fetched
 * reads as unarchived and leaves the Archived view.
 */
export function withArchivedPages(runs: readonly RunSummary[], pages: readonly RunSummary[]): RunSummary[] {
  if (pages.length === 0) return [...runs]
  const listed = new Set(runs.map((run) => run.id))
  const added = new Set<string>()
  const older = pages.filter((run) => {
    if (listed.has(run.id) || added.has(run.id)) return false
    added.add(run.id)
    return true
  })
  return [...runs, ...older]
}

/** The tab counts. `waiting` drives the Active tab's attention dot — the one thing that makes an
 *  un-selected tab worth looking at. */
export function listCounts(runs: readonly RunSummary[]): {
  active: number
  archived: number
  waiting: number
} {
  let active = 0
  let archived = 0
  let waiting = 0
  for (const run of runs) {
    if (isOwnedWorker(run)) continue
    if (run.archived) {
      archived += 1
      continue
    }
    active += 1
    if (needsYou(run)) waiting += 1
  }
  return { active, archived, waiting }
}

/** The unarchived runs a sidebar tab lists: Automations holds the tasks an automation launched
 *  (`isAutomationTask`, the recorded origin), Active every other one. While automations are off
 *  (`automationsAvailable`) there is no Automations tab, and Active lists every unarchived run
 *  (hearsay-tools/squawk#1401). The result goes through `groupRuns(…, 'active')`, which drops
 *  owned workers and keeps the status sections. */
export function sidebarRuns(runs: readonly RunSummary[], view: SidebarView, automations: boolean): RunSummary[] {
  return runs.filter((run) => !run.archived && (!automations || isAutomationTask(run) === (view === 'automations')))
}

/** The sidebar's status sections, the ones a row budget can cut. */
export type SidebarSection = Exclude<BucketLabel, 'Archived'>

const SECTION_SLUGS: Record<SidebarSection, string> = { 'Needs you': 'needs-you', Finished: 'finished', Working: 'working' }

export const SIDEBAR_SECTIONS = Object.keys(SECTION_SLUGS) as SidebarSection[]

/** The Tasks page query parameter that opens one section with the others folded. */
export const SECTION_PARAM = 'section'

/**
 * Where a cut sidebar section's "3 of 24" goes: the Tasks page, filtered to the tab's origin so it
 * lists the same 24 tasks, with only that section unfolded. While automations are off the Active
 * tab lists every origin, so the link names none.
 */
export function sectionTasksPath(section: SidebarSection, view: SidebarView, automations: boolean): string {
  const slug = `${SECTION_PARAM}=${SECTION_SLUGS[section]}`
  if (!automations) return `/?${slug}`
  return `/?origin=${view === 'automations' ? 'automations' : 'direct'}&${slug}`
}

export function parseSectionParam(value: string | null): SidebarSection | null {
  return SIDEBAR_SECTIONS.find((section) => SECTION_SLUGS[section] === value) ?? null
}

/** The sidebar tab counts, and each tab's own "needs you" count for its attention dot. While
 *  automations are off, Active counts every run, as it lists them (`sidebarRuns`). */
export function sidebarCounts(runs: readonly RunSummary[], automations: boolean): {
  active: number
  automations: number
  activeWaiting: number
  automationsWaiting: number
} {
  const counts = { active: 0, automations: 0, activeWaiting: 0, automationsWaiting: 0 }
  for (const run of runs) {
    if (isOwnedWorker(run) || run.archived) continue
    const waiting = needsYou(run) ? 1 : 0
    if (automations && isAutomationTask(run)) {
      counts.automations += 1
      counts.automationsWaiting += waiting
    } else {
      counts.active += 1
      counts.activeWaiting += waiting
    }
  }
  return counts
}
