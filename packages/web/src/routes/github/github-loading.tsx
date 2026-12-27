import { LoaderCircleIcon } from 'lucide-react'

import type { ComponentProps } from 'react'
import { useParams } from 'react-router'

import { CenteredState } from '@/components/centered-state'
import { TablePage, useStationPageHeading } from '@/components/page-shell'

/**
 * The GitHub tab's loading state, in its own module ON PURPOSE (same rule as ThreadLoading):
 * it is both the route's fetch-pending state and the `Suspense` fallback for the lazily-loaded
 * github chunk (routes.tsx) — and the fallback must not import anything from that chunk, or
 * the split that keeps the markdown stack off the main bundle quietly disappears.
 */
export function GithubLoading() {
  return (
    <GithubPageState
      titleScope="Loading"
      density="sparse"
      icon={<LoaderCircleIcon className="motion-safe:animate-spin" />}
      tone="neutral"
      title="Loading GitHub…"
      subtitle="Fetching open issues and pull requests."
    />
  )
}

export function GithubPageState({ titleScope, density = 'empty', ...state }: ComponentProps<typeof CenteredState> & {
  titleScope: string
  density?: 'sparse' | 'empty'
}) {
  const { n } = useParams()
  const header = useStationPageHeading({ station: 'github', titleScope })
  return (
    <TablePage route="github" density={density} headerSpacing="compact" header={n === undefined ? header : undefined}>
      <CenteredState {...state} heading={n === undefined ? 'h2' : 'h1'} />
    </TablePage>
  )
}
