import { savedWebhooksNotice } from '@open-mercato/cezar-api-client/contract/saved-webhooks-notice'
import { useHealth } from '@/api/queries'
import { PluginNoticeBanner } from '@/components/plugin-notice-banner'

/** Shell banner for saved webhooks without the Webhooks plugin (`health.savedWebhookProjects`, ADR 0088 § 5). */
export function SavedWebhooksBanner() {
  const health = useHealth().data
  const projects = health && (health.savedWebhookProjects ?? 0)
  return (
    <PluginNoticeBanner
      slot="saved-webhooks-banner"
      storageKey="hsq:saved-webhooks-dismissed"
      dismissLabel="Dismiss the webhooks notice"
      projects={projects}
      text={savedWebhooksNotice(projects ?? 0)}
    />
  )
}
