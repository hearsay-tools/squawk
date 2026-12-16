import { pluginApiRequest } from '@hearsay-tools/squawk/cockpit-kit'
import type {
  AutomationCheck, AutomationCheckQueuedResponse, AutomationCreateResponse, AutomationLogResponse,
  AutomationResponse, AutomationRetryResponse, AutomationRunResponse, AutomationsResponse,
  CreateAutomationInput, UpdateAutomationInput,
} from '@hearsay-tools/squawk/plugin/contract/automations'

const path = (id: string) => `/automations/${encodeURIComponent(id)}`

export function getAutomations({ signal, archived }: { signal?: AbortSignal | undefined; archived?: 'include' | 'only' }) {
  return pluginApiRequest<AutomationsResponse>('/automations', { signal, query: { archived } })
}

export function createAutomation(body: CreateAutomationInput) {
  return pluginApiRequest<AutomationCreateResponse>('/automations', { method: 'POST', body })
}

export function updateAutomation(id: string, body: UpdateAutomationInput) {
  return pluginApiRequest<AutomationResponse>(path(id), { method: 'PUT', body })
}

export function deleteAutomation(id: string) {
  return pluginApiRequest<void>(path(id), { method: 'DELETE' })
}

export function setAutomationEnabled(id: string, enabled: boolean) {
  return pluginApiRequest<AutomationResponse>(`${path(id)}/${enabled ? 'enable' : 'pause'}`, { method: 'POST' })
}

export function cancelAutomation(id: string) {
  return pluginApiRequest<AutomationResponse>(`${path(id)}/cancel`, { method: 'POST' })
}

export function runAutomationNow(id: string) {
  return pluginApiRequest<AutomationRunResponse>(`${path(id)}/run`, { method: 'POST' })
}

export function checkAutomation(id: string, mode: 'preview' | 'execute') {
  return pluginApiRequest<AutomationCheckQueuedResponse>(`${path(id)}/check`, { method: 'POST', body: { mode } })
}

// A check id addresses the workspace registry, not the current project.
export function getAutomationCheck(id: string) {
  return pluginApiRequest<AutomationCheck>(`/automation-checks/${encodeURIComponent(id)}`, { scope: 'workspace' })
}

export function getAutomationLog(automationId: string, { signal }: { signal?: AbortSignal | undefined }) {
  return pluginApiRequest<AutomationLogResponse>('/automation-log', { signal, query: { automationId } })
}

export function retryAutomationReceipt(id: string) {
  return pluginApiRequest<AutomationRetryResponse>(`/automation-log/${encodeURIComponent(id)}/retry`, { method: 'POST' })
}
