/**
 * Cockpit UI Kit (`@hearsay-tools/squawk/cockpit-kit`, spike hearsay-tools/squawk#5394).
 *
 * One public entry point exposed via the browser import map so plugin screen modules share
 * the cockpit's single React instance, React Router context, ProjectScopeContext, TanStack
 * Query cache, design primitives, icons, and live-update transport.
 */
import { ApiError, errorFor } from '@/api/client-core'
import { useHealth } from '@/api/queries'
import { useHostHealth } from '@/lib/capabilities'
import { getApiBaseUrl, queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'

// ---- UI primitives (components/ui/*) -------------------------------------------------------
export { Button } from '@/components/ui/button'
export {
  Disclosure,
  DisclosureButton,
  DisclosureContent,
  DisclosureSummary,
  DisclosureTrigger,
} from '@/components/ui/disclosure'
export { Input } from '@/components/ui/input'
export { Label } from '@/components/ui/label'
export { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
export { Switch } from '@/components/ui/switch'
export { Textarea } from '@/components/ui/textarea'

// ---- Shared cockpit components (components/*) ----------------------------------------------
export { CenteredState } from '@/components/centered-state'
export { CompletionControls } from '@/components/completion-controls'
export { RelativeTime } from '@/components/data-primitives'
export { SegmentedControl } from '@/components/facet-filter'
export { HtmlReportFrame } from '@/components/html-report-frame'
export {
  FormPage,
  PageShellActionButton,
  PageShellEmptyState,
  PageShellSparseFooter,
  PageShellSplitPane,
  ReadingPage,
  SplitPage,
  TablePage,
  pageShellDensity,
  useSplitCapacity,
} from '@/components/page-shell'
export { PickerPill, PickerPillGroup, UnavailableRunnerLinks } from '@/components/picker-pill'
export { Pill } from '@/components/pill'
export type { StatusDotShape, StatusDotTone } from '@/components/status-dot'
export { TaskAccessControls } from '@/components/task-access-controls'

// ---- Ready-made screen templates -----------------------------------------------------------
export { ListDetailScreen, type ListDetailItem, type ListDetailScreenProps } from './list-detail-screen'

// ---- Icons (cockpit design icons + shared Lucide glyphs) -----------------------------------
export {
  CpuIcon,
  GithubIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  TerminalIcon,
  WorkflowIcon,
  ZapIcon,
} from '@/components/design-icons'
export { ArrowLeftIcon, ArrowUpRightIcon, CheckIcon, ChevronRightIcon, CopyIcon, EyeIcon, FileTextIcon } from 'lucide-react'

// ---- Cockpit lib helpers (router, host, labels, styling) -----------------------------------
export { agentCardPath } from '@/lib/agents-settings-path'
export { RUNNER_DEFAULT_LABEL } from '@/lib/default-labels'
export { isHostPrefixed } from '@/lib/host-context'
export { productCommand } from '@/lib/product-name'
export { Link, useActiveProjectId, useNavigate } from '@/lib/project-router'
export { ARCHIVED_STATUS, type StatusPresentation } from '@/lib/status-semantics'
export { useSearchParamsWriter } from '@/lib/use-search-params-writer'
export { cn } from '@/lib/utils'
export { modelsForRunner } from '@/routes/new-task-form'

// ---- Capabilities (generic by capability name; no feature-specific names in kit) -----------
export type CapabilityAvailability = 'unknown' | 'available' | 'disabled' | 'absent'

/** Read any registered feature capability from the cockpit's committed `/api/v1/health` snapshot. */
export function useCapabilityAvailability(name: string): CapabilityAvailability {
  const known = useHostHealth(useHealth().data)
  if (!known) return 'unknown'
  const caps = known.capabilities as Record<string, boolean | undefined> | undefined
  const flag = caps?.[name]
  if (flag === true) return 'available'
  if (flag === false) return 'disabled'
  return 'absent'
}

export function useCapabilityAvailable(name: string): boolean {
  return useCapabilityAvailability(name) === 'available'
}

// ---- Shared cockpit queries, runners, accounts, and live events ----------------------------
export { useRunnerAvailability } from '@/api/agent-accounts'
export { onWorkspaceEvent } from '@/api/global-events'
export { liveTransport, onLiveReconcile, onLiveTransport } from '@/api/live-coordinator'
export { subscribeLiveRead } from '@/api/live-reads'
export { useArtifact, useConfig, useHealth, useRunnerModels, useWorkflows } from '@/api/queries'
export { runnerPickerLabel, useResolvedRunner, useRunners } from '@/api/runners'
export { subscribeTopic } from '@/api/ws'
export { ApiError, getApiBaseUrl, queryScope }

// ---- Generic HTTP transport for plugin-owned endpoints -------------------------------------
export interface KitRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | undefined
  body?: unknown
  query?: Record<string, string | undefined> | undefined
  signal?: AbortSignal | undefined
  /** Default `'project'` prefixes `/api/v1/p/<scope>`; `'workspace'` uses `/api/v1`. */
  scope?: 'project' | 'workspace' | undefined
}

/** Build a scoped API URL for a plugin-owned route. */
export function pluginApiUrl(path: string, scope: 'project' | 'workspace' = 'project', query?: Record<string, string | undefined>): string {
  const base = getApiBaseUrl()
  const prefix = scope === 'workspace' ? `${base}/api/v1` : `${base}/api/v1/p/${encodeURIComponent(queryScope())}`
  const qs = new URLSearchParams()
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) qs.set(k, v)
    }
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return `${prefix}${path}${suffix}`
}

/** Call a plugin-owned JSON endpoint and unwrap responses into the cockpit's `ApiError` contract. */
export async function pluginApiRequest<T>(path: string, opts: KitRequestOptions = {}): Promise<T> {
  const url = pluginApiUrl(path, opts.scope ?? 'project', opts.query)
  const headers: Record<string, string> = {}
  let body: string | undefined
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }
  const res = await fetch(url, {
    method: opts.method ?? 'GET',
    headers,
    body,
    signal: opts.signal,
  })
  if (res.status === 204) return undefined as T
  if (!res.ok) throw errorFor(res.status, res.statusText, await res.text())
  return (await res.json()) as T
}
