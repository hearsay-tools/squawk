import { useState, type FormEvent } from 'react'

import {
  Badge, Button, Disclosure, DisclosureContent, DisclosureTrigger, ImplicitSubmit, sameJson, toast,
  useSavedDraft, useSettingsDraft, useUnsentDraft,
} from '@hearsay-tools/squawk/cockpit-kit'
import type { ProjectWebhook, TestProjectWebhookResponse } from '@hearsay-tools/squawk/plugin/contract/projects'
import { useWebhookAction, type Changed } from './webhook-api'
import { createBody, draftFrom, EMPTY_DRAFT, hasDraftChanges, updateBody, type WebhookDraft } from './webhook-draft'
import { WebhookFields } from './webhook-fields'


/** How the cockpit names a task webhook (#589): host and path, never the query string or any
 *  credentials in the URL, which may carry a secret the user would rather not have on screen.
 *  Falls back to the input when it does not parse. */
function webhookLabel(url: string): string {
  try {
    const parsed = new URL(url)
    const path = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/$/, '')
    return `${parsed.host}${path}` || url
  } catch {
    return url
  }
}

type Feedback = { tone: 'ok' | 'danger' | 'alert'; text: string }


/** A save error keeps the form as typed and says how to recover. */
const notSaved = (error: Error, action: 'Save' | 'Create'): Feedback => ({
  tone: 'alert',
  text: `Not saved: ${error.message}. Fix the field and select ${action} again.`,
})

const testFeedback = (answer: TestProjectWebhookResponse): Feedback =>
  answer.dryRun
    ? { tone: 'ok', text: 'Dry run: nothing was sent.' }
    : answer.ok
      ? { tone: 'ok', text: `Delivered (HTTP ${answer.status ?? 200}).` }
      : { tone: 'danger', text: `Not delivered: ${answer.error ?? 'unknown error'}.` }

/** The line under the buttons: a test result (`status`) or a save error (`alert`). */
function FeedbackLine({ feedback }: { feedback: Feedback | null }) {
  if (!feedback) return null
  return (
    <p
      data-slot={feedback.tone === 'alert' ? 'webhook-error' : 'webhook-result'}
      role={feedback.tone === 'alert' ? 'alert' : 'status'}
      className={feedback.tone === 'ok' ? 'text-[13px] text-muted-foreground' : 'text-[13px] text-danger'}
    >
      {feedback.text}
    </p>
  )
}

const cardClass = 'rounded-md border border-border bg-background'
const formClass = 'flex flex-col gap-3 border-bs border-border p-3'

/**
 * One saved webhook: a summary row that opens its own form. The draft lives here, above the
 * collapsible content, so closing the card keeps unsaved edits, and every card keeps its own.
 */
