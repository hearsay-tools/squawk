/**
 * The stable browser test kit API. It shares one runtime with `@hearsay-tools/squawk/cockpit-kit`.
 * The source test kit must satisfy this surface; its other exports stay private to this repository.
 */
import type { ReactElement, ReactNode } from 'react'
import type { MemoryRouterProps } from 'react-router'
import type { QueryClient } from '@tanstack/react-query'
import type { RenderResult } from '@testing-library/react'

export type CssRule = {
  /** One selector of the rule's list, whitespace-normalized, with single quotes. */
  readonly selector: string
  /** The at-rule preludes around the rule, outermost first, e.g. `@media (max-width: 767px)`. */
  readonly at: readonly string[]
  readonly declarations: Readonly<Record<string, string>>
}
/** Reads a stylesheet as rules, so a test can ask what a rule declares instead of matching source text. */
export function cssRules(css: string): CssRule[]

export interface CockpitTestState {
  projectId?: string
  capabilities?: Record<string, boolean>
  cockpitScreens?: readonly unknown[]
  health?: Record<string, unknown>
  runners?: unknown
  runnerModels?: Record<string, unknown>
  /** Provider status response. The cockpit derives availability from it and the runner registry. */
  runnerAvailability?: unknown
  config?: unknown
  workflows?: unknown
}
export function seedCockpitTestState(client: QueryClient, state: CockpitTestState): QueryClient

type Handler = (req: { url: string; method: string; body: unknown; signal: AbortSignal | null }) => unknown
export interface CockpitTestOptions extends CockpitTestState {
  initialEntries?: MemoryRouterProps['initialEntries']
  routes?: (ui: ReactNode) => ReactNode
  /** Requires an exclusive mount. Return an explicit Response for 204; undefined fails the request. */
  onPluginApi?: Handler
}
export function renderWithCockpitKit(ui: ReactElement, options?: CockpitTestOptions): RenderResult & { queryClient: QueryClient }

export function SettingsDraftScope(props: { children: ReactNode }): ReactElement

/**
 * Records each field the user types into from now on, with the text it showed at first focus, as the
 * cockpit does from its start. Call it before the test types. Returns the function that stops it.
 */
export function trackTyping(target?: Document): () => void
/**
 * True when a reload of the cockpit would lose input: a component reports it through
 * `useUnsentDraft`, or a field holds typed text that differs from what it showed at first focus.
 * The cockpit then waits with its reload.
 */
export function hasUnsentInput(root?: ParentNode): boolean
