/**
 * The browser API. Keep UI implementation dependencies private. The source kit must satisfy this surface.
 *
 * In the cockpit, the page supplies every library. To typecheck and test a plugin, its author installs
 * `react`, `react-dom`, `react-router`, `@tanstack/react-query` and, for the test kit,
 * `@testing-library/react`, in the versions the cockpit is built with. Squawk declares none of them,
 * so `hsq plugins check` compares the versions, not npm.
 */
import type { ComponentProps, ReactElement, ReactNode, Ref } from 'react'
import type { LinkProps, NavigateFunction } from 'react-router'
import type { ConfigResponse, RunnerModelCatalogResponse } from '@hearsay-tools/squawk/plugin/contract/workspace'
import type { RunnerModelPreset, RunnersResponse } from '@hearsay-tools/squawk/plugin/contract/runners'
import type { ConfiguredSpawnGrant } from '@hearsay-tools/squawk/plugin/contract/spawn-grant'
import type { WorkflowsResponse } from '@hearsay-tools/squawk/plugin/contract/workflows'

type View<P> = (props: P) => ReactNode
type Toggle = { open?: boolean; defaultOpen?: boolean; onOpenChange?: (open: boolean) => void; disabled?: boolean }
type ButtonProps = ComponentProps<'button'> & {
  variant?: 'primary' | 'contrast' | 'outline' | 'ghost' | 'danger-ghost'
  size?: 'default' | 'sm' | 'icon' | 'icon-sm' | 'block'
  asChild?: boolean
}
export const Button: View<ButtonProps>
export const Disclosure: View<ComponentProps<'div'> & Toggle>
export const DisclosureButton: View<ComponentProps<'button'> & { open: boolean; controls?: string }>
export const DisclosureContent: View<ComponentProps<'div'>>
export const DisclosureSummary: View<ComponentProps<'summary'>>
export const DisclosureTrigger: View<ComponentProps<'button'>>
export const Input: View<ComponentProps<'input'>>
export const Label: View<ComponentProps<'label'>>
export const Select: View<Toggle & { children?: ReactNode; value?: string; defaultValue?: string; onValueChange?: (value: string) => void; name?: string; required?: boolean }>
export const SelectContent: View<ComponentProps<'div'> & { position?: 'item-aligned' | 'popper'; align?: 'start' | 'center' | 'end' }>
export const SelectItem: View<ComponentProps<'div'> & { value: string; disabled?: boolean }>
export const SelectTrigger: View<ComponentProps<'button'>>
export const SelectValue: View<ComponentProps<'span'> & { placeholder?: ReactNode }>
export const Switch: View<ComponentProps<'button'> & { checked?: boolean; defaultChecked?: boolean; onCheckedChange?: (value: boolean) => void }>
export const Textarea: View<ComponentProps<'textarea'>>

export type StatusDotShape = 'filled' | 'ring' | 'workers'
export type StatusDotTone = 'success' | 'pending' | 'danger' | 'accent' | 'info' | 'running' | 'neutral'
export interface StatusPresentation {
  category: 'execution' | 'attention' | 'review' | 'archive' | 'capability'
  label: string
  tone: StatusDotTone
  shape: StatusDotShape
  pulse: boolean
}
export const ARCHIVED_STATUS: StatusPresentation
export const Pill: View<ComponentProps<'span'> & { dot?: StatusDotTone; shape?: StatusDotShape; pulse?: boolean }>
export const CenteredState: View<{
  icon: ReactNode; title: string; subtitle?: string; children?: ReactNode; actions?: ReactNode
  backdrop?: boolean; heading?: 'h1' | 'h2'; tone?: 'neutral' | 'primary' | 'danger'; className?: string
}>
type Density = 'empty' | 'sparse' | 'full'
export function pageShellDensity(count: number, sparseLimit?: number): Density
type Page = View<{
  route: string; density: Density; children?: ReactNode; className?: string; bodyClassName?: string
  header?: {
    title: ReactNode; scope?: ReactNode; subtitle?: ReactNode; status?: ReactNode; primaryAction?: ReactNode
    secondaryActions?: ReactNode; headerExtra?: ReactNode; headerRef?: Ref<HTMLElement>; headerSlot?: string
    scopeSlot?: string; subtitleSlot?: string; hideScopeOnMobile?: boolean; hideSubtitleOnMobile?: boolean
    fullWidthActionsOnMobile?: boolean
  }
  headerSpacing?: 'default' | 'compact' | 'none'; fillHeight?: boolean; flushPadding?: boolean
  beforeHeader?: ReactNode; emptyState?: ReactNode; sparseFooter?: ReactNode; rootRef?: Ref<HTMLDivElement>
  rootProps?: Record<string, string | boolean | undefined>
}>
export const TablePage: Page
export const ReadingPage: Page
export const FormPage: Page
export const PageShellActionButton: View<Omit<ButtonProps, 'size'>>
export const PageShellSparseFooter: View<{ summary: ReactNode; actions?: ReactNode; slot?: string; className?: string }>
export const PickerPillGroup: View<{ children: ReactNode; fill?: string }>
export const PickerPill: View<{
  slot: string; ariaLabel: string; label: ReactNode; value: string; onPick: (value: string) => void
  options: readonly { value: string; label: string; desc?: string }[]; disabled?: boolean; choicesDisabled?: boolean
  readOnly?: boolean; hint?: string; disabledHint?: string; status?: string; searchPlaceholder?: string
  icon?: ReactNode; fieldLabel?: boolean; footer?: ReactNode; onOpenChange?: (open: boolean) => void
}>
export function SegmentedControl<T extends string>(props: {
  slot: string; label: string; value: string; options: readonly { value: T; label: string; disabled?: boolean; title?: string }[]
  onChange: (value: T) => void; size?: 'compact' | 'touch'
}): ReactElement
export const UnavailableRunnerLinks: View<{ uninstalled: readonly string[]; signedOut: readonly string[] }>
type Icon = View<ComponentProps<'svg'> & { size?: number | string }>
export const CheckIcon: Icon, CopyIcon: Icon, InfoIcon: Icon, SendIcon: Icon, CpuIcon: Icon, GithubIcon: Icon,
  PlusIcon: Icon, RefreshCwIcon: Icon, SlidersHorizontalIcon: Icon, TerminalIcon: Icon, WorkflowIcon: Icon, ZapIcon: Icon

