import type { ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { GithubPrFacts } from '@open-mercato/cezar-api-client/contract/github'
import {
  pullRequestCardViewPropsSchema,
  type CardPullRequestIdentity,
  type PullRequestBrief,
  type PullRequestCardViewProps,
} from '@open-mercato/cezar-api-client/contract/cards'
import { DEFAULT_PULL_REQUEST_HOST } from '@open-mercato/cezar-api-client/contract/pull-request-urls'
import { queryKeys, useGithubPrFacts } from '@/api/queries'
import { DiffStat, Sha } from '@/components/data-primitives'
import { CheckIcon, CircleXIcon, TriangleAlertIcon } from '@/components/design-icons'
import { GithubSync } from '@/components/github-sync'
import { Button } from '@/components/ui/button'
import { DisclosureSummary } from '@/components/ui/disclosure'
import { cn, isHttpUrl } from '@/lib/utils'
import { Markdown } from '@/routes/task-thread/markdown'
import { TaskLink } from '@/routes/task-thread/task-link'
import { CardAttachments } from './card-attachments'
import { fieldsView } from './fields-view'
import { pullRequestTarget, sameRepository, type PullRequestTarget } from './pull-request-target'
import type { CardViewDefinition, CardViewProps } from './types'

/** Failing checks and areas are named up to this many; the rest is a count. */
const FAILING_SHOWN = 5
const RISK_LABEL = { low: 'Low', medium: 'Medium', high: 'High' } as const

const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`

/** On a phone each link is a full touch target, inside a line of text too. */
const TAP_LINKS = 'max-md:[&_a]:inline-block max-md:[&_a]:min-h-tap max-md:[&_a]:min-w-tap max-md:[&_a]:content-center touch:[&_a]:inline-block touch:[&_a]:min-h-tap touch:[&_a]:min-w-tap touch:[&_a]:content-center'

/**
 * Agent text on one line. Emphasis and code are drawn, HTML stays text, and no image loads. With the
 * forge `host`, web addresses and `owner/repo#N` are links; leave it out inside another link.
 */
const Line = ({ children, host }: { children: string; host?: string }) => <Markdown inline literalHtml inlineLinks={host}>{children}</Markdown>

function Row({ label, slot, children }: { label: string; slot: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd data-slot={slot} className="min-w-0 wrap-anywhere">{children}</dd>
    </>
  )
}

/** `stacked` puts each label above its text on a phone, for lines that need the full width. */
function Rows({ stacked = false, children }: { stacked?: boolean; children: ReactNode }) {
  const phone = stacked ? 'max-md:grid-cols-1 max-md:gap-y-0.5 max-md:[&_dt:not(:first-child)]:mt-2' : 'max-md:grid-cols-[4rem_minmax(0,1fr)]'
  return <dl className={cn('grid min-w-0 grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[13px]', phone)}>{children}</dl>
}

function Lines({ items, host }: { items: readonly string[]; host: string }) {
  return items.length === 1 ? <Line host={host}>{items[0]!}</Line> : (
    <ul className="flex list-disc flex-col gap-0.5 ps-4">{items.map((item, index) => <li key={index}><Line host={host}>{item}</Line></li>)}</ul>
  )
}

function Brief({ brief, host }: { brief: PullRequestBrief; host: string }) {
  const { summary, decide, verified, risk, breaking, findings, followUps } = brief
  return (
    <section data-slot="pr-brief" aria-label="Decision brief" className={cn('flex min-w-0 flex-col gap-3 wrap-anywhere', TAP_LINKS)}>
      <div data-slot="pr-brief-summary" className="text-sm font-semibold text-foreground"><Line host={host}>{summary}</Line></div>
      {decide?.length ? (
        <div data-slot="pr-brief-decide" className="rounded-lg border border-accent-strong/35 bg-accent-strong/10 px-3 py-2 text-[13px]">
          <h4 className="mb-1 text-xs font-semibold text-accent-text">You decide</h4>
          <Lines items={decide} host={host} />
        </div>
      ) : <p data-slot="pr-brief-decide" className="text-[13px] text-muted-foreground">Nothing to decide.</p>}
      <Rows stacked>
        <Row label="Checked by" slot="pr-brief-verified">
          <ul className="flex flex-col gap-0.5">
            {verified.map(({ how, href }, index) => (
              <li key={index} className="flex min-w-0 items-baseline gap-1.5">
                <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 translate-y-0.5 text-semantic-green" />
                {href ? <TaskLink internal={false} href={href}><Line>{how}</Line></TaskLink> : <span className="min-w-0"><Line host={host}>{how}</Line></span>}
              </li>
            ))}
          </ul>
        </Row>
        {risk ? (
          <Row label="Risk" slot="pr-brief-risk">
            <strong className={cn('font-semibold', risk.level === 'high' ? 'text-semantic-red' : risk.level === 'medium' && 'text-semantic-amber')}>{RISK_LABEL[risk.level]}</strong>
            {' · '}<span className="[&_.thread-markdown-inline]:inline"><Line host={host}>{risk.why}</Line></span>
          </Row>
        ) : null}
        {breaking ? <Row label="Breaking" slot="pr-brief-breaking"><Line host={host}>{breaking}</Line></Row> : null}
        {findings?.length ? <Row label="Open findings" slot="pr-brief-findings"><Lines items={findings} host={host} /></Row> : null}
        {followUps?.length ? <Row label="Left for later" slot="pr-brief-follow-ups"><Lines items={followUps} host={host} /></Row> : null}
      </Rows>
    </section>
  )
}

function Unavailable({ fact, reason }: { fact: string; reason: string }) {
  return <span className="text-muted-foreground" title={reason}>{fact} unavailable</span>
}

type Read<K extends keyof GithubPrFacts> = Extract<NonNullable<GithubPrFacts[K]>, { available: true }>
type Counts = Read<'checks'>['required']

function CheckCounts({ label, counts }: { label: string; counts: Counts }) {
  const parts = [
    counts.failing > 0 ? <span key="failing" className="font-semibold text-semantic-red">{counts.failing} failing</span> : null,
    counts.pending > 0 ? <span key="pending" className="text-semantic-amber">{counts.pending} pending</span> : null,
    counts.passing > 0 ? <span key="passing">{counts.passing} passing</span> : null,
    counts.skipped > 0 ? <span key="skipped" className="text-muted-foreground">{counts.skipped} skipped</span> : null,
  ].filter((part) => part !== null)
  if (parts.length === 0) return null
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2">
      <span className="text-muted-foreground">{label}</span>{parts}
    </div>
  )
}

