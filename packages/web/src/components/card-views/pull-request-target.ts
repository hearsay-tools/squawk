import type { CardField } from '@open-mercato/cezar-api-client'
import { cardPullRequestFromRecord, type CardPullRequestIdentity, type PullRequestCardViewProps } from '@open-mercato/cezar-api-client/contract/cards'
import { DEFAULT_PULL_REQUEST_HOST } from '@open-mercato/cezar-api-client/contract/pull-request-urls'

/** What the card will merge now, from the live form values. */
export interface PullRequestTarget {
  /** Undefined when the edited field names no pull request. */
  pr: CardPullRequestIdentity | undefined
  /** The head the merge will require; undefined when the card names none. */
  expectedHeadSha: string | undefined
  /** The operator changed the pull request, the branch or the head: the brief is about something else. */
  changed: boolean
}

const keyOf = (pr: CardPullRequestIdentity) =>
  `${pr.host ?? DEFAULT_PULL_REQUEST_HOST}/${pr.owner}/${pr.repo}`.toLowerCase()

export const sameRepository = (a: CardPullRequestIdentity, b: CardPullRequestIdentity) => keyOf(a) === keyOf(b)

/** The operator's edit of a field; undefined when it is untouched or empty, which keeps the card's own value. */
function editOf(fields: readonly CardField[], values: Record<string, unknown>, id: string): string | undefined {
  const field = fields.find((item) => item.id === id)
  const value = values[id]
  if (!field || typeof value !== 'string') return undefined
  const text = value.trim()
  const initial = 'defaultValue' in field && typeof field.defaultValue === 'string' ? field.defaultValue.trim() : ''
  return text === '' || text === initial ? undefined : text
}

function editedPullRequest(pr: CardPullRequestIdentity, url: string | undefined, number: string | undefined) {
  if (url !== undefined) return cardPullRequestFromRecord({ prUrl: url })
  if (number !== undefined) return /^[1-9]\d*$/.test(number) ? { ...pr, number: Number(number) } : undefined
  return pr
}

export function pullRequestTarget(
  { pr, expectedHeadSha }: PullRequestCardViewProps,
  fields: readonly CardField[],
  values: Record<string, unknown>,
): PullRequestTarget {
  const edited = editedPullRequest(pr, editOf(fields, values, 'prUrl'), editOf(fields, values, 'prNumber'))
  const same = edited !== undefined && sameRepository(edited, pr) && edited.number === pr.number
  const sha = editOf(fields, values, 'expectedHeadSha')?.toLowerCase()
  const branch = editOf(fields, values, 'expectedHeadRef')
  const own = same ? expectedHeadSha?.toLowerCase() : undefined
  return {
    pr: edited,
    expectedHeadSha: sha ?? own,
    changed: !same || branch !== undefined || (sha !== undefined && sha !== expectedHeadSha?.toLowerCase()),
  }
}
