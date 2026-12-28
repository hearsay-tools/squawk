import type { NewTaskItem } from './new-task-item'
import type { GithubItem } from '@open-mercato/cezar-api-client'

/** What the agent gets for a task from an issue or a pull request. Pure functions. */

/**
 * The item's IDENTITY alone — verb, `#N`, title, URL — with no body quoted (open-mercato/cezar#524). This is the
 * irreducible context: without it "port this one to develop" names nothing, and `extractTaskRefs`
 * (`src/runs/task-refs.ts`) has no `#N` or URL to recover the run's PR/issue attribution from.
 *
 * The wording is load-bearing, not decorative: `task-refs.ts`'s tier-2 patterns were written to
 * match "Address GitHub pull request #N" / "Fix GitHub issue #N" verbatim. Rewording this without
 * updating those regexes silently costs every run its PR/issue chip and its `#N` title prefix.
 */
export function githubTaskRef(item: NewTaskItem): string {
  return `${item.kind === 'pr' ? 'Address GitHub pull request' : 'Fix GitHub issue'} #${item.number}: ${item.title}\n\n${item.url}`
}

/** The text of a row that the user drags into a composer: the reference, and the body quoted below a
 *  rule. The New task panel has the reference alone (open-mercato/cezar#524): a wall of quoted issue body is unreadable
 *  in a textarea the user is meant to edit, and the agent can read the item itself from the URL. */
export function githubTaskPrompt(item: GithubItem): string {
  const body = item.body?.trim()
  return body ? `${githubTaskRef(item)}\n\n---\n\n${body}` : githubTaskRef(item)
}

/**
 * Substitute the item tokens a custom prompt may use — `{{number}}` → `#N`, `{{title}}`,
 * `{{url}}`. Purely a convenience for placing the reference mid-sentence ("rebase {{number}}
 * onto develop"); it is NEVER what makes the context reach the agent. `composeGithubTask`
 * attaches the ref block regardless, because a user who was never told a token exists cannot be
 * expected to reach for one (open-mercato/cezar#524).
 */
export function applyItemTokens(text: string, item: NewTaskItem): string {
  // Replacer FUNCTIONS, not replacement strings: a `$` sequence in a replacement string is
  // special (`$&`, `` $` ``, `$'`, `$$`, `$1`), and an issue title is arbitrary user text — a
  // title like "Cost $$ doubled" would otherwise substitute as "Cost $ doubled".
  return text
    .replace(/\{\{\s*number\s*\}\}/gi, () => `#${item.number}`)
    .replace(/\{\{\s*title\s*\}\}/gi, () => item.title)
    .replace(/\{\{\s*url\s*\}\}/gi, () => item.url)
}

/**
 * Does this text already carry the item's reference in a form that survives round-tripping?
 *
 * The bar is deliberately what `src/runs/task-refs.ts` keys on, not merely "the number appears":
 * either the item URL (its tier-1 match) or the KIND-qualified wording — "issue 142", "PR #142",
 * "pull request 142" (its tier-2 match). A bare `#142` is explicitly NOT enough: `extractTaskRefs`
 * degrades it to `ambiguousNumber`, so the run would still lose its issue/PR chip. Trimming the
 * pre-filled box down to "fix #142 on develop" is an ordinary edit, and it must still get the ref
 * block attached.
 *
 * `\b` after the digits keeps `#142` from being satisfied by `#1420` (digits are word characters,
 * so there is no boundary between "142" and "0").
 */
export function mentionsItem(text: string, item: NewTaskItem): boolean {
  if (text.includes(item.url)) return true
  const worded =
    item.kind === 'pr'
      ? String.raw`(?:pull\s+request|pr)`
      : String.raw`issue`
  return new RegExp(String.raw`\b${worded}\s*#?\s*${item.number}\b`, 'i').test(text)
}

/**
 * The final task text for an item — the fix for open-mercato/cezar#524.
 *
 * The rule that matters: a custom prompt EXTENDS the item context, it never replaces it. The
 * ref block is attached unconditionally unless the prompt already carries the reference itself
 * (the pre-filled box's own text does, so keeping the default costs no duplicate).
 *
 * Ordering is context FIRST, the user's instruction LAST, so their words are the most recent
 * thing the agent reads. A blank prompt gives the reference alone.
 */
export function composeGithubTask(item: NewTaskItem, prompt: string): string {
  const raw = prompt.trim()
  const ref = githubTaskRef(item)
  if (!raw) return ref
  // Substitute tokens only in what the USER contributed. The box is pre-filled with `ref`, which
  // embeds `item.title` — and a title may itself contain a token ("Support {{url}} in prompt
  // templates"), which would otherwise be rewritten inside our own reference block.
  const custom = raw.startsWith(ref)
    ? ref + applyItemTokens(raw.slice(ref.length), item)
    : applyItemTokens(raw, item)
  return mentionsItem(custom, item) ? custom : `${ref}\n\n${custom}`
}
