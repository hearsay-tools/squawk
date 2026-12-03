import { useCallback, useSyncExternalStore } from 'react'

import type { AttachmentInput } from '@open-mercato/cezar-api-client'
import type { PendingAttachment } from '@/components/composer/composer-attachments'

import { createRunDraftStore, pageDraftStore } from './run-draft-store'

const TEXT_KEY = 'text'
const ATTACHMENTS_KEY = 'attachments'
const NO_ATTACHMENTS: PendingAttachment[] = []

const useComposerDraftStore = pageDraftStore(() => createRunDraftStore<string>('', (text) => text.trim() !== ''))
const useAttachmentDraftStore = pageDraftStore(() => createRunDraftStore<PendingAttachment[]>(NO_ATTACHMENTS, (list) => list.length > 0))

function sameAttachments(staged: readonly PendingAttachment[], sent: readonly AttachmentInput[]): boolean {
  return staged.length === sent.length && staged.every((item, index) => item.data === sent[index]?.data && item.mediaType === sent[index]?.mediaType)
}

/**
 * The task's composer draft: its text and its staged attachments, one per run, kept in memory
 * while the page lives. Session's composer binds to both; the Question view's `Write a reply`
 * field binds to the text, so text typed in either is in the other afterwards. Both outlive
 * Session's mount: `Show context` on the whole page unmounts Session (hearsay-tools/squawk#4711).
 * A reload loses them, as before.
 */
export function useComposerDraft(runId: string) {
  const store = useComposerDraftStore()
  const snapshot = () => store.read(runId, TEXT_KEY)
  const text = useSyncExternalStore(store.subscribe, snapshot, snapshot)
  const setText = useCallback((next: string) => store.write(runId, TEXT_KEY, () => next), [store, runId])
  /** After a send succeeds: clear the text unless it changed meanwhile. The composer does this
   *  itself only while it is mounted; Session may unmount while the send is in flight. */
  const clearSent = useCallback((sent: string) => {
    store.write(runId, TEXT_KEY, (current) => (current.trim() === sent.trim() ? '' : current))
  }, [store, runId])
  const attachmentStore = useAttachmentDraftStore()
  const attachmentSnapshot = () => attachmentStore.read(runId, ATTACHMENTS_KEY)
  const attachments = useSyncExternalStore(attachmentStore.subscribe, attachmentSnapshot, attachmentSnapshot)
  const setAttachments = useCallback(
    (next: PendingAttachment[]) => attachmentStore.write(runId, ATTACHMENTS_KEY, () => next),
    [attachmentStore, runId],
  )
  /** After a send succeeds: clear the attachments it carried, unless they changed meanwhile. */
  const clearSentAttachments = useCallback((sent: readonly AttachmentInput[]) => {
    attachmentStore.write(runId, ATTACHMENTS_KEY, (current) => (sameAttachments(current, sent) ? NO_ATTACHMENTS : current))
  }, [attachmentStore, runId])
  return { text, setText, clearSent, attachments, setAttachments, clearSentAttachments }
}
