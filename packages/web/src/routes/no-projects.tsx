import * as React from 'react'

import { AddProjectDialog } from '@/components/add-project-dialog'
import { CenteredState } from '@/components/centered-state'
import { CloneProjectDialog } from '@/components/clone-project-dialog'
import { CreateProjectDialog } from '@/components/create-project-dialog'
import { FolderIcon, FolderPlusIcon } from '@/components/design-icons'
import { GithubIcon } from '@/components/icons'
import { ReadingPage } from '@/components/page-shell'
import { Button } from '@/components/ui/button'

/**
 * Empty workspace state when the server started with no boot project (`hsq serve --no-project`)
 * and has no registered projects yet. Surfaces the three add-project actions directly so a first
 * visit can register a repository without hunting in the rail.
 */
export function NoProjectsRoute() {
  const [browsing, setBrowsing] = React.useState(false)
  const [cloning, setCloning] = React.useState(false)
  const [creating, setCreating] = React.useState(false)

  return (
    <ReadingPage route="no-projects" density="empty">
      <CenteredState
        icon={<FolderPlusIcon />}
        tone="neutral"
        title="No projects yet"
        subtitle="Open a local folder, clone a repository from GitHub, or create a new project to start running tasks."
      >
        <div data-slot="no-projects-actions" className="flex flex-wrap items-center justify-center gap-2">
          <Button
            type="button"
            variant="primary"
            data-action="empty-open-local"
            className="max-md:min-h-11"
            onClick={() => setBrowsing(true)}
          >
            <FolderIcon aria-hidden="true" />
            Open local folder…
          </Button>
          <Button
            type="button"
            variant="outline"
            data-action="empty-clone-github"
            className="max-md:min-h-11"
            onClick={() => setCloning(true)}
          >
            <GithubIcon aria-hidden="true" />
            Clone from GitHub…
          </Button>
          <Button
            type="button"
            variant="outline"
            data-action="empty-create-project"
            className="max-md:min-h-11"
            onClick={() => setCreating(true)}
          >
            <FolderPlusIcon aria-hidden="true" />
            New project…
          </Button>
        </div>
      </CenteredState>
      {browsing ? <AddProjectDialog open onOpenChange={setBrowsing} /> : null}
      {cloning ? <CloneProjectDialog open onOpenChange={setCloning} /> : null}
      {creating ? <CreateProjectDialog open onOpenChange={setCreating} /> : null}
    </ReadingPage>
  )
}
