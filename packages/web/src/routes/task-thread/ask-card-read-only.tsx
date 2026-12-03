import type { UiAskQuestion } from '@open-mercato/cezar-api-client'
import { Link } from '@/lib/project-router'

import type { AskCardSurface } from './ask-card'
import { ShowContextLink, ShowOriginLink } from './ask-card-parts'
import type { ThreadAsk } from './thread-state'

/** A worker's question sent to its parent task (#505): read-only here, answered there. */
export function RoutedAsk({
  ask,
  runId,
  surface,
  tabShows,
  onShowOrigin,
}: {
  ask: ThreadAsk
  runId: string
  surface: AskCardSurface
  /** The Question tab shows (`questionWaits`), so `Show context` has a route to go to. */
  tabShows: boolean
  onShowOrigin: (() => void) | undefined
}) {
  // The read-only card of a question routed to the parent (hearsay-tools/squawk#4711): E5 of
  // hearsay-tools/squawk#4589 replaces it with the answer card; the Question tab and view stay.
  const showContext = surface === 'decision-zone' && Boolean(ask.context) && tabShows
  return (
    <div
      data-slot="ask-card"
      data-resolved="false"
      data-ask-id={ask.id}
      data-pinned={ask.placement === 'pinned' ? 'true' : undefined}
      data-routed="parent"
      className="rounded-xl border border-card-edge bg-card shadow-card px-3 py-2.5"
    >
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-link-foreground">The agent is asking its parent</span>
        {showContext ? <ShowContextLink runId={runId} className="ms-auto" /> : null}
      </div>
      <AskQuestionsText questions={ask.questions} />
      <div data-slot="ask-footer" className="mt-2.5 flex flex-wrap items-center gap-2">
        <p data-slot="ask-routed-hint" className="text-xs text-muted-foreground">
          Routed to parent: answer it in the{' '}
          {ask.parentRunId ? (
            <Link to={`/tasks/${ask.parentRunId}`} className="font-medium text-foreground underline underline-offset-4">
              parent task
            </Link>
          ) : (
            'parent task'
          )}
          .
        </p>
        {!showContext && onShowOrigin ? <ShowOriginLink onShowOrigin={onShowOrigin} className="ms-auto" /> : null}
      </div>
    </div>
  )
}

/** A pending ask of another task, read only (hearsay-tools/squawk#4713): its questions, and a link
 *  to the task's own page, where it is answered. */
export function ReadOnlyAsk({ ask, runId }: { ask: ThreadAsk; runId: string }) {
  return (
    <div
      data-slot="ask-card"
      data-resolved="false"
      data-ask-id={ask.id}
      data-read-only="true"
      className="rounded-xl border border-card-edge bg-card shadow-card px-3 py-2.5"
    >
      <div className="mb-2 text-xs font-medium text-link-foreground">The agent is asking a question</div>
      <AskQuestionsText questions={ask.questions} />
      <p data-slot="ask-read-only-hint" className="mt-2.5 text-xs text-muted-foreground">
        Answer it on the{' '}
        <Link to={`/tasks/${runId}`} className="font-medium text-foreground underline underline-offset-4">
          task&apos;s own page
        </Link>
        .
      </p>
    </div>
  )
}

/** The questions of an ask and their options, as text: no answer controls. */
function AskQuestionsText({ questions }: { questions: readonly UiAskQuestion[] }) {
  return (
    <div data-slot="ask-body" className="flex flex-col gap-3">
      {questions.map((question, index) => (
        <div key={question.id ?? index} role="group" aria-label={question.question}>
          <div className="mb-0.5 flex items-center gap-2">
            <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {question.header}
            </span>
          </div>
          <p className="mb-1.5 break-words text-sm font-semibold text-foreground">{question.question}</p>
          {question.options ? (
            <ul className="flex list-disc flex-col gap-0.5 pl-5 text-[13px] text-muted-foreground">
              {question.options.map((option) => (
                <li key={option.label} className="break-words">
                  <span className="text-foreground">{option.label}</span>
                  {option.description ? <span>: {option.description}</span> : null}
                </li>
              ))}
            </ul>
          ) : (
            <p data-slot="ask-open-routed" className="text-[13px] text-muted-foreground">
              Open question: answered in words, with no options.
            </p>
          )}
        </div>
      ))}
    </div>
  )
}
