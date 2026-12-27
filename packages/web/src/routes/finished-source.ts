import type { ComponentType, ReactNode } from 'react'
import type { To } from 'react-router'
import type { CockpitTaskFilterItem, RunSummary } from '@open-mercato/cezar-api-client'

import type { ReferenceStatusRequest } from '@/api/queries'
import type { TaskTableProps } from '@/components/task-table'
import type { GroupBy } from '@/lib/global-tasks'
import type { NormalizedExpandedColumns, TaskColumnDefinition, TaskColumnId } from '@/lib/task-columns'
import type { ListView } from '@/lib/task-groups'
import type { TaskRowModel } from '@/lib/task-model'
import type { TaskOrigin } from '@/lib/task-origin'
import type { useTaskListFolds } from '@/lib/use-task-list-folds'

/**
 * What a Finished page shows, whoever owns the tasks (hearsay-tools/squawk#5873). A project and
 * the workspace each have one hook that reads their own queries and returns this object; the page
 * (`finished-page.tsx`) renders it and does not know where a task lives. The hooks translate data.
 * A rule about how the page looks or behaves goes in the page.
 */
export interface FinishedSource {
  /** What never changes for this list, declared once beside its hook. */
  fixed: FinishedFixed
  load: FinishedLoad
  now: number
  /** The rows of `view` that match the search and the filters, in any order. */
  rows: readonly TaskRowModel[]
  view: ListView
  setView: (view: ListView) => void
  /** The scope beside the station name. */
  scope: { label: ReactNode; pending: boolean }
  /** Where New task leads; `null` while there is no project to start one in. */
  newTaskTo: To | null
  tabCounts: Record<ListView, number | string>
  /** The count beside the tabs. `quiet` keeps it for assistive technology only. */
  count?: { text: string; quiet: boolean } | undefined
  search: { text: string; set: (text: string) => void }
  origin: {
    value: TaskOrigin
    set: (origin: TaskOrigin) => void
    counts: Record<string, number>
    filters: readonly CockpitTaskFilterItem[]
    /** False until every server that can register a filter has answered. */
    known: boolean
  }
  bulk: {
    unread: number
    finished: number
    archivePending: boolean
    markReadPending: boolean
    onMarkAllRead: () => void
    onArchiveFinished: () => void
  }
  folds: ReturnType<typeof useTaskListFolds>
  columns: FinishedColumns
  metrics: { tokens: boolean; cost: boolean }
  actions: TaskRowActions
  /** Inline rename, with every run whose title can be in edit. */
  rename?: { runs: readonly RunSummary[]; commit: (id: string, title: string) => void } | undefined
  references: {
    projectId?: string | undefined
    repoBase?: string | undefined
    requests: readonly ReferenceStatusRequest[]
  }
  /** Unread finished results, rendered above the table by FinishedPage. */
  unread?: UnreadResults | undefined
  /** What to say when no row matches; absent when another part of the page already explains it. */
  empty?: FinishedEmpty | undefined
  /** The line under a short list. */
  footer?: string | undefined

  /** Slot: the filter panel, its button and whether it is open. */
  facets?: { open: boolean; toggle: ReactNode; bar: ReactNode } | undefined
  /** Slot: the rows under other headings than the status groups. */
  sections?: { by: GroupBy; items: readonly FinishedSection[] } | undefined
  /** Slot: a detailed desktop table to switch to from the Columns popover. */
  resourceTable?: { columns: readonly TaskColumnDefinition[]; Table: ComponentType<ResourceTableProps> } | undefined
  /** Slot: between the filters and the list. */
  notices?: ReactNode
  /** Slot: under the list. */
  afterList?: ReactNode
}

export interface FinishedFixed {
  route: 'finished' | 'global-finished'
  groupIdPrefix: string
  countSlot: string
  search: { label: string; placeholder: { desktop: string; phone: string } }
  /** The accessible name of the loading card; `null` leaves it to the card's own text. */
  loadingLabel: string | null
  /** The New task button under a short list. */
  footerAction: string
  table: Pick<TaskTableProps, 'scopedLinks' | 'liveUsageSource' | 'showProject' | 'tableSlot' | 'rowSlot' | 'cardSlot'>
}

export type FinishedLoad =
  | { state: 'loading' }
  | { state: 'ready' }
  /** The list did not load: a card in its place, under the header and the controls. */
  | { state: 'failed'; message: string; retry: () => void }
  /** Nothing on the page can be trusted: the failure replaces it. */
  | { state: 'page-failed'; title: string; message: string; retry: () => void }

export interface UnreadResults {
  rows: readonly TaskRowModel[]
  failedUnread: number
  finishedUnread: number
  otherHosts?: boolean
  incomplete?: boolean
}

interface FinishedColumns {
  expanded: NormalizedExpandedColumns
  toggle: (id: TaskColumnId) => void
  pending: boolean
}

/** What a row can do. Keep each callback stable: rows are memoised on their props. */
export interface TaskRowActions {
  /** The row's button and the phone card's swipe. Resolving `false` snaps the card back. */
  archive?: ((row: TaskRowModel) => Promise<unknown>) | undefined
  togglePin?: ((row: TaskRowModel, pinned: boolean) => void) | undefined
  /** Archive or restore, from the row's Usage popover. */
  setArchived?: ((row: TaskRowModel, archived: boolean) => void) | undefined
  setRead?: ((row: TaskRowModel, read: boolean) => void) | undefined
  /** A write is on its way: the popover's actions wait. */
  busy: boolean
}

export interface FinishedEmpty {
  kind: 'search-miss' | 'archive' | 'no-tasks'
  title: string
  subtitle: string
  /** Offers to drop the search and the filters. */
  onShowAll?: (() => void) | undefined
  /** Invites the first task: a highlighted card with a New task button. */
  inviteTask?: boolean | undefined
}

interface FinishedSection {
  key: string
  heading: ReactNode
  rows: readonly TaskRowModel[]
}

export interface ResourceTableProps {
  rows: readonly TaskRowModel[]
  columns: readonly TaskColumnDefinition[]
  choices: FinishedColumns
  now: number
  onArchive: TaskRowActions['archive']
  onTogglePin: TaskRowActions['togglePin']
}
