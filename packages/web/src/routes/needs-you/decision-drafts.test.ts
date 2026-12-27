import { describe, expect, it } from 'vitest'
import { createRunDraftStore } from '@/routes/task-thread/run-draft-store'
import { decisionDraftKey, EMPTY_DECISION_DRAFT } from './decision-drafts'

const draft = { ...EMPTY_DECISION_DRAFT, replyText: 'keep this' }

describe('decision drafts', () => {
  it('keys drafts by project, task, decision and card version', () => {
    const store = createRunDraftStore(EMPTY_DECISION_DRAFT, value => value.replyText !== '')
    const first = decisionDraftKey('project-a', 'task-a', 'decision-a', 'v1')
    const second = decisionDraftKey('project-a', 'task-a', 'decision-a', 'v2')
    store.write('task-a', first, () => draft)
    expect(store.read('task-a', first).replyText).toBe('keep this')
    expect(store.read('task-a', second)).toEqual(EMPTY_DECISION_DRAFT)
  })

  it('drops a draft when the decision is settled or gone', () => {
    const store = createRunDraftStore(EMPTY_DECISION_DRAFT, value => value.replyText !== '')
    const key = decisionDraftKey('project-a', 'task-a', 'decision-a', 'v1')
    store.write('task-a', key, () => draft)
    store.drop('task-a', key)
    expect(store.read('task-a', key)).toEqual(EMPTY_DECISION_DRAFT)
  })
})
