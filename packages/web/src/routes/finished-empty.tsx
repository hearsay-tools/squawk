import { ListChecksIcon, SearchXIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Link } from 'react-router'

import { CenteredState } from '@/components/centered-state'
import { ArchiveIcon, PlusIcon } from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import type { FinishedEmpty, FinishedSource } from './finished-source'

const EMPTY_ICON: Record<FinishedEmpty['kind'], ReactNode> = {
  'search-miss': <SearchXIcon />,
  archive: <ArchiveIcon />,
  'no-tasks': <ListChecksIcon />,
}

/** The card in place of an empty list. */
export function EmptyList({ source: { newTaskTo }, empty }: { source: FinishedSource; empty: FinishedEmpty }) {
  const invite = empty.inviteTask === true
  return (
    <div data-slot="tasks-empty" data-empty-kind={empty.kind} className="flex flex-1 flex-col">
      <CenteredState
        heading="h2"
        icon={EMPTY_ICON[empty.kind]}
        tone={invite ? 'primary' : 'neutral'}
        backdrop={invite}
        title={empty.title}
        subtitle={empty.subtitle}
        actions={
          empty.onShowAll ? (
            <Button variant="outline" data-action="clear-task-filters" onClick={empty.onShowAll}>
              Show all tasks
            </Button>
          ) : invite && newTaskTo !== null ? (
            <Button asChild>
              <Link to={newTaskTo}>
                <PlusIcon aria-hidden="true" />
                New task
              </Link>
            </Button>
          ) : undefined
        }
      />
    </div>
  )
}
