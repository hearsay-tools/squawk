import { useState } from 'react'
import { Button, SettingsField, PlusIcon, type PluginComponentProps } from '@hearsay-tools/squawk/cockpit-kit'
import { PROJECT_WEBHOOKS_MAX } from '@hearsay-tools/squawk/plugin/contract/project-limits'
import { useWebhooks } from './webhook-api'
import { NewWebhookCard, WebhookCard } from './webhook-card'

/**
 * Project settings → General → Webhooks (hearsay-tools/cezarion#1576). A project keeps several
 * webhooks. Each one may get task notifications, take reports from agents, or both. One card per
 * webhook, each with its own form, so saving one never touches another's unsaved edits.
 */
export function ProjectWebhooksField({ projectId }: PluginComponentProps) {
  return projectId ? <Editor key={projectId} projectId={projectId} /> : null
}

function Editor({ projectId }: { projectId: string }) {
  const { webhooks, error, refresh, changed } = useWebhooks(projectId)
  const [adding, setAdding] = useState(false)
  // The card Create just made opens, so the user sees where their webhook went.
  const [createdId, setCreatedId] = useState<string | null>(null)
  if (!webhooks && !error) return <p role="status">Loading Webhooks…</p>
  const failure = error && <div role="alert">{error} <Button onClick={() => void refresh()}>Retry</Button></div>
  if (!webhooks) return failure
  const full = webhooks.length >= PROJECT_WEBHOOKS_MAX

  return (
    <SettingsField
      wide
      title="Webhooks"
      hint={`A webhook gets a POST from Squawk. Tasks can send their status to it, and agents can send it reports.`}
    >
      <div data-slot="project-webhooks" className="flex flex-col gap-3">
        {failure}
        {webhooks.length === 0 && !adding ? (
          <p data-slot="webhooks-empty" className="text-[13px] text-soft-foreground">
            No webhooks yet. Add one to send task updates to a bot, or to let agents post reports.
          </p>
        ) : null}
        {webhooks.length > 0 || adding ? (
          <ul className="flex flex-col gap-2">
            {webhooks.map((webhook) => (
              <WebhookCard key={webhook.id} projectId={projectId} changed={changed} webhook={webhook} defaultOpen={webhook.id === createdId} />
            ))}
            {adding ? (
              <NewWebhookCard
                projectId={projectId} changed={changed}
                onCancel={() => setAdding(false)}
                onCreated={(webhook) => {
                  setCreatedId(webhook.id)
                  setAdding(false)
                }}
              />
            ) : null}
          </ul>
        ) : null}
        {adding ? null : (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-action="webhook-add"
              disabled={full}
              onClick={() => setAdding(true)}
            >
              <PlusIcon aria-hidden="true" />
              Add webhook
            </Button>
            {full ? (
              <span className="text-xs text-soft-foreground">A project holds at most {PROJECT_WEBHOOKS_MAX} webhooks.</span>
            ) : null}
          </div>
        )}
      </div>
    </SettingsField>
  )
}
