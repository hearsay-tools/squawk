import { pluginApiRequest } from '@hearsay-tools/squawk/cockpit-kit';
import type {
  AutomationCheck,
  AutomationCheckQueuedResponse,
  AutomationCreateResponse,
  AutomationLogResponse,
  AutomationResponse,
  AutomationRetryResponse,
  AutomationRunResponse,
  AutomationsResponse,
  CreateAutomationInput,
  UpdateAutomationInput,
} from '@hearsay-tools/squawk/plugin/contract/automations';

export interface ReadOptions {
  signal?: AbortSignal | undefined;
}

export function getAutomations(opts?: ReadOptions & { archived?: 'include' | 'only' }): Promise<AutomationsResponse> {
  return pluginApiRequest<AutomationsResponse>('/automations', {
    signal: opts?.signal,
    query: opts?.archived ? { archived: opts.archived } : undefined,
  });
}

export function createAutomation(input: CreateAutomationInput): Promise<AutomationCreateResponse> {
  return pluginApiRequest<AutomationCreateResponse>('/automations', { method: 'POST', body: input });
}

export function updateAutomation(id: string, input: UpdateAutomationInput): Promise<AutomationResponse> {
  return pluginApiRequest<AutomationResponse>(`/automations/${encodeURIComponent(id)}`, { method: 'PUT', body: input });
}

export function setAutomationEnabled(id: string, enabled: boolean): Promise<AutomationResponse> {
  return pluginApiRequest<AutomationResponse>(`/automations/${encodeURIComponent(id)}/${enabled ? 'enable' : 'pause'}`, { method: 'POST' });
}

export function checkAutomation(id: string, mode: 'preview' | 'execute'): Promise<AutomationCheckQueuedResponse> {
  return pluginApiRequest<AutomationCheckQueuedResponse>(`/automations/${encodeURIComponent(id)}/check`, { method: 'POST', body: { mode } });
}

export function cancelAutomation(id: string): Promise<AutomationResponse> {
  return pluginApiRequest<AutomationResponse>(`/automations/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
}

export function deleteAutomation(id: string): Promise<void> {
  return pluginApiRequest<void>(`/automations/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function runAutomationNow(id: string): Promise<AutomationRunResponse> {
  return pluginApiRequest<AutomationRunResponse>(`/automations/${encodeURIComponent(id)}/run`, { method: 'POST' });
}

export function retryAutomationReceipt(receiptId: string): Promise<AutomationRetryResponse> {
  return pluginApiRequest<AutomationRetryResponse>(`/automation-log/${encodeURIComponent(receiptId)}/retry`, { method: 'POST' });
}

export function getAutomationCheck(id: string, opts?: ReadOptions): Promise<AutomationCheck> {
  return pluginApiRequest<AutomationCheck>(`/automation-checks/${encodeURIComponent(id)}`, {
    scope: 'workspace',
    signal: opts?.signal,
  });
}

export function getAutomationLog(id: string, opts?: ReadOptions): Promise<AutomationLogResponse> {
  return pluginApiRequest<AutomationLogResponse>('/automation-log', {
    query: { automationId: id },
    signal: opts?.signal,
  });
}
