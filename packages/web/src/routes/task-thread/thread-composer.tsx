import { GLOBAL_AGENTS_PATH } from '@/lib/agents-settings-path'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { Composer } from '@/components/composer/composer'
import type { deriveAttention } from '@/lib/attention'
import { HostLink } from '@/lib/project-router'
import { useIsDesktop } from '@/lib/use-desktop'
import type { RunAddress } from '@/api/run-address'
import { useSendMessage } from '@/api/queries'
import { useFinishRun } from './use-finish-run'
import { useStopAction } from './stop-action'
import { useAskAnswer } from './ask-answer'
import { useActiveProviderAvailability } from './active-provider'
import { useComposerDraft } from './composer-draft'
import type { ThreadDecisionZoneProps } from './decision-zone'
import { useContinueAction } from './follow-up-engine'
import { hasLiveSession, offersComposerFinish } from './run-actions'
import { threadFilePaths } from './thread-state'

/** Compact current-state context is authoritative while history pages may contain old asks. */
export function threadContinuation(
  sessionOpen: boolean,
  queued: boolean,
  continueAction: ReturnType<typeof useContinueAction>,
) {
  const hasContinuation = !sessionOpen && !queued && continueAction.available
  const continuable = hasContinuation && continueAction.canContinue
  return { hasContinuation, continuable }
}

export function threadProviderState(
  sessionOpen: boolean,
  activeProvider: ReturnType<typeof useActiveProviderAvailability>,
  hasContinuation: boolean,
  continueAction: ReturnType<typeof useContinueAction>,
) {
  const activeProviderBlocked = sessionOpen && !activeProvider.usable
  const continuationProviderBlocked = hasContinuation && !continueAction.canContinue
  const providerBlocked = activeProviderBlocked || continuationProviderBlocked
  const providerReason = activeProviderBlocked ? activeProvider.reason : continueAction.reason
  return { providerBlocked, providerReason }
}

/** Both the thread and the lock bind every write and provider decision to the displayed task. */
export function useThreadComposerActions(run: ApiRun, address: RunAddress, surface: 'thread' | 'lock' = 'thread') {
  const sessionOpen = hasLiveSession(run)
  const queued = run.status === 'queued'
  const continueAction = useContinueAction(run, address, surface === 'lock')
  const stopAction = useStopAction(run, address)
  const finishAction = useFinishRun(address.runId, address)
  const { hasContinuation, continuable } = threadContinuation(sessionOpen, queued, continueAction)

  const sendMessage = useSendMessage(address.runId, address.projectId)
  const reply = useAskAnswer(run, address.projectId)
  const activeProvider = useActiveProviderAvailability(run, address.projectId)
  const { providerBlocked, providerReason } = threadProviderState(sessionOpen, activeProvider, hasContinuation, continueAction)
  return {
    sessionOpen, queued, continuable, continueAction, stopAction, finishAction,
    sendMessage, reply, providerBlocked, providerReason,
  }
}

/** The list follows the live step, or the effective continuation identity. */
function threadSkillContext(run: ApiRun, continuable: boolean, action: ReturnType<typeof useContinueAction>) {
  if (continuable) return { skillRunner: action.skillRunner, skillAccount: action.skillAccount }
  const step = run.steps.find((entry) => entry.id === run.currentStepId)
  const definition = run.workflowDef?.steps.find((entry) => entry.id === run.currentStepId)
  return {
    skillRunner: step?.backend ?? definition?.runner ?? run.runner,
    skillAccount: step?.profileId ?? definition?.agentProfile ?? run.agentProfile,
  }
}

type ThreadComposerProps = Pick<
  ThreadDecisionZoneProps,
  | 'run'
  | 'thread'
  | 'stopAction'
  | 'finishAction'
  | 'attention'
  | 'needsAnswer'
  | 'continuable'
  | 'continueAction'
  | 'queued'
  | 'sendMessage'
  | 'reply'
  | 'providerBlocked'
  | 'providerReason'
  | 'sessionOpen'
> & {
  canStop: boolean
  hasOpenQuestion: boolean
  composerHidden: boolean
}

