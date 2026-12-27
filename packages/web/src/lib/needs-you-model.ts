import type { RunSummary } from '@open-mercato/cezar-api-client'
import { openCardsOf, type SupervisorCardSummary } from '@open-mercato/cezar-api-client/contract/cards'
import { needsYouSince } from '@open-mercato/cezar-api-client/contract/project-signal'
import { deriveAttention } from './attention'
import { isOwnedWorker, needsYouTier } from './task-groups'

export interface NeedsYouRow {
  id: string
  kind: string
  required: boolean
  title: string
  card?: SupervisorCardSummary | undefined
}

export interface NeedsYouGroup {
  run: RunSummary
  /** Kept for the shared row shape; Hangar owns cardless failures. */
  failed: boolean
  rows: NeedsYouRow[]
  since: string
}

function stateRow(run: RunSummary, cards: SupervisorCardSummary[]): NeedsYouRow | undefined {
  const preview = run.statePreview?.text
  switch (deriveAttention(run).rung) {
    case 'needs-permission':
      return { id: 'permission', kind: 'permission', required: true, title: preview ?? 'Permission requested' }
    case 'needs-review':
      return { id: 'review', kind: 'review', required: true, title: preview ?? 'Ready for review' }
    case 'failed':
      return { id: 'failed', kind: 'failed', required: false, title: preview ?? run.error ?? 'Task failed' }
    case 'needs-you':
      if (run.hasHumanQuestion) {
        if (cards.some(card => card.blocking && card.kind === 'question')) return undefined
        return { id: 'question', kind: 'question', required: true, title: preview ?? 'Answer a question' }
      }
      // A barrier is represented by its blocking cards, not an extra reply prompt.
      if (run.waitingOn?.kind !== 'human' && cards.some(card => card.blocking)) return undefined
      return { id: 'reply', kind: 'reply', required: true, title: preview ?? 'Waiting for your reply' }
    default:
      return undefined
  }
}

/** Mirror the dock's tab order, expanding the manual checklist into individual rows. */
function dockOrder(row: NeedsYouRow): number {
  if (!row.card) return row.kind === 'question' ? 1 : -1
  if (row.card.kind === 'manual') return row.required ? 4 : 5
  if (row.required) return 0
  return row.card.authority === 'operator' ? 2 : 3
}

function decisionRows(run: RunSummary): NeedsYouRow[] {
  const cards = openCardsOf(run)
  const rows: NeedsYouRow[] = cards.map(card => ({
    id: card.id, kind: card.kind, required: card.blocking, title: card.title, card,
  }))
  const state = stateRow(run, cards)
  if (state) rows.push(state)
  return rows.sort((a, b) => dockOrder(a) - dockOrder(b))
}

export function needsYouGroups(runs: readonly RunSummary[]): NeedsYouGroup[] {
  const ranked: { tier: number; group: NeedsYouGroup }[] = []
  for (const run of runs) {
    if (run.archived || isOwnedWorker(run)) continue
    const tier = needsYouTier(run)
    // Cardless failures live in Hangar. A failed run with an open card still has a non-null
    // attention tier and remains a Tower decision.
    if (tier === null) continue
    const since = (tier === null ? undefined : needsYouSince(run)) ?? run.finishedAt ?? run.startedAt ?? run.createdAt
    ranked.push({
      tier: tier ?? Number.MAX_SAFE_INTEGER,
      group: { run, failed: tier === null, rows: decisionRows(run), since },
    })
  }
  ranked.sort((a, b) => a.tier - b.tier || Date.parse(a.group.since) - Date.parse(b.group.since))
  return ranked.map(entry => entry.group)
}

/** Total actionable decision rows across non-failed groups (cardless failures stay out of the amber badge). */
export function needsYouDecisionCount(runs: readonly RunSummary[]): number {
  let total = 0
  for (const group of needsYouGroups(runs)) {
    if (!group.failed) total += group.rows.length
  }
  return total
}
