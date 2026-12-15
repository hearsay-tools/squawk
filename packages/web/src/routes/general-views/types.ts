import { useQuery } from '@tanstack/react-query'
import { getApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'

export interface CockpitScreenDescriptor {
  id: string
  route: string
  kind: 'list-detail'
  header: { title: string; subtitle: string }
  data: {
    listPath: string
    itemsField: string
    cursorField: string
    cursorParam: string
    search?: { param: string; placeholder: string; ariaLabel: string; maxLength?: number }
    live?: { topicPrefix: string; statePath?: string; pollIntervalMs?: number }
  }
  row: {
    idField: string
    keyTemplate?: string
    titleField: string
    fallbackTitleField?: string
    secondaryTextField?: string
    secondaryLinkTemplate?: string
    timestampField?: string
    timestampPrefix?: string
    badge?: { countField: string; min?: number; suffix: string }
    icon?: 'file-text' | 'activity' | 'zap' | 'list'
  }
  detail: {
    kind: 'html-document'
    contentPathTemplate: string
    downloadPathTemplate?: string
    openFullLabel?: string
    taskLinkTemplate?: string
  }
  empty: {
    title: string
    description: string
    searchTitle: string
    searchDescription: string
    actionLabel?: string
    actionTo?: string
  }
}

export type GenericRow = Record<string, unknown>

export function interpolate(template: string, row: GenericRow, encode = false): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    const raw = row[key]
    const text = raw === null || raw === undefined ? '' : String(raw)
    return encode ? encodeURIComponent(text) : text
  })
}

export function fieldText(row: GenericRow, field?: string, fallback?: string): string {
  const primary = field ? row[field] : undefined
  if (typeof primary === 'string' && primary.trim() !== '') return primary
  const second = fallback ? row[fallback] : undefined
  return typeof second === 'string' ? second : ''
}

export function useCockpitScreen(screenId: string) {
  return useQuery({
    queryKey: ['cockpit-screens'],
    queryFn: async (): Promise<CockpitScreenDescriptor[]> => {
      const response = await fetch(`${getApiBaseUrl()}/api/v1/cockpit/screens`)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const json = (await response.json()) as { screens?: CockpitScreenDescriptor[] }
      return Array.isArray(json.screens) ? json.screens : []
    },
    staleTime: 30_000,
    select: (screens) => screens.find((screen) => screen.id === screenId) ?? null,
  })
}
