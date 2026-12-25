import type { PluginOperation, PluginOperationRequest, PluginOperationResult } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { productCommand } from '@/lib/product-name'

type WithoutDigest<Request> = Request extends unknown ? Omit<Request, 'expectDigest'> : never
/** What an operation is about. It never holds a digest: only a finished review gives one to a change. */
export type PluginSubject = WithoutDigest<PluginOperationRequest>

export function subjectOf(request: PluginOperationRequest): PluginSubject {
  switch (request.action) {
    case 'install': {
      const { expectDigest: _digest, ...subject } = request
      return subject
    }
    case 'update': return { action: 'update', id: request.id }
    default: return request
  }
}

export const isReview = ({ action }: PluginSubject): boolean => action === 'review-install' || action === 'review-update'

/** The plugin ID, or the source while the page does not know the ID. */
export const subjectName = (subject: PluginSubject): string => 'id' in subject ? subject.id : subject.source

/** What runs, without an end mark. */
export function progressText(subject: PluginSubject): string {
  const name = subjectName(subject)
  switch (subject.action) {
    case 'review-install': return `Reviewing ${name}`
    case 'review-update': return `Reviewing the update of ${name}`
    case 'install': return `Installing ${name}`
    case 'update': return `Updating ${name}`
    case 'remove': return `Removing ${name}`
  }
}

/** What a change means for the commands and for this cockpit. */
const afterChange = () => `New \`${productCommand()}\` commands use this change now. This cockpit uses it after you restart \`${productCommand()} serve\`.`

function resultText(result: PluginOperationResult, subject: PluginSubject): string {
  switch (result.kind) {
    case 'review': return `The review of ${subjectName(subject)} is ready.`
    case 'installed': return `Installed ${result.id} ${result.version}. ${afterChange()}`
    case 'updated': return `Updated ${result.id} from ${result.previousVersion} to ${result.version}. ${afterChange()}`
    case 'unchanged': return `${result.id} ${result.version} is up to date. Nothing changed.`
    case 'removed': return `Removed ${result.id}. ${afterChange()}`
  }
}

/** The state of an operation. Backticks mark commands. */
export function operationText(operation: PluginOperation): string {
  const subject = subjectOf(operation.request)
  switch (operation.state) {
    case 'running': return `${progressText(subject)}…`
    case 'succeeded': return resultText(operation.result, subject)
    case 'failed': return `${progressText(subject)} failed. ${operation.error.text}`
  }
}

/** Why the page cannot say how an operation ended: the server lost it, or another one took its place. */
export type LostCause = 'restart' | 'replaced'

export function lostText({ cause, subject }: { cause: LostCause; subject: PluginSubject }): string {
  const missed = cause === 'restart' ? 'Squawk restarted during this operation' : 'This page missed the end of this operation'
  return `${missed}: ${progressText(subject)}.${isReview(subject) ? '' : ' The Installed tab shows what is installed now.'}`
}
