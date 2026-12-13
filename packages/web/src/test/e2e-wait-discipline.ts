import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { type BaselineEntry as Entry, waitBaseline } from './wait-baseline'

/**
 * A source scan of the cockpit e2e specs for the ways a spec fakes a state or samples instead of
 * waiting (#409, #416). It is a heuristic over lines and call spans, not a parser: the specs are
 * regular enough that a rule fits in a regex, and a false positive costs one wait or one fixture
 * record — the thing the rule asks for anyway.
 *
 * `e2e-wait-discipline.test.ts` runs it against every spec and compares the tally with a
 * checked-in baseline that can only shrink, so today's sites stay where they are and no new
 * one lands without a wait.
 */

export type Rule =
  | 'one-shot-read'
  | 'one-shot-input'
  | 'stale-element-handle'
  | 'hover-in-wait'
  | 'mutating-predicate'
  | 'sleep'
  | 'clock-only-wait'
  | 'product-dom-write'
  | 'positional-row-index'
  | 'focus-after-bare-escape'
  | 'url-only-wait'

export interface Site {
  file: string
  rule: Rule
  /** The line the site is keyed by, trimmed — a selector moves with it, a line number does not. */
  site: string
  line: number
}

export type BaselineEntry = Entry<Rule>

export const e2eDir = resolve(import.meta.dirname, '../../e2e')
export const baselinePath = resolve(import.meta.dirname, 'e2e-wait-discipline.baseline.json')

/** The seam defines the waits, and `get-json.ts` retries are a fetch backoff, not a browser
 *  sleep; `poll.ts` is where every spec-side HTTP poll sleeps (#416); fixture-server.ts
 *  bounds process shutdown, and the config drives nothing. Everything else under `e2e/`
 *  drives the browser. */
const excluded = new Set(['agent-browser.ts', 'get-json.ts', 'fixture-server.ts', 'poll.ts', 'vitest.config.ts'])

