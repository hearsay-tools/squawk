import { TASK_STATES, type TaskState } from '@hearsay-tools/squawk/plugin/contract/attention-constants'
import { DEFAULT_WEBHOOK_TRIGGERS } from '../constants.ts'
import type { CreateWebhookInput, UpdateWebhookInput, Webhook } from '../contract.ts'
import { sameTriggers } from './trigger-labels'

/** What one webhook form holds. The token is write-only: empty keeps the stored one. */
export interface WebhookDraft {
  name: string
  description: string
  url: string
  token: string
  tasks: boolean
  triggers: readonly TaskState[]
  agent: boolean
}

export const EMPTY_DRAFT: WebhookDraft = {
  name: '',
  description: '',
  url: '',
  token: '',
  tasks: true,
  triggers: DEFAULT_WEBHOOK_TRIGGERS,
  agent: false,
}

export function draftFrom(webhook: Webhook): WebhookDraft {
  return {
    name: webhook.name,
    description: webhook.description ?? '',
    url: webhook.url,
    token: '',
    tasks: webhook.tasks,
    triggers: webhook.triggers ?? DEFAULT_WEBHOOK_TRIGGERS,
    agent: webhook.agent,
  }
}

/** In `TASK_STATES` order, whatever order the boxes were ticked in. */
const ordered = (triggers: readonly TaskState[]) => TASK_STATES.filter((trigger) => triggers.includes(trigger))

/** The create body. An omitted `triggers` stores the default selection. */
export function createBody(draft: WebhookDraft): CreateWebhookInput {
  const description = draft.description.trim()
  return {
    name: draft.name.trim(),
    url: draft.url.trim(),
    ...(description ? { description } : {}),
    ...(draft.token ? { token: draft.token } : {}),
    tasks: draft.tasks,
    ...(sameTriggers(draft.triggers, DEFAULT_WEBHOOK_TRIGGERS) ? {} : { triggers: ordered(draft.triggers) }),
    agent: draft.agent,
  }
}

/** True when a new-webhook draft departs from `EMPTY_DRAFT`. */
export function hasDraftChanges(draft: WebhookDraft): boolean {
  return (
    draft.name.trim() !== '' ||
    draft.description.trim() !== '' ||
    draft.url.trim() !== '' ||
    draft.token !== '' ||
    draft.tasks !== EMPTY_DRAFT.tasks ||
    draft.agent !== EMPTY_DRAFT.agent ||
    !sameTriggers(draft.triggers, EMPTY_DRAFT.triggers)
  )
}

/** The edit body: only the keys the form changed. Empty when nothing changed. */
export function updateBody(draft: WebhookDraft, stored: Webhook): UpdateWebhookInput {
  const body: UpdateWebhookInput = {}
  const name = draft.name.trim()
  const description = draft.description.trim()
  const url = draft.url.trim()
  if (name !== stored.name) body.name = name
  // `''` clears a stored description.
  if (description !== (stored.description ?? '')) body.description = description
  if (url !== stored.url) body.url = url
  if (draft.token) body.token = draft.token
  if (draft.tasks !== stored.tasks) body.tasks = draft.tasks
  if (!sameTriggers(draft.triggers, stored.triggers ?? DEFAULT_WEBHOOK_TRIGGERS)) body.triggers = ordered(draft.triggers)
  if (draft.agent !== stored.agent) body.agent = draft.agent
  return body
}
