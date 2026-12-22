// @vitest-environment node
// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { manualCardKind } from '../../../../cezar/src/core/manual-card.ts'
import { questionCardKind } from '../../../../cezar/src/core/question-card.ts'
import { mergePrCardKind } from '../../../../cezar/src/features/pull-requests/merge-pr-card.ts'
import { reviewThreadsCardKind } from '../../../../cezar/src/features/pull-requests/review-threads-card.ts'
import { startTaskCardKind } from '../../../../cezar/src/server/start-task-card.ts'
import { registeredCardViewIds } from './registry'

const CARD_VIEWS_DIR = import.meta.dirname
const ALLOWED_KIND_READERS = new Set(['question-view.tsx'])
const CARD_OPEN: SupervisorCard['phase'] = 'open'

function walkSourceFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(full))
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
      results.push(full)
    }
  }
  return results
}

function makeCard(kind: string): SupervisorCard {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    kind,
    authority: kind === 'start_task' || kind === 'merge_pr' ? 'operator' : 'supervisor',
    blocking: kind === 'question',
    notify: 'while-open',
    phase: CARD_OPEN,
    title: 'Sample card',
    payload: {},
    createdAt: '2026-12-09T10:00:00.000Z',
    updatedAt: '2026-12-09T10:00:00.000Z',
    createdByRunId: 'run-1',
  }
}

describe('card-views structural guards (hearsay-tools/squawk#5207)', () => {
  it('allows only question-view.tsx under card-views/ to read card.kind', () => {
    const offenders: string[] = []
    for (const file of walkSourceFiles(CARD_VIEWS_DIR)) {
      const rel = relative(CARD_VIEWS_DIR, file).replace(/\\/g, '/')
      if (ALLOWED_KIND_READERS.has(rel)) continue
      const source = readFileSync(file, 'utf8')
      if (/\bcard\??\.kind\b/.test(source) || /\{\s*[^}]*\bkind\b[^}]*\}\s*=\s*card\b/.test(source)) {
        offenders.push(rel)
      }
    }
    expect(offenders).toEqual([])
  })

  it('registers every view id returned by built-in card kinds', () => {
    const registered = new Set(registeredCardViewIds())
    expect(registered.has('fields')).toBe(true)

    const run = { id: 'run-1', status: RUN_STATUS.waiting, archived: false, branch: 'feat/test' }
    const descriptors = [
      manualCardKind.describeUi({}, { run, card: makeCard('manual') }),
      manualCardKind.describeUi({ url: 'https://example.com' }, { run, card: makeCard('manual') }),
      questionCardKind.describeUi(
        { questions: [{ header: 'Env', question: 'Target?', options: [{ label: 'Staging' }, { label: 'Prod' }] }] },
        { run, card: makeCard('question') },
      ),
      questionCardKind.describeUi(
        {
          questions: [{ header: 'Env', question: 'Target?', options: [{ label: 'Staging' }, { label: 'Prod' }] }],
          askSeq: 3,
          askRequestId: 'ask-3',
        },
        { run, card: makeCard('question') },
      ),
      startTaskCardKind.describeUi({ task: 'Run checks' }, { run, card: makeCard('start_task') }),
      mergePrCardKind.describeUi(
        { pr: { owner: 'hearsay-tools', repo: 'squawk', number: 5207 } },
        { run, card: makeCard('merge_pr') },
      ),
      reviewThreadsCardKind.describeUi(
        { pr: { owner: 'hearsay-tools', repo: 'squawk', number: 5207 }, expectedHeadSha: 'a'.repeat(40), threads: [{ threadId: 'T1', recommendation: 'resolve' }] },
        { run, card: makeCard('review_threads') },
      ),
    ]

    const returnedViewIds = descriptors
      .map((ui) => ui.view?.id)
      .filter((id): id is string => id !== undefined)

    expect(returnedViewIds).toContain('question')
    expect(returnedViewIds).toContain('checklist')
    expect(returnedViewIds).toContain('task-launch')
    expect(returnedViewIds).toContain('pull-request')
    expect(returnedViewIds).toContain('review-threads')
    for (const id of returnedViewIds) {
      expect(registered.has(id)).toBe(true)
    }
  })
})
