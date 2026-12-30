import { isProjectListUnavailable, useProjects, useRetryProjects } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { useActiveProjectId } from '@/lib/project-router'

/** The one notice of an unavailable project list on the pages of a project, with its one Retry. */
export function ProjectListBanner() {
  const projectId = useActiveProjectId()
  const projects = useProjects()
  const retry = useRetryProjects()
  if (projectId === null || !isProjectListUnavailable(projects)) return null

  return (
    <div
      data-slot="project-list-banner"
      role="alert"
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border bg-destructive/10 px-4 py-1.5 text-sm text-foreground"
    >
      <span className="min-w-0 flex-1 [overflow-wrap:break-word]">Could not read the project list.</span>
      <Button type="button" size="sm" variant="outline" disabled={projects.isFetching} onClick={retry} className="ms-auto shrink-0">
        {projects.isFetching ? 'Retrying…' : 'Retry'}
      </Button>
    </div>
  )
}