function resolveComposerDelivery(props: ThreadComposerProps, phone: boolean) {
  const { run, continuable, continueAction, queued, sendMessage, reply, providerBlocked, providerReason, sessionOpen } = props
  const sendPlainMessage = async (text: string, images: Parameters<typeof reply.send>[1]) => {
    // Plain composer message (spec R4): never carries an `askSeq`. The server submits a sole open
    // blocking question card or delivers it as a plain message without closing any card when
    // several cards are open.
    const error = await reply.send(text, images)
    if (error !== undefined) throw new Error(error)
  }
  return {
    onSubmit: continuable
      ? (text: string, images: Parameters<typeof reply.send>[1]) => continueAction.continueWith(text, images ?? [])
      : queued
        ? (text: string, images: Parameters<typeof reply.send>[1]) => sendMessage.mutateAsync({ text, images })
        : sendPlainMessage,
    pendingLabel: continuable ? 'Continuing…' : 'Sending…',
    disabled: providerBlocked || (!sessionOpen && !queued && !continuable),
    disabledReason: providerBlocked ? providerReason : 'Session closed — no session to resume.',
    placeholder: (phone ? phoneComposerPlaceholder : threadComposerPlaceholder)(run, queued, continuable),
  }
}

export function ThreadComposer(props: ThreadComposerProps) {
  const {
    run, thread, canStop, hasOpenQuestion, composerHidden, stopAction, finishAction, attention,
    needsAnswer, continuable, continueAction, providerBlocked,
  } = props
  const phone = !useIsDesktop()
  const delivery = resolveComposerDelivery(props, phone)
  const allowEmpty = !hasOpenQuestion && continuable && !needsAnswer
  const draft = useComposerDraft(run.id)

  return (
    <Composer
      {...threadSkillContext(run, continuable, continueAction)}
      value={draft.text}
      onValueChange={draft.setText}
      attachments={draft.attachments}
      onAttachmentsValueChange={draft.setAttachments}
      draftPersisted
      onStop={canStop ? stopAction.stop : undefined}
      onFinish={
        offersComposerFinish(run)
          ? () => finishAction.mutateAsync().catch(() => undefined)
          : undefined
      }
      finishing={finishAction.isPending}
      stopOnEmpty={!hasOpenQuestion && composerStopsOnEmpty(run, attention, needsAnswer)}
      stopping={stopAction.stopping}
      retainDraftUntilSuccess
      compactFeedback
      pendingLabel={delivery.pendingLabel}
      failureHint="Your draft is kept. Check the task status and connection, then retry."
      sessionControls={!hasOpenQuestion && continuable ? continueAction.pills : undefined}
      onSubmit={async (text, images) => {
        await delivery.onSubmit(text, images)
        draft.clearSent(text)
        draft.clearSentAttachments(images)
      }}
      disabled={delivery.disabled}
      disabledReason={delivery.disabledReason}
      footerEnd={
        providerBlocked && !continueAction.providerPending ? (
          <HostLink
            to={GLOBAL_AGENTS_PATH}
            className="text-xs font-medium text-foreground underline underline-offset-4"
          >
            Configure providers
          </HostLink>
        ) : undefined
      }
      allowEmptySubmit={allowEmpty}
      emptySubmitVariant={run.status === 'review' ? 'outline' : 'primary'}
      emptySubmitLabel={allowEmpty ? 'Continue' : undefined}
      placeholder={delivery.placeholder}
      autocompleteSkills
      phoneRest={phone}
      quickReplies={!composerHidden}
      taskMentions
      getMentionCandidates={() => threadFilePaths(thread)}
    />
  )
}

function composerStopsOnEmpty(run: ApiRun, attention: ReturnType<typeof deriveAttention>, needsAnswer: boolean) {
  // oxlint-disable-next-line cez/attention-bucket-compare-outside-owner -- empty submit stops a wait that asks no person
  return run.status === 'queued' || run.status === 'running' || (run.status === 'waiting' && attention.bucket === 'none' && !needsAnswer)
}

/** Phone placeholders fit one line at 320 px (hearsay-tools/squawk#4583); `/` and `@` still work. */
function phoneComposerPlaceholder(run: ApiRun, queued: boolean, continuable: boolean) {
  return queued ? 'Add to the prompt'
    : continuable ? 'Add a prompt…'
    : run.status === 'waiting' ? 'Reply'
    : 'Message the agent'
}

function threadComposerPlaceholder(run: ApiRun, queued: boolean, continuable: boolean) {
  return queued ? 'Add to the prompt — sent when the run starts…'
    : continuable ? 'Continue — add a prompt, or send to just reopen the session…'
    : run.status === 'waiting' ? 'Reply — / for skills, @ for tasks and files…'
    : 'Message the agent — / for skills, @ for tasks and files…'
}
