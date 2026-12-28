import type { GithubItem, ReferenceStatus } from '@open-mercato/cezar-api-client'

/** A leading issue-template tag such as `[Task]:` or `[Bug]`, split from the words that follow it. */
const TITLE_PREFIX = /^(\[[^\]\n]{1,24}\]:?)\s+(\S.*)$/s

/**
 * Splits a title into its template prefix and the rest. Most titles of one repository open with
 * the same tag, so the row draws the tag quietly and the eye starts at the first word that differs.
 */
export function splitTitlePrefix(title: string): { prefix: string | null; rest: string } {
  const match = TITLE_PREFIX.exec(title)
  return match ? { prefix: match[1]!, rest: match[2]! } : { prefix: null, rest: title }
}

/**
 * What the list itself knows about a row's state, for the number chip. A row of the open list is
 * open; its payload names a draft pull request. `undefined` claims nothing: a cross-state search
 * hit can be closed or merged, so its chip reads the batched reference status instead.
 */
export function rowReferenceStatus(item: GithubItem, crossState: boolean): ReferenceStatus | undefined {
  if (crossState) return undefined
  if (item.kind === 'issue') return 'open'
  return item.isDraft ? 'draft' : undefined
}

/** Width of the number-chip column in px, so every row's title starts at one edge: the chip's
 *  border, padding, glyph and gap (28px) plus `#` and the digits at the 12px mono advance. */
export function referenceColumnWidth(items: readonly GithubItem[]): number {
  const digits = items.reduce((most, item) => Math.max(most, String(item.number).length), 1)
  return Math.ceil(28 + (digits + 1) * 7.2)
}

/** Draft and requested changes can mask a red check in the reference state. Other states
 * already account for checks and take precedence over a possibly older checks glyph. */
export function prNeedsTask(status: ReferenceStatus | undefined, checks: GithubItem['checks'], conflicting: boolean): boolean {
  if (conflicting || status === 'checks-failing') return true
  return checks === 'failing' && (status === undefined || status === 'draft' || status === 'changes-requested')
}