type Controls<T> = T & { disabled?: boolean; embedded?: boolean; onChange: (patch: Partial<T>) => void }
export const CompletionControls: View<Controls<{ archiveWhenDone: boolean; autoMergePr: boolean }> & { disabledReason?: string }>
type Availability = 'available' | 'absent' | 'unknown'
export const TaskAccessControls: View<Controls<{ allowWorkers: boolean; allowMessaging: boolean }> & {
  describedBy?: string; workers?: Availability; conversations?: Availability
}>
export type WorkspaceKindsChoice = 'both' | 'shared' | 'owned-isolated' | 'none'
export type HopKey = 'hop1' | 'hop2' | 'hop3'
export type HopDraft = Readonly<{ kinds: WorkspaceKindsChoice; live: string }>
export type SpawnGrantDraft = Readonly<Record<HopKey, HopDraft>>
export type SpawnGrantLayersProps = {
  draft: SpawnGrantDraft; errors: Partial<Record<HopKey, string>>; disabled?: boolean; onChange: (next: SpawnGrantDraft) => void
}
export const SpawnGrantLayers: View<SpawnGrantLayersProps>
export const spawnGrantDraft: Readonly<{
  DEFAULT_SPAWN_GRANT: ConfiguredSpawnGrant; FAMILY_CREATION_CAP: number; MAX_LIVE_WORKERS: number
  draftToGrant(draft: SpawnGrantDraft): { grant?: ConfiguredSpawnGrant; errors: Partial<Record<HopKey, string>> }
  effectiveDepthSummary(grant: ConfiguredSpawnGrant): string
  grantToDraft(grant: ConfiguredSpawnGrant): SpawnGrantDraft
  isDefaultSpawnGrant(grant: ConfiguredSpawnGrant): boolean
  sameSpawnGrant(a: ConfiguredSpawnGrant, b: ConfiguredSpawnGrant): boolean
  updateHopKinds(draft: SpawnGrantDraft, key: HopKey, next: WorkspaceKindsChoice): SpawnGrantDraft
  updateHopLive(draft: SpawnGrantDraft, key: HopKey, live: string): SpawnGrantDraft
}>
export const RUNNER_DEFAULT_LABEL: string
export function agentCardPath(runner: string): string
export function modelsForRunner(runner: string, runners: RunnersResponse | undefined, catalog?: RunnerModelCatalogResponse,
  customIds?: readonly (string | null | undefined)[]): readonly RunnerModelPreset[]
export function runnerPickerLabel(runners: RunnersResponse | undefined, id: string): string
type Query<T> = { data: T | undefined; isPending: boolean; isSuccess: boolean; isLoading: boolean; isFetching: boolean; isError: boolean; error: Error | null; refetch(): Promise<unknown> }
export function useConfig(projectId?: string, enabled?: boolean): Query<ConfigResponse>
export function useResolvedRunner(stored: string): { runner: string; ready: boolean }
export function useRunnerAvailability(projectId?: string): {
  runners: string[]; signedOut: string[]; uninstalled: string[]
  accounts: readonly { provider: string; id: string; label: string; configDir?: string | undefined; isDefault?: boolean | undefined }[]
  accountFor(runner: string, picked: string | null | undefined): string | null
  readyOn(runner: string, accountId: string | undefined): boolean
  runnersOn(accountOf: (runner: string) => string | undefined): { runners: string[]; signedOut: string[] }
}
export function useRunnerModels(runner: string, enabled?: boolean, profileId?: string | null): Query<RunnerModelCatalogResponse>
export function useRunners(): Query<RunnersResponse>
export function useWorkflows(): Query<WorkflowsResponse>
export const Link: View<LinkProps & { ref?: Ref<HTMLAnchorElement> }>
export function useNavigate(): NavigateFunction
export function useActiveProjectId(): string | null
export function cn(...values: (string | boolean | null | undefined | Record<string, unknown>)[]): string
export function relativeIn(fromMs: number, toMs: number): string
export function productCommand(): string
export function isHostPrefixed(): boolean
export type CapabilityAvailability = Availability | 'disabled'
export function useCapabilityAvailability(name: string): CapabilityAvailability
export function useCapabilityAvailable(name: string): boolean
export function onLiveReconcile(listener: (signal: AbortSignal, periodic: boolean) => void | Promise<void>): () => void
export function onWorkspaceEvent(listener: (name: string, payload: unknown) => void): () => void
export class ApiError extends Error {
  constructor(status: number, message: string)
  readonly status: number
  readonly code?: string | undefined
}
export interface KitRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | undefined
  body?: unknown
  query?: Record<string, string | undefined> | undefined
  signal?: AbortSignal | undefined
  /** Default 'project' prefixes /api/v1/p/<scope>; 'workspace' uses /api/v1. */
  scope?: 'project' | 'workspace' | undefined
}
export function pluginApiRequest<T>(path: string, opts?: KitRequestOptions): Promise<T>