function Checks({ checks }: { checks: Read<'checks'> }) {
  const { required, optional, failing } = checks
  if ([required, optional].every((counts) => counts.failing + counts.pending + counts.passing + counts.skipped === 0)) return 'None'
  return (
    <>
      <CheckCounts label="Required" counts={required} />
      <CheckCounts label="Optional" counts={optional} />
      {failing.length > 0 ? (
        <ul className="mt-0.5 flex flex-col gap-0.5">
          {failing.slice(0, FAILING_SHOWN).map(({ name, required: isRequired, url }, index) => (
            <li key={index} className="flex min-w-0 items-baseline gap-1.5">
              <CircleXIcon aria-hidden="true" className="size-3.5 shrink-0 translate-y-0.5 text-semantic-red" />
              <span className="min-w-0"><TaskLink internal={false} href={isHttpUrl(url) ? url : undefined}>{name}</TaskLink>{isRequired ? '' : ' (optional)'}</span>
            </li>
          ))}
          {failing.length > FAILING_SHOWN ? <li className="text-muted-foreground">and {failing.length - FAILING_SHOWN} more</li> : null}
        </ul>
      ) : null}
    </>
  )
}

function Size({ size }: { size: Read<'size'> }) {
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-2">
        {plural(size.files, 'file')}
        <DiffStat stat={{ files: size.files, adds: size.additions, dels: size.deletions }} />
      </div>
      {size.areas.length > 0 ? (
        <div data-slot="pr-areas" className="text-xs text-muted-foreground">
          {size.areas.map(({ path, lines }) => `${path} ${lines.toLocaleString('en-US')}`).join(' · ')}
          {size.areasFromFirst !== undefined ? ` (from the first ${size.areasFromFirst} files)` : ''}
        </div>
      ) : null}
    </>
  )
}