export function WebhookCard({
  projectId,
  changed,
  webhook,
  defaultOpen = false,
}: {
  projectId: string
  changed: Changed
  webhook: ProjectWebhook
  defaultOpen?: boolean
}) {
  const action = useWebhookAction(projectId, changed, webhook.id)
  const [open, setOpen] = useState(defaultOpen)
  const [draft, setDraft] = useSavedDraft<WebhookDraft>(draftFrom(webhook), sameJson)
  const [feedback, setFeedback] = useState<Feedback | null>(null)

  const body = updateBody(draft, webhook)
  const dirty = Object.keys(body).length > 0
  const complete = draft.name.trim() !== '' && draft.url.trim() !== ''
  const busy = action.busy

  /** Rejects on failure, so the page's save bar keeps this card counted as unsaved. */
  const save = () => {
    setFeedback(null)
    return action.update(body).then(
      () => setDraft((current) => ({ ...current, token: '' })),
      (error: Error) => { setFeedback(notSaved(error, 'Save')); throw error },
    )
  }
  // Enter, Send test, Clear token and Remove write on their own: while one runs, the bar waits.
  useSettingsDraft({ dirty, invalid: !complete, busy, save, discard: () => setDraft(draftFrom(webhook)) })

  const runTest = () =>
    void action.test().then(
      answer => setFeedback(testFeedback(answer)),
      (error: Error) => setFeedback({ tone: 'danger', text: error.message }),
    )

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    setFeedback(null)
    // Enter in a field saves this card, as the page's save bar does.
    if (complete && dirty && !busy) void save().catch(() => {})
  }

  return (
    <li data-slot="webhook-card" data-webhook-id={webhook.id} className={cardClass}>
      <Disclosure open={open} onOpenChange={setOpen}>
        <DisclosureTrigger
          data-action="webhook-toggle"
          className="min-h-tap w-full gap-3 rounded-md p-3 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-foreground pointer-hover:bg-muted/50 active:bg-muted/50"
        >
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span data-slot="webhook-card-name" className="min-w-0 break-words text-[13px] font-medium">{webhook.name}</span>
              {webhook.tasks ? <Badge variant="secondary" data-badge="tasks">Task notifications</Badge> : null}
              {webhook.agent ? <Badge variant="secondary" data-badge="agent">Agents</Badge> : null}
            </span>
            <span data-slot="webhook-card-url" className="truncate text-[12px] text-muted-foreground">{webhookLabel(webhook.url)}</span>
          </span>
        </DisclosureTrigger>
        <DisclosureContent>
          <form data-slot="webhook-form" data-reports-dirty="" className={formClass} onSubmit={onSubmit}>
            <WebhookFields
              draft={draft}
              tokenSet={webhook.tokenSet}
              onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-action="webhook-test"
                disabled={busy || !complete}
                onClick={() => {
                  setFeedback(null)
                  // A test sends what is saved, so an edited card saves first.
                  if (dirty) void save().then(runTest, () => {})
                  else runTest()
                }}
              >
                Send test
              </Button>
              {webhook.tokenSet ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-action="webhook-clear-token"
                  disabled={busy}
                  onClick={() =>
                    void action.update({ token: '' }).then(
                      () => toast('Webhook token cleared'),
                      (error: Error) => setFeedback({ tone: 'danger', text: `Token not cleared: ${error.message}.` }),
                    )
                  }
                >
                  Clear token
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="danger-ghost"
                data-action="webhook-remove"
                aria-label={`Remove ${webhook.name}`}
                disabled={busy}
                onClick={() =>
                  void action.remove().then(
                    () => toast(`${webhook.name} removed`),
                    (error: Error) => setFeedback({ tone: 'danger', text: `Not removed: ${error.message}.` }),
                  )
                }
              >
                Remove
              </Button>
            </div>
            <FeedbackLine feedback={feedback} />
            <ImplicitSubmit />
          </form>
        </DisclosureContent>
      </Disclosure>
    </li>
  )
}

/** The unsaved card that Add webhook opens. Create posts it; the list then shows it as a normal
 *  card, and this one goes away. */
export function NewWebhookCard({
  projectId,
  changed,
  onCreated,
  onCancel,
}: {
  projectId: string
  changed: Changed
  onCreated: (webhook: ProjectWebhook) => void
  onCancel: () => void
}) {
  const action = useWebhookAction(projectId, changed)
  const [draft, setDraft] = useState<WebhookDraft>(EMPTY_DRAFT)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const complete = draft.name.trim() !== '' && draft.url.trim() !== ''
  useUnsentDraft(hasDraftChanges(draft))

  const onSubmit = (event: FormEvent) => {
    event.preventDefault()
    setFeedback(null)
    if (!complete || action.busy) return
    void action.create(createBody(draft)).then(
      webhook => { toast(`${webhook.name} created`); onCreated(webhook) },
      (error: Error) => setFeedback(notSaved(error, 'Create')),
    )
  }

  return (
    <li data-slot="webhook-card" data-draft="" className={cardClass}>
      <p className="p-3 text-[13px] font-medium">New webhook</p>
      <form data-slot="webhook-form" data-reports-dirty="" aria-label="New webhook" className={formClass} onSubmit={onSubmit}>
        <WebhookFields draft={draft} tokenSet={false} onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))} />
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" variant="outline" data-action="webhook-create" disabled={action.busy || !complete}>
            Create
          </Button>
          <Button type="button" size="sm" variant="ghost" data-action="webhook-cancel" disabled={action.busy} onClick={onCancel}>
            Cancel
          </Button>
        </div>
        <FeedbackLine feedback={feedback} />
      </form>
    </li>
  )
}
