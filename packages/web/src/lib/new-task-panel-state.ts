import type { PendingAttachment } from '@/components/composer/composer-attachments'
import type { PendingPlan } from '@/routes/new-task-plan'

export type NewTaskPanelScope = { hostId: string | null; projectId: string }

export type PanelPluginChoice = { label: string; state: 'chosen' | 'absent' | 'review'; on: boolean; description?: unknown }

type PanelEntry = {
  attachments: PendingAttachment[]
  plan: PendingPlan | null
  error: string | null
  pluginOptions: Record<string, PanelPluginChoice>
}

const entries = new Map<string, PanelEntry>()
const EMPTY_ATTACHMENTS: PendingAttachment[] = []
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

export function readNewTaskPanelAttachments(scope: NewTaskPanelScope): PendingAttachment[] {
  return entries.get(newTaskPanelKey(scope))?.attachments ?? EMPTY_ATTACHMENTS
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

export function claimPanelStart(scope: NewTaskPanelScope): boolean {
  const key = newTaskPanelKey(scope)
  if (starts.has(key)) return false
  starts.add(key)
  return true
}

export function finishPanelStart(scope: NewTaskPanelScope): void {
  starts.delete(newTaskPanelKey(scope))
}

export function hasPanelUnsentInput(): boolean {
  return [...entries.values()].some((entry) => entry.attachments.length > 0 || entry.plan !== null)
}

