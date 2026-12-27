import type { PendingAttachment } from '@/components/composer/composer-attachments'
import type { PendingPlan } from '@/routes/new-task-plan'
import { getActiveHostId } from '@/lib/host-context'

export type NewTaskPanelScope = { hostId: string | null; projectId: string }

type PanelEntry = {
  attachments: PendingAttachment[]
  plan: PendingPlan | null
  error: string | null
  pluginOptions: Record<string, boolean>
}

const entries = new Map<string, PanelEntry>()
const listeners = new Set<() => void>()
const starts = new Set<string>()

export function newTaskPanelKey(scope: NewTaskPanelScope): string {
  return `${scope.hostId ?? 'local'}:${scope.projectId}`
}

export function readNewTaskPanel(scope: NewTaskPanelScope): PanelEntry {
  const key = newTaskPanelKey(scope)
  const current = entries.get(key)
  if (current) return { ...current, attachments: [...current.attachments] }
  return { attachments: [], plan: null, error: null, pluginOptions: {} }
}

function write(scope: NewTaskPanelScope, next: PanelEntry): void {
  entries.set(newTaskPanelKey(scope), { ...next, attachments: [...next.attachments] })
  listeners.forEach((listener) => listener())
}

export function updateNewTaskPanel(scope: NewTaskPanelScope, patch: Partial<PanelEntry>): void {
  write(scope, { ...readNewTaskPanel(scope), ...patch })
}

export function clearNewTaskPanel(scope: NewTaskPanelScope): void {
  entries.delete(newTaskPanelKey(scope))
  listeners.forEach((listener) => listener())
}

export function subscribeNewTaskPanel(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function panelStartKey(scope: NewTaskPanelScope, revision: number): string {
  return `${newTaskPanelKey(scope)}:${revision}`
}

export function claimPanelStart(scope: NewTaskPanelScope, _revision: number): boolean {
  const key = newTaskPanelKey(scope)
  if (starts.has(key)) return false
  starts.add(key)
  return true
}

export function finishPanelStart(scope: NewTaskPanelScope, _revision: number): void {
  starts.delete(newTaskPanelKey(scope))
}

export function hasPanelUnsentInput(): boolean {
  return [...entries.values()].some((entry) => entry.attachments.length > 0 || entry.plan !== null)
}

export function activePanelHostId(): string | null {
  return getActiveHostId()
}
