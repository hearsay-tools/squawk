import { usePackageTarget } from '@/api/package-target'
import type { ReactNode } from 'react'
import type { PluginReview } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { useHealth } from '@/api/queries'
import { sourceText } from './plugin-source'
import { TierBadge } from './tier-badge'

/** The warning of `hsq plugins install`. */
export const TRUST_WARNING = "This plugin will run inside Squawk's Node process with all of Squawk's file access and agent logins, "
  + 'and any cockpit UI it registers runs in the cockpit browser origin. Install only plugins you trust.'

/** Who made the package, as far as the public source proves it. */
function provenanceText({ tier, officialProof, source }: PluginReview): string | null {
  const npm = source.kind === 'npm'
  if (tier === 'official') {
    return npm
      ? 'npm’s public registry confirms that Hearsay Tools published this package.'
      : 'GitHub confirms that this commit is from the repository of Hearsay Tools.'
  }
  if (officialProof === null) return null
  const subject = `This ${npm ? 'package' : 'repository'} has an official name, but`
  const reason = officialProof === 'failed'
    ? npm
      ? 'npm’s public registry does not confirm these files. Squawk treats it as third-party.'
      : 'GitHub does not confirm that this commit is on its default branch, or on the branch or tag of the source. Squawk treats it as third-party.'
    : `${npm ? 'npm’s public registry' : 'GitHub'} did not answer, so Squawk could not check who published it. Squawk treats it as third-party. To check again, close this review and start a new one.`
  return `${subject} ${reason} After the install, the Installed tab shows “Official”, because it reads only the name.`
}

/** What an update does when the version does not say it. */
function updateNote({ version, digest, previous }: PluginReview): string | null {
  if (previous === null || previous.version !== version) return null
  return previous.digest === digest ? 'This update restores the files of the installed version.' : 'The version is the same, but the files are different.'
}

/** Everything that a person reads before they trust a package. Every value wraps. */
export function ReviewDetails({ review }: { review: PluginReview }) {
  const target = usePackageTarget()
  const health = useHealth(!target)
  const running = target ? target.version : health.data?.version
  const provenance = provenanceText(review)
  const note = updateNote(review)
  const { source } = review
  return (
    <div data-slot="plugin-review" className="flex flex-col gap-3 text-[13px] text-foreground">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="min-w-0 text-sm font-semibold [overflow-wrap:anywhere]">{review.packageName}</h3>
        <TierBadge tier={review.tier} />
      </div>
      {provenance === null ? null : <p data-slot="plugin-provenance">{provenance}</p>}
      <dl className="grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-[9rem_minmax(0,1fr)]">
        <Row name="Version">{review.version}</Row>
        {review.previous === null ? null : <Row name="Installed version">{review.previous.version}</Row>}
        <Row name="Plugin ID">{review.id}</Row>
        <Row name="Source">{sourceText(source)}</Row>
        {source.kind === 'npm' ? <Row name="Integrity" code>{source.integrity}</Row> : null}
        {source.kind === 'git' ? <Row name="Commit" code>{source.commit}</Row> : null}
        <Row name="Digest" code>{review.digest}</Row>
        <Row name="Works with Squawk">{review.squawkEngine}{running === undefined ? '' : `. ${target?.name ?? 'This cockpit'} runs ${running}.`}</Row>
      </dl>
      {note === null ? null : <p data-slot="plugin-update-note">{note}</p>}
      <p data-slot="plugin-trust-warning" className="rounded-md border border-pending-strong/40 bg-pending/10 px-3 py-2"><strong className="font-semibold">Warning:</strong> {TRUST_WARNING}</p>
    </div>
  )
}

function Row({ name, code = false, children }: { name: string; code?: boolean; children: ReactNode }) {
  return (
    <div className="contents">
      <dt className="text-muted-foreground max-sm:-mb-2">{name}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{code ? <code className="text-xs">{children}</code> : children}</dd>
    </div>
  )
}
