import { useQueryClient } from '@tanstack/react-query'
import { queryKeys, workspaceQueryKeys } from '@/api/query-keys'
import { useResolvedRunner as useCockpitRunner } from '@/api/runners'
import { ApiError } from '@/api/client-core'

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
export { SegmentedControl } from '@/components/facet-filter'
export {
  FormPage,
  PageShellActionButton,
  PageShellSparseFooter,
  ReadingPage,
  TablePage,
  pageShellDensity,
} from '@/components/page-shell'
export { PickerPill, PickerPillGroup, UnavailableRunnerLinks } from '@/components/picker-pill'
export { Pill } from '@/components/pill'
export { spawnGrantDraft, type HopDraft, type HopKey, type SpawnGrantDraft, type WorkspaceKindsChoice } from '@/components/spawn-grant-draft'
export { SpawnGrantLayers, type SpawnGrantLayersProps } from '@/components/spawn-grant-layers'
export type { StatusDotShape, StatusDotTone } from '@/components/status-dot'
export { TaskAccessControls } from '@/components/task-access-controls'

// ---- Icons (cockpit design icons + shared Lucide glyphs) -----------------------------------
export {
  CpuIcon,
  GithubIcon,
  PlusIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
  TerminalIcon,
  WorkflowIcon,
  ZapIcon,
} from '@/components/design-icons'
export { CheckIcon, CopyIcon, InfoIcon, SendIcon } from 'lucide-react'

// ---- Cockpit lib helpers (router, host, labels, styling) -----------------------------------
export { agentCardPath } from '@/lib/agents-settings-path'
export { RUNNER_DEFAULT_LABEL } from '@/lib/default-labels'
export { isHostPrefixed } from '@/lib/host-context'
export { relativeIn } from '@/lib/format-relative'
export { productCommand } from '@/lib/product-name'
export { Link, useActiveProjectId, useNavigate } from '@/lib/project-router'
export { ARCHIVED_STATUS, type StatusPresentation } from '@/lib/status-semantics'
export { cn } from '@/lib/utils'
export { modelsForRunner } from '@/lib/runner-models'

// ---- Capabilities (generic by capability name; no feature-specific names in kit) -----------
export { useCapabilityAvailability, useCapabilityAvailable, type CapabilityAvailability } from '@/lib/capabilities'

// ---- Shared cockpit queries, runners, accounts, and live events ----------------------------
export { useRunnerAvailability } from '@/api/agent-accounts'
export { onWorkspaceEvent } from '@/api/global-events'
export { onLiveReconcile } from '@/api/live-coordinator'
export { useConfig, useRunnerModels, useWorkflows } from '@/api/queries'
export { runnerPickerLabel, useRunners } from '@/api/runners'
// A stored runner may resolve to another registered runner after discovery.
export const useResolvedRunner: typeof import('./public').useResolvedRunner = useCockpitRunner
export { ApiError }

// ---- Generic HTTP transport for plugin-owned endpoints -------------------------------------
export { pluginApiRequest, type KitRequestOptions } from './plugin-api'
export { ListDetailScreen } from './list-detail-screen'
export type { ListDetailFrame, ListDetailItem, ListDetailPage, ListDetailScreenProps, ListDetailSlots } from './public'

export type { PluginComponentProps } from './public'

// ---- Embedded settings and project registry refresh --------------------------------------
export { Badge } from '@/components/ui/badge'
export { toast } from '@/components/ui/toaster'
export { sameJson, useSavedDraft } from '@/lib/saved-draft'
export { useUnsentDraft } from '@/lib/version-reload'
export { useSavedCue } from '@/routes/settings/save-cue'
export { SettingsField } from '@/routes/settings/settings-field'
export { ImplicitSubmit, useSettingsDraft } from '@/routes/settings/settings-save-bar'

export function useInvalidateCockpitQueries() {
  const client = useQueryClient()
  const runs = queryKeys.runs.all
  return (key: 'projects' | 'runs' | 'config') => {
    if (key === 'config') {
      return client.invalidateQueries({ predicate: (query) => query.queryKey.length === 2 && query.queryKey[1] === 'config' })
    }
    return client.invalidateQueries({ queryKey: key === 'runs' ? runs : workspaceQueryKeys.projects })
  }
}
