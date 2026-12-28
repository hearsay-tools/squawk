import type { GithubItem } from '@open-mercato/cezar-api-client'

/** An issue or a pull request that a new task is for. A closed item is the same item. */
export type NewTaskItem = Pick<GithubItem, 'kind' | 'number' | 'title' | 'url'>

/** The item in a stored value, such as the state of a history entry. */
export function newTaskItemOf(value: unknown): NewTaskItem | null {
  if (typeof value !== 'object' || value === null) return null
  const { kind, number, title, url } = value as Partial<Record<keyof NewTaskItem, unknown>>
  return (kind === 'issue' || kind === 'pr') && typeof number === 'number' && typeof title === 'string' && typeof url === 'string'
    ? value as NewTaskItem
    : null
}

/** One item is one address. Its title can change. */
export const isSameItem = (a: NewTaskItem | null, b: NewTaskItem | null): boolean => a?.url === b?.url

export const itemName = ({ kind, number }: NewTaskItem): string => `${kind === 'pr' ? 'pull request' : 'issue'} #${number}`

/**
 * Which draft a form shows: the general one of its project, or that of an item in it. The saved draft
 * and the content beside it both have this one name, so the text, the files, the plan and a late
 * answer stay together. The id of a project has no colon.
 */
export function newTaskDraftId(projectId: string | null, item: NewTaskItem | null): string | null {
  return item === null ? projectId : `${projectId ?? ''}:${item.url}`
}
