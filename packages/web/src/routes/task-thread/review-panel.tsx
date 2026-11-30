import { useRunCacheWriter } from '@/api/use-run-cache-writer'
import { runAddress } from '@/api/run-address'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { CornerUpLeftIcon, ExternalLinkIcon, EyeIcon } from 'lucide-react'
import { CheckIcon, CopyIcon, GitPullRequestIcon } from '@/components/design-icons'
import { useEffect, useRef, useState } from 'react'

import { ApiError, continueRun, createRunPr } from '@/api/client'
import { queryKeys } from '@/api/queries'
import type { ApiRun, RunStatus } from '@open-mercato/cezar-api-client'
import { TwinkleBackdrop } from '@/components/centered-state'
import { RunDiff } from '@/components/run-diff'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toaster'
import { Link as RouterLink } from 'react-router'
import { Link } from '@/lib/project-router'
import { isSubmitShortcut } from '@/lib/use-submit-shortcut'
import { isHttpUrl } from '@/lib/utils'

import { finishTitle } from './run-actions'
import { useContinuationProvider } from './continuation-provider'
import { reviewNotesDraft, useReviewNotesDraft } from './review-notes-drafts'
import { useFinishRun } from './use-finish-run'

/**
 * The review gate (spec 009, §"Task thread" review bullet) on the new surface — Squawk's core
 * promise that nothing auto-merges. The flow is UNCHANGED from web/app.js `renderReviewPanel`;
 * only the surface is redesigned: a violet review banner, the diff as collapsible per-file
 * sections (`RunDiff` in components/run-diff.tsx),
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
      {showDiff ? <RunDiff runId={run.id} projectId={projectId} /> : null}
    </section>
  )
}

// ---- notes + exits --------------------------------------------------------------------------

function ReviewActions({ run, projectId, onResolved }: { run: ApiRun; projectId?: string | undefined; onResolved?: (() => void) | undefined }) {
  const writer = useRunCacheWriter()
  const queryClient = useQueryClient()
  const notesRef = useRef<HTMLTextAreaElement>(null)
  // The notes box stays folded until Send back asks for it: one empty text box (the composer)
  // on screen, not two competing ones. The open box and its notes outlive this panel, which
  // unmounts on every tab switch, until Send back, Accept, Draft PR or Cancel clears them
  // (hearsay-tools/squawk#4381).
  const draft = useReviewNotesDraft(run.id)
  const { notes, open: notesOpen, clear: clearDraft } = draft
  const setNotes = (next: string) => draft.update({ notes: next })
  const [notesError, setNotesError] = useState<string | null>(null)
  const [manual, setManual] = useState<string | null>(null)
  const finish = useFinishRun(run.id, {
    projectId,
    onSuccess: () => {
      clearDraft()
      onResolved?.()
    },
  })
  const continuation = useContinuationProvider(run, null, projectId)
  const invalidate = () => queryClient.invalidateQueries({ queryKey: queryKeys.runs.all })

  // Legacy send-back semantics verbatim (web/app.js `data-action="send-back"`): the notes go
  // back into the SAME session via continue, prefixed `Review feedback:` — the run leaves
  // `review`, works, and gates again. On success the status flip unmounts this panel.
  const sendBack = useMutation({
    mutationFn: async (text: string) => {
      if (!continuation.canContinue) return null
      return continueRun(runAddress(run.id, { projectId }), {
        text: `Review feedback:\n${text}`,
        runner: continuation.runnerOverride,
      })
    },
    // Capture the run's project at the start: navigation must not retarget the refresh.
    onMutate: () => runAddress(run.id, { projectId }),
    onSuccess: (result, text, address) => {
      if (result === null) return
      // Notes typed while the request ran are a new draft: only the notes that were sent clear.
      // Read the store, not this render's notes: the panel may have unmounted meanwhile.
      if (reviewNotesDraft(run.id).notes.trim() === text) clearDraft()
      void writer.invalidateAfter('continue', address)
      onResolved?.()
    },
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })

  const draftPr = useMutation({
    mutationFn: () => createRunPr(run.id, projectId),
    onSuccess: (result) => {
      toast(`Draft PR created — ${result.url}`)
      clearDraft()
      invalidate() // the run completed as done with `pullRequestUrl` — refetch shows PR ↗
      onResolved?.()
    },
    onError: (error: Error) => {
      if (error instanceof ApiError && error.manual !== undefined) setManual(error.manual)
      toast(error.message, { tone: 'danger' })
    },
  })

  const submitNotes = () => {
    if (!notesOpen) {
      draft.update({ open: true })
      // Focus only on the click that unfolds the box: a box kept open across a tab switch
      // must not steal focus when the panel mounts again.
      requestAnimationFrame(() => notesRef.current?.focus())
      return
    }
    const text = notes.trim()
    if (text.length === 0) {
      setNotesError('Write what to change first.')
      notesRef.current?.focus()
      return
    }
    setNotesError(null)
    sendBack.mutate(text)
  }

  return (
    <div data-slot="review-actions" className="flex flex-col gap-2">
      {!continuation.canContinue ? (
        <p
          id="review-provider-guidance"
          className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground"
        >
          <span>{continuation.reason}</span>
          {!continuation.providerPending ? (
            <Link
              to="/settings/agent-defaults#providers"
              className="font-medium text-foreground underline underline-offset-4"
            >
              Configure providers
            </Link>
          ) : null}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 [&_button:not([data-button-size])]:min-h-11 [&_a:not([data-button-size])]:min-h-11">
        <Button asChild variant="outline" size="sm">
          {projectId ? (
            <RouterLink to={`/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(run.id)}/changes`}><EyeIcon aria-hidden="true" />Review changes</RouterLink>
          ) : (
            <Link to={`/tasks/${run.id}/changes`}><EyeIcon aria-hidden="true" />Review changes</Link>
          )}
        </Button>
        <Button
          data-slot="review-send-back"
          variant="outline"
          size="sm"
          title={
            continuation.reason ??
            (notesOpen ? "Send the notes back into the agent's session" : 'Write notes for the agent')
          }
          aria-describedby={!continuation.canContinue ? 'review-provider-guidance' : undefined}
          aria-expanded={notesOpen}
          aria-controls={notesOpen ? 'review-notes' : undefined}
          disabled={sendBack.isPending || !continuation.canContinue}
          onClick={submitNotes}
        >
          <CornerUpLeftIcon aria-hidden="true" />
          {notesOpen ? 'Send back with notes' : 'Send back'}
        </Button>
        {isHttpUrl(run.pullRequestUrl) ? (
          // A PR already exists (agent-opened, spotted in the transcript) — a second Draft PR
          // click would open a duplicate. Legacy parity: the link replaces the button.
          // href protocol guard (#431): the URL is scraped from the agent transcript, so link
          // only for http(s) — a non-http value falls through to the Draft PR button.
          <Button asChild variant="outline" size="sm">
            <a
              data-slot="pr-link"
              href={run.pullRequestUrl}
              target="_blank"
              rel="noopener noreferrer"
              title="The PR for this task is already open"
            >
              <ExternalLinkIcon aria-hidden="true" />
              PR ↗
            </a>
          </Button>
        ) : (
          <Button
            data-slot="review-draft-pr"
            variant="outline"
            size="sm"
            title="Push the branch and open a draft PR"
            disabled={draftPr.isPending}
            onClick={() => draftPr.mutate()}
          >
            <GitPullRequestIcon aria-hidden="true" />
            Draft PR
          </Button>
        )}
        {run.finishBlocked === null ? <Button
          data-slot="review-accept"
          variant="primary"
          size="sm"
          className="[margin-inline-start:auto]"
          title={finishTitle('review')}
          disabled={finish.isPending}
          onClick={() => finish.mutate()}
        >
          <CheckIcon aria-hidden="true" />
          Accept
        </Button> : null}
      </div>
      {notesOpen ? (
        <div className="flex flex-col gap-1">
          <Textarea
            ref={notesRef}
            id="review-notes"
            data-slot="review-notes"
            aria-label="Notes for the agent"
            aria-invalid={notesError !== null || undefined}
            aria-describedby={notesError !== null ? 'review-notes-error' : undefined}
            placeholder="Notes for the agent — what should change?"
            rows={1}
            value={notes}
            onChange={(event) => {
              const next = event.target.value
              setNotes(next)
              if (notesError !== null && next.trim().length > 0) setNotesError(null)
            }}
            onKeyDown={(event) => {
              // The spec's cross-surface chord: ⌘↵ / Ctrl+↵ submit review notes. Unlike the
              // composer, plain Enter stays a newline — notes are multi-line prose, and this box
              // has no legacy Enter-sends muscle memory to keep.
              const submits = isSubmitShortcut({
                key: event.key,
                shiftKey: event.shiftKey,
                metaKey: event.metaKey,
                ctrlKey: event.ctrlKey,
                altKey: event.altKey,
                repeat: event.repeat,
                isComposing: event.nativeEvent.isComposing,
              })
              if (submits && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                submitNotes()
              }
            }}
            className="min-h-11 text-base md:text-[13px]"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            {notesError !== null ? (
              <p
                id="review-notes-error"
                data-slot="review-notes-error"
                role="alert"
                className="text-xs font-medium text-semantic-red"
              >
                {notesError}
              </p>
            ) : <span />}
            <Button
              data-slot="review-notes-cancel"
              variant="ghost"
              size="sm"
              title="Fold the notes box and drop the notes"
              onClick={() => {
                setNotesError(null)
                clearDraft()
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      {manual !== null ? <ManualMergeLine command={manual} /> : null}
    </div>
  )
}

/** The 409 fallback: the PR could not be opened, but the branch is real — show the merge
 *  command copyable, like the header's resume hint. */
function ManualMergeLine({ command }: { command: string }) {
  return (
    <button
      type="button"
      data-slot="review-manual"
      title="Copy the command"
      onClick={() => {
        void navigator.clipboard
          .writeText(command)
          .then(() => toast('Command copied to clipboard.'))
          .catch(() => toast(`Run manually: ${command}`))
      }}
      className="flex w-full min-w-0 items-center gap-1.5 rounded-sm px-1 py-0.5 text-left font-mono text-xs text-soft-foreground hover:bg-muted hover:text-foreground"
    >
      <CopyIcon className="size-3 shrink-0" aria-hidden="true" />
      <span className="truncate">manual path: {command}</span>
    </button>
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
