import { GLOBAL_AGENTS_PATH } from '@/lib/agents-settings-path'
import { useDecisionMutation, useMutationErrorToast } from '@/lib/decision-write'
import { useRunCacheWriter } from '@/api/use-run-cache-writer'
import { runAddress, type RunAddress } from '@/api/run-address'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { CornerUpLeftIcon, ExternalLinkIcon, EyeIcon } from 'lucide-react'
import { CheckIcon, CopyIcon, GitPullRequestIcon } from '@/components/design-icons'
import { useRef, useState } from 'react'

import { observedResult } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { ApiError, continueRun, createRunPr } from '@/api/client'
import { isStaleResult, namingStaleTask } from '@/lib/stale-result'
import { runTitle } from '@/lib/task-groups'
import { useHostScope } from '@/api/project-scope-context'
import { queryKeys, useProjectForge } from '@/api/queries'
import { remoteWrite } from '@/api/query-keys'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { DiffStat } from '@/components/data-primitives'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toaster'
import { draftPrForgeReason } from '@/lib/git-actions'
import { prNumber } from '@/lib/tasks-table'
import { HostLink, Link, useActiveProjectId } from '@/lib/project-router'
import { isChordSubmit } from '@/lib/use-submit-shortcut'
import { cn, isHttpUrl } from '@/lib/utils'

import { finishTitle } from './run-actions'
import { useContinuationProvider } from './continuation-provider'
import { reviewEvidence } from './review-gate'
import { reviewDraftKey, reviewNotesDraft, useReviewNotesDraft } from './review-notes-drafts'
import { useFinishRun } from './use-finish-run'

/**
 * The review decision strip (hearsay-tools/squawk#4375): one slim bar the task layout pins to
 * the bottom of every task tab while `showsReviewGate` holds, so Accept stays in one place on
 * Session, Changes, Commits and Files. It shows the evidence (diff size and check results) and the
 * gate's exits. Below `md` only the exits show. The Send back notes live in
 * `review-notes-drafts.ts`, so they survive every tab switch.
 */
export function ReviewStrip({ run, projectId }: { run: ApiRun; projectId?: string | undefined }) {
  const evidence = reviewEvidence(run)
  return (
    <section
      data-slot="review-strip"
      aria-label="Review the changes"
      className="sticky bottom-0 z-20 shrink-0 border-t border-info/35 bg-background"
    >
      <div className="flex flex-col gap-2 bg-info/10 px-4 py-2 md:flex-row md:items-start md:gap-4 md:px-9">
        <p
          data-slot="review-evidence"
          className="flex min-h-tap min-w-0 shrink-0 items-center gap-2 text-xs text-muted-foreground max-md:hidden"
        >
          <EyeIcon className="size-4 shrink-0 text-semantic-info" aria-hidden="true" />
          <span className="font-semibold text-foreground">Needs review</span>
          {evidence.diff ? (
            <span data-slot="review-evidence-diff" className="flex items-center gap-1.5">
              <span aria-hidden="true">·</span>
              {evidence.diff.files} {evidence.diff.files === 1 ? 'file' : 'files'}
              <DiffStat stat={evidence.diff} />
            </span>
          ) : null}
          {evidence.checks ? (
            <span
              data-slot="review-evidence-checks"
              className={cn('flex items-center gap-1.5', evidence.checks.failed && 'font-medium text-semantic-red')}
            >
              <span aria-hidden="true">·</span>
              {evidence.checks.label}
            </span>
          ) : null}
        </p>
        <div className="min-w-0 flex-1">
          <ReviewActions run={run} projectId={projectId} reviewLink={false} />
        </div>
      </div>
    </section>
  )
}

// ---- notes + exits --------------------------------------------------------------------------

/**
 * The review gate's exits: Send back with its notes box, Draft PR (or the open PR's link) and
 * Accept. The review strip and `ReviewGateBanner` both render it. `reviewLink` adds the
 * `Review changes` link to the Changes tab; the strip leaves it out because the tab row is in view.
 */
