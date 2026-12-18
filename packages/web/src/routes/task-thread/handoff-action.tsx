import { SendIcon } from 'lucide-react'
import { useProjects } from '@/api/queries'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { Pill } from '@/components/pill'
import { cn } from '@/lib/utils'
import { useWebhooksAvailability } from '@/lib/capabilities'
import { useActiveProjectId } from '@/lib/project-router'
import { taskWebhooks, webhookLabel, webhookNames, type TaskWebhookTarget } from '@/lib/webhook'

/** The project's webhooks with task notifications on. */
function useTaskWebhooks(): TaskWebhookTarget[] {
  const projectId = useActiveProjectId()
  const projects = useProjects()
  return taskWebhooks(projects.data?.projects?.find((project) => project.id === (projectId ?? projects.data?.bootProject)))
}

/** Host and path of every target, one per line — the secondary text a tooltip carries. */
const destinations = (targets: readonly TaskWebhookTarget[]) =>
  targets.map((target) => `${target.name}: ${webhookLabel(target.url)}`).join('\n')

/** The notifying mark after the status at every width (hearsay-tools/squawk#4581,
 *  hearsay-tools/squawk#4694): a send icon in the success colour while the run notifies. No visible text and not a control; its name
 *  says it notifies and which webhooks. Hidden with the webhooks plugin, as every webhook surface. */
export function NotifyingStatus({ run, className }: { run: ApiRun; className?: string | undefined }) {
  const webhooks = useWebhooksAvailability()
  const targets = useTaskWebhooks()
  if (run.notify !== true || webhooks === 'absent') return null
  return (
    <Pill
      data-slot="notifying-status"
      role="img"
      aria-label={targets.length > 0 ? `Notifying ${webhookNames(targets)}` : 'Notifying'}
      title={targets.length > 0 ? destinations(targets) : undefined}
      className={cn('shrink-0 px-2 py-px leading-4', className)}
    >
      <SendIcon aria-hidden="true" className="size-3 text-success" />
    </Pill>
  )
}