export interface ListDetailItem {
  id: string
  title: string
  subtitle?: string
  subtitleTo?: string
  createdAt?: string
  versionCount?: number
  /** Stable across replacement versions. Defaults to id. */
  previewKey?: string
  artifactRef?: { runId: string; artifactId: string }
}
export interface ListDetailPage<T extends ListDetailItem = ListDetailItem> {
  items: T[]
  nextCursor?: string | null
}
export interface ListDetailFrame {
  type: 'snapshot' | 'content' | 'metadata'
  epoch: string
  generation: number
  metadataGeneration: number
  [key: string]: unknown
}
export type ListDetailSlots = Partial<Record<
  'content' | 'list' | 'row' | 'title' | 'versionCount' | 'clearSearch' | 'previewPane' | 'previewSelect' |
  'previewOpen' | 'previewMeta' | 'previewVersionCount' | 'openCue', string>>
export interface ListDetailScreenProps<T extends ListDetailItem = ListDetailItem> {
  route: string
  title: string
  subtitle?: ReactNode
  capability?: string
  fetchPage: (q: string, before: string | undefined, signal: AbortSignal) => Promise<ListDetailPage<T>>
  fetchDetail?: (item: T, signal: AbortSignal) => Promise<string | null>
  openTo?: (item: T) => string
  openState?: (item: T) => unknown
  /** The current project id is appended to the prefix. */
  liveTopicPrefix?: string
  /** Project-relative API path, e.g. /notes/state. */
  liveStatePath?: string
  /** Apply absolute field values rather than deltas; frames may be replayed over a pending page. */
  patchItemMetadata?: (item: T, frame: ListDetailFrame) => T
  slots?: ListDetailSlots
  itemIdAttribute?: `data-${string}`
  subtitleLinkClassName?: string
  listAriaLabel?: string
  loadMoreLabel?: string
  sparseSummary?: (count: number, canPreview: boolean) => ReactNode
  emptyState?: { title: string; description?: ReactNode; actions?: ReactNode }
  noMatchesTitle?: string
  errorTitle?: string
  loadingText?: string
  searchAriaLabel?: string
  searchPlaceholder?: string
  searchMaxLength?: number
  previewTitle?: (item: T) => string
  previewErrorTitle?: string
  timePrefix?: string
}
export function ListDetailScreen<T extends ListDetailItem>(props: ListDetailScreenProps<T>): ReactElement

/** Values supplied by the owning cockpit frame, not by the module loader. */
export type PluginComponentProps = {
  projectId: string | null
  runId?: string
  payload?: Record<string, unknown>
  /** Task dialogs only. Do not offer submission until the action refresh completes. */
  refreshing?: boolean
  onClose?: () => void
}

export const Badge: View<ComponentProps<'span'> & { variant?: 'secondary' | 'default' | 'destructive' | 'outline' | 'ghost' | 'link' }>
export const SettingsField: View<{
  title: string; hint: string; wide?: boolean; children?: ReactNode; more?: ReactNode; saved?: boolean
  reportsDirty?: boolean; controlId?: string; hintId?: string; slot?: string; action?: ReactNode; toggle?: ReactNode
}>
export function ImplicitSubmit(): ReactElement
export function useSettingsDraft(draft: {
  dirty: boolean; invalid?: boolean; busy?: boolean; holdsReload?: boolean; save(): Promise<unknown>; discard(): void
}): void
export function toast(message: string, opts?: { tone: 'danger' }): void
export function sameJson<T>(a: T, b: T): boolean
export function useSavedCue(): { saved: boolean; flash: () => void }
export function useSavedDraft<T>(saved: T, equal?: (a: T, b: T) => boolean): [T, (next: import('react').SetStateAction<T>) => void]
export function useUnsentDraft(unsent: boolean): void
export function useInvalidateCockpitQueries(): (key: 'projects' | 'runs' | 'config') => Promise<void>