export function ReviewActions({ run, projectId, onResolved, reviewLink = true }: {
  run: ApiRun
  projectId?: string | undefined
  onResolved?: (() => void) | undefined
  reviewLink?: boolean
}) {
  const mutate = useDecisionMutation()
  const reportError = useMutationErrorToast()
  const writer = useRunCacheWriter()
  const notesRef = useRef<HTMLTextAreaElement>(null)
  // The notes box stays folded until Send back asks for it: one empty text box (the composer)
  // on screen, not two competing ones. The open box and its notes outlive this panel, which
  // unmounts on every tab switch, until Send back, Accept, Draft PR or Cancel clears them
  // (hearsay-tools/squawk#4381).
  const draftKey = useReviewDraftKey(run.id, projectId)
  const draft = useReviewNotesDraft(draftKey)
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
  // The task's own project forge, the same input the Changes toolbar reads (hearsay-tools/squawk#4684).
  const draftPrReason = draftPrForgeReason(useProjectForge(projectId).forge)
  const hostId = useHostScope()
  const address = runAddress(run.id, { projectId, hostId })
  const refreshTask = useRefreshAfterPr(address)

  // Legacy send-back semantics verbatim (web/app.js `data-action="send-back"`): the notes go
  // back into the SAME session via continue, prefixed `Review feedback:` — the run leaves
  // `review`, works, and gates again. On success the status flip unmounts this panel.
  const sendBack = useMutation({
    ...remoteWrite(address),
    mutationFn: async ({ text, expectedResult }: { text: string; expectedResult: string }) => {
      if (!continuation.canContinue) return null
      return namingStaleTask(runTitle(run), continueRun(address, {
        expectedResult,
        text: `Review feedback:\n${text}`,
        runner: continuation.runnerOverride,
      }))
    },
    // Capture the run's project at the start: navigation must not retarget the refresh.
    onMutate: () => address,
    onSuccess: (result, { text }, address) => {
      if (result === null) return
      // Notes typed while the request ran are a new draft: only the notes that were sent clear.
      // Read the store, not this render's notes: the panel may have unmounted meanwhile.
      if (reviewNotesDraft(draftKey).notes.trim() === text) clearDraft()
      void writer.invalidateAfter('continue', address)
      onResolved?.()
    },
    onError: (error, _input, address) => {
      reportError(error)
      if (isStaleResult(error) && address) void writer.invalidateAfter('continue', address)
    },
  })

  const draftPr = useMutation({
    ...remoteWrite(address),
    mutationFn: () => createRunPr(address),
    onSuccess: (result) => {
      toast(`Draft PR created — ${result.url}`)
      clearDraft()
      // the run completed as done with `pullRequestUrl` — refetch shows PR ↗
      void refreshTask()
      onResolved?.()
    },
    onError: (error: Error) => {
      if (error instanceof ApiError && error.manual !== undefined) setManual(error.manual)
      reportError(error)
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
    mutate(sendBack, { text, expectedResult: observedResult(run) })
  }

  return (
    <div data-slot="review-actions" className="flex flex-col gap-2">
      {!continuation.canContinue ? (
        // While providers load, the reason stays for screen readers only: a visible line would
        // grow the dock for a state that usually lasts a moment (hearsay-tools/squawk#4944).
        // The disabled Send back button and its title carry it for sighted users.
        <p
          id="review-provider-guidance"
          data-slot="review-provider-guidance"
          className={continuation.providerPending
            ? 'sr-only'
            : 'flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground'}
        >
          <span>{continuation.reason}</span>
          {!continuation.providerPending ? (
            <HostLink
              to={GLOBAL_AGENTS_PATH}
              className="font-medium text-foreground underline underline-offset-4"
            >
              Configure providers
            </HostLink>
          ) : null}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 [&_button:not([data-button-size])]:min-h-tap [&_a:not([data-button-size])]:min-h-tap">
        {reviewLink ? <Button asChild variant="outline" size="sm">
          {projectId ? (
            <HostLink to={`/p/${encodeURIComponent(projectId)}/tasks/${encodeURIComponent(run.id)}/changes`}><EyeIcon aria-hidden="true" />Review changes</HostLink>
          ) : (
            <Link to={`/tasks/${run.id}/changes`}><EyeIcon aria-hidden="true" />Review changes</Link>
          )}
        </Button> : null}
        <Button
          data-slot="review-send-back"
          variant="outline"
          size="sm"
          title={
            continuation.reason ??
            (notesOpen ? "Send the notes back into the agent's session" : 'Write notes for the agent')
          }
          aria-describedby={!continuation.canContinue ? 'review-provider-guidance' : undefined}
          aria-busy={continuation.providerPending || undefined}
          aria-expanded={notesOpen}
          aria-controls={notesOpen ? 'review-notes' : undefined}
          disabled={sendBack.isPending || !continuation.canContinue}
          onClick={submitNotes}
        >
          <CornerUpLeftIcon aria-hidden="true" />
          {notesOpen ? 'Send back with notes' : 'Send back'}
        </Button>
        <DraftPrControl run={run} pending={draftPr.isPending} reason={draftPrReason} onDraft={() => mutate(draftPr, undefined)} />
        {run.finishBlocked === null ? <Button
          data-slot="review-accept"
          variant="primary"
          size="sm"
          className="[margin-inline-start:auto]"
          title={finishTitle('review')}
          disabled={finish.isPending}
          onClick={() => mutate(finish, undefined)}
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
            data-persisted-draft=""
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
              if (isChordSubmit(event)) {
                event.preventDefault()
                submitNotes()
              }
            }}
            className="max-h-[min(24dvh,180px)] min-h-tap overflow-y-auto overscroll-contain text-base md:text-[13px]"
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

/** The PR this task opened, when the record has one with an http(s) URL: the `pullRequestUrl`
 *  scalar, else the first `created` entry in `pullRequests`. A `declared` entry is a PR the task
 *  only talks about (for example one it reviews), so it never hides Draft PR. Only http(s) URLs
 *  count (open-mercato/cezar#431): the URL can come from the agent transcript. */
export function ownOpenPullRequest(run: ApiRun): { url: string; number: string | null } | undefined {
  if (isHttpUrl(run.pullRequestUrl)) return { url: run.pullRequestUrl, number: prNumber(run.pullRequestUrl) }
  const created = run.pullRequests?.find((pr) => pr.source === 'created' && isHttpUrl(pr.url))
  return created?.url ? { url: created.url, number: String(created.number) } : undefined
}

/** Draft PR, or the open PR's link once the record has one. `reason` is the task project's forge
 *  refusal, the Changes toolbar's own (`draftPrForgeReason`); while it is unknown the button stays
 *  enabled and the server's refusal says why. */
function DraftPrControl({ run, pending, reason, onDraft }: {
  run: ApiRun
  pending: boolean
  reason: string | undefined
  onDraft: () => void
}) {
  const open = ownOpenPullRequest(run)
  // A PR already exists: a second Draft PR click would open a duplicate, so the link replaces it.
  return open ? (
    <Button asChild variant="outline" size="sm">
      <a
        data-slot="pr-link"
        href={open.url}
        target="_blank"
        rel="noopener noreferrer"
        title="The PR for this task is already open"
      >
        <ExternalLinkIcon aria-hidden="true" />
        {open.number === null ? 'Open PR' : `Open PR #${open.number}`}
      </a>
    </Button>
  ) : (
    <Button
      data-slot="review-draft-pr"
      variant="outline"
      size="sm"
      title={reason ?? 'Push the branch and open a draft PR'}
      disabled={pending || reason !== undefined}
      onClick={onDraft}
    >
      <GitPullRequestIcon aria-hidden="true" />
      Draft PR
    </Button>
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

function useRefreshAfterPr(address: RunAddress) {
  const queryClient = useQueryClient()
  const writer = useRunCacheWriter()
  return () => address.hostId === undefined
    ? queryClient.invalidateQueries({ queryKey: queryKeys.runs.all })
    : writer.invalidateAfter('runs', address)
}

function useReviewDraftKey(runId: string, projectId: string | undefined) {
  const activeProjectId = useActiveProjectId()
  return reviewDraftKey(runId, projectId ?? activeProjectId, useHostScope())
}