function Reviews({ reviews: { approvedBy, changesRequestedBy } }: { reviews: Read<'reviews'> }) {
  if (approvedBy.length + changesRequestedBy.length === 0) return 'None'
  return (
    <>
      {changesRequestedBy.length > 0 ? <div><span className="font-semibold text-semantic-red">Changes requested</span> by {changesRequestedBy.join(', ')}</div> : null}
      {approvedBy.length > 0 ? <div>Approved by {approvedBy.join(', ')}</div> : null}
    </>
  )
}

function threadsText({ total, read, unresolved }: Read<'threads'>): string {
  if (total === 0) return 'None'
  if (total > read) return `${read}+ threads, ${unresolved} unresolved in the first ${read}`
  return unresolved === 0 ? `${plural(total, 'thread')}, all resolved` : `${plural(total, 'thread')}, ${unresolved} unresolved`
}

function Head({ sha, expected }: { sha: string; expected: string | undefined }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2">
      <Sha sha={sha} variant="inline" />
      {expected === undefined ? null : expected === sha
        ? <span className="text-muted-foreground">the head this card expects</span>
        : <span className="text-semantic-amber">not the head this card expects</span>}
    </span>
  )
}

function FactRows({ facts: { head, checks, size, reviews, threads }, expected }: { facts: GithubPrFacts; expected: string | undefined }) {
  return (
    <Rows>
      {checks ? <Row label="Checks" slot="pr-checks">{checks.available ? <Checks checks={checks} /> : <Unavailable fact="Checks" reason={checks.reason} />}</Row> : null}
      {size ? <Row label="Size" slot="pr-size">{size.available ? <Size size={size} /> : <Unavailable fact="Size" reason={size.reason} />}</Row> : null}
      {reviews ? <Row label="Reviews" slot="pr-reviews">{reviews.available ? <Reviews reviews={reviews} /> : <Unavailable fact="Reviews" reason={reviews.reason} />}</Row> : null}
      {threads ? <Row label="Threads" slot="pr-threads">{threads.available ? threadsText(threads) : <Unavailable fact="Threads" reason={threads.reason} />}</Row> : null}
      <Row label="Head" slot="pr-head">{head.available ? <Head sha={head.sha} expected={expected} /> : <Unavailable fact="Head" reason={head.reason} />}</Row>
    </Rows>
  )
}

type FactsQuery = ReturnType<typeof useGithubPrFacts>

const unreadFacts = (facts: GithubPrFacts) =>
  [facts.head, facts.checks, facts.size, facts.reviews, facts.threads].some((fact) => fact?.available === false)

function FactsBody({ query, expected, retry }: { query: FactsQuery; expected: string | undefined; retry: () => void }) {
  const { data } = query
  if (!data && !query.isError) return <p role="status" className="text-[13px] text-muted-foreground">Reading the pull request…</p>
  const facts = data?.available ? data.facts : undefined
  const reason = data && !data.available ? data.reason : 'The cockpit did not answer.'
  return (
    <>
      {facts ? <FactRows facts={facts} expected={expected} /> : (
        <p data-slot="pr-facts-unavailable" className="text-[13px] wrap-anywhere text-muted-foreground">Live facts unavailable: {reason}</p>
      )}
      {!facts || unreadFacts(facts) ? (
        <Button type="button" size="sm" variant="outline" className="self-start" disabled={query.isFetching} onClick={retry}>Read again</Button>
      ) : null}
    </>
  )
}

