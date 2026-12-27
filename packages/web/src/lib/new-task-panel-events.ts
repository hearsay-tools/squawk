export const OPEN_NEW_TASK_PANEL_EVENT = 'cez:open-new-task-panel'

export type NewTaskPanelRequest = {
  projectId?: string | null
  reference?: string
}

export function openNewTaskPanel(request: NewTaskPanelRequest = {}): boolean {
  return !window.dispatchEvent(new CustomEvent<NewTaskPanelRequest>(OPEN_NEW_TASK_PANEL_EVENT, { detail: request, cancelable: true }))
}
