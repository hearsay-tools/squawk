import type { InstalledPlugin, PluginOperation, PluginOperationRequest, PluginOperationResult } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { productCommand } from '@/lib/product-name'
import { installedFromSource } from './plugin-source'

type WithoutDigest<Request> = Request extends unknown ? Omit<Request, 'expectDigest'> : never
/** What an operation is about. It never holds a digest: only a finished review gives one to a change. */
export type PluginSubject = WithoutDigest<PluginOperationRequest>

export function subjectOf(request: PluginOperationRequest): PluginSubject {
  switch (request.action) {
    case 'update':
    case 'install': {
      const { expectDigest: _digest, ...subject } = request
      return subject
    }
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

/** What stops each change of a plugin now. */
export interface Blocked {
  /** What runs, without an end mark. */
  readonly running: string | null
  /** The sentence of the server about a damaged `plugins.json`. */
  readonly damaged: string | null
}

/** Why the button `label` of a dialog is off. */
export const offReason = (label: string, { running, damaged }: Blocked): string | null =>
  damaged ?? (running === null ? null : `${label} is off until this ends: ${running}.`)

/** What a change means for the commands and for this cockpit. */
const afterChange = (host?: string) => host
  ? `New commands use this change now. Restart ${host} and any other servers sharing its Squawk home to load it.`
  : `New \`${productCommand()}\` commands use this change now. This cockpit uses it after you restart \`${productCommand()} serve\`.`

export function resultText(result: PluginOperationResult, subject: PluginSubject, host?: string): string {
  switch (result.kind) {
    case 'review': return `The review of ${subjectName(subject)} is ready.`
    case 'installed': return `Installed ${result.id} ${result.version}. ${afterChange(host)}`
    case 'updated': return `Updated ${result.id} from ${result.previousVersion} to ${result.version}. ${afterChange(host)}`
    case 'unchanged': return `${result.id} ${result.version} is up to date. Nothing changed.`
    case 'removed': return `Removed ${result.id}. ${afterChange(host)}`
  }
}

/** The state of an operation. Backticks mark commands. */
export function operationText(operation: PluginOperation, plugins: readonly InstalledPlugin[], host?: string): string {
  const subject = subjectOf(operation.request)
  switch (operation.state) {
    case 'running': return `${progressText(subject)}…`
    case 'succeeded': return resultText(operation.result, subject, host)
    case 'failed': return `${progressText(subject)} failed. ${failureText(operation, plugins).text}`
  }
}

type FailedOperation = Extract<PluginOperation, { state: 'failed' }>

/** The installed copy of a package whose ID is taken, unless the request chose the ID of another plugin. */
export function installedAlready({ request, error }: FailedOperation, plugins: readonly InstalledPlugin[]): InstalledPlugin | undefined {
  if (error.code !== 'id-taken' || !('source' in request)) return undefined
  const plugin = installedFromSource(request.source, plugins)
  return request.name === undefined || request.name === plugin?.id ? plugin : undefined
}

/** Why an operation failed, with the message of the command. */
export function failureText(operation: FailedOperation, plugins: readonly InstalledPlugin[]): { text: string; message?: string | undefined } {
  const installed = installedAlready(operation, plugins)
  return installed ? { text: `This plugin is installed already as ${installed.id}. To update it, use the Installed tab.` } : operation.error
}

/** Why the page cannot say how an operation ended: the server lost it, or another one took its place. */
export type LostCause = 'restart' | 'replaced'

export function lostText({ cause, subject }: { cause: LostCause; subject: PluginSubject }): string {
  const missed = cause === 'restart' ? 'Squawk restarted during this operation' : 'This page missed the end of this operation'
  return `${missed}: ${progressText(subject)}.${isReview(subject) ? '' : ' The Installed tab shows what is installed now.'}`
}