/** What the forge says now. Every fact is read by Squawk; none comes from the agent. */
function LiveFacts({ target, own, projectId }: { target: PullRequestTarget; own: CardPullRequestIdentity; projectId: string | undefined }) {
  const client = useQueryClient()
  const { pr } = target
  const number = pr && sameRepository(pr, own) ? pr.number : undefined
  const query = useGithubPrFacts(number, projectId)
  const retry = () => void client.invalidateQueries({ queryKey: queryKeys.githubPrFacts(number ?? 0, projectId) })
  const host = own.host ?? DEFAULT_PULL_REQUEST_HOST
  return (
    // The buttons and links here are not the answer: "Go to the answer" skips this section by its slot.
    <section data-slot="pr-facts" aria-label="Live facts" className={cn('flex min-w-0 flex-col gap-1.5 border-t border-border pt-3 first:border-t-0 first:pt-0', TAP_LINKS)}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2">
        <h4 className="text-xs font-semibold text-foreground">Now on {host === DEFAULT_PULL_REQUEST_HOST ? 'GitHub' : host}</h4>
        {number !== undefined ? <GithubSync sync={query.data?.sync} pending={query.isFetching} retry={retry} /> : null}
      </div>
      {number === undefined ? (
        <p data-slot="pr-facts-unavailable" className="text-[13px] text-muted-foreground">
          Live facts unavailable: {pr ? 'the pull request is in another repository.' : 'the merge target names no pull request.'}
        </p>
      ) : <FactsBody query={query} expected={target.expectedHeadSha} retry={retry} />}
    </section>
  )
}

function Notice({ slot, children }: { slot: string; children: ReactNode }) {
  return (
    <p data-slot={slot} role="status" className="flex min-w-0 items-start gap-2 rounded-lg border border-pending-strong/40 bg-pending/10 px-3 py-2 text-[13px] text-foreground">
      <TriangleAlertIcon aria-hidden="true" className="mt-[3px] size-3.5 shrink-0 text-semantic-amber" />
      <span className="min-w-0 wrap-anywhere">{children}</span>
    </p>
  )
}

/** The brief is about one head of one pull request, so it says when it is not about this one. */
function BriefSection({ brief, host, target, briefHead, projectId }: {
  brief: PullRequestBrief
  host: string
  target: PullRequestTarget
  briefHead: string | undefined
  projectId: string | undefined
}) {
  const facts = useGithubPrFacts(target.changed ? undefined : target.pr?.number, projectId).data
  if (target.changed) return <Notice slot="pr-brief-hidden">You changed the merge target. The agent's brief is about the original one, so it is hidden.</Notice>
  const head = facts?.available && facts.facts.head.available ? facts.facts.head.sha : undefined
  const older = head !== undefined && briefHead !== undefined && head !== briefHead.toLowerCase()
  return (
    <>
      {older ? (
        <Notice slot="pr-brief-older">
          This brief was written for an older head, <Sha sha={briefHead} variant="inline" />. The pull request is now at <Sha sha={head} variant="inline" />.
        </Notice>
      ) : null}
      <Brief brief={brief} host={host} />
    </>
  )
}

function PullRequestCardView(props: CardViewProps<PullRequestCardViewProps>) {
  const { viewProps, card, fields, values, run, projectId } = props
  const { pr, brief, expectedHeadSha } = viewProps
  const target = pullRequestTarget(viewProps, fields, values)
  return (
    <div data-slot="pull-request-view" className="flex min-w-0 flex-col gap-3">
      {brief ? <BriefSection brief={brief} host={pr.host ?? DEFAULT_PULL_REQUEST_HOST} target={target} briefHead={expectedHeadSha} projectId={projectId} /> : null}
      <LiveFacts target={target} own={pr} projectId={projectId} />
      <CardAttachments attachments={card.attachments} runId={run.id} projectId={projectId} />
      {card.context ? (
        <details data-slot="card-context" className="min-w-0 rounded-lg border border-border bg-background">
          <DisclosureSummary className="min-h-9 px-2.5 py-1 text-xs font-medium text-foreground max-md:min-h-tap pointer-hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-link-foreground">
            Details
          </DisclosureSummary>
          <div className="border-t border-border px-2.5 py-2 text-[13px] break-words"><Markdown breaks sentAt={card.createdAt}>{card.context}</Markdown></div>
        </details>
      ) : null}
      <fieldsView.Open {...props} viewProps={{}} />
    </div>
  )
}

/**
 * A pull request to decide on (`.ai/specs/2026-12-22-decision-cards.md` §1): the agent's brief, the
 * facts Squawk reads now, attachments, the folded context, then the merge options.
 */
export const pullRequestView: CardViewDefinition<PullRequestCardViewProps> = {
  id: 'pull-request',
  propsSchema: pullRequestCardViewPropsSchema,
  frame: 'dock',
  drawsContent: true,
  Open: PullRequestCardView,
}
