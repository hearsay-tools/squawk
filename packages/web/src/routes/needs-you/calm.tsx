import { ArrowLeftIcon } from 'lucide-react'
import { Link } from 'react-router'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { CodedTitle } from '@/components/squawk-code'
import { returnTask } from '@/lib/last-thread'
import { scopeTo } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'

export type Project = { id: string; name: string; runs: readonly RunSummary[] }

export function BackToTask({ projects, answered }: {
  projects: Project[]; answered: Parameters<typeof returnTask>[1]
}) {
  const back = returnTask(projects, answered)
  if (!back) return null
  return <Link data-slot="tower-return" to={scopeTo(back.projectId, `/tasks/${encodeURIComponent(back.run.id)}`)}
    className="flex max-w-full items-center gap-3 rounded-xl border border-border bg-card px-5 py-3 text-start text-sm pointer-hover:border-accent-strong/50 active:bg-muted">
    <ArrowLeftIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    <span className="min-w-0">
      <span className="block text-xs text-muted-foreground">Back to last task</span>{' '}
      <span className="block truncate font-semibold"><CodedTitle code={back.run.squawkCode} title={runTitle(back.run)} tone="neutral" /></span>
    </span>
  </Link>
}
