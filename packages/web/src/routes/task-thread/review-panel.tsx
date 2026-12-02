import { EyeIcon } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import type { ApiRun, RunStatus } from '@open-mercato/cezar-api-client'
import { runResultVersion } from '@/api/queries'
import { TwinkleBackdrop } from '@/components/centered-state'
import { RunDiff } from '@/components/run-diff'

import { ReviewActions } from './review-strip'

/**
 * The review gate (spec 009, §"Task thread" review bullet) on the new surface — Squawk's core
 * promise that nothing auto-merges. The flow is UNCHANGED from web/app.js `renderReviewPanel`;
 * only the surface is redesigned: a violet review banner, the diff as collapsible per-file
 * sections (`RunDiff` in components/run-diff.tsx), and the exits from `ReviewActions` (review-strip.tsx):
 * a notes box with ↩ Send back (`POST /continue` with the `Review feedback:` prefix
 * — legacy semantics verbatim; the box stays folded until the first Send back click, so the
 * gate never shows a second empty text box above the composer), Draft PR (`POST /pr`; 409 → the copyable `git merge` manual
 * fallback), and ✓ Accept (the shared finish action from use-finish-run.ts).
 */
export function ReviewGateBanner({
  run,
  projectId,
  onResolved,
}: {
  run: ApiRun
  projectId?: string | undefined
  onResolved?: (() => void) | undefined
}) {
  return (
    <div
      data-slot="review-banner"
      className="flex flex-col gap-2 rounded-xl border border-info/35 bg-info/10 px-3.5 py-2.5"
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <EyeIcon className="size-4 shrink-0 text-semantic-info" aria-hidden="true" />
        <p className="min-w-0 break-words text-[13px] leading-relaxed">
          <span className="font-semibold">Review the changes before anything lands.</span>{' '}
          <span className="block text-muted-foreground">
            Read the diff, send notes back, draft a PR — or accept. Nothing merges on its own.
          </span>
        </p>
      </div>
      <ReviewActions run={run} projectId={projectId} onResolved={onResolved} />
    </div>
  )
}

export function ReviewPanel({
  run,
  projectId,
  onResolved,
  showDiff = true,
}: {
  run: ApiRun
  projectId?: string | undefined
  onResolved?: (() => void) | undefined
  showDiff?: boolean
}) {
  return (
    <section data-slot="review-panel" aria-label="Review the changes" className="flex flex-col gap-2.5">
      <ReviewGateBanner run={run} projectId={projectId} onResolved={onResolved} />
      {showDiff ? <RunDiff runId={run.id} projectId={projectId} resultVersion={runResultVersion(run)} /> : null}
    </section>
  )
}

// ---- the accept celebration -----------------------------------------------------------------

/** True when the OS asks for reduced motion — the celebration renders nothing at all then
 *  (spec: "reduced-motion-safe"). False where `matchMedia` is missing (old jsdom, SSR). */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

const CELEBRATION_MS = 1500

/**
 * The brief twinkle moment when a review is accepted (spec §"Design system": lifecycle
 * surfaces may twinkle): watches the run's status and, on the review → done transition —
 * however it was triggered: the panel's ✓ Accept, the composer's Finish, a Draft PR — shows a
 * one-shot ~1.5s overlay of the brand scatter. Purely decorative (`aria-hidden`,
 * pointer-transparent); the status pill is the accessible record of what happened.
 */
export function AcceptCelebration({ status }: { status: RunStatus }) {
  const previous = useRef(status)
  const [celebrating, setCelebrating] = useState(false)

  useEffect(() => {
    const before = previous.current
    previous.current = status
    if (before !== 'review' || status !== 'done') return
    if (prefersReducedMotion()) return
    setCelebrating(true)
    const timer = setTimeout(() => setCelebrating(false), CELEBRATION_MS)
    return () => clearTimeout(timer)
  }, [status])

  if (!celebrating) return null
  return (
    <div
      data-slot="accept-celebration"
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 isolate z-40"
    >
      <TwinkleBackdrop />
      <div className="flex justify-center pt-24">
        <span className="rounded-full border border-accent-strong/30 bg-accent-strong/15 px-4 py-1.5 text-[13px] font-medium text-accent-text shadow-modal">
          ✓ Changes accepted
        </span>
      </div>
    </div>
  )
}