/** An action: a seam interaction, or a contrast helper that performs one. */
const action =
  /(?:\b\w+\.(?:click|hover|fill|press|goto|setViewport|moveTo|dragTo|tapAt|touchDrag|wheel)\(|\b(?:applyContrastQaVariant|dismissWithEscape|focusWithKeyboard|hoverVisiblePoint)\()/
/** A one-shot read asserted on directly. */
const read = /\bexpect\(\(?\s*\w+\.(?:evaluate|count|isVisible|text|url)\(/
/** Anything that blocks on a page condition between an action and a read. */
const wait = /\b(?:waitFor\w*|settle\w*)\s*\(/
const sleep = /\bsetTimeout\s*\(/

/** An Escape pressed through the seam directly, not through `dismissWithEscape`. */
const bareEscape = /\b\w+\.press\(\s*['"`]Escape['"`]\s*\)/
/** Something that moves or settles focus on its own: a pointer action, a navigation or the
 *  dismissal helper. A wait that names where focus is settles it too; those are matched as
 *  call spans in `scanSource`. */
const settlesFocus = /\b\w+\.(?:click|fill|tapAt|goto)\(|\bdismissWithEscape\(/
/** A read of where focus is. */
const focusState = /activeElement|:focus\b|:focus-visible/
/** Something whose outcome depends on where focus is right now. */
const focusDependent = new RegExp(`\\b\\w+\\.press\\(\\s*['"\`](?:Tab|Shift\\+Tab|Enter|Space| )['"\`]\\s*\\)|\\bfocusWithKeyboard\\(|${focusState.source}`)
/** How far past a bare Escape the focus rule looks. */
const ESCAPE_WINDOW = 12

export function scanSource(file: string, source: string): Site[] {
  const lines = source.split('\n')
  const lineOf = makeLineIndex(source)
  const inPageCalls = callSpans(source, inPage)
  const waitCalls = inPageCalls.filter(call => call.name !== 'evaluate')
  const sites: Site[] = []
  const at = (rule: Rule, index: number): Site => ({ rule, file, line: index + 1, site: lines[index]?.trim() ?? '' })

  // Rule 1 — a one-shot read within two lines after an action, with no wait between them.
  for (const j of oneShotReadIndices(lines)) sites.push(at('one-shot-read', j))
  for (const index of oneShotInputIndices(source, lineOf)) sites.push(at('one-shot-input', index))
  for (const index of staleElementIndices(source, lineOf)) sites.push(at('stale-element-handle', index))
  // Rules 2 and 3 — what a wait's argument contains.
  for (const site of waitPredicateSites(waitCalls, lineOf)) sites.push(at(site.rule, site.line))
  for (const index of urlOnlyWaitIndices(source, lineOf)) sites.push(at('url-only-wait', index))
  // Rule 4 — a sleep.
  for (const site of sleepSites(source, file, lines, lineOf)) sites.push(at(site.rule, site.line))
  // Rule 7 — a keyboard step, or a read of where focus is, after an Escape nobody waited out.
  for (const site of focusAfterBareEscapeSites(waitCalls, lines, lineOf)) sites.push(at(site.rule, site.line))
  // Rules 5 and 6 — what a spec does to the page it is measuring. Both only look inside in-page
  // code, so a node-side `rows[0]` on an array `evaluate` RETURNED is untouched: reading a result
  // by index is not addressing a row by index.
  for (const call of inPageCalls) {
    for (const site of productDomSites(call, source, lineOf)) sites.push(at(site.rule, site.line))
  }

  return sites.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule))
}

/** Rule 1 — indices of a one-shot read within two lines after an action, with no wait between
 *  them, sorted. */
function oneShotReadIndices(lines: string[]): number[] {
  const flaggedReads = new Set<number>()
  lines.forEach((line, i) => {
    if (!action.test(line)) return
    for (let j = i + 1; j <= i + 2 && j < lines.length; j += 1) {
      const candidate = lines[j] ?? ''
      if (wait.test(candidate)) break
      if (read.test(candidate)) flaggedReads.add(j)
    }
  })
  return [...flaggedReads].sort((a, b) => a - b)
}

/** An input followed by a wait on transient input state must be retried with that condition:
 * a render can replace the input or restore its value. Submission and navigation effects are
 * excluded: retrying those actions can submit twice. A surrounding
 * retry call already repeats the action, so its inputs are accepted. */
function oneShotInputIndices(source: string, lineOf: LineLookup): number[] {
  const waits = callSpans(source, /\b(waitFor\w*|poll\w*|retry\w*)\(/g)
  const found = new Set<number>()
  for (const input of callSpans(source, /\b\w+\.(click|press|fill)\(/g)) {
    const end = input.textStart + input.text.length
    if (waits.some(call => call.start < input.start && call.textStart + call.text.length > end)) continue
    const candidate = firstSpanAfter(waits, end)
    const next = candidate && lineOf(candidate.start) - lineOf(end) <= 3 ? candidate : undefined
    if (!next || !/activeElement|\.(?:value|checked|selected|selectionStart)\b/.test(next.text)) continue
    // A click that clears a field may submit it. Enter/Space may submit too. Only repeat a
    // click when its wait names focus or selection state, never just a resulting value.
    if (input.name === 'click' && !/activeElement|\.(?:checked|selected|selectionStart)\b/.test(next.text)) continue
    if (input.name === 'press' && /['"`](?:(?:Control|Ctrl|Meta|Shift)\+)*(?:Enter|Space| )['"`]/.test(input.text)) continue
    // Another input or navigation starts a separate interaction.
    const between = source.slice(end + 1, next.start)
    if (/\b\w+\.(?:click|press|fill|goto)\(/.test(between)) continue
    found.add(lineOf(input.start))
  }
  return [...found]
}

/** First span in `spans` (sorted by `start`) whose `start` is strictly greater than `offset`. */
function firstSpanAfter(spans: CallSpan[], offset: number): CallSpan | undefined {
  let lo = 0
  let hi = spans.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if ((spans[mid]?.start ?? 0) <= offset) lo = mid + 1
    else hi = mid
  }
  return spans[lo]
}

/** A DOM node kept on window or another holder survives a query, not a render. Read it again
 * from the page after scrolling, refresh or navigation. Reassignment to a fresh query resets
 * the handle's lifetime. This is a source heuristic like the other in-page rules. */
function staleElementIndices(source: string, lineOf: LineLookup): number[] {
  const held = new Map<string, { changed: boolean }>()
  const found = new Set<number>()
  for (const call of callSpans(source, /\b(evaluate|waitForFunction|waitForValue|waitForStable|waitForSettledSample|reload|refresh|goto|wheel)\(/g)) {
    if (['reload', 'refresh', 'goto', 'wheel'].includes(call.name)) {
      for (const state of held.values()) state.changed = true
      continue
    }
    if (held.size === 0 && !call.text.includes('=')) continue
    const rootedPatterns = call.text.includes('querySelector')
      ? [...rootedNames(call.text, new Set())].map(name => new RegExp(`\\b${name}\\b`))
      : []
    const events = /([A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*)\s*=(?![=>])\s*([^;\n]+)|\b(?:scrollTop|scrollLeft)\s*(?:[-+]?=)|\.(?:scrollIntoView|scrollTo|scrollBy|reload|refresh)\s*\(|\b[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*/g
    for (const match of call.text.matchAll(events)) {
      if (match[1]) {
        if (/\.(?:scrollTop|scrollLeft)$/.test(match[1])) {
          for (const state of held.values()) state.changed = true
          continue
        }
        const rhs = match[2] ?? ''
        if (/querySelector|getElementById/.test(rhs) || rootedPatterns.some(pattern => pattern.test(rhs))) held.set(match[1], { changed: false })
        else held.delete(match[1])
        continue
      }
      if (/scroll|reload|refresh/.test(match[0])) {
        for (const state of held.values()) state.changed = true
      } else if (held.get(match[0])?.changed) {
        found.add(lineOf(call.textStart + match.index))
      }
    }
  }
  return [...found]
}

/** A read of the address bar. */
const urlRead = /\blocation\s*\.\s*(?:pathname|href|search|hash)\b/
/** A read of what the page renders. */
const pageRead = /document\.|querySelector|dataset\./

/** A wait on the URL alone is no route-ready signal: `BrowserRouter` commits a navigation inside
 *  a React transition, after the URL has changed, so the old route can still render under the new
 *  URL (hearsay-tools/squawk#5271). `pathShown` in `e2e/route-shown.ts` reads the URL and the
 *  committed route in one snapshot. Typed calls (`waitForValue<string>(`) count too. */
function urlOnlyWaitIndices(source: string, lineOf: LineLookup): number[] {
  // A wait often takes its expression from a string constant (`const locationJs = \`…\``).
  const aliases = new Map<string, string>()
  for (const match of source.matchAll(/\b(?:const|let)\s+([\w$]+)\s*=\s*(`[^`]*`|'[^'\n]*'|"[^"\n]*")/g)) {
    aliases.set(match[1] as string, firstArgumentCode(match[2] as string))
  }
  return callSpans(source, /\b(waitForFunction|waitForValue|waitForStable|waitForSettledSample)(?:<[^()]*?>)?\(/g)
    // `waitForSettledSample(browser, expression, …)` takes the browser first.
    .map(call => ({ call, expression: call.name === 'waitForSettledSample' ? firstArgumentCode(call.text.slice(firstArgument(call.text).end + 1)) : firstArgumentCode(call.text) }))
    .map(({ call, expression }) => ({ call, expression: aliases.get(expression.trim()) ?? expression }))
    .filter(({ expression }) => urlRead.test(expression) && !pageRead.test(expression))
    .map(({ call }) => lineOf(call.start))
}

/** The browser expression a wait evaluates: its first argument, without comments, so a failure
 *  message or a comment that names `document.querySelector` does not count as a page read. */
function firstArgumentCode(text: string): string {
  return firstArgument(text).code
}

/** The first argument's code without comments, and the offset of the comma that ends it. */
function firstArgument(text: string): { code: string; end: number } {
  let depth = 0
  let quote: string | null = null
  let code = ''
  let i = 0
  for (; i < text.length; i += 1) {
    const ch = text[i] ?? ''
    // Template text holds the in-page code, so comments are dropped there as well as outside.
    if (quote !== "'" && quote !== '"' && ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      i = commentEnd(text, i)
      continue
    }
    if (quote === null && ch === ',' && depth === 0) break
    const escaped = quote !== null && ch === '\\'
    code += escaped ? ch + (text[i + 1] ?? '') : ch
    if (escaped) i += 1
    else [quote, depth] = stepArgument(ch, quote, depth)
  }
  return { code, end: i }
}

/** What one unescaped character does to the argument scan: it opens or closes a quote, or, outside
 *  quotes, steps the bracket depth. */
function stepArgument(ch: string, quote: string | null, depth: number): [string | null, number] {
  if (quote !== null) return [ch === quote ? null : quote, depth]
  if (ch === "'" || ch === '"' || ch === '`') return [ch, depth]
  if ('([{'.includes(ch)) return [null, depth + 1]
  if (')]}'.includes(ch)) return [null, depth - 1]
  return [null, depth]
}

/** Rules 2 and 3 — what a wait's argument contains. */
function waitPredicateSites(waitCalls: CallSpan[], lineOf: LineLookup): { rule: Rule; line: number }[] {
  const found: { rule: Rule; line: number }[] = []
  for (const call of waitCalls) {
    const line = lineOf(call.start)
    const hasClock = /(?:performance|Date)\.now\s*\(|\bnew\s+Date\s*\(\s*\)\s*\.\s*getTime\s*\(/.test(call.text)
    const hasState = /document\.|querySelector|activeElement|__cezIdle|__geometry|dataset\./.test(call.text)
    if (hasClock && !hasState) found.push({ rule: 'clock-only-wait', line })
    if (call.text.includes(':hover')) found.push({ rule: 'hover-in-wait', line })
    if (call.name === 'waitForFunction' && call.text.includes('scrollIntoView')) found.push({ rule: 'mutating-predicate', line })
  }
  return found
}

/** Rule 4 — a sleep. No exemption: a spec that must poll the server calls `e2e/poll.ts`,
 *  which is excluded from this scan and is the only place a spec-side poll sleeps (#416).
 *  The name-based exemption this replaces trusted any looping `waitFor…`/`poll…` function,
 *  so a helper could sleep for any reason at all under a good name. */
function sleepSites(source: string, file: string, lines: string[], lineOf: LineLookup): { rule: Rule; line: number }[] {
  const found: { rule: Rule; line: number }[] = []
  for (const call of callSpans(source, new RegExp(sleep.source, 'g'))) {
    const i = lineOf(call.start)
    if (lines[i]?.trim().startsWith('//')) continue
    // Node request/socket deadlines are methods, not global timer aliases.
    if (/\b(?:request|socket)\s*\.\s*$/.test(source.slice(0, call.start))) continue
    // Classify this callback, never its whole line: a separate timer on the same line
    // may resolve success after a blind delay even when this one only rejects failure.
    const deadline = /\breject\s*\(/.test(call.text) && !/\bresolve\s*\(/.test(call.text)
    const policy = lines[i - 1]?.trim() ?? ''
    // Packaged fixtures model shutdown and condition backoff on their own event loop.
    // Named, reviewed mechanisms only; a new bare delay still fails the guard.
    const fixturePolicy = file.startsWith('packages/cezar/test/e2e/') && /^\/\/ e2e-wait: (condition-poll|shutdown-grace|process-deadline) — .+/.test(policy)
    if (!deadline && !fixturePolicy) found.push({ rule: 'sleep', line: i })
  }
  return found
}

/** Rule 7 — a keyboard step, or a read of where focus is, after an Escape nobody waited out.
 *  A Radix overlay closed with Escape hands focus back to its trigger one task AFTER its
 *  content unmounts, so a wait for the content to be gone settles inside that gap and the
 *  next Tab starts from wherever the refocus put it (#410). `dismissWithEscape` waits for the
 *  returned focus; a plain `press('Escape')` does not, so anything that depends on focus
 *  before something else moves it deterministically is flagged. The window ends at the next
 *  pointer action or navigation (a click sets focus itself), at a wait that names
 *  `activeElement` (that IS the settled wait), or after a few lines — a dismissal in one helper
 *  and a Tab in another test is beyond a line scan, which is what the helper is for.
 *  Waits are matched as spans, not lines: a predicate usually sits on the line after
 *  `waitForFunction(`, and a wait's own mention of `activeElement` is the settled wait, never
 *  a one-shot read of it. */
function focusAfterBareEscapeSites(waitCalls: CallSpan[], lines: string[], lineOf: LineLookup): { rule: Rule; line: number }[] {
  const found: { rule: Rule; line: number }[] = []
  const waitLines = new Map<number, 'settles' | 'other'>()
  for (const call of waitCalls) {
    const kind = focusState.test(call.text) ? 'settles' : 'other'
    for (let l = lineOf(call.start); l <= lineOf(call.textStart + call.text.length); l += 1) waitLines.set(l, kind)
  }
  lines.forEach((line, i) => {
    if (!bareEscape.test(line)) return
    for (let j = i + 1; j <= i + ESCAPE_WINDOW && j < lines.length; j += 1) {
      const inWait = waitLines.get(j)
      if (inWait === 'settles') break
      if (inWait === 'other') continue
      const candidate = lines[j] ?? ''
      if (settlesFocus.test(candidate)) break
      if (focusDependent.test(candidate)) {
        found.push({ rule: 'focus-after-bare-escape', line: j })
        break
      }
    }
  })
  return found
}

/** The calls whose argument is code that runs IN the page. */
const inPage = /\b(evaluate|waitForFunction|waitForValue|waitForStable|waitForSettledSample)\(/g

/** A mutation of a DOM node. `classList`/`dataset` are here because theme and density are set
 *  that way, and the receiver is what tells those apart from a write into a rendered row. */
const writeOp =
  /\.(?:textContent|innerHTML|innerText)\s*=(?!=)|\.dataset\.[\w$]+\s*=(?!=)|\.(?:setAttribute|removeAttribute|replaceChildren|appendChild|append|prepend|insertBefore|replaceWith|remove)\s*\(|\.classList\.(?:add|remove|toggle)\s*\(/
/** A node the SPEC made, not React: writing to it is the point of a probe. */
const specOwned = /\b(?:const|let|var)\s+([\w$]+)\s*=\s*[^\n]*?(?:document\.createElement\(|\.cloneNode\()/g
/** The names a binding introduces — `const [adds, dels] = …` introduces both. */
const boundNames = /\b(?:const|let|var)\s+(\[[^\]]*\]|\{[^}]*\}|[\w$]+)\s*=/
/** A positional read of a live node list. */
const positional = /(?:querySelectorAll\([^\n]*?\)\s*\]?|\b[\w$]+)\s*\[\s*\d+\s*\]/g

/** The identifier a trailing expression starts from — `links` in `links[0].firstChild`, and
 *  `clone` in `clone.querySelector('…')?`. Optional chaining is part of the expression, so the
 *  trailing `?` of a `?.remove()` must not be what decides a receiver's provenance. */
const receiverHead = /([A-Za-z_$][\w$]*)(?:\s*\??\.\s*[\w$]+|\s*\[[^\]]*\]|\s*\([^()]*\))*\??$/

/**
 * A spec that writes into a node React rendered, or addresses a rendered row by its position.
 *
 * Both were how the cockpit specs used to reach a state the fixture did not have: rewrite the
 * title, the workflow cell and the status pill, then measure. `use-now.ts` re-renders those rows
 * every 30 s, so the write is racing a re-render that restores the real value under the
 * measurement, and the row being measured is not the row the product produced. Build the state
 * from fixture data instead; where the product genuinely cannot reach it, the seam belongs in
 * the product.
 *
 * Provenance, not names, decides what is exempt. A receiver rooted in `querySelector` — directly,
 * or through a variable bound to one earlier in the same in-page expression — is a rendered node.
 * A variable bound to `document.createElement` or `.cloneNode` is the spec's own and is masked,
 * whatever it is called, and so is `document.documentElement`, which is where theme, density,
 * width and accent legitimately live.
 */
function productDomSites(call: CallSpan, source: string, lineOf: LineLookup): { rule: Rule; line: number }[] {
  const found: { rule: Rule; line: number }[] = []
  const owned = new Set<string>()
  for (const match of call.text.matchAll(specOwned)) owned.add(match[1] as string)
  const rooted = rootedNames(call.text, owned)

  const isRendered = (before: string): boolean => {
    const trimmed = before.trimEnd()
    if (trimmed.endsWith('document.documentElement')) return false
    const head = receiverHead.exec(trimmed)?.[1]
    if (head !== undefined && owned.has(head)) return false
    return trimmed.includes('querySelector') || (head !== undefined && rooted.has(head))
  }

  for (const match of call.text.matchAll(new RegExp(writeOp.source, 'g'))) {
    const lineStart = call.text.lastIndexOf('\n', match.index) + 1
    if (isRendered(call.text.slice(lineStart, match.index))) {
      found.push({ rule: 'product-dom-write', line: lineOf(call.textStart + match.index) })
    }
  }

  for (const site of positionalRowSites(call, source, rooted, owned, lineOf)) found.push(site)

  return found
}

/** The names a call's in-page code binds to a rendered node. Two passes, so
 *  `const cell = row.querySelector(…)` then `const link = cell.firstChild` both land. A third
 *  would buy nothing the specs actually write. */
function rootedNames(text: string, owned: Set<string>): Set<string> {
  const rooted = new Set<string>()
  for (let pass = 0; pass < 2; pass += 1) {
    for (const line of text.split('\n')) {
      for (const name of rootBoundNames(line, rooted, owned)) rooted.add(name)
    }
  }
  return rooted
}

/** The names one binding line roots, when its right-hand side reaches into the page: through
 *  `querySelector`, through a name already known to be rooted at its head, or — for
 *  `[...chip.childNodes].find(…)` — anywhere inside it. Looser than the head test on purpose:
 *  a binding that MENTIONS a rendered node is one, and the cost of being wrong is one fixture
 *  record. */
function rootBoundNames(line: string, rooted: Set<string>, owned: Set<string>): string[] {
  const bound = boundNames.exec(line)
  if (!bound) return []
  const names = (bound[1] as string).replace(/[[\]{}.]/g, ' ').split(/[,\s]+/).filter(Boolean)
  const rhs = line.slice((bound.index ?? 0) + bound[0].length)
  const head = receiverHead.exec(rhs.trim())?.[1]
  const fromRooted = [...rooted].some((name) => new RegExp(`\\b${name}\\b`).test(rhs))
  if (!(rhs.includes('querySelector') || (head !== undefined && rooted.has(head)) || fromRooted)) return []
  return names.filter((name) => !owned.has(name))
}

/** A positional read of a live node list, when the file also addresses rows by `data-run-id`:
 *  mixing the two is the inconsistency worth catching, because the file has already said which
 *  row it means. */
function positionalRowSites(call: CallSpan, source: string, rooted: Set<string>, owned: Set<string>, lineOf: LineLookup): { rule: Rule; line: number }[] {
  const found: { rule: Rule; line: number }[] = []
  if (!source.includes('data-run-id')) return found
  for (const match of call.text.matchAll(positional)) {
    const name = /^[\w$]+/.exec(match[0])?.[0]
    if (match[0].includes('querySelectorAll') || (name !== undefined && rooted.has(name) && !owned.has(name))) {
      found.push({ rule: 'positional-row-index', line: lineOf(call.textStart + match.index) })
    }
  }
  return found
}

interface CallSpan {
  name: string
  /** Offset of the call in the source. */
  start: number
  /** Offset of `text` in the source, so a match inside it can be given a real line number. */
  textStart: number
  text: string
}

/**
 * The argument text of every call `pattern` names, with strings and template literals (and
 * the `${…}` inside them) crossed rather than counted, so a parenthesis inside a selector does
 * not end the span early. Comments are skipped for the same reason.
 */
function callSpans(source: string, pattern: RegExp): CallSpan[] {
  const spans: CallSpan[] = []
  for (const match of source.matchAll(pattern)) {
    const open = match.index + match[0].length - 1
    const close = matchingParen(source, open)
    spans.push({ name: match[1] ?? '', start: match.index, textStart: open + 1, text: source.slice(open + 1, close) })
  }
  return spans
}

function matchingParen(source: string, open: number): number {
  let depth = 0
  // A stack of what encloses the cursor: a string quote, a template, or a `${` inside one.
  const context: string[] = []
  for (let i = open; i < source.length; i += 1) {
    const top = context.at(-1)
    if (top === "'" || top === '"') {
      i = advanceInString(source, i, top, context)
      continue
    }
    if (top === '`') {
      i = advanceInTemplate(source, i, context)
      continue
    }
    // Code: either the top level or a `${…}` slot.
    const comment = commentEnd(source, i)
    if (comment !== -1) {
      i = comment
      continue
    }
    const ch = source[i] ?? ''
    const next = stepCode(ch, top, context, depth)
    if (ch === ')' && next === 0) return i
    depth = next
  }
  return source.length
}

/** The index a quoted string hands back: an escape skips its target character, the closing
 *  quote leaves the string. */
function advanceInString(source: string, i: number, quote: "'" | '"', context: string[]): number {
  const ch = source[i] ?? ''
  if (ch === '\\') return i + 1
  if (ch === quote) context.pop()
  return i
}

/** The index a template literal hands back: an escape skips its target, the closing backtick
 *  leaves the template, and a `${` opens a code slot on the context stack. */
function advanceInTemplate(source: string, i: number, context: string[]): number {
  const ch = source[i] ?? ''
  if (ch === '\\') return i + 1
  if (ch === '`') context.pop()
  else if (ch === '$' && source[i + 1] === '{') {
    context.push('${')
    return i + 1
  }
  return i
}

/** The index a comment at `i` hands back: past a line comment's end, past a block comment's
 *  closer — or -1 when the character starts no comment. An unterminated comment runs to the
 *  source end. */
function commentEnd(source: string, i: number): number {
  if (source[i] === '/' && source[i + 1] === '/') {
    const end = source.indexOf('\n', i)
    return end === -1 ? source.length : end
  }
  if (source[i] === '/' && source[i + 1] === '*') {
    const end = source.indexOf('*/', i + 2)
    return end === -1 ? source.length : end + 1
  }
  return -1
}

/** What one code character does to the paren scan: a quote or template opens on the context
 *  stack, a `{` opens a brace frame inside a `${…}` slot, a `}` closes one, and `(` / `)` step
 *  the depth. Returns the depth after the character. */
function stepCode(ch: string, top: string | undefined, context: string[], depth: number): number {
  if (ch === "'" || ch === '"' || ch === '`') {
    context.push(ch)
    return depth
  }
  if (ch === '{' && top === '${') {
    context.push('{')
    return depth
  }
  if (ch === '}' && (top === '${' || top === '{')) {
    context.pop()
    return depth
  }
  if (ch === '(') return depth + 1
  if (ch === ')') return depth - 1
  return depth
}

type LineLookup = (offset: number) => number

/** Precompute line start offsets once per file so offset-to-line lookup is O(log lines) instead of O(chars). */
function makeLineIndex(source: string): LineLookup {
  const starts: number[] = [0]
  for (let i = 0; i < source.length; i += 1) if (source.charCodeAt(i) === 10) starts.push(i + 1)
  return (offset: number): number => {
    let lo = 0
    let hi = starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if ((starts[mid] ?? 0) <= offset) lo = mid
      else hi = mid - 1
    }
    return lo
  }
}

/** Every browser-driving `.ts` under `packages/web/e2e`, scanned. */
export function scanSuite(dir = e2eDir, packaged = dir === e2eDir ? resolve(e2eDir, '../../cezar/test/e2e') : undefined, onFile?: (path: string) => void): Site[] {
  const browserSites = readdirSync(dir)
    .filter((name) => name.endsWith('.ts') && !excluded.has(name))
    .sort()
    .flatMap((name) => {
      const path = join(dir, name)
      onFile?.(path)
      return scanSource(name, readFileSync(path, 'utf8'))
    })
  if (!packaged) return browserSites
  return [...browserSites, ...readdirSync(packaged).filter(name => name.endsWith('.ts')).sort()
    .flatMap(name => {
      const path = join(packaged, name)
      onFile?.(path)
      return scanSource(`packages/cezar/test/e2e/${name}`, readFileSync(path, 'utf8'))
    })]
}

export { compareToBaseline, tally } from './wait-baseline'

/** Shrink the baseline through `E2E_WAIT_DISCIPLINE_UPDATE=1 npm test -- e2e-wait-discipline`: a site the
 *  baseline does not cover stays a failure, so the only way to land one is to give it a wait. */
export const {
  read: readBaseline,
  write: writeBaseline,
  shrink: shrinkBaseline,
} = waitBaseline<Rule>({
  path: baselinePath,
  seedWhenMissing: false,
  comment:
    'Wait-discipline sites the cockpit e2e suite carried when the ratchet landed (issue 409). ' +
    'Keyed by file, rule and the line text so a moved line does not churn it. ' +
    'This list only shrinks: fix a site, then run E2E_WAIT_DISCIPLINE_UPDATE=1 npm test -- e2e-wait-discipline. ' +
    'Rules: packages/web/src/test/e2e-wait-discipline.ts.',
})
