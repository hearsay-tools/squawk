import type { MouseEvent } from 'react'

import type { ProjectSwitchTarget } from '@/lib/project-switch'

/** Does this click act on this window? A new-tab or new-window gesture does not. */
export function isPlainClick(event: MouseEvent): boolean {
  return !event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
}

/**
 * The click on a project's link. The link goes to `target.href` by itself, except when the target
 * must be verified first: then `onSwitchProject` navigates. `onSelectProject` hears every choice.
 */
export function followProject(event: MouseEvent, projectId: string, target: ProjectSwitchTarget, { onSwitchProject, onSelectProject }: {
  onSwitchProject?: ((projectId: string) => void) | undefined
  onSelectProject?: ((projectId: string) => void) | undefined
}): void {
  if (!isPlainClick(event)) return
  onSelectProject?.(projectId)
  if (target.verify && onSwitchProject) {
    event.preventDefault()
    onSwitchProject(projectId)
  }
}
